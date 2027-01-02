import sys
import re
import base64
import threading
import unittest
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen
from urllib.error import HTTPError
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from companion import Handler

PNG=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6foAAAAASUVORK5CYII=')

class Backend(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.headers['X-Timeline-Key']=='test-internal-key'
        # Consume command uploads before closing the socket to avoid a TCP reset.
        if self.path=='/command' and self.command=='POST':
            self.rfile.read(int(self.headers['Content-Length']))
        if self.path.startswith('/thumb-'):
            self.send_response(200)
            self.send_header('Content-Type','image/jpeg')
            self.end_headers()
            self.wfile.write(b'cached-jpeg')
            return
        if self.path=='/metadata':
            assert self.headers.get_content_type()=='application/octet-stream'
            body=self.rfile.read(int(self.headers['Content-Length']))
            assert body==PNG
            self.send_response(200)
            self.send_header('Content-Type','application/json')
            self.end_headers()
            self.wfile.write(b'{"metadata":"Steps: 21, Seed: 123"}')
            return
        self.send_response(200)
        image=bool(re.fullmatch(r'/[0-9a-f]{32}(?:-latent)?(?:-display)?',self.path))
        jpeg=image and self.path[1:33]=='b'*32 and not self.path.endswith('-display')
        webp=image and self.path[1:33]=='c'*32 and not self.path.endswith('-display')
        self.send_header('Content-Type','image/webp' if webp else 'image/jpeg' if jpeg else 'image/png' if image else 'application/json')
        if jpeg:self.send_header('Content-Disposition','inline; filename="timeline-'+self.path[1:]+'.jpeg"')
        self.end_headers()
        self.wfile.write(b'webp-bytes' if webp else b'jpeg-bytes' if jpeg else PNG if image else b'{"job":{},"records":[]}')
    do_POST=do_GET
    def log_message(self,*args):pass

class TestCompanion(unittest.TestCase):
    def setUp(self):
        self.backend=ThreadingHTTPServer(('127.0.0.1',0),Backend)
        self.web=ThreadingHTTPServer(('127.0.0.1',0),Handler)
        self.web.allowed_hosts={f'127.0.0.1:{self.web.server_port}'}
        self.web.target=f'http://127.0.0.1:{self.backend.server_port}'
        self.web.key='test-internal-key'
        for server in (self.backend,self.web):
            self.addCleanup(server.server_close)
            self.addCleanup(server.shutdown)
            threading.Thread(target=server.serve_forever,daemon=True).start()
        self.url=f'http://127.0.0.1:{self.web.server_port}'

    def test_thumbnail_proxy(self):
        with urlopen(self.url+'/thumb-'+'a'*32+'-latent') as r:
            self.assertEqual(r.read(),b'cached-jpeg')
            self.assertEqual(r.headers['Cache-Control'],'private, max-age=86400')
            self.assertEqual(r.headers['Content-Type'],'image/jpeg')
        with self.assertRaises(HTTPError):
            urlopen(self.url+'/thumb-invalid')

    def test_metadata_upload(self):
        import json
        with urlopen(Request(self.url+'/metadata',PNG,{'Content-Type':'application/octet-stream'})) as r:
            self.assertEqual(json.load(r)['metadata'],'Steps: 21, Seed: 123')
        with self.assertRaises(HTTPError) as e:
            urlopen(Request(self.url+'/metadata',PNG,{'Content-Type':'text/plain'}))
        self.assertEqual(e.exception.code,415)

    def test_incomplete_metadata_upload(self):
        import socket
        with socket.create_connection(('127.0.0.1',self.web.server_port),timeout=3) as conn:
            headers=(f'POST /metadata HTTP/1.1\r\nHost: 127.0.0.1:{self.web.server_port}\r\n'
                     'Content-Type: application/octet-stream\r\nContent-Length: 100\r\n\r\n')
            conn.sendall(headers.encode()+b'short')
            conn.shutdown(socket.SHUT_WR)
            response=b''
            while part:=conn.recv(4096):
                response+=part
            self.assertIn(b'400 Bad Request',response)
            self.assertIn(b'Incomplete image upload',response)

    def test_incomplete_json_upload_never_executes_command(self):
        import socket
        from unittest.mock import Mock
        self.web.workflow = Mock()
        self.web.workflow.command.return_value = {}
        body = b'{"action":"sync"}'
        for path in ('/workflow', '/command'):
            with self.subTest(path=path), socket.create_connection(('127.0.0.1',self.web.server_port),timeout=3) as conn:
                headers=(f'POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{self.web.server_port}\r\n'
                         f'Content-Type: application/json\r\nContent-Length: {len(body)+20}\r\n\r\n')
                conn.sendall(headers.encode()+body)
                conn.shutdown(socket.SHUT_WR)
                response=b''
                while part:=conn.recv(4096):
                    response+=part
                self.assertIn(b'400 Bad Request',response)
                self.assertIn(b'Incomplete command upload',response)
        self.web.workflow.command.assert_not_called()

    def test_stalled_command_upload_times_out(self):
        import socket
        from unittest.mock import Mock, patch
        self.web.workflow = Mock()
        with patch.object(Handler,'upload_timeout',.1), socket.create_connection(('127.0.0.1',self.web.server_port),timeout=3) as conn:
            headers=(f'POST /workflow HTTP/1.1\r\nHost: 127.0.0.1:{self.web.server_port}\r\n'
                     'Content-Type: application/json\r\nContent-Length: 100\r\n\r\n')
            conn.sendall(headers.encode()+b'{')
            response=b''
            while part:=conn.recv(4096):
                response+=part
            self.assertIn(b'408 Request Timeout',response)
            self.assertIn(b'Command upload timed out',response)
        self.web.workflow.command.assert_not_called()

    def test_no_browser_key(self):
        for path in ('/','/app.js','/state'):
            with urlopen(self.url+path) as r:self.assertEqual(r.status,200)
        with urlopen(Request(self.url+'/command',b'{}',{'Content-Type':'application/json'})) as r:
            self.assertEqual(r.status,200)

    def test_companion_styles_are_private(self):
        # Forge auto-loads this filename from every enabled extension.
        css=(Path(__file__).resolve().parents[1]/'style.css').read_text()
        self.assertFalse(re.sub(r'/\*.*?\*/','',css,flags=re.S).strip())
        with urlopen(self.url+'/') as r:
            self.assertIn(b'href="/timeline.css"',r.read())
        with urlopen(self.url+'/timeline.css') as r:
            self.assertEqual(r.headers.get_content_type(),'text/css')
            self.assertIn(b'.editor-pane',r.read())
        with self.assertRaises(HTTPError):
            urlopen(self.url+'/style.css')

    def test_node_discovery(self):
        with urlopen(self.url+'/') as res:
            page=res.read().decode()
        self.assertLess(page.index('/nodes/seed/node.js'),page.index('/app.js'))
        with urlopen(self.url+'/nodes/seed/node.js') as res:
            self.assertIn(b'timelineNodes',res.read())
        with self.assertRaises(HTTPError):
            urlopen(self.url+'/nodes/seed/../../companion.py')

    def test_png_urls(self):
        for suffix in ('', '.png', '-latent', '-latent.png'):
            uid='a'*32
            with urlopen(self.url+'/'+uid+suffix) as r:
                self.assertEqual(r.headers.get_content_type(),'image/png')
                self.assertIn('inline; filename="timeline-'+uid+suffix.removesuffix('.png')+'.png"',r.headers['Content-Disposition'])
                self.assertIn('private',r.headers['Cache-Control'])
                self.assertEqual(r.read(),PNG)
        with urlopen(self.url+'/state') as r:
            self.assertEqual(r.headers['Cache-Control'],'no-store')
        with self.assertRaises(HTTPError):
            urlopen(self.url+'/state.png')

    def test_native_image_proxy(self):
        uid='b'*32
        for suffix in ('.jpeg','-latent.jpeg'):
            with urlopen(self.url+'/'+uid+suffix) as r:
                self.assertEqual(r.headers.get_content_type(),'image/jpeg')
                self.assertEqual(r.headers['Content-Disposition'],'inline; filename="timeline-'+uid+suffix+'"')
                self.assertEqual(r.read(),b'jpeg-bytes')
        for suffix in ('-display.png','.webp','-latent.webp'):
            uid='c'*32 if suffix.endswith('.webp') else 'b'*32
            with urlopen(self.url+'/'+uid+suffix) as r:
                is_webp=suffix.endswith('.webp')
                self.assertEqual(r.headers.get_content_type(),'image/webp' if is_webp else 'image/png')
                self.assertEqual(r.read(),b'webp-bytes' if is_webp else PNG)
                self.assertNotIn('Content-Security-Policy',r.headers)
                self.assertEqual(r.headers['Content-Disposition'],'inline; filename="timeline-'+uid+suffix+'"')

        with self.assertRaises(HTTPError) as exc:
            urlopen(self.url+'/'+uid+'-photos.webp')
        self.assertEqual(exc.exception.code,404)

    def test_native_image_head_and_range(self):
        path=self.url+'/'+('a'*32)+'.png'
        with urlopen(Request(path,method='HEAD')) as r:
            self.assertEqual(r.status,200)
            self.assertEqual(int(r.headers['Content-Length']),len(PNG))
            self.assertEqual(r.headers['Accept-Ranges'],'bytes')
            self.assertEqual(r.read(),b'')
            etag=r.headers['ETag']
        with urlopen(Request(path,headers={'Range':'bytes=0-7','If-Range':etag})) as r:
            self.assertEqual(r.status,206)
            self.assertEqual(r.headers['Content-Range'],f'bytes 0-7/{len(PNG)}')
            self.assertEqual(r.read(),PNG[:8])
        with urlopen(Request(path,headers={'Range':'bytes=-8'})) as r:
            self.assertEqual(r.status,206)
            self.assertEqual(r.read(),PNG[-8:])
        with self.assertRaises(HTTPError) as e:
            urlopen(Request(path,headers={'Range':'bytes=9999-'}))
        self.assertEqual(e.exception.code,416)

    def test_foreign_host_and_origin(self):
        for headers in ({'Host':'external.invalid'},{'Origin':'http://external.invalid'}):
            with self.assertRaises(HTTPError) as e:urlopen(Request(self.url+'/state',headers=headers))
            self.assertEqual(e.exception.code,403)
        with self.assertRaises(HTTPError) as e:urlopen(Request(self.url+'/command',b'{}',{'Content-Type':'text/plain'}))
        self.assertEqual(e.exception.code,415)

if __name__=='__main__':unittest.main()
