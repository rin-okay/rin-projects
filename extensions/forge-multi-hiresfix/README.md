# Forge Neo — Multi-Hiresfix portable prompt tags

Standalone extension for normal Forge Neo, with no Timeline companion dependency.
It uses the same sampling implementation as Forge Timeline, so successive hires
passes start from the preceding completed latent rather than a lossy gallery image.
Regular untagged generations are left untouched. Named latent upscalers use the corresponding Forge interpolation and antialiasing modes.

## Install

Copy this folder into the Forge Neo `extensions` directory. The resulting path
should be `extensions/forge-multi-hiresfix/scripts/multi_hiresfix.py`. Restart
Forge completely. No separate Python packages are required.

Use a standard SDXL model, txt2img, batch size/count 1, Euler or Euler a, and the
same model, additional modules, RNG source and global settings as Timeline.
Paste the normal Forge generation metadata (or prompt and base parameters).
The extension intercepts tagged calls to Forge's processing entry point. If a
Forge build bypasses that hook, choose **Multi-Hiresfix (portable Timeline tags)**
in the txt2img Script dropdown. It is not necessary to tick native Hires fix when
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

The extension intercepts only numbered hires recipes, and reuses the generation
engine from Timeline, not Forge's stock second-pass sampler. Other extensions
that wrap Forge's processing or modify sample conditioning may be incompatible.
If reproducing a Timeline image, use the same settings and extension environment.
The existing native single-hires extension remains usable for untagged jobs.

## Verification and limitations

Run `python -m unittest discover -s tests` from this folder. Timeline's
`node tests/timeline.js` cross-checks the step positions, CFG values, noise
reseeds, pass dimensions and metadata against this compiler. The vendored
sampler is checked against Timeline's source. Real GPU equivalence and native
Forge UI hooking are not yet verified.

Currently supports SDXL txt2img, single image, Euler/Euler a, dimensions
64–2048, up to 32 hires passes. Img2img source assets, arbitrary interactive
prompt changes or CFG nodes, custom plugins, event reordering beyond the
standard tag order, and partial/branched latent restoration are not fully
replayable from these tags. The extension explicitly rejects unsupported
batch sizes, styles, variation seeds and override settings. GPU/driver/model
and settings differences can affect deterministic results.

On a Forge PC, verify by generating a Timeline recipe, importing its exact
metadata in txt2img, generating with this extension and comparing decoded
pixels (not file bytes). Test that a normal untagged generation is unaffected.


### Lumex replay
With the updated Forge Lum Experiment extension installed, the wrapper applies the original `<lumex:...>` tag to fresh base noise and `<lumrange:...>` / `<hr2lumrange:...>` ranges to the respective pass using the shared post-CFG luminance helper. Range timing uses executed steps within the pass. GPU equivalence has not yet been tested.
