"""Live Forge test. Creates four records and performs 75 SDXL steps."""
from pathlib import Path
from urllib.request import Request,urlopen
from urllib.error import HTTPError
import json,time,argparse
from urllib.parse import urlsplit

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--forge',default='http://127.0.0.1:7860')
    parser.add_argument('--sampler',choices=['Euler','Euler a'],default='Euler a')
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
    def run(stop,parent=None,**edit):
        uid=call(dict(action='run',config=dict(c,**edit),parent=parent,stop=stop))['id']
        for _ in range(3600):
            state=call()
            for r in state['records']:
                if r['id']==uid:
                    print(r['step'],r['model'],r['digest'],flush=True)
                    if r['step']!=stop:raise SystemExit('Unexpected pause')
                    return r
            if state['job']['id']!=uid or state['job']['state']=='error':
                raise SystemExit(state['job'].get('error','Run replaced'))
            time.sleep(1)
        raise SystemExit('Timeout. Check Forge.')
    if len(call()['records'])>20:raise SystemExit('Free four checkpoint slots first.')
    baseline=run(30)
    half=run(15)
    resumed=run(30,half['id'])
    changed=run(30,half['id'],prompt='a red ceramic teapot in snow',cfg_scale=3)
    if baseline['digest']!=resumed['digest']:raise SystemExit('FAIL: uninterrupted and resumed latents differ')
    if changed['digest']==resumed['digest']:raise SystemExit('FAIL: branch did not change the latent')
    print('PASS: exact split match and distinct edited branch')
if __name__=='__main__':main()
