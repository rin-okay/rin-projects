"""Forge Neo timeline bridge. Only companion requests get a custom sampler."""
import base64
from copy import copy, deepcopy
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
import time
import traceback
from contextlib import closing, nullcontext, contextmanager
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


def image_metadata(data, reader=None):
    """Read the same generation parameters as Neo's image-info importer."""
    from PIL import Image
    if not data or len(data)>32*1024*1024:
        raise ValueError('Choose an image up to 32 MiB')
    if reader is None:
        from modules.images import read_info_from_image
        reader=read_info_from_image
    try:
        with Image.open(io.BytesIO(data)) as img:
            info,_=reader(img)
    except Exception as exc:
        raise ValueError('Could not read this image or its metadata') from exc
    if not isinstance(info,str) or not re.search(r'(?:^|\n)Steps:\s*\d+',info,re.I):
        raise ValueError('No Forge generation metadata found in this image. Use the original saved image.')
    if len(info)>512*1024:
        raise ValueError('Image generation metadata is too large')
    return dict(metadata=info)


def encode_image(image, infotext, timeline, opts, saver):
    """Use Forge's native saving routine without adding files to its gallery."""
    fmt = str(opts.samples_format).lower().lstrip('.')
    if fmt not in IMAGE_TYPES:
        raise ValueError('Unsupported Forge image format: '+fmt)
    # Keep the standard parameters line last for Forge's paste parser.
    metadata = json.dumps(timeline)
    info = infotext or ''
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



def favorite_directory():
    # The same setting used by Forge Neo's native gallery Save button.
    from modules import shared
    path = shared.opts.outdir_save
    if not isinstance(path, (str, os.PathLike)) or not str(path).strip():
        raise ValueError('Configure the manual Save directory in Forge Neo settings first.')
    return Path(path)


def copy_favorite(data, fmt, uid, decoded=False):
    """Save the original encoded image, not its browser/display conversion."""
    if not data or fmt not in IMAGE_TYPES:
        raise ValueError('The selected image is unavailable.')
    directory = favorite_directory()
    stem = 'tl-'+uid+('-latent' if decoded else '')
    try:
        directory.mkdir(parents=True, exist_ok=True)
        for number in range(1, 1001):
            name = stem+('' if number == 1 else '-'+str(number))+'.'+fmt
            target = directory/name
            try:
                out = target.open('xb')
            except FileExistsError:
                # A repeat tap is idempotent; never overwrite a different image.
                if not target.is_symlink() and target.is_file() and target.stat().st_size == len(data) and target.read_bytes() == data:
                    return dict(filename=name, format=fmt, already_saved=True)
                continue
            try:
                with out:
                    out.write(data)
            except BaseException:
                # The handle is closed before removing a partial file on Windows.
                target.unlink(missing_ok=True)
                raise
            return dict(filename=name, format=fmt, already_saved=False)
        raise ValueError('Could not allocate a unique Favorites filename.')
    except OSError as exc:
        raise ValueError('Could not save to Forge Neo Favorites: '+str(exc)) from exc


def schedule_settings(data):
    steps = data.get('steps')
    if type(steps) is not int or not 1 <= steps <= 300:
        raise ValueError('Invalid steps (1–300)')
    c = {'steps': steps}
    for k, values in [('sampler_name', ['Euler','Euler a','DPM++ 2M']), ('scheduler',['Automatic','Karras','Exponential','Normal','Simple','SGM Uniform'])]:
        if data.get(k) not in values:
            raise ValueError('Unsupported '+k)
        c[k] = data[k]
    return c


def config(data):
    if not isinstance(data, dict):
        raise ValueError('Missing generation settings')
    c = {}
    for name in ('width', 'height'):
        v = data.get(name)
        if type(v) != int or v < 64 or v % 8:
            raise ValueError(f'Invalid {name} (minimum 64, multiple of 8)')
        c[name] = v
    seed = data.get('seed')
    if type(seed) is not int or not 0 <= seed <= 4294967295:
        raise ValueError('Invalid seed (0–4294967295)')
    c['seed'] = seed
    c.update(schedule_settings(data))
    for k in ('prompt','negative_prompt'):
        v = data.get(k)
        if not isinstance(v,str) or len(v)>8000 or '<' in re.sub(r'<(?:lora|hypernet):[^<>\r\n]+>', '', v, flags=re.I):
            raise ValueError('Only LoRA and hypernet tags are supported after scheduling (8000 characters maximum)')
        c[k] = v
    if not c['prompt'].strip():
        c['prompt']=' '
    cfg = data.get('cfg_scale')
    if type(cfg) not in (int,float) or not 0 <= cfg <= 30:
        raise ValueError('CFG must be between 0 and 30')
    c['cfg_scale'] = float(cfg)
    return c


class Dpmpp2M:
    """Carry the previous clean prediction across Neo's single-step calls."""

    def __init__(self, native, parent, device):
        self.native = native
        self.previous = None
        if parent:
            saved = parent.get('dpmpp_history')
            if saved is None:
                raise ValueError('DPM++ 2M history is missing. Restart this pass.')
            self.previous = tuple(t.to(device=device) for t in saved)

    def snapshot(self):
        # Independent CPU storage lets several branches reuse the same checkpoint.
        return tuple(t.detach().cpu().contiguous().clone() for t in self.previous)

    def __call__(self, model, x, sigmas, *, extra_args, callback, disable):
        # Neo's first-order update on a pair is also the 2M update when fed
        # the two-step prediction. Keep the raw prediction for previews and
        # the next step. Never evaluate the denoiser twice.
        current, target = sigmas
        previous = self.previous

        def predict(latent, sigma, **kwargs):
            clean = model(latent, sigma, **kwargs)
            self.previous = (current, clean)
            if previous is None:
                return clean
            prior, old_clean = previous
            # Finish at sigma zero with the unmodified prediction. Avoid a
            # singular ratio on repeated sigma values in a discrete schedule.
            if not bool((target > 0) & (target < current) & (current < prior)):
                return clean
            log_current = current.log()
            ratio = (prior.log() - log_current) / (log_current - target.log())
            weight = 1 / (2 * ratio)
            return (1 + weight) * clean - weight * old_clean

        def report(data):
            callback(dict(data, denoised=self.previous[1]))

        return self.native(predict, x, sigmas, extra_args=extra_args,
                           callback=report, disable=disable)


def walk(native, model, x, sigmas, start, stop, extra_args, callback, noise, pause, progress, eta=1., s_noise=1.):
    # Neo reports the prediction before updating the latent and drawing any noise.
    model.step = start
    last = None
    for i in range(start, stop):
        def capture(d):
            nonlocal last
            last = d['denoised']
            callback(dict(d, i=i))
        kwargs = {} if noise is None else dict(noise_sampler=noise, eta=eta, s_noise=s_noise)
        x = native(model, x, sigmas[i:i+2], extra_args=extra_args,
                   callback=capture, disable=True, **kwargs)
        progress(i+1)
        if pause.is_set():
            break
    return i+1, x, last


def mix_args(extra_args, cfg, part):
    args = dict(extra_args or {}, cond_scale=cfg)
    mix = (part or {}).get('cfgMix')
    if mix is not None:
        a, b = mix['a'], mix['b']

        def residual(pred):
            # Neo subtracts this residual from x to form the clean prediction.
            x = pred['input']
            u = pred['uncond_denoised']
            c = pred['cond_denoised']
            return a * (x - u) - b * (c - u)

        args['model_options'] = dict(args.get('model_options') or {},
                                     disable_cfg1_optimization=True,
                                     sampler_cfg_function=residual)
    strength = (part or {}).get('predictionStrength')
    if strength is not None and strength != 1:
        def prediction_scale(pred):
            x = pred['input']
            # Scale the full guided clean prediction around the actual input.
            return x + strength * (pred['denoised'] - x)

        options = dict(args.get('model_options') or {})
        options['sampler_post_cfg_function'] = [*options.get('sampler_post_cfg_function', []), prediction_scale]
        args['model_options'] = options
    return args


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
    if 'imageKey' in route:
        if image or parent:raise ValueError('Unexpected additional img2img source')
        image=base64.b64encode(saved_img_bytes(route['imageKey'])).decode('ascii')
    if image and (parent or not isinstance(image,str) or len(image)>12000000):
        raise ValueError('Invalid initial image')
    total=route.get('total',c['steps'])
    if type(total)!=int or not 1<=total<=2500:
        raise ValueError('Invalid pass length')
    recipe=route.get('recipe')
    if recipe is not None and (not isinstance(recipe,dict) or
            any(not isinstance(recipe.get(k),str) or len(recipe[k])>16000 for k in ('prompt','negative','tags')) or
            type(recipe.get('cfg')) not in (float,int) or not 0<=recipe['cfg']<=30):
        raise ValueError('Invalid master prompt metadata')
    if recipe is not None and 'fields' in recipe and (not isinstance(recipe['fields'],dict) or
            any(not native_recipe_field(k) or not isinstance(v,str) or len(v)>(48000 if k in ('Timeline ControlNet','ControlNet Timeline') else 16000) for k,v in recipe['fields'].items())):
        raise ValueError('Invalid native recipe fields')
    strength_multiplier=route.get('predictionStrength')
    if strength_multiplier is not None and (type(strength_multiplier) not in (int,float) or not -10 <= strength_multiplier <= 10):
        raise ValueError('Invalid prediction strength')
    mix=route.get('cfgMix')
    if mix is not None and (not isinstance(mix,dict) or any(
            type(mix.get(k)) not in (int,float) or not -30 <= mix[k] <= 30 for k in ('a','b'))):
        raise ValueError('Invalid CFG mix weights')
    anchor=route.get('sigmaAnchor')
    if anchor is not None:
        if (not isinstance(anchor,dict) or type(anchor.get('at'))!=int
                or not 0<=anchor['at']<c['steps'] or anchor['at']>points[0]
                or type(anchor.get('value')) not in (int,float)
                or not 0<anchor['value']<=3.4028234663852886e38):
            raise ValueError('Invalid direct sigma target')
    upcoming=route.get('nextReset')
    if upcoming is not None and (not isinstance(upcoming,dict) or
            type(upcoming.get('target')) not in (int,float) or not -100000<=upcoming['target']<=c['steps']):
        raise ValueError('Invalid next reset')
    ranges=route.get('lumRanges',[])
    if not isinstance(ranges,list) or len(ranges)>32 or any(not isinstance(t,str) or len(t)>1024 or not re.fullmatch(r'<lumrange:[^<>]+>',t,re.I) for t in ranges):
        raise ValueError('Invalid luminance ranges')
    if ranges:
        try:
            from lumex_range import parse_range
        except ImportError as exc:
            raise ValueError('Update Forge Lum Experiment for luminance ranges') from exc
        for tag in ranges:
            try:
                spec=parse_range(tag[10:-1])
                if spec.end>total:raise ValueError('Luminance range exceeds executed pass')
            except (KeyError,ValueError) as exc:
                raise ValueError('Invalid luminance range: '+str(exc)) from exc
    return dict(predictionStrength=strength_multiplier,cfgMix=mix,control=route.get('control'),lumex=route.get('lumex'),lumRanges=ranges,panels=route.get('panels'),total=total,recipe=recipe,autoSeed=bool(route.get('autoSeed')),nextReset=upcoming,sigmaAnchor=anchor,reseed=reseed,afterSeed=after,points=points,strength=strength,seed=seed,image=image,mode=route.get('mode','exact'),
                reset=bool(route.get('reset')),resize=route.get('resize','crop'),upscaler=route.get('upscaler',''))


