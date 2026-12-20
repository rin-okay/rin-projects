"""Forge Neo prompt-only sigma reset extension with run-local conditioning compatibility."""
from copy import copy
from dataclasses import dataclass
from functools import wraps
import inspect
import math
import re

VERSION = "0.1.2"
TAG = re.compile(r"<(?:reset|rewind)\s*:\s*([^<>]*)>", re.I)
START = re.compile(r"<(?:reset|rewind)\s*:", re.I)
MAX_TAGS = 64
MAX_STEPS = 20000


@dataclass(frozen=True)
class Reset:
    at: int
    to: int
    mode: str = "matched"


@dataclass(frozen=True)
class Run:
    positions: tuple


def extract(prompt):
    """Return tag payloads without interpreting any regular prompt syntax."""
    matches = list(TAG.finditer(prompt))
    if len(matches) != len(START.findall(prompt)):
        raise ValueError("Sigma Reset: malformed reset tag")
    return tuple(tuple(p.strip() for p in m.group(1).split(":")) for m in matches)


def position(value, n):
    if re.fullmatch(r"\d+", value):
        return int(value)
    if re.fullmatch(r"(?:\d+\.\d*|\.\d+)", value) and 0 <= float(value) <= 1:
        return math.floor(float(value) * n + 0.5)
    raise ValueError(f"Sigma Reset: invalid position {value!r}")


def absolute_position(value, n, fixed=False):
    """Map denoising strength to a position on the frozen full sigma grid.

    Ordinary Neo img2img includes the initial transition at t_enc + 1.
    Fixed-step img2img/hires instead requests exactly t_enc + 1 transitions.
    The endpoints are explicit: zero is clean, one is maximum schedule sigma.
    """
    if not re.fullmatch(r"abs(?:\d+(?:\.\d*)?|\.\d+)%?", value, re.I):
        raise ValueError(f"Sigma Reset: invalid absolute strength {value!r}")
    raw = value[3:]
    strength = float(raw[:-1])/100 if raw.endswith("%") else float(raw)
    if not 0 <= strength <= 1:
        raise ValueError("Sigma Reset: absolute strength must be 0..1 or 0%..100%")
    if strength == 0:
        return n
    if strength == 1:
        return 0
    if fixed:
        return max(0, n - math.ceil(strength*n - 1e-12))
    return max(0, n - int(min(strength, .999)*n) - 1)


def resolve(tags, sigmas, start=0, fixed=False):
    full_n = len(sigmas) - 1
    n = full_n - start
    if len(tags) > MAX_TAGS:
        raise ValueError("Sigma Reset: too many tags")
    if start < 0 or n < 1 or any(not math.isfinite(s) or s < 0 for s in sigmas):
        raise ValueError("Sigma Reset: invalid sigma schedule")
    if any(b > a for a, b in zip(sigmas, sigmas[1:])):
        raise ValueError("Sigma Reset: original schedule must descend")
    result = []
    for tag in tags:
        if len(tag) not in (2, 3):
            raise ValueError("Sigma Reset: expected <reset:trigger:destination[:mode]>")
        at_relative = position(tag[0], n)
        at = start + at_relative
        absolute = tag[1].lower().startswith("abs")
        mode = tag[2].lower() if len(tag) == 3 else ("exact" if absolute else "matched")
        if mode not in ("matched", "shared", "exact"):
            raise ValueError(f"Sigma Reset: unknown mode {mode!r}")
        if not 0 <= at_relative < n:
            raise ValueError(f"Sigma Reset: trigger {at_relative} outside 0..{n-1}")
        if absolute:
            to = absolute_position(tag[1], full_n, fixed)
        elif re.fullmatch(r"\d+(?:\.\d+)?%", tag[1]):
            f = float(tag[1][:-1]) / 100
            if not (0 < f <= 1 and at > start):
                raise ValueError("Sigma Reset: invalid sigma percentage")
            target = sigmas[at] + f * (sigmas[start] - sigmas[at])
            to = min(range(start, at), key=lambda i: abs(sigmas[i] - target))
        else:
            relative_to = position(tag[1], n)
            if not 0 <= relative_to <= n:
                raise ValueError(f"Sigma Reset: invalid destination {relative_to}")
            to = start + relative_to
        if not 0 <= to <= full_n or to == at:
            raise ValueError(f"Sigma Reset: invalid destination {to}")
        if to < at and sigmas[to] <= sigmas[at]:
            raise ValueError("Sigma Reset: rewind must increase sigma")
        result.append(Reset(at, to, mode))
    return result


