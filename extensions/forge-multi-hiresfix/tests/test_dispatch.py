"""Test native entry point dispatch with a fake Forge, no GPU."""
import importlib.util
import io
import hashlib
import sys
import types
import pathlib
from unittest import TestCase
from unittest.mock import patch
from types import SimpleNamespace as NS
ROOT=pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))

class NativeDispatch(TestCase):
    def test_tagged_and_untagged(self):
        from multi_hires_sampler import master_info
        calls=[];saved=[]
        class Txt:
            def __init__(self,prompt):
                self.prompt=prompt;self.negative_prompt='blur';self.seed=123;self.steps=4
                self.width=64;self.height=64;self.cfg_scale=5;self.sampler_name='Euler a'
                self.scheduler='Automatic';self.enable_hr=True;self.outpath_samples='out'
        class Img(Txt):
            def __init__(self,prompt):
                super().__init__(prompt);self.enable_hr=False
                self.denoising_strength=.65;self.resize_mode=2
        processing=NS(StableDiffusionProcessingTxt2Img=Txt,StableDiffusionProcessingImg2Img=Img,process_images=lambda p:'native')
        native_api=NS(process_images=lambda p:'api native')
        modules=types.ModuleType('modules')
        modules.processing=processing
        modules.scripts=NS(Script=object)
        modules.script_callbacks=NS(on_script_unloaded=lambda fn:None)
        modules.shared=NS(state=NS(interrupted=False,skipped=False),opts=NS(samples_save=True,samples_format='webp'))
        modules.images=NS(save_image=lambda *args,**kw:saved.append(kw['info']))
        spec=importlib.util.spec_from_file_location('test_multi_hires_script',ROOT/'scripts'/'multi_hiresfix.py')
        script=importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules,{'modules':modules,'modules.api.api':native_api}):
            spec.loader.exec_module(script)
            def generate(c,parent,stop,pause,progress,route,**kw):
                source=route.get('source')
                calls.append((c,parent,source,route,kw))
                info=master_info('test\nSteps: '+str(c['steps'])+', Model hash: abc',route)
                return dict(step=stop,sigma=0,infotext=info,processed=NS(images=[NS(info={})]))
            with patch.object(script.sampler,'generate',generate):
                self.assertEqual(processing.process_images(Txt('ordinary')),'native')
                p=Txt('forest <hr1fix:1:0.2:3:4> <hr2fix:1.5:0.2:2:6>')
                output=processing.process_images(p)
                self.assertEqual(len(calls),3)
                self.assertIsNone(calls[0][2])
                self.assertEqual(calls[1][2]['step'],4)
                self.assertEqual(calls[2][2]['step'],3)
                self.assertEqual(calls[2][0]['width'],96)
                self.assertTrue(all(c[-1]['forge_job'] for c in calls))
                self.assertEqual(len(saved),1)
                self.assertIn('<hr2fix:',saved[0])
                self.assertIn('Size: 64x64',output.info)
                self.assertEqual(output.images[0].info['parameters'],output.info)
                self.assertEqual(processing.process_images(Txt('ordinary')),'native')
                self.assertEqual(native_api.process_images(Txt('ordinary')),'api native')
                calls.clear()
                seed=Txt('forest <seed:0:2>');seed.enable_hr=False
                native_api.process_images(seed)
                self.assertEqual(calls[0][3]['parts'][0][0]['reseed'],0)
                calls.clear()
                from PIL import Image
                import numpy as np
                from tempfile import TemporaryDirectory
                from pathlib import Path
                class ControlNetUnit:
                    def __init__(self,**kw):
                        self.__dict__.update(dict(enabled=False,image=None,image_fg=None,
                            model='test',module='shuffle',weight=.7,guidance_start=.25,
                            guidance_end=.75,hr_option='Both',input_mode='simple'))
                        self.__dict__.update(kw)
                Control=type('ControlNetForForgeOfficial',(),{})
                control=Control();control.args_from=1;control.args_to=7;control._seedtools_patched=True
                unit=ControlNetUnit(enabled=True,image=np.zeros((64,64,3),dtype=np.uint8))
                disabled=ControlNetUnit()
                seed.scripts=NS(alwayson_scripts=[control],selectable_scripts=[])
                seed.script_args=[0,unit,disabled,True,42,False,-1]
                seed.prompt='forest <seed:0:2> <reset:3:1:seed=123:steps=2>'
                catalog=dict(models=['test'],modules=['shuffle'],modes=['Balanced'],
                             resize=['Crop and Resize'],types=['All'],seeds=True)
                with TemporaryDirectory() as folder, patch.dict(sys.modules,{'lib_controlnet.external_code':NS(ControlNetUnit=ControlNetUnit)}), patch.object(script.sampler,'CONTROL_DIR',Path(folder)), patch.object(script.sampler,'control_catalog',return_value=catalog):
                    out=processing.process_images(seed)
                    route=calls[0][3]
                    self.assertEqual(route['control']['seed'],42)
                    self.assertTrue(route['control']['vary_seed'])
                    self.assertEqual(route['control']['guidance_start'],.25)
                    self.assertEqual(route['control']['guidance_end'],.75)
                    self.assertFalse(route['control']['exact'])
                    self.assertTrue((Path(folder)/(route['control']['key']+'.png')).is_file())
                    self.assertIn('ControlNet 0:',out.info)
                    self.assertIn('Timeline ControlNet:',out.info)
                    self.assertIn('CN Seed Tools 0 Base: 42',out.info)
                    self.assertTrue(any(r['reset'] for r,_ in route['parts']))
                    native_unit,vary,preseed=script.sampler.control_args(route['control'])
                    self.assertEqual((vary,preseed),(True,42))
                    self.assertEqual(native_unit.image.shape,(64,64,3))
                    # An API replay retaining the saved supplement gets the
                    # exact scheduler gate, with no need for the UI upload.
                    from multi_hires_native import control_fields
                    exact=dict(route['control'],exact=True)
                    seed.extra_generation_params=control_fields([exact])
                    seed.script_args=[0,ControlNetUnit(enabled=True),disabled,True,42,False,-1]
                    calls.clear()
                    processing.process_images(seed)
                    self.assertEqual(calls[0][3]['control'],exact)
                    del seed.extra_generation_params
                    calls.clear()
                    seed.script_args=[0,unit,ControlNetUnit(enabled=True,image=unit.image),True,42,False,-1]
                    with self.assertRaisesRegex(ValueError,'one ControlNet unit per pass'):
                        processing.process_images(seed)
                    self.assertFalse(calls)
                    seed.script_args=[0,ControlNetUnit(enabled=True),disabled,True,42,False,-1]
                    with self.assertRaisesRegex(ValueError,'original ControlNet reference'):
                        processing.process_images(seed)
                    self.assertFalse(calls)
                    seed.script_args=[0,unit,disabled,True,42,False,-1]
                    seed.prompt='forest <seed:0:2> <hr1fix:1:0.25:2:5>'
                    unit.hr_option='High res only'
                    processing.process_images(seed)
                    self.assertIsNone(calls[0][3]['control'])
                    self.assertEqual(calls[-1][3]['control']['seed'],42)
                    calls.clear()
                # Unknown active script arguments must not vanish into a new
                # processing object; an untagged job retains its original path.
                other=NS(name='unsupported',args_from=1,args_to=2,controls=[])
                seed.scripts=NS(alwayson_scripts=[other],selectable_scripts=[])
                seed.script_args=[0,True]
                with self.assertRaisesRegex(ValueError,'Unsupported active Forge extension'):
                    processing.process_images(seed)
                self.assertFalse(calls)
                seed.prompt='ordinary'
                self.assertEqual(processing.process_images(seed),'native')
                seed.prompt='forest <seed:0:2>'
                seed.script_args=[1,False]
                with self.assertRaisesRegex(ValueError,'another selectable Forge script'):
                    processing.process_images(seed)
                self.assertFalse(calls)
                seed.script_args=[0,False]
                processing.process_images(seed)
                calls.clear()
                checkbox=type('Checkbox',(),dict(label='Enable Example',value=False))()
                slider=type('Slider',(),dict(label='Strength',value=.4,minimum=0,maximum=1))()
                simple=NS(name='example',title=lambda:'Example',args_from=1,args_to=3,controls=[checkbox,slider])
                seed.scripts=NS(alwayson_scripts=[simple],selectable_scripts=[])
                seed.script_args=[0,True,.65]
                processing.process_images(seed)
                self.assertEqual(calls[0][3]['panels']['scripts'],{'example':[True,.65]})
                calls.clear()
                simple.process_before_every_sampling=lambda *args:None
                with self.assertRaisesRegex(ValueError,'Unsupported sampling hook'):
                    processing.process_images(seed)
                self.assertFalse(calls)
                seed.script_args=[0,False,.65]
                processing.process_images(seed)
                self.assertIsNone(calls[0][3]['panels'])
                calls.clear()
                original=Image.new('RGB',(64,64),'red')
                buf=io.BytesIO();original.save(buf,'PNG');raw=buf.getvalue()
                pixel=script.sampler.input_pixel_key(raw)
                key=hashlib.sha256(raw).hexdigest()
                tag=f'<tlimg2img:{key}:{pixel}:0.65:fit:pixels>'
                request=Txt('forest '+tag+' <hr1fix:1.5:0.4:2:4>')
                with patch.object(script.sampler,'saved_img_bytes',return_value=raw):
                    native_api.process_images(request)
                self.assertEqual(calls[0][3]['strength'],.65)
                self.assertEqual(calls[0][3]['resize'],'fit')
                self.assertEqual(calls[0][3]['upscaler'],'')
                self.assertEqual(calls[1][2]['step'],4)
                img=Img('forest '+tag);img.init_images=[original]
                img.image_mask=Image.new('L',(64,64),255)
                with patch.object(script.sampler,'saved_img_bytes',return_value=raw):
                    with self.assertRaisesRegex(ValueError,'inpainting'):script.source_for(img,script.img_source(img.prompt))
                img.image_mask=None
                with patch.object(script.sampler,'saved_img_bytes',side_effect=ValueError('missing')):
                    self.assertEqual(script.source_for(img,script.img_source(img.prompt))[1:],(.65,'fit','pixels'))
                    img.init_images=[Image.new('RGB',(64,64),'blue')]
                    with self.assertRaisesRegex(ValueError,'not the original'):script.source_for(img,script.img_source(img.prompt))
            script.unload()
            self.assertEqual(native_api.process_images(Txt('ordinary')),'api native')
            self.assertEqual(processing.process_images(Txt('ordinary')),'native')
