'use strict'
const $=id=>document.getElementById(id)
if(location.hash.length>1){
  sessionStorage.session=location.hash.slice(1)
  history.replaceState(null,'','/')
}
const fields=['prompt','negative_prompt','cfg_scale','width','height','seed','steps','sampler_name','scheduler']
const numeric=['width','height','seed','steps','cfg_scale']
let records=[], current=null, job={}, online=false, busy=false, pending=false, lastJob, message='', lastSignature=''
const urls=new Map()
async function request(path,data){
  const res=await fetch('/'+path,{method:data?'POST':'GET',headers:{'X-Session':sessionStorage.session||'','Content-Type':'application/json'},body:data?JSON.stringify(data):undefined})
  if(!res.ok){
    const err=await res.json().catch(()=>({}))
    throw Error(err.detail||'Forge bridge error '+res.status)
  }
  return path==='state'||data?res.json():res.blob()
}
function config(){
  return Object.fromEntries(fields.map(k=>[k,numeric.includes(k)?Number($(k).value):$(k).value]))
}
function load(c){fields.forEach(k=>$(k).value=c[k])}
function select(r){
  current=r
  message=''
  if(r) load(r.config)
  $('stop').max=$('steps').value
  $('stop').value=r?r.config.steps:Math.floor(Number($('steps').value)/2)
  $('image').hidden=!r
  $('empty').hidden=!!r
  if(r) $('image').src=urls.get(r.id)
  else $('image').removeAttribute('src')
  lastSignature=''
  draw()
}
function branches(){
  const sig=JSON.stringify([records.map(r=>r.id),current?.id,busy,pending])
  if(sig===lastSignature)return
  lastSignature=sig
  $('branches').replaceChildren()
  const finals=[]
  records.forEach((r,i)=>{
    const b=document.createElement('button'),pic=document.createElement('img'),label=document.createElement('span')
    pic.src=urls.get(r.id)
    pic.alt=''
    label.innerText=(r.source?'#'+r.source+' → ':'')+'#'+r.number+' · '+r.step+'\nσ '+r.sigma.toFixed(3)
    b.append(pic,label)
    b.title=r.config.prompt
    b.classList.toggle('selected',r.id===current?.id)
    b.disabled=busy||pending
    b.onclick=()=>select(r)
    $('branches').append(b)
    if(r.step===r.config.steps)finals.push('#'+r.number+'  '+r.digest)
  })
  $('results').textContent='\n'+(finals.join('\n\n')||'Finish two runs to compare SHA-256 values.')
  if(finals.length>1)$('results').textContent+='\n\nLast two finals '+(finals.at(-1).split('  ')[1]===finals.at(-2).split('  ')[1]?'match exactly.':'differ.')
  const active=$('branches').querySelector('.selected')
  if(active)$('branches').scrollLeft=active.offsetLeft-$('branches').offsetLeft
}
function eventRow(step,title,kind=''){
  const row=document.createElement('div'),num=document.createElement('span'),text=document.createElement('div')
  row.className='node '+kind
  num.textContent=step
  text.textContent=title
  text.title=title
  row.append(num,text)
  $('events').append(row)
}
function draw(){
  const c=config(),total=c.steps||1,start=current?.step||0,done=start>=total
  const pos=busy?job.step:start
  $('stop').max=total
  $('stop').min=Math.min(start+1,total)
  const stop=Number($('stop').value)
  $('at').textContent=stop===total?'End':stop
  $('scale').textContent=c.cfg_scale
  $('position').textContent=pos+' / '+total
  $('progress').max=total
  $('progress').value=pos
  $('model').textContent=current?.model||'SDXL · txt2img'
  $('events').replaceChildren()
  for(const h of current?.history||[])eventRow(h.start,'CFG '+h.config.cfg_scale+' · '+h.config.prompt,'past text')
  if(current)eventRow(start,(done?'Final':'Checkpoint')+' · σ '+current.sigma.toFixed(4))
  if(!done){
    eventRow(start,'CFG '+c.cfg_scale+' · '+c.prompt,'text')
    if(stop<total)eventRow(stop,'Pause · preview + checkpoint')
    eventRow(total,'Render')
  }
  fields.forEach(k=>$(k).disabled=pending||busy||!!current&&!['prompt','negative_prompt','cfg_scale'].includes(k))
  $('stop').disabled=busy||pending||done
  $('run').disabled=!online||pending||job.state==='pausing'||(busy&&job.step>=job.stop)
  $('run').textContent=busy?(job.state==='pausing'?'Pausing…':job.step>=job.stop?'Decoding…':'Pause'):done?'Rerun':current?'Resume':'Generate'
  $('fresh').disabled=busy||pending
  $('save').disabled=!current
  $('remove').disabled=busy||pending||!current||!online
  $('connection').textContent=online?'● Forge connected':'○ Offline'
  $('connection').style.color=online?'var(--green)':'#ffb68a'
  $('status').textContent=message||(busy?'Running to step '+job.stop:current?(done?'Final image · rerun starts from zero using the displayed settings':'Paused · edit prompts or CFG, then resume to create a branch'):'Select a pause step or slide to End for an uninterrupted run')
  branches()
}
async function sync(){
  const state=await request('state')
  if(!online)message=''
  online=true
  const changed=lastJob!==state.job.id
  const wasBusy=busy
  job=state.job
  busy=['running','pausing'].includes(job.state)
  records=state.records
  for(const r of records)if(!urls.has(r.id))urls.set(r.id,URL.createObjectURL(await request(r.id)))
  for(const [id,url] of urls)if(!records.some(r=>r.id===id)){URL.revokeObjectURL(url);urls.delete(id)}
  if(current&&!urls.has(current.id))select(null)
  if(changed||wasBusy&&!busy){
    if(busy){select(records.find(r=>r.id===job.parent)||null);load(job.config);$('stop').value=job.stop}
    else if(job.state==='error')message=job.error
    else if(records.some(r=>r.id===job.id))select(records.find(r=>r.id===job.id))
  }
  lastJob=job.id
}
let polling
async function poll(){
  if(!pending){
    try{await sync()}catch(e){online=false;message=e.message}
    draw()
  }
}
async function command(data){
  pending=true;message='';draw()
  try{
    await polling
    await request('command',data)
    await sync()
  }catch(e){message=e.message}
  finally{pending=false;draw()}
}
$('negative').onclick=()=>{
  $('prompt').hidden=!$('prompt').hidden
  $('negative_prompt').hidden=!$('prompt').hidden
  $('negative').classList.toggle('selected',$('prompt').hidden)
  $('negative').previousElementSibling.textContent=$('prompt').hidden?'Negative prompt':'Prompt'
}
$('run').onclick=()=>{
  if(busy)return command({action:'pause',id:job.id})
  if(current?.step===config().steps){select(null);$('stop').value=$('steps').value}
  return command({action:'run',config:config(),parent:current?.id||null,stop:Number($('stop').value)})
}
$('fresh').onclick=()=>select(null)
$('remove').onclick=()=>command({action:'delete',id:current.id})
$('save').onclick=()=>{
  const a=document.createElement('a')
  a.href=urls.get(current.id)
  a.download='timeline-'+current.step+'-'+current.id.slice(0,6)+'.png'
  a.click()
}
for(const k of [...fields,'stop'])$(k).oninput=()=>{message='';draw()}
draw()
async function loop(){polling=poll();await polling;setTimeout(loop,busy?350:1600)}
loop()