def plan(n, resets, start=0):
    """Compile pure scheduler positions into contiguous sampler runs and zero-step rewinds."""
    used = set()
    ops = []
    pending = [start]
    pos, total = start, 0

    def flush():
        if len(pending) > 1:
            ops.append(Run(tuple(pending)))

    while pos < n:
        entry = next(((i, r) for i, r in enumerate(resets)
                      if i not in used and r.at == pos), None)
        if entry:
            i, r = entry
            used.add(i)
            if r.to < pos:
                flush()
                ops.append(r)
            else:
                pending.append(r.to)
                total += 1
                flush()
            pos = r.to
            pending = [pos]
        else:
            pos += 1
            total += 1
            pending.append(pos)
        if total > MAX_STEPS:
            raise ValueError("Sigma Reset: expanded step limit exceeded")
    flush()
    return ops, total, len(resets) - len(used)


def up(a, b, eta):
    return min(b, eta * b * math.sqrt(max(0., 1 - (b / a) ** 2))) if a > b > 0 else 0.


ANCESTRAL = {"sample_euler_ancestral", "sample_dpmpp_2s_ancestral", "sample_dpmpp_sde"}
SDE = {"sample_dpmpp_2m_sde", "sample_dpmpp_3m_sde"}
DETERMINISTIC = {"sample_euler", "sample_heun", "sample_dpm_2", "sample_lms",
                 "sample_dpmpp_2m", "sample_res_multistep", "restart_sampler", "sample_unipc"}
SUPPORTED = ANCESTRAL | SDE | DETERMINISTIC | {"sample_lcm", "sample_er_sde",
            "sample_dpmpp_2s_ancestral_RF", "sample_Kohaku_LoNyu_Yog"}


def coefficient(name, a, b, eta=1., s_noise=1., flow=False, noise_scaler=None):
    """Final fresh noise SD from Neo's native sampler (not churn or intermediate SDE)."""
    if not a > b > 0:
        return 0.
    if name == "sample_lcm":
        return b
    if name in DETERMINISTIC:
        return 0.
    if name == "sample_Kohaku_LoNyu_Yog":
        return None  # Native midpoint gating depends on segment length.
    if name == "sample_dpmpp_2s_ancestral_RF" or (flow and name == "sample_euler_ancestral"):
        down = b * (1 + (b/a - 1) * eta)
        return s_noise * math.sqrt(max(0., b*b - (down * (1-b)/(1-down))**2)) if eta > 0 else 0.
    if flow and a >= 1:
        # Neo offsets the initial sigma before SDE/ER evaluation.
        a = min(a, 0.9999)
    la, lb = (a/(1-a), b/(1-b)) if flow else (a, b)
    alpha = 1-b if flow else 1.
    if name in ANCESTRAL:
        return alpha * up(la, lb, eta) * s_noise
    if name in SDE:
        return b * math.sqrt(max(0., 1 - (lb/la)**(2*eta))) * s_noise
    if name == "sample_er_sde":
        if noise_scaler is not None:
            return None
        def scale(t):
            return t * (math.exp(t**0.3) + 10.)
        ratio = scale(lb)/scale(la)
        return alpha * s_noise * math.sqrt(max(0., lb*lb - (la*ratio)**2))
    return None


