import base64
import io
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import patch
from test_sessions import api


class Conditioning(unittest.TestCase):
    def test_reset_resume(self):
        unit=dict(guidance_start=.2,guidance_end=.6)
        window=api['control_window'](unit,10)
        self.assertEqual(window,(2,6))
        positions=[0,1,2,3,4,5,6,7,3,4,5,6,7,8,9]
        def run(path):
            model=NS()
            for pos in path:
                api['gate_control'](model,window,pos)
                yield model.timestep_range is None
        expected=[2<=p<6 for p in positions]
        for i in range(len(positions)):
            self.assertEqual(list(run(positions[:i]))+list(run(positions[i:])),expected)

    def test_lumex_initial_only(self):
        p=NS(extra_generation_params={},sd_model=None,seed=31,width=512,height=512)
        calls=[]
        core=NS(VERSION='test',last_lumex_from_prompt=lambda tag:(True,NS(mode='tonal'),None),
                apply_lumex=lambda x,m,c,seeds,w,h:calls.append(seeds) or x+1)
        with patch.dict(sys.modules,{'lumex_core':core}):
            route={'lumex':'<lumex:0.3>'}
            apply=api['initial_lumex']
            self.assertEqual(apply(p,2,route,None),3)
            self.assertEqual(apply(p,2,route,{'step':5}),2)
            for key in ['source','image']:
                self.assertEqual(apply(p,2,dict(route,**{key:True}),None),2)
            self.assertEqual(calls,[[31]])

    def test_control_attachment(self):
        try:
            from PIL import Image
            import numpy
        except ImportError:
            self.skipTest('Needs Forge image dependencies')
        data=io.BytesIO()
        Image.new('RGB',(32,16),'red').save(data,'PNG')
        raw=base64.b64encode(data.getvalue()).decode()
        cls=type('ControlNetForForgeOfficial',(),dict(name='controlnet',controls=[],_seedtools_patched=True))
        runner=NS(inputs=[None],alwayson_scripts=[cls()])
        modules=NS(scripts=NS(scripts_txt2img=runner))
        ext=NS(ControlNetUnit=NS,ControlMode=[NS(value='Balanced')],ResizeMode=[NS(value='Just Resize')])
        state=NS(get_all_controlnet_names=lambda:['model'],get_all_preprocessor_names=lambda:['None'])
        mocks={'lib_controlnet':NS(global_state=state,external_code=ext),'lib_controlnet.external_code':ext,'modules':modules}
        with tempfile.TemporaryDirectory() as tmp,patch.dict(sys.modules,mocks),patch.dict(api['control_image'].__globals__,CONTROL_DIR=Path(tmp)):
            key=api['control_image'](raw)['key']
            self.assertEqual(key,api['control_image'](raw)['key'])
            preview=api['Sessions']().command(dict(action='controlPreview',key=key))
            self.assertTrue(base64.b64decode(preview['preview']).startswith(b'\xff\xd8'))
            u=dict(key=key,model='model',module='None',weight=.8,control_mode='Balanced',resize_mode='Just Resize',
                   guidance_start=.1,guidance_end=.9,processor_res=512,threshold_a=-1,threshold_b=-1,seed=9)
            p=NS()
            api['attach_panels'](p,dict(scripts={}),u)
            script,values=p.timeline_control
            self.assertEqual(values[0].image.shape,(16,32,3))
            self.assertEqual(values[1:],[False,9])
            self.assertEqual(p.script_args[script.args_from:script.args_to],tuple(values))
            self.assertIsNot(script,runner.alwayson_scripts[0])
            for change in [dict(key='../file'),dict(model='unknown'),dict(guidance_start=.9)]:
                with self.assertRaises(ValueError):
                    api['control_args']({**u,**change})
