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