def rewind_budget(reset, sigmas, name, eta, s_noise, flow, previous, noise_scaler=None):
    a, b = sigmas[reset.at], sigmas[reset.to]
    scale = (1-b)/(1-a) if flow else 1.
    restore = math.sqrt(max(0., b*b - (a*scale)**2))
    if reset.mode == "exact":
        return scale, 1., restore, "exact"
    normal = 0. if previous is None else coefficient(name, *previous, eta, s_noise, flow, noise_scaler)
    dest = max(1, reset.to)
    target = coefficient(name, sigmas[dest-1], sigmas[dest], eta, s_noise, flow, noise_scaler)
    if target is None or normal is None or target == 0:
        return scale, 1., restore, "exact"
    if reset.mode == "shared":
        target = restore
    normal *= scale
    cap = min(1., target/normal) if normal > 0 else 1.
    extra = math.sqrt(max(0., target*target - (normal*cap)**2))
    return scale, cap, extra, reset.mode


def extend_schedule(schedule, evaluations):
    """Keep native switch boundaries; hold the last conditioning to the new endpoint.

    Neo's reconstruction falls back to the first entry after the final boundary.
    Copy only the affected schedule, never mutate cached prompt conditioning.
    """
    if not schedule or len(schedule) == 1 or schedule[-1].end_at_step >= evaluations:
        return schedule
    return [*schedule[:-1], schedule[-1]._replace(end_at_step=evaluations)]


def extend_prompt_conditioning(extra_args, evaluations):
    """Clone Neo's standard positive/negative schedule containers for one tagged run.

    Timings remain in executed model-evaluation order (not rewound sigma position).
    Static prompts and untagged runs are unaffected. AND weights and embedding
    tensors are retained verbatim; only the last scheduled boundary is extended.
    """
    if not isinstance(extra_args, dict):
        return extra_args
    result = dict(extra_args)
    cond = result.get("cond")
    if cond is not None and hasattr(cond, "batch"):
        new_batch = []
        for group in cond.batch:
            new_group = []
            for item in group:
                schedule = extend_schedule(item.schedules, evaluations)
                if schedule is not item.schedules:
                    item = copy(item)
                    item.schedules = schedule
                new_group.append(item)
            new_batch.append(new_group)
        new_cond = copy(cond)
        new_cond.batch = new_batch
        result["cond"] = new_cond
    uncond = result.get("uncond")
    if uncond is not None:
        result["uncond"] = [extend_schedule(schedule, evaluations) for schedule in uncond]
    return result


def full_schedule_for_absolute(p, active):
    """Neo publishes the untruncated tensor in transformer_options before sampling.

    Verify the actual active schedule is a suffix, rather than silently using
    an unrelated/stale full grid from another pass or extension.
    """
    try:
        full = p.sd_model.forge_objects.unet.model_options["transformer_options"]["sampling_sigmas"]
    except (AttributeError, KeyError, TypeError) as error:
        raise ValueError("Sigma Reset: full sigma schedule unavailable for absolute strength") from error
    full_values = [float(s) for s in full.detach().cpu()]
    active_values = [float(s) for s in active.detach().cpu()]
    start = len(full_values) - len(active_values)
    if start < 0 or full_values[start:] != active_values:
        raise ValueError("Sigma Reset: active schedule does not match the full grid")
    return full.to(active), full_values, start


