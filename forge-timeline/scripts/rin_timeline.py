"""Forge Neo timeline bridge. Only companion requests get a custom sampler."""
import base64
import math
import re
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import threading
import tempfile
import traceback
from contextlib import closing
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PREFIX = '/rin-timeline/v1'
LIMIT = 96

IMAGE_TYPES = {'png':'image/png','jpg':'image/jpeg','jpeg':'image/jpeg','webp':'image/webp',
               'avif':'image/avif','jxl':'image/jxl','heif':'image/heif'}
DISPLAY_FALLBACK = {'jxl','heif'}


def lossless_png(image):
    buf = io.BytesIO()
    image.save(buf, format='PNG')
    return buf.getvalue()


def photo_compatible_webp(data):
    """Remove export EXIF/XMP without re-encoding the compressed WebP pixels.

    Gradio's gallery cache normally has no Forge-added generation EXIF.
    Keep all image/alpha/ICC chunks and the original quality/lossless coding.
    """
    if len(data)<12 or data[:4]!=b'RIFF' or data[8:12]!=b'WEBP':
        raise ValueError('Photos WebP requires a WebP image')
    if int.from_bytes(data[4:8],'little')+8!=len(data):
        raise ValueError('Invalid WebP RIFF size')
    chunks=[]
    changed=False
    pos=12
    while pos<len(data):
        if pos+8>len(data):
            raise ValueError('Invalid WebP chunk')
        kind=data[pos:pos+4]
        size=int.from_bytes(data[pos+4:pos+8],'little')
        end=pos+8+size+(size&1)
        if end>len(data):
            raise ValueError('Truncated WebP chunk')
        chunk=data[pos:end]
        if kind in (b'EXIF',b'XMP '):
            changed=True
        elif kind==b'VP8X':
            if size!=10:
                raise ValueError('Invalid WebP VP8X header')
            # EXIF and XMP flags; retain alpha, ICC and animation.
            flags=chunk[8]&~0x0c
            changed|=flags!=chunk[8]
            chunks.append(chunk[:8]+bytes([flags])+chunk[9:])
        else:
            chunks.append(chunk)
        pos=end
    if not changed:
        return data
    # A simple WebP needs no extended header when metadata was its only feature.
    if len(chunks)==2 and chunks[0][:4]==b'VP8X' and chunks[0][8]==0 and chunks[1][:4] in (b'VP8 ',b'VP8L'):
        chunks=chunks[1:]
    body=b'WEBP'+b''.join(chunks)
    return b'RIFF'+len(body).to_bytes(4,'little')+body


def encode_image(image, infotext, timeline, opts, saver):
    """Use Forge's native saving routine without adding files to its gallery."""
    fmt = str(opts.samples_format).lower().lstrip('.')
    if fmt not in IMAGE_TYPES:
        raise ValueError('Unsupported Forge image format: '+fmt)
    # PNG carries the separate Timeline text entry. Other formats use EXIF where
    # Forge supports it, so append the extra information to the infotext.
    metadata = json.dumps(timeline)
    info = infotext or ''
    if fmt != 'png':
        info += '\nTimeline: '+metadata
    with tempfile.TemporaryDirectory(prefix='rin-timeline-') as tmp:
        path = Path(tmp)/('image.'+fmt)
        saver(image, info, str(path), extension='.'+fmt,
              existing_pnginfo={'Timeline':metadata})
        data = path.read_bytes()
    return data, fmt, lossless_png(image) if fmt in DISPLAY_FALLBACK else None


def image_response_data(record, decoded=False, display=False):
    prefix = 'decoded_' if decoded else ''
    if display and record.get(prefix+'display_png') is not None:
        return record[prefix+'display_png'], 'png'
    data = record.get(prefix+'image')
    if data is None:  # compatible with legacy PNG records and test fixtures
        data = record.get(prefix+'png')
    return data, record.get(prefix+'format','png') if data is not None else 'png'


