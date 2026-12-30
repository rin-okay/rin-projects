const fs=require('fs'),vm=require('vm'),path=require('path'),assert=require('assert'),crypto=require('crypto'),{execFileSync}=require('child_process')
// Live integration test. Run only against a disposable, idle Forge/companion.
// Use the same SDXL model, RNG source and global settings for both paths.
const {values:args,positionals:selected}=require('node:util').parseArgs({options:{
 forge:{type:'string'},companion:{type:'string'},results:{type:'string'},python:{type:'string',default:process.env.PYTHON||'python'}
},allowPositionals:true})
if(!args.forge||!args.companion||!args.results)throw Error('Usage: node verify_portability.js --forge http://127.0.0.1:7879 --companion http://127.0.0.1:7880 --results NEW_DIRECTORY [--python PATH] [case-prefix...]')
function localURL(url){
 const u=new URL(url)
 if(!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||u.protocol!=='http:'||u.pathname!=='/'||u.username||u.password||u.search||u.hash)throw Error('Use an isolated local HTTP server URL')
 return u.origin
}
const native=localURL(args.forge),companion=localURL(args.companion),output=path.resolve(args.results),actualFetch=global.fetch
if(fs.existsSync(output))throw Error('Results directory already exists; choose a new one')
fs.mkdirSync(output,{recursive:true})
const timeline=__dirname
execFileSync(args.python,['-c',`from PIL import Image, ImageDraw
import sys
from pathlib import Path
for name, w, h in [('source.png',384,256),('source-alt.png',224,384)]:
 im=Image.new('RGB',(w,h),'#cadc90')
 d=ImageDraw.Draw(im)
 d.rectangle((w//5,h//2,w*3//4,h*9//10),fill='#1458bd')
 d.ellipse((w//3,h//10,w*2//3,h//2),fill='#edad28')
 im.save(Path(sys.argv[1])/name)
`,output])
const scaffold=fs.readFileSync(path.join(timeline,'tests/timeline.js'),'utf8').split("require('../nodes/seed/node.js')")[0].replace("const fs=require('fs'),vm=require('vm'),assert=require('assert')","")
global.testDeps={fs,vm,assert}
vm.runInThisContext(scaffold)
document.visibilityState='hidden'
require(path.join(timeline,'nodes/seed/node.js'))
vm.runInThisContext(fs.readFileSync(path.join(timeline,'app.js'),'utf8'),{filename:'app.js'})
global.liveRequest=async (base,endpoint,data,raw=false)=>{
 const options=data===undefined?{}:{method:'POST',headers:{'Content-Type':raw?'application/octet-stream':'application/json'},body:raw?data:JSON.stringify(data)}
 const r=await actualFetch(base+endpoint,{...options,signal:AbortSignal.timeout(180000)})
 const result=r.headers.get('content-type')?.includes('application/json')?await r.json():Buffer.from(await r.arrayBuffer())
 if(!r.ok)throw Error(r.status+' '+JSON.stringify(result).slice(0,900))
 return result
}
global.liveRequestComp=(p,d,raw)=>liveRequest(companion,p,d,raw)
const sourceData=name=>'data:image/png;base64,'+fs.readFileSync(path.join(output,name)).toString('base64')
global.build=vm.runInThisContext(`async (meta,source,workspace)=>{
  liveLock=false;running=false;remoteId=null;gallery=[];workspaceTabs=[];workspaceReady=false
  importMeta(meta,source)
  uiSettings.pauseBeforeHires=false
  imageBytes=async data=>data.split(',')[1]
  const p=await buildWorkflow()
  p.base.workspace=workspace;p.base.protect=[]
  return p
}`)
global.parse=vm.runInThisContext('metadata')
global.refs=vm.runInThisContext('importReferences')
const base='watercolor painting of a blue vase and sunflowers'
const common='\nNegative prompt: blurry\nSteps: 8, Sampler: Euler a, Schedule type: Automatic, CFG scale: 5, Seed: 123456, Size: 384x256'
const cases=[
 ['sigma-lower','<reset:3:sigma=0.12345>',{sampler:'DPM++ 2M'}],
 ['sigma-raise','<reset:6:sigma=3.75:seed=77>'],
 ['sigma-hires','<hr1fix:1.5:0.4:6:5> <hrreset:4:sigma=0.25>',{hires:true}],
 ['dpmpp2m','',{sampler:'DPM++ 2M'}],
 ['dpmpp2m-seed','<seed:123:3>',{sampler:'DPM++ 2M'}],
 ['dpmpp2m-reset','<reset:5:2:exact:seed=77>',{sampler:'DPM++ 2M'}],
 ['dpmpp2m-hires','<hr1fix:1.5:0.4:6:5:sampler=DPM%2B%2B%202M>',{hires:true}],
 ['dpmpp2m-inherit','<hr1fix:1.5:0.4:6:5>',{sampler:'DPM++ 2M',hires:true}],
 ['aspect-crop','<hr1fix:1.5:0.4:6:5:upscaler=Latent>',{img:true,hires:true,resize:'crop'}],
 ['aspect-fit','<hr1fix:1.5:0.4:6:5:upscaler=Latent>',{img:true,hires:true,resize:'fit'}],
 ['aspect-stretch','<hr1fix:1.5:0.4:6:5:upscaler=Latent>',{img:true,hires:true,resize:'stretch'}],
 ['seed-start','<seed:0:0>'],['seed-euler-baseline','',{sampler:'Euler'}],['reset-shared-explicit','<reset:5:2:shared:seed=0>'],['lum-zero','<lumex:mode=tonal:lum=0:splotch=5,1.5,2,bicubic:denoise=1>'],['range-zero','<lumrange:from=1:to=7:gain=0:shape=left:mode=tonal:lum=0.7>'],

 ['baseline',''],['seed-0','<seed:0:3>'],['seed-max','<seed:4294967295:3>'],['seed-chain','<seed:0:2> <seed:987:4>'],
 ['seed-euler','<seed:123:3>',{sampler:'Euler'}],
 ['reset-auto-matched','<reset:5:2>'],['reset-auto-exact','<reset:5:2:exact>'],['reset-shared','<reset:5:2:shared>'],
 ['reset-seed-0','<reset:5:2:seed=0>'],['reset-seed-123','<reset:5:2:seed=123>'],
 ['reset-seed-change','<seed:77:3> <reset:5:2>'],['reset-custom','<reset:5:2:steps=4:seed=77>'],
 ['legacy-lum','<lumex:-0.65>'],['tonal-lum','<lumex:mode=tonal:lum=0.65:strength=1>'],
 ...['nearest','bilinear','bicubic'].flatMap(interp=>[['legacy-'+interp,`<lumex:mode=legacy:lum=0.2:splotch=5,1.5,2,${interp}:splotch_strength=0.75>`],['tonal-'+interp,`<lumex:mode=tonal:lum=-0.2:splotch=5,1.5,2,${interp}:denoise=0.25>`]]),
 ...['flat','left','right','top','bottom','spotlight','silhouette'].map(shape=>['range-'+shape,`<lumrange:from=1:to=7:gain=0.8:shape=${shape}:mode=tonal:lum=0.7:strength=1>`]),
 ['range-splotch','<lumrange:from=1:to=7:gain=0.8:shape=flat:mode=tonal:lum=0.4:splotch=5,1.5,2,bicubic:denoise=0.25>'],
 ['combined-hires','<seed:77:3> <reset:5:2:seed=123> <lumex:mode=tonal:lum=0.2> <lumrange:from=1:to=7:gain=0.6:shape=left:mode=tonal:lum=0.4> <hr1fix:1.5:0.4:6:5:upscaler=Latent:seed=19> <hrseed:31:2> <hrreset:4:2:seed=0> <hrlumrange:from=1:to=5:gain=0.7:shape=spotlight:mode=tonal:lum=0.5>'],
 ['img2img','',{img:true}],['img2img-hires','<hr1fix:1.5:0.4:6:5:upscaler=Latent>',{img:true,hires:true}],['img2img-combined','<seed:44:2> <reset:5:2:seed=0> <lumrange:from=1:to=7:gain=0.6:shape=right:mode=tonal:lum=0.5> <hr1fix:1.5:0.4:6:5:upscaler=Latent> <hrseed:19:2> <hrlumrange:from=1:to=5:gain=0.6:shape=bottom:mode=tonal:lum=0.6>',{img:true,hires:true}]
]
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
function pixelDigest(file){return execFileSync(args.python,['-c','from PIL import Image;import hashlib,sys; im=Image.open(sys.argv[1]).convert("RGB"); print(im.size,hashlib.sha256(im.tobytes()).hexdigest())',file],{encoding:'utf8'}).trim()}
async function runTimeline(label,meta,source){
 const id=crypto.randomBytes(12).toString('hex'),workspace='port'+id,p=await build(meta,source,workspace)
 fs.writeFileSync(path.join(output,label+'.plan.json'),JSON.stringify(p,null,2))
 await liveRequestComp('/workflow',{action:'start',id,...p})
 let r;const deadline=Date.now()+300000
 do{if(Date.now()>deadline)throw Error('Timeline workflow timed out');await sleep(180);r=await liveRequestComp('/workflow',{action:'sync',id,since:0,restore:true})}while(['running','queued'].includes(r.status))
 if(r.status!=='complete')throw Error('Timeline '+r.status+': '+r.error)
 const records=r.log.filter(x=>x.record).map(x=>x.record),rec=records.at(-1)
 assert(rec&&rec.sigma===0)
 const data=await liveRequestComp('/'+rec.id)
 const f=path.join(output,label+'.png');fs.writeFileSync(f,data)
 const imported=await liveRequestComp('/metadata',data,true)
 await liveRequestComp('/workflow',{action:'ack',id,protect:[]})
 // Release only this test's workspace latents, after preserving image bytes.
 await liveRequestComp('/command',{action:'retain',workspace,ids:[]})
 fs.writeFileSync(path.join(output,label+'.metadata.txt'),imported.metadata)
 return {latent:rec.digest,pixel:pixelDigest(f),file:f,metadata:imported.metadata,record:rec}
}
async function runNative(label,source,orig,useCachedSource){
 const image=fs.readFileSync(orig.file).toString('base64')
 const info=await liveRequest(native,'/sdapi/v1/png-info',{image})
 if(!info.info)throw Error('Forge PNG info returned empty metadata')
 const m=parse(info.info),f=m.fields;const [width,height]=f.Size.split('x').map(Number)
 const img=!!source&&!useCachedSource
 let d={prompt:m.pos,negative_prompt:m.negative,steps:+f.Steps,cfg_scale:+f['CFG scale'],seed:+f.Seed,width,height,sampler_name:f.Sampler,scheduler:f['Schedule type'],batch_size:1,n_iter:1,save_images:false,send_images:true}
 if(img){d.init_images=[source.data.split(',')[1]];d.denoising_strength=+(f['Img2img denoising strength']||f['Denoising strength']);d.resize_mode=0}
 if(!img&&f['Hires steps'])Object.assign(d,{enable_hr:true,hr_scale:+f['Hires upscale'],hr_second_pass_steps:+f['Hires steps'],hr_cfg:+f['Hires CFG Scale'],denoising_strength:+f['Denoising strength'],hr_upscaler:f['Hires upscaler'],hr_prompt:f['Hires prompt']||'',hr_negative_prompt:f['Hires negative prompt']||''})
 fs.writeFileSync(path.join(output,label+'.native-request.json'),JSON.stringify(d,null,2))
 const r=await liveRequest(native,'/sdapi/v1/'+(img?'img2img':'txt2img'),d)
 if(!r.images?.length)throw Error('No native images: '+JSON.stringify(r).slice(0,400))
 const dst=path.join(output,label+'.native.png')
 fs.writeFileSync(dst,Buffer.from(r.images.at(-1).split(',').at(-1),'base64'))
 fs.writeFileSync(path.join(output,label+'.native-info.json'),r.info||'')
 return pixelDigest(dst)
}
;(async()=>{
 let failures=0,completed=0;const results={}
 for(const [name,tags,opt={}] of cases){
  if(selected.length&&!selected.some(x=>name===x||name.startsWith(x+'-')))continue
  const result={name};try{
   const meta=base+' '+tags+common.replace('Euler a',opt.sampler||'Euler a')+(opt.img?(opt.hires?', Img2img denoising strength: 0.65':', Denoising strength: 0.65'):'')+(opt.resize?', Timeline Resize: '+opt.resize:'')
   // Hires tags define numbered passes; the native first-pass fields identify img2img.
   const nameOfSource=opt.resize?'source-alt.png':'source.png'
   const source=opt.img?{name:nameOfSource,width:opt.resize?224:384,height:opt.resize?384:256,data:sourceData(nameOfSource)}:null
   const a=await runTimeline(name+'-original',meta,source)
   let restoreSource=null
   if(opt.img){const ref=refs(a.metadata).find(x=>x.kind==='img');assert(ref?.key,'missing source reference');const x=await liveRequestComp('/command',{action:'imgInput',key:ref.key});restoreSource={savedKey:ref.key,width:x.width,height:x.height,data:'data:image/jpeg;base64,'+x.preview}}
   const b=await runTimeline(name+'-reimport',a.metadata,restoreSource)
   Object.assign(result,{latent:a.latent,original:a.pixel,reimport:b.pixel,timelineMatch:a.latent===b.latent&&a.pixel===b.pixel,metadata:a.metadata})
   if(!result.timelineMatch)console.error('MISMATCH timeline',name)
   try{result.native=await runNative(name,source,a,!!opt.resize);result.nativeMatch=result.native===a.pixel}catch(e){result.nativeError=e.message}
  }catch(e){result.error=e.stack}
  completed++;results[name]=result
  if(!result.timelineMatch||!result.nativeMatch)failures++
  fs.appendFileSync(path.join(output,'matrix.jsonl'),JSON.stringify(result)+'\n')
  console.log(JSON.stringify({name,timeline:result.timelineMatch,native:result.nativeMatch,error:result.error||result.nativeError,latent:result.latent}))
 }
 // A deterministic sampler without per-step noise (Euler) does not use
 // a mid-pass RNG change; Euler a does. Zero luminance gain is a no-op.
 for(const [a,b,same] of [['dpmpp2m','dpmpp2m-seed',true],['seed-euler','seed-euler-baseline',true],['seed-0','baseline',false],['seed-0','seed-max',false],['reset-seed-0','reset-seed-123',false],['lum-zero','baseline',true],['range-zero','baseline',true],['aspect-crop','aspect-fit',false],['aspect-crop','aspect-stretch',false],['aspect-fit','aspect-stretch',false]]){
  if(!results[a]?.original||!results[b]?.original)continue
  if((results[a].original===results[b].original)!==same){failures++;console.error('Unexpected effect/no-op:',a,b)}
 }
 if(!completed)throw Error('No cases selected')
 console.log(`${completed} cases, ${failures} failures (including effect checks)`)
 if(failures)process.exitCode=1
})().catch(e=>{console.error(e);process.exitCode=1})