def execute(original, sampler, model, x, sigmas, tags, kwargs):
    from k_diffusion import sampling as kd
    from modules import shared

    p = sampler.p
    base = [float(s) for s in sigmas.detach().cpu()]
    start = 0
    fixed = False
    if any(len(t) >= 2 and t[1].lower().startswith("abs") for t in tags):
        sigmas, base, start = full_schedule_for_absolute(p, sigmas)
        fixed = bool(getattr(p, "is_hr_pass", False) or
                     getattr(getattr(shared, "opts", None), "img2img_fix_steps", False))
    resets = resolve(tags, base, start, fixed)
    ops, total, skipped = plan(len(base)-1, resets, start)
    name = getattr(original, "__name__", "")
    if name not in SUPPORTED:
        raise ValueError(f"Sigma Reset: sampler {name} is not supported for tagged generations")
    predictor = model.inner_model.predictor
    flow = getattr(predictor, "prediction_type", None) == "const"
    if flow and max(base) > 1:
        raise ValueError("Sigma Reset: invalid rectified-flow sigma range")
    eta = float(kwargs.get("eta", 1.) or 0.)
    s_noise = float(kwargs.get("s_noise", 1.))
    scaler = kwargs.get("noise_scaler")
    callback = kwargs.get("callback")
    supplied_noise = kwargs.get("noise_sampler")
    accepts_noise = "noise_sampler" in inspect.signature(original).parameters
    sampler.model_wrap_cfg.steps = total
    sampler.model_wrap_cfg.total_steps = sampler.config.total_steps(total)
    # Neo compiles text schedules before this wrapper knows the expanded count.
    # Preserve all original transition boundaries; extend only the last prompt.
    kwargs = dict(kwargs)
    if "extra_args" in kwargs:
        kwargs["extra_args"] = extend_prompt_conditioning(
            kwargs["extra_args"], sampler.model_wrap_cfg.total_steps)
    shared.state.sampling_steps = total
    shared.state.sampling_step = 0
    prefix = "Hires sigma" if getattr(p, "is_hr_pass", False) else "Sigma"
    p.extra_generation_params[f"{prefix} reset steps"] = total
    p.extra_generation_params[f"{prefix} reset tags"] = " ".join("<reset:"+":".join(t)+">" for t in tags)
    if skipped:
        p.extra_generation_params[f"{prefix} reset skipped"] = skipped
    executed = 0
    prior = None
    segment = 0
    for idx, op in enumerate(ops):
        if shared.state.interrupted or shared.state.skipped:
            from modules.sd_samplers_common import InterruptedException
            raise InterruptedException
        if isinstance(op, Reset):
            scale, cap, extra, mode = rewind_budget(op, base, name, eta, s_noise, flow, prior, scaler)
            x = x * scale
            if extra:
                noise = kd.torch.randn_like(x).to(x)
                x = x + noise * extra
            prior = None
            continue
        positions = op.positions
        segment_sigmas = sigmas[list(positions)]
        next_reset = ops[idx+1] if idx+1 < len(ops) and isinstance(ops[idx+1], Reset) else None
        final_pair = (base[positions[-2]], base[positions[-1]])
        cap = 1.
        if next_reset:
            _, cap, _, _ = rewind_budget(next_reset, base, name, eta, s_noise, flow, final_pair, scaler)
        local = dict(kwargs)
        local["disable"] = True
        if name == "restart_sampler":
            local["restart_list"] = {}  # Explicit tags replace native auto-restarts.
        if "s_churn" in local and local["s_churn"]:
            # Preserve gamma computed against the expanded total, not a short segment.
            local["s_churn"] *= (len(positions)-1)/total
        current = [-1]
        def on_step(d):
            current[0] = int(d["i"])
            if callback:
                callback(dict(d, i=executed+current[0]))
        local["callback"] = on_step
        if accepts_noise:
            ns = supplied_noise
            if isinstance(supplied_noise, kd.BrownianTreeNoiseSampler) and segment:
                # Native Brownian trees repeat identical intervals; reseed each replay.
                seeds = [int(s) for s in p.seeds]
                seeds = [(s + segment * 0x9E3779B97F4A7C15) % (2**63-1) for s in seeds]
                positive = sigmas[sigmas > 0]
                ns = kd.BrownianTreeNoiseSampler(x, positive.min(), positive.max(), seed=seeds)
            if ns is None:
                ns = kd.default_noise_sampler(x)
            def sample_noise(a, b):
                noise = ns(a, b)
                # DPM++ SDE also makes a midpoint draw; only cap the final one.
                if (cap < 1 and current[0] == len(positions)-2 and
                        math.isclose(float(b), final_pair[1], rel_tol=1e-6, abs_tol=1e-8)):
                    noise = noise * cap
                return noise
            local["noise_sampler"] = sample_noise
        if name == "sample_unipc" and len(positions) == 2:
            # Neo's UniPC computes order=0 for a single transition.
            # Use its first-order limit instead of invoking an invalid solver.
            x = kd.sample_euler(model, x, sigmas=segment_sigmas, **local)
        else:
            x = original(model, x, sigmas=segment_sigmas, **local)
        executed += len(positions)-1
        prior = final_pair
        segment += 1
    shared.state.sampling_step = total
    return x


