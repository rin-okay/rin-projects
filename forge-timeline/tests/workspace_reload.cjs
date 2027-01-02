// Real app and companion, with a simulated DOM and browser journal. Started by test_workspace.py.
const fs=require('fs'),vm=require('vm'),assert=require('assert')
const host=process.argv[2],request=global.fetch
assert(/^http:\/\/127[.]0[.]0[.]1:\d+$/.test(host))
const scaffold=fs.readFileSync('tests/timeline.js','utf8').split("require('../nodes/seed/node.js')")[0].replace("const fs=require('fs'),vm=require('vm'),assert=require('assert')","")
const local=new Map()
let journal={key:'a'.repeat(32),head:null,pending:[]}
async function boot(){
 const ctx=vm.createContext({console,crypto,process,structuredClone,AbortController,CompressionStream,Blob,Response,queueMicrotask,setTimeout,clearTimeout,setInterval,clearInterval,performance,fs,assert,local,send:async(path,opts)=>path==='/workspace'?request(host+path,opts):{ok:true,json:async()=>({status:'missing',protocol:2,records:[]})},journal:async fn=>{let r=structuredClone(journal);if(fn)fn(r);journal=r;return structuredClone(r)}})
 ctx.global=ctx;vm.runInContext(scaffold,ctx)
 vm.runInContext("global.fetch=send;global.localStorage={getItem:k=>local.get(k)??null,setItem:(k,v)=>local.set(k,v),removeItem:k=>local.delete(k)};document.visibilityState='hidden'",ctx)
 vm.runInContext(fs.readFileSync('workspace.js','utf8'),ctx)
 vm.runInContext("TimelineStorage.open=async()=>new TimelineStorage(journal)",ctx)
 vm.runInContext(fs.readFileSync('app.js','utf8'),ctx)
 await vm.runInContext('timelineReady',ctx)
 return code=>vm.runInContext(code,ctx)
}
;(async()=>{
 const template=await boot()
 const state=template("importMeta('forest [trees:0.5]\\nSteps: 20, Seed: 42');config._live={id:'b'.repeat(32),sigma:1,position:3};activeStep=3;cursor=3;takeSnapshot()")
 const cp={id:'manual',name:'manual',ownerTabId:state.branchID,state,galleryAdded:true}
 const item={id:'thumb',checkpointId:'manual',spec:{record:'b'.repeat(32),step:3},src:'/image',state}
 const tabs=[{id:state.branchID,state,name:'Original',checkpointId:cp.id}]
 const saves={testPadding:'z'.repeat(65536),workspaceKey:'original-workspace',activeTab:state.branchID,tabs,checkpoints:[cp],archive:[{...cp,id:'old'}],branches:[],pinnedSeeds:['42'],seedOrder:['42'],seedFocus:{42:state.branchID}}
 await template('workspaceStorage.flush()')
 template('clearTimeout(saveTimer)')
 journal={key:'c'.repeat(32),head:null,pending:[]}
 const recovered={...item,id:'output',checkpointId:null,spec:{record:'d'.repeat(32),step:20,render:true,folder:'txt2img',metadata:'forest\nSteps: 20, Seed: 42'}}
 local.set('timeline-gallery-v1',JSON.stringify([item,recovered]))
 local.set('timeline-browser-v2',JSON.stringify([{file:'e'.repeat(32),folder:'saved',name:'favorite',fields:{},prompt:'legacy'}]))
 local.set('forge-timeline-checkpoints-v1',JSON.stringify(saves))
 const loaded=await boot()
 loaded("assert.equal(branchID,workspaceTabs[0].id);assert.equal(workspaceKey,'original-workspace');assert.equal(gallery[0].id,'thumb');assert(pinnedSeeds.has('42'));assert.equal(checkpoints[0].id,'manual');assert.equal(archive[0].id,'old');assert.equal(activeStep,3);assert(!local.has('timeline-gallery-v1'));assert(!local.has('forge-timeline-checkpoints-v1'));checkpoints[0].name='new name';persistSaves()")
 await loaded('workspaceStorage.flush()')
 loaded('clearTimeout(saveTimer)')
 await new Promise(resolve=>setImmediate(resolve))
 assert(!local.has('timeline-browser-v2'))
 loaded(`localStorage.setItem=()=>{throw Error('QuotaExceededError')}
  assert.equal(viewerSamples.length,2)
  assert(viewerSamples.some(i=>i.prompt==='forest'&&i.folder==='txt2img'))
  gallery=gallery.slice(0,1)
  addToBrowser('f'.repeat(32),'img2img',true,{metadata:'edited prompt\\nSteps: 30, Seed: 26',format:'webp',step:30})
  persistSaves()`)
 await loaded('workspaceStorage.flush()')
 loaded('persistSaves()')
 await loaded('workspaceStorage.flush()')
 local.clear()
 const reopened=await boot()
 reopened(`assert.equal(viewerSamples.length,3)
 assert(viewerSamples.some(i=>i.folder==='saved'&&i.prompt==='legacy'))
 assert(viewerSamples.some(i=>i.folder==='img2img'&&i.decoded&&i.prompt==='edited prompt'&&i.format==='webp'))
 assert(viewerSamples.some(i=>i.folder==='txt2img'&&i.prompt==='forest'))
 reconcileImages([],[])
 assert.equal(browserCatalog().length,0)
 reconcileImages([],viewerSamples.map(i=>({id:i.file,decoded:i.decoded})))
 assert.equal(browserCatalog().length,3)`)
 reopened("assert.equal(checkpoints[0].name,'new name');assert.equal(gallery[0].id,'thumb');assert.equal(gallery[0].checkpointId,checkpoints[0].id);assert.equal(archive.length,1);assert(pinnedSeeds.has('42'));assert.equal(workspaceTabs[0].checkpointId,'manual')")
 await reopened('workspaceStorage.flush()')
 console.log('Full app migration and reload via real HTTP/SQLite OK')
 process.exit(0)
})().catch(e=>{console.error(e);process.exit(1)})
