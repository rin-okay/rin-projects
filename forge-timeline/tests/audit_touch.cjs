// Optional mobile smoke test. Run from forge-timeline with Playwright + Chromium.
const {chromium}=require('playwright'),fs=require('node:fs'),assert=require('node:assert/strict')
;(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_PATH||undefined})
 try {
  const page=await browser.newPage({isMobile:true,hasTouch:true,viewport:{width:390,height:844},deviceScaleFactor:2})
  page.setDefaultTimeout(4000)
  const errors=[],pc={revision:null,text:null}
  page.on('pageerror',e=>errors.push(e.message))
  const html=fs.readFileSync('index.html','utf8').replace('<script defer src="/app.js"','<script defer src="/nodes/seed/node.js"></script><script defer src="/app.js"')
  await page.route('**/*',async r=>{
   const file=new URL(r.request().url()).pathname.slice(1)
   if(!file)return r.fulfill({body:html,contentType:'text/html'})
   if(['timeline.css','app.js','workspace.js','nodes/seed/node.js'].includes(file))return r.fulfill({path:file})
   if(file==='workspace'){
    const d=r.request().postDataJSON()
    if(d.action==='save')Object.assign(pc,{revision:d.revision,text:d.text})
    return r.fulfill({json:pc})
   }
   return r.fulfill({json:{protocol:2,records:[],status:'missing',styles:[],upscalers:[],images:[],runs:[]}})
  })
  await page.goto('http://timeline.test/')
  await page.evaluate(()=>timelineReady)
  const field=page.locator('#masterPrompt')
  const focus=async()=>{
   await field.tap({position:{x:42,y:20}})
   assert(await field.evaluate(el=>el===document.activeElement))
  }
  // Headless Chromium has no OS keyboard. Simulate its viewport change.
  const done=async()=>{
   await page.evaluate(()=>{Object.defineProperty(visualViewport,'height',{configurable:true,value:470});updateViewport()})
   await page.locator('#keyboardDone').tap()
   await page.evaluate(()=>{delete visualViewport.height;updateViewport()})
  }
  await focus()
  await page.keyboard.insertText('tree [wood::0.2]')
  await done()
  await page.locator('#hiresMode').tap()
  await page.locator('#dockExpand').tap()
  await focus()
  await done()
  await page.locator('#dockReduce').tap()
  await page.locator('#appParams').tap()
  await page.locator('select[data-config="sampler"]').selectOption('DPM++ 2M')
  assert(await page.evaluate(()=>config.sampler==='DPM++ 2M'&&estimatedScheduler(stages[0])==='Karras'))
  await page.locator('#hiresSettingsTitle').tap()
  await page.locator('#hiresEnabled').check()
  assert(await page.evaluate(()=>passSampler(stages[1])==='DPM++ 2M'))
  await page.locator('#nextHSampler').selectOption('DPM++ 2M')
  assert(await page.evaluate(()=>masterText('positive').includes(':sampler=DPM%2B%2B%202M>')))
  await page.locator('#nextHSampler').selectOption('Euler')
  await page.locator('#nextHScheduler').selectOption('Karras')
  await page.locator('#rollNextHiresSeed').tap()
  assert.equal(await page.locator('#nextHSeed').inputValue(),'-1')
  assert(await page.evaluate(()=>masterText('positive').includes(':sampler=Euler:scheduler=Karras:seed=-1>')))
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await page.locator('#nextHSampler').selectOption('')
  await page.locator('#nextHScheduler').selectOption('')
  assert(await page.evaluate(()=>!stages[1].sampler&&!stages[1].scheduler))
  await page.evaluate(()=>hiresDialog(1))
  await page.locator('#hSampler').selectOption('DPM++ 2M')
  await page.locator('#save').tap()
  assert(await page.evaluate(()=>stages[1].sampler==='DPM++ 2M'&&passScheduler(stages[1])==='Automatic'))
  assert.deepEqual(errors,[])
  console.log('Mobile Chromium passed prompt and Hires focus, dock, selectors, random seed and inheritance')
 } finally { await browser.close() }
})().catch(e=>{console.error(e);process.exitCode=1})
