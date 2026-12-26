"""Startup-only updater for the LAN controller; standard library, no task changes."""
import argparse
import io
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.request
import zipfile

REPO = 'rin-okay/rin-projects'
LIMIT = 32 * 1024 * 1024
REQUIRED = {'controller.py', 'self_update.py', 'timeline_update.py', 'storage.py',
            'archives.py', 'winjob.py', 'static/app.js', 'static/index.html', 'static/style.css'}
REVISION = '.controller-revision'
BACKUP = '.controller-previous'
PENDING = '.pending.json'
checked = False
status = ''


def fetch(url, limit=LIMIT):
    request = urllib.request.Request(url, headers={'User-Agent': 'Forge-LAN-Controller',
                                     'Accept': 'application/vnd.github+json'})
    with urllib.request.urlopen(request, timeout=6) as response:
        data = response.read(limit+1)
    if len(data) > limit:
        raise ValueError('GitHub response exceeds limit')
    return data


def parts_for(relative):
    parts = relative.split('/')
    reserved = {'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(1,10)),
                *(f'LPT{i}' for i in range(1,10))}
    if any(not re.fullmatch(r'[A-Za-z0-9_.-]+', p) or p in ('.', '..') or
           p.endswith('.') or p.split('.')[0].upper() in reserved for p in parts):
        raise ValueError('Unsafe controller update path')
    return parts


def allowed(relative):
    parts = parts_for(relative)
    return (len(parts) == 1 and (parts[0].endswith(('.py', '.ps1')) or
             parts[0] in ('README.md', 'config.example.json'))) or (
             len(parts) > 1 and parts[0] in ('static', 'tests'))


def safe_path(root, relative):
    """Reject links/reparse points and hard-linked files on each existing component."""
    path = root
    for part in parts_for(relative):
        path = path / part
        try:
            st = path.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(st.st_mode) or getattr(st, 'st_file_attributes', 0) & 1024:
            raise ValueError('Linked controller path: '+relative)
        if not stat.S_ISDIR(st.st_mode) and (not stat.S_ISREG(st.st_mode) or st.st_nlink != 1):
            raise ValueError('Non-regular controller path: '+relative)
    return path


def archive_files(raw):
    files = {}
    seen = set()
    total = 0
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        for entry in archive.infolist():
            parts = entry.filename.split('/')
            if len(parts) < 3 or parts[1] != 'forge-lan-controller' or entry.is_dir():
                continue
            relative = '/'.join(parts[2:])
            if not allowed(relative):
                continue
            if entry.external_attr >> 16 & 0o170000 == 0o120000:
                raise ValueError('Linked archive entry')
            if relative.casefold() in seen:
                raise ValueError('Duplicate archive entry')
            seen.add(relative.casefold())
            total += entry.file_size
            if total > LIMIT or len(seen) > 1000:
                raise ValueError('Controller archive too large')
            content = archive.read(entry)
            if relative.endswith('.py'):
                compile(content, relative, 'exec')
            files[relative] = content
    if not REQUIRED.issubset(files):
        raise ValueError('Incomplete controller archive')
    return files


