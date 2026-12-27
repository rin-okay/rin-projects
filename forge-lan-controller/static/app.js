'use strict';
const $=id=>document.getElementById(id);
let csrf='',root='',folder='',view='files',zipToken=null,restartingController=false;
const el=(tag,text,cls)=>{const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;};
const query=(path,params)=>path+'?'+new URLSearchParams(params);
function notice(text){$('notice').textContent=text;$('notice').hidden=false;clearTimeout(notice.timer);notice.timer=setTimeout(()=>$('notice').hidden=true,7000);}
async function api(path,data){const response=await fetch(path,{method:data?'POST':'GET',headers:data?{'Content-Type':'application/json','X-CSRF-Token':csrf}:{},body:data?JSON.stringify(data):undefined});const result=await response.json();if(!response.ok)throw Error(result.error||'Request failed');return result;}
function run(fn){return async()=>{try{await fn();}catch(e){notice(e.message);}};}
function button(text,fn,cls){const b=el('button',text,cls);b.onclick=run(async()=>{b.disabled=true;try{await fn();}finally{b.disabled=false;}});return b;}
async function refreshStatus(){const s=await api('/api/status');if(restartingController)return;csrf=s.csrf;
if(s.controller_update&&$('controllerUpdate'))$('controllerUpdate').textContent=s.controller_update;
const reset=s.reset_all||{},resetButton=$('resetAll');
if(resetButton){resetButton.disabled=s.demo||s.restarting||reset.running||!s.services.some(item=>item.running);$('resetAllStatus').textContent=[reset.message,reset.error].filter(Boolean).join(' · ');}
const restart=$('restartController');restart.disabled=!s.can_restart_controller||s.restarting||reset.running;restart.title=s.can_restart_controller?'':'Install the controller restart helper on the PC.';
if(!s.can_restart_controller&&!s.demo)$('restartStatus').textContent='Restart helper not configured. Run Install-Background.ps1 on the PC.';
const area=$('services');area.replaceChildren();for(const item of s.services){const card=el('div',undefined,'service');card.append(el('strong',({forge:'Forge Neo',mobile:'Mobile',timeline:'Timeline'}[item.name]||item.name)),el('span',s.demo?'Demo':item.status,'state'));const controls=el('div',undefined,'toolbar');for(const action of ['start','stop','restart']){const b=button(item.name==='timeline'&&action==='restart'?'Restart + update':action[0].toUpperCase()+action.slice(1),async()=>{if(action!=='start'&&!confirm(`${action} ${item.name}? Active work will stop.`))return;const result=await api('/api/service',{name:item.name,action});if(result.update)notice(result.update);await refreshStatus();},action==='start'?'primary':'');b.disabled=s.demo||!!reset.running||s.restarting;controls.append(b);}card.append(controls,el('small',`Port ${item.port} · ${item.processes} processes · ${item.uptime}s${item.pid?' · PID '+item.pid:''}`));if(item.update)card.append(el('small',item.update));if(item.url){const link=el('a','Open Timeline');link.href=item.url;link.target='_blank';link.rel='noopener noreferrer';card.append(link);}area.append(card);}if(!root){for(const r of s.roots){const o=el('option',r);o.value=r;$('root').append(o);}root=s.roots[0];}}
$('resetAll').onclick=run(async()=>{
    if(!confirm('Reset all running managed services? Active generations and in-memory checkpoints will be interrupted. Stopped services stay stopped.'))return;
    const b=$('resetAll');b.disabled=true;
    try{
        const result=await api('/api/services/reset-all',{});
        $('resetAllStatus').textContent=result.message||'Reset starting…';
    }finally{await refreshStatus();}
});
$('restartController').onclick=run(async()=>{
    if(restartingController||!confirm('Restart the controller? This stops Forge, Mobile and Timeline processes it launched and can interrupt active work. Only services set to autostart will return automatically.'))return;

    const previous=csrf;
    const button=$('restartController');
    const status=$('restartStatus');
    restartingController=true;
    button.disabled=true;
    status.textContent='Requesting restart…';
    try{
        await api('/api/controller/restart',{});
        status.textContent='Restarting controller and checking GitHub for updates…';
        const deadline=Date.now()+90000;
        while(Date.now()<deadline){
            await new Promise(resolve=>setTimeout(resolve,1000));
            try{
                const response=await fetch('/api/status',{cache:'no-store',signal:AbortSignal.timeout(2500)});
                if(!response.ok)continue;
                const current=await response.json();
                if(current.csrf&&current.csrf!==previous){
                    location.reload();
                    return;
                }
            }catch(e){ /* Temporary disconnect while Windows restarts the task. */ }
        }
        status.textContent='Controller did not reconnect. Check Task Scheduler or the restart log on the PC.';
    }catch(error){
        status.textContent='';
        throw error;
    }finally{
        restartingController=false;
        refreshStatus().catch(()=>{});
    }
});
function cancelZip(){if(zipToken)api('/api/zip/cancel',{token:zipToken}).catch(e=>notice(e.message));zipToken=null;$('zipPlan').hidden=true;$('zipUpload').value='';}
async function files(){const list=await api(query('/api/files',{root,path:folder}));$('breadcrumb').textContent=root+' / '+folder;$('listing').replaceChildren();for(const f of list){const row=el('div',undefined,'file-row');const name=button((f.directory?'▸ ':'')+f.name,async()=>{if(f.directory){folder=f.path;cancelZip();await files();}else location.href=query('/api/download',{root,path:f.path});});name.disabled=!!f.blocked;row.append(name);if(!f.blocked){if(!f.directory)row.append(el('small',Math.ceil(f.size/1024)+' KB'));const actions=el('div',undefined,'file-actions');if(!f.directory){actions.append(button('Download',async()=>{location.href=query('/api/download',{root,path:f.path});}),button('Back up',async()=>{await api('/api/file-action',{action:'backup',root,path:f.path});notice('Backed up.');}));}actions.append(button('Rename',async()=>{const dest=prompt('New name',f.name);if(!dest||dest===f.name)return;const destination=[folder,dest].filter(Boolean).join('/');const revision=f.directory?null:(await api(query('/api/revision',{root,path:f.path}))).revision;await api('/api/file-action',{action:f.directory?'rename_tree':'rename',root,path:f.path,destination,revision});await files();}),button('Delete',async()=>{if(!confirm('Delete '+f.name+(f.directory?' and its contents':'')+'? Files will be backed up.'))return;const revision=f.directory?null:(await api(query('/api/revision',{root,path:f.path}))).revision;await api('/api/file-action',{action:f.directory?'delete_tree':'delete',root,path:f.path,revision});await files();},'danger'));row.append(actions);}else row.append(el('small','Blocked'));$('listing').append(row);}if(!list.length)$('listing').append(el('p','Empty'));}
$('root').onchange=run(async()=>{root=$('root').value;folder='';cancelZip();await files();});
$('up').onclick=run(async()=>{folder=folder.split('/').slice(0,-1).join('/');cancelZip();await files();});
$('reload').onclick=run(files);
$('mkdir').onclick=run(async()=>{const name=prompt('Folder name');if(!name)return;await api('/api/file-action',{action:'mkdir',root,path:[folder,name].filter(Boolean).join('/')});await files();});
async function base64(file){if(file.size>32*1024*1024)throw Error('32 MiB file limit');return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result.split(',')[1]);r.onerror=()=>reject(Error('File read failed'));r.readAsDataURL(file);});}
$('upload').onchange=run(async()=>{const chosen=[...$('upload').files];if(!chosen.length)return;const currentRoot=root,currentFolder=folder,overwrite=$('overwrite').checked;for(const file of chosen){const path=[currentFolder,file.name].filter(Boolean).join('/');const revision=(await api(query('/api/revision',{root:currentRoot,path}))).revision;if(revision!==null&&!overwrite)throw Error(file.name+' exists. Enable Overwrite to replace it.');await api('/api/write',{root:currentRoot,path,base64:await base64(file),revision});}$('upload').value='';await files();notice(chosen.length+' file(s) uploaded.');});
$('zipUpload').onchange=run(async()=>{const file=$('zipUpload').files[0];if(!file)return;cancelZip();notice('Reading ZIP…');const plan=await api('/api/zip/preview',{root,path:folder,base64:await base64(file),strip_top:$('stripTop').checked});zipToken=plan.token;$('zipSummary').textContent=`${plan.files} files · ${plan.replacements} replacements · ${Math.ceil(plan.bytes/1024)} KB`;$('zipEntries').textContent=plan.entries.map(e=>(e.directory?'Folder':e.revision?'Replace':'Add')+'  '+e.path).join('\n');$('zipPlan').hidden=false;$('notice').hidden=true;});
$('cancelZip').onclick=cancelZip;
$('applyZip').onclick=run(async()=>{if(!zipToken)return;const b=$('applyZip');b.disabled=true;try{const r=await api('/api/zip/apply',{token:zipToken,overwrite:$('overwrite').checked});cancelZip();await files();notice(r.files+' files extracted.');}finally{b.disabled=false;}});
async function logs(){const r=await api(query('/api/logs',{name:$('logName').value}));$('logText').textContent=r.text||'No output';if($('follow').checked)$('logText').scrollTop=$('logText').scrollHeight;}
$('refreshLogs').onclick=run(logs);$('logName').onchange=run(logs);
async function backups(){const list=await api('/api/backups');$('backupList').replaceChildren();for(const b of list){const row=el('div',undefined,'backup-row');const label=el('div',`${b.root} / ${b.path}`);label.append(el('small',new Date(b.time*1000).toLocaleString()+` · ${b.size} bytes`));row.append(label,button('Restore',async()=>{if(!confirm('Restore '+b.path+'?'))return;const rev=(await api(query('/api/revision',{root:b.root,path:b.path}))).revision;await api('/api/restore',{id:b.id,revision:rev});notice('Restored.');await backups();}));$('backupList').append(row);}if(!list.length)$('backupList').append(el('p','No backups'));}
$('refreshBackups').onclick=run(backups);
for(const b of document.querySelectorAll('nav button'))b.onclick=run(async()=>{view=b.dataset.view;for(const section of document.querySelectorAll('.view'))section.hidden=section.id!==view;for(const tab of document.querySelectorAll('nav button'))tab.classList.toggle('selected',tab===b);if(view==='logs')await logs();if(view==='backups')await backups();if(view==='config')$('configText').textContent=JSON.stringify(await api('/api/config'),null,2);});
(async()=>{try{await refreshStatus();await files();}catch(e){notice(e.message);}})();
setInterval(()=>{if(!csrf||restartingController)return;refreshStatus().catch(e=>notice(e.message));if(view==='logs'&&$('follow').checked)logs().catch(e=>notice(e.message));},3000);

