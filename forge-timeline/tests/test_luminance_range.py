import sys
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import patch
from test_sessions import api, C

EXT=Path(__file__).resolve().parents[2]/'extensions'/'forge-lum-experiment'
sys.path.insert(0,str(EXT))
from lumex_range import parse_range, range_weight, make_post_cfg

TAG='<lumrange:from=4:to=12:gain=0.6:shape=left:mode=tonal:lum=0.4:strength=1>'

class Luminance(unittest.TestCase):
    def fake_core(self):
        return patch.dict(sys.modules,{'lumex_core':NS(parse_lumex_items=lambda items:NS(is_noop=False,items=items))})

    def test_interval_and_ramp(self):
        with self.fake_core():
            spec=parse_range(TAG[10:-1])
            self.assertEqual((spec.start,spec.end,spec.shape),(4,12,'left'))
            weights=[range_weight(spec,k) for k in range(16)]
            self.assertTrue(all(w==0 for w in weights[:4]+weights[12:]))
            self.assertEqual(weights[4:12],weights[4:12][::-1])
            self.assertAlmostEqual(max(weights),.6)
            self.assertGreater(weights[4],0)
            self.assertLess(weights[4],weights[5])
            for bad in ['from=8:to=8','from=-1:to=5','from=0:to=6:gain=nan','from=0:to=6:shape=nonsense','from=0:to=6:mode=legacy']:
                with self.assertRaises((ValueError,KeyError)):parse_range(bad)

    def test_post_cfg_additive_and_resume_clock(self):
        class Tensor:
            device='cpu'
            dtype='float32'
            def __init__(self,n):self.n=n
            def to(self,other):return self
            def __mul__(self,w):return Tensor(self.n*w)
            def __add__(self,other):return Tensor(self.n+other.n)
        with self.fake_core():
            spec=parse_range(TAG[10:-1])
            def run(indices):
                step=[0]
                hook=make_post_cfg([(spec,Tensor(2.))],lambda:step[0])
                out=[]
                for k in indices:
                    step[0]=k
                    out.append(hook({'denoised':Tensor(10.)}).n)
                return out
            reference=run(range(20))
            for pos in range(21):
                self.assertEqual(run(range(pos))+run(range(pos,20)),reference)
            self.assertEqual(reference[:4],[10.]*4)
            self.assertEqual(reference[12:],[10.]*8)
            self.assertAlmostEqual(max(reference),11.2)

    def test_route_validation_and_grouping(self):
        with self.fake_core():
            route=dict(points=[0,1,2],total=21,lumRanges=[TAG])
            validated=api['route_options'](dict(route=route),C,None)
            self.assertEqual(validated['lumRanges'],[TAG])
            part=dict(route=dict(points=[2,3,4],total=21,lumRanges=[TAG]),cfg=6)
            self.assertEqual(api['continuations']([part],validated,C,0)[0][0]['lumRanges'],[TAG])
            part['route']['lumRanges']=[]
            with self.assertRaises(ValueError):api['continuations']([part],validated,C,0)
            for invalid in [dict(route,total=8),dict(route,lumRanges=['bad']),dict(route,lumRanges=['<lumrange:from=0:to=0>'])]:
                with self.assertRaises(ValueError):api['route_options'](dict(route=invalid),C,None)

    def test_prepare_only_intersecting_job(self):
        from lumex_range import parse_range
        with self.fake_core():
            calls=[]
            module=NS(parse_range=parse_range,prepare_ranges=lambda model,ranges,seeds,w,h,hw:calls.append((ranges,seeds,hw)) or ['ready'],make_post_cfg=lambda prepared,clock:(prepared,clock))
            p=NS(sd_model=object(),seed=42,width=512,height=512,extra_generation_params={})
            with patch.dict(sys.modules,{'lumex_range':module}):
                hook=api['range_hook']
                self.assertIsNone(hook(p,{'lumRanges':[TAG]},NS(shape=(1,4,64,64)),0,4,lambda:0))
                self.assertIsNone(hook(p,{'lumRanges':[TAG]},NS(shape=(1,4,64,64)),12,20,lambda:12))
                clock=lambda:6
                self.assertEqual(hook(p,{'lumRanges':[TAG]},NS(shape=(1,4,64,64)),5,8,clock),(['ready'],clock))
                self.assertEqual(len(calls),1)
                self.assertEqual(calls[0][1:],([42],(64,64)))
                self.assertEqual(p.extra_generation_params['Lumex range tags'],TAG)
