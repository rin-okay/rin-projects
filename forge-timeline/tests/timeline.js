const fs=require('fs'),vm=require('vm'),assert=require('assert')
const node=()=>new Proxy({value:'',dataset:{},style:{setProperty(){}},classList:{add(){},remove(){},toggle(){},contains(){return false}},getBoundingClientRect(){return {top:0,height:50,width:320,left:0}},getContext(){return {drawImage(){}}},toDataURL(){return 'data:image/jpeg;base64,AA'},querySelectorAll(){return []},querySelector(){return node()},children:[],options:[],clientWidth:350,clientHeight:600,scrollHeight:900,scrollTop:0,hidden:false,checked:false},{get(o,k){if(k==='parentElement')return node();if(k in o)return o[k];return ()=>{}}})
const nodes={}
global.document=Object.assign(node(),{body:node(),documentElement:node(),querySelector(k){return nodes[k]??=node()},createElement:node})
global.window=global;global.matchMedia=()=>({matches:true,addEventListener(){}});global.innerHeight=740;global.innerWidth=390;global.addEventListener=()=>{};global.requestAnimationFrame=()=>{};global.ResizeObserver=class{observe(){}}
global.localStorage={getItem(){return null},setItem(){}}
global.Image=class{set src(v){this.width=864;this.height=488;this.onload()}}
global.MutationObserver=global.ResizeObserver;global.Element=class{}
global.alert=console.log
global.fetch=async()=>({ok:true,json:async()=>({protocol:2,records:[]})})
const script=fs.readFileSync('app.js','utf8')
vm.runInThisContext(script,{filename:'app.js'})
vm.runInThisContext(`
let records=[],jobs=[],job={}
apiLive=async d=>{
 if(!d)return {records,job}
 if(d.action==='delete'){records=records.filter(r=>r.id!==d.id);return {}}
 let parent=records.find(r=>r.id===d.parent)
 if(d.parent&&!parent)throw Error('missing parent')
 let x=d.route.points
 if(!x.every((v,i)=>i===0||x[i-1]<v))throw Error('bad points '+x)
 if(parent&&!d.route.reset&&parent.position!==x[0])throw Error('positions mismatch')
 job={id:'r'+jobs.length};jobs.push(d)
 records.push({id:job.id,step:(parent?.step||0)+x.length-1,sigma:d.config.steps-x.at(-1),position:x.at(-1),grid:Array.from({length:d.config.steps+1},(_,i)=>d.config.steps-i),model:'test'})
 return job
}
imageBytes=async()=> 'xxx'
failLive=e=>{throw e}
;(async()=>{
 await run();console.log('pause',activeStep,paused,checkpoints.length)
 if(activeStep!==12||!paused)throw Error('pause')
 await run();console.log('complete',activeStep,total,paused, gallery.length, jobs.length,jobs.map(x=>[x.route.points[0],x.route.points.at(-1),x.config.cfg_scale]))
 if(activeStep!==total||paused||!jobs.some(j=>j.route.reset)||!jobs.some(j=>j.route.sourceId))throw Error('completion')
 restoreSnapshot(checkpoints[0]);console.log('restored',activeStep,config._live.id);duplicateTabById(branchID);await run();console.log('branched',activeStep,total)
 if(activeStep!==total)throw Error('branch')
 resetRun();setImg2imgEnabled(true);let before=jobs.length
 await run()
 if(!jobs[before].route.image||jobs[before].route.strength!==.5||activeStep!==12)throw Error('img2img')
 if(!jobs.some(j=>j.config.cfg_scale===3))throw Error('cfg change')
 console.log('img2img paused',activeStep)
})().catch(e=>{console.error(e);process.exitCode=1})
`)
