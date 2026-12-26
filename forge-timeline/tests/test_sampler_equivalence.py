"""Exercise the production Request.sample loop without Forge or a GPU."""
import contextlib
import io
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
    shape=(1,)
    def to(self,*args,**kwargs):return self
    def detach(self):return self
    def cpu(self):return self
    def contiguous(self):return self
    def clone(self):return self
    def view(self,*args):return self
    def numpy(self):return self
    def tobytes(self):return struct.pack('d',self)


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
        stack=contextlib.ExitStack()
        self.addCleanup(stack.close)
        def sampler(name,sd):
            def native(model,x,pair,extra_args,callback,disable,noise_sampler=None,**kw):
                cfg=extra_args['cond_scale']
                if cfg!=1:self.assertEqual(extra_args['uncond'],[['negative']])
                self.trace.append((model.step,*pair,cfg))
                callback(dict(i=0,denoised=x))
                draw=noise_sampler(*pair) if noise_sampler and pair[1] else 0
                return Tensor(x*.91+cfg*.01+draw*.05)
            obj=NS(func=native,config=NS(name=name))
            def sample(p,x,c,uc,**kw):
                return obj.func(NS(),x,Schedule(Tensor(k*.1) for k in range(21,-1,-1)),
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
            'torch':NS(no_grad=lambda:lambda f:f,stack=list,equal=lambda x,y:x==y,uint8=None)}))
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

    def test_all_splits(self):
        for mode in ('Euler','Euler a'):
            baseline=self.execute(mode,False,25)[1:]
            for step in range(1,26):
                old=self.execute(mode,False,step)
                new=self.execute(mode,True,step)
                self.assertEqual(old,new,(mode,step))
                self.assertEqual(new[1:],baseline,(mode,step))
