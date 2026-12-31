# Forge Timeline · mobile companion

Run a mobile web companion alongside Forge Neo. A pause finishes the current step, saves the noisy latent to CPU RAM, decodes a preview, and ends the Forge job. While paused, Forge can handle another job. Select the original checkpoint repeatedly to try alternative continuations.

## Mobile workspace and generation controls

Timeline uses Forge Mobile’s Rin Neon palette and a 16px effective minimum font for text fields, prompts and selectors on touch devices, including at reduced UI scale, to avoid iPhone focus zoom. Timeline-specific event colors remain distinct. Prompt opens first. Timeline is the second tab, followed by Params, Sliders, Panels and Browser. Tap the tab bar to change pages; horizontal swipes do not switch tabs. Params includes collapsible img2img and Hiresfix settings. Panels remembers the selected page separately for txt2img and img2img. Restart Forge after updating the bridge.

* **Model** lists Neo presets, checkpoints, VAE/text encoders, diffusion storage types and compatible configured Quicksettings. Refresh rescans models. Apply to Forge changes the shared Forge configuration. Presets recall model choices without overwriting Timeline step counts or dimensions. Timeline sampling still requires a compatible SDXL checkpoint. Restore the original model and modules to resume an existing latent.
* **Extensions** appear individually in the picker for installed always-on scripts with supported scalar or choice controls. Enable a script and set its arguments before generating. The PC receives those values with the plan and snapshots retain them. Use Settings → Disable all extension panels if a script was removed. Docker Manager, custom Gradio widgets, file inputs, dynamic callbacks and selectable scripts are excluded. A listed script may still depend on native processing that Timeline replaces, especially for img2img and hires. Extension arguments are not automatically portable in image metadata.
* **Settings** includes UI scale, LoRA slider bounds, the collapsed dock generation button, prompt tools, Forge style insertion, hires prompt and panel placement, and a session log of the latest 20 processing times. Export/import transfers Timeline UI preferences only. Existing memory and comparison tools remain here.

Resume starts with the configured seed or continues the active generation. When idle, New rolls a seed unless the Params seed lock is enabled, opens the corresponding seed collection and keeps older collections available in Tabs. Params also has a width/height swap and a seed reset button: reset unlocks the seed and sets it to -1 for a fresh request, or allows the next New to randomize without changing a completed image. Timeline → Checkpoints & branches keeps up to ten previous checkpoints, newest first. Restoring one opens its saved recipe and sampler state. When idle, New checkpoint saves an editable copy of the current workspace, including unsaved timeline and prompt edits, sharing its saved latent without altering earlier gallery entries. While generating or queued, it instead duplicates the selected saved gallery entry. A paused latent with no gallery entry can be saved directly with the same button. Nodes added at the current executed/scheduler boundary are ordered after completed events and remain pending through checkpoint duplication and restoration. Sampling resumes from the existing latent; a luminance range starting at completed step 17 can influence sampling step 18 onward. Manual and scheduled checkpoints appear in the gallery as distinct thumbnails with a diamond marker. Checkpoints at the same step can retain different future timelines. Seed tabs occupy the entire bar above the preview. Tap a completed checkpoint node to restore that node’s saved latent and timeline. The PC binds each scheduled checkpoint event to its actual latent ID before continuing, including during disconnected runs. Hold a gallery thumbnail and choose Duplicate to branch. Keep the same model and additional modules loaded.

At completion, use Panels → Add steps to reintroduce noise and denoise to zero, or Hiresfix in the dock to start the configured hires pass immediately. One-tap Hiresfix appends a pass to any completed image, including a previously upscaled result. After completion, Params shows editable Next Hiresfix settings for the pending or newly appended pass, without altering any completed pass or gallery checkpoint. Choose the upscaler from the native dropdown populated by Forge’s registered pixel and latent upscalers. Imported upscaler names are preserved. Render current is available in Panels. The Timeline and its passes are always expanded. The dock gallery puts the newest image at the right. Only explicit manual/scheduled checkpoints and renders create thumbnails (including completed passes and Render current). Ordinary previews and pauses update only the large preview; legacy preview-only thumbnails are removed on load. Every new gallery entry
now stores an immutable generation snapshot at the exact point it was added.
Tap a thumbnail while idle to restore its seed, prompt, passes, cursor,
scheduled events and Forge latent/RNG state in the current tab; later images
remain available for moving forward again or making a different continuation.
Tap the dock preview to browse in a full-height, pinch-zoomable viewer. Tap the image or its black margins to close it (long-pressing to save, horizontal swiping, and pinching do not close it). Swiping or
using the arrows between gallery checkpoints restores the selected history
while keeping the viewer open and preserving zoom and the normalized image position for comparisons across resolutions; Remove is beside the original format badge.
During an active run, gallery navigation is browse-only until paused. Existing manual checkpoints remain unchanged and
independent; individual gallery removal does not delete them. The gallery and viewer show the selected seed only.
Older gallery entries without a saved snapshot, or images whose Forge latent
has expired, are image-only and cannot restore a timeline. Browser uses the whole workspace. The Tags button folds the prompt action chips to enlarge the editor and remembers its setting. On touch devices the prompt takes the available viewport only when the on-screen keyboard actually reduces it; dismissing the keyboard restores the dock even if the prompt is still focused.

