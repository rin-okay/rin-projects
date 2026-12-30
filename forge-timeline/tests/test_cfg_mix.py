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
