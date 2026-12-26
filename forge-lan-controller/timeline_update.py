"""Fetch the allowlisted Rin extensions from one pinned GitHub revision."""
import io
import json
from pathlib import Path
import re
import shutil
import stat
import tempfile
import urllib.request
import zipfile

REPO = 'rin-okay/rin-projects'
SUBDIR = 'forge-timeline'
REQUIRED = {'companion.py','workflow.py','index.html','timeline.css','app.js','scripts/rin_timeline.py'}
LIMIT = 32*1024*1024


def fetch(url, limit=LIMIT):
    req = urllib.request.Request(url, headers={'User-Agent':'Forge-LAN-Controller','Accept':'application/vnd.github+json'})
    with urllib.request.urlopen(req,timeout=6) as response:
        data = response.read(limit+1)
    if len(data)>limit:
        raise ValueError('GitHub response exceeds limit')
    return data


def extract(raw, target, subdir=SUBDIR, required=REQUIRED):
    seen=set()
    total=0
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        for info in archive.infolist():
            parts=info.filename.split('/')
            if len(parts)<3 or parts[1:1+len(subdir.split('/'))]!=subdir.split('/') or info.is_dir():
                continue
            parts=parts[1+len(subdir.split('/')):]
            if not parts:
                continue
            rel='/'.join(parts)
            if any(not re.fullmatch(r'[A-Za-z0-9_.-]+',p) or p in ('.','..') or p.endswith('.') or p.split('.')[0].upper() in {'CON','PRN','AUX','NUL',*(f'COM{i}' for i in range(1,10)),*(f'LPT{i}' for i in range(1,10))} for p in parts):
                raise ValueError('Unsafe Timeline archive path')
            if info.external_attr>>16 & 0o170000 == 0o120000:
                raise ValueError('Timeline archive contains symbolic link')
            if rel.casefold() in seen:
                raise ValueError('Duplicate Timeline archive path')
            seen.add(rel.casefold())
            total+=info.file_size
            if total>LIMIT:
                raise ValueError('Timeline archive too large')
            out=target.joinpath(*parts)
            out.parent.mkdir(parents=True,exist_ok=True)
            out.write_bytes(archive.read(info))
    if not required.issubset(seen):
        raise ValueError('Incomplete Timeline archive')
    for path in target.rglob('*.py'):
        compile(path.read_bytes(),str(path),'exec')


def bridge_files(root):
    folder=root/'scripts'
    return {p.relative_to(root).as_posix():p.read_bytes() for p in folder.rglob('*.py')} if folder.exists() else {}


def update(target, forge_running):
    target=Path(target)
    target.parent.mkdir(parents=True,exist_ok=True)
    marker=target/'.github-revision'
    previous=marker.read_text().strip() if marker.exists() else ''
    installed=all((target/p).is_file() for p in REQUIRED)
    try:
        ref=json.loads(fetch('https://api.github.com/repos/'+REPO+'/git/ref/heads/main',256*1024))
        sha=ref['object']['sha']
        if not re.fullmatch('[0-9a-f]{40}',sha):
            raise ValueError('Invalid GitHub revision')
        if installed and previous==sha:
            return 'Current · '+sha[:8]
        raw=fetch('https://codeload.github.com/'+REPO+'/zip/'+sha)
        # Stage outside extensions so Forge cannot discover an unfinished script.
        with tempfile.TemporaryDirectory(prefix='timeline-stage-',dir=target.parent.parent) as tmp:
            stage=Path(tmp)/SUBDIR
            stage.mkdir()
            extract(raw,stage)
            if installed and all((target/p.relative_to(stage)).is_file()
                    and (target/p.relative_to(stage)).read_bytes()==p.read_bytes()
                    for p in stage.rglob('*') if p.is_file()):
                # Check for removed tracked files by only taking this shortcut when revision
                # is already known. Otherwise install once to establish a clean baseline.
                if previous and {p.relative_to(stage).as_posix() for p in stage.rglob('*') if p.is_file()} == {
                    p.relative_to(target).as_posix() for p in target.rglob('*') if p.is_file()
                    and '__pycache__' not in p.parts and p.name!='.github-revision'}:
                    marker.write_text(sha+'\n')
                    return 'Current · '+sha[:8]
            if forge_running and bridge_files(target)!=bridge_files(stage):
                if installed:
                    return 'Update waiting · restart Forge (then Timeline)'
                raise ValueError('Timeline bridge installation requires Forge stopped. Restart Forge first.')
            (stage/'.github-revision').write_text(sha+'\n')
            backup=target.parent.parent/'.timeline-previous'
            if backup.exists():
                shutil.rmtree(backup)
            if target.exists():
                target.rename(backup)
            try:
                stage.rename(target)
            except BaseException:
                if backup.exists() and not target.exists():
                    backup.rename(target)
                raise
        return 'Updated · '+sha[:8]
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as exc:
        if installed:
            return 'Using installed version · '+str(exc)
        raise ValueError('Timeline update failed: '+str(exc)) from exc