def config(data):
    if not isinstance(data, dict):
        raise ValueError('Missing generation settings')
    c = {}
    for name, low, high in [('width', 64, 2048), ('height', 64, 2048),
                            ('seed', 0, 4294967295), ('steps', 1, 300)]:
        v = data.get(name)
        if type(v) != int or not low <= v <= high or (name in ('width','height') and v % 8):
            raise ValueError(f'Invalid {name} ({low}–{high}, dimensions in multiples of 8)')
        c[name] = v
    for k, values in [('sampler_name', ['Euler','Euler a']), ('scheduler',['Automatic','Karras','Exponential','Normal','Simple','SGM Uniform'])]:
        if data.get(k) not in values:
            raise ValueError('Unsupported '+k)
        c[k] = data[k]
    for k in ('prompt','negative_prompt'):
        v = data.get(k)
        if not isinstance(v,str) or len(v)>8000 or '<' in re.sub(r'<lora:[^<>\r\n]+>', '', v, flags=re.I):
            raise ValueError('Only LoRA tags are supported after scheduling (8000 characters maximum)')
        c[k] = v
    if not c['prompt'].strip():
        c['prompt']=' '
    cfg = data.get('cfg_scale')
    if type(cfg) not in (int,float) or not 0 <= cfg <= 30:
        raise ValueError('CFG must be between 0 and 30')
    c['cfg_scale'] = float(cfg)
    return c


def walk(native, model, x, sigmas, start, stop, extra_args, callback, noise, pause, progress):
    # Neo's callback precedes both the Euler update and the ancestral noise draw.
    model.step = start
    last = None
    for i in range(start, stop):
        def capture(d):
            nonlocal last
            last = d['denoised']
            callback(dict(d, i=i))
        kwargs = {} if noise is None else dict(noise_sampler=noise, eta=1., s_noise=1.)
        x = native(model, x, sigmas[i:i+2], extra_args=extra_args,
                   callback=capture, disable=True, **kwargs)
        progress(i+1)
        if pause.is_set():
            break
    return i+1, x, last


def route_options(d, c, parent):
    route = d.get('route')
    if route is None:
        return None
    if not isinstance(route,dict):
        raise ValueError('Invalid route')
    points = route.get('points')
    if not isinstance(points,list) or not 2 <= len(points) <= 301 or any(
            type(x) not in (int,float) or not -100000 <= x <= c['steps'] for x in points
            ) or any(b<=a for a,b in zip(points,points[1:])):
        raise ValueError('Invalid sigma positions')
    strength = route.get('strength',1)
    if type(strength) not in (int,float) or not .01<=strength<=1:
        raise ValueError('Invalid denoise strength')
    seed=route.get('seed',c['seed'])
    if type(seed)!=int or not 0<=seed<=4294967295:
        raise ValueError('Invalid injection seed')
    if parent and parent.get('strength',1)!=strength:
        raise ValueError('Denoise strength changed since checkpoint')
    if parent and points[0] != parent.get('position',parent['step']) and not route.get('reset'):
        raise ValueError('Schedule changed before the checkpoint. Reset the run first.')
    if 1-strength+strength*points[0]/c['steps'] < -.02:
        raise ValueError('Reset is outside the full sigma schedule')
    reseed=route.get('reseed')
    after=route.get('afterSeed')
    for value in (reseed,after):
        if value is not None and (type(value)!=int or not 0<=value<=4294967295):
            raise ValueError('Invalid scheduled noise seed')
    image=route.get('image')
    if image and (parent or not isinstance(image,str) or len(image)>12000000):
        raise ValueError('Invalid initial image')
    return dict(reseed=reseed,afterSeed=after,points=points,strength=strength,seed=seed,image=image,mode=route.get('mode','exact'),
                reset=bool(route.get('reset')),resize=route.get('resize','crop'),upscaler=route.get('upscaler',''))


def restore_noise(rng, parent, route):
    active=parent.get('noise_seed') if parent else None
    if parent:
        rng.set_state(parent['rng'])
    if route and route.get('reseed') is not None:
        active=route['reseed']
        rng.manual_seed(active)
    return active