**Phone saving — fixed (user confirmed).** Preview and lightbox continue to use the original metadata-bearing WebP.

### CFG mix (experimental)

After updating, restart Forge and the companion, then refresh Timeline. Enable **Settings → Enable experimental nodes**, then choose **Add node → CFG mix (experimental)** on a base or hires pass. Position counts completed sampling steps in that pass, including recovery steps. Position 16 and duration 4 affect updates 17 through 20. Windows cannot overlap. The scheduled CFG resumes automatically.

The node replaces the CFG prediction with `x + a*(u - x) + b*(c - u)`. Here `x` is the current latent, `u` the negative or unconditional prediction and `c` the positive prediction. Both weights accept −30 through 30. Guidance is an absolute weight.

| Reconstruction a | Guidance b | Effect |
| --- | --- | --- |
| 1 | 7 | Standard CFG 7 for a single unweighted conditioning |
| 1 | −7 | Reverse guidance only |
| 0 | 7 | Guidance only |
| −1 | −7 | Reverse both prediction terms relative to CFG 7 |

Try one step with Euler from a saved checkpoint. Reversing the prediction can cause artifacts. Sigma still advances, ancestral noise still applies and multistep history carries over. The mix overrides custom CFG combiners during its window and uses the raw predictions before post-CFG hooks. Save the Timeline workspace to retain these nodes. Prompt-only metadata does not include them.

### Denoise prediction strength (experimental)

Enable experimental nodes in Settings and add **Denoise prediction strength** on either pass. Pick a position and duration in executed steps, with a multiplier from −10 to 10. The node replaces the guided denoised prediction D with `x + m*(D - x)`, after CFG and existing post-CFG hooks. A multiplier of 1 preserves normal prediction, 0 returns the current input latent, and −1 reverses the prediction displacement. Values above 1 amplify it. The sigma schedule and ancestral noise draws continue normally. A multistep sampler retains prior predictions, so 0 does not guarantee a frozen latent. Try Euler first.

Prediction strength can overlap CFG mix, in which case it scales the result of the mix. Two windows of the same type cannot overlap. Both node types are opt-in (disabled by default); existing nodes remain visible and editable but have no effect on new/resumed submissions when disabled. Already submitted work retains its settings. Workspace saves retain the nodes; prompt-only metadata does not.

### Performance and validation

The PC groups compatible segments inside one processing job. Native schedules, CFG changes, reseeds and resets can share the same request. Explicit checkpoints, previews, pauses, renders, changes to resolved conditioning and pass transitions can still split a job. Panels → Use segmented sampler for comparison disables grouping. The Forge console reports per-job processing and export time. Compare warmed runs with identical seeds, model, RNG source, sampler, settings and extension configuration. Compare decoded pixels separately from file metadata.

Run `python verify.py --grouped` on the Forge PC, then repeat with `--sampler Euler`. This spends 50 sampling steps and nine record slots per invocation. It compares the final latent of eight segmented requests with one grouped request for a 21-step schedule expanded to 25 steps. Wall timings include a polling delay. This is a Timeline comparison only. Native Forge and Mobile comparisons, actual GPU timings and device-specific gestures require live testing.

The bridge reconciles workspace references when a run starts. Unreferenced managed states can release their latents while retaining up to 96 image-only records separately in RAM. Gallery snapshots, active and archived checkpoints and tabs share the
96 latent slots. A gallery snapshot keeps its backend state protected until
removed or evicted with its seed collection. The PC pins
the first new-seed preview even if the browser is disconnected. Clearing or
removing images releases gallery-only references without affecting ordinary
checkpoints or the active generation. The companion saves gallery and checkpoint snapshots together on the PC. Restarting Forge clears both backend caches; the saved UI snapshot alone cannot restore a latent.

## Portable multi-Hiresfix recipes

Timeline writes numbered instructions into the master positive prompt automatically
when Hiresfix is enabled, a pass is appended, or its parameters change:

```
<hr1fix:1.5:0.25:24:5:upscaler=Latent>
<hr2fix:1.2:0.2:15:6:upscaler=Latent>
<hr2reset:0.4:0.2> <hr2seed:12345:0.5> <hr2cfg:6,0.5:4>
```

