# Forge Timeline · proof of concept

Run a mobile web companion alongside Forge Neo. A pause finishes the current step, saves the noisy latent to CPU RAM, decodes a preview, and ends the Forge job. While paused, Forge can handle another job. Select the original checkpoint repeatedly to try alternative continuations.

## Install

1. Extract the entire forge-timeline folder under your Forge installation's extensions directory. Verify that the resulting path ends in `extensions/forge-timeline/scripts/rin_timeline.py`.
2. Fully restart Forge Neo. Look for `[Timeline] Bridge ready` in the console. Choose a standard SDXL model in Forge. Start with a checkpoint that already works for normal txt2img.
3. From the extracted forge-timeline folder run `python companion.py` with Python 3.10 or newer under the same OS account as Forge. Windows users can double-click start-companion.bat. The companion uses the Python standard library. The extension uses Forge's installed dependencies.
4. Open the complete URL printed in the companion console, including the temporary key after the #. The default is port 7863. This leaves 7862 available for another app. The browser stores its key in session storage.

If Forge runs on port 7869 use `python companion.py --forge http://127.0.0.1:7869`. The default Forge URL is http://127.0.0.1:7860. The extension mounts its own routes during app startup. No changes to Forge core or the existing timeline demo are required.

For a phone on a trusted private network, run the companion on the Forge PC with its LAN address, for example `python companion.py --host 192.168.0.43 --forge http://127.0.0.1:7869`. Open the printed link on the phone. Keep the URL private. Anyone with it can generate images, read results or delete checkpoints. This uses plain HTTP. Keep both services off the public internet. Use loopback or an encrypted tunnel on untrusted networks. Forge authentication, subpath deployments and reverse proxies were not tested.

## First experiment

1. Leave 30 steps and Pause after 15. Press Generate. The preview appears after step 15 and a checkpoint thumbnail is added.
2. Leave the prompt unchanged and resume to End. Save the PNG. The Timeline PNG metadata contains the segment settings, model name and latent digest.
3. Select the step 15 thumbnail again. Change the prompt or CFG and resume. The source thumbnail remains available. The branch strip shows parent and child numbers.
4. To pause manually, choose End, start generation and tap Pause during sampling. The request is handled at the next completed update. If the last step is already finishing, the run completes.
5. New run keeps the displayed configuration and starts at zero. Rerun on a final result uses the displayed settings for the entire pass. It does not replay the branch history. Delete removes only the selected record immediately.

## Verify with an actual model

Keep Forge idle with at least four free record slots. Run `python verify.py` from this folder. Use the same --forge option as above for another port. Run again with `python verify.py --sampler Euler` to test Euler separately.

Each test spends 75 sampling steps across four jobs. It compares the SHA-256 digest of the final latent from 30 uninterrupted steps with 15 followed by 15 resumed steps, then checks that a second continuation with changed conditioning differs. The test returns a nonzero status on mismatch. A match is specific to that model, environment and configuration. GPU kernels, global callbacks and Forge settings can affect reproducibility. The UI comparison panel also shows the hashes of final results.

## Implementation and scope

- Target source is [Forge Neo](https://github.com/Haoming02/sd-webui-forge-classic/tree/neo). The bridge registers /rin-timeline/v1 on Forge and uses its normal queue lock. A generated key lives in the user's home directory as .rin-forge-timeline-key. Restarting the companion rotates the browser key. To rotate the bridge key, stop both processes, delete that key file and restart both.
- One image per job, SDXL txt2img, Euler or Euler a, Automatic or Karras. No hires fix, img2img, reset tags, LoRAs, extra script runner or multistep samplers. Use plain text prompts. Forge global callbacks may still run. Keep model and Forge options unchanged between segments.
- Each request builds fresh conditioning. The sampler instance runs Neo's Euler function on successive pairs of sigmas with the absolute step index. The noisy latent after the update is retained separately from the denoiser prediction used for the preview. The prediction is from the last evaluation, so it is only an estimate of the finished image. On resume Forge prepares a normal initial tensor, which is replaced with a copy of the saved latent before the first resumed evaluation. No preview image is re-encoded.
- Euler uses zero churn. Euler a uses eta 1 and noise multiplier 1 with a dedicated CPU random generator seeded from the image seed XOR 0x52494E. The generator state is restored for each continuation. Euler a results can differ from Forge's ordinary seed stream. Compare two companion runs.
- The bridge checks model identity, additional modules, shape and sigma schedule before continuing. A mismatch requires restoring the original setup. Other global settings are not frozen. The companion allows only one active segment. Up to 24 shared records are held in RAM. Restarting Forge clears them. PNGs preserve settings but cannot restore latent checkpoints.
- Stop the companion with Ctrl+C. Disable the extension and restart Forge to remove its routes.

## Validation performed before packaging

Run `python tests/test_sessions.py` for the included CPU tests. They exercise split sampling, RNG continuity, branching, pause requests, deletion, validation and concurrent job rejection with test doubles. The Neo Euler function bodies were also compared on NumPy stand-ins with an artificial denoiser. Both matched across the split. The client logic and HTTP relay were exercised with a simulated Forge worker and a Node DOM stub. No actual Forge GPU generation or mobile browser rendering was verified here. The live verification script is the acceptance check for your installation.

## LAN Controller integration

The updated Forge LAN Controller derives Timeline's install path from the
existing Forge service, checks the Timeline directory in
`rin-okay/rin-projects` on GitHub, and starts the companion on port 7863.
Use its Open Timeline link; it includes the per-launch session key. If the
Forge bridge changes, stop Timeline, restart Forge, then start Timeline.
Restarting only the companion leaves latent checkpoints in the Forge process.
Stopping/restarting Forge clears those checkpoints.
