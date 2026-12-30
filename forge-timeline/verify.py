"""Live Forge test. Creates four records and performs 75 SDXL steps."""
from pathlib import Path
from urllib.request import Request,urlopen
from urllib.error import HTTPError
import json,time,argparse
from urllib.parse import urlsplit

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--forge',default='http://127.0.0.1:7860')
    parser.add_argument('--sampler',choices=['Euler','Euler a','DPM++ 2M'],default='Euler a')
    parser.add_argument('--grouped',action='store_true',help='Compare eight Neo jobs with one grouped 25-step pass')
    args=parser.parse_args()
    if urlsplit(args.forge).hostname not in ('localhost','127.0.0.1','::1'):
        parser.error('Use a local Forge URL')
    key=(Path.home()/'.rin-forge-timeline-key').read_text().strip()
    def call(data=None):
        req=Request(args.forge.rstrip('/')+'/rin-timeline/v1/'+('command' if data else 'state'),
                    json.dumps(data).encode() if data else None,
                    headers={'X-Timeline-Key':key,'Content-Type':'application/json'})
        try:
            with urlopen(req,timeout=20) as response:return json.load(response)
        except HTTPError as e:
            raise SystemExit(e.read().decode()) from None
    c=dict(prompt='a glass terrarium, watercolor painting',negative_prompt='',cfg_scale=6,
           steps=30,width=864,height=488,seed=2677143280,scheduler='Automatic',sampler_name=args.sampler)
    def run(stop,parent=None,route=None,**edit):
        uid=call(dict(action='run',config=dict(c,**edit),parent=parent,stop=stop,route=route))['id']
        for _ in range(3600):
            state=call()
            for r in state['records']:
                if r['id']==uid:
                    print(r['step'],r['model'],r['digest'],flush=True)
                    if r['step']!=stop:raise SystemExit('Unexpected pause')
                    return r
            if state['job']['id']!=uid or state['job']['state']=='error':
                raise SystemExit(state['job'].get('error','Run replaced'))
            time.sleep(.05)
        raise SystemExit('Timeout. Check Forge.')
    state=call()
    if len(state['records'])>96-(9 if args.grouped else 4):
        raise SystemExit('Free Timeline records first')
    if args.grouped:
        if not state.get('grouped'):raise SystemExit('Restart Forge with the updated bridge')
        c.update(steps=21,seed=2924056021,prompt='[forest:0.5], watercolor',negative_prompt='[fog::0.3]')
        routes=[]
        for a,b,cfg in [(0,2,1),(2,4,1),(4,6,6),(6,8,6),(4,9,4),(9,12,4),(12,15,1),(15,21,3)]:
            route=dict(points=list(range(a,b+1)),total=25)
            if b==8:route['nextReset']=dict(target=4,mode='matched')
            if b==9:route.update(reset=True,mode='matched',autoSeed=True,reseed=73,afterSeed=0)
            routes.append(dict(route=route,cfg=cfg))
        start=time.monotonic()
        parent=None
        count=0
        elapsed=0
        for part in routes:
            count+=len(part['route']['points'])-1
            rec=run(count,parent,part['route'],cfg_scale=part['cfg'])
            elapsed+=rec['elapsed_ms']
            parent=rec['id']
        print('8 jobs, processing plus export ms',elapsed,'wall s',time.monotonic()-start)
        start=time.monotonic()
        single=run(25,route=dict(routes[0]['route'],continuations=routes[1:]),cfg_scale=1)
        print('1 job, processing plus export ms',single['elapsed_ms'],'wall s',time.monotonic()-start)
        if single['digest']!=rec['digest']:raise SystemExit('FAIL: grouped latent differs')
        print('PASS: identical grouped and segmented latent')
        return
    baseline=run(30)
    half=run(15)
    resumed=run(30,half['id'])
    changed=run(30,half['id'],prompt='a red ceramic teapot in snow',cfg_scale=3)
    if baseline['digest']!=resumed['digest']:raise SystemExit('FAIL: uninterrupted and resumed latents differ')
    if changed['digest']==resumed['digest']:raise SystemExit('FAIL: branch did not change the latent')
    print('PASS: exact split match and distinct edited branch')
if __name__=='__main__':main()