def source_latent(route, c, sd, initial, processing, shared):
    from PIL import Image,ImageOps
    import numpy as np
    import torch
    import modules.devices as devices
    with Image.open(io.BytesIO((route['source'].get('source_png') or image_response_data(route['source'])[0]) if route.get('source') else base64.b64decode(route['image'],validate=True))) as src:
        if src.width*src.height>20000000:
            raise ValueError('Image exceeds 20 megapixels')
        image=ImageOps.exif_transpose(src).convert('RGB')
    size=(c['width'],c['height'])
    up=route['upscaler']
    if up and not up.lower().startswith('latent'):
        scaler=next((u for u in shared.sd_upscalers if u.name==up),None)
        if not scaler:
            raise ValueError('Missing Forge upscaler: '+up)
        image=scaler.scaler.upscale(image,size[0]/image.width,scaler.data_path)
    if not up.lower().startswith('latent'):
        resize={'fit':ImageOps.pad,'crop':ImageOps.fit}.get(route['resize'])
        image=resize(image,size,method=Image.Resampling.LANCZOS) if resize else image.resize(size,Image.Resampling.LANCZOS)
    x=torch.from_numpy(np.asarray(image,dtype=np.float32)/255).permute(2,0,1).unsqueeze(0).to(devices.device)
    latent=processing.images_tensor_to_samples(x,processing.approximation_indexes.get(shared.opts.sd_vae_encode_method),sd)
    if latent.shape[-2:]!=initial.shape[-2:]:
        latent=torch.nn.functional.interpolate(latent,size=initial.shape[-2:],mode='bilinear')
    return latent.to(initial)


