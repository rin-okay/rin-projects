# Forge Neo — Multi-Hiresfix portable prompt tags

Standalone extension for normal Forge Neo, with no Timeline companion dependency.
It uses the same sampling implementation as Forge Timeline, so successive hires
passes start from the preceding completed latent rather than a lossy gallery image.
Regular untagged generations are left untouched. Named latent upscalers use the corresponding Forge interpolation and antialiasing modes.

## Install

Copy this folder into the Forge Neo `extensions` directory. The resulting path
should be `extensions/forge-multi-hiresfix/scripts/multi_hiresfix.py`. Restart
Forge completely. No separate Python packages are required.

Use a standard SDXL model, txt2img or img2img, batch size/count 1, Euler, Euler a or DPM++ 2M, and the
same model, additional modules, RNG source and global settings as Timeline.
Paste the normal Forge generation metadata (or prompt and base parameters).
The extension intercepts tagged calls to Forge's processing entry point. If a
Forge build bypasses that hook, choose **Multi-Hiresfix (portable Timeline tags)**
in the txt2img or img2img Script dropdown. It is not necessary to tick native Hires fix when
the first numbered tag is present.

```
forest, detailed lighting, <lora:example:0>
<hr1fix:1.5:0.25:24:5:upscaler=Latent>
<hr2fix:1.2:0.20:15:6:upscaler=Latent>
<hr2reset:0.4:0.2>
<hr2seed:12345:0.5>
<hr2cfg:6,0.5:4>
```

- `hrNfix:scale:denoising:steps:cfg[:upscaler=NAME][:seed=INTEGER]`: sequential
  pass definitions, starting at 1, with no gaps or duplicate passes. Upscaler
  names use percent encoding (e.g. `Latent%20(nearest-exact)`); latent modes use
  Timeline's interpolation behavior. If only hr2fix and later tags are supplied,
  the enabled native first hires settings supply pass 1. If hr1fix is present,
  it takes precedence, and native Hires fix must not run a second time.
- `reset`, `seed`, `cfg`: base operation tags.
- `hrreset`, `hrseed`, `hrcfg` or `hr1reset`, `hr1seed`, `hr1cfg`: first hires.
- `hr2reset`, `hr2seed`, `hr2cfg`: same operations, second hires, and so forth.
- Reset optional arguments `matched`, `exact`, `shared`, `steps=N` and
  `seed=N` carry the recovery mode, custom count and explicit noise seed.
- Ordinary native base prompt scheduling stays native; the hires prompt uses
  Timeline's 1–2 scheduling domain. Empty hires prompt fields inherit from base.
- Standard Forge metadata retains base parameters, first hires parameters and
  the numbered literal tags in the positive prompt.

The extension intercepts numbered hires recipes, scheduled seed tags, reset
tags with explicit recovery steps or seeds, and portable img2img source tags.
It reuses Timeline's generation engine, not Forge's stock second-pass sampler.
Install the current Lum Experiment, Sigma Reset and CFG Scheduler sister
extensions for recipes using their tags. Other extensions that wrap Forge's
processing or modify sample conditioning may be incompatible. Untagged jobs
and basic native reset/luminance recipes retain their existing processing path.

### Native extensions with portable tags

Ordinary untagged Forge requests still use the native processing path. For
intercepted recipes, standard single-image ControlNet units are adapted to
Timeline's existing ControlNet sampler, including native percentage guidance,
first-pass/hires scope, and ControlNet Seed Tools settings. One enabled unit
per pass is supported. Attach the reference image in native ControlNet.
Multiple units on the same pass, masked/advanced ControlNet input modes,
and incompatible selectable scripts are rejected before sampling. Supported
scalar extension panels are carried over through the Timeline panel adapter;
other active, non-default script arguments are rejected rather than dropped.
Extensions that operate through global settings or hooks without script
arguments still require individual compatibility testing.

The native ControlNet fields use native percentage timing. If a caller
supplies the full Timeline ControlNet supplement as extra generation
parameters, the saved reference and exact scheduler gate are retained.
Forge's regular PNG Info UI may discard that custom supplement: native
percentage timing is not a promise of exact replay of a Timeline step-gated
ControlNet image. Reattach the original reference and use Timeline for an
exact-gated replay if that supplement is unavailable.


### Img2img metadata

A new Timeline result includes a `tlimg2img` tag recording source hashes,
base denoising strength, resize mode and pixel/legacy preprocessing path.
It is removed from conditioning, not from the exported recipe. Native PNG
Info → Send to txt2img can regenerate with the original source cached on the
same Forge account, even without a companion running. If the source file is
unavailable, copy the exact stored input `~/.rin-forge-timeline/img2img/<file-hash>.img`
to the receiving account's same directory, or import the metadata in img2img
and **attach the actual saved input**, not the rendered result. Rename the
cached file for its actual image format if necessary; the Timeline mobile
picker may have resized and JPEG-encoded the original upload. The decoded-pixel
hash must match. Source pixels are not embedded in the metadata. For legacy exports without a source tag, use
img2img with the original input and base denoising strength; the selectable
script preserves the older latent-resize path. A cached portable source takes
precedence over an unrelated image passed into img2img. Inpainting is rejected.

## Direct sigma targets

Use `<reset:12:sigma=0.35>` or `<hrreset:12:sigma=0.35>` to start the remaining schedule at an exact positive sigma. Lowering the value preserves the latent. Raising it adds noise. At the last step, `:steps=6` specifies the number of extra steps to reach zero.

## DPM++ 2M

Numbered passes inherit the base sampler by default. For example, `<hr1fix:1.5:0.4:8:5:sampler=DPM%2B%2B%202M>` selects DPM++ 2M for the first Hiresfix pass only. The preceding prediction is retained across segments within each pass and cleared at sigma rewinds. DPM++ 2M was added after the earlier live GPU matrix.

## Verification and limitations

Run `python -m unittest discover -s tests` from this folder. Timeline's
`node tests/timeline.js` cross-checks the step positions, CFG values, noise
reseeds, pass dimensions and metadata against this compiler. The vendored
sampler is checked against Timeline's source. The 40-case live GPU matrix and
the native browser PNG Info import were verified in Neo 2.33 on one SDXL/CUDA
configuration. See [Timeline portability regression](../../forge-timeline/README.md#live-portability-regression)
for the runnable harness, evidence, and constraints.

Currently supports SDXL txt2img and img2img, single image, Euler, Euler a or DPM++ 2M,
dimensions 64–2048, up to 32 hires passes. Arbitrary interactive prompt changes
or CFG nodes, custom plugins, inpainting, event reordering beyond the standard
tag order, and partial/branched latent restoration are not fully replayable
from these tags. Img2img requires the original source pixels. The extension explicitly rejects unsupported
batch sizes, styles, variation seeds and override settings. GPU/driver/model
and settings differences can affect deterministic results.

On a Forge PC, verify by generating a Timeline recipe, importing its exact
metadata in txt2img, generating with this extension and comparing decoded
pixels (not file bytes). Test that a normal untagged generation is unaffected.


### Lumex replay
With the updated Forge Lum Experiment extension installed, the wrapper applies the original `<lumex:...>` tag to fresh base noise and `<lumrange:...>` / `<hr2lumrange:...>` ranges to the respective pass using the shared post-CFG luminance helper. Range timing uses executed steps within the pass. The live matrix covers legacy and tonal initial noise, all three splotch interpolations, all seven range shapes, range splotch, zero-effect controls and combined base/hires ranges.
