# Local compatibility validation — v0.1.1

- Forge Neo production source: commit `47bd6806`; isolated source copy, separate data directory and localhost-only API.
- GPU: RTX 5070 Ti, 16 GB. PyTorch 2.14.0+cu130.
- Model: `loxsFurryLand_v50.safetensors`, SHA256 `a285b82e0250075eeec13d5e47f4ca9498031ef50f03e05d01218424aa44fe56`.
- Euler a / Automatic, CFG 5.5, CLIP skip 2, CPU RNG seed 123456789, 512x640, single image, no hires, no external LoRAs.
- Original v0.1.0: 12/12 unit tests passed. Four static-prompt GPU smoke tests completed; matched and exact each executed 40 transitions; the two 30-step baselines were byte-identical.
- v0.1.1: 14/14 unit tests passed. Actual CFG callback traced positive and negative embedding fingerprints at every evaluation in five GPU tests. Both prompt boundaries and terminal conditioning verified. Trace extension was test-only and is not installed in production.

| Case | Base steps | Executed evaluations | Initial conditioning | Final conditioning | Fallback |
|---|---:|---:|---:|---:|---|
| Scheduled baseline | 30 | 30 | 15 | 15 | None |
| Matched reset 15 to 5 | 30 | 40 | 15 | 25 | None |
| Exact reset 15 to 5 | 30 | 40 | 15 | 25 | None |
| Scheduled baseline repeat | 30 | 30 | 15 | 15 | None |
| Same-compute control, no reset | 40 | 40 | 15 | 25 | None |

The two untagged 30-step scheduled baseline PNGs have identical SHA256 `d9b9f70be4471429f3d7d567a42d4d7c41339de28ceb67e1b4e40b2d2968129b`. The same-compute control is recorded separately to avoid attributing the benefit of extra computation to the reset. The production config.json and ui-config.json hashes were unchanged after each isolated run. The production application was not launched or restarted. Tested only standard SDXL txt2img with Euler a; other samplers, refiner, hires, img2img, batch, LoRA networks and combinations with sampler-altering extensions need independent validation. Image quality was not established by this single-seed diagnostic.


## v0.1.2 absolute-strength destination

19/19 dependency-free tests passed. These include all 14 previous tests
and five new tests covering ordinary/fixed-step strength mapping,
rewinding before the active starting position, mixing absolute and
relative tags, explicit mode overrides, invalid strengths, and a mocked
sampler run with contiguous callback indices and exact VE injection.
The mock also checks that missing or inconsistent full schedules fail
explicitly. Integration follows the Neo img2img source's full
`sampling_sigmas` tensor and active suffix. No v0.1.2 live GPU inference
or hires/img2img end-to-end validation has been performed.
