"""Exercise SDXL cache behavior with a small CPU tensor stand-in."""
import unittest
from types import SimpleNamespace as NS
import numpy as np
from test_sessions import api


class Tensor(np.ndarray):
    def detach(self):return self
    def numel(self):return self.size
    def element_size(self):return self.itemsize
    def to(self,device,copy=False):return self.copy() if copy else self
    def unsqueeze(self,axis):return np.expand_dims(self,axis)
    def repeat(self,*counts):return tensor(np.tile(np.asarray(self),counts))
    @property
    def device(self):return 'cpu'


def tensor(data):
    return np.asarray(data).view(Tensor)


torch=NS(Tensor=tensor,flatten=lambda t:t.flatten(),equal=np.array_equal,
         cat=lambda tensors,dim=0:tensor(np.concatenate(tensors,axis=dim)))


class Texts(list):
    width=640
    height=512
    is_negative_prompt=False


class Clip:
    patches_uuid='original'


class StableDiffusionXL:
    current_lora_hash='lora'
    def __init__(self):
        self.calls=0
        self.forge_objects=NS(clip=NS(patcher=Clip()))

    def embedder(self,value):return tensor(np.full((1,256),value.item()))

    def get_learned_conditioning(self,texts):
        self.calls+=1
        dims=[texts.height,texts.width,2,3,texts.height,texts.width]
        row=[7]*1280+[n for n in dims for _ in range(256)]
        return dict(crossattn=tensor([[1,2]]*len(texts)),vector=tensor([row]*len(texts)))

    get_learned_conditioning.__module__='backend.diffusion_engine.sdxl'


class HiresMemory(unittest.TestCase):
    def setUp(self):
        self.model=StableDiffusionXL()
        self.opts=NS(CLIP_stop_at_last_layers=2,emphasis='Original',comma_padding_backtrack=20,
                     sdxl_zero_neg=True,sdxl_crop_top=2,sdxl_crop_left=3)
        self.stats=dict(hits=0,encodes=0)
        self.request=NS(extra_network_data={'lora':[NS(items=['abc','0.5'])]})
        self.extras={}
        self.addCleanup(api['_TEXT_CACHE'].clear)

    def encode(self,texts,reuse=True):
        processing=NS(args=NS(dynamic_args=NS(last_extra_generation_params=self.extras)))
        adapter=api['text_adapter'](self.request,self.model,torch,NS(opts=self.opts),
                                    processing,reuse,self.stats)
        return adapter.get_learned_conditioning(texts)

    def test_geometry_and_schedule(self):
        t=Texts(['lake','lake sunset'])
        self.extras['Emphasis']='Original'
        self.encode(t,False)
        self.extras.clear()
        t.width,t.height=960,768
        result=self.encode(t)
        expected=StableDiffusionXL().get_learned_conditioning(t)
        for key in expected:np.testing.assert_array_equal(result[key],expected[key])
        self.assertEqual(self.extras,{'Emphasis':'Original'})
        self.assertEqual(self.model.calls,1)
        self.assertEqual(self.stats['hits'],1)
        t.is_negative_prompt=True
        self.encode(t)
        self.encode(Texts(['lake sunset','lake']))
        self.assertEqual(self.model.calls,3)

    def test_cache_invalidation_and_fallback(self):
        t=Texts(['lake'])
        self.encode(t,False)
        self.opts.CLIP_stop_at_last_layers=3
        self.encode(t)
        self.model.forge_objects.clip.patcher.patches_uuid='repatched'
        self.encode(t)
        self.request.extra_network_data['lora'][0].items[1]='0.7'
        self.encode(t)
        self.request.scripts=NS(alwayson_scripts=[object()])
        self.encode(t)
        self.assertEqual(self.model.calls,5)
        self.request.scripts=None
        self.extras['TI']='embedding'
        self.encode(Texts(['embedding']),False)
        self.encode(Texts(['embedding']))
        self.assertEqual(self.model.calls,7)

    def test_unknown_geometry_bypasses_cache(self):
        t=Texts(['lake'])
        self.opts.sdxl_crop_top=200
        self.encode(t,False)
        self.encode(t)
        self.assertEqual(self.model.calls,2)
