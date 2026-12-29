/* Synthetic-only contracts for the chart's data flow, cancellation and usage sources. */
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('packet_inspector/ui/app.js','utf8');
const classSource=source.slice(source.indexOf('function motionEnabled('),source.indexOf('function renderWindowState('))+
  source.slice(source.indexOf('function showLoading('),source.indexOf('function setText('))+
  source.slice(source.indexOf('function isTrendGeneration('),source.indexOf('tokenTrendView=new TokenTrendView('));
const helpers=source.split(/\r?\n/).filter(line=>/^function (tokenVersion|compressedBytes|originalBytes|uploadBytes|compact)\(/.test(line)).join('\n');
const sessionHelpers=fs.readFileSync('packet_inspector/ui/session_ui.js','utf8')+'\n'+source.slice(source.indexOf('function preserveSessionTitles('),source.indexOf('function purposeFromMetadata('));
const requestHelpers=source.slice(source.indexOf('function purposeFromMetadata('),source.indexOf('const dateFormat ='))+
  source.slice(source.indexOf('function hasModelTokenUsage('),source.indexOf('function requestKind('));
const usageHelpers=source.slice(source.indexOf('function overflowApplied('),source.indexOf('function listTokens('));
// Keep samples and viewports on one clock, including on slower CI runners.
const fixtureNow=Date.now();
class FixtureDate extends Date{static now(){return fixtureNow;}}
const context={Date:FixtureDate,Map,Set,AbortController,setTimeout,clearTimeout,URLSearchParams,document:{hidden:false},tokenVersion:null,t:text=>text};
vm.createContext(context);vm.runInContext(helpers+'\n'+sessionHelpers+'\n'+requestHelpers+'\n'+usageHelpers+'\n'+classSource+'\nglobalThis.View=TokenTrendView;globalThis.isGeneration=isTrendGeneration;',context);
const View=context.View,now=fixtureNow/1000,id=n=>n.toString(16).padStart(32,'0');
const packet=(n,extra={})=>({id:id(n),created:now-n,thread_id:'session-a',method:'POST',path:'/responses',state:'complete',status:200,...extra});
const estimate=input_tokens=>({state:'available',source:'codex_estimate',estimated:true,input_tokens});
let checks=0;
function test(name,fn){return Promise.resolve().then(fn).then(()=>{checks++;}).catch(error=>{error.message=name+': '+error.message;throw error;});}
function fixtureSessions(result) {
 const ids=new Set(Array.from((result.previewPackets||result.packets).values(),row=>row.thread_id).filter(Boolean));
 return Array.from(ids,id=>({thread_id:id,title:id,members:[{thread_id:id}]}));
}
function view(services={}) {
 const result=Object.create(View.prototype);
  Object.assign(result,{active:true,loading:false,hydrating:false,packets:new Map(),native:new Map(),hours:1,windowEnd:null,loadedBounds:{since:now-12*3600-1,before:null},requestBounds:null,windowTimer:null,oldestCreated:now-12*3600,boundsReady:true,revision:null,lastFull:0,query:'',error:false,limited:false,
  services:{api:async()=>[],status:()=>({storage:{revision:1,oldest_created:now-12*3600},trend_packets_supported:true}),sessions:()=>fixtureSessions(result),peek:()=>null,isGeneration:context.isGeneration,...services},
  render(){},hydrate(){},scheduleRender(){}});
 return result;
}
class Node {
 constructor(tag){this.tag=tag;this.attrs={};this.children=[];this.dataset={};this.textContent='';this.hidden=true;this.clientWidth=640;this.clientHeight=240;this.offsetWidth=260;this.offsetHeight=150;
  this.style={setProperty:(key,value)=>{this.style[key]=value;},removeProperty:key=>{delete this.style[key];}};this.events=new Map();
  this.classList={toggle:(key,on)=>{const names=new Set((this.attrs.class||'').split(' ').filter(Boolean));on?names.add(key):names.delete(key);this.attrs.class=[...names].join(' ');}};}
 setAttribute(key,value){this.attrs[key]=String(value);if(key.startsWith('data-'))this.dataset[key.slice(5).replace(/-([a-z])/g,(_,char)=>char.toUpperCase())]=String(value);}
 toggleAttribute(key,on){if(on)this.setAttribute(key,'');else delete this.attrs[key];}
 closest(selector){return selector==='.session-row'&&this.attrs.class==='session-row'?this:null;}
 matches(selector){return selector===':focus-visible'&&this.focusVisible===true;}
 addEventListener(type,callback,options){this.events.set(type,{callback,options});}
  append(...nodes){for(const node of nodes)for(const child of node.tag==='#fragment'?node.children:[node]){child.parentNode=this;this.children.push(child);}}
  remove(){if(this.parentNode)this.parentNode.children=this.parentNode.children.filter(child=>child!==this);this.parentNode=null;}
 prepend(node){this.children.unshift(node);}
 replaceChildren(...nodes){this.children=[];this.append(...nodes);}
 all(test){return this.children.flatMap(child=>[...(test(child)?[child]:[]),...child.all(test)]);}
 querySelectorAll(selector){
  if(selector==='.session-row')return this.all(node=>node.attrs.class==='session-row');
  if(selector==='.session-row[data-trend-series]')return this.all(node=>node.attrs.class==='session-row'&&Object.hasOwn(node.attrs,'data-trend-series'));
  return this.all(node=>node.attrs['data-series']!==undefined);
 }
 contains(node){return this===node||this.children.some(child=>child.contains(node));}
 getBoundingClientRect(){return {left:this.left||0,top:this.top||0,width:this.clientWidth,height:this.clientHeight};}
}
function rendered(rows,services={}){
 const ids=new Map(),html=fs.readFileSync('packet_inspector/ui/index.html','utf8'),frames=[],events=new Map();
 for(const match of html.matchAll(/<(\w+)\b[^>]*\bid="([^"]+)"[^>]*>/g))ids.set(match[2],new Node(match[1]));
 ids.get('trend-charts').clientHeight=512;ids.get('trend-focus').clientHeight=512;
 ids.get('trend-range-slider').clientWidth=180;
 ids.get('trend-time-axis').clientHeight=32;ids.get('trend-time-axis').top=480;
 for(const id of ['trend-size-tooltip','trend-tooltip']){ids.get(id).offsetWidth=150;ids.get(id).offsetHeight=30;}
 ids.get('trend-time-tooltip').offsetWidth=128;ids.get('trend-time-tooltip').offsetHeight=24;
 context.document={hidden:false,addEventListener:(type,handler)=>events.set(type,handler),createDocumentFragment:()=>new Node('#fragment'),createElementNS:(_,tag)=>new Node(tag),
  createTextNode:text=>{const node=new Node('#text');node.textContent=text;return node;},querySelectorAll:()=>[]};
 context.$=id=>ids.get(id);context.t=text=>text;context.nf=new Intl.NumberFormat('en-US');context.uiI18n={language:'en'};
 context.el=(tag,cls='',text='')=>{const node=new Node(tag);node.attrs.class=cls;node.textContent=text;return node;};
 context.reconcileContent=(target,fragment)=>target.replaceChildren(fragment);
 context.localStorage={getItem:()=>null,setItem(){}};
 context.ResizeObserver=class{constructor(callback){this.callback=callback;this.observed=[];}observe(node){this.observed.push(node);}};
 context.requestAnimationFrame=callback=>{frames.push(callback);return frames.length;};
 const result=new View(view(services).services);result.active=true;result.loadedBounds={since:now-12*3600-1,before:null};result.packets=new Map(rows.map(row=>[row.id,row]));
 if(!services.sessions)result.services.sessions=()=>fixtureSessions(result);
 for(const group of result.services.sessions()) {
  const row=context.el('div','session-row');
  row.setAttribute('data-session',group.thread_id==='group:other'?group.thread_id:'thread:'+group.thread_id);
  ids.get('session-list').append(row);
 }
 result.render();return {result,ids,frames,events};
}
function coloredRows(ids){return ids.get('session-list').querySelectorAll('.session-row[data-trend-series]');}
function highlightedRows(ids){return coloredRows(ids).filter(row=>Object.hasOwn(row.attrs,'data-trend-highlight'));}
function chartNodes(chart,cls){return chart.svg.all(node=>(node.attrs.class||'').split(' ').includes(cls));}
function focusLines(result){return chartNodes({svg:result.guide},'trend-focus-line');}
function nodeText(node){return node.textContent+node.children.map(nodeText).join(' ');}
function renderPeriod(result,start,end,activity=[]){
 const scale=View.compactTimeScale(start,end,activity);
 result.viewport=()=>({start,end,scale,startOffset:0,endOffset:scale.length,duration:scale.length});
 result.render();
 return chartNodes({svg:result.timeAxis},'trend-axis-label');
}
async function clocked(fn){
 const previous=context.Date;let current=now*1000;context.Date=class extends Date{static now(){return current;}};
 try{return await fn(delta=>{current+=delta;});}finally{context.Date=previous;}
}
function dualRows(){return [
 packet(101,{created:now-300,upstream_usage:{input_tokens:100},outbound_wire_bytes:100000}),
 packet(102,{created:now-200,usage_override_applied:true,usage_override_request_bytes:250000,outbound_wire_bytes:200000}),
 packet(103,{created:now-100,upstream_usage:{input_tokens:300},request_token_estimate:estimate(900),overflow_cache_hit:true,overflow_original_wire_bytes:400000,overflow_budget_bytes:350000,outbound_wire_bytes:300000}),
 packet(104,{created:now-50,is_compaction:true,outbound_wire_bytes:150000})];}
function idleRows(){return [12,1].flatMap((hours,chunk)=>Array.from({length:13},(_,index)=>packet(800+chunk*20+index,{
 created:now-hours*3600+index*300,upstream_usage:{input_tokens:100+index*100},outbound_wire_bytes:100000+index*10000
})));}
function crossingRows(){const start=now-12*3600;return [
 packet(1401,{created:start,native_retry_advised:true,upstream_usage:{input_tokens:100},outbound_wire_bytes:1000}),
 packet(1402,{created:start+9*3600,usage_override_applied:true,upstream_usage:{input_tokens:400},outbound_wire_bytes:4000}),
 packet(1403,{created:start-60,thread_id:'busy-session',state:'streaming',upstream_usage:{input_tokens:10},outbound_wire_bytes:100})];}
function eventRows(){return [
 packet(701,{usage_override_applied:true}),packet(702,{overflow_cache_hit:true,native_retry_advised:true}),
 packet(703,{thread_id:'session-b',native_retry_advised:true}),packet(704,{thread_id:'session-b',is_compaction:true}),
 packet(705),packet(706,{thread_id:'session-b',usage_override_applied:true,native_retry_advised:true})
].map((row,index)=>({...row,upstream_usage:{input_tokens:100+index*100},outbound_wire_bytes:100000+index*100000}));}
(async()=>{
 await test('a curve crossing the viewport stays visible with neither endpoint in view',()=>{
  const {result}=rendered(crossingRows()),start=now-12*3600;
  result.hours=3;result.windowEnd=start+6*3600;result.render();
  assert.equal(result.model().matched.length,1);
  for(const chart of result.charts){
   assert.equal(chart.empty.hidden,true);assert.equal(chart.points.length,0);
   assert.equal(chartNodes(chart,'trend-curve').length,1);assert.match(chartNodes(chart,'trend-curve')[0].attrs.d,/L/);
   assert.equal(chartNodes(chart,'trend-sample').length,0);assert.equal(chart.eventNodes.length,0);
   const [layer]=chartNodes(chart,'trend-series-line'),[clip]=chart.svg.all(node=>node.tag==='clipPath');
   assert.equal(layer.parentNode.attrs['clip-path'],`url(#${clip.attrs.id})`);
   assert.equal(Number(clip.children[0].attrs.x),chart.bounds.left);
   assert.equal(Number(clip.children[0].attrs.width),chart.bounds.width-chart.bounds.left-chart.bounds.right);
  }
 });
 await test('curves continue to viewport edges with one endpoint and never extend beyond the last request',()=>{
  const {result}=rendered(crossingRows()),start=now-12*3600;
  for(const [hours,end,visible] of [[3,start+3*3600,id(1401)],[4,start+10*3600,id(1402)]]){
   result.hours=hours;result.windowEnd=end;result.render();
   for(const chart of result.charts){
    assert.equal(chart.empty.hidden,true);assert.deepEqual(Array.from(chart.points,p=>p.packet.id),[visible]);
    assert.match(chartNodes(chart,'trend-curve')[0].attrs.d,/L/);assert.equal(chart.eventNodes.length,1);
   }
  }
  result.hours=1;result.windowEnd=null;result.render();
  assert.equal(result.model().matched.length,0);
  for(const chart of result.charts){assert.equal(chart.empty.hidden,false);assert.equal(chartNodes(chart,'trend-curve').length,0);}
 });
 await test('each metric keeps its closest known boundary values across missing samples',()=>{
  const rows=crossingRows(),start=now-12*3600;
  rows.push(packet(1404,{created:start+3600,outbound_wire_bytes:2000}),packet(1405,{created:start+8*3600,outbound_wire_bytes:3000}));
  const {result}=rendered(rows);result.hours=3;result.windowEnd=start+6*3600;result.render();
  assert.deepEqual(Array.from(result.charts[0].linePoints,p=>p.packet.id),[id(1404),id(1405)]);
  assert.deepEqual(Array.from(result.charts[1].linePoints,p=>p.packet.id),[id(1401),id(1402)]);
 });
 await test('a crossing curve can be highlighted without inventing request points or callouts',()=>{
  const {result,ids}=rendered(crossingRows()),start=now-12*3600;
  result.hours=3;result.windowEnd=start+6*3600;result.render();
  for(const chart of result.charts){
   const [a,b]=chart.linePoints,x=chart.bounds.x(start+4.5*3600),ratio=(x-a.x)/(b.x-a.x),y=a.y+(b.y-a.y)*ratio;
   chart.svg.onpointermove({clientX:x,clientY:y});assert.equal(result.hoverSeries,'session-a');assert.equal(result.hover,null);
   assert.equal(ids.get('trend-time-tooltip').hidden,true);assert.ok(result.charts.every(value=>value.tooltip.hidden));
   result.render();assert.equal(result.hoverSeries,'session-a');
   chart.svg.onpointermove({clientX:chart.bounds.left-10,clientY:y});assert.equal(result.hoverSeries,null);
  }
 });
 await test('size axis steps use decimal bytes and match the configured limit units',()=>{
  const scale=View.sizeScale(1000000);
  assert.equal(scale.step,200000);assert.equal(scale.max,1000000);
  const {result}=rendered([packet(700,{outbound_wire_bytes:250000})],{status:()=>({budget_bytes:1000000})});
  assert.ok(nodeText(chartNodes(result.charts[0],'trend-budget-label')[0]).includes('1.00 MB'));
  assert.ok(chartNodes(result.charts[0],'trend-axis-label').some(node=>nodeText(node)==='200 KB'));
 });
 await test('configured size limits remain visible above the data and at the axis maximum',()=>{
  for(const budget of [1000000,1048576])for(const rows of [[packet(701,{outbound_wire_bytes:100000,upstream_usage:{input_tokens:100}})],[]]){
   const {result}=rendered(rows,{status:()=>({storage:{revision:1,oldest_created:now-12*3600},budget_bytes:budget})}),[size,token]=result.charts;
   const [line]=chartNodes(size,'trend-budget-line'),[label]=chartNodes(size,'trend-budget-label');
   assert.equal(chartNodes(size,'trend-budget-line').length,1);assert.equal(chartNodes(token,'trend-budget-line').length,0);
   assert.equal(Number(line.attrs.x1),size.bounds.left);assert.equal(Number(line.attrs.x2),size.bounds.width-size.bounds.right);
   assert.equal(line.attrs.y1,line.attrs.y2);assert.ok(Number(line.attrs.y1)>=size.bounds.top&&Number(line.attrs.y1)<=size.bounds.height-size.bounds.bottom);
   assert.ok(Number(label.attrs.y)>=0);assert.ok(nodeText(label).includes(context.compact(budget)));
   assert.equal(chartNodes(size,'trend-budget')[0].attrs['pointer-events'],'none');
  }
 });
 await test('saved size limit changes redraw without packet changes or additional reads',async()=>{
  let budget=2000000,reads=0;
  const {result}=rendered([packet(702,{outbound_wire_bytes:1800000,upstream_usage:{input_tokens:100}})],{
   status:()=>({storage:{revision:1,oldest_created:now-12*3600},budget_bytes:budget}),api:async()=>{reads++;return[];}});
  const before=chartNodes(result.charts[0],'trend-budget-line')[0].attrs.y1,tokenPoints=Array.from(result.charts[1].points,point=>point.y);
  result.lastFull=context.Date.now();result.revision=1;budget=1000000;await result.refresh();
  assert.notEqual(chartNodes(result.charts[0],'trend-budget-line')[0].attrs.y1,before);
  assert.ok(nodeText(chartNodes(result.charts[0],'trend-budget-label')[0]).includes(context.compact(budget)));
  assert.deepEqual(Array.from(result.charts[1].points,point=>point.y),tokenPoints);assert.equal(reads,0);
 });
 await test('missing and invalid size limits do not create a guide or invalid coordinates',()=>{
  for(const budget of [undefined,null,0,-5,NaN,Infinity,'1000000']){
   const {result}=rendered([packet(703,{outbound_wire_bytes:100000,upstream_usage:{input_tokens:100}})],{status:()=>({budget_bytes:budget})});
   for(const chart of result.charts){assert.equal(chartNodes(chart,'trend-budget-line').length,0);assert.ok(chart.points.every(point=>Number.isFinite(point.x)&&Number.isFinite(point.y)));}
  }
 });
 await test('real usage wins over reported and native synthetic counts',()=>{
  assert.equal(View.input(packet(1,{upstream_usage:{input_tokens:12345},usage_override_applied:true,reported_usage:{input_tokens:500000}}),{state:'available',input_tokens:500000}),12345);
  assert.equal(View.input(packet(1,{usage_override_applied:true}),{state:'available',input_tokens:500000}),null);
 });
 await test('list, sort and trend tooltip use the final upstream count after overflow',()=>{
  const row=packet(51,{overflow_compaction_calls:1,usage_override_applied:true,upstream_usage:{input_tokens:81292},request_token_estimate:estimate(248652),outbound_wire_bytes:525140});
  vm.runInContext(source.slice(source.indexOf('function listTokens('),source.indexOf('function tokenDataLifetime(')),context);
  context.listTokenCells=new Map([[row.id,{textContent:'',dataset:{}}]]);context.setText=(node,text)=>{node.textContent=text;};
  context.renderListTokens(row);
  assert.equal(context.listTokenCells.get(row.id).textContent,'81,292');
  assert.equal(context.listTokenCells.get(row.id).dataset.hint,'');
  assert.equal(context.sortInputTokens(context.listTokens(row)),81292);
  const {result}=rendered([row]);
  assert.equal(result.charts[1].points[0].value,81292);
  result.hover=row.id;result.renderFocus();
  assert.deepEqual(result.charts[1].tooltip.children.map(n=>n.textContent),['输入 Token','81,292']);
  assert.equal(row.upstream_usage.input_tokens,81292);
 });
 await test('reused summaries ignore legacy estimates, the client signal and adjacent usage',()=>{
  const row=packet(52,{overflow_cache_hit:true,usage_override_applied:true,upstream_usage:{input_tokens:81292}});
  assert.equal(View.input(row,{state:'available',input_tokens:500000,source:'codex_history'}),81292);
  assert.equal(View.input(row,estimate(248652)),81292);
  const waiting=packet(53,{overflow_cache_hit:true,request_token_estimate:estimate(248652)});
  assert.equal(View.input(waiting,{state:'available',input_tokens:500000}),null);
  assert.equal(View.input(waiting,estimate(248652)),null);
  assert.equal(View.input(packet(54),estimate(248652)),null);
  const version=context.tokenVersion(waiting);
  waiting.upstream_usage={input_tokens:0};
  assert.notEqual(context.tokenVersion(waiting),version);
  assert.equal(View.input(waiting,null),0);
 });
 await test('native compaction contributes only explicitly captured input',()=>{
  const row=packet(55,{is_compaction:true,overflow_compaction_calls:1,upstream_usage:{input_tokens:12345}});
  assert.equal(context.sortInputTokens(context.listTokens(row)),12345);
  assert.equal(rendered([row]).result.charts[1].points[0].value,12345);
  delete row.upstream_usage;
  assert.equal(View.input(row,{state:'available',input_tokens:500000}),null);
 });
 await test('metadata-only records retain both charts and protection markers',()=>{
  const rows=[packet(601,{details_evicted:true,upstream_usage:{input_tokens:12345},outbound_wire_bytes:345678,
    usage_override_applied:true,overflow_cache_hit:true,request_token_estimate:estimate(23456)}),
    packet(602,{details_evicted:true,upstream_usage:{input_tokens:22345},outbound_wire_bytes:445678})];
  const {result}=rendered(rows);
  assert.equal(result.charts[0].points.length,2);
  assert.equal(result.charts[1].points.length,2);
  assert.equal(View.input(rows[0],null),12345);
  assert.deepEqual(Array.from(View.events(rows[0])),['predictive','overflow']);
 });
 await test('invalid and missing usage never becomes zero',()=>{
  for(const value of [-1,NaN,1.5,Number.MAX_SAFE_INTEGER+1])assert.equal(View.input(packet(1,{upstream_usage:{input_tokens:value}}),null),null);
  assert.equal(View.input(packet(1),{state:'available',input_tokens:0}),0);
  assert.equal(View.input(packet(1),{state:'pending',input_tokens:700}),null);
 });
 await test('all simultaneous mechanisms are preserved',()=>{
  const events=View.events(packet(1,{usage_override_applied:true,overflow_cache_hit:true,capacity_retry_count:3,is_compaction:true}));
  assert.deepEqual(Array.from(events),['predictive','overflow','retry','compact']);
  assert.ok(View.events(packet(1,{relay_error:'overflow_prepare_failed'})).includes('overflow'));
 });
 await test('automatic auxiliary requests do not distort session context',()=>{
  for(const kind of ['prewarm','title_generation','next_message_suggestion','ambient_suggestions','session_index','tool_search','image_analysis','image_generation','image_edit','other'])
   for(const field of ['request_kind','request_purpose','session_kind'])assert.equal(context.isGeneration(packet(1,{[field]:kind})),false);
  assert.equal(context.isGeneration(packet(1,{image_isolation_worker:true})),false);
  assert.equal(context.isGeneration(packet(1,{request_kind:'turn',session_kind:'subagent',request_purpose:'image_analysis'})),false);
  for(const kind of ['turn','generation','subagent'])assert.equal(context.isGeneration(packet(1,{request_kind:kind})),true);
  assert.equal(context.isGeneration(packet(1,{method:'GET'})),false);
  assert.equal(context.isGeneration(packet(1,{path:'/alpha/search'})),false);
  assert.equal(context.isGeneration(packet(1,{is_compaction:true})),false);
 });
  await test('both rendered charts and their legend contain only conversation and compaction requests',()=>{
   const rows=[packet(201,{request_kind:'turn',upstream_usage:{input_tokens:50},outbound_wire_bytes:1000}),
    packet(202,{is_compaction:true,request_kind:'compaction',outbound_wire_bytes:800}),
    packet(203,{thread_id:'image-first',request_kind:'image_analysis',session_kind:'image_analysis',request_purpose:'image_analysis',upstream_usage:{input_tokens:999999},outbound_wire_bytes:99999999}),
    packet(204,{thread_id:'image-second',image_isolation_worker:true,upstream_usage:{input_tokens:999999},outbound_wire_bytes:99999999}),
    packet(205,{thread_id:'title',request_kind:'title_generation',upstream_usage:{input_tokens:999999},outbound_wire_bytes:99999999}),
    packet(206,{thread_id:'recommendations',request_kind:'turn',session_kind:'ambient_suggestions',upstream_usage:{input_tokens:999999},outbound_wire_bytes:99999999})];
   const {result,ids}=rendered(rows),model=result.model();
   assert.deepEqual(Array.from(model.series,series=>series.id),['session-a']);
   assert.deepEqual(Array.from(model.series[0].points,point=>point.packet.id).sort(),[id(201),id(202)]);
   assert.ok(model.series[0].points.some(point=>point.events.includes('compact')));
   assert.ok(result.charts.every(chart=>chart.points.length>0&&chart.points.every(point=>point.series.id==='session-a')));
   assert.deepEqual(coloredRows(ids).map(node=>node.dataset.session),['thread:session-a']);
  });
  await test('auxiliary-only history produces no points or session colors',()=>{
   const {result,ids}=rendered(['image_analysis','title_generation','next_message_suggestion','ambient_suggestions','session_index','prewarm'].map((kind,i)=>
    packet(210+i,{thread_id:'auxiliary-'+i,request_kind:kind,upstream_usage:{input_tokens:100},outbound_wire_bytes:1000})));
   assert.equal(result.model().series.length,0);
   assert.ok(result.charts.every(chart=>chart.points.length===0));
   assert.equal(coloredRows(ids).length,0);
  });
 const olderTrend=packet(220,{thread_id:'older',created:now-4*3600,upstream_usage:{input_tokens:75},outbound_wire_bytes:1000});
 const recentTrend=packet(221,{thread_id:'recent',created:now-10,upstream_usage:{input_tokens:150},outbound_wire_bytes:2000});
 const bridgeTrend=packet(222,{thread_id:'bridge',created:now-11,upstream_usage:{input_tokens:175},outbound_wire_bytes:2500});
 const auxiliaryTrend=packet(223,{thread_id:'auxiliary',created:now-2*3600,request_kind:'image_analysis'});
 function sidebarTrendFixture() {
  const latest=[olderTrend,recentTrend,bridgeTrend,auxiliaryTrend];
  const rows=[...latest,{...bridgeTrend,id:id(224),created:now-3*3600,duration_ms:3*3600*1000}];
  const sessions=latest.map(request=>({thread_id:request.thread_id,title:request.thread_id,members:[request],latest_packet:request}));
  return rendered(rows,{sessions:()=>sessions,status:()=>({storage:{oldest_created:olderTrend.created,count:rows.length}})});
 }
 await test('the trend sidebar mutes sessions outside the view and keeps rows with requests or a visible curve',()=>{
  const {result,ids}=sidebarTrendFixture();
  const outside=()=>ids.get('session-list').children.filter(row=>Object.hasOwn(row.attrs,'data-trend-outside')).map(row=>row.dataset.session);
  assert.deepEqual(outside(),['thread:older','thread:auxiliary']);
  result.seek(.5);result.render();
  assert.deepEqual(outside(),['thread:older','thread:recent']);
  assert.deepEqual(coloredRows(ids).map(row=>row.dataset.session),['thread:bridge']);
  assert.ok(result.charts.every(chart=>chart.points.length===0&&chart.linePoints.length===2));
  result.loadedBounds={since:now-3600,before:null};result.render();
  assert.deepEqual(outside(),['thread:older']);
  result.cancelPending();
 });
 await test('opening a muted session centers older requests, respects the live edge and cancels an obsolete slide',()=>clocked(async advance=>{
  const {result}=sidebarTrendFixture(),slides=[];
  context.CSS={supports:()=>true};context.matchMedia=()=>({matches:true});
  context.document.startViewTransition=({types,update})=>{
   let finish;
   const slide={direction:types[0],update,finished:new Promise(resolve=>finish=resolve),skipTransition(){this.skipped=true;finish();}};
   slide.finish=finish;slides.push(slide);return slide;
  };
  const checkCenter=request=>{
   assert.equal(result.hours,1);
   for(const chart of result.charts) {
    const point=chart.points.find(point=>point.packet.id===request.id);
    assert.ok(point);
    assert.ok(Math.abs(point.x-(chart.bounds.left+chart.bounds.width-chart.bounds.right)/2)<1e-6);
   }
  };
  result.revealSession('thread:older');
  const stale=slides[0];assert.equal(stale.direction,'trend-earlier');
  result.seek(1);assert.equal(stale.skipped,true);stale.update();assert.equal(result.windowCenter,null);
  result.revealSession('thread:older');slides[1].update();slides[1].finish();await stale.finished;
  assert.ok(result.viewport().start<olderTrend.created);assert.ok(result.covers(result.loadedBounds));checkCenter(olderTrend);
  result.revealSession('thread:recent');assert.equal(slides[2].direction,'trend-later');
  slides[2].update();slides[2].finish();await slides[2].finished;
  assert.equal(result.viewport().end,now);assert.equal(result.viewport().duration,3600);
  assert.ok(result.covers(result.loadedBounds));
  for(const chart of result.charts) {
   assert.equal(chart.bounds.end,now);
   assert.equal(chart.bounds.axis.timeAt(1),now);
   assert.ok(chart.bounds.ticks.every(stamp=>stamp<=now));
   const fraction=chart.bounds.axis.fraction(recentTrend.created);
   assert.ok(fraction>.5&&fraction<=1);
   assert.ok(chart.points.some(point=>point.packet.id===recentTrend.id));
  }
  const elapsed=35*60;advance(elapsed*1000);
  result.render();assert.equal(result.viewport().end,now+elapsed);
  const end=result.viewport().endOffset;result.pan(-60);
  assert.ok(Math.abs(result.viewport().endOffset-end+60)<1e-6);
  result.pan(3600);assert.equal(result.viewport().end,now+elapsed);
  result.cancelPending();
 }));
 await test('scale includes all values',()=>{
  for(const n of [0,1,999,500000,10000000]){const scale=View.scale(n);assert.ok(scale.max>=n&&scale.step>0&&Number.isFinite(scale.max));}
 });
 await test('visible sessions use well separated colors that survive updates and search',()=>{
  const sample=(n,thread_id)=>packet(n,{thread_id,outbound_wire_bytes:10000,upstream_usage:{input_tokens:10000}});
  const rows=Array.from({length:7},(_,index)=>sample(100+index,'session-color-'+index));
  const {result,ids}=rendered(rows);
  const colors=()=>new Map(result.series.map(group=>[group.id,group.color]));
  const initial=colors(),labs=result.series.map(group=>View.seriesPalette[group.colorSlot].lab);
  assert.equal(new Set(initial.values()).size,7);
  for(const [index,[l,a,b]] of labs.entries())for(const [otherL,otherA,otherB] of labs.slice(0,index)) {
   assert.ok(Math.hypot(l-otherL,a-otherA,b-otherB)>.13,'Oklab color separation');
  }
  function luminance(color) {
   const linear=[1,3,5].map(offset=>Number.parseInt(color.slice(offset,offset+2),16)/255).map(channel=>
    channel<=.04045?channel/12.92:((channel+.055)/1.055)**2.4);
   return linear[0]*.2126+linear[1]*.7152+linear[2]*.0722;
  }
  for(const {color} of View.seriesPalette)assert.ok(1.05/(luminance(color)+.05)>=4.5,'light chart contrast');
  for(const {color} of View.darkSeriesPalette)assert.ok((luminance(color)+.05)/(luminance('#1b232e')+.05)>=4.5,'dark chart contrast');
  const chartSlots=new Map(result.series.map(group=>[group.id,group.colorSlot]));
  context.uiAppearance={dark:true};
  try {
   result.render();
   for(const group of result.series) {
    const slot=chartSlots.get(group.id);
    assert.equal(group.colorSlot,slot);
    assert.equal(group.color,View.darkSeriesPalette[slot].color);
   }
  } finally {
   delete context.uiAppearance;
   result.render();
  }
  for(const row of [sample(50,rows[6].thread_id),sample(49,'new-session-color')])result.packets.set(row.id,row);
  result.render();
  const refreshed=colors();
  assert.deepEqual(Array.from(result.series.slice(0,2),group=>group.id),['new-session-color',rows[6].thread_id]);
  for(const [id,color] of initial)assert.equal(refreshed.get(id),color);
  assert.equal(new Set(refreshed.values()).size,8);
  result.query=rows[6].thread_id;result.render();
  const color=initial.get(result.query);
  assert.equal(coloredRows(ids).length,1);assert.equal(coloredRows(ids)[0].style['--trend-series-color'],color);
  for(const chart of result.charts) {
   const curves=chartNodes(chart,'trend-curve');assert.equal(curves.length,1);assert.equal(curves[0].attrs.stroke,color);
  }
  result.query='';
  for(let index=0;index<12;index++) {
   const row=sample(20+index,'additional-session-'+index);result.packets.set(row.id,row);
  }
  result.render();
  const extended=colors();
  assert.equal(new Set(extended.values()).size,20);
  for(const [id,color] of refreshed)assert.equal(extended.get(id),color);
 });
 await test('model shares request times while preserving missing values and event-only compaction',()=>{
  const result=view({sessions:()=>[{thread_id:'session-a',title:'A',members:[{thread_id:'session-a'}]}]});
  result.packets=new Map([packet(3,{upstream_usage:{input_tokens:30}}),packet(2),packet(1,{is_compaction:true}),packet(4,{thread_id:null}),packet(5,{request_kind:'title_generation'})].map(p=>[p.id,p]));
  const model=result.model();assert.equal(model.series.length,1);assert.equal(model.unknown,1);
  assert.deepEqual(Array.from(model.visible[0].points,p=>p.input),[30,null,null]);
  assert.equal(model.visible[0].points[2].events[0],'compact');
  assert.equal(model.visible.length,model.matched.length);
  result.query='missing';assert.equal(result.model().matched.length,0);
 });
 await test('both charts use sidebar IDs, titles and associated request groups',()=>{
  context.sessionMetadataAt=1;
  context.state={sessions:['parent','child','standalone','summary-only','auto-title','']};
  context.sessionSummaries=[{thread_id:'parent',title:'Parent task'},
   {thread_id:'child',session_kind:'subagent',parent_thread_id:'parent',origin:{kind:'remote',address:'192.0.2.8'}},
   {thread_id:'standalone',title:'<b>First CLI input</b>',title_source:'input',has_conversation:true},
   {thread_id:'summary-only',has_conversation:true},
   {thread_id:'auto-title',session_kind:'title_generation',title:'Title task',has_conversation:true}];
  const rows=['parent','child','standalone','summary-only','auto-title','','chart-only'].map((thread_id,i)=>packet(i+1,{
   thread_id,upstream_usage:{input_tokens:100},outbound_wire_bytes:1000
  }));
  const {result,ids}=rendered(rows,{sessions:context.sessionGroups});
  const curves=()=>Array.from(result.series,series=>[series.id,series.title]).sort();
  const sidebar=()=>Array.from(context.sessionGroups(),group=>[group.thread_id,group.title]).filter(([id])=>id!=='group:other').sort();
  assert.deepEqual(curves(),sidebar());
  assert.ok(context.otherTaskSessions().some(row=>row.thread_id==='auto-title'));
  assert.deepEqual(Array.from(result.series.find(series=>series.id==='parent').points,point=>point.packet.thread_id),['child','parent']);
  for(const chart of result.charts)assert.deepEqual(chartNodes(chart,'trend-series-line').map(node=>node.dataset.series).sort(),['parent','standalone','summary-only']);
  assert.deepEqual(coloredRows(ids).map(row=>row.dataset.session).sort(),['thread:parent','thread:standalone','thread:summary-only']);
  for(const query of ['child','192.0.2.8']) {
   result.query=query;
   assert.deepEqual(Array.from(result.model().matched,series=>series.id),['parent']);
  }
  result.query='first cli input';
  assert.deepEqual(Array.from(result.model().matched,series=>series.id),['standalone']);
  result.query='';
  const standaloneColor=result.series.find(series=>series.id==='standalone').color;
  context.sessionSummaries[2].title='CLI session';
  delete context.sessionSummaries[2].title_source;
  result.render();
  assert.deepEqual(curves(),sidebar());
  assert.equal(result.series.find(series=>series.id==='standalone').color,standaloneColor);
  assert.deepEqual(coloredRows(ids).map(row=>row.dataset.session).sort(),['thread:parent','thread:standalone','thread:summary-only']);
 });
 await test('full snapshot pages without duplicates, and deltas stop on overlap',async()=>{
  const rows=Array.from({length:303},(_,i)=>packet(i+1)),queries=[];let revision=1;
  const result=view({status:()=>({storage:{revision,oldest_created:now-12*3600}}),api:async path=>{
   const query=new URL(path,'http://fixture').searchParams;queries.push(query);
   const after=query.get('after'),start=after?rows.findIndex(row=>row.id===after)+1:0;return rows.slice(start,start+300);
  }});
  await result.refresh();assert.equal(result.packets.size,303);assert.equal(queries.length,2);assert.equal(queries[1].get('after'),rows[299].id);
  await result.refresh();assert.equal(queries.length,2,'unchanged revision uses cached snapshot');
  revision++;rows.unshift(packet(1000,{created:now+1}));await result.refresh();assert.equal(queries.length,3);assert.equal(result.packets.size,304);
 });
 await test('stale in-flight requests are refreshed outside the newest page',async()=>{
  let revision=1,detail=0;
  const result=view({status:()=>({storage:{revision,oldest_created:now-12*3600}}),api:async path=>{
   if(path.includes('/api/packets/')){detail++;return packet(1,{state:'complete',upstream_usage:{input_tokens:80}});}
   return [packet(2)];
  }});
  await result.refresh();result.packets.set(id(1),packet(1,{state:'streaming'}));revision++;
  await result.refresh();assert.equal(detail,1);assert.equal(result.packets.get(id(1)).upstream_usage.input_tokens,80);
 });
 await test('failed snapshots retain the last good chart and can recover',async()=>{
  let failed=false,revision=1;
  const result=view({status:()=>({storage:{revision,oldest_created:now-12*3600}}),api:async()=>{if(failed==='timeout'){result.controller.abort();throw Error('timeout');}if(failed)throw Error('offline');return [packet(revision)];}});
  await result.refresh();failed=true;revision++;await result.refresh();assert.equal(result.error,true);assert.ok(result.packets.has(id(1)));
  failed='timeout';await result.refresh();assert.equal(result.error,true);assert.ok(result.packets.has(id(1)));
  failed=false;await result.refresh();assert.equal(result.error,false);assert.ok(result.packets.has(id(2)));
 });
 await test('canceled old loads cannot replace a newer snapshot',async()=>{
  const result=view({api:(_path,_data,signal)=>new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}))});
  const old=result.refresh(true);result.cancelPending();result.services.api=async()=>[packet(77)];
  await result.refresh(true);await old;assert.equal(result.packets.size,1);assert.ok(result.packets.has(id(77)));
 });
 await test('snapshot and metadata retention are bounded',async()=>{
  let n=0;
  const result=view({api:async path=>Array.from({length:Number(new URL(path,'http://fixture').searchParams.get('limit'))},()=>packet(++n,{created:now-n/2}))});
  await result.refresh();assert.equal(result.packets.size,20000);assert.equal(result.limited,true);assert.equal(result.segmented,true);
  assert.equal(result.covers(result.loadedBounds,{start:now-20001,end:now}),false);
 });
 await test('native backfill is bounded to two readers and eight jobs per pass',async()=>{
  let active=0,maximum=0,calls=0;
  const result=view({read:async()=>{active++;maximum=Math.max(maximum,active);calls++;await new Promise(resolve=>setImmediate(resolve));active--;return {state:'available',input_tokens:50};}});
  result.hydrate=View.prototype.hydrate;
  result.packets=new Map(Array.from({length:9},(_,i)=>{const p=packet(i+1);return [p.id,p];}));
  await result.hydrate();assert.equal(calls,8);assert.equal(maximum,2);
  await result.hydrate();assert.equal(calls,9);
  result.packets.set(id(50),packet(50,{usage_override_applied:true}));await result.hydrate();assert.equal(calls,9,'synthetic protection usage never triggers native backfill');
  for(const [i,kind] of ['image_analysis','next_message_suggestion','title_generation','session_index'].entries())
   result.packets.set(id(60+i),packet(60+i,{request_kind:kind}));
  await result.hydrate();assert.equal(calls,9,'auxiliary requests never trigger chart usage backfill');
 });
 await test('size curves use the request-list basis without fabricating missing values',()=>{
  assert.equal(View.size({overflow_original_wire_bytes:50,usage_override_request_bytes:40,outbound_wire_bytes:30}),50);
  assert.equal(View.size({usage_override_request_bytes:40,outbound_wire_bytes:30}),40);
  assert.equal(View.size({outbound_wire_bytes:0}),0);
  for(const value of [undefined,-1,1.5,NaN,Infinity])assert.equal(View.size({outbound_wire_bytes:value}),null);
  for(const value of [0,100,1000000,12000000]){const scale=View.sizeScale(value);assert.ok(scale.max>=value&&scale.step>=1&&Number.isFinite(scale.max));}
 });
 await test('two rendered metrics share time coordinates and bridge missing usage',()=>{
  const {result}=rendered(dualRows()),[size,token]=result.charts;
  assert.equal(result.resize.observed.length,2);
  assert.equal(size.bounds.start,token.bounds.start);assert.equal(size.bounds.end,token.bounds.end);
  assert.deepEqual(Array.from(size.points,p=>p.value),[100000,250000,400000,150000]);
  assert.deepEqual(Array.from(token.points,p=>p.value),[100,300]);
  for(const point of token.points)assert.equal(point.x,size.points.find(p=>p.packet.id===point.packet.id).x);
  for(const chart of result.charts){const path=chartNodes(chart,'trend-curve')[0].attrs.d;assert.equal((path.match(/M/g)||[]).length,1);assert.equal((path.match(/L/g)||[]).length,chart.points.length-1);assert.ok(!path.includes('NaN'));}
  assert.equal(chartNodes(size,'trend-axis-title')[0].textContent,'请求大小');
  assert.equal(chartNodes(token,'trend-axis-title')[0].textContent,'输入 Token');
 });
 await test('one adaptive bottom time axis aligns ticks with both equal-height metric panels',()=>{
  const {result}=rendered(dualRows());result.loadedBounds=null;result.render();
  const labels=chartNodes({svg:result.timeAxis},'trend-axis-label');
  assert.ok(labels.length>=3&&labels.length<=9);assert.ok(labels.every(label=>/^\d{2}\/\d{2} \d{2}:[0-5]0$/.test(label.textContent)));assert.equal(result.timeAxis.attrs.viewBox,'0 0 640 32');
  const [size,token]=result.charts;
  assert.equal(size.bounds.height-size.bounds.top-size.bounds.bottom,token.bounds.height-token.bounds.top-token.bounds.bottom);
  for(const chart of result.charts){
   assert.ok(chartNodes(chart,'trend-axis-label').every(label=>!label.textContent.includes(':')));
   const grids=chartNodes(chart,'trend-time-grid');assert.equal(grids.length,labels.length);
   for(let i=0;i<labels.length;i++){
    assert.equal(Number(labels[i].attrs.x),chart.bounds.x(Number(labels[i].dataset.time)));
    assert.equal(grids[i].attrs.x1,labels[i].attrs.x);assert.equal(grids[i].dataset.time,labels[i].dataset.time);
   }
  }
  const fine=View.timeTicks(now-3600,now,800),narrow=View.timeTicks(now-3600,now,300),distant=View.timeTicks(now-12*3600,now,800);
  assert.ok(fine.length>=6&&fine.length<=9);assert.ok(fine.slice(1).every((stamp,index)=>stamp-fine[index]===600));
  assert.ok(fine.some(stamp=>new Date(stamp*1000).getMinutes()!==0));
  for(const ticks of [narrow,distant]){assert.ok(ticks.length>=2&&ticks.length<=9);assert.ok(ticks.slice(1).every((stamp,index)=>stamp-ticks[index]>600));}
  for(const chart of result.charts)chart.plot.clientWidth=732;
  const start=new Date(2026,10,26,14,0,17).getTime()/1000;
  assert.equal(renderPeriod(result,start,start+3600).length,6);
 });
 await test('every tick contains a local date and minute on one row',()=>{
  const {result}=rendered([]),midnight=new Date(2026,10,27).getTime()/1000;
  context.uiI18n.language='zh';
  const labels=renderPeriod(result,midnight-1800,midnight+1800);
  assert.deepEqual(labels.map(node=>node.textContent),['11/26 23:40','11/27 00:00','11/27 00:20']);
  assert.equal(new Set(labels.map(node=>node.attrs.y)).size,1);
  const midnightLabel=labels[1];
  assert.equal(Number(midnightLabel.dataset.time),midnight);
  for(const chart of result.charts)assert.equal(Number(midnightLabel.attrs.x),chart.bounds.x(midnight));
  context.uiI18n.language='en';
  assert.deepEqual(renderPeriod(result,midnight-1800,midnight+1800).map(node=>node.textContent),['26/11 23:40','27/11 00:00','27/11 00:20']);
 });
 await test('folded intervals with non-minute endpoints keep dated minute labels at both sides of the gap',()=>{
  const {result}=rendered([]),start=new Date(2026,10,24,22,0,17).getTime()/1000;
  const resumed=new Date(2026,10,27,1,0,43).getTime()/1000,end=resumed+1800;
  const labels=renderPeriod(result,start,end,[[start,start+1800],[resumed,end]]);
  const {axis,x}=result.charts[0].bounds;
  assert.equal(axis.gaps.length,1);
  assert.equal(Number(labels[0].dataset.time),start);
  assert.equal(labels[0].textContent,'24/11 22:00');
  assert.ok(labels.some(node=>node.textContent.startsWith('27/11 ')));
  for(const label of labels){
   const stamp=Number(label.dataset.time);
   assert.match(label.textContent,/^(24|27)\/11 \d{2}:\d{2}$/);
   assert.ok(stamp<=axis.gaps[0].start||stamp>=axis.gaps[0].end);
   assert.equal(Number(label.attrs.x),x(stamp));
  }
 });
 await test('crowded folded ticks use the available plot width to avoid overlapping labels',()=>{
  const {result}=rendered([]),start=new Date(2026,10,24,18).getTime()/1000;
  for(const chart of result.charts)chart.plot.clientWidth=400;
  const requests=[25,26,27].map(day=>new Date(2026,10,day,8).getTime()/1000);
  const end=new Date(2026,10,27,18).getTime()/1000;
  const labels=renderPeriod(result,start,end,[[start,start+7200],...requests.slice(0,2).map(stamp=>[stamp,stamp]),[requests[2],end]]);
  assert.equal(labels[0].textContent,'24/11 18:00');
  assert.match(labels.at(-1).textContent,/^27\/11 \d{2}:\d{2}$/);
  assert.ok(labels.slice(1).every((node,index)=>Math.round(Number(node.attrs.x)-Number(labels[index].attrs.x))>=View.timeTickSpacing));
 });
 await test('dated ticks follow local time across a daylight-saving change',()=>{
  const previousZone=process.env.TZ;
  process.env.TZ='America/New_York';
  try{
   const {result}=rendered([]),start=new Date(2026,2,8).getTime()/1000,end=new Date(2026,2,8,5).getTime()/1000;
   const labels=renderPeriod(result,start,end);
   assert.deepEqual(labels.map(node=>node.textContent),['08/03 00:00','08/03 01:00','08/03 03:00','08/03 04:00','08/03 05:00']);
  }finally{
   if(previousZone===undefined)delete process.env.TZ;
   else process.env.TZ=previousZone;
  }
 });
 await test('one global time coordinate shortens long idle intervals to one minute',()=>{
  const secondRequestStart=200+32*60;
  const scale=View.compactTimeScale(0,7200,[[100,200],[secondRequestStart,secondRequestStart+100],[7000,7100]]);
  assert.equal(scale.gaps.length,2);
  assert.equal(scale.gaps[0].end-scale.gaps[0].start,30*60);
  for(const gap of scale.gaps)assert.ok(Math.abs(scale.offset(gap.end)-scale.offset(gap.start)-60)<1e-6);
  let previous=-1;
  for(let stamp=0;stamp<=7200;stamp+=25){const offset=scale.offset(stamp);assert.ok(offset>previous);assert.ok(Math.abs(scale.at(offset)-stamp)<1e-6);previous=offset;}
  assert.equal(scale.at(-1),0);assert.equal(scale.at(Infinity),7200);
 });
 await test('short gaps and an empty history preserve linear time',()=>{
  for(const activity of [[],[[100,200],[600,700],[1100,1800]],[[0,1800]]]){
   const scale=View.compactTimeScale(0,1800,activity);assert.equal(scale.gaps.length,0);
   assert.equal(scale.offset(900),900);assert.equal(scale.at(450),450);
  }
  for(const idle of [15*60,30*60,32*60-1]){
   const scale=View.compactTimeScale(0,3600,[[100,200],[200+idle,3600]]);
   assert.equal(scale.gaps.length,0);assert.equal(scale.offset(1200),1200);
  }
 });
 await test('overlapping request durations merge before detecting idle intervals',()=>{
  const scale=View.compactTimeScale(0,3600,[[0,1000],[300,500],[900,2600],[2500,3600]]);
  assert.equal(scale.gaps.length,0);assert.equal(scale.at(1800),1800);
 });
 await test('both charts share a continuous curve and one honest idle marker on the time axis',()=>{
  const {result}=rendered(idleRows());result.seek(.5);result.render();const [size,token]=result.charts,axis=size.bounds.axis;
  assert.equal(axis,token.bounds.axis);assert.equal(axis.gaps.length,1);
  const breaks=chartNodes({svg:result.timeAxis},'trend-time-break');assert.equal(breaks.length,1);
  assert.ok(breaks[0].attrs['data-hint'].includes(result.time(Number(breaks[0].dataset.start),true)));
  for(const chart of result.charts){
   assert.equal(chartNodes(chart,'trend-idle-gap').length,0);
    const folds=chartNodes(chart,'trend-time-fold');assert.equal(folds.length,1);assert.equal(folds[0].dataset.start,breaks[0].dataset.start);assert.equal(folds[0].dataset.end,breaks[0].dataset.end);
    const shade=chartNodes(chart,'trend-fold-shade')[0],center=Number(shade.attrs.x)+Number(shade.attrs.width)/2;
    assert.ok(Math.abs(center-(chart.bounds.x(axis.gaps[0].start)+chart.bounds.x(axis.gaps[0].end))/2)<1e-5);
    assert.ok(Number(shade.attrs.width)>=12);assert.equal(Number(shade.attrs.height),chart.bounds.height-chart.bounds.top-chart.bounds.bottom);
   assert.equal((chartNodes(chart,'trend-curve')[0].attrs.d.match(/M/g)||[]).length,1);
   for(const point of chart.points)assert.equal(point.x,size.bounds.x(point.packet.created));
   for(const grid of chartNodes(chart,'trend-time-grid'))assert.equal(Number(grid.attrs.x1),size.bounds.x(Number(grid.dataset.time)));
  }
  for(const tick of chartNodes({svg:result.timeAxis},'trend-axis-label')){
   const stamp=Number(tick.dataset.time);assert.equal(axis.gaps.some(gap=>stamp>gap.start&&stamp<gap.end),false);
   assert.equal(Number(tick.attrs.x),size.bounds.x(stamp));
  }
  result.cancelPending();
 });
 await test('one-hour navigation crosses overnight idle time without an empty window',()=>{
  const {result}=rendered(idleRows());result.refresh=()=>assert.fail('covered navigation fetched history');
  for(let index=0;index<=20;index++){
   result.seek(index/20);result.render();assert.equal(result.hours,1);assert.equal(result.viewport().duration,3600);
   for(const chart of result.charts){assert.ok(chart.points.length>0);assert.equal(chart.empty.hidden,true);}
  }
  result.seek(.5);assert.ok(result.viewport().end-result.viewport().start>9*3600);assert.ok(result.covers(result.loadedBounds));result.cancelPending();
 });
 await test('panning moves every shared point by the same distance across an idle boundary',()=>{
  const {result}=rendered(idleRows());result.seek(.5);result.render();
  for(let index=0;index<20;index++){
   const chart=result.charts[0],before=new Map(chart.points.map(point=>[point.packet.id,point.x])),width=chart.bounds.width-chart.bounds.left-chart.bounds.right;
   result.pan(10);result.render();let compared=0;
   for(const point of chart.points)if(before.has(point.packet.id)){assert.ok(Math.abs(point.x-before.get(point.packet.id)+10/3600*width)<1e-5);compared++;}
   assert.ok(compared>0);
  }
  result.cancelPending();
 });
 await test('request duration and in-flight requests never become idle gaps',()=>{
  for(const extra of [{duration_ms:3300000},{state:'streaming'},{state:'captured'}]){
   const {result}=rendered([packet(850,{created:now-3550,...extra}),packet(851,{created:now-100})]);
   assert.equal(result.timeScale().gaps.length,0);
  }
 });
 await test('hidden sessions and requests without metrics still establish activity',()=>{
  const rows=[packet(852,{created:now-3550,thread_id:'session-a',upstream_usage:{input_tokens:100}}),packet(853,{created:now-100,thread_id:'session-a',upstream_usage:{input_tokens:200}}),
   packet(854,{created:now-3400,thread_id:null,duration_ms:3200000}),packet(855,{created:now-200,thread_id:'session-b'})];
  const {result}=rendered(rows);assert.equal(result.timeScale().gaps.length,0);
  result.query='session-a';result.render();assert.equal(result.timeScale().gaps.length,0);assert.equal(result.model().visible.length,1);
 });
 await test('only verified history can be folded and a failed refresh preserves the established scale',()=>{
  const {result}=rendered(idleRows());const original=result.timeScale();assert.equal(original.gaps.length,1);
  result.error=true;assert.equal(result.timeScale(),original);
  result.loadedBounds=null;result.render();assert.equal(result.timeScale().gaps.length,0);
  result.loadedBounds={since:now-3600,before:null};result.render();assert.equal(result.timeScale().gaps.length,0);
  result.loadedBounds={since:now-43201,before:null};result.limited=true;result.render();assert.equal(result.timeScale().gaps.length,1);
  assert.ok(Math.abs(result.timeScale().offset(now-43200)-1)<1e-6);
 });
 await test('line hover remains continuous across a shortened idle interval',()=>{
  const {result}=rendered(idleRows());result.seek(.5);result.render();
  for(const chart of result.charts){
   const gap=chart.bounds.axis.gaps[0],a=chart.points.filter(point=>point.packet.created<gap.start).at(-1),b=chart.points.find(point=>point.packet.created>gap.end);
   assert.ok(a&&b);const x=(chart.bounds.x(gap.start)+chart.bounds.x(gap.end))/2,y=a.y+(b.y-a.y)*(x-a.x)/(b.x-a.x);
   chart.svg.onpointermove({clientX:x,clientY:y});assert.ok(result.hover||result.hoverSeries==='session-a');
   const point=chart.points.at(-1);chart.svg.onpointermove({clientX:point.x,clientY:point.y});assert.equal(result.hover,point.packet.id);assert.equal(result.timeTooltip.hidden,false);
  }
  result.cancelPending();
 });
 await test('Ctrl wheel preserves the actual cursor time across an overnight gap',()=>clocked(()=>{
  const {result,ids,frames}=rendered(idleRows());result.seek(.5);while(frames.length)frames.shift()();
  const wheel=ids.get('trend-charts').events.get('wheel');
  for(const chart of result.charts)for(const deltaY of [120,-120]){
   const point=chart.points.find(point=>point.packet.id===id(809)),bounds=chart.bounds,width=bounds.width-bounds.left-bounds.right,fraction=(point.x-bounds.left)/width;
   const anchor=bounds.axis.timeAt(fraction),rect=chart.svg.getBoundingClientRect(),clientX=rect.left+point.x*rect.width/bounds.width;
   wheel.callback({deltaY,ctrlKey:true,clientX,preventDefault(){}});while(frames.length)frames.shift()();
   assert.ok(Math.abs(chart.bounds.axis.fraction(anchor)-fraction)*width<1e-5);
   assert.ok(Math.abs(result.viewport().duration-result.hours*3600)<1e-5);
  }
  result.cancelPending();
 }));
 await test('resizing and searching never change the global time coordinate',()=>{
  const rows=idleRows().map((row,index)=>({...row,thread_id:index%2?'session-a':'session-b'}));
  const {result}=rendered(rows);result.seek(.5);result.render();const view=result.viewport(),point=result.charts[0].points[0],offset=view.scale.offset(point.packet.created);
  result.query='session-a';for(const chart of result.charts)chart.plot.clientWidth=900;result.render();
  assert.equal(result.viewport().scale.offset(point.packet.created),offset);assert.equal(result.viewport().start,view.start);assert.equal(result.viewport().end,view.end);result.cancelPending();
 });
 await test('clock-aligned ticks and vertical grids move with panning and remain aligned after zooming',()=>clocked(()=>{
  const {result}=rendered(dualRows());result.setRange(3);result.seek(.5);result.render();
  const labels=()=>chartNodes({svg:result.timeAxis},'trend-axis-label'),before=new Map(labels().map(node=>[node.dataset.time,{x:Number(node.attrs.x),text:node.textContent}]));
  const bounds=result.charts[0].bounds,shift=-300/(bounds.end-bounds.start)*(bounds.width-bounds.left-bounds.right);
  result.pan(300);result.render();const common=labels().filter(node=>before.has(node.dataset.time));assert.ok(common.length>=1);
  for(const node of common){assert.equal(node.textContent,before.get(node.dataset.time).text);assert.ok(Math.abs(Number(node.attrs.x)-before.get(node.dataset.time).x-shift)<.00001);}
  result.setRange(2,.4);result.render();
  for(const chart of result.charts){
   const grids=chartNodes(chart,'trend-time-grid');assert.equal(grids.length,labels().length);
   for(let i=0;i<grids.length;i++){
    const stamp=Number(grids[i].dataset.time);assert.equal(new Date(stamp*1000).getSeconds(),0);assert.equal(new Date(stamp*1000).getMinutes()%10,0);
    assert.equal(grids[i].attrs.x1,labels()[i].attrs.x);assert.equal(Number(grids[i].attrs.x1),chart.bounds.x(stamp));
   }
  }
  result.cancelPending();
 }));
 await test('one hover guide spans both panels and stays aligned after a resize',()=>{
  const {result,ids}=rendered(dualRows());ids.get('trend-chart').top=240;
  result.hover=id(101);result.hoverChart='token';result.renderFocus();
  let lines=focusLines(result);assert.equal(lines.length,1);assert.equal(lines[0].attrs.y1,'30');assert.equal(lines[0].attrs.y2,'485');
  for(const chart of result.charts){
   assert.equal(chartNodes(chart,'trend-focus-line').length,0);const nodes=chartNodes(chart,'trend-hover-node');assert.equal(nodes.length,1);
   const point=chart.points.find(point=>point.packet.id===id(101));assert.equal(nodes[0],point.node);assert.equal(nodes[0].tag,'circle');assert.equal(nodes[0].attrs.fill,point.series.color);
   assert.equal(chart.focusLayer.children.length,0);
  }
  for(const chart of result.charts){chart.plot.clientWidth=900;chart.svg.clientWidth=900;chart.plot.clientHeight=300;chart.svg.clientHeight=300;}
  ids.get('trend-chart').top=300;ids.get('trend-time-axis').top=600;result.guide.clientWidth=900;result.guide.clientHeight=632;
  result.resize.callback();lines=focusLines(result);assert.equal(lines.length,1);assert.equal(lines[0].attrs.y2,'605');
  assert.ok(Math.abs(Number(lines[0].attrs.x1)-result.charts[0].points.find(point=>point.packet.id===result.hover).x)<1e-6);
  assert.equal(result.guide.attrs.viewBox,'0 0 900 632');assert.equal(result.timeAxis.attrs.viewBox,'0 0 900 32');
  result.charts[1].svg.onpointerleave();assert.equal(focusLines(result).length,0);
 });
 await test('hover splits time and both metrics into three matching callouts without fabricating missing values',()=>{
  const {result}=rendered(dualRows()),[size,token]=result.charts,missing=size.points[1];
  size.svg.onpointermove({clientX:missing.x,clientY:missing.y});
  assert.equal(result.hover,missing.packet.id);assert.equal(size.tooltip.hidden,false);assert.equal(token.tooltip.hidden,false);
  assert.equal(result.timeTooltip.hidden,false);assert.equal(result.timeTooltip.textContent,result.time(missing.packet.created,true));
  assert.equal(focusLines(result).length,1);
  assert.equal(chartNodes(token,'trend-hover-node').length,0);assert.equal(size.tooltip.children.length,2);
  assert.ok(nodeText(size.tooltip).includes('转发请求'));assert.ok(nodeText(size.tooltip).includes('250 KB'));
  assert.equal(token.tooltip.children[1].textContent,'—');assert.ok(nodeText(token.tooltip).includes('输入 Token'));
  for(const text of ['输入 Token','实际上传','原始请求',missing.packet.id,':'])assert.ok(!nodeText(size.tooltip).includes(text));
  const opened=[];
  result.services.openRecord=packet=>opened.push(packet.id);
  for(const chart of result.charts){
   const point=chart.points[0];
   chart.svg.onpointerdown({clientX:point.x-20,clientY:point.y});
   chart.svg.onclick({clientX:point.x,clientY:point.y});
   assert.equal(opened.length,result.charts.indexOf(chart),'a drag must not open a request');
   chart.svg.onpointerdown({clientX:point.x,clientY:point.y});
   chart.svg.onclick({clientX:point.x,clientY:point.y});
  }
  assert.deepEqual(opened,[size.points[0].packet.id,token.points[0].packet.id]);
  assert.equal('pinned' in result,false);
  const next=token.points.at(-1);token.svg.onpointermove({clientX:next.x,clientY:next.y});
  assert.equal(result.hover,id(103));assert.equal(token.tooltip.hidden,false);assert.equal(size.tooltip.hidden,false);
  assert.equal(token.tooltip.children.length,2);assert.deepEqual(token.tooltip.children.map(n=>n.textContent),['输入 Token','300']);
  assert.equal(result.timeTooltip.textContent,result.time(next.packet.created,true));
  assert.deepEqual(size.tooltip.children.map(node=>node.textContent),['转发请求','400 KB'],
   'Overflow markers show only the plotted size, like ordinary points');
  assert.equal(chartNodes(size,'trend-hover-node').length,1);
  for(const chart of result.charts){const node=chartNodes(chart,'trend-hover-node')[0];assert.equal(node.dataset.packet,id(103));assert.equal(node.children[0].tag,'path');assert.equal(chart.focusLayer.children.length,0);}
  token.svg.onpointerleave();assert.equal(result.hover,null);assert.equal(result.hoverChart,null);
  for(const chart of result.charts){assert.equal(chart.tooltip.hidden,true);assert.equal(chartNodes(chart,'trend-focus-line').length,0);assert.equal(chartNodes(chart,'trend-hover-node').length,0);}
  assert.equal(focusLines(result).length,0);
  assert.equal(result.timeTooltip.hidden,true);
 });
 await test('metric callouts stay in their own panels and time stays on the axis at both timeline edges',()=>{
  const {result,ids}=rendered([packet(401,{created:now-3599,duration_ms:3598900,upstream_usage:{input_tokens:0},outbound_wire_bytes:0}),
   packet(402,{created:now-.1,upstream_usage:{input_tokens:1000},outbound_wire_bytes:1000000})]);
  ids.get('trend-chart').top=240;result.timeTooltip.offsetWidth=180;
  for(const selected of [id(401),id(402)]){
   result.hover=selected;result.renderFocus();
   for(const chart of result.charts){
    const left=parseFloat(chart.tooltip.style.left),top=parseFloat(chart.tooltip.style.top),rect=chart.svg.getBoundingClientRect();
    assert.ok(left>=8&&left+chart.tooltip.offsetWidth<=result.tooltipHost.clientWidth-8);
    assert.ok(top>=rect.top+6&&top+chart.tooltip.offsetHeight<=rect.top+rect.height-6);
    const px=chart.points.find(point=>point.packet.id===selected).x;assert.equal(left>px,selected===id(401));
   }
   const left=parseFloat(result.timeTooltip.style.left),top=parseFloat(result.timeTooltip.style.top);
   assert.ok(left>=8&&left+result.timeTooltip.offsetWidth<=result.tooltipHost.clientWidth-8);
   assert.ok(top>=480&&top+result.timeTooltip.offsetHeight<=512);
  }
 });
 await test('missing size is shown as missing while a real zero input remains visible',()=>{
  const {result}=rendered([packet(403,{upstream_usage:{input_tokens:0}})]);
  result.hover=id(403);result.renderFocus();const [size,token]=result.charts;
  assert.equal(size.tooltip.hidden,false);assert.equal(size.tooltip.children[1].textContent,'—');
  assert.equal(chartNodes(size,'trend-hover-node').length,0);assert.equal(token.tooltip.children[1].textContent,'0');
  assert.equal(result.timeTooltip.hidden,false);assert.equal(chartNodes(token,'trend-hover-node').length,1);
  result.packets.set(id(403),{...result.packets.get(id(403)),outbound_wire_bytes:0});result.render();
  assert.equal(size.tooltip.children[1].textContent,'0 B');assert.equal(chartNodes(size,'trend-hover-node').length,1);
 });
 await test('a shared sidebar searches and highlights both metrics together',()=>{
  const {result,ids,frames}=rendered([...dualRows(),packet(105,{thread_id:'session-b',created:now-10,upstream_usage:{input_tokens:900},outbound_wire_bytes:900000})]);
  const list=ids.get('session-list'),[a,b]=['session-a','session-b'].map(id=>list.children.find(row=>row.dataset.session==='thread:'+id));
  const selected=()=>highlightedRows(ids);
  const [size,token]=result.charts,first=size.points.find(point=>point.series.id==='session-a'),next=token.points.find(point=>point.series.id==='session-b');
  size.svg.onpointermove({clientX:first.x,clientY:first.y});assert.deepEqual(selected(),[a]);
  assert.equal(chartNodes(size,'trend-hover-node')[0].attrs.fill,a.style['--trend-series-color']);
  token.svg.onpointermove({clientX:next.x,clientY:next.y});assert.deepEqual(selected(),[b]);
  token.svg.onpointerleave();assert.deepEqual(selected(),[]);
  list.events.get('pointerover').callback({target:a});
  assert.deepEqual(selected(),[a]);
  for(const chart of result.charts){assert.equal(chartNodes(chart,'dimmed')[0].dataset.series,'session-b');assert.equal(chartNodes(chart,'emphasized')[0].dataset.series,'session-a');}
  result.render();assert.deepEqual(selected(),[a]);
  list.events.get('pointerleave').callback();assert.deepEqual(selected(),[]);
  for(const chart of result.charts)assert.equal(new Set(chart.points.map(point=>point.series.id)).size,2);
  a.focusVisible=true;list.events.get('focusin').callback({target:a});assert.deepEqual(selected(),[a]);
  list.events.get('focusout').callback();assert.deepEqual(selected(),[]);
  const query=value=>{ids.get('session-search').events.get('input').callback({currentTarget:{value}});frames.shift()();};
  query('session-a');
  for(const chart of result.charts)assert.ok(chart.points.every(point=>point.series.id==='session-a'));
  query('missing');
  for(const chart of result.charts){assert.equal(chart.points.length,0);assert.equal(chart.empty.hidden,false);}
  query('');assert.equal(result.query,'');
  for(const chart of result.charts)assert.equal(new Set(chart.points.map(point=>point.series.id)).size,2);
 });
 await test('all mechanism markers retain their session color and existing priority shapes',()=>{
  const {result}=rendered(eventRows());
  for(const chart of result.charts) {
   const curves=chart.svg.querySelectorAll('[data-series]');assert.equal(chart.eventNodes.length,5);
   for(const node of chart.eventNodes) {
    const point=chart.points.find(point=>point.packet.id===node.dataset.packet),curve=curves.find(curve=>curve.dataset.series===point.series.id);
     const color=chartNodes({svg:curve},'trend-curve')[0].attrs.stroke;
     assert.equal(chartNodes({svg:node},'trend-event')[0].attrs.stroke,color);
     for(const counter of chartNodes({svg:node},'trend-event-count'))assert.equal(counter.attrs.fill,color);
    assert.equal(chartNodes({svg:node},'trend-event').length,1);assert.equal(node.attrs.class,'trend-event-node');
     result.hover=point.packet.id;result.renderFocus();
     assert.deepEqual(chartNodes(chart,'trend-hover-node'),[node]);assert.equal(chart.focusLayer.children.length,0);
     assert.equal(chartNodes({svg:node},'trend-event')[0].attrs.stroke,color);
     result.hover=null;result.renderFocus();
   }
   const overlap=chart.eventNodes.find(node=>node.dataset.packet===id(702));
   assert.equal(chartNodes({svg:overlap},'trend-event-overflow').length,1);assert.equal(chartNodes({svg:overlap},'trend-event-count').length,0);
   assert.equal(overlap.dataset.events,'overflow retry');
  }
 });
 await test('hovering each mechanism legend highlights matching nodes in both charts without redrawing',()=>{
  const {result,ids}=rendered(eventRows()),expected={predictive:[701,706],overflow:[702],retry:[702,703,706],compact:[704]};
  result.services.api=()=>assert.fail('legend hover fetched data');result.render=()=>assert.fail('legend hover rebuilt charts');
  result.hover=id(705);result.hoverChart='token';result.renderFocus();
  for(const [key,numbers] of Object.entries(expected)) {
   const button=ids.get('trend-event-'+key);button.onpointerenter();assert.equal(result.hover,null);assert.equal(result.hoverChart,null);assert.ok(button.attrs.class.includes('highlighted'));
   for(const chart of result.charts) {
    const present=numbers.filter(number=>chart.points.some(point=>point.packet.id===id(number)));
    assert.ok(chart.svg.attrs.class.includes('trend-event-filtering'));
    assert.deepEqual(Array.from(chart.eventNodes.filter(node=>node.attrs.class.includes('highlighted')),node=>node.dataset.packet).sort(),present.map(id).sort());
    assert.equal(chart.eventNodes.filter(node=>node.attrs.class.includes('dimmed')).length,chart.eventNodes.length-present.length);
    assert.equal(chart.svg.querySelectorAll('[data-series]').filter(node=>node.attrs.class.includes('dimmed')).length,0);
    assert.equal(chart.tooltip.hidden,true);
     for(const node of chart.eventNodes){const point=chart.points.find(point=>point.packet.id===node.dataset.packet);assert.equal(chartNodes({svg:node},'trend-event')[0].attrs.stroke,point.series.color);}
   }
   assert.equal(result.timeTooltip.hidden,true);button.onpointerleave();
   for(const chart of result.charts){assert.ok(!chart.svg.attrs.class.includes('trend-event-filtering'));assert.ok(chart.eventNodes.every(node=>node.attrs.class==='trend-event-node'));}
  }
 });
 await test('a focused legend keeps linked hover on matching markers even over a different series',()=>{
  const rows=eventRows();
  rows[4].outbound_wire_bytes=rows[2].outbound_wire_bytes;
  const {result,ids}=rendered(rows),[size,token]=result.charts;
  for(const [key,n] of Object.entries({predictive:701,overflow:702,retry:702,compact:704})){
   const button=ids.get('trend-event-'+key),point=size.points.find(p=>p.packet.id===id(n));
   button.onfocus();button.onpointerleave();
   const highlighted=()=>chartNodes(size,'highlighted').map(node=>node.dataset.packet);
   const matches=highlighted();
   size.svg.onpointermove({clientX:point.x,clientY:point.y});
   assert.equal(result.hover,id(n));assert.equal(result.eventKey(),key);
   assert.equal(result.highlightedSeries,point.series.id);
   assert.equal(focusLines(result).length,1);assert.equal(result.timeTooltip.hidden,false);
   assert.equal(size.tooltip.hidden,false);assert.equal(token.tooltip.hidden,false);
   assert.equal(token.tooltip.children[1].textContent,String(point.packet.upstream_usage.input_tokens));
   result.render();
   assert.equal(chartNodes(size,'trend-hover-node')[0].dataset.packet,id(n));
   assert.deepEqual(highlighted(),matches);
   assert.ok(size.svg.querySelectorAll('[data-series]').every(line=>!line.attrs.class.includes('dimmed')));
   size.svg.onpointerleave();assert.equal(result.timeTooltip.hidden,true);assert.equal(result.eventKey(),key);
   button.onblur();
  }
  const selected=size.points.find(p=>p.packet.id===id(703)),other=size.points.find(p=>p.packet.id===id(705));
  const retry=ids.get('trend-event-retry'),pointer={clientX:other.x,clientY:other.y};
  retry.onfocus();
  size.svg.onpointermove(pointer);
  assert.equal(result.hover,selected.packet.id);
  const opened=[];result.services.openRecord=packet=>opened.push(packet.id);
  size.svg.onpointerdown(pointer);retry.onblur();size.svg.onclick(pointer);
  assert.deepEqual(opened,[selected.packet.id]);
  size.svg.onpointermove(pointer);assert.equal(result.hover,other.packet.id);
 });
 await test('keyboard focus highlights mechanisms and switching views resets highlight state',()=>{
  const {result,ids}=rendered(eventRows()),predictive=ids.get('trend-event-predictive'),retry=ids.get('trend-event-retry');
  predictive.onfocus();assert.equal(result.eventKey(),'predictive');retry.onpointerenter();assert.equal(result.eventKey(),'retry');
  retry.onpointerleave();assert.equal(result.eventKey(),'predictive');predictive.onblur();assert.equal(result.eventKey(),null);
  retry.onfocus();result.setActive(false);assert.equal(result.eventKey(),null);result.setActive(true);
  for(const chart of result.charts){assert.ok(!chart.svg.attrs.class.includes('trend-event-filtering'));assert.ok(chart.eventNodes.every(node=>node.attrs.class==='trend-event-node'));}
  assert.equal(result.eventLegend.filter(({button})=>button.attrs.class.includes('highlighted')).length,0);
 });
 await test('a clicked mechanism survives navigation and previews until toggled, replaced or deactivated',()=>{
  const {result,ids,frames}=rendered(eventRows()),slider=ids.get('trend-range-slider');
  const pressed=()=>result.eventLegend.filter(({button})=>button.attrs['aria-pressed']==='true').map(({key})=>key).join();
  for(const {key,button} of result.eventLegend){
   button.onpointerenter();button.onfocus();button.onclick();button.onpointerleave();button.onblur();
   assert.equal(pressed(),key);
   slider.value='.25';slider.oninput();while(frames.length)frames.shift()();
   assert.equal(result.eventKey(),key);
   result.setRange(2);result.seek(1);while(frames.length)frames.shift()();
   const preview=ids.get(key==='retry'?'trend-event-predictive':'trend-event-retry');
   preview.onpointerenter();assert.notEqual(result.eventKey(),key);assert.equal(pressed(),key);
   preview.onpointerleave();assert.equal(result.eventKey(),key);
   for(const node of result.charts[0].eventNodes)assert.equal(node.attrs.class.includes('highlighted'),node.dataset.events.split(' ').includes(key));
  }
  const compact=ids.get('trend-event-compact');
  compact.onpointerenter();compact.onfocus();compact.onclick();
  assert.equal(pressed(),'');assert.equal(result.eventKey(),null);
  compact.onclick();result.setActive(false);assert.equal(pressed(),'');assert.equal(result.eventKey(),null);
 });
 await test('mechanism highlights survive live SVG publication and missing usage without bright flashes',()=>{
  const {result,ids}=rendered([...eventRows(),packet(707,{usage_override_applied:true,outbound_wire_bytes:700000})]);
  ids.get('trend-event-predictive').onpointerenter();
  for(const chart of result.charts)chart.svg.replaceChildren=()=>assert.fail('event refresh replaced the whole plot');
  for(let index=0;index<3;index++){
   const next=packet(708+index,{thread_id:'session-b',usage_override_applied:true,upstream_usage:{input_tokens:900+index},outbound_wire_bytes:800000+index});
   result.packets.set(next.id,next);result.render();
   for(const chart of result.charts){
    assert.ok(chart.svg.attrs.class.includes('trend-event-filtering'));
    for(const node of chartNodes(chart,'trend-event-node')){
     assert.equal(node.attrs.class.includes('highlighted'),node.dataset.events.split(' ').includes('predictive'));
     assert.equal(node.attrs.class.includes('dimmed'),!node.dataset.events.split(' ').includes('predictive'));
    }
   }
  }
  assert.ok(result.charts[0].eventNodes.some(node=>node.dataset.packet===id(707)));assert.ok(!result.charts[1].eventNodes.some(node=>node.dataset.packet===id(707)));
  ids.get('trend-event-predictive').onpointerleave();for(const chart of result.charts)assert.equal(chartNodes(chart,'dimmed').length,0);
 });
 await test('one metric can render before the other and accepts later real zero usage',()=>{
  const row=packet(101,{outbound_wire_bytes:0}),{result}=rendered([row]),[size,token]=result.charts;
  assert.equal(size.points.length,1);assert.equal(size.points[0].value,0);assert.equal(size.empty.hidden,true);
  assert.equal(token.points.length,0);assert.equal(token.empty.hidden,false);
  result.packets.set(row.id,{...row,upstream_usage:{input_tokens:0}});result.render();
  assert.equal(token.points.length,1);assert.equal(token.points[0].value,0);assert.equal(token.empty.hidden,true);
  result.packets.set(row.id,{...row,upstream_usage:{input_tokens:100},outbound_wire_bytes:null});result.render();
  assert.equal(size.empty.hidden,false);assert.equal(token.empty.hidden,true);
 });
 await test('range controls and resize redraw both charts using the same domain',()=>{
  const {result,ids,frames}=rendered([...dualRows(),packet(106,{created:now-7200,upstream_usage:{input_tokens:900},outbound_wire_bytes:900000})]);
  result.refresh=()=>assert.fail('zoom must not fetch history');
  const slider=ids.get('trend-range-slider');result.setRange(3);assert.equal(result.hours,3);assert.ok(slider.attrs['aria-valuetext'].includes('3 小时'));assert.equal(ids.has('trend-range-value'),false);frames.shift()();
  for(const chart of result.charts)assert.ok(chart.points.some(point=>point.packet.id===id(106)));
  slider.value='1';slider.oninput();assert.equal(result.hours,3);result.setRange(1);result.seek(1);frames.shift()();
  assert.equal(result.viewport().duration,3600);
  const previousModel=result.chartModel;
  for(const chart of result.charts){
   assert.ok(chart.bounds.end-chart.bounds.start>3600);assert.ok(chart.points.some(point=>point.packet.id===id(106)));
   chart.plot.clientWidth=chart.svg.clientWidth=800.25;chart.plot.clientHeight=chart.svg.clientHeight=260.5;
  }
  result.resize.callback();
  assert.equal(frames.length,0);assert.equal(result.chartModel,previousModel);
  for(const chart of result.charts)assert.equal(chart.svg.attrs.viewBox,'0 0 800.25 260.5');
  const points=result.charts.map(chart=>chart.points);
  for(const {plot} of result.charts)plot.getBoundingClientRect=()=>({width:800.2499389648438,height:260.5});
  result.resize.callback();
  for(const [index,chart] of result.charts.entries())assert.equal(chart.points,points[index]);
  for(const {plot} of result.charts)delete plot.getBoundingClientRect;
  assert.equal(frames.length,0);
  assert.equal(result.charts[0].bounds.x(now-100),result.charts[1].bounds.x(now-100));
  const point=result.charts[0].points[0];result.charts[0].svg.onpointermove({clientX:point.x,clientY:point.y});
  result.emphasis='session-a';result.setActive(false);
  assert.equal(result.hover,null);assert.equal(result.hoverChart,null);assert.equal(result.emphasis,null);
  for(const chart of result.charts)assert.equal(chart.tooltip.hidden,true);
  assert.equal(result.timeTooltip.hidden,true);
  result.refresh=()=>{};result.setActive(true);
  for(const chart of result.charts){assert.equal(chart.tooltip.hidden,true);assert.equal(chartNodes(chart,'trend-focus-line').length,0);}
  assert.equal(result.timeTooltip.hidden,true);
 });
 await test('live refresh never publishes bright background curves while a point is hovered',()=>{
  const {result,events}=rendered([...dualRows(),packet(201,{thread_id:'session-b',created:now-5,upstream_usage:{input_tokens:500},outbound_wire_bytes:500000})]);
  result.hover=id(101);result.hoverChart='token';result.renderFocus();
  for(const chart of result.charts)chart.svg.replaceChildren=()=>assert.fail('live update replaced the whole plot');
  for(let index=0;index<5;index++){
   const next=packet(202+index,{thread_id:'session-b',created:now+index/10,upstream_usage:{input_tokens:600+index},outbound_wire_bytes:600000+index});
   result.packets.set(next.id,next);result.render();assert.equal(result.hover,id(101));
   for(const chart of result.charts)for(const node of chart.svg.querySelectorAll('[data-series]'))
    assert.equal(node.attrs.class.includes('dimmed'),node.dataset.series!=='session-a','curve brightness changed during live update');
   assert.equal(focusLines(result).length,1);
  }
  events.get('pointermove')({target:result.charts[0].svg});assert.equal(result.hover,id(101));
  events.get('pointermove')({target:new Node('header')});assert.equal(result.hover,null);assert.equal(result.hoverChart,null);
  assert.equal(result.guide.children.length,0);assert.equal(result.timeTooltip.hidden,true);
  for(const chart of result.charts){assert.equal(chart.tooltip.hidden,true);assert.equal(chartNodes(chart,'trend-hover-node').length,0);}
 });
 await test('native backfill and sidebar emphasis keep redraw brightness stable until hover ends',async()=>{
  const pending=packet(301,{created:now-10,outbound_wire_bytes:200000});
  const {result,frames}=rendered([pending,packet(302,{thread_id:'session-b',created:now-5,upstream_usage:{input_tokens:500},outbound_wire_bytes:500000})]);
  result.hover=pending.id;result.hoverChart='size';result.renderFocus();
  const check=active=>{for(const chart of result.charts)for(const node of chart.svg.querySelectorAll('[data-series]'))
    assert.equal(node.attrs.class.includes('dimmed'),node.dataset.series!==active,'backfill or sidebar changed curve brightness');};
  for(const chart of result.charts)chart.svg.replaceChildren=()=>assert.fail('native backfill replaced the whole plot');
  result.services.read=async()=>({state:'available',input_tokens:1234});await result.hydrate();frames.shift()();
  assert.equal(result.charts[1].points.find(point=>point.packet.id===pending.id).input,1234);assert.equal(result.hover,pending.id);
  check('session-a');result.emphasis='session-b';result.render();check('session-b');
  result.emphasis=null;result.charts[0].svg.onpointerleave();result.render();
  for(const chart of result.charts)assert.equal(chartNodes(chart,'dimmed').length,0);
 });
 await test('hovering a long segment highlights its session across redraws without inventing a sample',()=>{
  const {result,ids,events}=rendered([
   packet(401,{created:now-600,upstream_usage:{input_tokens:100},outbound_wire_bytes:100000}),
   packet(402,{created:now-300,outbound_wire_bytes:200000}),
   packet(403,{created:now-1,upstream_usage:{input_tokens:300},outbound_wire_bytes:300000}),
   packet(404,{thread_id:'session-b',created:now-600,upstream_usage:{input_tokens:500},outbound_wire_bytes:500000}),
   packet(405,{thread_id:'session-b',created:now-1,upstream_usage:{input_tokens:500},outbound_wire_bytes:500000})
  ]),token=result.charts[1],[a,b]=token.points.filter(p=>p.series.id==='session-a');
  const x=(a.x+b.x)/2,y=(a.y+b.y)/2;assert.ok(Math.hypot(x-a.x,y-a.y)>28);
  token.svg.onpointermove({clientX:x,clientY:y});
  assert.equal(result.hover,null);assert.equal(result.hoverSeries,'session-a');
  let scrolled;
  result.scrollSidebarToSession=series=>{scrolled=series;};
  token.svg.onclick({clientX:x,clientY:y});
  assert.equal(scrolled,'session-a','a line between points still locates the session');
  assert.deepEqual(highlightedRows(ids).map(row=>row.dataset.session),['thread:session-a']);
  for(const chart of result.charts){assert.equal(chart.tooltip.hidden,true);assert.equal(chartNodes(chart,'dimmed').length,1);}
  assert.equal(result.timeTooltip.hidden,true);assert.equal(focusLines(result).length,0);
  result.render();assert.equal(result.hoverSeries,'session-a');
  for(const chart of result.charts)for(const line of chart.svg.querySelectorAll('[data-series]'))
   assert.equal(line.attrs.class.includes('dimmed'),line.dataset.series!=='session-a');
  events.get('pointermove')({target:new Node('header')});assert.equal(result.hoverSeries,null);
  for(const chart of result.charts)assert.equal(chartNodes(chart,'dimmed').length,0);
  token.svg.onpointermove({clientX:x,clientY:y});result.setActive(false);assert.equal(result.hoverSeries,null);
 });
 await test('line hits use screen distance, choose the closest series and never bridge sessions',()=>{
  let {result}=rendered([
   packet(501,{created:now-3599,duration_ms:3598000,upstream_usage:{input_tokens:100},outbound_wire_bytes:100000}),
   packet(502,{created:now-1,upstream_usage:{input_tokens:100},outbound_wire_bytes:100000}),
   packet(503,{thread_id:'session-b',created:now-3599,upstream_usage:{input_tokens:105},outbound_wire_bytes:105000}),
   packet(504,{thread_id:'session-b',created:now-1,upstream_usage:{input_tokens:105},outbound_wire_bytes:105000})
  ]);
  let token=result.charts[1];
  for(const id of ['session-a','session-b']){const [a,b]=token.points.filter(p=>p.series.id===id);token.svg.onpointermove({clientX:(a.x+b.x)/2,clientY:a.y});assert.equal(result.hoverSeries,id);assert.equal(result.hover,null);}
  ({result}=rendered([
   packet(505,{created:now-3599,duration_ms:3598000,upstream_usage:{input_tokens:100}}),
   packet(506,{created:now-1,upstream_usage:{input_tokens:100}})
  ]));
  token=result.charts[1];token.svg.clientWidth/=2;token.svg.clientHeight/=2;
  let [a,b]=token.points,x=(a.x+b.x)/4,y=a.y/2;
  token.svg.onpointermove({clientX:x,clientY:y+6});assert.equal(result.hoverSeries,'session-a');
  token.svg.onpointermove({clientX:x,clientY:y+10});assert.equal(result.hoverSeries,null);
  ({result}=rendered([
   packet(507,{created:now-3599,duration_ms:3598000,upstream_usage:{input_tokens:100}}),
   packet(508,{thread_id:'session-b',created:now-1,upstream_usage:{input_tokens:300}})
  ]));
  token=result.charts[1];[a,b]=token.points;token.svg.onpointermove({clientX:(a.x+b.x)/2,clientY:(a.y+b.y)/2});
  assert.equal(result.hoverSeries,null);assert.equal(result.hover,null);
 });
 await test('horizontal movement translates stable paths while samples cross both edges',()=>clocked(()=>{
  const rows=Array.from({length:81},(_,i)=>packet(1600+i,{created:now-60*i,upstream_usage:{input_tokens:2000},
   outbound_wire_bytes:120000,native_retry_advised:i%3===0}));
  const {result,frames}=rendered(rows);
  const paths=result.charts.map(chart=>chartNodes(chart,'trend-curve')[0]);
  const initial=paths.map(path=>path.attrs.d),anchor=result.charts[0].points.find(p=>p.packet.id===id(1615));
  const oldX=anchor.x,node=anchor.node,index=result.seriesIndex;
  for(const chart of result.charts)chart.svg.replaceChildren=()=>assert.fail('pan rebuilt the SVG root');
  result.pan(-60);result.pan(-60);result.pan(-60);assert.equal(frames.length,1);frames.shift()();
  assert.equal(result.seriesIndex,index);
  for(const [i,chart] of result.charts.entries()) {
   const path=chartNodes(chart,'trend-curve')[0];
   assert.equal(path,paths[i]);assert.equal(path.attrs.d,initial[i]);
   assert.match(path.parentNode.attrs.transform,/^translate\(/);
   assert.equal(chart.points.length,61);assert.equal(chart.points.at(-1).packet.id,id(1603));
   assert.ok(chart.eventNodes.every(icon=>chart.points.some(p=>p.node===icon)));
   for(const p of chart.points)assert.ok(Math.abs(p.x-chart.bounds.x(p.packet.created))<1e-6);
  }
  const top=result.charts[0],point=top.points.find(p=>p.packet.id===id(1615));
  assert.equal(point.node,node);assert.ok(point.x>oldX);
  top.svg.onpointermove({clientX:point.x,clientY:point.y});assert.equal(result.hover,point.packet.id);
  result.setRange(2);frames.shift()();
  assert.equal(chartNodes(top,'trend-curve')[0],paths[0]);assert.notEqual(paths[0].attrs.d,initial[0]);
 }));
 await test('an unchanged history poll updates the slider without touching the plots, but a budget change still draws',()=>clocked(async advance=>{
  let budget=1000000;
  const {result,frames}=rendered(dualRows(),{status:()=>({storage:{revision:1,oldest_created:now-12*3600},budget_bytes:budget})});
  result.pan(-10);frames.shift()();
  result.lastFull=context.Date.now();result.revision=1;
  const before=result.chartModel,position=Number(result.range.value);
  advance(2000);await result.refresh();
  assert.equal(result.chartModel,before);assert.ok(Number(result.range.value)<position);
  budget=500000;await result.refresh();assert.notEqual(result.chartModel,before);
  assert.equal(result.chartModel.budget,budget);
 }));
 await test('discrete wheel motion moves both plots in sync, respects reduced motion and yields to a drag',()=>clocked(advance=>{
  const media=context.matchMedia;context.matchMedia=()=>({matches:true});
  try{
   const {result,ids,frames}=rendered(dualRows()),wheel=ids.get('trend-charts').events.get('wheel');
   const roll=()=>wheel.callback({deltaY:-90,preventDefault(){}});
   roll();const target=result.viewport().end;
   advance(40);frames.shift()();
   const middle=result.charts[0].bounds.end;
   assert.ok(middle>target&&middle<now);assert.equal(middle,result.charts[1].bounds.end);
   advance(100);frames.shift()();assert.equal(result.charts[1].bounds.end,target);assert.equal(frames.length,0);
   roll();result.seek(.8);frames.shift()();assert.equal(result.charts[0].bounds.end,result.viewport().end);
   assert.equal(result.panMotion,null);assert.equal(frames.length,0);
   context.matchMedia=()=>({matches:false});roll();frames.shift()();
   assert.equal(result.charts[0].bounds.end,result.viewport().end);assert.equal(frames.length,0);
  }finally{context.matchMedia=media;}
 }));
 await test('plain wheel pans and Ctrl wheel zooms locally without canceling covered history',()=>{
  const {result,ids,frames}=rendered(dualRows()),slider=ids.get('trend-range-slider');
  result.controller=new AbortController();result.loading=true;result.refresh=()=>assert.fail('local zoom performed network work');
  let prevented=0;const wheel=ids.get('trend-charts').events.get('wheel');assert.equal(wheel.options.passive,false);
  wheel.callback({deltaY:-120,deltaMode:0,preventDefault(){prevented++;}});
  assert.equal(result.hours,1);assert.ok(Number(slider.value)<1);assert.equal(result.controller.signal.aborted,false);assert.equal(prevented,1);frames.shift()();
  const thumb=parseFloat(slider.style['--trend-thumb-width']);wheel.callback({deltaY:120,ctrlKey:true,preventDefault(){prevented++;}});
  assert.ok(result.hours>1);assert.ok(parseFloat(slider.style['--trend-thumb-width'])>thumb);assert.equal(prevented,2);frames.shift()();
  result.setRange(100);assert.equal(result.hours,12);result.setRange(-10);assert.equal(result.hours,1);
  result.oldestCreated=context.Date.now()/1000-7200;result.setRange(100);assert.ok(result.hours>=2&&result.hours<2.01);assert.equal(Number(slider.max),1);
  const before=result.hours;wheel.callback({deltaY:120,metaKey:true,preventDefault(){assert.fail('system zoom was intercepted');}});assert.equal(result.hours,before);
 });
 await test('zooming in and out preserves the cursor time in either metric panel',()=>clocked(()=>{
  const {result,ids,frames}=rendered(dualRows());result.seek(.5);while(frames.length)frames.shift()();
  const wheel=ids.get('trend-charts').events.get('wheel');
  for(const chart of result.charts)for(const deltaY of [120,-120,200,-200]){
   const fraction=.23,rect=chart.svg.getBoundingClientRect(),bounds=chart.bounds,anchor=bounds.start+(bounds.end-bounds.start)*fraction;
   const clientX=rect.left+(bounds.left+(bounds.width-bounds.left-bounds.right)*fraction)*rect.width/bounds.width;
   wheel.callback({deltaY,ctrlKey:true,clientX,target:chart.svg,preventDefault(){}});while(frames.length)frames.shift()();
   assert.ok(Math.abs(chart.bounds.start+(chart.bounds.end-chart.bounds.start)*fraction-anchor)<.00001);
  }
  result.cancelPending();
 }));
 await test('the scrollbar thumb tracks duration while dragging only changes time position',()=>clocked(()=>{
  const {result,ids,frames}=rendered(dualRows()),slider=ids.get('trend-range-slider');
  result.setRange(4);const thumb=parseFloat(slider.style['--trend-thumb-width']),span=result.timeline().end-result.timeline().start;
  assert.ok(Math.abs(thumb-slider.clientWidth*4*3600/span)<.00001);
  for(const position of [0,.35,1]){
   slider.value=String(position);slider.oninput();while(frames.length)frames.shift()();
   assert.equal(result.hours,4);assert.ok(Math.abs(Number(slider.value)-position)<.00001);assert.equal(parseFloat(slider.style['--trend-thumb-width']),thumb);
   for(const chart of result.charts)assert.equal(chart.bounds.end-chart.bounds.start,4*3600);
  }
  result.oldestCreated=now-7200;result.setRange(12);assert.ok(result.hours>2&&result.hours<2.01);assert.equal(parseFloat(slider.style['--trend-thumb-width']),slider.clientWidth);
  result.pan(-1000000);assert.equal(result.viewport().end,now);result.cancelPending();
 }));
 await test('Ctrl wheel over the scrollbar resizes around the hovered thumb position',()=>clocked(()=>{
  const {result,ids}=rendered(dualRows()),slider=ids.get('trend-range-slider');result.setRange(4);result.seek(.5);
  const view=result.viewport(),fraction=.7,thumb=parseFloat(slider.style['--trend-thumb-width']),anchor=view.start+(view.end-view.start)*fraction;
  const clientX=slider.getBoundingClientRect().left+(slider.clientWidth-thumb)*Number(slider.value)+thumb*fraction;
  const wheel=ids.get('trend-range').events.get('wheel');assert.equal(wheel.options.passive,false);
  wheel.callback({deltaY:120,ctrlKey:true,clientX,preventDefault(){}});const next=result.viewport();
  assert.ok(result.hours>4);assert.ok(parseFloat(slider.style['--trend-thumb-width'])>thumb);assert.ok(Math.abs(next.start+(next.end-next.start)*fraction-anchor)<.00001);
  const hours=result.hours;wheel.callback({deltaY:-80,preventDefault(){}});assert.equal(result.hours,hours);assert.ok(result.viewport().end<next.end);result.cancelPending();
 }));
 await test('horizontal wheel deltas and line/page units pan without changing duration',()=>clocked(()=>{
  const {result,ids}=rendered(dualRows());result.seek(.5);const wheel=ids.get('trend-charts').events.get('wheel');
  const initial=result.viewport().end;wheel.callback({deltaX:-100,deltaY:0,preventDefault(){}});assert.ok(result.viewport().end<initial);assert.equal(result.hours,1);
  const before=result.viewport().end;wheel.callback({deltaY:1,deltaMode:1,preventDefault(){}});assert.ok(result.viewport().end>before);
  result.pan(-1000000);assert.equal(result.viewport().start,result.timeline().start);result.pan(1000000);assert.equal(result.windowEnd,null);
  wheel.callback({deltaY:-1,deltaMode:2,preventDefault(){}});assert.ok(result.viewport().end<now);assert.equal(result.hours,1);result.cancelPending();
 }));
 await test('a compact history loads its full timeline once, including idle periods longer than twelve hours',async()=>{
  const queries=[],rows=idleRows().map((row,index)=>({...row,created:index<13?row.created-24*3600:row.created}));
  const oldest=Math.min(...rows.map(row=>row.created));
  const {result}=rendered([],{status:()=>({storage:{revision:1,count:rows.length,oldest_created:oldest},trend_packets_supported:true}),api:async path=>{queries.push(new URL(path,'http://fixture').searchParams);return rows;}});
  await result.refresh(true);assert.equal(queries.length,1);assert.equal(Number(queries[0].get('since')),oldest-1);assert.equal(queries[0].get('before'),null);assert.equal(result.packets.size,rows.length);
  for(const position of [0,.25,.5,.75,1]){result.seek(position);result.render();for(const chart of result.charts)assert.equal(chart.empty.hidden,true);}
  assert.equal(queries.length,1);result.cancelPending();
 });
 await test('large histories query bounded pages around older viewports',()=>clocked(async()=>{
  const queries=[],old=packet(1301,{created:now-18.5*3600,upstream_usage:{input_tokens:100},outbound_wire_bytes:1000}),recent=packet(1302,{created:now-60,upstream_usage:{input_tokens:200},outbound_wire_bytes:2000});
  const {result}=rendered([recent],{status:()=>({storage:{revision:1,count:50000,oldest_created:now-48*3600}}),api:async path=>{queries.push(new URL(path,'http://fixture').searchParams);return[recent,old];}});
  result.pan(-18*3600);await result.refresh(true);assert.equal(queries.length,1);assert.equal(queries[0].get('limit'),'300');
  assert.ok(Number(queries[0].get('before'))<now-12*3600);assert.ok(Math.abs(Number(queries[0].get('before'))-Number(queries[0].get('since'))-12*3600)<.01);
  for(const chart of result.charts)assert.deepEqual(Array.from(chart.points,point=>point.packet.id),[old.id]);
  result.seek(1);await result.refresh(true);assert.equal(queries.length,2);assert.equal(queries[1].get('before'),null);
  for(const chart of result.charts)assert.deepEqual(Array.from(chart.points,point=>point.packet.id),[recent.id]);result.cancelPending();
 }));
 await test('returning to cached recent data cancels an obsolete history read and ignores its late result',()=>clocked(async()=>{
  let release,entered,reads=0;const started=new Promise(resolve=>entered=resolve),recent=packet(1310,{created:now-60,upstream_usage:{input_tokens:100},outbound_wire_bytes:1000});
  const {result}=rendered([recent],{status:()=>({storage:{revision:1,count:50000,oldest_created:now-48*3600}}),api:()=>{reads++;entered();return new Promise(resolve=>release=resolve);}});
  result.pan(-18*3600);const pending=result.refresh(true);await started;const controller=result.controller;
  result.seek(1);assert.equal(controller.signal.aborted,true);assert.equal(result.windowTimer,null);
  release([packet(1311,{created:now-18.5*3600})]);await pending;assert.equal(reads,1);assert.ok(result.packets.has(recent.id));assert.equal(result.error,false);
  result.render();for(const chart of result.charts)assert.deepEqual(Array.from(chart.points,point=>point.packet.id),[recent.id]);result.cancelPending();
 }));
 await test('a failed historical read keeps its cache and reports failure instead of claiming no requests',()=>clocked(async()=>{
  const recent=packet(1320,{created:now-60,upstream_usage:{input_tokens:100},outbound_wire_bytes:1000});
  const {result}=rendered([recent],{status:()=>({storage:{revision:1,oldest_created:now-48*3600}}),api:async()=>{throw Error('offline');}});
  const lastFrame=result.chartModel;
  result.pan(-18*3600);result.render();
  assert.equal(result.chartModel,lastFrame);assert.equal(result.tooltipHost.attrs['aria-busy'],'true');
  for(const chart of result.charts){assert.equal(chart.empty.hidden,true);assert.equal(chart.points[0].packet.id,recent.id);}
  await result.refresh(true);assert.equal(result.error,true);assert.ok(result.packets.has(recent.id));
  for(const chart of result.charts){assert.equal(chart.empty.hidden,false);assert.equal(chart.empty.textContent,'暂时无法加载趋势，请稍后重试');}
  const old=packet(1321,{created:now-18.5*3600,upstream_usage:{input_tokens:200},outbound_wire_bytes:2000});
  result.services.api=async()=>[old];await result.refresh(true);assert.equal(result.error,false);for(const chart of result.charts)assert.equal(chart.empty.hidden,true);result.cancelPending();
 }));
 await test('slow historical reads retain both plots and the axis, then commit one matching snapshot',()=>clocked(async()=>{
  const recent=packet(1340,{created:now-60,upstream_usage:{input_tokens:2000},outbound_wire_bytes:20000});
  const history=packet(1341,{created:now-18.5*3600,upstream_usage:{input_tokens:4000},outbound_wire_bytes:40000});
  let release,entered;const waiting=new Promise(resolve=>entered=resolve);
  const {result,frames}=rendered([recent],{status:()=>({storage:{revision:2,oldest_created:now-48*3600,count:40000}}),
   api:()=>{entered();return new Promise(resolve=>release=resolve);}});
  const last=result.chartModel,axis=result.timeAxis.children[0];result.lastFull=Date.now();
  result.pan(-18*3600);frames.shift()();
  const read=result.refresh(true);await waiting;result.render();
  assert.equal(result.chartModel,last);assert.equal(result.timeAxis.children[0],axis);
  for(const chart of result.charts) {
   assert.equal(chart.points[0].packet.id,recent.id);assert.equal(chart.empty.hidden,true);
   assert.equal(result.pointAt({clientX:chart.points[0].x,clientY:chart.points[0].y},chart),undefined);
  }
  release([history]);await read;
  assert.notEqual(result.chartModel,last);assert.equal(result.tooltipHost.attrs['aria-busy'],'false');
  for(const chart of result.charts) {
   assert.equal(chart.points[0].packet.id,history.id);assert.equal(chart.empty.hidden,true);
   assert.equal(chart.bounds.end,result.viewport().end);
  }
 }));
 await test('a remote session slides only once its history is ready, and a superseding drag cancels the slide',()=>clocked(async()=>{
  const recent=packet(1350,{created:now-60,upstream_usage:{input_tokens:2000},outbound_wire_bytes:20000});
  const history=packet(1351,{created:now-18.5*3600,thread_id:'session-b',upstream_usage:{input_tokens:4000},outbound_wire_bytes:40000});
  const {result,frames}=rendered([recent],{status:()=>({storage:{revision:2,oldest_created:now-48*3600,count:40000}}),
   sessions:()=>[recent,history].map(p=>({thread_id:p.thread_id,members:[p],latest_packet:p})),api:async()=>[history]});
  const slides=[],media=context.matchMedia,css=context.CSS;
  context.CSS={supports:()=>true};context.matchMedia=()=>({matches:true});
  context.document.startViewTransition=({types,update})=>{
   let finish;const slide={types,update,finished:new Promise(resolve=>finish=resolve),skipTransition(){finish();}};
   slide.finish=finish;slides.push(slide);return slide;
  };
  try{
   const last=result.chartModel;
   result.revealSession('thread:session-b');assert.equal(slides.length,0);assert.equal(result.chartModel,last);
   result.seek(1);frames.shift()();assert.equal(result.pendingSlide,null);assert.equal(result.windowTimer,null);
   result.revealSession('thread:session-b');await result.refresh(true);
   assert.equal(slides.length,1);assert.equal(result.chartModel.view.end,now);assert.equal(slides[0].types[0],'trend-earlier');
   slides[0].update();slides[0].finish();await slides[0].finished;
   for(const chart of result.charts)assert.equal(chart.points[0].packet.id,history.id);
  }finally{context.matchMedia=media;context.CSS=css;result.cancelPending();}
 }));
 await test('rapid historical navigation debounces reads and leaving trends cancels pending work',()=>clocked(async()=>{
  let reads=0;const {result}=rendered([],{status:()=>({storage:{revision:1,oldest_created:now-48*3600}})});result.refresh=async()=>{reads++;};
  result.pan(-18*3600);result.pan(-3600);result.pan(-3600);assert.equal(reads,0);await new Promise(resolve=>setTimeout(resolve,150));assert.equal(reads,1);
  result.pan(-3600);result.setActive(false);await new Promise(resolve=>setTimeout(resolve,150));assert.equal(reads,1);assert.equal(result.windowTimer,null);
 }));
 await test('history remains fixed during live refresh and the right edge resumes following new requests',()=>clocked(advance=>{
  const {result,ids}=rendered(dualRows());result.seek(.5);const end=result.viewport().end;
  advance(5*60000);result.render();assert.equal(result.viewport().end,end);assert.ok(Number(ids.get('trend-range-slider').value)<1);
  result.seek(1);assert.equal(result.windowEnd,null);advance(5*60000);result.render();assert.equal(result.viewport().end,now+600);
  result.seek(0);result.oldestCreated=now-3*3600;result.render();assert.equal(result.viewport().start,result.oldestCreated-1);result.cancelPending();
 }));
 await test('a cold slide shows the grid, never a false empty result, and a warm slide keeps the plots',async()=>{
  const {result,frames}=rendered([]);
  result.setActive(false);result.loadedBounds=null;result.chartModel=null;
  result.setActive(true);
  for(const chart of result.charts){
   assert.ok(chartNodes(chart,'trend-grid').length>0);
   assert.equal(chart.empty.children[0].tag,'progress');
   assert.equal(chart.empty.children[0].attrs['aria-label'],'正在加载趋势…');
  }
  result.setActive(false);frames.shift()();
  const {result:warm}=rendered(dualRows()),model=warm.chartModel;
  const paths=warm.charts.map(chart=>chartNodes(chart,'trend-curve')[0]);
  warm.setActive(false);warm.setActive(true);
  assert.equal(warm.chartModel,model);
  for(const [index,chart] of warm.charts.entries()){
   assert.equal(chartNodes(chart,'trend-curve')[0],paths[index]);assert.equal(chart.empty.hidden,true);
  }
  warm.setActive(false);
 });
 await test('first paint precedes history loading and pending activation can be canceled',async()=>{
  let reads=0;const {result,frames}=rendered([],{api:async()=>{reads++;return[];}});
  result.setActive(false);result.setActive(true);assert.equal(reads,0);await result.refresh();assert.equal(reads,0);
  result.setActive(false);frames.shift()();await new Promise(resolve=>setTimeout(resolve,5));assert.equal(reads,0);
  result.setActive(true);assert.equal(reads,0);frames.shift()();await new Promise(resolve=>setTimeout(resolve,5));assert.equal(reads,1);
 });
 await test('the trend view starts with the slide and repeated or obsolete switches cannot reactivate it',()=>{
  const elements=new Map(['records-view','token-trend-view','sharing-view','view-records','view-trends','view-sharing',
   'record-summary','trend-summary'].map(id=>[id,new Node('div')]));
  elements.get('view-sharing').hidden=false;
  const activations=[],start=source.indexOf('function setWorkspaceView(');
  const {setWorkspaceView}=vm.runInNewContext(source.slice(start,source.indexOf('$("view-records").onclick=',start))+'\nthis;',{
   workspaceView:'records',restoreSharingView:false,tokenTrendView:{active:false,setActive(active){this.active=active;activations.push(active);}},state:{tab:'headers'},
   $:id=>elements.get(id),hideSessionTitleTooltip(){},cancelTokenRead(){},refreshRequestClocks(){},localStorage:{setItem(){}},InspectorSharing:{setActive(){}}
  });
  setWorkspaceView('trends');setWorkspaceView('trends');
  assert.equal(elements.get('view-trends').attrs['aria-pressed'],'true');
  const visibleSummary=()=>['record-summary','trend-summary'].filter(id=>!elements.get(id).inert);
  assert.deepEqual(visibleSummary(),['trend-summary']);
  assert.deepEqual(activations,[true]);
  setWorkspaceView('sharing');
  assert.deepEqual(visibleSummary(),[]);
  setWorkspaceView('trends');setWorkspaceView('records');
  assert.deepEqual(visibleSummary(),['record-summary']);
  assert.deepEqual(activations,[true,false,true,false]);
 });
 await test('a partial page cannot flash the right two thirds before the left third arrives',async()=>{
  const rows=Array.from({length:900},(_,i)=>packet(3000+i,{created:now-1-i*8,upstream_usage:{input_tokens:5000},outbound_wire_bytes:4000}));
  let second,third,calls=0;
  const page2=new Promise(resolve=>second=resolve),page3=new Promise(resolve=>third=resolve);
  const {result,frames}=rendered([],{api:async()=>{
   calls++;if(calls===1)return rows.slice(0,300);if(calls===2)return page2;if(calls===3)return page3;return [];
  }});
  result.loadedBounds=null;
  const paints=[],draw=result.renderCharts.bind(result);
  result.renderCharts=(...args)=>{draw(...args);paints.push(result.charts[0].points.length);};
  const loading=result.refresh(true);
  try{
   await new Promise(resolve=>setTimeout(resolve,0));assert.equal(calls,2);
   assert.equal(result.previewPackets,null);assert.equal(frames.length,0);
   second(rows.slice(300,600));await new Promise(resolve=>setTimeout(resolve,0));
   assert.equal(frames.length,1);frames.shift()();
   assert.deepEqual(paints,[450]);assert.equal(result.loading,true);
   assert.ok(result.charts.every(chart=>chart.points.length===450&&chart.points[0].x<chart.bounds.left+2));
   third(rows.slice(600));await loading;
   assert.ok(paints.every(n=>n===450));assert.equal(result.previewBounds,null);
  }finally{second([]);third([]);result.cancelPending();}
 });
 await test('preview coverage is rechecked after folding idle time',()=>{
  const {result,frames}=rendered([]);result.loadedBounds=null;
  const rows=Array.from({length:300},(_,i)=>packet(4000+i,{created:i===299?now-3700:now-i-1}));
  const incoming=new Map(rows.map(row=>[row.id,row]));
  assert.equal(result.previewWindow(incoming,rows.at(-1).created,null),false);
  assert.equal(result.previewPackets,null);assert.equal(frames.length,0);
  for(let i=0;i<300;i++){
   const row=packet(4300+i,{created:now-3710-i*15});incoming.set(row.id,row);
  }
  assert.equal(result.previewWindow(incoming,now-8195,null),true);frames.shift()();
  assert.equal(result.chartModel.view.scale.gaps.length,1);assert.ok(result.chartModel.view.start<now-3700);
  assert.ok(result.covers(result.previewBounds,result.chartModel.view));
  assert.equal(result.previewWindow(incoming,now-9000,null),false);assert.equal(frames.length,0);
  result.cancelPending();assert.equal(result.previewBounds,null);
 });
 await test('the full visible window paints before older pages, holds during zoom and rolls back a failed snapshot',async()=>{
  let release,entered,reads=0;const second=new Promise(resolve=>entered=resolve),old=packet(900,{created:now-10,upstream_usage:{input_tokens:100}});
  const {result,frames}=rendered([old],{api:async()=>{if(++reads===1)return Array.from({length:300},(_,i)=>packet(i+1,{created:now-1-12*(i+1)}));entered();return new Promise(resolve=>release=resolve);}});
  const loading=result.refresh(true);await second;assert.equal(result.packets.size,1);assert.equal(result.previewPackets.size,301);
  frames.shift()();assert.equal(result.model().series[0].points.length,300);
  const preview=result.chartModel;
  result.setRange(4);assert.equal(result.loading,true);assert.equal(result.controller.signal.aborted,false);frames.shift()();assert.equal(reads,2);
  assert.equal(result.chartModel,preview);
  release({invalid:true});await loading;assert.equal(result.error,true);assert.equal(result.previewPackets,null);assert.equal(result.packets.size,1);assert.ok(result.packets.has(old.id));
 });
 await test('background pagination never publishes an intermediate snapshot over an existing graph',async()=>{
  const old=packet(1400,{created:now-15,upstream_usage:{input_tokens:42},outbound_wire_bytes:1000});
  let release,entered,reads=0;const second=new Promise(resolve=>entered=resolve);
  const {result,frames}=rendered([old],{api:async()=>{
   if(++reads===1)return Array.from({length:300},(_,i)=>packet(i+1,{upstream_usage:{input_tokens:2000},outbound_wire_bytes:10000}));
   entered();return new Promise(resolve=>release=resolve);
  }});
  result.lastFull=Date.now();const paths=result.charts.map(chart=>chartNodes(chart,'trend-curve')[0]);
  const pending=result.refresh(true);await second;
  assert.equal(result.previewPackets,null);assert.equal(frames.length,0);
  result.pan(-1);frames.shift()();
  for(const chart of result.charts)assert.equal(chart.points[0].packet.id,old.id);
  release([]);await pending;
  for(const [i,chart] of result.charts.entries()){
   assert.equal(chartNodes(chart,'trend-curve')[0],paths[i]);assert.equal(chart.points.length,300);
  }
 });
 await test('trend pages use the compact relay view and a single cursor per batch',async()=>{
  const queries=[],rows=Array.from({length:305},(_,i)=>packet(i+1,{created:now-i,upstream_usage:{input_tokens:i}}));
  const result=view({status:()=>({storage:{revision:1,oldest_created:rows.at(-1).created}}),api:async path=>{
   const q=new URL(path,'http://fixture').searchParams;queries.push(q);
   const start=q.has('after')?rows.findIndex(row=>row.id===q.get('after'))+1:0;
   return rows.slice(start,start+Number(q.get('limit')));
  }});
  await result.refresh();assert.equal(result.packets.size,305);assert.equal(queries.length,2);
  for(const q of queries){assert.equal(q.get('limit'),'300');assert.equal(q.get('view'),'trend');assert.equal(q.get('direction'),'desc');}
  assert.equal(result.packets.get(rows[302].id).upstream_usage.input_tokens,302);
 });
 await test('dense curves retain every hover point and event marker with bounded ordinary dots',()=>{
  const rows=Array.from({length:12000},(_,i)=>packet(i+1,{created:now-i/4,upstream_usage:{input_tokens:1000+i},outbound_wire_bytes:200000+i,...(i%1000===0?{usage_override_applied:true}: {})}));
  const {result}=rendered(rows);
  for(const chart of result.charts){assert.equal(chart.points.length,12000);assert.equal(chartNodes(chart,'trend-event-predictive').length,12);assert.ok(chart.svg.all(n=>n.tag==='circle').length<500);assert.equal(chartNodes(chart,'trend-curve').length,1);}
  for(const chart of result.charts){
   const point=chart.points.find(point=>!point.node);assert.ok(point);
   result.hover=point.packet.id;result.renderFocus();
   assert.equal(chart.focusLayer.children.length,1);
   const [node]=chart.focusLayer.children;assert.equal(node.tag,'circle');assert.equal(node.attrs.fill,point.series.color);
   assert.deepEqual(chartNodes(chart,'trend-hover-node'),[node]);
  }
 });
 await test('status metadata fixes the range before history arrives and a short page cannot shrink it',async()=>{
  let release,entered,reads=0;const started=new Promise(resolve=>entered=resolve),oldest=now-5.6*3600;
  const {result,ids}=rendered([],{status:()=>({storage:{revision:1,oldest_created:oldest},trend_packets_supported:true}),api:()=>{reads++;entered();return new Promise(resolve=>release=resolve);}});
  const slider=ids.get('trend-range-slider');assert.equal(slider.disabled,false);assert.ok(result.rangeLimit()>=5.6&&result.rangeLimit()<5.61);assert.equal(reads,0);
  const loading=result.refresh();await started;result.setRange(12);const selected=result.hours;
  release([packet(1201,{created:now-60})]);await loading;
  assert.ok(result.hours>=selected&&result.hours<selected+.001);assert.ok(result.rangeLimit()>5.6);assert.equal(reads,1);
 });
 await test('unknown bounds block zoom until status supplies the actual range',async()=>{
  let storage={revision:1},reads=0;
  const {result,ids}=rendered([],{status:()=>({storage}),api:async path=>{
   const q=new URL(path,'http://fixture').searchParams;reads++;
   assert.equal(q.get('direction'),'desc');
   return [packet(1203,{created:now-30})];
  }});
  const slider=ids.get('trend-range-slider');assert.equal(result.boundsReady,false);
  assert.equal(slider.disabled,true);assert.equal(Number(slider.max),1);result.setRange(12);assert.equal(result.hours,1);
  ids.get('trend-charts').events.get('wheel').callback({deltaY:120,preventDefault(){assert.fail('unknown bounds intercepted zoom');}});assert.equal(result.hours,1);
  let prevented=false;ids.get('trend-charts').events.get('wheel').callback({deltaY:120,ctrlKey:true,preventDefault(){prevented=true;}});assert.equal(prevented,true);assert.equal(result.hours,1);
  await result.refresh();assert.equal(reads,1);assert.equal(slider.disabled,true);
  storage={revision:2,oldest_created:now-5.6*3600};
  await result.refresh();assert.equal(reads,2);assert.equal(slider.disabled,false);
  assert.ok(result.rangeLimit()>5.6&&result.rangeLimit()<5.61);result.setRange(12);
  assert.ok(result.hours>5.6&&result.hours<5.61);
 });
 await test('canceled range discovery cannot overwrite newer metadata',async()=>{
  let release;const result=view({status:()=>({storage:{revision:1}}),api:()=>new Promise(resolve=>release=resolve)});result.boundsReady=false;
  const old=result.refresh();result.cancelPending();const expected=now-3*3600;
  result.services.status=()=>({storage:{revision:2,oldest_created:expected}});result.services.api=async()=>[packet(1204)];
  await result.refresh();release([packet(1205,{created:now-10*3600})]);await old;
  assert.equal(result.oldestCreated,expected);assert.equal(result.boundsReady,true);assert.equal(result.error,false);
 });
 await test('empty and failed range discovery stay bounded and can recover without a guessed maximum',async()=>{
  const {result,ids}=rendered([],{status:()=>({storage:{revision:1}}),api:async()=>{throw Error('offline');}});
  await result.refresh();assert.equal(result.error,true);assert.equal(ids.get('trend-range-slider').disabled,true);assert.equal(result.rangeLimit(),1);
  result.services.status=()=>({storage:{revision:1,oldest_created:null}});
  result.services.api=async()=>[];await result.refresh();assert.equal(result.error,false);assert.equal(result.boundsReady,true);assert.equal(result.rangeLimit(),1);
  result.services.status=()=>({storage:{revision:2,oldest_created:now-24*3600}});await result.refresh();assert.equal(result.rangeLimit(),12);
 });
 console.log(JSON.stringify({passed:checks}));
})().catch(error=>{console.error(error);process.exitCode=1;});
