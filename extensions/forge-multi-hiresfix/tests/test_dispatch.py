"""Test native entry point dispatch with a fake Forge, no GPU."""
import importlib.util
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
        processing=NS(StableDiffusionProcessingTxt2Img=Txt,process_images=lambda p:'native')
        modules=types.ModuleType('modules')
        modules.processing=processing
        modules.scripts=NS(Script=object)
        modules.script_callbacks=NS(on_script_unloaded=lambda fn:None)
        modules.shared=NS(state=NS(interrupted=False,skipped=False),opts=NS(samples_save=True,samples_format='webp'))
        modules.images=NS(save_image=lambda *args,**kw:saved.append(kw['info']))
        spec=importlib.util.spec_from_file_location('test_multi_hires_script',ROOT/'scripts'/'multi_hiresfix.py')
        script=importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules,{'modules':modules}):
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
            script.unload()
            self.assertEqual(processing.process_images(Txt('ordinary')),'native')
