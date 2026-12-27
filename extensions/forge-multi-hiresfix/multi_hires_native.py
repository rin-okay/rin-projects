"""Conservative adapter for native Forge script arguments in portable recipes."""
import base64
import io
import json
import math
from urllib.parse import quote, unquote

import multi_hires_sampler as sampler

MODEL_FIELDS = ('module','model','weight','resize_mode','processor_res','threshold_a',
                'threshold_b','guidance_start','guidance_end','pixel_perfect','control_mode')
DEFAULTS = dict(module='None', model='None', weight=1., resize_mode='Crop and Resize',
                processor_res=-1, threshold_a=-1, threshold_b=-1, guidance_start=0.,
                guidance_end=1., pixel_perfect=False, control_mode='Balanced')


def value(unit, name, default=None):
    return unit.get(name,default) if isinstance(unit,dict) else getattr(unit,name,default)


def enum(v):
    return getattr(v,'value',v)


def inactive(v):
    return v is None or v is False or (isinstance(v,(str,tuple,list,dict)) and not v)


def equal(a,b):
    try:
        return bool(a==b)
    except (TypeError,ValueError):
        return False


def active_mask(mask):
    if mask is None:return False
    import numpy as np
    a=np.asarray(mask)
    if a.ndim==3 and a.shape[-1]==4:a=a[...,3]
    return bool(a.size and np.any(a))


def unit_route(raw, vary, seed):
    from PIL import Image
    import numpy as np
    from lib_controlnet.external_code import ControlNetUnit
    if isinstance(raw,dict):
        raw=ControlNetUnit(**raw)
    # Retain only the standard single-image adapter. Other input modes,
    # masks, and advanced unit parameters need their own integration.
    mode=enum(value(raw,'input_mode','simple'))
    if str(mode).lower() not in ('simple','0','inputmode.simple'):
        raise ValueError('Portable ControlNet requires a single reference image')
    defaults=ControlNetUnit()
    known=set(MODEL_FIELDS)|{'enabled','image','image_fg','hr_option','type_filter','input_mode',
                            'save_detected_map'}
    for name,v in vars(raw).items():
        if name.startswith('_') or name in known:continue
        if name in ('mask','effective_region_mask','image_mask'):
            if active_mask(v):raise ValueError('Portable ControlNet does not support masks')
        elif not equal(v,value(defaults,name)) and not inactive(v):
            raise ValueError('Unsupported portable ControlNet option: '+name)
    image=value(raw,'image')
    mask=value(raw,'image_fg')
    if isinstance(image,dict):
        if active_mask(image.get('mask')):raise ValueError('Portable ControlNet does not support masks')
        image=image.get('image')
    if active_mask(mask):raise ValueError('Portable ControlNet does not support masks')
    if image is None:raise ValueError('Attach the original ControlNet reference before generating a portable recipe')
    if isinstance(image,Image.Image):
        im=image.convert('RGB')
    else:
        a=np.asarray(image)
        if a.ndim not in (2,3) or a.dtype!=np.uint8:
            raise ValueError('Portable ControlNet requires decoded 8-bit reference pixels')
        im=Image.fromarray(a).convert('RGB')
    if im.width*im.height>16777216:raise ValueError('ControlNet reference exceeds 16 megapixels')
    out=io.BytesIO();im.save(out,'PNG')
    key=sampler.control_image(base64.b64encode(out.getvalue()).decode('ascii'))['key']
    u={k:enum(value(raw,k,d)) for k,d in DEFAULTS.items()}
    for k,choices in [('resize_mode',('Just Resize','Crop and Resize','Resize and Fill')),
                      ('control_mode',('Balanced','My prompt is more important','ControlNet is more important'))]:
        if type(u[k]) is int and 0<=u[k]<len(choices):u[k]=choices[u[k]]
    if type(vary) is not bool or type(seed) not in (int,float) or not math.isfinite(seed) or int(seed)!=seed:
        raise ValueError('Invalid ControlNet Seed Tools options')
    u.update(key=key,enabled=True,exact=False,seed=int(seed),vary_seed=vary,
             type_filter=enum(value(raw,'type_filter','All') or 'All'))
    hr=enum(value(raw,'hr_option','Both'))
    if type(hr) is int and 0<=hr<=2:hr=('Both','Low res only','High res only')[hr]
    if hr not in ('Both','Low res only','High res only'):
        raise ValueError('Unsupported native ControlNet hires option')
    return u,hr


def native_controls(script, args):
    from lib_controlnet.external_code import ControlNetUnit
    core=[]
    for a in args:
        if isinstance(a,ControlNetUnit) or isinstance(a,dict) and ('enabled' in a or 'module' in a):
            core.append(a)
        else:break
    extra=args[len(core):]
    if not core:
        if any(not inactive(a) for a in args):raise ValueError('Unrecognized native ControlNet arguments')
        return []
    if extra and (not getattr(script,'_seedtools_patched',False) or len(extra)!=2*len(core)):
        raise ValueError('Unrecognized ControlNet Seed Tools arguments')
    return [unit_route(u,*(extra[2*i:2*i+2] if extra else (False,-1)))
            for i,u in enumerate(core) if value(u,'enabled',True)]


