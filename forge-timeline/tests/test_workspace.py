import concurrent.futures
import gzip
import json
import shutil
import subprocess
import sqlite3
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from companion import Handler
import workspace_store


class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name)/'workspace.sqlite3'
        self.key = 'a'*32
        self.doc = json.dumps(dict(schema=1, gallery=[dict(id='g', checkpointId='cp')],
                                   saves=dict(checkpoints=[dict(id='cp', name='紺')], tabs=[], archive=[], branches=[])))
        self.load = dict(action='load', key=self.key)
        self.write = dict(action='save', key=self.key, text=self.doc, base=None, revision='1'*32, migration=True)

    def command(self, data):
        return workspace_store.command(data, self.path)

    def test_browser_history_is_atomic_and_private(self):
        item = dict(file='d'*32, folder='txt2img', fields={}, name='render', decoded=False)
        doc = json.loads(self.doc)
        doc['saves']['browserAdd'] = [item, item]
        write = dict(self.write, text=json.dumps(doc))
        self.assertTrue(self.command(write)['browserSaved'])
        self.command(write)
        other = 'b'*32
        self.command(dict(self.write, key=other))
        self.assertEqual(self.command(dict(self.load, key=other))['browser'], [])
        doc['saves']['browserAdd'] = [dict(item, file='e'*32)]
        with self.assertRaises(workspace_store.Conflict):
            self.command(dict(write, text=json.dumps(doc), revision='2'*32))
        doc['saves']['browserAdd'].append(dict(item, file='invalid'))
        with self.assertRaises(ValueError):
            self.command(dict(write, text=json.dumps(doc), revision='2'*32, base=write['revision']))
        self.assertEqual(self.command(self.load)['browser'], [item])
        self.assertEqual(self.command(self.load)['revision'], write['revision'])

    def test_grid_pages_search_and_snapshot(self):
        self.command(self.write)
        with sqlite3.connect(self.path) as db:
            workspace_store.add_images(db,self.key,[
                dict(file=f'{i:032x}',folder='saved',name=f'Image {i:04}',prompt='Été' if i%2 else 'day',
                     negative='rain',fields={'Seed':str(i)}) for i in range(1000)])
        self.assertNotIn('browser',self.command(dict(self.load,paged=True)))
        page=dict(action='browserPage',key=self.key,folder='all',query='',sort='newest',offset=0)
        result=self.command(page)
        self.assertEqual(result['total'],1000)
        self.assertEqual(len(result['items']),64)
        self.assertNotIn('prompt',result['items'][0])
        with sqlite3.connect(self.path) as db:
            workspace_store.add_images(db,self.key,[dict(file='e'*32,folder='txt2img',name='latest')])
        second=self.command(dict(page,version=result['version'],offset=64))
        self.assertEqual(second['items'][0]['name'],'Image 0935')
        self.assertEqual(self.command(page)['counts']['txt2img'],1)
        hit=self.command(dict(page,query='ÉTÉ',sort='name',offset=499))
        self.assertEqual(hit['total'],500)
        self.assertEqual(hit['items'][0]['name'],'Image 0999')
        detail=dict(action='browserDetail',key=self.key,position=hit['items'][0]['position'])
        self.assertEqual(self.command(detail)['item']['prompt'],'Été')
        with self.assertRaises(ValueError):
            self.command(dict(detail,key='b'*32))
        self.assertEqual(self.command(dict(page,key='b'*32))['items'],[])
        self.assertEqual(self.command(dict(page,query='absent'))['items'],[])

    def serve(self):
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        server.workspace_path = self.path
        def bridge(request):
            folder=request['folder']
            if 'items' not in request:
                return dict(files=[dict(file='9'*32,decoded=False)])
            return dict(entries=[dict(**ref,folder=folder,name='indexed',format='png',width=64,height=64,
                                     metadata='' if folder=='saved' else 'trees\nSteps: 10, Seed: 73')
                                 for ref in request['items']])
        from types import SimpleNamespace
        server.workflow=SimpleNamespace(bridge=bridge)
        host = f'127.0.0.1:{server.server_port}'
        server.allowed_hosts = {host}
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return 'http://'+host

    def post(self, root, data, **headers):
        body = json.dumps(data).encode()
        if headers.get('X-Timeline-Compression') == 'gzip':
            body = gzip.compress(body)
        req = Request(root+'/workspace', body, {'Content-Type':'application/json', **headers})
        with urlopen(req, timeout=10) as response:
            raw = response.read()
            if response.headers.get('Content-Encoding') == 'gzip':
                raw = gzip.decompress(raw)
            return json.loads(raw)

    @unittest.skipUnless(shutil.which('node'), 'Node is needed for the browser integration test')
    def test_migrate_and_reopen_timeline(self):
        subprocess.run(['node', 'tests/workspace_reload.cjs', self.serve()],
                       cwd=Path(__file__).resolve().parents[1], check=True, timeout=30)

    def test_large_workspace_reload_and_immutable_migration(self):
        first = self.serve()
        with urlopen(first+'/') as r:
            html = r.read()
            self.assertLess(html.index(b'/workspace.js'), html.index(b'/app.js'))
        with urlopen(first+'/workspace.js') as r:
            self.assertIn(b'TimelineStorage', r.read())
        big = json.loads(self.doc)
        big['saves']['tabs'] = [dict(id='t', state=dict(config=dict(prompt='x'*(6*1024*1024))))]
        text = json.dumps(big)
        self.assertEqual(self.post(first,self.load), dict(revision=None,text=None))
        self.post(first,dict(self.write,text=text),**{'X-Timeline-Compression':'gzip'})
        other = self.serve()
        self.assertEqual(self.post(other,self.load,**{'Accept-Encoding':'gzip'})['text'],text)
        self.post(other,dict(self.write,base='1'*32,revision='2'*32))
        self.assertEqual(self.post(first,self.load)['text'],self.doc)
        with sqlite3.connect(self.path) as db:
            backup = db.execute('SELECT migration FROM workspaces').fetchone()[0]
            self.assertEqual(gzip.decompress(backup).decode(),text)

    def test_retries_conflicts_and_profiles(self):
        self.command(self.write)
        self.assertEqual(self.command(self.write),dict(revision='1'*32))
        self.assertIsNone(self.command(dict(self.load,key='b'*32))['text'])
        for change in [dict(revision='2'*32),dict(text=self.doc+' ')]:
            with self.assertRaises(workspace_store.Conflict):
                self.command(dict(self.write,**change))
        def update(i):
            try:
                return self.command(dict(self.write,base='1'*32,revision=str(i)*32))['revision']
            except workspace_store.Conflict:
                return None
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            results = list(pool.map(update,[2,3]))
        self.assertEqual(results.count(None),1)
        self.assertIn(self.command(self.load)['revision'],results)

    def test_reject_bad_writes_without_damaging_saved_state(self):
        host = self.serve()
        self.post(host,self.write)
        for change in (dict(key='../bad'),dict(text='{}'),dict(text='['),dict(text='null')):
            with self.assertRaises(HTTPError) as error:
                self.post(host,dict(self.write,**change))
            self.assertEqual(error.exception.code,400)
        with self.assertRaises(HTTPError) as error:
            self.post(host,self.load,Origin='http://elsewhere.invalid')
        self.assertEqual(error.exception.code,403)
        with self.assertRaises(HTTPError) as error:
            self.post(host,dict(self.write,revision='2'*32))
        self.assertEqual(error.exception.code,409)
        self.assertEqual(self.post(host,self.load)['text'],self.doc)