The four positional arguments are upscale, denoising strength, steps and CFG.
Optional `upscaler=` (URL-encoded name) and `seed=` carry per-pass settings.
Unnumbered `hrreset`, `hrseed` and `hrcfg` remain aliases for pass 1. Reset
tags also accept `:steps=5` (custom recovery count) and `:seed=123`
(explicit reset noise). Existing native first-hires metadata is synchronized
rather than required to define later passes. Paste numbered tags into the
positive prompt and leave the editor to apply them, or import standard metadata.
Use Params / Timeline to disable or remove a pass; completed passes are not
intended to be edited retrospectively.

Image exports retain standard Forge parameters and literal tags for the pass
prefix that produced the image. A base render excludes future hires passes;
each completed hires image includes the passes through itself. The alternate
[standalone Forge Neo extension](../extensions/forge-multi-hiresfix)
consumes the same tags without Timeline or its companion. Install the current
Multi-Hiresfix and sister extensions (Sigma Reset, Lum Experiment and CFG
Scheduler) in Forge Neo. Replay supports one SDXL txt2img or img2img image at
a time with Euler, Euler a or DPM++ 2M. Model, additional modules, RNG source, sampler and
global Forge settings must match. Mid-pass seed changes affect ancestral
noise in Euler a. Euler and DPM++ 2M use the new seed only when another
operation draws noise, such as a sigma reset.

New img2img exports include a `tlimg2img` source tag containing the original
input's file and decoded-pixel hashes, base denoising strength, resize mode
and pixel/legacy latent preprocessing mode. It is an instruction, not prompt
conditioning. The original input is **not embedded** in the result image.
The same Forge account can reuse the saved input automatically through
Timeline metadata import or native PNG Info → Send to txt2img → Generate
with Script set to None. For a different PC, keep the exact saved source file from
`~/.rin-forge-timeline/img2img/<file-hash>.img` and copy it into the receiving
account's same directory. This is the actual input used by Timeline; the
mobile picker may downsample and JPEG-encode an uploaded original. For native
img2img you can also attach that exact source (renamed with its image format
if needed). Native replay verifies its decoded pixel hash and rejects
mismatched inputs rather than substituting the output image.
Crop, fit and stretch now perform the requested pixel resize for new inputs;
legacy metadata with an existing source keeps the former latent resize path.

### Live portability regression

On Forge Neo 2.33, an SDXL Illustrious model, CPU RNG and RTX 5070 Ti with
PyTorch 2.14.0+cu130, 40 recipes reproduced identical decoded pixels on both
Timeline reimport and native Forge (and identical latents within Timeline).
Before the portability fixes, the initial 32-case subset reproduced in
Timeline 32/32 and native Forge 21/32. All 32 original Timeline latent digests
remained unchanged after the fixes. A native PNG Info browser import of the
combined img2img/Hiresfix recipe also reproduced exact pixels.

To repeat these checks on an **isolated, idle** Forge and companion with the
same SDXL checkpoint and settings, run from this folder with Node 20+ and a
Python interpreter that has Pillow:

```sh
node verify_portability.js --forge http://127.0.0.1:7879 --companion http://127.0.0.1:7880 --results ./portability-results --python python
```

Use a new results directory, optionally add case names/prefixes (e.g.
`seed`, `range`, `img2img`); the runner saves actual PNGs, extracted metadata,
plans, native requests and JSONL comparison results. It uses Forge's PNG Info
API and explicit generation fields rather than the raw API `infotext`
argument, which has an independent type error on the tested Neo revision.
Start with empty test-server caches; do not run against a production job.
The runner releases only its own workspace latents once downloaded.

Arbitrary interactive prompt edits/CFG overrides, custom plugins, exact
branch ancestry, inpainting, and partial images are not fully portable;
imported metadata reconstructs a recipe, not a saved latent. Cross-device,
cross-model, other samplers and arbitrary third-party script combinations
have not been validated.

## Install

1. Extract the entire forge-timeline folder under your Forge installation's extensions directory. Verify that the resulting path ends in `extensions/forge-timeline/scripts/rin_timeline.py`.
2. Fully restart Forge Neo. Look for `[Timeline] Bridge ready` in the console. Choose a standard SDXL model in Forge. Start with a checkpoint that already works for normal txt2img.
3. From the extracted forge-timeline folder run `python companion.py` with Python 3.10 or newer under the same OS account as Forge. Windows users can double-click start-companion.bat. The companion uses the Python standard library. The extension uses Forge's installed dependencies.
4. Open the URL printed in the companion console. The default is port 7863. This leaves 7862 available for another app. No browser login is needed.

The LAN controller on 7869 is separate from Forge. The default Forge URL is http://127.0.0.1:7860. The extension mounts its own routes during app startup. No changes to Forge core or the existing timeline demo are required.

