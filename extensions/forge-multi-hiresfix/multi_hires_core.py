"""Portable numbered Forge Timeline tags; no Forge imports needed to compile."""
import math
import re
from urllib.parse import quote, unquote

TAG = re.compile(r'<(?P<name>(?:hr\d*fix|(?:hr\d*)?(?:reset|rewind|seed|cfg|lumrange)|lumex))\s*:\s*(?P<body>[^<>]*)>', re.I)
FIX = re.compile(r'hr(\d*)fix$', re.I)
COMMENTS = re.compile(r'\\.|/\*[\s\S]*?(?:\*/|$)|//[^\r\n]*|#[^\r\n]*')
MAX_PASSES = 32
IMG_TAG = re.compile(r'<tlimg2img:([a-f0-9]{64}):([a-f0-9]{64}):([0-9.]+):(crop|fit|stretch):(pixels|latent)>',re.I)


def img_source(text):
    found=list(IMG_TAG.finditer(mask(text)))
    if len(found)>1 or len(found)!=len(re.findall(r'<tlimg2img:',mask(text),re.I)):
        raise ValueError('Invalid or duplicate portable img2img source tag')
    if not found:return None
    key,pixels,strength,resize,mode=found[0].groups()
    strength=float(strength)
    if not .01<=strength<=1:raise ValueError('Invalid portable img2img denoising strength')
    return dict(key=key.lower(),pixels=pixels.lower(),strength=strength,resize=resize.lower(),mode=mode.lower())


def mask(text):
    return COMMENTS.sub(lambda m: m[0] if m[0].startswith('\\') else re.sub(r'[^\r\n]', ' ', m[0]), text or '')

def tags(text):
    for m in TAG.finditer(mask(text)):
        name=m['name'].lower()
        prefix=re.match(r'hr(\d*)',name)
        si=int(prefix[1] or 1) if prefix else 0
        kind=name[prefix.end():] if prefix else name
        yield si,kind,m['body'].strip(),m[0]

def clean(text):
    return IMG_TAG.sub('',TAG.sub('',mask(text))).strip()

def hires_passes(prompt, first=None):
    found={}
    for si,kind,body,_ in tags(prompt):
        if kind!='fix':continue
        if not 1<=si<=MAX_PASSES or si in found:raise ValueError('Invalid or duplicate Hiresfix pass '+str(si))
        fields=body.split(':')
        if len(fields)<4:raise ValueError('Hiresfix requires upscale:strength:steps:cfg')
        scale,strength,steps,cfg=map(float,fields[:4])
        if not 1<=scale<=8 or not .01<=strength<=1 or not 1<=steps<=300 or not steps.is_integer() or not 0<=cfg<=30:
            raise ValueError('Invalid Hiresfix settings')
        st=dict(scale=scale,strength=strength,steps=int(steps),cfg=cfg,upscaler='Latent')
        for option in fields[4:]:
            key,sep,value=option.partition('=')
            if key=='upscaler' and sep and value:st[key]=unquote(value)
            elif key=='sampler' and unquote(value) in ('Euler','Euler a','DPM++ 2M'):st[key]=unquote(value)
            elif key=='scheduler' and unquote(value) in ('Automatic','Karras','Exponential','Normal','Simple','SGM Uniform'):st[key]=unquote(value)
            elif key=='seed' and sep and value.isdigit() and 0<=int(value)<=4294967295:st[key]=int(value)
            else:raise ValueError('Invalid Hiresfix option '+option)
        found[si]=st
    if not found:return [first] if first else []
    if 1 not in found and first:found[1]=first
    if set(found)!=set(range(1,max(found)+1)):raise ValueError('Missing numbered Hiresfix pass')
    return [found[i] for i in sorted(found)]

def canonical_tag(si,st):
    vals=[format(st[k],'.15g') for k in ('scale','strength','steps','cfg')]
    overrides=''.join(':'+key+'='+quote(st[key],safe='') for key in ('sampler','scheduler') if key in st)
    return '<hr'+str(si)+'fix:'+':'.join(vals)+':upscaler='+quote(st['upscaler'],safe="~!*'()")+overrides+((':seed='+str(st['seed'])) if 'seed' in st else '')+'>'

