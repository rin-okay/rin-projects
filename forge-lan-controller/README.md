# Forge LAN Controller

Windows 10 controller at `http://YOUR-PC-LAN-IP:7869`. Python standard library only; no pip packages, CDN assets, telemetry, account, password or internet service. Includes separate Forge and mobile process controls, file/folder management, ZIP import with replacement preview, file backups/restore, logs and process/port status.

## Install

1. Put this folder outside Forge and mobile, for example `C:\ForgeController`. Keep all files together. Use local NTFS folders, not network shares, EFS-encrypted files, symlinks or junctions. Keep the controller's folder, configuration and data outside the managed file folders.
2. Install or use an existing CPython 3.11 or 3.12 Windows interpreter. The controller needs no extra packages. A Forge venv interpreter can work if it has the standard library; a separate interpreter is easier to maintain. Python is a prerequisite, not bundled in this ZIP. Installation media and this controller can be transferred offline.
3. Complete Forge's own installation beforehand, including dependencies, models and extension dependencies. The controller does not install or update Forge. Prepare the mobile client using its own instructions.
4. In PowerShell, run (replace the interpreter path):

   ```powershell
   Set-Location C:\ForgeController
   & 'C:\Python311\python.exe' .\controller.py --init
   ```

   Enter existing Forge/mobile folders, this PC's private IPv4 address, the allowed subnet (for example `192.168.1.0/24`), and the existing mobile launch command. No controller password is requested. Reserve the PC's IP in your router/DHCP settings.
5. Review `config.json`, especially both launch commands. See the launcher notes below. Set a service's `autostart` to `true` if it should start automatically with the controller. Defaults are off.
6. In PowerShell **as administrator under the intended task account**, register the background task and private-network firewall rule:

   ```powershell
   .\Install-Background.ps1 -Python 'C:\Python311\python.exe'
   ```

   This creates a boot task using **S4U**, with limited privileges and no interactive token. Do not replace it with a Startup shortcut, `start`, `pythonw` on your desktop, or a task configured to run only when logged on. Those do not provide desktop isolation. Setup is a deliberate one-time administrative operation; routine controller operation does not launch consoles, browsers, input tools or dialogs on the active desktop.
7. Open `http://YOUR-PC-LAN-IP:7869` from another LAN device. The exact configured IP and port are required; hostnames are intentionally rejected. The Windows network must be classified Private. The controller does not open a browser itself.

Use a dedicated standard local account for stronger separation from the account playing games/watching videos. Grant it read/write access to the intended folders and access to Python/GPU drivers. Register its S4U task under that account; if using Task Scheduler manually, use “Run whether user is logged on or not”, “Do not store password”, and limited privileges. The account needs “Log on as a batch job”. Domain policy may prevent batch logon. S4U cannot use network-share credentials or EFS data. Avoid using SYSTEM or enabling “Run with highest privileges”.

## Forge launcher

The generated default calls the existing **webui.bat**, in the existing Forge folder:

```text
cmd.exe /d /s /c "webui.bat --skip-prepare-environment --skip-install --skip-version-check --api --port 7860"
```

This deliberately uses Forge's venv activation, Python selection and native restart loop, without duplicating their implementation or modifying the launcher. `webui.bat` forwards arguments to `launch.py`; the default `webui-user.bat` does not forward `%*` and resets `COMMANDLINE_ARGS`. Consequently, appending controller arguments to that user batch file would silently lose them on the upstream version.

If your `webui-user.bat` already contains the complete settings you need, replace the command with:

```text
C:\Windows\System32\cmd.exe /d /s /c "webui-user.bat"
```

No edits to that file are required. Its existing settings will apply, including any update/download actions. Alternatively keep the generated `webui.bat` command and copy custom `PYTHON`, `GIT`, `VENV_DIR`, `COMMANDLINE_ARGS` values into the service's `env` object in controller configuration. A `webui.settings.bat` in the installation may override environment values; review existing local launch conventions. Use full executable paths when possible.

The default serves Forge on loopback. Add `--listen` to the configured command if devices should connect directly to Forge on 7860; add `--api` if the mobile client needs its API. Exposing 7860 or 7862 needs separate Private-profile firewall rules scoped to your LAN. The installer opens only the controller's 7869 port. The controller is not a reverse proxy and does not change mobile/Forge authentication or networking. Do not enable `--share`, ngrok, tunnels, router port forwarding or UPnP mappings.