For a phone on a trusted private network, run the companion on the Forge PC with its LAN address, for example `python companion.py --host 192.168.0.43 --forge http://127.0.0.1:7860`. Open the printed link on the phone. Anyone on the permitted private LAN can generate images, read results or delete checkpoints. This uses plain HTTP. Keep both services off the public internet. Use loopback or an encrypted tunnel on untrusted networks. Forge authentication, subpath deployments and reverse proxies were not tested.

## Generate or import

The companion on port 7863 opens a blank workflow on first use. Paste a prompt or use Import metadata in the Prompt tab or generation settings. Upload image reads embedded Forge generation parameters from the original image (up to 32 MiB), fills the editable metadata box, and Convert to timeline applies it. Images without generation parameters leave the existing text intact. Importing creates a fresh, selected, blank checkpoint at step zero, in the seed tab matching the imported starting seed (a new tab if that seed is not already present). The original checkpoint and gallery remain unchanged. Press **Resume** to recreate the image from the imported settings; no sampling runs during import. Long-press a completed gallery render and choose **Import recipe**, or use **Import recipe** in the Browser image viewer, for the same behavior. Ordinary gallery selection still restores its saved state. **Import img2img** in the Browser instead uses the selected image as a new input. This imports settings without restoring a latent. When portable img2img metadata refers to a saved source, Timeline offers that input; otherwise copy the exact cached source into the receiving account before importing, or explicitly select a new img2img source to make a different image. Imported schedules and reset tags produce timeline events. Pauses, checkpoints and intermediate previews only occur when requested through nodes or controls. The final render is automatic.

### Moving existing workspaces to the PC

1. Finish active and queued jobs. If an older page reported **Gallery storage is full** or **Local storage unavailable or full**, leave it open. Do not refresh, clear site data or start another Timeline page yet.
2. Update the whole Timeline folder, including `workspace.js` and `workspace_store.py`. Restart **only the companion** under the same PC account and address. Leave Forge running to keep resumable latents.
3. For an old page with unsaved entries, transfer its in-memory state **before reloading**. Run the following in the console of that original Timeline page, or use it as a bookmark URL on a mobile browser that supports JavaScript bookmarks. This only loads code from the updated companion on the same address. Wait for **Verified on PC**. If it fails, keep the page open. This operation refuses to overwrite an existing PC workspace.

   ```text
   javascript:void(import(location.origin+'/workspace.js').then(()=>window.rescueTimelineWorkspace()).then(message=>alert(message),error=>alert(error.message)))
   ```

4. Reload in the original browser profile at the same address. With no unsaved entries, skip step 3. On first load, the app transfers the saved gallery, checkpoints, branches, archive, tabs, pins and selection. The companion keeps the initial migration snapshot separately. Timeline reads the transfer back and compares it before removing unchanged legacy browser keys. Check **Timeline → Checkpoints & branches** for **Saved on PC**. Repeat for other profiles with their own histories.

The companion uses `~/.rin-forge-timeline/workspaces.sqlite3` on the PC. Stop the companion before copying this database for backup. It includes private prompts and may include input data. The original migration snapshot is retained even if you delete individual entries later. Back up the output and input directories separately. Existing retention rules for new gallery entries, seed tabs and archived checkpoints still apply.

Each browser profile and origin keeps its own random workspace key in IndexedDB. Do not clear site data: losing the key disconnects that profile from its PC history. Only unsent or unconfirmed snapshots are queued in IndexedDB. The browser also keeps small UI preferences and run links. If a save fails, leave the page open for retries. Use one editing page per profile. A conflicting save is rejected rather than overwriting a newer revision. The companion accepts up to 128 MiB per uncompressed workspace request.

The database stores recipes, links and checkpoint state. It cannot recreate deleted files, lost browser-only edits after a refresh, or the live sampler state after a Forge restart. A missing image keeps its gallery record.

### Timeline output files

Timeline writes under `%USERPROFILE%\.rin-forge-timeline\outputs` on the Forge PC.
Its folders are separate from Forge's configured output directories.

- `txt2img` and `img2img` keep completed passes and explicit latent decodes.
  Each Hiresfix pass follows the original input mode. The final step at sigma
  zero already returns the final latent to Forge for decoding. No extra decode
  node is necessary. Imports and repeated Hiresfix passes no longer append
  one. Decoding a completed pass reuses its existing output. Explicit
  intermediate decodes still produce a separate file. Browser-only PNG
  copies for JXL and HEIF outputs live in `display` outside the image folders.
- `checkpoints` holds temporary previews by workspace. Timeline releases
  them when the last checkpoint, gallery entry, branch or active state using
  them is removed and retention is reconciled. Removing a seed never deletes
  a permanent output or a Favorites copy.

Use the same browser profile and Timeline address to keep the tab and gallery
index. After a Forge restart these images remain viewable, but the latent and
random generator state required for exact resume still live only in RAM.
Existing memory-only images are not retroactively recovered after a restart.

