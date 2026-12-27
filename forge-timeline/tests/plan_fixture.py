"""Execute a JS-generated manifest through the real PC worker with a fake sampler."""
import sys,json,time
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from workflow import Workflow
data=json.load(sys.stdin)
records=data['records']
jobs=data['jobs']
def bridge(d=None):
    if d is None:
        return dict(records=records,protocol=2,seed_nodes=True,grouped=data.get("grouped",False))
    if d['action']=='delete':
        records[:]=[r for r in records if r['id']!=d['id']]
        return {}
    if d['action']=='decode':
        return dict(id=d['id'],state='complete',format='jpeg')
    route=d['route']
    parent=next((r for r in records if r['id']==d['parent']),None)
    if d['parent']:
        assert parent
    points=route['points']
    assert all(a<b for a,b in zip(points,points[1:]))
    if parent and not route['reset']:
        assert parent['position']==points[0]
    length=len(points)-1
    for item in route.get('continuations',[]):
        part=item['route']
        assert part.get('reset') or part['points'][0]==points[-1]
        points=part['points']
        length+=len(points)-1
    uid='r'+str(len(jobs))
    jobs.append(d)
    c=d['config']
    record=dict(id=uid,step=(parent['step'] if parent else 0)+length,
        sigma=c['steps']-points[-1],position=points[-1],grid=list(range(c['steps'],-1,-1)),
        model='test',format='webp',width=c['width'],height=c['height'],processing_ms=124.5)
    source=parent or next((r for r in records if r['id']==route.get('sourceId')),None)
    if route.get('image') or route.get('imageKey'):
        record['img_input']=dict(key=route.get('imageKey','d'*64),resize=route.get('resize','crop'))
    elif source and source.get('img_input'):
        record['img_input']=source['img_input']
    records.append(record)
    return dict(id=uid)
worker=Workflow(bridge)
worker.command(data['request'])
while worker.active is not None:
    time.sleep(.001)
extra={}
if data['request'].get('many'):
    extra['summary']=worker.command(dict(action='many',workspace=data['request']['base']['workspace']))
    extra['results']={k:worker.command(dict(action='sync',restore=True,id=k)) for k in worker.runs}
print(json.dumps(dict(**extra,state=worker.command(dict(action='sync',restore=True,id=data['request']['id'])),jobs=jobs,records=records)))
