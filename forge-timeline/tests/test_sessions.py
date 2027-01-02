import runpy
import unittest
import threading
import time
import random
from pathlib import Path
from types import SimpleNamespace

api=runpy.run_path(str(Path(__file__).resolve().parents[1]/'scripts/rin_timeline.py'),run_name='__main__')
C=dict(prompt='glass',negative_prompt='',steps=30,width=864,height=488,cfg_scale=6,
       seed=42,sampler_name='Euler a',scheduler='Automatic')


class Tests(unittest.TestCase):
    def test_thumbnail_cache(self):
        import tempfile, io
        from PIL import Image
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            disk = api['TimelineOutputs'](root)
            uid='7'*32
            path=root/'txt2img'/('tl-'+uid+'.png')
            Image.new('RGB',(1024,512),'blue').save(path)
            disk.scan_folder('txt2img')
            jpg=disk.thumbnail(uid,False)
            with Image.open(io.BytesIO(jpg)) as image:
                self.assertEqual(image.size,(320,160))
                self.assertEqual(image.format,'JPEG')
            with patch.object(Image,'open',side_effect=AssertionError('unnecessary decode')):
                self.assertEqual(api['TimelineOutputs'](root).thumbnail(uid,False),jpg)
            Image.new('RGB',(320,512),'red').save(path)
            self.assertNotEqual(disk.thumbnail(uid,False),jpg)
            path.unlink()
            self.assertIsNone(disk.thumbnail(uid,False))

    def test_browser_index_reopens_outputs_and_favorites(self):
        import tempfile
        from unittest.mock import patch
        from PIL import Image, PngImagePlugin
        with tempfile.TemporaryDirectory() as tmp, patch.dict(api['copy_favorite'].__globals__, favorite_directory=lambda: Path(tmp)/'favorites'):
            root = Path(tmp)
            favorites = root/'favorites'
            favorites.mkdir()
            disk = api['TimelineOutputs'](root)
            sessions = api['Sessions'](outputs=disk)
            uid = 'a'*32
            info = PngImagePlugin.PngInfo()
            info.add_text('parameters', 'forest\nSteps: 20, Seed: 300')
            original = root/'txt2img'/('tl-'+uid+'.png')
            Image.new('RGB', (32,24)).save(original, pnginfo=info)
            data = original.read_bytes()
            (favorites/('tl-'+uid+'-2.png')).write_bytes(data)
            (favorites/'unrelated.png').write_bytes(data)
            (original.parent/('tl-'+uid+'-display.png')).write_bytes(data)
            (root/'img2img'/('tl-'+uid+'-latent.png')).write_bytes(data)
            (root/'img2img'/('tl-'+'b'*32+'.png')).write_bytes(b'corrupt')
            for folder in ('txt2img','img2img','saved'):
                request = dict(action='indexFolder', folder=folder)
                refs = sessions.command(request)['files']
                self.assertEqual(len(refs), 2 if folder == 'img2img' else 1)
                entries = sessions.command(dict(request, items=refs))['entries']
                self.assertEqual(len(entries), 1)
                self.assertEqual(entries[0]['width'], 32)
                self.assertEqual(entries[0]['decoded'], folder=='img2img')
                self.assertIn('Seed: 300', entries[0]['metadata'])
            with self.assertRaises(ValueError):
                sessions.command(dict(request, folder='../'))
            with self.assertRaises(ValueError):
                sessions.command(dict(request, items=refs*25))
            original.unlink()
            reboot = api['TimelineOutputs'](root)
            self.assertEqual(reboot.lookup(uid), (data, 'png'))
            self.assertEqual(len(reboot.available([uid])), 2)


    def test_favorites_save_original_bytes_and_unique_names_while_sampling(self):
        import tempfile, io
        from unittest.mock import patch
        from PIL import Image, PngImagePlugin
        info=PngImagePlugin.PngInfo()
        info.add_text('parameters','forest\nSteps: 21, Seed: 123')
        out=io.BytesIO()
        Image.new('RGB',(16,16),'red').save(out,'PNG',pnginfo=info)
        original=out.getvalue()
        uid='a'*32
        sess=api['Sessions']()
        sess.records[uid]=dict(image=original,format='png',display_png=b'preview',
                               decoded_image=b'original-webp',decoded_format='webp',
                               decoded_display_png=b'display')
        sess.job=dict(state='running')
        command=dict(action='saveFavorite',id=uid)
        with tempfile.TemporaryDirectory() as tmp,patch.dict(api['copy_favorite'].__globals__,favorite_directory=lambda:Path(tmp)/'Favorites'):
            folder=Path(tmp)/'Favorites'
            result=sess.command(command)
            name='tl-'+uid+'.png'
            self.assertEqual(result['filename'],name)
            self.assertEqual((folder/name).read_bytes(),original)
            self.assertTrue(sess.command(command)['already_saved'])
            self.assertEqual(len(list(folder.iterdir())),1)
            (folder/name).write_bytes(b'other image')
            collision=sess.command(command)
            self.assertEqual(collision['filename'],'tl-'+uid+'-2.png')
            self.assertEqual((folder/name).read_bytes(),b'other image')
            # Image-only retained records and decoded variants remain saveable.
            sess.images[uid]=sess.records.pop(uid)
            latent=sess.command(dict(command,decoded=True))
            self.assertEqual(latent['filename'],'tl-'+uid+'-latent.webp')
            self.assertEqual((folder/latent['filename']).read_bytes(),b'original-webp')
            for invalid in ('../escape','b'*32):
                with self.assertRaises(ValueError):sess.command(dict(command,id=invalid))
            with self.assertRaises(ValueError):sess.command(dict(command,decoded='yes'))

    def test_persistent_img_input(self):
        import base64, hashlib, io, tempfile
        from unittest.mock import patch
        from PIL import Image
        buf=io.BytesIO()
        Image.new('RGB',(500,300),'red').save(buf,'PNG')
        data=buf.getvalue()
        key=hashlib.sha256(data).hexdigest()
        encoded=base64.b64encode(data).decode()
        with tempfile.TemporaryDirectory() as tmp,patch.dict(api['img_input'].__globals__,IMG_DIR=Path(tmp)):
            save=api['img_input_metadata']
            ref=save(dict(image=encoded,resize='fit'),None)
            self.assertEqual(ref,dict(key=key,resize='fit'))
            info=api['input_infotext']('orchid\nSteps: 21, Denoising strength: 0.5',ref)
            self.assertIn('Timeline Img2img: '+key+', Timeline Resize: fit',info)
            pixels=api['input_pixel_key'](data)
            tag=f'<tlimg2img:{key}:{pixels}:0.5:fit:pixels>'
            portable=api['input_infotext']('orchid\nNegative prompt: blur\nSteps: 21, Denoising strength: 0.5',ref,tag)
            self.assertIn('orchid '+tag+'\nNegative prompt:',portable)
            self.assertEqual(api['input_infotext']('orchid '+tag+'\nSteps: 21',ref,tag).count(tag),1)
            # Re-encoding source files into the same pixels gives the same identity.
            other=io.BytesIO()
            Image.new('RGB',(500,300),'red').save(other,'BMP')
            self.assertEqual(api['input_pixel_key'](other.getvalue()),pixels)

            exif=Image.Exif()
            exif[0x010e]=info
            output=io.BytesIO()
            Image.new('RGB',(16,16)).save(output,'WEBP',exif=exif)
            result=api['image_metadata'](output.getvalue(),lambda im:(im.getexif()[0x010e],{}))
            self.assertEqual(result['metadata'],info)
            self.assertEqual(save(dict(image=encoded,resize='fit'),None),ref)
            self.assertEqual(len(list(Path(tmp).iterdir())),1)
            self.assertEqual(save({},dict(img_input=ref)),ref)
            self.assertEqual(save(dict(source=dict(img_input=ref)),None),ref)
            self.assertIsNone(save({},None))
            preview=api['Sessions']().command(dict(action='imgInput',key=key))
            self.assertEqual(preview['width'],500)
            self.assertEqual(Image.open(io.BytesIO(base64.b64decode(preview['preview']))).width,256)
            route=api['route_options'](dict(route=dict(points=[0,1],imageKey=key)),C,None)
            self.assertEqual(route['image'],encoded)
            for bad in ('../file','0'*64):
                with self.assertRaises(ValueError):api['img_input'](bad)
            (Path(tmp)/(key+'.img')).write_bytes(b'corrupt')
            with self.assertRaisesRegex(ValueError,'hash check'):api['img_input'](key)

    def test_image_metadata(self):
        import io
        from PIL import Image, PngImagePlugin
        info='[tree:0.2] <reset:0.4:0.2> <lora:test:0>\nNegative prompt: fog\nSteps: 21, Seed: 123'
        img=Image.new('RGB',(16,16))
        reader=lambda im:(im.info.get('parameters'),{})
        png=PngImagePlugin.PngInfo()
        png.add_text('parameters',info)
        buf=io.BytesIO()
        img.save(buf,format='PNG',pnginfo=png)
        self.assertEqual(api['image_metadata'](buf.getvalue(),reader)['metadata'],info)
        # Exercise the EXIF bytes that Neo's reader receives for WebP/JPEG.
        exif=img.getexif()
        exif[34665]={37510:b'UNICODE\0'+info.encode('utf-16-be')}
        for fmt in ('WEBP','JPEG'):
            buf=io.BytesIO()
            img.save(buf,format=fmt,exif=exif)
            def read_exif(im):
                return im.getexif().get_ifd(34665)[37510][8:].decode('utf-16-be'),{}
            self.assertEqual(api['image_metadata'](buf.getvalue(),read_exif)['metadata'],info)
        buf=io.BytesIO()
        img.save(buf,format='PNG')
        with self.assertRaisesRegex(ValueError,'No Forge'):
            api['image_metadata'](buf.getvalue(),reader)
        with self.assertRaisesRegex(ValueError,'Could not read'):
            api['image_metadata'](b'bad',reader)

    def test_upscaler_choices(self):
        shared=SimpleNamespace()
        self.assertEqual(api['latent_upscale_options'](shared,'Latent (nearest-exact)'),dict(mode='nearest-exact',antialias=False))
        self.assertEqual(api['latent_upscale_options'](shared,'Latent (bicubic antialiased)'),dict(mode='bicubic',antialias=True))
        shared.latent_upscale_modes={'Latent':dict(mode='nearest')}
        self.assertEqual(api['latent_upscale_options'](shared,'Latent'),dict(mode='nearest'))
        with self.assertRaises(ValueError):
            api['latent_upscale_options'](shared,'Latent (unknown)')
        self.assertIn('Latent',api['Sessions']().status()['upscalers'])

    def test_native_recipe(self):
        prompt='[lake:0.3] <lora:off:0> <hypernet:foo:0.2>'
        self.assertEqual(api['config'](dict(C,prompt=prompt))['prompt'],prompt)
        recipe=dict(prompt=prompt,negative='[fog::0.5]',cfg=6.5,tags='<reset:0.4:0.2>')
        info=api['master_info']('lake\nSteps: 21, CFG scale: 6.0, Seed: 42, Version: neo',
                                dict(recipe=recipe,total=25))
        self.assertEqual(info,prompt+'\nNegative prompt: [fog::0.5]\nSteps: 21, CFG scale: 6.5, Seed: 42, Sigma reset steps: 25, Sigma reset tags: "<reset:0.4:0.2>", Version: neo')

    def test_native_controlnet_recipe(self):
        import json
        base = 'Module: shuffle, Model: line, Weight: 0.7, Resize Mode: Crop and Resize, Guidance Start: 0, Guidance End: 0.8, Pixel Perfect: False, Control Mode: Balanced, Hr Option: Low res only'
        hires = base.replace('Weight: 0.7','Weight: 0.9').replace('Low res only','High res only')
        fields={'Steps':'21','ControlNet 0':base,'ControlNet 1':hires,'CN Seed Tools 0 Vary':'True',
                'CN Seed Tools 0 Base':'99','Timeline ControlNet':'%5B%5D'}
        recipe=dict(prompt='tree',negative='',cfg=6.5,tags='',fields=fields)
        c=api['config'](dict(C,steps=21))
        self.assertEqual(api['route_options']({'route':dict(points=[0,1],recipe=recipe)},c,None)['recipe'],recipe)
        with self.assertRaises(ValueError):
            api['route_options']({'route':dict(points=[0,1],recipe={**recipe,'fields':{'ControlNet arbitrary':'bad'}})},c,None)
        # Stale per-segment native fields must be replaced, not duplicated.
        segment='tree\nSteps: 21, Model: example, ControlNet 0: '+json.dumps(hires)+', CN Seed Tools 0 Base: 123, CN Seed Tools 0 Vary: False, ControlNet Timeline: old, Version: neo'
        result=api['master_info'](segment,dict(recipe=recipe,total=21))
        self.assertEqual(result.count('ControlNet 0:'),1)
        self.assertEqual(result.count('ControlNet 1:'),1)
        self.assertIn('ControlNet 0: '+json.dumps(base),result)
        self.assertIn('ControlNet 1: '+json.dumps(hires),result)
        self.assertIn('CN Seed Tools 0 Base: 99',result)
        self.assertNotIn('Base: 123',result)
        self.assertNotIn('ControlNet Timeline: old',result)
        self.assertIn('Timeline ControlNet: %5B%5D',result)
        self.assertIn('Model: example',result)
        self.assertIn('Version: neo',result)
        # Disabled controls do not leak from original native parameters.
        disabled=api['master_info'](segment,dict(recipe={**recipe,'fields':{'Steps':'21'}},total=21))
        self.assertNotIn('ControlNet 0:',disabled)
        self.assertNotIn('CN Seed Tools',disabled)

    def test_neo_stream_and_reset(self):
        image=SimpleNamespace(generators=[random.Random(42)])
        gen=api['ForgeStream'](image)
        image.generators[0].random()
        saved=gen.get_state()
        expected=image.generators[0].random()
        for _ in range(2):
            gen.set_state(saved)
            self.assertEqual(image.generators[0].random(),expected)
        self.assertEqual(api['budget']('matched',1,2,.25,.5),(.5,0.))
        self.assertAlmostEqual(api['budget']('matched',1,2,.5,.3)[1],.4)

    def test_extended_conditioning(self):
        from collections import namedtuple
        entry=namedtuple('Entry','end_at_step')
        seq=[entry(5),entry(21)]
        args=dict(cond=SimpleNamespace(batch=[[SimpleNamespace(schedules=seq)]]),uncond=[seq])
        out=api['extend_conditions'](args,25)
        self.assertEqual(out['cond'].batch[0][0].schedules,[entry(5),entry(25)])
        self.assertEqual(out['uncond'][0][-1],entry(25))
        self.assertEqual(seq[-1],entry(21))

    def test_split(self):
        for ancestral in (False,True):
            seen=[]
            def run(parent=None, stop=30, gain=.96):
                rng=random.Random(7)
                start,x=0,1.
                if parent:
                    start,x,state=parent
                    rng.setstate(state)
                def native(model,x,sigmas,callback,**kw):
                    den=x*gain
                    callback(dict(i=0,denoised=den))
                    model.step+=1
                    return den+.01+(kw['noise_sampler']() if ancestral else 0)
                m=SimpleNamespace()
                end,x,_=api['walk'](native,m,x,list(range(31)),start,stop,{},lambda d:seen.append(d['i']),
                                    rng.random if ancestral else None,threading.Event(),lambda i:None)
                self.assertEqual(m.step,stop)
                return end,x,rng.getstate()
            baseline=run()
            seen.clear()
            half=run(stop=15)
            self.assertEqual(run(half),baseline)
            self.assertEqual(seen,list(range(30)))
            self.assertNotEqual(run(half,gain=.5),baseline)
            self.assertEqual(run(half),baseline)

    def test_saved_images_restart_retention_and_variants(self):
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            disk = api['TimelineOutputs'](root)
            owner, other = 'workspace1', 'workspace2'
            temp, base, hires, second = [c*32 for c in 'abcd']
            rec = dict(image=b'preview', format='webp', sigma=1,
                       decoded_image=b'actual latent', decoded_format='webp')
            disk.save(temp, rec, owner)
            disk.save(temp, rec, owner, decoded=True)
            disk.save(second, rec, other)
            disk.save(base, dict(rec, sigma=0, image=b'base'), owner)
            disk.save(hires, dict(rec, sigma=0, img_input={'key':'original'},
                                  image=b'hires', format='jxl', display_png=b'fallback'), owner)
            self.assertEqual((root/'txt2img'/('tl-'+base+'.webp')).read_bytes(), b'base')
            self.assertEqual((root/'img2img'/('tl-'+hires+'.jxl')).read_bytes(), b'hires')
            self.assertEqual(len(list((root/'img2img').iterdir())),1)
            restarted = api['Sessions'](outputs=api['TimelineOutputs'](root))
            self.assertEqual(restarted.status()['records'], [])
            saved = restarted.command(dict(action='savedImages',ids=[temp,base,hires]))
            self.assertEqual(len(saved['images']),4)
            disk = restarted.outputs
            self.assertEqual(disk.lookup(hires,display=True),(b'fallback','png'))
            self.assertEqual(disk.lookup(temp),(b'preview','webp'))
            restarted.command(dict(action='retain',workspace=owner,ids=[temp]))
            self.assertEqual(disk.lookup(temp)[0],b'preview')
            restarted.command(dict(action='retain',workspace=owner,ids=[]))
            self.assertFalse(list((root/'checkpoints'/owner).iterdir()))
            self.assertIsNone(disk.lookup(temp)[0])
            self.assertEqual(disk.lookup(second)[0],b'preview')
            self.assertEqual(disk.lookup(temp,decoded=True)[0],b'actual latent')
            self.assertEqual(disk.lookup(hires)[0],b'hires')
            self.assertEqual(disk.lookup(base)[0],b'base')

    def test_generated_output_and_explicit_decode_written_once(self):
        import tempfile
        def runner(c,parent,stop,pause,progress):
            return dict(step=stop,sigma=0 if stop==c['steps'] else 1,
                        image=b'original metadata', format='webp')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            s=api['Sessions'](runner,lambda r:(b'decoded','png',None),
                              outputs=api['TimelineOutputs'](root))
            s.command(dict(action='retain',workspace='workspace1',ids=[]))
            def wait(key):
                for _ in range(200):
                    if s.status()[key]['state']!='running':
                        self.assertNotEqual(s.status()[key]['state'],'error')
                        return
                    time.sleep(.01)
                self.fail('timeout')
            partial=s.command(dict(action='run',config=C,workspace='workspace1',stop=4))['id']
            wait('job')
            self.assertFalse(list((root/'txt2img').iterdir()))
            s.command(dict(action='decode',id=partial))
            wait('decode_job')
            s.command(dict(action='decode',id=partial))
            final=s.command(dict(action='run',config=C,parent=partial,workspace='workspace1'))['id']
            wait('job')
            self.assertTrue(s.command(dict(action='decode',id=final))['reuse_original'])
            self.assertIsNone(s.outputs.lookup(final,True)[0])
            self.assertEqual(s.outputs.lookup(final),(b'original metadata','webp'))
            self.assertEqual(s.outputs.lookup(partial,True),(b'decoded','png'))
            self.assertEqual(len(list((root/'txt2img').iterdir())),2)
            s.command(dict(action='delete',id=partial))
            self.assertIsNone(s.outputs.lookup(partial)[0])
            self.assertEqual(s.outputs.lookup(partial,True)[0],b'decoded')

    def test_hires_worker_writes_exactly_one_file_per_pass(self):
        import tempfile
        from workflow import Workflow
        def runner(c,parent,stop,pause,progress,route):
            data = b'hires' if route.get('source') else b'base'
            return dict(step=stop,sigma=0,image=data,format='webp')
        def segment(steps,width,height,start):
            return dict(type='segment',local=0,hires=bool(start),
                        config=dict(C,steps=steps,width=width,height=height,seed=3744956773,cfg_scale=5),
                        route=dict(points=list(range(steps+1)),strength=.25 if start else 1,
                                   upscaler='4xUltrasharp_4xUltrasharpV10'), **{'global':start})
        for legacy in (False,True):
            with self.subTest(legacy=legacy), tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp)
                session=api['Sessions'](runner,outputs=api['TimelineOutputs'](root))
                worker=Workflow(lambda d=None:session.command(d) if d else session.status())
                ops=[segment(32,856,576,0),dict(type='event',hires=True,pin=True),
                     segment(24,1288,864,32)]
                if legacy:
                    ops.append(dict(type='event',render=True,pin=True,preview=True))
                worker.command(dict(action='start',id='test-hires-pass',
                                    base=dict(activeStep=0,config={},workspace='workspace1'),ops=ops))
                for _ in range(300):
                    if worker.current['status'] not in ('running','queued'):
                        break
                    time.sleep(.01)
                self.assertEqual(worker.current['status'],'complete',worker.current['error'])
                self.assertCountEqual([p.read_bytes() for p in (root/'txt2img').iterdir()],
                                      [b'base',b'hires'])
                self.assertEqual(session.decode_job['state'],'idle')

    def test_session(self):
        gate=threading.Event()
        def fake(c,p,stop,pause,progress):
            gate.wait(2)
            return dict(step=1 if pause.is_set() else stop,x=object(),rng=object(),png=b'x')
        s=api['Sessions'](fake)
        def run(**kw):
            return s.command(dict(dict(action='run',config=C),**kw))['id']
        def wait():
            for _ in range(200):
                if s.status()['job']['state'] not in ('running','pausing'):return
                time.sleep(.01)
            self.fail('timeout')
        first=run()
        with self.assertRaises(ValueError):run()
        s.command(dict(action='pause',id=first))
        gate.set()
        wait()
        self.assertEqual(s.records[first]['step'],1)
        with self.assertRaises(ValueError):run(parent=first,config=dict(C,seed=2))
        for name in ('red','green'):
            child=run(parent=first,config=dict(C,prompt=name))
            wait()
            self.assertEqual(s.records[child]['history'][0]['config']['prompt'],'glass')
            self.assertEqual(s.records[child]['config']['prompt'],name)
        s.command(dict(action='delete',id=first))
        self.assertEqual(len(s.records),2)
        self.assertNotIn('x',s.status()['records'][0])

    def test_decode(self):
        gate=threading.Event()
        calls=[]
        def decoder(r):
            calls.append(r['x'])
            gate.wait(2)
            return b'decoded'
        s=api['Sessions'](decoder=decoder)
        latent,rng=object(),object()
        record=dict(x=latent,rng=rng,png=b'preview',step=7,sigma=3)
        s.records['sample']=record
        original_job=s.job.copy()
        self.assertEqual(s.command(dict(action='decode',id='sample'))['state'],'running')
        with self.assertRaises(ValueError):
            s.command(dict(action='delete',id='sample'))
        gate.set()
        for _ in range(200):
            if s.status()['decode_job']['state']!='running':break
            time.sleep(.01)
        self.assertEqual(s.status()['decode_job']['state'],'complete')
        self.assertEqual(s.job,original_job)
        self.assertEqual((record['x'],record['rng'],record['step'],record['png']),(latent,rng,7,b'preview'))
        self.assertEqual(record['decoded_image'],b'decoded')
        self.assertNotIn('decoded_image',s.status()['records'][0])
        self.assertEqual(s.command(dict(action='decode',id='sample'))['state'],'complete')
        self.assertEqual(calls,[latent])

    def test_native_image_encoding(self):
        import io
        from PIL import Image
        image=Image.new('RGB',(12,8),'red')
        calls=[]
        opts=SimpleNamespace(samples_format='webp',jpeg_quality=72,webp_lossless=True,enable_pnginfo=False)
        def saver(img,info,path,extension,existing_pnginfo):
            calls.append((extension,info,existing_pnginfo))
            img.save(path,quality=opts.jpeg_quality,lossless=opts.webp_lossless)
        for ext,expected in [('png','PNG'),('jpg','JPEG'),('webp','WEBP')]:
            opts.samples_format=ext
            data,fmt,fallback=api['encode_image'](image,'test prompt',{'step':7},opts,saver)
            self.assertEqual(fmt,ext)
            self.assertEqual(Image.open(io.BytesIO(data)).format,expected)
            self.assertIsNone(fallback)
            self.assertEqual(calls[-1][0],'.'+ext)
            self.assertIn('Timeline',calls[-1][2])
            self.assertEqual(api['image_response_data'](dict(image=data,format=fmt)),(data,fmt))
        self.assertEqual(api['image_response_data'](dict(decoded_image=b'raw',decoded_format='heif',decoded_display_png=b'png'),True,True),(b'png','png'))

    def test_webp_metadata_preserved_in_preview_and_decode(self):
        import io
        from PIL import Image
        image=Image.new('RGB',(12,8),(200,100,50))
        exif=Image.Exif()
        exif[0x010e]='generation metadata'
        for lossless in (True,False):
            buf=io.BytesIO()
            image.save(buf,format='WEBP',lossless=lossless,exif=exif,xmp=b'<xmp>test</xmp>')
            original=buf.getvalue()
            record=dict(image=original,format='webp',decoded_image=original,decoded_format='webp')
            for decoded in (False,True):
                for display in (False,True):
                    data,fmt=api['image_response_data'](record,decoded,display)
                    self.assertEqual(fmt,'webp')
                    self.assertEqual(data,original)
                    with Image.open(io.BytesIO(data)) as result:
                        self.assertEqual(result.getexif()[0x010e],'generation metadata')
                        self.assertIn('xmp',result.info)

    def test_rewind_and_resume(self):
        route=api['route_options']
        parent=dict(step=14,position=14,strength=1)
        with self.assertRaises(ValueError):
            route(dict(route=dict(points=[7,8])),C,parent)
        data=dict(points=[7,10.5,14],reset=True,seed=0)
        self.assertEqual(route(dict(route=data),C,parent)['seed'],0)
        parent.update(step=15,position=10.5)
        self.assertEqual(route(dict(route=dict(points=[10.5,14])),C,parent)['points'],[10.5,14])
        for invalid in ([14,12],[14,14],[14,31],[14,float('nan')]):
            with self.assertRaises(ValueError):
                route(dict(route=dict(points=invalid,reset=True)),C,parent)
        self.assertEqual(api['config'](dict(C,prompt=''))['prompt'],' ')

    def test_scheduled_seed(self):
        class Generator(random.Random):
            set_state=random.Random.setstate
            manual_seed=random.Random.seed
        rng=Generator(23)
        parent=dict(rng=rng.getstate(),noise_seed=23)
        restore=api['restore_noise']
        self.assertEqual(restore(rng,parent,dict(reseed=0)),0)
        self.assertEqual(rng.random(),Generator(0).random())
        child=dict(rng=rng.getstate(),noise_seed=0)
        expected=rng.random()
        self.assertEqual(restore(rng,child,{}),0)
        self.assertEqual(rng.random(),expected)
        for value in (-1,False,3.5,4294967296):
            with self.assertRaises(ValueError):
                api['route_options'](dict(route=dict(points=[0,1],reseed=value)),C,None)

    def test_validation(self):
        for changes in [dict(steps=0),dict(cfg_scale=float('nan')),dict(width=257),dict(prompt='<reset:1:2>')]:
            with self.assertRaises(ValueError):api['config'](dict(C,**changes))


if __name__=='__main__':
    unittest.main()
