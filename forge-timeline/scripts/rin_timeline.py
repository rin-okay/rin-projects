"""Forge Neo timeline bridge. Only companion requests get a custom sampler."""
import hashlib
import io
import json
import os
from pathlib import Path
import secrets
import threading
import traceback
from contextlib import closing
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
PREFIX = '/rin-timeline/v1'
LIMIT = 24


def config(data):
    if not isinstance(data, dict):
        raise ValueError('Missing generation settings')
    c = {}
    for name, low, high in [('width', 256, 1536), ('height', 256, 1536),
                            ('seed', 0, 4294967295), ('steps', 2, 100)]:
        v = data.get(name)
        if type(v) != int or not low <= v <= high or (name in ('width','height') and v % 8):
            raise ValueError(f'Invalid {name} ({low}–{high}, dimensions in multiples of 8)')
        c[name] = v
    for k, values in [('sampler_name', ['Euler','Euler a']), ('scheduler',['Automatic','Karras'])]:
        if data.get(k) not in values:
            raise ValueError('Unsupported '+k)
        c[k] = data[k]
    for k in ('prompt','negative_prompt'):
        v = data.get(k)
        if not isinstance(v,str) or len(v)>2500 or '<' in v:
            raise ValueError('Use text prompts up to 2500 characters without extension tags')
        c[k] = v
    if not c['prompt'].strip():
        raise ValueError('Enter a prompt first')
    cfg = data.get('cfg_scale')
    if type(cfg) not in (int,float) or not 1 <= cfg <= 25:
        raise ValueError('CFG must be between 1 and 25')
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


def generate(c, parent, stop, pause, progress):
    import torch
    from modules import processing, shared, sd_samplers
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
                    rng.set_state(parent['rng'])
                def noise(a,b):
                    return torch.randn(x.shape, generator=rng, device='cpu').to(x)
                shared.state.sampling_step = start
                end, latent, preview = walk(native, model, x, sigmas, start, stop, extra_args,
                        callback, noise if c['sampler_name']=='Euler a' else None, pause, progress)
                saved = latent.detach().cpu().contiguous().clone()
                result.update(step=end, x=saved, schedule=schedule, rng=rng.get_state().clone(),
                              identity=identity, model=str(self.sd_model_name), sigma=float(schedule[end]),
                              digest=hashlib.sha256(saved.view(torch.uint8).numpy().tobytes()).hexdigest())
                return latent if end == c['steps'] else preview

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
                buf = io.BytesIO()
                from PIL.PngImagePlugin import PngInfo
                info = PngInfo()
                history = parent['history'][:] if parent else []
                history.append(dict(start=start,end=result['step'],config=c))
                info.add_itxt('Timeline', json.dumps(dict(model=result['model'],segments=history,digest=result['digest'])))
                output.images[0].save(buf, format='PNG', pnginfo=info)
                result['png'] = buf.getvalue()
        finally:
            shared.state.end()
            shared.total_tqdm.clear()
    return result


class Sessions:
    def __init__(self, runner=generate):
        self.lock = threading.RLock()
        self.pause = threading.Event()
        self.records = {}
        self.sequence = 0
        self.job = dict(state='idle')
        self.runner = runner

    def status(self):
        with self.lock:
            return dict(job=self.job.copy(), records=[
                {k:v for k,v in r.items() if k not in ('png','x','schedule','rng','identity')}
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
            if action == 'delete':
                if d.get('id') not in self.records:
                    raise ValueError('Unknown checkpoint')
                del self.records[d['id']]
                return {}
            if action != 'run' or len(self.records) >= LIMIT:
                raise ValueError('Delete a saved result first (24 maximum) or check the action')
            c = config(d.get('config'))
            pid = d.get('parent')
            parent = self.records.get(pid)
            if pid is not None and not parent:
                raise ValueError('Checkpoint expired')
            if parent and any(c[k]!=v for k,v in parent['config'].items()
                              if k not in ('prompt','negative_prompt','cfg_scale')):
                raise ValueError('Only prompts and CFG may change on resume')
            start = parent['step'] if parent else 0
            stop = d.get('stop',c['steps'])
            if type(stop)!=int or not start < stop <= c['steps']:
                raise ValueError('Choose a future step or start a new image')
            uid = uuid4().hex
            self.pause.clear()
            self.job = dict(id=uid,state='running',parent=pid,step=start,stop=stop,config=c)
            def progress(i):
                with self.lock:
                    self.job['step']=i
            def work():
                try:
                    r = self.runner(c,parent,stop,self.pause,progress)
                    with self.lock:
                        history = parent['history'][:] if parent else []
                        history.append(dict(start=start,end=r['step'],config=c))
                        self.sequence += 1
                        r.update(id=uid,parent=pid,config=c,history=history,number=self.sequence,
                                 source=parent['number'] if parent else None)
                        self.records[uid]=r
                        self.job.update(state='complete' if r['step']==c['steps'] else 'paused',step=r['step'])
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
            with sessions.lock:
                if op in sessions.records:
                    return Response(sessions.records[op]['png'],media_type='image/png')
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
