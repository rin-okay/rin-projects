# Forge Sigma Reset

v0.1.2 · Prompt-only extension for Stable Diffusion WebUI Forge Neo.

The extension rewinds or skips the selected scheduler's actual sigma positions.
It adds noise to the current latent on a rewind and then resumes the original
schedule through its original endpoint. No UI controls, custom scheduler, or model downloads are required.
The extension preserves Forge’s native prompt switching, extending the final
conditioning boundary on tagged runs when the sampling count grows.

## Installation

[Download v0.1.2](../forge-sigma-reset-v0.1.2.zip). Extract the inner
`forge-sigma-reset` folder into Forge Neo's `extensions/` directory and restart
Forge Neo. Alternatively, copy this source folder into that directory. Do not
install the entire rin-projects repository as a single extension. Remove any
older duplicate Sigma Reset installation first.

## How a reset works

With 30 txt2img steps, `<reset:15:5>` runs the first 15 transitions, adds
noise to the current latent, then resumes at scheduler position 5. It
finishes after another 25 transitions, for 40 executed transitions. Each
tag fires only once; the initial 30-transition trajectory remains the
reference, not a new 40-transition scheduler.

![Scheduler sigma vs executed transitions for standard and absolute reset](docs/sigma-trajectories.png)

The right panel uses `<reset:0.5:abs0.8>` with ordinary img2img strength
0.4 and 30 requested steps. The reset reaches a higher sigma than the
original active pass began with. The orange vertical segment is a rewind
without a denoising transition. The gray dashed line ends at the baseline
completion, and both purple curves end at the original zero-sigma endpoint.

These figures are illustrative Karras VE grids (sigma max 14.61464,
min 0.0292), computed using the extension's planner. Actual model and
scheduler values differ. They plot requested scheduler sigma, not measured
residual noise in a generated image.

## Tags

Place one or more tags anywhere in the positive prompt. The tags are
removed from conditioning input; all other prompt content is left untouched.
Prompt switching remains the responsibility of the user's existing prompt-editing system.

### v0.1.1 compatibility fix (local patch)

Forge Neo compiles conditioning against the original count. Its reconstruction
falls back to the first scheduled conditioning if the evaluation index exceeds
the final boundary. A rewind can therefore accidentally reactivate the seed
prompt near the end. This patch clones the affected positive and negative
schedule containers for the tagged run only and extends their final boundary
to the expanded evaluation budget. All earlier switches, AND weights,
conditioning tensors and cached schedules remain unchanged. Static prompts do
not change. Alternating prompts hold their final compiled state beyond the
original schedule; they are not automatically repeated during a rewind.

For Euler a, on a 30-step base schedule, the absolute boundary 14 produces
15 initial evaluations (indices 0–14). Use `[first:second:14] <reset:15:5>`
to switch at the same point as the reset and finish after 40 transitions.
Existing decimal fractions keep Forge's native timing and rounding; they are
not reinterpreted relative to the expanded duration. Second-order samplers
count model evaluations differently; validate their switch timing separately.


| Tag | Meaning (30 base transitions) |
| --- | --- |
| `<reset:15:5>` | At original position 15, return to 5; finish after 40 transitions. |
| `<reset:0.9:0.2>` | At 27, return to 6; finish after 51 transitions. |
| `<reset:0.2:0.9>` | At 6, jump to 27 in one denoising transition; finish after 10. |
| `<reset:20:50%>` | Move halfway toward initial sigma, snapping to the nearest earlier position. |
| `<reset:15:5:exact>` | Add the full sigma-restoration noise independently. |
| `<reset:15:5:shared>` | Share the sigma-reset budget with ordinary final noise. |
| `<reset:0.5:abs0.8>` | Halfway through the active pass, return to the full schedule's img2img strength 0.8 position. |
| `<reset:0.5:abs80%>` | Equivalent to the previous tag. |

Integer positions are absolute; decimal positions from 0.0 to 1.0 are fractions
of the actual base schedule, rounded to the nearest position. Position zero is
the initial noise level. The final position is a valid forward destination.
Each directive fires once at its original scheduler position, even if that
position is revisited. Forward jumps may skip an unvisited trigger.

Multiple images in one sampling batch must use identical reset directives.
Ordinary tags in img2img and hires use their actual active (truncated) schedule, not the full schedule. Hires inherits the main prompt's tags if its prompt is
inherited; specify an independent hires prompt without tags to opt out.

## Absolute denoising strength (v0.1.2)

Use `abs0.0` through `abs1.0` (or `abs0%` through `abs100%`) as the
destination. These refer to img2img denoising strength, not the percentage
of the current sigma or a fraction of the active pass. Higher strength
means more noise. The trigger is still relative to the original active pass.
Absolute and ordinary destinations can be mixed in the same prompt.