def atomic(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix='.rin-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as out:
            out.write(content)
            out.flush()
            os.fsync(out.fileno())
        os.replace(name, path)
    finally:
        Path(name).unlink(missing_ok=True)


def clear_cache(root, relative):
    if relative.endswith('.py'):
        source = root / relative
        cache = safe_path(source.parent, '__pycache__')
        if cache.is_dir():
            for path in cache.glob(source.stem+'.*.pyc'):
                safe_path(cache, path.name).unlink()


def recover(root):
    backup = safe_path(root, BACKUP)
    pending = safe_path(backup, PENDING)
    if not pending.is_file():
        return False
    entries = json.loads(pending.read_text(encoding='utf8'))
    for relative, existed in entries.items():
        if relative != REVISION and not allowed(relative):
            raise ValueError('Invalid rollback entry')
        target = safe_path(root, relative)
        if existed:
            atomic(target, safe_path(backup, relative).read_bytes())
        else:
            target.unlink(missing_ok=True)
        clear_cache(root, relative)
    pending.unlink()
    return True


def preflight(files):
    # Compile-only checks cannot detect missing imports. Test imports from a
    # clean source tree without starting the server or any Windows jobs.
    with tempfile.TemporaryDirectory(prefix='rin-controller-check-') as tmp:
        stage = Path(tmp)
        for relative, content in files.items():
            if relative.endswith('.py'):
                target = stage/relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
        result = subprocess.run(
            [sys.executable, '-I', '-B', '-c',
             'import sys; sys.path.insert(0, sys.argv[1]); import controller', str(stage)],
            capture_output=True, timeout=10,
            creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        if result.returncode:
            raise ValueError('Controller import check failed: '+result.stderr.decode(errors='replace')[-500:])


def install(root, files, sha):
    files = dict(files, **{REVISION: (sha+'\n').encode()})
    # Do not touch unchanged files. Keep a backup of every file that changes,
    # and journal the transaction before the first replacement.
    changes = {}
    for relative, content in files.items():
        target = safe_path(root, relative)
        if not target.is_file() or target.read_bytes() != content:
            changes[relative] = content
    if not changes:
        return False
    backup = safe_path(root, BACKUP)
    if backup.exists():
        # Only remove the backup files we manage; never recurse into a junction.
        for p in backup.rglob('*'):
            safe_path(backup, p.relative_to(backup).as_posix())
        shutil.rmtree(backup)
    backup.mkdir()
    entries = {}
    for relative in changes:
        target = safe_path(root, relative)
        entries[relative] = target.is_file()
        if entries[relative]:
            atomic(safe_path(backup, relative), target.read_bytes())
    atomic(backup/PENDING, json.dumps(entries).encode())
    try:
        # The entrypoint and updater are always replaced last.
        order = sorted(changes, key=lambda p: (p == REVISION, p == 'controller.py', p == 'self_update.py'))
        for relative in order:
            atomic(safe_path(root, relative), changes[relative])
            clear_cache(root, relative)
    except BaseException:
        recover(root)
        raise
    (backup/PENDING).unlink()
    return True


def check(root):
    root = Path(root)
    # If Windows terminated a previous update mid-swap, finish its rollback
    # before checking GitHub or importing any of the controller runtime.
    recovered = recover(root)
    try:
        ref = json.loads(fetch('https://api.github.com/repos/'+REPO+'/git/ref/heads/main', 256*1024))
        sha = ref['object']['sha']
        if not re.fullmatch(r'[0-9a-f]{40}', sha):
            raise ValueError('Invalid GitHub revision')
        marker = safe_path(root, REVISION)
        if marker.is_file() and marker.read_text().strip() == sha and all(
                safe_path(root, p).is_file() for p in REQUIRED):
            return 'Current · '+sha[:8], recovered
        files = archive_files(fetch('https://codeload.github.com/'+REPO+'/zip/'+sha))
        preflight(files)
        changed = install(root, files, sha)
        return ('Updated · ' if changed else 'Current · ')+sha[:8], recovered or changed
    except Exception as exc:
        # A failed rollback is not a successful fallback: refuse to run a
        # potentially mixed source tree and leave the journal for recovery.
        if safe_path(root, BACKUP+'/'+PENDING).exists():
            raise
        return 'Using installed controller · '+str(exc), recovered


def before_start(script):
    global checked, status
    if checked:
        return
    checked = True
    if os.name != 'nt' or any(arg in sys.argv[1:] for arg in ('--init','--demo','--help','-h')):
        return
    root = Path(script).resolve().parent
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--config', type=Path, default=root/'config.json')
    parser.add_argument('--data', type=Path, default=root/'data')
    args, _ = parser.parse_known_args()
    # Opt out locally without changing the scheduled task.
    try:
        config = json.loads(args.config.read_text(encoding='utf8'))
        enabled = config.get('controller_auto_update', True)
    except (OSError, ValueError):
        enabled = False  # let the normal controller report config errors
    if enabled:
        status, reload_source = check(root)
    else:
        reload_source = recover(root)
        status = 'Controller auto-update disabled'
    args.data.mkdir(parents=True, exist_ok=True)
    log = args.data/'update.log'
    if log.exists() and log.stat().st_size > 1024*1024:
        os.replace(log, log.with_suffix('.previous.log'))
    with log.open('a', encoding='utf8') as out:
        import datetime
        out.write(datetime.datetime.now().isoformat()+' '+status+'\n')
    if reload_source:
        # Same OS process and window station: no new launcher, no changes
        # to Task Scheduler or the Job Object lifetime guarantees.
        runpy.run_path(str(root/'controller.py'), run_name='__main__')
        raise SystemExit(0)