def attach(sampler, tags):
    """Instance-scoped wrapper. No sampler registry or model patches."""
    original = sampler.func
    if getattr(original, "_sigma_reset", False):
        original = original.__wrapped__

    @wraps(original)
    def wrapped(model, x, *args, **kwargs):
        if not tags:
            return original(model, x, *args, **kwargs)
        sigmas = kwargs.pop("sigmas", None)
        if sigmas is None:
            raise ValueError("Sigma Reset: selected sampler does not expose a sigma schedule")
        if args:
            raise ValueError("Sigma Reset: unexpected sampler argument layout")
        return execute(original, sampler, model, x, sigmas, tags, kwargs)
    wrapped._sigma_reset = True
    sampler.func = wrapped


# Forge imports this file as an always-on script; the pure functions above can
# also be imported by the dependency-free unit tests outside Forge.
try:
    from modules import scripts
except ImportError:
    scripts = None

if scripts is not None:
    class Script(scripts.Script):
        def title(self):
            return "Sigma Reset (prompt tags)"

        def show(self, is_img2img):
            return scripts.AlwaysVisible

        def ui(self, is_img2img):
            return []

        def before_process_batch(self, p, *args, **kwargs):
            # Read the styled prompts before Forge interprets extra-network tags.
            # Keep all_prompts intact for PNG metadata.
            p._sigma_reset_base = list(p.prompts)
            if getattr(p, "enable_hr", False):
                start = p.iteration * p.batch_size
                p._sigma_reset_hr = list(p.all_hr_prompts[start:start+p.batch_size])
                p.all_hr_prompts[start:start+p.batch_size] = [
                    TAG.sub("", s) for s in p._sigma_reset_hr]
            p.prompts[:] = [TAG.sub("", s) for s in p.prompts]

        def process_batch(self, p, *args, **kwargs):
            if getattr(p, "enable_hr", False) and hasattr(p, "_sigma_reset_hr"):
                start = p.iteration * p.batch_size
                p.all_hr_prompts[start:start+p.batch_size] = p._sigma_reset_hr

        def process_before_every_sampling(self, p, *args, **kwargs):
            prompts = getattr(p, "_sigma_reset_hr" if getattr(p, "is_hr_pass", False)
                              else "_sigma_reset_base", [])
            if getattr(getattr(p.sampler, "func", None), "_sigma_reset", False):
                p.sampler.func = p.sampler.func.__wrapped__
            if not any(START.search(s) for s in prompts):
                return
            # Script hooks swallow exceptions in Neo. Defer validation to the
            # sampler wrapper so a bad tag does not silently generate an image.
            try:
                specs = [extract(s) for s in prompts]
                if any(s != specs[0] for s in specs):
                    raise ValueError("Sigma Reset: all images in a batch need identical reset tags")
                attach(p.sampler, specs[0])
            except Exception as error:
                original = p.sampler.func
                message = str(error)
                @wraps(original)
                def fail(*args, **kwargs):
                    raise ValueError(message)
                fail._sigma_reset = True
                p.sampler.func = fail
