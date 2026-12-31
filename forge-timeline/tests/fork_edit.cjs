// Run from forge-timeline with node tests/fork_edit.cjs. No network or GPU.
const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict')
const scaffold=fs.readFileSync('tests/timeline.js','utf8').split("require('../nodes/seed/node.js')")[0].split('\n').slice(1).join('\n')
const ctx=vm.createContext({assert,crypto,console,performance,structuredClone,setTimeout,clearTimeout,clearInterval,queueMicrotask,AbortController})
ctx.global=ctx
for (const src of [scaffold, "document.visibilityState='hidden'",fs.readFileSync('nodes/seed/node.js','utf8'),fs.readFileSync('app.js','utf8')]) vm.runInContext(src,ctx)
const run=vm.runInContext(`(async()=>{
 await timelineReady
 clearTimeout(manyTimer)
 importMeta('tree <lora:oak:1>\\nSteps: 30, Seed: 42, Size: 736x432, Sampler: Euler a')
 registerSeed('42')
 config.generationId='original'
 config._live={id:'latent',sigma:2}
 cursor=3;activeStep=3;running=liveLock=remoteReady=true;remoteId='job'
 const source=branchID
 draw()
 const field=$('#masterPrompt')
 assert.equal(field.readOnly,false)
 const point={clientX:13,clientY:35}
 field.disabled=false
 let focused=0
 field.focus=()=>{focused++;document.activeElement=field}
 field.listeners.touchstart({touches:[point]})
 field.listeners.touchmove({touches:[{...point,clientY:80}]})
 field.listeners.touchend({isTrusted:true,touches:[],changedTouches:[point]})
 assert.equal(branchID,source)
 field.listeners.touchstart({touches:[point]})
 field.listeners.touchend({isTrusted:true,touches:[],changedTouches:[point]})
 const draft=branchID
 assert.notEqual(draft,source)
 assert.equal(focused,1)
 assert(config.editDraft&&!config._live&&!cursor&&!running&&!activeStep)
 assert.equal(config.seed,'42')
 assert.equal($('#runBtn').textContent,'Queue')
 assert.equal(forkRunForEdit(),false)
 field.value='new text';field.listeners.input()
 stages[0].cfg=11
 const job=backgroundRuns.get('job')
 assert.equal(job.state.config._live.id,'latent')
 assert.equal(job.state.cursor,3)
 assert.notEqual(job.state.stages[0].cfg,11)
 assert.equal(job.state.config.master.positive,'tree <lora:oak:1>')
 chooseTab(source)
 assert.equal(remoteId,'job')
 assert.equal(cursor,3)
 chooseTab(draft)
 assert.equal(config.master.positive,'new text')
 assert.equal(stages[0].cfg,11)
 chooseTab(source)
 const target={closest:q=>q==='input,textarea,select,button'?target:q===recipeControls?target:null,matches:()=>false}
 captureRecipeEdit({type:'change',target})
 assert(config.editDraft&&branchID!==draft&&branchID!==source)
 assert.equal(workspaceTabs.filter(t=>t.state.config.editDraft).length,2)
 assert.equal(backgroundRuns.size,1)
 let submitted
 workflowRequest=async data=>{submitted=data;return {status:'queued'}}
 await run()
 assert.equal(submitted.action,'start')
 assert.equal(submitted.enqueue,true)
 assert(!submitted.base.config.editDraft&&!submitted.base.config._live)
 assert.equal(backgroundRuns.get('job').state.cursor,3)
 assert.equal(remoteStatus,'queued')
 assert.equal($('#runBtn').textContent,'Cancel queue')
 // Repeat through New, including a real prompt edit and both poll states.
 field.listeners.touchstart({touches:[point]})
 field.listeners.touchend({isTrusted:true,touches:[],changedTouches:[point]})
 field.value='edited before New';field.listeners.input()
 await startNew()
 assert.equal(submitted.base.config.master.positive,'edited before New')
 assert.equal(submitted.enqueue,true)
 assert.equal(submitted.base.activeStep,0)
 assert(!submitted.base.config.editDraft)
 document.visibilityState='visible'
 workflowRequest=async data=>({status:'running',step:0,stop:data.id===remoteId,stepWait:65,log:[],revision:0})
 await syncRemote()
 assert.equal($('#stateTitle').textContent,'Pausing after step · 65s')
 workflowRequest=async data=>({status:'running',step:1,stop:false,stepWait:0,log:[],revision:0})
 await syncRemote()
 assert.equal($('#stateTitle').textContent,'Generating')
 clearTimeout(watchTimer);clearTimeout(saveTimer)
})()`,ctx)
run.then(()=>{console.log('Draft fork, gesture, isolation and tab restore passed');process.exit(0)},e=>{console.error(e);process.exit(1)})
