"""PC-owned Timeline execution. The browser submits data, never executable code."""
import json
import re
import threading
import time
from urllib import request, error


def batches(ops, enabled):
    """Group compatible work. Keep the logical event order for browser replay."""
    i = 0
    while i < len(ops):
        first = ops[i]
        end = i + 1
        if enabled and first['type'] == 'segment':
            fixed = {k:v for k,v in first['config'].items() if k != 'cfg_scale'}
            for j in range(end, len(ops)):
                op = ops[j]
                if any(op.get(k) for k in ('preview','render','pin','hires','pause','checkpoint')):
                    break
                if op['type'] == 'segment':
                    if {k:v for k,v in op['config'].items() if k != 'cfg_scale'} != fixed:
                        break
                    end = j + 1
        yield ops[i:end]
        i = end


def replay(group, count, rec):
    entries = []
    for op in group:
        if op['type'] == 'event':
            entries.append(dict(event=op.get('effects',{})))
            continue
        n = min(count,len(op['route']['points'])-1)
        count -= n
        if count:
            entries.append(dict(advance=n))
        else:
            entries.append(dict(record=rec,count=n))
            return entries
    raise ValueError('Unexpected grouped sample length')


class Workflow:
    def __init__(self, bridge):
        self.bridge = bridge
        self.lock = threading.RLock()
        self.current = None
        self.seen = set()
        self.runs = {}
        self.pending = []
        self.active = None
        self.protected = {}

    def start_next(self):
        # Called with the worker lock held. Only the PC advances the FIFO.
        if self.active is not None or not self.pending:
            return
        run = self.pending.pop(0)
        self.current = self.active = run
        run['status'] = 'running'
        ops=run.pop('ops')
        def work():
            try:
                self.execute(run, ops)
            finally:
                with self.lock:
                    self.active = None
                    self.start_next()
        threading.Thread(target=work,daemon=True).start()

    def protection(self, run):
        workspace = run['base'].get('workspace')
        refs = set(run['base'].get('protect',[]))
        with self.lock:
            refs.update(self.protected.get(workspace, set()))
            for other in self.runs.values():
                if other['base'].get('workspace') != workspace or other is run:
                    continue
                if other['status'] in ('queued','running'):
                    refs.update(other['base'].get('protect',[]))
                if not other.get('acknowledged'):
                    refs.update(other['refs'])
        return refs

    def command(self, data):
        with self.lock:
            action = data.get('action')
            key = data.get('id')
            run = self.runs.get(key) if key else self.current
            if action == 'start':
                if not isinstance(key, str) or not re.fullmatch('[a-zA-Z0-9_-]{12,80}',key):
                    raise ValueError('Invalid run ID')
                if run and run['id'] == key:
                    return dict(id=key,status=run['status'])
                if key in self.seen:
                    raise ValueError('Run already submitted')
                if self.active and self.active['status']=='running' and not data.get('enqueue'):
                    raise ValueError('A Timeline run is already active')
                if len(self.pending)>=12:
                    raise ValueError('Timeline queue is full (12 waiting runs)')
                # Retain unreplayed completed runs; bound acknowledged history.
                for old_id,old in list(self.runs.items()):
                    if len(self.runs)<64:
                        break
                    if old.get('acknowledged') or (not old['base'].get('workspace') and old is not self.active and old['status'] not in ('queued','running')):
                        self.runs.pop(old_id)
                if len(self.runs)>=64:
                    raise ValueError('Reconnect to review completed Timeline runs before adding more.')
                ops = data.get('ops')
                base = data.get('base')
                if not isinstance(ops,list) or len(ops)>10000 or not isinstance(base,dict):
                    raise ValueError('Invalid timeline plan')
                if any(not isinstance(op,dict) or op.get('type') not in ('segment','event') for op in ops):
                    raise ValueError('Invalid timeline operation')
                if not isinstance(base.get('config'),dict) or type(base.get('activeStep'))!=int:
                    raise ValueError('Invalid starting state')
                self.seen.add(key)
                run = dict(id=key, status='queued', base=base, log=[],ops=ops,refs=set(),
                    step=base['activeStep'], stop=False, wake=threading.Event(), error=None)
                self.runs[key] = run
                self.pending.append(run)
                self.start_next()
                return dict(id=key,status=run['status'])
            if action == 'list':
                workspace=data.get('workspace')
                if not isinstance(workspace,str):
                    raise ValueError('Missing workspace')
                return dict(runs=[dict(id=r['id'],branchID=r['base'].get('branchID'),status=r['status'])
                    for r in self.runs.values() if r['base'].get('workspace')==workspace and not r.get('acknowledged')])
            if action == 'ack':
                if not run or run['status'] in ('queued','running'):
                    return {}
                refs=data.get('protect',[])
                if not isinstance(refs,list) or not all(isinstance(x,str) for x in refs):
                    raise ValueError('Invalid workspace references')
                self.protected[run['base'].get('workspace')]=set(refs)
                run['acknowledged']=True
                return {}
            if action not in ('pause','sync'):
                raise ValueError('Unknown timeline command')
            if not run or (key and key != run['id']):
                return dict(status='missing')
            if action=='pause':
                if key != run['id']:
                    raise ValueError('Missing run ID')
                if run['status']=='queued':
                    self.pending.remove(run)
                    run.pop('ops',None)
                    run['status']='paused'
                    run['stop']=True
                elif run['status']=='running':
                    run['stop']=True
                    run['wake'].set()
                return dict(id=key)
            start = data.get('since',0)
            if type(start)!=int or not 0<=start<=len(run['log']):
                raise ValueError('Invalid timeline revision')
            result = {k:run[k] for k in ('id','status','step','stop','error')}
            if not key and run['status']!='running' and not data.get('fresh'):
                return dict(status='missing')
            result['cfg']=run.get('cfg')
            result.update(log=run['log'][start:], revision=len(run['log']))
            if data.get('restore'):
                result['base']=run['base']
            return result

    def execute(self, run, ops):
        try:
            state=self.bridge()
            if state.get('protocol')!=2:
                raise ValueError('Restart Forge to load the Timeline bridge.')
            if not state.get('seed_nodes') and any(op.get('effects',{}).get('reseed') is not None for op in ops):
                raise ValueError('Restart Forge to load scheduled noise seeds.')
            workspace=run['base'].get('workspace') if state.get('retention') else None
            if workspace:
                self.bridge(dict(action='retain',workspace=workspace,ids=sorted(self.protection(run))))
            cfg=run['base']['config']
            parent=(cfg.get('_live') or {}).get('id')
            source=cfg.get('_baseImage')
            keep=set()
            if parent:
                keep.add(parent)
            if source:
                keep.add(source)
            rec=next((r for r in state['records'] if r['id']==parent),None)
            if parent and not rec:
                raise ValueError('Checkpoint expired. Reset this tab.')
            preview=None
            def release(uid):
                if not uid or uid in keep or uid==parent or uid==preview or uid in self.protection(run):
                    return
                try:
                    self.bridge(dict(action='delete',id=uid))
                except (ValueError,OSError):
                    pass
            grouped = state.get('grouped') and not run['base'].get('segmented')
            for group in batches(ops, grouped):
                op = group[0]
                with self.lock:
                    if run['stop']:
                        break
                if op['type']=='event':
                    entry=dict(event=op.get('effects',{}))
                    if op.get('preview'):
                        previous,preview=preview,parent
                        release(previous)
                    if (op.get('pin') or op.get('checkpoint')) and parent:
                        keep.add(parent)
                        run['refs'].add(parent)
                    if op.get('checkpoint'):
                        # Bind this event to the actual latent on the PC before
                        # later sampling can replace the active parent.
                        entry['checkpoint']=dict(op['checkpoint'],recordId=parent)
                    if op.get('render') and parent and rec['sigma']!=0:
                        job=self.bridge(dict(action='decode',id=parent))
                        while job['state']=='running':
                            time.sleep(.2)
                            job=self.bridge()['decode_job']
                            if job.get('id')!=parent:
                                raise ValueError('Decode job replaced')
                        if job['state']!='complete':
                            raise ValueError(job.get('error','Decode failed'))
                        entry['decoded']=job.get('format','png')
                    if op.get('hires'):
                        source=parent
                        parent=rec=None
                    with self.lock:
                        run['log'].append(entry)
                    continue
                route=dict(op['route'])
                if op.get('recipe') or (not source and run['base'].get('recipe')):
                    route['recipe']=op.get('recipe') or run['base']['recipe']
                if op.get('hires'):
                    route['sourceId']=source
                parts=[item for item in group if item['type']=='segment']
                expected=sum(len(item['route']['points'])-1 for item in parts)
                if len(parts)>1:
                    route['continuations']=[dict(route=item['route'],cfg=item['config']['cfg_scale']) for item in parts[1:]]
                job=self.bridge(dict(action='run',config=op['config'],route=route,parent=parent,workspace=workspace))
                start=op['local']
                sent=False
                while True:
                    with self.lock:
                        stop=run['stop']
                    if stop and not sent:
                        try:
                            self.bridge(dict(action='pause',id=job['id']))
                        except ValueError as exc:
                            if 'ended' not in str(exc):
                                raise
                        sent=True
                    state=self.bridge()
                    rec=next((r for r in state['records'] if r['id']==job['id']),None)
                    if rec:
                        break
                    progress=state['job']
                    if progress.get('id')!=job['id'] or progress['state']=='error':
                        raise ValueError(progress.get('error','Forge job disappeared'))
                    with self.lock:
                        run['step']=op['global']+max(0,progress['step']-start)
                        current=next((part for part in reversed(parts) if part['local']<progress['step']),op)
                        run['cfg']=current['config'].get('cfg_scale')
                    if sent:
                        time.sleep(.15)
                    else:
                        run['wake'].wait(.2)
                count=rec['step']-start
                if not 0<count<=expected:
                    raise ValueError('Unexpected segment length')
                old,parent=parent,rec['id']
                fields=('id','position','step','sigma','width','height','digest','format','model','grid')
                with self.lock:
                    run['log'].extend(replay(group,count,{k:rec[k] for k in fields if k in rec}))
                    run['step']=op['global']+count
                    if count<expected:
                        run['stop']=True
                release(old)
            if parent:
                previous,preview=preview,parent
                release(previous)
            if workspace:
                # Keep pinned results referenced even if a phone disconnects.
                # The next run reconciles the exact browser gallery/checkpoint list.
                refs=self.protection(run)|keep
                refs.update(uid for uid in (parent,preview) if uid)
                run['refs'].update(keep)
                run['refs'].update(uid for uid in (parent,preview) if uid)
                self.bridge(dict(action='retain',workspace=workspace,ids=sorted(refs)))
            with self.lock:
                run['status']='paused' if run['stop'] or len(run['log'])<len(ops) or (ops and ops[-1].get('pause')) else 'complete'
        except Exception as exc:
            with self.lock:
                if locals().get('parent'):
                    run['refs'].add(parent)
                run.update(status='error',error=str(exc) or type(exc).__name__,
                           step=run['base']['activeStep']+sum(e.get('count',0) for e in run['log']))


def connect(server):
    def bridge(data=None):
        url=server.target+('/command' if data else '/state')
        req=request.Request(url,json.dumps(data).encode() if data else None,
            headers={'Content-Type':'application/json','X-Timeline-Key':server.key})
        try:
            with request.urlopen(req,timeout=30) as response:
                return json.load(response)
        except error.HTTPError as exc:
            raise ValueError(json.load(exc).get('detail','Forge request failed')) from exc
    return Workflow(bridge)
