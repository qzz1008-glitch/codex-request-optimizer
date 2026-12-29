/* Exercise a real chart click, the workspace transition and the linked record with in-memory packets only. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch(_){console.log(JSON.stringify({skipped:'Playwright is not installed'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(process.platform==='win32'&&fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'No browser engine is installed'}));process.exit(0);}
const read=name=>fs.readFileSync(path.join(__dirname,'../packet_inspector/ui',name),'utf8');
let browser;
async function run(){
 browser=await chromium.launch({executablePath,headless:true});
 const page=await browser.newPage({viewport:{width:1280,height:830},reducedMotion:'no-preference'}),errors=[];
 page.setDefaultTimeout(4000);
 page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack.slice(0,400));});
 const html=read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link\b[^>]*>/g,'');
 await page.route('**/*',route=>route.request().isNavigationRequest()?route.fulfill({contentType:'text/html',body:html}):route.abort());
 await page.goto('http://trends.test/');
 for(const name of ['style.css','session_ui.css','sharing.css'])await page.addStyleTag({content:read(name)});
 for(const name of ['i18n.js','session_ui.js'])await page.addScriptTag({content:read(name)});
 await page.addScriptTag({content:read('app.js').replace('initializePage().catch(fail);','clearInterval(pollTimer);')});
 await page.evaluate(()=>{
   const now=Date.now()/1000,thread='thread-a',other='thread-b';
   const rows=Array.from({length:330},(_,n)=>({
     id:n.toString(16).padStart(32,'0'),created:now-30-n*15,thread_id:thread,method:'POST',state:'complete',status:200,
     is_compaction:n===180,path:n===180?'/responses/compact':'/responses',model:'test-'+n,details_evicted:n===180,
     usage_override_applied:n===22,
     decoded_bytes:900000,outbound_wire_bytes:n===180?850000:150000,upstream_usage:n===180?null:{input_tokens:n===22?87000:20000+n}
   }));
   const oldest=rows.at(-1).created;
   state.status={storage:{revision:1,oldest_created:oldest,count:rows.length},budget_bytes:1000000,profile:{active:true}};
   state.sessions=[thread,other];sessionMetadataAt=Date.now();
   sessionSummaries=[{thread_id:thread,title:'A',packet_count:rows.length,updated_at:now,in_flight:true},{thread_id:other,title:'B',packet_count:1,updated_at:now}];
   state.filters.thread='thread:'+other;state.filters.kind='generation';
   setFilterOptions('kind',[{value:'generation',label:'Generation'}]);
   window.fixture={rows,opened:[],queries:[],summaryCalls:0,bodyReads:0};
   api=tokenTrendView.services.api=async path=>{
     const {pathname,searchParams:q}=new URL(path,location.href);
     if(pathname==='/api/tray-status'){
       fixture.summaryCalls++;
       return {recorded_sessions:2,first_recorded_at:oldest,last_recorded_at:now,
         protected_requests:1234,compaction_samples:3,average_compact_input_tokens:146789.75};
     }
     if(pathname==='/api/packets'){
       fixture.queries.push(q.toString());
       const sorted=q.get('direction')==='asc'?rows.slice().reverse():rows;
       const start=q.has('after')?sorted.findIndex(p=>p.id===q.get('after'))+1:0;
       return sorted.slice(start).filter(p=>p.thread_id===q.get('thread')&&(!q.get('kind')||requestFilterKind(p)===q.get('kind'))).slice(0,Number(q.get('limit')));
     }
     if(pathname.endsWith('/token-window'))return {state:'unavailable'};
     if(pathname.endsWith('/export')){
       fixture.bodyReads++;
       return {view:{body:{input:[],model:rows.find(p=>pathname.endsWith(p.id+'/export')).model}}};
     }
     const item=rows.find(p=>pathname==='/api/packets/'+p.id);
     if(item){fixture.opened.push(item.model);return item;}
     throw Error('Unexpected API '+path);
   };
   tokenTrendView.refresh=async()=>{};
   tokenTrendView.packets=new Map(rows.map(p=>[p.id,p]));
   tokenTrendView.loadedBounds={since:oldest-1,before:null};tokenTrendView.boundsReady=true;tokenTrendView.oldestCreated=oldest;
 });
 await page.evaluate(()=>refreshRecordScope(state.status.storage));
 const footer=page.locator('.record-summary:not([inert]):visible > span');
 const recordsFooter=await footer.allTextContents();
 assert.equal(recordsFooter[1],'2 个会话');
 const integrated=await page.evaluate(async()=>{
   const storage=state.status.storage;
   storage.record_scope={...recordScope,recorded_sessions:5};
   storage.filter_options={kinds:['generation'],statuses:['http:200'],threads:[...state.sessions]};
   await refreshFilters();
   await refreshRecordScope(storage);
   renderStorageInfo();
   const result=[$('recorded-session-count').textContent,fixture.summaryCalls,state.filterOptions.statuses[0]];
   delete storage.filter_options;delete storage.record_scope;
   renderStorageInfo();
   return result;
 });
 assert.deepEqual(integrated,['5 个会话',1,'http:200'],'Inline statistics and filters do not need another request');
 const sidebarSettled=()=>page.waitForFunction(()=>!$('session-list').getAnimations({subtree:true}).some(a=>a instanceof CSSTransition));
 async function checkTrendLayout(){
   await page.waitForFunction(()=>workspaceView==='trends'&&$('token-trend-view').getBoundingClientRect().right<=innerWidth+1);
   await sidebarSettled();
   const layout=await page.evaluate(()=>{
     const rect=selector=>document.querySelector(selector).getBoundingClientRect();
     const sidebar=rect('.sessions-sidebar'),charts=rect('#trend-charts');
     const legend=rect('.trend-event-legend'),slider=rect('#trend-range-slider'),bar=rect('.trend-toolbar');
     const divider=getComputedStyle(document.querySelector('.trend-toolbar'));
     const plot=getComputedStyle($('trend-charts')),row=getComputedStyle($('session-list').querySelector('.session-item'));
     return {
       flat: [plot,row].every(style=>style.borderRadius==='0px'&&style.boxShadow==='none'),
       fullWidth: Math.abs(charts.left-sidebar.right)<=1&&Math.abs(charts.right-innerWidth)<=1,
       aboveCharts: bar.top===sidebar.top&&bar.bottom<=charts.top&&legend.bottom<=bar.bottom&&slider.bottom<=bar.bottom,
       sameLine: legend.right<=slider.left&&legend.bottom>slider.top&&slider.bottom>legend.top,
       insetDivider: divider.borderBlockEndWidth==='1px'&&bar.left>charts.left&&bar.right<charts.right&&
         Math.abs(legend.left-bar.left)<0.01&&Math.abs(slider.right-bar.right)<0.01
     };
   });
   assert.deepEqual(layout,{flat:true,fullWidth:true,aboveCharts:true,sameLine:true,insetDivider:true});
   const [active,idle]=await page.locator('#session-list .session-row').evaluateAll(rows=>rows.map(row=>{
     const panel=getComputedStyle(row,'::before');
     return [panel.backgroundImage,getComputedStyle(row.querySelector('.session-item')).backgroundImage,panel.bottom];
   }));
   assert.notEqual(active[0],'none','The active backdrop persists in trends');
   assert.equal(active[1],active[0],'The active tint covers both the row and its margins');
   assert.equal(active[2],'0px','The tint stops at the collapsed gap');
   assert.deepEqual(idle.slice(0,2),['none','none']);
 }
 async function clickPoint(key,n,mechanism){
   await page.click('#view-trends');
   await checkTrendLayout();
   const session=page.locator('#session-list .session-row[data-session="thread:thread-a"]');
   await session.locator('.session-id').waitFor({state:'hidden'});
   assert(await session.locator('[data-session-copy="id"]').isHidden());
   assert(await session.locator('.session-heading').isVisible());
   assert(await session.locator('.session-meta .session-meters').isVisible());
   assert(await session.locator('.session-updated').isVisible());
   const prior=await page.evaluate(()=>[state.filters.thread,state.selected,fixture.queries.length]);
   const selection='#session-list :is(.session-item.selected,[aria-current],.session-connections)';
   assert.equal(await page.locator(selection).count(),0,'The record selection stays out of trends');
   await session.locator('.session-item').hover();
   assert.notEqual(await session.getAttribute('data-trend-highlight'),null,'Hover still emphasizes the curve');
   await session.locator('.session-item').click();
   await page.locator('#session-search').hover();
   assert.equal(await session.getAttribute('data-trend-highlight'),null);
   assert.equal(await page.locator(selection).count(),0,'A one-off chart jump leaves no selected row');
   assert.deepEqual(await page.evaluate(()=>[state.filters.thread,state.selected,fixture.queries.length]),prior);
   assert.deepEqual(await footer.allTextContents(),['保护次数 1,234','平均上下文窗口 146,790 Token']);
   const legend=page.locator('#trend-event-'+mechanism),slider=page.locator('#trend-range-slider');
   await legend.click();
   const box=await slider.boundingBox(),thumb=await slider.evaluate(el=>parseFloat(el.style.getPropertyValue('--trend-thumb-width')));
   const center=box.x+box.width-thumb/2,mid=box.y+box.height/2;
   await page.mouse.move(center,mid);
   await page.mouse.down();
   await page.mouse.move(center-25,mid,{steps:5});
   await page.mouse.up();
   assert.ok(Number(await slider.inputValue())<.9);
   assert.equal(await page.evaluate(()=>tokenTrendView.eventKey()),mechanism);
   assert.equal(await legend.getAttribute('aria-pressed'),'true');
   await slider.press('End');
   await page.waitForFunction(()=>tokenTrendView.windowEnd===null);
   const {x,y}=await page.evaluate(({key,n})=>{
     tokenTrendView.render();
     const chart=tokenTrendView.charts.find(c=>c.key===key),p=chart.points.find(p=>p.packet.id===fixture.rows[n].id);
     if(!p)throw Error('Missing '+key+' point '+n+' of '+chart.points.length);
     const r=chart.svg.getBoundingClientRect();
     return {x:r.left+p.x*r.width/chart.bounds.width,y:r.top+p.y*r.height/chart.bounds.height};
   },{key,n});
   await page.mouse.move(x,y);
   assert.deepEqual(await page.evaluate(()=>({
     filter:tokenTrendView.eventKey(),
     hovered:tokenTrendView.charts.filter(c=>c.svg.querySelector('.trend-hover-node.highlighted')).map(c=>c.key),
     curves:tokenTrendView.charts.every(c=>getComputedStyle(c.svg.querySelector('.emphasized .trend-curve')).opacity==='1'),
     guide:!!$('trend-focus').querySelector('.trend-focus-line'),
     callouts:[...tokenTrendView.charts.map(c=>c.tooltip),$('trend-time-tooltip')].every(el=>!el.hidden)
   })),{filter:mechanism,hovered:key==='size'?['size']:['size','token'],curves:true,guide:true,callouts:true});
   await page.mouse.click(x,y);
   await page.waitForFunction(n=>workspaceView==='records'&&state.detail?.id===fixture.rows[n].id&&!state.listController,n);
   await session.locator('.session-id').waitFor({state:'visible'});
   assert.deepEqual(await footer.allTextContents(),recordsFooter);
   assert.deepEqual(await page.evaluate(()=>{
     const list=$('packet-list').getBoundingClientRect(),row=$('packet-rows').querySelector('tr.selected'),r=row.getBoundingClientRect();
     return [row.dataset.packetId===state.detail.id,r.top>=list.top&&r.bottom<=list.bottom,!$('packet-detail').hidden,
       $('session-list').querySelector('.session-item.selected')?.dataset.session,document.activeElement===row.querySelector('.packet-open')];
   }),[true,true,true,'thread:thread-a',true]);
 }
 await clickPoint('size',180,'compact');
 assert.deepEqual(await page.evaluate(()=>[state.filters.kind,$('filter-kind').value,state.packets.length,state.canLoadPrevious,fixture.queries.length]),['','',100,true,2]);
 await page.evaluate(()=>{$('packet-list').scrollTop=0;});
 await page.waitForFunction(()=>!state.listController&&state.packets.length===200);
 await page.evaluate(()=>{const list=$('packet-list');list.scrollTop=list.scrollHeight;});
 await page.waitForFunction(()=>!state.listController&&state.packets.length===300);
 assert.equal(await page.evaluate(()=>state.packets.every((p,n)=>p.id===fixture.rows[n+30].id)),true);
 await page.evaluate(()=>{
   state.sort='input_tokens';state.direction='asc';
   $('filter-kind').value='generation';syncPacketFilter($('filter-kind'));
 });
 await clickPoint('token',22,'predictive');
 assert.deepEqual(await page.evaluate(()=>[state.filters.kind,state.sort,state.packets.at(-1).id===state.selected,state.detail.model]),['generation','input_tokens',true,'test-22']);
 assert.deepEqual(await page.evaluate(()=>[fixture.bodyReads,requestBodyView]),[0,null],'Opening request information must not read the body');
 await page.evaluate(()=>showTab('tree'));
 assert.deepEqual(await page.evaluate(()=>[fixture.bodyReads,requestBodyView?.body.model]),[1,'test-22']);
 await page.evaluate(()=>showTab('headers'));
 await page.evaluate(()=>{$('packet-list').scrollTop=0;});
 await page.waitForFunction(()=>!state.listController&&state.packets.length===151);
 assert.equal(await page.evaluate(()=>state.packets.at(-1).id===state.selected&&state.packets[0].id===fixture.rows[179].id),true);
 assert.deepEqual(await page.evaluate(()=>fixture.opened),['test-180','test-22']);
 assert.equal(await page.evaluate(()=>fixture.summaryCalls),1);
 await sidebarSettled();
 const fade=await page.evaluate(()=>{
   const item=$('session-list').querySelector('.session-item.selected');
   const shadow=getComputedStyle(item).boxShadow;
   $('view-trends').click();
   const animations=item.getAnimations();
   const gap=item.closest('.session-items').getAnimations().find(a=>a.transitionProperty==='row-gap');
   return {startsSelected:shadow!=='none'&&getComputedStyle(item).boxShadow===shadow,
     synchronized:['box-shadow','color','background-color','border-top-color','border-top-left-radius','--session-wash'].every(property=>
       animations.some(a=>a.transitionProperty===property&&a.effect.getTiming().duration===gap?.effect.getTiming().duration))};
 });
 assert.deepEqual(fade,{startsSelected:true,synchronized:true},'The selection fades as the sidebar contracts');
 await checkTrendLayout();
 await page.fill('#session-search','THREAD-A');
 assert.deepEqual(await page.locator('#session-list .session-title').allTextContents(),['A'],'Search still matches a hidden session ID');
 await page.fill('#session-search','');
 assert.equal(await page.locator('#session-list .session-row').count(),2);
 await page.setViewportSize({width:1200,height:720});
 await page.evaluate(()=>{
   uiI18n.setLanguage('en',{persist:false});
   state.status.storage.count=0;
   renderRecordScope();
   setWorkspaceView('trends');
 });
 await checkTrendLayout();
 assert.deepEqual(await footer.allTextContents(),['Protection triggers 0','Avg. context window — Token']);
 assert.deepEqual(errors,[]);
 console.log(JSON.stringify({navigation:'passed'}));
}
run().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
