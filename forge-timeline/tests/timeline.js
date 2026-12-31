const fs=require('fs'),vm=require('vm'),assert=require('assert')
const node=()=>new Proxy({listeners:{},addEventListener(type,fn){this.listeners[type]=fn},value:'',dataset:{},style:{setProperty(){}},classList:{add(){},remove(){},toggle(){},contains(){return false}},getBoundingClientRect(){return {top:0,height:50,width:320,left:0}},getContext(){return {drawImage(){}}},toDataURL(){return 'data:image/jpeg;base64,AA'},querySelectorAll(){return []},querySelector(){return node()},children:[],options:[],clientWidth:350,clientHeight:600,scrollHeight:900,scrollTop:0,hidden:false,checked:false},{get(o,k){if(k==='parentElement')return node();if(k in o)return o[k];return ()=>{}}})
const nodes={}
global.document=Object.assign(node(),{body:node(),documentElement:node(),querySelector(k){return nodes[k]??=node()},createElement:node})
global.window=global;global.matchMedia=()=>({matches:true,addEventListener(){}});global.innerHeight=740;global.innerWidth=390;global.addEventListener=()=>{};global.requestAnimationFrame=()=>{};global.ResizeObserver=class{observe(){}}
global.localStorage={getItem(){return null},setItem(){}}
global.TimelineStorage={open:async()=>({
 async load(){return {gallery:[],saves:{}}},
 finishMigration(){},
 async save(text){global.savedWorkspace=JSON.parse(text)}
})}
global.Image=class{set src(v){this.width=864;this.height=488;this.onload()}}
global.MutationObserver=global.ResizeObserver;global.Element=class{}
global.alert=console.log
global.fetch=async()=>({ok:true,json:async()=>({protocol:2,records:[]})})
require('../nodes/seed/node.js')
window.timelineNodes.push({type:'testnode',title:'Test',color:'#abcdef',badge:'test',min:1,max:10,run:({value})=>({cfg:value})})
const sample=`<reset:0.4:0.2>, <cfg:6,15:3>,
cucumber, vivid color, masterpiece, detailed illustration,
[whole cucumber::0.3], [cucumber slices:0.2],
[[water droplets::0.8]:0.4], [wooden table:plate:0.5],
[soft lighting:0.7], green, close up,
<lora:Cartoony_Illustrious_Style:0.0>
Negative prompt: bad quality, blurry, watermark, [busy background::0.3], [harsh shadows:0.5]
Steps: 34, Sampler: Euler a, Schedule type: Automatic, CFG scale: 6, Seed: 2677143280, Size: 864x488, Model: chenkinNoobXLCKXL_v02, Model hash: 18d4d20789, Denoising strength: 0.25, RNG: CPU, Original Size: 864x488, Hires Module 1: Use same choices, Hires upscale: 1.5, Lora hashes: "Cartoony_Illustrious_Style: fc326ec1b14a", Emphasis: Original, Hires upscaler: Latent, Hires steps: 24, Hires CFG Scale: 5, Version: neo-2.26, Source Identifier: Stable Diffusion web UI`;

