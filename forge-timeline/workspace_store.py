"""Durable Timeline workspaces. Each browser holds a private random lookup key."""
import gzip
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
    return gzip.compress(text.encode('utf-8'), compresslevel=3, mtime=0)


def command(data, path=None):
    if not isinstance(data, dict):
        raise ValueError('Invalid workspace request')
    key = token(data.get('key'))
    action = data.get('action')
    if action not in ('load', 'save'):
        raise ValueError('Unknown workspace operation')
    if action == 'save':
        revision = token(data.get('revision'))
        base = data.get('base')
        if base is not None:
            token(base)
        if revision == base:
            raise ValueError('Invalid revision')
        packed = validate(data.get('text'))
    path = Path(path) if path else Path.home()/'.rin-forge-timeline'/'workspaces.sqlite3'
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(path, timeout=10)) as db, db:
        db.execute('PRAGMA synchronous=FULL')
        db.execute('''CREATE TABLE IF NOT EXISTS workspaces (
            id TEXT PRIMARY KEY, revision TEXT NOT NULL, snapshot BLOB NOT NULL,
            migration BLOB, updated TEXT DEFAULT CURRENT_TIMESTAMP)''')
        if action == 'load':
            row = db.execute('SELECT revision,snapshot FROM workspaces WHERE id=?', (key,)).fetchone()
            if not row:
                return dict(revision=None, text=None)
            return dict(revision=row[0], text=gzip.decompress(row[1]).decode('utf-8'))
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
        return dict(revision=revision)