### Seed tabs

The top Tabs strip automatically groups gallery entries by starting seed.
Each cover shows the latest generated render, including later Hiresfix passes.
A copied checkpoint does not replace that cover. Scheduled noise seeds leave
the collection unchanged. The gallery and viewer stay within the selected
seed, while Browser still spans the whole workspace. A tab can show both
the running arrow and queued clock. Tap the selected tab again to reach
another active run in the same collection.

The five most recently created seed collections survive page reloads within
the same PC workspace. Reusing a seed does not change its age. The sixth
distinct seed evicts the oldest unpinned idle collection. Hold a seed tab
to **Pin** or **Unpin** it. Pinned tabs stay on the left, in creation order. Pins survive reloads and count toward the five
slots. If all slots are pinned or busy, unpin a tab or wait for a job to finish.
Hold and select **Delete tab** to remove an idle collection after confirmation,
including its checkpoints and timelines. Saved files are unaffected. Forge restarts still invalidate in-memory
latents. Saved image URLs remain viewable. Saved Favorites files are independent of eviction.

### Generate many

Hold **New**, enter 1–10,000 images and tap **Generate many**. The PC starts
one fresh seed at a time, even when the phone disconnects. Each image uses
the original recipe. An existing job finishes first and does not count
toward the requested total. The counter above **Stop** shows the current
image number. The last five seed tabs rotate as usual, with pinned tabs
taking priority. Completed outputs remain on disk.

**Pause** holds the batch. Edit the current checkpoint or a copy and tap
**Resume** to continue that image. Later images use the original recipe.
Explicit Pause nodes also wait for Resume. With **Always pause before hiresfix**
enabled, each image pauses at the end of its base pass and the next seed
starts automatically. Select a retained seed tab and tap **Resume** to
continue that image into Hiresfix. **Stop** cancels the remaining batch
and asks the current image to pause at a step boundary. A paused batch keeps
the Stop button until stopped or completed. Errors end the batch. Restarting
the companion clears its in-memory queue.

### Editable branches and PC-owned queue

New immediately adds a blank gallery slot. Hold it and choose Duplicate or
tap New checkpoint to edit a copy of the starting recipe before any image
exists. Previews and pauses refresh the thumbnail in place while Duplicate
still copies the starting settings. The first saved checkpoint or render
replaces the temporary thumbnail and makes the slot restorable.

Hold an existing restorable checkpoint/render thumbnail and choose Duplicate
to create an independent checkpoint and editable timeline within the same seed tab. This works
during sampling and does not pause the original run. The rotating arrow
marks the running branch; a clock marks a queued branch. Selecting that
branch locks its settings. **New** opens a fresh seed tab and queues a
step-zero run with the selected recipe, even when the source seed is locked.
The original tab retains its lock and progress. If all five tabs are busy
or pinned, **Queue full** appears and the selection stays put. Select the copy to edit its future timeline or
prompt, then Resume or New to submit its immutable recipe. Forge still runs
one sampling job at a time; the PC companion owns a FIFO queue (up to 12
waiting runs) and advances it at completion or an intentional pause, even
if the browser disconnects. Existing latent constraints still apply to
edits of a partially sampled image. Global model changes and manual latent
decoding wait until the worker is idle.

A render or scheduled checkpoint from the selected branch becomes its live
preview. New gallery results from another branch get an unread outline and
never replace the selected branch's editor or preview. Selecting or viewing
them clears the outline. Branch links survive browser reloads while the
PC companion is running; its in-memory queue and Forge latents do not
survive a service restart.

Pause finishes a sampler step. Enable Always pause before hiresfix in Settings to stop on the completed base latent before the hiresfix transition; Resume continues into the next pass. Wait until Sending… changes to Pause. The PC now runs every segment through the next intentional pause or completion. You can switch apps, lock your phone, or close the page. Reopening the same address or returning to Safari reconnects to the companion and catches up on progress, previews, renders and checkpoint events. Resume submits the edited remainder. Keep Forge and the companion running. The companion retains the latest run in memory and saves tabs, gallery and checkpoint history on disk. A PC restart or service restart interrupts execution. The dock preview displays the latest decoded denoiser prediction. Render current performs a full VAE decode of a copy of the saved noisy latent and adds the result to the gallery without advancing the sampler or changing its RNG. Remove in the viewer removes only the selected gallery entry without deleting browser renders or manual checkpoints. Save copies the active preview’s original encoded image (including native metadata) to Forge Neo’s manual Save / Favorites directory (outdir_save). Timeline files have a tl- prefix and a full record ID, with -latent for full latent decodes. Repeated saves of identical bytes do not create duplicates; existing different files are never overwritten. JXL/HEIF use PNG display copies for browser compatibility while Favorites retains the selected format. WebP images in the preview, lightbox and original image link use the same file bytes, including Forge's configured metadata. On iPhone, press and hold the preview image to use Safari’s native image menu. Image endpoints support HEAD and byte ranges for native image clients. If Save to Photos fails, open the original image link in the image viewer header to access the original image directly, and use the native browser image menu. The browser contains session renders and is initially empty. It does not scan Forge's output directories.

