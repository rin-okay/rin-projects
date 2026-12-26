"""Fetch only the Timeline directory from Rin's GitHub repository."""
import io
import json
from pathlib import Path
import re
import shutil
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


def extract(raw, target):
    seen=set()
    total=0
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        for info in archive.infolist():
            parts=info.filename.split('/')
            if len(parts)<3 or parts[1]!=SUBDIR or info.is_dir():
                continue
            rel='/'.join(parts[2:])
            if any(not re.fullmatch(r'[A-Za-z0-9_.-]+',p) or p in ('.','..') or p.endswith('.') for p in parts[2:]):
                raise ValueError('Unsafe Timeline archive path')
            if info.external_attr>>16 & 0o170000 == 0o120000:
                raise ValueError('Timeline archive contains symbolic link')
            if rel.casefold() in seen:
                raise ValueError('Duplicate Timeline archive path')
            seen.add(rel.casefold())
            total+=info.file_size
            if total>LIMIT:
                raise ValueError('Timeline archive too large')
            out=target.joinpath(*parts[2:])
            out.parent.mkdir(parents=True,exist_ok=True)
            out.write_bytes(archive.read(info))
    if not REQUIRED.issubset(seen):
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
