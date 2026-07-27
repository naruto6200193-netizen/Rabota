const DB_NAME='hrDocumentRegistry';
const DB_VERSION=2;
let db,records=[],servicemen=[],deleteTarget=null,deleteKind='record';
const $=s=>document.querySelector(s), $$=s=>[...document.querySelectorAll(s)];
const fmt=d=>d?new Date(d+'T00:00:00').toLocaleDateString('ru-RU'):'—';
const today=()=>new Date().toISOString().slice(0,10);
const esc=(v='')=>String(v).replace(/[&<>"']/g,m=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#039;'}[m]));

const APP_VERSION='2.0.0';
let appBusyDepth=0;
let lastApplicationError=null;

function nextUiFrame(){
  return new Promise(resolve=>requestAnimationFrame(()=>resolve()));
}
function setAppBusy(active,title='Обработка данных',detail='Пожалуйста, подождите…',progress=0){
  const overlay=$('#appBusyOverlay');
  if(active)appBusyDepth++;
  else appBusyDepth=Math.max(0,appBusyDepth-1);
  if(!overlay)return;
  const visible=appBusyDepth>0;
  overlay.hidden=!visible;
  document.body.classList.toggle('app-is-busy',visible);
  if(title)$('#appBusyTitle').textContent=title;
  if(detail)$('#appBusyDetail').textContent=detail;
  updateAppBusy(detail,progress);
}
function updateAppBusy(detail,progress){
  const value=Math.max(0,Math.min(100,Number(progress)||0));
  const detailNode=$('#appBusyDetail');
  const bar=$('#appBusyProgress');
  const percent=$('#appBusyPercent');
  if(detailNode&&detail)detailNode.textContent=detail;
  if(bar)bar.style.width=`${value}%`;
  if(percent)percent.textContent=`${Math.round(value)}%`;
}
function showGlobalError(error,context=''){
  const message=[context,error?.message||String(error||'Неизвестная ошибка')].filter(Boolean).join(': ');
  lastApplicationError={message,stack:error?.stack||'',time:new Date().toISOString()};
  console.error(message,error);
  const banner=$('#globalErrorBanner');
  if(banner){
    $('#globalErrorText').textContent=message;
    banner.hidden=false;
  }
  const status=$('#systemStatusText');
  const dot=$('#systemStatusDot');
  if(status)status.textContent='Требуется проверка';
  if(dot)dot.className='status-dot error';
}
window.addEventListener('error',event=>showGlobalError(event.error||event.message,'Ошибка интерфейса'));
window.addEventListener('unhandledrejection',event=>showGlobalError(event.reason,'Необработанная ошибка'));

function batchPutStore(storeName,items,onProgress){
  if(!Array.isArray(items)||!items.length)return Promise.resolve({written:0});
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(storeName,'readwrite');
    const store=tx.objectStore(storeName);
    let completed=0;
    let settled=false;
    tx.oncomplete=()=>{
      if(settled)return;
      settled=true;
      resolve({written:completed});
    };
    tx.onerror=()=>{
      if(settled)return;
      settled=true;
      reject(tx.error||new Error(`Ошибка записи в ${storeName}`));
    };
    tx.onabort=()=>{
      if(settled)return;
      settled=true;
      reject(tx.error||new Error(`Операция ${storeName} отменена`));
    };
    items.forEach(item=>{
      const request=store.put(item);
      request.onsuccess=()=>{
        completed++;
        if(onProgress&&(completed===items.length||completed%50===0))onProgress(completed,items.length);
      };
    });
  });
}
function nonEmptyMerge(base,incoming){
  const result={...(base||{})};
  Object.entries(incoming||{}).forEach(([key,value])=>{
    if(value===undefined||value===null||value==='')return;
    if(Array.isArray(value)&&!value.length)return;
    result[key]=value;
  });
  return result;
}
function mergeNamedObjects(existing,incoming,keyFn){
  const map=new Map((existing||[]).map(item=>[keyFn(item),item]));
  (incoming||[]).forEach(item=>{
    const key=keyFn(item);
    if(!key)return;
    map.set(key,nonEmptyMerge(map.get(key)||{},item));
  });
  return [...map.values()];
}
function parseBackupOffThread(raw){
  return new Promise((resolve,reject)=>{
    if(raw.length>250*1024*1024){
      reject(new Error('Размер резервной копии превышает 250 МБ.'));
      return;
    }
    if(typeof Worker==='undefined'){
      try{resolve(JSON.parse(raw))}catch(error){reject(error)}
      return;
    }
    const worker=new Worker('backup-worker.js');
    const timer=setTimeout(()=>{
      worker.terminate();
      reject(new Error('Превышено время обработки JSON-файла.'));
    },120000);
    worker.onmessage=event=>{
      clearTimeout(timer);
      worker.terminate();
      if(event.data?.ok)resolve(event.data.backup);
      else reject(new Error(event.data?.error||'Не удалось разобрать JSON.'));
    };
    worker.onerror=event=>{
      clearTimeout(timer);
      worker.terminate();
      reject(new Error(event.message||'Ошибка фоновой обработки JSON.'));
    };
    worker.postMessage(raw);
  });
}
function registryIdentity(item){
  return [item?.type||'',item?.registryNumber||'',item?.receivedDate||'',item?.issuedDate||''].join('|');
}
function servicemanIdentity(item){
  return normalizePersonalNumber(item?.personalNumber||'')||
    String(item?.fullName||'').trim().toLowerCase();
}
function createServicemanFromRegistryPerson(person,record){
  return {
    personalNumber:person.personalNumber||'',
    rank:'',
    fullName:person.fullName||'',
    birthDate:'',
    deathDate:'',
    burialPlace:'',
    deathDocumentType:'',
    deathDocumentNumber:'',
    deathDocumentDate:'',
    exclusionBasis:'',
    exclusionBasisSeries:'',
    exclusionBasisNumber:'',
    exclusionOrderNumber:person.orderNumber||'',
    exclusionOrderDate:'',
    relatives:[],
    lastAllowanceRecipients:[],
    fiveMillionRecipients:[],
    notes:'',
    source:'registry',
    registryReferences:[{
      registryId:null,
      registryNumber:record.registryNumber||'',
      registryType:record.type||'',
      registryDate:record.type==='incoming'?(record.receivedDate||''):(record.issuedDate||'')
    }],
    createdAt:new Date().toISOString(),
    updatedAt:new Date().toISOString()
  };
}
async function runApplicationDiagnostics(showResult=true){
  const checks=[];
  const add=(name,ok,detail='')=>checks.push({name,ok:Boolean(ok),detail});
  try{
    add('IndexedDB подключена',Boolean(db));
    add('Хранилище реестров',Boolean(db?.objectStoreNames?.contains('records')));
    add('Хранилище карточек',Boolean(db?.objectStoreNames?.contains('servicemen')));
    add('Excel-модуль',Boolean(window.XLSX));
    add('Интерфейс Tauri',Boolean(window.__TAURI__?.core?.invoke),'В браузерном режиме допускается отсутствие');
    const requiredIds=[
      'incomingTable','outgoingTable','servicemenTable','servicemanForm','recordForm',
      'restoreBackupNativeBtn','downloadUnifiedTemplateBtn','importUnifiedMassBtn'
    ];
    requiredIds.forEach(id=>add(`Элемент #${id}`,Boolean(document.getElementById(id))));
    const duplicateIds=[...document.querySelectorAll('[id]')]
      .map(el=>el.id)
      .filter((id,index,list)=>list.indexOf(id)!==index);
    add('Уникальность идентификаторов',duplicateIds.length===0,duplicateIds.join(', '));
    const duplicatePersons=new Map();
    (servicemen||[]).forEach(item=>{
      const key=servicemanIdentity(item);
      if(!key)return;
      duplicatePersons.set(key,(duplicatePersons.get(key)||0)+1);
    });
    const duplicates=[...duplicatePersons.entries()].filter(([,count])=>count>1);
    add('Дубликаты военнослужащих',duplicates.length===0,duplicates.length?`Найдено: ${duplicates.length}`:'');
    add('Целостность реестров',(records||[]).every(item=>item&&item.type&&item.registryNumber!==undefined));
    add('Критические ошибки текущего сеанса',!lastApplicationError,lastApplicationError?.message||'');
  }catch(error){
    add('Выполнение диагностики',false,error?.message||String(error));
  }
  const failed=checks.filter(item=>!item.ok);
  const status=$('#systemStatusText');
  const dot=$('#systemStatusDot');
  if(status)status.textContent=failed.length?`Ошибок: ${failed.length}`:'Система исправна';
  if(dot)dot.className=`status-dot ${failed.length?'error':'ok'}`;
  if(showResult){
    alert((failed.length?'Обнаружены замечания:\n\n':'Проверка завершена успешно.\n\n')+
      checks.map(item=>`${item.ok?'✓':'✕'} ${item.name}${item.detail?`: ${item.detail}`:''}`).join('\n'));
  }
  return {ok:failed.length===0,checks};
}
window.__APP_DIAGNOSTICS__=runApplicationDiagnostics;


function peopleOf(r){
  if(Array.isArray(r.people)&&r.people.length)return r.people;
  if(r.fullName||r.personalNumber||r.orderNumber)return [{fullName:r.fullName||'',personalNumber:r.personalNumber||'',orderNumber:r.orderNumber||''}];
  return [];
}
function openDb(){return new Promise((resolve,reject)=>{const req=indexedDB.open(DB_NAME,DB_VERSION);req.onupgradeneeded=()=>{const d=req.result;if(!d.objectStoreNames.contains('records')){const s=d.createObjectStore('records',{keyPath:'id',autoIncrement:true});s.createIndex('type','type');s.createIndex('createdAt','createdAt')}if(!d.objectStoreNames.contains('servicemen')){const s=d.createObjectStore('servicemen',{keyPath:'id',autoIncrement:true});s.createIndex('fullName','fullName');s.createIndex('personalNumber','personalNumber');s.createIndex('createdAt','createdAt')}};req.onsuccess=()=>{db=req.result;resolve(db)};req.onerror=()=>reject(req.error)})}
function getAll(){return new Promise((resolve,reject)=>{const q=db.transaction('records').objectStore('records').getAll();q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)})}
function saveRecord(r){return new Promise((resolve,reject)=>{const q=db.transaction('records','readwrite').objectStore('records')[r.id?'put':'add'](r);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)})}
function removeRecord(id){return new Promise((resolve,reject)=>{const q=db.transaction('records','readwrite').objectStore('records').delete(id);q.onsuccess=resolve;q.onerror=()=>reject(q.error)})}
function getServicemen(){return new Promise((resolve,reject)=>{const q=db.transaction('servicemen').objectStore('servicemen').getAll();q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)})}
function saveServiceman(r){return new Promise((resolve,reject)=>{const q=db.transaction('servicemen','readwrite').objectStore('servicemen')[r.id?'put':'add'](r);q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error)})}
function removeServiceman(id){return new Promise((resolve,reject)=>{const q=db.transaction('servicemen','readwrite').objectStore('servicemen').delete(id);q.onsuccess=resolve;q.onerror=()=>reject(q.error)})}


async function migrateExistingRegistryPeople(){
  if(!records.length)return {added:0,updated:0};
  let added=0,updated=0;
  for(const record of records){
    const result=await syncRegistryPeopleToServicemen(record);
    added+=result.added||0;
    updated+=result.updated||0;
  }
  servicemen=await getServicemen();
  return {added,updated};
}

async function syncRegistryPeopleToServicemen(record){
  const people=peopleOf(record).filter(p=>p.personalNumber||p.fullName);
  if(!people.length)return {added:0,updated:0};

  let added=0,updated=0;
  const current=await getServicemen();

  for(const person of people){
    const key=normalizePersonalNumber(person.personalNumber);
    const existing=current.find(item=>
      key
        ? normalizePersonalNumber(item.personalNumber)===key
        : (item.fullName||'').trim().toLowerCase()===(person.fullName||'').trim().toLowerCase()
    );

    const registryReference={
      registryId:record.id||null,
      registryNumber:record.registryNumber||'',
      registryType:record.type||'',
      registryDate:record.type==='incoming'?(record.receivedDate||''):(record.issuedDate||'')
    };

    if(existing){
      const refs=Array.isArray(existing.registryReferences)?[...existing.registryReferences]:[];
      const refIndex=refs.findIndex(ref=>
        String(ref.registryId||'')===String(registryReference.registryId||'') &&
        ref.registryType===registryReference.registryType
      );
      if(refIndex>=0)refs[refIndex]=registryReference;
      else refs.push(registryReference);

      const updatedItem={
        ...existing,
        fullName:person.fullName||existing.fullName||'',
        personalNumber:person.personalNumber||existing.personalNumber||'',
        exclusionOrderNumber:person.orderNumber||existing.exclusionOrderNumber||'',
        source:existing.source||'registry',
        registryReferences:refs,
        updatedAt:new Date().toISOString()
      };
      await saveServiceman(updatedItem);
      const localIndex=current.findIndex(x=>x.id===existing.id);
      if(localIndex>=0)current[localIndex]=updatedItem;
      updated++;
    }else{
      const newItem={
        personalNumber:person.personalNumber||'',
        rank:'',
        fullName:person.fullName||'',
        birthDate:'',
        deathDate:'',
        burialPlace:'',
        deathDocumentType:'',
        deathDocumentNumber:'',
        deathDocumentDate:'',
        exclusionBasis:'',
        exclusionBasisSeries:'',
        exclusionBasisNumber:'',
        exclusionOrderNumber:person.orderNumber||'',
        exclusionOrderDate:'',
        notes:'',
        source:'registry',
        registryReferences:[registryReference],
        createdAt:new Date().toISOString(),
        updatedAt:new Date().toISOString()
      };
      const id=await saveServiceman(newItem);
      current.push({...newItem,id});
      added++;
    }
  }
  return {added,updated};
}

function clearObjectStore(storeName){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(storeName,'readwrite');
    const q=tx.objectStore(storeName).clear();
    q.onsuccess=()=>resolve();
    q.onerror=()=>reject(q.error);
  });
}

function switchView(view){$$('.view').forEach(v=>v.classList.remove('active'));$$('.nav-item').forEach(n=>n.classList.remove('active'));$('#'+view+'View').classList.add('active');$(`.nav-item[data-view="${view}"]`).classList.add('active');const m={dashboard:['Обзор','Сводная информация по движению документов'],incoming:['Входящие документы','Принятые реестры с любым количеством сотрудников'],outgoing:['Исходящие документы','Выданные реестры, сотрудники и различные приказы'],registry:['Реестр выдачи','Автоматически сформированный реестр'],servicemen:['Военнослужащие','Персональные карточки вне реестров'],analytics:['Аналитика','Сводные показатели и полнота учёта']}[view];$('#pageTitle').textContent=m[0];$('#pageSubtitle').textContent=m[1];$('#addRecordBtn').style.display=['registry','servicemen','analytics'].includes(view)?'none':'inline-block';if(view==='servicemen')refreshServicemenList({silent:true})}
function render(){
  const blocks=[
    ['Статистика',renderStats],
    ['Входящие реестры',renderIncoming],
    ['Исходящие реестры',renderOutgoing],
    ['Реестр выдачи',renderRegistry],
    ['Военнослужащие',renderServicemen],
    ['Аналитика',renderAnalytics]
  ];
  blocks.forEach(([label,fn])=>{
    try{fn()}catch(error){console.error(`Ошибка отображения: ${label}`,error)}
  });
}

async function refreshServicemenList(options={}){
  const status=$('#servicemenLoadStatus');
  try{
    if(status){status.textContent='Обновляю список из базы…';status.className='servicemen-load-status working'}
    if(!db)await openDb();
    servicemen=await getServicemen();
    renderServicemen();
    if(typeof renderAnalytics==='function')renderAnalytics();
    if(status){
      status.textContent=servicemen.length
        ?`Загружено карточек: ${servicemen.length}`
        :'В базе пока нет карточек военнослужащих.';
      status.className=`servicemen-load-status ${servicemen.length?'success':'empty'}`;
    }
    return servicemen;
  }catch(error){
    console.error('Не удалось обновить список военнослужащих:',error);
    if(status){status.textContent='Ошибка загрузки списка: '+(error?.message||error);status.className='servicemen-load-status error'}
    if(!options.silent)alert('Не удалось загрузить список военнослужащих: '+(error?.message||error));
    return [];
  }
}

