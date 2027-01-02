// IndexedDB holds a random workspace key and only unacknowledged writes.
// Queues are bounded to the in-flight snapshot and the newest replacement.
;(()=>{
 // Match the companion's decompressed request limit. An unsendable entry
 // at the head of the journal would block every later save and reload.
 const maxRequestBytes=128*1024*1024
 function fitsRequest(text){
  const budget=maxRequestBytes-256 // fixed envelope, including 3 x 32-character IDs
  if(text.length*6<=budget)return true
  if(text.length>budget)return false
  // Count the escaped UTF-8 bytes without allocating a second full snapshot.
  let bytes=0
  for(let i=0;i<text.length;i+=65536){
   const chunk=text.slice(i,i+65536)
   bytes+=new Blob([JSON.stringify(chunk)]).size-2
   if(bytes>budget)return false
  }
  return true
 }
 const token=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('')
 const legacyGallery='timeline-gallery-v1',legacySaves='forge-timeline-checkpoints-v1'
 const conflict=()=>Object.assign(Error('Workspace changed in another page. Reload before editing.'),{conflict:true})
 const latest=r=>r.pending.at(-1)?.revision??r.head
 function openJournal(){
  return new Promise((resolve,reject)=>{
   const request=indexedDB.open('forge-timeline-pc-v1',1)
   request.onupgradeneeded=()=>request.result.createObjectStore('workspace')
   request.onerror=()=>reject(request.error)
   request.onsuccess=()=>{
    const db=request.result
    db.onversionchange=()=>db.close()
    resolve(change=>new Promise((ok,fail)=>{
     const tx=db.transaction('workspace','readwrite'),store=tx.objectStore('workspace'),read=store.get('current')
     let record,problem
     read.onsuccess=()=>{
      try{
       record=read.result||{key:token(),head:null,pending:[]}
       if(change)change(record)
       if(change||!read.result)store.put(record,'current')
      }catch(error){problem=error;tx.abort()}
     }
     tx.oncomplete=()=>ok(record)
     tx.onabort=()=>fail(problem||tx.error||Error('Workspace journal unavailable'))
    }))
   }
  })
 }
 async function request(data){
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),60000)
  try{
   let body=JSON.stringify(data)
   const headers={'Content-Type':'application/json'}
   if(body.length>32768&&typeof CompressionStream==='function'){
    body=await new Response(new Blob([body]).stream().pipeThrough(new CompressionStream('gzip'))).blob()
    headers['X-Timeline-Compression']='gzip'
   }
   const response=await fetch('/workspace',{method:'POST',headers,body,signal:controller.signal,cache:'no-store'})
   if(response.status===409)throw conflict()
   const result=await response.json()
   if(!response.ok)throw Error(result.detail||'PC storage failed')
   return result
  }finally{clearTimeout(timer)}
 }
 function parse(text){
  const state=JSON.parse(text)
  if(state?.schema!==1||!Array.isArray(state.gallery)||!state.saves||typeof state.saves!=='object'||Array.isArray(state.saves))
   throw Error('Invalid workspace. Original data retained.')
  for(const name of ['tabs','checkpoints','archive','branches','seedOrder','pinnedSeeds','pendingAcks']){
   if(name in state.saves&&!Array.isArray(state.saves[name]))throw Error('Invalid saved collection. Original data retained.')
  }
  return state
 }
 function legacy(){
  const g=localStorage.getItem(legacyGallery),s=localStorage.getItem(legacySaves)
  if(g===null&&s===null)return null
  const state={schema:1,gallery:g===null?[]:JSON.parse(g),saves:s===null?{}:JSON.parse(s)}
  // Keep both original strings for an exact, immutable migration backup.
  state.legacy={gallery:g,saves:s}
  return state
 }
 function cleanup(state){
  if(!state.legacy)return
  for(const [name,old] of [[legacyGallery,state.legacy.gallery],[legacySaves,state.legacy.saves]]){
   if(old!=null&&localStorage.getItem(name)===old)localStorage.removeItem(name)
  }
 }
 class TimelineStorage{
  constructor(journal,send=request){
   this.journal=journal;this.send=send;this.serial=Promise.resolve()
  }
  static async open(){return new TimelineStorage(await openJournal())}
  async load(rescue=null){
   const local=await this.journal()
   this.key=local.key;this.tail=latest(local)
   if(local.pending.length)await this.flush()
   const pc=await this.send({action:'load',key:this.key,paged:true})
   this.paged=!!pc.paged
   if(this.paged)this.browserSaved=true
   if(pc.revision!==this.tail)throw Error('PC workspace missing or changed. Check the companion and reload. No data was overwritten.')
   if(pc.revision!==null){
    if(rescue)throw Error('A PC workspace already exists. Leave the original page open to avoid replacing newer changes.')
    const state=parse(pc.text)
    if(Array.isArray(pc.browser))this.browserSaved=true
    if(pc.browser?.length)state.browser=pc.browser
    this.last=pc.text;this.committed=pc.revision
    return state
   }
   if(pc.text!==null)throw Error('Invalid PC storage response')
   const state=rescue||legacy()
   if(!state)return {schema:1,gallery:[],saves:{}}
   const text=JSON.stringify(state)
   parse(text)
   await this.save(text,true)
   const verified=await this.send({action:'load',key:this.key,paged:true})
   if(verified.revision!==this.tail||verified.text!==text)throw Error('PC migration verification failed. Browser copies retained.')
   return state
  }
  finishMigration(state){cleanup(state)}
  save(text,migration=false){
   if(text===this.last)return this.lastSave||this.flush()
   if(!fitsRequest(text))return Promise.reject(Object.assign(
    Error('Workspace exceeds the 128 MiB PC request limit. Keep this page open and reduce the workspace before retrying.'),
    {tooLarge:true}))
   this.last=text
   const revision=token()
   // Chain journal transactions, not network requests. A slow or offline PC
   // must not prevent the next edit from reaching the local retry queue.
   const stage=this.serial.then(async()=>{
    const record=await this.journal(r=>{
     if(r.key!==this.key||latest(r)!==this.tail)throw conflict()
     r.pending[Math.min(1,r.pending.length)]={revision,text,migration}
    })
    this.tail=latest(record)
   })
   this.serial=stage.catch(()=>{if(this.last===text)this.last=null})
   const save=stage.then(()=>this.flush())
   this.lastSave=save
   save.catch(()=>{if(this.lastSave===save)this.lastSave=null})
   return save
  }
  async flush(){
   await this.serial
   if(!this.sending){
    this.drainingFrom=this.tail
    this.sending=this.drain().finally(()=>{this.sending=null})
   }
   const expected=this.drainingFrom
   await this.sending
   // An edit may have arrived as the previous drain was finishing.
   if(this.committed!==this.tail){
    if(this.tail===expected)throw conflict()
    return this.flush()
   }
  }
  async drain(){
   for(;;){
    const record=await this.journal(),write=record.pending[0]
    if(record.key!==this.key)throw conflict()
    if(!write){this.committed=record.head;return}
    const reply=await this.send({action:'save',key:this.key,base:record.head,...write})
    if(reply.revision!==write.revision)throw Error('PC did not confirm the workspace save')
    if(reply.browserSaved)this.browserSaved=true
    await this.journal(r=>{
     if(r.head===write.revision)return
     if(r.pending[0]?.revision!==write.revision)throw conflict()
     r.head=write.revision;r.pending.shift()
    })
   }
  }
 }
 window.TimelineStorage=TimelineStorage
 // Run from an older still-open Timeline page before its first reload.
 window.rescueTimelineWorkspace=async()=>{
  if(running||liveLock||backgroundRuns.size)throw Error('Wait for generation to finish before transferring.')
  syncActiveTab()
  const state={schema:1,gallery,saves:{archive,workspaceKey,seedOrder,seedFocus,pinnedSeeds:[...pinnedSeeds],checkpoints,branches,tabs:workspaceTabs,activeTab:branchID},legacy:legacy()?.legacy}
  const storage=await TimelineStorage.open()
  await storage.load(state)
  return 'Verified on PC. Reload this page now.'
 }
})()
