import runpy
import sys
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace as Obj
from unittest.mock import patch

api = runpy.run_path(str(Path(__file__).resolve().parents[1]/'scripts/rin_timeline.py'), run_name='__main__')


class PanelTests(unittest.TestCase):
    def setUp(self):
        slider = type('Slider', (), dict(label='Strength', minimum=0, maximum=1, value=.4))()
        script = Obj(name='example', title=lambda:'Example', controls=[slider], args_from=2, args_to=3)
        docker = Obj(name='docker manager', controls=[slider])
        self.runner = Obj(inputs=[None,None,slider], alwayson_scripts=[docker,script],callback_map={'old':1})
        opts = Obj(sd_model_checkpoint='A',forge_preset='SDXL',forge_additional_modules=[],
                   sd_modules_dropdown_use_short=True,forge_preset_models={},forge_unet_storage_dtype='Auto',
                   quicksettings_list=['test'],test=False,save=lambda path:None)
        opts.set = lambda k,v:setattr(opts,k,v)
        self.opts = opts
        api['QUICK_CONTROLS']['test']=type('Checkbox',(),dict(label='Test'))()
        self.addCleanup(api['QUICK_CONTROLS'].clear)
        neo = Obj(model_choices=lambda:(['A','B'],['vae']),ALL_PRESETS={'SDXL':{}},
                  forge_unet_storage_dtype_options={'Auto':None},
                  checkpoint_change=lambda v,*a,**k:opts.set('sd_model_checkpoint',v),
                  modules_change=lambda v,*a,**k:opts.set('forge_additional_modules',v),
                  dtype_change=lambda v,*a,**k:opts.set('forge_unet_storage_dtype',v),
                  refresh_model_loading_parameters=lambda:None)
        self.neo=neo
        modules = Obj(scripts=Obj(scripts_txt2img=self.runner,scripts_img2img=None),
                      sd_models=Obj(get_closet_checkpoint_match=lambda name:name),
                      shared=Obj(opts=opts,config_filename='',prompt_styles=Obj(styles={})))
        mocks = patch.dict(sys.modules,{'modules':modules,'modules.call_queue':Obj(queue_lock=threading.Lock()),
                                        'modules_forge':Obj(main_entry=neo)})
        mocks.start()
        self.addCleanup(mocks.stop)

    def test_catalog_and_apply(self):
        sessions = api['Sessions']()
        data = sessions.command(dict(action='panels'))
        self.assertEqual([p['name'] for p in data['extensions']],['example'])
        change = dict(checkpoint='missing',modules=['vae'],dtype='Auto',preset='SDXL',quick={'test':True})
        with self.assertRaises(ValueError):
            sessions.command(dict(action='panels',apply=change))
        self.assertFalse(self.opts.test)
        change['checkpoint']='B'
        data = sessions.command(dict(action='panels',apply=change))
        self.assertEqual(data['current']['checkpoint'],'B')
        self.assertEqual(data['current']['modules'],['vae'])
        self.assertTrue(data['quick'][0]['value'])
        sessions.job['state']='running'
        with self.assertRaises(ValueError):
            sessions.command(dict(action='panels',apply=change))

    def test_legacy_presets(self):
        del self.neo.ALL_PRESETS
        self.neo.PresetArch=Obj(choices=lambda:['SDXL','SD15'])
        self.neo.ui_forge_preset=Obj(choices=[('SD XL','SDXL'),('SD 1.5','SD15')])
        self.opts.forge_checkpoint_SD15='B'
        self.opts.forge_additional_modules_SD15=['vae']
        self.opts.forge_unet_storage_dtype_SD15='Auto'
        sessions=api['Sessions']()
        data=sessions.command(dict(action='panels'))
        self.assertEqual(data['preset'],'SDXL')
        self.assertEqual(data['presets']['SD15'],dict(checkpoint='B',modules=['vae'],dtype='Auto'))
        change=dict(preset='SD15',checkpoint='A',modules=[],dtype='Auto')
        data=sessions.command(dict(action='panels',apply=change))
        self.assertEqual(data['presets']['SD15'],dict(checkpoint='A',modules=[],dtype='Auto'))
        self.assertEqual(self.opts.forge_checkpoint_SD15,'A')
        self.assertEqual(self.opts.forge_preset,'SD15')
        del self.neo.ui_forge_preset
        self.assertEqual(list(sessions.command(dict(action='panels'))['presets']),['SDXL','SD15'])
        self.neo.refresh_models=self.neo.model_choices
        del self.neo.model_choices
        self.assertEqual(sessions.command(dict(action='panels'))['checkpoints'],['A','B'])

    def test_isolated_script_arguments(self):
        p = Obj()
        api['attach_panels'](p,dict(scripts={'example':[.65]}))
        self.assertEqual(p.script_args,(0,None,.65))
        self.assertEqual(len(p.scripts.alwayson_scripts),1)
        self.assertEqual(len(self.runner.alwayson_scripts),2)
        self.assertEqual(self.runner.callback_map,{'old':1})
        for invalid in [{'unknown':[.65]},{'example':[2]},{'example':[]}]:
            with self.assertRaises(ValueError):
                api['attach_panels'](p,dict(scripts=invalid))