function flattenedRegistry(){
  const from=$('#registryFrom')?.value||'';
  const to=$('#registryTo')?.value||'';
  return records
    .filter(record=>record.type==='outgoing')
    .filter(record=>!from||(record.issuedDate||'')>=from)
    .filter(record=>!to||(record.issuedDate||'')<=to)
    .sort((a,b)=>(a.issuedDate||'').localeCompare(b.issuedDate||''))
    .flatMap(record=>peopleOf(record).map(person=>({
      registryNumber:record.registryNumber||'',
      fullName:person.fullName||'',
      personalNumber:person.personalNumber||'',
      orderNumber:person.orderNumber||'',
      issuedDate:record.issuedDate||'',
      handedBy:record.handedBy||'',
      receivedBy:record.receivedBy||''
    })));
}
function renderRegistry(){
  const rows=flattenedRegistry();
  const from=$('#registryFrom')?.value||'';
  const to=$('#registryTo')?.value||'';
  const period=$('#registryPeriod');
  if(period){
    if(from&&to)period.textContent=`за период с ${fmt(from)} по ${fmt(to)}`;
    else if(from)period.textContent=`с ${fmt(from)}`;
    else if(to)period.textContent=`по ${fmt(to)}`;
    else period.textContent='за весь период';
  }
  const body=$('#registryTable');
  if(body){
    body.innerHTML=rows.length?rows.map((row,index)=>`<tr>
      <td>${index+1}</td>
      <td>${esc(row.registryNumber)}</td>
      <td>${esc(row.fullName)}</td>
      <td>${esc(row.personalNumber)}</td>
      <td>${esc(row.orderNumber||'—')}</td>
      <td>${fmt(row.issuedDate)}</td>
      <td>${esc(row.handedBy||'—')}</td>
      <td>${esc(row.receivedBy||'—')}</td>
    </tr>`).join(''):'<tr><td colspan="8" class="empty-cell">Нет исходящих записей за выбранный период</td></tr>';
  }
  const signatures=$('#registrySignatures');
  if(signatures){
    const parties=[...new Map(rows.map(row=>[`${row.handedBy}|${row.receivedBy}`,row])).values()];
    signatures.innerHTML=parties.length?parties.map(row=>`<div class="registry-signature-row"><span>Передал: <strong>${esc(row.handedBy||'—')}</strong></span><span>Принял: <strong>${esc(row.receivedBy||'—')}</strong></span></div>`).join(''):'';
  }
}

function renderStats(){
  const inc=records.filter(r=>r.type==='incoming'),out=records.filter(r=>r.type==='outgoing');
  const typeOf=incomingRegistryCategory;
  const countPeople=list=>list.reduce((n,r)=>n+peopleOf(r).length,0);
  $('#totalIncoming').textContent=countPeople(inc);
  $('#incomingType98').textContent=countPeople(inc.filter(r=>typeOf(r)==='98'));
  $('#incomingCourt').textContent=countPeople(inc.filter(r=>typeOf(r)==='court'));
  $('#totalOutgoing').textContent=countPeople(out);
  $('#pendingReturn').textContent=out.length;
  $('#withScans').textContent=records.filter(r=>r.fileData).length
}
function actionButtons(r){const act=r.type==='outgoing'?`<button class="table-action act-action" onclick="printTransferAct(${r.id})" title="Сформировать акт передачи"><span>▤</span> Акт</button>`:'';return `<div class="row-actions">${act}<button class="table-action edit-action" onclick="editRecord(${r.id})" title="Редактировать"><span>✎</span> Изменить</button><button class="table-action delete-action" onclick="askDelete(${r.id})" title="Удалить реестр"><span>×</span> Удалить</button></div>`}
function scanCell(r){return r.fileData?`<button class="table-action" onclick="openScan(${r.id})">Открыть</button>`:'—'}
function summary(r,orders=false){return `<div class="people-summary">${peopleOf(r).map(p=>`<div class="person-chip"><strong>${esc(p.fullName)}</strong><small>Личный № ${esc(p.personalNumber)}${orders?`<span class="order-chip">Приказ ${esc(p.orderNumber||'—')}</span>`:''}</small></div>`).join('')}</div>`}
function match(r,q){return [r.registryNumber,r.incomingRegistryKind==='court'?'решение суда':r.incomingRegistryKind,r.handedBy,r.receivedBy,...peopleOf(r).flatMap(p=>[p.fullName,p.personalNumber,p.orderNumber])].some(x=>(x||'').toLowerCase().includes(q))}
function renderIncoming(){const q=$('#incomingSearch').value.trim().toLowerCase(),data=records.filter(r=>r.type==='incoming'&&match(r,q)).sort((a,b)=>(b.receivedDate||'').localeCompare(a.receivedDate||''));$('#incomingTable').innerHTML=data.length?data.map(r=>{const court=r.incomingRegistryKind==='court',people=peopleOf(r),hasOrders=people.some(p=>p.orderNumber);return `<tr class="registry-row" onclick="openIncomingDetails(${r.id})" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openIncomingDetails(${r.id})}"><td><div class="registry-number-cell"><span class="registry-icon">↳</span><div><strong>№ ${esc(r.registryNumber)}</strong><small>Нажмите, чтобы открыть реестр</small></div></div></td><td><span class="registry-kind ${court?'court':'type98'}">${court?'Решение суда':'98'}</span></td><td>${fmt(r.receivedDate)}</td><td><span class="people-count"><b>${people.length}</b> ${people.length===1?'человек':'чел.'}</span></td><td><div class="registry-status-line"><span class="status-dot-mini"></span><span>${court&&hasOrders?'Приказы заполнены':court?'Требует проверки приказов':'Готов к работе'}</span></div></td><td>${r.fileData?'<span class="scan-ready">Есть скан</span>':'<span class="scan-missing">Нет скана</span>'}</td><td onclick="event.stopPropagation()"><div class="compact-row-actions"><button class="table-action action-edit" onclick="editRecord(${r.id})">Изменить</button><button class="table-action action-delete" onclick="askDelete(${r.id})">Удалить</button></div></td></tr>`}).join(''):`<tr><td colspan="7" class="empty-cell"><div class="registry-empty"><strong>Входящих реестров пока нет</strong><span>Добавьте первый реестр, чтобы он появился в этом списке.</span></div></td></tr>`}
function renderOutgoing(){
  const q=$('#outgoingSearch').value.trim().toLowerCase();
  const data=records.filter(r=>r.type==='outgoing'&&match(r,q)).sort((a,b)=>(b.issuedDate||'').localeCompare(a.issuedDate||''));
  $('#outgoingTable').innerHTML=data.length?data.map(r=>{
    const people=peopleOf(r),ready=Boolean(r.handedBy&&r.receivedBy);
    return `<tr class="registry-row outgoing-registry-row" onclick="openOutgoingDetails(${r.id})" tabindex="0" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openOutgoingDetails(${r.id})}">
      <td><div class="registry-number-cell"><span class="registry-icon outgoing-icon">↗</span><div><strong>№ ${esc(r.registryNumber)}</strong><small>Нажмите, чтобы открыть реестр</small></div></div></td>
      <td>${fmt(r.issuedDate)}</td>
      <td><span class="act-number-badge">${esc(r.actNumber||r.registryNumber||'—')}</span></td>
      <td><span class="people-count"><b>${people.length}</b> ${people.length===1?'человек':'чел.'}</span></td>
      <td><div class="registry-status-line ${ready?'':'warning'}"><span class="status-dot-mini"></span><span>${ready?'Передача оформлена':'Не заполнены стороны'}</span></div></td>
      <td>${r.fileData?'<span class="scan-ready">Есть скан</span>':'<span class="scan-missing">Нет скана</span>'}</td>
      <td onclick="event.stopPropagation()"><div class="compact-row-actions"><button class="table-action act-action" onclick="printTransferAct(${r.id})">Акт</button><button class="table-action action-edit" onclick="editRecord(${r.id})">Изменить</button><button class="table-action action-delete" onclick="askDelete(${r.id})">Удалить</button></div></td>
    </tr>`
  }).join(''):`<tr><td colspan="7" class="empty-cell"><div class="registry-empty"><strong>Исходящих реестров пока нет</strong><span>Добавьте первый реестр выдачи, чтобы он появился в списке.</span></div></td></tr>`
}
function personnelLookupItems(){
  const merged=new Map();
  [...(Array.isArray(personnelBase)?personnelBase:[]),...(Array.isArray(servicemen)?servicemen:[])].forEach(item=>{
    const key=normalizePersonalNumber(item?.personalNumber||'');
    if(!key)return;
    merged.set(key,{...(merged.get(key)||{}),...item});
  });
  return [...merged.values()];
}
function refreshPersonnelLookupOptions(){
  const list=$('#personnelLookupOptions');
  if(!list)return;
  list.innerHTML=personnelLookupItems().map(item=>`<option value="${esc(item.personalNumber||'')}">${esc(item.fullName||'')} · ${esc(item.rank||'')}</option>`).join('');
}
function fillRegistryPersonByNumber(row){
  if(!row)return;
  const number=row.querySelector('.person-number');
  if(!number)return;
  const key=normalizePersonalNumber(number.value);
  const found=personnelLookupItems().find(item=>normalizePersonalNumber(item.personalNumber||'')===key);
  if(!found)return;
  const name=row.querySelector('.person-name');
  const order=row.querySelector('.person-order-input');
  if(name)name.value=found.fullName||name.value;
  if(order&&!order.value)order.value=found.exclusionOrderNumber||'';
}

function orderRequired(){return $('#recordType').value==='outgoing'||($('#recordType').value==='incoming'&&$('#incomingRegistryKind').value==='court')}
function updatePersonOrderFields(){const show=orderRequired();$$('.person-order').forEach(el=>el.classList.toggle('hidden',!show));$$('.person-order-input').forEach(el=>el.required=show);$('#peopleHint').textContent=$('#recordType').value==='outgoing'?'Можно добавить любое количество людей. Приказ указывается отдельно для каждого.':show?'Для решения суда укажите приказ отдельно для каждого человека.':'Можно добавить любое количество людей.'}
function addPerson(person={}){const showOrder=orderRequired(),row=document.createElement('div');row.className='person-row';row.innerHTML=`<label><span>ФИО *</span><input class="person-name" required value="${esc(person.fullName||'')}"></label><label><span>Личный номер *</span><input class="person-number" list="personnelLookupOptions" required value="${esc(person.personalNumber||'')}"></label><label class="person-order ${showOrder?'':'hidden'}"><span>Номер приказа *</span><input class="person-order-input" ${showOrder?'required':''} value="${esc(person.orderNumber||'')}"></label><button type="button" class="remove-person" title="Удалить">×</button>`;const number=row.querySelector('.person-number');number.addEventListener('change',()=>fillRegistryPersonByNumber(row));number.addEventListener('blur',()=>fillRegistryPersonByNumber(row));row.querySelector('.remove-person').onclick=()=>{if($$('.person-row').length>1)row.remove()};$('#peopleList').appendChild(row);refreshPersonnelLookupOptions()}
let activeIncomingDetailsId=null;
let activeOutgoingDetailsId=null;
window.openOutgoingDetails=id=>{
  const r=records.find(x=>x.id===id&&x.type==='outgoing');if(!r)return;
  activeOutgoingDetailsId=id;const people=peopleOf(r);
  $('#outgoingDetailsTitle').textContent=`Реестр № ${r.registryNumber}`;
  $('#outgoingDetailsMeta').innerHTML=`<span>Выдан ${fmt(r.issuedDate)}</span><span>Акт № ${esc(r.actNumber||r.registryNumber||'—')}</span>${r.fileName?`<span>${esc(r.fileName)}</span>`:''}`;
  $('#outgoingDetailsCount').textContent=people.length;
  $('#outgoingDetailsDate').textContent=fmt(r.issuedDate);
  $('#outgoingDetailsAct').textContent=r.actNumber||r.registryNumber||'—';
  $('#outgoingDetailsHandedBy').textContent=r.handedBy||'Не указано';
  $('#outgoingDetailsReceivedBy').textContent=r.receivedBy||'Не указано';
  $('#outgoingDetailsPeople').innerHTML=people.length?people.map((p,i)=>`<article class="registry-person-card outgoing-person-card"><div class="person-index">${i+1}</div><div class="person-main"><strong>${esc(p.fullName||'ФИО не указано')}</strong><span>Личный номер: <b>${esc(p.personalNumber||'—')}</b></span></div><div class="person-order"><span>Приказ</span><strong>${esc(p.orderNumber||'Не указан')}</strong></div></article>`).join(''):'<div class="registry-empty"><strong>Сотрудники не добавлены</strong></div>';
  $('#outgoingDetailsNotes').innerHTML=r.notes?`<span>Примечание</span><p>${esc(r.notes)}</p>`:'';
  $('#outgoingDetailsScanBtn').style.display=r.fileData?'inline-flex':'none';
  $('#outgoingDetailsDialog').showModal();
};
window.openIncomingDetails=id=>{const r=records.find(x=>x.id===id&&x.type==='incoming');if(!r)return;activeIncomingDetailsId=id;const court=r.incomingRegistryKind==='court',people=peopleOf(r);$('#incomingDetailsTitle').textContent=`Реестр № ${r.registryNumber}`;$('#incomingDetailsMeta').innerHTML=`<span>${court?'Решение суда':'Тип 98'}</span><span>Поступил ${fmt(r.receivedDate)}</span>${r.fileName?`<span>${esc(r.fileName)}</span>`:''}`;$('#incomingDetailsCount').textContent=people.length;$('#incomingDetailsKind').textContent=court?'Решение суда':'98';$('#incomingDetailsDate').textContent=fmt(r.receivedDate);$('#incomingDetailsPeople').innerHTML=people.length?people.map((p,i)=>`<article class="registry-person-card"><div class="person-index">${i+1}</div><div class="person-main"><strong>${esc(p.fullName||'ФИО не указано')}</strong><span>Личный номер: <b>${esc(p.personalNumber||'—')}</b></span></div>${court?`<div class="person-order"><span>Приказ</span><strong>${esc(p.orderNumber||'Не указан')}</strong></div>`:''}</article>`).join(''):'<div class="registry-empty"><strong>Сотрудники не добавлены</strong></div>';$('#incomingDetailsNotes').innerHTML=r.notes?`<span>Примечание</span><p>${esc(r.notes)}</p>`:'';$('#incomingDetailsScanBtn').style.display=r.fileData?'inline-flex':'none';$('#incomingDetailsDialog').showModal()};
function openForm(type,record=null){
  try{
    const dialog=$('#recordDialog');
    const form=$('#recordForm');
    if(!dialog||!form)throw new Error('Форма реестра не найдена.');
    form.reset();
    $('#peopleList').innerHTML='';
    $('#recordId').value=record?.id||'';
    $('#recordType').value=type;
    $('#dialogTitle').textContent=record?'Редактирование реестра':type==='incoming'?'Новый принятый реестр':'Новый отданный реестр';
    $$('.incoming-only').forEach(e=>e.style.display=type==='incoming'?'block':'none');
    $$('.outgoing-only').forEach(e=>e.style.display=type==='outgoing'?'block':'none');
    $('#receivedDate').required=type==='incoming';
    $('#issuedDate').required=type==='outgoing';
    $('#handedBy').required=type==='outgoing';
    $('#receivedBy').required=type==='outgoing';
    $('#existingFile').textContent=record?.fileName?`Прикреплён файл: ${record.fileName}`:'';
    if(record){
      ['registryNumber','receivedDate','issuedDate','actNumber','handedBy','receivedBy','notes'].forEach(k=>{const el=$('#'+k);if(el)el.value=record[k]||''});
      $('#incomingRegistryKind').value=record.incomingRegistryKind||'98';
      peopleOf(record).forEach(addPerson);
    }else{
      $('#incomingRegistryKind').value='98';
      type==='incoming'?$('#receivedDate').value=today():$('#issuedDate').value=today();
      addPerson();
    }
    updatePersonOrderFields();
    if(typeof dialog.showModal==='function')dialog.showModal();
    else dialog.setAttribute('open','');
  }catch(error){
    console.error('Ошибка открытия формы:',error);
    alert('Не удалось открыть форму добавления: '+(error?.message||error));
  }
}
function fileToData(file){return new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=reject;r.readAsDataURL(file)})}
async function submitForm(e){
  e.preventDefault();

  try{
    if(!db)await openDb();

    const form=e.currentTarget||$('#recordForm');
    if(form&&!form.checkValidity()){
      form.reportValidity();
      return;
    }

    const type=$('#recordType').value;
    const id=Number($('#recordId').value)||null;
    const old=id?records.find(r=>r.id===id):null;
    const file=$('#scanFile')?.files?.[0]||null;

    const people=$$('.person-row').map(row=>({
      fullName:row.querySelector('.person-name')?.value.trim()||'',
      personalNumber:row.querySelector('.person-number')?.value.trim()||'',
      orderNumber:row.querySelector('.person-order-input')?.value.trim()||''
    })).filter(person=>person.fullName||person.personalNumber);

    if(!people.length){
      alert('Добавьте хотя бы одного человека.');
      return;
    }

    const record={
      ...(old||{}),
      type,
      registryNumber:$('#registryNumber').value.trim(),
      receivedDate:type==='incoming'?$('#receivedDate').value:'',
      incomingRegistryKind:type==='incoming'?$('#incomingRegistryKind').value:'',
      issuedDate:type==='outgoing'?$('#issuedDate').value:'',
      actNumber:type==='outgoing'?($('#actNumber')?.value.trim()||''):'',
      handedBy:type==='outgoing'?$('#handedBy').value.trim():'',
      receivedBy:type==='outgoing'?$('#receivedBy').value.trim():'',
      people,
      notes:$('#notes').value.trim(),
      createdAt:old?.createdAt||new Date().toISOString(),
      updatedAt:new Date().toISOString()
    };

    delete record.fullName;
    delete record.personalNumber;
    delete record.orderNumber;
    delete record.id;

    if(file){
      record.fileName=file.name;
      record.fileType=file.type;
      record.fileData=await fileToData(file);
    }else if(old?.fileData){
      record.fileName=old.fileName;
      record.fileType=old.fileType;
      record.fileData=old.fileData;
    }

    if(id)record.id=id;

    const savedId=await saveRecord(record);
    record.id=id||savedId;

    await syncRegistryPeopleToServicemen(record);

    records=await getAll();
    servicemen=await getServicemen();

    $('#recordDialog')?.close();
    render();
  }catch(error){
    console.error('Ошибка добавления записи:',error);
    alert('Не удалось добавить запись: '+(error?.message||error));
  }
}

