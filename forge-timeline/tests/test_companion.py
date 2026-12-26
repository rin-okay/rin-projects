import sys
import threading
import unittest
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.request import Request, urlopen
from urllib.error import HTTPError
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from companion import Handler

class Backend(BaseHTTPRequestHandler):
    def do_GET(self):
        assert self.headers['X-Timeline-Key']=='test-internal-key'
        self.send_response(200)
        self.send_header('Content-Type','application/json')
        self.end_headers()
        self.wfile.write(b'{"job":{},"records":[]}')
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

    def test_no_browser_key(self):
        for path in ('/','/app.js','/state'):
            with urlopen(self.url+path) as r:self.assertEqual(r.status,200)
        with urlopen(Request(self.url+'/command',b'{}',{'Content-Type':'application/json'})) as r:
            self.assertEqual(r.status,200)

    def test_node_discovery(self):
        with urlopen(self.url+'/') as res:
            page=res.read().decode()
        self.assertLess(page.index('/nodes/seed/node.js'),page.index('/app.js'))
        with urlopen(self.url+'/nodes/seed/node.js') as res:
            self.assertIn(b'timelineNodes',res.read())
        with self.assertRaises(HTTPError):
            urlopen(self.url+'/nodes/seed/../../companion.py')

    def test_foreign_host_and_origin(self):
        for headers in ({'Host':'external.invalid'},{'Origin':'http://external.invalid'}):
            with self.assertRaises(HTTPError) as e:urlopen(Request(self.url+'/state',headers=headers))
            self.assertEqual(e.exception.code,403)
        with self.assertRaises(HTTPError) as e:urlopen(Request(self.url+'/command',b'{}',{'Content-Type':'text/plain'}))
        self.assertEqual(e.exception.code,415)

if __name__=='__main__':unittest.main()
