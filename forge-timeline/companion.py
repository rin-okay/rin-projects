"""Run alongside Forge with Python 3.10+. No pip packages required."""
import argparse
import threading
import workflow
import workspace_store
import gzip
import io
import sqlite3
import zlib
import json
import hashlib
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib import request, error, parse

ROOT = Path(__file__).resolve().parent


def node_scripts():
    scripts = {}
    for folder in (ROOT/'nodes', Path.home()/'.rin-forge-timeline'/'nodes'):
        for script in sorted(folder.glob('*/node.js')):
            name = script.parent.name
            if re.fullmatch('[a-z][a-z0-9_]*', name) and script.is_file():
                scripts.setdefault('/nodes/'+name+'/node.js', script)
    return scripts


_index_lock = threading.Lock()
_indexes = {}


def browser_index(server, payload):
    key = workspace_store.token(payload.get('key'))
    folder = payload.get('folder')
    if folder not in workspace_store.FOLDERS:
        raise ValueError('Invalid folder')
    slot = key, folder
    with _index_lock:
        job = _indexes.get(slot)
        if payload.get('action') == 'browserStatus':
            if not job:
                raise ValueError('Unknown index')
            return job.copy()
        if job and not job['done']:
            return job.copy()
        if any(not j['done'] for j in _indexes.values()):
            return dict(done=True,error='Another folder is being indexed. Try again shortly.')
        _indexes.clear()
        job = _indexes[slot] = dict(done=False,found=0,added=0,skipped=0,remaining=0)

        def run():
            try:
                workspace_store.scan_browser(key,getattr(server,'workspace_path',None),folder,
                                             server.workflow.bridge,job)
            except Exception as exc:
                job['error'] = str(exc)
            finally:
                job['done'] = True
        threading.Thread(target=run,daemon=True).start()
        return job.copy()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    upload_timeout = 25
    def reply(self, code, data, mime='application/json', filename=None):
        content_range=None
        etag=None
        if filename and code==200:
            etag='"'+hashlib.sha256(data).hexdigest()+'"'
            # Match normal file-server behavior for native image consumers.
            if self.command=='GET' and self.headers.get('If-Range',etag)==etag:
                match=re.fullmatch(r'bytes=([0-9]{0,20})-([0-9]{0,20})',self.headers.get('Range',''))
                if match and any(match.groups()):
                    first,last=match.groups()
                    total=len(data)
                    start=int(first) if first else max(0,total-int(last))
                    end=min(total-1,int(last)) if first and last else total-1
                    if start>=total or end<start:
                        code=416;data=b'';content_range=f'bytes */{total}'
                    else:
                        data=data[start:end+1];code=206;content_range=f'bytes {start}-{end}/{total}'
        self.send_response(code)
        if code>=400:
            self.close_connection=True
            self.send_header('Connection','close')
        self.send_header('Content-Type',mime)
        if self.path=='/workspace' and len(data)>4096 and 'gzip' in self.headers.get('Accept-Encoding',''):
            data=gzip.compress(data,compresslevel=3)
            self.send_header('Content-Encoding','gzip')
            self.send_header('Vary','Accept-Encoding')
        self.send_header('Content-Length',str(len(data)))
        cache = 'private, max-age=60' if filename else 'no-store'
        if self.path.startswith('/thumb-') and code==200 and mime=='image/jpeg':
            cache = 'private, max-age=86400'
        self.send_header('Cache-Control',cache)
        if filename:
            self.send_header('Content-Disposition',f'inline; filename="{filename}"')
            self.send_header('Accept-Ranges','bytes')
            if etag:self.send_header('ETag',etag)
            if content_range:self.send_header('Content-Range',content_range)
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        if not filename:self.send_header('Content-Security-Policy',"default-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        if self.command!="HEAD":self.wfile.write(data)

    def do_GET(self):
        # The companion is a trusted-LAN service. Reject cross-site requests
        # and DNS-rebinding hostnames without requiring a browser login.
        host=self.headers.get('Host','')
        if host not in self.server.allowed_hosts:
            return self.reply(403,b'{"detail":"Open Timeline using its LAN IP address"}')
        origin=self.headers.get('Origin')
        if origin and origin != 'http://'+host:
            return self.reply(403,b'{"detail":"Cross-origin request rejected"}')
        if self.command=='GET' and (self.path=='/' or self.path.startswith('/nodes/')):
            scripts = node_scripts()
            if self.path=='/':
                tags=''.join(f'<script defer src="{url}"></script>' for url in scripts)
                page=(ROOT/'index.html').read_text(encoding='utf-8')
                return self.reply(200,page.replace('<script defer src="/app.js"',tags+'<script defer src="/app.js"').encode(),'text/html; charset=utf-8')
            if self.path in scripts:
                return self.reply(200,scripts[self.path].read_bytes(),'text/javascript; charset=utf-8')
            return self.reply(404,b'{}')
        if self.command=='GET' and self.path in ('/app.js','/timeline.css','/workspace.js'):
            name,mime={'/workspace.js':('workspace.js','text/javascript'),'/':('index.html','text/html; charset=utf-8'),'/app.js':('app.js','text/javascript'),'/timeline.css':('timeline.css','text/css')}[self.path]
            return self.reply(200,(ROOT/name).read_bytes(),mime)
        body=None
        if self.command=='POST' and self.path=='/metadata':
            if self.headers.get_content_type()!='application/octet-stream':
                return self.reply(415,b'{"detail":"Expected image bytes"}')
            size=self.headers.get('Content-Length','')
            if not re.fullmatch('[0-9]{1,8}',size) or not 0<int(size)<=32*1024*1024:
                return self.reply(413,b'{"detail":"Choose an image up to 32 MiB"}')
            # Never leave a partial/stalled browser upload occupying a worker indefinitely.
            old_timeout=self.connection.gettimeout()
            self.connection.settimeout(self.upload_timeout)
            try:
                body=self.rfile.read(int(size))
            except TimeoutError:
                return self.reply(408,b'{"detail":"Image upload timed out. Retry with the original image."}')
            finally:
                self.connection.settimeout(old_timeout)
            if len(body)!=int(size):
                return self.reply(400,b'{"detail":"Incomplete image upload. Please retry."}')
        elif self.command=='POST' and self.path in ('/command','/workflow','/workspace'):
            if self.headers.get_content_type()!='application/json':
                return self.reply(415,b'{"detail":"Expected application/json"}')
            size=self.headers.get('Content-Length','')
            limit={'/workspace':workspace_store.MAX_BYTES,'/workflow':33554432}.get(self.path,12582912)
            if not re.fullmatch('[0-9]{1,9}',size) or not 0<int(size)<=limit:
                return self.reply(400,b'{"detail":"Invalid command size"}')
            # A disconnected client must not execute a partial command or
            # leave a worker blocked waiting for the missing request bytes.
            old_timeout=self.connection.gettimeout()
            self.connection.settimeout(self.upload_timeout)
            try:
                body=self.rfile.read(int(size))
            except TimeoutError:
                return self.reply(408,b'{"detail":"Command upload timed out. Retry the request."}')
            finally:
                self.connection.settimeout(old_timeout)
            if len(body)!=int(size):
                return self.reply(400,b'{"detail":"Incomplete command upload. Please retry."}')
            if self.path=='/workspace':
                try:
                    if self.headers.get('X-Timeline-Compression')=='gzip':
                        with gzip.GzipFile(fileobj=io.BytesIO(body)) as stream:
                            body=stream.read(limit+1)
                        if len(body)>limit:
                            return self.reply(413,b'{"detail":"Workspace exceeds 128 MiB"}')
                    payload=json.loads(body)
                except (ValueError,RecursionError,OSError,EOFError,zlib.error):
                    return self.reply(400,b'{"detail":"Invalid workspace upload"}')
                try:
                    if isinstance(payload,dict) and payload.get('action') in ('browserIndex','browserStatus'):
                        result=browser_index(self.server,payload)
                    else:
                        result=workspace_store.command(payload,getattr(self.server,'workspace_path',None))
                    return self.reply(200,json.dumps(result,ensure_ascii=False).encode())
                except workspace_store.Conflict:
                    return self.reply(409,b'{"detail":"Workspace changed in another page. Reload before editing."}')
                except (ValueError,RecursionError,TypeError):
                    return self.reply(400,b'{"detail":"Invalid workspace data"}')
                except (sqlite3.Error,OSError,EOFError,zlib.error):
                    return self.reply(503,b'{"detail":"PC workspace unavailable. Check disk space and permissions."}')
            if self.path=='/workflow':
                try:
                    result=self.server.workflow.command(json.loads(body))
                    return self.reply(200,json.dumps(result).encode())
                except (ValueError,TypeError,KeyError,AttributeError) as exc:
                    return self.reply(409,json.dumps(dict(detail=str(exc))).encode())
        elif self.command not in ('GET','HEAD') or not re.fullmatch(r'/(state|thumb-[0-9a-f]{32}(?:-latent)?|[0-9a-f]{32}(?:-latent)?(?:-display)?(?:\.(?:png|jpg|jpeg|webp|avif|jxl|heif))?)',self.path):
            return self.reply(404,b'{}')
        backend_path=re.sub(r'\.(png|jpg|jpeg|webp|avif|jxl|heif)$','',self.path)
        req=request.Request(self.server.target+backend_path,body,headers={
            'Content-Type':'application/octet-stream' if backend_path=='/metadata' else 'application/json','X-Timeline-Key':self.server.key})
        # Large photo normalization can take longer than a generation command.
        # Bounded image operations get an extended timeout.
        timeout=30 if backend_path=='/metadata' else 12
        if body and self.path=='/command':
            try:
                if json.loads(body).get('action') in ('controlImage','controlDetect','lumexPreview'):timeout=60
            except (ValueError,AttributeError):pass
        try:
            with request.urlopen(req,timeout=timeout) as res:
                types={'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/avif':'avif','image/jxl':'jxl','image/heif':'heif'}
                mime=res.headers.get_content_type()
                filename=None
                if mime in types and re.fullmatch(r'/[0-9a-f]{32}(?:-latent)?(?:-display)?',backend_path):
                    native=re.fullmatch(r'inline; filename="(timeline-[0-9a-f]{32}(?:-latent)?(?:-display)?\.(?:png|jpg|jpeg|webp|avif|jxl|heif))"',res.headers.get('Content-Disposition',''))
                    filename=native.group(1) if native else 'timeline-'+backend_path[1:]+'.'+types[mime]
                elif mime not in types:
                    mime='application/json'
                return self.reply(200,res.read(),mime,filename)
        except error.HTTPError as exc:
            return self.reply(exc.code,exc.read())
        except TimeoutError:
            return self.reply(504,b'{"detail":"Forge timed out. Retry when it is idle."}')
        except OSError:
            return self.reply(502,b'{"detail":"Could not reach Forge. Check its port and extension."}')

    do_POST=do_GET
    do_HEAD=do_GET

    def log_message(self,*args):
        pass


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--forge',default='http://127.0.0.1:7860')
    parser.add_argument('--host',default='127.0.0.1')
    parser.add_argument('--port',type=int,default=7863)
    args=parser.parse_args()
    url=parse.urlsplit(args.forge)
    if url.hostname not in ('localhost','127.0.0.1','::1') or url.scheme not in ('http','https'):
        parser.error('Use a local Forge URL')
    key=Path.home()/'.rin-forge-timeline-key'
    if not key.exists():
        parser.error('Start Forge with the extension installed under the same user first.')
    with ThreadingHTTPServer((args.host,args.port),Handler) as server:
        server.target=args.forge.rstrip('/')+'/rin-timeline/v1'
        server.key=key.read_text().strip()
        # For LAN access bind the PC's actual private IPv4 address rather
        # than all interfaces. Controller already supplies this address.
        server.workflow=workflow.connect(server)
        actual_port=server.server_port
        server.allowed_hosts={f'{args.host}:{actual_port}'}
        if args.host in ('localhost','127.0.0.1'):
            server.allowed_hosts.update({f'localhost:{actual_port}',f'127.0.0.1:{actual_port}'})
        print(f'Open http://{args.host}:{actual_port}/',flush=True)
        server.serve_forever()


if __name__=='__main__':
    main()
