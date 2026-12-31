"""PC-owned Timeline execution. The browser submits data, never executable code."""
import copy
import secrets
import json
import re
import threading
import time
from urllib import request, error


def reroll_batch_seeds(base, ops):
    """Keep the next automatic image's routes, replay state and metadata in sync."""
    originals = base.pop('rolledSeeds', [])
    if not originals:
        return
    if not isinstance(originals, list) or any(type(v) is not int or not 0 <= v < 2**32 for v in originals):
        raise ValueError('Invalid random seed list')
    replacements = {v: secrets.randbits(32) for v in originals}
    # Only rewrite seed arguments, never matching digits in prompt prose.
    pattern = re.compile(r'(<(?:hr\d*)?seed:\s*|:seed=)(\d+)(?=\s*[:>])', re.I)

    def tags(text):
        return pattern.sub(lambda m: m[1] + str(replacements.get(int(m[2]), m[2])), text)

    def update(obj, *keys):
        for key in keys:
            value = obj.get(key)
            if isinstance(value, (int, str)) and str(value).isdigit() and int(value) in replacements:
                obj[key] = type(value)(replacements[int(value)])

    def recipe(item):
        if not item:
            return
        for key in ('prompt', 'tags'):
            if key in item:
                item[key] = tags(item[key])
        fields = item['fields']
        if 'Hires prompt' in fields:
            fields['Hires prompt'] = tags(fields['Hires prompt'])
        for key in fields:
            if re.fullmatch(r'CN Seed Tools \d+ Base', key):
                update(fields, key)
        if 'Timeline ControlNet' in fields:
            from urllib.parse import quote, unquote
            units = json.loads(unquote(fields['Timeline ControlNet']))
            for unit in units:
                if unit:
                    update(unit, 'seed')
            fields['Timeline ControlNet'] = quote(json.dumps(units, separators=(',', ':')), safe='')

    master = base['config']['master']
    for key in ('positive', 'hrpositive'):
        if master.get(key):
            master[key] = tags(master[key])
    for stage in base['stages']:
        update(stage, 'seed')
        update(stage.get('control') or {}, 'seed')
        for node in stage['nodes']:
            if node['type'] == 'seed':
                update(node, 'value')
            elif node['type'] == 'noise':
                update(node, 'noiseSeed')
            if node.get('tag'):
                node['tag'] = tags(node['tag'])
    recipe(base.get('recipe'))
    for op in ops:
        if op['type'] == 'event':
            effects = op.get('effects', {})
            if 'reseed' in effects:
                update(effects, 'reseed')
                update(effects.get('state') or {}, 'active')
            continue
        recipe(op.get('recipe'))
        route = op['route']
        update(route.get('control') or {}, 'seed')
        update(route, 'reseed', 'afterSeed')
        if not op.get('useBaseSeed'):
            update(op['config'], 'seed')
        if route.get('reset') and route.get('autoSeed'):
            source = op.get('noiseSource')
            if source in replacements:
                route['seed'] ^= source ^ replacements[source]
        elif route.get('reset') or not op.get('useBaseSeed'):
            update(route, 'seed')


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
        self.many = {}

    def advance_many(self, run):
        """Under the queue lock, advance only the current member after success."""
        workspace = run['base'].get('workspace')
        batch = self.many.get(workspace)
        if not batch or batch['current'] != run['id']:
            return
        # A completed base stays paused for individual Hiresfix resumption.
        # Manual stops and explicit pause nodes still hold the entire batch.
        if run['status'] == 'paused' and not run.get('parked_before_hires'):
            return
        if run['status'] not in ('complete', 'paused') or batch['index'] >= batch['total']:
            del self.many[workspace]
            return
        base, ops = copy.deepcopy(batch['recipe'])
        uid = secrets.token_hex(12)
        cfg = base['config']
        seed = secrets.randbits(32)
        while str(seed) in batch['used']:
            seed = secrets.randbits(32)
        batch['used'].add(str(seed))
        cfg.update(seed=str(seed), generationId=uid, parallelGallery=True)
        base_origin = base['branchID']
        base['branchID'] = uid
        base['protect'] = list(self.protected.get(workspace,base.get('protect',[])))
        for recipe in [base.get('recipe')] + [op.get('recipe') for op in ops]:
            if recipe:
                recipe['fields']['Seed'] = str(seed)
        for op in ops:
            if op['type'] != 'segment':
                continue
            if op.get('useBaseSeed'):
                op['config']['seed'] = seed
                if not op['route'].get('reset'):
                    op['route']['seed'] = seed
            if 'seedMask' in op:
                op['route']['seed'] = (seed or 123) ^ op['seedMask']
        # Retain the most recent five automatic tabs for detached replay.
        history = [r for r in self.runs.values() if r.get('automatic') == batch['id']]
        for old in history[:-4]:
            self.runs.pop(old['id'], None)
        try:
            reroll_batch_seeds(base, ops)
            self.command(dict(action='start',id=uid,base=base,ops=ops,enqueue=True))
        except (ValueError, TypeError, KeyError, AttributeError) as exc:
            run.update(status='error',error=str(exc))
            del self.many[workspace]
            return
        self.runs[uid].update(automatic=batch['id'],previous=run['base']['branchID'],origin=base_origin)
        batch.update(current=uid, index=batch['index']+1)

    def many_state(self, workspace):
        batch = self.many.get(workspace)
        info = None
        if batch:
            run = self.runs[batch['current']]
            info = dict(id=batch['id'],current=run['id'],index=batch['index'],
                        total=batch['total'],status=run['status'],
                        generation=run['base']['config']['generationId'])
        return dict(batch=info, runs=[dict(id=r['id'],branchID=r['base']['branchID'],
                    status=r['status'],batch=r['automatic'],previous=r['previous'],origin=r['origin']) for r in self.runs.values()
                    if r.get('automatic') and r['base'].get('workspace')==workspace
                    and not r.get('acknowledged')])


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
                    try:
                        self.advance_many(run)
                    except Exception as exc:
                        self.many.pop(run['base'].get('workspace'),None)
                        run.update(status='error',error=str(exc))
                    finally:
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
            if action in ('many','stopMany'):
                workspace = data.get('workspace')
                if not isinstance(workspace,str) or not workspace:
                    raise ValueError('Missing workspace')
                batch = self.many.get(workspace)
                if action=='stopMany' and batch and batch['id']==key:
                    del self.many[workspace]
                    self.command(dict(action='pause',id=batch['current']))
                return self.many_state(workspace)
            if action == 'sync' and run and (not key or 'workspace' in data):
                # A new or reconnected browser may have no remembered run ID.
                # Never attach an unrelated workspace's current editor state.
                if run['base'].get('workspace') != data.get('workspace'):
                    return dict(status='missing')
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
                    if any(b['current']==old_id for b in self.many.values()):
                        continue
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
                workspace=base.get('workspace')
                batch=self.many.get(workspace)
                count=data.get('many')
                if count is not None:
                    if type(count)!=int or not 1<=count<=10000 or not workspace or base['activeStep'] or not base['config'].get('generationId'):
                        raise ValueError('Choose between 1 and 10000 images from step zero.')
                    if batch:
                        raise ValueError('Generate many is already active.')
                    self.many[workspace]=dict(id=key,current=key,total=count,index=1,
                        recipe=copy.deepcopy((base,ops)),used={str(base['config']['seed']),*data.get('avoidSeeds',[])})
                elif data.get('resumeMany'):
                    if (not batch or batch['id']!=data['resumeMany']
                            or self.runs[batch['current']]['status']!='paused'
                            or self.runs[batch['current']]['base']['config']['generationId']!=base['config'].get('generationId')):
                        raise ValueError('This batch is no longer paused.')
                    batch['current']=key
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
                if not key or ('workspace' in data and run['base'].get('workspace')!=data['workspace']):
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
            if run['status']=='running' and 'step_since' in run:
                result['stepWait']=int(time.monotonic()-run['step_since'])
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
            if not state.get('prediction_strength') and any(op.get('route',{}).get('predictionStrength') is not None for op in ops):
                raise ValueError('Restart Forge with the updated Timeline bridge to use prediction strength.')
            if not state.get('cfg_mix') and any(op.get('route',{}).get('cfgMix') for op in ops):
                raise ValueError('Restart Forge with the updated Timeline bridge to use CFG mix.')
            if not state.get('direct_sigma') and any(op.get('route',{}).get('sigmaAnchor') for op in ops):
                raise ValueError('Restart Forge with the updated Timeline bridge to use Set sigma.')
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
            # Older bridges only support the full state response.
            compact_progress = state.get('progress_record', False)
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
                            status=self.bridge(dict(action='progress')) if compact_progress else self.bridge()
                            job=status['decode_job']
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
                with self.lock:
                    run['step_since']=time.monotonic()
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
                    if compact_progress:
                        status=self.bridge(dict(action='progress',id=job['id']))
                        rec=status['record']
                    else:
                        status=self.bridge()
                        rec=next((r for r in status['records'] if r['id']==job['id']),None)
                    if rec:
                        break
                    progress=status['job']
                    if progress.get('id')!=job['id'] or progress['state']=='error':
                        raise ValueError(progress.get('error','Forge job disappeared'))
                    with self.lock:
                        step=op['global']+max(0,progress['step']-start)
                        if step!=run.get('step'):
                            run['step_since']=time.monotonic()
                        run['step']=step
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
                fields=('id','position','step','sigma','width','height','digest','format','model','grid',
                        'img_input','img_input_portable','processing_ms')
                with self.lock:
                    run.pop('step_since',None)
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
                interrupted = run['stop'] or len(run['log']) < len(ops)
                pause = ops[-1].get('pause') if ops else None
                run['parked_before_hires'] = not interrupted and pause == 'beforeHires'
                run['status'] = 'paused' if interrupted or pause else 'complete'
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
