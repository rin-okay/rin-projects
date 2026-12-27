# Portability validation — 2026-12-26

## Fixes

- Dispatch portable scheduled seed, advanced reset, numbered hires and img2img tags in native Forge UI and API without double-sampling or affecting ordinary native generations.
- Carry img2img source file/pixel hashes, base strength, resize and preprocessing mode through PNG metadata and pass transitions. Resolve the same saved input rather than the rendered output. Reject wrong sources and unsupported inpainting.
- Use the requested pixel resize for new img2img inputs; retain legacy latent preprocessing for existing saved recipes.
- Synchronize the standalone sampler with Timeline; add unit, compiler, workflow replay and live tests.

## Reproduction environment

Forge Neo 2.33 (47bd680689bfe1acfbae7716d15e3cd2ac1afca9), Python 3.13.15, PyTorch 2.14.0+cu130, RTX 5070 Ti 16 GB, one SDXL Illustrious checkpoint, CPU RNG, Automatic scheduler. The base size was 384×256; 1.5× hires size was 576×384. All tests used an isolated Forge and companion; no production files/settings were changed.

Run the live harness as described in [README](README.md#live-portability-regression). It compares the decoded RGB pixels (size and SHA-256), not file bytes, and compares original vs reimported Timeline latent SHA-256. Results below are from the initial matrix and eight additional cases, before the harness was consolidated into its portable CLI.

| Case | Native before | Timeline replay after | Native replay after | Original decoded RGB SHA-256 (first 12) |
|---|---|---|---|---|
| baseline | Pass | Pass | Pass | `98f02dfd9207` |
| seed-0 | Fail | Pass | Pass | `1422be7c987b` |
| seed-max | Fail | Pass | Pass | `6295b22654db` |
| seed-chain | Fail | Pass | Pass | `d00e7fee2ddc` |
| seed-euler | Pass | Pass | Pass | `51011ba0ce90` |
| reset-auto-matched | Pass | Pass | Pass | `f351e23dd048` |
| reset-auto-exact | Pass | Pass | Pass | `e42b648e2c68` |
| reset-shared | Pass | Pass | Pass | `8b849a2a71d2` |
| reset-seed-0 | Fail | Pass | Pass | `6ec1a0107e0d` |
| reset-seed-123 | Fail | Pass | Pass | `d81145c9a209` |
| reset-seed-change | Fail | Pass | Pass | `bf381f001667` |
| reset-custom | Fail | Pass | Pass | `2622f08000f7` |
| legacy-lum | Pass | Pass | Pass | `b52e3c1e5beb` |
| tonal-lum | Pass | Pass | Pass | `915fc4e1a8f6` |
| legacy-nearest | Pass | Pass | Pass | `5da46bfb3dff` |
| tonal-nearest | Pass | Pass | Pass | `6b22f0e76f33` |
| legacy-bilinear | Pass | Pass | Pass | `b5785530514c` |
| tonal-bilinear | Pass | Pass | Pass | `255c36cac982` |
| legacy-bicubic | Pass | Pass | Pass | `d902f940178b` |
| tonal-bicubic | Pass | Pass | Pass | `c0852c07156a` |
| range-flat | Pass | Pass | Pass | `30efea887172` |
| range-left | Pass | Pass | Pass | `5e3d301eeb54` |
| range-right | Pass | Pass | Pass | `0349f09c42b1` |
| range-top | Pass | Pass | Pass | `a08aa3886825` |
| range-bottom | Pass | Pass | Pass | `681b81fad702` |
| range-spotlight | Pass | Pass | Pass | `b3bffcaae7ed` |
| range-silhouette | Pass | Pass | Pass | `8e9ed873a136` |
| range-splotch | Pass | Pass | Pass | `51620ba53d72` |
| combined-hires | Fail | Pass | Pass | `15ad6fe1b213` |
| img2img | Fail | Pass | Pass | `fd4d347f42ce` |
| img2img-hires | Fail | Pass | Pass | `1a4f17dd0581` |
| img2img-combined | Fail | Pass | Pass | `92546054a436` |
| aspect-crop | — | Pass | Pass | `258c96bd4def` |
| aspect-fit | — | Pass | Pass | `84bd055e2b17` |
| aspect-stretch | — | Pass | Pass | `847c4b16df98` |
| seed-start | — | Pass | Pass | `4dcdcbf551f1` |
| seed-euler-baseline | — | Pass | Pass | `51011ba0ce90` |
| reset-shared-explicit | — | Pass | Pass | `1619cde34bc7` |
| lum-zero | — | Pass | Pass | `98f02dfd9207` |
| range-zero | — | Pass | Pass | `98f02dfd9207` |

**Totals:** before: Timeline 32/32, native 21/32. After: Timeline 40/40, native 40/40. Original Timeline latent digest preserved in 32/32 initial cases.

## Effect checks

- Mid-pass changes in Euler a affect the output and replay exactly; seeds 0 and 4294967295 are distinct. Euler (non-ancestral) has no per-step random draw, so mid-pass reseed matches the Euler baseline.
- Explicit reset noise seeds 0 and 123 produce different images; matched, exact, shared, custom recovery length and seed changes before reset replay exactly.
- Both initial luminance modes, all three splotch interpolations, seven range shapes and combined base/hires variants replay. Zero-effect luminance and range controls match the baseline.
- Crop, fit and stretch with a nonmatching aspect ratio produce three distinct images that all replay exactly.

## Native browser import

Uploaded the actual combined img2img/Hiresfix PNG to native Forge PNG Info, clicked Send to txt2img, left Script as None, then clicked Generate. Result: 576×384, exact decoded RGB SHA-256 `92546054a4364c90fbdf0d210eb24ae66208dc9623c665981dd9e3e1590b14e1`. The test server needed its temporary image-cache directory created before displaying the gallery; that was an isolated environment setup issue.

The raw native API infotext import parameter hit an independent Forge Neo core type error on this revision; the API matrix uses native PNG Info extraction and explicit generation fields, and the browser test uses the normal native metadata import workflow.

## Limits

The result is for the tested SDXL/CUDA configuration, not a guarantee for arbitrary models, devices, samplers, custom scripts, inpainting or unrecorded interactive edits. Keep the exact stored img2img source file for portability (the source is not embedded in output metadata). No release or merge is proposed.
