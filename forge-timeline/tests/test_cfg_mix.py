import unittest
from test_sessions import api, C


class MixTests(unittest.TestCase):
    def test_native_residual_and_restore(self):
        base = dict(model_options=dict(other=True))
        pred = dict(input=10., uncond_denoised=7., cond_denoised=9.)
        for a,b,expected in [(1,7,21),(-1,-7,-1),(0,0,10),(0,2,14),(-1,0,13),(1,-2,3)]:
            args = api['mix_args'](base,1,dict(cfgMix=dict(a=a,b=b)))
            opts = args['model_options']
            self.assertTrue(opts['disable_cfg1_optimization'] and opts['other'])
            self.assertEqual(10 - opts['sampler_cfg_function'](pred), expected)
        self.assertEqual(api['mix_args'](base,5,{}),dict(model_options=dict(other=True),cond_scale=5))

    def test_route_and_continuation(self):
        route = dict(points=[0,1],cfgMix=dict(a=-1,b=-7))
        first = api['route_options'](dict(route=route),C,None)
        self.assertEqual(first['cfgMix'],route['cfgMix'])
        parts = api['continuations']([dict(route=dict(points=[1,2]),cfg=4)],first,C,0)
        self.assertIsNone(parts[0][0]['cfgMix'])
        for invalid in [False,{},dict(a=True,b=0),dict(a=1,b=float('nan')),dict(a=-31,b=7)]:
            with self.assertRaisesRegex(ValueError,'CFG mix'):
                api['route_options'](dict(route=dict(route,cfgMix=invalid)),C,None)


    def test_prediction_strength_and_composition(self):
        prior = lambda p: p['denoised'] + 2
        base = dict(model_options=dict(sampler_post_cfg_function=[prior]))
        pred = dict(input=10., denoised=4.)
        for strength,expected in [(0,10),(-1,16),(.5,7),(2,-2)]:
            options = api['mix_args'](base,7,dict(predictionStrength=strength))['model_options']
            hooks = options['sampler_post_cfg_function']
            self.assertIs(hooks[0],prior)
            self.assertEqual(hooks[-1](pred),expected)
        self.assertEqual(len(base['model_options']['sampler_post_cfg_function']),1)
        self.assertEqual(api['mix_args'](base,7,dict(predictionStrength=1))['model_options'],base['model_options'])
        opts = api['mix_args'](None,7,dict(cfgMix=dict(a=-1,b=-7),predictionStrength=-1))['model_options']
        raw = dict(input=10., uncond_denoised=7., cond_denoised=9.)
        clean = raw['input'] - opts['sampler_cfg_function'](raw)
        self.assertEqual(opts['sampler_post_cfg_function'][0](dict(input=10.,denoised=clean)),21.)

    def test_prediction_strength_route(self):
        route = dict(points=[0,1],predictionStrength=0)
        first = api['route_options'](dict(route=route),C,None)
        self.assertEqual(first['predictionStrength'],0)
        parts = api['continuations']([dict(route=dict(points=[1,2],predictionStrength=-1),cfg=4)],first,C,0)
        self.assertEqual(parts[0][0]['predictionStrength'],-1)
        for invalid in [True,{},'1',float('inf'),float('nan'),-11,11]:
            with self.assertRaisesRegex(ValueError,'prediction strength'):
                api['route_options'](dict(route=dict(route,predictionStrength=invalid)),C,None)