def generate(c, parent, stop, pause, progress, route=None):
    import torch
    from modules import processing, shared, sd_samplers, images
    from modules.call_queue import queue_lock
    from modules.sd_models import apply_token_merging
    result = {}
    start = parent['step'] if parent else 0

    class Request(processing.StableDiffusionProcessingTxt2Img):
        def sample(self, conditioning, unconditional_conditioning, **unused):
            sd = self.sd_model
            if not sd.is_sdxl or sd.is_inpaint:
                raise ValueError('Select a standard SDXL checkpoint in Forge first')
            identity = (str(sd.sd_checkpoint_info.filename), str(self.sd_model_hash),
                        str(shared.opts.forge_additional_modules))
            if parent and parent['identity'] != identity:
                raise ValueError('Restore the same model and additional modules in Forge')
            self.sampler = sd_samplers.create_sampler(self.sampler_name, sd)
            if self.sampler.config.name != c['sampler_name']:
                raise ValueError('Forge substituted a different sampler')
            native = self.sampler.func
            initial = self.rng.next()
            sd.forge_objects = sd.forge_objects_after_applying_lora.shallow_copy()
            apply_token_merging(sd, self.get_token_merging_ratio())

            source=None
            base=route.get('source') if route else None
            if base and base['identity']!=identity:
                raise ValueError('Restore the base pass model before hires fix')
            if base and route['upscaler'].lower().startswith('latent'):
                source=torch.nn.functional.interpolate(base['x'].to(initial),size=initial.shape[-2:],mode='bilinear')
            elif base or (route and route['image']):
                source=source_latent(route,c,sd,initial,processing,shared)
            @torch.no_grad()
            def segment(model, x, sigmas, extra_args=None, callback=None, disable=None):
                schedule = sigmas.detach().cpu().clone()
                if len(schedule) != c['steps']+1:
                    raise ValueError('Unexpected sigma schedule length')
                rng = torch.Generator(device='cpu').manual_seed(c['seed'] ^ 0x52494E)
                if parent:
                    if not torch.equal(schedule, parent['schedule']) or x.shape != parent['x'].shape:
                        raise ValueError('Forge schedule or latent shape changed. Restore the original settings.')
                    x = parent['x'].to(device=x.device, copy=True)
                active_seed=restore_noise(rng,parent,route)
                def noise(a,b):
                    return torch.randn(x.shape, generator=rng, device='cpu').to(x)
                strength=route['strength'] if route else 1
                points=route['points'] if route else list(range(start,stop+1))
                def value(pos):
                    if pos>=c['steps']:return sigmas[-1]
                    idx=max(0,min(c['steps'],c['steps']*(1-strength)+pos*strength))
                    lo=int(idx)
                    if idx==lo:return sigmas[lo]
                    return sigmas[lo].lerp(sigmas[lo+1],idx-lo)
                path=torch.stack([value(pos) for pos in points])
                if source is not None:
                    x=source.to(x)+initial.to(x)*path[0]
                if parent and route and route['reset']:
                    a,b=parent['sigma'],float(path[0])
                    power=max(0,b*b-a*a)
                    if route['mode']=='matched' and c['sampler_name']=='Euler a' and points[0]>0:
                        prev=float(value(points[0]-1))
                        power=max(0,b*b*(1-b*b/max(prev*prev,1e-20))-parent.get('fresh',0)**2)
                    gen=torch.Generator(device='cpu').manual_seed(route['seed'])
                    if route['mode']=='shared':gen=rng
                    x=x+torch.randn(x.shape,generator=gen,device='cpu').to(x)*math.sqrt(power)
                if route and route.get('afterSeed') is not None:
                    active_seed=route['afterSeed']
                    rng.manual_seed(active_seed)
                shared.state.sampling_step=start
                def report(d):callback(dict(d,i=d['i']+start))
                def advance(i):progress(start+i)
                def step(m,*args,**kwargs):
                    m.step=start+step.count
                    step.count+=1
                    return native(m,*args,**kwargs)
                step.count=0
                count,latent,preview=walk(step,model,x,path,0,len(path)-1,extra_args,report,
                        noise if c['sampler_name']=='Euler a' else None,pause,advance)
                end=start+count
                a,b=float(path[count-1]),float(path[count])
                result.update(noise_seed=active_seed,strength=strength,position=points[count],grid=schedule.tolist(),
                              fresh=math.sqrt(max(0,b*b*(1-b*b/max(a*a,1e-20)))) if c['sampler_name']=='Euler a' else 0.)
                saved = latent.detach().cpu().contiguous().clone()
                result.update(step=end, x=saved, schedule=schedule, rng=rng.get_state().clone(),
                              identity=identity, model=str(self.sd_model_name), sigma=b,
                              digest=hashlib.sha256(saved.view(torch.uint8).numpy().tobytes()).hexdigest())
                return latent if b==0 else preview

            self.sampler.func = segment
            try:
                return self.sampler.sample(self, initial, conditioning, unconditional_conditioning,
                                           image_conditioning=self.txt2img_image_conditioning(initial))
            finally:
                self.sampler.func = native

    with queue_lock:
        shared.state.begin(job='Timeline')
        try:
            with closing(Request(sd_model=shared.sd_model, **c, batch_size=1, n_iter=1,
                                 do_not_save_samples=True, do_not_save_grid=True, enable_hr=False)) as p:
                p.is_api = True
                p.outpath_samples = shared.opts.outdir_txt2img_samples
                p.outpath_grids = shared.opts.outdir_txt2img_grids
                output = processing.process_images(p)
                if not result or not output.images or shared.state.interrupted:
                    raise RuntimeError('Forge interrupted sampling or returned no image')
                history = parent['history'][:] if parent else []
                history.append(dict(start=start,end=result['step'],config=c,noise_seed=result['noise_seed']))
                image = output.images[0]
                infotext = image.info.get('parameters') or (getattr(output,'infotexts',None) or [''])[0]
                data, fmt, fallback = encode_image(image,infotext,dict(model=result['model'],segments=history,digest=result['digest']),shared.opts,images.save_image_with_geninfo)
                result.update(image=data,format=fmt,infotext=infotext)
                if fallback is not None:
                    result['display_png'] = fallback
                # The pixel upscaler must see lossless base pixels, not a JPEG/WebP export.
                if result['sigma']==0 and fmt!='png':
                    result['source_png'] = fallback or lossless_png(image)
        finally:
            shared.state.end()
            shared.total_tqdm.clear()
    return result