function pdfSafeFileName(value){
  return String(value||'document')
    .replace(/[\\/:*?"<>|]+/g,'_')
    .replace(/\s+/g,'_')
    .slice(0,100);
}
function canvasPage(width,height){
  const canvas=document.createElement('canvas');
  canvas.width=width;canvas.height=height;
  const ctx=canvas.getContext('2d');
  ctx.fillStyle='#fff';ctx.fillRect(0,0,width,height);
  ctx.fillStyle='#000';ctx.textBaseline='top';
  return {canvas,ctx};
}
function wrapCanvasText(ctx,text,maxWidth){
  const words=String(text??'').split(/\s+/).filter(Boolean);
  if(!words.length)return [''];
  const lines=[];let line='';
  for(const word of words){
    const test=line?line+' '+word:word;
    if(ctx.measureText(test).width<=maxWidth||!line)line=test;
    else{lines.push(line);line=word}
  }
  if(line)lines.push(line);
  return lines;
}
function drawPdfText(ctx,text,x,y,options={}){
  const size=options.size||24;
  ctx.font=`${options.bold?'700':'400'} ${size}px Arial, sans-serif`;
  ctx.fillStyle=options.color||'#000';
  ctx.textAlign=options.align||'left';
  const maxWidth=options.maxWidth||0;
  const lines=maxWidth?wrapCanvasText(ctx,text,maxWidth):[String(text??'')];
  const lineHeight=options.lineHeight||Math.round(size*1.25);
  lines.forEach((line,index)=>ctx.fillText(line,x,y+index*lineHeight));
  return lines.length*lineHeight;
}
function drawPdfCell(ctx,text,x,y,w,h,options={}){
  ctx.strokeStyle='#000';ctx.lineWidth=1;ctx.strokeRect(x,y,w,h);
  const pad=options.pad||8;
  const size=options.size||18;
  ctx.font=`${options.bold?'700':'400'} ${size}px Arial, sans-serif`;
  const lines=wrapCanvasText(ctx,text,w-pad*2);
  const lh=Math.round(size*1.18);
  const total=lines.length*lh;
  let yy=y+Math.max(pad,(h-total)/2);
  ctx.textAlign=options.align||'left';
  const tx=options.align==='center'?x+w/2:x+pad;
  for(const line of lines){ctx.fillText(line,tx,yy);yy+=lh}
}
function dataUrlToBytes(dataUrl){
  const binary=atob(dataUrl.split(',')[1]);
  const bytes=new Uint8Array(binary.length);
  for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
  return bytes;
}
function concatPdfParts(parts){
  const encoder=new TextEncoder();
  const normalized=parts.map(p=>typeof p==='string'?encoder.encode(p):p);
  const total=normalized.reduce((n,p)=>n+p.length,0);
  const out=new Uint8Array(total);let offset=0;
  normalized.forEach(p=>{out.set(p,offset);offset+=p.length});
  return out;
}
function buildPdfFromCanvases(canvases,pageWidthPt,pageHeightPt){
  const pageCount=canvases.length;
  const objectCount=2+pageCount*3;
  const objects=new Array(objectCount+1);
  objects[1]='<< /Type /Catalog /Pages 2 0 R >>';
  const pageRefs=[];
  canvases.forEach((canvas,index)=>{
    const pageObj=3+index*3,imageObj=pageObj+1,contentObj=pageObj+2;
    pageRefs.push(`${pageObj} 0 R`);
    const jpeg=dataUrlToBytes(canvas.toDataURL('image/jpeg',0.94));
    objects[imageObj]=concatPdfParts([
      `<< /Type /XObject /Subtype /Image /Width ${canvas.width} /Height ${canvas.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
      jpeg,'\nendstream'
    ]);
    const stream=`q\n${pageWidthPt} 0 0 ${pageHeightPt} 0 0 cm\n/Im0 Do\nQ`;
    objects[contentObj]=`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
    objects[pageObj]=`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidthPt} ${pageHeightPt}] /Resources << /XObject << /Im0 ${imageObj} 0 R >> >> /Contents ${contentObj} 0 R >>`;
  });
  objects[2]=`<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageCount} >>`;
  const header='%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
  const chunks=[header];const offsets=new Array(objectCount+1).fill(0);
  let length=new TextEncoder().encode(header).length;
  for(let i=1;i<=objectCount;i++){
    offsets[i]=length;
    const prefix=`${i} 0 obj\n`,suffix='\nendobj\n';
    chunks.push(prefix,objects[i],suffix);
    length+=concatPdfParts([prefix,objects[i],suffix]).length;
  }
  const xrefOffset=length;
  let xref=`xref\n0 ${objectCount+1}\n0000000000 65535 f \n`;
  for(let i=1;i<=objectCount;i++)xref+=String(offsets[i]).padStart(10,'0')+' 00000 n \n';
  const trailer=`trailer\n<< /Size ${objectCount+1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  chunks.push(xref,trailer);
  return new Blob([concatPdfParts(chunks)],{type:'application/pdf'});
}
function downloadPdfBlob(blob,fileName){
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');a.href=url;a.download=fileName;
  document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1500);
}
function registryPdfCanvases(){
  const rows=flattenedRegistry();
  const period=$('#registryPeriod')?.textContent||'за весь период';
  const W=1684,H=1190,margin=55;
  const widths=[55,120,310,180,180,145,280,280];
  const headerH=58,rowH=72;
  const pages=[];let index=0;
  while(index<Math.max(rows.length,1)){
    const {canvas,ctx}=canvasPage(W,H);let y=42;
    drawPdfText(ctx,'РЕЕСТР ОТДАННЫХ ДОКУМЕНТОВ',W/2,y,{size:32,bold:true,align:'center'});y+=48;
    drawPdfText(ctx,period,W/2,y,{size:22,align:'center'});y+=48;
    const headers=['№','№ реестра','ФИО','Личный №','№ приказа','Дата выдачи','Кто отдал','Кто принял'];
    let x=margin;
    headers.forEach((h,i)=>{drawPdfCell(ctx,h,x,y,widths[i],headerH,{size:17,bold:true,align:'center'});x+=widths[i]});
    y+=headerH;
    if(!rows.length){
      drawPdfCell(ctx,'Нет данных',margin,y,widths.reduce((a,b)=>a+b,0),rowH,{size:22,align:'center'});index=1;
    }else{
      while(index<rows.length&&y+rowH< H-80){
        const r=rows[index];
        const vals=[index+1,r.registryNumber,r.fullName,r.personalNumber,r.orderNumber||'—',fmt(r.issuedDate),r.handedBy||'—',r.receivedBy||'—'];
        x=margin;
        vals.forEach((v,i)=>{drawPdfCell(ctx,String(v),x,y,widths[i],rowH,{size:i===2?16:15,align:i===0?'center':'left'});x+=widths[i]});
        y+=rowH;index++;
      }
    }
    drawPdfText(ctx,`Страница ${pages.length+1}`,W-margin,H-40,{size:15,align:'right'});
    pages.push(canvas);
  }
  return pages;
}
function saveAndPrintRegistry(){
  try{
    const pages=registryPdfCanvases();
    const blob=buildPdfFromCanvases(pages,842,595);
    downloadPdfBlob(blob,'reestr_otdannyh_dokumentov.pdf');
  }catch(error){console.error(error);alert('Не удалось сформировать PDF: '+(error?.message||error))}
}
function actPdfCanvases(record){
  const people=peopleOf(record);
  const W=1190,H=1684;
  const count=Math.max(people.length,1);
  const actNo=(record.actNumber||record.registryNumber||'').trim();

  // Один холст = один лист A4. Плотность макета зависит от количества строк.
  let margin=72;
  let headerSize=22;
  let unitSize=24;
  let titleSize=30;
  let bodySize=20;
  let tableSize=15;
  let nameSize=16;
  let rowHeight=64;
  let headerHeight=54;
  let lineHeight=27;
  let compactLevel=0;

  if(count>8){
    margin=62;headerSize=20;unitSize=22;titleSize=27;bodySize=18;
    tableSize=14;nameSize=15;rowHeight=56;headerHeight=50;lineHeight=24;compactLevel=1;
  }
  if(count>12){
    margin=54;headerSize=18;unitSize=20;titleSize=25;bodySize=16;
    tableSize=12;nameSize=13;rowHeight=47;headerHeight=44;lineHeight=21;compactLevel=2;
  }
  if(count>18){
    margin=44;headerSize=16;unitSize=18;titleSize=22;bodySize=14;
    tableSize=10;nameSize=11;rowHeight=39;headerHeight=38;lineHeight=18;compactLevel=3;
  }
  if(count>26){
    margin=34;headerSize=14;unitSize=16;titleSize=19;bodySize=12;
    tableSize=8;nameSize=9;rowHeight=31;headerHeight=32;lineHeight=15;compactLevel=4;
  }

  const {canvas,ctx}=canvasPage(W,H);
  let y=compactLevel>=3?34:48;

  drawPdfText(ctx,'МИНИСТЕРСТВО ОБОРОНЫ РОССИЙСКОЙ ФЕДЕРАЦИИ',W/2,y,{
    size:headerSize,bold:true,align:'center'
  });
  y+=compactLevel>=3?27:36;

  drawPdfText(ctx,'ВОЙСКОВАЯ ЧАСТЬ 61899',W/2,y,{
    size:unitSize,bold:true,align:'center'
  });
  y+=compactLevel>=3?22:28;

  ctx.beginPath();
  ctx.moveTo(margin,y);
  ctx.lineTo(W-margin,y);
  ctx.stroke();
  y+=compactLevel>=3?31:44;

  drawPdfText(ctx,`АКТ № ${actNo||'______'}`,W/2,y,{
    size:titleSize,bold:true,align:'center'
  });
  y+=compactLevel>=3?29:39;

  drawPdfText(ctx,'приёма-передачи документов (реестра)',W/2,y,{
    size:bodySize,align:'center'
  });
  y+=compactLevel>=3?25:38;

  drawPdfText(ctx,fmt(record.issuedDate||today()),W/2,y,{
    size:bodySize,align:'center'
  });
  y+=compactLevel>=3?27:39;

  const intro=`Настоящий акт составлен о том, что ${record.handedBy||'________________'} передал(а), а ${record.receivedBy||'________________'} принял(а) документы по реестру № ${record.registryNumber||'—'} от ${fmt(record.issuedDate)}.`;
  y+=drawPdfText(ctx,intro,margin,y,{
    size:bodySize,maxWidth:W-margin*2,lineHeight
  })+(compactLevel>=3?8:15);

  const totalWidth=W-margin*2;
  const proportions=[0.05,0.12,0.31,0.18,0.17,0.09,0.08];
  const widths=proportions.map(p=>totalWidth*p);
  const headers=['№','№ реестра','ФИО','Личный №','№ приказа','Кол-во','Примечание'];

  let x=margin;
  headers.forEach((h,i)=>{
    drawPdfCell(ctx,h,x,y,widths[i],headerHeight,{
      size:tableSize,bold:true,align:'center'
    });
    x+=widths[i];
  });
  y+=headerHeight;

  if(!people.length){
    drawPdfCell(ctx,'Сведения отсутствуют',margin,y,totalWidth,rowHeight,{
      size:bodySize,align:'center'
    });
    y+=rowHeight;
  }else{
    people.forEach((p,index)=>{
      const vals=[
        index+1,
        record.registryNumber,
        p.fullName,
        p.personalNumber,
        p.orderNumber||'—',
        '1',
        ''
      ];
      x=margin;
      vals.forEach((v,i)=>{
        drawPdfCell(ctx,String(v??''),x,y,widths[i],rowHeight,{
          size:i===2?nameSize:tableSize,
          align:i===0||i===5?'center':'left'
        });
        x+=widths[i];
      });
      y+=rowHeight;
    });
  }

  y+=compactLevel>=3?10:20;
  drawPdfText(ctx,`Итого передано: ${people.length} документов.`,margin,y,{
    size:bodySize,bold:true
  });
  y+=compactLevel>=3?25:39;

  const closing='Документы переданы в полном объёме. Стороны взаимных претензий по составу и состоянию переданных документов не имеют.';
  y+=drawPdfText(ctx,closing,margin,y,{
    size:bodySize,maxWidth:W-margin*2,lineHeight
  })+(compactLevel>=3?12:24);

  // Подписи прижимаются к нижней части листа, но не создают вторую страницу.
  const signatureTop=Math.min(Math.max(y,H-210),H-170);
  y=signatureTop;

  const leftX=margin;
  const rightX=W/2+20;
  const signWidth=W/2-margin-45;

  drawPdfText(ctx,'Передал:',leftX,y,{size:bodySize,bold:true});
  drawPdfText(ctx,'Принял:',rightX,y,{size:bodySize,bold:true});

  const signatureNameSize=Math.max(bodySize-2,8);
  const nameBaseline=y+(compactLevel>=3?24:31);
  const lineY=nameBaseline+(compactLevel>=3?9:12);

  drawPdfText(ctx,record.handedBy||'',leftX+signWidth/2,nameBaseline,{
    size:signatureNameSize,align:'center',
    maxWidth:signWidth-12
  });
  drawPdfText(ctx,record.receivedBy||'',rightX+signWidth/2,nameBaseline,{
    size:signatureNameSize,align:'center',
    maxWidth:signWidth-12
  });

  ctx.beginPath();
  ctx.moveTo(leftX,lineY);
  ctx.lineTo(leftX+signWidth,lineY);
  ctx.moveTo(rightX,lineY);
  ctx.lineTo(rightX+signWidth,lineY);
  ctx.stroke();

  const captionY=lineY+(compactLevel>=3?13:17);
  drawPdfText(ctx,'подпись, инициалы, фамилия',leftX+signWidth/2,captionY,{
    size:Math.max(bodySize-5,6),align:'center'
  });
  drawPdfText(ctx,'подпись, инициалы, фамилия',rightX+signWidth/2,captionY,{
    size:Math.max(bodySize-5,6),align:'center'
  });

  // Нижняя служебная надпись отсутствует.
  return [canvas];
}

window.printTransferAct=id=>{
  try{
    const record=records.find(x=>x.id===id&&x.type==='outgoing');if(!record)return;
    const pages=actPdfCanvases(record);
    const blob=buildPdfFromCanvases(pages,595,842);
    const actNo=record.actNumber||record.registryNumber||'bez_nomera';
    downloadPdfBlob(blob,`akt_${pdfSafeFileName(actNo)}.pdf`);
  }catch(error){console.error(error);alert('Не удалось сформировать PDF акта: '+(error?.message||error))}
};


const deathDocLabels={death_certificate:'Свидетельство о смерти',medical_certificate:'Медицинское свидетельство о смерти',court_decision:'Решение суда',form_1421:'Справка по форме 1421','':'Не указано'};
const paymentStatusLabels={paid:'Выплачено',not_paid:'Не выплачено',pending:'В работе',not_applicable:'Не положено','':'Не указано'};
function normalizePaymentStatus(value){
  const raw=String(value||'').trim().toLowerCase();
  const map={
    'выплачено':'paid','paid':'paid','да':'paid',
    'не выплачено':'not_paid','не выплачена':'not_paid','not_paid':'not_paid','нет':'not_paid',
    'в работе':'pending','на рассмотрении':'pending','ожидается':'pending','pending':'pending',
    'не положено':'not_applicable','не применяется':'not_applicable','not_applicable':'not_applicable'
  };
  return map[raw]||'';
}
function parseYesNo(value){
  const raw=String(value??'').trim().toLowerCase();
  if(['да','yes','1','true','сирота'].includes(raw))return true;
  if(['нет','no','0','false'].includes(raw))return false;
  return null;
}

function recipientsOf(item,type){
  const field=type==='last'?'lastAllowanceRecipients':'fiveMillionRecipients';
  const legacyField=type==='last'?'lastAllowanceRecipient':'fiveMillionRecipient';
  if(Array.isArray(item?.[field]))return item[field];
  const legacy=String(item?.[legacyField]||'').trim();
  return legacy?[{fullName:legacy,relation:'',notes:''}]:[];
}
function recipientKey(item){
  return `${String(item?.fullName||'').trim().toLowerCase()}|${String(item?.relation||'').trim().toLowerCase()}`;
}
function recipientsText(item,type){
  return recipientsOf(item,type).map(r=>[r.fullName,r.relation].filter(Boolean).join(' — ')).join('; ');
}
function addRecipientRow(type,recipient={}){
  const container=$(type==='last'?'#lastAllowanceRecipientsList':'#fiveMillionRecipientsList');
  if(!container)return;
  const row=document.createElement('div');
  row.className='recipient-row';
  row.innerHTML=`<label class="recipient-name-field"><span>ФИО получателя</span><input class="recipient-name" value="${esc(recipient.fullName||'')}" /></label>
    <label><span>Степень родства</span><select class="recipient-relation"><option value="">Не указано</option><option>Супруг(а)</option><option>Мать</option><option>Отец</option><option>Сын</option><option>Дочь</option><option>Брат</option><option>Сестра</option><option>Опекун</option><option>Иное</option></select></label>
    <label><span>Примечание</span><input class="recipient-notes" value="${esc(recipient.notes||'')}" /></label>
    <button type="button" class="remove-recipient" title="Удалить получателя">×</button>`;
  const relation=row.querySelector('.recipient-relation');
  if(recipient.relation&&!Array.from(relation.options).some(o=>o.value===recipient.relation))relation.add(new Option(recipient.relation,recipient.relation));
  relation.value=recipient.relation||'';
  row.querySelector('.remove-recipient').addEventListener('click',()=>row.remove());
  container.appendChild(row);
}
function renderRecipientRows(type,list=[]){
  const container=$(type==='last'?'#lastAllowanceRecipientsList':'#fiveMillionRecipientsList');
  if(!container)return;
  container.innerHTML='';
  if(list.length)list.forEach(item=>addRecipientRow(type,item));
  else addRecipientRow(type);
}
function collectRecipients(type){
  const container=$(type==='last'?'#lastAllowanceRecipientsList':'#fiveMillionRecipientsList');
  if(!container)return [];
  return [...container.querySelectorAll('.recipient-row')].map(row=>({
    fullName:row.querySelector('.recipient-name')?.value.trim()||'',
    relation:row.querySelector('.recipient-relation')?.value.trim()||'',
    notes:row.querySelector('.recipient-notes')?.value.trim()||''
  })).filter(item=>item.fullName);
}
function activateServicemanTab(name='main'){
  $$('.serviceman-tab').forEach(button=>button.classList.toggle('active',button.dataset.smTab===name));
  $$('.serviceman-tab-panel').forEach(panel=>panel.classList.toggle('active',panel.dataset.smPanel===name));
}
function isForm1421Basis(value){
  const raw=String(value||'').trim().toLowerCase().replace(/ё/g,'е');
  return raw.includes('1421')||raw.includes('форма 1421')||raw.includes('форме 1421');
}
function updateBasisFieldLabels(){
  const basis=$('#smExclusionBasis')?.value||'';
  const form1421=isForm1421Basis(basis);
  const numberLabel=$('#smBasisNumberLabel');
  const dateLabel=$('#smBasisDateLabel');
  const hint=$('#smBasisFieldHint');
  const numberInput=$('#smExclusionBasisNumber');
  if(numberLabel)numberLabel.textContent=form1421?'Номер справки по форме 1421':'Номер документа-основания';
  if(dateLabel)dateLabel.textContent=form1421?'Дата справки по форме 1421':'Дата документа-основания';
  if(hint)hint.textContent=form1421
    ?'Для справки по форме 1421 обязательно укажите номер и дату справки.'
    :'Укажите серию, номер и дату выбранного документа.';
  if(numberInput)numberInput.placeholder=form1421?'Например: 1421-000789':'';
}
function basisToDeathType(value){
  const raw=String(value||'').trim().toLowerCase();
  if(isForm1421Basis(raw))return 'form_1421';
  if(raw.includes('медицин'))return 'medical_certificate';
  if(raw.includes('решение')||raw.includes('суд'))return 'court_decision';
  if(raw.includes('свидетель'))return 'death_certificate';
  return '';
}

function relativesOf(item){return Array.isArray(item?.relatives)?item.relatives:[]}
function relativeKey(relative){return `${String(relative?.relation||'').trim().toLowerCase()}|${String(relative?.fullName||'').trim().toLowerCase()}`}
function paymentBadge(status,label){
  const key=normalizePaymentStatus(status);
  return `<span class="payment-status-badge ${key||'unspecified'}"><small>${esc(label)}</small><strong>${esc(paymentStatusLabels[key]||'Не указано')}</strong></span>`;
}
function relativesText(item){return relativesOf(item).map(r=>[r.relation,r.fullName,r.phone].filter(Boolean).join(': ')).join('; ')}
function addRelativeRow(relative={}){
  const container=$('#relativesList');if(!container)return;
  const row=document.createElement('div');row.className='relative-row';
  row.innerHTML=`<label><span>Степень родства</span><select class="relative-relation"><option value="">Не указано</option><option>Супруг(а)</option><option>Мать</option><option>Отец</option><option>Сын</option><option>Дочь</option><option>Брат</option><option>Сестра</option><option>Опекун</option><option>Иное</option></select></label><label class="relative-name-field"><span>ФИО родственника</span><input class="relative-name" value="${esc(relative.fullName||'')}" /></label><label><span>Телефон</span><input class="relative-phone" value="${esc(relative.phone||'')}" /></label><label><span>Адрес</span><input class="relative-address" value="${esc(relative.address||'')}" /></label><label class="relative-notes-field"><span>Примечание</span><input class="relative-notes" value="${esc(relative.notes||'')}" /></label><button type="button" class="remove-relative" title="Удалить родственника">×</button>`;
  const relation=row.querySelector('.relative-relation');
  if(relative.relation&&!Array.from(relation.options).some(o=>o.value===relative.relation))relation.add(new Option(relative.relation,relative.relation));
  relation.value=relative.relation||'';
  row.querySelector('.remove-relative').addEventListener('click',()=>row.remove());
  container.appendChild(row);
}
function renderRelativeRows(list=[]){
  const container=$('#relativesList');if(!container)return;container.innerHTML='';
  if(list.length)list.forEach(addRelativeRow);else addRelativeRow();
}
function collectRelatives(){
  return $$('.relative-row').map(row=>({
    relation:row.querySelector('.relative-relation')?.value.trim()||'',
    fullName:row.querySelector('.relative-name')?.value.trim()||'',
    phone:row.querySelector('.relative-phone')?.value.trim()||'',
    address:row.querySelector('.relative-address')?.value.trim()||'',
    notes:row.querySelector('.relative-notes')?.value.trim()||''
  })).filter(r=>r.fullName||r.phone||r.address);
}



// Локальная справочная база для автозаполнения карточек военнослужащих.
let personnelBase=[];
const PERSONNEL_BASE_KEY='personnelReferenceBaseV1';
function normalizePersonalNumber(v){return String(v??'').trim().toUpperCase().replace(/\s+/g,'')}
function setLookupStatus(text,type=''){
  const el=$('#personnelLookupStatus');if(!el)return;
  el.textContent=text;el.className=type?`lookup-${type}`:'';
}
function loadPersonnelBase(){
  try{personnelBase=JSON.parse(localStorage.getItem(PERSONNEL_BASE_KEY)||'[]');if(!Array.isArray(personnelBase))personnelBase=[]}catch{personnelBase=[]}
}
function savePersonnelBase(){localStorage.setItem(PERSONNEL_BASE_KEY,JSON.stringify(personnelBase))}
function excelDateToIso(v){
  if(v===null||v===undefined||v==='')return '';
  if(v instanceof Date&&!isNaN(v))return v.toISOString().slice(0,10);
  if(typeof v==='number'&&window.XLSX?.SSF){const d=XLSX.SSF.parse_date_code(v);if(d)return `${d.y}-${String(d.m).padStart(2,'0')}-${String(d.d).padStart(2,'0')}`}
  const str=String(v).trim();
  const ru=str.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/);if(ru)return `${ru[3]}-${ru[2].padStart(2,'0')}-${ru[1].padStart(2,'0')}`;
  const iso=str.match(/^(\d{4})-(\d{2})-(\d{2})/);if(iso)return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const d=new Date(str);return isNaN(d)?'':d.toISOString().slice(0,10)
}
function rowValue(row,names){
  const entries=Object.entries(row||{});for(const name of names){const found=entries.find(([k])=>String(k).trim().toLowerCase()===name.toLowerCase());if(found)return found[1]}
  return ''
}

function normalizeSheetName(value){
  return String(value||'').trim().toLowerCase().replace(/ё/g,'е').replace(/\s+/g,' ');
}
function findWorkbookSheet(workbook,names){
  const normalized=names.map(normalizeSheetName);
  const found=workbook.SheetNames.find(name=>normalized.includes(normalizeSheetName(name)));
  return found?workbook.Sheets[found]:null;
}
function downloadUnifiedMassTemplate(){
  return saveBundledTemplate('edinyi_shablon_massovoi_zagruzki.xlsx','edinyi_shablon_massovoi_zagruzki.xlsx');
}
async function importUnifiedMassWorkbook(file){
  if(!file)return;
  setAppBusy(true,'Единая массовая загрузка','Чтение Excel-файла…',5);
  try{
    if(!db)await openDb();
    await nextUiFrame();
    const data=await file.arrayBuffer();
    updateAppBusy('Разбор листов Excel…',15);
    const workbook=XLSX.read(data,{type:'array',cellDates:true});

    const mainSheet=findWorkbookSheet(workbook,['Военнослужащие','Карточки','Основная база']);
    const relativesSheet=findWorkbookSheet(workbook,['Родственники']);
    const recipientsSheet=findWorkbookSheet(workbook,['Получатели выплат','Получатели']);

    if(!mainSheet&&!relativesSheet&&!recipientsSheet){
      throw new Error('Не найдены листы «Военнослужащие», «Родственники» или «Получатели выплат».');
    }

    const mainRows=mainSheet?XLSX.utils.sheet_to_json(mainSheet,{defval:'',raw:true}):[];
    const relativeRows=relativesSheet?XLSX.utils.sheet_to_json(relativesSheet,{defval:'',raw:true}):[];
    const recipientRows=recipientsSheet?XLSX.utils.sheet_to_json(recipientsSheet,{defval:'',raw:true}):[];

    const relativeGroups=new Map();
    relativeRows.forEach(row=>{
      const personalNumber=String(rowValue(row,['Личный номер','Личный №','personalNumber'])).trim();
      const key=normalizePersonalNumber(personalNumber);
      const relative={
        relation:String(rowValue(row,['Степень родства','Родство','relation'])).trim(),
        fullName:String(rowValue(row,['ФИО родственника','ФИО','relativeFullName'])).trim(),
        phone:String(rowValue(row,['Телефон','phone'])).trim(),
        address:String(rowValue(row,['Адрес','address'])).trim(),
        notes:String(rowValue(row,['Примечание','notes'])).trim()
      };
      if(!key||!(relative.fullName||relative.phone||relative.address))return;
      if(!relativeGroups.has(key))relativeGroups.set(key,[]);
      relativeGroups.get(key).push(relative);
    });

    const recipientGroups=new Map();
    recipientRows.forEach(row=>{
      const personalNumber=String(rowValue(row,['Личный номер','Личный №','personalNumber'])).trim();
      const key=normalizePersonalNumber(personalNumber);
      if(!key)return;
      const typeRaw=String(rowValue(row,['Вид выплаты','Тип выплаты','paymentType'])).trim().toLowerCase();
      const type=typeRaw.includes('5')?'five':'last';
      const entry={
        status:normalizePaymentStatus(rowValue(row,['Статус выплаты','Статус','paymentStatus'])),
        recipient:{
          fullName:String(rowValue(row,['ФИО получателя','Получатель','recipientFullName'])).trim(),
          relation:String(rowValue(row,['Степень родства','Родство','recipientRelation'])).trim(),
          notes:String(rowValue(row,['Примечание','recipientNotes'])).trim()
        }
      };
      if(!recipientGroups.has(key))recipientGroups.set(key,{last:[],five:[],lastStatus:'',fiveStatus:''});
      const group=recipientGroups.get(key);
      if(entry.recipient.fullName)group[type].push(entry.recipient);
      if(entry.status)group[type==='last'?'lastStatus':'fiveStatus']=entry.status;
    });

    updateAppBusy('Подготовка карточек…',30);
    const current=await getServicemen();
    const currentMap=new Map(current.map(item=>[servicemanIdentity(item),item]));
    const touched=new Set();
    const referenceMap=new Map((personnelBase||[]).map(item=>[normalizePersonalNumber(item.personalNumber),item]));

    mainRows.forEach((row,index)=>{
      const personalNumber=String(rowValue(row,['Личный номер','Личный №','personalNumber'])).trim();
      const key=normalizePersonalNumber(personalNumber);
      if(!key)return;
      const fullName=String(rowValue(row,['ФИО','Ф.И.О.','fullName'])).trim();
      const existing=currentMap.get(key);
      if(!existing&&!fullName)return;

      const basisValue=String(rowValue(row,['Вид документа-основания','Документ-основание','Основание','exclusionBasis'])).trim();
      const genericBasisNumber=String(rowValue(row,['Номер справки по форме 1421','Номер справки 1421','Номер документа-основания','Номер документа','exclusionBasisNumber'])).trim();
      const form1421Number=String(rowValue(row,['Номер справки по форме 1421','Номер справки 1421','Справка 1421 №','form1421Number'])).trim();
      const genericBasisDate=excelDateToIso(rowValue(row,['Дата документа-основания','Дата документа','deathDocumentDate']));
      const form1421Date=excelDateToIso(rowValue(row,['Дата справки по форме 1421','Дата справки 1421','form1421Date']));
      const form1421=isForm1421Basis(basisValue);

      const incoming={
        personalNumber,
        rank:String(rowValue(row,['Воинское звание','Звание','rank'])).trim(),
        fullName,
        birthDate:excelDateToIso(rowValue(row,['Дата рождения','birthDate'])),
        isOrphan:parseYesNo(rowValue(row,['Сирота','Статус сироты','isOrphan'])),
        deathDate:excelDateToIso(rowValue(row,['Дата смерти','deathDate'])),
        burialPlace:String(rowValue(row,['Место захоронения','burialPlace'])).trim(),
        exclusionBasis:basisValue,
        exclusionBasisSeries:String(rowValue(row,['Серия документа-основания','Серия документа','exclusionBasisSeries'])).trim(),
        exclusionBasisNumber:form1421?(form1421Number||genericBasisNumber):genericBasisNumber,
        deathDocumentDate:form1421?(form1421Date||genericBasisDate):genericBasisDate,
        exclusionOrderNumber:String(rowValue(row,['Номер приказа об исключении','Номер приказа','exclusionOrderNumber'])).trim(),
        exclusionOrderDate:excelDateToIso(rowValue(row,['Дата приказа об исключении','Дата приказа','exclusionOrderDate'])),
        lastAllowanceStatus:normalizePaymentStatus(rowValue(row,['Статус последнего денежного довольствия','Статус последнего ДД','lastAllowanceStatus'])),
        lastAllowanceNonPaymentReason:String(rowValue(row,['Почему не выплачено последнее денежное довольствие','Причина невыплаты ДД','lastAllowanceNonPaymentReason'])).trim(),
        fiveMillionStatus:normalizePaymentStatus(rowValue(row,['Статус выплаты 5 миллионов','Статус 5 миллионов','fiveMillionStatus'])),
        fiveMillionNonPaymentReason:String(rowValue(row,['Почему не выплачено 5 миллионов','Причина невыплаты 5 миллионов','fiveMillionNonPaymentReason'])).trim(),
        notes:String(rowValue(row,['Примечание','notes'])).trim(),
        source:'imported',
        updatedAt:new Date().toISOString()
      };
      if(incoming.isOrphan===null)delete incoming.isOrphan;
      incoming.deathDocumentType=basisToDeathType(incoming.exclusionBasis);
      incoming.deathDocumentNumber=incoming.exclusionBasisNumber;

      const base=existing||{
        personalNumber,rank:'',fullName:'',birthDate:'',isOrphan:false,deathDate:'',
        burialPlace:'',exclusionBasis:'',exclusionBasisSeries:'',exclusionBasisNumber:'',
        deathDocumentType:'',deathDocumentNumber:'',deathDocumentDate:'',
        exclusionOrderNumber:'',exclusionOrderDate:'',relatives:[],
        lastAllowanceRecipients:[],fiveMillionRecipients:[],notes:'',
        source:'imported',createdAt:new Date().toISOString()
      };
      const merged=nonEmptyMerge(base,incoming);
      currentMap.set(key,merged);
      touched.add(key);
      referenceMap.set(key,{
        personalNumber:merged.personalNumber,rank:merged.rank,fullName:merged.fullName,
        birthDate:merged.birthDate,exclusionOrderNumber:merged.exclusionOrderNumber,
        exclusionOrderDate:merged.exclusionOrderDate,exclusionBasis:merged.exclusionBasis,
        exclusionBasisSeries:merged.exclusionBasisSeries,exclusionBasisNumber:merged.exclusionBasisNumber
      });
    });

    const secondaryKeys=new Set([...relativeGroups.keys(),...recipientGroups.keys()]);
    secondaryKeys.forEach(key=>{
      const existing=currentMap.get(key);
      if(!existing)return;
      const relativeList=relativeGroups.get(key)||[];
      const payment=recipientGroups.get(key)||{last:[],five:[],lastStatus:'',fiveStatus:''};
      const merged={
        ...existing,
        relatives:mergeNamedObjects(relativesOf(existing),relativeList,relativeKey),
        lastAllowanceRecipients:mergeNamedObjects(recipientsOf(existing,'last'),payment.last,recipientKey),
        fiveMillionRecipients:mergeNamedObjects(recipientsOf(existing,'five'),payment.five,recipientKey),
        lastAllowanceStatus:payment.lastStatus||existing.lastAllowanceStatus||'',
        fiveMillionStatus:payment.fiveStatus||existing.fiveMillionStatus||'',
        updatedAt:new Date().toISOString()
      };
      currentMap.set(key,merged);
      touched.add(key);
    });

    const items=[...touched].map(key=>currentMap.get(key)).filter(Boolean);
    if(!items.length)throw new Error('В шаблоне нет строк, которые можно добавить или обновить.');

    updateAppBusy(`Сохранение карточек: 0 из ${items.length}`,45);
    await batchPutStore('servicemen',items,(done,total)=>{
      updateAppBusy(`Сохранение карточек: ${done} из ${total}`,45+Math.round(done/total*40));
    });

    personnelBase=[...referenceMap.values()].filter(item=>item.personalNumber&&item.fullName);
    savePersonnelBase();

    updateAppBusy('Обновление списков и аналитики…',92);
    records=await getAll();
    await refreshServicemenList({silent:true});
    render();
    const missing=[...secondaryKeys].filter(key=>!currentMap.has(key)).length;
    setBasisImportStatus(
      `Единая загрузка завершена: обработано карточек ${items.length}`+(missing?` · не найдено личных номеров ${missing}`:''),
      missing?'warning':'success'
    );
    updateAppBusy('Готово',100);
    await new Promise(resolve=>setTimeout(resolve,180));
    alert(`Единая загрузка завершена.\nКарточек добавлено или обновлено: ${items.length}`+
      (missing?`\nСтрок родственников/получателей без карточки: ${missing}`:''));
  }catch(error){
    showGlobalError(error,'Единая загрузка Excel');
    setBasisImportStatus('Ошибка единой загрузки: '+(error?.message||error),'error');
    alert('Не удалось загрузить единый шаблон: '+(error?.message||error));
  }finally{
    setAppBusy(false);
  }
}

async function importPersonnelBase(file){
  if(!file)return;
  try{
    setLookupStatus('Обрабатывается Excel-база…','info');
    const data=await file.arrayBuffer();
    const workbook=XLSX.read(data,{type:'array',cellDates:true});
    const worksheet=workbook.Sheets[workbook.SheetNames[0]];
    const rows=XLSX.utils.sheet_to_json(worksheet,{defval:'',raw:true});
    const parsed=rows.map(row=>({
      personalNumber:String(rowValue(row,['Личный номер','личный №','Личный №','personalNumber'])).trim(),
      rank:String(rowValue(row,['Звание','Воинское звание','rank'])).trim(),
      fullName:String(rowValue(row,['ФИО','Ф.И.О.','fullName'])).trim(),
      birthDate:excelDateToIso(rowValue(row,['Дата рождения','birthDate'])),
      exclusionOrderNumber:String(rowValue(row,['Номер приказа','Приказ','Номер приказа об исключении','orderNumber','exclusionOrderNumber'])).trim(),
      exclusionOrderDate:excelDateToIso(rowValue(row,['Дата приказа','Дата приказа об исключении','orderDate','exclusionOrderDate'])),
      exclusionBasis:String(rowValue(row,['Вид документа-основания','Документ-основание','Основание для исключения','Основание исключения','Основание','exclusionBasis'])).trim(),
      exclusionBasisSeries:String(rowValue(row,['Серия документа-основания','Серия документа','Серия основания','Серия свидетельства','exclusionBasisSeries'])).trim(),
      exclusionBasisNumber:String(rowValue(row,['Номер справки по форме 1421','Номер справки 1421','Номер документа-основания','Номер документа','Номер основания','Номер свидетельства','Номер решения суда','exclusionBasisNumber'])).trim(),
      isOrphan:parseYesNo(rowValue(row,['Сирота','Статус сироты','isOrphan'])),
      lastAllowanceStatus:normalizePaymentStatus(rowValue(row,['Статус последнего денежного довольствия','Последнее денежное довольствие','lastAllowanceStatus'])),
      
      lastAllowanceNonPaymentReason:String(rowValue(row,['Почему не выплачено последнее денежное довольствие','Причина невыплаты ДД','lastAllowanceNonPaymentReason'])).trim(),
      fiveMillionStatus:normalizePaymentStatus(rowValue(row,['Статус выплаты 5 миллионов','Выплата 5 миллионов','fiveMillionStatus'])),
      
      fiveMillionNonPaymentReason:String(rowValue(row,['Почему не выплачено 5 миллионов','Причина невыплаты 5 миллионов','fiveMillionNonPaymentReason'])).trim()
    })).filter(x=>x.personalNumber&&x.fullName);
    if(!parsed.length)throw new Error('В файле не найдены строки с личным номером и ФИО.');
    const unique=new Map();parsed.forEach(item=>unique.set(normalizePersonalNumber(item.personalNumber),item));
    personnelBase=[...unique.values()];localStorage.setItem(PERSONNEL_BASE_KEY,JSON.stringify(personnelBase));
    let added=0,updated=0;
    for(const item of personnelBase){
      const key=normalizePersonalNumber(item.personalNumber);
      const existing=servicemen.find(x=>normalizePersonalNumber(x.personalNumber)===key);
      const social={
        isOrphan:item.isOrphan===null?(existing?.isOrphan||false):item.isOrphan,
        lastAllowanceStatus:item.lastAllowanceStatus||existing?.lastAllowanceStatus||'',
        lastAllowanceRecipient:item.lastAllowanceRecipient||existing?.lastAllowanceRecipient||'',
        lastAllowanceNonPaymentReason:item.lastAllowanceNonPaymentReason||existing?.lastAllowanceNonPaymentReason||'',
        fiveMillionStatus:item.fiveMillionStatus||existing?.fiveMillionStatus||'',
        fiveMillionRecipient:item.fiveMillionRecipient||existing?.fiveMillionRecipient||'',
        fiveMillionNonPaymentReason:item.fiveMillionNonPaymentReason||existing?.fiveMillionNonPaymentReason||''
      };
      if(existing){
        await saveServiceman({...existing,rank:item.rank||existing.rank||'',fullName:item.fullName||existing.fullName||'',birthDate:item.birthDate||existing.birthDate||'',exclusionBasis:item.exclusionBasis||existing.exclusionBasis||'',exclusionBasisSeries:item.exclusionBasisSeries||existing.exclusionBasisSeries||'',exclusionBasisNumber:item.exclusionBasisNumber||existing.exclusionBasisNumber||'',exclusionOrderNumber:item.exclusionOrderNumber||existing.exclusionOrderNumber||'',exclusionOrderDate:item.exclusionOrderDate||existing.exclusionOrderDate||'',...social,source:'imported',updatedAt:new Date().toISOString()});updated++;
      }else{
        await saveServiceman({personalNumber:item.personalNumber,rank:item.rank,fullName:item.fullName,birthDate:item.birthDate,deathDate:'',burialPlace:'',deathDocumentType:'',deathDocumentNumber:'',deathDocumentDate:'',exclusionBasis:item.exclusionBasis||'',exclusionBasisSeries:item.exclusionBasisSeries||'',exclusionBasisNumber:item.exclusionBasisNumber||'',exclusionOrderNumber:item.exclusionOrderNumber||'',exclusionOrderDate:item.exclusionOrderDate||'',relatives:[],...social,notes:'',source:'imported',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()});added++;
      }
    }
    await refreshServicemenList({silent:true});render();
    setLookupStatus(`База загружена: ${personnelBase.length} записей. Добавлено ${added}, обновлено ${updated}.`,'success');
    alert(`Загрузка завершена.\nДобавлено: ${added}\nОбновлено: ${updated}`);
  }catch(err){setLookupStatus('Ошибка загрузки базы. Проверьте структуру файла.','error');alert('Не удалось загрузить базу: '+(err?.message||err));}
}
function lookupPersonnel(){
  const number=$('#smPersonalNumber').value;const key=normalizePersonalNumber(number);
  if(!key){setLookupStatus('Введите личный номер.','error');return}
  const found=personnelBase.find(x=>normalizePersonalNumber(x.personalNumber)===key);
  if(!found){setLookupStatus(`Личный номер ${number} в загруженной базе не найден.`,'error');return}
  $('#smRank').value=found.rank||'';$('#smFullName').value=found.fullName||'';$('#smBirthDate').value=found.birthDate||'';
  $('#smExclusionOrderNumber').value=found.exclusionOrderNumber||'';$('#smExclusionOrderDate').value=found.exclusionOrderDate||'';
  $('#smExclusionBasis').value=found.exclusionBasis||'';$('#smExclusionBasisSeries').value=found.exclusionBasisSeries||'';$('#smExclusionBasisNumber').value=found.exclusionBasisNumber||'';$('#smDeathDocumentDate').value=found.deathDocumentDate||found.form1421Date||'';updateBasisFieldLabels();
  $('#smIsOrphan').checked=Boolean(found.isOrphan);
  $('#smLastAllowanceStatus').value=found.lastAllowanceStatus||'';$('#smLastAllowanceNonPaymentReason').value=found.lastAllowanceNonPaymentReason||'';
  $('#smFiveMillionStatus').value=found.fiveMillionStatus||'';$('#smFiveMillionNonPaymentReason').value=found.fiveMillionNonPaymentReason||'';
  setLookupStatus('Данные найдены и подставлены в карточку.','success');
}

async function saveBundledTemplate(templateName,suggestedName=templateName){
  try{
    const invoke=window.__TAURI__?.core?.invoke;
    if(typeof invoke==='function'){
      const savedPath=await invoke('save_bundled_template',{templateName,suggestedName});
      if(savedPath)alert(`Шаблон сохранён:\n${savedPath}`);
      return;
    }

    const response=await fetch(templateName);
    if(!response.ok)throw new Error(`Файл шаблона не найден: ${templateName}`);
    const blob=await response.blob();
    const url=URL.createObjectURL(blob);
    const link=document.createElement('a');
    link.href=url;
    link.download=suggestedName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(()=>URL.revokeObjectURL(url),1000);
  }catch(error){
    console.error('Ошибка сохранения шаблона:',error);
    alert('Не удалось сохранить шаблон: '+(error?.message||error));
  }
}

function downloadPersonnelTemplate(){return saveBundledTemplate('obrazec_kartochek_obedinennyi.xlsx','obrazec_kartochek_obedinennyi.xlsx')}

function downloadPaymentsTemplate(){return saveBundledTemplate('obrazec_poluchateley_vyplat.xlsx','obrazec_poluchateley_vyplat.xlsx')}
function downloadRelativesTemplate(){return saveBundledTemplate('obrazec_rodstvennikov.xlsx','obrazec_rodstvennikov.xlsx')}
async function importPayments(file){
  if(!file)return;
  try{
    setBasisImportStatus('Загружаются получатели выплат…','working');
    const data=await file.arrayBuffer();
    const workbook=XLSX.read(data,{type:'array',cellDates:true});
    const worksheet=workbook.Sheets[workbook.SheetNames[0]];
    const rows=XLSX.utils.sheet_to_json(worksheet,{defval:'',raw:true});

    const parsed=rows.map(row=>{
      const paymentType=String(rowValue(row,['Вид выплаты','Тип выплаты','paymentType'])).trim().toLowerCase();
      return {
        personalNumber:String(rowValue(row,['Личный номер','Личный №','personalNumber'])).trim(),
        type:paymentType.includes('5')?'five':'last',
        status:normalizePaymentStatus(rowValue(row,['Статус выплаты','Статус','paymentStatus'])),
        recipient:{
          fullName:String(rowValue(row,['ФИО получателя','Получатель','Кому выплачено','recipientFullName'])).trim(),
          relation:String(rowValue(row,['Степень родства','Родство','recipientRelation'])).trim(),
          notes:String(rowValue(row,['Примечание','recipientNotes'])).trim()
        },
        reason:String(rowValue(row,['Почему не выплачено','Причина невыплаты','nonPaymentReason'])).trim()
      };
    }).filter(row=>row.personalNumber);

    if(!parsed.length)throw new Error('В файле не найдены строки с личным номером.');

    const grouped=new Map();
    parsed.forEach(row=>{
      const key=normalizePersonalNumber(row.personalNumber);
      if(!grouped.has(key))grouped.set(key,{last:[],five:[],lastStatus:'',fiveStatus:'',lastReason:'',fiveReason:''});
      const group=grouped.get(key);
      if(row.recipient.fullName)group[row.type].push(row.recipient);
      if(row.type==='last'){
        group.lastStatus=row.status||group.lastStatus;
        group.lastReason=row.reason||group.lastReason;
      }else{
        group.fiveStatus=row.status||group.fiveStatus;
        group.fiveReason=row.reason||group.fiveReason;
      }
    });

    let updated=0,notFound=0,addedRecipients=0;
    for(const [key,group] of grouped){
      const current=servicemen.find(item=>normalizePersonalNumber(item.personalNumber)===key);
      if(!current){notFound++;continue}

      const mergeRecipients=(existing,incoming)=>{
        const map=new Map(existing.map(item=>[recipientKey(item),item]));
        incoming.forEach(item=>{
          const k=recipientKey(item);
          if(!map.has(k))addedRecipients++;
          map.set(k,{...(map.get(k)||{}),...item});
        });
        return [...map.values()];
      };

      await saveServiceman({
        ...current,
        lastAllowanceStatus:group.lastStatus||current.lastAllowanceStatus||'',
        lastAllowanceRecipients:mergeRecipients(recipientsOf(current,'last'),group.last),
        lastAllowanceRecipient:'',
        lastAllowanceNonPaymentReason:group.lastReason||current.lastAllowanceNonPaymentReason||'',
        fiveMillionStatus:group.fiveStatus||current.fiveMillionStatus||'',
        fiveMillionRecipients:mergeRecipients(recipientsOf(current,'five'),group.five),
        fiveMillionRecipient:'',
        fiveMillionNonPaymentReason:group.fiveReason||current.fiveMillionNonPaymentReason||'',
        updatedAt:new Date().toISOString()
      });
      updated++;
    }

    await refreshServicemenList({silent:true});
    render();
    const message=`Обновлено карточек: ${updated} · добавлено получателей: ${addedRecipients}`+(notFound?` · не найдено: ${notFound}`:'');
    setBasisImportStatus(message,notFound?'warning':'success');
    alert('Загрузка получателей завершена.\n'+message);
  }catch(err){
    const message='Не удалось загрузить получателей: '+(err?.message||err);
    setBasisImportStatus(message,'error');
    alert(message);
  }
}
async function importRelatives(file){
  if(!file)return;
  try{
    setBasisImportStatus('Загружаются родственники…','working');
    const data=await file.arrayBuffer();const wb=XLSX.read(data,{type:'array',cellDates:true});const ws=wb.Sheets[wb.SheetNames[0]];
    const rows=XLSX.utils.sheet_to_json(ws,{defval:'',raw:true});
    const parsed=rows.map(row=>({personalNumber:String(rowValue(row,['Личный номер','Личный №','personalNumber'])).trim(),relative:{relation:String(rowValue(row,['Степень родства','Родство','relation'])).trim(),fullName:String(rowValue(row,['ФИО родственника','ФИО','relativeFullName'])).trim(),phone:String(rowValue(row,['Телефон','phone'])).trim(),address:String(rowValue(row,['Адрес','address'])).trim(),notes:String(rowValue(row,['Примечание','notes'])).trim()}})).filter(x=>x.personalNumber&&(x.relative.fullName||x.relative.phone||x.relative.address));
    if(!parsed.length)throw new Error('Не найдены строки с личным номером и родственником.');
    const groups=new Map();parsed.forEach(row=>{const key=normalizePersonalNumber(row.personalNumber);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row.relative)});
    let updated=0,notFound=0,relativesAdded=0;
    for(const [key,incoming] of groups){
      const current=servicemen.find(x=>normalizePersonalNumber(x.personalNumber)===key);if(!current){notFound++;continue}
      const merged=new Map(relativesOf(current).map(r=>[relativeKey(r),r]));
      incoming.forEach(r=>{const k=relativeKey(r);const existing=merged.get(k)||{};merged.set(k,{...existing,...r});if(!existing.fullName)relativesAdded++;});
      await saveServiceman({...current,relatives:[...merged.values()],updatedAt:new Date().toISOString()});updated++;
    }
    await refreshServicemenList({silent:true});render();const message=`Обновлено карточек: ${updated} · добавлено родственников: ${relativesAdded}`+(notFound?` · не найдено: ${notFound}`:'');setBasisImportStatus(message,notFound?'warning':'success');alert('Загрузка родственников завершена.\n'+message);
  }catch(err){const message='Не удалось загрузить родственников: '+(err?.message||err);setBasisImportStatus(message,'error');alert(message);}
}

function setBasisImportStatus(text,type=''){
  const el=$('#basisImportStatus');if(!el)return;
  el.textContent=text;el.className=`bulk-import-status${type?' '+type:''}`;
}
function downloadBasisTemplate(){return saveBundledTemplate('obrazec_bystroi_zalivki_osnovanii.xlsx','obrazec_bystroi_zalivki_osnovanii.xlsx')}

function downloadDeathDatesTemplate(){return saveBundledTemplate('obrazec_zalivki_dat_smerti.xlsx','obrazec_zalivki_dat_smerti.xlsx')}

async function importDeathDates(file){
  if(!file)return;
  try{
    setBasisImportStatus('Загружаются даты смерти…','working');
    const data=await file.arrayBuffer();
    const workbook=XLSX.read(data,{type:'array',cellDates:true});
    const worksheet=workbook.Sheets[workbook.SheetNames[0]];
    const rows=XLSX.utils.sheet_to_json(worksheet,{defval:'',raw:true});

    const parsed=rows.map((row,index)=>({
      rowNumber:index+2,
      personalNumber:String(rowValue(row,['Личный номер','Личный №','личный №','personalNumber'])).trim(),
      deathDate:excelDateToIso(rowValue(row,['Дата смерти','deathDate']))
    })).filter(item=>item.personalNumber);

    if(!parsed.length)throw new Error('В файле не найдены строки с личным номером.');

    let updated=0,notFound=0,emptyDates=0;
    for(const item of parsed){
      const key=normalizePersonalNumber(item.personalNumber);
      const existing=servicemen.find(x=>normalizePersonalNumber(x.personalNumber)===key);
      if(!existing){notFound++;continue}
      if(!item.deathDate){emptyDates++;continue}
      await saveServiceman({
        ...existing,
        deathDate:item.deathDate,
        updatedAt:new Date().toISOString()
      });
      updated++;
    }

    await refreshServicemenList({silent:true});
    render();

    const message=`Обновлено дат смерти: ${updated}`+
      (notFound?` · личных номеров не найдено: ${notFound}`:'')+
      (emptyDates?` · пустых дат пропущено: ${emptyDates}`:'');
    setBasisImportStatus(message,notFound?'warning':'success');
    alert('Загрузка дат смерти завершена.\n'+message);
  }catch(err){
    const message='Не удалось загрузить даты смерти: '+(err?.message||err);
    setBasisImportStatus(message,'error');
    alert(message);
  }
}
async function importExclusionBasis(file){
  if(!file)return;
  try{
    setBasisImportStatus('Обрабатывается файл…','working');
    const data=await file.arrayBuffer();
    const wb=XLSX.read(data,{type:'array',cellDates:true});
    const ws=wb.Sheets[wb.SheetNames[0]];
    const rows=XLSX.utils.sheet_to_json(ws,{defval:'',raw:true});
    const parsed=rows.map((row,index)=>({
      rowNumber:index+2,
      personalNumber:String(rowValue(row,['Личный номер','Личный №','личный №','personalNumber'])).trim(),
      exclusionBasis:String(rowValue(row,['Вид документа-основания','Документ-основание','Основание для исключения','Основание исключения','Основание','exclusionBasis'])).trim(),
      exclusionBasisSeries:String(rowValue(row,['Серия документа-основания','Серия документа','Серия основания','Серия свидетельства','exclusionBasisSeries'])).trim(),
      exclusionBasisNumber:String(rowValue(row,['Номер справки по форме 1421','Номер справки 1421','Номер документа-основания','Номер документа','Номер основания','Номер свидетельства','Номер решения суда','exclusionBasisNumber'])).trim(),
      exclusionOrderNumber:String(rowValue(row,['Номер приказа','Номер приказа об исключении','Приказ','orderNumber','exclusionOrderNumber'])).trim(),
      exclusionOrderDate:excelDateToIso(rowValue(row,['Дата приказа','Дата приказа об исключении','orderDate','exclusionOrderDate']))
    })).filter(x=>x.personalNumber);
    if(!parsed.length)throw new Error('Не найдены строки с личным номером.');
    const duplicates=new Set();
    const seen=new Set();
    parsed.forEach(x=>{const key=normalizePersonalNumber(x.personalNumber);if(seen.has(key))duplicates.add(key);seen.add(key)});
    let updated=0,notFound=0,skipped=0;
    for(const row of parsed){
      const key=normalizePersonalNumber(row.personalNumber);
      const current=servicemen.find(x=>normalizePersonalNumber(x.personalNumber)===key);
      if(!current){notFound++;continue}
      if(!row.exclusionBasis&&!row.exclusionOrderNumber&&!row.exclusionOrderDate){skipped++;continue}
      const changed={
        ...current,
        exclusionBasis:row.exclusionBasis||current.exclusionBasis||'',
        exclusionOrderNumber:row.exclusionOrderNumber||current.exclusionOrderNumber||'',
        exclusionOrderDate:row.exclusionOrderDate||current.exclusionOrderDate||'',
        updatedAt:new Date().toISOString()
      };
      await saveServiceman(changed);
      updated++;
    }
    await refreshServicemenList({silent:true});
    render();
    const parts=[`Обновлено карточек: ${updated}`];
    if(notFound)parts.push(`не найдены по личному номеру: ${notFound}`);
    if(skipped)parts.push(`пустых строк пропущено: ${skipped}`);
    if(duplicates.size)parts.push(`повторяющихся личных номеров в файле: ${duplicates.size}`);
    const message=parts.join(' · ');
    setBasisImportStatus(message,notFound?'warning':'success');
    alert('Быстрая заливка завершена.\n'+message);
  }catch(err){
    const message='Не удалось загрузить основания: '+(err?.message||err);
    setBasisImportStatus(message,'error');
    alert(message);
  }
}

function openServicemanForm(item=null){
  $('#servicemanDialogTitle').textContent=item?'Карточка военнослужащего':'Новая карточка военнослужащего';
  $('#servicemanId').value=item?.id||'';
  const fields={
    smPersonalNumber:'personalNumber',smRank:'rank',smFullName:'fullName',smBirthDate:'birthDate',
    smDeathDate:'deathDate',smBurialPlace:'burialPlace',smExclusionBasis:'exclusionBasis',
    smExclusionBasisSeries:'exclusionBasisSeries',smExclusionBasisNumber:'exclusionBasisNumber',
    smDeathDocumentDate:'deathDocumentDate',smExclusionOrderNumber:'exclusionOrderNumber',
    smExclusionOrderDate:'exclusionOrderDate',smLastAllowanceStatus:'lastAllowanceStatus',
    smLastAllowanceNonPaymentReason:'lastAllowanceNonPaymentReason',smFiveMillionStatus:'fiveMillionStatus',
    smFiveMillionNonPaymentReason:'fiveMillionNonPaymentReason',smNotes:'notes'
  };
  Object.entries(fields).forEach(([id,key])=>{const el=$('#'+id);if(el)el.value=item?.[key]||''});
  $('#smIsOrphan').checked=Boolean(item?.isOrphan);
  renderRelativeRows(relativesOf(item));
  renderRecipientRows('last',recipientsOf(item,'last'));
  renderRecipientRows('five',recipientsOf(item,'five'));
  $('#smExistingFile').textContent=item?.deathDocumentFileName?`Прикреплён файл: ${item.deathDocumentFileName}`:'';
  setLookupStatus(personnelBase.length?`В справочной базе: ${personnelBase.length} записей.`:'Справочная Excel-база не загружена.');
  updateBasisFieldLabels();
  activateServicemanTab('main');
  $('#servicemanDialog').showModal();
}
async function submitServiceman(e){
  e.preventDefault();
  try{
    const id=Number($('#servicemanId').value)||null;
    const old=id?servicemen.find(x=>x.id===id):null;
    const file=$('#smDeathDocumentFile').files[0];
    const basis=$('#smExclusionBasis').value.trim();

    const item={
      ...(old||{}),
      id:id||undefined,
      personalNumber:$('#smPersonalNumber').value.trim(),
      rank:$('#smRank').value.trim(),
      fullName:$('#smFullName').value.trim(),
      birthDate:$('#smBirthDate').value,
      isOrphan:$('#smIsOrphan').checked,
      deathDate:$('#smDeathDate').value,
      burialPlace:$('#smBurialPlace').value.trim(),
      exclusionBasis:basis,
      exclusionBasisSeries:$('#smExclusionBasisSeries').value.trim(),
      exclusionBasisNumber:$('#smExclusionBasisNumber').value.trim(),
      deathDocumentType:basisToDeathType(basis),
      deathDocumentNumber:$('#smExclusionBasisNumber').value.trim(),
      deathDocumentDate:$('#smDeathDocumentDate').value,
      exclusionOrderNumber:$('#smExclusionOrderNumber').value.trim(),
      exclusionOrderDate:$('#smExclusionOrderDate').value,
      relatives:collectRelatives(),
      lastAllowanceStatus:$('#smLastAllowanceStatus').value,
      lastAllowanceRecipients:collectRecipients('last'),
      lastAllowanceRecipient:'',
      lastAllowanceNonPaymentReason:$('#smLastAllowanceNonPaymentReason').value.trim(),
      fiveMillionStatus:$('#smFiveMillionStatus').value,
      fiveMillionRecipients:collectRecipients('five'),
      fiveMillionRecipient:'',
      fiveMillionNonPaymentReason:$('#smFiveMillionNonPaymentReason').value.trim(),
      notes:$('#smNotes').value.trim(),
      source:old?.source||'manual',
      createdAt:old?.createdAt||new Date().toISOString(),
      updatedAt:new Date().toISOString()
    };

    if(file){
      item.deathDocumentFileName=file.name;
      item.deathDocumentFileType=file.type;
      item.deathDocumentFileData=await fileToData(file);
    }

    delete item.id;
    if(id)item.id=id;
    await saveServiceman(item);
    servicemen=await getServicemen();
    $('#servicemanDialog').close();
    render();
  }catch(error){
    console.error('Ошибка сохранения карточки:',error);
    alert('Не удалось сохранить карточку: '+(error?.message||error));
  }
}
function incomingRegistryCategory(record){
  const raw=String(
    record?.incomingRegistryKind||
    record?.incomingRegistryType||
    record?.registryKind||
    record?.incomingType||
    '98'
  ).trim().toLowerCase();

  if([
    'court','court_decision','court-decision',
    'решение суда','суд','decision'
  ].includes(raw))return 'court';

  return '98';
}

function isIncoming98(record){
  return Boolean(record&&record.type==='incoming'&&incomingRegistryCategory(record)==='98');
}

function isoDayNumber(value){
  if(!value)return null;
  const normalized=String(value).slice(0,10);
  const date=new Date(`${normalized}T00:00:00`);
  return Number.isNaN(date.getTime())?null:Math.floor(date.getTime()/86400000);
}

function workPeriods98(personalNumber){
  const key=normalizePersonalNumber(personalNumber||'');
  if(!key)return [];
  const incomingDates=records
    .filter(isIncoming98)
    .filter(r=>peopleOf(r).some(p=>normalizePersonalNumber(p.personalNumber||'')===key))
    .map(r=>r.receivedDate)
    .filter(Boolean)
    .sort();

  const outgoingDates=records
    .filter(r=>r.type==='outgoing')
    .filter(r=>peopleOf(r).some(p=>normalizePersonalNumber(p.personalNumber||'')===key))
    .map(r=>r.issuedDate)
    .filter(Boolean)
    .sort();

  const periods=[];
  let outgoingIndex=0;
  for(const incomingDate of incomingDates){
    while(outgoingIndex<outgoingDates.length && outgoingDates[outgoingIndex]<incomingDate)outgoingIndex++;
    if(outgoingIndex>=outgoingDates.length)break;
    const outgoingDate=outgoingDates[outgoingIndex++];
    const start=isoDayNumber(incomingDate),end=isoDayNumber(outgoingDate);
    if(start!==null&&end!==null&&end>=start){
      periods.push({
        incomingDate,
        outgoingDate,
        days:end-start
      });
    }
  }
  return periods;
}
function workDays98(personalNumber){
  const periods=workPeriods98(personalNumber);
  return {
    periods,
    totalDays:periods.reduce((sum,p)=>sum+p.days,0),
    count:periods.length
  };
}
function workDays98Label(personalNumber){
  const result=workDays98(personalNumber);
  if(!result.count)return '<span class="work-days-empty">Нет пары реестров</span>';
  const title=result.periods.map(p=>`${fmt(p.incomingDate)} — ${fmt(p.outgoingDate)}: ${p.days} дн.`).join('\n');
  return `<span class="work-days-badge" title="${esc(title)}"><strong>${result.totalDays}</strong><small>${result.count===1?'1 период':result.count+' периода'}</small></span>`;
}

function renderServicemen(){
  const body=$('#servicemenTableBody');
  if(!body)return;

  const search=$('#servicemanSearch');
  const q=String(search?.value||'').trim().toLowerCase();
  const safeText=value=>String(value??'').toLowerCase();
  const data=[...servicemen]
    .filter(item=>{
      if(!q)return true;
      const values=[
        item.personalNumber,item.fullName,item.rank,item.burialPlace,item.exclusionBasis,
        item.exclusionBasisSeries,item.exclusionBasisNumber,item.exclusionOrderNumber,
        recipientsText(item,'last'),item.lastAllowanceNonPaymentReason,
        recipientsText(item,'five'),item.fiveMillionNonPaymentReason,relativesText(item)
      ];
      return values.some(value=>safeText(value).includes(q));
    })
    .sort((a,b)=>String(a.fullName||'').localeCompare(String(b.fullName||''),'ru'));

  const total=$('#servicemenListCount');
  const imported=$('#servicemenImportedCount');
  const manual=$('#servicemenManualCount');
  if(total)total.textContent=servicemen.length;
  if(imported)imported.textContent=servicemen.filter(item=>item.source==='imported').length;
  if(manual)manual.textContent=servicemen.filter(item=>item.source!=='imported').length;

  body.innerHTML=data.length?data.map((item,index)=>{
    const relatives=relativesOf(item);
    const socialComplete=Boolean(item.lastAllowanceStatus&&item.fiveMillionStatus);
    const completeness=[item.personalNumber,item.rank,item.fullName,item.birthDate,item.deathDate,item.burialPlace,item.exclusionBasis,item.exclusionOrderNumber,item.exclusionOrderDate,relatives.length,socialComplete].filter(Boolean).length;
    const status=completeness>=10?'Заполнена':completeness>=7?'Частично':'Требует заполнения';
    const statusClass=completeness>=10?'complete':completeness>=7?'partial':'missing';
    return `<tr>
      <td>${index+1}</td>
      <td><strong>${esc(item.personalNumber||'—')}</strong></td>
      <td>${esc(item.rank||'—')}</td>
      <td><div class="person-name-cell"><strong>${esc(item.fullName||'Без ФИО')}</strong><small>${item.source==='imported'?'Из Excel-базы':item.source==='registry'?'Добавлен из реестра':'Добавлен вручную'}</small></div></td>
      <td>${fmt(item.birthDate)}</td>
      <td>${esc(item.exclusionBasis||'—')}</td>
      <td>${esc(item.exclusionBasisSeries||'—')}</td>
      <td>${esc(item.exclusionBasisNumber||'—')}</td>
      <td>${esc(item.exclusionOrderNumber||'—')}</td>
      <td>${fmt(item.exclusionOrderDate)}</td>
      <td>${workDays98Label(item.personalNumber)}</td>
      <td><div class="social-cell">${item.isOrphan?'<span class="orphan-badge">Сирота</span>':''}<span class="relatives-count">Родственников: <strong>${relatives.length}</strong></span>${relatives[0]?`<small>${esc(relatives[0].relation||'Родственник')}: ${esc(relatives[0].fullName||'')}</small>`:''}</div></td>
      <td><div class="payments-cell">${paymentBadge(item.lastAllowanceStatus,'Последнее ДД')}${paymentBadge(item.fiveMillionStatus,'5 миллионов')}</div></td>
      <td><span class="list-status ${statusClass}">${status}</span></td>
      <td class="sticky-actions"><div class="row-actions"><button class="table-action action-edit" onclick="editServiceman(${item.id})">Карточка</button>${item.deathDocumentFileData?`<button class="table-action" onclick="openServicemanFile(${item.id})">Документ</button>`:''}<button class="table-action action-delete" onclick="askDeleteServiceman(${item.id})">Удалить</button></div></td>
    </tr>`;
  }).join(''):'<tr><td colspan="15" class="empty-cell">Военнослужащие не найдены</td></tr>';
}
function analyticsBar(label,count,total){
  const safeTotal=Math.max(Number(total)||0,1);
  const value=Number(count)||0;
  const percent=total?Math.round(value/safeTotal*100):0;
  return `<div class="analytics-bar-row">
    <div class="analytics-bar-head">
      <span>${esc(label||'Не указано')}</span>
      <strong>${value} <small>${percent}%</small></strong>
    </div>
    <div class="analytics-track"><div class="analytics-fill" style="width:${percent}%"></div></div>
  </div>`;
}

function renderAnalytics(){
  if(!$('#analyticsTotal'))return;const total=servicemen.length;
  $('#analyticsTotal').textContent=total;$('#analyticsRelatives').textContent=servicemen.filter(x=>relativesOf(x).length).length;$('#analyticsOrphans').textContent=servicemen.filter(x=>x.isOrphan).length;$('#analyticsLastAllowancePaid').textContent=servicemen.filter(x=>normalizePaymentStatus(x.lastAllowanceStatus)==='paid').length;$('#analyticsFiveMillionPaid').textContent=servicemen.filter(x=>normalizePaymentStatus(x.fiveMillionStatus)==='paid').length;$('#analyticsNonPaymentReasons').textContent=servicemen.filter(x=>x.lastAllowanceNonPaymentReason||x.fiveMillionNonPaymentReason).length;$('#analyticsDeathDate').textContent=servicemen.filter(x=>x.deathDate).length;$('#analyticsBurial').textContent=servicemen.filter(x=>x.burialPlace).length;$('#analyticsOrder').textContent=servicemen.filter(x=>x.exclusionOrderNumber&&x.exclusionOrderDate).length;
  const completed98=servicemen.map(x=>workDays98(x.personalNumber)).filter(x=>x.count);$('#analyticsAverageWorkDays').textContent=completed98.length?Math.round(completed98.reduce((sum,x)=>sum+x.totalDays,0)/completed98.length):0;
  const statusKeys=['paid','not_paid','pending','not_applicable',''];
  $('#lastAllowanceAnalytics').innerHTML=statusKeys.map(key=>analyticsBar(paymentStatusLabels[key],servicemen.filter(x=>normalizePaymentStatus(x.lastAllowanceStatus)===key).length,total)).join('');
  $('#fiveMillionAnalytics').innerHTML=statusKeys.map(key=>analyticsBar(paymentStatusLabels[key],servicemen.filter(x=>normalizePaymentStatus(x.fiveMillionStatus)===key).length,total)).join('');
  $('#socialStatusAnalytics').innerHTML=[analyticsBar('Указаны родственники',servicemen.filter(x=>relativesOf(x).length).length,total),analyticsBar('Нет родственников',servicemen.filter(x=>!relativesOf(x).length).length,total),analyticsBar('Сироты',servicemen.filter(x=>x.isOrphan).length,total)].join('');
  const basisTypes=['Свидетельство о смерти','Медицинское свидетельство о смерти','Решение суда','Справка по форме 1421',''];$('#deathDocAnalytics').innerHTML=basisTypes.map(t=>analyticsBar(t||'Не указано',servicemen.filter(x=>(x.exclusionBasis||'')===t).length,total)).join('');
  const completeness=[['Без родственников',x=>!relativesOf(x).length],['Не указан статус последнего ДД',x=>!x.lastAllowanceStatus],['Не указан статус выплаты 5 млн',x=>!x.fiveMillionStatus],['Нет получателя выплаченного ДД',x=>normalizePaymentStatus(x.lastAllowanceStatus)==='paid'&&!recipientsOf(x,'last').length],['Нет причины невыплаты ДД',x=>['not_paid','pending'].includes(normalizePaymentStatus(x.lastAllowanceStatus))&&!x.lastAllowanceNonPaymentReason],['Нет получателя 5 млн',x=>normalizePaymentStatus(x.fiveMillionStatus)==='paid'&&!recipientsOf(x,'five').length],['Нет причины невыплаты 5 млн',x=>['not_paid','pending'].includes(normalizePaymentStatus(x.fiveMillionStatus))&&!x.fiveMillionNonPaymentReason],['Без даты смерти',x=>!x.deathDate],['Без места захоронения',x=>!x.burialPlace],['Справка 1421 без номера или даты',x=>isForm1421Basis(x.exclusionBasis)&&(!x.exclusionBasisNumber||!x.deathDocumentDate)],['Без приказа',x=>!x.exclusionOrderNumber||!x.exclusionOrderDate]];
  $('#completenessAnalytics').innerHTML=completeness.map(([label,test])=>analyticsBar(label,servicemen.filter(test).length,total)).join('');
  $('#analyticsTableBody').innerHTML=servicemen.length?servicemen.map(x=>`<tr><td><strong>${esc(x.fullName)}</strong></td><td>${esc(x.personalNumber)}</td><td>${esc(x.rank||'—')}</td><td>${x.isOrphan?'Да':'Нет'}</td><td>${esc(relativesText(x)||'—')}</td><td>${esc(paymentStatusLabels[normalizePaymentStatus(x.lastAllowanceStatus)]||'Не указано')}</td><td>${esc(recipientsText(x,'last')||'—')}</td><td>${esc(x.lastAllowanceNonPaymentReason||'—')}</td><td>${esc(paymentStatusLabels[normalizePaymentStatus(x.fiveMillionStatus)]||'Не указано')}</td><td>${esc(recipientsText(x,'five')||'—')}</td><td>${esc(x.fiveMillionNonPaymentReason||'—')}</td><td>${fmt(x.birthDate)}</td><td>${fmt(x.deathDate)}</td><td>${esc(x.burialPlace||'—')}</td><td>${esc(deathDocLabels[x.deathDocumentType||''])}${x.deathDocumentNumber?' № '+esc(x.deathDocumentNumber):''}${x.deathDocumentDate?' от '+fmt(x.deathDocumentDate):''}</td><td>${esc(x.exclusionBasis||'—')}</td><td>${esc(x.exclusionBasisSeries||'—')}</td><td>${esc(x.exclusionBasisNumber||'—')}</td><td>${esc(x.exclusionOrderNumber||'—')}</td><td>${fmt(x.exclusionOrderDate)}</td><td>${workDays98(x.personalNumber).count?workDays98(x.personalNumber).totalDays:'—'}</td></tr>`).join(''):'<tr><td colspan="21" class="empty-cell">Нет данных</td></tr>';
  const basisCounts=new Map();servicemen.forEach(x=>{const key=(x.exclusionBasis||'Не указано').trim()||'Не указано';basisCounts.set(key,(basisCounts.get(key)||0)+1)});$('#exclusionBasisAnalytics').innerHTML=[...basisCounts.entries()].sort((a,b)=>b[1]-a[1]).map(([label,count])=>analyticsBar(label,count,total)).join('')||analyticsBar('Нет данных',0,total);
}
function exportServicemenExcel(){
  const headers=[
    'Личный номер','Воинское звание','ФИО','Сирота','Дата рождения','Дата смерти',
    'Место захоронения','Вид документа-основания','Серия документа-основания',
    'Номер документа-основания','Дата документа-основания',
    'Номер справки по форме 1421','Дата справки по форме 1421',
    'Номер приказа об исключении','Дата приказа об исключении',
    'Статус последнего денежного довольствия','Количество получателей последнего ДД',
    'Получатели последнего ДД','Почему не выплачено последнее ДД',
    'Статус выплаты 5 миллионов','Количество получателей 5 миллионов',
    'Получатели 5 миллионов','Почему не выплачено 5 миллионов',
    'Количество родственников','Родственники','Дней в работе (98)',
    'Количество завершённых периодов 98','Примечание'
  ];
  const toExcelDate=value=>value?new Date(value+'T00:00:00'):null;
  const rows=servicemen.map(item=>{
    const work=workDays98(item.personalNumber);
    return [
      item.personalNumber,item.rank,item.fullName,item.isOrphan?'Да':'Нет',
      toExcelDate(item.birthDate),toExcelDate(item.deathDate),item.burialPlace,
      item.exclusionBasis,item.exclusionBasisSeries,item.exclusionBasisNumber,
      toExcelDate(item.deathDocumentDate),
      isForm1421Basis(item.exclusionBasis)?item.exclusionBasisNumber:'',
      isForm1421Basis(item.exclusionBasis)?toExcelDate(item.deathDocumentDate):null,
      item.exclusionOrderNumber,toExcelDate(item.exclusionOrderDate),
      paymentStatusLabels[normalizePaymentStatus(item.lastAllowanceStatus)]||'Не указано',
      recipientsOf(item,'last').length,recipientsText(item,'last'),
      item.lastAllowanceNonPaymentReason,
      paymentStatusLabels[normalizePaymentStatus(item.fiveMillionStatus)]||'Не указано',
      recipientsOf(item,'five').length,recipientsText(item,'five'),
      item.fiveMillionNonPaymentReason,relativesOf(item).length,relativesText(item),
      work.count?work.totalDays:'',work.count||'',item.notes
    ];
  });

  const worksheet=XLSX.utils.aoa_to_sheet([headers,...rows],{cellDates:true});
  worksheet['!cols']=headers.map((h,i)=>({wch:[18,22,36,10,15,15,30,31,22,24,22,28,24,24,22,31,20,55,42,27,20,55,40,19,55,19,25,34][i]||20}));
  const dateColumns=new Set([4,5,10,12,14]);
  const range=XLSX.utils.decode_range(worksheet['!ref']||'A1:Z1');
  for(let row=1;row<=range.e.r;row++)dateColumns.forEach(col=>{
    const address=XLSX.utils.encode_cell({r:row,c:col});
    if(worksheet[address])worksheet[address].z='dd.mm.yyyy';
  });

  const relativesRows=[['Личный номер','ФИО военнослужащего','Степень родства','ФИО родственника','Телефон','Адрес','Примечание']];
  servicemen.forEach(item=>relativesOf(item).forEach(relative=>relativesRows.push([
    item.personalNumber,item.fullName,relative.relation,relative.fullName,relative.phone,relative.address,relative.notes
  ])));
  const relativesSheet=XLSX.utils.aoa_to_sheet(relativesRows);
  relativesSheet['!cols']=[{wch:18},{wch:36},{wch:20},{wch:36},{wch:22},{wch:42},{wch:34}];

  const recipientsRows=[['Личный номер','ФИО военнослужащего','Вид выплаты','Статус выплаты','ФИО получателя','Степень родства','Почему не выплачено','Примечание']];
  servicemen.forEach(item=>{
    recipientsOf(item,'last').forEach(recipient=>recipientsRows.push([
      item.personalNumber,item.fullName,'Последнее денежное довольствие',
      paymentStatusLabels[normalizePaymentStatus(item.lastAllowanceStatus)]||'Не указано',
      recipient.fullName,recipient.relation,item.lastAllowanceNonPaymentReason,recipient.notes
    ]));
    recipientsOf(item,'five').forEach(recipient=>recipientsRows.push([
      item.personalNumber,item.fullName,'5 миллионов',
      paymentStatusLabels[normalizePaymentStatus(item.fiveMillionStatus)]||'Не указано',
      recipient.fullName,recipient.relation,item.fiveMillionNonPaymentReason,recipient.notes
    ]));
  });
  const recipientsSheet=XLSX.utils.aoa_to_sheet(recipientsRows);
  recipientsSheet['!cols']=[{wch:18},{wch:36},{wch:34},{wch:22},{wch:38},{wch:22},{wch:42},{wch:34}];

  const workbook=XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook,worksheet,'Военнослужащие');
  XLSX.utils.book_append_sheet(workbook,relativesSheet,'Родственники');
  XLSX.utils.book_append_sheet(workbook,recipientsSheet,'Получатели выплат');
  XLSX.writeFile(workbook,'kartochki_voennosluzhashchih.xlsx',{cellDates:true});
}
async function readAllFromExternalDatabase(databaseName,storeName){
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open(databaseName);
    request.onsuccess=()=>{
      const externalDb=request.result;
      if(!externalDb.objectStoreNames.contains(storeName)){
        externalDb.close();
        resolve([]);
        return;
      }
      const tx=externalDb.transaction(storeName,'readonly');
      const getAllRequest=tx.objectStore(storeName).getAll();
      getAllRequest.onsuccess=()=>{
        const result=getAllRequest.result||[];
        externalDb.close();
        resolve(result);
      };
      getAllRequest.onerror=()=>{
        externalDb.close();
        reject(getAllRequest.error);
      };
    };
    request.onerror=()=>reject(request.error);
  });
}
async function searchLegacyDatabases(){
  const status=$('#legacyDatabaseStatus');
  try{
    if(status){
      status.className='legacy-database-status working';
      status.textContent='Проверяю доступные базы браузера…';
    }
    if(typeof indexedDB.databases!=='function'){
      throw new Error('Этот браузер не поддерживает автоматический просмотр списка баз.');
    }

    const databases=(await indexedDB.databases()).filter(item=>item&&item.name);
    const candidates=[];

    for(const info of databases){
      try{
        const foundRecords=await readAllFromExternalDatabase(info.name,'records');
        const foundServicemen=await readAllFromExternalDatabase(info.name,'servicemen');
        if(foundRecords.length||foundServicemen.length){
          candidates.push({
            name:info.name,
            records:foundRecords,
            servicemen:foundServicemen
          });
        }
      }catch(_){}
    }

    if(!candidates.length){
      const explanation=location.protocol==='file:'
        ? 'Старые данные, вероятно, находятся в хранилище другого локального пути. Браузер не разрешает одной папке читать базу другой папки.'
        : 'На текущем адресе браузера старые базы не обнаружены.';
      if(status){
        status.className='legacy-database-status warning';
        status.textContent=explanation;
      }
      alert(explanation+'\n\nДля будущих версий запускайте программу через приложенный файл запуска localhost.');
      return;
    }

    const summary=candidates.map((item,index)=>
      `${index+1}. ${item.name}: реестров ${item.records.length}, карточек ${item.servicemen.length}`
    ).join('\n');

    const proceed=confirm(
      `Найдены доступные базы:\n\n${summary}\n\nОбъединить найденные данные с текущей базой?`
    );
    if(!proceed)return;

    const currentRecords=await getAll();
    const currentServicemen=await getServicemen();

    const recordKeys=new Set(currentRecords.map(item=>
      [item.type||'',item.registryNumber||'',item.receivedDate||'',item.issuedDate||''].join('|')
    ));
    const servicemanKeys=new Set(currentServicemen.map(item=>
      normalizePersonalNumber(item.personalNumber||'')||String(item.fullName||'').trim().toLowerCase()
    ));

    let addedRecords=0,addedServicemen=0;

    for(const candidate of candidates){
      for(const record of candidate.records){
        const key=[record.type||'',record.registryNumber||'',record.receivedDate||'',record.issuedDate||''].join('|');
        if(recordKeys.has(key))continue;
        const copy={...record};
        delete copy.id;
        await saveRecord(copy);
        recordKeys.add(key);
        addedRecords++;
      }
      for(const item of candidate.servicemen){
        const key=normalizePersonalNumber(item.personalNumber||'')||String(item.fullName||'').trim().toLowerCase();
        if(!key||servicemanKeys.has(key))continue;
        const copy={...item};
        delete copy.id;
        await saveServiceman(copy);
        servicemanKeys.add(key);
        addedServicemen++;
      }
    }

    records=await getAll();
    await refreshServicemenList({silent:true});
    render();

    const result=`Перенесено реестров: ${addedRecords}. Карточек военнослужащих: ${addedServicemen}.`;
    if(status){
      status.className='legacy-database-status success';
      status.textContent=result;
    }
    alert(result);
  }catch(err){
    const message='Не удалось выполнить поиск старых баз: '+(err?.message||err);
    if(status){
      status.className='legacy-database-status error';
      status.textContent=message;
    }
    alert(message);
  }
}
function showLocalLaunchWarning(){
  const warning=$('#localLaunchWarning');
  if(warning)warning.classList.toggle('hidden',location.protocol!=='file:');
}

function backupFileName(){
  const stamp=new Date().toISOString().slice(0,19).replace(/[:T]/g,'-');
  return `rezervnaya_kopiya_reestrov_${stamp}.json`;
}
function downloadJsonFile(data,fileName){
  const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json;charset=utf-8'});
  const url=URL.createObjectURL(blob);
  const a=document.createElement('a');
  a.href=url;
  a.download=fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
}
async function createFullBackup(){
  try{
    const currentRecords=await getAll();
    const currentServicemen=await getServicemen();
    const localSettings={};
    for(let i=0;i<localStorage.length;i++){
      const key=localStorage.key(i);
      if(key)localSettings[key]=localStorage.getItem(key);
    }
    const backup={
      format:'hr-document-registry-backup',
      version:1,
      createdAt:new Date().toISOString(),
      records:currentRecords,
      servicemen:currentServicemen,
      localStorage:localSettings
    };
    downloadJsonFile(backup,backupFileName());
    alert(`Резервная копия создана.\nРеестров: ${currentRecords.length}\nКарточек военнослужащих: ${currentServicemen.length}`);
  }catch(err){
    alert('Не удалось создать резервную копию: '+(err?.message||err));
  }
}
async function clearObjectStore(storeName){
  return new Promise((resolve,reject)=>{
    const tx=db.transaction(storeName,'readwrite');
    const request=tx.objectStore(storeName).clear();
    request.onsuccess=()=>resolve();
    request.onerror=()=>reject(request.error);
  });
}
async function importBackupText(raw){
  if(!raw)return;
  setAppBusy(true,'Восстановление резервной копии','Проверка JSON-файла…',3);
  try{
    await nextUiFrame();
    const backup=await parseBackupOffThread(raw);
    const backupRecords=Array.isArray(backup?.records)?backup.records:[];
    const backupServicemen=Array.isArray(backup?.servicemen)?backup.servicemen:[];
    const backupSettings=backup?.localStorage&&typeof backup.localStorage==='object'?backup.localStorage:{};

    if(!backupRecords.length&&!backupServicemen.length){
      throw new Error('В файле не найдено реестров или карточек военнослужащих.');
    }

    setAppBusy(false);
    const proceed=confirm(
      `Восстановить резервную копию?\n\n`+
      `Реестров: ${backupRecords.length}\n`+
      `Карточек военнослужащих: ${backupServicemen.length}\n\n`+
      `Данные будут безопасно объединены с текущей базой.`
    );
    if(!proceed)return;
    setAppBusy(true,'Восстановление резервной копии','Чтение текущей базы…',12);

    if(!db)await openDb();
    const [currentRecords,currentServicemen]=await Promise.all([getAll(),getServicemen()]);
    updateAppBusy('Сопоставление записей…',22);

    const currentRecordKeys=new Set(currentRecords.map(registryIdentity));
    const recordsToAdd=[];
    backupRecords.forEach(record=>{
      if(!record||typeof record!=='object')return;
      const key=registryIdentity(record);
      if(currentRecordKeys.has(key))return;
      const copy={...record};
      delete copy.id;
      recordsToAdd.push(copy);
      currentRecordKeys.add(key);
    });

    const servicemanMap=new Map(currentServicemen.map(item=>[servicemanIdentity(item),item]));
    let cardsAdded=0,cardsUpdated=0;
    backupServicemen.forEach(item=>{
      if(!item||typeof item!=='object')return;
      const key=servicemanIdentity(item);
      if(!key)return;
      const current=servicemanMap.get(key);
      const clean={...item};
      delete clean.id;
      if(current){
        const merged=nonEmptyMerge(current,clean);
        merged.relatives=mergeNamedObjects(relativesOf(current),relativesOf(clean),relativeKey);
        merged.lastAllowanceRecipients=mergeNamedObjects(recipientsOf(current,'last'),recipientsOf(clean,'last'),recipientKey);
        merged.fiveMillionRecipients=mergeNamedObjects(recipientsOf(current,'five'),recipientsOf(clean,'five'),recipientKey);
        merged.id=current.id;
        merged.updatedAt=new Date().toISOString();
        servicemanMap.set(key,merged);
        cardsUpdated++;
      }else{
        clean.createdAt=clean.createdAt||new Date().toISOString();
        clean.updatedAt=new Date().toISOString();
        servicemanMap.set(key,clean);
        cardsAdded++;
      }
    });

    // Создаём недостающие карточки из реестров без дорогостоящего повторного обхода базы.
    [...currentRecords,...recordsToAdd].forEach(record=>{
      peopleOf(record).forEach(person=>{
        const key=normalizePersonalNumber(person.personalNumber)||
          String(person.fullName||'').trim().toLowerCase();
        if(!key||servicemanMap.has(key))return;
        servicemanMap.set(key,createServicemanFromRegistryPerson(person,record));
        cardsAdded++;
      });
    });

    updateAppBusy(`Запись реестров: 0 из ${recordsToAdd.length}`,38);
    await batchPutStore('records',recordsToAdd,(done,total)=>{
      updateAppBusy(`Запись реестров: ${done} из ${total}`,38+(total?Math.round(done/total*18):18));
    });

    const servicemenToWrite=[...servicemanMap.values()];
    updateAppBusy(`Запись карточек: 0 из ${servicemenToWrite.length}`,58);
    await batchPutStore('servicemen',servicemenToWrite,(done,total)=>{
      updateAppBusy(`Запись карточек: ${done} из ${total}`,58+Math.round(done/total*30));
    });

    Object.entries(backupSettings).forEach(([key,value])=>{
      try{if(typeof value==='string')localStorage.setItem(key,value)}catch(_){}
    });
    loadPersonnelBase();

    updateAppBusy('Обновление интерфейса…',92);
    records=await getAll();
    await refreshServicemenList({silent:true});
    render();
    await runApplicationDiagnostics(false);
    updateAppBusy('Восстановление завершено',100);
    await new Promise(resolve=>setTimeout(resolve,220));

    alert(
      `Восстановление завершено.\n\n`+
      `Добавлено реестров: ${recordsToAdd.length}\n`+
      `Добавлено карточек: ${cardsAdded}\n`+
      `Обновлено карточек: ${cardsUpdated}`
    );
  }catch(error){
    showGlobalError(error,'Восстановление JSON');
    alert('Не удалось восстановить данные: '+(error?.message||error));
  }finally{
    while(appBusyDepth>0)setAppBusy(false);
  }
}

async function importBackupFile(file){
  if(!file)return;
  const raw=await file.text();
  return importBackupText(raw);
}

async function restoreBackupNative(){
  const button=$('#restoreBackupNativeBtn');
  try{
    if(button){button.disabled=true;button.textContent='Выбор файла…'}
    const invoke=window.__TAURI__?.core?.invoke;
    if(typeof invoke!=='function'){
      const fallback=document.getElementById('backupImportFile');
      if(fallback){fallback.value='';fallback.click()}
      return;
    }
    const raw=await invoke('pick_backup_json');
    if(raw===null)return;
    await importBackupText(raw);
  }catch(error){
    showGlobalError(error,'Выбор резервной копии');
    alert('Не удалось открыть резервную копию: '+(error?.message||error));
  }finally{
    if(button){button.disabled=false;button.textContent='Восстановить JSON'}
  }
}

window.restoreBackupFromInput=async function(input){
  const file=input&&input.files&&input.files[0];
  if(!file){
    alert('Файл не выбран.');
    return;
  }
  try{
    await importBackupFile(file);
  }finally{
    input.value='';
  }
};

const clearDatabaseDescriptions={
  reference:'Будет удалена только справочная база для автоматического заполнения карточек. Сами карточки и реестры сохранятся.',
  servicemen:'Будут безвозвратно удалены все карточки военнослужащих и прикреплённые к ним файлы. Реестры и справочная Excel-база сохранятся.',
  records:'Будут безвозвратно удалены все входящие и исходящие реестры и прикреплённые к ним сканы. Карточки военнослужащих сохранятся.',
  all:'Будут безвозвратно удалены все данные программы: справочная база, карточки военнослужащих, входящие и исходящие реестры, а также все прикреплённые сканы.'
};

function selectedClearDatabaseScope(){
  return document.querySelector('input[name="clearDatabaseScope"]:checked')?.value||'reference';
}
function updateClearDatabaseDialog(){
  const scope=selectedClearDatabaseScope();
  $('#clearReferenceCount').textContent=personnelBase.length;
  $('#clearServicemenCount').textContent=servicemen.length;
  $('#clearRecordsCount').textContent=records.length;
  $('#clearDatabaseWarning').textContent=clearDatabaseDescriptions[scope];
  $('#clearDatabaseWarning').classList.toggle('critical',scope==='all');
  const valid=$('#clearDatabasePhrase').value.trim().toUpperCase()==='ОЧИСТИТЬ';
  $('#confirmClearDatabaseBtn').disabled=!valid;
}
function openClearDatabaseDialog(){
  $('#clearDatabasePhrase').value='';
  const first=document.querySelector('input[name="clearDatabaseScope"][value="reference"]');
  if(first)first.checked=true;
  updateClearDatabaseDialog();
  $('#clearDatabaseDialog').showModal();
}
async function confirmClearDatabase(){
  if($('#clearDatabasePhrase').value.trim().toUpperCase()!=='ОЧИСТИТЬ')return;
  const scope=selectedClearDatabaseScope();
  const button=$('#confirmClearDatabaseBtn');
  button.disabled=true;
  button.textContent='Очистка…';
  try{
    if(scope==='reference'||scope==='all'){
      personnelBase=[];
      localStorage.removeItem(PERSONNEL_BASE_KEY);
    }
    if(scope==='servicemen'||scope==='all'){
      await clearObjectStore('servicemen');
    }
    if(scope==='records'||scope==='all'){
      await clearObjectStore('records');
    }

    records=await getAll();
    servicemen=await getServicemen();
    await migrateExistingRegistryPeople();
    render();
    showLocalLaunchWarning();
    setLookupStatus(
      personnelBase.length
        ?`База подключена: ${personnelBase.length} военнослужащих.`
        :'Справочная база автозаполнения не загружена.',
      personnelBase.length?'success':'info'
    );
    setBasisImportStatus(
      servicemen.length
        ?`В базе карточек: ${servicemen.length}.`
        :'Карточки военнослужащих отсутствуют.',
      servicemen.length?'':'warning'
    );
    $('#clearDatabaseDialog').close();
    const messages={
      reference:'Справочная база автозаполнения очищена.',
      servicemen:'Все карточки военнослужащих удалены.',
      records:'Все входящие и исходящие реестры удалены.',
      all:'Все данные программы удалены.'
    };
    alert(messages[scope]);
  }catch(err){
    alert('Не удалось очистить базу: '+(err?.message||err));
  }finally{
    button.textContent='Удалить выбранные данные';
    updateClearDatabaseDialog();
  }
}

window.editServiceman=id=>openServicemanForm(servicemen.find(x=>x.id===id));window.askDeleteServiceman=id=>{deleteKind='serviceman';deleteTarget=id;$('#confirmDialog').showModal()};window.openServicemanFile=id=>{const x=servicemen.find(v=>v.id===id);if(!x?.deathDocumentFileData)return;const w=window.open();if(x.deathDocumentFileType==='application/pdf')w.location=x.deathDocumentFileData;else w.document.write(`<title>${esc(x.deathDocumentFileName)}</title><img src="${x.deathDocumentFileData}" style="max-width:100%;display:block;margin:auto">`)};

window.editRecord=id=>{const r=records.find(x=>x.id===id);openForm(r.type,r)};window.askDelete=id=>{deleteKind='record';deleteTarget=id;$('#confirmDialog').showModal()};window.openScan=id=>{const r=records.find(x=>x.id===id);if(!r?.fileData)return;const w=window.open();if(r.fileType==='application/pdf')w.location=r.fileData;else w.document.write(`<title>${esc(r.fileName)}</title><img src="${r.fileData}" style="max-width:100%;display:block;margin:auto">`)};
function exportCsv(){const rows=[['№','№ реестра','ФИО','Личный номер','№ приказа','Дата выдачи','Кто отдал','Кто принял']];flattenedRegistry().forEach((r,i)=>rows.push([i+1,r.registryNumber,r.fullName,r.personalNumber,r.orderNumber,r.issuedDate,r.handedBy,r.receivedBy]));const csv='\ufeff'+rows.map(row=>row.map(v=>`"${String(v||'').replaceAll('"','""')}"`).join(';')).join('\n'),blob=new Blob([csv],{type:'text/csv;charset=utf-8'}),a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='reestr_otdannyh_dokumentov.csv';a.click();URL.revokeObjectURL(a.href)}
document.addEventListener('DOMContentLoaded',async()=>{
  // Навигация подключается сразу и не зависит от состояния локальной базы.
  $$('.nav-item').forEach(button=>{
    button.type='button';
    button.addEventListener('click',()=>switchView(button.dataset.view));
  });

  // Безопасное подключение остальных элементов интерфейса.
  const bindClick=(selector,handler)=>{const el=$(selector);if(el)el.addEventListener('click',handler)};
  const bindInput=(selector,handler)=>{const el=$(selector);if(el)el.addEventListener('input',handler)};
  const bindChange=(selector,handler)=>{const el=$(selector);if(el)el.addEventListener('change',handler)};

  try{
    loadPersonnelBase();
    await openDb();
    records=await getAll();
    await refreshServicemenList({silent:true});
    render();
  }catch(err){
    console.error('Ошибка инициализации локальной базы:',err);
    // Вкладки остаются рабочими даже при ошибке базы.
    records=[];servicemen=[];
    try{render()}catch(renderErr){console.error('Ошибка первичного отображения:',renderErr)}
  }

  $$('[data-add]').forEach(button=>{
    button.addEventListener('click',()=>openForm(button.dataset.add));
  });

  const addRecordButton=$('#addRecordBtn');
  if(addRecordButton){
    addRecordButton.addEventListener('click',()=>{
      const active=$('.nav-item.active')?.dataset.view||'incoming';
      openForm(active==='outgoing'?'outgoing':'incoming');
    });
  }

  const addPersonButton=$('#addPersonBtn');
  if(addPersonButton){
    addPersonButton.addEventListener('click',()=>addPerson());
  }

  bindChange('#incomingRegistryKind',updatePersonOrderFields);

  const recordForm=$('#recordForm');
  if(recordForm){
    recordForm.addEventListener('submit',submitForm);
  }
  bindClick('#closeOutgoingDetailsBtn',()=>$('#outgoingDetailsDialog')?.close());
  bindClick('#outgoingDetailsScanBtn',()=>{if(activeOutgoingDetailsId)openScan(activeOutgoingDetailsId)});
  bindClick('#outgoingDetailsActBtn',()=>{const id=activeOutgoingDetailsId;if(id)printTransferAct(id)});
  bindClick('#outgoingDetailsEditBtn',()=>{const id=activeOutgoingDetailsId;$('#outgoingDetailsDialog')?.close();if(id)editRecord(id)});
  bindClick('#outgoingDetailsDeleteBtn',()=>{const id=activeOutgoingDetailsId;$('#outgoingDetailsDialog')?.close();if(id)askDelete(id)});
  bindClick('#closeIncomingDetailsBtn',()=>$('#incomingDetailsDialog')?.close());
  bindClick('#incomingDetailsScanBtn',()=>{if(activeIncomingDetailsId)openScan(activeIncomingDetailsId)});
  bindClick('#incomingDetailsEditBtn',()=>{const id=activeIncomingDetailsId;$('#incomingDetailsDialog')?.close();if(id)editRecord(id)});
  bindClick('#incomingDetailsDeleteBtn',()=>{const id=activeIncomingDetailsId;$('#incomingDetailsDialog')?.close();if(id)askDelete(id)});
  bindClick('#closeDialogBtn',()=>$('#recordDialog')?.close());
  bindClick('#cancelDialogBtn',()=>$('#recordDialog')?.close());
  bindClick('#cancelDeleteBtn',()=>$('#confirmDialog')?.close());
  bindClick('#confirmDeleteBtn',async()=>{if(deleteKind==='serviceman'){await removeServiceman(deleteTarget);servicemen=await getServicemen()}else{await removeRecord(deleteTarget);records=await getAll()}$('#confirmDialog')?.close();render()});
  bindInput('#incomingSearch',renderIncoming);
  bindInput('#outgoingSearch',renderOutgoing);
  bindChange('#registryFrom',renderRegistry);
  bindChange('#registryTo',renderRegistry);
  bindClick('#exportCsvBtn',exportCsv);
  bindClick('#printRegistryBtn',saveAndPrintRegistry);
  bindClick('#addServicemanBtn',()=>openServicemanForm());
  bindClick('#lookupPersonnelBtn',lookupPersonnel);
  bindClick('#addRelativeBtn',()=>addRelativeRow());
  bindClick('#addLastAllowanceRecipientBtn',()=>addRecipientRow('last'));
  bindClick('#addFiveMillionRecipientBtn',()=>addRecipientRow('five'));
  $$('.serviceman-tab').forEach(button=>button.addEventListener('click',()=>activateServicemanTab(button.dataset.smTab)));
  bindChange('#smExclusionBasis',updateBasisFieldLabels);
  bindChange('#smPersonalNumber',()=>{if($('#smPersonalNumber')?.value)lookupPersonnel()});
  bindClick('#downloadUnifiedTemplateBtn',downloadUnifiedMassTemplate);
  bindClick('#importUnifiedMassBtn',()=>$('#unifiedMassImportFile')?.click());
  bindChange('#unifiedMassImportFile',e=>{
    const file=e.target.files?.[0];
    importUnifiedMassWorkbook(file).finally(()=>{e.target.value=''});
  });
  bindClick('#runDiagnosticsBtn',()=>runApplicationDiagnostics(true));
  bindClick('#dismissGlobalErrorBtn',()=>{$('#globalErrorBanner').hidden=true});
  bindClick('#searchLegacyDatabasesBtn',searchLegacyDatabases);
  bindClick('#restoreBackupNativeBtn',restoreBackupNative);
  bindClick('#exportBackupBtn',createFullBackup);
  bindInput('#servicemanSearch',renderServicemen);
  bindClick('#refreshServicemenBtn',()=>refreshServicemenList());
  const servicemanForm=$('#servicemanForm');if(servicemanForm)servicemanForm.addEventListener('submit',submitServiceman);
  bindClick('#closeServicemanDialogBtn',()=>$('#servicemanDialog')?.close());
  bindClick('#cancelServicemanDialogBtn',()=>$('#servicemanDialog')?.close());
  bindClick('#exportServicemenExcelBtn',exportServicemenExcel);
  bindClick('#analyticsExportBtn',exportServicemenExcel);
  bindClick('#openClearDatabaseBtn',openClearDatabaseDialog);
  bindClick('#closeClearDatabaseBtn',()=>$('#clearDatabaseDialog')?.close());
  bindClick('#cancelClearDatabaseBtn',()=>$('#clearDatabaseDialog')?.close());
  $$('input[name="clearDatabaseScope"]').forEach(el=>el.addEventListener('change',updateClearDatabaseDialog));
  bindInput('#clearDatabasePhrase',updateClearDatabaseDialog);
  bindClick('#confirmClearDatabaseBtn',confirmClearDatabase);
  await runApplicationDiagnostics(false);
});
