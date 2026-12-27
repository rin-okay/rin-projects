"""Run a portable Timeline prompt from Forge Neo, without the companion."""
import base64
import functools
import io
import secrets
import sys
import threading
from pathlib import Path

from modules import images, processing, script_callbacks, scripts, shared

ROOT=Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:sys.path.insert(0,str(ROOT))
from multi_hires_core import compile_recipe, portable_prompt, tags, img_source, mask
import multi_hires_sampler as sampler
from multi_hires_native import native_options, control_fields

_LOCAL=threading.local()
MARKER='_rin_multi_hiresfix'

def tagged(p):
    prompt=getattr(p,'prompt','')
    if not isinstance(prompt,str):return False
    # These instructions are not supported by the older native reset/hires
    # parsers. Keep untagged jobs and basic native tags on their existing path.
    if '<tlimg2img:' in mask(prompt).lower():return True
    return any(kind in ('seed','fix') or
               (kind in ('reset','rewind') and any(v.strip().startswith(('seed=','steps=')) for v in body.split(':')[2:]))
               for si,kind,body,_ in tags(prompt))


def is_img2img(p):
    return isinstance(p,getattr(processing,'StableDiffusionProcessingImg2Img',()))


def source_for(p,ref):
    """Prefer the hashed original, never the generated output sent to img2img."""
    if is_img2img(p) and (getattr(p,'image_mask',None) is not None or getattr(p,'mask',None) is not None):
        raise ValueError('Portable Timeline img2img does not support inpainting')
    if ref:
        try:
            data=sampler.saved_img_bytes(ref['key'])
        except ValueError:
            # A different PC can use the original supplied to native img2img.
            # Confirm decoded pixels, because Forge has already decoded uploads.
            data=None
        if data is not None:
            if sampler.input_pixel_key(data)!=ref['pixels']:raise ValueError('Portable img2img source pixels do not match metadata')
            return data,ref['strength'],ref['resize'],ref['mode']
    if not is_img2img(p):
        if ref:raise ValueError('Portable img2img source missing. Attach the original input in img2img and import this metadata.')
        return None,1.,'crop','pixels'
    if len(getattr(p,'init_images',[]) or [])!=1:
        raise ValueError('Attach exactly one original img2img source')
    image=p.init_images[0]
    if image.width*image.height>20000000:raise ValueError('Image exceeds 20 megapixels')
    from PIL import ImageOps
    out=io.BytesIO();ImageOps.exif_transpose(image).convert('RGB').save(out,'PNG');data=out.getvalue()
    if ref:
        if sampler.input_pixel_key(data)!=ref['pixels']:raise ValueError('The attached img2img input is not the original recorded source')
        return data,ref['strength'],ref['resize'],ref['mode']
    # Legacy metadata predated the portable tag and used latent-sized input.
    return data,float(p.denoising_strength),{0:'stretch',1:'crop',2:'fit'}.get(p.resize_mode,'crop'),'latent'


def first_hires(p):
    if not getattr(p,'enable_hr',False):return None
    if getattr(p,'hr_resize_x',0) or getattr(p,'hr_resize_y',0):
        raise ValueError('Use an upscale factor rather than native explicit hires resize')
    return dict(scale=float(p.hr_scale),strength=float(p.denoising_strength),
                steps=int(p.hr_second_pass_steps or p.steps),cfg=float(getattr(p,'hr_cfg',p.cfg_scale)),
                upscaler=p.hr_upscaler or 'Latent')

