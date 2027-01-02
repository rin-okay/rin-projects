"""Durable Timeline workspaces. Each browser holds a private random lookup key."""
import gzip
from array import array
from collections import OrderedDict
import threading
import json
import re
import sqlite3
from contextlib import closing
from pathlib import Path

MAX_BYTES = 128 * 1024 * 1024


class Conflict(Exception):
    pass


def token(value):
    if not isinstance(value, str) or not re.fullmatch('[a-f0-9]{32}', value):
        raise ValueError('Invalid workspace identifier')
    return value


def validate(text):
    if not isinstance(text, str):
        raise ValueError('Missing workspace')
    state = json.loads(text)
    if not isinstance(state, dict) or state.get('schema') != 1:
        raise ValueError('Unsupported workspace format')
    saves = state.get('saves')
    if not isinstance(state.get('gallery'), list) or not isinstance(saves, dict):
        raise ValueError('Invalid gallery or workspace')
    for name in ('tabs', 'checkpoints', 'archive', 'branches', 'seedOrder', 'pinnedSeeds'):
        if name in saves and not isinstance(saves[name], list):
            raise ValueError('Invalid workspace collection')
    additions = saves.get('browserAdd', [])
    if not isinstance(additions, list):
        raise ValueError('Invalid Browser entries')
    for item in additions:
        if (not isinstance(item, dict) or item.get('folder') not in ('txt2img', 'img2img', 'saved')
                or type(item.get('decoded', False)) is not bool or not isinstance(item.get('fields'), dict)):
            raise ValueError('Invalid Browser entry')
        token(item.get('file'))
    return gzip.compress(text.encode('utf-8'), compresslevel=3, mtime=0), additions


# Lightweight rows serve the grid. Recipes stay compressed until a lightbox opens.
FOLDERS = ('txt2img', 'img2img', 'saved')
PAGE = 64


def add_images(db, key, items):
    before = db.total_changes
    db.executemany('INSERT OR IGNORE INTO browser_images(workspace,file,folder,decoded,entry) VALUES(?,?,?,?,?)',
                   ((key, item['file'], item['folder'], item.get('decoded', False),
                     gzip.compress(json.dumps(item).encode(), compresslevel=3, mtime=0)) for item in items))
    return db.total_changes - before


def project(row):
    pos, key, uid, folder, decoded, blob = row
    item = json.loads(gzip.decompress(blob))
    name = str(item.get('name') or uid)
    fmt = str(item.get('format') or 'png')
    search = ' '.join(map(str, [name+'.'+fmt, uid, item.get('prompt',''), item.get('negative',''),
                                item.get('metadata',''), *item.get('fields',{}).values()]))
    return pos, key, uid, folder, decoded, name, fmt, search.casefold()


def prepare_grid(db, key):
    db.execute('''CREATE TABLE IF NOT EXISTS browser_grid (
        position INTEGER PRIMARY KEY, workspace TEXT, file TEXT, folder TEXT, decoded INTEGER,
        name TEXT COLLATE NOCASE, format TEXT, search TEXT)''')
    for suffix, columns in [('time','position'),('folder','folder,position'),
                            ('name','name,position'),('folder_name','folder,name,position')]:
        db.execute(f'CREATE INDEX IF NOT EXISTS grid_{suffix} ON browser_grid(workspace,{columns})')
    db.execute('CREATE INDEX IF NOT EXISTS images_time ON browser_images(workspace,position)')
    # Append-only history. Backfill older installations in short transactions.
    while True:
        last = db.execute('SELECT coalesce(max(position),0) FROM browser_grid WHERE workspace=?',(key,)).fetchone()[0]
        rows = db.execute('''SELECT position,workspace,file,folder,decoded,entry FROM browser_images
                             WHERE workspace=? AND position>? ORDER BY position LIMIT 256''',(key,last)).fetchall()
        if not rows:
            return last
        batch = list(map(project, rows))
        db.executemany('INSERT OR IGNORE INTO browser_grid VALUES(?,?,?,?,?,?,?,?)', batch)
        db.commit()


def browser_query(db, key, data):
    if data['action'] == 'browserDetail':
        pos = data.get('position')
        if type(pos) is not int or not 0 < pos < 2**63:
            raise ValueError('Invalid image')
        row = db.execute('SELECT entry FROM browser_images WHERE workspace=? AND position=?',(key,pos)).fetchone()
        if not row:
            raise ValueError('Unknown image')
        return dict(item=json.loads(gzip.decompress(row[0])))
    folder, sort, query, offset = (data.get(k) for k in ('folder','sort','query','offset'))
    orders = {'newest':'position DESC', 'oldest':'position', 'name':'name,position'}
    if (folder not in (*FOLDERS,'all') or not isinstance(sort,str) or sort not in orders or
            not isinstance(query,str) or len(query)>2048 or type(offset) is not int or not 0<=offset<2**31):
        raise ValueError('Invalid page')
    version = prepare_grid(db,key)
    # Freeze the order while navigating, even if another generation finishes.
    ceiling = data.get('version', version)
    if type(ceiling) is not int or not 0<=ceiling<=version:
        raise ValueError('Invalid page version')
    where, params = 'workspace=? AND position<=?', [key, ceiling]
    if folder!='all':
        where+=' AND folder=?'
        params.append(folder)
    if query:
        where+=' AND instr(search,?)>0'
        params.append(query.casefold())
    result = dict(version=ceiling)
    if 'version' not in data:
        counts=dict(db.execute('SELECT folder,count(*) FROM browser_grid WHERE workspace=? AND position<=? GROUP BY folder',
                               (key,ceiling)))
        counts['all']=sum(counts.values())
        result.update(counts=counts,total=counts.get(folder,0))
    if query:
        # Cache compact ordered IDs so scrolling never repeats a full substring search.
        cache_key=(db.execute('PRAGMA database_list').fetchone()[2],key,ceiling,folder,sort,query)
        with _grid_lock:
            hits=_hits.get(cache_key)
        if hits is None:
            hits=array('q',(r[0] for r in db.execute(
                f'SELECT position FROM browser_grid WHERE {where} ORDER BY {orders[sort]}',params)))
            with _grid_lock:
                _hits[cache_key]=hits
                while len(_hits)>8:
                    _hits.popitem(last=False)
        result['total']=len(hits)
        ids=hits[offset:offset+PAGE]
        where='workspace=? AND position IN ('+','.join('?' for _ in ids)+')'
        params=[key,*ids]
        offset=0
    rows=db.execute(f'''SELECT position,file,folder,decoded,name,format FROM browser_grid WHERE {where}
                        ORDER BY {orders[sort]} LIMIT ? OFFSET ?''', [*params,PAGE,offset])
    result['items']=[dict(position=p,file=f,folder=d,decoded=bool(l),name=n,format=t) for p,f,d,l,n,t in rows]
    return result


