"""Exercise the production Request.sample loop without Forge or a GPU."""
import contextlib
import io
import math
import random
import struct
import sys
import threading
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch
from test_sessions import api,C


class Tensor(float):
    device='cpu'
    def log(self):return math.log(self)
    shape=(1,)
    def to(self,*args,**kwargs):return self
    def detach(self):return self
    def cpu(self):return self
    def contiguous(self):return self
    def clone(self):return self
    def view(self,*args):return self
    def numpy(self):return self
    def tobytes(self):return struct.pack('d',self)


class MockDenoiser:
    def __init__(self, trace):
        self.trace = trace

    def __call__(self, x, sigma, cond_scale, **kwargs):
        self.trace.append((self.step, sigma, cond_scale))
        return Tensor(.3*x + .07*cond_scale + .02*sigma)


def dpm_pair(model, x, pair, extra_args, callback, disable):
    # The native single-step update is a linear interpolation in sigma.
    a,b = pair
    denoised = model(x, a, **extra_args)
    callback(dict(i=0, denoised=denoised))
    return Tensor((b/a)*x + (1-b/a)*denoised)


class SigmaPath(list):
    def __truediv__(self,scale):return SigmaPath(Tensor(x/scale) for x in self)
    def __mul__(self,scale):return SigmaPath(Tensor(x*scale) for x in self)


class Schedule(list):
    def detach(self):return self
    def cpu(self):return self
    def clone(self):return self
    def tolist(self):return list(self)


class FakeRequest:
    def __init__(self,**kw):
        self.__dict__.update(kw)
        self.sd_model_hash=self.sd_model_name='mock'
        self.rng=NS(generators=[random.Random(self.seed)])
        self.rng.next=lambda:Tensor(self.rng.generators[0].random())
    def setup_conds(self):self.uc=None if self.cfg_scale==1 else [['negative']]
    def close(self):pass
    def get_token_merging_ratio(self):return 0
    def txt2img_image_conditioning(self,x):return None