Forge source references: [upstream webui.bat](https://github.com/Haoming02/sd-webui-forge-classic/blob/neo/webui.bat), [webui-user.bat](https://github.com/Haoming02/sd-webui-forge-classic/blob/neo/webui-user.bat), [command options](https://github.com/Haoming02/sd-webui-forge-classic/blob/neo/modules/cmd_args.py). Local forks may differ.

## Mobile client

The earlier conversation did not identify a mobile project or its launcher. Supply **your existing command**, working folder and port (default 7862). For a batch file use a command such as `C:\Windows\System32\cmd.exe /d /s /c "run-mobile.bat"`. For a script use its own interpreter, for example `"C:\Mobile\venv\Scripts\python.exe" server.py --port 7862`, only if those options match that client. Node clients can use a full `node.exe` command or `cmd.exe` for an existing npm launcher. The controller does not invent a mobile client protocol or launcher.

A mobile client must be independently launchable. If its extension only runs *inside* Forge, independent lifecycle control requires a standalone mobile server supplied by that project. It cannot be separated by killing a different process. Forge and mobile must not auto-launch one another, otherwise independent control and port ownership become ambiguous. A standalone mobile server may keep running while Forge is stopped, but generation still needs its backend.

## Files and ZIPs

Select a folder, then use **Upload files** for one or several files, or **Upload ZIP** for an extension archive. Enable **Overwrite** to replace existing files. Replacements are backed up first. Files changed after they were inspected are rejected rather than silently overwritten.

For ZIPs, the controller validates all names and entries before changing anything, displays Add/Replace/Folder entries, and waits for **Extract**. **Remove ZIP's outer folder** handles archives containing a single enclosing directory; leave it off when installing a new extension folder. For example, upload an archive containing `my-extension/scripts/...` into Forge's `extensions` folder. For an update, browse into the extension and remove the archive's enclosing repository folder if appropriate. ZIP extraction replaces matching files; it does not remove old files absent from the archive. Stop the affected service while replacing executable extension files, then restart it after extraction.

The controller rejects traversal, absolute paths, alternate data streams, reserved Windows names, links, junctions/reparse points, hard-linked destination files, encrypted ZIPs, duplicate ZIP names and file/directory collisions. ZIP limits: 32 MiB compressed, 32 MiB per file, 256 MiB expanded, 2000 entries, bounded compression ratios. ZIP validation includes CRC checks. Extraction backs up replacements before writing, uses atomic individual file replacements, and attempts rollback if a write fails. It is **not a crash-atomic multi-file transaction**: a power failure or forced controller termination during extraction can leave a partial update. Backups remain available for recovery.

File names download their contents. File/folder actions include rename and delete; deleting a folder backs up its files first. Folder operations have the same 2000-entry/256-MiB limit. Large model libraries are outside these transfer limits and should be managed locally. Root folders cannot be renamed/deleted. No archive extraction executes extension installers. Backups are individual file versions, not whole-installation snapshots. Restoring a deleted file recreates missing parent folders. Backups have no automatic retention limit; remove obsolete versions locally from `data\backups` when appropriate. Copy that data folder elsewhere for disaster recovery.

Remote file callers are contained within configured roots, but local accounts must not concurrently replace directory components or backup metadata. This is not a sandbox against hostile local users. Only allow trusted accounts to write managed folders. Extension code can execute under the task account when Forge starts, so everyone allowed through the LAN subnet is effectively a controller administrator.

## Desktop isolation and process behavior

Process management fails closed unless the controller is in a **noninteractive Windows window station**. Merely hiding a console is insufficient. A service starts suspended with no console and hidden startup state, with stdin redirected to NUL and stdout/stderr redirected to its log. Before it executes, it is attached to an unnamed Windows Job Object with kill-on-close, no breakaway flags, and UI restrictions. If assignment or restrictions fail, the suspended process is terminated. Normal descendants inherit containment and the noninteractive execution environment. No desktop input automation, focus APIs, GUI automation or browser launching is used by the controller.

**Stop is a forced process-tree stop**, not a graceful API shutdown: current generation or writes can be interrupted. Restart stops that service then starts it. Closing/crashing the controller also kills its jobs; services do not survive controller shutdown. External listeners are shown separately and are never killed or adopted. Readiness is a TCP probe of `127.0.0.1:service-port`, not a guarantee that model loading or generation is healthy. If a service binds only to the LAN address, this loopback probe will not report it listening.

Noninteractive execution isolates ordinary GUI creation from the active desktop, including ordinary child processes. It is **not an absolute guarantee against arbitrary third-party code**: privileged code or extensions invoking interactive task/broker services can bypass ordinary process ancestry/session assumptions. Do not use launchers that invoke scheduled tasks, WMI process creation, elevated helpers, Explorer, browser automation or interactive brokers. GPU/driver resets and resource contention also remain outside focus containment. This implementation cannot honestly certify absolute isolation of unknown extensions without testing them on the target Windows installation. Use the dedicated task account and perform the checks below before relying on it during a game/movie.

Microsoft references: [task security contexts](https://learn.microsoft.com/en-us/windows/win32/taskschd/security-contexts-for-running-tasks), [window stations](https://learn.microsoft.com/en-us/windows/win32/winstation/window-stations), [Job Objects and child-process exceptions](https://learn.microsoft.com/en-us/windows/win32/procthread/job-objects).

## LAN and offline operation

The controller binds a single RFC1918 IPv4 address (or loopback), on port 7869. It checks the client subnet, exact Host and Origin, and a per-start CSRF token on writes. It makes no internet calls; its only outgoing connections are local service health probes. No authentication is provided, as requested. Anyone able to connect from an allowed subnet can read/manage the configured files and services. HTTP is unencrypted. Use a trusted LAN and a narrow subnet; do not expose this service to the internet or reverse proxy it publicly. Remove any pre-existing broad firewall rules that would undermine your intended scope.

Forge/mobile are third-party software. The default Forge skip flags avoid environment preparation and package installation. The controller also sets `HF_HUB_OFFLINE=1`, `TRANSFORMERS_OFFLINE=1`, `GRADIO_ANALYTICS_ENABLED=False`, and noninteractive Git prompting defaults. These do not firewall arbitrary extensions; install all resources beforehand. For strict prohibition of all internet traffic from Forge/mobile, enforce that on your network/router or dedicated Windows account/host policy. The controller can run offline using its installed code; startup updates require HTTPS access to GitHub api.github.com and codeload.github.com.

## Restart the controller from the page

Restart Controller asks for confirmation, then uses the separate on-demand S4U task registered by `Install-Background.ps1`. The page waits for a new controller session and reconnects automatically. Any Forge or Mobile process launched by the controller stops. Services with `autostart` enabled start again. For changes to just one service, its own Restart button keeps the controller available.

### Reset All

Reset All snapshots only controller-managed services that are currently running,
stops them in reverse dependency order, then starts Forge Neo, Mobile and
Timeline in that order (followed by other configured services). Each starts
only after the preceding service is listening on its configured port.
Stopped services stay stopped; unmanaged listeners are never killed. The
controller remains available and reports progress while the PC performs the
cycle, even if the phone disconnects. This runs the normal Forge update check
and does not restart the controller itself. Active generation and in-memory
checkpoints are lost when Forge restarts. A failure or readiness timeout is
reported; if Forge fails, the remaining companions stay stopped.

### Automatic controller updates

Every normal Windows controller startup (including Restart Controller and
PC boot) checks the main branch of rin-okay/rin-projects. The controller
downloads one pinned revision, validates the archive and tests Python imports
before replacing its source files, static UI and repository-supplied scripts.
Existing config.json, data/, local files absent from the archive and Task
Scheduler registrations are preserved. Updates do not run the installer.

The previous files and a recovery journal are kept in .controller-previous.
If a replacement fails, the changes are rolled back; an interrupted swap is
rolled back at the next startup. If GitHub is unavailable, the controller
starts using the installed version. The update status is shown next to
Restart Controller and logged in data/update.log. This checks source and
imports, not real Windows/GPU operation. Only use automatic updates if you
trust the repository and its main branch. To disable self-updates, set
"controller_auto_update": false in config.json.

**One-time migration:** stop the existing controller using Task Scheduler
or `Stop-ScheduledTask -TaskName 'Forge LAN Controller'`. Replace
controller.py and add self_update.py from this version in the same controller
directory; leave config.json and data/ intact. Start the existing task with
`Start-ScheduledTask -TaskName 'Forge LAN Controller'`. No task
re-registration is needed if the restart helper was already installed.
If the restart helper is missing, run Install-Background.ps1 as before.
Restart attempts are logged in data/restart.log.

## Logs, configuration and maintenance

Edit `config.json` locally and restart the task to change paths/commands/binding. `roots` maps UI names to file folders. Add separate roots for specific extensions if desired, or narrow the default Forge/mobile roots. Each service has `command`, `cwd`, `port`, `env` and `autostart`. The web configuration view is read-only.

Logs are in `data\forge.log`, `mobile.log`, `controller.log` and `audit.log`. The UI tails the latest 64 KiB. Service logs rotate when starting after exceeding 8 MiB; a continuously running noisy service can grow beyond this. Controller/audit logs rotate at 2 MiB at startup/on audit writes. Check free disk space for logs/backups.

```powershell
Get-ScheduledTaskInfo -TaskName 'Forge LAN Controller'
Stop-ScheduledTask -TaskName 'Forge LAN Controller'
Start-ScheduledTask -TaskName 'Forge LAN Controller'
# Remove the task and the controller firewall rule; retain files/data:
.\Install-Background.ps1 -Python 'C:\Python311\python.exe' -Remove
```

If the page is unavailable, inspect `data\controller.log`, task Last Run Result, batch-logon permissions, configured IP and Windows Private-profile firewall. Confirm no other process is using 7869. The web interface does not open at startup automatically.

## Validation

Portable tests:

```powershell
& 'C:\Python311\python.exe' -m unittest discover -s tests -v
```

Windows native smoke check (stop the controller first):

```powershell
.\Validate-Windows.ps1 -Python 'C:\Python311\python.exe'
```

This runs a separate noninteractive S4U task and records `data\windows-smoke-result.json`. It checks the station and creates a parent/child process tree inside the Job Object. It does not test Forge, mobile or foreground focus itself.

Target-PC acceptance checks:

- Verify a normal direct desktop launch of `controller.py` refuses process management; `--demo` is explicitly exempt only for UI/storage and cannot launch any processes.
- Run Windows smoke validation. Confirm the result passes and inspect any error before proceeding.
- While a game or video remains active, use a second device to start/stop/restart Forge and mobile separately. Check for visible windows, dialogs, browser activity or input/focus changes during launch, failure, shutdown and extension startup. Verify GPU availability and real generation in the noninteractive task.
- Upload a test extension ZIP; verify its replacement preview, overwrite backup, folder rename/delete and restore. Confirm invalid paths are rejected.
- Stop Forge and confirm mobile stays running. Stop the controller task and confirm managed descendants terminate. A manually started service should appear only as an external listener.
- Reboot, test startup without an interactive login, then disconnect internet while retaining LAN and repeat normal operations.

Development validation performed on macOS: 13 portable HTTP/storage/ZIP tests passed; browser checks covered the interface and file operations. Windows native launch, Task Scheduler, CUDA and desktop isolation have **not** been executed here. The provided Windows smoke script and acceptance checks are required target validation, not a claim of Windows certification.

## Timeline companion (port 7863)

This controller version adds Timeline alongside Forge Neo and Mobile.
No changes to your existing config.json are required. It derives the install
folder from the configured Forge service's cwd and uses the configured Forge
port. The companion uses the controller's Python and listens on the same
private LAN address as the controller, on port 7863.

### Upgrade an existing controller

1. Keep your existing config.json, data directory and Windows task settings.
2. Back up the controller directory, then replace the program files with
   this package's files (including static/ and timeline_update.py).
3. Run Install-Background.ps1 again with the same Python executable and task
   name as the existing installation to add the private-network firewall
   rule for 7863. Restart the controller using its existing Restart Controller
   button or the scheduled restart helper. This stops managed processes.
4. With Forge stopped, click Start on Timeline once to install its code if
   it has never been installed. If the companion cannot start until Forge
   creates its bridge key, start Forge, then start Timeline again. If Forge
   was already running when you first clicked Timeline, stop Timeline and
   restart Forge, then start Timeline.
5. Click Open Timeline on the service card. No browser login is needed. Access is limited to the trusted LAN by the firewall.

### Updates

Forge Start and Restart check the main branch of
https://github.com/rin-okay/rin-projects before launching Forge. One pinned
commit supplies Timeline and the installed Rin extensions forge-lum-experiment
and forge-multi-hiresfix. Optional extensions are updated only if their
folders already exist. No other extensions or Forge core are updated by this
mechanism. The controller has its own startup updater described above.

The controller validates the selected source files before replacing any
extension directory, preserves local files absent from the archive, and
keeps the previous installed directories in Forge's root under
.rin-extension-previous. Source files with matching paths are replaced.
A failed swap rolls back the batch; network or archive errors fall back to
installed versions. Files removed from GitHub are not automatically deleted.

When Forge is restarted through the controller, a running controller-managed
Timeline companion is stopped and restarted automatically. An unmanaged
Timeline listener prevents updates; the controller does not terminate it.
Starting or restarting Timeline while Forge is running checks GitHub and
updates Timeline independently. Changes to its HTML, JavaScript, CSS and
companion-only Python modules can be installed without interrupting Forge
or losing its in-memory checkpoints. If Forge-loaded files change (including
the bridge, native UI files, startup hooks or potential Python dependencies),
the controller leaves the installed version untouched and reports
`Update waiting · restart Forge (then Timeline)`. Restart Forge when ready
to apply that revision. Optional native extensions still update on Forge
startup, independently of a Timeline-only update. Starting Timeline while
Forge is stopped can install/update the managed set.

The Timeline service stops only its own background process. A submitted
generation belongs to the Forge worker and may finish even if the companion
is stopped. Checkpoints remain in Forge's RAM across companion restarts.
Restarting Forge or the controller clears them. Merely restarting Timeline
does not restart Forge.

The controller log service list includes timeline. If GitHub is unreachable
from the S4U task, the installed version remains available. GitHub access
uses public HTTPS and no credentials. Keep this service on a trusted private
LAN. The included proof of concept still requires validation on an actual
Forge Neo installation and GPU.

