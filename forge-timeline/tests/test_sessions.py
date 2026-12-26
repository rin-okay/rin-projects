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

    def test_photo_compatible_webp(self):
        import io
        from PIL import Image
        image=Image.new('RGB',(12,8),(200,100,50))
        exif=Image.Exif()
        exif[0x010e]='generation metadata'
        strip=api['photo_compatible_webp']
        def chunks(data):
            result={}
            pos=12
            while pos<len(data):
                size=int.from_bytes(data[pos+4:pos+8],'little')
                result[data[pos:pos+4]]=data[pos+8:pos+8+size]
                pos+=8+size+(size&1)
            return result
        for lossless in (True,False):
            buf=io.BytesIO()
            image.save(buf,format='WEBP',lossless=lossless,exif=exif,xmp=b'<xmp>test</xmp>')
            original=buf.getvalue()
            clean=strip(original)
            self.assertEqual(chunks(original)[b'VP8L' if lossless else b'VP8 '],chunks(clean)[b'VP8L' if lossless else b'VP8 '])
            self.assertNotIn(b'EXIF',chunks(clean))
            self.assertNotIn(b'XMP ',chunks(clean))
            with Image.open(io.BytesIO(clean)) as result, Image.open(io.BytesIO(original)) as source:
                self.assertEqual(result.format,'WEBP')
                self.assertEqual(result.tobytes(),source.tobytes())
                self.assertNotIn('exif',result.info)
            self.assertEqual(strip(clean),clean)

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
