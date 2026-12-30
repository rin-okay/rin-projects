// Browser storage protocol tests. Simulate transaction boundaries and lost replies.
const assert=require('node:assert/strict')
global.window=global
require('../workspace.js')
const galleryKey='timeline-gallery-v1',savesKey='forge-timeline-checkpoints-v1'
const original={schema:1,gallery:[{id:'g',checkpointId:'cp',state:{config:{seed:'34'}}}],
 saves:{workspaceKey:'existing',activeTab:'t',tabs:[{id:'t'}],checkpoints:[{id:'cp',ownerTabId:'t'}],
        branches:[{id:'b'}],archive:[{id:'old'}],seedOrder:['34'],seedFocus:{34:'t'},pinnedSeeds:['34']}}
const local=new Map()
global.localStorage={getItem:k=>local.get(k)??null,removeItem:k=>local.delete(k),
 setItem(){throw Error('Browser quota full')}}
function fixture(){
 local.set(galleryKey,JSON.stringify(original.gallery))
 local.set(savesKey,JSON.stringify(original.saves))
 let journal={key:'a'.repeat(32),head:null,pending:[]}
 const pc={revision:null,text:null}
 const transact=async change=>{
  const next=structuredClone(journal)
  change?.(next);journal=next
  return structuredClone(next)
 }
 const send=async data=>{
  if(data.action==='load')return {...pc}
  if(pc.revision!==data.revision){
   assert.equal(data.base,pc.revision)
   pc.text=data.text;pc.revision=data.revision
  }else assert.equal(data.text,pc.text)
  return {revision:data.revision}
 }
 return {pc,send,open:(api=send)=>new TimelineStorage(transact,api),journal:()=>journal}
}
const edit=n=>JSON.stringify({...original,n})
async function run(){
 let f=fixture(),browser=f.open(),state=await browser.load()
 assert.deepEqual(state.gallery,original.gallery)
 assert.deepEqual(state.saves,original.saves)
 assert(local.has(galleryKey)&&local.has(savesKey))
 browser.finishMigration(state)
 assert.equal(local.size,0)
 assert.equal(f.journal().pending.length,0)
 await browser.save(edit(1))
 assert.deepEqual(await f.open().load(),JSON.parse(edit(1)))
 const stale=f.open();await stale.load()
 await browser.save(edit(2))
 await assert.rejects(stale.save(edit(3)),/another page/)
 assert.equal(f.pc.text,edit(2))
 f.pc.text=null;f.pc.revision=null
 await assert.rejects(f.open().load(),/missing or changed/)
 f=fixture()
 const interrupted=f.open(async request=>{
  const reply=await f.send(request)
  if(request.action==='save')throw Error('reply lost')
  return reply
 })
 await assert.rejects(interrupted.load(),/reply lost/)
 assert(local.has(galleryKey)&&local.has(savesKey))
 assert.equal(f.journal().pending.length,1)
 browser=f.open();state=await browser.load()
 assert.deepEqual(state.saves,original.saves)
 local.set(savesKey,'changed in older page')
 browser.finishMigration(state)
 assert.equal(local.get(savesKey),'changed in older page')
 assert.equal(f.journal().pending.length,0)
 f=fixture()
 const corrupted=f.open(async request=>{
  const reply=await f.send(request)
  if(request.action==='load'&&reply.text)reply.text='{}'
  return reply
 })
 await assert.rejects(corrupted.load(),/verification failed/)
 assert(local.has(galleryKey)&&local.has(savesKey))
 f=fixture();browser=f.open()
 local.set(galleryKey,'[')
 await assert.rejects(browser.load(),SyntaxError)
 assert.equal(f.pc.text,null);assert(local.has(savesKey))
 f=fixture();browser=f.open()
 const rescue={...original,gallery:[...original.gallery,{id:'unsaved'}]}
 await browser.load(rescue)
 assert.deepEqual(await f.open().load(),rescue)
 await assert.rejects(f.open().load(rescue),/already exists/)
 let release,started
 const gate=new Promise(resolve=>{release=resolve})
 const sent=new Promise(resolve=>{started=resolve})
 const blocked=f.open(async data=>{
  if(data.action==='save'){started();await gate}
  return f.send(data)
 })
 await blocked.load()
 const first=blocked.save(edit(4))
 await sent
 const rest=[5,6,7].map(n=>blocked.save(edit(n)))
 await blocked.serial
 assert.equal(f.journal().pending.length,2)
 assert.equal(f.journal().pending.at(-1).text,edit(7))
 release();await Promise.all([first,...rest])
 assert.equal(f.pc.text,edit(7))
 assert.equal(f.journal().pending.length,0)
 const offline=f.open(async data=>{if(data.action==='save')throw Error('offline');return f.send(data)})
 await offline.load()
 await assert.rejects(offline.save(edit(8)),/offline/)
 await assert.rejects(offline.save(edit(9)),/offline/)
 assert.equal((await f.open().load()).n,9)
 assert.equal(f.journal().pending.length,0)
 // Reject an unsendable write before changing either end of the journal.
 const revision=f.pc.revision
 const recovered=f.open()
 await recovered.load()
 await assert.rejects(recovered.save('x'.repeat(128*1024*1024)),e=>e.tooLarge)
 assert.equal(f.journal().pending.length,0)
 assert.equal(f.pc.revision,revision)
 await recovered.save(edit(10))
 assert.equal(f.pc.text,edit(10))
 console.log('Verified migration, active-page rescue, queue recovery, coalescing, conflicts, failed reads and interrupted writes')
}
run().catch(e=>{console.error(e);process.exitCode=1})
