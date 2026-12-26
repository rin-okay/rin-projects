import hashlib
import json
import os
from pathlib import Path, PureWindowsPath
import re
import time
import uuid

MAX_FILE = 32 * 1024 * 1024


def digest(data):
    return hashlib.sha256(data).hexdigest()


def atomic(path, data):
    tmp = path.with_name('.controller-' + uuid.uuid4().hex)
    try:
        with tmp.open('xb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


class Store:
    """Trusted local root configuration; remote callers only supply relative names.

    Local users able to replace directories concurrently are outside the threat model.
    Roots must not be writable by untrusted Windows accounts.
    """
    def __init__(self, roots, backups):
        self.roots = {k: Path(v).absolute() for k, v in roots.items()}
        self.backups = Path(backups)
        self.backups.mkdir(parents=True, exist_ok=True)
        for root in self.roots.values():
            if root.is_relative_to(self.backups.absolute()) or self.backups.absolute().is_relative_to(root):
                raise ValueError('Backups/controller data must be outside file roots')

    def path(self, root, relative=''):
        if root not in self.roots or not isinstance(relative, str):
            raise ValueError('Unknown root')
        base = self.roots[root]
        if '\\' in relative or PureWindowsPath(relative).drive or relative.startswith('/'):
            raise ValueError('Only relative forward-slash paths are allowed')
        parts = relative.split('/') if relative else []
        for part in parts:
            if (not part or part in ('.', '..') or part[-1:] in (' ', '.') or
                re.search(r'[<>:"|?*\x00-\x1f]', part) or
                re.fullmatch(r'(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?', part, re.I)):
                raise ValueError('Unsafe filename')
        # Check ancestors too: configured roots cannot hide a junction or symlink.
        target = base.joinpath(*parts)
        for item in [target, *target.parents]:
            if item.is_symlink():
                raise ValueError('Symbolic links are not allowed')
            if item.exists():
                st = item.lstat()
                if getattr(st, 'st_file_attributes', 0) & 0x400:
                    raise ValueError('Reparse points are not allowed')
                if item.is_file() and st.st_nlink > 1:
                    raise ValueError('Hard links are not allowed')
        if not target.resolve().is_relative_to(base.resolve()):
            raise ValueError('Path escapes root')
        return target

    def read(self, root, path):
        p = self.path(root, path)
        if p.stat().st_size > MAX_FILE:
            raise ValueError('File exceeds 32 MiB limit')
        return p.read_bytes()

    def revision(self, p):
        if not p.exists():
            return None
        if not p.is_file() or p.stat().st_size > MAX_FILE:
            raise ValueError('Not a manageable file (32 MiB maximum)')
        return digest(p.read_bytes())

    def backup(self, root, path):
        p = self.path(root, path)
        data = self.read(root, path)
        ident = uuid.uuid4().hex
        atomic(self.backups / (ident + '.bin'), data)
        atomic(self.backups / (ident + '.json'), json.dumps(dict(id=ident, root=root, path=path,
            time=time.time(), size=len(data), sha256=digest(data))).encode())
        return ident

    def versions(self):
        return sorted([json.loads(p.read_text()) for p in self.backups.glob('*.json')], key=lambda x:x['time'], reverse=True)

    def write(self, root, path, data, revision):
        if len(data) > MAX_FILE:
            raise ValueError('File exceeds 32 MiB limit')
        p = self.path(root, path)
        if self.revision(p) != revision:
            raise FileExistsError('File changed. Reload before saving.')
        if p.exists():
            self.backup(root, path)
        atomic(p, data)
        return digest(data)

    def mutate(self, action, root, path, revision=None, destination=None):
        p = self.path(root, path)
        if not path:
            raise ValueError('Cannot modify a root')
        if action in ('delete_tree','rename_tree'):
            if not p.is_dir():
                raise ValueError('Expected a directory')
            items=list(p.rglob('*'))
            if len(items)>2000:
                raise ValueError('Folder exceeds 2000 entries')
            files=[];total=0
            for item in items:
                relative=item.relative_to(self.roots[root]).as_posix()
                safe=self.path(root,relative)
                if safe.is_file():
                    if safe.stat().st_size>MAX_FILE:
                        raise ValueError('Folder contains a file larger than 32 MiB')
                    total+=safe.stat().st_size
                    files.append(relative)
            if total>256*1024*1024:
                raise ValueError('Folder exceeds 256 MiB')
            if action=='rename_tree':
                dest=self.path(root,destination)
                if dest.exists() or dest.is_relative_to(p):
                    raise ValueError('Invalid or existing destination')
                p.rename(dest)
            else:
                for relative in files:self.backup(root,relative)
                for item in sorted(items,key=lambda x:len(x.parts),reverse=True):
                    item.rmdir() if item.is_dir() else item.unlink()
                p.rmdir()
            return
        if action == 'mkdir':
            p.mkdir()
        elif action in ('delete', 'rename'):
            if p.is_dir():
                if any(p.iterdir()):
                    raise ValueError('Only empty directories can be removed or renamed')
            else:
                if self.revision(p) != revision:
                    raise FileExistsError('File changed. Reload first.')
                self.backup(root, path)
            if action == 'delete':
                p.rmdir() if p.is_dir() else p.unlink()
            else:
                dest = self.path(root, destination)
                if dest.exists():
                    raise FileExistsError('Destination exists')
                p.rename(dest)
        else:
            raise ValueError('Unknown action')

    def restore(self, ident, revision):
        if not re.fullmatch('[a-f0-9]{32}', ident):
            raise ValueError('Invalid backup ID')
        info = json.loads((self.backups / (ident + '.json')).read_text())
        data = (self.backups / (ident + '.bin')).read_bytes()
        if digest(data) != info['sha256']:
            raise ValueError('Backup checksum mismatch')
        target=self.path(info['root'],info['path'])
        target.parent.mkdir(parents=True,exist_ok=True)
        return self.write(info['root'], info['path'], data, revision)