def portable_prompt(prompt, passes, through):
    # Keep tags for the executed pass prefix. The same literal instructions
    # are usable by the companion and the native Forge selectable script.
    masked=mask(prompt)
    for m in reversed(list(TAG.finditer(masked))):
        name=m['name'].lower();p=re.match(r'hr(\d*)',name)
        if name.endswith('fix') or p and int(p[1] or 1)>through:
            prompt=prompt[:m.start()]+prompt[m.end():]
    return prompt.rstrip()+('\n'+' '.join(canonical_tag(i,st) for i,st in enumerate(passes[:through],1)) if through else '')

def position(raw,n):
    v=float(raw)
    if not math.isfinite(v):raise ValueError('Invalid scheduler position')
    return min(n,max(0,math.floor((v*n if '.' in raw and v<=1 else v)+.5)))

def sigma(st,p,scheduler):
    n=st['steps']
    if p>=n:return 0.
    frac=1-st['strength']+st['strength']*p/n
    hi,lo=14.614,.0292
    if 'karras' in scheduler.lower():
        return (hi**(1/7)+frac*(lo**(1/7)-hi**(1/7)))**7
    if 'exponential' in scheduler.lower():return hi*(lo/hi)**frac
    return hi*(lo/hi)**(frac**1.4)

def target(raw,st,at,scheduler):
    n=st['steps']
    if raw.lower().startswith('abs'):
        v=raw[3:];strength=float(v.rstrip('%'))/(100 if v.endswith('%') else 1)
        return math.floor(n*(1-strength/max(.001,st['strength']))+.5)
    if raw.endswith('%'):
        v=max(0,min(1,float(raw[:-1])/100))
        goal=sigma(st,at,scheduler)+v*(sigma(st,0,scheduler)-sigma(st,at,scheduler))
        return min(range(at+1),key=lambda i:abs(sigma(st,i,scheduler)-goal))
    return position(raw,n)

def pass_events(prompt,hrprompt,si,st,scheduler):
    main=[(kind,body,raw) for index,kind,body,raw in tags(prompt) if index==si and kind!='fix']
    if si and hrprompt:
        remaining=[r for _,_,r in main]
        for index,kind,body,raw in tags(hrprompt):
            if index!=si or kind=='fix':continue
            if raw in remaining:remaining.remove(raw)
            else:main.append((kind,body,raw))
    nodes=[];cfg=None
    for kind,body,raw in main:
        if kind=='cfg':cfg=body;continue
        parts=body.split(':')
        if kind=='seed':
            if len(parts)!=2 or not parts[0].strip().isdigit() or not 0<=int(parts[0])<=4294967295:raise ValueError('Invalid seed tag: '+raw)
            nodes.append(dict(kind='seed',at=position(parts[1].strip(),st['steps']),value=int(parts[0])))
        elif kind in ('reset','rewind'):
            if len(parts)<2:raise ValueError('Invalid reset tag: '+raw)
            at=position(parts[0].strip(),st['steps']);t=parts[1].strip()
            options=[v.strip() for v in parts[2:]]
            mode=options.pop(0) if options and options[0] in ('matched','exact','shared') else ('exact' if t.lower().startswith('abs') else 'matched')
            if t.lower().startswith('sigma='):
                if not re.fullmatch(r'(?:[0-9]+\.?[0-9]*|\.[0-9]+)',t[6:]) or not 0<float(t[6:])<=3.4028234663852886e38:
                    raise ValueError('Invalid sigma target')
                node=dict(kind='reset',at=at,target=0 if at==st['steps'] else at,
                          mode='exact',direct=float(t[6:]))
            else:
                node=dict(kind='reset',at=at,target=target(t,st,at,scheduler),mode=mode)
            for option in options:
                k,sep,v=option.partition('=')
                if not sep or not v.isdigit():raise ValueError('Invalid reset option')
                if k=='steps' and 0<=int(v)<=300:node['added']=int(v)
                elif k=='seed' and 0<=int(v)<=4294967295:node['seed']=int(v)
                else:raise ValueError('Invalid reset option: '+option)
            if 'direct' in node and at==st['steps']:
                node['added']=node.get('added') or 6
            nodes.append(node)
    return nodes,cfg

