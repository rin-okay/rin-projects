import base64
import io
import zipfile
import http.client
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import unittest
from unittest.mock import patch, Mock
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from storage import Store, digest
from controller import App, Server, Handler, validate


class StorageTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base=Path(self.temp.name).resolve()
        self.root=self.base/'root';self.root.mkdir()
        self.store=Store({'forge':str(self.root)},self.base/'backups')

    def test_escape_and_windows_names(self):
        for path in ['../escape','a/../../b','/tmp/a','C:/a','a\\b','x:stream','CON','nul.txt','a.','a ','a//b','a/./b','a\x00b']:
            with self.subTest(path=path),self.assertRaises(ValueError):self.store.path('forge',path)

    def test_symlink_and_hardlink(self):
        (self.base/'outside').write_text('private')
        try:
            (self.root/'link').symlink_to(self.base/'outside')
        except OSError:
            pass  # Windows may require Developer Mode for symlinks.
        else:
            with self.assertRaises(ValueError):self.store.read('forge','link')
        os.link(self.base/'outside',self.root/'hard')
        with self.assertRaises(ValueError):self.store.read('forge','hard')

    def test_write_conflict_backup_restore_delete(self):
        a=self.store.write('forge','x.txt',b'first',None)
        with self.assertRaises(FileExistsError):self.store.write('forge','x.txt',b'wrong',None)
        b=self.store.write('forge','x.txt',b'second',a)
        history=self.store.versions();self.assertEqual(len(history),1)
        c=self.store.restore(history[0]['id'],b)
        self.assertEqual(self.store.read('forge','x.txt'),b'first')
        self.store.mutate('delete','forge','x.txt',c)
        self.assertEqual(len(self.store.versions()),3)
        self.assertFalse((self.root/'x.txt').exists())

    def test_directory_and_rename(self):
        self.store.mutate('mkdir','forge','dir')
        self.store.write('forge','dir/a',b'hello',None)
        with self.assertRaises(ValueError):self.store.mutate('delete','forge','dir')
        self.store.mutate('rename','forge','dir/a',digest(b'hello'),'dir/b')
        self.assertEqual(self.store.read('forge','dir/b'),b'hello')
        with self.assertRaises(ValueError):self.store.mutate('delete','forge','')


class ServiceRestartTests(unittest.TestCase):
    def test_forge_restart_cycles_managed_companion(self):
        app = App.__new__(App)
        calls = []
        forge = Mock()
        timeline = Mock()
        forge.health.return_value = {'running':True,'listening':True}
        timeline.health.return_value = {'running':True,'listening':True}
        forge.action.side_effect = lambda action: calls.append(('forge',action)) or {'running':True}
        timeline.action.side_effect = lambda action: calls.append(('timeline',action)) or {'running':action=='start'}
        app.services = {'forge':forge,'timeline':timeline}
        app.service_action('forge','restart')
        self.assertEqual(calls,[('timeline','stop'),('forge','restart'),('timeline','start')])

    def test_start_already_running_does_not_cycle_companion(self):
        app = App.__new__(App)
        forge = Mock()
        timeline = Mock()
        forge.health.return_value = {'running':True,'listening':True}
        app.services = {'forge':forge,'timeline':timeline}
        app.service_action('forge','start')
        timeline.action.assert_not_called()


class HTTPTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory();base=Path(cls.temp.name).resolve()
        root=base/'files';root.mkdir();cls.root=root
        cls.config=dict(bind='127.0.0.1',port=7869,allowed_clients=['127.0.0.0/8'],
            roots={'forge':str(root),'mobile':str(root)},services={n:dict(cwd=str(root),command='never executed',port=p) for n,p in [('forge',7860),('mobile',7862)]})
        cls.app=App(cls.config,base/'data',demo=True)
        cls.server=Server(('127.0.0.1',0),Handler);cls.server.app=cls.app
        cls.thread=threading.Thread(target=cls.server.serve_forever,daemon=True);cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown();cls.server.server_close();cls.temp.cleanup()

    def request(self,path,body=None,headers=None):
        conn=http.client.HTTPConnection('127.0.0.1',self.server.server_port)
        h={'Host':'127.0.0.1:7869',**(headers or {})}
        conn.request('POST' if body is not None else 'GET',path,json.dumps(body) if body is not None else None,h)
        response=conn.getresponse();data=response.read();status=response.status;cookie=response.getheader('Set-Cookie');conn.close()
        return status,data,cookie

    def client_headers(self):
        status,data,_=self.request('/api/status')
        self.assertEqual(status,200)
        return {'X-CSRF-Token':json.loads(data)['csrf']}

    def test_no_password_host_origin_csrf(self):
        self.assertEqual(self.request('/api/status')[0],200)
        self.assertEqual(self.request('/',headers={'Host':'evil.example:7869'})[0],403)
        self.assertEqual(self.request('/api/write',{}, {'Origin':'http://evil.test'})[0],403)
        h=self.client_headers();self.assertEqual(self.request('/api/status',headers=h)[0],200)
        self.assertEqual(self.request('/api/write',{'root':'forge','path':'x','text':'bad'},{})[0],403)
        self.assertEqual(self.request('/api/service',{'name':'forge','action':'start'},h)[0],400)
        self.assertNotIn(b'"hash"',self.request('/api/config',headers=h)[1])

    def test_restart_rejects_demo_and_bad_token(self):
        path = '/api/controller/restart'
        self.assertEqual(self.request(path, {})[0], 403)
        self.assertEqual(self.request(path, {}, self.client_headers())[0], 400)
        _, data, _ = self.request('/api/status')
        self.assertFalse(json.loads(data)['can_restart_controller'])

    def test_restart_starts_only_registered_helper(self):
        path = '/api/controller/restart'
        headers = self.client_headers()
        with patch.object(self.app, 'restart_helper', 'Forge LAN Controller Restart'), \
                patch.object(self.app, 'restart_pending_until', 0), \
                patch.dict(os.environ, {'SystemRoot': 'C:/Windows'}), \
                patch('controller.subprocess.CREATE_NO_WINDOW', 0, create=True), \
                patch('controller.subprocess.run') as launch:
            launch.return_value.returncode = 0
            self.assertEqual(self.request(path, {'task': 'Other Task'}, headers)[0], 400)
            launch.assert_not_called()
            self.assertEqual(self.request(path, {}, headers)[0], 202)
            self.assertEqual(launch.call_args.args[0][1:], ['/Run', '/TN', '\\Forge LAN Controller Restart'])
            self.assertEqual(self.request(path, {}, headers)[0], 409)
            launch.assert_called_once()
            _, data, _ = self.request('/api/status')
            self.assertTrue(json.loads(data)['restarting'])

    def test_file_api_and_xss(self):
        h=self.client_headers()
        status,_,_=self.request('/api/write',dict(root='forge',path='example.txt',text='<script>alert(1)</script>',revision=None),h)
        self.assertEqual(status,200)
        status,data,_=self.request('/api/read?root=forge&path=example.txt',headers=h)
        self.assertEqual(status,200);self.assertEqual(json.loads(data)['text'],'<script>alert(1)</script>')
        self.assertEqual(self.request('/api/read?root=forge&path=../outside',headers=h)[0],400)
        self.assertEqual(self.request('/api/write',dict(root='forge',path='example.txt',text='stale',revision=None),h)[0],409)
        self.assertEqual(self.request('/api/write',dict(root='mobile',path='blob',base64=base64.b64encode(b'\x00\xff').decode(),revision=None),h)[0],200)
        self.assertEqual(self.request('/api/download?root=mobile&path=blob',headers=h)[1],b'\x00\xff')

    def test_zip_http_preview_apply(self):
        h=self.client_headers()
        buffer=io.BytesIO()
        with zipfile.ZipFile(buffer,'w') as archive:
            archive.writestr('new-extension/scripts/main.py','print("extension")')
        status,data,_=self.request('/api/zip/preview',dict(root='forge',path='',base64=base64.b64encode(buffer.getvalue()).decode()),h)
        self.assertEqual(status,200,data)
        token=json.loads(data)['token']
        self.assertEqual(self.request('/api/zip/apply',dict(token=token,overwrite=False),h)[0],200)
        self.assertEqual((self.root/'new-extension/scripts/main.py').read_text(),'print("extension")')

    def test_lan_config(self):
        for address in ['0.0.0.0','8.8.8.8','::','example.com']:
            with self.assertRaises(ValueError):validate({**self.config,'bind':address})


if __name__=='__main__':unittest.main()

