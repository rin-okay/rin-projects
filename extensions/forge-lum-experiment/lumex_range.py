"""Portable, executed-step luminance steering for Forge and Timeline."""
import math
import re
from dataclasses import dataclass

RANGE_RE = re.compile(r"<lumrange:([^<>]+)>", re.I)
SHAPES = ("flat", "left", "right", "top", "bottom", "spotlight", "silhouette")


@dataclass(frozen=True)
class LumRange:
    start: int
    end: int
    gain: float
    shape: str
    config: object


def parse_range(payload):
    from lumex_core import parse_lumex_items
    if not isinstance(payload,str) or len(payload) > 1024:
        raise ValueError("Lumrange tag too long")
    values, items = {}, []
    for part in payload.split(":"):
        key, _, value = part.strip().partition("=")
        key, value = key.strip().lower(), value.strip()
        if key in ("from", "to", "gain", "shape"):
            if key in values:
                raise ValueError("Duplicate Lumrange option: " + key)
            values[key] = value
        else:
            items.append(part)
    a, b = int(values["from"]), int(values["to"])
    gain = float(values.get("gain", ".6"))
    shape = values.get("shape", "flat")
    if not 0 <= a < b <= 2500 or not math.isfinite(gain) or not 0 <= gain <= 1 or shape not in SHAPES:
        raise ValueError("Invalid Lumrange interval, gain or shape")
    if any(x.startswith("mode=") and x != "mode=tonal" for x in items):
        raise ValueError("Lumrange requires tonal mode")
    if "mode=tonal" not in items:
        items.insert(0, "mode=tonal")
    return LumRange(a, b, gain, shape, parse_lumex_items(items))


def range_weight(spec, step):
    """Smooth rise and fall over a quarter of the interval, sampled at step midpoint."""
    if not spec.start <= step < spec.end:
        return 0.
    t = (step + .5 - spec.start) / (spec.end - spec.start)
    ramp = min(1., t * 4, (1 - t) * 4)
    return spec.gain * ramp * ramp * (3 - 2 * ramp)


def prepare_ranges(model, ranges, seeds, width, height, hw):
    """Generate CPU offsets once per job, not per denoising evaluation."""
    import torch
    import torch.nn.functional as F
    from lumex_core import (_encode_gray_mean_vector, build_tonal_map,
                            make_splotch_field, DENOISE_MAX_INFLUENCE, validate_dimensions)
    if not ranges:
        return []
    width,height=validate_dimensions(width,height)
    if not seeds:raise ValueError("Luminance range requires resolved seeds")
    anchors = torch.stack([_encode_gray_mean_vector(model, g) for g in (0., .25, .5, .75, 1.)])
    anchors = anchors - anchors[2:3]
    out = []
    for spec in ranges:
        if not spec.gain or spec.config.is_noop:
            continue
        cfg = spec.config
        shape = None
        if spec.shape != "flat":
            x = (torch.arange(width, dtype=torch.float32) + .5) / width * 2 - 1
            y = (torch.arange(height, dtype=torch.float32) + .5) / height * 2 - 1
            x, y = x[None, :], y[:, None]
            if spec.shape in ("left", "right"):
                shape = -x if spec.shape == "left" else x
            elif spec.shape in ("top", "bottom"):
                shape = -y if spec.shape == "top" else y
            else:
                radius = ((x.square() + y.square()) / 2).sqrt().clamp(0, 1)
                shape = 1 - 2 * radius
                if spec.shape == "silhouette":
                    shape = -shape
        maps = []
        for seed in seeds:
            if shape is None:
                tone = build_tonal_map(cfg, seed, width, height)
            else:
                # Combine the spatial bias with independently seeded splotches before clipping.
                tone = .5 + shape[None, None] * cfg.lum * cfg.strength * .5
                tone = tone.expand(1, 1, height, width).clone()
                if cfg.splotch and cfg.splotch.amount:
                    tone += make_splotch_field(height, width, seed, cfg.splotch) * cfg.splotch.amount * (cfg.splotch_influence / DENOISE_MAX_INFLUENCE)
                tone = tone.clamp(0, 1)
            pos = F.interpolate(tone, size=hw, mode="area")[0, 0] * 4
            lo = pos.floor().long().clamp(0, 3)
            frac = (pos - lo).unsqueeze(-1)
            maps.append((anchors[lo] * (1 - frac) + anchors[lo + 1] * frac).permute(2, 0, 1))
        out.append((spec, torch.stack(maps)))
    return out


def make_post_cfg(prepared, get_step):
    """Operate on denoised prediction after CFG, never on RNG or scheduler state."""
    # Cache device copies only for the lifetime of this run.
    copies = {}
    def post_cfg(args):
        denoised = args["denoised"]
        step = get_step()
        for i, (spec, offset) in enumerate(prepared):
            weight = range_weight(spec, step)
            if weight:
                key = (i, denoised.device, denoised.dtype)
                if key not in copies:
                    copies[key] = offset.to(denoised)
                denoised = denoised + copies[key] * weight
        return denoised
    return post_cfg