def base_config(p):
    if getattr(p,'batch_size',1)!=1 or getattr(p,'n_iter',1)!=1:
        raise ValueError('Multi-Hiresfix currently supports one image at a time')
    if not isinstance(p,processing.StableDiffusionProcessingTxt2Img) and not is_img2img(p):
        raise ValueError('Portable Timeline requires txt2img or img2img')
    if not isinstance(p.prompt,str) or not isinstance(p.negative_prompt,str):
        raise ValueError('Multi-Hiresfix requires text prompts')
    if getattr(p,'subseed_strength',0) or any(getattr(p,k,0)>0 for k in ('seed_resize_from_w','seed_resize_from_h')):
        raise ValueError('Variation seeds and seed resizing are not supported')
    if any(x not in ('','None','none') for x in (getattr(p,'styles',[]) or [])):
        raise ValueError('Expand prompt styles into the prompt before using this recipe')
    if any(getattr(shared.opts,k,None)!=v for k,v in (getattr(p,'override_settings',{}) or {}).items()):
        raise ValueError('Apply override settings in Forge before starting this recipe')
    seed=int(p.seed)
    if seed==-1:seed=secrets.randbelow(2**32)
    return sampler.config(dict(prompt=' ',negative_prompt='',seed=seed,steps=int(p.steps),
        width=int(p.width),height=int(p.height),cfg_scale=float(p.cfg_scale),
        sampler_name=p.sampler_name,scheduler=p.scheduler))

def recipe_info(base,prompt,negative,hrprompt,hrnegative,passes,through,total,img_strength=None):
    fields={'Steps':str(base['steps']),'CFG scale':str(base['cfg_scale']),'Seed':str(base['seed']),
            'Size':str(base['width'])+'x'+str(base['height']),'Sampler':base['sampler_name'],'Schedule type':base['scheduler']}
    if through:
        h=passes[0]
        fields.update({'Hires upscale':str(h['scale']),'Hires steps':str(h['steps']),
                       'Hires CFG Scale':str(h['cfg']),'Denoising strength':str(h['strength']),'Hires upscaler':h['upscaler']})
        if hrprompt:fields['Hires prompt']=hrprompt
        if hrnegative:fields['Hires negative prompt']=hrnegative
    if img_strength is not None:
        fields['Img2img denoising strength' if through else 'Denoising strength']=str(img_strength)
    resets=' '.join(raw for si,kind,_,raw in tags(prompt) if not si and kind in ('reset','rewind'))
    return dict(prompt=portable_prompt(prompt,passes,through),negative=negative,cfg=base['cfg_scale'],
                tags=resets,total=total,fields=fields)

def groups(segments):
    # Match the companion: CFG-only changes can share one Forge request;
    # a change in conditioning needs a fresh processing request.
    group=[]
    for part in segments:
        fixed={k:v for k,v in part['config'].items() if k!='cfg_scale'}
        if group and fixed!={k:v for k,v in group[0]['config'].items() if k!='cfg_scale'}:
            yield group;group=[]
        group.append(part)
    if group:yield group