const markup=fs.readFileSync('index.html','utf8')
assert(/id="createCheckpointBtn"[^>]*hidden[^>]*disabled><\/button>/.test(markup))
assert(/id="dockInner">\s*<nav class="dock-nav"/.test(markup))
assert(markup.includes('>New checkpoint</button>')&&!markup.includes('lastCheckpointBtn'))
const script=fs.readFileSync('app.js','utf8')
vm.runInThisContext(script,{filename:'app.js'})
global.testSample=sample;
global.assert=assert;
global.fsCheckClearButton=()=>fs.readFileSync('index.html','utf8').includes('id="galleryContext2"');
global.compileStandalone=data=>JSON.parse(require('child_process').execFileSync(process.env.PYTHON||'python',['-c','import sys,json;sys.path.insert(0,"../extensions/forge-multi-hiresfix");from multi_hires_core import compile_recipe; print(json.dumps(compile_recipe(**json.load(sys.stdin))))'],{input:JSON.stringify(data),encoding:'utf8'}));
global.simulatePlan=data=>JSON.parse(require('child_process').execFileSync(process.env.PYTHON||'python',['tests/plan_fixture.py'],{input:JSON.stringify(data),encoding:'utf8'}));
vm.runInThisContext(`
let records=[],jobs=[],job={},grouped=false
apiLive=async d=>{
 if(!d)return {records,job,seed_nodes:true,latent_decode:true}
 if(d.action==='decode'){records.find(r=>r.id===d.id).decoded=true;return {state:'complete',id:d.id,format:'jpeg'}}
 throw Error('Unexpected browser-side job '+d.action)
}
let simulation
workflowRequest=async request=>{
 if(request.action==='start'){
  simulation=simulatePlan({request,jobs,records,grouped})
  jobs=simulation.jobs;records=simulation.records
  return {id:request.id}
 }
 return simulation?.state||{status:"missing"}
}
imageBytes=async(src)=> {if(!src)throw Error('Choose an img2img source image first.');return 'xxx'}
const displayError=failLive
failLive=e=>{throw e}
function testWorkflow(text=testSample){
 importMeta(text)
 if(stages[0].nodes.some(n=>['preview','pause','checkpoint'].includes(n.type)))throw Error('Unexpected imported node')
 stages[0].nodes.push({id:uid(),type:'preview',clock:'scheduler',at:6},{id:uid(),type:'checkpoint',clock:'scheduler',at:12,name:'Test checkpoint'},{id:uid(),type:'pause',clock:'scheduler',at:12})
 draw()
}
;(async()=>{
 await timelineReady
 const beforeUpload=global.fetch, beforeMetadataReader=global.FileReader
 const file={size:40000}, originalBytes=new ArrayBuffer(file.size), uploadStatus=[]
 new Uint8Array(originalBytes)[0]=42
 global.FileReader=class{readAsArrayBuffer(f){assert.equal(f,file);this.result=originalBytes;this.onload()}}
 global.fetch=async(url,opts)=>{
  assert.equal(url,'/metadata');assert.equal(opts.body,originalBytes);assert.equal(opts.headers['Content-Type'],'application/octet-stream')
  assert(opts.signal)
  return {ok:true,json:async()=>({metadata:testSample})}
 }
 assert.equal(await readImageMetadata(file,s=>uploadStatus.push(s)),testSample)
 assert.deepEqual(uploadStatus,['Reading image…','Reading metadata…'])
 // The custom popup is a div. A native dialog.open check loses successful imports.
 const originalDialog=dialog,previousPopout=activePopout
 let popupHtml
 dialog=html=>{popupHtml=html;activePopout={layer:modalLayer,card:modal}}
 modal.open=undefined
 $('#importBtn').onclick()
 const picker=$('#importImageFile')
 picker.files=[file]
 $('#raw').isConnected=true
 await picker.onchange()
 assert.equal($('#importImageStatus').textContent,'Metadata loaded')
 assert.equal($('#raw').value,testSample)
 assert.equal($('#save').disabled,false)
 assert.equal(picker.disabled,false)
 assert(popupHtml.includes('id="importImageFile" type="file" accept="image/*"'))
 assert(!popupHtml.includes('multiple'))
 const inputApi=apiLive,originalClose=modal.close,originalOutput=importedOutput
 const imgKey='a'.repeat(64),controlKey='b'.repeat(64)
 const sharedUnit={...controlDefaults(),enabled:true,key:controlKey}
 const refText=testSample+', Img2img denoising strength: 0.65, Timeline Resize: fit, Timeline Img2img: '+imgKey+', Timeline ControlNet: '+encodeURIComponent(JSON.stringify([sharedUnit,sharedUnit]))
 assert.equal(importReferences(refText).length,2)
 global.fetch=async()=>({ok:true,json:async()=>({metadata:refText})})
 apiLive=async d=>({preview:'AA',width:500,height:300})
 modal.close=()=>{}
 let option
 $('#importInputs').append=el=>{if(el.className==='import-source-option')option=el}
 const make=document.createElement
 document.createElement=tag=>{const el=make(tag);el.append=(...args)=>el.children.push(...args);return el}
 await picker.onchange()
 assert.equal(option.children[0].checked,true)
 const beforeImportBranch=branchID,beforeImportGeneration=config.generationId,beforeImportJobs=jobs.length
 await $('#save').onclick()
 assert.notEqual(branchID,beforeImportBranch)
 assert.notEqual(config.generationId,beforeImportGeneration)
 assert(seedOrder.includes(String(config.seed)))
 const metadataSlot=startingSlot({branchID,config})
 assert(metadataSlot?.pending&&!metadataSlot.src&&metadataSlot.spec.step===0)
 assert.equal(gallerySelected,metadataSlot.id)
 assert.equal(metadataSlot.state.config.seed,metadata(refText).fields.Seed)
 assert.equal(jobs.length,beforeImportJobs)
 assert.equal(cursor,0)
 assert(!config._live)
 assert.equal(config.img2imgImage.savedKey,imgKey)
 assert.equal(config.img2imgResize,'fit')
 assert.equal(stages[1].control.key,controlKey)
 assert.equal(metadata(currentMetadata()).fields['Timeline Img2img'],imgKey)
 const restoredWorkflow=await buildWorkflow(false)
 assert.equal(restoredWorkflow.ops.find(o=>o.type==='segment').route.imageKey,imgKey)
 assert.equal(restoredWorkflow.ops.find(o=>o.type==='segment').route.upscaler,'Latent','old metadata retains its original resize behavior')
 const sourceTag='<tlimg2img:'+imgKey+':'+controlKey+':0.65:fit:pixels>'
 const portableText=testSample.replace('Negative prompt:',sourceTag+'\\nNegative prompt:').replace('Denoising strength: 0.25','Denoising strength: 0.25, Img2img denoising strength: 0.65')
 assert.equal(importReferences(portableText)[0].key,imgKey)
 importMeta(portableText,{savedKey:imgKey,width:500,height:300,data:'data:image/png;base64,AA'})
 const portableImg=await buildWorkflow()
 const imageOp=portableImg.ops.find(o=>o.type==='segment')
 assert.equal(imageOp.route.upscaler,'')
 assert.equal(imageOp.route.strength,.65)
 assert.equal(imageOp.route.resize,'fit')
 assert.equal(imageOp.route.imageKey,imgKey)
 assert(!imageOp.config.prompt.includes('tlimg2img'))
 assert(currentMetadata().includes(sourceTag))
 const viewerItemWithSource={fields:{...metadata(portableText).fields,'Timeline Img2img':imgKey,'Timeline Resize':'fit'},prompt:metadata(portableText).pos,negative:'',strength:.4}
 const displayed=viewerMetadataText(viewerItemWithSource)
 assert(displayed.includes(sourceTag),'viewer must retain the literal portable source')
 assert.equal(metadata(displayed).fields['Timeline Img2img'],imgKey)
 assert.equal(metadata(displayed).fields['Timeline Resize'],'fit')
 for(const mode of ['txt2img','img2img']){
  const viewerText=viewerMetadataText(viewerItemWithSource,mode)
  assert(!viewerText.includes('tlimg2img'))
  assert(!metadata(viewerText).fields['Timeline Img2img'])
  assert(!metadata(viewerText).fields['Timeline Resize'])
 }
 assert.equal(metadata(viewerMetadataText(viewerItemWithSource,'img2img')).fields['Img2img denoising strength'],'0.4')

 importedOutput=async f=>({name:'Imported render',data:'data:image/png;base64,AA',width:500,height:300})
 option.children[0].checked=false
 await $('#save').onclick()
 assert.equal(config.img2imgImage.name,'Imported render')
 assert(!metadata(currentMetadata()).fields['Timeline Img2img'])
 apiLive=async()=>{throw Error('Missing input')}
 await picker.onchange()
 assert.equal(option.children[0].checked,false)
 assert.equal(option.children[0].disabled,true)
 document.createElement=make;modal.close=originalClose;apiLive=inputApi;importedOutput=originalOutput
 importMeta(blankMetadata)
 dialog=originalDialog;activePopout=previousPopout
 global.fetch=async()=>({ok:false,status:400,json:async()=>({detail:'No Forge metadata'})})
 await assert.rejects(readImageMetadata(file),/No Forge metadata/)
 await assert.rejects(readImageMetadata({size:0}),/32 MiB/)
 global.fetch=async(url,{signal})=>new Promise((resolve,reject)=>signal.addEventListener('abort',()=>reject(new Error('Aborted'))))
 await assert.rejects(readImageMetadata(file,()=>{},10),/Metadata request timed out/)
 global.FileReader=class{readAsArrayBuffer(){} abort(){this.onabort()}}
 await assert.rejects(readImageMetadata(file,()=>{},10),/Reading the image timed out/)
 global.FileReader=class{readAsArrayBuffer(){this.result=new ArrayBuffer(1);this.onload()}}
 await assert.rejects(readImageMetadata(file),/complete original image/)
 global.fetch=beforeUpload;global.FileReader=beforeMetadataReader
 console.log('Original metadata upload, file-read errors, truncated input and request timeouts passed')

 if(masterText('positive')||stages.length!==1||config.img2imgImage||viewerSamples.length)throw Error('Demo content at startup')
 if(!$('#newCheckpointBtn').disabled||$('#newCheckpointBtn').onclick()!==undefined||checkpoints.length)throw Error('Cannot create checkpoint without latent')
 // Simulate iOS focus without keyboard, delayed opening, dismissal without
 // blur, browser chrome, pinch zoom and a browser resizing both viewports.
 const baseline={width:0,height:0}
 const keyboard=(props={})=>detectPromptKeyboard(baseline,{width:390,height:740,visualHeight:740,scale:1,touch:true,focused:true,...props})
 if(keyboard({focused:false})||keyboard()||keyboard({visualHeight:680}))throw Error('False keyboard mode from focus or browser chrome')
 if(!keyboard({visualHeight:435})||keyboard())throw Error('Keyboard open/close without blur')
 if(keyboard({visualHeight:370,scale:2}))throw Error('Page pinch triggered keyboard mode')
 if(!keyboard({height:430,visualHeight:430})||keyboard())throw Error('Layout viewport keyboard detection')
 if(keyboard({visualHeight:430,touch:false})||keyboard({visualHeight:430,focused:false}))throw Error('Non-prompt or desktop keyboard mode')
 if(keyboard({width:740,height:390,visualHeight:390}))throw Error('Rotation caused fake keyboard')
 if(!keyboard({width:740,height:390,visualHeight:220}))throw Error('Landscape keyboard not recognized')
 // Scaled prompts must still meet the iOS focus font minimum.
 for(let scale=80;scale<=120;scale+=5)assert(promptFocusFontSize(scale)*scale/100>=16)
 assert(promptFocusFontSize(80)===20&&promptFocusFontSize(100)===16)
 const shell=$('.shell'),savedScale=prefs.scale,savedSetProperty=shell.style.setProperty
 let focusFont
 shell.style.setProperty=(name,value)=>{if(name==='--prompt-focus-font-size')focusFont=value}
 prefs.scale=80;applyPanelPrefs()
 assert(shell.style.zoom===0.8&&focusFont==='20px')
 prefs.scale=savedScale;applyPanelPrefs();shell.style.setProperty=savedSetProperty
 // Actual UI toggle path, with the prompt remaining focused after dismissing.
 const savedToggle=document.body.classList.toggle,savedActive=document.activeElement
 const viewportBefore=window.visualViewport,previousWidth=innerWidth,previousHeight=innerHeight
 let promptEditing=false
 document.body.classList.toggle=(name,value)=>{if(name==='prompt-editing')promptEditing=value}
 document.activeElement=$('#masterPrompt');window.visualViewport={height:740,width:390,scale:1,offsetTop:0,offsetLeft:0}
 updateViewport()
 if(promptEditing)throw Error('Prompt focus alone hid the dock')
 window.visualViewport.height=430;updateViewport()
 if(!promptEditing)throw Error('Visible keyboard failed to hide the dock')
 window.visualViewport.height=740;updateViewport()
 if(promptEditing)throw Error('Dismissed keyboard left the dock hidden')
 // Retry only an ordinary touch tap after dismissal without a blur.
 {
 const promptField=$('#masterPrompt'),handlers=promptField.listeners
 const oldFocus=promptField.focus,oldBlur=promptField.blur,oldSelection=promptField.setSelectionRange
 const touch={pointerType:'touch',button:0,isPrimary:true,clientX:13,clientY:35}
 const tapPrompt=(event=touch)=>{handlers.pointerdown(event);handlers.click({detail:1})}
 let retries=0,refocuses=0
 promptField.disabled=false;promptField.selectionStart=promptField.selectionEnd=4
 promptField.scrollTop=25;promptField.scrollLeft=1
 promptField.blur=()=>{
  assert(retryingPromptFocus)
  retries++;document.activeElement=null;handlers.blur()
  promptField.selectionStart=promptField.selectionEnd=0;promptField.scrollTop=0
 }
 promptField.focus=opts=>{assert(opts.preventScroll);refocuses++;document.activeElement=promptField;handlers.focus()}
 promptField.setSelectionRange=(a,b)=>{promptField.selectionStart=a;promptField.selectionEnd=b}
 window.visualViewport.height=430;tapPrompt()
 window.visualViewport.height=740
 handlers.pointerdown(touch);handlers.pointercancel();handlers.click({detail:1})
 handlers.pointerdown(touch);handlers.pointermove({...touch,clientY:75});handlers.click({detail:1})
 handlers.pointerdown(touch);handlers.click({detail:2})
 tapPrompt({...touch,pointerType:'mouse'})
 handlers.compositionstart();tapPrompt();handlers.compositionend()
 promptField.selectionEnd=7;tapPrompt();promptField.selectionEnd=4
 promptField.readOnly=true;tapPrompt();promptField.readOnly=false
 assert.equal(retries,0)
 tapPrompt()
 assert.equal(retries,1);assert.equal(refocuses,1)
 assert.equal(promptField.selectionStart,4);assert.equal(promptField.scrollTop,25)
 assert(!retryingPromptFocus)
 tapPrompt();assert.equal(retries,1,'Allow time for the keyboard to open')
 document.activeElement=null;tapPrompt()
 assert.equal(refocuses,2);assert.equal(retries,1)
 // Hires is a view of the same textarea. Switching must focus it in
 // the gesture itself, including when the inherited text is identical.
 document.activeElement=null
 const hiresButton=$('#hiresMode'),negativeButton=$('#negativeMode')
 hiresButton.onclick(touch)
 assert.equal(currentMasterKey(),'hrpositive')
 assert.equal(document.activeElement,promptField)
 assert.equal(config.master.hrpositive,null)
 assert.equal(refocuses,3)
 window.visualViewport.height=430
 let retained=false
 negativeButton.onpointerdown({...touch,preventDefault(){retained=true}})
 assert(retained)
 negativeButton.onclick(touch)
 assert.equal(currentMasterKey(),'hrnegative')
 assert.equal(refocuses,3)
 assert.equal(retries,1)
 promptField.value='hires only';handlers.input()
 window.visualViewport.height=740
 negativeButton.onclick(touch)
 assert.equal(currentMasterKey(),'hrpositive')
 assert.equal(config.master.hrnegative,'hires only')
 assert.equal(masterText('negative'),'')
 assert.equal(retries,2)
 assert.equal(refocuses,4)
 document.activeElement=null
 handlers.click({isTrusted:true,detail:1,pointerType:'touch'})
 assert.equal(document.activeElement,promptField)
 assert.equal(refocuses,5)
 document.activeElement=null
 running=true;hiresButton.onclick(touch);running=false
 assert.equal(refocuses,5)
 config.master.hrnegative=null
 changePromptMode('hires')
 assert.equal(refocuses,5,'Programmatic switches must not open the keyboard')
 document.activeElement=promptField
 window.visualViewport.height=430
 hiresButton.onclick(touch)
 assert.equal(currentMasterKey(),'positive')
 assert.equal(refocuses,5)
 window.visualViewport.height=740
 promptField.focus=oldFocus;promptField.blur=oldBlur;promptField.setSelectionRange=oldSelection
 promptField.scrollTop=0
 console.log('Touch keyboard retry preserves caret, skips active keyboard, gestures, selection and IME')
 }
 // A pre-existing page zoom plus real keyboard occlusion must not
 // resize the layout to the reduced visual viewport width.
 const rootStyle=document.documentElement.style,oldSetProperty=rootStyle.setProperty,viewportCSS={}
 rootStyle.setProperty=(key,value)=>{viewportCSS[key]=value}
 window.visualViewport={height:344,width:312,scale:1.25,offsetTop:80,offsetLeft:39}
 updateViewport()
 assert(promptEditing&&viewportCSS['--viewport-w']==='390px'&&viewportCSS['--viewport-h']==='430px'&&viewportCSS['--viewport-left']==='0px')
 window.visualViewport.height=592;updateViewport()
 assert(!promptEditing&&viewportCSS['--viewport-w']==='390px'&&viewportCSS['--viewport-h']==='740px')
 rootStyle.setProperty=oldSetProperty
 document.activeElement=savedActive;window.visualViewport=viewportBefore;innerWidth=previousWidth;innerHeight=previousHeight
 document.body.classList.toggle=savedToggle;updateViewport()
 console.log('Prompt keyboard detection: focus, real viewport occlusion, stale focus, zoom and rotation passed')
 const original='[tree:0.2] <lora:off:0> <lora:split:0:0.7> <hypernet:demo:0.5> <cfg:9,0.2:6> <reset:0.4:0.2>'
 importMeta(original+'\\nNegative prompt: [fog::0.3]\\nSteps: 21, Sampler: Euler a, CFG scale: 6.5, Seed: 123, Size: 736x432')
 const originalDimensions=[config.width,config.height]
 swapResolution()
 if(config.width!==originalDimensions[1]||config.height!==originalDimensions[0])throw Error('Dimension swap')
 swapResolution()
 toggleSeedLock()
 if(!config.seedLocked||newGenerationSeed(config)!=='123')throw Error('Locked seed')
 resetSeed()
 if(config.seedLocked||config.seed!=='-1')throw Error('Seed reset')
 config.seed='123'
 const beforeControl=currentMetadata()
 setMaster('positive',masterText('positive')+' <lumex:mode=tonal:lum=0.2>')
 stages[0].control={...controlDefaults(),enabled:true,key:'a'.repeat(64),model:'line'}
 setControlRange(stages[0],3,14)
 recompileFuture()
 const controlMarkers=plan.filter(e=>e.type==='control')
 if(controlMarkers.map(e=>e.node.action+':'+e.p).join()!=='on:3,off:14'||!rows.some(e=>e.type==='control'&&e.kind==='event'))throw Error('Missing inline ControlNet nodes')
 if(compactNode(controlMarkers[0],6).badge!=='add'||compactNode(controlMarkers[1],6).badge!=='remove')throw Error('Incorrect ControlNet node badges')
 const beforeRange=await buildWorkflow()
 const lumRange='<lumrange:from=5:to=15:gain=0.6:shape=left:mode=tonal:lum=0.4:strength=1>'
 setMaster('positive',masterText('positive')+' '+lumRange)
 assert.deepEqual(plan.filter(e=>e.type==='luminance').map(e=>[e.local,e.node.range,e.node.end]),[[0,false,0],[5,true,15]])
 const conditioned=await buildWorkflow(),controlSegments=conditioned.ops.filter(o=>o.type==='segment')
 assert(controlSegments.every(o=>JSON.stringify(o.route.lumRanges)===JSON.stringify([lumRange])))
 assert(controlSegments.every(o=>!o.config.prompt.includes('lumrange')))
 assert(controlSegments.every(o=>o.recipe.prompt.includes(lumRange)))
 assert.equal(controlSegments.filter(o=>o.route.lumex).length,1)
 assert.equal(conditioned.ops.filter(o=>o.type==='event'&&o.preview).length,beforeRange.ops.filter(o=>o.type==='event'&&o.preview).length)

 if(controlSegments.filter(o=>o.route.lumex).length!==1||controlSegments.some(o=>o.config.prompt.includes('lumex')||o.route.control.model!=='line'))throw Error('Conditioning plan')
 const cnInfo=currentMetadata()
 importMeta(cnInfo)
 assert.equal(stages[0].nodes.filter(n=>n.type==='luminance').length,2)
 assert(currentMetadata().includes(lumRange))
 const hrRange='<hr1lumrange:from=2:to=12:gain=0.4:shape=spotlight:mode=tonal:lum=0.5>'
 const scopeInfo=currentMetadata()
 importMeta(scopeInfo.replace('\\nNegative prompt:', ' '+hrRange+' <hr1fix:1.5:0.25:24:5>\\nNegative prompt:'))
 // Imported numbered range belongs to the hires pass only.
 assert(stages[1].nodes.some(n=>n.type==='luminance'&&n.range))
 assert(!currentMetadata(0).includes(hrRange))
 const lumPasses=(await buildWorkflow()).ops.filter(o=>o.type==='segment')
 assert(lumPasses.filter(o=>o.hires).every(o=>o.route.lumRanges?.[0]===hrRange.replace('hr1lumrange','lumrange')))
 const standalone=compileStandalone({base:{prompt:' ',negative_prompt:'',steps:21,width:736,height:432,cfg_scale:6.5,seed:123,sampler_name:'Euler a',scheduler:'Automatic'},prompt:'tree <lumex:0.3> '+lumRange+' '+hrRange+' <hr1fix:1.5:0.25:24:5>',negative:''})
 assert.equal(standalone[0][1][0].route.lumex,'<lumex:0.3>')
 assert.deepEqual(standalone[0][1][0].route.lumRanges,[lumRange])
 assert.deepEqual(standalone[1][1][0].route.lumRanges,[hrRange.replace('hr1lumrange','lumrange')])
 assert(!standalone[1][1][0].config.prompt.includes('lumrange'))
 importMeta(scopeInfo)
 if(controlPositions(stages[0]).join()!=='3,14'||!lumexTag(masterText('positive'))||!controlEvents(stages[0]).some(n=>n.action==='off'))throw Error('ControlNet metadata')
 // Verify standard Neo infotext without a Timeline supplement.
 const nativeBase='tree\\nNegative prompt: fog\\nSteps: 21, Sampler: Euler a, CFG scale: 6.5, Seed: 123, Size: 736x432'
 const nativeUnit='Module: shuffle, Model: illustriousXLShuffle_v10, Weight: 0.7, Resize Mode: Crop and Resize, Processor Res: 512, Threshold A: 0.5, Threshold B: 0.5, Guidance Start: 0, Guidance End: 0.8095238095238095, Pixel Perfect: False, Control Mode: Balanced, Hr Option: Both'
 const native='ControlNet 0: '+JSON.stringify(nativeUnit)+', CN Seed Tools 0 Vary: True, CN Seed Tools 0 Base: 99'
 importMeta(nativeBase+', Hires upscale: 1.5, Hires steps: 24, Denoising strength: 0.25, '+native)
 assert.equal(stages.length,2)
 for(const st of stages){
  const u=st.control
  assert.equal(u.enabled,true);assert.equal(u.exact,false);assert.equal(u.key,'');assert.equal(u.seed,99);assert.equal(u.vary_seed,true);assert.equal(u.module,'shuffle');assert.equal(u.model,'illustriousXLShuffle_v10');assert.equal(u.guidance_end,17/21)
 }
 await assert.rejects(buildWorkflow(),/original ControlNet reference/)
 attachControlKey(stages[0],'b'.repeat(64))
 assert.equal(stages[1].control.key,stages[0].control.key)
 const nativeFields=metadata(currentMetadata()).fields
 assert.equal(nativeFields['ControlNet 0'],nativeUnit)
 assert.equal(nativeFields['CN Seed Tools 0 Vary'],'True')
 assert.equal(nativeFields['CN Seed Tools 0 Base'],'99')
 assert.ok(nativeFields['Timeline ControlNet'])
 assert.ok(!nativeFields['ControlNet Timeline'])
 const recipe=exportRecipe(1,21)
 assert.equal(recipe.fields['ControlNet 0'],nativeUnit)
 const baseRecipe=exportRecipe(0,21)
 assert.ok(baseRecipe.fields['ControlNet 0'].endsWith('Hr Option: Both'))
 assert.equal((await buildWorkflow()).ops.filter(o=>o.type==='segment').every(o=>o.route.control?.enabled&&!o.route.control.exact),true)
 // Different settings per pass get separate native low/high units, never
 // the final segment's unit mislabeled as a base+hires unit.
 stages[1].control.weight=.9
 const separate=metadata(currentMetadata()).fields
 assert.ok(separate['ControlNet 0'].endsWith('Hr Option: Low res only'))
 assert.ok(separate['ControlNet 1'].endsWith('Hr Option: High res only'))
 assert.equal(separate['CN Seed Tools 1 Base'],'99')
 importMeta(currentMetadata())
 assert.equal(stages[1].control.weight,.9);assert.equal(stages[0].control.key,'b'.repeat(64))
 const legacy=metadata(cnInfo).fields['Timeline ControlNet']
 importMeta(nativeBase+', ControlNet Timeline: '+legacy)
 assert.equal(stages[0].control.exact,true);assert.equal(stages[0].control.key,'a'.repeat(64));assert.equal(controlPositions(stages[0]).join(),'3,14')
 // Native high-only works on hires; without hires Neo uses it on base.
 const high=nativeUnit.replace('Hr Option: Both','Hr Option: High res only')
 importMeta(nativeBase+', Hires upscale: 1.5, Hires steps: 24, ControlNet 0: '+JSON.stringify(high))
 assert.ok(!stages[0].control);assert.equal(stages[1].control.enabled,true)
 importMeta(nativeBase+', ControlNet 0: '+JSON.stringify(high))
 assert.equal(stages[0].control.enabled,true)
 // Never silently discard a second simultaneous native ControlNet.
 const beforeInvalid=currentMetadata()
 assert.throws(()=>importMeta(nativeBase+', '+native+', ControlNet 1: '+JSON.stringify(nativeUnit)),/multiple units/)
 assert.equal(currentMetadata(),beforeInvalid)
 stages[0].control.enabled=false
 assert.ok(!metadata(currentMetadata()).fields['ControlNet 0'])
 console.log('Native ControlNet import/export, hires scope, seed options, legacy metadata and missing reference passed')
 importMeta(beforeControl)
 // Direct FileReader path: no blob URL fetch on iOS.
 const oldReader=global.FileReader,oldLive=apiLive
 global.FileReader=class{readAsDataURL(file){this.result='data:image/jpeg;base64,AA==';this.onload()}}
 let sent=null
 apiLive=async d=>{sent=d;return {key:'b'.repeat(64)}}
 const uploaded=await uploadControlReference({size:4})
 if(sent.action!=='controlImage'||sent.data!=='AA=='||uploaded.key!=='b'.repeat(64))throw Error('Direct control image upload')
 apiLive=oldLive;global.FileReader=oldReader
 console.log('Inline ControlNet nodes, reference upload and Lumex metadata round trip passed')
 const savedApi=apiLive
 apiLive=async()=>({current:{checkpoint:'A',modules:[],dtype:'Auto'},presets:{SDXL:{}},preset:'SDXL',checkpoints:['A'],modules:[],dtypes:['Auto'],styles:[],extensions:[{name:'demo',label:'Demo',fields:[{label:'Strength',kind:'slider',value:.5,choices:[]}]}]})
 await loadPanels()
 showPanel('script:demo')
 $('#panelEnabled').checked=true
 $('#panelEnabled').onchange()
 const custom=await buildWorkflow()
 config.panelScripts.txt2img.demo[0]=.8
 if(custom.base.config.panelScripts.txt2img.demo[0]!==.5||custom.ops.filter(op=>op.type==='segment').some(op=>op.route.panels.scripts.demo[0]!==.5))throw Error('Panel snapshot or segment settings changed')
 delete config.panelScripts
 apiLive=savedApi
 let invalid=false
 try{panelPreferences({loraMin:1,loraMax:0})}catch{invalid=true}
 if(!invalid)throw Error('Invalid LoRA bounds accepted')
 console.log('Panels discovery, settings validation and generation snapshots passed')
 const manifest=await buildWorkflow(), parts=manifest.ops.filter(op=>op.type==='segment')
 if(manifest.base.recipe.prompt!==original||manifest.base.recipe.cfg!==6.5||manifest.base.recipe.total!==25)throw Error('Master recipe')
 if(!parts.every(op=>op.config.prompt.includes('[tree:0.2] <lora:off:0> <lora:split:0:0.7> <hypernet:demo:0.5>')))throw Error('Native network extraction')
 if(!parts.some(op=>op.route.nextReset?.target===4)||!parts.some(op=>op.route.reset&&op.route.autoSeed))throw Error('Automatic reset stream')
 {
  assert.equal(uiSettings.experimentalNodes,false)
  const mix={id:uid(),type:'cfgmix',clock:'executed',at:6,end:11,a:-1,b:-7}
  const prediction={id:uid(),type:'prediction',clock:'executed',at:8,end:13,multiplier:-0.5}
  stages[0].nodes.push(mix,prediction)
  compile()
  const disabled=(await buildWorkflow()).ops.filter(o=>o.type==='segment')
  assert(disabled.every(o=>!o.route.cfgMix&&o.route.predictionStrength===undefined))
  assert(compactNode(plan.find(e=>e.type==='prediction')).main.includes('Disabled'))
  $('#experimentalNodesOption').onchange({target:{checked:true}})
  assert.equal(uiSettings.experimentalNodes,true)
  assert(plan.some(e=>e.type==='cfgmix'&&e.local===6))
  const segs=(await buildWorkflow()).ops.filter(o=>o.type==='segment')
  const enabled=segs.flatMap(o=>o.route.points.slice(1).map(()=>o.route.cfgMix?.b))
  assert.deepEqual(enabled.slice(0,13),Array.from({length:13},(_,i)=>i>=6&&i<11?-7:undefined))
  assert(segs.some(o=>o.route.reset&&o.route.cfgMix?.a===-1))
  const strength=segs.flatMap(o=>o.route.points.slice(1).map(()=>o.route.predictionStrength))
  assert.deepEqual(strength.slice(0,15),Array.from({length:15},(_,i)=>i>=8&&i<13?-0.5:undefined))
  assert(segs.some(o=>o.route.cfgMix&&o.route.predictionStrength===-0.5))
  assert.throws(()=>validatePrediction({...prediction,at:12},25,[prediction]),/overlap/)
  assert.throws(()=>validatePrediction({...prediction,multiplier:11},25,[]),/multiplier/)
  $('#experimentalNodesOption').onchange({target:{checked:false}})
  assert((await buildWorkflow()).ops.every(o=>!o.route?.cfgMix&&o.route?.predictionStrength===undefined))
  assert.throws(()=>validateMix({...mix,at:10},25,[mix]),/overlap/)
  assert.throws(()=>validateMix(mix,10,[]),/duration/)
  console.log('CFG mix window across a rewind and automatic restoration passed')
 }
 importMeta('<cfg:9,0.2:6> <reset:0.4:0.2> forest\\nNegative prompt: blur\\nSteps: 21, Sampler: Euler a, Schedule type: Automatic, CFG scale: 6.5, Seed: 2924056021, Size: 736x432, Hires upscale: 1.5, Denoising strength: 0.25, Hires steps: 24, Hires CFG Scale: 5.5, Hires sigma reset tags: "<reset:0.4:0.2>"')
 if(plan.some(e=>['pause','checkpoint','preview'].includes(e.type))||plan.filter(e=>e.type==='noise').length!==2)throw Error('Legacy metadata import')
 if(config.img2imgImage)throw Error('Fake input')
 const beforeImport=checkpoints.length
 await run()
 if(paused||activeStep!==54||checkpoints.length!==beforeImport||!gallery.length)throw Error('Imported workflow must finish without pausing')
 const autoBase=config._baseImage
 if(!autoBase||gallery.filter(g=>g.spec.record===autoBase).length!==1||gallery[0].spec.record!==config._live.id)throw Error('Automatic hires gallery')
 // Verify a saved, unstarted workflow with the old default trio migrates.
 testWorkflow();
 const oldState=takeSnapshot()
 oldState.stages[0].nodes.find(n=>n.type==='checkpoint').name='Before first reset'
 oldState.config.img2imgImage={example:true,name:'Old example',data:'data:image/png;base64,AA'}
 loadTabState({id:branchID,name:branchName,state:oldState})
 if(stages[0].nodes.some(n=>['pause','preview','checkpoint'].includes(n.type))||config.img2imgImage)throw Error('Old default migration')
 setImg2imgEnabled(true)
 const missingSourceJobs=jobs.length
 try{await run();throw Error('missing source accepted')}catch(e){if(!e.message.includes('Choose an img2img source'))throw e}
 if(jobs.length!==missingSourceJobs)throw Error('missing source submitted')
 testWorkflow();
 await run();console.log('pause',activeStep,paused,checkpoints.length)
 if(activeStep!==12||!paused)throw Error('pause')
 const prevId=config._live.id, prevJobs=jobs.length, prevCount=gallery.length
 if($('#dockImage').src!=='/'+prevId+'.webp')throw Error('native preview must use original WebP')
 openDockPreview()
 if($('#viewerImage').src!=='/'+prevId+'.webp'||$('#viewerOpenPNG').href!=='/'+prevId+'.webp')throw Error('lightbox must use original WebP')
 await manualDecode()
 if(activeStep!==12||!paused||config._live.id!==prevId||jobs.length!==prevJobs||gallery.length!==prevCount+1||!gallery[0].spec.decoded)throw Error('latent decode changed generation '+JSON.stringify({activeStep,paused,id:config._live.id,prevId,jobs:jobs.length,prevJobs,gallery:gallery.length,prevCount,decoded:gallery[0]?.spec.decoded,liveLock,running}))
 if(!gallery[0].src.endsWith('-latent.jpeg')||gallery[0].spec.format!=='jpeg'||!imagePath(prevId,false,'heif').endsWith('-display.png')||!imagePath(prevId,false,'heif',true).endsWith('.heif'))throw Error('image format paths')
 const savedCheckpoints=checkpoints.length
 const removed=gallery[0].id,beforeRemoval=gallery.length
 removeGalleryImage(removed)
 if(gallery.length!==beforeRemoval-1||gallery.some(g=>g.id===removed)||checkpoints.length!==savedCheckpoints)throw Error('Individual gallery removal')
 if(fsCheckClearButton())throw Error('Bulk gallery clear button still present')
 // Saving an edited future from the same latent creates an independent version.
 const originalCP=tabCheckpoints()[0]
 restoreSnapshot(originalCP,false,true)
 const oldStateJson=JSON.stringify(originalCP.state)
 const editID=uid()
 stages[0].nodes.push({id:editID,type:'preview',clock:'scheduler',at:20})
 recompileFuture()
 const editJobs=jobs.length,editGallery=JSON.stringify(gallery),editCursor=cursor,editLatent=config._live.id
 if($('#newCheckpointBtn').disabled)throw Error('Checkpoint create disabled at pause')
 const newCP=createCheckpoint()
 if(!newCP||newCP.id===originalCP.id||newCP.state.config._live.id!==editLatent||newCP.state.cursor!==editCursor||newCP.state.activeStep!==12||!newCP.state.stages[0].nodes.some(n=>n.id===editID))throw Error('Edited checkpoint not saved')
 const editedGallery=gallery[0],originalGallery=gallery.find(g=>g.checkpointId===originalCP.id)
 if(JSON.stringify(originalCP.state)!==oldStateJson||jobs.length!==editJobs||JSON.stringify(gallery.slice(1))!==editGallery||workspaceTabs.find(t=>t.id===branchID).checkpointId!==newCP.id||!protectedRecords().includes(editLatent))throw Error('Checkpoint save changed history or sampler')
 if(editedGallery.checkpointId!==newCP.id||editedGallery.spec.record!==editLatent||gallerySelected!==editedGallery.id||originalGallery.spec.record!==editLatent||editedGallery.id===originalGallery.id||!$('#galleryList').innerHTML.includes('gallery-cp-mark'))throw Error('Edited checkpoint did not create distinct selected gallery thumbnail')
 if(!await restoreGalleryImage(originalGallery.id)||stages[0].nodes.some(n=>n.id===editID)||gallerySelected!==originalGallery.id)throw Error('Original gallery version restore')
 if(!await restoreGalleryImage(editedGallery.id)||!stages[0].nodes.some(n=>n.id===editID)||gallerySelected!==editedGallery.id)throw Error('Edited gallery version restore')
 await repaint(previewSpec.render,previewSpec)
 if(gallerySelected!==editedGallery.id)throw Error('Repaint lost selected checkpoint version')
 restoreSnapshot(originalCP,false,true)
 if(stages[0].nodes.some(n=>n.id===editID)||JSON.stringify(originalCP.state)!==oldStateJson||config._live.id!==editLatent||activeStep!==12)throw Error('Original checkpoint was overwritten')
 restoreSnapshot(newCP,false,true)
 if(!stages[0].nodes.some(n=>n.id===editID)||config._live.id!==editLatent||activeStep!==12)throw Error('Edited checkpoint cannot restore')
 liveLock=true;uiState()
 if(createCheckpoint()!==undefined)throw Error('Checkpoint save during busy state')
 liveLock=false;restoreSnapshot(originalCP,false,true)
 removeGalleryImage(editedGallery.id);removeCheckpoint(newCP.id)
 console.log('Create checkpoint: independent gallery versions sharing one latent, with stable selection and no sampling')


 await run();console.log('complete',activeStep,total,paused, gallery.length, jobs.length,jobs.map(x=>[x.route.points[0],x.route.points.at(-1),x.config.cfg_scale]))
 if(activeStep!==total||paused||!jobs.some(j=>j.route.reset)||!jobs.some(j=>j.route.sourceId))throw Error('completion')
 if(workspaceTabs.find(t=>t.id===branchID).checkpointId)throw Error('Old checkpoint still marked current after sampling advanced')
 restoreSnapshot(checkpoints[0]);console.log('restored',activeStep,config._live.id);duplicateTabById(branchID);await run();console.log('branched',activeStep,total)
 if(activeStep!==total)throw Error('branch')
 resetRun();setImg2imgEnabled(true);config.img2imgImage={name:"Test source",data:"data:image/png;base64,AA",width:864,height:488};let before=jobs.length
 const priorPerformance=prefs.performance;prefs.performance=true
 await run()
 if(!jobs[before].route.image||jobs[before].route.strength!==.5||activeStep!==12)throw Error('img2img')
 assert.equal(config.img2imgImage.savedKey,'d'.repeat(64))
 assert.equal(metadata(currentMetadata()).fields['Timeline Img2img'],'d'.repeat(64))
 assert(timings.some(t=>t.id===config._live.id&&t.text.includes('124.5 ms processing')))
 prefs.performance=priorPerformance
 if(!jobs.some(j=>j.config.cfg_scale===3))throw Error('cfg change')
 console.log('img2img paused',activeStep)
 resetRun()
 const start=jobs.length
 testWorkflow('<seed:0:0.3> <seed:4294967295:14> <hrseed:29:0.5> <testnode:8:4> '+testSample)
 const seeds=plan.filter(e=>e.type==='seed')
 if(seeds.length!==3||seeds.map(e=>e.global).join()!=='10,14,53')throw Error('seed timing')
 await run()
 if(config._noiseSeed!==0||activeStep!==12)throw Error('paused seed')
 const cp=tabCheckpoints().find(x=>x.state.config._noiseSeed===0)
 if(!cp)throw Error('missing checkpoint')
 await run()
 const segments=jobs.slice(start)
 if(segments.some(j=>j.config.prompt.includes('<seed:')||j.config.prompt.includes('<hrseed:')||j.config.prompt.includes('<testnode:')))throw Error('tag leaked')
 if(segments.filter(j=>j.route.reseed!=null).map(j=>j.route.reseed).join()!=='0,4294967295,29')throw Error('seed sequence')
 if(!segments.some(j=>j.config.cfg_scale===8))throw Error('plugin')
 if(segments.find(j=>j.route.sourceId).route.reseed!=null)throw Error('hires isolation')
 const reset=segments.find(j=>j.route.reset)
 if(reset.route.reseed!==4294967295)throw Error('reset order')
 restoreSnapshot(cp)
 if(config._noiseSeed!==0||config._reseed!=null)throw Error('restore')
 const resume=jobs.length
 await run()
 if(jobs[resume].route.reseed!=null||jobs.slice(resume).find(j=>j.route.reset).route.seed!==reset.route.seed)throw Error('replay')
 if(injectionSeed({node:{noiseSeed:0}})!==0)throw Error('override')
 resetRun()
 testWorkflow('<seed:33:14> '+testSample)
 const seed=plan.find(e=>e.type==='seed')
 const noise=plan.find(e=>e.type==='noise')
 config.eventOrder={[orderKey(seed)]:[noise.node.id,seed.node.id]}
 const first=jobs.length
 await run();await run()
 const route=jobs.slice(first).find(j=>j.route.reset).route
 if(route.reseed!=null||route.afterSeed!==33)throw Error('post-reset seed order')
 console.log('seed scheduling, plugin and restore passed')
 resetRun();importMeta(testSample)
 const hiresIndex=rows.findIndex(e=>e.type==='hires')
 const attrs={}
 const previewButton={dataset:{previewBefore:String(hiresIndex)},setAttribute(k,v){attrs[k]=v}}
 const oldQuery=document.querySelectorAll
 document.querySelectorAll=sel=>sel==='[data-preview-before]'?[previewButton]:[]
 renderTimeline()
 const beforeHTML=$('#timeline').innerHTML
 previewButton.onclick()
 if(attrs['aria-pressed']!=='true'||!previewBeforeEnabled(rows[hiresIndex])||!previewButton.title.startsWith('Disable')||$('#timeline').innerHTML!==beforeHTML)throw Error('Preview first tap')
 previewButton.onclick()
 if(attrs['aria-pressed']!=='false'||previewBeforeEnabled(rows[hiresIndex])||!previewButton.title.startsWith('Enable'))throw Error('Preview second tap')
 document.querySelectorAll=oldQuery
 $('#pauseBeforeHiresOption').onchange({target:{checked:true}})
 const jobStart=jobs.length
 await run()
 const boundary=plan[cursor]
 if(!paused||boundary?.type!=='hires'||activeStage!==0||!config._live||config._live.sigma!==0||jobs.slice(jobStart).some(j=>j.route.sourceId))throw Error('Must pause before hires')
 const base=config._live.id
 if(!gallery.some(g=>g.spec.record===base&&g.spec.render)||!viewerSamples.some(g=>g.file===base))throw Error('Base gallery before paused hires')
 const snapshot=takeSnapshot()
 loadTabState({id:branchID,name:branchName,state:snapshot})
 const queuedStages=stages.length
 await hiresNow()
 if(stages.length!==queuedStages)throw Error('Queued hires should not duplicate')
 if(paused||cursor!==plan.length||!jobs.slice(jobStart).some(j=>j.route.sourceId===base))throw Error('Resume must enter hires')
 if(gallery.filter(g=>g.spec.record===base&&!g.spec.decoded).length!==1||gallery[0].spec.record!==config._live.id)throw Error('Base preserved and hires newest')
 $('#pauseBeforeHiresOption').onchange({target:{checked:false}})
 console.log('Preview toggle and automatic hiresfix pause passed')
 resetRun();testWorkflow()
 document.visibilityState='hidden'
 await run()
 const offlineId=remoteId,jobCount=jobs.length
 if(!offlineId||simulation.state.status!=='paused'||cursor!==0)throw Error('Disconnected run')
 document.visibilityState='visible'
 remoteReady=false;remoteOffset=0
 await syncRemote()
 if(!paused||activeStep!==12||!config._live||jobs.length!==jobCount)throw Error('Reload at pause')
 const checkpointCount=checkpoints.length
 remoteId=offlineId;remoteReady=false;remoteOffset=0
 await syncRemote()
 if(checkpoints.length!==checkpointCount)throw Error('Duplicated checkpoint')
 document.visibilityState='hidden';await run()
 remoteReady=false;remoteOffset=0
 const completedJobs=jobs.length
 document.visibilityState='visible';await syncRemote()
 if(activeStep!==total||running||paused||jobs.length!==completedJobs||!gallery.some(g=>g.spec.record===config._live.id))throw Error('Reload after completed hires')
 console.log('Disconnected run, reload, idempotent checkpoints and gallery recovery passed')
 // Reproduce restoring a saved configuration after page reset, then pressing
 // Resume, with multiple scheduled checkpoints and disconnected completion.
 grouped=true
 importMeta('forest\\nSteps: 21, Sampler: Euler a, CFG scale: 6, Seed: 42, Size: 736x432')
 const cpNodes=[4,9,15].map(at=>({id:uid(),type:'checkpoint',clock:'scheduler',at,name:'At '+at}))
 stages[0].nodes.push(...cpNodes,{id:uid(),type:'pause',clock:'scheduler',at:9})
 draw()
 const savedGet=localStorage.getItem,savedSet=localStorage.setItem,savedRemove=localStorage.removeItem,storage=new Map()
 localStorage.getItem=k=>storage.get(k)||null;localStorage.setItem=(k,v)=>storage.set(k,v);localStorage.removeItem=k=>storage.delete(k)
 persistSaves()
 let loadedId=loadSaves(copyState(savedWorkspace.saves))
 loadTabState(workspaceTabs.find(t=>t.id===loadedId))
 await run()
 if(!paused||activeStep!==9||tabCheckpoints().length!==2)throw Error('Loaded configuration did not capture both scheduled checkpoints')
 const firstTwo=tabCheckpoints().map(c=>[c.id,JSON.stringify(c.state),c.state.config._live.id])
 if(firstTwo[0][2]===firstTwo[1][2])throw Error('Scheduled checkpoints share an incorrect latent')
 // A second page reload at the pause, then resume while disconnected.
 persistSaves();loadedId=loadSaves(copyState(savedWorkspace.saves));loadTabState(workspaceTabs.find(t=>t.id===loadedId))
 document.visibilityState='hidden';await run()
 document.visibilityState='visible';remoteReady=false;remoteOffset=0
 await syncRemote()
 if(activeStep!==21||paused||tabCheckpoints().length!==3)throw Error('Scheduled checkpoint completion after Resume')
 for(const [id,state,record] of firstTwo){
  const cp=tabCheckpoints().find(c=>c.id===id)
  if(JSON.stringify(cp?.state)!==state||!records.some(r=>r.id===record)||!protectedRecords().includes(record))throw Error('Earlier checkpoint replaced or evicted on completion')
 }
 const finalRecord=config._live.id
 for(const n of cpNodes){
  const event=plan.find(e=>e.node?.id===n.id),saved=tabCheckpoints().find(c=>c.nodeId===n.id)
  if(!saved||saved.state.activeStep!==n.at||saved.state.config._live.id===finalRecord||!gallery.some(g=>g.checkpointId===saved.id&&g.spec.record===saved.state.config._live.id))throw Error('Scheduled checkpoint missing from gallery or replaced by final render')
 }
 const completedState=takeSnapshot(),cpEvent=plan.find(e=>e.node?.id===cpNodes[0].id)
 if(!restoreTimelineCheckpoint(cpEvent)||activeStep!==4||config._live.id!==tabCheckpoints().find(c=>c.nodeId===cpNodes[0].id).state.config._live.id)throw Error('Completed node does not restore its own latent')
 // Recompiled plan may shift event offsets; restoring a stable node anchor
 // must not mistakenly restore the final timeline cursor instead.
 const stable=takeSnapshot(),expectedCursor=cursor
 stable.cursor=plan.length
 loadTabState({id:branchID,name:branchName,state:stable})
 if(cursor!==expectedCursor||activeStep!==4)throw Error('Checkpoint cursor anchor not restored')
 loadTabState({id:branchID,name:branchName,state:completedState})
 localStorage.getItem=savedGet;localStorage.setItem=savedSet;localStorage.removeItem=savedRemove
 console.log('Scheduled checkpoints remain distinct and restorable after saved-config reload, Resume and disconnected completion')


 grouped=true
 importMeta(original+'\\nNegative prompt: [fog::0.3]\\nSteps: 21, Sampler: Euler a, CFG scale: 1, Seed: 123, Size: 736x432')
 const baselineJobs=jobs.length
 await run()
 if(jobs.length!==baselineJobs+1||activeStep!==25||cursor!==plan.length)throw Error('Grouped reset pass')
 const firstGeneration=config.generationId
 const checkpoint=saveCheckpoint('Final')
 const oldGallery=gallery.length,priorDockSrc=$('#dockImage').src
 toggleSeedLock()
 document.visibilityState='hidden'
 await startNew()
 openDockPreview()
 assert(!$('#browserDetail').hidden&&$('#viewerImage').src===priorDockSrc&&!previewSpec&&!config._live)
 if(tabCheckpoints().length||archive[0].id!==checkpoint.id||gallery.length!==oldGallery+1||!gallery[0].pending||config.generationId===firstGeneration||config.seed!=='123')throw Error('New generation with seed lock')
 document.visibilityState='visible'
 await syncRemote()
 assert($('#dockImage').src!==priorDockSrc&&$('#viewerImage').src===$('#dockImage').src)
 assert(lightboxGallery[lightboxIndex].id===gallerySelected&&!$('#browserDetail').hidden)
 browserCloseDetail()
 if(gallery.length!==oldGallery+1||seedGallery()[0].spec.record!==config._live.id||!seedGallery().some(g=>g.checkpointId===checkpoint.id)||seedOrder.filter(k=>k==='123').length!==1)throw Error('Locked seed history lost')
 resetSeed()
 if(config.seedLocked||config.seed!=='123')throw Error('Seed reset modified completed generation')
 restoreArchived(checkpoint)
 if(config.seed!=='123'||config._live.id!==checkpoint.state.config._live.id)throw Error('Archive restore')
 const oldStep=activeStep
 const priorRecord=config._live.id
 stages[0].nodes.push({id:uid(),type:'noise',at:21,clock:'scheduler',mode:'exact',target:'16',recovery:'custom',added:5})
 recompileFuture()
 if(!paused||total!==oldStep+5||plan[cursor].type!=='noise'||!masterText('positive').includes(':steps=5>'))throw Error('Append steps and portable reset tag')
 await run()
 if(jobs.at(-1).parent!==priorRecord||activeStep!==oldStep+5||!tabCheckpoints().length)throw Error('Extended generation')
 const completed=config._live.id
 const beforeHires=jobs.length
 await hiresNow()
 if(jobs.length!==beforeHires+1||jobs.at(-1).route.sourceId!==completed||activeStage!==1)throw Error('One tap hires')
 if(gallery.filter(g=>g.spec.record===completed&&!g.spec.decoded).length!==1||gallery[0].spec.record!==config._live.id)throw Error('One tap hires preserves base')
 // Repeated Hiresfix uses the preceding output as its source and preserves
 // the completed pass settings, records, seed, checkpoints and gallery.
 const firstHires=config._live.id,firstHiresSettings=JSON.stringify(stages[1]),firstHiresStep=activeStep
 const draft=hiresDraft()
 if($('#hiresNow').disabled||!canEditHires()||draft===stages[1]||draft.steps!==stages[1].steps)throw Error('Repeated hires availability')
 const inputFields=[{dataset:{hires:'steps'},type:'range',value:'7',min:'1',max:'300'},
  {dataset:{hires:'cfg'},type:'range',value:'4',min:'0',max:'30'},
  {dataset:{hires:'strength'},type:'number',value:'0.2'},
  {dataset:{hires:'scale'},type:'number',value:'1.2'},
  {dataset:{hires:'upscaler'},type:'select-one',value:'Latent (nearest-exact)'}]
 inputFields.forEach(el=>el.closest=()=>null)
 const oldFields=$('#hiresFields').querySelectorAll
 $('#hiresFields').querySelectorAll=()=>inputFields
 renderHiresSettings()
 updateUpscalers([...defaultUpscalers,'4x-UltraSharp'])
 renderHiresSettings()
 const formMarkup=$('#hiresFields').innerHTML
 if(!formMarkup.includes('<select data-hires="upscaler"')||!formMarkup.includes('4x-UltraSharp')||!upscalerOptions('Imported custom').includes('value="Imported custom" selected'))throw Error('Forge upscaler dropdown or imported choice')
 if($('#hiresSettingsTitle').textContent!=='Next Hiresfix'||formMarkup.includes(' disabled'))throw Error('Next hires fields must be unlocked')
 inputFields.forEach(el=>el.onchange())
 if($('#hiresFields').innerHTML!==formMarkup||draft.steps!==7||draft.cfg!==4||draft.strength!==.2||draft.scale!==1.2||draft.upscaler!=='Latent (nearest-exact)')throw Error('Next hires edits lost or form rebuilt')
 $('#hiresFields').querySelectorAll=oldFields
 assert(formMarkup.includes('nextHSampler')&&formMarkup.includes('nextHScheduler')&&formMarkup.includes('rollNextHiresSeed'))
 assert.equal(draft.sampler,undefined)
 assert.equal(draft.scheduler,undefined)
 $('#nextHSeed').disabled=false
 $('#rollNextHiresSeed').onclick()
 assert.equal(draft.seed,-1)
 for(const [label,value] of [['Sampler','Euler'],['Scheduler','Karras'],['Seed','0']]){
  const input=$('#nextH'+label);input.value=value;input.onchange()
 }
 const previousJobs=jobs.length,previousGallery=gallery.length,seedBefore=config.seed,checkpointBefore=tabCheckpoints().length
 await hiresNow()
 if(stages.length!==3||activeStage!==2||activeStep!==firstHiresStep+7||jobs.length!==previousJobs+1)throw Error('Repeated hires pass')
 if(jobs.at(-1).route.sourceId!==firstHires||jobs.at(-1).parent!==null||jobs.at(-1).config.cfg_scale!==4||jobs.at(-1).route.strength!==.2||jobs.at(-1).route.upscaler!=='Latent (nearest-exact)'||jobs.at(-1).config.width!==Math.round(records.find(r=>r.id===firstHires).width*draft.scale/8)*8)throw Error('Repeated hires source/settings')
 if(JSON.stringify(stages[1])!==firstHiresSettings||config.seed!==seedBefore||tabCheckpoints().length!==checkpointBefore)throw Error('Repeated hires modified history')
 if(gallery.length!==previousGallery+1||gallery[0].spec.record!==config._live.id||gallery[1].spec.record!==firstHires||$('#hiresNow').disabled)throw Error('Repeated hires gallery')
 assert.equal(jobs.at(-1).config.sampler_name,'Euler')
 assert.equal(jobs.at(-1).config.scheduler,'Karras')
 assert.equal(jobs.at(-1).config.seed,0)
 assert(masterText('positive').includes(':sampler=Euler:scheduler=Karras:seed=0>'))
 const secondHires=config._live.id,limit=nextHiresScaleLimit(),thirdDraft=hiresDraft()
 assert.equal(thirdDraft.seed,undefined)
 assert.equal(thirdDraft.sampler,undefined)
 assert.equal(thirdDraft.scheduler,undefined)
 if(thirdDraft.scale>limit||thirdDraft.steps!==7)throw Error('Safe next hires settings')
 await hiresNow()
 if(activeStage!==3||jobs.at(-1).route.sourceId!==secondHires||jobs.at(-1).config.width>2048||jobs.at(-1).config.height>2048||gallery[1].spec.record!==secondHires)throw Error('Third hires pass')
 console.log('Repeated Hiresfix chaining, editable settings, history, gallery and dimension limits passed')
 // A gallery checkpoint must preserve the exact earlier timeline, not just
 // attach its pixels or latent to the currently displayed plan.
 const baseImage=gallery.find(g=>g.spec.record===completed&&!g.spec.decoded)
 const finalImage=gallery[0],historyCount=gallery.length,historyTab=branchID,manualCount=tabCheckpoints().length
 if(!galleryRestorable(baseImage)||baseImage.state.stages.length!==1||!protectedRecords().includes(baseImage.spec.record))throw Error('Gallery latent history retention')
 const immutable=JSON.stringify(baseImage.state)
 // Persisted gallery snapshots must be sufficient after a reload.
 gallery=JSON.parse(JSON.stringify(gallery))
 if(!await restoreGalleryImage(baseImage.id)||branchID!==historyTab||stages.length!==1||activeStage!==0||config._live.id!==completed||previewSpec.record!==completed||gallerySelected!==baseImage.id||gallery.length!==historyCount||tabCheckpoints().length!==manualCount||cursor!==plan.length)throw Error('Restore base gallery')
 if(!await restoreGalleryImage(finalImage.id)||activeStage!==3||config._live.id!==finalImage.spec.record||stages.length!==4)throw Error('Restore forward gallery history')
 // In the gallery viewer every navigation path restores the selected history,
 // without dismissing the viewer or mutating the gallery. A late response must
 // not override a more recent selection.
 openGalleryImage(finalImage.id)
 if($('#lightboxBottom').hidden!==true||$('#viewerRemoveGallery').hidden)throw Error('Compact full-height gallery viewer')
 const finalIndex=lightboxIndex,baseIndex=lightboxGallery.findIndex(g=>g.id===baseImage.id)
 if(!await moveLightbox(baseIndex-finalIndex)||$('#browserDetail').hidden||config._live.id!==completed||gallerySelected!==baseImage.id||previewSpec.record!==completed||$('#dockImage').src!==baseImage.src)throw Error('Viewer backward restoration')
 if(!await moveLightbox(finalIndex-baseIndex)||$('#browserDetail').hidden||config._live.id!==finalImage.spec.record||gallerySelected!==finalImage.id||$('#dockImage').src!==finalImage.src)throw Error('Viewer forward restoration')
 const originalApiLive=apiLive,pendingViewer=[]
 apiLive=()=>new Promise(resolve=>pendingViewer.push(resolve))
 const previousMove=moveLightbox(baseIndex-finalIndex),latestMove=moveLightbox(finalIndex-baseIndex)
 pendingViewer[1]({records});await latestMove
 pendingViewer[0]({records});await previousMove
 apiLive=originalApiLive
 if(config._live.id!==finalImage.spec.record||gallerySelected!==finalImage.id)throw Error('Stale viewer navigation overwrote selection')
 running=true;await moveLightbox(baseIndex-finalIndex);running=false
 if(config._live.id!==finalImage.spec.record||gallerySelected!==finalImage.id)throw Error('Viewer must not restore while sampling')
 await moveLightbox(finalIndex-baseIndex)
 browserCloseDetail()
 if($('#browserDetail').hidden!==true||config._live.id!==finalImage.spec.record)throw Error('Viewer selection lost on close')
 console.log('Viewer navigation restores checkpoints and preview, keeps viewer open, ignores stale requests and preserves active run')
 await restoreGalleryImage(baseImage.id)
 if(!canEditHires()||hiresDraft()===stages[0]||$('#hiresSettingsTitle').textContent!=='Next Hiresfix')throw Error('Base checkpoint next hires editable')
 hiresDraft().strength=.18
 const branchJobs=jobs.length
 await hiresNow()
 if(jobs.length!==branchJobs+1||jobs.at(-1).route.sourceId!==completed||jobs.at(-1).route.strength!==.18||JSON.stringify(gallery.find(g=>g.id===baseImage.id).state)!==immutable||!gallery.some(g=>g.id===finalImage.id))throw Error('Branch from immutable gallery checkpoint')
 await restoreGalleryImage(finalImage.id)
 if(config._live.id!==finalImage.spec.record)throw Error('Original future gallery history lost')
 console.log('Gallery checkpoints restore backward/forward, retain source and branch without altering history')
 for(let i=0;i<12;i++)saveCheckpoint('item '+i)
 archiveCurrent()
 if(archive.length!==10||archive[0].name!=='item 11')throw Error('FIFO archive')
 console.log('Grouped pass, New, gallery, archived state and one-tap hires passed')
 // Test real pointer handler paths with independent mock surfaces.
 const handlers={},surface={classList:{add(){},remove(){}},getBoundingClientRect(){return {left:0,top:0,width:300,height:200}}}
 const img={style:{},naturalWidth:300,naturalHeight:200,addEventListener(type,fn){handlers[type]=fn}}
 const zoom=attachImageZoom(surface,img)
 const pointer=(type,id,x,y)=>handlers[type]({pointerType:'touch',button:0,pointerId:id,clientX:x,clientY:y})
 pointer('pointerdown',1,100,100);pointer('pointerdown',2,200,100)
 pointer('pointermove',1,50,100);pointer('pointermove',2,250,100)
 if(img.style.transform!=='translate(0px,0px) scale(2)'||!zoom.suppressClick())throw Error('Pinch zoom')
 pointer('pointerup',2,250,100);pointer('pointermove',1,1000,1000)
 if(img.style.transform!=='translate(150px,100px) scale(2)')throw Error('Bounded zoom pan')
 pointer('pointerup',1,1000,1000)
 if(!img.style.transform.endsWith('scale(2)'))throw Error('Zoom persists')
 handlers.contextmenu()
 if(!img.style.transform.endsWith('scale(2)'))throw Error('Native menu preserves zoom')
 zoom.reset()
 if(img.style.transform!=='')throw Error('Reset zoom')
 pointer('pointerdown',1,100,100);pointer('pointerdown',2,200,100)
 pointer('pointermove',2,1000,100)
 if(!img.style.transform.endsWith('scale(6)'))throw Error('Zoom maximum')
 pointer('pointercancel',2,1000,100);pointer('pointercancel',1,100,100);zoom.reset()
 // Full-height viewer must allow even panoramic images to cover a tall
 // screen with a pinch, rather than stopping at the old fixed 6x ceiling.
 const fullHandlers={},fullSurface={classList:{add(){},remove(){}},getBoundingClientRect(){return {left:0,top:0,width:300,height:750}}}
 const fullImg={style:{},naturalWidth:1200,naturalHeight:300,addEventListener(type,fn){fullHandlers[type]=fn}}
 attachImageZoom(fullSurface,fullImg,{swipe:true})
 const fullPointer=(type,id,x,y)=>fullHandlers[type]({pointerType:'touch',button:0,pointerId:id,clientX:x,clientY:y})
 fullPointer('pointerdown',1,120,375);fullPointer('pointerdown',2,180,375)
 fullPointer('pointermove',2,1000,375)
 if(!fullImg.style.transform.endsWith('scale(10)'))throw Error('Full-height panoramic pinch cover')
 // Match Forge Mobile: stationary taps on the image element/letterbox
 // dismiss, whereas gestures and native long-press never dismiss.
 const tapHandlers={},tapImage={style:{},naturalWidth:300,naturalHeight:200,addEventListener(type,fn){tapHandlers[type]=fn},setPointerCapture(){}}
 let dismissals=0
 const tapZoom=attachImageZoom(surface,tapImage,{swipe:true,onTap:()=>dismissals++})
 const tap=(type,id,x,y,timeStamp=0,pointerType='touch')=>tapHandlers[type]({pointerType,button:0,pointerId:id,clientX:x,clientY:y,timeStamp})
 const click=()=>tapHandlers.click()
 tap('pointerdown',1,100,100);tap('pointerup',1,100,100,600);click()
 if(dismissals)throw Error('Long press dismissed viewer')
 tap('pointerdown',1,100,100);tapHandlers.contextmenu();tap('pointerup',1,100,100,100);click()
 if(dismissals)throw Error('Native save menu dismissed viewer')
 tap('pointerdown',1,100,100);tap('pointerdown',2,200,100);tap('pointermove',2,250,100);tap('pointerup',2,250,100);tap('pointerup',1,100,100);click()
 if(dismissals)throw Error('Pinch dismissed viewer')
 tap('pointerdown',1,100,100);tap('pointermove',1,130,100);tap('pointerup',1,130,100);click()
 if(dismissals)throw Error('Pan dismissed viewer')
 tap('pointerdown',1,80,30);tap('pointerup',1,80,30,100);click()
 if(dismissals!==1)throw Error('Tap after zoom did not dismiss viewer')
 tapZoom.reset()
 tap('pointerdown',1,30,30);tap('pointerup',1,45,30);click()
 if(dismissals!==1)throw Error('Moved release dismissed viewer')
 tap('pointerdown',1,100,100);tap('pointercancel',1,100,100);click()
 if(dismissals!==1)throw Error('Canceled press dismissed viewer')
 // A swipe triggers navigation; the click Safari may emit on release must
 // not close the newly selected image, including when no move event arrives.
 openGalleryImage(gallery[0].id)
 const beforeSwipeIndex=lightboxIndex
 running=true
 tap('pointerdown',1,100,100);tap('pointerup',1,200,100);click()
 if(dismissals!==1||lightboxIndex!==beforeSwipeIndex-1||$('#browserDetail').hidden)throw Error('Swipe release dismissed viewer')
 running=false;browserCloseDetail()
 tap('pointerdown',1,100,100,0,'mouse');tap('pointerup',1,100,100,50,'mouse');click()
 if(dismissals!==2)throw Error('Mouse click did not dismiss viewer')
 console.log('Pinch, zoom bounds, pan, native menu, cancellation and Mobile tap-dismiss passed')
 // Use the actual viewer navigation callbacks. Fitted image size is identical
 // for these resolutions, so the exact CSS zoom/pan must be unchanged.
 const viewerImg=$('#viewerImage'),viewerHandlers=viewerImg.listeners
 const viewerPointer=(type,id,x,y)=>viewerHandlers[type]({pointerType:'touch',button:0,pointerId:id,clientX:x,clientY:y,timeStamp:0})
 const comparisonItems=[{id:'compare1',transient:true,src:'low.webp',branch:'comparison',spec:{width:800,height:400,step:10}},
 {id:'compare2',transient:true,src:'high.webp',branch:'comparison',spec:{width:1600,height:800,step:20}},
 {id:'compare3',transient:true,src:'portrait.webp',branch:'comparison',spec:{width:400,height:800,step:30}}]
 lightboxGallery=comparisonItems;openLightbox('gallery',0)
 viewerPointer('pointerdown',1,130,25);viewerPointer('pointerdown',2,190,25)
 viewerPointer('pointermove',1,40,25);viewerPointer('pointermove',2,280,25)
 viewerPointer('pointerup',2,280,25);viewerPointer('pointermove',1,50,65);viewerPointer('pointerup',1,50,65)
 const comparisonTransform=viewerImg.style.transform
 if(!comparisonTransform.endsWith('scale(4)')||comparisonTransform.includes('translate(0px,0px)'))throw Error('Comparison gesture did not zoom/pan')
 await $('#viewerNext').onclick()
 if(viewerImg.style.transform!==comparisonTransform||viewerImg.src!=='high.webp')throw Error('Viewer lost comparison zoom on high resolution')
 await $('#viewerPrev').onclick()
 if(viewerImg.style.transform!==comparisonTransform||viewerImg.src!=='low.webp')throw Error('Viewer lost comparison zoom on return')
 await $('#viewerPrev').onclick()
 if(viewerImg.style.transform!==comparisonTransform)throw Error('Viewer reset at first-image boundary')
 await $('#viewerNext').onclick();await $('#viewerNext').onclick()
 if(!viewerImg.style.transform.endsWith('scale(4)')||viewerImg.style.transform===comparisonTransform)throw Error('Different aspect ratio should clamp normalized position')
 browserCloseDetail();openLightbox('gallery',0)
 if(viewerImg.style.transform!=='')throw Error('New viewer session should start fitted')
 browserCloseDetail()
 console.log('Viewer arrows preserve zoom and normalized focus across resolutions; different ratios clamp; reopening resets')

 const savedGallery=gallery
 gallery=[{id:'new',src:'new.webp',branch:'test',spec:{step:2}},{id:'old',src:'old.webp',branch:'test',spec:{step:1}}]
 renderGallery()
 const markup=$('#galleryList').innerHTML
 if(markup.indexOf('data-gallery="old"')>=markup.indexOf('data-gallery="new"')||gallery[0].id!=='new')throw Error('Gallery order')
 gallery=savedGallery
 renderGallery()
 config.timelineCollapsed=true
 config.collapsedPasses=stages.map(s=>s.id)
 renderTimeline()
 const timelineMarkup=$('#timeline').innerHTML
 if(!timelineMarkup.includes('class="passhead ')||timelineMarkup.includes('data-pass-toggle')||timelineMarkup.includes(' hidden'))throw Error('Passes must be expanded')
 setPromptButtonsCollapsed(true)
 assert(panelPreferences({}).ezScroll&&!$('#remoteScroll').hidden)
 for(const checked of [false,true]){
  $('#pref_ezScroll').onchange({target:{checked}})
  assert($('#remoteScroll').hidden===!checked)
  assert(uiSettings.panels.ezScroll===checked)
 }
 if(!$('#promptGroups').hidden||!uiSettings.promptButtonsCollapsed)throw Error('Collapse prompt buttons')
 setPromptButtonsCollapsed(false)
 if($('#promptGroups').hidden||uiSettings.promptButtonsCollapsed)throw Error('Expand prompt buttons')
 // Horizontal gestures on the editor must not select other workspace tabs.
 setAppView('generate')
 const editorGestures=$('.editor-pane').listeners
 editorGestures.touchstart?.({touches:[{clientX:260,clientY:100}],target:{closest:()=>null}})
 editorGestures.touchend?.({touches:[],changedTouches:[{clientX:100,clientY:100}]})
 if(appView!=='generate'||editorGestures.touchstart||editorGestures.touchend)throw Error('Editor swipe navigation must be removed')
 $('#appTimeline').onclick()
 if(appView!=='timeline')throw Error('Timeline tab tap navigation')
 $('#appGenerate').onclick()
 if(appView!=='generate')throw Error('Prompt tab tap navigation')
 $('#img2imgView').open=false
 setAppView('img2img')
 if(appView!=='params'||$('#img2imgView').hidden||!$('#img2imgView').open)throw Error('Img2img shortcut must expand settings')
 console.log('Gallery ordering, always-expanded timeline, collapsible prompt buttons and img2img navigation passed')
 // Portable numbered tags compile in Timeline and the standalone Forge extension.
 const portable='forest <lora:test:0> <reset:0.4:0.2> <cfg:6,0.5:5> <hr1fix:1.5:0.25:24:5:upscaler=Latent> <hr2fix:1.2:0.2:10:4:upscaler=Latent> <hr2reset:0.4:0.2> <hr2seed:23:0.5> <hr2cfg:7,0.5:1>'
 importMeta(portable+'\\nNegative prompt: blur\\nSteps: 21, Sampler: Euler a, Schedule type: Automatic, CFG scale: 6.5, Seed: 123, Size: 736x432')
 if(stages.length!==3||stages[2].nodes.filter(n=>n.type==='noise'||n.type==='seed').length!==2||!activeCfgTag(2))throw Error('Numbered pass import')
 const portableManifest=await buildWorkflow()
 const pure=compileStandalone({base:{steps:21,cfg_scale:6.5,seed:123,width:736,height:432,sampler_name:'Euler a',scheduler:'Automatic'},prompt:masterText('positive'),negative:'blur'})
 const stepsOf=segments=>segments.flatMap(s=>s.route.points.slice(1).map((b,i)=>[s.route.points[i],b,s.config.cfg_scale,s.config.width,s.config.height,s.config.seed,...(i===0?[!!s.route.reset,s.route.reseed??null,s.route.afterSeed??null]:[false,null,null])]))
 for(let [i,p] of pure.entries()){
  const js=portableManifest.ops.filter(o=>o.type==='segment'&&o.config.width===p[0].width)
  if(JSON.stringify(stepsOf(js))!==JSON.stringify(stepsOf(p[1])))throw Error('Portable sampler route mismatch at pass '+i+' '+JSON.stringify([stepsOf(js),stepsOf(p[1])]))
 }
 const previous=metadata(currentMetadata(1))
 if(previous.pos.includes('<hr2')||!previous.pos.includes('<hr1fix:'))throw Error('Earlier image metadata includes future pass')
 await run()
 if(activeStage!==2||!gallery[0].spec.metadata.includes('<hr2fix:')||gallery[1].spec.metadata.includes('<hr2fix:'))throw Error('Pass-specific gallery metadata')
 const taggedMeta=gallery[0].spec.metadata
 importMeta(taggedMeta)
 if(stages.length!==3||stages[2].steps!==10||stages[2].nodes.filter(n=>n.type==='seed'||n.type==='noise').length!==2)throw Error('Metadata round trip')
 console.log('Portable tag import, standalone schedule parity, completed-image metadata round-trip passed')
 // New must commit the textarea even if the mobile browser has not yet
 // dispatched input/blur for the final edit.
 importMeta('old prompt [old schedule:0.5]\\nNegative prompt: old negative\\nSteps: 8, Sampler: Euler a, CFG scale: 5, Seed: 123, Size: 736x432')
 await run()
 const oldPromptImage=gallery.find(g=>g.spec.render&&g.state.config.master.positive.includes('old prompt'))
 const oldPromptState=JSON.stringify(oldPromptImage)
 $('#masterPrompt').value='new prompt [new schedule:0.5] <seed:456:4>'
 const editedJobs=jobs.length
 await startNew()
 assert.equal(jobs[editedJobs].config.prompt,'new prompt [new schedule:0.5]')
 assert.equal(masterText('positive'),'new prompt [new schedule:0.5] <seed:456:4>')
 assert(plan.some(e=>e.node?.type==='seed'&&e.node.value===456))
 assert(packages.some(p=>p.text.includes('new schedule'))&&!packages.some(p=>p.text.includes('old schedule')))
 assert.equal(JSON.stringify(oldPromptImage),oldPromptState)
 assert(gallery.some(g=>g.spec.render&&g.spec.metadata.includes('new prompt')))
 // Normal input/blur edits, and a negative prompt left uncommitted,
 // must both reach the PC manifest and the saved recipe.
 $('#masterPrompt').value='another prompt [last schedule:0.25]'
 $('#masterPrompt').listeners.input()
 $('#masterPrompt').listeners.blur()
 changePromptMode('negative')
 $('#masterPrompt').value='new negative'
 const negativeJobs=jobs.length
 await startNew()
 assert.equal(jobs[negativeJobs].config.prompt,'another prompt [last schedule:0.25]')
 assert.equal(jobs[negativeJobs].config.negative_prompt,'new negative')
 assert.equal(masterText('negative'),'new negative')
 // A prompt-defined new Hiresfix recipe is valid even if the old image
 // already finished its original hires pass.
 importMeta('base <hr1fix:1.5:0.25:4:5>\\nSteps: 8, Sampler: Euler a, Seed: 123, Size: 736x432')
 await run()
 $('#masterPrompt').value='new base <hr1fix:1.25:0.4:6:7>'
 const hiresJobs=jobs.length
 await startNew()
 assert.equal(jobs[hiresJobs].config.prompt,'new base')
 assert.equal(stages[1].steps,6)
 assert.equal(stages[1].cfg,7)
 assert.equal(stages[1].scale,1.25)
 console.log('New commits latest prompt text and scheduled nodes without modifying the original render')
 // Exact reported workflow: finish image, Reset, edit text, New.
 importMeta('first [old jacket:0.25] [old shoes::0.75]\\nSteps: 12, Sampler: Euler a, CFG scale: 5, Seed: 123, Size: 736x432')
 await run()
 const priorResetImage=gallery.find(g=>g.spec.render&&g.state.config.master.positive.includes('old jacket'))
 const priorResetSnapshot=JSON.stringify(priorResetImage)
 $('#resetBtn').onclick()
 assert.equal(cursor,0)
 assert(!config._live)
 $('#masterPrompt').value='second [new hat:0.5] [new boots::0.9]'
 $('#masterPrompt').listeners.input()
 $('#masterPrompt').listeners.blur()
 assert.equal(masterText('positive'),'second [new hat:0.5] [new boots::0.9]')
 assert(plan.filter(e=>e.type==='prompt').every(e=>packages.some(p=>p.id===e.node.pkg&&p.body.startsWith('new'))))
 const resetEditJobs=jobs.length
 await $('#newBtn').onclick()
 assert(jobs.slice(resetEditJobs).length>0)
 assert(jobs.slice(resetEditJobs).every(j=>j.config.prompt==='second [new hat:0.5] [new boots::0.9]'))
 assert.equal(JSON.stringify(priorResetImage),priorResetSnapshot)
 assert(gallery.some(g=>g.spec.render&&g.spec.metadata.includes('second [new hat:0.5] [new boots::0.9]')))
 // A delayed checkpoint verification must never restore the old prompt
 // over a reset draft after the user starts typing.
 const liveBeforeReset=apiLive
 let resolveOldRestore
 apiLive=d=>d?liveBeforeReset(d):new Promise(resolve=>{resolveOldRestore=resolve})
 const pendingOldRestore=restoreGalleryImage(priorResetImage.id)
 assert(resolveOldRestore)
 $('#resetBtn').onclick()
 $('#masterPrompt').value='third [fresh coat:0.25]'
 $('#masterPrompt').listeners.input()
 resolveOldRestore({records})
 assert.equal(await pendingOldRestore,false)
 apiLive=liveBeforeReset
 assert.equal(masterText('positive'),'third [fresh coat:0.25]')
 assert.equal(cursor,0)
 // Editing a timeline schedule node rewrites the visible prompt and the
 // exact prompt submitted in the next generation, rather than a stale cache.
 const freshNode=plan.find(e=>e.type==='prompt'&&e.stage===0)
 assert(freshNode)
 const freshPackage=packages.find(p=>p.id===freshNode.node.pkg)
 const nodeEditDialog=dialog
 dialog=()=>{}
 pkgDialog(freshPackage.id)
 dialog=nodeEditDialog
 $('#pName').value=freshPackage.name
 $('#pText').value='edited blue coat'
 $('#save').onclick()
 assert.equal(masterText('positive'),'third [edited blue coat:0.25]')
 assert.equal($('#masterPrompt').value,masterText('positive'))
 assert(packages.some(p=>p.body==='edited blue coat')&&!packages.some(p=>p.body==='fresh coat'))
 const editedNode=plan.find(e=>e.type==='prompt'&&e.stage===0)
 assert(editedNode&&describe(editedNode).join(' ').includes('edited blue coat'))
 const editedNodeJobs=jobs.length
 await $('#newBtn').onclick()
 assert(jobs.slice(editedNodeJobs).length>0)
 assert(jobs.slice(editedNodeJobs).every(j=>j.config.prompt==='third [edited blue coat:0.25]'))
 $('#resetBtn').onclick()
 removeTimelineEvent(plan.find(e=>e.type==='prompt'&&e.stage===0))
 assert.equal(masterText('positive').trim(),'third')
 assert.equal($('#masterPrompt').value,masterText('positive'))
 assert(!plan.some(e=>e.type==='prompt'))
 // Recompilation must derive schedules from the current source rather than
 // reusing cached packages from an older draft/snapshot.
 config.master.positive='fourth [final coat:0.5]'
 compile();renderPackages()
 assert(plan.some(e=>e.type==='prompt'&&packages.find(p=>p.id===e.node.pkg)?.body==='final coat'))
 assert(!packages.some(p=>p.body==='edited blue coat'))
 const rebuiltJobs=jobs.length
 await $('#newBtn').onclick()
 assert(jobs.slice(rebuiltJobs).length>0)
 assert(jobs.slice(rebuiltJobs).every(j=>j.config.prompt==='fourth [final coat:0.5]'))
 console.log('Reset followed by direct prompt edits and New uses the updated schedules')
 console.log('Schedule node edit/delete and recompilation synchronize text, nodes and submitted jobs')
 // Empty Hires fields follow their corresponding regular prompt, including
 // schedules. Check the resolved second pass as well as the editor.
 importMeta('oak [grain:1.5]\\nNegative prompt: blur\\nSteps: 12, Sampler: Euler a, Seed: 123, Size: 736x432, Hires upscale: 1.5, Hires steps: 10, Denoising strength: 0.25, Hires prompt: "   ", Hires negative prompt: "custom negative"')
 assert.equal(config.master.hrpositive,null)
 assert.equal(masterText('hrpositive'),masterText('positive'))
 assert.equal(masterText('hrnegative'),'custom negative')
 changePromptMode('hires')
 const hiresInput=$('#masterPrompt')
 assert.equal(hiresInput.value,masterText('positive'))
 hiresInput.value='separate';hiresInput.listeners.input()
 assert.equal(masterText('hrpositive'),'separate')
 hiresInput.value='';hiresInput.listeners.input()
 assert.equal(hiresInput.value,'')
 assert.equal(masterText('hrpositive'),masterText('positive'))
 assert(packages.some(p=>p.key==='hrpositive'&&p.body==='grain'))
 hiresInput.listeners.blur()
 assert.equal(hiresInput.value,masterText('positive'))
 changePromptMode('negative')
 hiresInput.value='   ';hiresInput.listeners.input()
 assert.equal(masterText('hrnegative'),'blur')
 const inheritStart=jobs.length
 await $('#newBtn').onclick()
 const inheritJobs=jobs.slice(inheritStart).filter(j=>j.config.steps===10)
 assert(inheritJobs.length>=2)
 assert.equal(inheritJobs[0].config.prompt,'oak')
 assert.equal(inheritJobs.at(-1).config.prompt,'oak grain')
 assert(inheritJobs.every(j=>j.config.negative_prompt==='blur'))
 assert(!('Hires prompt' in exportRecipe(1,12).fields))
 assert(!('Hires negative prompt' in exportRecipe(1,12).fields))
 $('#resetBtn').onclick()
 setMaster('positive','maple')
 setMaster('negative','noise')
 assert.equal(masterText('hrpositive'),masterText('positive'))
 assert.equal(resolveText('hrpositive',stages[1],0),'maple')
 assert.equal(masterText('hrnegative'),'noise')
 config.master.hrpositive='';config.master.hrnegative='  '
 ensureMasters()
 assert.equal(config.master.hrpositive,null)
 assert.equal(config.master.hrnegative,null)
 console.log('Blank Hires fields follow regular prompts across edits, imports, saved state and New')
 // The New prompt popup can change polarity without replacing the draft.
 {
  const savedDialog=dialog,previousPause=uiSettings.pauseBeforeHires
  let html
  dialog=value=>{html=value}
  const openPrompt=()=>{ $('#galleryContext3').onclick();assert(html.includes('id="pNegative"')) }
  const toggleNegative=value=>{ $('#pNegative').checked=value;$('#pNegative').onchange() }
  importMeta('scene\\nNegative prompt: blur\\nSteps: 12, Sampler: Euler a, Seed: 123, Size: 736x432')
  openPrompt()
  assert.equal($('#pNegative').checked,false)
  $('#pText').value='extra noise';$('#pName').value='Noise'
  toggleNegative(true)
  assert.equal($('#pTextLabel').textContent,'Negative prompt')
  assert.equal($('#pText').value,'extra noise')
  $('#save').onclick()
  assert.equal(masterText('positive'),'scene')
  assert.equal(masterText('negative'),'blur,\\n[extra noise:0.0]')
  assert.equal(currentMasterKey(),'negative')
  const added=packages.find(p=>p.key==='negative'&&p.body==='extra noise')
  assert(added?.negative&&added.name==='Noise')
  assert(plan.some(e=>e.type==='prompt'&&e.node.pkg===added.id))
  pkgDialog(added.id);assert(!html.includes('id="pNegative"'))
  openPrompt();assert.equal($('#pNegative').checked,true)
  toggleNegative(false)
  $('#pText').value='green';$('#pName').value='';$('#save').onclick()
  assert.equal(masterText('positive'),'scene,\\n[green:0.0]')
  const segments=(await buildWorkflow()).ops.filter(o=>o.type==='segment')
  assert(segments.length&&segments.every(o=>o.config.negative_prompt.includes('[extra noise:0.0]')&&!o.config.prompt.includes('extra noise')))
  uiSettings.pauseBeforeHires=true
  for(const independent of [true,false]){
   importMeta('scene\\nNegative prompt: blur\\nSteps: 12, Sampler: Euler a, Seed: 123, Size: 736x432, Hires upscale: 1.5, Hires steps: 10, Denoising strength: 0.25'+(independent?', Hires negative prompt: "fog"':''))
   await run()
   assert(paused&&plan[cursor].type==='hires')
   const base=masterText('positive')
   openPrompt();toggleNegative(true)
   assert.equal($('#pTextLabel').textContent,'Negative hires prompt')
   assert.equal($('#pRows').innerHTML.includes('Base pass'),!independent)
   $('#pText').value='glare';$('#pName').value='';$('#save').onclick()
   assert.equal(currentMasterKey(),'hrnegative')
   assert.equal(masterText('positive'),base)
   assert.equal(config.master.hrpositive,null)
   if(independent)assert.equal(masterText('negative'),'blur')
   else assert.equal(config.master.hrnegative,null)
   assert(masterText('hrnegative').includes('[glare:1.0]'))
   const hiresSegment=(await buildWorkflow(true)).ops.find(o=>o.type==='segment')
   assert(hiresSegment.config.negative_prompt.includes('glare')&&!hiresSegment.config.prompt.includes('glare'))
  }
  dialog=savedDialog;uiSettings.pauseBeforeHires=previousPause
  console.log('New prompt polarity, negative schedules and inherited/independent Hires targets passed')
 }
 // Only checkpoints and renders survive in gallery history. Ordinary
 // preview boundaries must not create thumbnails, even across reconnection.
 importMeta('forest\\nNegative prompt: blur\\nSteps: 12, Sampler: Euler a, CFG scale: 5, Seed: 123, Size: 736x432')
 stages[0].nodes.push({id:uid(),type:'preview',clock:'scheduler',at:4},{id:uid(),type:'checkpoint',clock:'scheduler',at:5},{id:uid(),type:'preview',clock:'scheduler',at:8})
 draw()
 document.visibilityState='hidden'
 await startNew()
 const disconnectedId=remoteId,slotId=gallerySelected
 document.visibilityState='visible';await syncRemote()
 const firstPreview=seedGallery().find(g=>g.spec.step===5),finalPreview=seedGallery()[0]
 if(seedGallery().length!==2||!firstPreview?.checkpointId||firstPreview.id!==slotId||!galleryRestorable(firstPreview)||!records.some(r=>r.id===firstPreview.spec.record)||finalPreview.spec.step!==12||!finalPreview.spec.render||seedGallery().some(g=>[4,8].includes(g.spec.step)))throw Error('Ordinary previews entered gallery or checkpoint/render missing')
 const stalePreview={id:'old-preview',src:'preview.webp',spec:{record:'old-preview',step:4,render:false}}
 if(JSON.stringify(galleryHistoryEntries([stalePreview,...gallery]))!==JSON.stringify(gallery))throw Error('Legacy preview-only gallery migration')
 const persistedHistory=JSON.stringify(gallery)
 remoteReady=false;remoteOffset=0;remoteId=disconnectedId;await syncRemote()
 if(JSON.stringify(gallery)!==persistedHistory)throw Error('Replay replaced existing gallery history')
 if(!await restoreGalleryImage(firstPreview.id)||activeStep!==5||!paused||config._live.id!==firstPreview.spec.record)throw Error('Restore partial gallery image')
 const resumeJobs=jobs.length
 await run()
 if(jobs[resumeJobs].parent!==firstPreview.spec.record||activeStep!==12)throw Error('Resume partial gallery checkpoint')
 const preserved=gallery.find(g=>g.id===firstPreview.id)
 if(!preserved||!protectedRecords().includes(preserved.spec.record))throw Error('Gallery checkpoint no longer protected')
 // Removing an item does not remove the manual checkpoint system.
 const count=tabCheckpoints().length
 removeGalleryImage(preserved.id)
 if(gallery.some(g=>g.id===preserved.id)||tabCheckpoints().length!==count)throw Error('Remove gallery checkpoint')
 // Old image-only records remain browseable, never falsely restore history.
 const expired=gallery.find(g=>g.spec.record===finalPreview.spec.record)
 const beforeExpired=config._live.id
 reconcileImages(records.filter(r=>r.id!==expired.spec.record),[{id:expired.spec.record}])
 if(galleryRestorable(expired)||await restoreGalleryImage(expired.id)||config._live.id!==beforeExpired)throw Error('Expired image restored as checkpoint')
 browserCloseDetail()
 console.log('Background checkpoint/render-only gallery, idempotent replay, partial resume, removal and expired image handling passed')
 // Preview and pause update one slot without replacing its starting recipe.
 importMeta('forest\\nNegative prompt: blur\\nSteps: 12, Sampler: Euler a, CFG scale: 5, Seed: 123, Size: 736x432')
 stages[0].nodes.push({id:uid(),type:'preview',clock:'scheduler',at:4},{id:uid(),type:'pause',clock:'scheduler',at:8})
 draw()
 const oldHistory=JSON.stringify(gallery)
 document.visibilityState='hidden';await startNew()
 if(!gallery[0].pending||JSON.stringify(gallery.slice(1))!==JSON.stringify(JSON.parse(oldHistory).filter(g=>seedOrder.includes(itemSeed(g)))))throw Error('New cleared retained seed history')
 const progressSlot=gallery[0],progressFrames=[],originalCapture=captureRemote
 captureRemote=(...args)=>{
  originalCapture(...args)
  if(progressSlot.thumbnail)progressFrames.push({...progressSlot.thumbnail})
 }
 document.visibilityState='visible';await syncRemote()
 captureRemote=originalCapture
 const earlyFrame=progressFrames.find(frame=>frame.step===4)
 assert(earlyFrame&&earlyFrame.record!==config._live.id)
 assert(progressSlot.thumbnail.step===8&&progressSlot.thumbnail.record===config._live.id)
 assert(gallery[0]===progressSlot&&galleryDuplicable(progressSlot)&&!galleryRestorable(progressSlot)&&!progressSlot.state.config._live)
 assert($('#galleryList').innerHTML.includes(imagePath(config._live.id,false,config._live.format)))
 if(!paused||activeStep!==8||seedGallery().length!==1||!gallery[0].pending||previewSpec.record!==config._live.id||$('#dockImage').src!==imagePath(config._live.id,false,config._live.format))throw Error('Preview/pause created thumbnail or lost live image')
 const pauseId=config._live.id
 if(addGalleryCheckpoint(imagePath(pauseId),previewSpec)!==null||seedGallery().length!==1)throw Error('Preview bypassed render-only history')
 const savedPause=$('#newCheckpointBtn').onclick()
 if(seedGallery().length!==1||gallery[0].id!==progressSlot.id||gallery[0].thumbnail||gallery[0].checkpointId!==savedPause.id||gallery[0].spec.record!==pauseId)throw Error('Explicit checkpoint from paused preview missing')
 await run()
 if(seedGallery().length!==2||!gallery[0].spec.render||gallery[1].checkpointId!==savedPause.id||activeStep!==12)throw Error('Resume overwrote checkpoint or added ordinary thumbnail')
 console.log('New, preview-only pause, explicit checkpoint and final render passed')
 // Save the actual displayed record, not a newer latent which may be sampling.
 const shown=paintedPreviewSpec.record
 const prevApi=apiLive
 let favoriteRequest
 apiLive=async data=>{favoriteRequest=data;return {filename:'tl-'+shown+'.png',format:'png'}}
 $('#gallerySave').disabled=false
 await $('#gallerySave').onclick()
 if(favoriteRequest.action!=='saveFavorite'||favoriteRequest.id!==shown||$('#gallerySaveText').textContent!=='Saved'||!viewerSamples.some(x=>x.folder==='saved'&&x.file===shown))throw Error('Favorites save did not use displayed record')
 clearTimeout(gallerySaveTimer)
 $('#gallerySave').disabled=false
 apiLive=prevApi
 console.log('Favorites save uses active preview and waits for backend confirmation')

 // Background run owns its own immutable recipe; a duplicate is an editable branch.
 const source=gallery.find(g=>g.checkpointId===savedPause.id)
 assert(source)
 await restoreGalleryImage(source.id)
 const originTab=branchID,originalPrompt=masterText('positive')
 const requests=[],simulations=new Map(),priorWorkflow=workflowRequest
 let completeQueue=false
 workflowRequest=async d=>{
  if(d.action==='start'){
   requests.push(d)
   return {id:d.id,status:requests.length===1?'running':'queued'}
  }
  if(d.action==='ack')return {}
  if(d.action==='sync'){
   if(completeQueue){
    for(const request of requests){
     if(simulations.has(request.id))continue
     const sim=simulatePlan({request,jobs,records,grouped})
     jobs=sim.jobs;records=sim.records;simulations.set(request.id,sim.state)
    }
    const state=simulations.get(d.id)
    return state?{...state,log:state.log.slice(d.since||0)}:{status:'missing'}
   }
   const request=requests.find(r=>r.id===d.id)
   return request?{id:d.id,status:request===requests[0]?'running':'queued',step:request.base.activeStep,stop:false,base:request.base,log:[],revision:0}:{status:'missing'}
  }
  return {}
 }
 document.visibilityState='hidden'
 await run()
 const originRun=remoteId
 assert(running&&liveLock&&galleryRun(source)?.id===originRun)
 assert(!$('#newCheckpointBtn').disabled)
 gallerySelected=null;renderGallery();renderSaves()
 assert(!$('#newCheckpointBtn').disabled)
 const duplicate=$('#newCheckpointBtn').onclick()
 assert(duplicate&&branchID!==originTab&&!running&&!liveLock&&backgroundRuns.has(originRun))
 const copyTab=branchID
 assert(duplicate.spec.record===source.spec.record)
 setMaster('positive','branch edit')
 draw()
 assert(masterText('positive')==='branch edit'&&workspaceTabs.find(t=>t.id===originTab).state.config.master.positive===originalPrompt)
 await run()
 const copyRun=remoteId
 assert(requests[1].enqueue&&remoteStatus==='queued'&&running&&liveLock&&galleryRun(duplicate)?.id===copyRun)
 assert(seedTabMarkup(seedKey(config.seed)).includes('Generating · Queued'))
 // Switching to the running branch and back must not alter either manifest.
 await selectGallery(source.id)
 assert(branchID===originTab&&running&&liveLock&&remoteId===originRun)
 await selectGallery(duplicate.id)
 assert(branchID===copyTab&&running&&liveLock&&remoteId===copyRun&&masterText('positive')==='branch edit')
 // Simulate disconnect/reload: the detached run replays from its PC-owned base.
 backgroundRuns.get(originRun).ready=false;backgroundRuns.get(originRun).offset=0
 completeQueue=true;document.visibilityState='visible'
 await syncRemote()
 assert(branchID===copyTab&&!running&&!liveLock&&masterText('positive')==='branch edit')
 const originalResult=gallery.find(g=>g.branchTab===originTab&&g.spec.render&&g.unread)
 const copyResult=gallery.find(g=>g.branchTab===copyTab&&g.spec.render&&!g.unread)
 assert(originalResult&&copyResult&&previewSpec.record===copyResult.spec.record&&originalResult.spec.record!==copyResult.spec.record)
 assert($('#galleryList').innerHTML.includes('unread'))
 await selectGallery(originalResult.id)
 assert(branchID===originTab&&!originalResult.unread&&previewSpec.record===originalResult.spec.record)
 assert(!backgroundRuns.size)
 // New on another duplicate must enqueue a new seed, without destroying gallery history.
 clearTimeout(watchTimer);requests.length=0;simulations.clear();completeQueue=false
 await restoreGalleryImage(source.id)
 document.visibilityState='hidden';await run()
 const previousRun=remoteId,previousCount=gallery.length
 const newCopy=duplicateGalleryImage(source.id)
 const newTab=branchID
 config.seedLocked=true;config.seed='9876';stages[0].nodes=stages[0].nodes.filter(n=>n.type!=='pause');draw()
 await startNew()
 assert(requests[1].enqueue&&requests[1].base.config.seed==='9876'&&!requests[1].base.config._live&&gallery.some(g=>g.id===newCopy.id))
 assert(backgroundRuns.has(previousRun)&&seedTabMarkup('9876').includes('gallery-job-mark queued'))
 const priorQueuedImage=$('#dockImage').src
 $('#dockPreviewOpen').onclick({detail:0})
 assert(priorQueuedImage&&!$('#browserDetail').hidden&&$('#viewerImage').src===priorQueuedImage)
 assert(lightboxGallery[lightboxIndex].transient&&seedGallery().length===1&&gallery[0].pending)
 completeQueue=true;document.visibilityState='visible';await syncRemote()
 assert(!$('#browserDetail').hidden&&$('#viewerImage').src===seedGallery()[0].src&&$('#viewerImage').src!==priorQueuedImage)
 assert($('#viewerOpenPNG').href===imagePath(config._live.id,false,config._live.format,true))
 browserCloseDetail()
 assert(branchID===newTab&&config.seed==='9876'&&!running&&gallery.some(g=>g.spec.seed==='9876'&&g.spec.render),JSON.stringify({branchID,newTab,seed:config.seed,running,paused,activeStep,gallery:gallery.map(g=>[g.spec.seed,g.spec.render,g.unread])}))
 assert(gallery.some(g=>g.unread))
 clearTimeout(watchTimer);requests.length=0;simulations.clear();completeQueue=false
 document.visibilityState='hidden'
 const previousDock=$('#dockImage').src
 const submitting=startNew()
 const blank=gallery[0]
 openDockPreview()
 assert($('#viewerImage').src===previousDock)
 browserCloseDetail()
 assert(blank.pending&&!blank.src&&gallerySelected===blank.id&&remoteSubmitting)
 assert(galleryHistoryEntries([blank]).length===1&&galleryDuplicable(blank)&&!galleryRestorable(blank))
 assert(!$('#newCheckpointBtn').disabled)
 $('#newCheckpointBtn').onclick()
 await submitting
 const startRun=requests[0].id,blankCopy=gallery[0]
 assert(galleryRun(blank).id===startRun)
 assert(blankCopy.pending&&blankCopy.id!==blank.id&&!liveLock&&!running&&activeStep===0&&backgroundRuns.has(startRun))
 assert(config.seed===blank.state.config.seed&&!config._live&&config.generationId!==blank.state.config.generationId)
 setMaster('positive','edited at step zero');draw()
 await run()
 assert(requests[1].enqueue&&requests[1].base.config.master.positive==='edited at step zero'&&requests[0].base.config.master.positive!=='edited at step zero')
 await selectGallery(blank.id);assert(remoteId===startRun&&liveLock)
 await selectGallery(blankCopy.id);assert(remoteId===requests[1].id&&liveLock)
 completeQueue=true;document.visibilityState='visible';await syncRemote()
 const filled=gallery.find(g=>g.id===blank.id),edited=gallery.find(g=>g.id===blankCopy.id)
 assert(filled.src&&edited.src&&filled.unread&&!edited.unread&&galleryRestorable(filled)&&galleryRestorable(edited))
 assert(filled.spec.record!==edited.spec.record&&!filled.pending&&!edited.pending)
 console.log('Duplicated empty New slot and filled both queued slots independently')
 const queuedFixture=workflowRequest
 workflowRequest=priorWorkflow;clearTimeout(watchTimer)
 console.log('Duplicate while running, independent edit, PC queue, branch selection, focus and unread result passed')

 const coverSeed=seedKey(config.seed),latest=seedGallery().find(g=>g.spec.render&&!g.checkpointId)
 assert(coverSeed==='9876'&&seedTabMarkup(coverSeed).includes(latest.src))
 assert(seedGallery().every(g=>itemSeed(g)===coverSeed))
 const oldKey=itemSeed(source)
 assert(oldKey!==coverSeed&&seedGallery(oldKey).length>=2)
 chooseSeed(oldKey);clearTimeout(watchTimer)
 assert(seedKey(config.seed)===oldKey)
 chooseSeed(coverSeed);clearTimeout(watchTimer)
 assert(seedKey(config.seed)===coverSeed)
 // Isolate this two-seed queue from earlier fixtures before testing migration.
 gallery=gallery.filter(g=>[oldKey,coverSeed].includes(itemSeed(g)))
 workspaceTabs=workspaceTabs.filter(t=>[oldKey,coverSeed].includes(tabSeed(t)))
 seedOrder=[oldKey,coverSeed,'101','102','103']
 registerSeed(coverSeed)
 assert(seedOrder.length===5&&seedOrder[0]===oldKey)
 localStorage.getItem=k=>storage.get(k)||null;localStorage.setItem=(k,v)=>storage.set(k,v)
 persistSaves();seedOrder=[];loadSaves(copyState(savedWorkspace.saves));migrateSeedTabs()
 assert(seedOrder.join(',')===[oldKey,coverSeed,'101','102','103'].join(','))
 registerSeed('104')
 assert(!seedGallery(oldKey).length&&!workspaceTabs.some(t=>tabSeed(t)===oldKey))
 assert(seedOrder.join(',')==='9876,101,102,103,104')
 backgroundRuns.set('test',{branchID,id:'test',status:'running'})
 registerSeed('105')
 assert(seedOrder.join(',')==='9876,102,103,104,105')
 backgroundRuns.clear()
 console.log('Seed tab covers, gallery isolation, switching, persistence, eviction and busy protection passed')

 // Pinning newer tabs moves them to the left without changing retention age.
 const chronological=seedOrder.join(',')
 toggleSeedPin('104');toggleSeedPin('102')
 assert(displayedSeedOrder().join(',')==='102,104,9876,103,105')
 assert(seedOrder.join(',')===chronological)
 renderWorkspaceTabs()
 assert($('#tabStrip').innerHTML.indexOf('data-seed-tab="102"')<$('#tabStrip').innerHTML.indexOf('data-seed-tab="9876"'))
 pinnedSeeds.clear();loadSaves(copyState(savedWorkspace.saves));migrateSeedTabs()
 assert(displayedSeedOrder().join(',')==='102,104,9876,103,105')
 toggleSeedPin('102');toggleSeedPin('104')
 assert(displayedSeedOrder().join(',')===chronological)
 toggleSeedPin(coverSeed)
 pinnedSeeds.clear();loadSaves(copyState(savedWorkspace.saves));migrateSeedTabs()
 assert(pinnedSeeds.has(coverSeed)&&seedTabMarkup(coverSeed).includes('seed-pin'))
 registerSeed('106')
 assert(seedOrder.join(',')==='9876,103,104,105,106')
 for(const key of seedOrder.slice(1))toggleSeedPin(key)
 assert(seedCapacityFull('107')&&!seedCapacityFull(coverSeed))
 assert.throws(()=>registerSeed('107'),/pinned or busy/)
 toggleSeedPin('104');registerSeed('107')
 assert(!seedOrder.includes('104')&&seedOrder.includes('107'))
 backgroundRuns.set('test',{branchID,id:'test',status:'queued'})
 assert.throws(()=>deleteSeed(coverSeed),/Pause or cancel/)
 assert(seedOrder.includes(coverSeed)&&seedGallery().length)
 backgroundRuns.clear()
 const remainingBranch=branchID
 deleteSeed('103')
 assert(!pinnedSeeds.has('103')&&!seedOrder.includes('103')&&branchID===remainingBranch)
 for(const key of seedOrder.slice(1))deleteSeed(key)
 const sibling=copyState(workspaceTabs.find(t=>t.id===branchID))
 sibling.id='sibling';sibling.state.config.seed='109';sibling.state.branchID=sibling.id
 workspaceTabs.push(sibling);registerSeed('109')
 deleteSeed(coverSeed)
 assert(branchID==='sibling'&&seedKey(config.seed)==='109'&&!seedGallery(coverSeed).length&&!pinnedSeeds.size)
 deleteSeed('109')
 loadSaves(copyState(savedWorkspace.saves));migrateSeedTabs()
 assert(!seedOrder.length&&!config._live&&seedKey(config.seed)===null&&!previewSpec)
 console.log('Seed pin persistence, capacity, unpin, protected jobs and deleting inactive, selected and last tabs passed')

 // New during both sampling and queueing gets an independent seed tab.
 workflowRequest=queuedFixture;requests.length=0;simulations.clear();completeQueue=false
 document.visibilityState='hidden'
 importMeta('trees\\nSteps: 5, Sampler: Euler a, Seed: 456, Size: 736x432')
 config.seedLocked=true
 await startNew()
 const firstQueuedSlot=gallerySelected,firstQueuedBranch=branchID
 const initialTabs=workspaceTabs.length
 workflowRequest=async d=>{if(d.action==='start')throw Object.assign(Error('Timeline queue is full (12 waiting runs)'),{rejected:true});return queuedFixture(d)}
 await assert.rejects($('#newBtn').onclick(),/Queue full/)
 assert(branchID===firstQueuedBranch&&remoteId===requests[0].id&&running&&liveLock&&gallerySelected===firstQueuedSlot)
 assert(workspaceTabs.length===initialTabs&&gallery.length===1&&!backgroundRuns.size)
 workflowRequest=queuedFixture
 for(let i=1;i<5;i++){
  assert(!$('#newBtn').disabled)
  await $('#newBtn').onclick()
  assert(requests[i].enqueue&&requests[i].base.activeStep===0&&!requests[i].base.config._live)
  assert(requests[i].base.config.master.positive===requests[0].base.config.master.positive)
  assert(seedOrder.length===i+1&&seedOrder.at(-1)===config.seed&&remoteStatus==='queued')
  assert(backgroundRuns.size===i&&galleryRun(gallery[0]).id===remoteId)
 }
 assert(backgroundRuns.get(requests[0].id).state.config.seedLocked)
 const fullQueueState=()=>JSON.stringify([seedOrder,branchID,remoteId,gallerySelected,gallery,workspaceTabs])
 const fullState=fullQueueState()
 const throwError=failLive;failLive=displayError
 await $('#newBtn').onclick()
 assert(requests.length===5&&fullQueueState()===fullState&&!$('#liveMessage').hidden&&$('#liveMessage').textContent==='Queue full ×')
 await selectGallery(firstQueuedSlot)
 assert(branchID===firstQueuedBranch&&config.seedLocked&&remoteId===requests[0].id)
 await $('#newBtn').onclick()
 assert(requests.length===5&&branchID===firstQueuedBranch)
 failLive=throwError
 completeQueue=true;document.visibilityState='visible';await syncRemote()
 assert(!backgroundRuns.size&&!running&&seedOrder.every(k=>seedGallery(k).some(g=>g.spec.render)))
 workflowRequest=priorWorkflow;clearTimeout(watchTimer)
 for(const key of [...seedOrder])deleteSeed(key)
 console.log('New while running and queued, seed isolation, full queue and background completion passed')

 // Run the PC worker to completion before the browser reconnects.
 importMeta('trees <reset:0.5:0.25>\\nSteps: 8, Sampler: Euler a, Seed: 456, Size: 736x432')
 let batchReplay
 workflowRequest=async d=>{
  if(d.action==='start'){
   batchReplay=simulatePlan({request:d,jobs:[],records:[],grouped:false})
   return {id:d.id,status:'running'}
  }
  if(d.action==='many')return batchReplay.summary
  if(d.action==='sync')return batchReplay.results[d.id]
  if(d.action==='stopMany')return {batch:null,runs:[]}
  return {}
 }
 document.visibilityState='hidden'
 // Automatic pre-Hiresfix pauses park each base, even offline.
 importMeta('trees\\nSteps: 8, Sampler: Euler a, Seed: 456, Size: 736x432, Hires upscale: 1.5, Hires steps: 4, Denoising strength: 0.5')
 uiSettings.pauseBeforeHires=true
 await startNew(3)
 assert.equal(batchReplay.summary.batch,null,'pre-Hiresfix must not hold Generate many')
 assert.equal(batchReplay.jobs.length,3)
 assert.equal(new Set(batchReplay.jobs.map(j=>j.config.seed)).size,3)
 assert(Object.values(batchReplay.results).every(r=>r.status==='paused'&&r.step===8))
 document.visibilityState='visible'
 await syncRemote()
 for(let i=0;i<2;i++){await pollMany();clearTimeout(watchTimer);await syncRemote()}
 assert.equal(seedOrder.length,3)
 assert(seedOrder.every(k=>seedGallery(k).some(g=>g.spec.render&&g.spec.step===8)))
 for(const k of seedOrder){
  chooseSeed(k)
  assert(paused&&plan[cursor]?.type==='hires')
  const continuation=await buildWorkflow()
  const resumedBase=simulatePlan({request:{action:'start',id:'resume-base-1234',...continuation},jobs:batchReplay.jobs,records:batchReplay.records})
  assert.equal(resumedBase.state.status,'complete')
  assert.equal(resumedBase.jobs.at(-1).route.sourceId,config._live.id)
 }
 clearTimeout(watchTimer);clearTimeout(manyTimer)
 uiSettings.pauseBeforeHires=false
 for(const key of [...seedOrder])deleteSeed(key)
 console.log('Generate many advances past pre-Hiresfix pauses and preserves resumable bases')
 importMeta('trees <reset:0.5:0.25>\\nSteps: 8, Sampler: Euler a, Seed: 456, Size: 736x432')
 document.visibilityState='hidden'
 await startNew(8)
 assert($('#newBtn').textContent==='1/8\\nStop')
 assert(batchReplay.summary.runs.length===5&&batchReplay.jobs.length===16)
 document.visibilityState='visible'
 await syncRemote()
 for(let i=0;i<5;i++){await pollMany();clearTimeout(watchTimer);await syncRemote()}
 assert(!many&&seedOrder.length===5&&seedOrder.every(k=>seedGallery(k).some(g=>g.spec.render)))
 assert(config.seed===String(batchReplay.jobs.at(-1).config.seed))
 // The PC may miss the browser's acknowledgement even though the tab and
 // its render were persisted. A reload clears the in-memory seen set.
 const replayAgain=batchReplay.summary.runs.at(-1)
 const savedGalleryIds=seedGallery().map(g=>g.id)
 const savedBranch=branchID
 assert.equal(workspaceTabs.filter(t=>t.id===replayAgain.branchID).length,1)
 seenMany.delete(replayAgain.id)
 await pollMany();clearTimeout(watchTimer);await syncRemote()
 assert.equal(workspaceTabs.filter(t=>t.id===replayAgain.branchID).length,1,'duplicate branch after reconnect')
 assert.equal(branchID,savedBranch)
 assert.deepEqual(seedGallery().map(g=>g.id),savedGalleryIds,'duplicate or orphaned starting slot after reconnect')
 console.log('Repeated automatic replay reuses saved branch and gallery passed')
 // A scheduled Pause can be the last event in the complete image plan.
 // The PC still needs a resume request (with no sampling operations) to
 // proceed to the next automatic seed.
 const previousManyWorkflow=workflowRequest
 const terminalBatch={id:'terminal-many',current:'terminal-run',generation:config.generationId,index:2,total:3,status:'paused'}
 many=null
 assert(cursor===plan.length)
 uiState()
 assert($('#runBtn').disabled&&$('#collapsedRunBtn').disabled)
 let terminalResume
 workflowRequest=async d=>{
  if(d.action==='many')return {batch:terminalBatch,runs:[]}
  if(d.action==='start'){terminalResume=d;return {id:d.id,status:'running'}}
  if(d.action==='sync')return {id:d.id,status:'complete',step:total,log:[],revision:0}
  return {}
 }
 // Tab hydration can finish before the paused batch status arrives.
 await pollMany();clearTimeout(manyTimer)
 assert(!$('#runBtn').disabled&&!$('#collapsedRunBtn').disabled,'terminal batch pause must be resumable')
 assert.equal($('#stateTitle').textContent,'Paused')
 await run()
 assert.equal(terminalResume.resumeMany,'terminal-many')
 assert.deepEqual(terminalResume.ops,[])
 assert.equal(terminalResume.base.activeStep,total)
 clearTimeout(manyTimer);clearTimeout(watchTimer)
 workflowRequest=previousManyWorkflow
 console.log('Generate many can resume a pause at the terminal event without sampling again')
 many={id:'paused-many',current:'paused-run',generation:config.generationId,index:10,total:15,status:'paused'}
 uiState()
 assert(!$('#newBtn').disabled&&$('#newBtn').textContent==='10/15\\nStop')
 assert(!$('#runBtn').disabled)
 await $('#newBtn').onclick()
 assert(!many&&$('#newBtn').textContent==='New')
 assert($('#runBtn').disabled&&$('#collapsedRunBtn').disabled)
 clearTimeout(watchTimer);clearTimeout(manyTimer)
 workflowRequest=priorWorkflow
 for(const key of [...seedOrder])deleteSeed(key)
 console.log('Generate many offline replay, five-tab rotation and paused Stop passed')

 // Native fields and a numbered tag describe one and the same pass.
 importMeta('forest <hr1fix:1.5:0.25:24:5:upscaler=4xUltrasharp_4xUltrasharpV10>\\nNegative prompt: fog\\nSteps: 32, CFG scale: 5, Seed: 3744956773, Size: 856x576, Sampler: Euler a, Schedule type: Automatic, Hires upscale: 1.5, Hires steps: 24, Hires CFG Scale: 5, Denoising strength: 0.25, Hires upscaler: 4xUltrasharp_4xUltrasharpV10')
 assert(stages.length===2&&stages[1].steps===24&&!plan.some(e=>e.type==='render'))
 assert(plan.filter(e=>e.type==='hires').length===1)
 const hrStart=jobs.length
 await run()
 assert(jobs.length===hrStart+2&&cursor===plan.length)
 assert(seedGallery().length===2&&seedGallery().every(g=>!g.spec.decoded&&g.spec.render))
 await manualDecode()
 assert(seedGallery().length===2&&!previewSpec.decoded)
 console.log('32 + 24 imported steps yield one base and one hires result without an extra decode')
 // Regression: restore an automatic node checkpoint at step 17, edit the
 // boundary, and make a new checkpoint using the actual dock button.
 importMeta('forest\\nSteps: 24, Sampler: Euler a, Seed: 917, Size: 736x432')
 const at17=uid(),oldPause17=uid()
 stages[0].nodes.push({id:at17,type:'checkpoint',clock:'scheduler',at:17,name:'Step 17'},
  {id:oldPause17,type:'pause',clock:'scheduler',at:17})
 draw()
 await run()
 assert.equal(activeStep,17)
 const original17=gallery.find(g=>g.state?.config?.generationId===config.generationId&&g.checkpointId&&g.spec.step===17)
 assert(original17&&await restoreGalleryImage(original17.id))
 const saved17=JSON.stringify(original17.state),latent17=config._live.id
 const lumTag17='<lumrange:from=17:to=24:gain=0.6:shape=left:mode=tonal:lum=0.4:strength=1>'
 setMaster('positive','forest '+lumTag17+' <seed:42:17>')
 const preview17=uid(),cfg17=uid()
 stages[0].nodes.push({id:preview17,type:'preview',clock:'scheduler',at:17},
  {id:cfg17,type:'change',clock:'executed',at:17,setting:'cfg',value:4})
 stages[0].control={...controlDefaults(),enabled:true,key:'b'.repeat(64),model:'Test',module:'None',guidance_start:17/24,guidance_end:1}
 recompileFuture()
 const lumNode17=stages[0].nodes.find(n=>n.type==='luminance')
 const seedNode17=stages[0].nodes.find(n=>n.type==='seed')
 const future17=[lumNode17.id,seedNode17.id,preview17,cfg17,stages[0].id+'-cn-add']
 for(const id of future17)assert(plan.findIndex(e=>e.node?.id===id)>=cursor,'new boundary node skipped: '+id)
 assert.equal(activeStep,17)
 assert.equal(config._live.id,latent17)
 assert(doneEvents.has(at17)&&doneEvents.has(oldPause17))
 const remaining17=await buildWorkflow()
 const next17=remaining17.ops.find(o=>o.type==='segment')
 assert.equal(next17.local,17)
 assert.equal(next17.route.reseed,42)
 assert.equal(next17.config.cfg_scale,4)
 assert(next17.route.lumRanges.includes(lumTag17))
 assert.equal(next17.route.control.guidance_start,17/24)
 // A newly placed pause is a future operation too, not an already
 // consumed scheduled pause that restoration may automatically skip.
 const freshPause17=uid()
 stages[0].nodes.push({id:freshPause17,type:'pause',clock:'scheduler',at:17})
 recompileFuture()
 assert(plan.findIndex(e=>e.node?.id===freshPause17)>=cursor)
 const jobs17=jobs.length,oldBranch17=branchID
 const copy17=$('#newCheckpointBtn').onclick()
 assert(copy17&&copy17.id!==original17.id&&branchID!==oldBranch17)
 assert.equal(copy17.state.config._live.id,latent17)
 assert.equal(copy17.state.activeStep,17)
 assert(copy17.state.config.master.positive.includes(lumTag17))
 assert.equal(JSON.stringify(original17.state),saved17)
 assert.equal(jobs.length,jobs17)
 assert(!doneEvents.has(freshPause17))
 for(const id of [...future17,freshPause17])assert(plan.findIndex(e=>e.node?.id===id)>=cursor,'copy skipped boundary node: '+id)
 // Persisted gallery restoration, not just the in-memory clone.
 assert(await restoreGalleryImage(copy17.id))
 assert.equal(config._live.id,latent17)
 for(const id of [...future17,freshPause17])assert(plan.findIndex(e=>e.node?.id===id)>=cursor,'restore skipped boundary node: '+id)
 assert(!doneEvents.has(freshPause17))
 await run()
 assert.equal(activeStep,17)
 assert.equal(jobs.length,jobs17)
 assert(doneEvents.has(freshPause17)&&paused)
 await run()
 assert.equal(activeStep,24)
 assert(jobs.slice(jobs17).some(j=>j.route.lumRanges?.includes(lumTag17)))
 assert(jobs.slice(jobs17).some(j=>j.route.reseed===42))
 assert(jobs.slice(jobs17).every(j=>j.route.points[0]>=17))
 assert.equal(JSON.stringify(original17.state),saved17)
 assert(await restoreGalleryImage(original17.id))
 assert(!masterText('positive').includes(lumTag17))
 assert.equal(config._live.id,latent17)
 // A reset at the very same boundary must inject noise into the saved
 // latent, not rewind the browser cursor through the completed checkpoint.
 setMaster('positive','forest <reset:17:14:seed=123>')
 const reset17=plan.find(e=>e.type==='noise')
 assert(reset17&&plan.indexOf(reset17)>=cursor)
 const resetCopy17=$('#newCheckpointBtn').onclick()
 assert(resetCopy17&&resetCopy17.state.config._live.id===latent17)
 const resetJobs17=jobs.length
 await run()
 const injected17=jobs.slice(resetJobs17).find(j=>j.route.reset)
 assert(injected17&&injected17.route.seed===123&&injected17.route.points[0]===14)
 assert.equal(activeStep,27)
 assert.equal(JSON.stringify(original17.state),saved17)
 console.log('Step 17 edited checkpoint: current-boundary luminance, seed, CFG, ControlNet, preview, pause and reset survive copy/restore')
 // Import a saved render from the seed gallery, keeping the original
 // branch, seed history and image. Resume fills its exact blank slot.
 const replayRender=gallery.find(g=>g.spec.render&&g.spec.metadata&&g.state?.config?.seed==='917'&&g.state?.total===27)
 assert(replayRender)
 const originalRender=JSON.stringify(replayRender),originalBranch=branchID,replayJobs=jobs.length
 const replaySlot=await importGalleryRecipe(replayRender.id)
 assert(replaySlot?.pending&&replaySlot.spec.step===0&&!replaySlot.src)
 assert.notEqual(branchID,originalBranch)
 assert.equal(config.seed,'917')
 assert.equal(cursor,0)
 assert(!config._live)
 assert.equal(gallerySelected,replaySlot.id)
 assert.equal(jobs.length,replayJobs)
 assert.equal(JSON.stringify(replayRender),originalRender)
 const replayPlan=await buildWorkflow()
 assert(replayPlan.ops.find(o=>o.type==='segment').route.points[0]===0)
 assert(replayPlan.ops.some(o=>o.route?.reset&&o.route.seed===123))
 const replayBranch=branchID
 // A saved starting slot can be revisited before any sampling.
 chooseTab(originalBranch)
 await selectGallery(replaySlot.id)
 assert.equal(branchID,replayBranch)
 assert.equal(gallerySelected,replaySlot.id)
 assert.equal(cursor,0)
 await run()
 const filledReplay=gallery.find(g=>g.id===replaySlot.id)
 assert(filledReplay?.spec.render&&!filledReplay.pending&&galleryRestorable(filledReplay))
 assert.equal(filledReplay.state.config.seed,'917')
 assert.equal(activeStep,27)
 assert.equal(JSON.stringify(replayRender),originalRender)
 // Browser import opens a separate draft even when the seed already
 // exists; original img2img inputs, rather than the rendered result,
 // must be restored for recipe replay.
 const browserSeed='54321',browserKey='c'.repeat(64)
 const browserRecipe='forest <tlimg2img:'+browserKey+':'+browserKey+':0.6:fit:pixels>\\nSteps: 12, CFG scale: 5, Seed: '+browserSeed+', Size: 736x432, Sampler: Euler a, Denoising strength: 0.6'
 const bm=metadata(browserRecipe),browserSource={name:'Imported source',file:'d'.repeat(32),prompt:bm.pos,negative:bm.negative,fields:bm.fields,width:736,height:432,strength:.4,format:'webp'}
 const restoreAPI=apiLive
 apiLive=async (d,...args)=>d?.action==='imgInput'?{width:700,height:400,preview:'AA'}:restoreAPI(d,...args)
 viewerItem=browserSource
 const browserBefore=branchID,browserJobs=jobs.length
 const recipeSlot=await importViewerImage('recipe')
 assert(recipeSlot?.pending&&!recipeSlot.src&&seedOrder.includes(browserSeed))
 assert.notEqual(branchID,browserBefore)
 assert.equal(config.img2imgImage.savedKey,browserKey)
 assert.equal(config.img2imgResize,'fit')
 assert.equal(config.seed,browserSeed)
 assert.equal(jobs.length,browserJobs)
 const recipeOp=(await buildWorkflow()).ops.find(o=>o.type==='segment')
 assert.equal(recipeOp.route.imageKey,browserKey)
 assert.equal(recipeOp.route.strength,.6)
 viewerItem=browserSource
 const asInput=await importViewerImage('img2img')
 assert(asInput?.pending&&asInput.id!==recipeSlot.id)
 assert.equal(seedOrder.filter(k=>k===browserSeed).length,1)
 assert(!config.img2imgImage.savedKey&&config.img2imgImage.data===viewerSrc(browserSource,true))
 assert.equal(stages[0].strength,.4)
 assert.equal(jobs.length,browserJobs)
 apiLive=restoreAPI
 // Full protected collections reject a new seed before changing the editor.
 while(seedOrder.length<5)registerSeed(String(50000+seedOrder.length))
 const oldPins=pinnedSeeds;pinnedSeeds=new Set(seedOrder)
 const fullBranch=branchID,fullGallery=JSON.stringify(gallery)
 assert.throws(()=>importReplayDraft('forest\\nSteps: 12, Seed: 77777, Size: 736x432'),/pinned or busy/)
 assert.equal(branchID,fullBranch)
 assert.equal(JSON.stringify(gallery),fullGallery)
 pinnedSeeds=oldPins
 console.log('Metadata, gallery and Browser imports create independent seed-owned resumable drafts; original references and slot identity survive')
 const diskId='a'.repeat(32),savedDiskApi=apiLive
 const diskSpec={record:diskId,decoded:false,render:false,seed:'101',step:3}
 const diskState={config:{seed:'101',_live:{id:diskId}},stages:[{}]}
 gallery=[{id:'disk-cp',checkpointId:'cp',state:diskState,spec:diskSpec,src:imagePath(diskId)},
          {id:'disk-output',state:diskState,spec:{...diskSpec,decoded:true,render:true},src:imagePath(diskId,true)}]
 apiLive=async d=>d?{images:d.ids.includes(diskId)?[{id:diskId,decoded:false},{id:diskId,decoded:true}]:[]}:{records:[],disk_outputs:true}
 const inventory=await imageInventory()
 reconcileImages(inventory.records,inventory.images)
 assert(gallery.length===2&&!gallery.some(galleryRestorable)&&protectedRecords().includes(diskId))
 assert(seedTabMarkup('101').includes(imagePath(diskId,true)))
 reconcileImages([],[{id:diskId,decoded:true}])
 assert(gallery.length===2&&gallery[0].imageMissing&&!gallery[1].imageMissing)
 reconcileImages(inventory.records,inventory.images)
 assert(!gallery[0].imageMissing)
 apiLive=savedDiskApi
 console.log('Disk-only checkpoint and render survive restart without claiming latent availability')
})().catch(e=>{console.error(e);process.exitCode=1})
`)