class Parity(unittest.TestCase):
    def setUp(self):
        self.trace=[]
        self.mix_trace=[]
        self.prediction_trace=[]
        stack=contextlib.ExitStack()
        self.addCleanup(stack.close)
        def sampler(name,sd):
            def native(model,x,pair,extra_args,callback,disable,noise_sampler=None,**kw):
                cfg=extra_args['cond_scale']
                hook=extra_args.get('model_options',{}).get('sampler_cfg_function')
                if hook:
                    self.assertEqual(extra_args['uncond'],[['negative']])
                    self.mix_trace.append((model.step,hook(dict(input=10.,uncond_denoised=7.,cond_denoised=9.))))
                for post in extra_args.get('model_options',{}).get('sampler_post_cfg_function',[]):
                    self.prediction_trace.append((model.step,post(dict(input=10.,denoised=4.))))
                if cfg!=1:self.assertEqual(extra_args['uncond'],[['negative']])
                self.trace.append((model.step,*pair,cfg))
                callback(dict(i=0,denoised=x))
                draw=noise_sampler(*pair) if noise_sampler and pair[1] else 0
                return Tensor(x*.91+cfg*.01+draw*.05)
            is_dpm = name == 'DPM++ 2M'
            obj=NS(func=dpm_pair if is_dpm else native,config=NS(name=name))
            def sample(p,x,c,uc,**kw):
                denoiser=MockDenoiser(self.trace) if is_dpm else NS()
                return obj.func(denoiser,x,Schedule(Tensor(k*.1) for k in range(21,-1,-1)),
                                extra_args=dict(uncond=uc),callback=lambda d:None)
            obj.sample=sample
            return obj
        def process(p):
            p.setup_conds()
            p.sample(None,p.uc)
            return NS(images=[NS(info={})])
        sd=NS(is_sdxl=True,is_inpaint=False,sd_checkpoint_info=NS(filename='fake'),
              forge_objects_after_applying_lora=NS(shallow_copy=lambda:None))
        noop=lambda **kw:None
        shared=NS(sd_model=sd,state=NS(begin=noop,end=noop,interrupted=False),total_tqdm=NS(clear=noop),
                  opts=NS(outdir_txt2img_samples='',outdir_txt2img_grids='',forge_additional_modules=[]))
        modules=NS(processing=NS(StableDiffusionProcessingTxt2Img=FakeRequest,process_images=process),
                   shared=shared,sd_samplers=NS(create_sampler=sampler),images=NS(save_image_with_geninfo=None))
        stack.enter_context(patch.dict(sys.modules,{'modules':modules,'modules.rng':NS(create_generator=random.Random),
            'modules.call_queue':NS(queue_lock=threading.Lock()),'modules.sd_models':NS(apply_token_merging=lambda *x:None),
            'torch':NS(no_grad=lambda:lambda f:f,stack=SigmaPath,isfinite=lambda path:NS(all=lambda:all(map(math.isfinite,path))),equal=lambda x,y:x==y,uint8=None)}))
        stack.enter_context(patch.dict(api['generate'].__globals__,encode_image=lambda *a:(b'', 'png',None)))
        stack.enter_context(contextlib.redirect_stdout(io.StringIO()))

    def execute(self,mode,grouped,pause_at):
        self.trace.clear()
        parent=None
        boundaries=[0,2,4,6,8,13,16,19,25]
        while parent is None or parent['step']<25:
            start=parent['step'] if parent else 0
            parts=[]
            for i,(a,b) in enumerate(zip(boundaries,boundaries[1:])):
                if b<=start:continue
                a=max(a,start)
                shift=4 if a>=8 else 0
                raw=dict(points=list(range(a-shift,b-shift+1)),total=25,reset=a==8,mode='matched',autoSeed=True)
                if b==8:raw['nextReset']=dict(target=4,mode='matched')
                if a==8:raw.update(reseed=73,afterSeed=0)
                cfg=[1,1,6,6,4,4,1,3][i]
                parts.append((raw,cfg))
                if not grouped:break
            c=dict(C,steps=21,cfg_scale=parts[0][1],sampler_name=mode)
            route=api['route_options'](dict(route=parts[0][0]),c,parent)
            route['parts']=api['continuations']([dict(route=r,cfg=v) for r,v in parts[1:]],route,c,start)
            pause=threading.Event()
            def progress(step):
                if step==pause_at:pause.set()
            parent=api['generate'](c,parent,25,pause,progress,route)
            parent['history']=[]
            if parent['step']==pause_at:
                paused=(parent['digest'],parent['rng'].getstate(),parent['position'])
        return paused,parent['digest'],parent['rng'].getstate(),self.trace[:]

    def test_mix_with_cfg_one_in_middle_of_group(self):
        c=dict(C,steps=21,cfg_scale=1,sampler_name='Euler')
        route=api['route_options'](dict(route=dict(points=[0,1])),c,None)
        raw=[dict(route=dict(points=[1,2,3],cfgMix=dict(a=-1,b=-7)),cfg=1),
             dict(route=dict(points=[3,4,5]),cfg=1)]
        route['parts']=api['continuations'](raw,route,c,0)
        api['generate'](c,None,5,threading.Event(),lambda step:None,route)
        self.assertEqual(self.mix_trace,[(1,11.),(2,11.)])

    def test_prediction_strength_in_group(self):
        c=dict(C,steps=21,cfg_scale=1,sampler_name='Euler')
        route=api['route_options'](dict(route=dict(points=[0,1])),c,None)
        raw=[dict(route=dict(points=[1,2,3],predictionStrength=0),cfg=1),
             dict(route=dict(points=[3,4],predictionStrength=-1),cfg=1),
             dict(route=dict(points=[4,5]),cfg=1)]
        route['parts']=api['continuations'](raw,route,c,0)
        api['generate'](c,None,5,threading.Event(),lambda step:None,route)
        self.assertEqual(self.prediction_trace,[(1,10.),(2,10.),(3,16.)])

    def test_all_splits(self):
        for mode in ('Euler','Euler a','DPM++ 2M'):
            baseline=self.execute(mode,False,25)[1:]
            for step in range(1,26):
                old=self.execute(mode,False,step)
                new=self.execute(mode,True,step)
                self.assertEqual(old,new,(mode,step))
                self.assertEqual(new[1:],baseline,(mode,step))


    def test_dpmpp_uninterrupted_reference_and_resume(self):
        c=api['config'](dict(C, steps=21, sampler_name='DPM++ 2M'))
        # Independent second-order reference on a nonuniform log-sigma grid.
        expected=[]
        x=random.Random(c['seed']).random()
        last=None
        for k in range(21,0,-1):
            a,b=k*.1,(k-1)*.1
            raw=.3*x+.07*c['cfg_scale']+.02*a
            estimate=raw
            if last is not None and b:
                estimate+=(raw-last)*math.log(a/b)/(2*math.log(((k+1)*.1)/a))
            x=(b/a)*x+(1-b/a)*estimate
            expected.append(x)
            last=raw
        def run(n, parent=None):
            out=api['generate'](c,parent,n,threading.Event(),lambda _:None)
            out['history']=[]
            self.assertAlmostEqual(out['x'],expected[n-1],places=13)
            self.assertEqual('dpmpp_history' in out,n<21)
            return out
        whole=run(21)
        self.assertEqual([e[0] for e in self.trace],list(range(21)))
        for n in range(1,21):
            cp=run(n)
            self.assertEqual(run(21,cp)['digest'],whole['digest'])
            self.assertEqual(run(21,cp)['digest'],whole['digest'])

    def test_dpmpp_preview_and_checkpoint_isolation(self):
        solver=api['Dpmpp2M'](dpm_pair,None,'cpu')
        calls=[]
        def model(x,sigma,**kwargs):
            calls.append(sigma)
            return Tensor(len(calls))
        events=[]
        def advance(a,b):
            return solver(model,Tensor(0),[Tensor(a),Tensor(b)],extra_args={},
                          callback=events.append,disable=True)
        advance(4,2)
        self.assertAlmostEqual(advance(2,1),1.25)
        self.assertEqual(events[-1]['denoised'],2)
        self.assertEqual(advance(1,0),3)
        self.assertEqual(len(calls),3)
        sessions=api['Sessions']()
        record=dict(id='test',dpmpp_history=(object(),object()))
        sessions.records['test']=record
        self.assertEqual(sessions.status()['records'],[{'id':'test'}])
        self.assertEqual(sessions.command(dict(action='progress',id='test'))['record'],{'id':'test'})
        with self.assertRaisesRegex(ValueError,'history is missing'):
            api['Dpmpp2M'](dpm_pair,{'step':4},'cpu')

    def test_reset_discards_old_prediction(self):
        c=dict(C,steps=21,sampler_name='DPM++ 2M')
        def run(parent, route):
            return api['generate'](c,parent,5,threading.Event(),lambda _:None,
                                   api['route_options']({'route':route},c,parent))
        cp=run(None,dict(points=[0,1,2,3]))
        cp['history']=[]
        reset=dict(points=[1,2,3],reset=True,autoSeed=True)
        normal=run(cp,reset)
        # Nothing before the discontinuity may bias the new 2M trajectory.
        corrupt=dict(cp,dpmpp_history=(Tensor(10),Tensor(500)))
        self.assertEqual(normal['digest'],run(corrupt,reset)['digest'])
        continuous=dict(points=[3,4,5])
        self.assertNotEqual(run(cp,continuous)['digest'],run(corrupt,continuous)['digest'])

    def test_direct_sigma_on_existing_latent(self):
        c=dict(C,steps=21,sampler_name='Euler')
        def run(parent,points,anchor=None,reset=False):
            raw=dict(points=points,sigmaAnchor=anchor,reset=reset,mode='exact',autoSeed=True)
            route=api['route_options']({'route':raw},c,parent)
            out=api['generate'](c,parent,points[-1],threading.Event(),lambda _:None,route)
            out['history']=[]
            return out
        cp=run(None,[0,1,2,3])
        for target in (.12345,cp['sigma'],3.456):
            anchor=dict(at=3,value=target)
            self.trace.clear()
            first=run(cp,[3,4],anchor,True)
            self.assertEqual(self.trace[0][1],target)
            if target<=cp['sigma']:
                self.assertEqual(first['x'],cp['x']*.91+c['cfg_scale']*.01)
                self.assertEqual(first['rng'].getstate(),cp['rng'].getstate())
            else:
                self.assertNotEqual(first['rng'].getstate(),cp['rng'].getstate())
            tail=run(first,list(range(4,22)),anchor)
            full=run(cp,list(range(3,22)),anchor,True)
            self.assertEqual(tail['digest'],full['digest'])
            self.assertEqual(full['sigma'],0)
            self.assertEqual(full['step'],21)
        for bad in (0,-1,float('nan'),float('inf'),'abc'):
            with self.assertRaisesRegex(ValueError,'direct sigma'):
                run(cp,[3,4],dict(at=3,value=bad),True)
