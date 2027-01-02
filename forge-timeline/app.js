const plugins=new Map()
for(const plugin of window.timelineNodes||[]){
 const id=plugin?.type
 if(!/^[a-z][a-z0-9_]*$/.test(id)||/^(hr|cfg$|lora$|reset$|rewind$|step$|change$|pause$|noise$|checkpoint$|prompt$|preview$|render$|hires$|img2img$|constructor$)/.test(id)||plugins.has(id)||typeof plugin.run!=='function'||!/^#[a-f0-9]{6}$/i.test(plugin.color)){
  console.warn('Invalid or duplicate timeline node',id);continue
 }
 plugins.set(id,plugin)
}
const passPrefix=si=>si?'hr'+(si===1?'':si):''
function tagPass(kind){let m=kind.match(/^hr(\d*)/i);return m?Number(m[1]||1):0}
const samplingChoices={sampler:['Euler','Euler a','DPM++ 2M'],scheduler:['Automatic','Karras','Exponential','Normal','Simple','SGM Uniform']}
function passSampler(st){return st.sampler||config.sampler}
function passScheduler(st){return st.scheduler||config.scheduler}
// Keep Automatic in exported metadata. Neo uses Karras for DPM++ 2M.
function estimatedScheduler(st){
 const scheduler=passScheduler(st)
 return scheduler==='Automatic'&&passSampler(st)==='DPM++ 2M'?'Karras':scheduler
}
function hiresTags(text){
 return [...maskPromptComments(text).matchAll(/<hr(\d*)fix\s*:\s*([^<>]*)>/gi)].map(m=>{
  const index=Number(m[1]||1),parts=m[2].split(':').map(x=>x.trim()),[scale,strength,steps,cfg]=parts.slice(0,4).map(Number)
  if(!Number.isInteger(index)||index<1||index>32||parts.length<4||!parts.slice(0,4).every(x=>x&&Number.isFinite(Number(x)))||scale<1||scale>8||strength<.01||strength>1||!Number.isInteger(steps)||steps<1||steps>300||cfg<0||cfg>30)throw Error('Invalid Hiresfix tag: '+m[0])
  const result={index,scale,strength,steps,cfg,upscaler:'Latent',text:m[0],start:m.index,end:m.index+m[0].length}
  for(const part of parts.slice(4)){
   const [key,...rest]=part.split('='),v=rest.join('=')
   if(key==='upscaler'&&v)result.upscaler=decodeURIComponent(v)
   else if((key==='sampler'||key==='scheduler')&&samplingChoices[key].includes(decodeURIComponent(v)))result[key]=decodeURIComponent(v)
   else if(key==='seed'&&validSeedOption(v))result.seed=Number(v)
   else throw Error('Invalid Hiresfix option: '+part)
  }
  return result
 })
}
function withoutHiresTags(text){
 const matches=[...maskPromptComments(text).matchAll(/<hr\d*fix\s*:[^<>]*>/gi)]
 for(const m of matches.reverse())text=text.slice(0,m.index)+text.slice(m.index+m[0].length)
 return text
}
function canonicalHiresTag(st,index){return '<hr'+index+'fix:'+ [st.scale,st.strength,st.steps,st.cfg].join(':')+':upscaler='+encodeURIComponent(st.upscaler||'Latent')+(st.sampler?':sampler='+encodeURIComponent(st.sampler):'')+(st.scheduler?':scheduler='+encodeURIComponent(st.scheduler):'')+(st.seed==null?'':':seed='+st.seed)+'>'}
function portablePrompt(text,through=stages.length-1){
 const clean=withoutHiresTags(text).replace(/<hr(\d+)(?:reset|rewind|cfg|seed|lumrange)\s*:[^<>]*>/gi,(tag,n)=>Number(n)>through?'':tag)
 // The legacy unnumbered hires instructions belong to pass one.
 const scoped=through===0?clean.replace(/<hr(?:reset|rewind|cfg|seed|lumrange)\s*:[^<>]*>/gi,''):clean
 const tags=stages.slice(1,through+1).map((st,i)=>canonicalHiresTag(st,i+1))
 return scoped.trimEnd()+(tags.length?'\n'+tags.join(' '):'')
}
function syncHiresTags(){
 if(!config.master)return
 for(const [si,st] of stages.entries())for(const n of st.nodes){
  if(n.type!=='noise'||n.tag)continue
  n.tag=resetTag(n,si);n.tagKey='positive'
  config.master.positive=config.master.positive.trimEnd()+'\n'+n.tag
 }
 // Keep dormant hires scheduling instructions when Hiresfix is toggled off.
 const raw=withoutHiresTags(config.master.positive).trimEnd(),tags=stages.slice(1).map((st,i)=>canonicalHiresTag(st,i+1))
 const next=raw+(tags.length?'\n'+tags.join(' '):'')
 if(next!==config.master.positive){config.master.positive=next;rebuildPackages()}
}
function applyHiresTags(text,{initial=false}={}){
 const tags=hiresTags(text),seen=new Set()
 if(!tags.length)return
 for(const t of tags){
  if(seen.has(t.index))throw Error('Duplicate Hiresfix pass '+t.index)
  seen.add(t.index)
 }
 const max=Math.max(...seen)
 for(let i=1;i<=max;i++)if(!seen.has(i)&&!(i===1&&stages[1]))throw Error('Missing Hiresfix pass '+i)
 for(const t of tags.sort((a,b)=>a.index-b.index)){
  const existing=stages[t.index]
  if(!initial&&activeStep&&t.index<=activeStage){
   if(!existing||canonicalHiresTag(existing,t.index)!==canonicalHiresTag(t,t.index))throw Error('Completed Hiresfix passes cannot be changed')
   continue
  }
  const st=existing||stage(t.index===1?'Hiresfix':'Hiresfix '+t.index,t.steps,t.cfg,t.strength,t.scale),old=st.steps
  for(const k of ['scale','strength','steps','cfg','upscaler'])st[k]=t[k]
  for(const key of ['seed','sampler','scheduler']){
   if(t[key]==null)delete st[key]
   else st[key]=t[key]
  }
  for(const n of st.nodes)if(n.clock==='scheduler')n.at=n.type==='render'&&n.at===old?st.steps:clamp(n.at,0,st.steps)
  stages[t.index]=st
 }
 // Native tags are authoritative for the future passes when a prompt is pasted.
 if(initial||!activeStep)stages.splice(max+1)
}
function extensionTags(text,key){
 const tags=[]
 for(const m of maskPromptComments(text).matchAll(/<(hr\d*)?([a-z][a-z0-9_]*):([^:<>]*):([^<>]*)>/gi)){
  const type=m[2].toLowerCase(),plugin=plugins.get(type)
  if(!plugin)continue
  const value=Number(m[3]),trigger=m[4].trim(),hr=!!m[1],pass=tagPass(m[1]||'')
  if(!/^-?\d+$/.test(m[3].trim())||!Number.isSafeInteger(value)||value<plugin.min||value>plugin.max||!/^\d+$|^(?:0?\.\d+|1\.0+)$/.test(trigger))continue
  tags.push({type,value,trigger,hr,pass,key,text:m[0],start:m.index,end:m.index+m[0].length})
 }
 return tags
}
function removeExtensionTags(text){
 for(const t of extensionTags(text).reverse())text=text.slice(0,t.start)+text.slice(t.end)
 return text
}
function extensionNodes(si,st,old,used){
 const tags=extensionTags(masterText('positive'),'positive').filter(t=>t.pass===si)
 if(si&&config.master.hrpositive!=null){
  const duplicates=tags.map(t=>t.text)
  for(const t of extensionTags(masterText('hrpositive'),'hrpositive').filter(t=>t.pass===si)){
   const i=duplicates.indexOf(t.text)
   if(i===-1)tags.push(t);else duplicates.splice(i,1)
  }
 }
 return tags.map(t=>{
  const prev=old.find(n=>!used.has(n.id)&&n.tag===t.text&&n.tagKey===t.key)
  if(prev)used.add(prev.id)
  return {id:prev?.id||uid(),type:t.type,clock:'scheduler',at:posOf(t.trigger,st.steps),value:t.value,tag:t.text,tagKey:t.key,tagStart:t.start}
 })
}
function luminanceTags(text,key='positive'){
 const tags=[...maskPromptComments(text).matchAll(/<(lumex|(?:hr\d*)?lumrange):([^<>]+)>/gi)].map(m=>{
  const range=m[1].toLowerCase().endsWith('lumrange'),parts=Object.fromEntries(m[2].split(':').map(t=>t.split('=')).filter(t=>t.length===2))
  const at=range?Number(parts.from):0,end=range?Number(parts.to):0
  return {type:'luminance',range,pass:tagPass(m[1]),at,end,key,text:m[0],start:m.index,endIndex:m.index+m[0].length,parts}
 })
 const lastInitial=tags.filter(t=>!t.range).at(-1)
 return tags.filter(t=>t.range||t===lastInitial)
}
function passLuminanceTags(si){
 const tags=luminanceTags(masterText('positive')).filter(t=>t.pass===si)
 if(si&&config.master.hrpositive!=null){
  const remaining=tags.map(t=>t.text)
  for(const t of luminanceTags(masterText('hrpositive'),'hrpositive').filter(t=>t.pass===si)){
   const i=remaining.indexOf(t.text);if(i>=0)remaining.splice(i,1);else tags.push(t)
  }
 }
 return tags
}
function luminanceNodes(si,old,used){
 return passLuminanceTags(si).filter(t=>!t.range||Number.isInteger(t.at)&&Number.isInteger(t.end)&&t.at>=0&&t.at<t.end&&t.end<=2500).map(t=>{
  const prev=old.find(n=>!used.has(n.id)&&n.tag===t.text&&n.tagKey===t.key)
  if(prev)used.add(prev.id)
  return {id:prev?.id||uid(),type:'luminance',clock:'executed',at:t.at,end:t.end,range:t.range,tag:t.text,tagKey:t.key,tagStart:t.start}
 })
}
function stripLuminanceRanges(text){
 for(const m of [...maskPromptComments(text).matchAll(/<(?:hr\d*)?lumrange:[^<>]+>/gi)].reverse())text=text.slice(0,m.index)+text.slice(m.index+m[0].length)
 return text
}
function locateTag(source,n){
 if(n.type==='luminance'){
  const t=luminanceTags(source,n.tagKey).find(t=>t.start===n.tagStart&&t.text===n.tag)||luminanceTags(source,n.tagKey).find(t=>t.text===n.tag)
  return t?{...t,end:t.endIndex}:null
 }
 return plugins.has(n.type)?extensionTags(source).find(t=>t.start===n.tagStart&&t.text===n.tag):resetSource(source).find(t=>t.text===n.tag)
}
async function planEffects(e,ctx,currentSigma){
 if(!plugins.has(e.type))return {}
 const state=copyState(ctx.config._nodeStates?.[e.type]||{})
 const effects=await plugins.get(e.type).run({state,value:e.node.value,step:e.global,position:e.p,pass:e.stage,sigma:currentSigma??e.from})||{}
 if(effects.reseed!=null&&(!Number.isInteger(effects.reseed)||effects.reseed<0||effects.reseed>4294967295))throw Error('Invalid noise seed')
 return {...effects,state}
}
function applyEffects(e,ctx,effects){
 const c=ctx.config
 if(plugins.has(e.type)){
  ;(c._nodeStates??={})[e.type]=copyState(effects.state)
  if(effects.reseed!=null)c._noiseSeed=c._reseed=effects.reseed
  if(effects.cfg!=null)ctx.cfg=clamp(Number(effects.cfg),0,30)
 }
 if(e.type==='prompt')delete ctx.overrides[e.node.pkg]
 if(e.type==='change'){
  if(e.node.setting==='cfg')ctx.cfg=e.node.value
  else ctx.overrides[e.node.package]=e.node.value==='on'
 }
 if(e.type==='noise'&&(e.target<e.p||e.direct)){
  const explicit=e.node.noiseSeed!=null&&e.node.noiseSeed!==''&&e.node.noiseSeed!=='auto'
  c._reset={noiseSource:!explicit?c._noiseSeed:undefined,fromBase:!explicit&&c._noiseSeed==null,autoSeed:!explicit,target:e.target,beforeSeed:c._reseed,seed:injectionSeed(e,c),mode:explicit&&e.node.mode==='shared'?'exact':e.node.mode}
  delete c._reseed
 }
 if(e.type==='hires'){
  delete c._nodeStates;delete c._reseed;delete c._noiseSeed
  ctx.cfg=stages[e.stage].cfg;ctx.overrides={}
 }
}
function clearPassNodes(){
 delete config._nodeStates;delete config._reseed;delete config._noiseSeed
}

const $=s=>document.querySelector(s), uid=()=>Math.random().toString(36).slice(2,10), clamp=(x,a,b)=>Math.max(a,Math.min(b,x)), esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const blankMetadata='Steps: 30, Sampler: Euler a, Schedule type: Automatic, CFG scale: 6, Seed: -1, Size: 864x488';
let config, stages, packages, raw=blankMetadata, imported={}, plan=[], rows=[], total=0, cursor=0, running=false, paused=false, pauseRequested=false, doneEvents=new Set(), overrides={}, liveCfg=null, activeStep=0, activeStage=0;
let gallery=[], gallerySelected=null;
// Old versions kept the first ordinary preview of each generation as a
// gallery item. Keep step-zero slots until their first checkpoint or render arrives.
function galleryHistoryEntries(items){
 return items.filter(g=>g.pending||g.checkpointId||g.spec?.render!==false)
}
let galleryRevision=0,workspaceStorage=null,savedTabId=null,saveRetry=null,saveSequence=0
let workspaceLoading=true,workspaceError=false
function storeGallery(){
 galleryRevision++
 // Gallery updates can occur inside a temporary background replay. Capture
 // the combined snapshot only after the active editor has been restored.
 scheduleWorkspaceSave()
}
function galleryState(item){
 const state=item?.state
 return state?.config?._live?.id&&state.config._live.id===item?.spec?.record&&state.stages?.length?state:null
}
function galleryRestorable(item){return !!galleryState(item)&&item.latentAvailable!==false}
function isStartingSlot(g){
 return !!(g?.pending&&g.spec?.step===0&&g.state?.config?.generationId&&g.state.stages?.length&&g.branchTab===g.state.branchID)
}
function startingSlot(state){
 return gallery.find(g=>g.pending&&g.branchTab===state.branchID&&g.state.config.generationId===state.config.generationId)
}
function addStartingSlot(){
 const item={id:uid(),pending:true,branchTab:branchID,branch:branchName,created:Date.now(),spec:{step:0,seed:config.seed},state:takeSnapshot()}
 gallery.unshift(item);gallery=gallery.slice(0,96);gallerySelected=item.id
 storeGallery();renderGallery()
 return item
}
function insertGalleryItem(item){
 // Parallel runs can share a seed. Only fill this generation's own slot.
 const slot=startingSlot(item.state)
 if(slot){
  item.id=slot.id;item.created=slot.created;item.branchTab=slot.branchTab
  gallery[gallery.indexOf(slot)]=item
 }else{
  gallery.unshift(item);gallery.sort((a,b)=>b.created-a.created)
  if(!workspaceLoading)gallery=gallery.slice(0,96)
 }
 storeGallery()
}
function addGalleryCheckpoint(src,spec){
 if(!spec?.render||!spec.record||config._live?.id!==spec.record)return null
 const existing=gallery.find(g=>!g.checkpointId&&g.spec.record===spec.record&&!!g.spec.decoded===!!spec.decoded)
 if(existing){
  // Never overwrite the history of an image that was captured earlier.
  if(spec.render&&!existing.spec.render){existing.spec.render=true;storeGallery()}
  return existing
 }
 const state=takeSnapshot()
 state.previewSpec=copyState(spec)
 state.paused=state.cursor<plan.length
 delete state.config.waitForPreview
 const item={id:uid(),src,spec:copyState(spec),branch:branchName,created:Date.now(),state,unread:!!detachedReplay,branchTab:config.parallelGallery||detachedReplay?branchID:null}
 insertGalleryItem(item)
 return item
}
// A manually saved or scheduled checkpoint is a separate gallery history
// entry, even when its pixels and Forge latent are shared with another item.
function galleryFromCheckpoint(cp,{select=false}={}){
 const state=copyState(cp.state),rec=state.config?._live
 if(!rec?.id)return null
 let item=gallery.find(g=>g.checkpointId===cp.id)
 if(!item&&!cp.galleryAdded){
  const old=state.previewSpec?.record===rec.id?state.previewSpec:null
  const decoded=!!old?.decoded,format=imageFormat(decoded?(old.format||rec.decoded_format):rec.format)
  const spec={...old,record:rec.id,step:state.activeStep,sigma:rec.sigma,width:rec.width,height:rec.height,seed:state.config.seed,latentKey:state.latentKey,lastNoiseSeed:state.lastNoiseSeed,render:false,decoded,format,folder:state.stages[0]?.img2img?'img2img':'txt2img',branch:state.branchName}
  state.previewSpec=copyState(spec)
  delete state.config.waitForPreview
  item={id:'checkpoint-'+cp.id,checkpointId:cp.id,name:cp.name,src:imagePath(rec.id,decoded,format),spec,branch:state.branchName,created:cp.created,state,unread:!!detachedReplay,branchTab:state.config.parallelGallery||detachedReplay?state.branchID:null}
  insertGalleryItem(item)
 }
 cp.galleryAdded=true
 if(item&&select)gallerySelected=item.id
 return item
}
function migrateGalleryCheckpoints(){
 let changed=false
 for(const cp of tabCheckpoints().slice().reverse()){
  if(cp.state.config.generationId===config.generationId&&!cp.galleryAdded){galleryFromCheckpoint(cp);changed=true}
 }
 if(changed){gallery.sort((a,b)=>b.created-a.created);storeGallery();persistSaves();renderGallery()}
}
let seedOrder=[],seedFocus={},pinnedSeeds=new Set()
let dockMenuAnchor=null;
let many=null,manyTimer=null,manyPolling=false,manyFollow=null,manyCatchingUp=false,manyVersion=0
let archive=[], workspaceKey=uid()+uid()
function archiveCurrent(){
 const old=tabCheckpoints()
 archive=[...old,...archive].sort((a,b)=>b.created-a.created).slice(0,10)
 checkpoints=checkpoints.filter(c=>c.ownerTabId!==branchID)
 const tab=workspaceTabs.find(t=>t.id===branchID)
 if(tab)tab.checkpointId=null
}
function protectedRecords(){
 const states=[...workspaceTabs.filter(t=>t.id!==branchID),...checkpoints,...archive,...branches].map(x=>x.state)
 // Image-only gallery entries still own their temporary previews after Forge restarts.
 states.push(...gallery.map(g=>g.state))
 const thumbnails=gallery.filter(g=>g.pending&&g.thumbnail).map(g=>g.thumbnail.record)
 if(config.waitForPreview&&paintedPreviewSpec?.record)thumbnails.push(paintedPreviewSpec.record)
 return [...new Set([config,...states.map(s=>s?.config)].flatMap(c=>[c?._live?.id,c?._baseImage]).concat(thumbnails).filter(Boolean))]
}
function restoreArchived(item){
 if(liveLock||!item)return
 const snap=copyState(item.state)
 freezeCurrent()
 const id=uid(),name=nextTabName('Seed '+snap.config.seed)
 snap.branchID=id;snap.branchName=name
 const cp={...copyState(item),id:uid(),ownerTabId:id,state:copyState(snap)}
 checkpoints.unshift(cp)
 const tab={id,name,state:snap,checkpointId:cp.id}
 workspaceTabs.push(tab);loadTabState(tab,{skipPause:true})
}
let checkpoints=[], branches=[], branchName='Original', branchID=uid(), latentKey=0, lastNoiseSeed=null, previewSpec=null, workspaceTabs=[], saveTimer=null, workspaceReady=false;

function copyState(x){return JSON.parse(JSON.stringify(x))}
function tabCheckpoints(id=branchID){return checkpoints.filter(c=>c.ownerTabId===id)}
function copyTabCheckpoints(sourceId,targetId,targetName,selectedId=null){
 let copies=tabCheckpoints(sourceId).map(cp=>{let clone=copyState(cp);clone.id=uid();clone.ownerTabId=targetId;clone.state.branchID=targetId;clone.state.branchName=targetName;return {oldId:cp.id,clone}});
 checkpoints.push(...copies.map(x=>x.clone));return copies.find(x=>x.oldId===selectedId)?.clone.id||null;
}
function migrateCheckpointOwners(activeId){
 let fallback=workspaceTabs.find(t=>t.id===activeId)?.id||workspaceTabs[0]?.id||branchID;
 for(let cp of checkpoints){
  cp.ownerTabId=cp.ownerTabId||cp.state?.branchID||fallback;
  // A previously closed tab may have no archive left. Recover its checkpoint history rather than dropping it.
  if(cp.state&&!workspaceTabs.some(t=>t.id===cp.ownerTabId)&&!branches.some(b=>b.state?.branchID===cp.ownerTabId)&&cp.ownerTabId!==fallback){
   let state=copyState(cp.state);state.branchID=cp.ownerTabId;
   branches.push({id:uid(),name:(state.branchName||'Recovered tab')+' · recovered checkpoint',created:cp.created||Date.now(),state});
  }
 }
 // Tabs made by the former Restore & branch behavior inherit their originating checkpoint.
 for(let tab of workspaceTabs){
  if(!tab.checkpointId||tabCheckpoints(tab.id).some(c=>c.id===tab.checkpointId))continue;
  let original=checkpoints.find(c=>c.id===tab.checkpointId);if(!original){tab.checkpointId=null;continue}
  let clone=copyState(original);clone.id=uid();clone.ownerTabId=tab.id;clone.state.branchID=tab.id;clone.state.branchName=tab.name;checkpoints.push(clone);tab.checkpointId=clone.id;
 }
}
function loadSaves(x){
 workspaceKey=x.workspaceKey||workspaceKey
 for(const id of x.pendingAcks||[])if(typeof id==='string'){pendingAcks.add(id);seenMany.add(id)}
 seedOrder=Array.isArray(x.seedOrder)?x.seedOrder.map(seedKey).filter(k=>k!==null):[]
 seedFocus=x.seedFocus||{}
 pinnedSeeds=new Set(seedOrder.filter(k=>Array.isArray(x.pinnedSeeds)&&x.pinnedSeeds.includes(k)))
 archive=x.archive||[];checkpoints=x.checkpoints||[];branches=x.branches||[]
 workspaceTabs=x.tabs||[]
 if(workspaceTabs.some(t=>!t?.id||!t.state?.config||!t.state?.stages?.length))
  throw Error('Invalid saved tab. Original data retained.')
 migrateCheckpointOwners(x.activeTab)
 return x.activeTab
}
function persistSaves(){
 if(!workspaceReady||workspaceLoading||detachedReplay)return
 clearTimeout(saveTimer);saveTimer=null
 clearTimeout(saveRetry);saveRetry=null
 const sequence=++saveSequence
 const notice=$('#cpNotice')
 notice.textContent='Saving to PC…'
 try{
  syncActiveTab()
  const browserAdd=[...pendingBrowser.values()]
  const saves={browserAdd,pendingAcks:[...pendingAcks],archive,workspaceKey,seedOrder,seedFocus,pinnedSeeds:[...pinnedSeeds],checkpoints,branches,tabs:workspaceTabs,activeTab:branchID}
  const text=JSON.stringify({schema:1,gallery,saves})
  const cleanup=retentionDue
  const protect=cleanup||saves.pendingAcks.length?protectedRecords():null
  const saved=workspaceStorage.save(text)
  saved.then(()=>{
   for(const item of browserAdd)pendingBrowser.delete(browserKey(item))
   if(browserAdd.length&&workspaceStorage.paged){
    viewerSamples.length=0;browserKeys.clear();missingBrowser.clear()
    for(const [key,item] of pendingBrowser){browserKeys.add(key);viewerSamples.push(item)}
    invalidateBrowser()
   }
   if(sequence!==saveSequence)return
   notice.textContent='Saved on PC. Exact resume requires the active Forge session.'
   workspaceError=false
   $('#browserIndexWarning').hidden=true
   if(legacyBrowserText&&workspaceStorage.browserSaved&&!pendingBrowser.size){
    try{
     if(localStorage.getItem('timeline-browser-v2')===legacyBrowserText)localStorage.removeItem('timeline-browser-v2')
     legacyBrowserText=null
    }catch{}
   }
   if(cleanup||saves.pendingAcks.length)finishSavedRuns(sequence,protect,saves.pendingAcks)
  }).catch(failed)
 }catch(error){failed(error)}
 function failed(error){
  if(sequence!==saveSequence)return
  notice.textContent=error.conflict||error.tooLarge?error.message:'PC save failed. Keep this page open. Retrying…'
  if(!workspaceError||error.conflict||error.tooLarge)failLive(Error(notice.textContent))
  if(pendingBrowser.size)$('#browserIndexWarning').hidden=false
  workspaceError=true
  if(!error.conflict&&!error.tooLarge)saveRetry=setTimeout(persistSaves,5000)
 }
}
function cursorAnchor(e){return e?{type:e.type,stage:e.stage,local:e.local,key:previewEventKey(e)}:null}
function restoreCursor(snap){
 const a=snap.cursorAnchor
 if(a){
  const i=plan.findIndex(e=>e.stage===a.stage&&e.type===a.type&&(a.key?previewEventKey(e)===a.key:e.local===a.local))
  if(i>=0)return i+1
 }
 return clamp(snap.cursor,0,plan.length)
}
function takeSnapshot(){let e=stateAt();return copyState({config,stages,packages,raw,imported,cursor,cursorAnchor:cursorAnchor(plan[cursor-1]),activeStep,activeStage,doneEvents:[...doneEvents],overrides,liveCfg,latentKey,lastNoiseSeed,previewSpec,paused:paused||running,branchName,branchID,position:config._live?.position??e.p??0,sigma:config._live?.sigma??e.to,width:e.width,height:e.height,local:e.local??0,total})}
function saveCheckpoint(name,nodeId=null){
 if(!canSaveDockCheckpoint())return
 ensureCurrentPreview();let snap=takeSnapshot(),cp={id:uid(),ownerTabId:branchID,name:name||'Checkpoint '+snap.activeStep,nodeId,created:Date.now(),state:snap};
 checkpoints.unshift(cp)
 // A manual save creates a new version, sharing the immutable Forge latent.
 // Select that version without mutating the checkpoint it was restored from.
 const tab=workspaceTabs.find(t=>t.id===branchID)
 if(tab)tab.checkpointId=cp.id
 galleryFromCheckpoint(cp,{select:true});persistSaves();renderSaves();renderGallery();return cp
}
function syncActiveTab(){if(!workspaceReady||!config||!stages?.length)return;const key=seedKey(config.seed);if(!config.editDraft&&key!==null&&seedOrder.includes(key))seedFocus[key]=branchID;let at=workspaceTabs.findIndex(t=>t.id===branchID);let item={id:branchID,name:branchName,state:takeSnapshot(),checkpointId:workspaceTabs[at]?.checkpointId||null};if(at<0)workspaceTabs.push(item);else workspaceTabs[at]=item}
function scheduleWorkspaceSave(){if(!workspaceReady||workspaceLoading)return;if(saveTimer!==null)return;saveTimer=setTimeout(()=>{saveTimer=null;persistSaves()},750)}
function freezeCurrent(){pauseRequested=false;if(running){running=false;paused=cursor<plan.length;if(paused)ensureCurrentPreview()}syncActiveTab()}
function loadTabState(tab,{skipPause=false}={}){if(liveLock)return;pauseRequested=false;let next=copyState(tab.state);({config,stages,packages,raw,imported,cursor,activeStep,activeStage,overrides,liveCfg,latentKey,lastNoiseSeed}=next);previewSpec=next.previewSpec||null;doneEvents=new Set(next.doneEvents||[]);branchID=tab.id;branchName=tab.name;running=false;paused=!!next.paused;ensureMasters();if(!activeStep&&!cursor&&!config._live&&!config._pending){
 if(config.img2imgImage?.example)config.img2imgImage=null;
 const n=stages[0].steps,at=Math.max(1,Math.round(n*.35)),nodes=stages[0].nodes;
 const preview=nodes.find(x=>x.type==='preview'&&x.clock==='scheduler'&&x.at===Math.round(n*.18)&&Object.keys(x).length===4);
 const checkpoint=nodes.find(x=>x.type==='checkpoint'&&x.name==='Before first reset'&&x.clock==='scheduler'&&x.at===at&&Object.keys(x).length===5);
 const pause=nodes.find(x=>x.type==='pause'&&x.clock==='scheduler'&&x.at===at&&Object.keys(x).length===4);
 if(preview&&checkpoint&&pause)stages[0].nodes=nodes.filter(x=>![preview.id,checkpoint.id,pause.id].includes(x.id));
 }syncTagNodes();compile();cursor=restoreCursor(next);if(cursor>=plan.length)paused=false;
 if(skipPause){paused=cursor<plan.length;while(plan[cursor]?.type==='pause'&&plan[cursor].global===activeStep&&plan[cursor].stage===activeStage&&!config.boundaryNewNodes?.includes(plan[cursor].node.id)){doneEvents.add(plan[cursor].node.id);cursor++}}
 draw();if(previewSpec)repaint(previewSpec.render,previewSpec);else repaint();syncActiveTab();persistSaves();renderWorkspaceTabs();renderSaves();if([...backgroundRuns.values()].some(j=>j.branchID===tab.id)){attachBranchRun(tab.id);scheduleRemotePoll()}}
function chooseTab(id){if(id===branchID)return;let tab=workspaceTabs.find(t=>t.id===id);if(!tab||!leaveEditor())return;galleryRestoreRevision++;gallerySelected=gallery.find(g=>itemSeed(g)===tabSeed(tab)&&((tab.checkpointId&&g.checkpointId===tab.checkpointId)||g.branchTab===id&&g.spec.record===tab.state.previewSpec?.record))?.id??null;loadTabState(tab);attachBranchRun(id);if(remoteId||backgroundRuns.size)scheduleRemotePoll()}
function nextTabName(base){let n=2,name=base+' '+n;while(workspaceTabs.some(t=>t.name===name)){n++;name=base+' '+n}return name}
function duplicateTabById(sourceId){const job=runForBranch(sourceId);if(job){if(job.anchor)return duplicateGalleryImage(job.anchor);return failLive(Error('Wait for a checkpoint or render before duplicating this run.'))}if(!leaveEditor())return;let idx=workspaceTabs.findIndex(t=>t.id===sourceId);if(idx<0)return;
 let source=workspaceTabs[idx],state=copyState(source.state),id=uid(),name=nextTabName(source.name.replace(/ · copy \d+$/,'')+' · copy');
 state.branchID=id;state.branchName=name;state.paused=!!state.paused||(state.activeStep>0&&state.activeStep<state.total);
 let checkpointId=copyTabCheckpoints(source.id,id,name,source.checkpointId);let tab={id,name,state,checkpointId};state.config.parallelGallery=true;workspaceTabs.splice(idx+1,0,tab);loadTabState(tab);scheduleRemotePoll()
}
// The five visible collections group independent editor branches by their base
// seed. Scheduled reseeds and per-pass noise never affect this key.
function validSeedOption(value){return value==='-1'||seedKey(value)!==null}
function rollButton(id,disabled=false){
 return '<button type="button" class="roll-seed" id="'+id+'" title="Random seed at start" aria-label="Set seed to minus one for a random seed at start" '+(disabled?'disabled':'')+'>−1</button>'
}
function bindRoll(id,field,commit){
 $('#'+id).onclick=()=>{
  const input=$('#'+field)
  if(input.disabled)return
  input.value='-1'
  commit?.()
 }
}
function seedKey(value){
 const raw=String(value??'').trim()
 return /^\d+$/.test(raw)&&Number(raw)<2**32?String(Number(raw)):null
}
function itemSeed(g){return seedKey(g.state?.config?.seed??g.spec?.seed)}
function tabSeed(t){return t.state?.config?.editDraft?null:seedKey(t.state?.config?.seed)}
function seedGallery(seed=seedKey(config.seed)){
 return galleryHistoryEntries(gallery.filter(g=>itemSeed(g)===seed||itemSeed(g)===null&&!g.state))
}
function seedJobs(seed){
 return workspaceTabs.filter(t=>tabSeed(t)===seed).map(t=>runForBranch(t.id)).filter(Boolean)
}
const seedCapacityMessage='All five seed tabs are pinned or busy. Unpin a tab or wait for a job to finish.'
function canEvictSeed(seed){return !pinnedSeeds.has(seed)&&!seedJobs(seed).length}
function seedCapacityFull(key){
 return !seedOrder.includes(key)&&seedOrder.length>=5&&!seedOrder.some(canEvictSeed)
}
function toggleSeedPin(seed){
 if(!seedOrder.includes(seed))return
 if(pinnedSeeds.has(seed))pinnedSeeds.delete(seed)
 else{
  if(many&&pinnedSeeds.size>=4)return failLive(Error('Keep one tab unpinned while Generate many is active.'))
  // Do not take the last available slot while a new seed awaits its PC acknowledgement.
  if(remoteSubmitting&&!seedOrder.includes(seedKey(config.seed))&&seedOrder.length>=5&&!seedOrder.some(k=>k!==seed&&canEvictSeed(k)))
   return failLive(Error('Wait for the new seed to start before pinning this tab.'))
  pinnedSeeds.add(seed)
 }
 persistSaves();renderWorkspaceTabs()
}
function seedBusy(seed){
 return (many&&workspaceTabs.some(t=>tabSeed(t)===seed&&t.state.config.generationId===many.generation))||seedJobs(seed).length>0||(seedKey(config.seed)===seed&&(liveLock||running||decodingNow||remoteSubmitting))
}
function deleteSeed(seed){
 if(!seedOrder.includes(seed))return
 if(seedBusy(seed))return failLive(Error('Pause or cancel the jobs in this tab before deleting it.'))
 const selected=!config.editDraft&&seedKey(config.seed)===seed
 if(selected){
  galleryRestoreRevision++;gallerySelected=null
  resetRun();branchID=uid();branchName='Original'
 }
 dropSeed(seed)
 if(selected){
  const next=seedOrder.at(-1)
  const members=workspaceTabs.filter(t=>tabSeed(t)===next)
  const tab=members.find(t=>t.id===seedFocus[next])||members.at(-1)
  if(tab){
   gallerySelected=seedGallery(next).find(g=>g.spec.record===tab.state.previewSpec?.record)?.id??null
   loadTabState(tab)
  }else{
   importMeta(blankMetadata);repaint()
   if(next)chooseSeed(next)
  }
 }
 retentionDue=true;persistSaves();renderGallery();renderSaves()
}
function confirmSeedDelete(seed){
 dialog('<div class="sectionhead"><h2>Delete seed '+esc(seed)+'?</h2><button id="cancel" class="ghost">Cancel</button></div><p>This removes the tab, its timelines and all its checkpoints. Saved files are unaffected.</p><div class="actions"><button type="button" class="danger" id="deleteSeed">Delete tab</button></div>',{confirmation:true})
 $('#deleteSeed').onclick=()=>{$('#dialog').close();deleteSeed(seed)}
}
function openSeedMenu(anchor,seed){
 if(!seedOrder.includes(seed))return
 closeDockMenu()
 const menu=$('#dockMenu'),busy=seedBusy(seed)
 dockMenuAnchor=anchor;anchor.setAttribute('aria-expanded','true')
 menu.innerHTML='<div class="dock-menu-caption">Seed '+esc(seed)+(busy?' · Busy':'')+'</div>'+
  '<button type="button" role="menuitem" data-pin-seed>'+(pinnedSeeds.has(seed)?'Unpin':'Pin')+'</button>'+
  '<button type="button" role="menuitem" data-delete-seed '+(busy?'disabled':'')+'>Delete tab</button>'
 positionDockMenu(anchor)
 menu.querySelector('[data-pin-seed]').onclick=()=>{closeDockMenu();toggleSeedPin(seed)}
 menu.querySelector('[data-delete-seed]').onclick=()=>{closeDockMenu();confirmSeedDelete(seed)}
}
function dropSeed(seed){
 pinnedSeeds.delete(seed)
 seedOrder=seedOrder.filter(k=>k!==seed)
 gallery=gallery.filter(g=>itemSeed(g)!==seed)
 const belongs=x=>!x.state?.config?.editDraft&&seedKey(x.state?.config?.seed)===seed
 workspaceTabs=workspaceTabs.filter(t=>t.id===branchID||!belongs(t))
 checkpoints=checkpoints.filter(c=>!belongs(c))
 branches=branches.filter(c=>!belongs(c))
 archive=archive.filter(c=>!belongs(c))
 delete seedFocus[seed]
 if(!gallery.some(g=>g.id===gallerySelected))gallerySelected=null
 storeGallery()
}
function registerSeed(seed){
 if(seed===null||seedOrder.includes(seed))return
 if(seedOrder.length>=5){
  const oldest=seedOrder.find(canEvictSeed)
  if(oldest===undefined)throw Error(seedCapacityMessage)
  dropSeed(oldest)
 }
 seedOrder.push(seed)
}
function migrateSeedTabs(){
 const seeds=[...seedOrder,...galleryHistoryEntries(gallery).reverse().map(itemSeed),...workspaceTabs.filter(t=>t.state.config._live).map(tabSeed)]
 seedOrder=[...new Set(seeds.filter(k=>k!==null))]
 // Older gallery and tab saves can be out of sync after a quota error.
 // Keep recovered seeds during startup. Normal eviction resumes on New.
}
function chooseSeed(seed){
 const items=seedGallery(seed)
 const members=workspaceTabs.filter(t=>tabSeed(t)===seed)
 const jobs=seedJobs(seed)
 const job=jobs.find(j=>j.status==='running')||jobs[0]
 // A second tap can reach a busy sibling even before it has its first image.
 const cycle=seedKey(config.seed)===seed&&jobs.length?jobs[(jobs.findIndex(j=>j.branchID===branchID)+1)%jobs.length]:null
 const target=members.find(t=>t.id===cycle?.branchID)||members.find(t=>t.id===seedFocus[seed])||members.find(t=>t.id===job?.branchID)||members.at(-1)
 if(target){
  if(target.id!==branchID)chooseTab(target.id)
  if(target.id!==branchID)return
  const viewed=items.find(g=>g.id===gallerySelected&&g.spec.record===previewSpec?.record)||items.find(g=>g.spec.record===previewSpec?.record&&!!g.spec.decoded===!!previewSpec?.decoded)
  if(viewed?.unread){viewed.unread=false;storeGallery()}
  renderGallery();return
 }
 const item=items.find(g=>galleryRestorable(g))
 if(!item){const image=items.find(g=>g.src);if(image)openGalleryImage(image.id);return}
 if(!leaveEditor())return
 const state=copyState(item.state),id=uid()
 state.branchID=id;state.branchName='Seed '+seed;state.previewSpec=copyState(item.spec)
 const tab={id,name:state.branchName,state}
 workspaceTabs.push(tab);gallerySelected=item.id;item.unread=false;storeGallery()
 loadTabState(tab,{skipPause:true});if(backgroundRuns.size)scheduleRemotePoll()
}
function seedTabMarkup(seed){
 const items=seedGallery(seed),jobs=seedJobs(seed),selected=!config.editDraft&&seed===seedKey(config.seed)
 const generating=jobs.some(j=>j.status==='running'),queued=jobs.some(j=>j.status==='queued')
 const unread=items.some(g=>g.unread)
 // Manual copies of older checkpoints must never change the cover image.
 const last=workspaceTabs.filter(t=>tabSeed(t)===seed).map(t=>t.state.previewSpec).filter(p=>p?.record).at(-1)
 const cover=items.find(g=>!g.imageMissing&&g.spec.render&&!g.checkpointId)||items.find(g=>!g.imageMissing&&g.src)||(last&&!items.some(g=>g.imageMissing&&g.spec.record===last.record)?{src:imagePath(last.record,!!last.decoded,last.format)}:null)
 const pinned=pinnedSeeds.has(seed)
 const title='Seed '+seed+(pinned?' · Pinned':'')+' · '+items.length+' images'+(generating?' · Generating':'')+(queued?' · Queued':'')+(unread?' · Unread':'')
 return '<div class="workspace-tab seed-tab'+(selected?' active':'')+(unread?' unread':'')+'"><button type="button" class="tab-select" role="tab" aria-haspopup="menu" aria-expanded="false" aria-selected="'+selected+'" data-seed-tab="'+seed+'" title="'+esc(title)+'" aria-label="'+esc(title)+'">'+
 (cover?'<img src="'+esc(cover.src)+'" alt="" draggable="false">':'<span class="seed-wait">'+seed.slice(-4)+'</span>')+
 (pinned?'<svg class="seed-pin" aria-hidden="true" viewBox="0 0 16 16"><path fill="currentColor" d="M4 1h8v2h-1v5l2 2v1H9l-1 5-1-5H3v-1l2-2V3H4z"/></svg>':'')+
 (generating?'<span class="gallery-job-mark" aria-hidden="true">↻</span>':'')+
 (queued?'<span class="gallery-job-mark queued" aria-hidden="true">◷</span>':'')+'</button></div>'
}
let seedMarkup='',shownSeed=null
// Display pins first without modifying the chronological eviction order.
function displayedSeedOrder(){
 return [...seedOrder.filter(k=>pinnedSeeds.has(k)),...seedOrder.filter(k=>!pinnedSeeds.has(k))]
}
function renderWorkspaceTabs(){
 const strip=$('#tabStrip');if(!strip||!workspaceReady||detachedReplay)return
 const drafts=workspaceTabs.filter(t=>t.state.config.editDraft)
 const key=config.editDraft?branchID:seedKey(config.seed)
 const html=displayedSeedOrder().map(seedTabMarkup).join('')+drafts.map((t,i)=>
  '<div class="workspace-tab seed-tab'+(t.id===branchID?' active':'')+'"><button type="button" class="tab-select" role="tab" aria-selected="'+(t.id===branchID)+'" data-draft="'+esc(t.id)+'" title="'+esc(t.name)+'"><span class="seed-wait">D'+(i+1)+'</span></button></div>').join('')
 if(html!==seedMarkup){
  seedMarkup=html;strip.innerHTML=html
  strip.querySelectorAll('[data-draft]').forEach(b=>bindDockHold(b,()=>chooseTab(b.dataset.draft),()=>discardDraft(b.dataset.draft),'horizontal'))
  strip.querySelectorAll('[data-seed-tab]').forEach(b=>bindDockHold(b,()=>chooseSeed(b.dataset.seedTab),()=>openSeedMenu(b,b.dataset.seedTab),'horizontal'))
 }
 if(shownSeed!==key&&strip.clientWidth&&(config.editDraft||seedOrder.includes(key))){
  shownSeed=key
  const selected=strip.querySelector('.active')
  if(selected){const r=selected.getBoundingClientRect(),v=strip.getBoundingClientRect();if(r.left<v.left)strip.scrollLeft-=v.left-r.left;else if(r.right>v.right)strip.scrollLeft+=r.right-v.right}
 }
}
function updateActiveTabLabel(){renderWorkspaceTabs()}
function renameWorkspaceTab(id=branchID){
 if(typeof id!=='string')id=branchID;
 let t=workspaceTabs.find(x=>x.id===id);if(!t)return;
 dialog('<div class="sectionhead"><h2>Rename tab</h2><button id="cancel" class="ghost">Close</button></div><label class="label" for="tabTitle">Name</label><input id="tabTitle" value="'+esc(t.name)+'"><div class="actions"><button id="save" class="primary">Rename</button></div>');
 $('#save').onclick=()=>{let name=$('#tabTitle').value.trim();if(!name)return;t=workspaceTabs.find(x=>x.id===id);if(!t)return;t.name=name;t.state.branchName=name;if(id===branchID)branchName=name;syncActiveTab();persistSaves();renderWorkspaceTabs();renderSaves();$('#dialog').close()}
}
function removeCheckpoint(id){
 if(running||!tabCheckpoints().some(x=>x.id===id))return;
 checkpoints=checkpoints.filter(x=>x.id!==id);
 for(let t of workspaceTabs)if(t.checkpointId===id)t.checkpointId=null;
 retentionDue=true;persistSaves();renderSaves();uiState({save:false})
}
function deleteCheckpointDialog(id){
 let cp=tabCheckpoints().find(x=>x.id===id);if(!cp||running)return;
 if(!uiSettings.confirmCheckpoint){removeCheckpoint(id);return}
 dialog('<div class="sectionhead"><h2>Delete checkpoint?</h2><button id="cancel" class="ghost">Cancel</button></div><p>'+esc(cp.name)+' · step '+cp.state.activeStep+' · σ '+Number(cp.state.sigma).toFixed(2)+'</p><p class="muted">This removes the saved checkpoint. Existing generation tabs remain available.</p><div class="actions"><button id="confirmCheckpointDelete" type="button" class="danger">Delete checkpoint</button></div>',{confirmation:true});
 $('#confirmCheckpointDelete').onclick=()=>{
  $('#dialog').close();removeCheckpoint(id);
 };
}
function renameCheckpoint(id){
 let cp=tabCheckpoints().find(x=>x.id===id);if(!cp||running)return;
 dialog('<div class="sectionhead"><h2>Rename checkpoint</h2><button id="cancel" class="ghost">Close</button></div><label class="label" for="cpName">Name</label><input id="cpName" value="'+esc(cp.name)+'"><div class="actions"><button id="save" class="primary">Rename</button></div>');
 $('#save').onclick=()=>{let name=$('#cpName').value.trim();if(!name)return;cp=tabCheckpoints().find(x=>x.id===id);if(!cp)return;cp.name=name;cp.customName=true;const item=gallery.find(g=>g.checkpointId===cp.id);if(item){item.name=name;storeGallery();renderGallery()}persistSaves();renderSaves();$('#dialog').close()}
}
function restoreSnapshot(entry,isBranch=false,fromStrip=false){
 if(running||!entry?.state)return;
 if(!isBranch&&!tabCheckpoints().some(c=>c.id===entry.id))return;
 freezeCurrent();
 let next=copyState(entry.state);
 if(isBranch){
  const original=next.branchID,id=uid(),name=nextTabName(next.branchName||'Restored tab');
  let checkpointId=copyTabCheckpoints(original,id,name,entry.checkpointId);
  next.branchID=id;next.branchName=name;next.paused=true;
  let tab={id,name,state:next,checkpointId};workspaceTabs.push(tab);loadTabState(tab,{skipPause:true});
 }else{
  // Return to this tab's saved state without opening another tab.
  let id=branchID,name=branchName;next.branchID=id;next.branchName=name;next.paused=true;next.previewSpec=null;
  const item=gallery.find(g=>g.checkpointId===entry.id)
  gallerySelected=item?.id??null
  if(item)next.previewSpec=copyState(item.spec)
  // Legacy snapshots of scheduled nodes predate stable cursor anchors.
  if(!next.cursorAnchor&&entry.nodeId)next.cursorAnchor={type:'checkpoint',stage:next.activeStage,key:entry.nodeId};
  let tab={id,name,state:next,checkpointId:entry.id},idx=workspaceTabs.findIndex(t=>t.id===id);
  if(idx>=0)workspaceTabs[idx]=tab;else workspaceTabs.push(tab);
  loadTabState(tab,{skipPause:true});
 }
 if(!fromStrip)$('.checkpoints').open=true
}
function renderSaves(){let c=$('#checkpointList'),b=$('#branchList'),own=tabCheckpoints();if(!c||!b)return;$('#branchName').textContent=branchName;$('#cpCount').textContent=own.length+' active · '+archive.length+'/10 archived';const row=(item,kind)=>{let q=item.state;return '<div class="checkpointrow"><div class="cptext">'+esc(item.name)+'<small>Step '+q.activeStep+'/'+q.total+' · p'+Math.round(q.position)+' · σ '+Number(q.sigma).toFixed(2)+' · '+q.width+'×'+q.height+'</small></div><button data-restore="'+kind+':'+item.id+'" '+(running?'disabled':'')+'>'+(kind==='branch'?'Open branch':'Restore')+'</button>'+ (kind==='cp'?'<button class="ghost" data-cp-rename="'+item.id+'" '+(running?'disabled':'')+'>Rename</button><button class="ghost cpdelete" data-cp-delete="cp:'+item.id+'" aria-label="Remove '+esc(item.name)+'" '+(running?'disabled':'')+'>×</button>':'')+(kind==='branch'?'<button class="ghost cpdelete" data-cp-delete="'+kind+':'+item.id+'" aria-label="Remove '+esc(item.name)+'" '+(running?'disabled':'')+'>×</button>':'')+'</div>'};c.innerHTML=own.length?own.map(x=>row(x,'cp')).join(''):'<p class="cpempty">No checkpoints yet. Save while paused or add a checkpoint node.</p>';b.innerHTML=branches.length?'<div class="branchbar">Closed tabs / previous branch states</div>'+branches.map(x=>row(x,'branch')).join(''):'';
 if(archive.length)b.insertAdjacentHTML('afterbegin','<div class="branchbar">Previous checkpoints</div>'+archive.map(x=>row({...x,name:x.name+' · Seed '+x.state.config.seed},'archive')).join(''))
 c.parentElement.querySelectorAll('[data-restore]').forEach(el=>el.onclick=()=>{let [kind,id]=el.dataset.restore.split(':'),item=(kind==='cp'?own:kind==='archive'?archive:branches).find(x=>x.id===id);if(kind==='archive')return restoreArchived(item);if(item)restoreSnapshot(item,kind==='branch')});c.parentElement.querySelectorAll('[data-cp-rename]').forEach(el=>el.onclick=()=>renameCheckpoint(el.dataset.cpRename));c.parentElement.querySelectorAll('[data-cp-delete]').forEach(el=>el.onclick=()=>{let [kind,id]=el.dataset.cpDelete.split(':');if(kind==='archive'){archive=archive.filter(x=>x.id!==id);persistSaves();renderSaves();return}if(kind==='cp'){deleteCheckpointDialog(id);return}let item=branches.find(x=>x.id===id);if(!item)return;dialog('<div class="sectionhead"><h2>Delete archived tab?</h2><button id="cancel">Cancel</button></div><p>'+esc(item.name)+'</p><p class="muted">This permanently removes the archived state.</p><div class="actions"><button id="confirmArchiveDelete" class="danger">Delete archive</button></div>',{confirmation:true});$('#confirmArchiveDelete').onclick=()=>{$('#dialog').close();branches=branches.filter(x=>x.id!==id);checkpoints=checkpoints.filter(c=>c.ownerTabId!==item.state.branchID);persistSaves();renderSaves()}});updateDockControls()}
function checkpointDialog(){if(!canSaveDockCheckpoint())return;dialog('<div class="sectionhead"><h2>Save checkpoint</h2><button id="cancel" class="ghost">Close</button></div><label class="label">Name</label><input id="cpTitle" value="Checkpoint '+activeStep+'"><p class="info">Stores the current latent state, sigma, prompt packages, noise seed and timeline. Restoring returns this tab to the saved state. Duplicate the tab first to preserve an alternate future.</p><div class="actions"><button id="save" class="primary">Save checkpoint</button></div>');$('#save').onclick=()=>{saveCheckpoint($('#cpTitle').value.trim());$('#dialog').close();$('.checkpoints').open=true}}
function injectionSeed(e,source=config){let value=e.node?.noiseSeed;if(value!==undefined&&value!==''&&value!=='auto')return Number(value)>>>0;return ((source._noiseSeed??(Number(source.seed)||123))^Math.imul(e.global+1,2654435761)^Math.imul(e.stage+1,1013904223))>>>0}
function applyInjection(e){if(e.to<=e.from)return;lastNoiseSeed=injectionSeed(e);latentKey=(Math.imul(latentKey^lastNoiseSeed,1664525)+1013904223)>>>0}

function splitTop(s,sep){let a=[],start=0,stack=[],quote=false;for(let i=0;i<s.length;i++){let c=s[i];if(c==='\\'){i++;continue}if(c===sep&&!stack.length){a.push(s.slice(start,i));start=i+1;continue}if('[('.includes(c))stack.push(c);else if(c===']'&&stack.at(-1)==='['||c===')'&&stack.at(-1)==='(')stack.pop()}a.push(s.slice(start));return a}
function bracketEnd(s,i){let d=0;for(let j=i;j<s.length;j++){if(s[j]==='\\'){j++;continue}if(s[j]==='[')d++;if(s[j]===']'&&--d===0)return j}return -1}
function scheduleSyntax(full){
 if(!full.startsWith('[')||bracketEnd(full,0)!==full.length-1)return null;
 let a=splitTop(full.slice(1,-1),':'),t=a.at(-1).trim();
 if(a.length<2||a.length>3||!/^\d*\.?\d+$/.test(t))return null;
 let before=a.length===2?'':a[0],after=a.length===2?a[0]:a[1],mode=before&&after?'switch':before?'off':'on',body=after||before,when=Number(t),until=null,whenToken=t,untilToken=null;
 let nested=scheduleSyntax(body.trim());
 if(mode==='on'&&nested?.mode==='off'){mode='window';until=nested.when;untilToken=nested.whenToken;body=nested.body}
 else if(mode==='off'&&nested?.mode==='on'){mode='window';until=when;untilToken=whenToken;when=nested.when;whenToken=nested.whenToken;body=nested.body}
 return {mode,when,until,whenToken,untilToken,before,after,body};
}
// Forge Neo prompt comments: # and // to the end of a line, /* ... */ blocks.
function promptComments(text){
 let regions=[];
 for(let i=0;i<text.length;i++){
  if(text[i]==='\\'){i++;continue}
  let marker=text.startsWith('/*',i)?'/*':text.startsWith('//',i)?'//':text[i]==='#'?'#':null;
  if(!marker)continue;
  let bodyStart=i+marker.length,bodyEnd,end;
  if(marker==='/*'){let close=text.indexOf('*/',bodyStart);bodyEnd=close<0?text.length:close;end=close<0?text.length:close+2}
  else{let next=text.slice(bodyStart).search(/[\r\n]/);bodyEnd=next<0?text.length:bodyStart+next;end=bodyEnd}
  regions.push({start:i,end,bodyStart,bodyEnd,marker});i=end-1;
 }
 return regions;
}
function maskPromptComments(text,regions=promptComments(text)){
 let result='',pos=0;
 for(let c of regions){result+=text.slice(pos,c.start)+text.slice(c.start,c.end).replace(/[^\r\n]/g,' ');pos=c.end}
 return result+text.slice(pos);
}
function sourceParts(text,negative=false){
 let out=[],comments=promptComments(text);
 function scan(s,offset,parent=null,comment=null){
  for(let i=0;i<s.length;i++){if(s[i]==='\\'){i++;continue}
   if(s[i]==='['){let end=bracketEnd(s,i);if(end<0)continue;let full=s.slice(i,end+1),parsed=scheduleSyntax(full);
    if(parsed){let id=uid(),word=parsed.body.match(/[\p{L}\p{N}_-]+/u)?.[0]||'prompt',a=offset+i,b=offset+end+1;let item={id,negative,parent,text:text.slice(a,b),start:a,end:b,name:word+'@'+parsed.when,enabled:!comment,comment,...parsed};out.push(item);
     if(parsed.mode!=='window')scan(full.slice(1,-1),a+1,id,comment);
    }else scan(full.slice(1,-1),offset+i+1,parent,comment);
    i=end;
   }
  }
 }
 scan(maskPromptComments(text,comments),0);
 for(let c of comments)scan(text.slice(c.bodyStart,c.bodyEnd),c.bodyStart,null,c);
 return out.sort((a,b)=>a.start-b.start||b.end-a.end);
}
function togglePromptText(text,p){
 if(p.enabled)return text.slice(0,p.start)+'/*'+text.slice(p.start,p.end)+'*/'+text.slice(p.end);
 let c=p.comment;if(!c)return text;
 // Uncomment only this package. Any neighboring text in the same comment stays commented.
 let left=text.slice(c.bodyStart,p.start),right=text.slice(p.end,c.bodyEnd);
 let wrap=x=>x.trim()?'/*'+x+'*/':x;
 return text.slice(0,c.start)+wrap(left)+text.slice(p.start,p.end)+wrap(right)+text.slice(c.end);
}
function togglePromptPackage(p){
 if(running)return;
 setMaster(p.key,togglePromptText(masterText(p.key),p));
}
const masterKeys=['positive','negative','hrpositive','hrnegative'];
function isHiresKey(key){return key.startsWith('hr')}
function isNegativeKey(key){return key.endsWith('negative')}
function currentMasterKey(){return masterKeys.includes(config.promptView)?config.promptView:'positive'}
function masterLabel(key){return (isNegativeKey(key)?'Negative':'Positive')+(isHiresKey(key)?' hires':'')}
function masterText(key){if(typeof key==='boolean')key=key?'negative':'positive';return config.master[key]??config.master[key.replace(/^hr/,'')]??''}
// Keep schedule identity independent from the semantic on/off badge color.
const promptPalette=['#b9a2ff','#65d9c2','#f5b969','#ec8fbc','#8cbdff','#d9e07b','#f49b87','#91e2a0','#d4a2e9','#79c9df','#e3c69d','#9fa5ff'];
function promptScheduleColor(p){
 if(!p)return colors.prompt;
 let i=p.colorSlot??0;
 return promptPalette[i]||'hsl('+Math.round((i*137.508+205)%360)+' 74% 66%)';
}
function assignPromptColors(next,old){
 let previous=new Map(old.map(p=>[p.id,p.colorSlot])),occupied=new Set();
 let independent=next.filter(p=>!isHiresKey(p.key)||config.master[p.key]!=null);
 for(let p of independent){let slot=previous.get(p.id);if(Number.isInteger(slot)&&slot>=0&&!occupied.has(slot)){p.colorSlot=slot;occupied.add(slot)}}
 let slot=0;
 for(let p of independent){if(p.colorSlot!=null)continue;while(occupied.has(slot))slot++;p.colorSlot=slot;occupied.add(slot)}
 for(let key of ['hrpositive','hrnegative'])if(config.master[key]==null){
  let base=next.filter(p=>p.key===key.slice(2));
  next.filter(p=>p.key===key).forEach((p,i)=>{p.colorSlot=base[i]?.colorSlot??0;if(base[i]?.customName){p.name=base[i].name;p.customName=true}});
 }
}
function rebuildPackages(){
 // Use the same inheritance marker for typing, imports and saved drafts.
 // Only explicit overrides are persisted in the Hires metadata.
 for(const key of ['hrpositive','hrnegative']){
  if(!config.master[key]?.trim())config.master[key]=null
 }
 let old=packages||[],used=new Set(),next=[];
 for(let key of masterKeys){
  let parts=sourceParts(masterText(key),isNegativeKey(key));
  let matches=new Map();
  let available=p=>(p.key||(p.negative?'negative':'positive'))===key&&!used.has(p.id)&&p.mode!=='static';
  // Exact text gets first claim on its prior identity, even after insertions/reordering.
  for(let item of parts){let found=old.find(p=>available(p)&&p.text===item.text&&p.start===item.start)||old.find(p=>available(p)&&p.text===item.text);if(found){matches.set(item.id,found);used.add(found.id)}}
  for(let item of parts){if(matches.has(item.id))continue;let found=old.find(p=>available(p)&&p.start===item.start);if(found){matches.set(item.id,found);used.add(found.id)}}
  for(let item of parts){item.key=key;let found=matches.get(item.id);
   if(found){let oldId=item.id;item.id=found.id;if(found.customName){item.name=found.name;item.customName=true}for(let child of parts)if(child.parent===oldId)child.parent=item.id;}
  }
  next.push(...parts);
 }
 assignPromptColors(next,old);
 packages=next;
}
function importMasters(m){
 let f=m.fields;
 config.master={positive:m.pos,negative:m.negative,hrpositive:f['Hires prompt']||null,hrnegative:f['Hires negative prompt']||null};
 let legacy=f['Hires sigma reset tags'];
 if(legacy&&!/<hrreset:/i.test(config.master.positive)&&!/<hrreset:/i.test(config.master.hrpositive||''))config.master.positive+=' '+legacy.replace(/<(?:reset|rewind):/gi,'<hrreset:');
 config.promptView='positive';
}
function ensureMasters(){if(!config.master)importMasters(metadata(raw));if(!('hrpositive' in config.master)){let m=metadata(raw);config.master.hrpositive=m.fields['Hires prompt']||null;config.master.hrnegative=m.fields['Hires negative prompt']||null;}rebuildPackages();syncTagNodes();}
function directSigma(target){return /^sigma=/i.test(target||'')}
function validSigma(value){
 return /^(?:\d+\.?\d*|\.\d+)$/.test(value)&&Number.isFinite(Math.fround(Number(value)))&&Math.fround(Number(value))>0
}
function resetSource(text){
 return [...maskPromptComments(text).matchAll(/<((?:hr\d*)?(?:reset|rewind))\s*:\s*([^:>]+):([^:>]+)(?::([^>]*))?>/gi)].map(m=>{
  const options=(m[4]||'').split(':').filter(Boolean),mode=['matched','exact','shared'].includes(options[0])?options.shift():(/^abs/i.test(m[3].trim())?'exact':'matched')
  const t={kind:m[1].toLowerCase(),pass:tagPass(m[1]),trigger:m[2].trim(),target:m[3].trim(),mode,text:m[0],start:m.index,end:m.index+m[0].length}
  for(const option of options){let [k,v]=option.split('=');if(k==='steps'&&/^\d+$/.test(v)&&Number(v)<=300){t.recovery='custom';t.added=Number(v)}else if(k==='seed'&&validSeedOption(v))t.noiseSeed=v}
  if(directSigma(t.target)){
   t.mode='exact'
  }
  return t
 })
}
function resetTag(n,si,trigger=String(n.at)){
 return '<'+passPrefix(si)+'reset:'+trigger+':'+n.target+(n.mode==='matched'?'':':'+(n.mode||'exact'))+(n.recovery==='custom'?':steps='+n.added:'')+(n.noiseSeed!==undefined&&n.noiseSeed!==''&&n.noiseSeed!=='auto'?':seed='+n.noiseSeed:'')+'>'
}
function loraSource(text){return [...maskPromptComments(text).matchAll(/<lora:([^:>]+):(-?\d*\.?\d+)([^>]*)>/gi)].map(m=>({name:m[1],weight:Number(m[2]),tail:m[3],text:m[0],start:m.index,end:m.index+m[0].length}))}
function passResetTags(si){
 let main=resetSource(masterText('positive')).map(t=>({...t,key:'positive'}));
 if(!si)return main.filter(t=>t.pass===0);
 let tags=main.filter(t=>t.pass===si),count=new Map();
 for(let t of tags)count.set(t.text,(count.get(t.text)||0)+1);
 if(config.master.hrpositive!=null)for(let t of resetSource(config.master.hrpositive).filter(t=>t.pass===si)){
  if(count.get(t.text)>0)count.set(t.text,count.get(t.text)-1);else tags.push({...t,key:'hrpositive'});
 }
 return tags;
}
function syncTagNodes(){
 for(let [si,st] of stages.entries()){
  let old=st.nodes.filter(n=>n.tag),used=new Set();let tags=passResetTags(si);
  let nodes=tags.map(t=>{let found=old.find(n=>!used.has(n.id)&&n.tag===t.text&&(!n.tagKey||n.tagKey===t.key))||old.find(n=>!used.has(n.id)&&n.at===posOf(t.trigger,st.steps)&&n.target===t.target);
    if(found)used.add(found.id);return {...found,id:found?.id||uid(),type:'noise',clock:'scheduler',at:posOf(t.trigger,st.steps),target:t.target,mode:t.mode,recovery:t.recovery||'auto',added:t.added??0,noiseSeed:t.noiseSeed,tag:t.text,tagKey:t.key};});
  st.nodes=[...st.nodes.filter(n=>!n.tag),...nodes,...extensionNodes(si,st,old,used),...luminanceNodes(si,old,used)];
 }
}
// The textarea can contain a newer value than the saved recipe (e.g. a
// mobile keyboard commits text while the user presses a dock button).
function commitPromptField(){
 if(running||liveLock||!config.master)return false
 const key=currentMasterKey(),field=$('#masterPrompt')
 if(promptDisplayedBranch!==branchID||promptDisplayedKey!==key||field.value===masterText(key)||field.value===promptDisplayedValue)return false
 config.master[key]=isHiresKey(key)&&!field.value.trim()?null:field.value
 rebuildPackages();syncTagNodes();recompileFuture(null,false);scheduleWorkspaceSave()
 return true
}
function setMaster(key,value){config.master[key]=isHiresKey(key)&&!value.trim()?null:value;rebuildPackages();syncTagNodes();recompileFuture()}
function replaceSource(key,start,end,text){if(typeof key==='boolean')key=key?'negative':'positive';let old=masterText(key);setMaster(key,old.slice(0,start)+text+old.slice(end))}
function metadata(s){let match=s.match(/(?:^|\n)Steps:\s*/i);if(!match)throw Error('Metadata needs a Steps: line.');let prompts=s.slice(0,match.index).trim(), neg=prompts.match(/(?:^|\n)Negative prompt:\s*/i),pos=neg?prompts.slice(0,neg.index):prompts,negative=neg?prompts.slice(neg.index+neg[0].length):'';let line=s.slice(match.index).split(/\r?\nTimeline: /,1)[0].trim(), fields={};let re=/(?:^|,\s*)([\w][\w /.-]*?):\s*("(?:[^"\\]|\\.)*"|[^,]*)/g,m;while((m=re.exec(line))){let v=m[2].trim();if(v.startsWith('"')){try{v=JSON.parse(v)}catch{v=v.slice(1,-1)}}fields[m[1]]=v}return {pos,negative,fields}}
const number=(v,d)=>Number.isFinite(Number(v))&&v!==''&&v!=null?Number(v):d;
function stage(label,n,cfg,strength=1,scale=1){return {id:uid(),label,steps:clamp(Math.round(n),1,300),cfg,strength,scale,nodes:[]}}
function posOf(v,n){let f=Number(v);if(!Number.isFinite(f))return 0;return clamp(Math.round(String(v).includes('.')&&f<=1?f*n:f),0,n)}
function importMeta(s,source=null,{newWorkspace=false,name='Imported'}={}){
 if(liveLock)return
 let {pos,negative,fields:f}=metadata(s)
 const imageTag=portableImgSource(pos);pos=stripImgSource(pos)
 const tags=hiresTags(pos),passCount=Math.max(f['Hires upscale']||f['Hires steps']?2:1,...tags.map(t=>t.index+1)),controls=importControlMetadata(f,passCount)
 let seed=f.Seed||'-1'
 if(newWorkspace){
  // A draft needs a stable seed collection before any GPU job exists.
  if(String(seed).trim()==='-1'){do{seed=newGenerationSeed({})}while(seedOrder.includes(seed))}
  const key=seedKey(seed)
  if(key===null)throw Error('Choose a valid starting seed.')
  seed=key
  if(seedCapacityFull(key))throw Error(seedCapacityMessage)
  // Validate numbered passes before replacing the editor's binding.
  const seen=new Set()
  for(const t of tags){if(seen.has(t.index))throw Error('Duplicate Hiresfix pass '+t.index);seen.add(t.index)}
  for(let i=1;i<passCount;i++)if(!seen.has(i)&&!(i===1&&(f['Hires upscale']||f['Hires steps'])))throw Error('Missing Hiresfix pass '+i)
  if(!leaveEditor())throw Error('Wait for the current request to finish.')
  branchID=uid();branchName=nextTabName(name);gallerySelected=null;galleryRestoreRevision++
 }else if(workspaceReady){
  if(config._live||config._baseImage){syncActiveTab();branchID=uid();branchName='Original';gallerySelected=null}else archiveCurrent()
 }
 // Older Forge metadata may combine the sampler and scheduler in one field.
 const legacyDpm=/^DPM\+\+ 2M (Karras|Exponential|Normal|Simple|SGM Uniform)$/i.exec(f.Sampler||'')
 if(legacyDpm){
  f.Sampler='DPM++ 2M'
  f['Schedule type']||=samplingChoices.scheduler.find(v=>v.toLowerCase()===legacyDpm[1].toLowerCase())
 }
 raw=s;imported=f;packages=[];let sz=(f.Size||'864x488').split('x').map(Number)
 config={generationId:uid()+uid(),steps:number(f.Steps,30),sampler:f.Sampler||'Euler a',scheduler:f['Schedule type']||'Automatic',cfg:number(f['CFG scale'],6),seed,width:sz[0]||864,height:sz[1]||488,model:f.Model||'',rng:f.RNG||'CPU'};
let hasHires=!!(f['Hires upscale']||f['Hires steps']),imgStrength=imageTag?.strength??f['Img2img denoising strength']??(!hasHires?f['Denoising strength']:null);
let isImg2img=imgStrength!=null&&imgStrength!==''&&Number.isFinite(Number(imgStrength));
if(isImg2img){config.img2imgImage=source;config.img2imgResize=imageTag?.resize||f['Timeline Resize']||'crop';config.img2imgLegacy=(!source||!!source.savedKey)&&(imageTag?imageTag.mode==='latent':!!f['Timeline Img2img']);config.img2imgPortable=imageTag?.tag}
let base=stage('Base pass',config.steps,config.cfg,isImg2img?clamp(Number(imgStrength),.01,1):1);base.img2img=isImg2img;stages=[base];importMasters({pos,negative,fields:f});rebuildPackages();
if(f['Hires upscale']||f['Hires steps']){let hs=stage('Hiresfix',number(f['Hires steps'],config.steps)||config.steps,number(f['Hires CFG Scale'],config.cfg),number(f['Denoising strength'],.35),number(f['Hires upscale'],1.5));hs.upscaler=f['Hires upscaler']||'Latent';hs.reported=number(f['Hires sigma reset steps'],0);stages.push(hs)}applyHiresTags(masterText('positive'),{initial:true});syncHiresTags();syncTagNodes();
controls.forEach((u,i)=>{if(u&&stages[i])stages[i].control=u})
// Forge already decodes the final sampling step of each pass.
resetRun();draw()
 if(newWorkspace){
  config.parallelGallery=true
  registerSeed(seedKey(config.seed))
  const slot=addStartingSlot()
  persistSaves();renderWorkspaceTabs();renderSaves()
  return slot
 }
}
function importReplayDraft(text,source=null,name='Imported'){
 if(running||liveLock||decodingNow||remoteSubmitting)throw Error('Pause generation before importing metadata.')
 return importMeta(text,source,{newWorkspace:true,name})
}
function hasSigmaGrid(st){return st.grid?.length===st.steps+1&&st.gridKey===gridKey(st)}
function nearestSigmaStep(st,value){
 let best=0,distance=Infinity
 for(let step=0;step<=st.steps;step++){
  const delta=Math.abs(sigma(st,step)-value)
  if(delta<distance){best=step;distance=delta}
 }
 return best
}
function sigma(st,p){
 if(p>=st.steps)return 0
 if(hasSigmaGrid(st)){
  let u=clamp((1-st.strength)*st.steps+st.strength*p,0,st.steps),i=Math.floor(u)
  return st.grid[i]+((st.grid[i+1]??0)-st.grid[i])*(u-i)
 }
 let frac=1-st.strength+st.strength*p/st.steps;let max=14.614,min=.0292,rho=7;if(estimatedScheduler(st).toLowerCase().includes('karras'))return Math.pow(Math.pow(max,1/rho)+frac*(Math.pow(min,1/rho)-Math.pow(max,1/rho)),rho);if(estimatedScheduler(st).toLowerCase().includes('exponential'))return max*Math.pow(min/max,frac);return max*Math.pow(min/max,Math.pow(frac,1.4))}
function ancestral(a,b,st){if(!/ancestral|euler a|dpm2 a|sde/i.test(passSampler(st))||a<=0||b<=0)return 0;return Math.min(b,Math.sqrt(Math.max(0,b*b*(a*a-b*b)/(a*a))))}
function targetPos(st,n){let t=String(n.target??'0.2');if(/^abs/i.test(t)){let q=t.slice(3),f=Number(q.replace('%',''))/(q.includes('%')?100:1);return Math.round(st.steps*(1-f/Math.max(.001,st.strength)))}if(t.endsWith('%')){let q=clamp(Number(t.slice(0,-1))/100,0,1),goal=sigma(st,n.at)+q*(sigma(st,0)-sigma(st,n.at)),best=0;for(let i=0;i<=st.steps;i++)if(Math.abs(sigma(st,i)-goal)<Math.abs(sigma(st,best)-goal))best=i;return best}return posOf(t,st.steps)}
// Forge Neo uses one scheduling domain: 0–1 for base, 1–2 for hires.
function promptEvalMultiplier(){return /^(Heun|DPM2|DPM\+\+ SDE|Restart)$/i.test(config.sampler)?2:1}
function promptStage(si){return stages[si]||(si?hiresDraft():stages[0])}
function promptEvalCount(si){return promptStage(si).steps*promptEvalMultiplier()}
function promptEndpoint(v,token){
 if(String(token).includes('.'))return Number(v);
 let base=promptEvalCount(0);
 return v<=base?v/base:1+(v-base)/promptEvalCount(1);
}
function promptRawBoundary(p,st){let si=st===stages[0]?0:1,n=st.steps*promptEvalMultiplier(),t=Number(p.when);return String(p.whenToken).includes('.')?(t-si)*n:t-(si?promptEvalCount(0):0)}
function promptBoundary(p,st){
 let si=st===stages[0]?0:1,n=st.steps*promptEvalMultiplier(),m=promptEvalMultiplier(),raw=promptRawBoundary(p,st);
 let k=Math.trunc(raw+1e-9);
 // Neo clamps the compiled schedule to the original pass and the reset
 // extension extends its last conditioning state, not the transition times.
 if(k<=0)return 0;
 if(k>=n)return Infinity;
 return Math.ceil((k+1)/m);
}
function promptTokenForStep(step,si=0){
 let m=promptEvalMultiplier(),n=promptStage(si).steps;
 step=Math.max(0,Math.round(step));
 if(step===0)return (si?1:0)+'.0';
 if(step>n||step===1&&m===1)return null;
 return String((si?promptEvalCount(0):0)+(step*m-1));
}
function promptInterval(p){
 let a=promptEndpoint(p.when,p.whenToken),b=p.mode==='window'?promptEndpoint(p.until,p.untilToken):2;
 return {a:p.mode==='off'?0:a,b:p.mode==='off'?a:b,switch:p.mode==='switch'};
}
function promptInitial(p,st){
 let at=promptBoundary(p,st);
 if(p.mode==='window')return at===0&&promptBoundary({when:p.until,whenToken:p.untilToken},st)>0;
 if(p.mode==='on')return at===0;
 if(p.mode==='off')return at>0;
 return true;
}
function promptEvents(st){
 let si=stages.indexOf(st);
 return packages.filter(p=>p.enabled!==false&&p.mode!=='static'&&isHiresKey(p.key||'positive')===(si!==0)).flatMap(p=>{
  let at=promptBoundary(p,st), event={id:st.id+'-'+p.id,type:'prompt',clock:'executed',at,pkg:p.id,imported:true,action:p.mode==='window'?'on':p.mode};
  let end=p.mode==='window'?promptBoundary({when:p.until,whenToken:p.untilToken},st):Infinity;
  if(p.mode==='window'&&end<=at)return [];
  // A boundary at zero is already reflected in the initial conditioning;
  // a boundary beyond the pass never fires, even when sigma reset adds steps.
  let inPass=promptRawBoundary(p,st)>=0;
  let events=inPass&&Number.isFinite(at)?[event]:[];
  if(p.mode==='window'&&end>0&&Number.isFinite(end))events.push({...event,id:event.id+'-off',at:end,action:'off'});
  return events;
 }).sort((a,b)=>a.at-b.at)
}
const cfgNumber=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
function cfgEndpoint(raw){
 let t=raw.trim(),percent=t.endsWith('%'),integer=/^[+-]?\d+$/.test(t);
 let num=percent?t.slice(0,-1).trim():t,v=Number(num);if(!cfgNumber.test(num)||!Number.isFinite(v))throw Error('Invalid CFG endpoint');
 if(integer){if(v<1)throw Error('Step endpoint must be at least 1');return {kind:'step',value:v,label:t}}
 if(percent)v/=100;if(v<=0||v>1)throw Error('Fractional endpoint must be >0 and ≤1');return {kind:'fraction',value:v,label:t}
}
function parseCfg(payload){
 let parts=payload.split(':'),result=[];
 for(let [i,part] of parts.entries()){
  let a=part.split(',').map(x=>x.trim()),last=i===parts.length-1;
  if(!cfgNumber.test(a[0])||!Number.isFinite(Number(a[0]))||a.length>2||(!last&&a.length!==2))throw Error('Expected CFG,end or final CFG');
  let end=a.length===2?cfgEndpoint(a[1]):{kind:'fraction',value:1,label:'end'};
  if(last&&(end.kind!=='fraction'||Math.abs(end.value-1)>1e-9))throw Error('Final endpoint must be 1.0, 100%, or omitted');
  if(!last&&end.kind==='fraction'&&Math.abs(end.value-1)<1e-9)throw Error('Only the final stage can end at 100%');
  let prev=result.at(-1)?.end;if(prev&&end.kind===prev.kind&&end.value<=prev.value+(end.kind==='fraction'?1e-9:0))throw Error('CFG endpoints must increase');
  result.push({value:Number(a[0]),end});
 }
 return result;
}
function cfgSource(text,key){
 return [...maskPromptComments(text).matchAll(/<\s*((?:hr\d*)?cfg)\s*:\s*([^>]*)>/gi)].map(m=>{
  let t={kind:m[1].toLowerCase(),pass:tagPass(m[1]),text:m[0],key,start:m.index,end:m.index+m[0].length,parts:null,error:null};
  try{t.parts=parseCfg(m[2])}catch(e){t.error=e.message}return t;
 });
}
function activeCfgTag(si){
 let a=cfgSource(masterText('positive'),'positive');
 if(si===0)return a.filter(t=>t.pass===0).at(-1);
 let b=config.master.hrpositive!=null?cfgSource(masterText('hrpositive'),'hrpositive').filter(t=>t.pass===si):[];
 return b.at(-1)||a.filter(t=>t.pass===si).at(-1);
}
function resolveCfg(t,n){
 if(!t?.parts)return null;let prev=0,result=[];
 for(let [i,p] of t.parts.entries()){
  let end=p.end.kind==='step'?p.end.value:Math.max(1,Math.ceil(p.end.value*n-1e-9));
  if((i<t.parts.length-1&&end>=n)||end<=prev)return null;
  result.push({value:p.value,at:prev,end});prev=end;
 }
 return prev===n?result:null;
}
function cfgEvents(st,n){
 let si=stages.indexOf(st),tag=activeCfgTag(si);
 if(!resolveCfg(tag,st.steps))return [];
 return (resolveCfg(tag,n)||[]).map((p,i)=>({id:st.id+'-cfg-'+i,type:'change',setting:'cfg',clock:'executed',at:p.at,value:p.value,cfgTag:tag,cfgPart:i,imported:true}));
}
function hiresPixels(size,scale){return Math.round(size*scale/8)*8}
const MAX_PASS_STEPS=2500
function executedCounts(){
 const counts=stages.map(()=>0)
 for(const e of plan)if(e.type==='step')counts[e.stage]++
 return counts
}
function compile(){
 // The master prompt is the source of truth. Reconcile derived schedules
 // and tags even when compiling a restored snapshot or a new generation.
 rebuildPackages();syncTagNodes()
 const ids=new Set(packages.map(p=>p.id))
 for(const st of stages)st.nodes=st.nodes.filter(n=>n.type!=='change'||n.setting!=='package'||ids.has(n.package))
 for(const id of Object.keys(overrides||{}))if(!ids.has(id))delete overrides[id]
 normalizeImg2img()
 compilePasses()
 // Only scheduled CFG needs a second pass against the expanded step counts.
 if(stages.some((_,i)=>activeCfgTag(i)))compilePasses(executedCounts())
 applyEventOrder()
}
function compilePasses(counts=null){let out=[],r=[],g=0;let W=config.width,H=config.height;for(let si=0;si<stages.length;si++){let st=stages[si],local=0,p=0,fired=new Set(),events=[...st.nodes.filter(n=>!(n.type==='change'&&n.setting==='package'&&packages.find(p=>p.id===n.package)?.enabled===false)),...promptEvents(st),...controlEvents(st),...(counts?cfgEvents(st,counts[si]):[])],recoveryUntil=0,currentSigma=sigma(st,0);if(si){W=hiresPixels(W,st.scale);H=hiresPixels(H,st.scale);let ev={id:'hires-'+st.id,type:'hires',stage:si,global:g,local,p,from:0,to:currentSigma,noise:currentSigma,width:W,height:H};out.push(ev);r.push({kind:'event',...ev})}r.push({kind:'pass',stage:si,global:g,width:W,height:H});
if(!si&&st.img2img){let ev={id:'img2img-'+st.id,type:'img2img',stage:si,global:g,local,p,from:0,to:currentSigma,noise:currentSigma,width:W,height:H};out.push(ev);r.push({kind:'event',...ev})}
let sigmaAnchor=null
function scaledSigma(position){
 if(!sigmaAnchor)return sigma(st,position)
 const {at,value}=sigmaAnchor
 return position===at?value:value*(sigma(st,position)/sigma(st,at))
}
let lastNoise=0,range=null;const flush=()=>{if(range){r.push(range);range=null}};
function emit(e){flush();out.push(e);r.push({kind:'event',...e})}
function step(from,to,p0,p1,recovery=false){let fr=ancestral(from,to,st),ev={type:'step',stage:si,global:g+1,local:local+1,p:p1,from,to,noise:fr,width:W,height:H,recovery};if(sigmaAnchor)ev.sigmaAnchor=sigmaAnchor;out.push(ev);if(!range||range.recovery!==recovery){flush();range={kind:'range',stage:si,global:g,local,p:p0,from,to,noise:fr,end:g+1,endLocal:local+1,endP:p1,recovery,series:[{sigma:from,noise:0},{sigma:to,noise:fr}]}}else{range.to=to;range.end=g+1;range.endLocal=local+1;range.endP=p1;range.series.push({sigma:to,noise:fr})}g++;local++;lastNoise=fr;currentSigma=to}
// Index once. A rewind can revisit a position but must never fire a node twice.
const scheduled=new Map(),executed=new Map()
const priority={preview:0,checkpoint:1,pause:2,change:3,control:3,noise:4,render:5}
for(const type of plugins.keys())priority[type]=3
for(const node of events){
 const index=node.clock==='executed'?executed:scheduled
 if(!index.has(node.at))index.set(node.at,[])
 index.get(node.at).push(node)
}
for(const bucket of scheduled.values())if(bucket.length>1)bucket.sort((a,b)=>(priority[a.type]??9)-(priority[b.type]??9))
function checkExec(){
 for(const n of executed.get(local)||[])if(!fired.has(n.id)){
  fired.add(n.id)
  emit({type:n.type,node:n,stage:si,global:g,local,p,from:currentSigma,to:currentSigma,noise:0,width:W,height:H})
 }
}
// Each iteration advances a sample or consumes a previously unfired reset.
// Keep one overflow step so the editor remains usable but submission fails.
while(p<=st.steps&&local<=MAX_PASS_STEPS){
 checkExec()
 let rewind=false
 for(const n of scheduled.get(p)||[]){
  if(fired.has(n.id))continue
  fired.add(n.id)
  if(n.type==='noise'&&directSigma(n.target)){
   const raw=n.target.slice(6),terminal=p===st.steps
   const count=terminal?(n.added||6):0
   const valid=validSigma(raw)&&Number.isInteger(count)&&count>=0&&count<=300
   const value=valid?Number(raw):currentSigma,at=terminal?0:p
   emit({type:'noise',node:n,stage:si,global:g,local,p,from:currentSigma,to:value,
    noise:Math.sqrt(Math.max(0,value**2-currentSigma**2)),target:at,added:count,
    width:W,height:H,direct:true,invalidSigma:!valid})
   sigmaAnchor={at,value}
   currentSigma=value
   // A completed latent has no remaining steps. Use a separate recovery tail.
   for(let k=0;k<count&&local<=MAX_PASS_STEPS;k++){
    const a=p*k/count,b=p*(k+1)/count
    step(scaledSigma(a),scaledSigma(b),a,b,true);checkExec()
   }
   continue
  }
  if(n.type==='noise'){sigmaAnchor=null;let target=targetPos(st,n),a=currentSigma,b=sigma(st,target),delta=p-target,steps=n.recovery==='custom'?clamp(Math.round(n.added),0,300):Math.max(0,delta),budget=Math.sqrt(Math.max(0,b*b-a*a));if(n.mode==='matched'&&ancestral(sigma(st,Math.max(0,target-1)),b,st)>0){let targetNoise=ancestral(sigma(st,Math.max(0,target-1)),b,st),credit=lastNoise;budget=Math.sqrt(Math.max(0,targetNoise*targetNoise-credit*credit));}emit({type:n.type,node:n,stage:si,global:g,local,p,from:a,to:b,noise:budget,target,added:steps,width:W,height:H});currentSigma=b;if(delta>0&&n.recovery==='custom'){for(let k=0;k<steps&&local<=MAX_PASS_STEPS;k++){let q=target+(p-target)*k/steps,qq=target+(p-target)*(k+1)/steps;step(sigma(st,q),sigma(st,qq),q,qq,true);checkExec()}currentSigma=sigma(st,p)}else if(delta!==0){if(delta<0){step(a,b,p,target);p=target}else{recoveryUntil=Math.max(recoveryUntil,p);p=target}rewind=true;break}}else emit({type:n.type,node:n,stage:si,global:g,local,p,from:currentSigma,to:currentSigma,noise:0,width:W,height:H})}
 if(rewind)continue
 if(p>=st.steps||local>MAX_PASS_STEPS)break
 step(currentSigma,scaledSigma(p+1),p,p+1,p<recoveryUntil)
 p++
}
flush()
}
plan=out;rows=r;total=g;
}
function orderKey(e){return stages[e.stage].id+':'+e.local}
function reorderableEvent(e){return !!e?.node&&e.type!=='step'&&e.type!=='control'}
function sameEventStep(a,b){return reorderableEvent(a)&&reorderableEvent(b)&&a.stage===b.stage&&a.global===b.global}
function eventBatches(source){
 let groups=[];
 for(let [i,e] of source.entries()){
  // Include ControlNet markers in automatic boundary ordering, although they
  // are not manually reorderable because their timing follows the scheduler.
  if(!e?.node||e.type==='step')continue;
  let g=groups.at(-1);
  if(g&&g.indices.at(-1)===i-1&&sameEventStep(source[g.indices[0]],e))g.indices.push(i);
  else groups.push({indices:[i],key:orderKey(e)});
 }
 return groups;
}
function applyEventOrder(){
 let updates=new Map();
 for(let group of eventBatches(plan)){
  let indices=group.indices,original=indices.map(i=>plan[i]),ranking=config.eventOrder?.[group.key];
  if(indices.length<2||!ranking)continue;
  let known=original.filter(e=>ranking.includes(e.node.id)),sorted=known.slice().sort((a,b)=>ranking.indexOf(a.node.id)-ranking.indexOf(b.node.id));
  let order=original.map(e=>ranking.includes(e.node.id)?sorted.shift():e);
  // Keep reset-to-reset dependencies fixed. Reordering other nodes cannot alter the sigma trajectory.
  let originalResets=original.filter(e=>e.type==='noise').map(e=>e.node.id),orderedResets=order.filter(e=>e.type==='noise').map(e=>e.node.id);
  if(originalResets.join('|')!==orderedResets.join('|'))continue;
  let sigmaNow=original[0].from,pos=original[0].p;
  for(let [j,e] of order.entries()){
   let changed=e.type==='noise'?e:{...e,from:sigmaNow,to:sigmaNow,p:pos};
   plan[indices[j]]=changed;updates.set(e.node.id,changed);
   if(e.type==='noise'){sigmaNow=e.to;pos=e.target}
  }
 }
 if(updates.size){
  // Replace each compiled event slot by the corresponding reordered event. Preserve all range/pass rows.
  let currentGroups=eventBatches(rows);
  for(let group of currentGroups){
   let ids=new Set(group.indices.map(i=>rows[i].node.id));
   if(![...ids].some(id=>updates.has(id)))continue;
   let ordered=plan.filter(e=>e.node&&ids.has(e.node.id));
   if(ordered.length===group.indices.length)group.indices.forEach((i,j)=>{rows[i]={kind:'event',...ordered[j]}});
  }
 }
}
function eventOrderControls(e){
 if(!reorderableEvent(e))return null;
 let i=plan.findIndex(x=>x.node?.id===e.node.id),group=eventBatches(plan).find(g=>g.indices.includes(i));
 if(!group||group.indices.length<2)return null;
 let j=group.indices.indexOf(i);
 const can=k=>(canForkRun()||!running&&i>=cursor)&&k>=0&&k<group.indices.length&&(canForkRun()||group.indices[k]>=cursor)&&reorderableEvent(plan[group.indices[k]])&&!(e.type==='noise'&&plan[group.indices[k]].type==='noise');
 return {up:can(j-1),down:can(j+1),ids:group.indices.map(k=>plan[k].node.id),key:group.key};
}
function moveEventOrder(e,direction){
 let controls=eventOrderControls(e);if(!controls||!(direction<0?controls.up:controls.down))return false;
 let order=controls.ids.slice(),i=order.indexOf(e.node.id),j=i+direction;[order[i],order[j]]=[order[j],order[i]];
 config.eventOrder={...(config.eventOrder||{}),[controls.key]:order};return true;
}
const colors={checkpoint:'#f2cf82',preview:'#85c8ff',pause:'#f2cf82',change:'#b9a2ff',prompt:'#b9a2ff',noise:'#ffb68a',render:'#a8dfbe',hires:'#80e0d7',img2img:'#e3d765'};
function savedTimelineCheckpoint(e){
 if(e?.type!=='checkpoint'||!e.node||!doneEvents.has(e.node.id))return null
 return tabCheckpoints().find(c=>c.nodeId===e.node.id&&c.state?.config?._live?.id&&c.state.config.generationId===config.generationId)||null
}
function restoreTimelineCheckpoint(e){
 if(running||liveLock||decodingNow)return false
 const cp=savedTimelineCheckpoint(e)
 if(!cp)return false
 restoreSnapshot(cp,false,true);return true
}
function editAllowed(e){return canForkRun()||!running&&(!activeStep&&!paused||e.global>=activeStep&&!doneEvents.has(e.node?.id)&&(e.type!=='hires'||activeStage<e.stage))}
function describe(e){let n=e.node||{},p=packages.find(x=>x.id===n.pkg);switch(e.type){case'cfgmix':return ['CFG mix','Steps '+(n.at+1)+'–'+n.end+' · Reconstruction '+n.a+' · Guidance '+n.b];case'prediction':return ['Prediction strength','Steps '+(n.at+1)+'–'+n.end+' · '+n.multiplier+'×'];case'luminance':return ['Luminance',n.range?'Executed steps '+n.at+'–'+n.end:'Initial noise'];case'control':return [n.action==='on'?'Add ControlNet':'Remove ControlNet','ControlNet'];case'preview':return ['Preview','Update image preview'];case'checkpoint':return ['Checkpoint',n.name||'Save latent state'];case'pause':return ['Pause','Inspect and edit future nodes'];case'change':return ['Change settings',n.setting==='cfg'?'CFG → '+n.value:(packages.find(p=>p.id===n.package)?.name||'Package')+' → '+(n.value==='on'?'on':'off')];case'prompt':return ['Prompt '+(n.action==='off'?'off':n.action==='on'?'on':'switch'),(p?.customName?p.name+' · ':'')+(p?.text||'')+(p?.negative?' (negative)':'')];case'noise':return [e.direct?'Set sigma':e.target>e.p?'Noise skip':'Noise injection','σ '+e.from.toFixed(2)+' → '+e.to.toFixed(2)+' · '+(e.target>e.p?'skip '+(e.target-e.p):'+'+e.added+' steps')+' · '+n.mode+' · seed '+(n.noiseSeed==null||n.noiseSeed===''?'auto':n.noiseSeed)];case'render':return ['Render','Decode current latent'];case'img2img':return ['Img2img',Math.round(stages[e.stage].strength*100)+'% denoise · σ 0 → '+e.to.toFixed(2)];case'hires':return ['Hiresfix',e.width+' × '+e.height+' · '+Math.round(stages[e.stage].strength*100)+'% denoise'];default:return[e.type,'']}}
// Compress the denoise transitions into the adjacent event plot, not a separate row.
function graph(e,leading=[]){
 let max=14.614,x=v=>4+90*Math.log1p(Math.max(0,v)*8)/Math.log1p(max*8);
 let eventSegments=Array.isArray(e.events)?e.events:[e];
 let segments=[...leading,...eventSegments].map(r=>({recovery:!!r.recovery,source:r.kind==='range'?'sampler':r.type==='noise'?'injection':r.type==='hires'?'hires':r.type==='img2img'?'img2img':null,data:r.series||[{sigma:r.from,noise:0},{sigma:r.to,noise:r.noise||0}]}));
 const noiseColors={sampler:"#ffb68a",injection:"#ff709e",hires:"#65d9ab",img2img:"#e3d765"};
 let count=segments.reduce((n,s)=>n+s.data.length,0),offset=0;
 let paths=segments.map(seg=>{
  let line=k=>seg.data.map((d,i)=>(i?'L':'M')+x(d[k]).toFixed(2)+' '+((offset+i)*100/Math.max(1,count-1)).toFixed(2)).join(' ');
  let h='<path d="'+line('sigma')+'" fill="none" stroke="'+(seg.recovery?'#b9a2ff':'#85c8ff')+'" stroke-width="2" vector-effect="non-scaling-stroke"/>'+(seg.source&&seg.data.some(d=>d.noise>0)?'<path d="'+line('noise')+'" fill="none" stroke="'+noiseColors[seg.source]+'" stroke-width="2" stroke-dasharray="3 2" vector-effect="non-scaling-stroke"/>':'');offset+=seg.data.length;return h;
 }).join('');
 return '<div class="plot"><svg viewBox="0 0 100 100" preserveAspectRatio="none">'+paths+'</svg><span class="sv">'+e.to.toFixed(2)+'</span></div>';
}
function precedingRanges(source){
 let result=new Map(),pending=[];
 for(let [i,e] of source.entries()){
  if(e.kind==='pass'){pending=[];continue}
  if(e.kind==='range'){pending.push(e);continue}
  result.set(i,pending);pending=[];
 }
 return result;
}
function experimentalNode(type){return type==='cfgmix'||type==='prediction'}
function nodeLevel(e){if(experimentalNode(e.type))return 1;if(e.type==='luminance')return 1;if(plugins.has(e.type))return 1;return e.type==='prompt'||e.type==='control'||(e.type==='change'&&e.node?.setting==='package')?2:['noise','hires','img2img'].includes(e.type)?1:0}
function compactNode(e,previousCfg){
 const plug=plugins.get(e.type)
 if(experimentalNode(e.type)){const [label,main]=describe(e);return {main:main+(uiSettings.experimentalNodes?'':' · Disabled'),label,badge:e.type==='cfgmix'?'CFG mix':'Prediction',color:uiSettings.experimentalNodes?'#b9a2ff':'#888888'}}
 if(e.type==='luminance')return {main:e.node.range?'Luminance · '+e.node.at+'–'+e.node.end:'Lumex · initial noise',label:e.node.range?'Luminance steering (executed steps)':'Initial luminance noise',badge:'lum',color:'#efbd75'}
 if(plug)return {main:plug.label?.(e.node.value)??String(e.node.value),label:plug.title,badge:plug.badge||e.type,color:plug.color}
 let [title,detail]=describe(e),n=e.node||{},color=colors[e.type]||'#aa98a8',badge=title,main=detail,badgeColor=null,scheduleColor=null,qualifier='';
 switch(e.type){
 case'control':badge=n.action==='on'?'add':'remove';badgeColor=n.action==='on'?'#a8dfbe':'#ff8f96';color='#75cbbb';main='ControlNet';break;
 case'prompt':badge=n.action==='off'?'remove':n.action==='on'?'add':'switch';badgeColor=n.action==='off'?'#ff8f96':n.action==='on'?'#a8dfbe':'#f2cf82';let p=packages.find(p=>p.id===n.pkg);scheduleColor=promptScheduleColor(p);color=scheduleColor;main=p?.customName?p.name:p?.mode==='switch'?p.before+' → '+p.after:p?.body||'Prompt package';qualifier=p?.negative?'(negative)':'';break;
 case'change':
  if(n.setting==='cfg'){let value=Number(n.value),before=Number(previousCfg);badge=value>before?'CFG ↑':value<before?'CFG ↓':'CFG';color=value>before?'#a8dfbe':value<before?'#ff8f96':'#b9a2ff';main=before+' → '+value}
  else{badge=n.value==='on'?'add':'remove';badgeColor=n.value==='on'?'#a8dfbe':'#ff8f96';let pkg=packages.find(p=>p.id===n.package);scheduleColor=promptScheduleColor(pkg);color=scheduleColor;main=pkg?.name||'Package';qualifier=pkg?.negative?'(negative)':''}break;
 case'noise':badge=e.target>e.p?'skip':'noise';main=(e.direct?'Set sigma · σ ':'Sigma reset - σ ')+e.from.toFixed(2)+' → '+(e.direct?n.target.slice(6):e.to.toFixed(2));
  if(n.mode&&n.mode!=='matched')main+=' · '+n.mode;
  if(n.recovery==='custom'||e.direct&&e.added)main+=' · +'+e.added+' steps';
  if(n.noiseSeed!=null&&n.noiseSeed!==''&&n.noiseSeed!=='auto')main+=' · seed '+n.noiseSeed;break;
 case'preview':badge='preview';main='Update preview';break;
 case'pause':badge='pause';main='Pause';break;
 case'checkpoint':badge='save';main=n.name||'Save latent state';break;
 case'render':badge='render';main='Decode latent';break;
 case'img2img':badge='img2img';main='Img2img - '+Math.round(stages[e.stage].strength*100)+'% · σ 0 → '+e.to.toFixed(2);break;
 case'hires':badge='hires';main='Hiresfix - '+e.width+'×'+e.height+' · '+Math.round(stages[e.stage].strength*100)+'% denoise';break;
 }
 if(nodeLevel(e)===0){color=badgeColor='#f4cae9';badge=badge||title||e.type}
 return {badge,color,badgeColor,scheduleColor,main,qualifier,label:title+' — '+detail};
}
// Build the activity track using the actual compiled event order, independent of generation progress.
function promptTrackStates(source){
 let lanes=[],states=new Map(),result=[],si=-1;
 for(let e of source){
  if(si!==e.stage){si=e.stage;lanes=packages.filter(p=>p.enabled!==false&&p.mode!=='static'&&isHiresKey(p.key||'positive')===(si!==0));states=new Map(lanes.map(p=>[p.id,{active:promptInitial(p,stages[si]),switched:p.mode==='switch'&&promptBoundary(p,stages[si])===0}]));}
  if(e.type==='prompt'&&states.has(e.node.pkg)){let q=states.get(e.node.pkg);q.active=e.node.action!=='off';q.switched=e.node.action==='switch'}
  if(e.type==='change'&&e.node.setting==='package'&&states.has(e.node.package))states.get(e.node.package).active=e.node.value==='on';
  function active(p,seen=new Set()){if(seen.has(p.id)||p.enabled===false||!states.get(p.id)?.active)return false;let parent=lanes.find(x=>x.id===p.parent);if(!parent)return true;seen.add(p.id);return active(parent,seen)}
  result.push(lanes.map((p,i)=>({id:p.id,name:(p.negative?'Negative: ':'')+p.name,color:promptScheduleColor(p),active:active(p),switched:states.get(p.id)?.switched})));
 }
 return result;
}
function previewEventKey(e){return e.node?.id||e.id||null}
function previewBeforeEnabled(e){let key=previewEventKey(e);return !!key&&Array.isArray(config.previewBefore)&&config.previewBefore.includes(key)}
function previewToggleAllowed(e){let key=previewEventKey(e);return canForkRun()&&!!key||!running&&!!key&&plan.findIndex(x=>previewEventKey(x)===key)>=cursor}
function togglePreviewBefore(e){
 if(!previewToggleAllowed(e))return false;
 let key=previewEventKey(e),selected=new Set(config.previewBefore||[]);
 if(selected.has(key))selected.delete(key);else selected.add(key);
 config.previewBefore=[...selected];return true;
}
function promptTrackHtml(lanes,e){
 let active=lanes.filter(x=>x.active).map(x=>x.name),disabled=!canForkRun()&&(running||e.stage<activeStage||e.global<activeStep);
 let title='Add event at step '+e.global+(active.length?' · Active prompts: '+active.join(', '):'');
 return '<button type="button" class="prompttrack" data-insert="'+e.stage+','+e.local+','+Math.round(e.p)+'" '+(disabled?'disabled':'')+' style="grid-template-columns:repeat('+Math.max(1,lanes.length)+',minmax(0,1fr));'+(lanes.length>12?'gap:0;':'')+'" title="'+esc(title)+'" aria-label="'+esc(title)+'">'+lanes.map(l=>'<span class="promptlane '+(l.active?'active ':'')+(l.active&&l.switched?'switched':'')+'" style="--lane-color:'+l.color+'" title="'+esc(l.name+(l.active?' · active':' · inactive'))+'"></span>').join('')+'</button>';
}
function rowIsCurrent(e){return e.kind==='range'?activeStep>=e.global&&activeStep<e.end&&activeStage===e.stage:activeStep===e.global&&activeStage===e.stage}
function rowIsDone(e){
 if(e.kind==='range')return activeStep>=e.end;
 const key=previewEventKey(e),index=key?plan.findIndex(x=>previewEventKey(x)===key):-1;
 return index>=0?index<cursor:e.global<activeStep;
}
function stepPreviewLabel(e){return (previewBeforeEnabled(e)?'Disable':'Enable')+' preview before '+describe(e)[0]+' at step '+e.global+' · Scheduler position '+Math.round(e.p)+' of '+stages[e.stage].steps}
function syncPreviewButton(b,e){
 b.setAttribute('aria-pressed',String(previewBeforeEnabled(e)));
 const label=stepPreviewLabel(e);b.title=label;b.setAttribute('aria-label',label);
}
function stepPreviewHtml(e,i){
 let selected=previewBeforeEnabled(e),disabled=!previewToggleAllowed(e),max=stages[e.stage].steps,position=clamp(e.p/max*100,0,100),label=stepPreviewLabel(e);
 return '<button type="button" class="step" title="'+esc(label)+'" aria-label="'+esc(label)+'" aria-pressed="'+selected+'" data-preview-before="'+i+'" '+(disabled?'disabled':'')+'><strong>'+e.global+'</strong><span class="position-line" style="--position:'+position+'%" aria-hidden="true"><i></i></span></button>';
}
function stepRanges(numbers){
 let ranges=[];
 for(let n of numbers){let last=ranges.at(-1);if(last&&last[1]+1===n)last[1]=n;else ranges.push([n,n])}
 return ranges.map(([a,b])=>a===b?String(a):a+'–'+b).join(', ');
}
function quickStepItems(){
 let items=[],passItems=new Map(),pending=[];
 for(let [si,st] of stages.entries()){
  let rowIndex=si===0?rows.findIndex(e=>e.kind==='pass'&&e.stage===0):rows.findIndex(e=>e.type==='hires'&&e.stage===si);
  let label=si===0?(st.img2img?'Img2img':'Base pass'):'Hires fix',info=si===0?config.sampler+' / '+config.scheduler+(st.img2img?' · '+Math.round(st.strength*100)+'% denoise · σ '+sigma(st,0).toFixed(2):''):st.scale+'× · '+Math.round(st.strength*100)+'% denoise'+(st.sampler||st.scheduler?' · '+passSampler(st)+' / '+passScheduler(st):'');
  passItems.set(si,{label,info,color:si?'#80e0d7':st.img2img?'#e3d765':'#85c8ff',target:si?'row:'+rowIndex:st.img2img?'row:'+rows.findIndex(e=>e.type==='img2img'):'pass:0',steps:[]});
 }
 let stage=-1;
 for(let e of plan){
  if(e.stage!==stage){stage=e.stage;pending=[];items.push(passItems.get(stage))}
  if(e.type==='noise'){
   let i=rows.findIndex(r=>r.node?.id===e.node.id);
   let item={label:'Sigma reset',info:'σ '+e.from.toFixed(2)+' → '+e.to.toFixed(2),color:'#ff709e',target:'row:'+i,steps:[],reset:true,at:e.global,remaining:e.added};
   items.push(item);if(e.added>0)pending.push(item);
  }else if(e.type==='step'){
   while(pending.length&&pending.at(-1).remaining<=0)pending.pop();
   let owner=e.recovery&&pending.length?pending.at(-1):passItems.get(stage);
   owner.steps.push(e.global);if(owner.reset)owner.remaining--;
  }
 }
 return items;
}
function quickSummaryHtml(){
 return quickStepItems().map(item=>{
  let detail=item.info+' · '+item.steps.length+(item.reset?' added steps':' steps')+(item.steps.length?' · '+stepRanges(item.steps):item.reset?' · at '+item.at:'');
  return '<button type="button" class="quick-step" style="--quick-color:'+item.color+'" data-quick-jump="'+item.target+'" title="'+esc(detail)+'" aria-label="'+esc(item.label+' · '+detail)+'">'+esc(item.label)+'</button>'
 }).join('');
}
function renderProgressMarkers(){
 // Match the fill's executed-step clock, including recovery steps and later passes.
 const marks=new Map()
 function add(step,kind){
  if(!marks.has(step))marks.set(step,new Set())
  marks.get(step).add(kind)
 }
 if(total>0)for(const e of plan){
  if(e.type==='pause'||(e.type==='hires'&&uiSettings.pauseBeforeHires))add(e.global,'pause')
  if(e.type==='noise'&&e.to>e.from)add(e.global,'sigma')
  if(e.type==='hires')add(e.global,'hires')
 }
 const labels={pause:'Pause',sigma:'Sigma addition',hires:'Hiresfix start'}
 const html=[]
 for(const [step,kinds] of marks){
  const types=[...kinds],label=types.map(k=>labels[k]).join(', ')+' at step '+step
  const ticks=types.map(k=>'<span class="tick-'+k+'"></span>').join('')
  html.push('<span class="progress-tick" role="img" aria-label="'+label+'" style="left:'+step/total*100+'%">'+ticks+'</span>')
 }
 $('#progressMarkers').innerHTML=html.join('')
}
function renderTimeline(){
 renderProgressMarkers()
 if(dockMenuAnchor?.closest('#timeline'))closeDockMenu();
 let html='',scheduledCfg=0,passOpen=false;let tracks=promptTrackStates(rows),views=new Map(),leading=precedingRanges(rows);
 for(let [i,e] of rows.entries()){
  if(e.kind==='pass'){scheduledCfg=stages[e.stage].cfg;continue}
  if(e.kind==='event'){views.set(i,compactNode(e,scheduledCfg));if(e.type==='change'&&e.node?.setting==='cfg')scheduledCfg=Number(e.node.value)}
 }
 function row(i){
  let e=rows[i],st=stages[e.stage],isRange=e.kind==='range',level=nodeLevel(e);
  let h='<div data-row-index="'+i+'" class="trow '+(isRange?'range ':'')+(rowIsDone(e)?'done ':'')+(rowIsCurrent(e)?'current ':'')+(level===2?'subnode':level===1?'stepnode':'highnode')+'">'+promptTrackHtml(tracks[i],e)+stepPreviewHtml(e,i)+'<div class="mid">';
  if(!isRange){let order=eventOrderControls(e);let v=views.get(i);if(order)h+='<div class="node-with-order">';let key=e.type==='hires'?'hires-'+st.id:e.type==='img2img'?e.id:e.node?.id;h+='<button class="node" style="--nodecolor:'+v.color+';--badge-color:'+(v.badgeColor||v.color)+';--badge-w:'+(v.badge?Math.max(27,v.badge.length*5+9):0)+'px" title="'+esc(v.label+(v.main?' · '+v.main:''))+'" aria-label="'+esc(v.label)+'" data-edit="'+key+'" '+((e.type==='img2img'?false:!editAllowed(e)&&!(!running&&savedTimelineCheckpoint(e)))?'disabled':'')+'><span class="nTitle">'+esc(v.main)+(v.qualifier?' <span class="prompt-qualifier">'+esc(v.qualifier)+'</span>':'')+'</span>'+(v.badge?'<span class="event-badge">'+esc(v.badge)+'</span>':'')+'</button>';if(order)h+='<span class="node-order"><button type="button" title="Move earlier at this step" aria-label="Move earlier at this step" data-order="'+i+',-1" '+(order.up?'':'disabled')+'>↑</button><button type="button" title="Move later at this step" aria-label="Move later at this step" data-order="'+i+',1" '+(order.down?'':'disabled')+'>↓</button></span></div>'}
  return h+'</div>'+graph(e,leading.get(i)||[])+'</div>'
 }
 for(let [i,e] of rows.entries()){
  let st=stages[e.stage];
  if(e.kind==='pass'){if(passOpen)html+='</div>';let bodyId='timeline-pass-'+st.id;
   html+='<div class="passhead '+(e.stage?'hires-pass':st.img2img?'img2img-pass':'')+'" data-pass-index="'+e.stage+'"><span class="pass-title">'+esc(e.stage===0?st.label:st.label+' pass')+' · '+e.width+'×'+e.height+'</span><span>'+st.steps+(e.stage===0?' base steps':' steps')+' · CFG '+st.cfg+'</span></div><div class="pass-content" id="'+esc(bodyId)+'">';passOpen=true;continue}
  if(e.kind==='event')html+=row(i);
 }
 if(passOpen)html+='</div>';$('#timeline').innerHTML=html;$('#totalSummary').innerHTML=quickSummaryHtml();

 document.querySelectorAll('[data-quick-jump]').forEach(b=>b.onclick=()=>{let [kind,i]=b.dataset.quickJump.split(':');let target=document.querySelector(kind==='pass'?'[data-pass-index="'+i+'"]':'[data-row-index="'+i+'"]');if(target)target.scrollIntoView({block:'center',behavior:'smooth'})});
 document.querySelectorAll('[data-order]').forEach(b=>b.onclick=()=>{let [i,d]=b.dataset.order.split(',').map(Number);if(moveEventOrder(rows[i],d)){recompileFuture();scheduleWorkspaceSave()}});
 document.querySelectorAll('[data-preview-before]').forEach(b=>b.onclick=()=>{let e=rows[Number(b.dataset.previewBefore)];if(e&&togglePreviewBefore(e)){syncPreviewButton(b,e);scheduleWorkspaceSave()}});
 document.querySelectorAll('[data-insert]').forEach(b=>b.onclick=()=>{let [s,local,p]=b.dataset.insert.split(',').map(Number);nodeDialog(null,s,local,{executed:local,scheduler:p})});
 document.querySelectorAll('[data-edit]').forEach(b=>{b.setAttribute('aria-haspopup','menu');b.setAttribute('aria-expanded','false');bindDockHold(b,()=>{let key=b.dataset.edit;if(key.startsWith('img2img-'))return setAppView('img2img');if(key.startsWith('hires-'))return hiresDialog(stages.findIndex(s=>'hires-'+s.id===key));let e=rows.find(e=>e.node?.id===key);if(e?.type==='control'){editControlRange(e.stage,e.node.action);return}if(e?.type==='prompt'){pkgDialog(e.node.pkg);return}if(e?.node?.cfgTag){cfgTagDialog(e.node.cfgTag,e.node.cfgPart);return}if(restoreTimelineCheckpoint(e))return;if(e)nodeDialog(e.node,e.stage)},()=>openTimelineMenu(b),'vertical')})
}
function packageActive(p){let st=stages[activeStage]||stages[0],now=activeStep-plan.filter(e=>e.type==='step'&&e.stage<activeStage).length;if(!p.enabled||isHiresKey(p.key)!==(activeStage!==0))return false;if(p.parent&&packages.some(x=>x.id===p.parent)&&!packageActive(packages.find(x=>x.id===p.parent)))return false;if(overrides[p.id]!=null)return overrides[p.id];if(p.mode==='window')return now>=promptBoundary(p,st)&&now<promptBoundary({when:p.until,whenToken:p.untilToken},st);if(p.mode==='on')return now>=promptBoundary(p,st);if(p.mode==='off')return now<promptBoundary(p,st);return true}
function updatePromptLabel(){let field=$('#masterPrompt');$('#promptModeLabel').classList.toggle('scrolled',field.scrollTop>1)}
let promptDisplayedKey=null,promptDisplayedBranch=null,promptDisplayedValue=null,sliderView='prompts';
function sourcePromptPackage(p){
 if(!isHiresKey(p.key)||config.master[p.key]!=null)return p;
 return packages.find(q=>q.key===p.key.slice(2)&&q.start===p.start&&q.text===p.text)||p;
}
function timingBounds(p,si){
 let q=promptInterval(p),f=v=>clamp(Math.round((v-si)*100),0,100);
 let start=f(q.a),end=f(q.b);
 if(q.b<=si)start=end=0;
 if(q.a>=si+1)start=end=100;
 if(si===1&&q.b<1)start=end=0;
 return {start,end,switch:q.switch};
}
function hrRangeLocked(p){
 return !stages[1]||(!isHiresKey(p.key)&&config.master['hr'+p.key]!=null)||(!isHiresKey(p.key)&&promptInterval(p).b<1);
}
function timingTextForInterval(p,a,b,content=p.body,before=p.before,tokens={}){
 let q=promptInterval(p);
 let fmt=v=>Number(v).toFixed(2).replace(/0$/,'');
 let aToken=tokens.a??(Math.abs(a-q.a)<1e-9&&p.mode!=='off'?p.whenToken:fmt(a));
 let bToken=tokens.b??(Math.abs(b-q.b)<1e-9?(p.mode==='off'?p.whenToken:p.mode==='window'?p.untilToken:fmt(b)):fmt(b));
 if(p.mode==='switch')return '['+before+':'+content+':'+aToken+']';
 if(a===0&&b<2)return '['+content+'::'+bToken+']';
 if(b>=2)return '['+content+':'+aToken+']';
 return '[['+content+'::'+bToken+']:'+aToken+']';
}
function adjustedPromptInterval(p,si,start,end){
 let q=promptInterval(p),a=q.a,b=q.b;
 if(si===0){
  let orig=timingBounds(p,0);
  if(start!==orig.start)a=start/100;
  if(!q.switch&&end!==orig.end)b=end===100?(b>=1?b:2):end/100;
  // A prompt which is delayed entirely to hires retains that hire schedule
  // until its base start is explicitly dragged back into the base pass.
  if(a<1&&b<a)b=a;
 }else{
  let orig=timingBounds(p,1);
  if(start!==orig.start&&(a>=1||isHiresKey(p.key)))a=1+start/100;
  if(!q.switch&&end!==orig.end)b=1+end/100;
  if(b<a)b=a;
 }
 return {a,b,switch:q.switch};
}
function timingRow(p,si,label,locked=false,withToggle=false,opts={}){
 let q=opts.bounds||timingBounds(p,si),color=promptScheduleColor(p),disabled=locked?'disabled':'';
 let contiguous=si===1&&!isHiresKey(p.key)&&promptInterval(p).a<1; // carryover begins at the pass boundary
 let name='<span class="timing-name" title="'+esc(p.text)+'">'+esc(label)+'</span>';
 if(withToggle)name='<div class="timing-name-wrap"><button type="button" class="prompt-toggle" aria-pressed="'+(p.enabled!==false)+'" aria-label="'+esc((p.enabled!==false?'Disable ':'Enable ')+label)+'" title="'+(p.enabled!==false?'Comment out prompt':'Uncomment prompt')+'" '+disabled+'>'+(p.enabled!==false?'✓':'○')+'</button>'+name+'</div>';
 return '<div class="timingrow'+(withToggle&&p.enabled===false?' commented':'')+(locked?' timing-locked':'')+(si===1?' hires-timing':'')+'" data-timing-pass="'+si+'" style="--row-color:'+color+'">'+name+'<div class="dual-range" style="--start:'+q.start+'%;--end:'+q.end+'%"><input type="range" data-handle="end" aria-label="'+esc(label+' removal percentage')+'" min="0" max="100" step="1" value="'+q.end+'" '+(q.switch?'disabled':disabled)+'><input type="range" data-handle="start" aria-label="'+esc(label+' '+(q.switch?'switch':'addition')+' percentage')+'" min="0" max="100" step="1" value="'+q.start+'" '+(contiguous?'disabled':disabled)+'></div><output>'+q.start+'–'+q.end+'%</output></div>';
}
function bindTimingRow(row,onInput,onCommit){
 let a=row.querySelector('[data-handle="start"]'),b=row.querySelector('[data-handle="end"]'),track=row.querySelector('.dual-range'),out=row.querySelector('output');
 const update=(changed,callback)=>{let start=Number(a.value),end=Number(b.value);if(start>end){if(changed===a)a.value=start=end;else b.value=end=start}track.style.setProperty('--start',start+'%');track.style.setProperty('--end',end+'%');out.textContent=start+'–'+end+'%';callback?.(start,end)};
 for(let el of [a,b]){el.oninput=()=>update(el,onInput);el.onchange=()=>update(el,onCommit)}
}
function showSliderTab(){
 for(let [id,tab,panel] of [['prompts','#promptSliderTab','#promptSliderList'],['loras','#loraSliderTab','#loraList']]){
  let selected=sliderView===id;$(tab).setAttribute('aria-selected',String(selected));$(panel).hidden=!selected;
  $(tab).onclick=()=>{sliderView=id;showSliderTab()};
 }
}

function loraItems(text,key){
 let counts=new Map(),memory=config.loraWeights||(config.loraWeights={});
 return loraSource(text).map(l=>{let ordinal=counts.get(l.name)||0;counts.set(l.name,ordinal+1);let memoryKey=JSON.stringify([key,l.name,ordinal]);
  if(l.weight!==0)memory[memoryKey]=l.weight;
  return {...l,key,memoryKey,enabled:l.weight!==0};
 });
}
function loraToggleWeight(l){
 let previous=config.loraWeights?.[l.memoryKey];
 return l.weight!==0?0:Number.isFinite(previous)&&previous!==0?previous:1;
}
function setLoraWeight(l,weight){
 if(running||!Number.isFinite(weight))return;
 if(weight!==0)(config.loraWeights||(config.loraWeights={}))[l.memoryKey]=weight;
 else if(l.weight!==0)(config.loraWeights||(config.loraWeights={}))[l.memoryKey]=l.weight;
 replaceSource(l.key,l.start,l.end,'<lora:'+l.name+':'+weight+l.tail+'>');
}
function loraSliderRow(l,i,disabled){
 let on=l.weight!==0;
 return '<div class="lorarow'+(on?'':' lora-off')+'" style="--row-color:#a7d6ff"><div class="timing-name-wrap"><button type="button" class="prompt-toggle" data-lora-toggle="'+i+'" aria-pressed="'+on+'" aria-label="'+esc((on?'Disable ':'Enable ')+l.name)+'" title="'+(on?'Set weight to zero':'Restore LoRA weight')+'" '+disabled+'>'+(on?'✓':'○')+'</button><span class="timing-name" title="'+esc(l.name)+'">'+esc(l.name)+'</span></div><input type="range" aria-label="'+esc(l.name+' weight')+'" min="'+Math.min(prefs.loraMin,l.weight)+'" max="'+Math.max(prefs.loraMax,l.weight)+'" step=".05" value="'+l.weight+'" data-lora="'+i+'" '+disabled+'><output>'+l.weight.toFixed(2)+'</output></div>';
}
function renderPackages(keepBlankDraft=false){
 if(!config.master)return;
 let key=currentMasterKey(),field=$('#masterPrompt'),value=masterText(key),switched=promptDisplayedKey!==key||promptDisplayedBranch!==branchID;
 const inherited=isHiresKey(key)&&config.master[key]==null
 // Let the user type a replacement without reinserting base text mid-edit.
 if(switched||field.value!==value&&!(keepBlankDraft&&inherited&&!field.value.trim())){field.value=value;if(switched)field.scrollTop=0;}
 promptDisplayedKey=key;promptDisplayedBranch=branchID;promptDisplayedValue=field.value;
 // Inherited Hires fields show the effective text; edits make an independent field.
 $('#promptModeLabel').textContent=masterLabel(key)+(inherited?' · from base':'');$('#promptModeLabel').title=inherited?'Inherited from base prompt until edited':'';
 field.setAttribute('aria-label',masterLabel(key)+' prompt')
 // A read-only textarea can still take focus, without opening the keyboard.
 // Don't carry that focus into the next editable session (or vice versa).
 const lockedPrompt=running&&!canForkRun()
 if(field.readOnly!==lockedPrompt){releasePromptFocus();field.readOnly=lockedPrompt}
 updatePromptLabel()
 $('#cloneRegular').hidden=!isHiresKey(key)
 $('#negativeMode').setAttribute('aria-pressed',String(isNegativeKey(key)));$('#hiresMode').setAttribute('aria-pressed',String(isHiresKey(key)));
 let disabled=lockedPrompt?'disabled':'',list=packages.filter(p=>p.key===key);
 $('#scheduleButtons').innerHTML=list.map(p=>'<button class="schedulechip '+p.mode+(p.enabled===false?' commented':'')+'" style="--schedule-color:'+promptScheduleColor(p)+'" title="'+esc(p.text)+'" data-pkg="'+p.id+'" '+disabled+'>'+esc(p.name)+'</button>').join('');
 document.querySelectorAll('[data-pkg]').forEach(b=>b.onclick=()=>pkgDialog(b.dataset.pkg));
 let loras=loraItems(value,key);$('#loraCount').textContent=[list.length+' prompts',loras.length+' LoRAs'].join(' · ');
 $('#promptSliderList').innerHTML=list.map((item,i)=>{
  let p=sourcePromptPackage(item),si=isHiresKey(key)?1:0;
  let firstLocked=si&&hrRangeLocked(p);let first=timingRow(p,si,item.name,lockedPrompt||firstLocked,true,{bounds:firstLocked?{start:0,end:0,switch:p.mode==='switch'}:undefined});
  let locked=hrRangeLocked(p),bounds=locked?{start:0,end:0,switch:p.mode==='switch'}:undefined;
  let second=!si?timingRow(p,1,'Hiresfix',lockedPrompt||locked,false,{bounds}):'';
  return '<div class="prompt-timing-group" data-prompt-timing="'+i+'">'+first+second+'</div>';
 }).join('')||'<span class="tiny muted">No scheduled prompts in '+masterLabel(key).toLowerCase()+'</span>';
 $('#promptSliderList').querySelectorAll('.prompt-timing-group').forEach((group,i)=>{
  let item=list[i],p=sourcePromptPackage(item);
  let toggle=group.querySelector('.prompt-toggle');toggle.disabled=lockedPrompt;toggle.onclick=()=>togglePromptPackage(p);
  group.querySelectorAll('.timingrow').forEach(row=>bindTimingRow(row,null,(a,b)=>{
   if(running)return;
   let si=Number(row.dataset.timingPass),q=adjustedPromptInterval(p,si,a,b);
   if(!q.switch&&q.a>=q.b)return renderPackages();
   replaceSource(p.key,p.start,p.end,timingTextForInterval(p,q.a,q.b));
  }));
 });
 showSliderTab();
 $('#loraList').innerHTML=loras.map((l,i)=>loraSliderRow(l,i,disabled)).join('')||'<span class="tiny muted">No LoRA tags in '+masterLabel(key).toLowerCase()+'</span>';
 document.querySelectorAll('[data-lora-toggle]').forEach(b=>b.onclick=()=>{let l=loras[Number(b.dataset.loraToggle)];setLoraWeight(l,loraToggleWeight(l))});
 document.querySelectorAll('[data-lora]').forEach(b=>{b.oninput=()=>{b.nextElementSibling.textContent=Number(b.value).toFixed(2);let row=b.closest('.lorarow'),on=Number(b.value)!==0,toggle=row.querySelector('.prompt-toggle');row.classList.toggle('lora-off',!on);toggle.setAttribute('aria-pressed',String(on));toggle.textContent=on?'✓':'○'};
 b.onchange=()=>setLoraWeight(loras[Number(b.dataset.lora)],Number(b.value))});
 $('#loraButtons').innerHTML=loras.map((l,i)=>'<button class="lorachip'+(l.weight===0?' lora-zero':'')+'" title="'+esc(l.text)+'" data-lora-chip="'+i+'" '+disabled+'>'+esc(l.name.slice(0,5)+':'+l.weight)+'</button>').join('');
 document.querySelectorAll('[data-lora-chip]').forEach(b=>b.onclick=()=>loraTagDialog(loras[Number(b.dataset.loraChip)]));
 let tags=resetSource(value).map(t=>({...t,key})),si=isHiresKey(key)?1:0;
 let manual=isNegativeKey(key)?[]:stages.flatMap((st,i)=>i===si?st.nodes.filter(n=>n.type==='noise'&&!n.tag).map(n=>({n,si:i})):[]);
 $('#noiseList').innerHTML=tags.map((t,i)=>'<button class="noisechip" data-noise="'+i+'" title="'+esc(t.text)+'" '+disabled+'>'+esc((t.pass?'HR'+t.pass+' ':'')+t.trigger+' → '+t.target)+'</button>').join('')+manual.map(({n,si},i)=>'<button class="noisechip" data-manual-noise="'+i+'" title="'+esc(stages[si].label+' · Sigma reset at '+n.at+' to '+n.target+(n.mode?' · '+n.mode:'')+(n.noiseSeed!=null&&n.noiseSeed!==''?' · seed '+n.noiseSeed:''))+'" '+disabled+'>'+esc(stages[si].label+' '+n.at+' → '+n.target)+'</button>').join('');
 document.querySelectorAll('[data-manual-noise]').forEach(b=>b.onclick=()=>{let q=manual[Number(b.dataset.manualNoise)];nodeDialog(q.n,q.si)});
 document.querySelectorAll('[data-noise]').forEach(b=>b.onclick=()=>noiseTagDialog(tags[Number(b.dataset.noise)]));
 let cfgs=cfgSource(value,key);
 $('#cfgButtons').innerHTML=cfgs.flatMap((t,i)=>{
  let pass=t.pass,active=activeCfgTag(pass),sourceKey=isHiresKey(key)&&config.master[key]==null?key.replace(/^hr/,''):key;
  let selected=active?.key===sourceKey&&active?.start===t.start,invalid=t.error||(stages[pass]&&(!resolveCfg(t,stages[pass].steps)||!resolveCfg(t,plan.filter(e=>e.type==='step'&&e.stage===pass).length))?'Endpoints do not fit pass':null);
  let parts=t.parts||[{value:'?',end:{label:'invalid'}}];
  return parts.map((q,j)=>'<button class="cfgchip '+(invalid?'invalid':selected?'':'inactive')+'" data-cfg-tag="'+i+'" data-cfg-part="'+j+'" title="'+esc(t.text+(invalid?' · '+invalid:!selected?' · inactive in this pass':''))+'" '+disabled+'>'+esc((passPrefix(pass)+'cfg')+q.value+'@'+q.end.label)+'</button>');
 }).join('');
 const sourceKey=isHiresKey(key)&&config.master[key]==null?key.replace(/^hr/,''):key
 const extension=extensionTags(value,sourceKey)
 $('#cfgButtons').insertAdjacentHTML('beforeend',extension.map((t,i)=>{
  const plug=plugins.get(t.type)
  return '<button class="cfgchip" style="color:'+plug.color+';border-color:'+plug.color+'" data-plugin="'+i+'" title="'+esc(t.text)+'" '+disabled+'>'+esc(passPrefix(t.pass)+t.type+t.value+'@'+t.trigger)+'</button>'
 }).join(''))
 document.querySelectorAll('[data-plugin]').forEach(b=>b.onclick=()=>{
  const t=extension[Number(b.dataset.plugin)],si=t.pass,n=stages[si]?.nodes.find(n=>n.tagStart===t.start&&n.tagKey===t.key)
  if(n)return nodeDialog(n,si)
  tagTextDialog(t,plugins.get(t.type).title,v=>extensionTags(v)[0]?.text===v?null:'Invalid node tag')
 })
 const lums=isNegativeKey(key)?[]:luminanceTags(value,sourceKey)
 $('#cfgButtons').insertAdjacentHTML('beforeend',lums.map((t,i)=>'<button class="cfgchip" style="color:#efbd75;border-color:#efbd75" data-lum-node="'+i+'" title="'+esc(t.text)+'" '+disabled+'>'+esc(t.range?'Lum '+t.at+'–'+t.end:'Lumex initial')+'</button>').join(''))
 document.querySelectorAll('[data-lum-node]').forEach(b=>b.onclick=()=>{const t=lums[Number(b.dataset.lumNode)],n=stages[t.pass]?.nodes.find(n=>n.type==='luminance'&&n.tag===t.text);if(n)nodeDialog(n,t.pass)})
 document.querySelectorAll('[data-cfg-tag]').forEach(b=>b.onclick=()=>cfgTagDialog(cfgs[Number(b.dataset.cfgTag)],Number(b.dataset.cfgPart)));
}
function changePromptMode(which){
 commitPromptField()
 let key=currentMasterKey(),negative=isNegativeKey(key),hires=isHiresKey(key);
 if(which==='negative')negative=!negative;else hires=!hires;
 config.promptView=(hires?'hr':'')+(negative?'negative':'positive');renderPackages();scheduleWorkspaceSave();
}
function tagTextDialog(t,title,validate,extra=''){
 if(running)return;dialog('<div class="sectionhead"><h2>'+title+'</h2><button id="cancel">Close</button></div><textarea id="pText">'+esc(t.text)+'</textarea>'+extra+'<p id="pError" class="notice"></p><div class="actions"><button id="remove" class="danger">Delete</button><button id="save" class="primary">Save</button></div>');
 $('#save').onclick=()=>{let v=$('#pText').value.trim(),error=validate(v);if(error){$('#pError').textContent=error;return}$('#dialog').close();replaceSource(t.key,t.start,t.end,v)};
 $('#remove').onclick=()=>{$('#dialog').close();replaceSource(t.key,t.start,t.end,'')};
}
function noiseTagDialog(t){tagTextDialog(t,'Noise injection',v=>{let a=resetSource(v);return a.length===1&&a[0].text===v?null:'Enter a complete reset or hrreset tag.'})}
function loraTagDialog(t){tagTextDialog(t,'LoRA',v=>{let a=loraSource(v);return a.length===1&&a[0].text===v?null:'Enter a complete LoRA tag.'},'<label class="label">Weight<input id="lWeight" type="range" min="'+Math.min(-1,t.weight)+'" max="'+Math.max(2,t.weight)+'" step=".05" value="'+t.weight+'"></label><output id="lWeightValue">'+t.weight+'</output>');$('#lWeight').oninput=()=>{let w=Number($('#lWeight').value);$('#lWeightValue').textContent=w;let q=loraSource($('#pText').value)[0]||t;$('#pText').value='<lora:'+q.name+':'+w+q.tail+'>'};$('#pText').oninput=()=>{let q=loraSource($('#pText').value)[0];if(q){$('#lWeight').value=q.weight;$('#lWeightValue').textContent=q.weight}}}
function cfgTagDialog(t,part=0){tagTextDialog(t,'CFG schedule',v=>{let q=cfgSource(v,t.key);if(q.length!==1||q[0].text!==v)return 'Enter one complete cfg or hrcfg tag.';return q[0].error},'<p class="info">CFG values and inclusive endpoints: &lt;cfg:6,15:3&gt;. The last stage runs to the end. Use hrcfg for Hires Fix.</p><div id="cfgEditParts"></div>');
 function render(){let q=cfgSource($('#pText').value,t.key)[0];let rows=q?.parts||[];$('#cfgEditParts').innerHTML=rows.map((p,i)=>'<div class="fields" style="margin-bottom:6px;'+(i===part?'border-left:2px solid #805187;padding-left:6px':'')+'"><label>CFG<input type="number" step=".1" data-cfg-value="'+i+'" value="'+p.value+'"></label><label>End<input data-cfg-end="'+i+'" value="'+esc(p.end.label==='end'?'':p.end.label)+'" placeholder="End of pass"></label></div>').join('');
  document.querySelectorAll('[data-cfg-value],[data-cfg-end]').forEach(el=>el.onchange=()=>{let vals=[...document.querySelectorAll('[data-cfg-value]')],ends=[...document.querySelectorAll('[data-cfg-end]')];$('#pText').value='<'+q.kind+':'+vals.map((v,i)=>v.value+(ends[i].value.trim()?','+ends[i].value.trim():'')).join(':')+'>'});}
 $('#pText').oninput=render;render();
}
const defaultUpscalers=['Latent','Latent (antialiased)','Latent (bicubic)','Latent (bicubic antialiased)','Latent (nearest)','Latent (nearest-exact)']
let forgeUpscalers=defaultUpscalers
function upscalerOptions(current){
 current=current||'Latent'
 return [...new Set([current,...forgeUpscalers])].map(v=>'<option value="'+esc(v)+'"'+(v===current?' selected':'')+'>'+esc(v)+'</option>').join('')
}
function updateUpscalers(names){
 if(!Array.isArray(names)||!names.length)return
 const choices=[...new Set(names.filter(n=>typeof n==='string'&&n.trim()))]
 if(!choices.length||JSON.stringify(choices)===JSON.stringify(forgeUpscalers))return
 forgeUpscalers=choices
 // Update only the dropdown's options; never replace the form or stored
 // choice, including imported recipes whose upscaler is not installed.
 for(const el of document.querySelectorAll('select[data-hires="upscaler"],select#hUp')){
  const selected=el.value
  el.innerHTML=upscalerOptions(selected)
  el.value=selected
 }
}
function canToggleHires(){return canForkRun()||!liveLock&&!running&&activeStage===0}
function canEditHires(){return canForkRun()||!liveLock&&!running&&!decodingNow&&(activeStage===0||config._live?.sigma===0)}
const expiredLatents=new Set()
function expiredSelection(){return expiredLatents.has(config._live?.id)}
function canHiresNow(){return !expiredSelection()&&!liveLock&&!running&&!decodingNow&&config._live?.sigma===0}
// The recipe format accepts up to 8x per pass, independent of resolution.
function nextHiresScaleLimit(){return 8}
function repeatedHiresDraft(){
 const previous=stages.at(-1)
 if(!config.nextHires||config.nextHires.from!==previous.id){
  config.nextHires={from:previous.id,steps:previous.steps,cfg:previous.cfg,strength:previous.strength,
   scale:previous.scale,upscaler:previous.upscaler||'Latent'}
 }
 return config.nextHires
}
function hiresDraft(){
 if(activeStage>0&&!canForkRun())return stages[activeStage+1]||repeatedHiresDraft();
 if(stages.length>1)return stages[1];
 if(!config.disabledHires?.length){let hs=stage('Hiresfix',24,5,.25,1.5);hs.upscaler='Latent';config.disabledHires=[hs]}
 return config.disabledHires[0];
}
function setHiresEnabled(enabled){
 if(!canToggleHires()||enabled===(stages.length>1))return false;
 let base=stages[0];
 if(enabled){
  hiresDraft();let passes=config.disabledHires;delete config.disabledHires;
  if(config.hiresFallbackRender){base.nodes=base.nodes.filter(n=>n.id!==config.hiresFallbackRender);delete config.hiresFallbackRender}
  stages.push(...passes);syncTagNodes();
 }else{
  config.disabledHires=stages.splice(1);
 }
 recompileFuture();scheduleWorkspaceSave();return true;
}
const uiSettingsKey='forge-timeline-ui-settings-v1';
let uiSettings={confirmCheckpoint:false,pauseBeforeHires:false,experimentalNodes:false};try{let x=JSON.parse(localStorage.getItem(uiSettingsKey)||'{}');uiSettings.experimentalNodes=x?.experimentalNodes===true;uiSettings.segmented=x?.segmented===true;uiSettings.promptButtonsCollapsed=x?.promptButtonsCollapsed===true;uiSettings.confirmCheckpoint=x?.confirmCheckpoint===true;uiSettings.pauseBeforeHires=x?.pauseBeforeHires===true}catch{}
function renderUiSettings(){$('#experimentalNodesOption').checked=!!uiSettings.experimentalNodes;$("#segmentedOption").checked=!!uiSettings.segmented;refreshMemory().catch(failLive);$('#confirmCheckpointOption').checked=uiSettings.confirmCheckpoint;$('#pauseBeforeHiresOption').checked=uiSettings.pauseBeforeHires}
for(let [id,key] of [['confirmCheckpointOption','confirmCheckpoint'],['pauseBeforeHiresOption','pauseBeforeHires'],['segmentedOption','segmented'],['experimentalNodesOption','experimentalNodes']])$('#'+id).onchange=e=>{uiSettings[key]=e.target.checked;if(key==='pauseBeforeHires')renderProgressMarkers();if(key==='experimentalNodes')renderTimeline();try{localStorage.setItem(uiSettingsKey,JSON.stringify(uiSettings))}catch{}};
const panelDefaults={scale:100,loraMin:-1,loraMax:2,showStyles:false,promptExtras:false,enableHiresPrompt:true,hiresInParams:true,lockedGenerate:true,mirrorDock:false,ezScroll:true,performance:false}
function panelPreferences(input){
 const result={}
 for(const [key,value] of Object.entries(panelDefaults))result[key]=typeof input?.[key]===typeof value?input[key]:value
 if(!Number.isFinite(result.scale)||result.scale<80||result.scale>120||result.scale%5||
    !Number.isFinite(result.loraMin)||!Number.isFinite(result.loraMax)||result.loraMin>=result.loraMax)throw Error('Check UI scale and LoRA weight range.')
 return result
}
let panelsBusy=false,prefs={...panelDefaults},panelData=null,panelRequest=0,selectedPanels={},panelMode='',panelBranch='',timings=[]
try{const saved=JSON.parse(localStorage.getItem(uiSettingsKey));prefs=panelPreferences(saved?.panels);selectedPanels=saved?.selectedPanels||{}}catch{}
function savePanels(){
 uiSettings.panels=prefs;uiSettings.selectedPanels=selectedPanels
 try{localStorage.setItem(uiSettingsKey,JSON.stringify(uiSettings))}catch{}
}
function panelOptions(values,value){
 return values.map(v=>'<option value="'+esc(v)+'" '+((Array.isArray(value)?value.includes(v):v===value)?'selected':'')+'>'+esc(v)+'</option>').join('')
}
function panelModeKey(){return stages[0]?.img2img?'img2img':'txt2img'}
let controlPass=0
function controlDefaults(){
 return {enabled:false,exact:true,type_filter:'All',model:'None',module:'None',weight:1,guidance_start:0,guidance_end:1,processor_res:-1,
  threshold_a:-1,threshold_b:-1,pixel_perfect:false,control_mode:'Balanced',resize_mode:'Crop and Resize',seed:-1,vary_seed:false,key:''}
}
// Neo's integrated ControlNet infotext.py uses these fields in this order.
const nativeControlFields=['module','model','weight','resize_mode','processor_res','threshold_a','threshold_b','guidance_start','guidance_end','pixel_perfect','control_mode','hr_option']
const cnDisplay=k=>k.split('_').map(word=>word[0].toUpperCase()+word.slice(1)).join(' ')
const nativeControlKey=k=>/^ControlNet \d+$|^CN Seed Tools \d+ (?:Vary|Base)$/.test(k)
const controlSupplementKeys=['Timeline ControlNet','ControlNet Timeline']
function cnEnum(value,choices,aliases,label){
 const v=String(value).trim()
 if(choices.includes(v))return v
 if(/^\d+$/.test(v)&&choices[Number(v)])return choices[Number(v)]
 if(Object.hasOwn(aliases,v))return aliases[v]
 throw Error('Unsupported native ControlNet '+label+': '+v)
}
function cnBool(value,label){
 if(/^(true|false)$/i.test(String(value)))return String(value).toLowerCase()==='true'
 throw Error('Invalid native ControlNet '+label)
}
function parseNativeControl(value,fields,index){
 const u={...controlDefaults(),enabled:true,exact:false,nativeUnit:index}
 let hr='Both'
 const recognized=new Set(nativeControlFields)
 for(const piece of String(value).split(',')){
  const m=piece.trim().match(/^([^:]+):\s*(.+)$/)
  if(!m)throw Error('Invalid ControlNet '+index+' metadata')
  const k=m[1].trim().toLowerCase().replace(/ +/g,'_'),v=m[2].trim()
  if(!recognized.has(k))continue
  if(k==='module'||k==='model')u[k]=v
  else if(k==='pixel_perfect')u[k]=cnBool(v,k)
  else if(k==='resize_mode')u[k]=cnEnum(v,['Just Resize','Crop and Resize','Resize and Fill'],{'3':'Just Resize','Inner Fit':'Crop and Resize','Outer Fit':'Resize and Fill','Inner Fit (Scale to Fit)':'Crop and Resize','Outer Fit (Shrink to Fit)':'Resize and Fill','Scale to Fit (Inner Fit)':'Crop and Resize','Envelope (Outer Fit)':'Resize and Fill','ResizeMode.RESIZE':'Just Resize','ResizeMode.INNER_FIT':'Crop and Resize','ResizeMode.OUTER_FIT':'Resize and Fill'},k)
  else if(k==='control_mode')u[k]=cnEnum(v,['Balanced','My prompt is more important','ControlNet is more important'],{'ControlMode.BALANCED':'Balanced','ControlMode.PROMPT':'My prompt is more important','ControlMode.CONTROL':'ControlNet is more important'},k)
  else if(k==='hr_option')hr=cnEnum(v,['Both','Low res only','High res only'],{'HiResFixOption.BOTH':'Both','HiResFixOption.LOW_RES_ONLY':'Low res only','HiResFixOption.HIGH_RES_ONLY':'High res only'},k)
  else {const n=Number(v);if(!Number.isFinite(n))throw Error('Invalid native ControlNet '+k);u[k]=n}
 }
 for(const [key,lo,hi] of [['weight',0,2],['processor_res',-1,2048],['threshold_a',-1,4096],['threshold_b',-1,4096],['guidance_start',0,1],['guidance_end',0,1]])if(u[key]<lo||u[key]>hi)throw Error('ControlNet '+index+' has invalid '+key)
 if(u.guidance_start>=u.guidance_end)throw Error('ControlNet '+index+' start must precede stop')
 const seed=fields['CN Seed Tools '+index+' Base'],vary=fields['CN Seed Tools '+index+' Vary']
 if(seed!=null){u.seed=Number(seed);if(!Number.isInteger(u.seed)||u.seed< -1||u.seed>4294967295)throw Error('Invalid ControlNet preprocessor seed')}
 if(vary!=null)u.vary_seed=cnBool(vary,'vary seed')
 u.nativeHrOption=hr
 return u
}
function importControlMetadata(fields,count){
 const supplement=controlSupplementKeys.map(k=>fields[k]).find(Boolean)
 if(supplement){
  const saved=JSON.parse(decodeURIComponent(supplement))
  if(!Array.isArray(saved)||saved.length>33||saved.some(u=>u!=null&&(typeof u!=='object'||typeof u.key!=='string')))throw Error('Invalid Timeline ControlNet metadata')
  return saved.map(u=>u?{...controlDefaults(),...u}:null)
 }
 const units=Object.keys(fields).filter(k=>/^ControlNet \d+$/.test(k)).sort((a,b)=>Number(a.slice(11))-Number(b.slice(11))).map(k=>parseNativeControl(fields[k],fields,Number(k.slice(11))))
 const controls=Array(count).fill(null)
 for(const u of units){
  // Neo ignores Hr Option for a generation without Hiresfix.
  const passes=count===1?[0]:[...(u.nativeHrOption!=='High res only'?[0]:[]),...(u.nativeHrOption!=='Low res only'?[1]:[])]
  for(const i of passes){
   if(controls[i])throw Error('Native ControlNet metadata contains multiple units on the same pass. Timeline currently supports one unit per pass.')
   controls[i]={...u}
  }
 }
 return controls
}
function nativeControlValue(unit,hr){
 return nativeControlFields.flatMap(k=>{
  const value=k==='hr_option'?hr:unit[k]
  if(value===-1||value==null)return []
  if(/[:,]/.test(String(value)))throw Error('ControlNet '+k+' cannot be represented in native metadata')
  return [cnDisplay(k)+': '+(typeof value==='boolean'?(value?'True':'False'):value)]
 }).join(', ')
}
function exportControlMetadata(controls){
 const fields={},base=controls[0],hires=controls[1],units=[]
 const same=base&&hires&&base.key===hires.key&&base.seed===hires.seed&&!!base.vary_seed===!!hires.vary_seed&&nativeControlValue(base,'Both')===nativeControlValue(hires,'Both')
 if(base)units.push([base,controls.length===1?(base.nativeHrOption||'Both'):same?'Both':'Low res only'])
 if(hires&&!same)units.push([hires,'High res only'])
 for(const [i,[u,hr]] of units.entries()){
  fields['ControlNet '+i]=nativeControlValue(u,hr)
  if(u.vary_seed||u.seed!==-1){fields['CN Seed Tools '+i+' Vary']=u.vary_seed?'True':'False';fields['CN Seed Tools '+i+' Base']=String(u.seed)}
 }
 // Native metadata cannot carry a reference image or Timeline's exact
 // scheduler gate and additional hires passes. Keep them in a namespaced
 // supplement that Neo's ControlNet infotext parser will ignore.
 if(controls.some(Boolean))fields['Timeline ControlNet']=encodeURIComponent(JSON.stringify(controls))
 return fields
}
function attachControlKey(st,key){
 const u=st.control
 u.key=key
 // A native Both unit uses the same reference in the two passes.
 if(u.nativeUnit!=null)for(const other of stages){
  if(other!==st&&other.control?.nativeUnit===u.nativeUnit&&!other.control.key)other.control.key=key
 }
}
function controlPositions(st){
 const u=st.control||controlDefaults(),n=st.steps
 const start=clamp(Math.round(n*u.guidance_start),0,n-1)
 return [start,clamp(Math.round(n*u.guidance_end),start+1,n)]
}
function setControlRange(st,a,b){
 if(!Number.isInteger(a)||!Number.isInteger(b)||a<0||a>=b||b>st.steps)throw Error('Start must precede stop within the pass.')
 st.control.exact=true;st.control.guidance_start=a/st.steps;st.control.guidance_end=b/st.steps
}
function controlEvents(st){
 if(!st.control?.enabled||!st.control.exact)return []
 const [a,b]=controlPositions(st)
 return [{id:st.id+'-cn-add',type:'control',action:'on',at:a,clock:'scheduler'},
         {id:st.id+'-cn-remove',type:'control',action:'off',at:b,clock:'scheduler'}]
}
function setControlNode(st,action,position){
 const [a,b]=controlPositions(st)
 const previous=st.control
 st.control={...controlDefaults(),...previous,enabled:true}
 try{setControlRange(st,action==='on'?position:a,action==='off'?position:b)}
 catch(error){st.control=previous;throw error}
}
function removeControlNode(st,action){
 if(action==='off'){const [a]=controlPositions(st);setControlRange(st,a,st.steps)}
 else st.control.enabled=false
}
function editControlRange(i,action=null){
 if(liveLock||running)return
 const st=stages[i],[a,b]=controlPositions(st)
 dialog('<div class="sectionhead"><h2>ControlNet · '+esc(st.label)+'</h2></div><div class="panel-controls"><label>Start position<input type="number" id="cnA" min="0" value="'+a+'" '+(action==='off'?'disabled':'')+'></label><label>Stop position<input type="number" id="cnB" max="'+st.steps+'" value="'+b+'" '+(action==='on'?'disabled':'')+'></label><small>Start is inclusive. Stop is exclusive. A reset can revisit active steps.</small><button id="cnOpen">ControlNet settings</button></div><div class="actions"><button id="save">Save</button></div>')
 $('#cnOpen').onclick=()=>{$('#dialog').close();controlPass=i;selectedPanels[panelModeKey()]='control';setAppView('settings')}
 $('#save').onclick=()=>{
  try{setControlRange(st,$('#cnA').valueAsNumber,$('#cnB').valueAsNumber)}
  catch(e){return alert(e.message)}
  $('#dialog').close();recompileFuture();if(appView==='settings')renderControl();scheduleWorkspaceSave()
 }
}
function nativeSlider(id,label,value,min,max,step,hidden=false){
 return '<div class="native-slider" '+(hidden?'hidden':'')+'><label for="'+id+'">'+esc(label)+'</label><input id="'+id+'Num" aria-label="'+esc(label+' value')+'" type="number" min="'+min+'" max="'+max+'" step="any" value="'+esc(value)+'"><input id="'+id+'" aria-label="'+esc(label)+'" type="range" min="'+min+'" max="'+max+'" step="'+step+'" value="'+esc(value)+'"></div>'
}
function bindNativeSlider(root,id,changed,live=false){
 const range=root.querySelector('#'+id),num=root.querySelector('#'+id+'Num')
 if(!range||!num)return
 range.oninput=()=>{num.value=range.value;if(live)changed(Number(range.value))}
 range.onchange=()=>changed(Number(range.value))
 num.onchange=()=>{if(!num.checkValidity()||!num.value){num.value=range.value;return}range.value=num.value;changed(num.valueAsNumber)}
}
function nativeRadio(id,label,choices,current){
 return '<div class="native-radio"><span>'+esc(label)+'</span><div>'+choices.map(v=>'<label><input type="radio" name="'+id+'" value="'+esc(v)+'" '+(v===current?'checked':'')+'>'+esc(v)+'</label>').join('')+'</div></div>'
}
function renderControl(){
 const root=$('#nativePanel'),cat=panelData?.control
 controlPass=clamp(controlPass,0,stages.length-1)
 const st=stages[controlPass],u=st.control||controlDefaults(),[a,b]=controlPositions(st)
 const check=(id,label,value)=>'<label class="native-check"><input type="checkbox" id="'+id+'" '+(value?'checked':'')+'>'+label+'</label>'
 root.innerHTML='<label>Pass<select id="cnPass">'+stages.map((s,i)=>'<option value="'+i+'" '+(i===controlPass?'selected':'')+'>'+esc(s.label)+'</option>').join('')+'</select></label>'
 $('#cnPass').onchange=e=>{controlPass=Number(e.target.value);renderControl()}
 const commit=()=>{st.control=u;recompileFuture();scheduleWorkspaceSave();if($('#cnDetected'))$('#cnDetected').hidden=true}
 if(!cat){root.insertAdjacentHTML('beforeend','<small>Enable integrated ControlNet in Forge and refresh Panels.</small>');return}
 const filter=cat.filters?.[u.type_filter]||cat
 const list=(k,label,choices)=>'<label>'+label+'<select data-control="'+k+'">'+panelOptions([...new Set([u[k],...choices])],u[k])+'</select></label>'
 const descriptor=(key,label,min,max,step)=>{
  const d=cat.preprocessorSettings?.[u.module]?.[key]
  if(d?.visible===false||key==='processor_res'&&u.pixel_perfect)return ''
  return nativeSlider('cn_'+key,d?.label||label,u[key]<0?(d?.value??(key==='processor_res'?512:-1)):u[key],d?.minimum??min,d?.maximum??max,d?.step??step)
 }
 const end=u.exact?b:u.guidance_end,start=u.exact?a:u.guidance_start,max=u.exact?st.steps:1,step=u.exact?1:.001
 root.insertAdjacentHTML('beforeend','<div class="native-upload"><img hidden id="cnPreview" alt="ControlNet reference"><label for="cnFile" class="native-upload-label">Choose reference image<input id="cnFile" type="file" accept="image/*"></label><div class="panel-top"><small id="cnStatus">'+(u.key?'Reference attached':'No reference attached')+'</small><button id="cnClear" '+(!u.key?'disabled':'')+'>Clear</button></div></div>'+
 '<div class="native-checks">'+check('cnEnabled','Enable',u.enabled)+check('cnPixel','Pixel Perfect',u.pixel_perfect)+'</div>'+
 nativeRadio('cnType','Control Type',cat.types||['All'],u.type_filter||'All')+
 '<div class="native-pair">'+list('module','Preprocessor',filter.modules)+'<div>'+list('model','Model',filter.models)+'<button id="cnRefresh" type="button">Refresh models</button></div></div>'+
 nativeSlider('cn_weight','Control Weight',u.weight,0,2,.05)+
 '<div class="native-slider"><label>Timestep Range'+(u.exact?' · scheduler steps':'')+'</label><div class="native-range-values"><input aria-label="Start" id="cnStartNum" type="number" min="0" max="'+max+'" step="'+step+'" value="'+start+'"><input aria-label="Stop" id="cnEndNum" type="number" min="0" max="'+max+'" step="'+step+'" value="'+end+'"></div><div class="dual-range" style="--start:'+100*start/max+'%;--end:'+100*end/max+'%"><input id="cnEnd" type="range" data-handle="end" aria-label="Stop" min="0" max="'+max+'" step="'+step+'" value="'+end+'"><input id="cnStart" type="range" data-handle="start" aria-label="Start" min="0" max="'+max+'" step="'+step+'" value="'+start+'"></div></div>'+
 check('cnExact','Exact scheduler steps',u.exact)+
 descriptor('processor_res','Preprocessor resolution',64,2048,8)+descriptor('threshold_a','Threshold A',-1,4096,1)+descriptor('threshold_b','Threshold B',-1,4096,1)+
 '<button id="cnDetect" '+(!u.key?'disabled':'')+'>Preview preprocessor</button><small id="cnDetectStatus"></small><img id="cnDetected" hidden alt="Preprocessed image">'+nativeRadio('cnMode','Control Mode',cat.modes,u.control_mode)+nativeRadio('cnResize','Resize Mode',cat.resize,u.resize_mode)+
 (cat.seeds?check('cnVary','Vary preprocessor per image',u.vary_seed)+'<label>Preprocessor seed<div class="row"><input id="cnSeed" type="number" min="-1" max="4294967295" value="'+u.seed+'">'+rollButton('rollControlSeed')+'</div></label>':''))
 $('#cnEnabled').onchange=e=>{u.enabled=e.target.checked;commit()}
 $('#cnPixel').onchange=e=>{u.pixel_perfect=e.target.checked;commit();renderControl()}
 $('#cnExact').onchange=e=>{u.exact=e.target.checked;commit();renderControl()}
 $('#cnRefresh').onclick=()=>loadPanels({refresh:true})
 root.querySelectorAll('input[name="cnType"]').forEach(el=>el.onchange=()=>{
  u.type_filter=el.value
  const choices=cat.filters?.[u.type_filter]||cat
  if(!choices.modules.includes(u.module)){u.module=choices.modules.find(x=>x!=='None')||'None';resetPreprocessor()}
  if(!choices.models.includes(u.model))u.model=choices.models.find(x=>x!=='None')||'None'
  commit();renderControl()
 })
 function resetPreprocessor(){for(const k of ['processor_res','threshold_a','threshold_b'])u[k]=cat.preprocessorSettings?.[u.module]?.[k]?.value??-1}
 root.querySelectorAll('[data-control]').forEach(el=>el.onchange=()=>{u[el.dataset.control]=el.value;if(el.dataset.control==='module'){resetPreprocessor();commit();renderControl()}else commit()})
 for(const [name,key] of [['cnMode','control_mode'],['cnResize','resize_mode']])root.querySelectorAll('input[name="'+name+'"]').forEach(el=>el.onchange=()=>{u[key]=el.value;commit()})
 for(const k of ['weight','processor_res','threshold_a','threshold_b'])bindNativeSlider(root,'cn_'+k,v=>{u[k]=v;commit()})
 if(cat.seeds){
  bindRoll('rollControlSeed','cnSeed',()=>{u.seed=-1;u.randomSeed=true;u.vary_seed=false;$('#cnVary').checked=false;commit()})
  $('#cnSeed').onchange=e=>{if(e.target.checkValidity()){u.seed=e.target.valueAsNumber;if(u.seed===-1)u.randomSeed=true;else delete u.randomSeed;commit()}};$('#cnVary').onchange=e=>{u.vary_seed=e.target.checked;commit()}}
 const x=$('#cnStart'),y=$('#cnEnd'),xn=$('#cnStartNum'),yn=$('#cnEndNum'),track=x.parentNode
 function rangeChanged(el,save){
  let a=Number(x.value),b=Number(y.value)
  if(a>=b){if(el===x)a=Math.max(0,b-step);else b=Math.min(max,a+step)}
  x.value=a;y.value=b;xn.value=x.value;yn.value=y.value
  track.style.setProperty('--start',100*a/max+'%');track.style.setProperty('--end',100*b/max+'%')
  if(save){u.guidance_start=a/max;u.guidance_end=b/max;commit()}
 }
 for(const el of [x,y]){el.oninput=()=>rangeChanged(el,false);el.onchange=()=>rangeChanged(el,true)}
 for(const [num,range] of [[xn,x],[yn,y]])num.onchange=()=>{if(num.checkValidity()&&num.value)range.value=num.value;rangeChanged(range,true)}
 async function preview(key){
  const img=$('#cnPreview'),status=$('#cnStatus')
  try{
   const result=await apiLive({action:'controlPreview',key})
   if(key===u.key&&result.preview){img.src='data:image/jpeg;base64,'+result.preview;img.hidden=false}
  }catch(error){if(key===u.key)status.textContent=error.message}
 }
 if(u.key)preview(u.key)
 $('#cnDetect').onclick=async()=>{
  const button=$('#cnDetect'),status=$('#cnDetectStatus'),image=$('#cnDetected'),snapshot=JSON.stringify(u)
  const pass=plan.find(p=>p.stage===controlPass&&p.type==='step')
  const width=pass?.width??config.width,height=pass?.height??config.height
  button.disabled=true;status.textContent='Running preprocessor…';image.hidden=true
  try{
   const seed=u.randomSeed&&u.seed===-1?Number(newGenerationSeed({})):Number(u.seed>=0?u.seed:st.seed??config.seed)
   const result=await apiLive({action:'controlDetect',unit:u,width,height,seed})
   if(root.contains(status)&&JSON.stringify(u)===snapshot){image.src='data:image/png;base64,'+result.preview;image.hidden=false;status.textContent='Preprocessor preview · Seed '+seed}
  }catch(error){status.textContent=error.message}finally{button.disabled=false}
 }
 $('#cnClear').onclick=()=>{u.key='';commit();renderControl()}
 $('#cnFile').onchange=async e=>{
  const file=e.target.files[0],status=$('#cnStatus')
  if(!file)return
  status.textContent='Saving reference…'
  try{
   const result=await uploadControlReference(file)
   if(!result.key||!stages.includes(st)||liveLock)throw Error('Reattach the image while idle.')
   st.control=u;attachControlKey(st,result.key);commit();if(root.contains(status))renderControl()
  }catch(err){status.textContent='ControlNet upload: '+err.message}
 }
}
function lumexTag(text){return [...maskPromptComments(text).matchAll(/<lumex:[^<>]+>/gi)].at(-1)?.[0]||''}
function renderLumex(){
 const root=$('#nativePanel'),tag=lumexTag(masterText('positive')),body=tag.slice(7,-1)
 const parts=Object.fromEntries(body.split(':').map(t=>t.split('=')).filter(t=>t.length===2).map(([k,v])=>[k.trim().toLowerCase(),v.trim()]))
 const [grid,amount,contrast,interp]=(parts.splotch||'8,0.25,2,bilinear').split(',')
 const mode=tag&&parts.mode?.toLowerCase()!=='tonal'?'legacy':'tonal'
 const fields=[
 ['lumValue','Lum',parts.lum??(body.split(':').find(t=>t&&!t.includes('='))||0),-1,1,.01],
 ['lumGrid','Splotch scale',grid,2,128,1],['lumAmount','Reference range',amount,0,5,.05],['lumContrast','Pattern hardness',contrast,.05,20,.05],
 ['lumStrength','Lum strength',parts.strength??1,0,3,.05],
 ['lumDenoise','Tonal attenuation',parts.denoise??(parts.splotch_strength!=null?clamp(1-Number(parts.splotch_strength)/.3,0,1):.85),0,1,.01],
 ['lumLegacy','Legacy normalized influence',parts.denoise!=null?(1-Number(parts.denoise))*.3:parts.splotch_strength??.05,0,1,.005]]
 const field=id=>nativeSlider(...fields.find(f=>f[0]===id))
 root.innerHTML='<small>Initial txt2img noise · Forge Lum Experiment</small>'+nativeRadio('lumMode','Injection mode',['tonal','legacy'],mode)+field('lumValue')+
 '<label class="native-check"><input id="lumPattern" type="checkbox" '+(parts.splotch?'checked':'')+'>Add splotches</label><div class="native-group" id="lumSplotches">'+
 field('lumGrid')+field('lumAmount')+field('lumContrast')+'<label>Splotch mode<select id="lumInterp">'+panelOptions(['nearest','bilinear','bicubic'],interp)+'</select></label></div>'+
 field('lumStrength')+field('lumDenoise')+field('lumLegacy')+
 '<details class="native-group"><summary>Prompt tag</summary><label>Tag<input id="lumTag" value="'+esc(tag||'<lumex:mode=tonal:lum=0:strength=1>')+'"></label></details><div class="panel-top"><button id="lumApply">Add / update prompt tag</button><button id="lumRemove">Remove</button></div>'+
 '<details class="native-group"><summary>Reference / influence preview</summary><div class="native-pair"><label>Width<input id="lumWidth" type="number" min="64" max="2048" step="8" value="'+clamp(config.width,64,2048)+'"></label><label>Height<input id="lumHeight" type="number" min="64" max="2048" step="8" value="'+clamp(config.height,64,2048)+'"></label></div><label>Preview seed<div class="row"><input id="lumSeed" type="number" min="-1" max="4294967295" value="'+esc(config.seed??-1)+'">'+rollButton('rollLumSeed')+'</div></label><button id="lumPreview">Generate preview</button><small id="lumStatus">Grayscale proxy, not a generated image.</small><div id="lumImages" class="native-pair" hidden><figure><img id="lumReference" alt="Reference"><figcaption>Reference</figcaption></figure><figure><img id="lumInfluence" alt="Influence"><figcaption>Influence</figcaption></figure></div></details>'
 function selectedMode(){return root.querySelector('input[name="lumMode"]:checked').value}
 function visibility(){const m=selectedMode();$('#lumSplotches').hidden=!$('#lumPattern').checked;$('#lumDenoise').parentNode.hidden=m!=='tonal';$('#lumLegacy').parentNode.hidden=m!=='legacy'}
 function sync(){
  const m=selectedMode(),val=k=>$('#'+k+'Num').value,p=['mode='+m,'lum='+val('lumValue'),'strength='+val('lumStrength')]
  if($('#lumPattern').checked)p.push('splotch='+[val('lumGrid'),val('lumAmount'),val('lumContrast'),$('#lumInterp').value].join(','))
  p.push(m==='legacy'?'splotch_strength='+val('lumLegacy'):'denoise='+val('lumDenoise'))
  $('#lumTag').value='<lumex:'+p.join(':')+'>';visibility()
 }
 fields.forEach(([id])=>bindNativeSlider(root,id,sync,true))
 root.querySelectorAll('input[name="lumMode"],#lumPattern,#lumInterp').forEach(el=>el.onchange=sync)
 visibility()
 function update(value){
  const text=masterText('positive'),plain=stripLumex(text).trimEnd()
  setMaster('positive',[plain,value].filter(Boolean).join('\n'));scheduleWorkspaceSave();renderLumex()
 }
 $('#lumApply').onclick=()=>{
  const value=$('#lumTag').value.trim()
  if(!/^<lumex:[^<>\r\n]+>$/i.test(value))return alert('Enter one complete Lumex tag.')
  update(value)
 }
 $('#lumRemove').onclick=()=>update('')
 bindRoll('rollLumSeed','lumSeed')
 $('#lumPreview').onclick=async()=>{
  const status=$('#lumStatus'),button=$('#lumPreview'),inputs=['lumWidth','lumHeight','lumSeed'].map(id=>$('#'+id))
  if(inputs.some(el=>!el.reportValidity()||!el.value))return
  const [width,height,seed]=inputs.map(el=>el.valueAsNumber)
  status.textContent='Building preview…';button.disabled=true
  try{
   const data=await apiLive({action:'lumexPreview',tag:$('#lumTag').value,width,height,seed})
   if(!root.contains(status))return
   $('#lumReference').src='data:image/png;base64,'+data.reference;$('#lumInfluence').src='data:image/png;base64,'+data.influence
   if(seed===-1&&inputs[2].value==='-1')inputs[2].value=data.seed
   $('#lumImages').hidden=false;status.textContent='Seed '+data.seed+' · grayscale proxy'
  }catch(error){status.textContent=error.message}finally{button.disabled=false}
 }
}
function portableImgSource(text){
 const m=String(text).match(/<tlimg2img:([a-f0-9]{64}):([a-f0-9]{64}):([0-9.]+):(crop|fit|stretch):(pixels|latent)>/i)
 if(!m)return null;const strength=Number(m[3]);if(!Number.isFinite(strength)||strength<.01||strength>1)return null
 return {tag:m[0],key:m[1],pixels:m[2],strength,resize:m[4],mode:m[5]}
}
function stripImgSource(text){return String(text).replace(/<tlimg2img:[^<>]*>/gi,'')}
function stripLumex(text){
 const matches=[...maskPromptComments(text).matchAll(/<lumex:[^<>]+>/gi)]
 for(const m of matches.reverse())text=text.slice(0,m.index)+text.slice(m.index+m[0].length)
 return text
}

function showPanel(key){
 const picker=$('#panelPicker')
 const choices=[['model','Model'],['control','ControlNet'],['lumex','Lumex'],...(panelData?.extensions||[]).map(p=>['script:'+p.name,p.label]),...(!prefs.hiresInParams?[['hires','Hires fix']]:[]),['settings','Settings']]
 if(!choices.some(x=>x[0]===key))key='model'
 picker.innerHTML=choices.map(([k,label])=>'<option value="'+esc(k)+'">'+esc(label)+'</option>').join('')
 picker.value=key
 $('#nativePanel').hidden=!['control','lumex'].includes(key)
 $('#nativePanel').disabled=!canForkRun()&&(running||liveLock)
 if(key==='control')renderControl()
 if(key==='lumex')renderLumex()
 $('#panelModel').hidden=key!=='model'
 $('#panelSettings').hidden=key!=='settings'
 $('#panelExtension').hidden=!key.startsWith('script:')
 if(!prefs.hiresInParams){
  $('#hiresSettings').hidden=key!=='hires'||appView!=='settings'
  if(key==='hires'){$('#hiresSettings').open=true;renderHiresSettings()}
 }
 if(key==='settings')$('#clearExtensions').hidden=!Object.keys(config.panelScripts?.[panelModeKey()]||{}).length
 if(key.startsWith('script:'))renderExtension(panelData.extensions.find(p=>p.name===key.slice(7)))
}
let quickValues={}
function renderExtension(panel){
 const root=$('#panelExtension'),mode=panelModeKey(),saved=config.panelScripts?.[mode]?.[panel.name]
 const values=saved||panel.fields.map(f=>f.value)
 root.innerHTML='<label>Use in '+mode+'<input type="checkbox" id="panelEnabled" '+(saved?'checked':'')+'></label>'
 const commit=()=>{
  if(running||liveLock)return
  const store=((config.panelScripts??={})[mode]??={})
  if($('#panelEnabled').checked)store[panel.name]=values
  else delete store[panel.name]
  scheduleWorkspaceSave()
 }
 $('#panelEnabled').onchange=()=>{commit();renderExtension(panel)}
 panelInputs(root,panel.fields,values,!saved,commit)
 root.disabled=!canForkRun()&&(running||liveLock)
}
function panelInputs(root,fields,values,disabled,commit){
 fields.forEach((f,i)=>{
  const label=document.createElement('label'),input=document.createElement(f.choices.length?'select':'input')
  label.textContent=f.label
  if(f.choices.length){
   input.multiple=f.many
   input.innerHTML=f.choices.map((v,j)=>'<option value="'+j+'" '+((f.many?values[i]?.includes(v):values[i]===v)?'selected':'')+'>'+esc(v)+'</option>').join('')
   if(values[i]==null)input.selectedIndex=-1
  }else{
   input.type=f.kind==='textbox'?'text':f.kind==='checkbox'?'checkbox':'number'
   if(input.type==='checkbox')input.checked=values[i]
   else input.value=values[i]
   if(f.min!=null)input.min=f.min
   if(f.max!=null)input.max=f.max
   input.step='any'
  }
  input.disabled=disabled
  input.onchange=()=>{
   if(!input.checkValidity()||input.type==='number'&&!input.value){input.value=values[i];return}
   values[i]=f.many?Array.from(input.selectedOptions,o=>f.choices[o.value]):f.choices.length?f.choices[input.value]:
    input.type==='checkbox'?input.checked:input.type==='number'?input.valueAsNumber:input.value
   commit()
  }
  label.append(input);root.append(label)
 })
}
function modelFields(model){
 for(const key of ['checkpoint','modules','dtype']){
  const list=panelData[key==='modules'?key:key+'s']
  const value=model[key]
  $('#forge_'+key).innerHTML=panelOptions(list,value)
  if(key!=='modules'&&!list.includes(value))$('#forge_'+key).selectedIndex=-1
 }
}
async function loadPanels(extra={}){
 const request=++panelRequest,mode=panelModeKey(),branch=branchID
 panelsBusy=true;panelMode=mode;panelBranch=branch
 $('#panelMessage').textContent='Reading Forge controls…'
 $('#panelModel').disabled=true
 if(panelData&&panelData.mode!==mode)panelData=null
 if(!panelData)showPanel(selectedPanels[mode])
 $('#panelExtension').disabled=true
 $('#panelRefresh').disabled=true
 try{
  const data=await apiLive({action:'panels',img2img:mode==='img2img',...extra})
  if(request!==panelRequest||mode!==panelModeKey()||branch!==branchID)return
  if(!data.current)throw Error('Restart Forge with the updated Timeline bridge.')
  panelData={...data,mode}
  $('#forge_preset').innerHTML=panelOptions(Object.keys(data.presets),data.preset)
  modelFields(data.current)
  const quick=data.quick||[],values=quick.map(f=>f.value)
  quickValues={}
  $('#forgeQuick').replaceChildren()
  panelInputs($('#forgeQuick'),quick,values,false,()=>{quickValues=Object.fromEntries(quick.map((f,i)=>[f.key,values[i]]))})
  $('#stylePicker').innerHTML='<option value="">Apply style…</option>'+data.styles.map((s,i)=>'<option value="'+i+'">'+esc(s.name)+'</option>').join('')
  $('#panelMessage').textContent=extra.apply?'Applied to Forge.':''
  $('#panelModel').disabled=running||liveLock||backgroundRuns.size>0
  showPanel(selectedPanels[mode])
 }catch(error){if(request===panelRequest)$('#panelMessage').textContent=error.message}
 finally{if(request===panelRequest){panelsBusy=false;$('#panelRefresh').disabled=false}}
}
$('#clearExtensions').onclick=()=>{
 if(running||liveLock||!confirm('Disable all extension panels for this generation mode?'))return
 delete config.panelScripts[panelModeKey()]
 scheduleWorkspaceSave();showPanel('settings')
}
$('#panelPicker').onchange=e=>{
 selectedPanels[panelModeKey()]=e.target.value;savePanels();showPanel(e.target.value);$('#editorScroll').scrollTop=0
}
$('#forge_preset').onchange=e=>modelFields(panelData.presets[e.target.value])
$('#panelRefresh').onclick=()=>loadPanels({refresh:true})
$('#panelApply').onclick=()=>{
 if(panelsBusy||running||liveLock||backgroundRuns.size)return
 const apply={quick:quickValues,preset:$('#forge_preset').value,checkpoint:$('#forge_checkpoint').value,
  modules:Array.from($('#forge_modules').selectedOptions,o=>o.value),dtype:$('#forge_dtype').value}
 if(!apply.checkpoint||!apply.dtype){$('#panelMessage').textContent='Choose a checkpoint and diffusion type.';return}
 loadPanels({apply})
}
// iOS can auto-zoom focused inputs when their effective font size is
// below 16px. Compensate for the shell's CSS zoom before the tap occurs.
function promptFocusFontSize(scalePercent){
 return Math.ceil(16/Math.min(1,scalePercent/100))
}
function applyPanelPrefs(){
 const shell=$('.shell')
 shell.style.zoom=prefs.scale/100
 shell.style.setProperty('--prompt-focus-font-size',promptFocusFontSize(prefs.scale)+'px')
 $('#scaleOutput').textContent=prefs.scale+'%'
 for(const [key,value] of Object.entries(prefs))if(key!=='scale'&&key!=='mirrorDock')$('#pref_'+key)[typeof value==='boolean'?'checked':'value']=value
 $('#promptExtras').hidden=!prefs.promptExtras
 $('#stylePicker').hidden=!prefs.showStyles
 $('#hiresMode').hidden=!prefs.enableHiresPrompt
 if(!prefs.enableHiresPrompt&&isHiresKey(currentMasterKey()))changePromptMode('hires')
 document.body.classList.toggle('hide-collapsed-run',!prefs.lockedGenerate)
 $('#pref_mirrorDock').setAttribute('aria-pressed',String(prefs.mirrorDock))
 $('.generation-dock').classList.toggle('dock-mirrored',prefs.mirrorDock)
 $('#remoteScroll').hidden=!prefs.ezScroll
 $('#dockInner').classList.toggle('no-ez-scroll',!prefs.ezScroll)
 $('#performanceLog').hidden=!prefs.performance
 const hires=$('#hiresSettings')
 if(prefs.hiresInParams) $('.config').after(hires)
 else $('#panelHires').append(hires)
 hires.hidden=!prefs.hiresInParams||appView!=='params'
 if(appView==='settings')showPanel(selectedPanels[panelModeKey()])
 if(prefs.showStyles&&!panelData&&appView!=='settings')loadPanels()
 renderPackages();updateViewport()
}
function changePrefs(delta){
 try{prefs=panelPreferences({...prefs,...delta});savePanels();applyPanelPrefs()}
 catch(error){alert(error.message);applyPanelPrefs()}
}
for(const [key,value] of Object.entries(panelDefaults))if(key!=='scale'&&key!=='mirrorDock')$('#pref_'+key).onchange=e=>changePrefs({[key]:typeof value==='boolean'?e.target.checked:e.target.valueAsNumber})
$('#pref_mirrorDock').onclick=()=>changePrefs({mirrorDock:!prefs.mirrorDock})
$('#scaleDown').onclick=()=>changePrefs({scale:Math.max(80,prefs.scale-5)})
$('#scaleUp').onclick=()=>changePrefs({scale:Math.min(120,prefs.scale+5)})
$('#exportSettings').onclick=()=>{
 const link=document.createElement('a')
 link.href=URL.createObjectURL(new Blob([JSON.stringify({...uiSettings,panels:prefs},null,2)],{type:'application/json'}))
 link.download='timeline-settings.json';link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000)
}
$('#importSettings').onclick=()=>$('#settingsFile').click()
$('#settingsFile').onchange=async e=>{
 try{
  const input=JSON.parse(await e.target.files[0].text())
  if(!input.panels||typeof input.panels!=='object'||Array.isArray(input.panels))throw Error('Choose a Timeline settings export.')
  prefs=panelPreferences(input.panels)
  for(const key of ['segmented','confirmCheckpoint','pauseBeforeHires','promptButtonsCollapsed','experimentalNodes'])if(typeof input[key]==='boolean')uiSettings[key]=input[key]
  selectedPanels={txt2img:input.selectedPanels?.txt2img,img2img:input.selectedPanels?.img2img}
  savePanels();setPromptButtonsCollapsed(uiSettings.promptButtonsCollapsed,false);renderUiSettings();renderTimeline();renderProgressMarkers();applyPanelPrefs()
 }catch(error){alert(error.message)}
 e.target.value=''
}
$('#stylePicker').onchange=e=>{
 const style=panelData?.styles[e.target.value];e.target.value=''
 if(!style||running||liveLock)return
 const prefix=isHiresKey(currentMasterKey())?'hr':''
 for(const side of ['positive','negative']){
  const key=prefix+side,text=masterText(key),template=style[side]
  if(template)config.master[key]=template.includes('{prompt}')?template.replaceAll('{prompt}',()=>text):[text,template].filter(Boolean).join(', ')
 }
 rebuildPackages();syncTagNodes();recompileFuture();scheduleWorkspaceSave()
}
$('#cloneRegular').onclick=()=>{if(!running&&!liveLock){setMaster(currentMasterKey(),masterText(currentMasterKey().replace(/^hr/,'')));scheduleWorkspaceSave()}}
$('#clearPrompt').onclick=()=>{if(!running&&!liveLock&&confirm('Clear this prompt?')){setMaster(currentMasterKey(),'');scheduleWorkspaceSave()}}

const pages={generate:'Generate',timeline:'Timeline',params:'Params',sliders:'Sliders',settings:'Settings',viewer:'Viewer'}
let appView='generate',appScroll={}
function setAppView(view){
 const source=view==='img2img'
 if(source)view='params'
 if(!Object.hasOwn(pages,view))return
 const box=$('#editorScroll')
 if(appView!==view){appScroll[appView]=box.scrollTop;appView=view}
 $('#generationView').hidden=['settings','viewer'].includes(view)
 for(const [selector,page] of Object.entries({'#promptDeck':'generate','#timelinePanel':'timeline','.checkpoints':'timeline','.config':'params','#hiresSettings':'params','#img2imgView':'params','#loraDetails':'sliders','#settingsView':'settings','#viewerView':'viewer'})){
  $(selector).hidden=page!==view
 }
 for(const [key,id] of Object.entries(pages)){
  const b=$('#app'+id)
  b.classList.toggle('active',key===view)
  if(key===view)b.setAttribute('aria-current','page')
  else b.removeAttribute('aria-current')
 }
 document.body.classList.toggle('browser-active',view==='viewer')
 document.body.classList.toggle('prompt-active',view==='generate')
 box.scrollTop=appScroll[view]||0
 if(view==='params'){renderImg2imgSettings();renderHiresSettings()}
 if(!prefs.hiresInParams)$('#hiresSettings').hidden=true
 if(view==='settings'){renderUiSettings();showPanel(selectedPanels[panelModeKey()]);loadPanels()}
 if(view==='viewer')renderViewer()
 if(view==='timeline')renderTimeline()
 if(source){$('#img2imgView').open=true;$('#img2imgView').scrollIntoView({block:'start'})}
 updateViewport()
}
function normalizeImg2img(){
 let base=stages[0];base.img2img=!!base.img2img;
 if(base.img2img)config.img2imgStrength=clamp(number(base.strength,.5),.01,1);
 else config.img2imgStrength=clamp(number(config.img2imgStrength,.5),.01,1);
 base.strength=base.img2img?config.img2imgStrength:1;base.label=base.img2img?'Img2img pass':'Base pass';
 if(!['crop','fit','stretch'].includes(config.img2imgResize))config.img2imgResize='crop';
 if(!Object.prototype.hasOwnProperty.call(config,'img2imgImage'))config.img2imgImage=null;
}
function canEditImg2img(){return !running&&!paused&&cursor===0&&activeStep===0}
function syncImg2imgLocks(){
 let editable=canForkRun()||canEditImg2img(),enabled=!!stages[0].img2img;
 for(let id of ['img2imgPanelEnabled']){let input=$('#'+id);input.checked=enabled;input.disabled=!editable}
 $('#appParams').classList.toggle('enabled',enabled);
 for(let id of ['imgStrength','imgResize','imgWidth','imgHeight','imgSourceFile'])$('#'+id).disabled=!editable;
 $('#imgSourceClear').disabled=!editable||!config.img2imgImage;
 $('#imgUseSize').disabled=!editable||!config.img2imgImage;
 let msg=!editable?'Reset this branch before changing its initial image or noise.':enabled?'Image-to-image enabled. Select a source before generating.':'Enable the checkbox to apply these settings to the timeline.';
 if($('#imgModeNotice').textContent!==msg)$('#imgModeNotice').textContent=msg;
}
// Keep sliders precise at ordinary sizes and extend their range on commit.
function resolutionRange(value){return Math.max(2048,Math.ceil((Number(value)+256)/1024)*1024)}
function imgReadout(){
 let draft=clamp(Number($('#imgStrength').value),1,100)/100;
 $('#imgStrengthValue').textContent=Math.round(draft*100)+'%';
 $('#imgSigma').textContent='σ '+sigma({...stages[0],strength:draft},0).toFixed(2);
 $('#imgSteps').textContent=stages[0].steps;
 $('#imgWidthValue').textContent=$('#imgWidth').value;$('#imgHeightValue').textContent=$('#imgHeight').value;
}
function renderImg2imgSettings(){
 normalizeImg2img();let source=config.img2imgImage,img=$('#imgSourcePreview');
 $('#imgStrength').value=Math.round(config.img2imgStrength*100);$('#imgResize').value=config.img2imgResize;
 for(let [id,key] of [['imgWidth','width'],['imgHeight','height']]){let el=$('#'+id);el.min=Math.min(64,config[key]);el.max=resolutionRange(config[key]);el.value=config[key]}
 img.hidden=!source;$('#imgSourceEmpty').hidden=!!source;
 if(source&&img.getAttribute('src')!==source.data)img.src=source.data;if(!source)img.removeAttribute('src');
 $('#imgSourceName').textContent=source?source.name+' · '+source.width+'×'+source.height:'';
 imgReadout();syncImg2imgLocks();
}
function updateImg2img(){draw();repaint();scheduleWorkspaceSave()}
function setImg2imgEnabled(value){if(!canEditImg2img())return;let base=stages[0];if(value===base.img2img)return;
 base.img2img=value;base.strength=value?config.img2imgStrength:1;updateImg2img()
}
for(const [page,id] of Object.entries(pages))$('#app'+id).onclick=()=>setAppView(page)
$('.img-mode-toggle').addEventListener('click',e=>e.stopPropagation());
$('#img2imgPanelEnabled').onchange=e=>{setImg2imgEnabled(e.target.checked);if(e.target.checked)$('#img2imgView').open=true};
for(let id of ['imgStrength','imgWidth','imgHeight'])$('#'+id).oninput=imgReadout;
$('#imgStrength').onchange=e=>{if(!canEditImg2img())return;config.img2imgStrength=Number(e.target.value)/100;if(stages[0].img2img)stages[0].strength=config.img2imgStrength;updateImg2img()};
$('#imgResize').onchange=e=>{if(!canEditImg2img())return;config.img2imgResize=e.target.value;updateImg2img()};
for(let [id,key] of [['imgWidth','width'],['imgHeight','height']])$('#'+id).onchange=e=>{if(!canEditImg2img())return;config[key]=Number(e.target.value);updateImg2img()};
$('#imgSourceClear').onclick=()=>{if(!canEditImg2img())return;config.img2imgImage=null;updateImg2img()};
$('#imgUseSize').onclick=()=>{if(!canEditImg2img()||!config.img2imgImage)return;let img=config.img2imgImage;config.width=Math.max(64,Math.round(img.width/8)*8);config.height=Math.max(64,Math.round(img.height/8)*8);updateImg2img()};
$('#imgSourceFile').onchange=async e=>{
 let file=e.target.files?.[0];e.target.value='';if(!file||!canEditImg2img())return;
 let branch=branchID;
 try{
  let img=new Image();img.src=await readImageFile(file);await img.decode();if(branch!==branchID||!canEditImg2img())return;
  let w=img.naturalWidth,h=img.naturalHeight,scale=Math.min(1,720/Math.max(w,h)),c=document.createElement('canvas');c.width=Math.max(1,Math.round(w*scale));c.height=Math.max(1,Math.round(h*scale));
  let ctx=c.getContext('2d');ctx.fillStyle='#111218';ctx.fillRect(0,0,c.width,c.height);ctx.drawImage(img,0,0,c.width,c.height);
  config.img2imgImage={name:file.name,width:w,height:h,data:c.toDataURL('image/jpeg',.83)};config.img2imgLegacy=false;delete config.img2imgPortable;updateImg2img()
 }catch(err){$('#imgSourceName').textContent='Unable to read that image.'}
};
function sliderMarkup(kind,key,label,value,min,max,step,locked){
 let val=number(value,min),lo=Math.min(min,val),hi=Math.max(max,val);
 return '<label><span class="sliderhead">'+esc(label)+'<output>'+esc(val)+'</output></span><input class="setting-slider" data-'+kind+'="'+key+'" type="range" min="'+lo+'" max="'+hi+'" step="'+step+'" value="'+esc(val)+'" '+(locked?'disabled':'')+'></label>';
}
function bindSliderReadout(el){if(el.type==='range')el.oninput=()=>{let output=el.closest('label')?.querySelector('output');if(output)output.textContent=el.value}}
function hiresOverrideFields(st,passLocked,prefix,rollId){
 const selectors=['sampler','scheduler'].map(key=>{
  const label=key==='sampler'?'Sampler':'Scheduler'
  return '<label>'+label+'<select id="'+prefix+label+'" '+(passLocked?'disabled':'')+'><option value="">Inherit base ('+esc(config[key])+')</option>'+panelOptions(samplingChoices[key],st[key])+'</select></label>'
 }).join('')
 const seedField='<label class="wide">Seed<div class="row"><input style="flex:1;min-width:0" id="'+prefix+'Seed" type="text" inputmode="numeric" autocomplete="off" placeholder="Inherit base seed" value="'+esc(st.seed??'')+'" '+(passLocked?'disabled':'')+' aria-describedby="'+prefix+'SeedError">'+rollButton(rollId,passLocked)+'</div></label><span id="'+prefix+'SeedError" class="wide" role="alert" hidden></span>'
 return selectors+seedField
}
function renderHiresSettings(){
 const enabled=stages.length>1,st=hiresDraft(),locked=!canEditHires(),checkbox=$('#hiresEnabled')
 // Any unattached template (first or repeated hires) edits only the next
 // pass. Never mutate the completed stage, even if restored from a gallery.
 const draft=!stages.includes(st),next=!canForkRun()&&(activeStage>0||canHiresNow()),passIndex=draft?stages.length:stages.indexOf(st)
 const limit=nextHiresScaleLimit()
 checkbox.checked=enabled;checkbox.disabled=!canToggleHires()
 $('.hirescheck').hidden=activeStage>0&&!canForkRun()
 $('#hiresSettingsTitle').textContent=next?'Next Hiresfix':'Hires fix'
 const updateSummary=()=>{$('#hiresSummary').textContent=(next?'Pass '+passIndex+' · ':'')+st.scale+'× · '+st.steps+' steps'+(!enabled&&!next?' · Off':'')}
 updateSummary()
 let fields=[['scale','Upscale','number','0.1',1,limit],['strength','Denoising strength','number','0.05',.01,1],['steps','Steps','range','1',1,300],['cfg','CFG','range','0.1',0,30],['upscaler','Upscaler','select']];
 $('#hiresFields').innerHTML=fields.map(([k,label,type,step,min,max])=>type==='range'?sliderMarkup('hires',k,label,st[k],min,max,step,locked):type==='select'?'<label class="wide">'+label+'<select data-hires="'+k+'" '+(locked?'disabled':'')+'>'+upscalerOptions(st[k])+'</select></label>':'<label '+(k==='upscaler'?'class="wide"':'')+'>'+label+'<input data-hires="'+k+'" type="'+type+'" '+(type==='number'?'step="'+step+'" min="'+min+'" max="'+max+'"':'')+' value="'+esc(st[k]??'Latent')+'" '+(locked?'disabled':'')+'></label>').join('')+hiresOverrideFields(st,locked,'nextH','rollNextHiresSeed')
 // An immediate repeat launches without opening the node editor. Give
 // the next-pass draft the same optional overrides, defaulting to base.
 function changeOverride(key,field){
  if(!canEditHires())return
  const value=field.value.trim()
  if(key==='seed'&&value!==''&&!validSeedOption(value)){
   field.value=String(st.seed??'')
   failLive(Error('Invalid Hiresfix seed. Restored the previous setting. Use −1, a seed from 0 to 4294967295, or leave blank.'))
   return
  }
  if(value==='')delete st[key]
  else st[key]=key==='seed'?Number(value):value
  if(!draft)recompileFuture()
  scheduleWorkspaceSave()
 }
 for(const label of ['Sampler','Scheduler','Seed']){
  const field=$('#nextH'+label)
  field.onchange=()=>changeOverride(label.toLowerCase(),field)
 }
 bindRoll('rollNextHiresSeed','nextHSeed',()=>changeOverride('seed',$('#nextHSeed')))
 $('#hiresFields').querySelectorAll('[data-hires]').forEach(el=>{bindSliderReadout(el);el.onchange=()=>{
  if(!canEditHires())return
  let k=el.dataset.hires,old=st.steps,field=fields.find(f=>f[0]===k);
  st[k]=el.type==='number'||el.type==='range'?clamp(number(el.value,st[k]),el.type==='range'?Number(el.min):field[4],el.type==='range'?Number(el.max):field[5]):el.value;
  if(k==='steps'){st.steps=Math.round(st.steps);for(let n of st.nodes||[]){if(n.type==='render'&&n.at===old)n.at=st.steps;else if(n.clock==='scheduler')n.at=clamp(n.at,0,st.steps)}}
  // Don't rebuild the fields on change: on touch keyboards that destroys
  // the next input before its tap/focus is processed.
  if(draft){el.value=st[k];updateSummary();scheduleWorkspaceSave()}
  else{if(enabled)syncTagNodes();recompileFuture();scheduleWorkspaceSave()}
 }});
}
function swapResolution(){
 if(liveLock||!canEditImg2img())return
 ;[config.width,config.height]=[config.height,config.width]
 draw()
}
function toggleSeedLock(){
 if(liveLock||running||decodingNow)return
 config.seedLocked=!config.seedLocked
 delete config.randomNextSeed
 configUI();uiState();scheduleWorkspaceSave()
}
function resetSeed(){
 if(liveLock||running||decodingNow)return
 config.seedLocked=false
 // The current latent belongs to its original seed. Reset only a fresh
 // request's seed, or unlock New to select a fresh random seed next time.
 if(canEditImg2img()&&!config._live)config.seed='-1'
 else config.randomNextSeed=true
 configUI();uiState();scheduleWorkspaceSave()
}
// Resolve once per submitted generation. Store concrete values in both the
// editable tags and the snapshot so a resumed checkpoint reuses the same noise.
function rollPendingSeeds(){
 const used=new Set([Number(config.seed)]),rolled=[]
 for(const st of stages){
  used.add(st.seed);used.add(st.control?.seed)
  for(const n of st.nodes)used.add(Number(n.type==='seed'?n.value:n.noiseSeed))
 }
 function roll(){
  let seed
  do{seed=crypto.getRandomValues(new Uint32Array(1))[0]}while(used.has(seed))
  used.add(seed);rolled.push(seed)
  return seed
 }
 for(const [i,st] of stages.entries()){
  if(i&&st.seed===-1)st.seed=roll()
  if(st.control?.enabled&&st.control.randomSeed&&st.control.seed===-1){
   st.control.seed=roll()
   delete st.control.randomSeed
  }
 }
 // The same HR tag may appear in both prompts. Match copies by occurrence,
 // while giving separate nodes at the same position independent seeds.
 const copies=new Map()
 for(const key of ['positive','hrpositive']){
  let text=config.master[key]
  if(!text)continue
  const tags=[...extensionTags(text,key).filter(t=>t.type==='seed'&&t.value===-1),
   ...resetSource(text).filter(t=>t.noiseSeed==='-1')].sort((a,b)=>a.start-b.start)
  for(const t of tags){
   if(!stages[t.pass]||(!t.pass&&key==='hrpositive'))continue
   const matches=copies.get(t.text)||[]
   const seed=key==='hrpositive'&&matches.length?matches.shift():roll()
   if(key==='positive'){matches.push(seed);copies.set(t.text,matches)}
   const replacement=t.type==='seed'?t.text.replace(/:\s*-1\s*:/,':'+seed+':'):t.text.replace(/:seed=-1(?=:|>)/g,':seed='+seed)
   const node=stages[t.pass].nodes.find(n=>n.tagKey===key&&n.tag===t.text)
   if(node)node.tag=replacement
   t.replacement=replacement
  }
  for(const t of tags.reverse())if(t.replacement)text=text.slice(0,t.start)+t.replacement+text.slice(t.end)
  config.master[key]=text
 }
 if(rolled.length)syncHiresTags()
 return rolled
}
function newGenerationSeed(c){
 return c.seedLocked&&String(c.seed).trim()!==''&&Number.isInteger(Number(c.seed))&&Number(c.seed)>=0&&Number(c.seed)<2**32
  ?String(c.seed):String(crypto.getRandomValues(new Uint32Array(1))[0])
}
function configUI(){
 renderImg2imgSettings();renderHiresSettings();$('#configSummary').textContent=config.width+'×'+config.height+' · '+config.sampler;
 let locked=!canForkRun()&&!!(running||paused||activeStep),options=[['steps','Base steps','range',1,300,1],['cfg','CFG','range',0,30,.1],['sampler','Sampler','text'],['scheduler','Scheduler','text'],['width','Width','range',64,resolutionRange(config.width),8],['height','Height','range',64,resolutionRange(config.height),8],['seed','Seed','text'],['model','Model','text']];
 const choices=samplingChoices
 $('#configFields').innerHTML=options.map(([key,label,type,min,max,step])=>key==='width'?'<div class="wide resolution-controls">'+sliderMarkup('config','width','Width',config.width,64,resolutionRange(config.width),8,locked)+'<button type="button" id="swapResolution" aria-label="Swap width and height" title="Swap horizontal and vertical resolution" '+(locked?'disabled':'')+'>⇄</button>'+sliderMarkup('config','height','Height',config.height,64,resolutionRange(config.height),8,locked)+'</div>':key==='height'?'':key==='seed'?'<div class="wide seed-controls"><label>Seed<input inputmode="numeric" data-config="seed" type="text" value="'+esc(config.randomNextSeed?'-1':config.seed)+'" '+(locked?'disabled':'')+'></label><button type="button" id="seedLock" aria-pressed="'+!!config.seedLocked+'" title="Keep this seed when starting New" '+(!canForkRun()&&(liveLock||running||decodingNow)?'disabled':'')+'>'+(config.seedLocked?'Locked':'Lock')+'</button><button type="button" id="seedReset" title="Unlock and select a random seed for the next generation" '+(!canForkRun()&&(liveLock||running||decodingNow)?'disabled':'')+'>−1</button></div>':choices[key]?'<label>'+label+'<select '+(locked?'disabled':'')+' data-config="'+key+'">'+[...new Set([config[key],...choices[key]])].map(v=>'<option>'+esc(v)+'</option>').join('')+'</select></label>':type==='range'?sliderMarkup('config',key,label,config[key],min,max,step,locked):'<label>'+label+'<input '+(locked?'disabled':'')+' data-config="'+key+'" type="'+type+'" value="'+esc(config[key])+'"></label>').join('');
 $('#swapResolution').onclick=swapResolution
 $('#seedLock').onclick=toggleSeedLock
 $('#seedReset').onclick=resetSeed
 $('#configFields').insertAdjacentHTML('beforeend','<div class="wide info">SDXL · '+samplingChoices.sampler.join(' / ')+' · select the model in Forge · Imported RNG: '+esc(config.rng)+' · '+(imported.Version?'Version '+esc(imported.Version):'')+' '+(stages[1]?.reported?'· Hires reset count in metadata: '+stages[1].reported:'')+'</div>');
 document.querySelectorAll('[data-config]').forEach(el=>{if(el.dataset.config==='model'){el.disabled=true;el.value=config._live?config.model:'Current Forge model'}bindSliderReadout(el);el.onchange=()=>{let k=el.dataset.config;config[k]=el.type==='range'?number(el.value,config[k]):el.value;if(k==='steps'){let st=stages[0],old=st.steps;st.steps=clamp(Math.round(config.steps),1,300);st.nodes.forEach(n=>{if(n.clock==='scheduler')n.at=n.type==='render'&&n.at===old?st.steps:clamp(n.at,0,st.steps)})}if(k==='cfg')stages[0].cfg=config.cfg;if(k==='steps')syncTagNodes();draw()}})
}
function stateAt(){
 const next=plan[cursor]
 if(running&&next?.type==='step'&&activeStep>=next.global){
  const current=plan.find(e=>e.type==='step'&&e.global===activeStep)
  if(current?.type==='step'&&current.global===activeStep)return current
 }
 return plan[cursor-1]||{stage:0,global:0,local:0,to:stages[0].img2img?0:sigma(stages[0],0),width:config.width,height:config.height}}
function canResumeMany(){return many?.status==='paused'&&many.generation===config.generationId}
function uiState({save=true,stepWait=0}={}){
 if(appView==='settings'){
  $('#nativePanel').disabled=!canForkRun()&&(running||liveLock)
  $('#panelExtension').disabled=!canForkRun()&&(running||liveLock)||panelsBusy
  $('#panelModel').disabled=running||liveLock||backgroundRuns.size>0||panelsBusy||!panelData
  if(!running&&!liveLock&&(panelBranch!==branchID||panelMode!==panelModeKey()))loadPanels()
 }
 syncImg2imgLocks();syncViewerLocks();let e=stateAt();$('#stepMetric').textContent=activeStep+' / '+total;$('#sigmaMetric').textContent=(running?e.to:(config._live?.sigma??e.to)).toFixed(2);$('#cfgMetric').textContent=(running?reportedCfg:null)??liveCfg??cfgEvents(stages[activeStage],plan.filter(x=>x.type==='step'&&x.stage===activeStage).length)[0]?.value??stages[activeStage].cfg;$('#progressBar').style.width=(total?activeStep/total*100:0)+'%';let finished=cursor>=plan.length&&plan.length,batchPaused=canResumeMany();$('#stateTitle').textContent=pauseRequested?'Pausing':running?(remoteStatus==='queued'?'Queued':'Generating'):paused||batchPaused?'Paused':finished?'Complete':'Ready';for(let b of [$('#runBtn'),$('#collapsedRunBtn')]){b.textContent=remoteSubmitting?'Sending…':pauseRequested?'Pausing…':running?(remoteStatus==='queued'?'Cancel queue':'Pause'):config.editDraft?(backgroundRuns.size?'Queue':'Start'):'Resume';b.disabled=remoteSubmitting||pauseRequested||decodingNow||(!running&&!!finished&&!batchPaused);b.classList.toggle('is-running',running);b.classList.toggle('is-pending',pauseRequested);b.title=running?'Pause after the current step completes.':paused||batchPaused?'Resume from the current step.':'Start the generation.';}$('#addBtn').disabled=running&&!canForkRun();
 if(running&&remoteStatus==='running'&&stepWait>=30){
  const label=pauseRequested?'Pausing after step':'Waiting for Forge'
  $('#stateTitle').textContent=label+' · '+Math.floor(stepWait)+'s'
 }
 if(!running&&expiredSelection()){
  $('#stateTitle').textContent='Image only'
  $('#runBtn').disabled=$('#collapsedRunBtn').disabled=true
 }
 renderManyButton()
 $('#extendBtn').disabled=expiredSelection()||running||decodingNow||config._live?.sigma!==0||!finished
 $('#hiresNow').disabled=!canHiresNow()
 $('#seedDisplay').textContent=config.seed
 $('#hiresEnabled').disabled=!canToggleHires();$('#hiresFields').querySelectorAll('input,select').forEach(el=>el.disabled=!canEditHires());$('#renderBtn').disabled=expiredSelection()||running||decodingNow||backgroundRuns.size>0||!config._live;$('#resetBtn').disabled=running||decodingNow;$('#importBtn').disabled=running&&!canForkRun();$('#checkpointBtn').disabled=!canSaveDockCheckpoint();updateActiveTabLabel();updateDockControls();if(save)scheduleWorkspaceSave()}
function draw(){syncHiresTags();compile();renderTimeline();renderPackages();configUI();uiState();renderSaves();if(workspaceReady){syncActiveTab();renderWorkspaceTabs();scheduleWorkspaceSave()}}
let paintRevision=0,paintedPreviewBranch=null,paintedPreviewSpec=null;
function ensureCurrentPreview(){
 if(!config._live||paintedPreviewSpec?.record!==config._live.id||paintedPreviewBranch!==branchID)repaint()
}
// A segment ends at the next timeline event. Forge owns the latent and RNG.
let liveLock=false, lastDigest='',lastOutputError=''
function failLive(error){
 let b=$('#liveMessage');b.hidden=false;b.textContent=String(error.message||error)+' ×'
}
async function apiLive(data,signal){
 const r=await fetch(data?'/command':'/state',data?{signal,method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)}:{cache:'no-store'})
 const v=await r.json().catch(()=>({}))
 if(!r.ok)throw Error(v.detail||'Forge returned '+r.status)
 if(!data&&v.protocol!==2)throw Error('Stop Timeline, restart Forge, then start Timeline to load the new bridge.')
 if(!data)updateUpscalers(v.upscalers)
 if(v.output_error&&lastOutputError!==v.output_error){lastOutputError=v.output_error;failLive(Error(v.output_error))}
 return v
}
function resolveText(key,st,local,flags=overrides){
 const text=maskPromptComments(masterText(key))
 function parse(s,offset){
  let out=''
  for(let i=0;i<s.length;i++){
   if(s[i]==='\\'){out+=s.slice(i,i+2);i++;continue}
   if(s[i]!=='['){out+=s[i];continue}
   const end=bracketEnd(s,i)
   if(end<0){out+=s[i];continue}
   const full=s.slice(i,end+1),t=scheduleSyntax(full),inside=full.slice(1,-1)
   if(!t){
    const alts=splitTop(inside,'|')
    out+=alts.length>1?parse(alts[local%alts.length],offset+i+1):'['+parse(inside,offset+i+1)+']'
   }else{
    const p=packages.find(p=>p.key===key&&p.start===offset+i)
    const on=local>=promptBoundary(t,st)
    let body=t.mode==='window'?(on&&local<promptBoundary({when:t.until,whenToken:t.untilToken},st)?t.body:''):on?t.after:t.before
    if(p&&p.id in flags)body=flags[p.id]?t.body:''
    if(body)out+=parse(body,offset+i+full.indexOf(body,1))
   }
   i=end
  }
  return out
 }
 return removeExtensionTags(parse(text,0)).replace(/<(?:(?:hr\d*)?(?:reset|rewind|cfg)|hr\d*fix)\s*:[^>]*>/gi,'').trim()
}
function settingsAt(e,ctx={overrides,cfg:liveCfg}){
 const si=e.stage,st=stages[si],key=si?'hr':''
 // Neo extracts extra networks before it evaluates bracket schedules.
 // Keep that order on the base pass unless a manual override needs resolving.
 const prompt=k=>si||Object.keys(ctx.overrides).length?resolveText(key+k,st,e.local-1,ctx.overrides):
   removeExtensionTags(maskPromptComments(masterText(k))).replace(/<(?:(?:hr\d*)?(?:reset|rewind|cfg)|hr\d*fix)\s*:[^>]*>/gi,'').trim()
 return {prompt:stripImgSource(stripLuminanceRanges(stripLumex(prompt('positive')))).trim()||' ',negative_prompt:prompt('negative'),
 steps:st.steps,width:e.width,height:e.height,seed:Number(st.seed??config.seed),sampler_name:passSampler(st).trim(),scheduler:passScheduler(st).trim(),cfg_scale:Number(ctx.cfg??st.cfg)}
}
function readImageFile(file){
 return new Promise((ok,no)=>{
  const reader=new FileReader()
  reader.onload=()=>typeof reader.result==='string'&&reader.result.includes(',')?ok(reader.result):no(Error('Unable to read image.'))
  reader.onerror=()=>no(Error('Unable to read image from Photos or Files.'))
  reader.onabort=()=>no(Error('Image reading cancelled.'))
  reader.readAsDataURL(file)
 })
}
async function uploadControlReference(file){
 const source=await readImageFile(file)
 const direct=/^data:image\/(?:png|jpeg|jpg|webp)(?:;|,)/i.test(source)&&file.size<=8000000
 async function upload(data){
  try{return await apiLive({action:'controlImage',data:data.split(',')[1]})}
  catch(error){if(error instanceof TypeError)throw Error('Connection to Timeline failed. Check the companion and Forge console.');throw error}
 }
 if(direct){
  try{return await upload(source)}
  catch(error){if(!/choose a PNG|exceeds 16 megapixels/i.test(error.message))throw error}
 }
 // Safari can decode several formats Pillow cannot, including supported HEIC photos.
 const img=new Image()
 img.src=source
 try{await img.decode()}catch{throw Error('Unable to decode this image. Export it as PNG or JPEG in Photos and try again.')}
 const scale=Math.min(1,Math.sqrt(12000000/(img.naturalWidth*img.naturalHeight)),4096/Math.max(img.naturalWidth,img.naturalHeight))
 const canvas=document.createElement('canvas')
 canvas.width=Math.max(1,Math.floor(img.naturalWidth*scale));canvas.height=Math.max(1,Math.floor(img.naturalHeight*scale))
 const ctx=canvas.getContext('2d');ctx.fillStyle='#fff';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(img,0,0,canvas.width,canvas.height)
 const data=canvas.toDataURL('image/jpeg',.9)
 if(!data.startsWith('data:image/jpeg;base64,'))throw Error('Unable to convert this reference to JPEG.')
 if(data.length>10600000)throw Error('Converted reference exceeds the 8 MB upload limit.')
 return upload(data)
}
async function imageBytes(src){
 if(!src)throw Error('Choose an img2img source image first.')
 if(src.startsWith('data:'))return src.split(',')[1]
 const res=await fetch(src)
 if(!res.ok)throw Error('Source image expired. Select another image.')
 const blob=await res.blob()
 return new Promise((ok,no)=>{let reader=new FileReader();reader.onload=()=>ok(reader.result.split(',')[1]);reader.onerror=no;reader.readAsDataURL(blob)})
}
function loadPixels(src){
 return new Promise((ok,no)=>{const i=new Image();i.onload=()=>ok(i);i.onerror=()=>no(Error('Image expired. Reset this tab or choose another checkpoint.'));i.src=src})
}
let decodingNow=false
function imageFormat(fmt){return ['png','jpg','jpeg','webp','avif','jxl','heif'].includes(fmt)?fmt:'png'}
function imagePath(id,decoded=false,fmt='png',original=false){
 fmt=imageFormat(fmt);const fallback=!original&&['jxl','heif'].includes(fmt);
 return '/'+id+(decoded?'-latent':'')+(fallback?'-display.png':'.'+fmt)
}
async function decodeLive(){
 const rec=config._live
 if(!rec)throw Error('Generate a latent first.')
 if(rec.sigma===0)return paintLive(true,null,true,false)
 // Keep decode results separate from the ordinary denoiser preview.
 const status=await apiLive()
 if(!status.latent_decode)throw Error('Restart Forge to load the latent decoder.')
 let job=await apiLive({action:'decode',id:rec.id})
 for(let i=0;job.state==='running'&&i<2400;i++){
  await new Promise(ok=>setTimeout(ok,250))
  const state=await apiLive()
  if(state.records.some(r=>r.id===rec.id&&r.decoded)){job={state:'complete',format:state.records.find(r=>r.id===rec.id)?.decoded_format};break}
  job=state.decode_job||{}
  if(job.id!==rec.id)throw Error('Decode job was replaced.')
 }
 if(job.state!=='complete')throw Error(job.error||'Latent decode did not finish.')
 if(config._live?.id!==rec.id)return
 rec.decoded_format=imageFormat(job.format);
 return paintLive(true,null,true,true)
}
async function manualDecode(){
 if(running||liveLock||decodingNow||backgroundRuns.size)return
 decodingNow=liveLock=true
 $('#renderBtn').textContent='Decoding…';uiState()
 try{await decodeLive()}catch(e){failLive(e)}
 finally{decodingNow=liveLock=false;$('#renderBtn').textContent='Render current';uiState()}
}
async function paintLive(render=false,saved=null,record=false,decoded=false){
 const rev=++paintRevision,c=$('#canvas'),rec=config._live,id=saved?.record||rec?.id
 decoded=!!(saved?.decoded||decoded)
 const fmt=imageFormat(saved?.format||(decoded?rec?.decoded_format:rec?.format));
 const src=id?imagePath(id,decoded,fmt):stages[0].img2img?config.img2imgImage?.data:null
 if(config.waitForPreview&&!id)return
 if(!src){dockZoom.reset();$('#dockImage').hidden=true;$('#dockImage').removeAttribute('src');c.width=480;c.height=270;previewSpec=null;paintedPreviewSpec=null;paintedPreviewBranch=null;gallerySelected=startingSlot({branchID,config})?.id??null;renderGallery();return}
 const img=await loadPixels(src)
 if(rev!==paintRevision)return
 c.width=img.width;c.height=img.height;c.getContext('2d').drawImage(img,0,0)
 if($('#dockImage').getAttribute('src')!==src){dockZoom.reset();$('#dockImage').src=src}$('#dockImage').hidden=false
 const spec=saved||{step:activeStep,sigma:rec?.sigma??0,width:c.width,height:c.height,seed:config.seed,latentKey,lastNoiseSeed,record:id,render,decoded,format:fmt,metadata:id?currentMetadata(activeStage):null,folder:stages[0].img2img?'img2img':'txt2img',branch:branchName}
 previewSpec=copyState(spec);paintedPreviewBranch=branchID;paintedPreviewSpec=copyState(spec)
 const matches=g=>!!id&&g.spec.record===id&&!!g.spec.decoded===decoded
 gallerySelected=(gallery.find(g=>g.id===gallerySelected&&matches(g))||gallery.find(g=>g.branchTab===branchID&&matches(g))||gallery.find(matches)||startingSlot({branchID,config}))?.id??null
 if(record&&id){
  const item=addGalleryCheckpoint(src,spec)
  if(item)gallerySelected=item.id
  addToBrowser(id,stages[0].img2img?'img2img':'txt2img',decoded)
 }
 renderGallery();scheduleWorkspaceSave()
 refreshDockLightbox()
}
function repaint(...args){return paintLive(...args).catch(failLive)}
const pendingBrowser=new Map(),browserKeys=new Set(),missingBrowser=new Set()
let legacyBrowserText=null
function browserKey(item){return item.file+':'+item.folder+':'+!!item.decoded}
function rememberBrowserItem(item,stored=false){
 if(!item||!/^[a-f0-9]{32}$/.test(item.file)||!['txt2img','img2img','saved'].includes(item.folder)||
    !item.fields||typeof item.fields!=='object'||Array.isArray(item.fields)||typeof item.name!=='string')return false
 const key=browserKey(item)
 if(browserKeys.has(key))return true
 item.decoded=!!item.decoded
 browserKeys.add(key)
 viewerSamples.push(item)
 if(!stored)pendingBrowser.set(key,item)
 return true
}
function restoreBrowser(state){
 for(const item of state.browser||[])rememberBrowserItem(item,true)
 // Older snapshots and a retry after an interrupted migration may overlap.
 if(!workspaceStorage.paged)for(const item of state.saves.browserAdd||[])rememberBrowserItem(item)
 try{
  const old=localStorage.getItem('timeline-browser-v2')
  if(old){
   const items=JSON.parse(old)
   if(Array.isArray(items)&&items.map(item=>rememberBrowserItem(item)).every(Boolean))legacyBrowserText=old
  }
 }catch{} // PC history is usable even when device storage is unavailable.
 const recover=(spec,source)=>{
  if(!spec?.render||!spec.metadata||!/^[a-f0-9]{32}$/.test(spec.record))return
  const folder=spec.folder||(source?.stages?.[0]?.img2img?'img2img':'txt2img')
  try{addToBrowser(spec.record,folder,!!spec.decoded,spec,source?.config||{})}catch{} // Skip incomplete legacy recipes.
 }
 for(const g of [...gallery].reverse())if(!g.pending)recover(g.spec,g.state)
 for(const t of [...workspaceTabs,...checkpoints,...archive,...branches])recover(t.state?.previewSpec,t.state)
}
function addToBrowser(id,folder,decoded=false,snapshot=null,source=config){
 if(!id||browserKeys.has(browserKey({file:id,folder,decoded})))return
 const existing=viewerSamples.find(x=>x.file===id&&!!x.decoded===decoded)
 const spec=snapshot||(previewSpec?.record===id?previewSpec:null)
 const m=metadata(spec?.metadata||currentMetadata())
 const item=existing?{...existing,folder}:{file:id,decoded,format:imageFormat(spec?.format),name:(spec?.branch||branchName)+' · '+(spec?.step??activeStep)+' · '+id.slice(0,6)+(decoded?' · latent':''),folder,fields:m.fields,prompt:m.pos,negative:m.negative,width:spec?.width||source.width,height:spec?.height||source.height,strength:source.img2imgStrength||.5}
 // Non-disk preview handles can be viewed for this session only.
 if(!/^[a-f0-9]{32}$/.test(id)){viewerSamples.push(item);browserKeys.add(browserKey(item));return}
 if(!rememberBrowserItem(item))return
 galleryRevision++
 scheduleWorkspaceSave()
 if(!workspaceStorage?.paged&&!workspaceLoading&&appView==='viewer')renderViewer()
}
function resetRun({keepDisplay=false}={}){if(config)$('#liveMessage').hidden=true;
 if(liveLock)return
 ++galleryRestoreRevision;gallerySelected=null
 pauseRequested=false;running=false;paused=false;cursor=0;activeStep=0;activeStage=0;doneEvents=new Set();overrides={};liveCfg=null;latentKey=0;lastNoiseSeed=null;previewSpec=null
 ++paintRevision
 if(!keepDisplay){paintedPreviewBranch=null;paintedPreviewSpec=null}
 if(config.randomNextSeed){config.seed='-1';delete config.randomNextSeed}
 clearPassNodes();delete config._live;delete config._reset;delete config._baseImage;delete config._pending;delete config.boundaryNewNodes
}
const RUN_KEY='forge-timeline-active-v1',RUN_LINKS='forge-timeline-run-links-v2'
let reportedCfg=null,remoteId=null,remoteOffset=0,remoteReady=false,watchVersion=0,watchTimer=null,remoteSubmitting=false,firstSync=true
let duplicateAfterSubmit=null
let backgroundRuns=new Map(),remoteStatus='running',remoteAnchor=null,detachedReplay=false
function saveRunLinks(){
 try{
  const links=[...backgroundRuns.values()].map(j=>({id:j.id,branchID:j.branchID,anchor:j.anchor,status:j.status}))
  if(remoteId)links.push({id:remoteId,branchID,anchor:remoteAnchor,status:remoteStatus})
  localStorage.setItem(RUN_LINKS,JSON.stringify(links))
 }catch{}
}
function runForBranch(id){
 if(remoteId&&branchID===id)return {id:remoteId,branchID:id,anchor:remoteAnchor,status:remoteStatus}
 return [...backgroundRuns.values()].find(j=>j.branchID===id)
}
function scheduleRemotePoll(){clearTimeout(watchTimer);watchTimer=setTimeout(syncRemote,0)}
function leaveEditor(){
 if(remoteSubmitting||decodingNow)return failLive(Error('Wait for the current request to finish.')),false
 if(liveLock&&remoteId){
  config.parallelGallery=true
  syncActiveTab()
  const anchorItem=gallery.find(g=>g.id===remoteAnchor);if(anchorItem){anchorItem.branchTab=branchID;storeGallery()}
  backgroundRuns.set(remoteId,{id:remoteId,branchID,state:takeSnapshot(),offset:remoteOffset,ready:remoteReady,status:remoteStatus,anchor:remoteAnchor,cfg:reportedCfg,stop:pauseRequested})
  ++watchVersion;clearTimeout(watchTimer);rememberRun(null)
  remoteId=null;remoteOffset=0;remoteReady=false;remoteAnchor=null;reportedCfg=null
  liveLock=running=pauseRequested=false;saveRunLinks()
 }else if(liveLock)return false
 else freezeCurrent()
 return true
}
function canForkRun(){
 return running&&liveLock&&!!remoteId&&remoteReady&&!remoteSubmitting&&!decodingNow&&!detachedReplay
}
function discardDraft(id){
 const tab=workspaceTabs.find(t=>t.id===id&&t.state.config.editDraft)
 if(!tab||!confirm('Discard '+tab.name+'?'))return
 if(id===branchID){
  const other=workspaceTabs.find(t=>t.id!==id)
  if(!other)return
  chooseTab(other.id)
  if(branchID===id)return
 }
 workspaceTabs=workspaceTabs.filter(t=>t.id!==id)
 persistSaves();renderWorkspaceTabs();renderSaves()
}
function forkRunForEdit(){
 if(!canForkRun()||!leaveEditor())return false
 // leaveEditor snapshots both the workspace and the job. Keep the original
 // objects in the editor so existing slider and node handlers stay bound.
 branchID=uid();branchName=workspaceTabs.some(t=>t.name==='Draft 1')?nextTabName('Draft'):'Draft 1'
 resetRun()
 config.editDraft=true
 config.generationId=uid()+uid()
 delete config.waitForPreview
 promptDisplayedBranch=branchID
 compile()
 syncActiveTab();uiState();renderSaves();renderGallery();repaint()
 scheduleRemotePoll()
 return true
}
const recipeControls='#masterPrompt,#configFields,#hiresFields,#hiresEnabled,#promptGroups,#promptExtras,#stylePicker,#promptSliderList,#loraList,#img2imgView,#addBtn,#timeline,#importBtn,#nativePanel,#panelExtension'
function captureRecipeEdit(event){
 if(!canForkRun())return
 const control=event.target.closest?.('input,textarea,select,button')
 if(!control||!control.closest(recipeControls)||control.matches(':disabled,[data-config="model"],[data-edit^="img2img-"]'))return
 if(event.type==='focusin'&&!control.matches('textarea,input[type=text],input[type=number]'))return
 if(!forkRunForEdit()){event.preventDefault();event.stopImmediatePropagation();return}
 // Leave the actual input mounted throughout the native focus/drag gesture.
 if(!control.closest('#timeline'))renderTimeline()
 if(!control.closest('#hiresFields'))renderHiresSettings()
}
for(const type of ['focusin','beforeinput','input','change','click'])
 document.addEventListener(type,captureRecipeEdit,true)

function attachBranchRun(id){
 const j=[...backgroundRuns.values()].find(x=>x.branchID===id)
 if(!j)return
 backgroundRuns.delete(j.id)
 remoteId=j.id;remoteOffset=j.offset||0;remoteReady=!!j.ready;remoteStatus=j.status||'running';remoteAnchor=j.anchor||null
 reportedCfg=j.cfg;pauseRequested=!!j.stop;liveLock=running=true;paused=false
 rememberRun(remoteId);saveRunLinks();draw();renderGallery()
}
const pendingAcks=new Set()
let retentionDue=false,ackRetry=null,ackDelay=2000,acking=false
function acknowledgeRun(id){
 seenMany.add(id)
 if(seenMany.size>64)seenMany.delete(seenMany.values().next().value)
 if(many)scheduleMany(0)
 // The caller saves this outbox with the exact completed workspace.
 pendingAcks.add(id)
}
async function finishSavedRuns(sequence,protect,ids){
 if(acking)return
 acking=true
 clearTimeout(ackRetry)
 try{
  for(const id of ids){
   if(sequence!==saveSequence)break
   await workflowRequest({action:'ack',workspace:workspaceKey,id,protect})
   pendingAcks.delete(id)
   retentionDue=true
  }
  if(sequence===saveSequence&&retentionDue&&!pendingAcks.size){
   retentionDue=false
   await reconcileGalleryRetention(protect,sequence)
  }
  ackDelay=2000
 }catch{
  // A lost reply is safe to repeat. Never acknowledge an unsaved run.
  ackDelay=Math.min(60000,ackDelay*2)
 }finally{
  acking=false
  if((pendingAcks.size||retentionDue)&&!workspaceError)ackRetry=setTimeout(persistSaves,ackDelay)
 }
}
function editorBindings(){
 return {config,stages,packages,raw,imported,cursor,activeStep,activeStage,overrides,liveCfg,latentKey,lastNoiseSeed,previewSpec,doneEvents,branchID,branchName,plan,rows,total,running,paused,liveLock,pauseRequested,remoteId,remoteAnchor,reportedCfg,gallerySelected}
}
function setEditorBindings(s){
 ({config,stages,packages,raw,imported,cursor,activeStep,activeStage,overrides,liveCfg,latentKey,lastNoiseSeed,previewSpec,doneEvents,branchID,branchName,plan,rows,total,running,paused,liveLock,pauseRequested,remoteId,remoteAnchor,reportedCfg,gallerySelected}=s)
}
function replayBackground(job,result){
 const original=editorBindings()
 detachedReplay=true
 try{
  const base=copyState(job.ready?job.state:result.base)
  if(!base)throw Error('Missing queued generation state')
  registerSeed(seedKey(base.config.seed))
  setEditorBindings({...base,branchID:job.branchID,branchName:base.branchName,doneEvents:new Set(base.doneEvents||[]),plan:[],rows:[],total:0,running:true,paused:false,liveLock:true,pauseRequested:false,remoteId:job.id,remoteAnchor:job.anchor,reportedCfg:job.cfg,gallerySelected:null})
  compile();cursor=restoreCursor(base)
  replayEntries(result.log)
  activeStep=result.step;reportedCfg=result.cfg;pauseRequested=result.stop
  if(!['queued','running'].includes(result.status)){
   if(config._live&&!(previewSpec?.decoded&&previewSpec.record===config._live.id)&&(result.log.length||cursor>=plan.length))captureRemote(cursor>=plan.length)
   running=liveLock=false;paused=cursor<plan.length&&(cursor>0||!!config._live)
  }
  job.state=takeSnapshot();job.offset=result.revision??((job.offset||0)+result.log.length);job.ready=true
  job.status=result.status;job.anchor=remoteAnchor;job.cfg=result.cfg;job.stop=result.stop
  const idx=workspaceTabs.findIndex(t=>t.id===job.branchID),tab={id:job.branchID,name:branchName,state:job.state,checkpointId:workspaceTabs[idx]?.checkpointId||null}
  if(idx>=0)workspaceTabs[idx]=tab;else workspaceTabs.push(tab)
 }finally{setEditorBindings(original);detachedReplay=false}
}
function replayEntries(log){
 for(const entry of log){
  if(entry.record)applyRecord(entry.record,entry.count)
  else if(entry.advance){
   const e=plan[cursor+entry.advance-1]
   cursor+=entry.advance;activeStep=e.global;activeStage=e.stage
   delete config._reseed;delete config._reset
  }else applyRemoteEvent(entry)
 }
}
async function pollBackground(token){
 for(const job of [...backgroundRuns.values()]){
  let result
  try{result=await workflowRequest({action:'sync',workspace:workspaceKey,id:job.id,since:job.offset||0,restore:!job.ready})}
  catch(e){continue}
  if(token!==watchVersion||!backgroundRuns.has(job.id))return
  if(result.status==='missing'){
   backgroundRuns.delete(job.id);saveRunLinks();renderGallery();renderWorkspaceTabs();failLive(Error('A queued or background run is no longer available on the PC.'));continue
  }
  // An unchanged PC revision has no events to replay. Preserve the last
  // snapshot and refresh only the transient progress for a running branch.
  if(job.ready&&job.state&&['queued','running'].includes(result.status)&&
     !result.log.length&&result.revision===job.offset){
   const changed=job.status!==result.status
   job.status=result.status;job.cfg=result.cfg;job.stop=result.stop
   job.state.activeStep=result.step
   if(changed){saveRunLinks();renderGallery();uiState({save:false})}
   continue
  }
  try{replayBackground(job,result)}
  catch(e){job.ready=false;job.offset=0;failLive(e);continue}
  if(!['queued','running'].includes(result.status)){
   if(many?.current===job.id)many.status=result.status
   backgroundRuns.delete(job.id)
   acknowledgeRun(job.id)
   if(result.error)failLive(Error(result.error))
  }
  persistSaves();saveRunLinks();renderGallery();uiState({save:false})
 }
}

function rememberRun(id){
 try{if(id)localStorage.setItem(RUN_KEY,id);else if(localStorage.getItem(RUN_KEY)===remoteId)localStorage.removeItem(RUN_KEY)}catch{}
}
async function workflowRequest(data){
 const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),data.action==='start'?60000:12000)
 try{
  const r=await fetch('/workflow',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),signal:controller.signal,cache:'no-store'})
  const result=await r.json()
  if(!r.ok)throw Object.assign(Error(result.detail||'Timeline request failed'),{rejected:true})
  return result
 }finally{clearTimeout(timeout)}
}
async function pauseLive(){
 pauseRequested=true;uiState()
 if(remoteId&&!remoteSubmitting){
  try{await workflowRequest({action:'pause',id:remoteId});reconnectTimeline()}
  catch(e){pauseRequested=false;uiState();failLive(e)}
 }
}
// Compile pure node effects once. The PC only accepts a declarative job list.
function validateMix(n,length,others){
 if(!Number.isInteger(n.at)||!Number.isInteger(n.end)||n.at<0||n.end<=n.at||n.end>length)
  throw Error('CFG mix needs a positive whole duration within the '+length+' executed steps.')
 if(![n.a,n.b].every(v=>Number.isFinite(v)&&Math.abs(v)<=30))throw Error('Enter both CFG mix weights from −30 to 30.')
 if(others.some(o=>o.type==='cfgmix'&&o.at<n.end&&n.at<o.end))throw Error('CFG mix windows cannot overlap.')
}
function validatePrediction(n,length,others){
 if(!Number.isInteger(n.at)||!Number.isInteger(n.end)||n.at<0||n.end<=n.at||n.end>length)
  throw Error('Prediction strength needs a positive whole duration within the '+length+' executed steps.')
 if(!Number.isFinite(n.multiplier)||Math.abs(n.multiplier)>10)throw Error('Enter a prediction multiplier from −10 to 10.')
 if(others.some(o=>o.type==='prediction'&&o.at<n.end&&n.at<o.end))throw Error('Prediction strength windows cannot overlap.')
}
function experimentalWindows(counts,enabled){
 return stages.map((st,si)=>{
  const windows={cfgmix:[],prediction:[]}
  if(enabled)for(const [type,validate] of [['cfgmix',validateMix],['prediction',validatePrediction]]){
   const list=st.nodes.filter(n=>n.type===type).sort((a,b)=>a.at-b.at)
   list.forEach((n,i)=>validate(n,counts[si],i?[list[i-1]]:[]))
   windows[type]=list
  }
  return windows
 })
}
function activeWindow(windows,local){return windows.find(n=>n.at<local&&local<=n.end)}
async function buildWorkflow(forceHires=false){
 const ops=[],base=takeSnapshot(),ctx={config:copyState(config),overrides:{...overrides},cfg:liveCfg}
 const counts=executedCounts()
 if(plan.some(e=>e.invalidSigma))throw Error('Set sigma needs a positive value and a valid step count.')
 const windows=experimentalWindows(counts,uiSettings.experimentalNodes)
 const oversized=counts.findIndex(n=>n>MAX_PASS_STEPS)
 if(oversized>=0)throw Error('Pass '+(oversized+1)+' exceeds 2500 sampling steps. Reduce steps or sigma resets.')
 delete base.config.editDraft
 base.workspace=workspaceKey
 base.protect=protectedRecords()
 base.segmented=!!uiSettings.segmented
 const recipes=stages.map((_,si)=>exportRecipe(si,counts[0]));base.recipe=recipes[0];
 let position=config._live?.position??0,hasParent=!!config._live
 const resumed=paused&&plan[cursor]?.type==='hires'?cursor:-1
 for(let i=cursor;i<plan.length;){
  const e=plan[i],st=stages[e.stage],c=ctx.config
  if(e.type==='hires'&&!forceHires&&uiSettings.pauseBeforeHires&&i!==resumed){
   if(ops.length)ops.at(-1).pause='beforeHires'
   break
  }
  if(e.type!=='step'){
   const effects=await planEffects(e,ctx,i===cursor?config._live?.sigma:null)
   const preview=previewBeforeEnabled(e)||effects.preview||['checkpoint','preview','render'].includes(e.type)
   const pause=e.type==='pause'||!!effects.pause
   const checkpoint=e.type==='checkpoint'?{nodeId:e.node.id,stage:e.stage,global:e.global,local:e.local}:undefined
   ops.push({type:'event',effects,preview,pause,pin:['checkpoint','render','hires'].includes(e.type),hires:e.type==='hires',render:e.type==='render',checkpoint})
   applyEffects(e,ctx,effects)
   if(e.type==='hires'){position=0;hasParent=false}
   i++
   if(pause)break
   continue
  }
  const reset=c._reset,points=[reset?.target??position],start=i
  const alternating=/\[[^\]]*\|/.test(masterText(e.stage?'hrpositive':'positive')+masterText(e.stage?'hrnegative':'negative'))
  const {cfgmix,prediction}=windows[e.stage],mix=activeWindow(cfgmix,e.local),strength=activeWindow(prediction,e.local)
  while(i<plan.length&&plan[i].type==='step'&&plan[i].stage===e.stage&&activeWindow(cfgmix,plan[i].local)===mix&&activeWindow(prediction,plan[i].local)===strength&&points.length<=300&&(!alternating||i===start))points.push(plan[i++].p)
  const route={points,total:counts[e.stage],autoSeed:reset?.autoSeed,reseed:reset?reset.beforeSeed:c._reseed,afterSeed:reset?c._reseed:undefined,strength:st.strength,reset:!!reset,mode:reset?.mode,seed:reset?.seed??Number(st.seed??c.seed),resize:c.img2imgResize}
  if(mix)route.cfgMix={a:mix.a,b:mix.b}
  if(strength)route.predictionStrength=strength.multiplier
  if(e.sigmaAnchor)route.sigmaAnchor=e.sigmaAnchor
  for(let j=i;j<plan.length&&plan[j].stage===e.stage&&plan[j].type!=='step';j++){
   const next=plan[j]
   if(next.type==='noise'&&!next.direct&&next.target<next.p){
    route.nextReset={target:next.target,mode:next.node.mode}
    break
   }
  }
  if(!hasParent&&(e.stage||st.img2img)){
   if(!e.stage){
    if(c.img2imgImage?.savedKey)route.imageKey=c.img2imgImage.savedKey
    else route.image=await imageBytes(c.img2imgImage?.data)
   }
   route.upscaler=e.stage?(st.upscaler||'Latent'):(c.img2imgLegacy?'Latent':'')
  }
  if(st.control?.enabled){
   if(!st.control.key)throw Error('Attach the original ControlNet reference for '+st.label+' in Panels. Native image metadata contains settings, not the reference image.')
   route.control=copyState(st.control)
  }
  {
   const ranges=passLuminanceTags(e.stage).filter(t=>t.range)
   if(ranges.some(t=>!Number.isInteger(t.at)||!Number.isInteger(t.end)||t.at<0||t.at>=t.end||t.end>counts[e.stage]))throw Error('Luminance range must fit its executed pass.')
   if(ranges.length)route.lumRanges=ranges.map(t=>t.text.replace(/^<(?:hr\d*)?lumrange:/i,'<lumrange:'))
  }
  if(!e.stage&&!hasParent&&!st.img2img){
   const tag=lumexTag(masterText('positive'))
   if(tag)route.lumex=tag
  }
  const scripts=c.panelScripts?.[panelModeKey()]
  if(scripts&&Object.keys(scripts).length)route.panels={img2img:!!stages[0].img2img,scripts:copyState(scripts)}
  // Explicit pass and scheduled noise seeds stay fixed when the PC rolls another seed.
  const useBaseSeed=st.seed==null
  const seedMask=reset?.fromBase?(route.seed^(Number(c.seed)||123))>>>0:undefined
  ops.push({type:'segment',useBaseSeed,seedMask,noiseSource:reset?.noiseSource,config:settingsAt(e,ctx),route,recipe:recipes[e.stage],hires:!hasParent&&!!e.stage,local:e.local-1,global:e.global-1})
  hasParent=true;position=points.at(-1);delete c._reset;delete c._reseed
 }
 return {base,ops}
}
function applyRecord(rec,count){
 if(!detachedReplay&&prefs.performance&&Number.isFinite(rec.processing_ms)&&!timings.some(t=>t.id===rec.id)){
  timings.unshift({id:rec.id,text:rec.width+'×'+rec.height+' · '+rec.processing_ms+' ms processing'})
  timings.length=Math.min(20,timings.length)
  $('#performanceLog').textContent=timings.map(t=>t.text).join('\n')
 }
 const e=plan[cursor],st=stages[e.stage]
 cursor+=count;activeStep=e.global-1+count;activeStage=e.stage
 if(rec.img_input&&config.img2imgImage){config.img2imgImage.savedKey=rec.img_input.key;if(rec.img_input_portable)config.img2imgPortable=rec.img_input_portable}
 config._live={id:rec.id,sigma:rec.sigma,position:rec.position,width:rec.width,height:rec.height,digest:rec.digest,format:imageFormat(rec.format)}
 // A selected checkpoint is not the moving generation head. Once sampling
 // advances to another latent, no longer mark that old checkpoint as current.
 const tab=workspaceTabs.find(t=>t.id===branchID)
 if(tab?.checkpointId&&!tabCheckpoints().some(cp=>cp.id===tab.checkpointId&&cp.state.config._live?.id===rec.id))tab.checkpointId=null
 config.model=rec.model;delete config._reseed;delete config._reset
 st.grid=rec.grid;st.gridKey=gridKey(st);latentKey=rec.id
 if(rec.sigma===0){
  if(!detachedReplay){if(lastDigest)$('#compareLive').textContent=lastDigest===rec.digest?'Last two passes match':'Last two passes differ';lastDigest=rec.digest;$('#digestLive').textContent=rec.digest}
  // Save the completed pass even if execution pauses before the hires event.
  const nextSampling=plan.slice(cursor).find(event=>event.type==='step'||event.type==='hires')
  if(nextSampling?.type==='hires')captureRemote(true)
 }
}
function captureRemote(render=false,decoded=false){
 const rec=config._live
 if(!rec)return
 const id=rec.id,fmt=imageFormat(decoded?rec.decoded_format:rec.format)
 previewSpec={step:activeStep,sigma:rec.sigma,width:rec.width,height:rec.height,seed:config.seed,latentKey,lastNoiseSeed,record:id,render,decoded,format:fmt,metadata:currentMetadata(activeStage),folder:stages[0].img2img?'img2img':'txt2img',branch:branchName}
 delete config.waitForPreview
 // Each new seed has its own gallery. Never clear a different seed's history.
 if(render){
  const item=addGalleryCheckpoint(imagePath(id,decoded,fmt),previewSpec)
  if(item)remoteAnchor=item.id
  addToBrowser(id,previewSpec.folder,decoded)
 }else{
  // Show progress without changing the step-zero recipe or creating a viewer entry.
  const slot=startingSlot({branchID,config})
  if(slot&&slot.thumbnail?.record!==id){
   slot.thumbnail={record:id,step:activeStep,format:fmt}
   storeGallery()
  }
 }
}
function applyRemoteEvent(entry){
 const e=plan[cursor],effects=entry.event
 const saved=entry.checkpoint
 if(saved&&(e?.type!=='checkpoint'||e.node.id!==saved.nodeId||e.stage!==saved.stage||e.global!==saved.global||e.local!==saved.local||(config._live?.id??null)!==saved.recordId)){
  throw Error('Checkpoint replay does not match the saved Forge latent. Reconnect before continuing.')
 }
 if(e.type==='hires'&&config._live?.sigma===0)captureRemote(true)
 else if(previewBeforeEnabled(e)||effects.preview)captureRemote()
 cursor++;activeStep=e.global;activeStage=e.stage
 if(e.node)doneEvents.add(e.node.id)
 if(e.type==='noise'&&(e.target<e.p||e.direct))applyInjection(e)
 if(e.type==='hires'){config._baseImage=config._live?.id;delete config._live}
 const ctx={config,overrides,cfg:liveCfg}
 applyEffects(e,ctx,effects);overrides=ctx.overrides;liveCfg=ctx.cfg
 if(e.type==='preview'||e.type==='checkpoint')captureRemote()
 if(e.type==='checkpoint'&&config._live){
  const id=saved?remoteId+'-node-'+saved.nodeId:remoteId+'-'+cursor
  const oldId=remoteId+'-'+cursor
  if(!checkpoints.some(cp=>cp.id===id||cp.id===oldId&&cp.state.config._live?.id===config._live.id)){
   const cp={id,ownerTabId:branchID,name:e.node.name||'Checkpoint '+activeStep,nodeId:e.node.id,created:Date.now(),state:takeSnapshot()}
   checkpoints.unshift(cp);const item=galleryFromCheckpoint(cp,{select:!detachedReplay});if(item)remoteAnchor=item.id;if(!detachedReplay){persistSaves();renderGallery()}
  }
 }
 if(e.type==='render'&&config._live){
  if(entry.decoded)config._live.decoded_format=entry.decoded
  captureRemote(true,!!entry.decoded)
 }
}
function endRemote(acknowledge=true){
 const completedId=acknowledge?remoteId:null
 ++watchVersion;clearTimeout(watchTimer);rememberRun(null)
 reportedCfg=null;remoteId=null;remoteReady=false;remoteSubmitting=false;remoteOffset=0;remoteAnchor=null;remoteStatus='running'
 liveLock=running=pauseRequested=false;paused=cursor<plan.length&&(cursor>0||!!config._live)
 draw();saveRunLinks()
 if(completedId)acknowledgeRun(completedId)
 persistSaves()
 if(backgroundRuns.size)scheduleRemotePoll()
}
async function syncRemote(){
 if(remoteSubmitting||document.visibilityState==='hidden')return
 clearTimeout(watchTimer)
 const token=++watchVersion
 if(backgroundRuns.size){await pollBackground(token);if(token!==watchVersion)return;if(!remoteId){if(backgroundRuns.size)watchTimer=setTimeout(syncRemote,350);return}}
 let result
 try{
  result=await workflowRequest({action:'sync',workspace:workspaceKey,id:remoteId,since:remoteOffset,restore:!remoteReady,fresh:firstSync&&!savedTabId})
 }catch(e){
  if(token!==watchVersion)return
  if(remoteId||firstSync){
   watchTimer=setTimeout(syncRemote,1800)
   failLive(Error('Reconnecting to Timeline…'))
  }
  return
 }
 if(token!==watchVersion)return
 const fresh=firstSync&&!savedTabId
 firstSync=false
 if(result.status==='missing'){
  if($('#liveMessage').textContent==='Reconnecting to Timeline… ×')$('#liveMessage').hidden=true
  if(remoteId){
   activeStep=plan[cursor-1]?.global||0;endRemote(false)
   failLive(Error('The PC has no matching run. Check Forge memory before restarting.'))
   watchTimer=setTimeout(syncRemote,500)
  }
  return
 }
 if(!remoteId&&!['queued','running'].includes(result.status)&&!fresh)return
 if(!remoteReady){
  const b=result.base
  if(!b)return
  remoteId=result.id;rememberRun(remoteId)
  registerSeed(seedKey(b.config.seed))
  liveLock=false;loadTabState({id:b.branchID,name:b.branchName,state:b})
  liveLock=running=true;paused=false;remoteReady=true
  renderTimeline();renderPackages();configUI();renderSaves()
 }
 if($('#liveMessage').textContent!=='Queue full ×')$('#liveMessage').hidden=true
 const before=previewSpec
 try{
  registerSeed(seedKey(config.seed))
  replayEntries(result.log);remoteOffset+=result.log.length
  const statusChanged=remoteStatus!==result.status
  remoteStatus=result.status
  activeStep=result.step;reportedCfg=result.cfg;pauseRequested=result.stop
  if(!['queued','running'].includes(result.status)){
   if(config._live&&!(previewSpec?.decoded&&previewSpec.record===config._live.id))captureRemote(cursor>=plan.length)
   if(many?.current===remoteId)many.status=result.status
   endRemote()
   if(result.error)failLive(Error(result.error))
  }else{
   if(result.log.length){renderTimeline();renderSaves();persistSaves()}
   refreshProgress();uiState({save:false,stepWait:result.stepWait})
   if(statusChanged||result.log.length){saveRunLinks();renderGallery()}
   watchTimer=setTimeout(syncRemote,350)
  }
  if(previewSpec&&(before!==previewSpec||!running))await repaint(previewSpec.render,previewSpec)
 }catch(e){
  if(remoteId){remoteReady=false;remoteOffset=0;watchTimer=setTimeout(syncRemote,2000)}
  failLive(e)
 }
}
function queueFull(){
 failLive(Error('Queue full'))
}
function renderManyButton(){
 const button=$('#newBtn')
 button.disabled=remoteSubmitting||(!many&&(decodingNow||(liveLock&&(!remoteId||!remoteReady))))
 button.textContent=many?many.index+'/'+many.total+'\nStop':'New'
 button.style.whiteSpace='pre-line'
 button.style.fontSize=many&&many.total>=1000?'11px':''
 button.title=many?'Stop Generate many':'New generation · hold for Generate many'
}
function manyDialog(){
 if(many||remoteSubmitting)return
 dialog('<div class="sectionhead"><h2>Generate many</h2></div><label>Images<input id="manyCount" type="number" inputmode="numeric" min="1" max="10000" step="1" required value="10"></label><div class="actions"><button class="primary" id="save">Generate many</button></div>',{confirmation:true})
 const field=$('#manyCount')
 $('#save').onclick=()=>{
  if(!field.reportValidity()||many)return
  $('#dialog').close()
  startNew(field.valueAsNumber)
 }
 field.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();$('#save').click()}}
 field.focus();field.select()
}
function scheduleMany(delay=500){
 clearTimeout(manyTimer)
 manyTimer=setTimeout(pollMany,delay)
}
async function stopMany(){
 if(!many)return
 try{
  const result=await workflowRequest({action:'stopMany',workspace:workspaceKey,id:many.id})
  ++manyVersion;many=result.batch;manyCatchingUp=!!result.runs?.length
  uiState();scheduleMany(0);scheduleRemotePoll()
 }catch(e){failLive(e)}
}
const seenMany=new Set()
let manyRetryDelay=500
async function pollMany(){
 if(document.visibilityState==='hidden')return
 if(manyPolling||remoteSubmitting){scheduleMany();return}
 manyPolling=true
 const version=manyVersion
 let pending=false,retry=false
 try{
  const state=await workflowRequest({action:'many',workspace:workspaceKey})
  if(version!==manyVersion)return
  if(!Array.isArray(state.runs)||remoteSubmitting){pending=remoteSubmitting;return}
  const wasResumable=canResumeMany()
  many=state.batch
  if(wasResumable!==canResumeMany())uiState()
  else renderManyButton()
  // Reconcile one automatic run at a time, including results produced offline.
  const next=state.runs.find(r=>!seenMany.has(r.id)&&r.id!==remoteId&&!backgroundRuns.has(r.id))
  manyCatchingUp=!!next
  if(!next)return
  pending=true
  if(remoteId===next.batch||backgroundRuns.has(next.batch)||decodingNow)return
  if([remoteId,...backgroundRuns.keys()].some(id=>state.runs.some(r=>r.id===id)))return
  const result=await workflowRequest({action:'sync',workspace:workspaceKey,id:next.id,restore:true,since:0})
  if(version!==manyVersion||!result.base||remoteSubmitting||decodingNow||remoteId===next.id||backgroundRuns.has(next.id))return
  const base=result.base,key=seedKey(base.config.seed)
  if(seedCapacityFull(key))return
  // A browser may have persisted this run but lost its acknowledgement.
  // Replay from the immutable base without duplicating the tab or its slot.
  const existing=workspaceTabs.find(t=>t.id===base.branchID)
  const focus=!liveLock&&!remoteId&&(existing?branchID===existing.id:branchID===manyFollow||branchID===next.previous||branchID===next.origin)
  if(focus)syncActiveTab()
  registerSeed(key)
  const tab={id:base.branchID,name:base.branchName,state:base}
  if(!existing)workspaceTabs.push(tab)
  let slot=startingSlot(base)||gallery.find(g=>g.branchTab===tab.id&&g.state?.config?.generationId===base.config.generationId)
  if(!slot){
   slot={id:uid(),pending:true,branchTab:tab.id,branch:tab.name,created:Date.now(),spec:{step:0,seed:key},state:copyState(base)}
   gallery.unshift(slot);gallery=gallery.slice(0,96);storeGallery()
  }
  backgroundRuns.set(next.id,{...next,anchor:slot.id,offset:0,ready:true,state:base})
  if(focus){
   manyFollow=tab.id;gallerySelected=slot.id
   loadTabState(tab)
  }
  persistSaves();saveRunLinks();renderGallery();scheduleRemotePoll()
 }catch(e){
  retry=true
  pending=!e.rejected
  if(e.rejected&&many)failLive(e)
 }finally{
  manyPolling=false
  // A disconnected companion also fails the initial batch discovery.
  // Back off even when the browser has no active batch yet.
  manyRetryDelay=retry?Math.min(30000,manyRetryDelay*2):500
  if(many||pending)scheduleMany(!pending&&many?.status==='paused'?Math.max(5000,manyRetryDelay):manyRetryDelay)
 }
}
async function startNew(count=0){
 if(many){if(!count)return stopMany();return}
 if(decodingNow||remoteSubmitting||(liveLock&&(!remoteId||!remoteReady)))return
 if(stages[0].img2img&&!config.img2imgImage)return failLive(Error('Choose an img2img source image first.'))
 const sourceBranch=liveLock&&remoteId?branchID:null
 let nextSeed
 if(sourceBranch||count){
  // A seed identifies a tab. Leave even a locked source intact on its own tab.
  const used=new Set([...seedOrder,seedKey(config.seed),...workspaceTabs.map(tabSeed)])
  do{nextSeed=newGenerationSeed({})}while(used.has(nextSeed))
 }else nextSeed=newGenerationSeed(config)
 if(seedCapacityFull(seedKey(nextSeed)))return queueFull()
 commitPromptField()
 // Resolve prompt-defined Hiresfix settings for the new generation before
 // clearing the current checkpoint. A completed pass is editable in New.
 let freshStages=null
 if(!sourceBranch&&hiresTags(masterText('positive')).length){
  const currentStages=stages
  try{
   stages=copyState(stages)
   applyHiresTags(masterText('positive'),{initial:true})
   freshStages=stages
  }catch(e){return failLive(e)}
  finally{stages=currentStages}
 }
 if(sourceBranch){
  if(!leaveEditor())return
  branchID=uid();branchName='Original';gallerySelected=null
  config.seedLocked=false
 }else{
  gallery=gallery.filter(g=>!g.pending||g.branchTab!==branchID)
  const different=seedKey(nextSeed)!==seedKey(config.seed)
  if(different&&(config._live||config._baseImage)){
   syncActiveTab();branchID=uid();branchName='Original';gallerySelected=null
  }else archiveCurrent()
 }
 resetRun({keepDisplay:true})
 if(freshStages){stages=freshStages;syncTagNodes()}
 config.generationId=uid()+uid()
 if(backgroundRuns.size)config.parallelGallery=true
 if(count)config.seedLocked=false
 config.seed=nextSeed
 config.waitForPreview=true
 draw();addStartingSlot();persistSaves()
 return run(false,sourceBranch,count)
}
async function hiresNow(){
 if(!canHiresNow())return
 // Resume a queued hires pass instead of adding a duplicate. Otherwise use
 // the latest completed image as the source of a fresh independent pass.
 if(!plan.slice(cursor).some(e=>e.type==='hires')){
  if(stages.length===1)setHiresEnabled(true)
  else{
   if(stages.length>32)return failLive(Error('Maximum 32 Hiresfix passes per recipe.'))
   const draft=repeatedHiresDraft(),hs=stage('Hiresfix '+stages.length,draft.steps,draft.cfg,draft.strength,draft.scale)
   hs.upscaler=draft.upscaler
   for(const key of ['seed','sampler','scheduler'])if(draft[key]!=null)hs[key]=draft[key]
   stages.push(hs);delete config.nextHires
   recompileFuture();scheduleWorkspaceSave()
  }
 }
 if(cursor>=plan.length)return
 paused=true
 return run(true)
}
async function run(forceHires=false,sourceBranch=null,count=0){
 if(running)return pauseLive()
 if(liveLock)return
 ++galleryRestoreRevision
 commitPromptField()
 if(expiredSelection())return failLive(Error('This image is viewable only. Start a new generation or reset to replay.'))
 ++watchVersion;clearTimeout(watchTimer)
 $('#liveMessage').hidden=true
 // The final event may be a scheduled pause. Complete that batch member
 // with an empty continuation so the PC can move to the next seed.
 if(cursor>=plan.length&&!canResumeMany())return
 syncHiresTags();
  config.generationId??=uid()+uid()
 if(stages[0].img2img&&!config.img2imgImage&&!config._live&&activeStage===0)return failLive(Error('Choose an img2img source image first.'))
 if(String(config.seed).trim()==='-1'||!String(config.seed).trim())config.seed=String(crypto.getRandomValues(new Uint32Array(1))[0])
 const wasDraft=config.editDraft
 const rolledSeeds=rollPendingSeeds()
 compile()
 let slot=startingSlot({branchID,config})
 if(slot){
  gallerySelected=slot.id
  if(!config._live&&!cursor){slot.state=takeSnapshot();slot.spec.seed=config.seed;storeGallery()}
 }
 liveLock=running=remoteSubmitting=true;pauseRequested=false
 renderTimeline();renderPackages();configUI();uiState();renderSaves()
 try{
  for(const key of ['positive','hrpositive']){
   const remaining=removeExtensionTags(maskPromptComments(masterText(key)))
   if(/<(?:hr\d*)?seed:/i.test(remaining))throw Error('Use <seed:123:0.5> or <hrseed:123:10> with −1 or a seed from 0 to 4294967295.')
  }
  const payload=await buildWorkflow(forceHires===true)
  const key=seedKey(config.seed)
  if(key===null)throw Error('Choose a valid starting seed.')
  if(seedCapacityFull(key))throw Error(seedCapacityMessage)
  if(!gallery.some(g=>g.id===gallerySelected&&itemSeed(g)===key))gallerySelected=null
  remoteId=uid()+uid()+uid();remoteOffset=0;remoteReady=true;paused=false;remoteAnchor=gallerySelected;remoteStatus=backgroundRuns.size?'queued':'running'
  delete config.editDraft
  if(wasDraft&&!slot){slot=addStartingSlot();remoteAnchor=slot.id}
  if(slot)delete slot.state.config.editDraft
  rememberRun(remoteId);saveRunLinks();persistSaves()
  if(count){
   if(rolledSeeds.length)payload.base.rolledSeeds=rolledSeeds
   ++manyVersion;payload.many=count;payload.avoidSeeds=seedOrder.slice()
   many={id:remoteId,current:remoteId,generation:config.generationId,index:1,total:count}
   manyFollow=branchID
  }else if(canResumeMany()){
   ++manyVersion;payload.resumeMany=many.id;manyFollow=branchID
  }
  const submitted=await workflowRequest({action:'start',id:remoteId,enqueue:backgroundRuns.size>0,...payload});remoteStatus=submitted.status||remoteStatus
  if(payload.resumeMany){many.current=remoteId;many.status=remoteStatus}
  registerSeed(key);persistSaves();renderGallery()
 }catch(e){
  if(!remoteId||e.rejected){
   if(count)many=null
   duplicateAfterSubmit=null
   if(slot&&!cursor&&!config._live){gallery=gallery.filter(g=>g!==slot);gallerySelected=null;storeGallery()}
   // A rejected start never acquired a PC job. Return to the source without
   // acknowledging an unaccepted ID or keeping an orphaned workspace.
   rememberRun(null);remoteId=null
   if(wasDraft)config.editDraft=true
   endRemote()
   if(sourceBranch&&backgroundRuns.size){
    const rejectedBranch=branchID
    chooseTab(sourceBranch)
    if(branchID===sourceBranch){
     workspaceTabs=workspaceTabs.filter(t=>t.id!==rejectedBranch)
     persistSaves()
    }
   }
   renderGallery()
   if(e.rejected&&!backgroundRuns.size&&!remoteId)watchTimer=setTimeout(syncRemote,250)
   if(/queue is full/i.test(e.message))return queueFull()
   failLive(e);return
  }
  // Lost acknowledgement: query this exact ID. Never resubmit generation.
 }
 remoteSubmitting=false;renderPackages();configUI();renderTimeline();uiState()
 if(many)scheduleMany(0)
 if(pauseRequested)await pauseLive()
 if(duplicateAfterSubmit){
  const id=duplicateAfterSubmit;duplicateAfterSubmit=null
  if(duplicateGalleryImage(id))return
 }
 await syncRemote()
}
function reconnectTimeline(){
 if(!remoteId&&!remoteSubmitting&&!backgroundRuns.size){
  try{remoteId=localStorage.getItem(RUN_KEY)}catch{}
 }
 if(document.visibilityState!=='hidden'&&!remoteSubmitting&&!decodingNow)syncRemote().catch(failLive)
}
function gridKey(st){return [passScheduler(st),passSampler(st),st.steps].join('/')}
// The step number identifies a boundary after sampling, not an executable
// node slot. Keep completed nodes at that boundary in their historical order;
// new/remaining nodes must follow them, even if their default type sorts first.
function preserveBoundaryHistory(previous,oldCursor){
 if(!oldCursor)return
 const history=previous.slice(0,oldCursor),last=history.at(-1)
 if(!last)return
 const historical=new Map(history.filter(e=>e.node).map((e,i)=>[e.node.id,i]))
 const oldBoundary=new Set(previous.filter(e=>e.node&&e.stage===last.stage&&e.global===last.global).map(e=>e.node.id))
 const fresh=plan.filter(e=>e.node&&e.stage===last.stage&&e.global===last.global&&!oldBoundary.has(e.node.id)).map(e=>e.node.id)
 if(fresh.length)config.boundaryNewNodes=[...new Set([...(config.boundaryNewNodes||[]),...fresh])]
 let changed=false
 for(const group of eventBatches(plan)){
  const events=group.indices.map(i=>plan[i])
  if(events[0].stage!==last.stage||events[0].global!==last.global)continue
  const completed=events.filter(e=>historical.has(e.node.id)).sort((a,b)=>historical.get(a.node.id)-historical.get(b.node.id))
  if(!completed.length)continue
  const order=[...completed,...events.filter(e=>!historical.has(e.node.id))].map(e=>e.node.id)
  if(order.every((id,i)=>id===events[i].node.id))continue
  config.eventOrder={...(config.eventOrder||{}),[group.key]:order}
  changed=true
 }
 if(changed)compile()
}
function recompileFuture(newPromptId=null,syncTags=true,keepBlankDraft=false){
 ++galleryRestoreRevision
 if(syncTags)syncHiresTags()
 const completed=!!config._live&&config._live.sigma===0&&cursor>=plan.length
 const previous=plan,oldCursor=cursor,prev=previous[oldCursor-1]
 const find=(old)=>old?plan.findIndex(e=>old.node?e.node?.id===old.node.id:(old.type==='hires'||old.type==='img2img')?e.id===old.id:old.type==='step'&&e.type==='step'&&e.global===old.global):-1
 compile()
 preserveBoundaryHistory(previous,oldCursor)
 // Anchor to completed history, not to an index shifted by insertion.
 if(prev){
  let i=find(prev)
  for(let j=oldCursor-2;i<0&&j>=0;j--)i=find(previous[j])
  cursor=i>=0?i+1:0
 }
 if(completed){
  // A terminal reset can introduce sampling before the old render.
  cursor=plan.findIndex(e=>e.type==='step'&&e.global===activeStep)+1
  while(cursor<plan.length&&plan[cursor].node&&doneEvents.has(plan[cursor].node.id))cursor++
  paused=cursor<plan.length
 }
 renderTimeline();renderPackages(keepBlankDraft);configUI();uiState();
}
function dialog(html,{confirmation=false}={}){
 let body=$('#dialogBody');body.innerHTML=html;
 let header=body.querySelector('.sectionhead'),actions=body.querySelector('.actions'),cancel=body.querySelector('#cancel');
 if(!actions){actions=document.createElement('div');actions.className='actions'}
 if(!cancel){cancel=document.createElement('button');cancel.id='cancel';cancel.textContent=confirmation?'Cancel':'Close'}
 if(cancel.parentElement!==actions)actions.insertBefore(cancel,actions.querySelector('#save')||actions.lastElementChild);
 cancel.onclick=()=>$('#dialog').close();
 const remove=actions.querySelector('#remove');if(remove)actions.prepend(remove);
 let content=document.createElement('div');content.className='popout-content';
 for(let node of [...body.childNodes])if(node!==header&&node!==actions)content.append(node);
 body.replaceChildren(...(header?[header]:[]),content,actions);
 let title=header?.querySelector('h2');if(title){title.id='popoutTitle';$('#dialog').setAttribute('aria-labelledby',title.id)}
 $('#modalLayer').classList.toggle('confirm-lightbox',confirmation);
 $('#dialog').showModal();
}
function luminanceEditor(n,position,pass){
 const p=n?.tag?luminanceTags(n.tag)[0]?.parts||{}:{},legacy=n?.tag&&!n.range&&p.mode!=='tonal'
 const numeric=n?.tag?.match(/^<lumex:([-+.\d]+)(?::|>)/i)?.[1]
 const [grid,amount,contrast,interp]=(p.splotch||'8,0.25,2,bilinear').split(',')
 const length=plan.filter(e=>e.type==='step'&&e.stage===pass).length||stages[pass].steps, canInitial=pass===0&&!stages[pass].img2img
 const fields=[['nLum','Lum',p.lum??numeric??.3,-1,1,.01],['nLumStrength','Lum strength',p.strength??1,0,3,.05],['nLumGrid','Splotch scale',grid,2,128,1],['nLumAmount','Reference range',amount,0,5,.05],['nLumContrast','Pattern hardness',contrast,.05,20,.05],['nLumDenoise','Tonal attenuation',p.denoise??.85,0,1,.01],['nLumLegacy','Legacy normalized influence',p.splotch_strength??(1-Number(p.denoise??.85))*.3,0,1,.005],['nLumGain','Range gain',p.gain??.6,0,1,.05]]
 const field=id=>nativeSlider(...fields.find(f=>f[0]===id))
 $('#extra').innerHTML='<label>Application<select id="nLumApplication"><option value="initial" '+(!canInitial?'disabled':'')+'>Initial noise (Lumex)</option><option value="range">Executed step range</option></select></label><div class="fields" id="nLumRange"><label>End step (exclusive)<input id="nLumEnd" type="number" min="1" max="'+length+'" value="'+(n?.range?n.end:Math.max(position+1,Math.round(length*.75)))+'"></label><label>Lighting shape<select id="nLumShape">'+panelOptions(['flat','left','right','top','bottom','spotlight','silhouette'],p.shape||'flat')+'</select></label></div>'+field('nLumGain')+'<label id="nLumModeLabel">Injection mode<select id="nLumMode"><option>tonal</option><option>legacy</option></select></label>'+field('nLum')+field('nLumStrength')+'<label class="native-check"><input type="checkbox" id="nLumPattern" '+(p.splotch?'checked':'')+'>Add splotches</label><div id="nLumPatternFields">'+field('nLumGrid')+field('nLumAmount')+field('nLumContrast')+'<label>Interpolation<select id="nLumInterp">'+panelOptions(['nearest','bilinear','bicubic'],interp)+'</select></label>'+field('nLumDenoise')+field('nLumLegacy')+'</div><p id="nLumHelp" class="info"></p>'
 $('#nLumApplication').value=!canInitial||n?.range||position>0?'range':'initial';$('#nLumMode').value=legacy?'legacy':'tonal'
 function update(){
  const range=$('#nLumApplication').value==='range'
  $('#nLumRange').hidden=!range;$('#nLumGain').parentNode.hidden=!range;$('#nLumModeLabel').hidden=range;$('#nAt').disabled=!range
  if(!range)$('#nAt').value=0
  const tonal=range||$('#nLumMode').value==='tonal'
  $('#nLumPatternFields').hidden=!$('#nLumPattern').checked;$('#nLumDenoise').parentNode.hidden=!tonal;$('#nLumLegacy').parentNode.hidden=tonal
  $('#nLumHelp').textContent=range?'Steers the denoised prediction after CFG, with smooth fade-in/out. Executed steps within this pass; no extra Forge jobs.':'Modifies only the starting txt2img noise. Uses the original Lumex tag.'
 }
 for(const [id] of fields)bindNativeSlider($('#extra'),id,()=>{},true)
 for(const id of ['nLumApplication','nLumMode','nLumPattern'])$('#'+id).onchange=update
 update()
}
function luminanceTagFromEditor(position,length,pass){
 const range=$('#nLumApplication').value==='range',mode=range?'tonal':$('#nLumMode').value
 const val=id=>{const field=$('#'+id+'Num');if(!field.value.trim()||!field.checkValidity()||!Number.isFinite(Number(field.value)))throw Error('Invalid luminance value');return Number(field.value)}
 let parts=['mode='+mode,'lum='+val('nLum'),'strength='+val('nLumStrength')]
 if($('#nLumPattern').checked){const grid=val('nLumGrid');if(!Number.isInteger(grid))throw Error('Splotch scale must be an integer');parts.push('splotch='+[grid,val('nLumAmount'),val('nLumContrast'),$('#nLumInterp').value].join(','),mode==='legacy'?'splotch_strength='+val('nLumLegacy'):'denoise='+val('nLumDenoise'))}
 if(range){const end=Number($('#nLumEnd').value);if(!Number.isInteger(end)||position>=end||end>length)throw Error('End must follow start and fit the executed pass');return '<'+passPrefix(pass)+'lumrange:'+['from='+position,'to='+end,'gain='+val('nLumGain'),'shape='+$('#nLumShape').value,...parts].join(':')+'>'}
 return '<lumex:'+parts.join(':')+'>'
}
function nodeDialog(old,si=activeStage,at,anchor=null){if(running)return;const defaultPosition=!old&&at==null&&!anchor;if(defaultPosition){const current=stateAt();anchor={executed:current.local,scheduler:Math.round(current.p||0)};at=anchor.scheduler}let n=old?{...old}:{id:uid(),type:'pause',clock:anchor&&!defaultPosition?'executed':'scheduler',at:at??Math.max(0,Math.round(stateAt().p||0)),target:'0.2',recovery:'auto',mode:'matched',added:6,setting:'cfg',value:3};dialog('<div class="sectionhead"><h2>'+(old?'Edit node':'Add node')+'</h2><button id="cancel" class="ghost">Close</button></div><div class="fields"><label>Pass<select id="nPass">'+stages.map((s,i)=>'<option value="'+i+'" '+(i===si?'selected':'')+'>'+esc(s.label)+'</option>')+'</select></label><label>Type<select id="nType">'+['preview','pause','change',...['cfgmix','prediction'].filter(t=>uiSettings.experimentalNodes||old?.type===t),'noise','luminance','checkpoint','render',...(!old?['control-add','control-remove']:[]),...plugins.keys()].map(t=>'<option value="'+t+'" '+(n.type===t?'selected':'')+'>'+esc(plugins.get(t)?.title||({'control-add':'Add ControlNet','control-remove':'Remove ControlNet',cfgmix:'CFG mix (experimental)',prediction:'Denoise prediction strength (experimental)',luminance:'Luminance / noise manipulation'}[t])||t)+'</option>')+'</select></label><label>Position basis<select id="nClock"><option value="scheduler">Scheduler position</option><option value="executed">Executed pass step</option></select></label><label>Position<input id="nAt" type="number" min="0" value="'+n.at+'"></label></div><div id="extra"></div><div id="nError" class="notice"></div><div class="actions">'+(old?'<button id="remove" class="danger">Delete</button>':'')+'<button id="save" class="primary">Save node</button></div>');$('#nClock').value=n.clock||'scheduler';
let priorClock=$('#nClock').value,nearestGrid=null;
function changeClock(next){let field=$('#nAt');if(anchor&&Number(field.value)===anchor[priorClock])field.value=anchor[next];$('#nClock').value=next;priorClock=next}
$('#nClock').onchange=()=>changeClock($('#nClock').value);
function extra(){nearestGrid=null;$('#nAt').oninput=null;let type=$('#nType').value;const plug=plugins.get(type);$('#nClock').disabled=experimentalNode(type)||type==='noise'||type==='luminance'||!!plug||type.startsWith('control-');
$('#nAt').disabled=false;
if(type==='prediction'){
 changeClock('executed')
 const prev=old?.type==='prediction'?old:null
 $('#extra').innerHTML=`<div class="fields"><label>Duration in steps<input id="predictionSteps" type="number" min="1" step="1" value="${prev?prev.end-prev.at:1}"></label><label>Prediction multiplier<input id="predictionMultiplier" type="number" min="-10" max="10" step="any" value="${Number(prev?.multiplier??1)}"></label></div><p class="info">1 = normal, 0 = current latent, −1 = reverse prediction. Sigma and sampler noise still advance.${uiSettings.experimentalNodes?'':' Disabled in Settings.'}</p>`
 return
}
if(type==='cfgmix'){
 changeClock('executed')
 const mix=old?.type==='cfgmix'?old:null,pass=Number($('#nPass').value)
 $('#extra').innerHTML=`<div class="fields">
 <label class="wide">Duration in steps<input id="mixSteps" type="number" min="1" step="1" value="${mix?mix.end-mix.at:1}"></label>
 <label>Reconstruction (a)<input id="mixA" type="number" min="-30" max="30" step="any" value="${Number(mix?.a??1)}"></label>
 <label>Guidance (b)<input id="mixB" type="number" min="-30" max="30" step="any" value="${Number(mix?.b??stages[pass].cfg)}"></label></div>
 <p class="info">Overrides CFG for this window. Use 1 and your CFG for standard guidance. Use −1 and negative CFG to reverse both terms. Large values can cause artifacts.${uiSettings.experimentalNodes?'':' Disabled in Settings.'}</p>`
 return
}
if(type==='luminance'){changeClock('executed');luminanceEditor(old?.type==='luminance'?old:null,Number($('#nAt').value),Number($('#nPass').value));return}
if(plug){
 changeClock('scheduler')
 $('#extra').innerHTML='<label class="label">'+esc(plug.field||plug.title)+'</label><div class="row"><input id="nodeValue" style="flex:1;min-width:0" type="number" inputmode="numeric" value="'+esc(old?.type===type?old.value:plug.defaultValue??0)+'">'+(type==='seed'?'<button id="randomNodeSeed">Randomize</button>'+rollButton('rollNodeSeed'):'')+'</div>'
 if(type==='seed')bindRoll('rollNodeSeed','nodeValue')
 if(type==='seed')$('#randomNodeSeed').onclick=()=>$('#nodeValue').value=crypto.getRandomValues(new Uint32Array(1))[0]
 return
}if(type==='noise')changeClock('scheduler');$('#extra').innerHTML=type==='noise'?'<div class="fields" style="margin-top:12px"><label class="wide">Target type<select id="nTargetType"><option value="schedule">Scheduler target</option><option value="nearest">Nearest scheduler step by σ</option><option value="sigma">Set sigma</option></select></label><label id="nSigmaField">Target σ<input id="nSigma" type="text" inputmode="decimal" placeholder="e.g. 2.5" value="'+esc(directSigma(n.target)?n.target.slice(6):'')+'"></label><label id="nScheduleField">Reset target<input id="nTarget" value="'+esc(directSigma(n.target)?'0.2':n.target??'0.2')+'"></label><label id="nModeField">Noise mode<select id="nMode"><option>matched</option><option>exact</option><option>shared</option></select></label><label id="nRecoveryField">Added steps<select id="nRecovery"><option value="auto">Original trajectory</option><option value="custom">Custom step count</option></select></label><label id="nAddedField">Custom step count<input type="number" min="1" max="300" id="nAdded" value="'+(n.added||6)+'"></label><label class="wide">Noise injection seed (blank = automatic)<div class="row"><input style="flex:1;min-width:0" id="nSeed" inputmode="numeric" placeholder="Automatic" value="'+esc(n.noiseSeed??'')+'"><button id="randomNoiseSeed" type="button">Randomize</button>'+rollButton('rollNoiseSeed')+'</div></label></div><p class="info" id="nNearest" aria-live="polite" hidden></p><p id="nSigmaHelp" class="info">The remaining steps run from this σ to zero. Lower values keep the current latent. Higher values add noise. At the end of a pass, choose how many steps to add.</p><p id="nScheduleHelp" class="info">Decimal target is a scheduler fraction. Integer is a position. abs0.8 is full-grid denoise strength (approximate here); 50% moves toward starting sigma.</p>':type==='checkpoint'?'<label class="label">Checkpoint name</label><input id="nCheckpointName" value="'+esc(n.name||'Checkpoint')+'"><p class="info">Automatically saves state when reached, without pausing.</p>':type==='change'?'<div class="fields" style="margin-top:12px"><label>Setting<select id="nSetting"><option value="cfg">CFG scale</option><option value="package">Prompt package</option></select></label><label id="changeValue">Value<input id="nValue" type="number" step=".1" value="'+esc(n.setting==='cfg'?n.value:3)+'"></label><label id="pkgSelect" class="wide hide">Package<select id="nPackage">'+packages.map(p=>'<option value="'+p.id+'">'+esc(p.name)+'</option>')+'</select></label></div>':'';if(type==='noise'){$('#nMode').value=n.mode||'matched';$('#nRecovery').value=n.recovery||'auto';$('#nTargetType').value=directSigma(n.target)?'sigma':'schedule'
 const picker=$('#nTargetType'),preview=$('#nNearest')
 function showNearest(){
  $('#nError').textContent=''
  const st=stages[Number($('#nPass').value)],key=gridKey(st)
  if(!nearestGrid||nearestGrid.key!==key||nearestGrid.stage!==st){
   const entry=nearestGrid={key,stage:st,grid:hasSigmaGrid(st)?st.grid:null}
   if(!entry.grid){
    apiLive({action:'schedulerGrid',steps:st.steps,sampler_name:passSampler(st),scheduler:passScheduler(st)})
     .then(({grid})=>{
      if(!Array.isArray(grid)||grid.length!==st.steps+1||!grid.every(Number.isFinite))throw Error()
      entry.grid=grid
     }).catch(()=>{entry.estimated=true}).finally(()=>{
      if(nearestGrid===entry&&picker.isConnected&&picker.value==='nearest')showNearest()
     })
   }
  }
  const entry=nearestGrid
  entry.step=null
  if(!entry.grid&&!entry.estimated){preview.textContent='Reading Forge schedule…';return}
  const raw=$('#nSigma').value.trim().replace(',','.')
  if(!validSigma(raw)&&!/^0+(?:\.0*)?$/.test(raw)){
   preview.textContent='Enter a nonnegative σ to save the closest scheduler step.'
   return
  }
  const pass={...st,grid:entry.grid,gridKey:key},step=nearestSigmaStep(pass,Number(raw))
  entry.step=step
  const delta=Number($('#nAt').value)-step
  const added=$('#nRecovery').value==='custom'?Number($('#nAdded').value):delta
  const effect=delta>0?'Adds '+added+' step'+(added===1?'':'s'):delta<0?'Jumps forward '+(-delta)+' in one step':'Same step · no change'
  preview.textContent=(entry.estimated?'Estimated · Forge grid unavailable. ':'')+'Step '+step+' · σ '+Number(sigma(pass,step).toPrecision(6))+' · '+effect+'. Saves step '+step+'.'
 }
 const toggle=()=>{
  const direct=picker.value==='sigma',nearest=picker.value==='nearest'
  $('#nScheduleField').hidden=$('#nScheduleHelp').hidden=direct||nearest
  $('#nModeField').hidden=$('#nRecoveryField').hidden=direct
  $('#nSigmaField').hidden=!direct&&!nearest
  $('#nSigmaHelp').hidden=!direct
  preview.hidden=!nearest
  $('#nAddedField').hidden=direct&&Number($('#nAt').value)!==stages[Number($('#nPass').value)]?.steps
  $('#nAdded').disabled=!direct&&$('#nRecovery').value==='auto'
  if(nearest)showNearest()
 }
 $('#nAt').oninput=$('#nAdded').oninput=$('#nSigma').oninput=toggle
 $('#nTargetType').onchange=$('#nRecovery').onchange=toggle;bindRoll('rollNoiseSeed','nSeed');$('#randomNoiseSeed').onclick=()=>{$('#nSeed').value=String(Math.floor(Math.random()*4294967296))};toggle()}if(type==='change'){let set=$('#nSetting');set.value=n.setting||'cfg';let toggle=()=>{let pkg=set.value==='package';$('#pkgSelect').classList.toggle('hide',!pkg);$('#changeValue').innerHTML=pkg?'State<select id="nValue"><option value="on">On</option><option value="off">Off</option></select>':'CFG scale<input id="nValue" type="number" step=".1" value="'+esc(n.setting==='cfg'?n.value:3)+'">';if(pkg){$('#nPackage').value=n.package||packages[0]?.id;$('#nValue').value=n.value==='off'?'off':'on'}};set.onchange=toggle;toggle()}}
$('#nPass').onchange=()=>{if($('#nType').value==='luminance')extra();else if($('#nType').value==='noise')$('#nTargetType').onchange()};$('#nType').onchange=()=>{if($('#nType').value.startsWith('control-')){$('#nClock').value='scheduler';if(anchor)$('#nAt').value=anchor.scheduler}extra()};extra();$('#save').onclick=()=>{let s=Number($('#nPass').value),st=stages[s],type=$('#nType').value,clock=$('#nClock').value,position=Number($('#nAt').value),err=$('#nError');let relative=anchor?.relative&&s===si&&position===anchor[clock]?anchor.relative:null;if(!Number.isInteger(position)||position<0||(clock==='scheduler'&&position>st.steps)){err.textContent='Enter a valid position in this pass.';return}if(paused||activeStep){let state=stateAt(),bound=clock==='executed'?state.local:state.p;if(s<activeStage||s===activeStage&&position<bound){err.textContent='Choose the current position or later. Restore an earlier checkpoint to edit the past.';return}}
if(type==='control-add'||type==='control-remove'){
 if(clock!=='scheduler'){err.textContent='ControlNet nodes use scheduler positions.';return}
 try{setControlNode(st,type==='control-add'?'on':'off',position)}catch(error){err.textContent=error.message;return}
 $('#dialog').close();recompileFuture();scheduleWorkspaceSave();return
}
if(experimentalNode(type)&&!uiSettings.experimentalNodes&&old?.type!==type){err.textContent='Enable experimental nodes in Settings first.';return}
if(type==='prediction'){
 const count=$('#predictionSteps').valueAsNumber,multiplier=$('#predictionMultiplier').valueAsNumber
 try{validatePrediction({at:position,end:position+count,multiplier},executedCounts()[s],st.nodes.filter(other=>other.id!==n.id))}
 catch(error){err.textContent=error.message;return}
 Object.assign(n,{end:position+count,multiplier})
}
if(type==='cfgmix'){
 const count=$('#mixSteps').valueAsNumber,a=$('#mixA').valueAsNumber,b=$('#mixB').valueAsNumber
 try{validateMix({at:position,end:position+count,a,b},executedCounts()[s],st.nodes.filter(other=>other.id!==n.id))}
 catch(error){err.textContent=error.message;return}
 Object.assign(n,{end:position+count,a,b})
}
Object.assign(n,{type,clock,at:position});if(type==='noise'){
 if($('#nTargetType').value==='sigma'){
  const value=$('#nSigma').value.trim().replace(',','.'),count=Number($('#nAdded').value)
  if(!validSigma(value)){err.textContent='Enter a positive starting sigma.';return}
  const terminal=position===st.steps
  if(terminal&&(!Number.isInteger(count)||count<1||count>300)){err.textContent='Choose 1–300 steps.';return}
  Object.assign(n,{target:'sigma='+value,mode:'exact',recovery:terminal?'custom':'auto',added:terminal?count:0})
 }else{
 if($('#nTargetType').value==='nearest'){
  $('#nTargetType').onchange()
  if(nearestGrid.step==null){err.textContent=$('#nNearest').textContent;return}
  if($('#nRecovery').value==='custom'&&(!$('#nAdded').value||!$('#nAdded').checkValidity())){
   err.textContent='Choose 1–300 steps.';return
  }
  n.target=String(nearestGrid.step)
 }else n.target=$('#nTarget').value.trim()
 if(!/^(?:abs)?\d*\.?\d+%?$/i.test(n.target)){err.textContent='Invalid reset target.';return}n.mode=$('#nMode').value;n.recovery=$('#nRecovery').value;n.added=clamp(Number($('#nAdded').value),1,300)}let seed=$('#nSeed').value.trim();if(seed!==''&&!validSeedOption(seed)){err.textContent='Enter −1, a seed from 0 to 4294967295, or leave blank.';return}n.noiseSeed=seed}if(type==='checkpoint'){n.name=$('#nCheckpointName').value.trim()||'Checkpoint'}if(type==='change'){n.setting=$('#nSetting').value;n.value=n.setting==='cfg'?Number($('#nValue').value):$('#nValue').value;n.package=$('#nPackage').value}let rollback=relative?copyState({config,stages,packages}):null;let prevTag=old?.tag,sourceKey=old?.tagKey||'positive',source=masterText(sourceKey);
if(type==='luminance'){
 if($('#nLumApplication').value==='initial'&&(s!==0||st.img2img||position!==0)){err.textContent='Initial luminance requires step zero of a fresh txt2img pass.';return}
 const length=plan.filter(e=>e.type==='step'&&e.stage===s).length
 let tag;try{tag=luminanceTagFromEditor(position,length,s)}catch(error){err.textContent=error.message;return}
 const match=old?.tag&&locateTag(source,old),dest='positive'
 let text=masterText(dest)
 if(match&&sourceKey===dest)text=text.slice(0,match.start)+text.slice(match.end)
 else if(match)config.master[sourceKey]=source.slice(0,match.start)+source.slice(match.end)
 if(tag.startsWith('<lumex:'))text=stripLumex(text)
 config.master[dest]=text.trimEnd()+'\n'+tag
 const range=$('#nLumApplication').value==='range'
 Object.assign(n,{tag,tagKey:dest,at:position,range,end:range?Number($('#nLumEnd').value):0})
}
else if(plugins.has(type)){
 const plug=plugins.get(type),field=$('#nodeValue'),value=Number(field.value)
 if(!field.value.trim()||!Number.isSafeInteger(value)||value<plug.min||value>plug.max){
  err.textContent='Enter an integer from '+plug.min+' to '+plug.max;return
 }
 const match=old?.tag&&locateTag(source,old),trigger=old?.at===position&&si===s&&match?match.trigger:String(position)
 const tag='<'+passPrefix(s)+type+':'+value+':'+trigger+'>',dest=s?sourceKey:'positive'
 if(match)config.master[sourceKey]=source.slice(0,match.start)+(dest===sourceKey?tag:'')+source.slice(match.end)
 if(!match||dest!==sourceKey)config.master[dest]=(masterText(dest)+' '+tag).trim()
 Object.assign(n,{value,tag,tagKey:dest})
}
else if(type==='noise'){
 if($('#nTargetType').value==='nearest'&&nearestGrid.grid){
  st.grid=nearestGrid.grid;st.gridKey=nearestGrid.key
 }
 let oldTag=prevTag,oldMatch=oldTag?locateTag(source,old):null;let trigger=oldMatch&&old.at===position?oldMatch.trigger:String(position);let tag=resetTag(n,s,trigger);let destKey=s===0?'positive':sourceKey;n.tag=tag;n.tagKey=destKey;if(destKey!==sourceKey){if(oldMatch)config.master[sourceKey]=source.slice(0,oldMatch.start)+source.slice(oldMatch.end);let dst=masterText(destKey);config.master[destKey]=dst+(dst?' ':'')+tag}else config.master[sourceKey]=oldMatch?source.slice(0,oldMatch.start)+tag+source.slice(oldMatch.end):source+(source?' ':'')+tag}
else if(prevTag){let m=locateTag(source,old);if(m)config.master[sourceKey]=source.slice(0,m.start)+source.slice(m.end);delete n.tag;delete n.tagKey;}
for(let stage of stages)stage.nodes=stage.nodes.filter(x=>x.id!==n.id);st.nodes.push(n);rebuildPackages();syncTagNodes();
if(relative){let previousPlan=plan,previousRows=rows,previousTotal=total;compile();preserveBoundaryHistory(previousPlan,cursor);if(!placeTimelineInsertion(n.id,relative)){
 ({config,stages,packages}=rollback);compile();err.textContent='This node cannot be placed on that side of the selected event with the current sigma resets. Choose another position or type.';return;
 }plan=previousPlan;rows=previousRows;total=previousTotal;}
$('#dialog').close();recompileFuture();scheduleWorkspaceSave()};if(old)$('#remove').onclick=()=>{stages[si].nodes=stages[si].nodes.filter(x=>x.id!==n.id);if(old.tag){let key=old.tagKey||'positive',source=masterText(key),m=locateTag(source,old);if(m)config.master[key]=source.slice(0,m.start)+source.slice(m.end);rebuildPackages();syncTagNodes()}$('#dialog').close();recompileFuture()}}
function hiresDialog(i=-1){if(running)return;let st=i>=0?stages[i]:stage('Hiresfix',24,5,.25,1.5);const passLocked=i>0&&i<=activeStage
 dialog('<div class="sectionhead"><h2>Hiresfix node</h2><button id="cancel">Close</button></div><div class="fields"><label>Upscale<input id="hScale" type="number" step=".1" min="1" value="'+st.scale+'"></label><label>Denoising strength<input id="hStrength" type="number" step=".05" min="0.01" max="1" value="'+st.strength+'"></label><label>Steps<input id="hSteps" type="number" min="1" value="'+st.steps+'"></label><label>CFG<input id="hCfg" type="number" step=".1" value="'+st.cfg+'"></label><label class="wide">Upscaler<select id="hUp">'+upscalerOptions(st.upscaler)+'</select></label>'+hiresOverrideFields(st,passLocked,'h','rollHiresSeed')+'</div><p class="info">Starts a new pass at the end of the preceding pass. Add any node type to its timeline.</p><div class="actions">'+(i>0&&i>activeStage?'<button id="remove" class="danger">Delete pass</button>':'')+'<button id="save" class="primary">Save pass</button></div>')
 bindRoll('rollHiresSeed','hSeed')
 $('#save').onclick=()=>{
  if(!passLocked){
   const field=$('#hSeed'),seed=field.value.trim()
   if(seed!==''&&!validSeedOption(seed)){
    const error=$('#hSeedError')
    error.hidden=false
    error.textContent='Enter −1, a seed from 0 to 4294967295, or leave blank to inherit the base seed.'
    field.setAttribute('aria-invalid','true')
    field.focus()
    return
   }
   if(seed==='')delete st.seed
   else st.seed=Number(seed)
   for(const [key,id] of [['sampler','#hSampler'],['scheduler','#hScheduler']]){
    const value=$(id).value
    if(value)st[key]=value
    else delete st[key]
   }
  }
  st.scale=clamp(number($('#hScale').value,1.5),1,8);st.strength=clamp(number($('#hStrength').value,.25),.01,1);st.steps=clamp(Math.round(number($('#hSteps').value,24)),1,300);st.cfg=number($('#hCfg').value,5);st.upscaler=$('#hUp').value;st.nodes.forEach(n=>n.at=clamp(n.at,0,st.steps));if(i<0)stages.push(st);syncTagNodes();$('#dialog').close();recompileFuture();scheduleWorkspaceSave()
 }
 if($('#remove'))$('#remove').onclick=()=>{if(i===1&&stages.length===2){$('#dialog').close();setHiresEnabled(false)}else{stages.splice(i,1);$('#dialog').close();recompileFuture()}}}
function nextPromptPosition(){
 if(running)return null;
 let next=plan.slice(cursor).find(e=>e.type==='step');if(!next)return null;
 let current=stateAt(),stageIndex=next.stage,st=stages[stageIndex];
 let local=current.stage===stageIndex?(current.local||0):0;
 return {stageIndex,st,local,key:(stageIndex?'hr':'')+(isNegativeKey(currentMasterKey())?'negative':'positive')};
}
function pkgDialog(id=null){
 if(running)return;
 let fresh=id==null,item=fresh?null:packages.find(p=>p.id===id),next=fresh?nextPromptPosition():null;
 if(fresh?!next:!item)return;
 let key=fresh?next.key:item.key,sourceKey=isHiresKey(key)&&config.master[key]==null?key.slice(2):key;
 let startToken=fresh?promptTokenForStep(next.local,next.stageIndex):null;
 let unavailable=fresh&&startToken==null;
 let p=fresh?{key:sourceKey,mode:'on',when:Number(startToken??String(next.stageIndex+1)+'.0'),whenToken:startToken??String(next.stageIndex+1)+'.0',body:'',text:'',enabled:true}:sourcePromptPackage(item);
 let original=promptInterval(p),draft={...p},q={...original},isSwitch=p.mode==='switch',initialName=fresh?'':p.name,body=p.body||'';
 const polarity=fresh?'<label class="import-source-option"><input type="checkbox" id="pNegative">Negative</label>':'';
 dialog('<div class="sectionhead"><h2>'+(fresh?'New prompt':'Scheduled prompt')+'</h2>'+polarity+'</div><label class="label">Name</label><input id="pName" value="'+esc(initialName)+'" placeholder="Automatic name"><label class="label" id="pTextLabel" for="pText">'+esc(masterLabel(key))+' prompt</label><textarea id="pText" placeholder="Prompt content">'+esc(body)+'</textarea>'+(isSwitch?'<label class="label">Before switch</label><textarea id="pBefore">'+esc(p.before||'')+'</textarea>':'')+'<div class="prompt-edit-timing" id="pRows"></div><p class="prompt-edit-note" id="pTimingNote"></p><p class="notice" id="pError"></p><div class="actions prompt-editor-actions">'+(fresh?'':'<button id="remove" class="danger">Delete</button>')+'<button id="cancel">Close</button><button id="save" class="primary">Save</button></div>');
 let name=$('#pName'),text=$('#pText');
 function draftPackage(){
  let mode=isSwitch?'switch':q.a===0&&q.b<2?'off':q.b>=2?'on':'window';
  let v=mode==='off'?q.b:q.a;
  return {...p,mode,when:v,whenToken:v.toFixed(6),until:q.b,untilToken:q.b.toFixed(6)};
 }
 function syncRows(){
  draft=draftPackage();
  const passRows=isHiresKey(sourceKey)?[1]:[0,1];
  $('#pRows').innerHTML=passRows.map(si=>{
   let locked=si===1&&hrRangeLocked(draft),past=fresh&&si<next.stageIndex;
   return timingRow(draft,si,si?'Hiresfix':'Base pass',unavailable||locked||past,false,{bounds:locked?{start:0,end:0,switch:isSwitch}:undefined});
  }).join('');
  $('#pRows').querySelectorAll('.timingrow').forEach(row=>bindTimingRow(row,null,(start,end)=>{
   let si=Number(row.dataset.timingPass),newQ=adjustedPromptInterval(draft,si,start,end);
   if(fresh&&newQ.a<original.a)newQ.a=original.a;
   if(newQ.b<newQ.a)newQ.b=newQ.a;
   q=newQ;syncRows();
  }));
  let pass=fresh?next.stageIndex:isHiresKey(key)?1:0,st=promptStage(pass);
  let endpoint=pass===0?q.a:(q.a<1?1:q.a),first=promptBoundary({when:endpoint,whenToken:endpoint.toFixed(6)},st);
  if(fresh&&q.a===original.a)first=next.local;
  $('#pTimingNote').textContent=unavailable?'Forge cannot encode a new exact prompt boundary at this paused step with its original conditioning schedule.':fresh?'Add at '+(pass?'hiresfix':'base')+' step '+(Number.isFinite(first)?first:'after this pass')+' · ranges use original pass lengths': '';
  $('#save').disabled=!!unavailable;
 }
 if(fresh){
  const negative=$('#pNegative')
  negative.checked=isNegativeKey(key)
  negative.onchange=()=>{
   key=(next.stageIndex?'hr':'')+(negative.checked?'negative':'positive')
   sourceKey=isHiresKey(key)&&config.master[key]==null?key.slice(2):key
   p.key=sourceKey
   $('#pTextLabel').textContent=masterLabel(key)+' prompt'
   $('#pError').textContent=''
   syncRows()
  }
 }
 syncRows();
 $('#save').onclick=()=>{
  if(running||unavailable)return;
  let content=text.value.trim(),naming=name.value.trim();
  if(!content){$('#pError').textContent='Enter a prompt.';return}
  if(!isSwitch&&q.a>=q.b){$('#pError').textContent='The prompt needs at least one generation step.';return}
  let before=isSwitch?$('#pBefore').value.trim():p.before;
  if(isSwitch&&!before){$('#pError').textContent='Enter the prompt to use before switching.';return}
  let v=timingTextForInterval(p,q.a,q.b,content,before),parsed=scheduleSyntax(v);
  if(!parsed||parsed.body!==content||(isSwitch?parsed.mode!=='switch':parsed.mode==='switch')){$('#pError').textContent='The prompt contains an unbalanced bracket or an unescaped colon.';return}
  if(fresh){
   let old=masterText(sourceKey),join=old.trim()?((old.trimEnd().endsWith(',')?'':',')+'\n'):'',offset=old.length+join.length;
   let combined=old+join+v;
   if(!sourceParts(combined,isNegativeKey(sourceKey)).some(q=>q.start===offset&&q.text===v&&q.enabled)){$('#pError').textContent='The new schedule could not be added. Check the master prompt for unclosed brackets or comments.';return}
   config.master[sourceKey]=combined;config.promptView=key;rebuildPackages();syncTagNodes();
   let matches=packages.filter(q=>[sourceKey,key].includes(q.key)&&q.start===offset&&q.text===v);
   if(naming)for(let added of matches){added.name=naming;added.customName=true}
   $('#dialog').close();recompileFuture(matches.find(q=>q.key===key)?.id||matches[0]?.id);
  }else{
   let custom=naming!==p.name||p.customName;p.text=v;p.customName=!!custom;if(custom)p.name=naming||p.name;
   $('#dialog').close();replaceSource(p.key,p.start,p.end,v);
  }
 };
 if(!fresh)$('#remove').onclick=()=>{$('#dialog').close();replaceSource(p.key,p.start,p.end,'')};
}
function currentMetadata(through=stages.length-1){
 let f={...imported}
 delete f['Timeline Img2img'];delete f['Timeline Resize']
 if(stages[0].img2img&&config.img2imgImage?.savedKey){
  f['Timeline Img2img']=config.img2imgImage.savedKey
  f['Timeline Resize']=config.img2imgResize||'crop'
 }
 delete f['Hires sigma reset tags'];delete f['Hires sigma reset steps'];delete f['Hires prompt'];delete f['Hires negative prompt'];
 f.Steps=String(stages[0].steps);f.Sampler=config.sampler;f['Schedule type']=config.scheduler;f['CFG scale']=String(stages[0].cfg);f.Seed=String(config.seed);f.Size=config.width+'x'+config.height;
 for(let k of ['Hires upscale','Hires steps','Hires CFG Scale','Denoising strength','Img2img denoising strength','Hires upscaler'])delete f[k];
 if(through>0&&stages.length>1){let h=stages[1];f['Hires upscale']=String(h.scale);f['Hires steps']=String(h.steps);f['Hires CFG Scale']=String(h.cfg);f['Denoising strength']=String(h.strength);f['Hires upscaler']=h.upscaler||'Latent'}
 if(stages[0].img2img){if(through>0)f['Img2img denoising strength']=String(stages[0].strength);else{f['Denoising strength']=String(stages[0].strength);delete f['Img2img denoising strength']}}
 if(through>0&&config.master.hrpositive!=null)f['Hires prompt']=portablePrompt(config.master.hrpositive,through).replace(/<hr\d*fix\s*:[^<>]*>/gi,'').trimEnd();if(through>0&&config.master.hrnegative!=null)f['Hires negative prompt']=config.master.hrnegative;
 for(const k of Object.keys(f))if(nativeControlKey(k)||controlSupplementKeys.includes(k))delete f[k]
 const controls=stages.slice(0,through+1).map(st=>st.control?.enabled?{...controlDefaults(),...st.control}:null)
 Object.assign(f,exportControlMetadata(controls))
 let fields=Object.entries(f).map(([k,v])=>k+': '+(/[,"\n\\]/.test(String(v))||k==='Hires prompt'||k==='Hires negative prompt'?JSON.stringify(String(v)):String(v))).join(', ');
 let positive=portablePrompt(masterText('positive'),through)
 const ref=portableImgSource(config.img2imgPortable||'')
 if(stages[0].img2img&&ref&&ref.key===config.img2imgImage?.savedKey)positive+=' '+['<tlimg2img',ref.key,ref.pixels,stages[0].strength,config.img2imgResize||'crop',config.img2imgLegacy?'latent':'pixels'].join(':')+'>'
 return positive+'\nNegative prompt: '+masterText('negative')+'\n'+fields;
}
function exportRecipe(through,total){
 const m=metadata(currentMetadata(through)),fields={}
 for(const k of ['Steps','CFG scale','Seed','Size','Sampler','Schedule type','Hires upscale','Hires steps','Hires CFG Scale','Denoising strength','Hires upscaler','Hires prompt','Hires negative prompt','Img2img denoising strength','Timeline ControlNet'])if(k in m.fields)fields[k]=m.fields[k]
 for(const k of Object.keys(m.fields))if(nativeControlKey(k))fields[k]=m.fields[k]
 return {prompt:m.pos,negative:m.negative,cfg:stages[0].cfg,tags:passResetTags(0).map(t=>t.text).join(' '),total,fields}
}
// Materialize the original bytes before POSTing. Safari's Photos/Files picker
// may supply a lazy File, and uploading that File directly can stall.
function metadataImageBytes(file,timeoutMs=45000){
 return new Promise((resolve,reject)=>{
  const reader=new FileReader()
  const timer=setTimeout(()=>{
   reject(Error('Reading the image timed out. Make sure it is downloaded from iCloud, then retry.'))
   reader.abort()
  },timeoutMs)
  const finish=(fn,value)=>{clearTimeout(timer);fn(value)}
  reader.onload=()=>{
   const bytes=reader.result
   if(!(bytes instanceof ArrayBuffer)||bytes.byteLength!==file.size)finish(reject,Error('Could not read the complete original image.'))
   else finish(resolve,bytes)
  }
  reader.onerror=()=>finish(reject,Error('Unable to read the original image from Photos or Files.'))
  reader.onabort=()=>finish(reject,Error('Image reading cancelled.'))
  try{reader.readAsArrayBuffer(file)}catch(e){finish(reject,e)}
 })
}
async function readImageMetadata(file,onStatus=()=>{},timeoutMs=45000,onBytes=()=>{}){
 if(!file.size||file.size>32*1024*1024)throw Error('Choose an image up to 32 MiB')
 onStatus('Reading image…')
 const bytes=await metadataImageBytes(file,timeoutMs)
 onBytes(bytes)
 onStatus('Reading metadata…')
 const controller=new AbortController()
 const timer=setTimeout(()=>controller.abort(),timeoutMs)
 try{
  const r=await fetch('/metadata',{method:'POST',headers:{'Content-Type':'application/octet-stream'},body:bytes,signal:controller.signal,cache:'no-store'})
  const result=await r.json().catch(()=>({}))
  if(controller.signal.aborted)throw Error('Metadata request timed out. Check Forge and retry.')
  if(!r.ok)throw Error(r.status===404?'Restart Forge and Timeline to enable image metadata uploads.':result.detail||'Could not read image metadata.')
  if(typeof result.metadata!=='string')throw Error('No Forge generation metadata found.')
  metadata(result.metadata)
  return result.metadata
 }catch(e){
  if(controller.signal.aborted)throw Error('Metadata request timed out. Check Forge and retry.')
  if(e instanceof TypeError)throw Error('Connection to Timeline failed. Check the companion and Forge, then retry.')
  throw e
 }finally{clearTimeout(timer)}
}
function importReferences(text){
 const {fields:f,pos}=metadata(text),refs=[],source=portableImgSource(pos)
 const hires=!!(f['Hires upscale']||f['Hires steps'])
 if(source||f['Img2img denoising strength']||(!hires&&f['Denoising strength']))
  refs.push({kind:'img',key:source?.key||f['Timeline Img2img']||'',label:'Img2img'})
 const controls=importControlMetadata(f,hires?2:1)
 controls.forEach((u,i)=>{
  if(!u?.enabled)return
  const label=i?'Hires '+i:'Base'
  const match=refs.find(r=>r.kind==='cn'&&u.key&&r.key===u.key)
  if(match)match.label+=', '+label
  else refs.push({kind:'cn',key:u.key,label:'ControlNet · '+label})
 })
 return refs
}
async function resolveInput(ref){
 if(!/^[a-f0-9]{64}$/.test(ref.key))throw Error('No saved reference in metadata')
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000)
 let result
 try{result=await apiLive({action:ref.kind==='cn'?'controlPreview':'imgInput',key:ref.key},controller.signal)}
 finally{clearTimeout(timer)}
 if(!result.preview)throw Error('Update and restart Forge to restore inputs')
 return {savedKey:ref.key,name:ref.label+' input',width:result.width,height:result.height,data:'data:image/jpeg;base64,'+result.preview}
}
async function importedOutput(file){
 const data=await readImageFile(file),img=await loadPixels(data)
 const width=img.naturalWidth,height=img.naturalHeight
 if(file.size<=8500000&&width*height<=20000000&&/^image\/(png|jpeg|webp)$/i.test(file.type))
  return {name:file.name,width,height,data}
 const scale=Math.min(1,2048/Math.max(width,height)),canvas=document.createElement('canvas')
 canvas.width=Math.max(1,Math.round(width*scale));canvas.height=Math.max(1,Math.round(height*scale))
 canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height)
 return {name:file.name,width:canvas.width,height:canvas.height,data:canvas.toDataURL('image/jpeg',.95)}
}
$('#importBtn').onclick=()=>{
 dialog('<div class="sectionhead"><h2>Import Forge metadata</h2><button id="cancel">Close</button></div><div class="row"><label class="img-upload" id="importImageBtn">Upload image<input id="importImageFile" type="file" accept="image/*"></label><span id="importImageStatus" class="muted tiny" role="status"></span></div><p class="muted">Choose an original saved image or paste generation parameters.</p><div id="importInputs"></div><textarea id="raw" style="margin-top:12px">'+esc(currentMetadata())+'</textarea><p id="importError" class="notice" role="alert"></p><div class="actions"><button id="save" class="primary">Convert to timeline</button></div>')
 const picker=$('#importImageFile'),status=$('#importImageStatus'),rawField=$('#raw'),error=$('#importError'),save=$('#save')
 const inputs=$('#importInputs')
 let output=null,revision=0,source=null,useOriginal=null,delay
 async function showInputs(){
  const id=++revision
  inputs.replaceChildren();source=null;useOriginal=null
  let refs
  try{refs=importReferences(rawField.value)}catch{return}
  for(const ref of refs){
   const row=document.createElement('div'),label=document.createElement('span'),thumb=document.createElement('img')
   row.className='import-reference';thumb.hidden=true;thumb.alt=ref.label
   label.textContent=ref.label+' · Loading…';row.append(thumb,label);inputs.append(row)
   let check=null
   if(ref.kind==='img'&&output){
    const option=document.createElement('label')
    check=useOriginal=document.createElement('input');check.type='checkbox';check.checked=!!ref.key
    option.className='import-source-option';option.append(check,'Import img2img input')
    inputs.append(option)
    const hint=document.createElement('small')
    hint.textContent='Uncheck to use the uploaded image as the img2img source.'
    inputs.append(hint)
   }
   ref.ready=resolveInput(ref).then(image=>{
    if(id!==revision)return
    thumb.src=image.data;thumb.hidden=false;label.textContent=ref.label
    if(ref.kind==='img')source=image
   }).catch(e=>{
    if(id!==revision)return
    label.textContent=ref.label+' · '+e.message
    if(check){
     check.checked=false;check.disabled=true
     label.textContent+=' · Using the uploaded image'
    }
   })
  }
  await Promise.all(refs.map(r=>r.ready))
 }
 rawField.oninput=()=>{
  ++revision;clearTimeout(delay);inputs.replaceChildren();source=null;useOriginal=null
  delay=setTimeout(showInputs,300)
 }
 if(/<tlimg2img:|Timeline Img2img:|Timeline ControlNet:|ControlNet [0-9]+:/i.test(rawField.value))showInputs()
 picker.onchange=async()=>{
  const file=picker.files?.[0];if(!file)return
  clearTimeout(delay);++revision
  picker.disabled=save.disabled=rawField.disabled=true;error.textContent='';status.textContent='Reading image…'
  try{
   let selected
   const info=await readImageMetadata(file,message=>{if(status.isConnected)status.textContent=message},45000,bytes=>{
    selected=Object.assign(new Blob([bytes],{type:file.type}),{name:file.name})
   })
   if(rawField.isConnected&&activePopout?.card===modal){output=selected;rawField.value=info;status.textContent='Metadata loaded';await showInputs()}
  }catch(e){if(rawField.isConnected){error.textContent=e.message;status.textContent=''}}
  finally{picker.value='';if(rawField.isConnected)picker.disabled=save.disabled=rawField.disabled=false}
 }
 save.onclick=async()=>{
  picker.disabled=save.disabled=rawField.disabled=true;error.textContent=''
  try{
   clearTimeout(delay)
   const ref=importReferences(rawField.value).find(r=>r.kind==='img')
   let image=source
   if(ref&&output&&(useOriginal?.checked===false||!ref.key))image=await importedOutput(output)
   else if(ref?.key&&!image)image=await resolveInput(ref)
   if(!rawField.isConnected||activePopout?.card!==modal)return
   if(liveLock)throw Error('Pause generation before importing metadata.')
   importReplayDraft(rawField.value,image,output?.name||'Imported');modal.close();repaint();setAppView(stages[0].img2img&&!config.img2imgImage?'img2img':'generate')
  }catch(e){error.textContent=e.message}
  finally{picker.disabled=save.disabled=rawField.disabled=false}
 }
}


function refreshProgress(){

 document.querySelectorAll('[data-row-index]').forEach(el=>{const e=rows[Number(el.dataset.rowIndex)];if(!e)return;el.classList.toggle('current',rowIsCurrent(e));el.classList.toggle('done',rowIsDone(e))});
 
}
const modalLayer=$('#modalLayer'), modal=$('#dialog');
let activePopout=null;
function popoutFocus(el){if(el?.isConnected)try{el.focus({preventScroll:true})}catch{}}
function focusablePopout(card){return [...card.querySelectorAll('button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),summary,a[href],[tabindex]:not([tabindex="-1"])')].filter(el=>!el.closest('[hidden],[inert]')&&el.getClientRects().length)}
function beginPopout(layer,card,dismiss,initial){
 if(activePopout?.layer===layer)return;
 if(activePopout)activePopout.dismiss();
 closeDockMenu(true);
 let previous=document.activeElement;
 let panes=[$('.editor-pane'),$('.generation-dock')].map(el=>({el,inert:el.inert}));
 activePopout={layer,card,dismiss,previous,panes};
 panes.forEach(({el})=>el.inert=true);
 document.body.classList.add('modal-open');updateViewport();
 popoutFocus(initial||card);
}
function endPopout(layer,fallback){
 if(activePopout?.layer!==layer)return;
 let state=activePopout;activePopout=null;
 if(state.card.contains(document.activeElement))document.activeElement.blur();
 state.panes.forEach(({el,inert})=>el.inert=inert);
 document.body.classList.remove('modal-open');
 let previous=state.previous;
 if(previous?.isConnected&&!previous.closest('[hidden],[inert]')&&previous.getClientRects().length)popoutFocus(previous);else popoutFocus(fallback||$('#editorScroll'));
}
function bindPopoutBackdrop(layer,dismiss){layer.addEventListener('click',e=>{if(e.target===layer&&activePopout?.layer===layer)dismiss()})}
modal.showModal=function(){modalLayer.classList.add('open');modalLayer.setAttribute('aria-hidden','false');beginPopout(modalLayer,modal,()=>modal.close(),modal)};
modal.close=function(){modalLayer.classList.remove('open','confirm-lightbox');modalLayer.setAttribute('aria-hidden','true');endPopout(modalLayer)};
bindPopoutBackdrop(modalLayer,()=>modal.close());
document.addEventListener('keydown',e=>{
 if(!activePopout)return;
 if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();activePopout.dismiss();return}
 if(e.key!=='Tab')return;
 let {card}=activePopout,items=focusablePopout(card),index=items.indexOf(document.activeElement);
 if(!items.length){e.preventDefault();popoutFocus(card);return}
 if(index<0||(e.shiftKey&&index===0)||(!e.shiftKey&&index===items.length-1)){e.preventDefault();popoutFocus(items[e.shiftKey?items.length-1:0])}
},true);
// Focus alone does not prove that iOS actually displayed its keyboard.
// Compare the visible viewport against its last unobstructed height; also
// support browsers where both innerHeight and visualViewport shrink.
const promptViewportBaseline={width:0,height:0}
function detectPromptKeyboard(baseline,{width,height,visualHeight,scale=1,focused=false,touch=false}){
 const visible=visualHeight>0?visualHeight*(scale>0?scale:1):height
 const full=Math.max(height,visible)
 const changedWidth=!baseline.width||Math.abs(width-baseline.width)>Math.max(24,baseline.width*.1)
 if(changedWidth){baseline.width=width;baseline.height=full}
 else if(!focused&&(!touch||height-visible<120)){baseline.height=full}
 else baseline.height=Math.max(baseline.height,full)
 // Safari's browser bars can change the visible height without a keyboard.
 // Normalize pinch zoom out of the comparison and require substantial occlusion.
 const threshold=Math.max(120,Math.min(180,baseline.height*.18))
 return !!(focused&&touch&&baseline.height-visible>=threshold)
}
function promptKeyboardVisible(){
 const v=window.visualViewport
 const focused=document.activeElement===$('#masterPrompt')&&appView==='generate'&&!$('#promptDeck').hidden&&!activePopout
 return detectPromptKeyboard(promptViewportBaseline,{width:innerWidth,height:innerHeight,visualHeight:v?.height,scale:v?.scale,focused,touch:matchMedia('(pointer: coarse)').matches})
}
let promptLayoutPending=false
function updateViewport(){
 const v=window.visualViewport,root=document.documentElement,editing=promptKeyboardVisible()
 document.body.classList.toggle('prompt-editing',editing)
 // A zoomed visual viewport is smaller in CSS pixels even without a
 // keyboard. Keep the editor in layout coordinates at that scale, so it
 // cannot become permanently compressed into the zoomed viewport.
 const scale=v?.scale||1,measure=v?.height>0&&Math.abs(scale-1)<.02
 const height=measure?v.height:editing&&v?.height>0?Math.min(innerHeight,v.height*scale):innerHeight
 for(const [key,n] of Object.entries({h:height,top:measure?v.offsetTop:0,w:editing&&measure?v.width:innerWidth,left:editing&&measure?v.offsetLeft:0}))
  root.style.setProperty('--viewport-'+key,Math.max(0,n)+'px')
 if(promptLayoutPending)return
 promptLayoutPending=true
 requestAnimationFrame(()=>{
  promptLayoutPending=false
  if($('#promptDeck').hidden)return
  const field=$('#masterPrompt'),deck=$('#promptDeck'),editor=$('#editorScroll')
  const shellStyle=getComputedStyle($('.shell')),editorStyle=getComputedStyle(editor)
  const padding=style=>(parseFloat(style.paddingTop)||0)+(parseFloat(style.paddingBottom)||0)
  const room=editor.clientHeight/(prefs.scale/100)-deck.offsetHeight+field.offsetHeight-padding(shellStyle)-padding(editorStyle)-1
  const target=Math.max(100,room)+'px'
  if(field.style.height!==target)field.style.height=target
 })
}
function setPromptButtonsCollapsed(collapsed,save=true){
 $('#promptGroups').hidden=collapsed
 const button=$('#promptGroupsToggle')
 button.setAttribute('aria-expanded',String(!collapsed))
 button.textContent=collapsed?'Tags +':'Tags −'
 if(save){
  uiSettings.promptButtonsCollapsed=collapsed
  try{localStorage.setItem(uiSettingsKey,JSON.stringify(uiSettings))}catch{}
 }
 updateViewport()
}
$('#promptGroupsToggle').onpointerdown=e=>{if(document.activeElement===$('#masterPrompt'))e.preventDefault()}
$('#promptGroupsToggle').onclick=()=>setPromptButtonsCollapsed(!$('#promptGroups').hidden)
setPromptButtonsCollapsed(!!uiSettings.promptButtonsCollapsed,false)
// iOS can deliver the focus event before its keyboard/viewport animation,
// or fail to send a resize notification on dismissal. Recheck briefly after
// genuine prompt interactions. Timers only measure the viewport.
let promptViewportTimers=[]
function recheckPromptViewport(){
 updateViewport()
 promptViewportTimers.forEach(clearTimeout)
 promptViewportTimers=[120,320,650].map(ms=>setTimeout(updateViewport,ms))
}
$('#keyboardDone').onpointerdown=e=>e.preventDefault()
$('#keyboardDone').onclick=()=>{$('#masterPrompt').blur();recheckPromptViewport()}
// Safari may leave a dismissed textarea focused. Retry within the tap
// itself, never from a timer or resize. Leave native caret placement enabled.
let retryingPromptFocus=false
function retryPromptFocus(field){
  const caret=field.selectionStart,top=field.scrollTop,left=field.scrollLeft
  retryingPromptFocus=true
  try{
   field.blur()
   field.focus({preventScroll:true})
   field.setSelectionRange(caret,caret)
   field.scrollTop=top;field.scrollLeft=left
  }finally{retryingPromptFocus=false}
}
function editablePrompt(field){
 return !running&&!liveLock&&!field.readOnly&&!field.disabled&&!activePopout&&
  appView==='generate'&&!$('#promptDeck').hidden
}
function bindPromptKeyboard(field){
 let tap=null,focusedAt=-Infinity,composing=false,hadContact=false
 function clearContact(){
  tap=null;hadContact=false;composing=false;focusedAt=-Infinity
 }
 field.addEventListener('focus',()=>{focusedAt=performance.now();recheckPromptViewport()})
 field.addEventListener('blur',clearContact)
 field.addEventListener('compositionstart',()=>{composing=true;tap=null})
 field.addEventListener('compositionend',()=>{composing=false})
 function beginTap(point){
  tap=null;hadContact=true
  if(!point||composing||(!canForkRun()&&!editablePrompt(field)))return
  const time=performance.now()
  tap={time,x:point.clientX,y:point.clientY,retry:document.activeElement===field&&time-focusedAt>650&&!promptKeyboardVisible()}
 }
 function moveTap(point){
  if(tap&&(!point||Math.hypot(point.clientX-tap.x,point.clientY-tap.y)>10))tap=null
 }
 field.addEventListener('pointerdown',e=>beginTap(e.pointerType==='touch'&&e.isPrimary&&e.button===0?e:null))
 field.addEventListener('pointermove',moveTap)
 // Some mobile taps arrive as touch events without a pointerdown or click.
 field.addEventListener('touchstart',e=>{
  if(!tap||e.touches.length!==1)beginTap(e.touches.length===1?e.touches[0]:null)
 },{passive:true})
 field.addEventListener('touchmove',e=>moveTap(e.touches.length===1?e.touches[0]:null),{passive:true})
 field.addEventListener('pointercancel',()=>{tap=null})
 field.addEventListener('touchcancel',()=>{tap=null})
 function focusForTap(start){
  if(composing||performance.now()-start.time>500)return
  if(canForkRun()&&forkRunForEdit()){renderTimeline();renderHiresSettings()}
  if(!editablePrompt(field))return
  if(document.activeElement!==field){field.focus({preventScroll:true});return}
  if(!start.retry||focusedAt>start.time||promptKeyboardVisible()||field.selectionStart!==field.selectionEnd)return
  retryPromptFocus(field)
 }
 // A viewport or pane resize can leave a touch without a subsequent click.
 // Focus while the touch is still a user gesture, before measuring the editor.
 field.addEventListener('touchend',e=>{
  const start=tap
  tap=null
  if(!start||!e.isTrusted||e.defaultPrevented||e.touches.length||e.changedTouches.length!==1)return
  const end=e.changedTouches[0]
  if(Math.hypot(end.clientX-start.x,end.clientY-start.y)>10)return
  hadContact=false
  focusForTap(start)
  recheckPromptViewport()
 },{passive:true})
 field.addEventListener('click',e=>{
  const start=tap,ignored=hadContact&&!tap
  tap=null;hadContact=false
  if(ignored||e.defaultPrevented||e.detail>1)return
  if(start)focusForTap(start)
  else{
   // Click-only touch events are possible in every prompt mode.
   if(!e.isTrusted||!(e.pointerType==='touch'||(!e.pointerType&&matchMedia('(pointer: coarse)').matches)))return
   const time=performance.now()
   focusForTap({time,retry:time-focusedAt>650})
  }
  recheckPromptViewport()
 })
 return function releasePromptFocus(){
  clearContact()
  if(document.activeElement===field)field.blur()
 }
}
const releasePromptFocus=bindPromptKeyboard($('#masterPrompt'))
$('#masterPrompt').addEventListener('blur',()=>queueMicrotask(recheckPromptViewport))
window.addEventListener('pageshow',recheckPromptViewport)
document.addEventListener('visibilitychange',()=>{if(!document.hidden)recheckPromptViewport()})
new ResizeObserver(updateViewport).observe($('#editorScroll'))
new ResizeObserver(updateViewport).observe($('.promptgroups'))
window.addEventListener('resize',updateViewport);window.visualViewport?.addEventListener('resize',updateViewport);window.visualViewport?.addEventListener('scroll',updateViewport);updateViewport();
// One registration path for direct and delegated custom hold controls.
function registerHoldControl(root,mode='drag',selector=null,onContext=null){
 const mark=button=>{
  button.classList.add('hold-control','hold-'+mode);
 };
 const sync=()=>{if(selector)root.querySelectorAll(selector).forEach(mark);else mark(root)};
 sync();
 // Prompt tags and quicklinks are rebuilt as prompts and timelines change.
 if(selector)new MutationObserver(sync).observe(root,{childList:true,subtree:true});
 const target=e=>{
  if(!(e.target instanceof Element)||e.target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])'))return null;
  const button=selector?e.target.closest(selector):root;
  return button&&root.contains(button)?button:null;
 };
 for(const type of ['selectstart','dragstart','contextmenu']){
  root.addEventListener(type,e=>{
   const button=target(e);if(!button)return;
   e.preventDefault();
   if(type==='contextmenu'&&onContext&&!button.disabled)onContext(e);
  });
 }
}
// Press, drag through chip groups, release to open the chosen editor.
function bindPromptChipGesture(root,selector='.subbuttons button'){
 registerHoldControl(root,'drag',selector);
 let active=null,highlight=null,ignoreClickUntil=0;
 let bubble=$('#chipPreview');if(!bubble){bubble=document.createElement('div');bubble.id='chipPreview';bubble.classList.add('hold-control');bubble.hidden=true;bubble.setAttribute('aria-hidden','true');let name=document.createElement('div'),detail=document.createElement('div');name.className='chip-preview-name';detail.className='chip-preview-detail';bubble.append(name,detail);document.body.append(bubble)}
 let name=bubble.querySelector('.chip-preview-name'),detail=bubble.querySelector('.chip-preview-detail');
 function chipAt(x,y){
  let button=document.elementFromPoint(x,y)?.closest(selector);
  return button&&root.contains(button)&&!button.disabled?button:null;
 }
 function select(button,x,y){
  if(highlight!==button){
   highlight?.classList.remove('chip-target');highlight=button;
   highlight?.classList.add('chip-target');
   if(button){
    let title=button.textContent.trim(),full=button.getAttribute('title')||title;
    name.textContent=title;detail.textContent=full;detail.hidden=full===title;
    bubble.style.setProperty('--preview-color',getComputedStyle(button).color);bubble.hidden=false;
   }else bubble.hidden=true;
  }
  if(!button||!Number.isFinite(x)||!Number.isFinite(y))return;
  // Keep the preview out of the pointer's hit region, including near viewport edges.
  let w=bubble.offsetWidth,h=bubble.offsetHeight,vw=document.documentElement.clientWidth,vh=window.innerHeight,pad=8,clearance=48;
  let left=Math.max(pad,Math.min(vw-w-pad,x-w/2)),top=y-clearance-h;
  if(top<pad)top=y+clearance;
  if(top+h>vh-pad){
   if(x+w+clearance<=vw-pad){left=x+clearance;top=Math.max(pad,Math.min(vh-h-pad,y-h/2))}
   else if(x-w-clearance>=pad){left=x-w-clearance;top=Math.max(pad,Math.min(vh-h-pad,y-h/2))}
   else top=Math.max(pad,Math.min(vh-h-pad,y-h-clearance));
  }
  bubble.style.left=left+'px';bubble.style.top=top+'px';
 }
 function clear(){select(null);active=null}
 root.addEventListener('pointerdown',e=>{
  let button=e.target.closest(selector);if(!button||button.disabled||e.button!==0||!e.isPrimary)return;
  e.preventDefault();ignoreClickUntil=0;active=e.pointerId;
  root.setPointerCapture(e.pointerId);select(button,e.clientX,e.clientY)
 });
 root.addEventListener('pointermove',e=>{if(e.pointerId!==active)return;select(chipAt(e.clientX,e.clientY),e.clientX,e.clientY)});
 root.addEventListener('pointerup',e=>{
  if(e.pointerId!==active)return;
  e.preventDefault();let chosen=chipAt(e.clientX,e.clientY);clear();ignoreClickUntil=Date.now()+700;
  if(root.hasPointerCapture(e.pointerId))root.releasePointerCapture(e.pointerId);
  chosen?.click()
 });
 root.addEventListener('pointercancel',e=>{if(e.pointerId===active)clear()});
 root.addEventListener('lostpointercapture',e=>{if(e.pointerId===active)clear()});
 root.addEventListener('click',e=>{if(e.isTrusted&&e.detail!==0&&Date.now()<ignoreClickUntil){e.preventDefault();e.stopImmediatePropagation()}},true);
}
bindPromptChipGesture($('.promptgroups'));bindPromptChipGesture($('.dock-actions'),'.dock-actions button:not(#newBtn)');bindPromptChipGesture($('.dock-collapse-row'),'#collapsedRunBtn');bindPromptChipGesture($('.gallery-save-box'),'.gallery-save-box button');bindPromptChipGesture($('#totalSummary'),'.quick-step');

function canSaveDockCheckpoint(){return !expiredSelection()&&!running&&!liveLock&&!decodingNow&&!!config._live}
function createCheckpoint(){
 if(!canSaveDockCheckpoint())return
 const base='Checkpoint '+activeStep,names=new Set(tabCheckpoints().map(cp=>cp.name))
 let name=base,n=2
 while(names.has(name))name=base+' · '+n++
 return saveCheckpoint(name)
}
function updateDockControls(){
 updateNewCheckpoint()
 $('#galleryContext3').disabled=!nextPromptPosition()
}
function closeDockMenu(restoreFocus=false){
 let menu=$('#dockMenu'),anchor=dockMenuAnchor,wasFocused=menu.contains(document.activeElement);menu.hidden=true;
 if(anchor)anchor.setAttribute('aria-expanded','false');
 dockMenuAnchor=null;
 if(restoreFocus||wasFocused)popoutFocus(anchor);
}
function positionDockMenu(anchor,prefer='above'){
 let menu=$('#dockMenu');menu.hidden=false;
 let rect=anchor.getBoundingClientRect(),v=window.visualViewport,pad=6,gap=5;
 let top=v?.offsetTop||0,left=v?.offsetLeft||0,right=left+(v?.width||document.documentElement.clientWidth),bottom=top+(v?.height||window.innerHeight);
 let h=menu.offsetHeight,w=menu.offsetWidth,above=rect.top-h-gap,below=rect.bottom+gap;
 let aboveFits=above>=top+pad,belowFits=below+h<=bottom-pad;
 let y=prefer==='above'?(aboveFits||!belowFits?above:below):(belowFits||!aboveFits?below:above);
 menu.style.left=Math.max(left+pad,Math.min(rect.left,right-w-pad))+'px';
 menu.style.top=Math.max(top+pad,Math.min(y,bottom-h-pad))+'px';
}
// Timeline hold menu uses the same touch, keyboard and dismissal behavior as dock badges.
function timelineEventIndex(e){return plan.findIndex(x=>e.node?x.node?.id===e.node.id:x.id===e.id)}
function timelineMenuPermissions(e){
 let i=timelineEventIndex(e),future=!running&&i>=cursor&&i>=0;
 return {before:future&&e.type!=='img2img',after:future,remove:future&&(e.type==='img2img'?canEditImg2img():e.type==='hires'?canEditHires():true)};
}
function placeTimelineInsertion(id,relative){
 let index=plan.findIndex(e=>e.node?.id===id),anchor=plan.findIndex(e=>e.node?.id===relative.id||e.id===relative.id);
 if(index<0)return false;
 if(!relative.id)return true;
 if(anchor<0)return false;
 let group=eventBatches(plan).find(g=>g.indices.includes(index)&&g.indices.includes(anchor));
 if(group){
  let ids=group.indices.map(i=>plan[i].node.id),next=ids.filter(x=>x!==id),at=next.indexOf(relative.id);
  next.splice(at+(relative.side==='after'?1:0),0,id);
  config.eventOrder={...(config.eventOrder||{}),[group.key]:next};compile();
  index=plan.findIndex(e=>e.node?.id===id);anchor=plan.findIndex(e=>e.node?.id===relative.id||e.id===relative.id);
 }
 return index>=0&&anchor>=0&&index>=cursor&&(relative.side==='before'?index<anchor:index>anchor);
}
function addBesideTimeline(e,side){
 if(!timelineMenuPermissions(e)[side])return;
 let si=e.stage,local=e.local,p=Math.round(e.p),relative={id:e.node?.id||e.id,side};
 // Hires is a pass boundary, so before belongs to the end of the preceding pass.
 if(e.type==='hires'&&side==='before'){
  si--;local=plan.filter(x=>x.stage===si&&x.type==='step').length;p=stages[si].steps;
  let last=plan.slice(0,timelineEventIndex(e)).reverse().find(x=>x.stage===si&&x.local===local&&x.node);
  relative=last?{id:last.node.id,side:'after'}:relative;
 }else if((e.type==='hires'||e.type==='img2img')&&side==='after'){
  let first=plan.slice(timelineEventIndex(e)+1).find(x=>x.stage===si&&x.local===local&&x.node);
  if(first)relative={id:first.node.id,side:'before'};
 }
 nodeDialog(null,si,local,{executed:local,scheduler:p,relative});
}
function removeTimelineEvent(e){
 if(!timelineMenuPermissions(e).remove)return;
 if(e.type==='control'){removeControlNode(stages[e.stage],e.node.action);recompileFuture();scheduleWorkspaceSave();return}
 if(e.type==='img2img'){setImg2imgEnabled(false);return}
 if(e.type==='hires'){if(e.stage===1&&stages.length===2)setHiresEnabled(false);else{stages.splice(e.stage,1);recompileFuture();scheduleWorkspaceSave()}return}
 let n=e.node;
 if(e.type==='prompt'){
  let item=packages.find(x=>x.id===n.pkg);if(!item)return;
  let p=sourcePromptPackage(item),text='';
  // Removing an off transition keeps the already-added prompt active.
  if(n.action==='off')text=p.mode==='window'?'['+p.body+':'+p.whenToken+']':p.body;
  else if(n.action==='switch')text=p.before||'';
  replaceSource(p.key,p.start,p.end,text);scheduleWorkspaceSave();return;
 }
 if(n.cfgTag){
  let t=n.cfgTag,parts=t.parts.map(x=>({...x})),i=n.cfgPart;
  if(i>0)parts[i-1].end=parts[i].end;parts.splice(i,1);
  let text=parts.length?'<'+t.kind+':'+parts.map(x=>x.value+(x.end.label==='end'?'':','+x.end.label)).join(':')+'>':'';
  replaceSource(t.key,t.start,t.end,text);scheduleWorkspaceSave();return;
 }
 stages[e.stage].nodes=stages[e.stage].nodes.filter(x=>x.id!==n.id);
 if(n.tag){
  let key=n.tagKey||'positive',source=masterText(key),match=locateTag(source,n);
  if(match)config.master[key]=source.slice(0,match.start)+source.slice(match.end);
  rebuildPackages();syncTagNodes();
 }
 config.previewBefore=(config.previewBefore||[]).filter(id=>id!==n.id);
 recompileFuture();scheduleWorkspaceSave();
}
function openTimelineMenu(anchor){
 let row=anchor.closest('[data-row-index]'),e=row&&rows[Number(row.dataset.rowIndex)];
 if(!e||running)return;
 closeDockMenu();let menu=$('#dockMenu'),permissions=timelineMenuPermissions(e);
 dockMenuAnchor=anchor;anchor.setAttribute('aria-expanded','true');
 menu.innerHTML='<div class="dock-menu-caption">'+esc(describe(e)[0]+' · step '+e.global)+'</div>'+[['Add before','before'],['Add after','after'],['Remove','remove']].map(([label,value])=>'<button type="button" role="menuitem" data-timeline-choice="'+value+'" '+(permissions[value]?'':'disabled')+'>'+label+'</button>').join('');
 positionDockMenu(anchor,'below');
 menu.querySelectorAll('[data-timeline-choice]').forEach(b=>b.onclick=()=>{let v=b.dataset.timelineChoice;closeDockMenu();if(v==='remove')removeTimelineEvent(e);else addBesideTimeline(e,v)});
}
function bindDockHold(button,onTap,onHold,mode='drag'){
 let timer=null,start=null,held=false;
 registerHoldControl(button,mode,null,()=>{clear();held=true;onHold()});
 function clear(){clearTimeout(timer);timer=null;start=null}
 button.addEventListener('pointerdown',e=>{if(e.button!==0||!e.isPrimary)return;held=false;clear();start={x:e.clientX,y:e.clientY};timer=setTimeout(()=>{if(start){held=true;clear();onHold()}},450)});
 button.addEventListener('pointermove',e=>{if(start&&Math.hypot(e.clientX-start.x,e.clientY-start.y)>10)clear()});
 button.addEventListener('pointerup',clear);button.addEventListener('pointercancel',clear);button.addEventListener('pointerleave',clear);
 const tap=e=>{if(held){held=false;e?.preventDefault();return}return onTap()}
 if(button===$('#newBtn'))button.onclick=tap
 else button.addEventListener('click',tap)
 button.addEventListener('keydown',e=>{if(e.key==='ContextMenu'||e.shiftKey&&e.key==='F10'){e.preventDefault();onHold();$('#dockMenu button')?.focus()}})
}

document.addEventListener('pointerdown',e=>{if(dockMenuAnchor&&!$('#dockMenu').contains(e.target)&&!dockMenuAnchor.contains(e.target))closeDockMenu()});
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeDockMenu(true)});
window.addEventListener('resize',closeDockMenu);

const viewerSamples=[];
let indexingFolders=false
let viewerFolder='all',viewerItem=null,browserItems=[],browserColumns=1,browserRowHeight=110,browserRendered='',browserFrame=0,browserScrollByFolder={};

function viewerSelected(){return viewerItem||null}
function viewerSrc(item,original=false){return item.file.startsWith('data:')?item.file:imagePath(item.file,!!item.decoded,item.format,original)}
function browserName(item){return item.filename||item.name+'.'+imageFormat(item.format)}
function browserCatalog(){
 return viewerSamples.filter(item=>!missingBrowser.has(browserKey(item))).map((item,order)=>({...item,id:item.file+'-'+item.folder+(item.decoded?'-latent':''),filename:item.name+'.'+imageFormat(item.format),order}))
}
// Each view holds only a few pages, even when the scrollbar spans the whole library.
const browserViews=new Map(),browserDetails=new Map(),pageSize=64
let browserView=null,browserNavigation=0,browserSearchTimer,browserPrefetch,browserDirty=false
function boundedPut(cache,key,value,limit){
 cache.delete(key);cache.set(key,value)
 if(cache.size>limit)cache.delete(cache.keys().next().value)
 return value
}
function browserRequest(data){
 return workspaceStorage.send({...data,key:workspaceStorage.key})
}
function browserError(error){
 $('#browserCount').textContent='Could not load images'
 $('#browserEmpty').textContent='Select the folder again to retry.'
 failLive(error)
}
function invalidateBrowser(){
 browserViews.clear()
 browserDirty=true
 if(appView!=='viewer'||!browserView)return
 if(browserView.items.length&&($('#browserScroll').scrollTop>0||!$('#browserDetail').hidden)){
  $('#browserRefresh').hidden=false
  return
 }
 buildBrowserItems()
}
$('#browserRefresh').onclick=()=>buildBrowserItems(true)
function showBrowserPage(view){
 if(view!==browserView)return
 browserItems=view.items
 document.querySelectorAll('[data-viewer-folder]').forEach(b=>{
  b.querySelector('.folder-count').textContent=(view.counts[b.dataset.viewerFolder]||0).toLocaleString()
 })
 $('#browserCount').textContent=view.items.length.toLocaleString()+' images'
 $('#browserEmpty').textContent='No matching images'
 layoutBrowser()
 if(view.restore!==null){
  $('#browserScroll').scrollTop=view.restore;view.restore=null
  scheduleBrowserWindow()
 }
}
function getBrowserPage(view,page){
 if(page<0||view.version!=null&&page*pageSize>=view.items.length)return Promise.resolve()
 if(view.pages.has(page)){
  const existing=view.pages.get(page)
  view.pages.delete(page);view.pages.set(page,existing)
  return Promise.resolve()
 }
 if(view.inflight.has(page))return view.inflight.get(page)
 const offset=page*pageSize
 const promise=browserRequest({action:'browserPage',...view.params,version:view.version,offset}).then(reply=>{
  const initial=view.version==null
  if(initial){
   view.version=reply.version;view.items.length=reply.total;view.counts=reply.counts
  }
  reply.items.forEach((item,i)=>{
   view.items[offset+i]={...item,index:offset+i,id:browserKey(item)}
  })
  view.pages.set(page,true)
  if(view.pages.size>(view.capacity||6)){
   const oldest=view.pages.keys().next().value
   view.pages.delete(oldest)
   for(let i=oldest*pageSize;i<(oldest+1)*pageSize;i++)delete view.items[i]
  }
  if(view!==browserView)return
  if(initial)showBrowserPage(view)
  else{browserRendered='';scheduleBrowserWindow()}
 }).finally(()=>view.inflight.delete(page))
 view.inflight.set(page,promise)
 return promise
}
function switchBrowserQuery(reset){
 const params={folder:viewerFolder,sort:$('#browserSort').value||'newest',query:$('#browserSearch').value.trim()}
 const key=JSON.stringify(params)
 let view=browserViews.get(key)
 if(!view)view={params,items:{length:0},pages:new Map(),inflight:new Map()}
 boundedPut(browserViews,key,view,5)
 if(browserView!==view)browserNavigation++
 browserView=view;browserDirty=false;$('#browserRefresh').hidden=true
 view.restore=reset?0:$('#browserScroll').scrollTop
 $('#browserPath').textContent='Images'+(viewerFolder==='all'?'':' / '+viewerFolder)
 if(view.version!=null){showBrowserPage(view);return}
 browserItems=view.items
 $('#browserEmpty').textContent='Loading images…'
 $('#browserCount').textContent=''
 layoutBrowser()
 return getBrowserPage(view,0).catch(e=>{if(view===browserView)browserError(e)})
}
function loadBrowserRows(start,end){
 const view=browserView
 if(!view||view.version==null||end<=start)return
 const first=Math.floor(start/pageSize),last=Math.floor((end-1)/pageSize)
 view.capacity=Math.max(6,last-first+4)
 const report=e=>{if(view===browserView)browserError(e)}
 for(let page=first;page<=last;page++){
  if(view.inflight.size>=3&&!view.pages.has(page))break
  getBrowserPage(view,page).catch(report)
 }
 clearTimeout(browserPrefetch)
 browserPrefetch=setTimeout(()=>{
  if(view!==browserView||appView!=='viewer'||view.inflight.size)return
  const next=end%pageSize>pageSize/2||end%pageSize===0?last+1:first-1
  getBrowserPage(view,next).catch(()=>{})
 },100)
}
async function browserDetail(view,index){
 const page=Math.floor(index/pageSize)
 await getBrowserPage(view,page)
 const summary=view.items[index]
 if(!summary)throw Error('Image unavailable. Reopen this folder.')
 const key=summary.position
 if(browserDetails.has(key))return browserDetails.get(key)
 const {item}=await browserRequest({action:'browserDetail',position:key})
 if('metadata' in item){
  let m
  try{m=metadata(item.metadata)}catch{}
  item.fields=m?.fields||{};item.prompt=m?.pos||'';item.negative=m?.negative||''
  item.imageOnly=!m
  item.strength=Number(item.fields['Img2img denoising strength']??item.fields['Denoising strength']??.5)
  delete item.metadata
 }
 return boundedPut(browserDetails,key,{...summary,...item},12)
}
async function openBrowserImage(index,moving=false){
 const view=browserView,token=++browserNavigation
 try{
  const item=await browserDetail(view,index)
  if(token!==browserNavigation||view!==browserView||appView!=='viewer')return
  const summary=view.items[index]
  view.items[index]=item
  try{
   if(moving){lightboxIndex=index;paintLightbox({preserveZoom:true})}
   else openLightbox('browser',index)
  }finally{view.items[index]=summary}
  // Prime both neighbors without downloading full-size images.
  for(const neighbor of [index+1,index-1])if(neighbor>=0&&neighbor<view.items.length){
   browserDetail(view,neighbor).catch(()=>{})
  }
 }catch(e){if(token===browserNavigation)browserError(e)}
}
let dockFollower=null
let lightboxMode='browser',lightboxGallery=[],lightboxIndex=0;
function browserCloseDetail(){
 browserNavigation++
 let detail=$('#browserDetail');if(detail.hidden)return;
 dockFollower=null;detail.hidden=true;lightboxZoom.reset();
 if(lightboxMode==='browser'&&viewerItem&&appView==='viewer'){
  let index=viewerItem.index??browserItems.findIndex(i=>i.id===viewerItem.id),box=$('#browserScroll'),top=Math.floor(index/browserColumns)*browserRowHeight;
  if(index>=0&&(top<box.scrollTop||top+browserRowHeight>box.scrollTop+box.clientHeight))box.scrollTop=Math.max(0,top-browserRowHeight);
 }
 viewerItem=null;browserRendered='';scheduleBrowserWindow();
 if(browserDirty&&appView==='viewer'&&$('#browserRefresh').hidden)buildBrowserItems()
 endPopout(detail,appView==='viewer'?$('#browserScroll'):$('#dockPreviewOpen'));
}
function lightboxItems(){return lightboxMode==='browser'?browserItems:lightboxGallery}
function openLightbox(mode,index){
 let detail=$('#browserDetail');if(detail.hidden)$('#viewerMetaDetails').open=false;
 dockFollower=null;galleryRestoreRevision++;lightboxMode=mode;lightboxIndex=index;
 if(!lightboxItems().length)return;
 detail.hidden=false;paintLightbox();beginPopout(detail,$('#lightboxCard'),browserCloseDetail,$('#browserClose'));
}
function paintLightbox({preserveZoom=false}={}){
 let list=lightboxItems(),item=list[lightboxIndex];if(!item)return;
 let img=$('#viewerImage'),isBrowser=lightboxMode==='browser';
 if(!isBrowser&&item.unread){item.unread=false;storeGallery();renderGallery()}
 viewerItem=isBrowser?item:null;
 const galleryEntry=!isBrowser&&!item.transient?gallery.find(g=>g.id===item.id):null
 $('#lightboxBottom').hidden=!isBrowser;$('#viewerRemoveGallery').hidden=!galleryEntry;
 $('#viewerSummary').hidden=!isBrowser;$('#viewerMetaDetails').hidden=!isBrowser;
 const dims=isBrowser?item:item.spec;lightboxZoom.setImageSize(dims?.width,dims?.height,preserveZoom);
 if(isBrowser){
  let f=item.fields;img.alt=item.name;$('#viewerName').textContent=browserName(item);
  $('#viewerSummary').textContent=!f.Steps?'Generation metadata unavailable':f.Steps+' steps · '+f.Sampler+' / '+f['Schedule type']+' · CFG '+f['CFG scale']+' · '+item.width+'×'+item.height;
  $('#viewerMetadata').textContent=viewerMetadataText(item);
 }else{
  let f=item.spec;img.alt=item.transient?'Current preview at step '+f.step:item.branch+' render at step '+f.step;
  $('#viewerName').textContent=(item.transient?'Current preview':item.name||item.branch)+' · step '+f.step+(galleryEntry&&!galleryRestorable(galleryEntry)?' · Image only':'');
 }
 $('#viewerPosition').textContent=(lightboxIndex+1).toLocaleString()+' / '+list.length.toLocaleString();
 $('#viewerPrev').disabled=lightboxIndex===0;$('#viewerNext').disabled=lightboxIndex===list.length-1;
 const imageId=isBrowser?item.file:item.spec.record,decoded=!!(isBrowser?item.decoded:item.spec.decoded),fmt=isBrowser?item.format:item.spec.format;
 img.onerror=null;
 // Use the incoming image's dimensions immediately instead of clamping
 // against the outgoing image while the next one loads. Correct the estimate
 // on load when the actual file differs from its metadata.
 img.onload=()=>{
  if($('#browserDetail').hidden||!img.complete||img.currentSrc!==img.src||!img.naturalWidth||!img.naturalHeight)return
  lightboxZoom.setImageSize(img.naturalWidth,img.naturalHeight,true,false)
 };
 img.src=isBrowser?viewerSrc(item):item.src;
 if(img.complete&&img.currentSrc===img.src)img.onload();
 const pngLink=$('#viewerOpenPNG'),src=isBrowser?viewerSrc(item,true):imageId?imagePath(imageId,decoded,fmt,true):item.src;pngLink.href=src;pngLink.textContent=src.startsWith('data:')?'Image':imageFormat(fmt).toUpperCase();
 // Browsers block top-level navigation to data URLs; download local inputs instead.
 if(src.startsWith('data:'))pngLink.download='timeline-source.'+(src.startsWith('data:image/jpeg')?'jpg':src.startsWith('data:image/webp')?'webp':'png');else pngLink.removeAttribute('download');
 $('#viewerImports').hidden=!isBrowser||!!item.imageOnly;syncViewerLocks();browserRendered='';scheduleBrowserWindow();
}
function selectBrowserItem(item){if(!item)return;if(browserView)return openBrowserImage(item.index);let index=browserItems.findIndex(i=>i.id===item.id);if(index>=0)openLightbox('browser',index)}
function openGalleryImage(id){lightboxGallery=seedGallery().filter(g=>g.src).reverse();let index=lightboxGallery.findIndex(g=>g.id===id);if(index>=0)openLightbox('gallery',index)}
let galleryRestoreRevision=0
async function restoreGalleryImage(id,{keepViewer=false,transient=null}={}){
 const revision=++galleryRestoreRevision
 const item=transient||gallery.find(g=>g.id===id)
 const exists=()=>transient?lightboxGallery.includes(item):gallery.includes(item)
 if(!item)return false
 if(liveLock||running||decodingNow){failLive(Error('Pause generation before restoring a gallery checkpoint.'));return false}
 if(!galleryRestorable(item)){if(!keepViewer)openGalleryImage(id);return false}
 // Check the actual Forge latent, not just the availability of the image URL.
 const tabId=branchID
 try{
  const {records}=await apiLive()
  if(revision!==galleryRestoreRevision||liveLock||running||decodingNow||branchID!==tabId||!exists())return false
  if(!records.some(r=>r.id===item.spec.record)){
   item.latentAvailable=false;if(!transient)storeGallery();renderGallery();if(!keepViewer)openGalleryImage(id);else if(!$('#browserDetail').hidden&&lightboxMode==='gallery')paintLightbox({preserveZoom:true})
   failLive(Error('This image is still viewable, but its Forge checkpoint has expired.'));return false
  }
  const next=copyState(item.state),idBefore=branchID,nameBefore=branchName
  freezeCurrent()
  // Manual checkpoints are still seed-owned. Do not mix them into a different
  // generation when the gallery contains results from another seed or tab.
  if(config.generationId!==next.config.generationId||String(config.seed)!==String(next.config.seed))archiveCurrent()
  next.branchID=idBefore;next.branchName=nameBefore
  next.previewSpec=copyState(item.spec)
  next.previewSpec.branch=nameBefore
  const tab={id:idBefore,name:nameBefore,state:next,checkpointId:tabCheckpoints().some(c=>c.id===item.checkpointId)?item.checkpointId:null},index=workspaceTabs.findIndex(t=>t.id===idBefore)
  if(index>=0)workspaceTabs[index]=tab;else workspaceTabs.push(tab)
  if(!keepViewer&&!$('#browserDetail').hidden)browserCloseDetail()
  if(item.unread){item.unread=false;storeGallery()}
  gallerySelected=transient?null:item.id;loadTabState(tab,{skipPause:true})
  renderGallery()
  return true
 }catch(e){failLive(e);return false}
}
async function reconcileGalleryRetention(protect,sequence){
 if(many||manyCatchingUp||liveLock||running||decodingNow)return
 try{
  const state=await apiLive()
  if(sequence===saveSequence&&state.retention&&!many&&!manyCatchingUp&&!liveLock&&!running&&!decodingNow&&!backgroundRuns.size)await apiLive({action:'retain',workspace:workspaceKey,ids:protect})
 }catch{} // A concurrent run will reconcile references at its start.
}
function removeGalleryImage(id){
 if(liveLock||running||decodingNow)return
 gallery=gallery.filter(g=>g.id!==id);if(gallerySelected===id)gallerySelected=null
 retentionDue=true;storeGallery();renderGallery();browserCloseDetail()
}
// The displayed image can belong to the previous seed until New produces pixels.
// Keep it separate from the workflow snapshot and never restore it into the new run.
function dockLightboxIndex(display){
 const spec=copyState(display)
 const src=spec.record?imagePath(spec.record,!!spec.decoded,spec.format):$('#dockImage').getAttribute('src')
 if(!src)return -1
 lightboxGallery=seedGallery().filter(g=>g.src).reverse()
 let match=lightboxGallery.findIndex(g=>g.id===gallerySelected&&g.src===src)
 if(match<0)match=lightboxGallery.findIndex(g=>g.src===src)
 if(match>=0)return match
 const transient={id:'current-preview',transient:true,src,branch:spec.branch||branchName,spec}
 if(!running&&!liveLock&&!decodingNow&&spec.record&&config._live?.id===spec.record){
  transient.state=takeSnapshot();transient.state.previewSpec=copyState(spec)
 }
 lightboxGallery.push(transient)
 return lightboxGallery.length-1
}
function openDockPreview(){
 const display=paintedPreviewSpec||previewSpec
 if(!display){const image=seedGallery().find(g=>g.src);if(image)openGalleryImage(image.id);return}
 const index=dockLightboxIndex(display)
 if(index<0)return
 openLightbox('gallery',index)
 if(running||config.waitForPreview||display.record!==previewSpec?.record)dockFollower={branchID,generationId:config.generationId}
}
function refreshDockLightbox(){
 if(!dockFollower||$('#browserDetail').hidden||lightboxMode!=='gallery')return
 if(dockFollower.branchID!==branchID||dockFollower.generationId!==config.generationId){dockFollower=null;return}
 const index=dockLightboxIndex(paintedPreviewSpec)
 if(index<0)return
 lightboxIndex=index
 paintLightbox({preserveZoom:true})
 if(!running)dockFollower=null
}
let dockPressAt=0,dockMenuAt=0
$('#dockPreviewOpen').addEventListener('pointerdown',()=>{dockPressAt=Date.now();dockMenuAt=0})
$('#dockPreviewOpen').addEventListener('contextmenu',()=>{dockMenuAt=Date.now()})
$('#dockPreviewOpen').onclick=e=>{if(e.detail!==0&&(dockZoom.suppressClick()||dockMenuAt||Date.now()-dockPressAt>450))return;openDockPreview()};
$('#dockPreviewOpen').addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openDockPreview()}});

function moveLightbox(delta){
 if($('#browserDetail').hidden)return;
 let index=lightboxIndex+delta;if(index<0||index>=lightboxItems().length)return
 if(lightboxMode==='browser'&&browserView)return openBrowserImage(index,true)
 dockFollower=null;lightboxIndex=index;paintLightbox({preserveZoom:true});
 if(lightboxMode!=='gallery')return
 // A swipe or arrow is a checkpoint selection, not merely an image change.
 // Ignore obsolete asynchronous responses during quick navigation.
 const item=lightboxGallery[index]
 if(!item.transient&&(item.branchTab||galleryRun(item)))return selectGallery(item.id,{keepViewer:true})
 if(running||liveLock||decodingNow||!galleryRestorable(item)){galleryRestoreRevision++;return}
 return restoreGalleryImage(item.id,{keepViewer:true,transient:item.transient?item:null})
}
$('#viewerPrev').onclick=()=>moveLightbox(-1);$('#viewerNext').onclick=()=>moveLightbox(1);
// Both preview surfaces share the same pinch/pan behavior. Touch retains
// implicit capture on the real image so Safari's native save menu still works.
function attachImageZoom(surface,img,{swipe=false,onTap=null}={}){
 const pointers=new Map()
 let scale=1,x=0,y=0,gesture=null,suppressedUntil=0,tapArmed=false,pressStarted=0,imageSize=null
 const eventTime=e=>Number.isFinite(e.timeStamp)?e.timeStamp:Date.now()
 const clamp=(v,max)=>Math.max(-max,Math.min(max,v))
 function bounds(){
  const r=surface.getBoundingClientRect(),iw=imageSize?.width||Number(img.naturalWidth)||r.width,ih=imageSize?.height||Number(img.naturalHeight)||r.height
  const fit=Math.min(r.width/Math.max(1,iw),r.height/Math.max(1,ih))
  const cover=fit>0?Math.max(r.width/(iw*fit),r.height/(ih*fit)):1
  return {r,fitWidth:iw*fit,fitHeight:ih*fit,maxScale:swipe?Math.max(6,cover):6,maxX:Math.max(0,(iw*fit*scale-r.width)/2),maxY:Math.max(0,(ih*fit*scale-r.height)/2)}
 }
 function paint(){
  const {maxX,maxY}=bounds()
  x=clamp(x,maxX);y=clamp(y,maxY)
  img.style.transform=scale===1?'':'translate('+x+'px,'+y+'px) scale('+scale+')'
  img.style.opacity=''
 }
 function clearGesture(){
  pointers.clear();gesture=null;tapArmed=false;surface.classList.remove('dragging')
 }
 function reset(){
  clearGesture();scale=1;x=y=0;imageSize=null
  img.style.transform='';img.style.opacity=''
 }
 function setImageSize(width,height,preserve=false,cancelGesture=true){
  const old=bounds()
  // The location at the viewport centre, normalized to the fitted image,
  // does not depend on source pixel resolution.
  const u=old.fitWidth>0?-x/(old.fitWidth*scale):0,v=old.fitHeight>0?-y/(old.fitHeight*scale):0
  width=Number(width);height=Number(height)
  if(!(width>0&&height>0&&Number.isFinite(width)&&Number.isFinite(height))){
   width=imageSize?.width||Number(img.naturalWidth)||old.r.width
   height=imageSize?.height||Number(img.naturalHeight)||old.r.height
  }
  // Actual-load corrections for equivalent ratios do not interrupt a pinch
  // that started while the new image was loading.
  if(!cancelGesture&&imageSize&&width*imageSize.height===height*imageSize.width){
   imageSize={width,height};return
  }
  clearGesture();imageSize={width,height}
  if(!preserve){scale=1;x=y=0;paint();return}
  const next=bounds(),oldScale=scale
  scale=Math.min(scale,next.maxScale)
  // Exact same fitted geometry: keep translation verbatim, avoiding any
  // floating-point drift while repeatedly comparing two resolutions.
  if(scale!==oldScale||Math.abs(next.fitWidth-old.fitWidth)>1e-7||Math.abs(next.fitHeight-old.fitHeight)>1e-7){
   x=-u*next.fitWidth*scale;y=-v*next.fitHeight*scale
  }
  paint()
 }
 function center(){
  const [a,b]=pointers.values(),r=surface.getBoundingClientRect()
  return {x:(a.x+b.x)/2-r.left-r.width/2,y:(a.y+b.y)/2-r.top-r.height/2,d:Math.max(1,Math.hypot(a.x-b.x,a.y-b.y))}
 }
 function beginPinch(){
  const c=center()
  gesture={mode:'pinch',...c,scale,tx:x,ty:y,moved:true}
  suppressedUntil=Date.now()+450;surface.classList.add('dragging')
 }
 function beginSingle(p,afterPinch=false){
  gesture={mode:scale>1||afterPinch?'pan':'swipe',x:p.x,y:p.y,tx:x,ty:y,moved:false,afterPinch}
 }
 img.addEventListener('pointerdown',e=>{
  if(e.button!==0||pointers.size>=2)return
  // Forge Mobile dismisses on a plain tap anywhere on the full-size image
  // element (including object-fit letterboxing), but not on a gesture.
  if(!pointers.size){tapArmed=true;pressStarted=eventTime(e)}else tapArmed=false
  pointers.set(e.pointerId,{x:e.clientX,y:e.clientY})
  if(e.pointerType==='mouse')img.setPointerCapture(e.pointerId)
  if(pointers.size===2)beginPinch()
  else beginSingle(pointers.get(e.pointerId))
 })
 img.addEventListener('pointermove',e=>{
  if(!pointers.has(e.pointerId)||!gesture)return
  pointers.set(e.pointerId,{x:e.clientX,y:e.clientY})
  const g=gesture
  if(g.mode==='pinch'){
   const c=center()
   scale=Math.max(1,Math.min(bounds().maxScale,g.scale*c.d/g.d))
   x=c.x-(g.x-g.tx)*scale/g.scale;y=c.y-(g.y-g.ty)*scale/g.scale
   suppressedUntil=Date.now()+450;paint();return
  }
  const dx=e.clientX-g.x,dy=e.clientY-g.y
  if(!g.moved){if(Math.hypot(dx,dy)<10)return;g.moved=true;surface.classList.add('dragging')}
  tapArmed=false
  suppressedUntil=Date.now()+450
  if(g.mode==='pan'){x=g.tx+dx;y=g.ty+dy;paint();return}
  if(!swipe)return
  if(Math.abs(dx)>Math.abs(dy)){
   const edge=(dx>0&&lightboxIndex===0)||(dx<0&&lightboxIndex===lightboxItems().length-1)
   img.style.transform='translateX('+(edge?dx*.22:dx*.8)+'px)';img.style.opacity=''
  }else if(dy>0){img.style.transform='translateY('+dy*.65+'px)';img.style.opacity=String(Math.max(.35,1-dy/450))}
 })
 function finish(e,canceled=false){
  if(!pointers.has(e.pointerId))return
  const g=gesture;pointers.delete(e.pointerId)
  const moved=!!g&&(g.moved||g.afterPinch||Math.hypot(e.clientX-g.x,e.clientY-g.y)>=10)
  if(canceled||moved||pointers.size||eventTime(e)-pressStarted>=450)tapArmed=false
  if(moved||canceled)suppressedUntil=Date.now()+450
  if(pointers.size){beginSingle(pointers.values().next().value,true);return}
  gesture=null;surface.classList.remove('dragging');paint()
  if(!swipe||canceled||!moved||g?.mode!=='swipe')return
  const dx=e.clientX-g.x,dy=e.clientY-g.y
  if(dy>85&&dy>Math.abs(dx)*1.25){browserCloseDetail();return}
  if(Math.abs(dx)>45&&Math.abs(dx)>Math.abs(dy)*1.2)moveLightbox(dx<0?1:-1)
 }
 img.addEventListener('pointerup',e=>finish(e))
 img.addEventListener('pointercancel',e=>finish(e,true))
 img.addEventListener('lostpointercapture',e=>finish(e,true))
 img.addEventListener('contextmenu',()=>{
  tapArmed=false;pointers.clear();gesture=null;surface.classList.remove('dragging');paint()
 })
 if(onTap)img.addEventListener('click',()=>{
  // Consume the click only after an actual stationary single-pointer press.
  // A second tap after a pinch is allowed, even inside its suppression window.
  const dismiss=tapArmed&&!pointers.size;tapArmed=false
  if(dismiss)onTap()
 })
 window.addEventListener('resize',paint)
 return {reset,setImageSize,suppressClick:()=>Date.now()<suppressedUntil}
}
const lightboxZoom=attachImageZoom($('#lightboxStage'),$('#viewerImage'),{swipe:true,onTap:browserCloseDetail})
const dockZoom=attachImageZoom($('#dockPreviewOpen'),$('#dockImage'))
function buildBrowserItems(reset=false){
 const settings=viewerFolder==='settings'
 $('#viewerView').classList.toggle('index-settings',settings)
 $('#browserSettings').hidden=!settings
 $('#browserSettingsTab').setAttribute('aria-pressed',String(settings))
 document.querySelectorAll('[data-viewer-folder]').forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.viewerFolder===viewerFolder)))
 if(settings){browserView=null;browserNavigation++;return}
 if(workspaceStorage?.paged){
  if(!$('#browserDetail').hidden&&lightboxMode==='browser')return
  if(!reset&&browserDirty&&!$('#browserRefresh').hidden&&browserView?.params.folder===viewerFolder)return
  return switchBrowserQuery(reset)
 }
 let catalog=browserCatalog(),query=$('#browserSearch').value.trim().toLowerCase(),sort=$('#browserSort').value;
 browserItems=catalog.filter(i=>(viewerFolder==='all'||i.folder===viewerFolder)&&(!query||(browserName(i)+' '+i.name+' '+i.prompt+' '+Object.values(i.fields).join(' ')).toLowerCase().includes(query)));
 browserItems.sort((a,b)=>sort==='name'?browserName(a).localeCompare(browserName(b),undefined,{numeric:true}):sort==='oldest'?a.order-b.order:b.order-a.order);
 document.querySelectorAll('[data-viewer-folder]').forEach(b=>{let folder=b.dataset.viewerFolder;b.setAttribute('aria-pressed',String(folder===viewerFolder));b.querySelector('.folder-count').textContent=(folder==='all'?catalog.length:catalog.filter(i=>i.folder===folder).length).toLocaleString()});
 $('#browserPath').textContent='Images'+(viewerFolder==='all'?'':' / '+viewerFolder);
 $('#browserCount').textContent=browserItems.length.toLocaleString()+' image'+(browserItems.length===1?'':'s');
 if(reset)$('#browserScroll').scrollTop=0;
 browserRendered='';layoutBrowser();
}
function layoutBrowser(){
 if(appView!=='viewer'||viewerFolder==='settings')return;
 let box=$('#browserScroll'),width=box.clientWidth;
 if(!width)return;
 browserColumns=Math.max(1,Math.floor((width-10+4)/(Number($('#browserDensity').value)+4)));
 let thumbWidth=(width-10-4*(browserColumns-1))/browserColumns;
 browserRowHeight=Math.round(thumbWidth*.72)+23;
 let totalRows=Math.ceil(browserItems.length/browserColumns),height=totalRows*browserRowHeight+6;
 $('#browserSpace').style.height=height+'px';$('#browserSpace').hidden=!browserItems.length;$('#browserEmpty').hidden=!!browserItems.length;
 $('#browserWindow').style.gridTemplateColumns='repeat('+browserColumns+', minmax(0,1fr))';
 $('#browserWindow').style.setProperty('--thumb-height',(browserRowHeight-4)+'px');
 browserRendered='';drawBrowserWindow();
}
function scheduleBrowserWindow(){if(!browserFrame)browserFrame=requestAnimationFrame(()=>{browserFrame=0;drawBrowserWindow()})}
function drawBrowserWindow(){
 if(appView!=='viewer'||viewerFolder==='settings')return;
 let box=$('#browserScroll'),windowEl=$('#browserWindow'),n=browserItems.length,rows=Math.ceil(n/browserColumns);
 let first=Math.max(0,Math.floor(box.scrollTop/browserRowHeight)-3),last=Math.min(rows,Math.ceil((box.scrollTop+box.clientHeight)/browserRowHeight)+3);
 let start=first*browserColumns,end=Math.min(n,last*browserColumns),key=[start,end,browserColumns,viewerItem?.id].join(':');
 if(browserRendered!==key){browserRendered=key;windowEl.style.top=(first*browserRowHeight+3)+'px';
 if(browserView)loadBrowserRows(start,end)
 const old=new Map(Array.from(windowEl.children,b=>[b.dataset.browserIndex,b]))
 const nodes=[]
 for(let i=start;i<end;i++){
  const item=browserItems[i],existing=old.get(String(i))
  if(item&&existing?.dataset.image===item.id&&!existing.classList.contains('thumb-missing')){nodes.push(existing);continue}
  const b=document.createElement('button')
  b.type='button';b.className='browser-thumb';b.dataset.browserIndex=i
  if(!item){b.disabled=true;b.setAttribute('aria-label','Loading image')}
  else{
   b.dataset.image=item.id
   b.setAttribute('aria-label',browserName(item))
   const img=document.createElement('img'),label=document.createElement('span')
   img.alt='';img.decoding='async'
   const row=Math.floor(i/browserColumns)
   img.fetchPriority=row>=Math.floor(box.scrollTop/browserRowHeight)&&row<Math.ceil((box.scrollTop+box.clientHeight)/browserRowHeight)?'high':'low'
   img.src=browserView?'/thumb-'+item.file+(item.decoded?'-latent':''):viewerSrc(item)
   img.onerror=()=>{b.classList.add('thumb-missing');label.textContent='Preview unavailable'}
   label.textContent=browserName(item);b.append(img,label)
  }
  nodes.push(b)
 }
 const wanted=new Set(nodes)
 for(const b of old.values())if(!wanted.has(b))b.remove()
 nodes.forEach((b,i)=>{
  b.setAttribute('aria-selected',String(!!viewerItem&&b.dataset.image===viewerItem.id))
  if(windowEl.children[i]!==b)windowEl.insertBefore(b,windowEl.children[i]||null)
 })
 }
 let max=Math.max(0,box.scrollHeight-box.clientHeight),jump=$('#browserJump');jump.max=max;jump.value=box.scrollTop;jump.disabled=max===0;
 let visibleFirst=n?Math.min(n,Math.floor(box.scrollTop/browserRowHeight)*browserColumns+1):0;
 let visibleLast=Math.min(n,Math.ceil((box.scrollTop+box.clientHeight)/browserRowHeight)*browserColumns);
 $('#browserPosition').textContent=(n?visibleFirst.toLocaleString()+'–'+visibleLast.toLocaleString():'0')+' / '+n.toLocaleString();
}
$('#browserScroll').addEventListener('scroll',scheduleBrowserWindow,{passive:true});
$('#browserJump').oninput=e=>{$('#browserScroll').scrollTop=Number(e.target.value);scheduleBrowserWindow()};
$('#browserWindow').onclick=e=>{let b=e.target.closest('[data-browser-index]');if(b)selectBrowserItem(browserItems[Number(b.dataset.browserIndex)])};
$('#browserClose').onclick=browserCloseDetail;
bindPopoutBackdrop($('#browserDetail'),browserCloseDetail);
$('#browserSearch').oninput=()=>{browserCloseDetail();clearTimeout(browserSearchTimer);browserSearchTimer=setTimeout(()=>buildBrowserItems(true),200)};
$('#browserSort').onchange=()=>buildBrowserItems(true);
$('#browserDensity').onchange=()=>{let box=$('#browserScroll'),index=Math.floor(box.scrollTop/browserRowHeight)*browserColumns;layoutBrowser();box.scrollTop=Math.floor(index/browserColumns)*browserRowHeight;scheduleBrowserWindow()};
if(typeof ResizeObserver!=='undefined')new ResizeObserver(()=>{if(appView==='viewer')layoutBrowser()}).observe($('#browserScroll'));
document.addEventListener('keydown',e=>{if($('#browserDetail').hidden)return;if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();moveLightbox(e.key==='ArrowLeft'?-1:1)}});
function viewerMetadataText(item,mode){
 let f={...item.fields},hasHires=!!(f['Hires upscale']||f['Hires steps']);
 if(mode==='txt2img'||mode==='img2img'){delete f['Timeline Img2img'];delete f['Timeline Resize']}
 if(mode==='txt2img'){delete f['Img2img denoising strength'];if(!hasHires)delete f['Denoising strength']}
 if(mode==='img2img'){if(hasHires)f['Img2img denoising strength']=item.strength;else f['Denoising strength']=item.strength}
 return (mode==='txt2img'||mode==='img2img'?stripImgSource(item.prompt):item.prompt)+'\nNegative prompt: '+item.negative+'\n'+Object.entries(f).map(([k,v])=>k+': '+(/[,"\n\\]/.test(String(v))?JSON.stringify(String(v)):v)).join(', ');
}
let viewerImportBusy=false
function syncViewerLocks(){
 for(let id of ['viewerToTxt','viewerToImg','viewerRemoveGallery'])$('#'+id).disabled=running||liveLock||decodingNow||viewerImportBusy;
}
function renderViewer(){buildBrowserItems();syncViewerLocks();requestAnimationFrame(layoutBrowser)}
async function replaySource(text){
 const ref=importReferences(text).find(r=>r.kind==='img')
 if(!ref)return {source:null}
 if(!ref.key)return {source:null,warning:'Original img2img input is not recorded. Attach it before Resume.'}
 try{return {source:await resolveInput(ref)}}
 catch{return {source:null,warning:'Original img2img input is unavailable. Attach it before Resume.'}}
}
async function importViewerImage(mode){
 if(running||liveLock||decodingNow||viewerImportBusy||!viewerItem)return
 const item=viewerSelected(),origin=branchID
 viewerImportBusy=true;syncViewerLocks()
 try{
  const text=viewerMetadataText(item,mode==='img2img'?'img2img':undefined)
  const {source,warning}=mode==='img2img'
   ?{source:{name:item.name,width:item.width,height:item.height,data:viewerSrc(item,true)}}
   :await replaySource(text)
  if(viewerItem!==item||branchID!==origin)return
  const draft=importReplayDraft(text,source,item.name||'Imported')
  repaint();browserCloseDetail();setAppView(mode==='img2img'||warning?'img2img':'generate')
  if(warning)failLive(Error(warning))
  return draft
 }catch(e){failLive(e)}
 finally{viewerImportBusy=false;syncViewerLocks()}
}
async function importGalleryRecipe(id){
 const item=gallery.find(g=>g.id===id),origin=branchID
 if(!item?.spec?.render||!item.spec.metadata||running||liveLock||decodingNow||viewerImportBusy)return
 viewerImportBusy=true
 try{
  const text=item.spec.metadata,{source,warning}=await replaySource(text)
  if(branchID!==origin||!gallery.includes(item))return
  const draft=importReplayDraft(text,source,item.name||item.branch||'Imported')
  repaint();browserCloseDetail();setAppView(warning?'img2img':'generate')
  if(warning)failLive(Error(warning))
  return draft
 }catch(e){failLive(e)}
 finally{viewerImportBusy=false;syncViewerLocks()}
}
function openBrowserFolder(folder){
 browserScrollByFolder[viewerFolder]=$('#browserScroll').scrollTop
 viewerFolder=folder
 browserCloseDetail()
 clearTimeout(browserSearchTimer)
 buildBrowserItems(true)
 if(browserView&&browserView.version==null)browserView.restore=browserScrollByFolder[folder]||0
 else $('#browserScroll').scrollTop=browserScrollByFolder[folder]||0
 scheduleBrowserWindow()
}
document.querySelectorAll('[data-viewer-folder]').forEach(b=>b.onclick=()=>openBrowserFolder(b.dataset.viewerFolder))
$('#browserSettingsTab').onclick=()=>openBrowserFolder('settings')
document.querySelectorAll('[data-index-folder]').forEach(b=>b.onclick=()=>indexBrowserFolders(b.dataset.indexFolder))
async function indexBrowserFolders(target){
 if(indexingFolders)return
 const status=$('#browserIndexStatus'),buttons=document.querySelectorAll('[data-index-folder]')
 const results=[]
 indexingFolders=true
 buttons.forEach(b=>b.disabled=true)
 try{
  for(const folder of target==='all'?['txt2img','img2img','saved']:[target]){
   const progress=message=>status.textContent=[...results,folder+' · '+message].join('\n')
   try{
    progress('Scanning on PC…')
    let job=await browserRequest({action:'browserIndex',folder})
    while(!job.done){
     progress(job.found?job.remaining+' left · '+job.added+' added':'Scanning on PC…')
     await new Promise(resolve=>setTimeout(resolve,700))
     job=await browserRequest({action:'browserStatus',folder})
    }
    if(job.error)throw Error(job.error)
    results.push(folder+' · '+job.found+' found, '+job.added+' added, '+job.skipped+' skipped')
   }catch(error){results.push(folder+' · '+error.message)}
   invalidateBrowser()
  }
 }finally{
  status.textContent=results.join('\n')
  buttons.forEach(b=>b.disabled=false)
  indexingFolders=false
 }
}
$('#viewerToTxt').onclick=()=>importViewerImage('recipe');
$('#viewerToImg').onclick=()=>importViewerImage('img2img');
$('#viewerRemoveGallery').onclick=()=>removeGalleryImage(lightboxGallery[lightboxIndex]?.id)
let gallerySaveTimer;
$('#galleryContext3').onclick=()=>pkgDialog();
$('#gallerySave').onclick=async()=>{
 const spec=paintedPreviewSpec
 if(!spec?.record)return failLive(Error('Generate or select a preview before saving.'))
 const id=spec.record,decoded=!!spec.decoded,b=$('#gallerySave'),label=$('#gallerySaveText'),status=$('#gallerySaveStatus')
 if(b.disabled)return
 clearTimeout(gallerySaveTimer);b.disabled=true;b.classList.remove('is-saved');label.textContent='Saving…';status.textContent='Saving to Forge Neo Favorites.'
 try{
  const result=await apiLive({action:'saveFavorite',id,decoded})
  if(!result?.filename)throw Error('Save was not confirmed. Restart Forge to load the updated bridge.')
  addToBrowser(id,'saved',decoded,{...spec,format:result.format})
  persistSaves()
  void b.offsetWidth;b.classList.add('is-saved');label.textContent='Saved';status.textContent='Saved to Favorites: '+result.filename
  gallerySaveTimer=setTimeout(()=>{b.classList.remove('is-saved');label.textContent='Save';status.textContent='';b.disabled=false},1100)
 }catch(e){label.textContent='Save';status.textContent='Save failed.';b.disabled=false;failLive(e)}
};

function galleryRun(item){
 if(remoteId&&remoteAnchor===item.id)return {id:remoteId,branchID,status:remoteStatus}
 return [...backgroundRuns.values()].find(j=>j.anchor===item.id)
}
function galleryDuplicable(item){return isStartingSlot(item)||galleryRestorable(item)}
function duplicateGalleryImage(id,{working=false}={}){
 const item=gallery.find(g=>g.id===id)
 if(remoteSubmitting&&isStartingSlot(item)){duplicateAfterSubmit=id;return}
 if(!galleryDuplicable(item))return failLive(Error('This preview has no restorable checkpoint.'))
 if(!leaveEditor())return
 // An unsent copy may have been edited since its slot was created.
 const draft=item.pending&&!galleryRun(item)&&workspaceTabs.find(t=>t.id===item.branchTab)?.state
 const useDraft=draft&&!draft.cursor&&!draft.config._live&&draft.config.generationId===item.state.config.generationId
 const useWorking=working&&canSaveDockCheckpoint()&&!item.pending&&item.spec.record===config._live.id&&item.state.config.generationId===config.generationId
 const state=useWorking?takeSnapshot():copyState(useDraft?draft:item.state),branch=uid(),name=nextTabName((item.name||state.branchName||'Checkpoint')+' · copy')
 state.branchID=branch;state.branchName=name;state.config.parallelGallery=true
 if(item.pending){
  state.config.generationId=uid()+uid()
  delete state.config.waitForPreview
  state.paused=false;state.previewSpec=null
  const tab={id:branch,name,state}
  workspaceTabs.push(tab);loadTabState(tab)
  const duplicate=addStartingSlot()
  scheduleRemotePoll()
  return duplicate
 }
 state.paused=state.activeStep<state.total||!!state.paused
 if(!useWorking||state.previewSpec?.record!==item.spec.record)state.previewSpec=copyState(item.spec)
 const cp={id:uid(),ownerTabId:branch,name,created:Date.now(),state}
 checkpoints.unshift(cp)
 const tab={id:branch,name,state,checkpointId:cp.id}
 workspaceTabs.push(tab)
 const duplicate=galleryFromCheckpoint(cp,{select:true})
 if(duplicate){duplicate.branchTab=branch;duplicate.unread=false;storeGallery()}
 loadTabState(tab,{skipPause:true})
 scheduleRemotePoll()
 return duplicate
}
function openGalleryMenu(anchor,id){
 const item=gallery.find(g=>g.id===id)
 if(!item)return
 closeDockMenu();const menu=$('#dockMenu');dockMenuAnchor=anchor;anchor.setAttribute('aria-expanded','true')
 menu.innerHTML='<div class="dock-menu-caption">'+esc(item.name||item.branch||'Checkpoint')+'</div><button type="button" role="menuitem" data-gallery-duplicate '+(galleryDuplicable(item)?'':'disabled')+'>Duplicate</button>'+
  (item.spec?.render&&item.spec.metadata?'<button type="button" role="menuitem" data-gallery-import '+(running||liveLock||decodingNow?'disabled':'')+'>Import recipe</button>':'')
 positionDockMenu(anchor,'above')
 menu.querySelector('[data-gallery-duplicate]').onclick=()=>{closeDockMenu();duplicateGalleryImage(id)}
 const replay=menu.querySelector('[data-gallery-import]')
 if(replay)replay.onclick=()=>{closeDockMenu();importGalleryRecipe(id)}
}
async function selectGallery(id,{keepViewer=false}={}){
 const item=gallery.find(g=>g.id===id)
 if(!item)return
 const job=galleryRun(item),owner=job?.branchID||item.branchTab||item.state?.branchID
 if(owner&&workspaceTabs.some(t=>t.id===owner&&tabSeed(t)===itemSeed(item))){
  if(owner!==branchID)chooseTab(owner)
  if(owner!==branchID)return
  if(item.unread){item.unread=false;storeGallery()}
  if(job||item.pending){gallerySelected=item.id;renderGallery();return}
  if(running||liveLock)return keepViewer?null:openGalleryImage(id)
  return restoreGalleryImage(id,{keepViewer})
 }
 if(running||liveLock)return keepViewer?null:openGalleryImage(id)
 if(item.unread){item.unread=false;storeGallery()}
 return restoreGalleryImage(id,{keepViewer})
}
let latestGalleryId=null,renderedGallery=''
function renderGallery(){
 updateNewCheckpoint();renderWorkspaceTabs()
 const items=config.editDraft?[]:seedGallery(),root=$('#galleryList'),latest=items[0]?.id??null,scroll=root.scrollLeft,atEnd=root.scrollWidth-root.clientWidth-scroll<8
 const html=items.length?items.slice().reverse().map(g=>{
  const thumb=g.pending?g.thumbnail:null
  const src=g.imageMissing?null:thumb?imagePath(thumb.record,false,thumb.format):g.src
  const job=galleryRun(g),status=job?.status==='queued'?'Queued':job?'Generating':'',title=(g.imageMissing?'Image unavailable · ':thumb?'Live preview · ':g.pending?'Starting settings · ':galleryRestorable(g)?'Restore ':'View ')+(g.name||g.branch)+' · step '+(thumb?.step??g.spec.step)+(status?' · '+status:'')+(g.unread?' · Unread':'')
  return '<button class="gallery-thumb '+(g.pending?'pending ':'')+(g.id===gallerySelected?'selected ':'')+(g.unread?'unread ':'')+(job?'job-active':'')+'" data-gallery="'+esc(g.id)+'" title="'+esc(title)+'" aria-pressed="'+String(g.id===gallerySelected)+'" aria-label="'+esc(title)+'" aria-haspopup="menu" aria-expanded="false">'+(src?'<img src="'+esc(src)+'" alt="">':g.imageMissing?'Missing':'')+(g.checkpointId?'<span class="gallery-cp-mark" aria-hidden="true">◆</span>':'')+(job?'<span class="gallery-job-mark '+(job.status==='queued'?'queued':'')+'" aria-hidden="true">'+(job.status==='queued'?'◷':'↻')+'</span>':'')+'</button>'
 }).join(''):'<span class="gallery-empty">No checkpoints or renders yet</span>'
 if(html!==renderedGallery){
  renderedGallery=html;root.innerHTML=html
  root.querySelectorAll('[data-gallery]').forEach(b=>bindDockHold(b,()=>selectGallery(b.dataset.gallery),()=>openGalleryMenu(b,b.dataset.gallery),'horizontal'))
 }
 if(latest!==latestGalleryId){latestGalleryId=latest;if(!items[0]?.unread||atEnd)root.scrollLeft=root.scrollWidth;else root.scrollLeft=scroll}
 else root.scrollLeft=scroll
}

function selectedCheckpointSource(){
 // A transient progress preview may clear gallerySelected while sampling.
 const id=remoteId?remoteAnchor||startingSlot({branchID,config})?.id:gallerySelected
 return id&&seedGallery().find(g=>g.id===id&&galleryDuplicable(g))
}
function updateNewCheckpoint(){
 $('#newCheckpointBtn').disabled=decodingNow||(!running&&!selectedCheckpointSource()&&!canSaveDockCheckpoint())
}
$('#newCheckpointBtn').onclick=()=>{
 const source=selectedCheckpointSource()
 if(canSaveDockCheckpoint()){
  // The editor may have changed since its gallery checkpoint was captured.
  // Clone the edited workspace, never the immutable historical recipe.
  if(source&&!source.pending&&source.spec.record===config._live.id&&source.state.config.generationId===config.generationId)
   return duplicateGalleryImage(source.id,{working:true})
  return createCheckpoint()
 }
 // During execution, the immutable selected checkpoint is safe to duplicate.
 if(source)return duplicateGalleryImage(source.id)
 if(running)failLive(Error('Wait for the first checkpoint or render to duplicate this run.'))
}


// Swipe naturally; holding still switches the entire strip to absolute scrollbar scrubbing.
function setupRemoteScroll(){
 const editor=$('#editorScroll'),strip=$('#remoteScroll'),track=$('#remoteScrollTrack'),thumb=$('#remoteScrollThumb');
 registerHoldControl(strip);
 let drag=null,animation=0,positionFrame=0;
 const maxScroll=()=>Math.max(0,editor.scrollHeight-editor.clientHeight);
 const clampTo=(v,min,max)=>Math.max(min,Math.min(max,v));
 function metrics(){
  let max=maxScroll(),height=track.clientHeight;
  let size=max?Math.min(height,Math.max(18,height*editor.clientHeight/editor.scrollHeight)):height;
  return {max,size,travel:Math.max(0,height-size)};
 }
 function update(){
  positionFrame=0;
  let {max,size,travel}=metrics(),pos=clampTo(editor.scrollTop,0,max),fraction=max?pos/max:0;
  thumb.style.height=size+'px';thumb.style.transform='translateY('+(fraction*travel)+'px)';
  strip.setAttribute('aria-valuenow',String(Math.round(fraction*100)));
  strip.setAttribute('aria-valuetext',Math.round(fraction*100)+'%');
  strip.setAttribute('aria-disabled',String(!max));
 }
 function scheduleUpdate(){if(!positionFrame)positionFrame=requestAnimationFrame(update)}
 function cancelGlide(){if(animation)cancelAnimationFrame(animation);animation=0}
 function glide(v){
  if(Math.abs(v)<.06||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  let last=performance.now();
  function frame(now){
   let dt=Math.min(40,now-last);last=now;
   let max=maxScroll(),next=clampTo(editor.scrollTop+v*dt,0,max);
   editor.scrollTop=next;v*=Math.exp(-dt/240);
   if(Math.abs(v)>.035&&next>0&&next<max)animation=requestAnimationFrame(frame);else animation=0;
  }
  animation=requestAnimationFrame(frame);
 }
 const holdMs=300,slop=6;
 function scrub(y){
  if(!drag)return;
  let {max,travel}=metrics(),rect=track.getBoundingClientRect();
  if(travel)editor.scrollTop=clampTo((y-rect.top-drag.grabOffset)/travel,0,1)*max;
  scheduleUpdate();
 }
 function activateScrub(){
  if(!drag||drag.mode!=='pending')return;
  drag.mode='scrub';drag.velocity=0;
  let {size,travel,max}=metrics(),trackTop=track.getBoundingClientRect().top;
  let thumbTop=(max?editor.scrollTop/max:0)*travel,local=drag.lastY-trackTop;
  // A hold on the indicator grabs it in place; elsewhere jump the indicator to the finger.
  drag.grabOffset=drag.onThumb?clampTo(local-thumbTop,0,size):size/2;
  strip.classList.add('is-scrubbing');
  scrub(drag.lastY);
 }
 strip.addEventListener('pointerdown',e=>{
  if(!e.isPrimary||e.button!==0||!maxScroll())return;
  cancelGlide();e.preventDefault();
  drag={id:e.pointerId,mode:'pending',onThumb:e.target===thumb,lastY:e.clientY,startY:e.clientY,startX:e.clientX,position:editor.scrollTop,lastTime:performance.now(),velocity:0};
  drag.hold=setTimeout(activateScrub,holdMs);
  strip.setPointerCapture(e.pointerId);strip.classList.add('is-dragging');
 });
 strip.addEventListener('pointermove',e=>{
  if(!drag||e.pointerId!==drag.id)return;
  e.preventDefault();
  let now=performance.now(),dy=e.clientY-drag.lastY,dt=Math.max(1,now-drag.lastTime);
  if(drag.mode==='pending'){
   if(Math.hypot(e.clientX-drag.startX,e.clientY-drag.startY)<slop){drag.lastY=e.clientY;return}
   clearTimeout(drag.hold);drag.mode='swipe';dy=e.clientY-drag.startY;
  }
  if(drag.mode==='scrub'){scrub(e.clientY)}
  else{drag.position=clampTo(drag.position-dy,0,maxScroll());editor.scrollTop=drag.position;drag.velocity=.35*drag.velocity+.65*clampTo(-dy/dt,-5,5)}
  drag.lastY=e.clientY;drag.lastTime=now;
 });
 function finish(e,allowGlide){
  if(!drag||e.pointerId!==drag.id)return;
  let d=drag;clearTimeout(d.hold);drag=null;strip.classList.remove('is-dragging','is-scrubbing');
  if(strip.hasPointerCapture(e.pointerId))strip.releasePointerCapture(e.pointerId);
  if(allowGlide&&d.mode==='swipe'&&performance.now()-d.lastTime<100)glide(d.velocity);
 }
 strip.addEventListener('pointerup',e=>finish(e,true));strip.addEventListener('pointercancel',e=>finish(e,false));strip.addEventListener('lostpointercapture',e=>finish(e,false));
 strip.addEventListener('wheel',e=>{if(!maxScroll())return;e.preventDefault();cancelGlide();editor.scrollTop+=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?editor.clientHeight:1)},{passive:false});
 strip.addEventListener('keydown',e=>{
  let step={ArrowUp:-40,ArrowDown:40,PageUp:-editor.clientHeight*.9,PageDown:editor.clientHeight*.9,Home:-maxScroll(),End:maxScroll()}[e.key];
  if(step==null)return;e.preventDefault();cancelGlide();editor.scrollTop+=step;
 });
 editor.addEventListener('scroll',scheduleUpdate,{passive:true});
 editor.addEventListener('pointerdown',cancelGlide,{passive:true});editor.addEventListener('wheel',cancelGlide,{passive:true});
 $('.app-tabs').addEventListener('pointerdown',cancelGlide,{passive:true});
 $('.dock-nav').addEventListener('pointerdown',cancelGlide,{passive:true});
 if(typeof ResizeObserver!=='undefined'){let observer=new ResizeObserver(scheduleUpdate);observer.observe(editor);observer.observe(editor.querySelector('.shell'));observer.observe(track)}
 window.addEventListener('resize',scheduleUpdate,{passive:true});
 document.addEventListener('visibilitychange',()=>{if(document.hidden)cancelGlide()});
 update();
}
function setupDockCollapse(){
 const dock=$('.generation-dock'),inner=$('#dockInner'),gallery=$('#galleryList')
 const up=$('#dockExpand'),down=$('#dockReduce')
 let size=0,galleryPosition=1
 function step(delta){
  const next=size+delta
  if(next < -1 || next > 1)return
  size=next
  const collapsed=size===-1,expanded=size===1
  const range=gallery.scrollWidth-gallery.clientWidth
  if(range>0)galleryPosition=range-gallery.scrollLeft<8?1:gallery.scrollLeft/range
  closeDockMenu()
  dock.classList.toggle('dock-collapsed',collapsed)
  dock.classList.toggle('dock-expanded',expanded)
  inner.inert=collapsed
  up.disabled=expanded
  down.disabled=collapsed
  up.title=collapsed?'Show lower pane':'Expand lower pane'
  down.title=expanded?'Restore lower pane':'Collapse lower pane'
  up.setAttribute('aria-label',up.title)
  down.setAttribute('aria-label',down.title)
  if(!collapsed)gallery.scrollLeft=galleryPosition*Math.max(0,gallery.scrollWidth-gallery.clientWidth)
  dock.scrollTop=0
  updateViewport()
 }
 up.onclick=()=>step(1)
 down.onclick=()=>step(-1)
 for(const button of [up,down]){
  button.addEventListener('keydown',event=>{
   if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return
   event.preventDefault()
   step(event.key==='ArrowUp'?1:-1)
   if(button.disabled)(button===up?down:up).focus()
  })
 }
}
setupDockCollapse();
setupRemoteScroll();

$('#masterPrompt').addEventListener('scroll',updatePromptLabel);
$('#masterPrompt').addEventListener('input',()=>{if(running)return;let key=currentMasterKey();config.master[key]=$('#masterPrompt').value;recompileFuture(null,false,true);scheduleWorkspaceSave()});
function finishPromptEdit(){
 if(retryingPromptFocus||running||$('#masterPrompt').readOnly)return
 commitPromptField()
 const key=currentMasterKey()
 if(key==='positive'){
  try{applyHiresTags(config.master.positive);rebuildPackages();syncTagNodes();recompileFuture()}catch(e){failLive(e)}
 }else if(isHiresKey(key)&&config.master[key]==null)renderPackages()
}
$('#masterPrompt').addEventListener('blur',finishPromptEdit)
for(const which of ['negative','hires']){
 const button=$('#'+which+'Mode'),field=$('#masterPrompt')
 // Avoid dismissing the keyboard and moving the button before click.
 button.onpointerdown=e=>{
  if(e.button===0&&editablePrompt(field)&&promptKeyboardVisible())e.preventDefault()
 }
 button.onclick=e=>{
  const focused=document.activeElement===field
  if(focused&&editablePrompt(field))finishPromptEdit()
  changePromptMode(which)
  // Explicit user gestures only. Restoring tabs/settings never requests focus.
  if(!editablePrompt(field)||(!focused&&!isHiresKey(currentMasterKey())))return
  if(document.activeElement!==field)field.focus({preventScroll:true})
  else if(!promptKeyboardVisible()&&(e?.pointerType==='touch'||matchMedia('(pointer: coarse)').matches))
   retryPromptFocus(field)
 }
}
$('#hiresEnabled').addEventListener('click',e=>e.stopPropagation());
$('.hirescheck').addEventListener('click',e=>e.stopPropagation());
$('#hiresEnabled').addEventListener('change',e=>{setHiresEnabled(e.target.checked);e.target.checked=stages.length>1});
$('#extendBtn').onclick=()=>{
 if(liveLock||config._live?.sigma!==0)return
 const st=stages[activeStage]
 dialog('<div class="sectionhead"><h2>Add denoising steps</h2></div><label>Steps<input id="extraSteps" type="number" min="1" max="300" value="5"></label><p>Reintroduce noise from the end of this pass and denoise back to zero.</p><div class="actions"><button id="save">Append</button></div>')
 $('#save').onclick=()=>{
  const n=Number($('#extraSteps').value)
  if(!Number.isInteger(n)||n<1||n>300)return
  const target=Math.max(0,st.steps-n)
  st.nodes.push({id:uid(),type:'noise',at:st.steps,clock:'scheduler',mode:'exact',target:String(target),recovery:'custom',added:n})
  $('#dialog').close();recompileFuture();persistSaves()
 }
}
bindDockHold($('#newBtn'),()=>startNew(),manyDialog);$('#hiresNow').onclick=hiresNow;
$('#checkpointBtn').onclick=checkpointDialog;$('#addBtn').onclick=()=>nodeDialog();$('#liveMessage').onclick=()=>$('#liveMessage').hidden=true;$('#runBtn').onclick=run;$('#collapsedRunBtn').onclick=run;$('#renderBtn').onclick=manualDecode;
$('#resetBtn').onclick=()=>{
 // A mobile button tap doesn't necessarily blur the prompt. Finish the
 // current edit here so the next tap can start editing in its own gesture.
 releasePromptFocus()
 archiveCurrent();resetRun();config.generationId=uid()+uid();delete config.waitForPreview;draw();repaint()
}

async function refreshMemory(){
 const revision=galleryRevision
 const {records,images=[]}=await imageInventory(),list=$('#memoryList')
 if(!running&&!liveLock&&!backgroundRuns.size&&revision===galleryRevision)reconcileImages(records,images)
 $('#memoryCount').textContent='Forge memory · '+records.length+'/96'
 list.replaceChildren()
 const protectedIds=new Set(protectedRecords())
 for(const r of records.slice().reverse()){
  const row=document.createElement('div'),link=document.createElement('a'),del=document.createElement('button')
  link.href=imagePath(r.id,false,r.format,true);link.download=r.id+'.'+imageFormat(r.format)
  link.textContent='Step '+r.step+' · σ '+r.sigma.toFixed(3)+' · '+r.id.slice(0,6)
  del.textContent='Delete'
  del.disabled=running||backgroundRuns.size>0||protectedIds.has(r.id)
  del.onclick=async()=>{
   if(!confirm('Remove this state from Forge memory? Any checkpoints or tabs using it will expire.'))return
   try{
    await apiLive({action:'delete',id:r.id})
    await refreshMemory()
   }catch(e){failLive(e)}
  }
  row.append(link,del);list.append(row)
 }
}

async function imageInventory(){
 const state=await apiLive()
 if(state.output_error&&!state.disk_outputs)throw Error(state.output_error)
 if(!state.disk_outputs)return state
 // Ask for the workspace history once, keeping progress polling responses small.
 const ids=[...new Set([...gallery.map(g=>g.thumbnail?.record??g.spec.record),...viewerSamples.map(x=>x.file)].filter(id=>id?.length===32))]
 if(ids.length){
  const saved=await apiLive({action:'savedImages',ids})
  state.images=[...(state.images||[]),...saved.images]
 }
 return state
}
function reconcileImages(records,images=[]){
 const latents=new Set(records.map(r=>r.id))
 const ids=new Set([...latents,...images.filter(r=>r.decoded===undefined).map(r=>r.id)])
 const saved=new Set(images.map(r=>r.id+':'+!!r.decoded))
 const exists=(id,decoded)=>ids.has(id)||saved.has(id+':'+!!decoded)
 // A transiently unavailable output folder must never erase the durable catalog.
 missingBrowser.clear()
 for(const item of viewerSamples)if(!exists(item.file,item.decoded))missingBrowser.add(browserKey(item))
 // A missing image is not permission to erase its saved recipe.
 for(const item of gallery){
  if(item.pending&&item.thumbnail&&!exists(item.thumbnail.record,false))delete item.thumbnail
  if(!item.pending)item.imageMissing=!exists(item.spec.record,item.spec.decoded)
  if(galleryState(item))item.latentAvailable=latents.has(item.spec.record)
 }
 expiredLatents.clear()
 for(const id of protectedRecords())if(!latents.has(id))expiredLatents.add(id)
 if(expiredSelection())uiState()
 if(!gallery.some(g=>g.id===gallerySelected))gallerySelected=null
 storeGallery()
 renderGallery()
 if(appView==='viewer')renderViewer()
}
$('#parsePrompt').onclick=()=>$('#importBtn').click()
async function startTimeline(){
 const panes=[$('.editor-pane'),$('.generation-dock')]
 for(const pane of panes)pane.inert=true
 const message=$('#liveMessage')
 message.hidden=false;message.textContent='Loading PC workspace…'
 try{
  workspaceStorage=await TimelineStorage.open()
  const state=await workspaceStorage.load()
  gallery=state.gallery
  savedTabId=loadSaves(state.saves)
  restoreBrowser(state)
  importMeta(blankMetadata);repaint();workspaceReady=true
  if(workspaceTabs.length)loadTabState(workspaceTabs.find(t=>t.id===savedTabId)||workspaceTabs[0])
  else syncActiveTab()
  migrateGalleryCheckpoints();renderWorkspaceTabs();updateDockControls();setAppView('generate')
  $('#renameTab').onclick=renameWorkspaceTab
  if(matchMedia('(max-width:720px)').matches)document.querySelector('.checkpoints').open=false
  applyPanelPrefs()
  workspaceStorage.finishMigration(state)
  window.addEventListener('pagehide',persistSaves)
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')persistSaves()})
  workspaceLoading=false
  for(const pane of panes)pane.inert=false
  message.hidden=true
 }catch(error){
  workspaceLoading=true
  message.hidden=false
  message.textContent='Workspace unavailable. '+error.message+' Tap to retry.'
  message.onclick=()=>location.reload()
  throw error
 }
 const initialGalleryRevision=galleryRevision
 imageInventory().then(s=>{if(!running&&!liveLock&&!backgroundRuns.size&&galleryRevision===initialGalleryRevision)reconcileImages(s.records,s.images||[])}).catch(failLive)

 try{
  const links=JSON.parse(localStorage.getItem(RUN_LINKS)||'[]')
  for(const j of links){if(j.id&&j.branchID)backgroundRuns.set(j.id,{...j,offset:0,ready:false})}
  if(backgroundRuns.size){attachBranchRun(branchID);if(!remoteId)rememberRun(null)}
  else remoteId=localStorage.getItem(RUN_KEY)
 }catch{}
 migrateSeedTabs();persistSaves();renderGallery()
 if(remoteId){liveLock=running=true;renderPackages();configUI();renderTimeline();uiState()}
 document.addEventListener('visibilitychange',()=>{if(!document.hidden)scheduleMany(0)})
 window.addEventListener('online',()=>scheduleMany(0))
 scheduleMany(0)
 window.addEventListener('pageshow',reconnectTimeline)
 window.addEventListener('online',reconnectTimeline)
 document.addEventListener('visibilitychange',reconnectTimeline)
 reconnectTimeline()
 window.addEventListener('online',()=>{if(workspaceError)persistSaves()})
}
const timelineReady=startTimeline()
timelineReady.catch(error=>console.error('Timeline workspace startup failed',error))