def continuations(raw, route, c, start):
    if not isinstance(raw,list) or len(raw)>2499:
        raise ValueError('Invalid continuation list')
    parts=[]
    for item in raw:
        start += len(route['points'])-1
        if not isinstance(item,dict) or not isinstance(item.get('route'),dict):
            raise ValueError('Invalid continuation')
        cfg=config(dict(c,cfg_scale=item.get('cfg')))['cfg_scale']
        parent=dict(step=start,position=route['points'][-1],strength=route['strength'])
        part=route_options(item,c,parent)
        if part['total']!=route['total'] or part.get('lumRanges')!=route.get('lumRanges') or 'sourceId' in item['route']:
            raise ValueError('Pass changed during grouped sampling')
        parts.append((part,cfg))
        route=part
    return parts


NATIVE_RECIPE_FIELDS=('Steps','CFG scale','Seed','Size','Sampler','Schedule type',
                      'Hires upscale','Hires steps','Hires CFG Scale','Denoising strength',
                      'Hires upscaler','Hires prompt','Hires negative prompt','Img2img denoising strength','ControlNet Timeline','Timeline ControlNet')
CONTROL_INFOTEXT_KEY=r'(?:ControlNet [0-9]{1,2}|CN Seed Tools [0-9]{1,2} (?:Vary|Base))'


def native_recipe_field(key):
    return isinstance(key,str) and (key in NATIVE_RECIPE_FIELDS or re.fullmatch(CONTROL_INFOTEXT_KEY,key) is not None)

def master_info(info,route):
    recipe=route and route.get('recipe')
    if not recipe:
        return info
    params=info.rsplit('\nSteps: ',1)[-1].removeprefix('Steps: ')
    params=re.sub(r'(?<=, CFG scale: )[^,]+',str(recipe['cfg']),params,count=1)
    if 'fields' in recipe:
        # Keep native model, VAE, LoRA and version fields; replace only
        # generation parameters owned by the canonical base/pass recipe.
        fields=recipe['fields']
        params=re.sub(r'^[^,]*',fields.get('Steps',params.split(',',1)[0]),params,count=1)
        owned=set(NATIVE_RECIPE_FIELDS)-{'Steps'}
        for key in owned:
            pattern=r',\s*'+re.escape(key)+r':\s*(?:"(?:[^"\\]|\\.)*"|[^,]*)'
            params=re.sub(pattern,'',params)
        # A Forge segment reports only its own ControlNet unit. Replace its
        # numbered native fields with the complete through-pass recipe, even
        # when the final hires segment itself had no ControlNet.
        params=re.sub(r',\s*'+CONTROL_INFOTEXT_KEY+r':\s*(?:"(?:[^"\\]|\\.)*"|[^,]*)','',params)
        ordered=[*NATIVE_RECIPE_FIELDS,*(key for key in fields if re.fullmatch(CONTROL_INFOTEXT_KEY,key))]
        for key in ordered:
            if key=='Steps' or key not in fields:continue
            value=fields[key]
            if key in ('Hires prompt','Hires negative prompt') or any(ch in value for ch in ',"\n\\'):
                value=json.dumps(value,ensure_ascii=False)
            params+=', '+key+': '+value
    if recipe['tags']:
        fields=', Sigma reset steps: '+str(recipe.get('total',route['total']))+', Sigma reset tags: '+json.dumps(recipe['tags'])
        left,sep,right=params.partition(', Version: ')
        params=left+fields+sep+right
    neg=recipe['negative']
    return recipe['prompt']+('\nNegative prompt: '+neg if neg else '')+'\nSteps: '+params


def extend_conditions(args,total):
    # Neo defaults to schedule entry zero past the final boundary.
    # Extend only the last entry, without touching cached conditioning.
    def extend(seq):
        if len(seq)>1 and seq[-1].end_at_step<total:
            return [*seq[:-1],seq[-1]._replace(end_at_step=total)]
        return seq
    result=dict(args)
    if hasattr(args.get('cond'),'batch'):
        cond=result['cond']=copy(args['cond'])
        cond.batch=[[copy(item) for item in group] for group in cond.batch]
        for group in cond.batch:
            for item in group:
                item.schedules=extend(item.schedules)
    if args.get('uncond') is not None:
        result['uncond']=[extend(seq) for seq in args['uncond']]
    return result


def ancestral(a,b,eta,multiplier):
    return min(b,eta*b*math.sqrt(max(0.,1-(b/a)**2)))*multiplier if a>b>0 else 0.


def budget(mode,at,dest,target,normal):
    restore=math.sqrt(max(0.,dest*dest-at*at))
    if mode=='exact' or not target:
        return 1.,restore
    if mode=='shared':
        target=restore
    cap=min(1.,target/normal) if normal>0 else 1.
    return cap,math.sqrt(max(0.,target**2-(normal*cap)**2))


class ForgeStream:
    """Track Neo's single-image generator, including NV's non-torch state."""
    def __init__(self,image_rng):
        self.image_rng=image_rng

    def get_state(self):
        gen=self.image_rng.generators[0]
        return gen.get_state().clone() if hasattr(gen,'get_state') else deepcopy(gen)

    def set_state(self,state):
        gen=self.image_rng.generators[0]
        if hasattr(gen,'set_state'):
            gen.set_state(state)
        else:
            self.image_rng.generators[0]=deepcopy(state)

    def manual_seed(self,seed):
        from modules.rng import create_generator
        self.image_rng.generators[0]=create_generator(seed)


def restore_noise(rng, parent, route):
    active=parent.get('noise_seed') if parent else None
    if parent and 'rng' in parent:
        rng.set_state(parent['rng'])
    if route and route.get('reseed') is not None:
        active=route['reseed']
        rng.manual_seed(active)
    return active


# Fallback matches the built-in Forge choices when the registry is unavailable.
LATENT_UPSCALE_MODES = {
    'Latent': dict(mode='bilinear', antialias=False),
    'Latent (antialiased)': dict(mode='bilinear', antialias=True),
    'Latent (bicubic)': dict(mode='bicubic', antialias=False),
    'Latent (bicubic antialiased)': dict(mode='bicubic', antialias=True),
    'Latent (nearest)': dict(mode='nearest', antialias=False),
    'Latent (nearest-exact)': dict(mode='nearest-exact', antialias=False),
}


def latent_modes(shared):
    modes = getattr(shared, 'latent_upscale_modes', None)
    return modes if isinstance(modes, dict) and modes else LATENT_UPSCALE_MODES


def latent_upscale_options(shared, name):
    options = latent_modes(shared).get(name)
    if options is None:
        raise ValueError('Missing Forge latent upscaler: ' + name)
    return dict(options)


def available_upscalers():
    try:
        from modules import shared
    except ImportError:
        return list(LATENT_UPSCALE_MODES)
    return list(dict.fromkeys([*latent_modes(shared),
        *(u.name for u in getattr(shared, 'sd_upscalers', []) or [])]))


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


CONTROL_DIR = Path.home()/'.rin-forge-timeline'/'controlnet'


def control_image(data):
    from PIL import Image, ImageOps
    if not isinstance(data,str) or len(data)>11000000:
        raise ValueError('Select a control image under 8 MB')
    try:
        raw=base64.b64decode(data,validate=True)
    except (ValueError,TypeError) as exc:
        raise ValueError('Invalid image upload encoding. Choose the image again.') from exc
    try:
        with Image.open(io.BytesIO(raw),formats=['PNG','JPEG','WEBP']) as image:
            if image.width*image.height>16777216:
                raise ValueError('Control image exceeds 16 megapixels')
            out=io.BytesIO()
            ImageOps.exif_transpose(image).convert('RGB').save(out,'PNG')
    except (OSError,Image.DecompressionBombError) as exc:
        raise ValueError('Choose a PNG, JPEG or WebP control image') from exc
    data=out.getvalue()
    return dict(key=store_input(CONTROL_DIR,data,'.png'))


IMG_DIR = Path.home()/'.rin-forge-timeline'/'img2img'


def store_input(folder,data,suffix):
    key=hashlib.sha256(data).hexdigest()
    tmp_path=None
    try:
        folder.mkdir(parents=True,exist_ok=True)
        target=folder/(key+suffix)
        if not target.is_file():
            with tempfile.NamedTemporaryFile(dir=folder,delete=False) as tmp:
                tmp_path=Path(tmp.name)
                tmp.write(data)
            os.replace(tmp_path,target)
    except OSError as exc:
        raise ValueError('Could not save input image on the Forge PC: '+str(exc)) from exc
    finally:
        if tmp_path:
            try:tmp_path.unlink(missing_ok=True)
            except OSError:pass
    return key


def saved_img_bytes(key):
    if not isinstance(key,str) or not re.fullmatch('[a-f0-9]{64}',key):
        raise ValueError('Invalid img2img input key')
    try:
        data=(IMG_DIR/(key+'.img')).read_bytes()
    except OSError as exc:
        raise ValueError('Saved img2img input is missing on this Forge PC.') from exc
    if hashlib.sha256(data).hexdigest()!=key:
        raise ValueError('Saved img2img input failed its hash check.')
    return data


def img_input(key):
    from PIL import Image
    data=saved_img_bytes(key)
    with Image.open(io.BytesIO(data)) as image:
        width,height=image.size
        image.thumbnail((256,256))
        preview=io.BytesIO()
        image.convert('RGB').save(preview,'JPEG',quality=85)
    result=dict(key=key,width=width,height=height,preview=base64.b64encode(preview.getvalue()).decode('ascii'))
    return result


def img_input_metadata(route,parent):
    # Completed base passes, resumed segments and subsequent hires passes
    # all inherit the initial source, never an intermediate render.
    route=route or {}
    if route.get('image'):
        key=store_input(IMG_DIR,base64.b64decode(route['image'],validate=True),'.img')
        resize=route.get('resize','crop')
        return dict(key=key,resize=resize if resize in ('fit','stretch','crop') else 'crop')
    return (parent or route.get('source') or {}).get('img_input')


IMG_SOURCE_TAG=re.compile(r'<tlimg2img:[^<>]*>',re.I)


def input_pixel_key(data):
    from PIL import Image, ImageOps
    with Image.open(io.BytesIO(data)) as src:
        if src.width*src.height>20000000:
            raise ValueError('Image exceeds 20 megapixels')
        image=ImageOps.exif_transpose(src).convert('RGB')
        return hashlib.sha256(f'{image.width}x{image.height}:'.encode()+image.tobytes()).hexdigest()