def run_tagged(p):
    base=base_config(p)
    prompt=p.prompt;negative=p.negative_prompt
    hrprompt=getattr(p,'hr_prompt','') or '';hrnegative=getattr(p,'hr_negative_prompt','') or ''
    data,strength,resize,mode=source_for(p,img_source(prompt))
    native_first=None if data is not None or any(si==1 and kind=='fix' for si,kind,_,_ in tags(prompt)) else first_hires(p)
    passes=compile_recipe(base,prompt,negative,hrprompt,hrnegative,native_first,base_strength=strength,base_img=data is not None)
    hires=[st for st,_ in passes[1:]]
    controls,panels=native_options(p,len(passes),Script)
    if data is None and not hires and not tagged(p):raise ValueError('Add a portable Timeline tag or select an img2img source')
    base_total=passes[0][1][0]['route']['total']
    previous=None;completed=None
    pause=threading.Event()
    for si,(st,segments) in enumerate(passes):
        source=previous;parent=None
        for group in groups(segments):
            if shared.state.interrupted or shared.state.skipped:raise RuntimeError('Multi-Hiresfix interrupted')
            first=group[0];c=sampler.config(first['config'])
            raw=dict(first['route'],recipe=recipe_info(base,prompt,negative,hrprompt,hrnegative,hires,si,base_total,strength if data is not None else None))
            raw['recipe']['fields'].update(control_fields(controls[:si+1]))
            if controls[si]:raw['control']=controls[si]
            if panels:raw['panels']=dict(scripts=panels,img2img=is_img2img(p))
            if si==0 and parent is None and data is not None:
                raw.update(image=base64.b64encode(data).decode('ascii'),resize=resize,upscaler='Latent' if mode=='latent' else '')
            route=sampler.route_options({'route':raw},c,parent)
            if si and parent is None:
                if source is None or source['sigma']!=0:raise ValueError('Expected a completed hires source')
                route['source']=source
            start=parent['step'] if parent else 0
            route['parts']=sampler.continuations([dict(route=g['route'],cfg=g['config']['cfg_scale']) for g in group[1:]],route,c,start)
            stop=start+sum(len(g['route']['points'])-1 for g in group)
            def progress(_):
                if shared.state.interrupted or shared.state.skipped:pause.set()
            result=sampler.generate(c,parent,stop,pause,progress,route,forge_job=True)
            completed=result.pop('processed')
            if result['step']!=stop or pause.is_set():raise RuntimeError('Multi-Hiresfix interrupted')
            result['history']=(parent['history'] if parent else [])+[dict(start=start,end=stop,config=c)]
            parent=result
        previous=parent
    if completed is None or previous['sigma']!=0:raise RuntimeError('No completed Multi-Hiresfix image')
    infotext=previous['infotext']
    recipe=recipe_info(base,prompt,negative,hrprompt,hrnegative,hires,len(hires),base_total,strength if data is not None else None)
    image=completed.images[0]
    image.info['parameters']=infotext
    completed.infotexts=[infotext]
    completed.info=infotext
    completed.index_of_first_image=0
    completed.all_prompts=[recipe['prompt']]
    completed.all_negative_prompts=[negative]
    completed.all_seeds=[base['seed']]
    completed.prompt=recipe['prompt'];completed.negative_prompt=negative;completed.seed=base['seed']
    if not getattr(p,'do_not_save_samples',False) and shared.opts.samples_save:
        images.save_image(image,p.outpath_samples,'',seed=base['seed'],prompt=recipe['prompt'],
                          extension=shared.opts.samples_format,info=infotext,p=p)
    return completed

def wrap_entry(module):
    original=module.process_images
    if getattr(original,MARKER,False):return
    @functools.wraps(original)
    def dispatch(p,*args,**kwargs):
        """Forge UI/API owns the queue; never acquire it recursively."""
        if getattr(_LOCAL,'active',False) or not tagged(p):
            return original(p,*args,**kwargs)
        _LOCAL.active=True
        try:return run_tagged(p)
        finally:_LOCAL.active=False
    setattr(dispatch,MARKER,True)
    module.process_images=dispatch
    _PATCHED.append((module,original,dispatch))


_PATCHED=[]
wrap_entry(processing)


def patch_entry_aliases(*_):
    # Neo 2.33's API and img2img capture process_images by value before the
    # extension is loaded. Patch those public entry points after app startup.
    for name in ('modules.api.api','modules.img2img','modules.txt2img'):
        module=sys.modules.get(name)
        if module is not None and callable(getattr(module,'process_images',None)):
            wrap_entry(module)


patch_entry_aliases()
if getattr(script_callbacks,'on_app_started',None):
    script_callbacks.on_app_started(patch_entry_aliases)


def unload():
    for module,original,wrapped in reversed(_PATCHED):
        if module.process_images is wrapped:module.process_images=original
    _PATCHED.clear()


script_callbacks.on_script_unloaded(unload)


class Script(scripts.Script):
    def title(self):return 'Multi-Hiresfix (portable Timeline tags)'
    def show(self,is_img2img):return True
    def ui(self,is_img2img):return []
    def run(self,p,*args):
        if not tagged(p) and not is_img2img(p):raise ValueError('Add a portable Timeline tag to the positive prompt')
        if getattr(_LOCAL,'active',False):raise RuntimeError('Recursive Multi-Hiresfix')
        _LOCAL.active=True
        try:return run_tagged(p)
        finally:_LOCAL.active=False
