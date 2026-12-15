"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),vm=require("node:vm");
class Element{
 constructor(){this.value="";this.hidden=false;this.disabled=false;this.checked=false;this.attributes={};this.handlers={};this.innerHTML="";this.textContent="";this.dataset={};this.style={};const classes=new Set();this.classList={toggle:(name,on)=>{if(on===undefined)on=!classes.has(name);if(on)classes.add(name);else classes.delete(name);},add:(...names)=>names.forEach(name=>classes.add(name)),remove:(...names)=>names.forEach(name=>classes.delete(name)),contains:name=>classes.has(name)};}
 setAttribute(k,v){this.attributes[k]=v;} addEventListener(k,v){this.handlers[k]=v;} querySelectorAll(){return [];} querySelector(){return null;}
 getBoundingClientRect(){return {left:500,top:200,bottom:220,width:256,height:150};} contains(target){return target===this;}
 setCustomValidity(value){this.validationMessage=value;} focus(){this.focused=true;} select(){this.selected=true;}
 showModal(){this.open=true;} close(){this.open=false;}
}
const elements=new Map(),node=id=>{if(!elements.has(id))elements.set(id,new Element());return elements.get(id);};
const idle={supported:true,protocol:4,credentials_supported:true,weekly_reset_days_supported:true,used_quota_edit_supported:true,host:{active:false,running:false},client:{active:false},egress:{supported:true,host:{active:false},selection:{mode:"local"}},credentials:[]};
const outgoing={id:"q1",kind:"quota",direction:"out",label:"Colleague <name>",enabled:true,expires_at:null,budget_nanos:10e9,period_cost_nanos:2e9,week_cost_nanos:3e9,weekly_reset:true,totals:{cost_nanos:4e9,input_tokens:1234,output_tokens:66,cached_input_tokens:500,missing_responses:1,unpriced_responses:2},daily:{}};
const incoming={id:"q2",kind:"quota",direction:"in",label:"Saved provider",snapshot:{...outgoing,weekly_reset:false,expires_at:Date.now()/1000+86400}};
const exitIncoming={id:"e1",kind:"exit",direction:"in",label:"Exit provider",snapshot:{expires_at:null,enabled:true,totals:{sent_bytes:30000,received_bytes:20000,requests:2},daily:{}}};
const host={...idle,host:{active:true,running:true},credentials:[outgoing,incoming,exitIncoming]};
const requests=[],pending=[],copies=[];let copied="",clipboardError=false,interval=null;
const documentEvents={};
const timeouts=new Map();let timeoutId=0;
const context={console,AbortController,Date,URL,Number,Set,Map,innerWidth:1360,innerHeight:960,addEventListener(){},document:{hidden:false,getElementById:node,addEventListener:(type,fn)=>{documentEvents[type]=fn;}},navigator:{clipboard:{writeText:async value=>{if(clipboardError)throw Error("clipboard unavailable");copied=value;copies.push(value);}}},setInterval:fn=>{interval=fn;return 1;},clearInterval:()=>{interval=null;},t:x=>x,
 fetch:async(url,options)=>{requests.push({url,data:options.body?JSON.parse(options.body):null});const r=await(pending.shift()||{status:200,data:idle});return {status:r.status,ok:r.status<400,json:async()=>r.data};}};
context.setTimeout=fn=>{timeouts.set(++timeoutId,fn);return timeoutId;};context.clearTimeout=id=>timeouts.delete(id);
let weeklyDropdownOpen=false;
context.CSS={supports:selector=>selector==="selector(select:open)"};
node("sharing-cards").querySelector=selector=>selector===".sharing-weekly-select:open"&&weeklyDropdownOpen?node("weekly-open"):null;
context.globalThis=context;vm.createContext(context);vm.runInContext(fs.readFileSync("packet_inspector/ui/sharing.js","utf8"),context);
const formMarkup=()=>node("quota-config").innerHTML+node("exit-config").innerHTML;
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const click=(target,dataset,button=new Element())=>{
 button.dataset=dataset;
 button.closest=selector=>node(dataset.id+selector);
 return node(target).handlers.click({target:{closest:()=>button}});
};
const submit=id=>node(id).handlers.submit({preventDefault(){}});

const borrowedStatus=(kind,id,enabled)=>{
 const row=node(kind+"-credential-rows").innerHTML.match(new RegExp('<tr[^>]*data-credential-id="'+id+'">([\\s\\S]*?)</tr>'))?.[1];assert.ok(row,"Borrowed credential must be shown");
 const status=row.match(/<td class="sharing-row-status"[^>]*>([\s\S]*?)<\/td>/)?.[1];assert.ok(status,"Borrowed credential must have a status cell");
 assert.match(status,new RegExp(`<button[^>]*class="sharing-status-button" data-action="use" data-id="${id}"[^>]*aria-pressed="${enabled}" aria-label="启用凭据" data-hint="${enabled?"停用":"启用"}"></button>`));
 assert.doesNotMatch(status,/\sdisabled(?:\s|>)/,"Active borrowed credentials must still be clickable");
 const actions=row.match(/<div class="sharing-row-actions">([\s\S]*?)<\/div>/)?.[1];assert.ok(actions);assert.doesNotMatch(actions,/data-action="use"|>使用中<|>使用</,"Actions must not repeat the status control");assert.match(actions,/data-action="delete"/);
};

