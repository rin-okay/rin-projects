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
        calls=[]
        def process(self,p,*args):
            calls.append(args)
            if getattr(p,'fail',False):
                raise RuntimeError('native preprocessing error')
            if not getattr(p,'empty',False):
                self.current_params={0:NS(model=None if getattr(p,'no_model',False) else object())}
        cls=type('ControlNetForForgeOfficial',(),dict(name='controlnet',controls=[],_seedtools_patched=True,process=process))
        class Runner:
            inputs=[None]
            alwayson_scripts=[cls()]
            def process(self,p):
                if getattr(p,'skip_callback',False):return
                for script in self.alwayson_scripts:
                    try:
                        script.process(p,*p.script_args[script.args_from:script.args_to])
                    except Exception:
                        pass  # Neo logs callback failures without rethrowing.
        runner=Runner()
        modules=NS(scripts=NS(scripts_txt2img=runner))
        ext=NS(ControlNetUnit=NS,ControlMode=[NS(value='Balanced')],ResizeMode=[NS(value='Just Resize')])
        state=NS(get_all_controlnet_names=lambda:['model'],get_all_preprocessor_names=lambda:['None'],
                 get_all_preprocessor_tags=lambda:['All','Canny'],get_filtered_controlnet_names=lambda tag:['model'],
                 get_filtered_preprocessor_names=lambda tag:['None'],get_preprocessor=lambda name:NS(
                     slider_resolution=NS(gradio_update_kwargs={'label':'Resolution','minimum':64,'maximum':2048,'step':8,'value':512,'visible':True})))
        mocks={'lib_controlnet':NS(global_state=state,external_code=ext),'lib_controlnet.external_code':ext,'modules':modules}
        with tempfile.TemporaryDirectory() as tmp,patch.dict(sys.modules,mocks),patch.dict(api['control_image'].__globals__,CONTROL_DIR=Path(tmp)):
            for malformed in ['not base64!!',base64.b64encode(b'not image').decode()]:
                with self.assertRaises(ValueError):api['control_image'](malformed)
            catalog=api['control_catalog']()
            self.assertEqual(catalog['filters']['Canny']['models'],['model'])
            self.assertEqual(catalog['preprocessorSettings']['None']['processor_res']['value'],512)
            key=api['control_image'](raw)['key']
            self.assertEqual(key,api['control_image'](raw)['key'])
            preview=api['Sessions']().command(dict(action='controlPreview',key=key))
            self.assertTrue(base64.b64decode(preview['preview']).startswith(b'\xff\xd8'))
            u=dict(key=key,model='model',module='None',weight=.8,control_mode='Balanced',resize_mode='Just Resize',
                   type_filter='Canny',guidance_start=.1,guidance_end=.9,processor_res=512,threshold_a=-1,threshold_b=-1,seed=9)
            p=NS()
            api['attach_panels'](p,dict(scripts={}),u)
            script,values=p.timeline_control
            self.assertTrue(values[0].enabled)
            self.assertEqual(values[0].image.shape,(16,32,3))
            self.assertEqual(values[0].type_filter,'Canny')
            self.assertEqual(values[1:],[False,9])
            self.assertEqual(api['control_args']({**u,'vary_seed':True})[1:],[True,9])
            self.assertEqual(p.script_args[script.args_from:script.args_to],tuple(values))
            self.assertIsNot(script,runner.alwayson_scripts[0])
            p.scripts.process(p)
            self.assertEqual(len(calls),1)
            self.assertIsNotNone(script.current_params[0].model)
            for flag,message in [('fail','native preprocessing error'),('empty','did not prepare an enabled unit'),
                                 ('no_model','could not load the control model')]:
                failing=NS(**{flag:True})
                api['attach_panels'](failing,dict(scripts={}),u)
                before=len(calls)
                with self.assertRaisesRegex(ValueError,message):
                    failing.scripts.process(failing)
                self.assertEqual(len(calls),before+1)
            skipped=NS(skip_callback=True)
            api['attach_panels'](skipped,dict(scripts={}),u)
            before=len(calls)
            skipped.scripts.process(skipped)
            self.assertEqual(len(calls),before+1)
            self.assertIsNotNone(skipped.timeline_control[0].current_params[0].model)
            self.assertFalse(hasattr(runner.alwayson_scripts[0],'current_params'))
            for change in [dict(key='../file'),dict(model='unknown'),dict(guidance_start=.9)]:
                with self.assertRaises(ValueError):
                    api['control_args']({**u,**change})

    def test_lumex_preview(self):
        import numpy as np
        class Tensor:
            def __getitem__(self,index):return self
            def numpy(self):return np.full((64,64),.5)
        core=NS(last_lumex_from_prompt=lambda tag:(True,NS(mode='tonal'),None),
                build_reference_gray=lambda *args:Tensor(),build_influence_preview=lambda *args:(Tensor(),{}))
        with patch.dict(sys.modules,{'lumex_core':core}):
            d=dict(action='lumexPreview',tag='<lumex:0.2>',width=64,height=64,seed=42)
            result=api['Sessions']().command(d)
            self.assertEqual(result['seed'],42)
            self.assertTrue(base64.b64decode(result['reference']).startswith(b'\x89PNG'))
            with self.assertRaises(ValueError):api['Sessions']().command(dict(d,width=4096))