def native_options(p, count, own_script):
    runner=getattr(p,'scripts',None)
    args=list(getattr(p,'script_args',()) or ())
    selected=args[0] if args else 0
    if selected:
        scripts=getattr(runner,'selectable_scripts',())
        if type(selected) is not int or not 1<=selected<=len(scripts) or not isinstance(scripts[selected-1],own_script):
            raise ValueError('Portable Timeline recipes cannot run another selectable Forge script')
    params=getattr(p,'extra_generation_params',{}) or {}
    supplement=params.get('Timeline ControlNet') or params.get('ControlNet Timeline')
    recorded=None
    if supplement:
        try:
            recorded=json.loads(unquote(supplement))
            if not isinstance(recorded,list) or len(recorded)!=count or any(
                    v is not None and not isinstance(v,dict) for v in recorded):raise ValueError()
        except (ValueError,TypeError) as exc:raise ValueError('Invalid portable ControlNet metadata') from exc
    controls=[]
    panels={}
    for script in getattr(runner,'alwayson_scripts',()):
        start,end=getattr(script,'args_from',0),getattr(script,'args_to',0)
        if end<=start:continue
        vals=args[start:end]
        name=getattr(script,'name',None) or type(script).__name__
        if type(script).__name__=='ControlNetForForgeOfficial':
            if vals and recorded is None:controls.extend(native_controls(script,vals))
            continue
        if not vals or all(inactive(v) for v in vals):continue
        fields=list(getattr(script,'controls',()) or getattr(runner,'inputs',())[start:end])
        # An explicit enabled checkbox is authoritative even when its default
        # is true. Don't mistake ordinary disabled sliders for enabled scripts.
        flag=next((i for i,f in enumerate(fields) if type(f).__name__.lower()=='checkbox'
                   and (str(getattr(f,'label','')).strip().lower() in ('enable','enabled','active')
                        or str(getattr(f,'label','')).strip().lower().startswith('enable '))),None)
        if flag is not None and flag<len(vals) and vals[flag] is False:continue
        defaults=[getattr(f,'value',None) for f in fields]
        changed=len(vals)!=len(defaults) or any(not equal(a,b) for a,b in zip(vals,defaults))
        enabled=flag is not None and flag<len(vals) and vals[flag] is True
        if not changed and not enabled:continue
        # The Timeline panel adapter supports scalar, round-trippable options.
        # Other lifecycle-dependent extensions must be explicitly rejected.
        from modules import scripts as forge_scripts
        for hook in ('process_before_every_sampling','process_after_every_sampling','postprocess_after_every_sampling'):
            method=getattr(script,hook,None)
            if method is not None and getattr(method,'__func__',method) is not getattr(forge_scripts.Script,hook,None):
                raise ValueError('Unsupported sampling hook in portable Forge extension: '+name)
        supported=next((panel for s,panel in sampler.extension_panels(runner) if s is script),None)
        if supported and len(vals)==len(supported['fields']) and all(
                sampler.valid_panel_value(f,v) for f,v in zip(supported['fields'],vals)):
            panels[supported['name']]=list(vals)
        else:
            raise ValueError('Unsupported active Forge extension in portable recipe: '+name)
    per_pass=[None]*count
    for u,hr in controls:
        for i in range(count):
            if count>1 and (i==0 and hr=='High res only' or i>0 and hr=='Low res only'):continue
            if per_pass[i] is not None:raise ValueError('Portable Timeline supports one ControlNet unit per pass')
            per_pass[i]=dict(u)
    # API callers may retain the original supplement. Prefer that exact
    # schedule/reference over percent-only native UI values.
    if recorded is not None:
        per_pass=recorded
    elif any(str(k).startswith('ControlNet ') and str(k)[11:].isdigit() for k in params) and not any(per_pass):
        raise ValueError('Attach the original ControlNet reference before replaying this recipe')
    # Validate all units before any sampling, including missing saved inputs.
    for u in per_pass:
        if u is not None:sampler.control_args(u)
    return per_pass,panels


def control_fields(controls):
    """Native first-two-pass fields and the complete Timeline supplement."""
    if not any(controls):return {}
    fields={}
    base=controls[0];hires=controls[1] if len(controls)>1 else None
    units=[]
    if base:units.append((base,'Both' if len(controls)==1 or base==hires else 'Low res only'))
    if hires and hires!=base:units.append((hires,'High res only'))
    for i,(u,hr) in enumerate(units):
        props={k:u[k] for k in MODEL_FIELDS if k in u and u[k]!=-1}
        props['hr_option']=hr
        fields[f'ControlNet {i}']=', '.join(k.replace('_',' ').title()+': '+str(v) for k,v in props.items())
        if u.get('vary_seed') or u.get('seed',-1)!=-1:
            fields[f'CN Seed Tools {i} Vary']=str(bool(u.get('vary_seed')))
            fields[f'CN Seed Tools {i} Base']=str(u.get('seed',-1))
    fields['Timeline ControlNet']=quote(json.dumps(controls,separators=(',',':')),safe='')
    return fields
