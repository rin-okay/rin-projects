"""Bounded ZIP imports. No archive-supplied paths reach extraction APIs."""
import io
from pathlib import PurePosixPath
import secrets
import stat
import time
import zipfile
from storage import MAX_FILE, atomic, digest

MAX_TOTAL=256*1024*1024
MAX_ENTRIES=2000


class Imports:
    def __init__(self, store, directory):
        self.store=store
        self.directory=directory
        directory.mkdir(exist_ok=True)
        self.pending={}
        # Preview tokens do not survive a controller restart.
        for stale in directory.glob('*.zip'):
            stale.unlink()

    def preview(self, root, folder, data, strip_top=False):
        if len(data)>MAX_FILE:
            raise ValueError('ZIP exceeds 32 MiB')
        self.store.path(root,folder)
        entries=[];seen=set();total=0
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            infos=archive.infolist()
            if not infos or len(infos)>MAX_ENTRIES:
                raise ValueError('ZIP must contain 1–2000 entries')
            # Validate original paths even when removing the enclosing directory.
            for info in infos:
                raw=info.filename.rstrip('/') if info.is_dir() else info.filename
                if not raw or '\x00' in info.orig_filename:
                    raise ValueError('Invalid ZIP name')
                self.store.path(root,raw)
            first={i.filename.split('/')[0] for i in infos}
            if strip_top and (len(first)!=1 or any('/' not in i.filename for i in infos if not i.is_dir())):
                raise ValueError('ZIP has no single enclosing folder')
            for info in infos:
                name=info.filename.split('/',1)[1] if strip_top and '/' in info.filename else ('' if strip_top else info.filename)
                name=name.rstrip('/') if info.is_dir() else name
                if not name:continue
                relative='/'.join(x for x in (folder,name) if x)
                target=self.store.path(root,relative)
                mode=info.external_attr>>16
                if (stat.S_IFMT(mode) not in (0,stat.S_IFREG,stat.S_IFDIR) or info.flag_bits&1 or info.external_attr&0x400):
                    raise ValueError('ZIP links, special files, reparse points and encryption are unsupported')
                key=relative.casefold()
                if key in seen:raise ValueError('Duplicate ZIP destination: '+relative)
                seen.add(key)
                if info.is_dir():
                    if target.exists() and not target.is_dir():raise ValueError('Directory conflicts with file: '+relative)
                    entries.append(dict(path=relative,directory=True,size=0,revision=None))
                    continue
                if info.file_size>MAX_FILE or info.file_size>max(1024*1024,info.compress_size*200):
                    raise ValueError('ZIP entry too large or compression ratio excessive')
                total+=info.file_size
                if total>MAX_TOTAL:raise ValueError('Expanded ZIP exceeds 256 MiB')
                if target.exists() and not target.is_file():raise ValueError('File conflicts with directory: '+relative)
                # Reading validates compression, actual length and CRC before any writes.
                content=archive.read(info)
                if len(content)!=info.file_size:raise ValueError('ZIP size mismatch')
                entries.append(dict(path=relative,directory=False,size=len(content),revision=self.store.revision(target),hash=digest(content)))
        if not any(not e['directory'] for e in entries):raise ValueError('ZIP contains no files')
        # Reject file/child collisions independent of member order/case.
        files={e['path'].casefold() for e in entries if not e['directory']}
        for e in entries:
            for parent in PurePosixPath(e['path'].casefold()).parents:
                if parent.as_posix() in files:raise ValueError('ZIP file/directory collision')
        for token, plan in list(self.pending.items()):
            if time.time()-plan['time']>600:
                (self.directory/(token+'.zip')).unlink(missing_ok=True);del self.pending[token]
        if len(self.pending)>=4:raise ValueError('Too many pending ZIPs; wait ten minutes')
        token=secrets.token_hex(16)
        atomic(self.directory/(token+'.zip'),data)
        self.pending[token]=dict(root=root,folder=folder,strip_top=strip_top,entries=entries,time=time.time())
        return dict(token=token,entries=entries,files=sum(not e['directory'] for e in entries),bytes=total,
            replacements=sum(e['revision'] is not None for e in entries))

    def apply(self, token, overwrite):
        if token not in self.pending or time.time()-self.pending[token]['time']>600:
            raise ValueError('ZIP preview expired; upload again')
        plan=self.pending[token];root=plan['root'];entries=plan['entries']
        for entry in entries:
            target=self.store.path(root,entry['path'])
            if not entry['directory'] and self.store.revision(target)!=entry['revision']:
                raise FileExistsError('Destination changed since preview: '+entry['path'])
            if entry['revision'] is not None and not overwrite:
                raise FileExistsError('Enable overwrite to replace existing files')
        created=[];saved=[]
        try:
            # Back up every replacement before touching any destination.
            for entry in entries:
                if entry['revision'] is not None:
                    saved.append((entry['path'],self.store.backup(root,entry['path'])))
            with zipfile.ZipFile(self.directory/(token+'.zip')) as archive:
                for info in archive.infolist():
                    name=info.filename.split('/',1)[1] if plan['strip_top'] and '/' in info.filename else ('' if plan['strip_top'] else info.filename)
                    name=name.rstrip('/') if info.is_dir() else name
                    if not name:continue
                    relative='/'.join(x for x in (plan['folder'],name) if x)
                    target=self.store.path(root,relative)
                    # Walk outward to track new directories for rollback.
                    missing=[];parent=target if info.is_dir() else target.parent
                    while not parent.exists():missing.append(parent);parent=parent.parent
                    for directory in reversed(missing):directory.mkdir();created.append(directory)
                    if not info.is_dir():
                        if not target.exists():created.append(target)
                        atomic(target,archive.read(info))
        except BaseException:
            for relative, ident in saved:
                atomic(self.store.path(root,relative),(self.store.backups/(ident+'.bin')).read_bytes())
            for p in reversed(created):
                if p.is_dir():p.rmdir()
                else:p.unlink(missing_ok=True)
            raise
        finally:
            self.pending.pop(token,None)
            (self.directory/(token+'.zip')).unlink(missing_ok=True)
        return dict(files=sum(not e['directory'] for e in entries))