def input_infotext(info,ref,portable=None):
    if not ref:return info
    if portable:
        # The prompt tag survives native Forge's infotext paste, unlike unknown
        # custom parameter fields. Remove the old tag when exporting a replay.
        info=IMG_SOURCE_TAG.sub('',info)
        pos,sep,rest=info.partition('\nNegative prompt:')
        if not sep:pos,sep,rest=info.partition('\nSteps:')
        if sep:
            info=pos.rstrip()+' '+portable+sep+rest
    return info+', Timeline Img2img: '+ref['key']+', Timeline Resize: '+ref['resize']



def control_preview(key):
    from PIL import Image
    if not isinstance(key,str) or not re.fullmatch('[a-f0-9]{64}',key):
        raise ValueError('Invalid reference key')
    path=CONTROL_DIR/(key+'.png')
    if not path.is_file():raise ValueError('Reference missing. Reattach the original image.')
    with Image.open(path) as image:
        image.thumbnail((512,512))
        out=io.BytesIO()
        image.save(out,'JPEG',quality=85)
    return dict(preview=base64.b64encode(out.getvalue()).decode('ascii'))


def control_script():
    from modules import scripts
    return next((s for s in getattr(scripts.scripts_txt2img,"alwayson_scripts",())
                 if type(s).__name__=='ControlNetForForgeOfficial'),None)


def control_catalog(refresh=False):
    script=control_script()
    if not script:return None
    from lib_controlnet import global_state as state, external_code as ext
    if refresh:state.update_controlnet_filenames()
    models=list(state.get_all_controlnet_names())
    modules=list(state.get_all_preprocessor_names())
    types=list(getattr(state,'get_all_preprocessor_tags',lambda:['All'])())
    filters={}
    for tag in types:
        if tag=='All':continue
        filters[tag]=dict(models=list(state.get_filtered_controlnet_names(tag)),
                          modules=list(state.get_filtered_preprocessor_names(tag)))
    settings={}
    get_preprocessor=getattr(state,'get_preprocessor',None)
    if get_preprocessor:
        for name in modules:
            pre=get_preprocessor(name)
            fields={}
            for key,attr in [('processor_res','slider_resolution'),('threshold_a','slider_1'),('threshold_b','slider_2')]:
                kw=getattr(getattr(pre,attr,None),'gradio_update_kwargs',{}) or {}
                fields[key]={k:v for k,v in kw.items() if k in ('label','minimum','maximum','step','value','visible') and isinstance(v,(str,int,float,bool))}
            settings[name]=fields
    return dict(models=models,modules=modules,types=types,filters=filters,preprocessorSettings=settings,
                modes=[v.value for v in ext.ControlMode],resize=[v.value for v in ext.ResizeMode],
                seeds=bool(getattr(script,'_seedtools_patched',False)))


def control_args(unit):
    import numpy as np
    from PIL import Image
    catalog=control_catalog()
    if not catalog:raise ValueError('Enable integrated ControlNet in Forge')
    if not isinstance(unit,dict) or not re.fullmatch('[a-f0-9]{64}',str(unit.get('key',''))):
        raise ValueError('Choose a ControlNet reference image')
    for key,choices in [('model','models'),('module','modules'),('control_mode','modes'),('resize_mode','resize')]:
        if unit.get(key) not in catalog[choices]:raise ValueError('Unavailable ControlNet '+key)
    for key,lo,hi in [('weight',0,2),('guidance_start',0,1),('guidance_end',0,1),
                      ('processor_res',-1,2048),('threshold_a',-1,4096),('threshold_b',-1,4096),('seed',-1,4294967295)]:
        v=unit.get(key)
        if type(v) not in (int,float) or not lo<=v<=hi:raise ValueError('Invalid ControlNet '+key)
    if unit['guidance_start']>=unit['guidance_end']:raise ValueError('ControlNet start must precede stop')
    path=CONTROL_DIR/(unit['key']+'.png')
    if not path.is_file():raise ValueError('ControlNet reference missing. Reattach the original image in Panels.')
    with Image.open(path) as image:
        pixels=np.array(image.convert('RGB'))
    args={k:unit[k] for k in ('model','module','weight','guidance_start','guidance_end','control_mode',
                             'resize_mode','processor_res','threshold_a','threshold_b')}
    control_type=unit.get('type_filter','All')
    if control_type not in catalog['types']:raise ValueError('Unavailable ControlNet type')
    if 'type_filter' in unit:args['type_filter']=control_type
    from lib_controlnet.external_code import ControlNetUnit
    native=ControlNetUnit(**args,enabled=True,image=pixels,image_fg=np.zeros((*pixels.shape[:2],4),dtype=np.uint8),
                          pixel_perfect=bool(unit.get('pixel_perfect')),save_detected_map=False)
    vary=unit.get('vary_seed',False)
    if type(vary) is not bool:raise ValueError('Invalid ControlNet vary seed option')
    if not catalog['seeds'] and (unit['seed']!=-1 or vary):raise ValueError('Install ControlNet Seed Tools or use image seed')
    return [native,vary,int(unit['seed'])] if catalog['seeds'] else [native]


def control_detect(data):
    import numpy as np
    from PIL import Image
    from modules.call_queue import queue_lock
    from lib_controlnet import global_state as state, external_code as ext
    from lib_controlnet.utils import judge_image_type
    unit=control_args(data.get('unit'))[0]
    width,height,seed=(data.get(k) for k in ('width','height','seed'))
    if any(type(v) is not int for v in (width,height,seed)) or not (64<=width<=8192 and 64<=height<=8192 and -1<=seed<2**32):
        raise ValueError('Invalid preprocessor preview size or seed')
    if not queue_lock.acquire(blocking=False):
        raise ValueError('Forge is busy')
    rng=np.random.get_state()
    try:
        pre=state.get_preprocessor(unit.module)
        if unit.pixel_perfect:
            unit.processor_res=ext.pixel_perfect_resolution(unit.image,target_H=height,target_W=width,
                                                            resize_mode=ext.resize_mode_from_value(unit.resize_mode))
        for key,attr,default in [('processor_res','slider_resolution',512),('threshold_a','slider_1',1),('threshold_b','slider_2',1)]:
            if getattr(unit,key)<0:
                setattr(unit,key,int(getattr(pre,attr).gradio_update_kwargs.get('value',default)))
        np.random.seed(seed if seed>=0 else secrets.randbelow(2**32))
        result=pre(input_image=unit.image,input_mask=None,resolution=unit.processor_res,
                   slider_1=unit.threshold_a,slider_2=unit.threshold_b)
        if not judge_image_type(result):
            raise ValueError('This preprocessor produces features rather than a previewable image')
        result=ext.visualize_inpaint_mask(result)
        image=Image.fromarray(result).convert('RGB')
        image.thumbnail((768,768))
        out=io.BytesIO()
        image.save(out,'PNG')
        return dict(preview=base64.b64encode(out.getvalue()).decode('ascii'))
    except (ValueError,TypeError):raise
    except Exception as exc:
        raise ValueError('ControlNet preprocessor preview failed: '+str(exc)) from exc
    finally:
        np.random.set_state(rng)
        queue_lock.release()


def control_window(unit,steps):
    # Match Math.round for nonnegative positions. Stop is exclusive.
    start=min(steps-1,int(unit['guidance_start']*steps+.5))
    return start,max(start+1,int(unit['guidance_end']*steps+.5))


def gate_control(control,window,position):
    # Neo tests t against descending bounds. None permits all noise levels.
    control.timestep_range=None if window[0]<=position<window[1] else (-math.inf,math.inf)


def last_control_use(parts,window):
    """Last (segment, update) that can use exact-step control, including rewinds."""
    for index in range(len(parts)-1,-1,-1):
        points=parts[index][0]['points']
        for step in range(len(points)-2,-1,-1):
            if window[0]<=points[step]<window[1]:
                return index,step
    return None


