"""Forge LAN Controller — Python 3.11+, standard library only."""
# Run before importing any controller modules, so the same scheduled task
# executes the freshly updated source in the same process.
if __name__ == '__main__':
    import self_update
    self_update.before_start(__file__)

import argparse
import base64
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import threading
import time
from urllib.parse import urlsplit, parse_qs
from storage import Store, atomic, digest
import winjob
import zipfile
from archives import Imports
import timeline_update
import self_update

HERE = Path(__file__).resolve().parent
PRIVATE = [ipaddress.ip_network(s) for s in ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16','127.0.0.0/8')]


def validate(config):
    addr = ipaddress.ip_address(config['bind'])
    if addr.version != 4 or not any(addr in n for n in PRIVATE):
        raise ValueError('Bind must be a specific RFC1918 LAN IPv4 address or loopback')
    if config['port'] != 7869:
        raise ValueError('Controller port must be 7869')
    networks = [ipaddress.ip_network(n) for n in config['allowed_clients']]
    if not networks or any(n.version != 4 or not any(n.subnet_of(p) for p in PRIVATE) for n in networks):
        raise ValueError('Client networks must be subsets of RFC1918 or loopback')
    for name in config['services']:
        s = config['services'][name]
        if not 1024 <= s['port'] <= 65535 or s['port'] == 7869:
            raise ValueError('Invalid service port')
        if not isinstance(s['command'], str) or not s['command'].strip():
            raise ValueError('Missing launch command')
        if not Path(s['cwd']).is_absolute():
            raise ValueError('Service folders must be absolute')
    if len({s['port'] for s in config['services'].values()}) != len(config['services']):
        raise ValueError('Service ports must differ')
    return networks


class Service:
    def __init__(self, name, config, data):
        self.name, self.config = name, config
        self.job = None
        self.started = None
        self.prepare = None
        self.update_status = ""
        self.lock = threading.RLock()
        self.log = data / (name + '.log')

    def health(self):
        with self.lock:
            count = self.job.active() if self.job else 0
            if self.job and not count:
                self.job.close()
                self.job = None
            listening = False
            try:
                with socket.create_connection((self.config.get('health_host','127.0.0.1'), self.config['port']), timeout=.25):
                    listening = True
            except OSError:
                pass
            return dict(name=self.name, running=bool(count), processes=count,
                pid=self.job.pid if self.job else None, listening=listening,
                status=('running' if listening else 'starting / not listening') if count else ('external listener' if listening else 'stopped'),
                uptime=int(time.time()-self.started) if count else 0, port=self.config['port'],
                update=self.update_status, url=(f"http://{self.config['health_host']}:{self.config['port']}/"
                    if self.name=='timeline' and count and listening else None))

    def action(self, action):
        with self.lock:
            if action not in ('start','stop','restart'):
                raise ValueError('Unknown service action')
            if action in ('stop','restart') and self.job:
                self.job.close()  # intentional hard tree stop; no desktop input or taskkill
                self.job = None
                deadline = time.monotonic()+5
                while self.health()['listening'] and time.monotonic()<deadline:
                    time.sleep(.1)
            if action in ('start','restart'):
                state = self.health()
                if state['running']:
                    return state
                if state['listening']:
                    raise ValueError('Port occupied by an unmanaged process. Controller will not kill it.')
                if self.prepare:
                    self.update_status = self.prepare()
                env = dict(os.environ, PYTHONUNBUFFERED='1', GRADIO_ANALYTICS_ENABLED='False',
                    HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', GIT_TERMINAL_PROMPT='0', GCM_INTERACTIVE='Never')
                env.update(self.config.get('env', {}))
                if self.log.exists() and self.log.stat().st_size > 8*1024*1024:
                    os.replace(self.log, self.log.with_suffix('.previous.log'))
                self.job = winjob.Job(self.config['command'], Path(self.config['cwd']), env, self.log)
                self.started = time.time()
            return self.health()


class App:
    def __init__(self, config, data, demo=False, restart_helper=None):
        self.config, self.data, self.demo = config, data, demo
        # Preserve the existing config.json and derive Timeline from the existing Forge path.
        forge = config['services']['forge']
        timeline = Path(forge['cwd'])/'extensions'/'forge-timeline'
        if 'timeline' not in config['services']:
            config['services']['timeline'] = dict(cwd=str(timeline),port=7863,autostart=False,
                health_host=config['bind'], command=subprocess.list2cmdline([sys.executable,'companion.py',
                    '--host',config['bind'],'--port','7863','--forge',f"http://127.0.0.1:{forge['port']}"]),env={})
        self.networks = validate(config)
        if config['services']['timeline']['port'] != 7863:
            raise ValueError('Timeline uses port 7863')
        data.mkdir(parents=True, exist_ok=True)
        self.store = Store(config['roots'], data/'backups')
        self.imports = Imports(self.store, data/'imports')
        # Exclude application code/config from remote management.
        for root in self.store.roots.values():
            if HERE.is_relative_to(root.resolve()) or data.resolve().is_relative_to(root.resolve()):
                raise ValueError('File roots cannot contain the controller or its data')
        self.services = {n:Service(n,s,data) for n,s in config['services'].items()}
        def prepare_timeline():
            (self.data/'timeline-enabled').touch()
            health = self.services['forge'].health()
            if health['listening'] or health['running']:
                if not all((timeline/p).is_file() for p in timeline_update.REQUIRED):
                    raise ValueError('Timeline installation requires Forge stopped. Restart Forge first.')
                return self.services['forge'].update_status or 'Installed version · restart Forge to check updates'
            return timeline_update.update_managed(Path(forge['cwd']), True)
        self.services['timeline'].prepare = prepare_timeline
        def prepare_forge():
            include = timeline.exists() or (self.data/'timeline-enabled').exists()
            # Never replace live companion files, including unmanaged listeners.
            state = self.services['timeline'].health()
            if state['running'] or state['listening']:
                return 'Update waiting · stop Timeline before restarting Forge'
            try:
                result = timeline_update.update_managed(Path(forge['cwd']), include)
            except ValueError as exc:
                result = str(exc)
            self.services['timeline'].update_status = result
            return result
        self.services['forge'].prepare = prepare_forge
        self.csrf = secrets.token_urlsafe(32)
        self.lock = threading.RLock()
        self.restart_helper = restart_helper if not demo and sys.platform == 'win32' else None
        self.restart_pending_until = 0
        self.reset_state = dict(running=False, message='', error='')
        self.station = 'DEMO — process launch disabled' if demo else winjob.isolation()

    def service_action(self, name, action):
        service = self.services[name]
        if name != 'forge' or action not in ('start','restart'):
            return service.action(action)
        state = service.health()
        if (action == 'start' and state['running']) or (state['listening'] and not state['running']):
            return service.action(action)
        companion = self.services['timeline']
        was_running = companion.health()['running']
        if was_running:
            companion.action('stop')
        result = service.action(action)
        if was_running and result['running']:
            try:
                companion.action('start')
            except (OSError, ValueError, RuntimeError) as exc:
                companion.update_status = 'Restart Timeline manually · '+str(exc)
        return result

    def request_reset_all(self):
        """Snapshot managed processes and run the whole reset on the PC."""
        with self.lock:
            if self.demo:
                raise ValueError('Demo mode cannot launch processes')
            if self.reset_state['running'] or time.monotonic() < self.restart_pending_until:
                raise FileExistsError('A reset or controller restart is already pending.')
            # Other registered services follow Forge, Mobile and Timeline.
            order = [name for name in ('forge','mobile','timeline') if name in self.services]
            order += [name for name in self.services if name not in order]
            selected = [name for name in order if self.services[name].health()['running']]
            if not selected:
                self.reset_state = dict(running=False, message='No managed services running.', error='')
                return self.reset_state.copy()
            self.reset_state = dict(running=True, message='Preparing reset…', error='')
            threading.Thread(target=self.reset_all, args=(selected,), daemon=True).start()
            return self.reset_state.copy()

    def reset_progress(self, **changes):
        with self.lock:
            self.reset_state.update(changes)

    def wait_ready(self, service, timeout):
        """Do not start the next companion until this managed listener is up."""
        deadline = time.monotonic()+timeout
        while True:
            health = service.health()
            if not health['running']:
                raise RuntimeError('Process exited before its port became ready')
            if health['listening']:
                return
            if time.monotonic() >= deadline:
                raise RuntimeError('Timed out waiting for its port to become ready')
            time.sleep(.5)

    def reset_all(self, selected):
        errors = []
        started = []
        current = ''
        try:
            # Stop dependents before Forge so its extension updater never
            # replaces Timeline files while the companion is still running.
            for name in reversed(selected):
                current = name
                self.reset_progress(message='Stopping '+name+'…')
                state = self.services[name].action('stop')
                if state['running'] or state['listening']:
                    raise RuntimeError('Service did not stop; unmanaged listeners are not terminated')
            for name in selected:
                current = name
                self.reset_progress(message='Starting '+name+'…')
                try:
                    service = self.services[name]
                    # Use the direct action rather than service_action, since
                    # the reset already owns the companion restart sequence.
                    service.action('start')
                    self.reset_progress(message='Waiting for '+name+'…')
                    self.wait_ready(service, 180 if name=='forge' else 90)
                    started.append(name)
                except (OSError, ValueError, RuntimeError) as exc:
                    errors.append(name+': '+str(exc))
                    if name == 'forge':
                        errors.append('Remaining companions were left stopped because Forge is not ready.')
                        break
            message = ('Reset complete · '+', '.join(started)) if not errors else 'Reset incomplete · check service logs'
            self.reset_progress(running=False, message=message, error='; '.join(errors))
        except Exception as exc:
            self.reset_progress(running=False, message='Reset stopped · check service status', error=current+': '+str(exc))

    def request_restart(self):
        if self.reset_state['running']:
            raise FileExistsError('Reset All is already running.')
        if not self.restart_helper:
            raise ValueError('Restart helper unavailable. Run Install-Background.ps1 on the PC.')
        if time.monotonic() < self.restart_pending_until:
            raise FileExistsError('Controller restart is already pending.')
        schtasks = Path(os.environ['SystemRoot']) / 'System32' / 'schtasks.exe'
        try:
            result = subprocess.run(
                [str(schtasks), '/Run', '/TN', '\\' + self.restart_helper],
                stdin=subprocess.DEVNULL, capture_output=True, timeout=10,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
        except subprocess.TimeoutExpired as error:
            raise RuntimeError('Task Scheduler did not respond to the restart request.') from error
        if result.returncode:
            print('Restart helper launch failed:', result.stderr.decode(errors='replace').strip())
            raise RuntimeError('Windows could not start the restart helper. Check the controller log.')
        self.restart_pending_until = time.monotonic() + 45

    def audit(self, who, action):
        p = self.data/'audit.log'
        if p.exists() and p.stat().st_size > 2*1024*1024:
            os.replace(p, p.with_suffix('.previous.log'))
        with p.open('a', encoding='utf8') as f:
            f.write(json.dumps(dict(time=time.time(), client=who, action=action))+'\n')


class Handler(BaseHTTPRequestHandler):
    server_version = 'ForgeController'
    def log_message(self, *_):
        pass

    @property
    def app(self):
        return self.server.app

    def reply(self, status, data, content='application/json', extra=None):
        raw = json.dumps(data).encode() if content == 'application/json' else data
        self.send_response(status)
        for k,v in {'Content-Type':content, 'Content-Length':str(len(raw)), 'Cache-Control':'no-store',
            'X-Content-Type-Options':'nosniff', 'X-Frame-Options':'DENY', 'Referrer-Policy':'no-referrer',
            'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", **(extra or {})}.items():
            self.send_header(k,v)
        self.end_headers()
        self.wfile.write(raw)

    def body(self):
        if self.headers.get('Transfer-Encoding'):
            raise ValueError('Transfer encoding unsupported')
        size = int(self.headers.get('Content-Length','0'))
        if size < 0 or size > 45*1024*1024:
            raise ValueError('Request too large')
        return json.loads(self.rfile.read(size))

    def gate(self):
        addr = ipaddress.ip_address(self.client_address[0])
        if not any(addr in n for n in self.app.networks):
            self.reply(403, {'error':'Client outside allowed LAN'})
            return False
        host = self.headers.get('Host','')
        expected = f"{self.app.config['bind']}:7869"
        if host != expected:
            self.reply(403, {'error':'Use the configured IP address and port'})
            return False
        origin = self.headers.get('Origin')
        if origin and origin != 'http://' + expected:
            self.reply(403, {'error':'Foreign origin denied'})
            return False
        return True

    def do_GET(self):
        self.dispatch(False)

    def do_POST(self):
        self.dispatch(True)

    def dispatch(self, post):
        try:
            if not self.gate():
                return
            url = urlsplit(self.path)
            path, q = url.path, {k:v[0] for k,v in parse_qs(url.query, keep_blank_values=True).items()}
            with self.app.lock:
                if not post and path in ('/','/app.js','/style.css'):
                    file, mime = {'/':('index.html','text/html; charset=utf-8'), '/app.js':('app.js','text/javascript'), '/style.css':('style.css','text/css')}[path]
                    return self.reply(200, (HERE/'static'/file).read_bytes(), mime)
                if post and not hmac.compare_digest(self.headers.get('X-CSRF-Token',''), self.app.csrf):
                    return self.reply(403, {'error':'Invalid CSRF token'})
                b = self.body() if post else q
                if post and self.app.reset_state['running']:
                    raise FileExistsError('Reset All is running. Wait for the cycle to finish.')
                if post:
                    self.app.audit(self.client_address[0], dict(endpoint=path, root=b.get('root'), path=b.get('path'), action=b.get('action')))
                store = self.app.store
                if path == '/api/status' and not post:
                    result = dict(csrf=self.app.csrf, station=self.app.station, demo=self.app.demo,
                        services=[s.health() for s in self.app.services.values()], roots=list(store.roots),
                        can_restart_controller=bool(self.app.restart_helper), controller_update=self_update.status,
                        restarting=time.monotonic() < self.app.restart_pending_until, reset_all=self.app.reset_state.copy())
                elif path == '/api/config' and not post:
                    result = {k:v for k,v in self.app.config.items() if k != 'auth'}
                elif path == '/api/controller/restart' and post:
                    if b != {}:
                        raise ValueError('Controller restart accepts an empty request body only.')
                    self.app.request_restart()
                    return self.reply(202, {'restarting': True})
                elif path == '/api/services/reset-all' and post:
                    if b != {}:
                        raise ValueError('Reset All accepts an empty request body only.')
                    return self.reply(202,self.app.request_reset_all())
                elif path == '/api/service' and post:
                    if self.app.demo:
                        raise ValueError('Demo mode cannot launch processes')
                    result = self.app.service_action(b['name'],b['action'])
                elif path == '/api/files' and not post:
                    p = store.path(b['root'], b.get('path',''))
                    entries=[]
                    for item in sorted(p.iterdir(), key=lambda p:(not p.is_dir(), p.name.lower())):
                        rel = item.relative_to(store.roots[b['root']]).as_posix()
                        try:
                            safe = store.path(b['root'], rel)
                            entries.append(dict(name=item.name, path=rel, directory=safe.is_dir(), size=safe.stat().st_size))
                        except ValueError:
                            entries.append(dict(name=item.name, blocked=True))
                        if len(entries) >= 2000:
                            raise ValueError('Directory exceeds 2000 entries; browse a smaller folder')
                    result = entries
                elif path == '/api/revision' and not post:
                    result=dict(revision=store.revision(store.path(b['root'],b['path'])))
                elif path in ('/api/read','/api/download') and not post:
                    data=store.read(b['root'],b['path'])
                    if path.endswith('download'):
                        return self.reply(200,data,'application/octet-stream', {'Content-Disposition':"attachment; filename=download.bin"})
                    if len(data)>2*1024*1024:
                        raise ValueError('Editor limit is 2 MiB; download instead')
                    result=dict(text=data.decode('utf-8'), revision=digest(data))
                elif path == '/api/zip/preview' and post:
                    result=self.app.imports.preview(b['root'],b.get('path',''),base64.b64decode(b['base64'],validate=True),b.get('strip_top',False))
                elif path == '/api/zip/cancel' and post:
                    token=b['token']
                    if token in self.app.imports.pending:
                        self.app.imports.pending.pop(token)
                        (self.app.imports.directory/(token+'.zip')).unlink(missing_ok=True)
                    result={}
                elif path == '/api/zip/apply' and post:
                    result=self.app.imports.apply(b['token'],b.get('overwrite',False))
                elif path == '/api/write' and post:
                    data = base64.b64decode(b['base64'], validate=True) if 'base64' in b else b['text'].encode('utf8')
                    result=dict(revision=store.write(b['root'],b['path'],data,b.get('revision')))
                elif path == '/api/file-action' and post:
                    if b['action']=='backup':
                        result=dict(id=store.backup(b['root'],b['path']))
                    else:
                        store.mutate(b['action'],b['root'],b['path'],b.get('revision'),b.get('destination'))
                        result={}
                elif path == '/api/backups' and not post:
                    result=store.versions()
                elif path == '/api/restore' and post:
                    result=dict(revision=store.restore(b['id'],b.get('revision')))
                elif path == '/api/logs' and not post:
                    name=b.get('name','forge')
                    if name not in (*self.app.services,'audit','controller','restart','update'):
                        raise ValueError('Unknown log')
                    p=self.app.data/(name+'.log')
                    text=''
                    if p.exists():
                        with p.open('rb') as f:
                            f.seek(max(0,p.stat().st_size-65536))
                            text=f.read(65536).decode('utf8',errors='replace')
                    result=dict(text=text)
                else:
                    return self.reply(404, {'error':'Not found'})
                self.reply(200,result)
        except FileExistsError as e:
            self.reply(409, {'error':str(e)})
        except (ValueError, KeyError, OSError, RuntimeError, zipfile.BadZipFile) as e:
            self.reply(400, {'error':str(e)})
        except Exception:
            self.reply(500, {'error':'Unexpected failure; check local controller output'})


class Server(ThreadingHTTPServer):
    daemon_threads=True
    def get_request(self):
        sock, addr = super().get_request()
        sock.settimeout(15)
        return sock, addr


def init(path):
    if path.exists():
        raise ValueError('Configuration already exists; edit it locally')
    forge=Path(input('Existing Forge Neo directory: ').strip().strip('"')).resolve()
    mobile=Path(input('Existing mobile client directory: ').strip().strip('"')).resolve()
    bind=input('This PC LAN IPv4 address (example 192.168.1.20): ').strip()
    net=input('Allowed LAN subnet (example 192.168.1.0/24): ').strip()
    mobile_command=input('Full existing mobile launch command (cmd.exe /d /s /c "..." for .bat): ').strip()
    config=dict(bind=bind,port=7869,allowed_clients=[net,'127.0.0.0/8'],
        roots={'forge':str(forge),'mobile':str(mobile)},services={
            'forge':dict(cwd=str(forge),port=7860,autostart=False,
                command='cmd.exe /d /s /c "webui.bat --skip-prepare-environment --skip-install --skip-version-check --api --port 7860"',
                env={}),
            'mobile':dict(cwd=str(mobile),port=7862,autostart=False,command=mobile_command,env={})})
    validate(config)
    atomic(path,json.dumps(config,indent=2).encode())
    print('Created',path,'— review launch commands and read README.md before background installation.')


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--config',type=Path,default=HERE/'config.json')
    parser.add_argument('--data',type=Path,default=HERE/'data')
    parser.add_argument('--restart-helper', help='Name of the on-demand restart task registered by the installer')
    parser.add_argument('--init',action='store_true')
    parser.add_argument('--demo',action='store_true',help='UI/storage only; cannot launch any process')
    args=parser.parse_args()
    if args.init:
        return init(args.config)
    args.data.mkdir(parents=True, exist_ok=True)
    log=args.data/'controller.log'
    if log.exists() and log.stat().st_size>2*1024*1024:
        os.replace(log, log.with_suffix('.previous.log'))
    sys.stdout=sys.stderr=log.open('a', encoding='utf8', buffering=1)
    app=App(json.loads(args.config.read_text()),args.data.resolve(),args.demo,args.restart_helper)
    server=Server((app.config['bind'],7869),Handler)
    server.app=app
    try:
        if not args.demo:
            for service in app.services.values():
                if service.config.get('autostart'):
                    app.service_action(service.name,'start')
        server.serve_forever()
    finally:
        for service in app.services.values():
            if service.job:
                service.job.close()
        server.server_close()


if __name__=='__main__':
    main()

