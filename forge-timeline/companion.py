"""Run alongside Forge with Python 3.10+. No pip packages required."""
import argparse
import json
import os
import re
import secrets
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib import request, error, parse

ROOT = Path(__file__).resolve().parent


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, data, mime='application/json'):
        self.send_response(code)
        self.send_header('Content-Type',mime)
        self.send_header('Content-Length',str(len(data)))
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Content-Security-Policy',"default-src 'self'; connect-src 'self'; img-src blob:; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.command=='GET' and self.path in ('/','/app.js','/style.css'):
            name,mime={'/':('index.html','text/html; charset=utf-8'),'/app.js':('app.js','text/javascript'),'/style.css':('style.css','text/css')}[self.path]
            return self.reply(200,(ROOT/name).read_bytes(),mime)
        if not secrets.compare_digest(self.headers.get('X-Session','').encode(),self.server.session.encode()):
            return self.reply(403,b'{"detail":"Open the full link printed by companion.py"}')
        body=None
        if self.command=='POST' and self.path=='/command':
            size=self.headers.get('Content-Length','')
            if not re.fullmatch('[0-9]{1,5}',size) or not 0<int(size)<=65536:
                return self.reply(400,b'{"detail":"Invalid command size"}')
            body=self.rfile.read(int(size))
        elif self.command!='GET' or not re.fullmatch('/(state|[0-9a-f]{32})',self.path):
            return self.reply(404,b'{}')
        req=request.Request(self.server.target+self.path,body,headers={
            'Content-Type':'application/json','X-Timeline-Key':self.server.key})
        try:
            with request.urlopen(req,timeout=12) as res:
                mime='image/png' if res.headers.get_content_type()=='image/png' else 'application/json'
                return self.reply(200,res.read(),mime)
        except error.HTTPError as exc:
            return self.reply(exc.code,exc.read())
        except OSError:
            return self.reply(502,b'{"detail":"Could not reach Forge. Check its port and extension."}')

    do_POST=do_GET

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
        server.session=os.environ.get("RIN_TIMELINE_SESSION") or secrets.token_hex(24)
        if not re.fullmatch("[0-9a-f]{48}",server.session):
            parser.error("Invalid controller session key")
        print(f'Open http://{args.host}:{args.port}/#{server.session}',flush=True)
        server.serve_forever()


if __name__=='__main__':
    main()