def decode_current(record):
    """Full VAE decode of a copy of the saved sampler tensor."""
    import torch
    from PIL import Image
    from modules import shared, devices, images
    from modules.call_queue import queue_lock

    with queue_lock, torch.inference_mode():
        sd = shared.sd_model
        identity = (str(sd.sd_checkpoint_info.filename), str(sd.sd_model_hash),
                    str(shared.opts.forge_additional_modules))
        if identity != record['identity']:
            raise ValueError('Restore the original model and additional modules before decoding.')
        # The native sampler returns this same tensor representation for VAE decoding.
        latent = record['x'].detach().clone().to(devices.device)
        rgb = sd.decode_first_stage(latent).detach().cpu().float()
        rgb = rgb.reshape(-1, *rgb.shape[-3:])[0]
        if not torch.isfinite(rgb).all():
            raise ValueError('The VAE returned non-finite pixels.')
        pixels = ((rgb + 1) * 127.5).round().clamp(0,255).to(torch.uint8).permute(1,2,0).contiguous().numpy()
        return encode_image(Image.fromarray(pixels),record.get('infotext',''),
            dict(model=record['model'],segments=record['history'],digest=record['digest'],
                 step=record['step'],sigma=record['sigma'],image='decoded latent'),
            shared.opts,images.save_image_with_geninfo)


class Sessions:
    def __init__(self, runner=generate, decoder=decode_current):
        self.lock = threading.RLock()
        self.pause = threading.Event()
        self.records = {}
        self.sequence = 0
        self.job = dict(state='idle')
        self.runner = runner
        self.decoder = decoder
        self.decode_job = dict(state="idle")

    def status(self):
        with self.lock:
            return dict(protocol=2,seed_nodes=True,latent_decode=True,decode_job=self.decode_job.copy(),job=self.job.copy(), records=[
                {k:v for k,v in r.items() if k not in ('png','decoded_png','image','decoded_image','source_png','display_png','decoded_display_png','infotext','x','schedule','rng','identity','history')}
                for r in self.records.values()])

    def command(self, d):
        with self.lock:
            action = d.get('action')
            if action == 'pause':
                if self.job.get('id') != d.get('id') or self.job['state'] != 'running':
                    raise ValueError('This run has ended')
                self.pause.set()
                self.job['state']='pausing'
                return self.job.copy()
            if self.job['state'] in ('running','pausing'):
                raise ValueError('Another segment is running')
            if self.decode_job['state']=='running':
                if action=='decode' and d.get('id')==self.decode_job['id']:
                    return self.decode_job.copy()
                raise ValueError('A latent decode is running')
            if action=='decode':
                uid=d.get('id')
                record=self.records.get(uid)
                if not record:
                    raise ValueError('Checkpoint expired')
                if image_response_data(record,True)[0] is not None:
                    return dict(id=uid,state='complete',format=record.get('decoded_format','png'))
                self.decode_job=dict(id=uid,state='running')
                def decode_work():
                    try:
                        result=self.decoder(record)
                        with self.lock:
                            data,fmt,fallback=result if isinstance(result,tuple) else (result,'png',None)
                            record.update(decoded_image=data,decoded_format=fmt,decoded=True)
                            if fallback is not None:record['decoded_display_png']=fallback
                            self.decode_job.update(state='complete',format=fmt)
                    except Exception as exc:
                        with self.lock:
                            self.decode_job.update(state='error',error=str(exc) or type(exc).__name__)
                threading.Thread(target=decode_work,daemon=True).start()
                return self.decode_job.copy()

            if action == 'delete':
                if d.get('id') not in self.records:
                    raise ValueError('Unknown checkpoint')
                del self.records[d['id']]
                return {}
            if action != 'run' or len(self.records) >= LIMIT:
                raise ValueError('Delete a saved result first (96 maximum) or check the action')
            c = config(d.get('config'))
            pid = d.get('parent')
            parent = self.records.get(pid)
            if pid is not None and not parent:
                raise ValueError('Checkpoint expired')
            if parent and any(c[k]!=v for k,v in parent['config'].items()
                              if k not in ('prompt','negative_prompt','cfg_scale')):
                raise ValueError('Only prompts and CFG may change on resume')
            start = parent['step'] if parent else 0
            route=route_options(d,c,parent)
            if route and 'sourceId' in d['route']:
                source=self.records.get(d['route']['sourceId'])
                if parent or not source or source['sigma']!=0 or route['image']:
                    raise ValueError('Hires fix requires a completed base pass in Forge memory')
                route['source']=source
            stop=start+len(route['points'])-1 if route else d.get('stop',c['steps'])
            if type(stop)!=int or not start < stop <= (2500 if route else c['steps']):
                raise ValueError('Choose a future step or start a new image')
            uid = uuid4().hex
            self.pause.clear()
            self.job = dict(id=uid,state='running',parent=pid,step=start,stop=stop,config=c)
            def progress(i):
                with self.lock:
                    self.job['step']=i
            def work():
                try:
                    r = self.runner(c,parent,stop,self.pause,progress,*([route] if route else []))
                    with self.lock:
                        history = parent['history'][:] if parent else []
                        history.append(dict(start=start,end=r['step'],config=c))
                        self.sequence += 1
                        r.update(id=uid,parent=pid,config=c,history=history,number=self.sequence,
                                 source=parent['number'] if parent else None)
                        self.records[uid]=r
                        self.job.update(state='complete' if r.get('position',r['step'])==c['steps'] else 'paused',step=r['step'])
                except Exception as exc:
                    traceback.print_exc()
                    with self.lock:
                        self.job.update(state='error',error=str(exc) or type(exc).__name__)
            threading.Thread(target=work,daemon=True).start()
            return self.job.copy()