const edit=(id,field)=>click("sharing-cards",{action:"field",id,field});
const save=()=>node("sharing-inline-editor").dataset.field==="expires_at"&&!node("sharing-inline-expiry-calendar").hidden?calendarClick("sharing-inline-expiry",{apply:"true"}):submit("sharing-inline-editor");
const cancel=()=>node("sharing-inline-cancel").handlers.click();
const deleteRow=id=>click("sharing-cards",{action:"delete",id});
const confirmDelete=()=>node("sharing-delete-confirm").handlers.click();
const weekly=(id,value,display=new Element())=>{const input=new Element();input.dataset={action:"weekly",id};input.value=String(value??"");input.parentElement={querySelector:selector=>selector===".sharing-weekly-value"?display:null};return node("sharing-cards").handlers.change({target:input});};
const day=value=>{const date=new Date(value);return new Date(date.getTime()-date.getTimezoneOffset()*60000).toISOString().slice(0,10);};
const deadline=value=>{const [year,month,date]=value.split("-").map(Number);return new Date(year,month-1,date+1).getTime()/1000;};
const noExpiry=(id,checked)=>{node(id+"-unlimited").checked=checked;return node(id+"-unlimited").handlers.change();};
const changeExpiry=(id,value,notify=true)=>{noExpiry(id,false);if(!notify){node(id+"-date").value=value;return;}if(id!=="sharing-inline-expiry"||node(id+"-calendar").hidden)openCalendar(id);calendarClick(id,{day:value});if(id!=="sharing-inline-expiry")calendarClick(id,{apply:"true"});};
const openCalendar=id=>node(id+"-date").handlers.click();
const calendarClick=(id,dataset)=>click(id+"-calendar",dataset);
const calendarKey=(id,key)=>node(id+"-calendar").handlers.keydown({key,preventDefault(){},stopPropagation(){}});
const dragNodes=new Map(),dragAnimations=[];
const rowOrder=kind=>[...node(kind+"-credential-rows").innerHTML.matchAll(/data-drag-id="([^"]+)"/g)].map(match=>match[1]);
const dragHandle=id=>{
 if(!dragNodes.has(id)){
  const handle=new Element(),row=new Element();handle.dataset.dragId=id;
  handle.closest=selector=>selector==="[data-drag-id]"?handle:selector==="tr"?row:null;
  row.querySelector=selector=>selector==="[data-drag-id]"?handle:null;
  row.closest=selector=>selector==="tr"?row:selector===".sharing-table-scroll"?row.parentElement?.scroller:null;
  row.getBoundingClientRect=()=>{const index=row.parentElement?.rows.indexOf(row)??0,top=200+index*40;return {left:500,top,bottom:top+40,width:356,height:40};};
  row.animate=(frames,options)=>{dragAnimations.push({id,frames,options});};
  Object.defineProperty(row,"nextElementSibling",{get(){const rows=row.parentElement.rows;return rows[rows.indexOf(row)+1]||null;}});
  dragNodes.set(id,{handle,row});
 }
 return dragNodes.get(id).handle;
};
const prepareDrag=kind=>{
 const body=node(kind+"-credential-rows");body.rows=rowOrder(kind).map(id=>{dragHandle(id);const row=dragNodes.get(id).row;row.parentElement=body;return row;});
 body.insertBefore=(row,before)=>{body.rows.splice(body.rows.indexOf(row),1);body.rows.splice(before?body.rows.indexOf(before):body.rows.length,0,row);};
 body.scroller=new Element();body.scroller.scrollTop=0;body.scroller.getBoundingClientRect=()=>({top:180,bottom:500});
 body.scroller.contains=target=>target===body||body.rows.some(row=>target===row||target===row.querySelector("[data-drag-id]"));
};
const dragEvent=(id,clientY=210)=>{const event={target:dragHandle(id),clientX:520,clientY,prevented:false,preventDefault(){this.prevented=true;},dataTransfer:{values:{},setData(type,value){this.values[type]=value;},setDragImage(element,x,y){event.image={element,x,y};}}};return event;};
const startDrag=id=>{
 const kind=["quota","exit"].find(kind=>rowOrder(kind).includes(id));prepareDrag(kind);
 const before=new Set(timeouts.keys()),event=dragEvent(id,dragNodes.get(id).row.getBoundingClientRect().top+10);node("sharing-cards").handlers.dragstart(event);
 for(const [key,callback] of [...timeouts])if(!before.has(key)){timeouts.delete(key);callback();}
 return event;
};
const visualOrder=kind=>node(kind+"-credential-rows").rows.map(row=>row.querySelector("[data-drag-id]").dataset.dragId);
(async()=>{
 context.InspectorSharing.setActive(true);await flush();assert.equal(node("sharing-cards").hidden,false);
 assert.match(node("quota-config").innerHTML,/<div class="sharing-weekly-row"><label for="quota-weekly">每周刷新<\/label><select/);
 assert.doesNotMatch(node("exit-config").innerHTML,/sharing-weekly-row/);
 assert.equal((node("quota-config").innerHTML.match(/<option value=/g)||[]).length,8);
 assert.match(node("quota-config").innerHTML,/<option value="" selected>不刷新<\/option>/);
 for(const kind of ["quota","exit"]){
  const id=kind+"-expiry",value=node(id).value,before=requests.length,delta=deadline(value)*1000-Date.now()-7*864e5;
  assert.ok(delta>-2000&&delta<25*3600000);assert.equal(node(id+"-date").value,value);assert.equal(node(id+"-display").textContent,value+" 24:00");assert.match(value,/^\d{4}-\d{2}-\d{2}$/);
  assert.equal(node(id+"-calendar").hidden,true);openCalendar(id);assert.equal(node(id+"-calendar").hidden,false);assert.equal(node(id+"-date").attributes["aria-expanded"],"true");assert.ok(new RegExp(`data-day="${value.slice(0,10)}"[^>]*aria-pressed="true"`).test(node(id+"-days").innerHTML),"The current date is marked in the calendar");
  openCalendar(id);assert.equal(node(id+"-calendar").hidden,true,"Clicking the same date trigger closes the calendar");assert.equal(node(id+"-date").attributes["aria-expanded"],"false");openCalendar(id);assert.equal(node(id+"-calendar").hidden,false,"A third click reopens the calendar");
  const month=node(id+"-month").textContent;calendarClick(id,{month:"1"});assert.notEqual(node(id+"-month").textContent,month);calendarClick(id,{month:"-1"});assert.equal(node(id+"-month").textContent,month);
  openCalendar(id);openCalendar(id);const following=new Date(value+"T12:00");following.setDate(following.getDate()+1);calendarKey(id,"ArrowRight");assert.ok(new RegExp(`data-day="${day(following.getTime())}"[^>]*tabindex="0"`).test(node(id+"-days").innerHTML),"Arrow keys move focus by one day");calendarKey(id,"Escape");assert.equal(node(id+"-calendar").hidden,true);assert.equal(node(id).value,value,"Browsing the calendar does not change the saved date");
  openCalendar(id);const pollingBefore=requests.length;await interval();assert.equal(requests.length,pollingBefore,"Polling pauses while choosing a date");openCalendar(id);assert.equal(node(id+"-calendar").hidden,true,"Clicking the same date field closes its calendar");
  openCalendar(id);calendarClick(id,{day:day(Date.now()-864e5)});assert.equal(node(id).value,value,"Days before the allowed range cannot be selected");assert.equal(node(id+"-calendar").hidden,false);
  noExpiry(id,true);assert.equal(node(id).value,"");assert.equal(node(id).dataset.unlimited,"true");assert.equal(node(id+"-date").disabled,false);assert.equal(node(id+"-unlimited").disabled,false);assert.equal(node(id+"-display").textContent,"无期限");assert.equal(node(id+"-calendar").hidden,true);
  openCalendar(id);calendarClick(id,{day:day(following.getTime())});assert.equal(node(id).dataset.unlimited,"true","Picking a day only changes the calendar draft");assert.equal(node(id+"-calendar").hidden,false);calendarClick(id,{apply:"true"});assert.equal(node(id).dataset.unlimited,"false");assert.equal(node(id+"-date").value,day(following.getTime()));assert.equal(node(id+"-calendar").hidden,true);assert.equal(node(id+"-display").textContent,day(following.getTime())+" 24:00");changeExpiry(id,value);noExpiry(id,true);
  noExpiry(id,false);assert.equal(node(id).value,value);assert.equal(node(id).dataset.unlimited,"false");assert.equal(node(id+"-date").disabled,false);
  openCalendar(id);calendarClick(id,{day:day(following.getTime())});calendarKey(id,"Escape");assert.equal(node(id).value,value,"Escape discards pending date changes");
  noExpiry(id,true);openCalendar(id);calendarClick(id,{day:day(following.getTime())});documentEvents.pointerdown({target:{closest:()=>null}});assert.equal(node(id).dataset.unlimited,"true");assert.equal(node(id+"-unlimited").checked,true,"Dismissing a finite draft restores the no-expiry checkbox");noExpiry(id,false);
  changeExpiry(id,day(Date.now()+10*864e5));assert.equal(node(id).value,day(Date.now()+10*864e5));assert.equal(requests.length,before,"Date selections only update the creation draft");
  changeExpiry(id,value);
 }
 assert.doesNotMatch(formMarkup(),/datetime-local|type="date"|data-action="expiry"|sharing-expiry-trigger|sharing-calendar-time|data-hour|-hours|-hour"/);assert.match(formMarkup(),/class="sharing-expiry-date"[^>]*aria-haspopup="dialog"/);assert.match(formMarkup(),/sharing-calendar-footer"><button[^>]*data-apply="true">确定<\/button><label class="sharing-expiry-unlimited"><input[^>]*type="checkbox" switch role="switch">无期限/);
 const initialRequests=requests.length;for(const name of ["sharing.js","index.html","sharing.css"])assert.doesNotMatch(fs.readFileSync("packet_inspector/ui/"+name,"utf8"),/sharing-billing|billing-help|sharing-credential-dialog|credential-edit-form|data-action="edit"|sharing-link|sharing-issued/);
 node("quota-label").value="draft";node("quota-budget").value="0.99";await submit("quota-issue");assert.equal(requests.length,initialRequests);assert.match(node("sharing-message").textContent,/1 到 1,000,000/);node("quota-budget").value="1";changeExpiry("quota-expiry",day(Date.now()-864e5),false);await submit("quota-issue");assert.equal(requests.length,initialRequests);assert.match(node("sharing-message").textContent,/至少为一天/);changeExpiry("quota-expiry","2027-02-30",false);await submit("quota-issue");assert.equal(requests.length,initialRequests);assert.match(node("sharing-message").textContent,/至少为一天/);changeExpiry("quota-expiry",day(Date.now()+7*864e5),false);
 assert.match(formMarkup(),/quota-issue/);assert.match(formMarkup(),/exit-issue/);assert.doesNotMatch(formMarkup(),/sharing-port|egress-port|Token 上限|binding-note|一张凭据仅供|sharing-service|暂停借出|恢复借出|额度方出口|data-action="provider"/);assert.doesNotMatch(formMarkup(),/sharing-card-note|每张额度凭据|每张出口凭据/);
 node("quota-label").value="Alice";node("quota-budget").value="10";node("quota-weekly").value="4";node("exit-label").value="Exit draft";await noExpiry("exit-expiry",true);
 let release;pending.push(new Promise(resolve=>{release=resolve;}));submit("quota-issue");submit("quota-issue");
 assert.equal(requests.filter(r=>r.data?.action==="credential_issue").length,1);assert.equal(node("quota-generate").attributes["aria-busy"],"true");
 const created=requests.at(-1).data;assert.equal(created.budget,"10");assert.equal(created.weekly_reset,true);assert.equal(created.weekly_reset_day,4);assert.ok(created.expires_at>Date.now()/1000+6*86400);assert.equal(created.expires_at,deadline(node("quota-expiry-date").value));assert.equal(new Date(created.expires_at*1000).getMinutes(),0);assert.equal(new Date(created.expires_at*1000).getHours(),0);assert.equal(created.expires_at%60,0);assert.equal("port" in created,false);assert.equal("token_limit" in created,false);assert.match(formMarkup(),/<label id="quota-budget-label" for="quota-budget">额度<\/label>/);assert.match(formMarkup(),/<span id="quota-budget-unit"[^>]*>美元<\/span>/);
 release({status:200,data:{...host,link:"codex-share://dummy-secret"}});await flush();assert.equal(copied,"codex-share://dummy-secret");assert.equal(copies.length,1);assert.equal(node("sharing-message").hidden,true);assert.equal(node("quota-generate").textContent,"已复制");assert.equal(timeouts.size,1);
 assert.equal(node("quota-label").value,"");assert.equal(node("quota-budget").value,"1");assert.equal(node("quota-weekly").value,"");assert.equal(node("quota-expiry").dataset.unlimited,"false");assert.equal(node("quota-expiry").disabled,false);assert.match(node("quota-expiry").value,/^\d{4}-\d{2}-\d{2}$/);assert.equal(node("exit-label").value,"Exit draft");assert.equal(node("exit-expiry").dataset.unlimited,"true");assert.equal(node("exit-expiry").disabled,false);
 pending.push({status:400,data:{error:"同类型凭据名称已存在，请使用其他名称。"}});await submit("exit-issue");assert.match(node("sharing-message").textContent,/同类型凭据名称已存在/);assert.equal(node("exit-label").value,"Exit draft");assert.equal(node("exit-expiry").dataset.unlimited,"true");assert.equal(node("exit-expiry").disabled,false);assert.equal(copied,"codex-share://dummy-secret");assert.equal(copies.length,1);
 pending.push({status:200,data:{...host,link:"codex-exit://dummy-exit-secret"}});await submit("exit-issue");assert.equal(node("exit-label").value,"");assert.equal(node("exit-expiry").dataset.unlimited,"false");assert.equal(node("exit-expiry").disabled,false);assert.equal(copied,"codex-exit://dummy-exit-secret");assert.equal(copies.length,2);assert.equal(node("sharing-message").hidden,true);assert.equal(node("exit-generate").textContent,"已复制");click("sharing-cards",{kind:"quota",view:"out"});
 clipboardError=true;node("quota-label").value="Clipboard failure";pending.push({status:200,data:{...host,link:"codex-share://copy-retry-secret"}});await submit("quota-issue");assert.equal(node("quota-label").value,"","A saved credential resets the form even if copying fails");assert.equal(copies.length,2);assert.match(node("sharing-message").textContent,/复制失败.*凭据.*重试/);assert.match(node("quota-credential-rows").innerHTML,/data-action="copy" data-id="q1"/);
 for(const element of elements.values())assert.doesNotMatch(element.innerHTML+element.textContent+element.value,/dummy-secret|dummy-exit-secret|copy-retry-secret/,"Credential secrets must never be displayed");
 const normalRow=node("quota-credential-rows").innerHTML;
 assert.doesNotMatch(normalRow,/data-hint="(?:复制凭据|删除凭据|点击修改|已过期)"/);
 assert.match(normalRow,/aria-label="复制凭据"/);assert.match(normalRow,/aria-label="删除凭据"/);
 clipboardError=false;pending.push({status:200,data:{...host,link:"codex-share://copy-retry-secret"}});await click("sharing-cards",{action:"copy",id:"q1"});assert.equal(requests.at(-1).data.action,"credential_copy");assert.equal(requests.at(-1).data.id,"q1");assert.equal(copied,"codex-share://copy-retry-secret");assert.equal(copies.length,3,"A row action copies exactly once");assert.equal(node("sharing-message").hidden,true);assert.equal(node("sharing-copy-q1").dataset.copied,"true");
 assert.match(node("quota-credential-rows").innerHTML,/data-copied="true" data-action="copy" data-id="q1"[^>]*aria-label="复制凭据">\s*<svg[^>]*aria-hidden="true"[^>]*>[\s\S]*?class="sharing-copy-check"/);
 assert.match(node("quota-credential-rows").innerHTML,/Colleague &lt;name&gt;/);assert.doesNotMatch(node("quota-credential-rows").innerHTML,/Colleague <name>/);assert.match(node("quota-credential-rows").innerHTML,/\$2\.00/);
 assert.deepEqual(Array.from(node("quota-table-head").innerHTML.matchAll(/<th\b[^>]*>([^<]+)<\/th>/g),match=>match[1]),["凭据名称","额度使用","累计用量","期限","每周刷新","状态","操作"]);assert.match(node("quota-credential-rows").innerHTML,/data-action="weekly" data-id="q1"[^>]*><option value="">不刷新<\/option><option value="0" selected>/);assert.match(node("quota-credential-rows").innerHTML,/<progress[^>]*max="10000000000" value="2000000000" data-full="false"/);
 assert.doesNotMatch(node("quota-credential-rows").innerHTML,/class="sharing-direction"/);assert.match(node("quota-credential-rows").innerHTML,/<td class="sharing-row-status"[^>]*>/);
 assert.equal(node("sharing-copy-q1").dataset.hint,"已复制，仅供一台机器使用");
 assert.match(node("quota-credential-rows").innerHTML,/data-hint="已复制，仅供一台机器使用"/);
 const quotaList=node("quota-credential-rows").innerHTML,exitList=node("exit-credential-rows").innerHTML;
 const beforeViewSwitch=requests.length;click("sharing-cards",{kind:"quota",view:"in"});assert.equal(node("quota-issue").hidden,true);assert.equal(node("quota-borrow").hidden,false);assert.equal(node("quota-activate").disabled,true);assert.notEqual(node("quota-credential-rows").innerHTML,quotaList);assert.equal(node("exit-credential-rows").innerHTML,exitList);assert.equal(node("quota-credential-count").textContent,"1");assert.equal(node("exit-credential-count").textContent,"0");assert.equal(requests.length,beforeViewSwitch,"Tabs only change the selected region's view");
 assert.match(node("quota-credential-rows").innerHTML,/Saved provider/);assert.doesNotMatch(node("quota-credential-rows").innerHTML,/Colleague &lt;name&gt;/);
 assert.match(node("quota-credential-rows").innerHTML,/data-action="weekly" data-id="q2"[^>]* disabled/);
 assert.doesNotMatch(node("quota-credential-rows").innerHTML,/class="sharing-direction"/);
 pending.push({status:200,data:{...host,credentials:[outgoing,{...incoming,snapshot:{...incoming.snapshot,weekly_reset:undefined}},exitIncoming]}});await interval();assert.match(node("quota-credential-rows").innerHTML,/<td class="sharing-weekly-cell"><small[^>]*>—<\/small><\/td>/);
 click("sharing-cards",{kind:"quota",view:"out"});pending.push({status:200,data:{...host,reload_required:true,host:{active:false,running:false},credentials:[{...outgoing,enabled:false},incoming,exitIncoming]}});await click("sharing-cards",{action:"toggle",id:"q1"});assert.equal(requests.at(-1).data.action,"credential_edit");assert.equal(requests.at(-1).data.id,"q1");assert.equal(requests.at(-1).data.enabled,false);assert.equal(node("sharing-message").hidden,true,"Disabling updates the state without a success toast");click("sharing-cards",{kind:"quota",view:"in"});assert.equal(node("quota-activate").disabled,false);
 const borrowing={...host,host:{active:false,running:false},client:{active:true,active_id:"q2"}};
 pending.push({status:200,data:{...borrowing,reload_required:true}});await click("sharing-cards",{action:"use",id:"q2"});await flush();assert.equal(requests.at(-1).data.id,"q2");assert.equal(requests.at(-1).data.action,"credential_use");assert.match(node("sharing-message").textContent,/重启/);assert.equal(node("quota-generate").disabled,true);
 borrowedStatus("quota","q2",true);
 const quotaSwitch=new Element();
 pending.push(new Promise(resolve=>{release=resolve;}));
 const disconnect=click("sharing-cards",{action:"use",id:"q2"},quotaSwitch);
 assert.equal(quotaSwitch.attributes["aria-pressed"],"false","The switch updates before the server replies");
 assert.equal(quotaSwitch.attributes["aria-busy"],"true");
 assert.deepEqual(requests.at(-1).data,{action:"client_disconnect"});
 release({status:400,data:{error:"synthetic quota stop failure"}});
 await disconnect;
 borrowedStatus("quota","q2",true);
 const localQuota={...borrowing,client:{active:false}};
 pending.push({status:200,data:localQuota});await click("sharing-cards",{action:"use",id:"q2"});assert.deepEqual(requests.at(-1).data,{action:"client_disconnect"});borrowedStatus("quota","q2",false);
 pending.push({status:400,data:{error:"synthetic quota start failure"}});await click("sharing-cards",{action:"use",id:"q2"});assert.deepEqual(requests.at(-1).data,{action:"credential_use",kind:"quota",id:"q2"});borrowedStatus("quota","q2",false);
 pending.push({status:200,data:borrowing});await click("sharing-cards",{action:"use",id:"q2"});borrowedStatus("quota","q2",true);
 click("sharing-cards",{kind:"exit",view:"in"});assert.match(node("exit-credential-rows").innerHTML,/Exit provider/);assert.equal(node("exit-activate").disabled,false,"Exit and quota sources stay independent");
 assert.deepEqual(Array.from(node("exit-table-head").innerHTML.matchAll(/<th\b[^>]*>([^<]+)<\/th>/g),match=>match[1]),["凭据名称","上传 / 下载流量","期限","最近连接","状态","操作"]);assert.doesNotMatch(node("exit-credential-rows").innerHTML,/<progress/);
 assert.doesNotMatch(node("exit-credential-rows").innerHTML,/class="sharing-direction"/);
 assert.doesNotMatch(formMarkup(),/exit-local|sharing-exit-source|>本机出口<\/button>/);
 borrowedStatus("exit","e1",false);
 const usingExit={...borrowing,egress:{...borrowing.egress,selection:{mode:"peer",active_id:"e1"}}};
 pending.push({status:200,data:usingExit});await click("sharing-cards",{action:"use",id:"e1"});
 assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_use",kind:"exit",id:"e1"}));
 borrowedStatus("exit","e1",true);
 assert.doesNotMatch(node("exit-credential-rows").innerHTML,/data-action="use" data-id="e1"[^>]*disabled/);
 pending.push({status:400,data:{error:"synthetic stop failure"}});await click("sharing-cards",{action:"use",id:"e1"});
 assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"egress_select",mode:"local"}));
 borrowedStatus("exit","e1",true);
 pending.push({status:200,data:borrowing});await click("sharing-cards",{action:"use",id:"e1"});
 assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"egress_select",mode:"local"}));
 borrowedStatus("exit","e1",false);
 assert.equal(node("quota-generate").disabled,true,"Stopping a borrowed exit preserves the active quota source");
 node("exit-borrow-link").value="codex-exit://private-value";node("exit-borrow-label").value="C";pending.push({status:200,data:borrowing});await submit("exit-borrow");assert.equal(requests.at(-1).data.kind,"exit");assert.equal(node("exit-borrow-link").value,"");
 node("quota-label").value="draft";const expiryDraft=day(Date.now()+10*864e5);changeExpiry("quota-expiry",expiryDraft);pending.push({status:200,data:host});await interval();assert.equal(node("quota-label").value,"draft","Polling preserves form drafts");assert.equal(node("quota-expiry").value,expiryDraft);assert.equal(node("quota-expiry-date").value,expiryDraft);
 const beforeWeeklyPolling=requests.length;weeklyDropdownOpen=true;await interval();assert.equal(requests.length,beforeWeeklyPolling,"Polling pauses while the weekly dropdown is open");weeklyDropdownOpen=false;
 let releaseWeeklyPoll;pending.push(new Promise(resolve=>{releaseWeeklyPoll=resolve;}));const weeklyPoll=interval();await flush();weeklyDropdownOpen=true;
 const listDuringPicker=node("quota-credential-rows").innerHTML;releaseWeeklyPoll({status:200,data:{...host,credentials:[{...outgoing,label:"Arrived during selection"},incoming,exitIncoming]}});await weeklyPoll;assert.equal(node("quota-credential-rows").innerHTML,listDuringPicker,"An in-flight refresh must not replace an open dropdown");
 weeklyDropdownOpen=false;pending.push({status:200,data:host});await interval();assert.equal(requests.length,beforeWeeklyPolling+2,"Polling resumes after the dropdown closes");
 click("sharing-cards",{kind:"quota",view:"out"});edit("q1","budget");assert.equal(node("sharing-inline-editor").hidden,false);assert.equal(node("sharing-inline-value").value,10);assert.equal(node("sharing-inline-value").type,"number");
 const beforePolling=requests.length;node("sharing-inline-value").value="25";await interval();assert.equal(requests.length,beforePolling,"Polling pauses while a field is being edited");assert.equal(node("sharing-inline-value").value,"25");
 pending.push({status:200,data:host});await save();assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_edit",id:"q1",budget:"25"}));assert.equal(node("sharing-inline-editor").hidden,true);
 const beforeFieldToggles=requests.length;
 for(const field of ["label","budget","used","expires_at"]){
  edit("q1",field);assert.equal(node("sharing-inline-editor").hidden,false);if(field!=="expires_at")node("sharing-inline-value").value="999";
  edit("q1",field);assert.equal(node("sharing-inline-editor").hidden,true,"Clicking an open field closes its editor");assert.equal(node("sharing-inline-expiry-calendar").hidden,true);
  edit("q1",field);assert.equal(node("sharing-inline-editor").hidden,false,"A third click reopens the field editor");if(field!=="expires_at")assert.notEqual(node("sharing-inline-value").value,"999","Closing discards the unsaved draft");cancel();
 }
 assert.equal(requests.length,beforeFieldToggles,"Toggling field editors sends no updates");
 edit("q1","label");assert.equal(node("sharing-inline-expiry-container").hidden,true);assert.equal(node("sharing-inline-expiry-date").disabled,true);assert.equal(node("sharing-inline-value").hidden,false);node("sharing-inline-value").value="  Renamed colleague  ";pending.push({status:400,data:{error:"同类型凭据名称已存在，请使用其他名称。"}});await save();assert.equal(node("sharing-inline-editor").hidden,false);assert.equal(node("sharing-inline-value").value,"  Renamed colleague  ");assert.match(node("sharing-inline-message").textContent,/同类型凭据名称已存在/);
 assert.equal(node("sharing-inline-expiry-date").disabled,true,"A failed name edit must keep hidden date fields outside native form validation");
 pending.push({status:200,data:host});await save();assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_edit",id:"q1",label:"Renamed colleague"}));
 edit("q1","expires_at");assert.equal(node("sharing-inline-expiry-container").hidden,false);assert.equal(node("sharing-inline-value").disabled,true);assert.equal(node("sharing-inline-value").hidden,true);assert.equal(node("sharing-inline-expiry-unlimited").checked,true);assert.equal(node("sharing-inline-expiry-calendar").hidden,false,"One click on a deadline opens the calendar");documentEvents.keydown({key:"Escape",preventDefault(){}});assert.equal(node("sharing-inline-editor").hidden,true,"Escape cancels the single expiry popup");assert.equal(node("sharing-inline-expiry-calendar").hidden,true);const changedExpiry=day(Date.now()+10*864e5);edit("q1","expires_at");changeExpiry("sharing-inline-expiry",changedExpiry);pending.push({status:400,data:{error:"synthetic expiry failure"}});await save();assert.equal(node("sharing-inline-expiry-calendar").hidden,false,"A failed save keeps the calendar open");assert.equal(node("sharing-calendar-message").textContent,"synthetic expiry failure");pending.push({status:200,data:host});await save();assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_edit",id:"q1",expires_at:deadline(changedExpiry)}));
 const beforeNoExpiry=requests.length;edit("q1","expires_at");await save();assert.equal(requests.length,beforeNoExpiry,"An unchanged unlimited deadline sends no edit");assert.equal(node("sharing-inline-editor").hidden,true);
 const finite={...host,credentials:[{...outgoing,expires_at:deadline(changedExpiry)},incoming,exitIncoming]};pending.push({status:200,data:finite});await interval();assert.ok(node("quota-credential-rows").innerHTML.includes(`>${changedExpiry}</button>`),"The list shows the selected date instead of the next midnight's date");edit("q1","expires_at");assert.equal(node("sharing-inline-expiry").value,changedExpiry);const unchangedMidnight=requests.length;await save();assert.equal(requests.length,unchangedMidnight,"Opening an end-of-day deadline does not change it");edit("q1","expires_at");noExpiry("sharing-inline-expiry",true);assert.equal(requests.length,beforeNoExpiry+1,"The unlimited checkbox waits for explicit confirmation");cancel();assert.equal(requests.length,beforeNoExpiry+1);edit("q1","expires_at");noExpiry("sharing-inline-expiry",true);pending.push({status:200,data:host});await save();assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_edit",id:"q1",expires_at:null}));
 for(let weekday=0;weekday<7;weekday++){
   const changed={...host,credentials:[{...outgoing,weekly_reset_day:weekday},incoming,exitIncoming]};
   const display=new Element();pending.push({status:200,data:changed});await weekly("q1",weekday,display);
   assert.equal(display.textContent,["周一","周二","周三","周四","周五","周六","周日"][weekday],"The visible label follows the native selection");
   assert.deepEqual(requests.at(-1).data,{action:"credential_edit",id:"q1",weekly_reset:true,weekly_reset_day:weekday});
   assert.ok(node("quota-credential-rows").innerHTML.includes(`<option value="${weekday}" selected>`));
 }
 const legacyWeekly={...host,weekly_reset_days_supported:undefined};pending.push({status:200,data:legacyWeekly});await interval();
 const beforeLegacy=requests.length,legacyDisplay=new Element();await weekly("q1",4,legacyDisplay);assert.equal(requests.length,beforeLegacy);assert.match(node("sharing-message").textContent,/不支持选择刷新日期/);assert.equal(legacyDisplay.textContent,"周一","Rejected selections restore the visible label");
 pending.push({status:200,data:legacyWeekly});await weekly("q1",0);assert.deepEqual(requests.at(-1).data,{action:"credential_edit",id:"q1",weekly_reset:true});
 pending.push({status:200,data:host});await interval();
 const noResetDisplay=new Element();pending.push({status:200,data:host});await weekly("q1",null,noResetDisplay);assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_edit",id:"q1",weekly_reset:false,weekly_reset_day:null}));assert.equal(noResetDisplay.textContent,"不刷新");
 let releaseWeeklySave;pending.push(new Promise(resolve=>{releaseWeeklySave=resolve;}));const savingDisplay=new Element(),savingWeekly=weekly("q1",2,savingDisplay);await flush();assert.equal(savingDisplay.textContent,"周三","A pending save immediately shows the selected day");releaseWeeklySave({status:400,data:{error:"共享操作失败。"}});await savingWeekly;assert.match(node("quota-credential-rows").innerHTML,/<span class="sharing-weekly-value" aria-hidden="true">周一<\/span>/,"A failed save restores the stored visible label");
 edit("q1","label");node("sharing-inline-value").value="unsaved";click("sharing-cards",{action:"weekly",id:"q1"});assert.equal(node("sharing-inline-editor").hidden,false,"Opening the weekday select leaves the change event to save the selected schedule");pending.push({status:400,data:{error:"共享操作失败。"}});await weekly("q1",null);assert.equal(node("sharing-inline-editor").hidden,true);assert.match(node("quota-credential-rows").innerHTML,/data-action="weekly" data-id="q1"[^>]*><option value="">不刷新<\/option><option value="0" selected>/,"A failed schedule edit restores the stored setting");
 const beforeCancel=requests.length;edit("q1","label");node("sharing-inline-value").value="discarded";cancel();assert.equal(requests.length,beforeCancel);assert.equal(node("sharing-inline-editor").hidden,true);
 edit("q1","budget");documentEvents.keydown({key:"Escape",preventDefault(){}});assert.equal(node("sharing-inline-editor").hidden,true);edit("q1","label");documentEvents.pointerdown({target:{closest:()=>null}});assert.equal(node("sharing-inline-editor").hidden,true);
 for(const field of ["budget","used","expires_at"]){edit("q2",field);assert.equal(node("sharing-inline-editor").hidden,true,"Incoming limits are controlled by the provider");}
 await weekly("q2",0);assert.equal(requests.length,beforeCancel);
 edit("q2","label");node("sharing-inline-value").value="Local alias";pending.push({status:200,data:host});await save();assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_edit",id:"q2",label:"Local alias"}));
 assert.doesNotMatch(node("quota-credential-rows").innerHTML,/data-action="reset"/);
 assert.match(node("quota-credential-rows").innerHTML,/data-field="used" data-id="q1"/);
 edit("q1","used");assert.equal(node("sharing-inline-value").value,2);assert.equal(node("sharing-inline-value").min,"0");assert.match(node("sharing-inline-label").textContent,/已用额度.*美元/);
 const beforeInvalidUsed=requests.length;
 for(const value of ["-1","","nan","1000001"]){node("sharing-inline-value").value=value;await save();assert.equal(requests.length,beforeInvalidUsed);assert.match(node("sharing-inline-message").textContent,/已用额度应为 0/);}
 node("sharing-inline-value").value="1.25";pending.push({status:200,data:{...host,credentials:[{...outgoing,period_cost_nanos:1.25e9},incoming,exitIncoming]}});await save();assert.deepEqual(requests.at(-1).data,{action:"credential_edit",id:"q1",used:"1.25"});assert.equal(node("sharing-inline-editor").hidden,true);assert.match(node("quota-credential-rows").innerHTML,/<progress[^>]*value="1250000000"/);
 const beforeUsedNoChange=requests.length;edit("q1","used");await save();assert.equal(requests.length,beforeUsedNoChange);
 edit("q1","used");node("sharing-inline-value").value="0";pending.push({status:200,data:{...host,credentials:[{...outgoing,period_cost_nanos:0},incoming,exitIncoming]}});await save();assert.equal(requests.at(-1).data.used,"0");assert.match(node("quota-credential-rows").innerHTML,/<progress[^>]*value="0"/);
 pending.push({status:200,data:{...host,used_quota_edit_supported:undefined}});await interval();const beforeLegacyUsed=requests.length;edit("q1","used");assert.equal(requests.length,beforeLegacyUsed);assert.equal(node("sharing-inline-editor").hidden,true);assert.match(node("sharing-message").textContent,/不支持修改已用额度/);
 pending.push({status:200,data:host});await interval();
 pending.push({status:200,data:{...host,host:{active:false,running:false}}});await interval();assert.match(node("quota-credential-rows").innerHTML,/data-action="toggle"[^>]*data-hint="启用"/,"A stopped channel is shown as disabled even if its saved flag is true");pending.push({status:200,data:{...host,reload_required:true}});await click("sharing-cards",{action:"toggle",id:"q1"});assert.equal(requests.at(-1).data.enabled,true,"Enable opens the channel even if its saved flag was already true");assert.equal(node("sharing-message").hidden,true,"Enabling does not show a success or reload toast");
 const lendingSwitch=new Element();
 pending.push(new Promise(resolve=>{release=resolve;}));
 const stopLending=click("sharing-cards",{action:"toggle",id:"q1"},lendingSwitch);
 assert.equal(lendingSwitch.attributes["aria-pressed"],"false");
 assert.equal(lendingSwitch.disabled,true);
 const inFlightRequests=requests.length;
 await interval();
 await click("sharing-cards",{action:"toggle",id:"q1"});
 assert.equal(requests.length,inFlightRequests,"Polling and repeated clicks cannot race a pending switch");
 release({status:400,data:{error:"Toggle failed"}});
 await stopLending;
 assert.match(node("quota-credential-rows").innerHTML,/data-action="toggle" data-id="q1"[^>]*aria-pressed="true"/);
 assert.equal(node("sharing-message").hidden,false);assert.equal(node("sharing-message").textContent,"Toggle failed");
 const before=requests.length;pending.push({status:400,data:{error:"此凭据的本期额度已用完。"}});await click("sharing-cards",{action:"use",id:"q2"});assert.equal(requests.length,before+1);assert.match(node("sharing-message").textContent,/额度已用完/);
 const legacyDate=new Date(Date.now()+3600000);legacyDate.setMinutes(17,23,0);const legacyExpiry=legacyDate.getTime()/1000,legacy={...host,credentials:[{...outgoing,expires_at:legacyExpiry,budget_nanos:10000000}]};pending.push({status:200,data:legacy});await interval();edit("q1","expires_at");assert.equal(node("sharing-inline-expiry").value,day(legacyExpiry*1000));assert.equal(node("sharing-inline-expiry-display").textContent,day(legacyExpiry*1000)+" "+String(legacyDate.getHours()).padStart(2,"0")+":17","Existing non-midnight deadlines retain their actual time");const unchangedRequests=requests.length;assert.equal(node("sharing-inline-expiry-calendar").hidden,false);calendarKey("sharing-inline-expiry","Escape");edit("q1","expires_at");noExpiry("sharing-inline-expiry",true);noExpiry("sharing-inline-expiry",false);await save();assert.equal(requests.length,unchangedRequests,"An untouched legacy deadline preserves its original hour, minutes, and seconds without a request");
 edit("q1","label");node("sharing-inline-value").value="Legacy alias";pending.push({status:200,data:legacy});await save();assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_edit",id:"q1",label:"Legacy alias"}),"Unrelated updates must not submit legacy budget or expiry");
 edit("q1","budget");assert.equal(node("sharing-inline-value").value,0.01);const legacyRequests=requests.length;await save();assert.equal(requests.length,legacyRequests);edit("q1","budget");node("sharing-inline-value").value="0.50";await save();assert.equal(requests.length,legacyRequests);assert.equal(node("sharing-inline-editor").hidden,false);assert.match(node("sharing-inline-message").textContent,/1 到 1,000,000/);cancel();
 edit("q1","expires_at");calendarClick("sharing-inline-expiry",{day:day(Date.now()-864e5)});assert.equal(node("sharing-inline-expiry").value,day(legacyExpiry*1000),"Past dates cannot replace an existing deadline");await save();assert.equal(requests.length,legacyRequests);
 const laterDate=new Date(Date.now()+10*864e5);laterDate.setHours(13,17,23,0);const laterDay=day(laterDate.getTime()),laterState={...host,credentials:[{...outgoing,expires_at:laterDate.getTime()/1000}]};pending.push({status:200,data:laterState});await interval();edit("q1","expires_at");changeExpiry("sharing-inline-expiry",laterDay);pending.push({status:200,data:host});await save();assert.equal(requests.at(-1).data.expires_at,deadline(laterDay),"Explicitly selecting a legacy date normalizes its deadline to that day's end");
 for(const [used,limit,bar] of [[0,10e9,/value="0" data-full="false"/],[12e9,10e9,/value="10000000000" data-full="true"/],[2e9,0,null],[2e9,undefined,null],[undefined,10e9,null]]){pending.push({status:200,data:{...host,credentials:[{...outgoing,period_cost_nanos:used,budget_nanos:limit}]}});await interval();const html=node("quota-credential-rows").innerHTML;if(bar)assert.match(html,bar);else assert.doesNotMatch(html,/<progress/);if(limit===0)assert.match(html,/不限/);if(used===undefined||limit===undefined)assert.match(html,/—/);}
 pending.push({status:200,data:host});await interval();for(const [kind,view,id] of [["quota","out","q1"],["quota","in","q2"],["exit","in","e1"]]){click("sharing-cards",{kind,view});assert.match(node(kind+"-credential-rows").innerHTML,new RegExp(`data-action="delete" data-id="${id}"`));}click("sharing-cards",{kind:"quota",view:"out"});
 const beforeDelete=requests.length;await deleteRow("q1");assert.equal(node("sharing-delete-dialog").open,true);assert.equal(node("sharing-delete-cancel").focused,true);assert.match(node("sharing-delete-name").textContent,/Colleague <name>/);assert.match(node("sharing-delete-description").textContent,/失效.*用量/);await interval();assert.equal(requests.length,beforeDelete,"A confirmation must not delete or poll");node("sharing-delete-cancel").handlers.click();assert.equal(node("sharing-delete-dialog").open,false);assert.equal(requests.length,beforeDelete);
 click("sharing-cards",{kind:"quota",view:"in"});await deleteRow("q2");assert.match(node("sharing-delete-description").textContent,/不影响对方/);let escapePrevented=false;node("sharing-delete-dialog").handlers.cancel({preventDefault(){escapePrevented=true;}});assert.equal(escapePrevented,true);assert.equal(node("sharing-delete-dialog").open,false);assert.equal(requests.length,beforeDelete);click("sharing-cards",{kind:"quota",view:"out"});
 await deleteRow("q1");pending.push({status:400,data:{error:"凭据不存在。"}});await confirmDelete();assert.equal(node("sharing-delete-dialog").open,true);assert.equal(node("sharing-delete-message").textContent,"凭据不存在。");assert.equal(node("sharing-delete-cancel").disabled,false);assert.match(node("quota-credential-rows").innerHTML,/Colleague &lt;name&gt;/,"A failed deletion keeps the row");
 let finishDelete;pending.push(new Promise(resolve=>{finishDelete=resolve;}));const deleting=confirmDelete();await confirmDelete();assert.equal(requests.filter(row=>row.data?.action==="credential_delete").length,2,"A double click sends no extra delete");assert.equal(node("sharing-delete-cancel").disabled,true);node("sharing-delete-dialog").handlers.cancel({preventDefault(){}});assert.equal(node("sharing-delete-dialog").open,true,"Escape cannot interrupt an accepted deletion");assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_delete",id:"q1"}));finishDelete({status:200,data:{...host,credentials:[incoming,exitIncoming]}});await deleting;assert.equal(node("sharing-delete-dialog").open,false);assert.equal(node("sharing-message").textContent,"已删除凭据。");assert.doesNotMatch(node("quota-credential-rows").innerHTML,/Colleague/);
 pending.push({status:200,data:{...host,host:{running:false},client:{active:true,active_id:"q2"}}});await interval();click("sharing-cards",{kind:"quota",view:"in"});await deleteRow("q2");assert.match(node("sharing-delete-hint").textContent,/停止借用.*重启/);pending.push({status:200,data:{...idle,credentials:[exitIncoming],reload_required:true}});await confirmDelete();assert.match(node("sharing-message").textContent,/已删除凭据.*重启/);assert.equal(node("quota-empty").hidden,false);
 pending.push({status:200,data:{...idle,credentials:[exitIncoming],egress:{...idle.egress,selection:{mode:"peer",active_id:"e1"}}}});await interval();await deleteRow("e1");assert.match(node("sharing-delete-hint").textContent,/本机出口/);node("sharing-delete-cancel").handlers.click();
 pending.push({status:200,data:{...idle,credentials:[exitIncoming]}});await interval();assert.equal(node("quota-empty").hidden,false);assert.equal(node("exit-empty").hidden,true);assert.equal(node("quota-credential-rows").innerHTML,"");assert.match(node("exit-credential-rows").innerHTML,/Exit provider/);
 const exitOne={id:"e2",kind:"exit",direction:"out",label:"test",enabled:false,expires_at:null,totals:{}},exitTwo={...exitOne,id:"e3",label:"other",enabled:true};
 const namedState={...host,credentials:[outgoing,incoming,exitIncoming,exitOne,exitTwo]};pending.push({status:200,data:namedState});await interval();
 const beforeDuplicate=requests.length;for(const [kind,name] of [["quota","  COLLEAGUE <NAME>  "],["exit","  TEST  "]]){node(kind+"-label").value=name;await submit(kind+"-issue");assert.equal(requests.length,beforeDuplicate,"Duplicate names must be rejected before contacting an older backend");assert.match(node("sharing-message").textContent,/同类型凭据名称已存在/);assert.equal(node(kind+"-label").value,name);}
 click("sharing-cards",{kind:"exit",view:"out"});edit("e3","label");node("sharing-inline-value").value=" TEST ";await save();assert.equal(requests.length,beforeDuplicate);assert.match(node("sharing-inline-message").textContent,/同类型凭据名称已存在/);assert.equal(node("sharing-inline-editor").hidden,false);cancel();
 edit("e3","label");await save();assert.equal(requests.length,beforeDuplicate,"An unchanged name does not send an edit");assert.equal(node("sharing-inline-editor").hidden,true);
 node("quota-label").value="test";pending.push({status:200,data:namedState});await submit("quota-issue");assert.equal(requests.length,beforeDuplicate+1,"Different credential types may share a name");assert.equal(requests.at(-1).data.kind,"quota");
 await deleteRow("e2");pending.push({status:400,data:{error:"invalid sharing action"}});await confirmDelete();assert.equal(node("sharing-delete-dialog").open,true);assert.match(node("sharing-delete-message").textContent,/当前后台不支持删除凭据.*更新软件/);assert.doesNotMatch(node("sharing-delete-message").textContent,/invalid sharing action/);assert.match(node("exit-credential-rows").innerHTML,/data-id="e2"/);node("sharing-delete-cancel").handlers.click();
 const newlyGenerated={...outgoing,id:"q5",label:"Newly generated"},generatedState={...namedState,credentials:[...namedState.credentials,newlyGenerated]};
 click("sharing-cards",{kind:"quota",view:"out"});node("quota-label").value="Newly generated";node("quota-budget").value="1";changeExpiry("quota-expiry",day(Date.now()+7*864e5));
 pending.push({status:200,data:{...generatedState,issued_id:"q5",link:"codex-share://fresh-synthetic"}});await submit("quota-issue");assert.match(node("quota-credential-rows").innerHTML,/<tr class="sharing-recent" data-credential-id="q5">/);
 pending.push({status:200,data:generatedState});await interval();assert.match(node("quota-credential-rows").innerHTML,/<tr class="sharing-recent" data-credential-id="q5">/,"Polling must preserve the success highlight");
 const savedHighlight={...generatedState,host:{active:false,running:false},client:{active:true,active_id:"q2"}};click("sharing-cards",{kind:"quota",view:"in"});node("quota-borrow-label").value="Saved provider";node("quota-borrow-link").value="codex-share://saved-synthetic";pending.push({status:200,data:savedHighlight});await submit("quota-borrow");assert.match(node("quota-credential-rows").innerHTML,/<tr class="current sharing-recent" data-credential-id="q2">/);
 // Only the success marker is removed; the active credential remains active.
 for(const callback of [...timeouts.values()])callback();
 assert.equal(node("sharing-copy-q1").dataset.hint,undefined);
 assert.equal(node("quota-generate").dataset.hint,undefined);
 pending.push({status:200,data:savedHighlight});await interval();assert.match(node("quota-credential-rows").innerHTML,/<tr class="current" data-credential-id="q2">/);assert.doesNotMatch(node("quota-credential-rows").innerHTML,/sharing-recent/);
 pending.push({status:200,data:namedState});await interval();
 const otherQuota={...outgoing,id:"q3",label:"Second"},thirdQuota={...outgoing,id:"q4",label:"Third"},dragState={...namedState,credentials:[outgoing,otherQuota,thirdQuota,incoming,exitIncoming,exitOne,exitTwo]};
 const sortedState=ids=>({...dragState,credentials:[...ids.map(id=>dragState.credentials.find(row=>row.id===id)),...dragState.credentials.filter(row=>row.kind!=="quota"||row.direction!=="out")]});
 pending.push({status:200,data:dragState});await interval();click("sharing-cards",{kind:"quota",view:"out"});assert.deepEqual(rowOrder("quota"),["q1","q3","q4"]);assert.match(node("quota-credential-rows").innerHTML,/draggable="true"/);
 const beforeDrag=requests.length,started=startDrag("q1");assert.equal(started.prevented,false);assert.equal(started.dataTransfer.effectAllowed,"move");assert.equal(started.image.element,dragNodes.get("q1").row,"The drag preview must capture the complete credential row");assert.equal(started.dataTransfer.values["application/x-inspector-credential"],"q1");assert.equal(dragNodes.get("q1").row.classList.contains("sharing-dragging"),true);await interval();assert.equal(requests.length,beforeDrag,"Polling cannot replace rows while dragging");
 const over=dragEvent("q3",275);node("sharing-cards").handlers.dragover(over);assert.equal(over.prevented,true);assert.deepEqual(visualOrder("quota"),["q3","q1","q4"],"Other rows must give way during the drag");assert.equal(requests.length,beforeDrag,"Live movement does not save before drop");assert.ok(dragAnimations.length>0,"Displaced rows must animate to their new positions");pending.push({status:200,data:sortedState(["q3","q1","q4"])});await node("sharing-cards").handlers.drop(dragEvent("q3",275));assert.equal(JSON.stringify(requests.at(-1).data),JSON.stringify({action:"credential_reorder",id:"q1",target_id:"q4",after:false}));assert.deepEqual(rowOrder("quota"),["q3","q1","q4"]);assert.equal(dragNodes.get("q1").row.classList.contains("sharing-dragging"),false);
 pending.push({status:200,data:sortedState(["q3","q1","q4"])});await interval();assert.deepEqual(rowOrder("quota"),["q3","q1","q4"],"Polling retains the saved order");
 const beforeReducedMotion=dragAnimations.length,beforeReducedRequests=requests.length;context.matchMedia=()=>({matches:true});startDrag("q1");node("sharing-cards").handlers.dragover(dragEvent("q3",210));assert.deepEqual(visualOrder("quota"),["q1","q3","q4"]);assert.equal(dragAnimations.length,beforeReducedMotion,"Reduced motion must retain live sorting without animations");node("sharing-cards").handlers.dragend();delete context.matchMedia;assert.equal(requests.length,beforeReducedRequests);assert.deepEqual(rowOrder("quota"),["q3","q1","q4"]);
 const beforeInvalidDrag=requests.length;startDrag("q1");const foreign=dragEvent("e2");node("sharing-cards").handlers.dragover(foreign);assert.equal(foreign.prevented,false);await node("sharing-cards").handlers.drop(foreign);assert.equal(requests.length,beforeInvalidDrag,"Rows cannot be dragged into another credential list");startDrag("q1");node("sharing-cards").handlers.dragend();assert.equal(requests.length,beforeInvalidDrag);assert.equal(dragNodes.get("q1").row.classList.contains("sharing-dragging"),false);
 startDrag("q4");pending.push({status:200,data:sortedState(["q4","q3","q1"])});await node("sharing-cards").handlers.drop(dragEvent("q3"));assert.equal(requests.at(-1).data.after,false);assert.deepEqual(rowOrder("quota"),["q4","q3","q1"]);
 let rejectOrder;pending.push(new Promise(resolve=>{rejectOrder=resolve;}));startDrag("q4");const savingOrder=node("sharing-cards").handlers.drop(dragEvent("q1",300));assert.deepEqual(rowOrder("quota"),["q3","q1","q4"],"The dropped row moves before the save finishes");assert.equal(node("quota-credential-rows").attributes["aria-busy"],"true");rejectOrder({status:400,data:{error:"invalid sharing action"}});await savingOrder;assert.deepEqual(rowOrder("quota"),["q4","q3","q1"],"A failed save restores the previous order");assert.match(node("sharing-message").textContent,/当前后台不支持凭据排序.*更新软件/);assert.equal(node("quota-credential-rows").attributes["aria-busy"],"false");
 pending.push({status:200,data:sortedState(["q4","q1","q3"])});await node("sharing-cards").handlers.keydown({target:dragHandle("q1"),altKey:true,key:"ArrowUp",preventDefault(){}});assert.deepEqual(rowOrder("quota"),["q4","q1","q3"]);assert.equal(requests.at(-1).data.target_id,"q3");assert.equal(requests.at(-1).data.after,false);const beforeNoOp=requests.length;await node("sharing-cards").handlers.keydown({target:dragHandle("q4"),altKey:true,key:"ArrowUp",preventDefault(){}});assert.equal(requests.length,beforeNoOp,"Moving the first row upward sends no request");
 click("sharing-cards",{kind:"quota",view:"in"});assert.equal(startDrag("q2").prevented,true,"A one-row list cannot start a reorder");click("sharing-cards",{kind:"exit",view:"out"});const exitSorted=sortedState(["q4","q1","q3"]);exitSorted.credentials=exitSorted.credentials.filter(row=>!["e2","e3"].includes(row.id)).concat([exitTwo,exitOne]);pending.push({status:200,data:exitSorted});await node("sharing-cards").handlers.keydown({target:dragHandle("e3"),altKey:true,key:"ArrowUp",preventDefault(){}});assert.deepEqual(rowOrder("exit"),["e3","e2"]);assert.equal(requests.at(-1).data.id,"e3");
 click("sharing-cards",{kind:"exit",view:"in"});await deleteRow("e1");context.InspectorSharing.setActive(false);assert.equal(node("sharing-delete-dialog").open,false);assert.equal(interval,null);
 pending.push({status:200,data:{...idle,protocol:3,credentials_supported:false}});context.InspectorSharing.setActive(true);await flush();assert.equal(node("sharing-cards").hidden,true);assert.match(node("sharing-message").textContent,/更新软件/);context.InspectorSharing.setActive(false);
 assert.doesNotMatch(fs.readFileSync("packet_inspector/ui/sharing.js","utf8"),/datetime-local|showPicker|sharing-inline-no-expiry/);
 assert.doesNotMatch(fs.readFileSync("packet_inspector/ui/sharing.js","utf8"),/localStorage|sessionStorage/);
 console.log(JSON.stringify({sharing_ui:"passed",checks:["two_resource_cards","split_credential_lists","independent_empty_states","reusable_credentials","history_selection","expiry_and_weekly_reset","live_usage","new_credential_highlight","editable_used_quota","privacy","confirmed_deletion","drag_order","whole_row_preview","live_drag_gap","reorder_failure_rollback","keyboard_order","old_backend_guard"]}));
})().catch(error=>{console.error(error);process.exitCode=1;});