## Verify with an actual model

Keep Forge idle with at least four free record slots. Run `python verify.py` from this folder. Use the same --forge option as above for another port. Run again with `python verify.py --sampler Euler` to test Euler separately.

Each test spends 75 sampling steps across four jobs. It compares the SHA-256 digest of the final latent from 30 uninterrupted steps with 15 followed by 15 resumed steps, then checks that a second continuation with changed conditioning differs. The test returns a nonzero status on mismatch. A match is specific to that model, environment and configuration. GPU kernels, global callbacks and Forge settings can affect reproducibility. The UI comparison panel also shows the hashes of final results.

## DPM++ 2M

Choose **DPM++ 2M** in Params for the base pass or override the sampler in a Hiresfix node or the Next Hiresfix panel. Leaving the Hiresfix sampler blank inherits the base selection. With this sampler, Automatic uses Karras in Neo. A pass can also use an explicit scheduler.

Timeline preserves the preceding denoiser prediction and its sigma for multistep updates. A paused 2M pass therefore keeps one extra latent-sized prediction in CPU memory. Pausing, adding checkpoints and splitting a pass for CFG edits retain that history. Sigma rewinds and new Hiresfix passes start fresh. The predicted image stays separate from the multistep estimate.

For a live check, use `python verify.py --sampler "DPM++ 2M"` and repeat with `--grouped`. The portability harness accepts the case prefix `dpmpp2m`. These cases are additions to the earlier GPU test results.

## Implementation and scope