def cfg_events(payload,n):
    if payload is None:return {}
    result={};prev=0
    parts=payload.split(':')
    for i,part in enumerate(parts):
        a=[s.strip() for s in part.split(',')]
        value=float(a[0])
        if not 0<=value<=30 or len(a)>2 or len(a)==1 and i!=len(parts)-1:
            raise ValueError('Invalid CFG schedule')
        if len(a)==1:end=n
        else:
            raw=a[1]
            if raw.isdigit():end=int(raw)
            else:
                f=float(raw.rstrip('%'))/(100 if raw.endswith('%') else 1)
                if not 0<f<=1:raise ValueError('Invalid CFG endpoint')
                end=math.ceil(f*n-1e-9)
        if not prev<end<=n or i==len(parts)-1 and end!=n:raise ValueError('CFG endpoints do not fit pass')
        result[prev]=value;prev=end
    return result

def steps_and_events(st,nodes):
    p=0;seen=set();out=[]
    count_steps=0
    def step(a,b):
        nonlocal count_steps
        count_steps+=1
        if count_steps>2500:
            raise ValueError('Pass exceeds 2500 sampling steps')
        out.append(dict(kind='step',a=a,b=b))
    by_position={}
    for i,node in sorted(enumerate(nodes),key=lambda pair:pair[1]['kind']=='reset'):
        by_position.setdefault(node['at'],[]).append((i,node))
    while p<=st['steps']:
        rewind=False
        # Seed and other state changes precede reset, as in Timeline.
        for i,node in by_position.get(p,()):
            if i in seen:continue
            seen.add(i);out.append(node)
            if node['kind']=='reset' and node['target']!=p:
                to=node['target']
                if to<p and 'added' in node:
                    count=node['added']
                    for k in range(count):
                        step(to+(p-to)*k/count,to+(p-to)*(k+1)/count)
                    continue
                if to>p:step(p,to)
                p=to;rewind=True;break
        if rewind:continue
        if p>=st['steps']:break
        step(p,p+1)
        p+=1
    return out

def split_top(text,sep):
    out=[];d=[];start=0;i=0
    while i<len(text):
        c=text[i]
        if c=='\\':i+=2;continue
        if c==sep and not d:out.append(text[start:i]);start=i+1
        if c in '[(':d.append(c)
        elif d and (c==']' and d[-1]=='[' or c==')' and d[-1]=='('):d.pop()
        i+=1
    return out+[text[start:]]

def bracket_end(text,start):
    d=0;i=start
    while i<len(text):
        c=text[i]
        if c=='\\':i+=2;continue
        if c=='[':d+=1
        if c==']':
            d-=1
            if d==0:return i
        i+=1
    return -1

def resolve_hires(text,local,n,base_n):
    """Match Timeline's executed-step 1–2 prompt scheduling domain."""
    def boundary(token):
        t=float(token);raw=(t-1)*n if '.' in token else t-base_n
        k=math.trunc(raw+1e-9)
        return 0 if k<=0 else math.inf if k>=n else k+1
    def syntax(full):
        if not full.startswith('[') or bracket_end(full,0)!=len(full)-1:return None
        a=split_top(full[1:-1],':');t=a[-1].strip()
        if len(a) not in (2,3) or not re.fullmatch(r'\d*\.?\d+',t):return None
        before='' if len(a)==2 else a[0];after=a[0] if len(a)==2 else a[1]
        return before,after,t
    def parse(s):
        out=[];i=0
        while i<len(s):
            if s[i]=='\\':out.append(s[i:i+2]);i+=2;continue
            if s[i]!='[':out.append(s[i]);i+=1;continue
            end=bracket_end(s,i)
            if end<0:out.append(s[i:]);break
            full=s[i:end+1];parsed=syntax(full)
            if not parsed:
                a=split_top(full[1:-1],'|')
                out.append(parse(a[local%len(a)]) if len(a)>1 else '['+parse(a[0])+']')
            else:
                before,after,t=parsed;inner=syntax((after or before).strip())
                if not before and inner and inner[0] and not inner[1]:
                    body=inner[0] if boundary(t)<=local<boundary(inner[2]) else ''
                elif not after and inner and not inner[0] and inner[1]:
                    body=inner[1] if boundary(inner[2])<=local<boundary(t) else ''
                else:body=after if local>=boundary(t) else before
                out.append(parse(body))
            i=end+1
        return ''.join(out)
    return clean(parse(mask(text)))