For example, an ordinary 30-step img2img pass with denoising strength 0.4
uses 13 transitions from full-grid position 17. With
`<reset:0.5:abs0.8>` it runs seven transitions, returns from position 24
to position 5 (the native 0.8 start), and completes the remaining 25
transitions: 32 executed transitions in total. With
`<reset:0.5:0.2>` the target stays inside the original active schedule.

Neo publishes the full, untruncated sigma tensor before sampling. The
extension verifies that the active tensor is a suffix of it. The mapping
uses the native ordinary img2img slice convention, including its initial
transition. Fixed-step img2img and hires instead map strength to remaining
transitions on their existing full grid. Strength zero explicitly means
the clean endpoint, and strength one means the first sigma. Intermediate
strengths are quantized to a scheduler position. Changing native fixed-step
denoising strength would rebuild its grid, whereas a reset deliberately
reuses the current grid. Exact equivalence to a separate run with a changed
slider is therefore not guaranteed.

Absolute tags default to `exact` so the rewind targets the selected sigma
rather than only its normal final fresh-noise budget. Ordinary stochastic
sampler injection is not capped in this mode. Explicit `:matched` or
`:shared` overrides are available but do not guarantee full sigma
restoration. Absolute zero or other forward targets skip ahead; they do
not add noise. Untagged generations and older tag formats are unchanged.

## Noise rules

For ordinary destinations, the default `matched` mode uses the normal *final fresh-noise amplitude* at
the destination step for samplers with a supported stochastic final injection.
The preceding transition's final noise is credited in variance space. If it
already exceeds the target, its noise draw is capped; otherwise an independent
extra Gaussian draw supplies the difference. At destination zero the first
original transition supplies the setpoint. Intermediate SDE and pre-denoising
churn draws are excluded. If no active stochastic injection exists, a rewind
uses full sigma restoration.

![Euler ancestral fresh Gaussian noise injection, matched vs exact](docs/noise-injection.png)

The noise plot uses Euler a, eta 1, s_noise 1, and the same illustrative
30-step Karras grid. Both cases use the 15-to-5 rewind. The extra reset draw
and the preceding ordinary final draw are independent, so their combined
standard deviation is the square root of the sum of their variances, not
the sum of their standard deviations. After the reset, ordinary injection
follows the replayed scheduler transitions. The plot excludes initial
latent noise, churn, and intermediate SDE draws. See
[the plotting source](docs/plot_examples.py) to reproduce both figures.

For VE/SD latents, full sigma restoration adds noise with SD
`sqrt(sigma_to² - sigma_from²)`. For rectified flow, the existing latent is
scaled by `(1-sigma_to)/(1-sigma_from)` and the noise variance is adjusted
accordingly. Matched and shared modes implement a *fresh noise budget*, not
an exact residual latent sigma guarantee. The selected model is subsequently
evaluated at the destination sigma.

The implementation preserves native sampler calls within each contiguous
segment. Multistep history is restarted at jump boundaries. Brownian SDE
replays get distinct deterministic trees derived from the image seeds.
Native Restart's automatic restarts are disabled only for tagged runs.
Churn retains an expanded-total-step normalization rather than increasing
on short segments. The Kohaku sampler's native midpoint rule is segment
dependent; use exact reset mode for it (the extension falls back to exact
automatically). UniPC uses native UniPC for segments of two or more
transitions and Euler for one-transition segments (native UniPC otherwise
selects invalid order zero).

## Compatibility

Targets the `neo` branch of
[Haoming02/sd-webui-forge-classic](https://github.com/Haoming02/sd-webui-forge-classic/tree/neo).
Uses the native KDiffusionSampler protocol and scheduler tensor, including
non-Karras schedules. Schedulers must produce a descending, finite, nonnegative
sigma sequence. Legacy DDIM/PLMS and arbitrary non-k-diffusion samplers are not
supported for reset-tagged generations. Other sampler-altering extensions may
conflict. No-tag generations are passed through without modification.

Supported: Euler, Euler a, Heun, DPM2, LMS, DPM++ 2M, DPM++ SDE,
DPM++ 2M SDE, DPM++ 3M SDE, DPM++ 2s a RF, ER SDE, LCM, Res Multistep,
Kohaku LoNyu Yog, Restart, UniPC.

The underlying integration was checked against Neo source. The local patch
was developed against Forge Neo commit 47bd6806. See VALIDATION.md for
actual model-inference results and scope. v0.1.2 absolute mode has passed
dependency-free unit/mock tests but has not been GPU-tested. Other samplers, hires, img2img,
refiners and other sampler-altering extensions remain experimental.
Try a low-resolution, fixed-seed 30-step generation with `<reset:15:5>`,
verify 40 steps, then compare matched and exact modes. Untagged generations
should behave identically. The generation metadata reports the expanded
transition count and tag sequence; some older progress bars and extensions
may still assume the original count.

Run dependency-free tests with:
```sh
python -m unittest discover -s tests -v
```