- Target source is [Forge Neo](https://github.com/Haoming02/sd-webui-forge-classic/tree/neo). The bridge registers /rin-timeline/v1 on Forge and uses its normal queue lock. A generated key lives in the user's home directory as .rin-forge-timeline-key. To rotate the bridge key, stop both processes, delete that key file and restart both.
- One standard SDXL image at a time with Euler, Euler a or DPM++ 2M. Neo processes base prompt schedules and extra networks, including zero-weight LoRAs. Hypernet tags require a registered Forge provider. Timeline resolves manual prompt overrides, hires schedules, CFG and reset tags. Base exports use the master prompts, base CFG and reset information with Forge’s actual model and network hashes. Unsupported extension tags must be removed. Use installed model resources. Select the checkpoint in Forge.
- Img2img encodes the source with the VAE. Latent hires interpolates the completed base tensor. Named upscalers process the decoded image. Both passes use a strength-adjusted sigma path on the selected schedule and can differ from stock Forge. The graph estimates sigma until the first segment reports the Forge grid. Each processing request incurs conditioning and decoding overhead.
- Each request builds fresh conditioning. The sampler instance runs Neo's selected sampling function on successive pairs of sigmas with the absolute step index. The noisy latent after the update is retained separately from the denoiser prediction used for the preview. The prediction is from the last evaluation, so it is only an estimate of the finished image. On resume Forge prepares a normal initial tensor, which is replaced with a copy of the saved latent before the first resumed evaluation. Resume uses the saved tensor.
- Euler uses zero churn. Euler a uses Neo’s eta, noise multiplier and image RNG after the initial latent draw. Automatic resets share this stream and skip zero-amplitude reset draws. Checkpoints restore the generator state. Match the original Forge RNG source, model, networks and global settings before comparing results.
- The bridge checks model identity, additional modules, shape and sigma schedule before continuing. A mismatch requires restoring the original setup. Other global settings are not frozen. The companion allows only one active segment. Up to 96 shared records (managed in Panels → Forge memory) are held in RAM. Restarting Forge clears them. Images can preserve settings when Forge metadata is enabled, but cannot restore latent checkpoints.
- Stop the companion with Ctrl+C. Disable the extension and restart Forge to remove its routes.

## Local tests

Run `python -m unittest discover -s tests`, `node tests/workspace.js` and `node tests/timeline.js` from this folder. The last command uses a simulated bridge and DOM and calls Python to exercise the companion worker. Use verify.py to test the actual Forge sampler.

## LAN Controller integration

The updated Forge LAN Controller derives Timeline's install path from the
existing Forge service, checks the Timeline directory in
`rin-okay/rin-projects` on GitHub, and starts the companion on port 7863.
Use its Open Timeline link or open port 7863 directly. No browser login is needed. If the
Forge bridge changes, stop Timeline, restart Forge, then start Timeline.
Restarting only the companion leaves latent checkpoints in the Forge process.
Stopping/restarting Forge clears those checkpoints.

## Set sigma

In a noise node, select **Target type → Set sigma** and enter a positive value such as `0.35`. The prompt form is `<reset:12:sigma=0.35>` for the base pass or `<hrreset:12:sigma=0.35>` for the first Hiresfix pass.

At a sampling boundary, a lower or equal target uses the current latent directly. A higher target adds the noise needed to reach the new level. The next model evaluation uses the entered sigma. Timeline scales the remainder of the actual Forge schedule down to zero, keeping later nodes at their scheduled positions. A new sigma reset replaces that scaling. Multistep samplers start fresh history at the change.

At step zero this sets the initial noise scale. At the end of a pass, specify a recovery length, for example `<reset:30:sigma=1.25:steps=8>` on a 30-step pass. The default end-of-pass recovery is six steps. Update and restart both Forge and the companion before using this option.

## Change seed

Use `<seed:12345:0.5>` in the positive prompt to reseed future noise at the halfway position of the original base schedule. Use `<hrseed:4321:8>` in the positive or hires positive prompt for position 8 of hires fix. Integers represent positions, decimals from 0.0 to 1.0 represent fractions rounded to the nearest position. Each node fires once per pass. Use + Node → Change seed to insert a tag or tap its button to edit it.

Seeds range from 0 through 4294967295. The initial image seed stays unchanged. Euler a draws from the new stream beginning with the next stochastic step. Euler and DPM++ 2M only show a difference on a later noise injection. Automatic independent reset seeds derive from the active seed and event position. Shared mode consumes the current stream. An explicit injection seed overrides either for that reset. Use the ordering arrows when two events share a position. Hires starts a separate stream. Checkpoints preserve the stream and any pending changes.

## Custom nodes

Timeline loads trusted JavaScript from `nodes/<name>/node.js` and `~/.rin-forge-timeline/nodes/<name>/node.js` on the companion computer. On Windows use `%USERPROFILE%\.rin-forge-timeline\nodes\<name>\node.js` for personal nodes that survive controller updates. Use lowercase folder names with letters, digits and underscores starting with a letter. Bundled folders take priority. Refresh the page to discover changes. Only install code you trust, since scripts run with the app's full browser permissions.

See [the seed implementation](nodes/seed/node.js). For example, save this as `inspection/node.js` in the personal nodes folder.

```js
(window.timelineNodes ??= []).push({
  type: 'inspection', title: 'Inspect', badge: 'inspect', color: '#ffbb66',
  field: 'Pause every N visits', min: 1, max: 20, defaultValue: 1,
  label: value => 'Inspect every ' + value + ' visits',
  run({value, state}) {
    state.visits = (state.visits || 0) + 1
    return {preview: true, pause: state.visits % value === 0}
  }
})
```

Use `<inspection:2:5> <inspection:2:10>` to preview twice and pause on the second visit. The app supplies a numeric editor, tags with an optional hr prefix, prompt buttons and timeline ordering. The browser evaluates hooks when New or Resume prepares the plan up to the next pause. Use pure hooks and return effects. Future sigma values use the planned grid and can be estimates before Forge supplies the real grid. The run hook receives value, pass, step, position, sigma and JSON-compatible per-type state that persists in checkpoints for this pass. It can return reseed, cfg, pause and preview. The first API supports integer-valued scheduled actions. Raw latent access, custom Python hooks and custom plot curves are outside this API. Existing built-in nodes continue to run in the core.

### ControlNet and Lum Experiment

Restart Forge after updating. In Panels → ControlNet, select a pass, enable it, attach an image (PNG, JPEG or WebP under 8 MB and up to 16 megapixels is uploaded directly; other browser-decodable or oversized images are converted to JPEG), and choose a compatible SDXL control model and preprocessor. Use None for an already prepared map. The panel follows the native ControlNet layout: control type filters, preprocessor/model dropdowns, sliders with editable values, a dual-handle Timestep Range, mode radios and a detected-map preview. One reference unit is supported per pass. The preview is for inspection; masks and pose editing are not yet supported. Pixel Perfect, resolution, thresholds, weight, resize mode and control priority use Neo’s integrated ControlNet. Installing ControlNet Seed Tools adds its preprocessor seed and the per-image variation checkbox. The reference is normalized to RGB PNG and retained under `~/.rin-forge-timeline/controlnet/` until manually deleted. Identical references share a file.

ControlNet uses the regular timeline add and remove nodes at its guidance boundaries. Tap either node to edit the corresponding position or use Add node → Add/Remove ControlNet. Start 3 and stop 10 runs after three completed scheduler steps through the tenth update. The stored fractions scale when the step count changes. Sigma resets revisit the window, and a resume uses the restored scheduler position. Exact steps require Neo’s standard ControlNet linked control. Disable exact steps for native percentage timing or adapters without that interface. Each Forge job rebuilds conditioning, so use deterministic preprocessors or a prepared map for comparisons.

Panels → Lumex uses the installed Forge Lum Experiment extension’s lumex_core, with its native slider ranges, injection mode, splotch settings and reference/influence preview. Apply writes its tag into the positive prompt. You can also enter a tag such as `<lumex:mode=tonal:lum=0.2:strength=1>` directly. Only a fresh txt2img pass changes initial noise. Existing latents, resets, img2img and hires passes skip the transform.

Timeline → Add node → **Luminance / noise manipulation** exposes the same initial Lumex controls at step zero and a second **Executed step range** mode. Existing positive-prompt Lumex tags appear as initial nodes. An interval uses an exclusive end and a smooth quarter-length rise/fall, with adjustable gain, global or directional tint, and the same seeded splotch controls. Example:

```text
<lumex:mode=tonal:lum=-0.2:strength=1>
<lumrange:from=6:to=23:gain=0.6:shape=left:mode=tonal:lum=0.5:strength=1>
```

Intervals follow the **executed step clock within each pass** (including sigma reset steps), not the scheduler position. The range adds VAE-calibrated offsets to the post-CFG denoised estimate; it does not replace the latent, draw fresh noise or alter the RNG. It is evaluated in the PC-owned sampler, with no mandatory decode/request boundary. A paused run prepares the same deterministic map and continues at its restored executed step. Both tags are retained in prompt metadata. Install/update Forge Lum Experiment alongside Timeline to replay the range in native Forge txt2img. Ranges also work on img2img and Hiresfix passes; Timeline uses numbered tags such as `<hr2lumrange:from=3:to=15:gain=0.6:mode=tonal:lum=0.4>`. Update the standalone Multi-Hiresfix extension to replay numbered passes in native Forge. Initial noise injection remains limited to fresh base txt2img. Exact GPU equivalence is not yet verified.


Timeline imports native Neo `ControlNet 0`, `ControlNet 1`, etc. infotext, including the native Hr Option (Both, Low res only, High res only) and optional ControlNet Seed Tools fields. Native imports use native percentage timing, not rounded exact scheduler steps. A native Both unit is copied to the base and first hires pass; attaching the missing reference to either also attaches it to the other if still empty. Native image metadata does not include reference pixels: reattach the original reference before generating. Timeline currently supports one unit per pass; imports with overlapping units report an error instead of silently discarding conditioning.

Timeline writes the native numbered ControlNet fields and Seed Tools fields into exported image metadata, based on the full base/first-hires recipe rather than the last Forge segment. Different units on base and hires are exported as Low res only and High res only. A supplemental `Timeline ControlNet` field retains exact scheduler windows, reference hashes and additional hires-pass settings without triggering Neo's native ControlNet field parser. Legacy `ControlNet Timeline` metadata remains importable. On a different PC, reattach the same image or copy the reference directory. Native Forge alone cannot reconstruct exact scheduler timing or repeated hires overrides; the standalone Multi-Hiresfix extension does not replay these integrations.

### Restoring generation inputs

Import metadata → Upload image shows thumbnails for saved img2img and ControlNet inputs. Leave **Import img2img input** checked to restore the original source. Uncheck it to use the uploaded render as the new img2img source while keeping the ControlNet references. If a source is missing, the importer identifies it. For an uploaded img2img render without a recoverable source, the render itself becomes the input. Missing ControlNet references must be reattached in Panels.

Timeline stores the exact img2img bytes used for generation under `~/.rin-forge-timeline/img2img/` and normalized ControlNet inputs under `~/.rin-forge-timeline/controlnet/`. Output metadata carries SHA-256 references, not the source pixels. The img2img reference and resize mode follow the base image through resumes and repeated hires passes. Identical inputs share a file within each directory. These files persist until manually removed. Copy both folders when moving to a different Forge PC. Anyone with access to the companion and the matching hashes can request previews. Older renders without img2img hashes cannot recover their original source.

### ControlNet memory during Timeline sampling

Neo normally loads the UNet and ControlNet together and applies the guidance range while sampling. For a single standard ControlNet on a cloned UNet, Timeline now checks every scheduled position in the current request, including reset segments. Exact-step requests with no active updates skip GPU attachment. Otherwise the model stays available through its last scheduled use and can then offload before the remaining steps. Native percentage timing keeps Neo's sigma gating through sampler completion. Preprocessing can still run in either mode.

On supported CUDA configurations Timeline requests at least 2 GiB of estimated sampling headroom, counting Neo's existing reserve and minimum UNet estimate. This is a request-local placement hint. Actual free VRAM can be lower, and partial model loading can trade speed for memory. Timeline respects the patcher's offload device and leaves specialized adapters and chained controls on their native path. Look for the ControlNet reserve, skipped attachment and offload messages in the Forge console.