def compile_pass(base,st,si,prompt,negative,hrprompt,hrnegative,base_img=False):
    scheduler=st.get('scheduler',base['scheduler'])
    sampler=st.get('sampler',base['sampler_name'])
    estimate='Karras' if scheduler=='Automatic' and sampler=='DPM++ 2M' else scheduler
    nodes,cfg=pass_events(prompt,hrprompt,si,st,estimate)
    events=steps_and_events(st,nodes)
    total=sum(e['kind']=='step' for e in events)
    ranges=[raw for index,kind,_,raw in tags(prompt) if index==si and kind=='lumrange']
    if si and hrprompt:
        remaining=list(ranges)
        for index,kind,_,raw in tags(hrprompt):
            if index!=si or kind!='lumrange':continue
            if raw in remaining:remaining.remove(raw)
            else:ranges.append(raw)
    ranges=[re.sub(r'^<(?:hr\d*)?lumrange:', '<lumrange:', raw, flags=re.I) for raw in ranges]
    initial=next((raw for index,kind,_,raw in reversed(list(tags(prompt))) if index==0 and kind=='lumex'),None) if si==0 and not base_img else None
    changes=cfg_events(cfg,total)
    # Timeline requires schedules to fit both original and expanded steps.
    if cfg:cfg_events(cfg,st['steps'])
    anchor=None
    local=0;current=st['cfg'];reseed=None;reset=None;segments=[];pending=None
    def finish():
        nonlocal pending
        if pending:segments.append(pending);pending=None
    for e in events:
        kind=e['kind']
        if kind=='seed':finish();reseed=e['value'];continue
        if kind=='reset':
            finish()
            anchor=dict(at=e['target'],value=e['direct']) if 'direct' in e else None
            if anchor or e['target']<e['at']:
                if segments and not anchor:segments[-1]['route']['nextReset']=dict(target=e['target'],mode=e['mode'])
                reset=dict(target=e['target'],mode=e['mode'],before=reseed,seed=e.get('seed'));reseed=None
            continue
        if local in changes:finish();current=changes[local]
        pos=resolve_hires(hrprompt or prompt,local,st['steps'],base['steps']) if si else clean(prompt)
        neg=resolve_hires(hrnegative or negative,local,st['steps'],base['steps']) if si else clean(negative)
        c=dict(base,sampler_name=sampler,scheduler=scheduler,prompt=pos or ' ',negative_prompt=neg,steps=st['steps'],width=st['width'],height=st['height'],cfg_scale=current,seed=st.get('seed',base['seed']))
        if pending is not None and pending['config']==c and not reset and reseed is None and len(pending['route']['points'])<301:
            pending['route']['points'].append(e['b'])
        else:
            finish()
            r=dict(points=[reset['target'] if reset else e['a'],e['b']],strength=st['strength'],total=total,seed=c['seed'],autoSeed=bool(reset),reset=bool(reset),upscaler=st.get('upscaler','Latent'))
            if anchor:r['sigmaAnchor']=anchor
            if ranges:r['lumRanges']=ranges
            if initial and local==0:r['lumex']=initial
            if reset:
                r.update(mode='exact' if reset['seed'] is not None and reset['mode']=='shared' else reset['mode'],
                         reseed=reset['before'],afterSeed=reseed,autoSeed=reset['seed'] is None)
                if reset['seed'] is not None:r['seed']=reset['seed']
            else:r.update(reseed=reseed)
            pending=dict(config=c,route=r)
        reset=None;reseed=None;local+=1
    finish()
    if not segments:raise ValueError('Pass has no sampling steps')
    return segments

def compile_recipe(base,prompt,negative,hrprompt='',hrnegative='',first=None,base_strength=1.,base_img=False):
    hires=hires_passes(prompt,first)
    passes=[dict(steps=base['steps'],cfg=base['cfg_scale'],strength=base_strength,width=base['width'],height=base['height'])]
    width,height=base['width'],base['height']
    for h in hires:
        width=math.floor(width*h['scale']/8+.5)*8;height=math.floor(height*h['scale']/8+.5)*8
        if min(width,height)<64:raise ValueError('Hires dimensions must be at least 64 pixels')
        passes.append(dict(h,width=width,height=height))
    return [(st,compile_pass(base,st,i,prompt,negative,hrprompt,hrnegative,base_img)) for i,st in enumerate(passes)]