def mount(_, app):
    from fastapi import HTTPException, Request, Response
    key = Path.home()/'.rin-forge-timeline-key'
    if not key.exists():
        with os.fdopen(os.open(key,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w') as f:
            f.write(secrets.token_hex(32))
    token = key.read_text().strip()
    if len(token)!=64:
        raise RuntimeError('Invalid timeline key')
    sessions = Sessions()

    @app.api_route(PREFIX+'/{op}', methods=['GET','POST'])
    async def bridge(op: str, request: Request):
        if not secrets.compare_digest(request.headers.get('x-timeline-key',''),token):
            raise HTTPException(403,'Invalid bridge key')
        if request.method=='GET':
            if op=='state':
                return sessions.status()
            photos=op.endswith('-photos')
            display=op.endswith('-display')
            key=op.removesuffix('-display').removesuffix('-photos')
            decoded=key.endswith('-latent')
            key=key.removesuffix('-latent')
            data=None
            with sessions.lock:
                if key in sessions.records:
                    data,fmt=image_response_data(sessions.records[key],decoded,display)
            if data is not None:
                if photos:
                    from starlette.concurrency import run_in_threadpool
                    if fmt!='webp':
                        raise HTTPException(404,'Photos copy is only needed for WebP')
                    data=await run_in_threadpool(photo_compatible_webp,data)
                return Response(data,media_type=IMAGE_TYPES[fmt],headers={
                    'Content-Disposition':f'inline; filename="timeline-{key}'+('-latent' if decoded else '')+('-photos' if photos else '-display' if display else '')+'.'+fmt+'"'})
        if request.method=='POST' and op=='command':
            try:
                payload=await request.json()
                if isinstance(payload,dict):
                    return sessions.command(payload)
            except (ValueError,TypeError) as exc:
                raise HTTPException(400,str(exc))
        raise HTTPException(404,'Unknown operation')
    print('[Timeline] Bridge ready. Run companion.py in', ROOT)


if __name__ != '__main__':
    from modules import script_callbacks
    script_callbacks.on_app_started(mount)
