"""Run a portable Timeline prompt from Forge Neo, without the companion."""
import functools
import secrets
import sys
import threading
from pathlib import Path

from modules import images, processing, script_callbacks, scripts, shared

ROOT=Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:sys.path.insert(0,str(ROOT))
from multi_hires_core import compile_recipe, portable_prompt, tags
import multi_hires_sampler as sampler

_LOCAL=threading.local()
MARKER='_rin_multi_hiresfix'

def tagged(p):
    prompt=getattr(p,'prompt','')
    return isinstance(prompt,str) and any(kind=='fix' and si for si,kind,_,_ in tags(prompt))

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
    if not isinstance(p,processing.StableDiffusionProcessingTxt2Img):
        raise ValueError('Numbered Hiresfix currently supports txt2img recipes only')
    if not isinstance(p.prompt,str) or not isinstance(p.negative_prompt,str):
        raise ValueError('Multi-Hiresfix requires text prompts')
    if getattr(p,'subseed_strength',0) or any(getattr(p,k,0)>0 for k in ('seed_resize_from_w','seed_resize_from_h')):
        raise ValueError('Variation seeds and seed resizing are not supported')
    if any(x not in ('','None','none') for x in (getattr(p,'styles',[]) or [])):
        raise ValueError('Expand prompt styles into the prompt before using this recipe')
    if getattr(p,'override_settings',{}):
        raise ValueError('Apply override settings in Forge before starting this recipe')
    seed=int(p.seed)
    if seed==-1:seed=secrets.randbelow(2**32)
    return sampler.config(dict(prompt=' ',negative_prompt='',seed=seed,steps=int(p.steps),
        width=int(p.width),height=int(p.height),cfg_scale=float(p.cfg_scale),
        sampler_name=p.sampler_name,scheduler=p.scheduler))

def recipe_info(base,prompt,negative,hrprompt,hrnegative,passes,through,total):
    fields={'Steps':str(base['steps']),'CFG scale':str(base['cfg_scale']),'Seed':str(base['seed']),
            'Size':str(base['width'])+'x'+str(base['height']),'Sampler':base['sampler_name'],'Schedule type':base['scheduler']}
    if through:
        h=passes[0]
        fields.update({'Hires upscale':str(h['scale']),'Hires steps':str(h['steps']),
                       'Hires CFG Scale':str(h['cfg']),'Denoising strength':str(h['strength']),'Hires upscaler':h['upscaler']})
        if hrprompt:fields['Hires prompt']=hrprompt
        if hrnegative:fields['Hires negative prompt']=hrnegative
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
    native_first=None if any(si==1 and kind=='fix' for si,kind,_,_ in tags(prompt)) else first_hires(p)
    passes=compile_recipe(base,prompt,negative,hrprompt,hrnegative,native_first)
    hires=[st for st,_ in passes[1:]]
    if not hires:raise ValueError('No Hiresfix passes found')
    base_total=passes[0][1][0]['route']['total']
    previous=None;completed=None
    pause=threading.Event()
    for si,(st,segments) in enumerate(passes):
        source=previous;parent=None
        for group in groups(segments):
            if shared.state.interrupted or shared.state.skipped:raise RuntimeError('Multi-Hiresfix interrupted')
            first=group[0];c=sampler.config(first['config'])
            raw=dict(first['route'],recipe=recipe_info(base,prompt,negative,hrprompt,hrnegative,hires,si,base_total))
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
    recipe=recipe_info(base,prompt,negative,hrprompt,hrnegative,hires,len(hires),base_total)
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

def dispatch(p,*args,**kwargs):
    """Tagged native txt2img requests use the same sampler as Timeline.
    The Forge UI/API owns the queue and shared state; no nested queue lock.
    """
    if getattr(_LOCAL,'active',False) or not tagged(p):
        return _original(p,*args,**kwargs)
    _LOCAL.active=True
    try:return run_tagged(p)
    finally:_LOCAL.active=False

_original=processing.process_images
# Standard Forge txt2img/API calls processing.process_images. Keep a selectable
# script as a fallback for installations that captured an earlier function alias.
if not getattr(_original,MARKER,False):
    dispatch=functools.wraps(_original)(dispatch)
    setattr(dispatch,MARKER,True)
    processing.process_images=dispatch

def unload():
    if processing.process_images is dispatch:processing.process_images=_original

script_callbacks.on_script_unloaded(unload)

class Script(scripts.Script):
    def title(self):return 'Multi-Hiresfix (portable Timeline tags)'
    def show(self,is_img2img):return not is_img2img
    def ui(self,is_img2img):return []
    def run(self,p,*args):
        if not tagged(p):raise ValueError('Add numbered Hiresfix tags to the positive prompt')
        if getattr(_LOCAL,'active',False):raise RuntimeError('Recursive Multi-Hiresfix')
        _LOCAL.active=True
        try:return run_tagged(p)
        finally:_LOCAL.active=False