_grid_lock=threading.Lock()
_hits=OrderedDict()


def scan_browser(key, path, folder, bridge, progress):
    # Only the PC handles the manifest, file reads and all writes during an index.
    location=Path(path) if path else Path.home()/'.rin-forge-timeline'/'workspaces.sqlite3'
    request=dict(action='indexFolder',folder=folder)
    files=bridge(request)['files']
    with closing(sqlite3.connect(location, timeout=10)) as db:
        known=set(db.execute('SELECT file,decoded FROM browser_images WHERE workspace=? AND folder=?',(key,folder)))
        fresh=[r for r in files if (r['file'],r['decoded']) not in known]
        progress.update(found=len(files),remaining=len(fresh))
        for start in range(0,len(fresh),24):
            batch=fresh[start:start+24]
            entries=bridge(dict(request,items=batch))['entries']
            for item in entries:
                item['fields']={}
                item['imageOnly']=not item.get('metadata')
            with db:
                progress['added']+=add_images(db,key,entries)
            progress['skipped']+=len(batch)-len(entries)
            progress['remaining']-=len(batch)
        prepare_grid(db,key)


def command(data, path=None):
    if not isinstance(data, dict):
        raise ValueError('Invalid workspace request')
    key = token(data.get('key'))
    action = data.get('action')
    if action not in ('load', 'save', 'browserPage', 'browserDetail'):
        raise ValueError('Unknown workspace operation')
    if action == 'save':
        revision = token(data.get('revision'))
        base = data.get('base')
        if base is not None:
            token(base)
        if revision == base:
            raise ValueError('Invalid revision')
        packed, additions = validate(data.get('text'))
    path = Path(path) if path else Path.home()/'.rin-forge-timeline'/'workspaces.sqlite3'
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=10)) as db, db:
        db.execute('PRAGMA synchronous=FULL')
        db.execute('''CREATE TABLE IF NOT EXISTS workspaces (
            id TEXT PRIMARY KEY, revision TEXT NOT NULL, snapshot BLOB NOT NULL,
            migration BLOB, updated TEXT DEFAULT CURRENT_TIMESTAMP)''')
        # Keep history separate from the frequently replaced editor snapshot.
        db.execute('''CREATE TABLE IF NOT EXISTS browser_images (
            position INTEGER PRIMARY KEY, workspace TEXT NOT NULL, file TEXT NOT NULL,
            folder TEXT NOT NULL, decoded INTEGER NOT NULL, entry BLOB NOT NULL,
            UNIQUE(workspace, file, folder, decoded))''')
        if action in ('browserPage','browserDetail'):
            return browser_query(db,key,data)
        if action == 'load':
            db.execute('BEGIN')
            row = db.execute('SELECT revision,snapshot FROM workspaces WHERE id=?', (key,)).fetchone()
            if data.get('paged'):
                return dict(revision=row[0] if row else None, text=gzip.decompress(row[1]).decode() if row else None, paged=True)
            if not row:
                return dict(revision=None, text=None)
            entries = db.execute('SELECT entry FROM browser_images WHERE workspace=? ORDER BY position', (key,))
            return dict(revision=row[0], text=gzip.decompress(row[1]).decode('utf-8'),
                        browser=[json.loads(gzip.decompress(entry)) for entry, in entries])
        # Compare and replace under the same write lock, including the first import.
        db.execute('BEGIN IMMEDIATE')
        row = db.execute('SELECT revision FROM workspaces WHERE id=?', (key,)).fetchone()
        if row and row[0] == revision:
            # A lost response can cause an exact retry after a restart.
            old = db.execute('SELECT snapshot FROM workspaces WHERE id=?', (key,)).fetchone()[0]
            if gzip.decompress(old) != data['text'].encode('utf-8'):
                raise Conflict()
        elif (row[0] if row else None) != base:
            raise Conflict()
        elif row:
            db.execute('UPDATE workspaces SET revision=?, snapshot=?, updated=CURRENT_TIMESTAMP WHERE id=?',
                       (revision, packed, key))
        else:
            db.execute('INSERT INTO workspaces(id,revision,snapshot,migration) VALUES(?,?,?,?)',
                       (key, revision, packed, packed if data.get('migration') is True else None))
        # The journal can replay an acknowledged write after a lost response.
        add_images(db,key,additions)
        return dict(revision=revision, browserSaved=True) if additions else dict(revision=revision)
