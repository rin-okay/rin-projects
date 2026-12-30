import json
import pathlib
import sys
import unittest
ROOT=pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT))
import multi_hires_core as core
import multi_hires_sampler as sampler

BASE=dict(steps=21,cfg_scale=6.5,seed=123,width=736,height=432,sampler_name='Euler a',scheduler='Automatic')
PROMPT='forest <lora:test:0> <reset:0.4:0.2> <cfg:6,0.5:5> <hr1fix:1.5:0.25:24:5:upscaler=Latent> <hr2fix:1.2:0.2:10:4:upscaler=Latent> <hr2reset:0.4:0.2> <hr2seed:23:0.5> <hr2cfg:7,0.5:1>'

class Portable(unittest.TestCase):
    def test_compile(self):
        passes=core.compile_recipe(BASE,PROMPT,'blur')
        self.assertEqual(len(passes),3)
        self.assertEqual([p[0]['width'] for p in passes],[736,1104,1328])
        self.assertEqual([p[1][0]['route']['total'] for p in passes],[25,24,12])
        self.assertTrue(any(p['route']['reset'] for p in passes[2][1]))
        self.assertTrue(any(p['route'].get('reseed')==23 for p in passes[2][1]))
        self.assertEqual(passes[2][1][-1]['config']['cfg_scale'],1)
        self.assertTrue(all('<hr' not in p['config']['prompt'] for _,segments in passes for p in segments))
        self.assertTrue(all('<lora:test:0>' in p['config']['prompt'] for _,segments in passes for p in segments))

    def test_dpmpp_sampler_round_trip(self):
        encoded='DPM%2B%2B%202M'
        prompt='trees <hr1fix:1.5:0.4:8:5> <hr2fix:1:0.25:8:4:sampler='+encoded+':scheduler=Normal>'
        for base in ('Euler','DPM++ 2M'):
            compiled=core.compile_recipe(dict(BASE,sampler_name=base),prompt,'')
            settings=[sampler.config(parts[0]['config']) for _,parts in compiled]
            self.assertEqual([c['sampler_name'] for c in settings],[base,base,'DPM++ 2M'])
            self.assertEqual([c['scheduler'] for c in settings],['Automatic','Automatic','Normal'])
            self.assertIn(':sampler='+encoded,core.portable_prompt(prompt,core.hires_passes(prompt),2))

    def test_sigma_value(self):
        prompt='lake <reset:3:sigma=0.12345> <seed:77:5> <hr1fix:1.5:0.4:8:5> <hrreset:8:sigma=3.7:steps=4>'
        base,hr=core.compile_recipe(BASE,prompt,'')
        paths=[op['route'] for op in base[1]]
        self.assertEqual(paths[1]['sigmaAnchor'],dict(at=3,value=.12345))
        self.assertEqual(paths[2]['sigmaAnchor'],paths[1]['sigmaAnchor'])
        self.assertTrue(paths[1]['reset'])
        self.assertFalse(paths[2]['reset'])
        self.assertEqual(hr[1][-1]['route']['sigmaAnchor'],dict(at=0,value=3.7))
        self.assertEqual(hr[1][-1]['route']['total'],12)

    def test_tags(self):
        passes=core.hires_passes(PROMPT)
        self.assertEqual(core.hires_passes(core.portable_prompt(PROMPT,passes,2)),passes)
        prior=core.portable_prompt(PROMPT,passes,1)
        self.assertNotIn('<hr2',prior)
        self.assertIn('<hr1fix',prior)
        self.assertEqual(core.hires_passes('/* <hr3fix:1:0.2:3:4> */'),[])
        with self.assertRaises(ValueError):core.hires_passes('<hr2fix:1:0.2:3:4>')
        with self.assertRaises(ValueError):core.hires_passes('<hr1fix:1:0.2:3:4> <hr1fix:1:0.2:3:4>')

    def test_img2img_source_and_compiler(self):
        tag='<tlimg2img:'+'a'*64+':'+'b'*64+':0.65:fit:pixels>'
        ref=core.img_source(tag)
        self.assertEqual(ref['strength'],.65)
        self.assertEqual(ref['resize'],'fit')
        self.assertEqual(core.clean('forest '+tag),'forest')
        with self.assertRaises(ValueError):core.img_source(tag+' '+tag)
        with self.assertRaises(ValueError):core.img_source('<tlimg2img:invalid>')
        passes=core.compile_recipe(BASE,'forest '+tag+' <lumex:0.2> <seed:0:2> <hr1fix:1.5:0.4:6:5>', 'blur',base_strength=.65,base_img=True)
        self.assertEqual(passes[0][0]['strength'],.65)
        self.assertNotIn('lumex',passes[0][1][0]['route'])
        self.assertTrue(any(s['route'].get('reseed')==0 for s in passes[0][1]))
        self.assertTrue(all('tlimg2img' not in s['config']['prompt'] for _,parts in passes for s in parts))

    def test_native_metadata(self):
        p=core.portable_prompt(PROMPT,core.hires_passes(PROMPT),2)
        fields={'Steps':'21','CFG scale':'6.5','Size':'736x432','Seed':'123','Hires upscale':'1.5','Hires steps':'24','Hires prompt':'trees, lake'}
        info=sampler.master_info('last prompt\nSteps: 10, Sampler: Euler a, CFG scale: 4, Seed: 123, Size: 1328x776, Model hash: test, Version: neo',
             {'recipe':dict(prompt=p,negative='blur',cfg=6.5,tags='',fields=fields)})
        self.assertIn('<hr2fix:',info)
        self.assertIn('Steps: 21',info)
        self.assertIn('Size: 736x432',info)
        self.assertIn('Hires prompt: "trees, lake"',info)
        self.assertIn('Model hash: test',info)
        self.assertNotIn('Size: 1328x776',info)

    def test_hires_prompt_schedule(self):
        self.assertEqual(core.resolve_hires('[red:blue:1.5]',0,10,21),'red')
        self.assertEqual(core.resolve_hires('[red:blue:1.5]',6,10,21),'blue')
        self.assertEqual(core.resolve_hires('[cat|dog]',1,10,21),'dog')

    def test_sampler_vendor(self):
        # Prevent accidental divergence between native Forge and companion code.
        timeline=ROOT.parents[1]/'forge-timeline'/'scripts'/'rin_timeline.py'
        if timeline.exists():
            expected=timeline.read_text().split('class Sessions:',1)[0]
            self.assertEqual((ROOT/'multi_hires_sampler.py').read_text(),expected)

if __name__=='__main__':unittest.main()