# Only update these Rin-owned extensions; optional extensions are never installed
# unless already present.
MANAGED = {
    'forge-timeline': (SUBDIR, REQUIRED),
    'forge-lum-experiment': ('extensions/forge-lum-experiment',
        {'lumex_core.py', 'lumex_range.py', 'scripts/lum_experiment.py'}),
    'forge-multi-hiresfix': ('extensions/forge-multi-hiresfix',
        {'multi_hires_core.py', 'multi_hires_sampler.py', 'scripts/multi_hiresfix.py'}),
}


def regular_tree(path):
    """Reject symlinks and Windows junctions before copying an installation."""
    for item in [path, *path.rglob('*')]:
        st = item.lstat()
        if stat.S_ISLNK(st.st_mode) or getattr(st, 'st_file_attributes', 0) & 1024:
            raise ValueError('Linked extension path: '+str(item))


def update_managed(root, include_timeline):
    root = Path(root)
    extensions = root/'extensions'
    selected = {name: (source, required) for name, (source, required) in MANAGED.items()
                if (include_timeline if name == SUBDIR else (extensions/name).is_dir())}
    if not selected:
        return ''
    installed = all((extensions/name).is_dir() for name in selected)
    try:
        if extensions.exists():
            st = extensions.lstat()
            if stat.S_ISLNK(st.st_mode) or getattr(st, 'st_file_attributes', 0) & 1024:
                raise ValueError('Linked extensions directory')
        for name in selected:
            target = extensions/name
            if target.exists() or target.is_symlink():
                regular_tree(target)
        ref = json.loads(fetch('https://api.github.com/repos/'+REPO+'/git/ref/heads/main',256*1024))
        sha = ref['object']['sha']
        if not re.fullmatch('[0-9a-f]{40}',sha):
            raise ValueError('Invalid GitHub revision')
        def current(name, required):
            target = extensions/name
            marker = target/'.github-revision'
            return marker.is_file() and marker.read_text().strip()==sha and all(
                (target/p).is_file() for p in required)
        pending = {name: spec for name,spec in selected.items() if not current(name,spec[1])}
        if not pending:
            return 'Current · '+sha[:8]
        raw = fetch('https://codeload.github.com/'+REPO+'/zip/'+sha)
        extensions.mkdir(parents=True,exist_ok=True)
        # Validate the whole set before touching any installed code. Keep local
        # files, including configuration, that are not part of the source tree.
        with tempfile.TemporaryDirectory(prefix='rin-update-',dir=root) as tmp:
            tmp = Path(tmp)
            for name,(source,required) in pending.items():
                incoming = tmp/'incoming'/name
                incoming.mkdir(parents=True)
                extract(raw,incoming,source,required)
                stage = tmp/'staged'/name
                target = extensions/name
                if target.exists():
                    shutil.copytree(target,stage,ignore=shutil.ignore_patterns('__pycache__'))
                else:
                    stage.mkdir(parents=True)
                shutil.copytree(incoming,stage,dirs_exist_ok=True)
                (stage/'.github-revision').write_text(sha+'\n')
            # Retain the previous installed directories outside Forge's
            # extension discovery tree. Roll back the whole batch on failure.
            backup = root/'.rin-extension-previous'
            backup.mkdir(exist_ok=True)
            regular_tree(backup)
            moved = []
            try:
                for name in pending:
                    target = extensions/name
                    old = backup/name
                    if old.exists():
                        shutil.rmtree(old)
                    had_old = target.exists()
                    if had_old:
                        target.rename(old)
                    moved.append((target,old,had_old))
                    (tmp/'staged'/name).rename(target)
            except BaseException:
                try:
                    for target,old,had_old in reversed(moved):
                        if target.exists():
                            shutil.rmtree(target)
                        if had_old:
                            old.rename(target)
                except OSError as exc:
                    raise RuntimeError('Extension rollback failed; inspect '+str(backup)) from exc
                raise
        return 'Updated · '+sha[:8]+' · '+', '.join(pending)
    except (OSError, ValueError, KeyError, zipfile.BadZipFile, SyntaxError) as exc:
        if installed:
            return 'Using installed versions · '+str(exc)
        raise ValueError('Extension update failed: '+str(exc)) from exc
