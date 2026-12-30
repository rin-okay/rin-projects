// Run from forge-timeline with node tests/audit.cjs. No network or GPU.
const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict')
const scaffold=fs.readFileSync('tests/timeline.js','utf8').split("require('../nodes/seed/node.js')")[0].split('\n').slice(1).join('\n')
const ctx=vm.createContext({assert,crypto,console,performance,structuredClone,setTimeout,clearTimeout,clearInterval,queueMicrotask,AbortController})
ctx.global=ctx
for (const src of [scaffold, "document.visibilityState='hidden'",fs.readFileSync('nodes/seed/node.js','utf8'),fs.readFileSync('app.js','utf8')]) vm.runInContext(src,ctx)
const run=vm.runInContext(`(async()=>{
 await timelineReady
 clearTimeout(manyTimer)
 const check=!!global.checkOnly
 const load=(tags,n=300)=>importMeta('tree '+tags+'\\nSteps: '+n+', Seed: 42, Size: 736x432, Sampler: Euler a')
 const median=a=>a.sort((a,b)=>a-b)[Math.floor(a.length/2)]
 load('<hr1fix:1.5:0.25:24:5>')
 for(let i=0;i<4;i++){
  const state=takeSnapshot()
  state.config.seed=String(i+1)
  state.branchID='b'+i
  const id='testjob'+i
  backgroundRuns.set(id,{id,branchID:state.branchID,status:'queued',state,ready:true,offset:0})
  workspaceTabs.push({id:state.branchID,state,name:'test'})
 }
 let saves=0,compiles=0,writes=0
 const oldCompile=compile,oldPersist=persistSaves,oldStorage=workspaceStorage
 compile=(...a)=>{compiles++;return oldCompile(...a)}
 persistSaves=()=>{saves++;return oldPersist()}
 workspaceStorage={save:async text=>{writes+=text.length}}
 workflowRequest=async d=>({status:'queued',log:[],revision:0,step:0})
 const tick=()=>pollBackground(watchVersion)
 for(let i=0;i<5;i++)await tick()
 saves=compiles=writes=0
 let timings=[]
 for(let i=0;i<40;i++){
  let a=performance.now();await tick();timings.push(performance.now()-a)
 }
 console.log('40 unchanged polls of 4 jobs',{saves,compiles,writes,medianMs:median(timings)})
 if(check){assert.equal(saves,0);assert.equal(compiles,0)}
 workflowRequest=async()=>({status:'running',log:[],revision:0,step:4})
 await tick()
 for(const job of backgroundRuns.values()){
  assert.equal(job.state.activeStep,4);assert.equal(job.status,'running')
 }
 backgroundRuns.clear();compile=oldCompile;persistSaves=oldPersist;workspaceStorage=oldStorage
 load('<reset:299:0> '.repeat(8))
 let rejected=false
 try{await buildWorkflow()}catch(e){rejected=/2500/.test(e.message)}
 console.log('2692-step plan',{total,last:plan.at(-1).p,rejected})
 if(check)assert(rejected)
 load('<reset:299:0> '.repeat(7)+'<reset:300:193>')
 console.log('2500-step plan',{total,last:plan.at(-1).p})
 if(check){assert.equal(total,2500);assert.equal(plan.at(-1).p,300);await buildWorkflow()}
 load('')
 stages[0].nodes=Array.from({length:600},(_,i)=>({type:'pause',at:i%300,clock:i<300?'scheduler':'executed',id:'node'+i}))
 compile()
 assert.equal(plan.filter(e=>e.type==='pause').length,600)
 const times=[]
 for(let i=0;i<35;i++){
  const a=performance.now();compile();if(i>=5)times.push(performance.now()-a)
 }
 console.log('300 steps / 600 events compile median ms',median(times))
 clearTimeout(saveTimer)
 if(check){
  importMeta('forest <hr1fix:1.5:0.4:8:5> <hr2fix:1.5:0.4:8:5:sampler=Euler>\\nSteps: 12, Sampler: DPM++ 2M Karras, Seed: 42, Size: 736x432')
  assert.equal(config.sampler,'DPM++ 2M')
  assert.equal(config.scheduler,'Karras')
  assert.equal(estimatedScheduler(stages[0]),'Karras')
  const serialized=currentMetadata()
  importMeta(serialized)
  let sent=(await buildWorkflow(true)).ops.filter(op=>op.type==='segment')
  assert.equal(sent[0].config.sampler_name,'DPM++ 2M')
  assert.equal(sent.find(op=>op.config.width===1104).config.sampler_name,'DPM++ 2M')
  assert.equal(sent.at(-1).config.sampler_name,'Euler')
  assert(plan.filter(e=>e.type==='step').every(e=>e.noise===0))
  load('<hr1fix:1.5:0.4:8:5:sampler=DPM%2B%2B%202M>',12)
  assert.equal(passSampler(stages[1]),'DPM++ 2M')
  assert.equal(estimatedScheduler(stages[1]),'Karras')
  const override=currentMetadata()
  assert(override.includes(':sampler=DPM%2B%2B%202M>'))
  importMeta(override)
  assert.equal((await buildWorkflow(true)).ops.filter(o=>o.type==='segment').at(-1).config.sampler_name,'DPM++ 2M')
  load('<reset:3:sigma=0.12345> <seed:77:5> <hr1fix:1.5:0.4:8:5> <hrreset:4:sigma=3.7>',12)
  assert.equal(total,20)
  const directMeta=currentMetadata()
  importMeta(directMeta)
  const directOps=(await buildWorkflow(true)).ops.filter(o=>o.type==='segment')
  const paths=directOps.filter(o=>o.route.sigmaAnchor)
  assert.equal(paths[0].route.sigmaAnchor.value,.12345)
  assert.equal(paths[0].route.points[0],3)
  assert(paths[0].route.reset)
  assert.equal(paths[1].route.sigmaAnchor.value,.12345)
  assert(!paths[1].route.reset)
  assert.equal(paths.at(-1).route.sigmaAnchor.value,3.7)
  assert.equal(plan.find(e=>e.type==='step'&&e.stage===0&&e.p===4).from,.12345)
  assert.equal(plan.filter(e=>e.type==='step'&&e.stage===0).at(-1).to,0)
  load('<reset:12:sigma=1.73:steps=4>',12)
  assert.equal(total,16)
  assert.equal(plan.filter(e=>e.type==='step').at(-1).to,0)
  load('[wood::0.2] <hr1fix:1.5:0.25:24:5>',30)
  const wood=packages.find(p=>p.key==='positive'&&p.mode==='off')
  assert.equal(timingBounds(wood,0).end,20)
  assert.equal(timingBounds(wood,1).end,0)
  // A terminal transition with an empty delta must still save the result.
  const turn=()=>new Promise(resolve=>setTimeout(resolve,0))
  const id='test-terminal-111'
  const state=takeSnapshot()
  state.branchID='terminal';state.config.seed='5'
  backgroundRuns.set(id,{id,branchID:state.branchID,status:'running',state,ready:true,offset:1})
  let acks=0,retains=0,saved,accept,decline
  workflowRequest=async d=>{
   if(d.action==='sync')return {status:'paused',revision:1,step:0,log:[]}
   assert.equal(d.action,'ack');assert.equal(d.id,id)
   if(++acks===1)throw Error('lost reply')
   return {}
  }
  apiLive=async d=>{if(d?.action==='retain')retains++;return {retention:true}}
  workspaceStorage={save:text=>{
   saved=JSON.parse(text)
   return new Promise((resolve,reject)=>{accept=resolve;decline=reject})
  }}
  await tick()
  assert(!backgroundRuns.has(id))
  assert.equal(saved.saves.pendingAcks[0],id)
  assert.equal(acks,0)
  decline(Error('offline'));await turn()
  assert.equal(acks,0);assert.equal(retains,0)
  assert(pendingAcks.has(id))
  persistSaves()
  accept();await turn()
  assert.equal(acks,1);assert(pendingAcks.has(id));assert.equal(retains,0)
  clearTimeout(ackRetry)
  pendingAcks.clear();seenMany.clear();loadSaves(saved.saves)
  assert(pendingAcks.has(id));assert(seenMany.has(id))
  persistSaves();accept();await turn()
  assert.equal(acks,2);assert.equal(pendingAcks.size,0);assert.equal(retains,1)
  // A superseded save must not release records before the newer save.
  retentionDue=true;persistSaves()
  const older=accept
  persistSaves();older();await turn()
  assert.equal(retains,1)
  accept();await turn();assert.equal(retains,2)
  let delay
  scheduleMany=ms=>{delay=ms}
  document.visibilityState='visible'
  workflowRequest=async()=>{throw Error('offline')}
  for(const expected of [1000,2000,4000,8000,16000,30000,30000]){
   await pollMany();assert.equal(delay,expected)
  }
  workflowRequest=async()=>({batch:null,runs:[]})
  await pollMany();assert.equal(manyRetryDelay,500)
  document.visibilityState='hidden'
  let attempts=0
  localStorage.setItem=()=>{attempts++;throw Error('quota')}
  const file='e'.repeat(32)
  addToBrowser(file,'saved')
  addToBrowser(file,'saved')
  assert.equal(attempts,1)
  assert.equal($('#browserIndexWarning').hidden,false)
  localStorage.setItem=()=>{}
  saveBrowserIndex()
  assert.equal($('#browserIndexWarning').hidden,true)
  let frames=0
  promptLayoutPending=false;requestAnimationFrame=()=>{frames++}
  updateViewport();updateViewport();updateViewport()
  assert.equal(frames,1)
  clearTimeout(saveTimer);clearTimeout(saveRetry);clearTimeout(ackRetry)
  console.log('Verified terminal replay, save failure, lost reply, reload, retention and viewport coalescing')
 }
})()`.replace('!!global.checkOnly',String(!process.argv.includes('--baseline'))),ctx)
run.catch(e=>{console.error(e);process.exitCode=1})