def reserve_sampling_memory(unet,x,batch_cond_uncond,mm):
    # Neo's minimum placement budget includes half the estimated activation
    # memory. Count both existing reserves before requesting any more.
    shape=list(x.shape)
    if batch_cond_uncond:shape[0]*=2
    minimum=(unet.extra_preserved_memory_during_sampling+
             mm.extra_reserved_memory()+unet.memory_required(shape)//2)
    extra=max(0,2048*1024*1024-minimum)
    if extra:
        unet.add_extra_preserved_memory_during_sampling(extra)
        print('[Timeline] additional sampling reserve',extra//1048576,'MiB',flush=True)


@contextmanager
def sampling_headroom(unet,x,batch_cond_uncond):
    # The shared patcher may be reused across queued jobs. Restore its
    # original value even if preparation, sampling or cleanup raises.
    if (getattr(getattr(unet,'load_device',None),'type',None)!='cuda'
            or unet.load_device==getattr(unet,'offload_device',None)
            or not all(hasattr(unet,k) for k in ('extra_preserved_memory_during_sampling',
                        'add_extra_preserved_memory_during_sampling','memory_required'))):
        yield
        return
    from backend import memory_management as mm
    original=unet.extra_preserved_memory_during_sampling
    try:
        if hasattr(mm,'extra_reserved_memory'):
            reserve_sampling_memory(unet,x,batch_cond_uncond,mm)
        yield
    finally:
        unet.extra_preserved_memory_during_sampling=original


class ControlResidency:
    """Manage only a standard, unchained Neo ControlNet on a request-local clone."""
    def __init__(self,unet,control,mm):
        self.unet,self.control,self.mm=unet,control,mm
        self.extra=unet.extra_model_patchers_during_sampling
        self.reserve=unet.extra_preserved_memory_during_sampling
        # Neo sampling_prepare extends this list in-place.
        unet.extra_model_patchers_during_sampling=list(self.extra)
        self.released=False

    def prepare(self,x,batch_cond_uncond):
        patcher=self.control.control_model_wrapped
        if getattr(patcher.load_device,'type',None)!='cuda' or patcher.load_device==patcher.offload_device:
            return
        reserve_sampling_memory(self.unet,x,batch_cond_uncond,self.mm)

    def release(self,native_cleaned=False):
        if self.released:return
        self.released=True
        unet,control=self.unet,self.control
        if unet.controlnet_linked_list is control:
            unet.controlnet_linked_list=None
        unet.extra_model_patchers_during_sampling=self.extra
        unet.extra_preserved_memory_during_sampling=self.reserve
        patcher=control.control_model_wrapped
        if not native_cleaned:
            control.cleanup()
        # Neo's unload_model removes tracking, but its model cache can still
        # own the underlying CUDA weights. Use the patcher's offload policy.
        if patcher.load_device!=patcher.offload_device and patcher.loaded_size()>0:
            size=patcher.loaded_size()
            patcher.detach()
            self.mm.soft_empty_cache()
            print('[Timeline] ControlNet offloaded',size//1048576,'MiB',flush=True)


def control_residency(original,unet,control):
    if (unet is original or control is None or getattr(control,'previous_controlnet',None) is not None
            or type(control).__name__!='ControlNet' or type(control).__module__!='backend.patcher.controlnet'):
        return None
    from backend import memory_management as mm
    patcher=getattr(control,'control_model_wrapped',None)
    if not all(hasattr(patcher,k) for k in ('loaded_size','detach','load_device','offload_device')):
        return None
    if not all(hasattr(unet,k) for k in ('extra_model_patchers_during_sampling',
            'extra_preserved_memory_during_sampling','add_extra_preserved_memory_during_sampling','memory_required')):
        return None
    if not hasattr(mm,'extra_reserved_memory') or not hasattr(mm,'soft_empty_cache'):return None
    if any(p is patcher for p in unet.extra_model_patchers_during_sampling):return None
    return ControlResidency(unet,control,mm)


def initial_lumex(p,noise,route,parent):
    if parent or not route or not route.get('lumex') or route.get('source') or route.get('image'):
        return noise
    try:
        from lumex_core import apply_lumex,last_lumex_from_prompt,VERSION
    except ImportError as exc:
        raise ValueError('Install and enable Forge Lum Experiment to use <lumex>') from exc
    if not isinstance(route['lumex'],str) or len(route['lumex'])>1024:raise ValueError('Invalid Lumex tag')
    found,config,error=last_lumex_from_prompt(route['lumex'])
    if error or not found or config is None:raise ValueError(error or 'Invalid Lumex tag')
    p.extra_generation_params['Lumex version']=VERSION
    p.extra_generation_params['Lumex mode']=config.mode
    return apply_lumex(noise,p.sd_model,config,[p.seed],p.width,p.height)


def range_hook(p,route,initial,start,stop,get_step):
    tags=(route or {}).get('lumRanges') or []
    if not tags:return None
    from lumex_range import parse_range,prepare_ranges,make_post_cfg
    ranges=[parse_range(tag[10:-1]) for tag in tags]
    relevant=[r for r in ranges if r.start<stop and r.end>start and r.gain and not r.config.is_noop]
    if not relevant:return None
    prepared=prepare_ranges(p.sd_model,relevant,[p.seed],p.width,p.height,initial.shape[-2:])
    p.extra_generation_params['Lumex range tags']=' '.join(tags)
    return make_post_cfg(prepared,get_step)


def lumex_preview(data):
    from PIL import Image
    import numpy as np
    try:
        from lumex_core import last_lumex_from_prompt,build_reference_gray,build_influence_preview
    except ImportError as exc:
        raise ValueError('Install Forge Lum Experiment to preview Lumex') from exc
    tag=data.get('tag')
    if not isinstance(tag,str) or len(tag)>1024:raise ValueError('Invalid Lumex tag')
    found,config,error=last_lumex_from_prompt(tag)
    if not found or error or config is None:raise ValueError(error or 'Invalid Lumex tag')
    width,height,seed=(data.get(k) for k in ('width','height','seed'))
    if any(type(v) is not int for v in (width,height,seed)) or not (64<=width<=2048 and 64<=height<=2048 and -1<=seed<2**32):
        raise ValueError('Invalid preview dimensions or seed')
    if seed==-1:seed=secrets.randbelow(2**32)
    reference=build_reference_gray(config,seed,width,height)
    effect,metrics=build_influence_preview(config,seed,width,height)
    def encode(t):
        x=t[0,0].numpy()
        img=Image.fromarray(np.rint(np.clip(x,0,1)*255).astype(np.uint8))
        img.thumbnail((512,512))
        out=io.BytesIO()
        img.save(out,'PNG')
        return base64.b64encode(out.getvalue()).decode('ascii')
    return dict(seed=seed,reference=encode(reference),influence=encode(effect),metrics=metrics)


def extension_panels(runner):
    """Expose only scripts whose arguments can round-trip without Gradio callbacks."""
    for script in getattr(runner, 'alwayson_scripts', ()):
        name = script.name or ''
        if not name or 'docker manager' in name.lower() or not getattr(script,'controls',None):
            continue
        fields = []
        for control in script.controls:
            kind = type(control).__name__.lower()
            if kind not in ('checkbox','slider','number','dropdown','radio','textbox','checkboxgroup'):
                break
            choices = [x[1] if isinstance(x, (list, tuple)) else x for x in (getattr(control, 'choices', None) or [])]
            many = kind == 'checkboxgroup' or bool(getattr(control, 'multiselect', False))
            value = control.value
            if many and value is None:
                value = []
            if (getattr(control, 'type', None) == 'index' or
                    any(type(x) not in (str, int, float, bool) for x in choices) or
                    kind in ('dropdown','radio','checkboxgroup') and not choices):
                break
            field = dict(label=control.label or 'Option '+str(len(fields)+1), kind=kind,
                         choices=choices, many=many, value=value,
                         min=getattr(control,'minimum',None), max=getattr(control,'maximum',None))
            if not valid_panel_value(field, value):
                break
            fields.append(field)
        else:
            yield script, dict(name=name, label=script.title(), fields=fields)


def valid_panel_value(field, value):
    if field['many']:
        return isinstance(value,list) and all(v in field['choices'] for v in value)
    if field['choices']:
        return value in field['choices'] or (value is None and field['value'] is None)
    if field['kind']=='checkbox':
        return type(value) is bool
    if field['kind']=='textbox':
        return isinstance(value,str) and len(value)<=8000
    return (type(value) in (int,float) and math.isfinite(value)
            and (field['min'] is None or value>=field['min'])
            and (field['max'] is None or value<=field['max']))


def require_control_model(script, unit):
    label=f"{unit.model} (preprocessor: {unit.module})"
    params=script.current_params
    if not params:
        raise ValueError(f'ControlNet did not prepare an enabled unit: {label}. Check that ControlNet is enabled in Forge.')
    if getattr(params[0],'model',None) is None:
        raise ValueError(f'ControlNet could not load the control model: {label}. Check the selected model and model family.')


def track_control_process(runner, script, values):
    """Preserve Neo's native process ordering, but propagate its swallowed CN errors."""
    native_process=script.process
    runner_process=runner.process

    def process(p, *args, **kwargs):
        script.timeline_process_called=True
        try:
            native_process(p,*args,**kwargs)
            require_control_model(script,values[0])
        except Exception as exc:
            script.timeline_process_error=exc
            raise

    def process_runner(p):
        script.timeline_process_called=False
        script.timeline_process_error=None
        runner_process(p)
        if not script.timeline_process_called:
            # Some runner versions skip dynamically attached scripts. Prepare
            # our isolated unit at the same lifecycle point, not in sampling.
            try:
                process(p,*values)
            except Exception:
                pass
        exc=script.timeline_process_error
        if exc is not None:
            unit=values[0]
            raise ValueError(f'ControlNet preparation failed for {unit.model} '
                             f'(preprocessor: {unit.module}): {type(exc).__name__}: {exc}') from exc

    script.process=process
    runner.process=process_runner


def attach_panels(p, options, control=None):
    from modules import scripts
    runner = copy(scripts.scripts_img2img if options.get('img2img') else scripts.scripts_txt2img)
    selected = dict(options['scripts'])
    args = [None]*len(runner.inputs)
    args[0] = 0
    enabled = []
    for script, panel in extension_panels(runner):
        if panel['name'] not in selected:
            continue
        values = selected.pop(panel['name'])
        if (not isinstance(values,list) or len(values)!=len(panel['fields']) or
                any(not valid_panel_value(f,v) for f,v in zip(panel['fields'],values))):
            raise ValueError('Invalid panel settings for '+panel['name'])
        args[script.args_from:script.args_to] = values
        enabled.append(script)
    if selected:
        raise ValueError('Unavailable Forge panel: '+str(next(iter(selected))))
    if control:
        script=next((s for s in runner.alwayson_scripts if type(s).__name__=='ControlNetForForgeOfficial'),None)
        if script is None:raise ValueError('Enable integrated ControlNet in Forge')
        script=copy(script)
        values=control_args(control)
        script.args_from=len(args)
        args.extend(values)
        script.args_to=len(args)
        script.current_params={}
        p.timeline_control=(script,values)
        track_control_process(runner,script,values)
        enabled.append(script)
    runner.alwayson_scripts = runner.scripts = enabled
    runner.callback_map = {}
    p.scripts = runner
    p.script_args = tuple(args)


def quick_fields(opts):
    for key in getattr(opts,'quicksettings_list',[]):
        control = QUICK_CONTROLS.get(key)
        if control is None or key in ('sd_model_checkpoint','forge_additional_modules','forge_preset','forge_unet_storage_dtype'):
            continue
        kind = type(control).__name__.lower()
        if kind not in ('checkbox','radio','dropdown','number','slider'):
            continue
        choices = [x[1] if isinstance(x,(tuple,list)) else x for x in (getattr(control,'choices',None) or [])]
        if any(type(x) not in (bool,str,float,int) for x in choices):
            continue
        field = dict(key=key,kind=kind,label=control.label or key,value=getattr(opts,key,None),
                     min=getattr(control,'minimum',None),max=getattr(control,'maximum',None),
                     many=bool(getattr(control,'multiselect',False)),choices=choices)
        if valid_panel_value(field,field['value']):
            yield field


QUICK_CONTROLS = {}


def forge_preset_names(neo, shared):
    # Neo rewrote presets on 2026-12-11. The UI choices are authoritative
    # on both sides of that transition, including disabled presets.
    choices = getattr(getattr(neo,'ui_forge_preset',None),'choices',None)
    if choices:
        return [v[1] if isinstance(v,(tuple,list)) else v for v in choices]
    presets = getattr(neo,'ALL_PRESETS',None)
    if presets:
        return list(presets)
    arch = getattr(neo,'PresetArch',None)
    if arch is not None:
        cmd = getattr(shared,'cmd_opts',None)
        names = [p for p in arch.choices() if p not in (getattr(cmd,'disable_preset',None) or [])]
        return sorted(names) if getattr(cmd,'sort_preset',False) else names
    current = getattr(shared.opts,'forge_preset',None)
    return [current] if current else []


def forge_preset_values(neo, opts, preset):
    if hasattr(neo,'ALL_PRESETS'):
        return (getattr(opts,'forge_preset_models',None) or {}).get(preset,{})
    # Older Neo stores the model selections in three separate fields.
    return dict(checkpoint=getattr(opts,'forge_checkpoint_'+preset,opts.sd_model_checkpoint),
                modules=getattr(opts,'forge_additional_modules_'+preset,[]) or [],
                dtype=getattr(opts,'forge_unet_storage_dtype_'+preset,'Automatic'))


def forge_panels(data):
    from modules import shared, scripts, sd_models
    from modules_forge import main_entry as neo
    from modules.call_queue import queue_lock
    opts = shared.opts
    if not queue_lock.acquire(blocking=False):
        raise ValueError('Forge is busy. Refresh Panels when idle.')
    try:
        quick = {f['key']:f for f in quick_fields(opts)}
        checkpoints, modules = neo.refresh_models() if data.get('refresh') or not hasattr(neo,'model_choices') else neo.model_choices()
        presets = forge_preset_names(neo,shared)
        dtypes = list(neo.forge_unet_storage_dtype_options)
        def match_checkpoint(name):
            if name in checkpoints:
                return name
            current = sd_models.get_closet_checkpoint_match(name) if name else None
            return next((v for v in (getattr(current,'title',None),getattr(current,'name',None),
                                     getattr(current,'short_title',None)) if v in checkpoints),name)
        def model(values):
            return dict(checkpoint=match_checkpoint(values.get('checkpoint',opts.sd_model_checkpoint)),
                        modules=[os.path.basename(m) if getattr(opts,'sd_modules_dropdown_use_short',True) else
                                 getattr(neo,'module_map',{}).get(os.path.basename(m),os.path.basename(m)) for m in (values.get('modules') or [])],
                        dtype=values.get('dtype','Automatic'))
        if 'apply' in data:
            change = data['apply']
            if not isinstance(change,dict) or (change.get('preset') not in presets or
                    change.get('checkpoint') not in checkpoints or change.get('dtype') not in dtypes or
                    not isinstance(change.get('modules'),list) or any(m not in modules for m in change['modules'])):
                raise ValueError('Invalid Forge model selection. Refresh the list.')
            updates = change.get('quick',{})
            if not isinstance(updates,dict) or any(k not in quick or not valid_panel_value(quick[k],v) for k,v in updates.items()):
                raise ValueError('Invalid quick setting')
            for k,v in updates.items():
                if v!=quick[k]['value']:
                    opts.set(k,v)
            preset = change['preset']
            opts.set('forge_preset',preset)
            neo.checkpoint_change(change['checkpoint'],preset,save=False,refresh=False)
            neo.modules_change(change['modules'],preset,save=False,refresh=False)
            neo.dtype_change(change['dtype'],preset,save=False,refresh=False)
            # Neo skips saving unchanged selections when switching presets.
            if hasattr(neo,'_save_models_to_preset'):
                neo._save_models_to_preset(preset,'checkpoint',change['checkpoint'])
                neo._save_models_to_preset(preset,'modules',opts.forge_additional_modules)
            elif not hasattr(neo,'ALL_PRESETS'):
                # Legacy change callbacks also skip unchanged selections.
                opts.set('forge_checkpoint_'+preset,change['checkpoint'])
                opts.set('forge_additional_modules_'+preset,opts.forge_additional_modules)
                opts.set('forge_unet_storage_dtype_'+preset,change['dtype'])
            opts.save(shared.config_filename)
            neo.refresh_model_loading_parameters()
        current = model(dict(checkpoint=opts.sd_model_checkpoint,modules=opts.forge_additional_modules,
                             dtype=opts.forge_unet_storage_dtype))
        runner = scripts.scripts_img2img if data.get('img2img') else scripts.scripts_txt2img
        styles = [dict(name=s.name,positive=s.prompt,negative=s.negative_prompt)
                  for s in shared.prompt_styles.styles.values() if s.prompt or s.negative_prompt]
        return dict(control=control_catalog(data.get('refresh')),current=current, quick=list(quick_fields(opts)), preset=getattr(opts,'forge_preset',None), checkpoints=checkpoints, modules=modules,
                    dtypes=dtypes, presets={k:model(forge_preset_values(neo,opts,k)) for k in presets},
                    extensions=[panel for _,panel in extension_panels(runner)], styles=styles)
    finally:
        queue_lock.release()


# One bounded CPU cache shared by consecutive jobs under Forge's queue lock.
# Only a continuation can read it. Never retain a model or a CUDA tensor here.
_TEXT_CACHE = {}
_TEXT_LIMIT = 32 * 1024 * 1024


def sdxl_sizes(model, texts, vector, opts, torch):
    # Neo SDXL concatenates six 256-wide embeddings after pooled CLIP-G.
    w,h=texts.width or 1024,texts.height or 1024
    dims=(h,w,opts.sdxl_crop_top,opts.sdxl_crop_left,h,w)
    values=[model.embedder(torch.Tensor([v])) for v in dims]
    return torch.flatten(torch.cat(values)).unsqueeze(0).repeat(vector.shape[0],1).to(vector)


class ContinuationText:
    """Request-local prompt parser adapter. Neo still resolves every schedule."""
    def __init__(self, model, opts, torch, extras, cache, reuse, stats):
        self.model,self.opts,self.torch=model,opts,torch
        self.extras,self.cache,self.reuse,self.stats=extras,cache,reuse,stats

    def get_learned_conditioning(self, texts):
        model,torch=self.model,self.torch
        key=(tuple(texts),texts.is_negative_prompt)
        entry=self.cache.get(key) if self.reuse else None
        if entry is not None:
            cross,pooled,device,metadata=entry
            pooled=pooled.to(device)
            sizes=sdxl_sizes(model,texts,pooled,self.opts,torch)
            self.extras.update(metadata)
            self.stats['hits']+=1
            return dict(crossattn=cross.to(device),vector=torch.cat([pooled,sizes],dim=1))

        self.stats['encodes']+=1
        result=model.get_learned_conditioning(texts)
        if (not isinstance(result,dict) or set(result)!={'crossattn','vector'}
                or set(self.extras)-{'Emphasis'} or len(self.cache)>=16):
            return result
        cross,vector=result['crossattn'],result['vector']
        if vector.ndim!=2 or vector.shape[1]!=2816 or cross.device!=vector.device:
            return result
        size=sum(t.numel()*t.element_size() for t in (cross,vector))
        used=sum(t.numel()*t.element_size() for item in self.cache.values() for t in item[:2])
        if size+used>_TEXT_LIMIT:return result
        # Refuse to cache if the installed Neo uses a different geometry layout.
        sizes=sdxl_sizes(model,texts,vector,self.opts,torch)
        if sizes.shape!=vector[:,1280:].shape or not torch.equal(vector[:,1280:],sizes):
            return result
        self.cache[key]=(cross.detach().to('cpu',copy=True),vector[:,:1280].detach().to('cpu',copy=True),
                         vector.device,dict(self.extras))
        return result


def text_adapter(p,model,torch,shared,processing,reuse,stats):
    import weakref
    try:
        if (type(model).__name__!='StableDiffusionXL' or
                model.get_learned_conditioning.__module__!='backend.diffusion_engine.sdxl'
                or any(type(script).__name__!='ControlNetForForgeOfficial'
                       for script in getattr(getattr(p,'scripts',None),'alwayson_scripts',()))):
            return model
        opts=shared.opts
        clip=model.forge_objects.clip.patcher
        extras=processing.args.dynamic_args.last_extra_generation_params
        nets=tuple(sorted((name,tuple(tuple(v.items) for v in values)) for name,values in p.extra_network_data.items()))
        if any(name!='lora' for name,_ in nets):return model
        signature=(weakref.ref(model),weakref.ref(clip),clip.patches_uuid,model.current_lora_hash,nets,
                   opts.CLIP_stop_at_last_layers,opts.emphasis,opts.comma_padding_backtrack,
                   opts.sdxl_zero_neg,opts.sdxl_crop_left,opts.sdxl_crop_top)
        if signature!=_TEXT_CACHE.get('signature'):
            _TEXT_CACHE.clear()
            _TEXT_CACHE.update(signature=signature,entries={})
        return ContinuationText(model,opts,torch,extras,_TEXT_CACHE['entries'],reuse,stats)
    except (AttributeError,TypeError,ValueError):
        # Unsupported model/Neo version: preserve the native encoding path.
        return model


def generate(c, parent, stop, pause, progress, route=None, *, forge_job=False):
    import torch
    from modules import processing, shared, sd_samplers, images
    from modules.call_queue import queue_lock
    from modules.sd_models import apply_token_merging
    result = {}
    start = parent['step'] if parent else 0

    parts=[(route,c['cfg_scale']),*((route or {}).get('parts',[]))]

    phases={}
    stats=dict(hits=0,encodes=0)
    continuation=bool(parent or (route and route.get('source')))
    memory={}
    def mark(name):
        nonlocal last
        now=time.perf_counter()
        phases[name]=round((now-last)*1000)
        last=now
        if continuation and getattr(torch,'cuda',None) and torch.cuda.is_available():
            try:
                device=shared.device
                if device.type=='cuda':
                    memory[name]=torch.cuda.mem_get_info(device)[0]//1048576
            except (RuntimeError,AttributeError,TypeError):
                pass

    def report_phases():
        if continuation:
            print('[Timeline] continuation',c['width'],'x',c['height'],
                  'upscaler',route.get('upscaler') if route else None,
                  'text',stats,'ms',phases,'free MiB',memory,flush=True)

    class Request(processing.StableDiffusionProcessingTxt2Img):
        def get_conds_with_caching(self,function,*args,**kwargs):
            if (forge_job or getattr(function,'__module__','')!='modules.prompt_parser' or
                    function.__name__ not in ('get_learned_conditioning','get_multicond_learned_conditioning')):
                return super().get_conds_with_caching(function,*args,**kwargs)
            def parse(model,*a,**kw):
                adapter=text_adapter(self,model,torch,shared,processing,continuation,stats)
                return function(adapter,*a,**kw)
            return super().get_conds_with_caching(parse,*args,**kwargs)

        def close(self):
            # Neo's sampler and CFG wrapper refer to each other and to this
            # request. Drop conditioning and request references on every exit.
            sampler=getattr(self,'sampler',None)
            if sampler is not None:
                sampler.sampler_extra_args=None
                sampler.p=None
                wrapper=getattr(sampler,'model_wrap_cfg',None)
                if wrapper is not None:
                    wrapper.p=None
                    wrapper.sampler=None
            if getattr(self,'timeline_control',None):
                script,_=self.timeline_control
                script.current_params={}
                # These two tracking closures otherwise retain each other,
                # the input pixels and any traceback from failed preparation.
                script.__dict__.pop('process',None)
                script.__dict__.pop('timeline_process_error',None)
                self.scripts.__dict__.pop('process',None)
                self.timeline_control=None
            super().close()

        def setup_conds(self, *args, **kwargs):
            mark("setup")
            original=self.cfg_scale
            try:
                if original==1:
                    needs_both=any(part and part.get('cfgMix') for part,_ in parts)
                    self.cfg_scale=next((cfg for _,cfg in parts if cfg!=1),2. if needs_both else original)
                return super().setup_conds(*args, **kwargs)
            finally:
                self.cfg_scale=original
                mark("conditioning")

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
            initial = initial_lumex(self,self.rng.next(),route,parent)
            sd.forge_objects = sd.forge_objects_after_applying_lora.shallow_copy()
            apply_token_merging(sd, self.get_token_merging_ratio())

            source=None
            base=route.get('source') if route else None
            if base and base['identity']!=identity:
                raise ValueError('Restore the base pass model before hires fix')
            if base and route['upscaler'].lower().startswith('latent'):
                source=torch.nn.functional.interpolate(base['x'].to(initial),size=initial.shape[-2:],**latent_upscale_options(shared,route['upscaler']))
            elif base or (route and route['image']):
                source=source_latent(route,c,sd,initial,processing,shared)
                # Match Neo's pixel hires transition after VAE encoding.
                from modules import devices
                devices.torch_gc()
            mark("source")
            gate=residency=last_use=None
            executed=[start]
            lum_original=None
            lum_hook=range_hook(self,route,initial,start,stop,lambda:executed[0])
            if lum_hook is not None:
                lum_original=sd.forge_objects.unet
                lum_unet=lum_original.clone()
                lum_unet.set_model_sampler_post_cfg_function(lum_hook)
                sd.forge_objects.unet=lum_unet
            if getattr(self,'timeline_control',None):
                original_unet=sd.forge_objects.unet
                original_control=getattr(original_unet,'controlnet_linked_list',None)
                script,values=self.timeline_control
                require_control_model(script,values[0])
                script.process_before_every_sampling(self,*values,x=initial if source is None else source,
                    noise=initial,c=conditioning,uc=unconditional_conditioning)
                if route['control'].get('exact'):
                    gate=getattr(sd.forge_objects.unet,'controlnet_linked_list',None)
                    if gate is original_control or not hasattr(gate,'timestep_range'):
                        raise ValueError('This adapter needs native percentage timing. Disable exact steps in ControlNet.')
                    window=control_window(route['control'],c['steps'])
                    last_use=last_control_use(parts,window)
                if original_control is None:
                    patched=sd.forge_objects.unet
                    residency=control_residency(original_unet,patched,getattr(patched,'controlnet_linked_list',None))
                if getattr(self,'modified_noise',None) is not None:
                    initial,self.modified_noise=self.modified_noise,None
            mark("adapters")
            @torch.no_grad()
            def segment(model, x, sigmas, extra_args=None, callback=None, disable=None, eta=1., s_noise=1.):
                mark("sampler_prepare")
                schedule = sigmas.detach().cpu().clone()
                if len(schedule) != c['steps']+1:
                    raise ValueError('Unexpected sigma schedule length')
                rng = ForgeStream(self.rng)
                if route:
                    model.steps=model.total_steps=route['total']
                    if route['total']>c['steps']:
                        extra_args=extend_conditions(extra_args,route['total'])
                if parent:
                    if not torch.equal(schedule, parent['schedule']) or x.shape != parent['x'].shape:
                        raise ValueError('Forge schedule or latent shape changed. Restore the original settings.')
                    x = parent['x'].to(device=x.device, copy=True)
                solver = native
                if c['sampler_name'] == 'DPM++ 2M':
                    solver = Dpmpp2M(native, None if route and route['reset'] else parent, x.device)
                previous=parent
                offset=start
                for index,(part,cfg) in enumerate(parts):
                    if index and pause.is_set():
                        break
                    part_args=mix_args(extra_args,cfg,part)
                    active_seed=restore_noise(rng,previous,part)
                    step_count=0
                    def noise(a,b):
                        sample=self.rng.next()
                        return sample*cap if cap<1 and step_count==len(path)-1 else sample
                    strength=part['strength'] if part else 1
                    points=part['points'] if part else list(range(offset,stop+1))
                    def value(pos):
                        if pos>=c['steps']:return sigmas[-1]
                        idx=max(0,min(c['steps'],c['steps']*(1-strength)+pos*strength))
                        lo=int(idx)
                        if idx==lo:return sigmas[lo]
                        return sigmas[lo].lerp(sigmas[lo+1],idx-lo)
                    path=torch.stack([value(pos) for pos in points])
                    anchor=part and part.get('sigmaAnchor')
                    if anchor:
                        # Use the real Forge grid even on a resumed segment.
                        # The ratio at the anchor is exactly one.
                        origin=value(anchor['at'])
                        if not float(origin)>0:
                            raise ValueError('No positive sigma at this scheduler position')
                        path=(path/origin)*anchor['value']
                        if not bool(torch.isfinite(path).all()) or not bool(path[0]>0):
                            raise ValueError('Sigma is outside the sampler precision range')
                        if not previous and source is None:
                            x=x*(path[0]/origin)

                    if index==0 and source is not None:
                        x=source.to(x)+initial.to(x)*path[0]
                    def amount(a,b):
                        return ancestral(float(a),float(b),eta,s_noise) if c['sampler_name']=='Euler a' else 0.
                    def reset_budget(mode,at,pos,normal):
                        dest=max(1,pos)
                        return budget(mode,float(at),float(value(pos)),amount(value(dest-1),value(dest)),normal)
                    cap=1.
                    upcoming=part and part.get('nextReset')
                    if upcoming:
                        cap,_=reset_budget(upcoming.get('mode','matched'),path[-1],upcoming['target'],amount(path[-2],path[-1]))
                    if previous and part and part['reset']:
                        # An injected or rewound latent starts a new solver trajectory.
                        if isinstance(solver, Dpmpp2M):
                            solver.previous = None
                        if anchor:
                            # Lowering sigma changes the noise level presented to
                            # the model without drawing noise or modifying x.
                            extra=budget('exact',previous['sigma'],float(path[0]),0.,0.)[1]
                        else:
                            _,extra=reset_budget(part['mode'],previous['sigma'],points[0],previous.get('fresh',0.))
                        if extra:
                            if part['autoSeed'] or part['mode']=='shared':
                                draw=self.rng.next()
                            else:
                                gen=torch.Generator(device='cpu').manual_seed(part['seed'])
                                draw=torch.randn(x.shape,generator=gen,device='cpu')
                            x=x+draw.to(x)*extra
                    if part and part.get('afterSeed') is not None:
                        active_seed=part['afterSeed']
                        rng.manual_seed(active_seed)
                    shared.state.sampling_step=offset
                    def report(d):callback(dict(d,i=d['i']+offset))
                    def advance(i):progress(offset+i)
                    def step(m,*args,**kwargs):
                        nonlocal step_count
                        if gate is not None and (not residency or not residency.released):
                            gate_control(gate,window,points[step_count])
                        executed[0]=offset+step_count
                        m.step=offset+step_count
                        step_count+=1
                        updated=solver(m,*args,**kwargs)
                        if residency and last_use==(index,step_count-1):
                            residency.release()
                        return updated
                    count,latent,preview=walk(step,model,x,path,0,len(path)-1,part_args,report,
                            noise if c['sampler_name']=='Euler a' else None,pause,advance,eta,s_noise)
                    end=offset+count
                    a,b=float(path[count-1]),float(path[count])
                    result.update(noise_seed=active_seed,strength=strength,position=points[count],
                                  fresh=amount(a,b))
                    if count<len(path)-1 or index==len(parts)-1 or pause.is_set():
                        break
                    previous=dict(sigma=b,fresh=result['fresh'],noise_seed=active_seed)
                    x,offset=latent,end
                if isinstance(solver, Dpmpp2M) and b > 0:
                    result['dpmpp_history'] = solver.snapshot()
                saved = latent.detach().cpu().contiguous().clone()
                result.update(step=end, grid=schedule.tolist(), x=saved, schedule=schedule, rng=rng.get_state(),
                              identity=identity, model=str(self.sd_model_name), sigma=b,
                              digest=hashlib.sha256(saved.view(torch.uint8).numpy().tobytes()).hexdigest())
                return latent if b==0 else preview

            self.sampler.func = segment
            completed=False
            try:
                if residency:
                    if gate is not None and last_use is None:
                        # An inactive resumed segment needs no ControlNet GPU load.
                        print('[Timeline] ControlNet outside this segment, skipping GPU attachment',flush=True)
                        residency.release()
                    else:
                        residency.prepare(initial,getattr(shared,'batch_cond_uncond',False))
                patcher=getattr(sd.forge_objects,'unet',None)
                reserve=nullcontext() if forge_job or (residency and not residency.released) else sampling_headroom(
                    patcher,initial,getattr(shared,'batch_cond_uncond',False))
                with reserve:
                    samples=self.sampler.sample(self, initial, conditioning, unconditional_conditioning,
                                                image_conditioning=self.txt2img_image_conditioning(initial))
                completed=True
                return samples
            finally:
                self.sampler.func = native
                if gate is not None:gate.timestep_range=None
                if residency:
                    try:
                        residency.release(native_cleaned=completed)
                    finally:
                        if sd.forge_objects.unet is patched:sd.forge_objects.unet=original_unet
                if lum_original is not None:sd.forge_objects.unet=lum_original
                mark("sampling")

    with (nullcontext() if forge_job else queue_lock):
        if not forge_job:shared.state.begin(job='Timeline')
        try:
            with closing(Request(sd_model=shared.sd_model, **c, batch_size=1, n_iter=1,
                                 do_not_save_samples=True, do_not_save_grid=True, enable_hr=False)) as p:
                p.is_api = True
                if route and (route.get('panels') or route.get('control')):
                    attach_panels(p,route.get('panels') or dict(scripts={}),route.get('control'))
                p.outpath_samples = shared.opts.outdir_txt2img_samples
                p.outpath_grids = shared.opts.outdir_txt2img_grids
                started=last=time.perf_counter()
                if not continuation and not forge_job:_TEXT_CACHE.clear()
                try:
                    output = processing.process_images(p)
                    mark('decode_post')
                except Exception:
                    mark('failed')
                    raise
                finally:
                    report_phases()
                result['processing_ms']=round((time.perf_counter()-started)*1000,2)
                if 'x' not in result or not output.images or shared.state.interrupted:
                    raise RuntimeError('Forge interrupted sampling or returned no image')
                history = parent['history'][:] if parent else []
                history.append(dict(start=start,end=result['step'],config=c,noise_seed=result['noise_seed']))
                image = output.images[0]
                infotext = image.info.get('parameters') or (getattr(output,'infotexts',None) or [''])[0]
                infotext=master_info(infotext,route)
                source_ref=img_input_metadata(route,parent)
                if source_ref:
                    result['img_input']=source_ref
                    if route and route.get('image'):
                        pixel_key=input_pixel_key(base64.b64decode(route['image'],validate=True))
                        mode='latent' if route['upscaler'].lower().startswith('latent') else 'pixels'
                        portable=f"<tlimg2img:{source_ref['key']}:{pixel_key}:{route['strength']}:{source_ref['resize']}:{mode}>"
                    else:
                        portable=(parent or (route or {}).get('source') or {}).get('img_input_portable')
                    if portable:result['img_input_portable']=portable
                    infotext=input_infotext(infotext,source_ref,portable)
                data, fmt, fallback = encode_image(image,infotext,dict(model=result['model'],segments=history,digest=result['digest']),shared.opts,images.save_image_with_geninfo)
                result['elapsed_ms']=round((time.perf_counter()-started)*1000,2)
                print('[Timeline] job',start,'->',result['step'],'parts',len(parts),'ms',result['elapsed_ms'])
                result.update(image=data,format=fmt,infotext=infotext)
                if forge_job:result['processed']=output
                if fallback is not None:
                    result['display_png'] = fallback
                # The pixel upscaler must see lossless base pixels, not a JPEG/WebP export.
                if result['sigma']==0 and fmt!='png':
                    result['source_png'] = fallback or lossless_png(image)
        finally:
            if not forge_job:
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


class TimelineOutputs:
    """Index only Timeline-generated filenames. No sampler state is serialized."""
    pattern = re.compile(r'tl-([a-f0-9]{32})(-latent)?(-display)?[.]([a-z]+)')

    def __init__(self, root):
        self.root = Path(root)
        self.paths = {}
        self.favorites = {}
        self.thumb_workers = threading.BoundedSemaphore(2)
        self.temporary = {}
        self.lock = threading.RLock()
        for name in ('txt2img', 'img2img', 'checkpoints', 'display'):
            folder = self.root/name
            folder.mkdir(parents=True, exist_ok=True)
            for path in folder.glob('*/tl-*' if name == 'checkpoints' else 'tl-*'):
                match = self.pattern.fullmatch(path.name)
                if not match or match[4] not in IMAGE_TYPES or path.is_symlink() or not path.is_file():
                    continue
                uid = match[1]
                self.paths[uid, bool(match[2]), bool(match[3])] = path
                if name == 'checkpoints':
                    self.temporary[uid] = path.parent.name

    def favorite_path(self, uid, decoded):
        # Opening Forge should never require walking the user's Favorites directory.
        if not isinstance(uid, str) or not re.fullmatch('[0-9a-f]{32}', uid):
            return None
        key = uid, decoded, False
        with self.lock:
            cached = self.favorites.get(key)
        if cached and cached.is_file() and not cached.is_symlink():
            return cached
        try:
            directory = favorite_directory()
        except (ImportError, AttributeError, ValueError, OSError):
            return None
        stem = 'tl-'+uid+('-latent' if decoded else '')
        for fmt in IMAGE_TYPES:
            path = directory/(stem+'.'+fmt)
            second = directory/(stem+'-2.'+fmt)
            if second.is_file():
                path = second
                for n in range(3,1001):
                    candidate = directory/(stem+'-'+str(n)+'.'+fmt)
                    if not candidate.is_file():
                        break
                    path = candidate
            if path.is_file() and not path.is_symlink():
                with self.lock:
                    self.favorites[key] = path
                return path
        return None

    def scan_folder(self, folder):
        if folder not in ('txt2img', 'img2img', 'saved'):
            raise ValueError('Unknown Timeline folder')
        directory = favorite_directory() if folder == 'saved' else self.root/folder
        found = {}
        for path in directory.glob('tl-*'):
            match = re.fullmatch(r'tl-([a-f0-9]{32})(-latent)?(?:-([0-9]+))?[.]([a-z]+)', path.name)
            if not match or match[4] not in IMAGE_TYPES or (match[3] and folder != 'saved'):
                continue
            try:
                if path.is_symlink() or not path.is_file():
                    continue
                modified = path.stat().st_mtime_ns
            except OSError:
                continue
            key = (match[1], bool(match[2]), False)
            # The highest numbered copy follows a filename collision in Favorites.
            rank = (int(match[3] or 1), modified)
            if key not in found or rank > found[key][0]:
                found[key] = (rank, path)
        with self.lock:
            paths = {key: pair[1] for key, pair in found.items()}
            if folder == 'saved':
                self.favorites = paths
            else:
                self.paths.update(paths)
        return [dict(file=k[0], decoded=k[1]) for k in sorted(found, key=lambda k: found[k][0][1])]

    def index_folder(self, request):
        from PIL import Image
        folder = request.get('folder')
        if folder not in ('txt2img', 'img2img', 'saved'):
            raise ValueError('Unknown Timeline folder')
        if 'items' not in request:
            return dict(files=self.scan_folder(folder))
        items = request['items']
        if not isinstance(items, list) or len(items) > 24:
            raise ValueError('Invalid index batch')
        entries = []
        for ref in items:
            if (not isinstance(ref, dict) or not isinstance(ref.get('file'), str)
                    or not re.fullmatch('[a-f0-9]{32}', ref['file']) or type(ref.get('decoded')) is not bool):
                raise ValueError('Invalid index reference')
            key = (ref['file'], ref['decoded'], False)
            with self.lock:
                path = (self.favorites if folder == 'saved' else self.paths).get(key)
            if not path or (folder != 'saved' and path.parent != self.root/folder) or path.is_symlink():
                continue
            try:
                with Image.open(path) as image:
                    width, height = image.size
                    info = image.info.get('parameters')
                    if not info:
                        try:
                            from modules.images import read_info_from_image
                            info, _ = read_info_from_image(image)
                        except Exception:
                            info = None
            except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
                continue
            entries.append(dict(file=key[0], decoded=key[1], folder=folder, name=path.stem,
                                format=path.suffix[1:], width=width, height=height,
                                metadata=info if isinstance(info, str) and len(info)<=512*1024 else ''))
        return dict(entries=entries)

    def save(self, uid, record, owner, decoded=False):
        permanent = decoded or record.get('sigma') == 0
        if permanent:
            folder = self.root/('img2img' if record.get('img_input') else 'txt2img')
        else:
            if not owner:
                return
            folder = self.root/'checkpoints'/owner
            folder.mkdir(parents=True, exist_ok=True)
        original, fmt = image_response_data(record, decoded)
        if original is None or fmt not in IMAGE_TYPES:
            raise ValueError('Timeline output is missing or unsupported')
        fallback = record.get(('decoded_' if decoded else '')+'display_png')
        stem = 'tl-'+uid+('-latent' if decoded else '')
        for display, data, ext in [(False, original, fmt), (True, fallback, 'png')]:
            if data is None:
                continue
            # Browser fallback PNGs are not additional finished outputs.
            destination = self.root/'display' if display and permanent else folder
            path = destination/(stem+('-display' if display else '')+'.'+ext)
            with tempfile.NamedTemporaryFile(dir=folder, delete=False) as f:
                tmp = Path(f.name)
            try:
                tmp.write_bytes(data)
                tmp.replace(path)
            finally:
                tmp.unlink(missing_ok=True)
            with self.lock:
                self.paths[uid, decoded, display] = path
                if not permanent:
                    self.temporary[uid] = owner

    def thumbnail(self, uid, decoded):
        from PIL import Image, ImageOps
        import sqlite3
        with self.lock:
            paths = [self.paths.get((uid,decoded,True)), self.paths.get((uid,decoded,False)),
                     self.favorites.get((uid,decoded,False))]
        path = next((p for p in paths if p and not p.is_symlink() and p.is_file()), None)
        if not path:
            path = self.favorite_path(uid, decoded)
        if not path:
            return None
        with self.thumb_workers:
            try:
                stat = path.stat()
                stamp = f'{path}:{stat.st_size}:{stat.st_mtime_ns}'
                cache = self.root/'thumbnails.sqlite3'
                try:
                    with closing(sqlite3.connect(cache, timeout=2)) as db:
                        db.execute('CREATE TABLE IF NOT EXISTS thumbs (id INTEGER PRIMARY KEY, stamp TEXT UNIQUE, jpg BLOB)')
                        hit = db.execute('SELECT jpg FROM thumbs WHERE stamp=?',(stamp,)).fetchone()
                        if hit:
                            return hit[0]
                except sqlite3.Error:
                    pass
                with Image.open(path) as image:
                    image.thumbnail((320,320), Image.Resampling.LANCZOS, reducing_gap=2.0)
                    out = io.BytesIO()
                    ImageOps.exif_transpose(image).convert('RGB').save(out,'JPEG',quality=78)
                    data = out.getvalue()
                try:
                    with closing(sqlite3.connect(cache, timeout=2)) as db, db:
                        row = db.execute('INSERT OR IGNORE INTO thumbs(stamp,jpg) VALUES(?,?)',(stamp,data))
                        if row.rowcount and row.lastrowid % 128 == 0:
                            db.execute('DELETE FROM thumbs WHERE id<=?',(row.lastrowid-12000,))
                except sqlite3.Error:
                    pass  # A cache failure must not prevent viewing the image.
                return data
            except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
                return None

    def lookup(self, uid, decoded=False, display=False):
        with self.lock:
            path = self.paths.get((uid, decoded, display)) or self.paths.get((uid, decoded, False))
        if not path or path.is_symlink() or not path.is_file():
            path = self.favorite_path(uid, decoded)
        if path and not path.is_symlink():
            try:
                return path.read_bytes(), path.suffix[1:]
            except FileNotFoundError:
                pass
        return None, 'png'

    def available(self, ids):
        with self.lock:
            return [dict(id=uid, decoded=decoded) for uid in set(ids) for decoded in (False, True)
                    if any(path and not path.is_symlink() and path.is_file()
                               for path in (self.paths.get((uid, decoded, False)), self.favorites.get((uid, decoded, False))))]

    def discard(self, uid):
        with self.lock:
            if uid not in self.temporary:
                return
            for display in (False, True):
                key = (uid, False, display)
                path = self.paths.get(key)
                if path:
                    path.unlink(missing_ok=True)
                    del self.paths[key]
            del self.temporary[uid]

    def retain(self, owner, keep):
        with self.lock:
            for uid, workspace in list(self.temporary.items()):
                if workspace == owner and uid not in keep:
                    self.discard(uid)


class Sessions:
    def __init__(self, runner=generate, decoder=decode_current, outputs=None):
        self.outputs = outputs
        self.output_error = None
        self.lock = threading.RLock()
        self.pause = threading.Event()
        self.records = {}
        self.images = {}
        self.references = {}
        self.sequence = 0
        self.job = dict(state='idle')
        self.runner = runner
        self.decoder = decoder
        self.decode_job = dict(state="idle")

    def persist_image(self, uid, record, owner, decoded=False):
        if self.outputs:
            try:
                self.outputs.save(uid, record, owner, decoded)
            except OSError as exc:
                # A full disk must not discard a successfully sampled latent.
                self.output_error = 'Timeline could not save an image to disk: '+str(exc)
                print('[Timeline]', self.output_error, flush=True)

    @staticmethod
    def public_record(r):
        return {k:v for k,v in r.items() if k not in ('png','decoded_png','image','decoded_image','source_png','display_png','decoded_display_png','infotext','x','schedule','rng','identity','history','dpmpp_history')}

    def status(self):
        with self.lock:
            return dict(protocol=2,output_error=self.output_error,grouped=True,retention=True,
                        progress_record=True,prediction_strength=True,cfg_mix=True,direct_sigma=True,disk_outputs=self.outputs is not None,
                        upscalers=available_upscalers(),images=[dict(id=k) for k in self.images],
                        seed_nodes=True,latent_decode=True,decode_job=self.decode_job.copy(),
                        job=self.job.copy(),records=[self.public_record(r) for r in self.records.values()])

    def save_favorite(self, d):
        uid, decoded = d.get('id'), d.get('decoded', False)
        if not isinstance(uid, str) or not re.fullmatch('[0-9a-f]{32}', uid) or type(decoded) is not bool:
            raise ValueError('Invalid image reference')
        # Capture immutable bytes while locked; disk I/O does not block the sampler.
        with self.lock:
            record = self.images.get(uid) or self.records.get(uid)
            data, fmt = image_response_data(record or {}, decoded)
        if data is None and self.outputs:
            data, fmt = self.outputs.lookup(uid, decoded)
        if data is None:
            raise ValueError('Image expired. Generate or select another image.')
        result = copy_favorite(data, fmt, uid, decoded)
        if self.outputs:
            with self.outputs.lock:
                self.outputs.favorites[uid,decoded,False] = favorite_directory()/result['filename']
        return result

    def command(self, d):
        if d.get('action') == 'indexFolder':
            if not self.outputs:
                raise ValueError('Timeline disk storage is unavailable')
            return self.outputs.index_folder(d)
        if d.get('action') == 'saveFavorite':
            return self.save_favorite(d)
        with self.lock:
            action = d.get('action')
            if action == 'progress':
                # A progress poll needs neither the image inventory nor unrelated grids.
                uid = d.get('id')
                if uid is not None and not isinstance(uid, str):
                    raise ValueError('Invalid progress record')
                record = self.records.get(uid)
                job = {k:self.job[k] for k in ('id','state','step','error') if k in self.job}
                return dict(job=job,decode_job=self.decode_job.copy(),
                            record=self.public_record(record) if record is not None else None)
            if action == 'savedImages' and self.outputs:
                ids = d.get('ids')
                if not isinstance(ids, list) or not all(isinstance(k, str) for k in ids):
                    raise ValueError('Invalid image list')
                return dict(images=self.outputs.available(ids))
            if action == 'pause':
                if self.job.get('id') != d.get('id') or self.job['state'] != 'running':
                    raise ValueError('This run has ended')
                self.pause.set()
                self.job['state']='pausing'
                return self.job.copy()
            if action=='imgInput':return img_input(d.get('key'))
            if action=='controlPreview':return control_preview(d.get('key'))
            if self.job['state'] in ('running','pausing'):
                raise ValueError('Another segment is running')
            if self.decode_job['state']=='running':
                if action=='decode' and d.get('id')==self.decode_job['id']:
                    return self.decode_job.copy()
                raise ValueError('A latent decode is running')
            if action=='controlImage':return control_image(d.get('data'))
            if action=='lumexPreview':return lumex_preview(d)
            if action=='controlDetect':return control_detect(d)
            if action=='panels':
                return forge_panels(d)
            if action=='decode':
                uid=d.get('id')
                record=self.records.get(uid)
                if not record:
                    raise ValueError('Checkpoint expired')
                # The sampler returned the actual latent at sigma zero. Its
                # encoded output already exists, including for Hiresfix.
                if record.get('sigma') == 0 and image_response_data(record)[0] is not None:
                    return dict(id=uid,state='complete',format=record.get('format','png'),reuse_original=True)
                if image_response_data(record,True)[0] is not None:
                    return dict(id=uid,state='complete',format=record.get('decoded_format','png'))
                self.decode_job=dict(id=uid,state='running')
                def decode_work():
                    try:
                        result=self.decoder(record)
                        with self.lock:
                            data,fmt,fallback=result if isinstance(result,tuple) else (result,'png',None)
                            decoded = dict(record, decoded_image=data, decoded_format=fmt, decoded=True)
                            if fallback is not None:decoded['decoded_display_png']=fallback
                            self.persist_image(uid, decoded, record.get('workspace'), decoded=True)
                            record.update(decoded)
                            self.decode_job.update(state='complete',format=fmt)
                    except Exception as exc:
                        with self.lock:
                            self.decode_job.update(state='error',error=str(exc) or type(exc).__name__)
                threading.Thread(target=decode_work,daemon=True).start()
                return self.decode_job.copy()

            if action == 'retain':
                owner=d.get('workspace')
                ids=d.get('ids')
                if not isinstance(owner,str) or not re.fullmatch('[a-z0-9]{8,64}',owner) or not isinstance(ids,list) or not all(isinstance(k,str) for k in ids):
                    raise ValueError('Invalid workspace references')
                self.references[owner]=set(ids).intersection(self.records)
                protected=set().union(*self.references.values())
                if self.outputs:
                    self.outputs.retain(owner, protected.union(ids))
                for key,r in list(self.records.items()):
                    if r.get('workspace')!=owner or key in protected:
                        continue
                    if r.get('image'):
                        self.images[key]={k:r[k] for k in ('image','format','display_png','decoded_image','decoded_format','decoded_display_png') if k in r}
                    del self.records[key]
                while len(self.images)>LIMIT:
                    del self.images[next(iter(self.images))]
                return {}
            if action == 'delete':
                if any(d.get('id') in ids for ids in self.references.values()):
                    raise ValueError('This record is referenced by a workspace')
                if d.get('id') not in self.records:
                    raise ValueError('Unknown checkpoint')
                if self.outputs:self.outputs.discard(d['id'])
                del self.records[d['id']]
                return {}
            if action != 'run' or len(self.records) >= LIMIT:
                raise ValueError('Delete a saved result first (96 maximum) or check the action')
            owner=d.get('workspace')
            if owner is not None and (not isinstance(owner,str) or owner not in self.references):
                raise ValueError('Unknown workspace')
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
            if route:
                route['parts']=continuations(d['route'].get('continuations',[]),route,c,start)
                stop+=sum(len(part['points'])-1 for part,_ in route['parts'])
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
                    self.persist_image(uid, r, owner)
                    with self.lock:
                        history = parent['history'][:] if parent else []
                        history.append(dict(start=start,end=r['step'],config=c))
                        self.sequence += 1
                        r.update(id=uid,workspace=owner,parent=pid,config=c,history=history,number=self.sequence,
                                 source=parent['number'] if parent else None)
                        self.records[uid]=r
                        self.job.update(state='complete' if r.get('position',r['step'])==c['steps'] else 'paused',step=r['step'])
                except Exception as exc:
                    traceback.print_exc()
                    with self.lock:
                        self.job.update(state='error',error=str(exc) or type(exc).__name__)
            threading.Thread(target=work,daemon=True).start()
            return self.job.copy()


def scheduler_grid(data):
    """Read the native grid without starting a generation or drawing noise."""
    from types import SimpleNamespace
    settings = schedule_settings(data)
    from modules import shared, sd_samplers
    from modules.call_queue import queue_lock
    if not queue_lock.acquire(blocking=False):
        raise ValueError('Forge is busy')
    try:
        sd = shared.sd_model
        if not sd or not sd.is_sdxl or sd.is_inpaint:
            raise ValueError('Select a standard SDXL checkpoint in Forge first')
        sampler = sd_samplers.create_sampler(settings['sampler_name'], sd)
        if sampler.config.name != settings['sampler_name']:
            raise ValueError('Forge substituted a different sampler')
        # Timeline runs each pass as its own txt2img request. Strength is
        # applied to this full grid in the editor just as it is in segment().
        request = SimpleNamespace(sd_model=sd, is_hr_pass=False, scheduler=settings['scheduler'],
                                  sampler_noise_scheduler_override=None, extra_generation_params={})
        grid = sampler.get_sigmas(request, settings['steps']).detach().cpu().tolist()
        if (len(grid) != settings['steps']+1 or grid[-1] != 0 or
                not all(math.isfinite(x) and x >= 0 for x in grid) or
                any(a < b for a, b in zip(grid, grid[1:]))):
            raise ValueError('Unexpected Forge sigma schedule')
        return {'grid': grid}
    finally:
        queue_lock.release()


def mount(demo, app):
    QUICK_CONTROLS.clear()
    for component in getattr(demo,'blocks',{}).values():
        element = getattr(component,'elem_id',None)
        if isinstance(element,str) and element.startswith('setting_') and getattr(component,'visible',True):
            QUICK_CONTROLS[element[8:]]=component
    from fastapi import HTTPException, Request, Response
    key = Path.home()/'.rin-forge-timeline-key'
    if not key.exists():
        with os.fdopen(os.open(key,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600),'w') as f:
            f.write(secrets.token_hex(32))
    token = key.read_text().strip()
    if len(token)!=64:
        raise RuntimeError('Invalid timeline key')
    sessions = Sessions()
    try:
        sessions.outputs = TimelineOutputs(Path.home()/'.rin-forge-timeline'/'outputs')
    except OSError as exc:
        sessions.output_error = 'Timeline output storage unavailable: '+str(exc)
        print('[Timeline]', sessions.output_error, flush=True)

    @app.api_route(PREFIX+'/{op}', methods=['GET','POST'])
    async def bridge(op: str, request: Request):
        if not secrets.compare_digest(request.headers.get('x-timeline-key',''),token):
            raise HTTPException(403,'Invalid bridge key')
        if request.method=='GET':
            if op=='state':
                return sessions.status()
            thumb = re.fullmatch(r'thumb-([a-f0-9]{32})(-latent)?',op)
            if thumb and sessions.outputs:
                from starlette.concurrency import run_in_threadpool
                data = await run_in_threadpool(sessions.outputs.thumbnail, thumb[1], bool(thumb[2]))
                if not data:
                    raise HTTPException(404,'Thumbnail unavailable')
                return Response(data,media_type='image/jpeg')
            display=op.endswith('-display')
            key=op.removesuffix('-display')
            decoded=key.endswith('-latent')
            key=key.removesuffix('-latent')
            data=None
            with sessions.lock:
                if key in sessions.images:
                    data,fmt=image_response_data(sessions.images[key],decoded,display)
                elif key in sessions.records:
                    data,fmt=image_response_data(sessions.records[key],decoded,display)
            if data is None:
                from starlette.concurrency import run_in_threadpool
                data,fmt=await run_in_threadpool(sessions.outputs.lookup,key,decoded,display)
            if data is not None:
                return Response(data,media_type=IMAGE_TYPES[fmt],headers={
                    'Content-Disposition':f'inline; filename="timeline-{key}'+('-latent' if decoded else '')+('-display' if display else '')+'.'+fmt+'"'})
        if request.method=='POST' and op=='metadata':
            if request.headers.get('content-type','').split(';')[0]!='application/octet-stream':
                raise HTTPException(415,'Expected image bytes')
            data=bytearray()
            async for chunk in request.stream():
                if len(data)+len(chunk)>32*1024*1024:
                    raise HTTPException(413,'Choose an image up to 32 MiB')
                data.extend(chunk)
            try:
                from starlette.concurrency import run_in_threadpool
                return await run_in_threadpool(image_metadata,data)
            except ValueError as exc:
                raise HTTPException(400,str(exc))
        if request.method=='POST' and op=='command':
            try:
                payload=await request.json()
                if isinstance(payload,dict):
                    if payload.get('action') == 'schedulerGrid':
                        from starlette.concurrency import run_in_threadpool
                        return await run_in_threadpool(scheduler_grid, payload)
                    if payload.get('action') in ('saveFavorite', 'indexFolder'):
                        from starlette.concurrency import run_in_threadpool
                        return await run_in_threadpool(sessions.command,payload)
                    return sessions.command(payload)
            except (ValueError,TypeError) as exc:
                raise HTTPException(400,str(exc))
        raise HTTPException(404,'Unknown operation')
    print('[Timeline] Bridge ready. Run companion.py in', ROOT)


if __name__ != '__main__':
    from modules import script_callbacks
    script_callbacks.on_app_started(mount)
