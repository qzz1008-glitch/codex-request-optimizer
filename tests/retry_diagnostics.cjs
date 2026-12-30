const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('packet_inspector/ui/app.js', 'utf8');
const translations = fs.readFileSync('packet_inspector/ui/i18n.js', 'utf8');
const dictionaryStart = translations.indexOf('const english = {');
const dictionaryEnd = translations.indexOf('\n  };', dictionaryStart) + 5;
const dictionary = vm.runInNewContext(translations.slice(dictionaryStart, dictionaryEnd) + '\nenglish;');
let english = false;
const context = {t:key=>english?(dictionary[key]||key):key,tokenSortCache:null,listTokenCache:new Map()};
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('const nf = '),source.indexOf('let workspaceView=')),context);
vm.runInContext(source.slice(source.indexOf('function tokenVersion('),source.indexOf('function cancelTokenRead(')),context);
vm.runInContext(source.slice(source.indexOf('function packetStatus('), source.indexOf('function renderListTokens(')), context);
vm.runInContext(fs.readFileSync('packet_inspector/ui/session_ui.js','utf8'),context);
vm.runInContext('class Trends {\n' + source.slice(source.indexOf('  static events(packet)'), source.indexOf('  static markerShape(')) + '\n}\nthis.events=Trends.events;', context);
function packet(fields={}, count=0) {
  return {source:'live',capacity_retry_count:count, capacity_retry_diagnostic:{id:'request-1', journal_saved:true, journal_available:true,
    enabled:true, eligible:true, max_retries:3, retry_count:count, scheduled_retries:count,
    state:'finished', outcome:'success', stop_reason:'stream_committed', ...fields}};
}
assert.equal(context.packetProtection({native_retry_advised:true,capacity_retry_count:0}).retry,true);
assert.deepEqual(Array.from(context.events({native_retry_advised:true})),['retry']);
assert.equal(context.packetProtection({bad_request_retry_count:2,capacity_retry_count:0}).retry,true);
assert.equal(context.autoRetryCount({bad_request_retry_count:2,capacity_retry_count:0}),2);
assert.deepEqual(Array.from(context.events({bad_request_retry_count:2})),['retry']);
let p = packet({outcome:'capacity_error',capacity_error_seen:true,stop_reason:'retry_limit'},3);
assert.equal(context.packetProtection(p).retry, true);
assert.deepEqual(Array.from(context.events(p)), ['retry']);
p = packet({enabled:false,outcome:'capacity_error',capacity_error_seen:true,stop_reason:'disabled'});
assert.equal(context.packetProtection(p).retry, false);
assert.equal(context.packetProtection(packet({scheduled_retries:1})).retry, false);
assert.deepEqual(Array.from(context.events(packet({scheduled_retries:1}))), []);

function node(tag,text='') {
  const classes=new Set();
  return {tag,tagName:tag,localName:tag,text,children:[],dataset:{},attributes:{},style:{},
    get textContent(){return text+this.children.map(child=>child.textContent).join('');},
    set textContent(value){text=value;this.children.length=0;},
    classList:{add(...values){values.forEach(value=>classes.add(value));},contains(value){return classes.has(value);},
      toggle(value,enabled){if(enabled)classes.add(value);else classes.delete(value);}},
    append(...children){this.children.push(...children);},setAttribute(name,value){this.attributes[name]=value;},
    querySelectorAll(selector){assert.equal(selector,'[data-protection]');return descendants(this).filter(child=>child.dataset.protection);},
    get lastChild(){return this.children.at(-1);}};
}
function descendants(root){return root.children.flatMap(child=>[child,...descendants(child)]);}
let rendered;
const opened=[];
Object.assign(context, {
  URL,requestBodyView:null,sessionSummaries:[],uiI18n:{labels:values=>values,get language(){return english?'en':'zh';}},
  state:{status:{packet_size_protection_enabled:true,capacity_retry_enabled:true,image_analysis_mode:'optimized',
    open_directory_supported:true,open_image_supported:true,reveal_image_supported:true}},
  document:{hidden:true,createDocumentFragment:()=>node('fragment'),createElementNS:(_,tag)=>node(tag)},
  requestMetrics:{place(){},close(){}},
  el:(tag,cls,text)=>Object.assign(node(tag,text),{className:cls||''}),
  $:id=>id==='headers-content'?{querySelectorAll:()=>[]}:id==='packet-protection-panel'?rendered?.children.find(child=>child.id===id):null,
  reconcileContent:(_,root)=>{rendered=root;},api:async(route,data)=>{opened.push([route,data.path]);return {opened:true};},
  fail:error=>{throw error;}
});
vm.runInContext(source.split(/\r?\n/).filter(line=>/^function (originalBytes|compressedBytes|compact|bytes|signed)\(|^const states\b/.test(line)).join('\n'),context);
vm.runInContext(source.slice(source.indexOf('function panel('),source.indexOf('function table(')),context);
vm.runInContext(source.slice(source.indexOf('function setText('),source.indexOf('function reconcileContent(')),context);
vm.runInContext(source.slice(source.indexOf('function fact('),source.indexOf('function showTab(')),context);
vm.runInContext(source.slice(source.indexOf('function purposeFromMetadata('),source.indexOf('const dateFormat =')),context);
vm.runInContext(source.slice(source.indexOf('function hasModelTokenUsage('),source.indexOf('function isToolSearch(')),context);
vm.runInContext(source.slice(source.indexOf('function localImagePath('),source.indexOf('function renderHeaders(')),context);
vm.runInContext(source.slice(source.indexOf('function renderProtectionPanelState('),source.indexOf('function bars(')),context);
vm.runInContext(source.slice(source.indexOf('function renderHeaders('),source.indexOf('async function setInterfaceLanguage(')),context);
vm.runInContext(source.slice(source.indexOf('function packetDetailVersion('),source.indexOf('async function selectPacket(')),context);
const waitingPacket={id:'pending',state:'captured',status:null};
for(const fields of [{image_paths:['C:\\image.png']},{live_timing:{started_at_ms:1700000000000}},
  {upstream_usage:{input_tokens:123},reported_usage:{input_tokens:500000}},
  {configured_retry_delay_ms:30000},{upstream_retry_delay_ms:355000},{overflow_round_sizes:[300000,200000,null]},
  {overflow_round_durations_ms:[2300]},{overflow_round_started_ms:1700000000000},
  {decoded_bytes:345},{transport_input_bytes:1000},{transport_wire_bytes:500},
  {overflow_cache_hit:true,relay_wire_bytes:1000},{image_upload_before_bytes:1200000},{image_upload_images:[{width:1600,height:900}]}])
  assert.notEqual(context.packetDetailVersion({...waitingPacket,...fields}),context.packetDetailVersion(waitingPacket),
    'Protection details must refresh even if request status has not changed');
const labels=['大小预测','超限压缩','容量重试'];
function protection(){return rendered.children.at(-1);}
function rows(){return protection().children.filter(child=>child.dataset.protection);}
function headings(){return rows().map(row=>{
  const heading=row.children[0],status=heading.lastChild;
  assert.equal(heading.lastChild.text,row.dataset.triggered==='true'?'✓':'—');
  assert.equal(status.dataset.hint,undefined);
  assert.equal(status.attributes['aria-label'],context.t(row.dataset.triggered==='true'?'已触发':'未触发'));
  assert.equal(status.attributes.role,'img');
  assert.equal(row.dataset.mechanism,row.dataset.renderKey.replace('protection:',''));
  return {label:heading.children[0].text,value:status.text};
});}
function details(key){return rows().find(row=>row.dataset.renderKey==='protection:'+key)?.children[1];}
function roundFacts(){return details('overflow').children.map(row=>{
  const [name,value]=row.children;
  const result=value.children[0];
  return [name.text,result.dataset.state,value.text+result.text];
});}
function roundTimes(){return details('overflow').children.map(row=>row.lastChild.children[1]?.textContent);}
function fields(root){return Object.fromEntries(descendants(root).filter(child=>child.className==='fact-row').map(row=>[row.children[0].text,row.children[1].text]));}
function overviewTitles(){return rendered.children.map(section=>{
  assert.equal(section.children[0].tag,'h2');
  return section.children[0].text;
});}
function basicFacts(){
  const facts=fields(rendered.children[0]);
  for(const row of descendants(rendered.children[0]).filter(child=>child.className==='fact-row')){
    const button=row.lastChild.children[0];
    if(button?.className==='request-metric')facts[row.children[0].text]=button.textContent;
    if(row.lastChild.id==='request-status-value')
      facts[row.children[0].text]=descendants(row).find(n=>n.className?.startsWith('request-status ')).textContent;
  }
  return facts;
}
function forwardedFacts(){return fields(rendered.children[1]);}
function tokenPart(kind){return descendants(rendered.children[0]).find(node=>node.className==='token-subset'&&node.dataset.kind===kind);}
function metric(kind){return descendants(rendered.children[0]).find(n=>n.attributes['aria-controls']==='request-breakdown-'+kind);}
function metricDescription(kind){return metric(kind).attributes['aria-label'];}
function forwardingPart(cls,root=rendered.children[1]){return descendants(root).find(node=>node.className===cls);}
function compressionMethod(){
  const transport=forwardingPart('forwarding-transport')||forwardingPart('forwarding-total');
  return transport&&forwardingPart('forwarding-method',transport)?.text;
}
function sizeRow(row){
  const [label,before,delta,after]=row.children;
  return [label.text||forwardingPart('image-comparison-label',label).text,before.children[0].lastChild.text,
    delta.children[0].textContent,after.children[0].lastChild.text];
}
function comparisonRows(){return descendants(rendered.children[1]).filter(child=>child.className==='image-comparison-row')
  .map(row=>[...sizeRow(row),forwardingPart('image-compare-button',row.children[0]).attributes['aria-label'].split(' · ').at(-1)]);}
function protectionFacts(){return Object.fromEntries(headings().map(row=>[row.label,row.value]));}
const mechanisms=['predictive','overflow','retry'];
for(let mask=0;mask<2**mechanisms.length;mask++) {
  const active=mechanisms.filter((_,index)=>mask&(1<<index));
  const meta={source:'live',usage_override_applied:active.includes('predictive'),overflow_cache_hit:active.includes('overflow'),
    native_retry_advised:active.includes('retry'),image_isolation_applied:true,image_direct_count:2,image_upload_optimized:true};
  const flags=context.packetProtection(meta),markers=context.renderProtectionMarkers(flags);
  assert.deepEqual(Object.keys(flags).filter(key=>flags[key]),active);
  if(!active.length)assert.equal(markers,null);
  else {
    assert.equal(markers.attributes.role,'img');
    assert.deepEqual(Array.from(markers.children,child=>child.dataset.mechanism),active,'Simultaneous mechanisms must all remain visible');
    assert.equal(markers.attributes['aria-label'],active.map(key=>labels[mechanisms.indexOf(key)]).join(' · ')+' · 已触发');
    for(const marker of markers.children)assert.equal(marker.dataset.hint,labels[mechanisms.indexOf(marker.dataset.mechanism)]+' · 已触发');
  }
  context.renderHeaders(meta);
  const [heading,...items]=protection().children;
  assert.equal(protection().tag,'section');
  assert.equal(heading.tag,'h2');
  assert.equal(heading.text,'请求保护');
  assert.equal(protection().attributes['aria-label'],heading.text);
  assert.deepEqual(items,rows(),'Protection rows are direct children of the section');
  assert.deepEqual(Array.from(headings(),row=>row.value),mechanisms.map(key=>active.includes(key)?'✓':'—'));
}
assert.equal(context.renderProtectionMarkers(context.packetProtection({image_isolation_removed:1})),null);
assert.equal(context.renderProtectionMarkers(context.packetProtection({image_upload_optimized:true})),null,
  'Resizing an image is ordinary compression and must not create a special mechanism marker');
context.renderHeaders(packet({outcome:'capacity_error',capacity_error_seen:true,stop_reason:'retry_limit'},3));
assert.deepEqual(Array.from(headings(),row=>row.label),labels);
assert.equal(headings()[2].value,'✓');
assert.deepEqual(fields(details('retry')),{});
context.renderHeaders(packet({journal_available:false}));
assert.equal(headings()[2].value,'—');
assert.equal(details('retry'),undefined);
context.renderHeaders(packet({outcome:'cancelled',scheduled_retries:1}));
assert.equal(headings()[2].value,'—');
context.renderHeaders({capacity_retry_count:1});
assert.equal(headings()[2].value,'✓');
assert.deepEqual(fields(details('retry')),{});
context.renderHeaders({native_retry_advised:true});
assert.equal(headings()[2].value,'✓');
assert.deepEqual(fields(details('retry')),{});
context.renderHeaders({source:'live',native_retry_advised:true,capacity_retry_count:0,
  native_retry_delay_ms:355000,capacity_retry_diagnostic:{max_retries:15,scheduled_retries:1}});
assert.equal(headings()[2].value,'✓');
const retryValue=()=>details('retry').children.at(-1).lastChild;
assert.deepEqual(fields(details('retry')),{'重试时间':'355 秒'});
assert.equal(retryValue().dataset.hint,'未记录 · 本地设置\n未记录 · 上游要求（Retry-After）','A legacy delay cannot stand in for either input');
const retryMeta={native_retry_advised:true,native_retry_delay_ms:355000,configured_retry_delay_ms:30000,upstream_retry_delay_ms:355000};
context.renderHeaders(retryMeta);
assert.deepEqual(fields(details('retry')),{'重试时间':'355 秒'});
assert.equal(retryValue().dataset.hint,'max(30, 355)\n30 秒 · 本地设置\n355 秒 · 上游要求（Retry-After）');
context.renderHeaders({...retryMeta,bad_request_retry_count:2});
assert.deepEqual(fields(details('retry')),{'重试时间':'355 秒'});
for(const upstream of [0,10000,null]) {
  context.renderHeaders({...retryMeta,native_retry_delay_ms:30000,upstream_retry_delay_ms:upstream});
  assert.deepEqual(fields(details('retry')),{'重试时间':'30 秒'});
  const hint=upstream===null?'30 秒 · 本地设置\n未提供有效值 · 上游要求（Retry-After）':
    `max(30, ${upstream/1000})\n30 秒 · 本地设置\n${upstream/1000} 秒 · 上游要求（Retry-After）`;
  assert.equal(retryValue().dataset.hint,hint);
}
english=true;
context.renderHeaders(retryMeta);
assert.deepEqual(fields(details('retry')),{'Retry wait':'355 s'});
assert.equal(retryValue().dataset.hint,'max(30, 355)\n30 s · Local setting\n355 s · Upstream Retry-After');
english=false;
context.renderHeaders({});
assert.deepEqual(Array.from(headings(),row=>row.value),labels.map(()=>'—'));
assert(rows().every(row=>row.children.length===1),'Untriggered protections must have no detail fields');
const modelCall={method:'POST',path:'/responses',status:200,state:'complete'};
const usage={input_tokens:105604,input_tokens_details:{cached_tokens:103267,cache_write_tokens:120},
  output_tokens:413,output_tokens_details:{reasoning_tokens:18},total_tokens:106017};
context.renderHeaders({...modelCall,upstream_usage:usage,usage_override_applied:true,
  reported_usage:{input_tokens:500000},details_evicted:true});
assert.deepEqual(overviewTitles(),['基本信息','转发处理','请求保护']);
assert.equal(basicFacts()['输入 Token'],'105,604');
assert.equal(basicFacts()['输出 Token'],'413');
assert.equal(metricDescription('input'),'输入 Token · 105,604\n缓存命中 · 103,267 · 97.8%\n未命中 · 2,337 · 2.2%');
assert.equal(metricDescription('output'),'输出 Token · 413\n推理 · 18 · 4.4%\n非推理输出 · 395 · 95.6%');
assert.equal(metric('input').disabled,false);
context.renderHeaders({...modelCall,reported_usage:usage});
assert.equal(metricDescription('input'),'输入 Token · —');
assert.equal(metricDescription('output'),'输出 Token · —');
assert.equal(tokenPart('input').children.length,0);
const native={...modelCall,id:'native'};
const history={state:'available',source:'codex_history',input_tokens:1540,output_tokens:26};
for(const [packet,data,expected] of [
  [native,history,['1,540','26']],
  [native,{...history,estimated:true},['—','—']],
  [{...native,usage_override_applied:true},history,['—','—']],
  [{...native,overflow_cache_hit:true},history,['—','—']],
  [{...native,upstream_usage:usage},history,['105,604','413']]
]){
  context.listTokenCache.set(packet.id,{version:context.tokenVersion(packet),expires:Infinity,data});
  context.renderHeaders(packet);
  assert.deepEqual([basicFacts()['输入 Token'],basicFacts()['输出 Token']],expected);
}
for(const pending of [
  {is_compaction:true,path:'/responses/compact'},
  {request_kind:'image_generation',path:'/images/generations'},
  {request_kind:'image_edit',path:'/images/edits'}
]){
  context.renderHeaders({...modelCall,...pending,state:'captured'});
  assert.equal(descendants(rendered).filter(n=>n.className==='request-metric').length,0);
  assert.equal(tokenPart('input'),undefined);
  assert.equal(tokenPart('output'),undefined);
}
context.renderHeaders({...modelCall,upstream_usage:{input_tokens:0,input_tokens_details:{cached_tokens:0},output_tokens:0}});
assert.equal(metricDescription('input'),'输入 Token · 0');
assert.equal(metric('input').textContent,'0');
assert.equal(metric('input').disabled,true);
assert.equal(tokenPart('input').children.length,0);
assert.equal(tokenPart('output').children.length,0);
context.renderHeaders({...modelCall,upstream_usage:{...usage,input_tokens_details:{cached_tokens:105605},
  output_tokens_details:{reasoning_tokens:-1}}});
assert.equal(tokenPart('input').children.length,0);
assert.equal(tokenPart('output').children.length,0);
assert.equal(metricDescription('input'),'输入 Token · 105,604');
assert.equal(metric('input').textContent,'105,604');
assert.equal(metric('input').disabled,true);
context.renderHeaders({...modelCall,upstream_usage:{...usage,input_tokens_details:{cached_tokens:105603},
  output_tokens:5000,output_tokens_details:{reasoning_tokens:1}}});
assert.equal(metricDescription('input'),'输入 Token · 105,604\n缓存命中 · 105,603 · >99.9%\n未命中 · 1 · <0.1%');
assert.equal(metricDescription('output'),'输出 Token · 5,000\n推理 · 1 · <0.1%\n非推理输出 · 4,999 · >99.9%');
context.renderHeaders({...modelCall,path:'/alpha/search',request_kind:'tool_search'});
assert.equal(basicFacts()['输入 Token'],undefined);
english=true;
context.renderHeaders({...modelCall,is_compaction:true,upstream_usage:{...usage,input_tokens_details:{cached_tokens:0}}});
assert.equal(metricDescription('input'),'Input tokens · 105,604\nCache hits · 0 · 0%\nCache misses · 105,604 · 100%');
assert.equal(metric('output').textContent,'413');
assert.equal(tokenPart('input').children[0].hidden,true);
assert.equal(metricDescription('output').includes('Reasoning · '),true);
english=false;
// A summary can turn a compressed packet into a small identity upload. The
// encoding/level displayed next to the pre-summary size must describe that size.
const interrupted={source:'live',state:'relay_error',status:200,
  relay_content_encoding:'identity',relay_zstd_level:null,
  overflow_compaction_calls:1,overflow_original_wire_bytes:1004951,
  usage_override_request_bytes:1004951,usage_override_trigger_bytes:950000};
context.renderHeaders(interrupted);
assert.equal(forwardingPart('forwarding-transport'),undefined);
assert.equal(protectionFacts()['大小预测'],'—');
assert.equal(protectionFacts()['超限压缩'],'✓');
assert.deepEqual(roundFacts(),[],'A missing original result cannot prove that a round completed');
context.renderHeaders({...interrupted,transport_content_encoding:'zstd',transport_zstd_level:17});
assert.equal(compressionMethod(),'zstd · 17 级');
context.renderHeaders({...interrupted,transport_content_encoding:'zstd',transport_zstd_level:22});
assert.equal(compressionMethod(),'zstd · 22 级');
context.renderHeaders({...interrupted,state:'streaming'});
assert.equal(protectionFacts()['大小预测'],'—');
context.renderHeaders({...interrupted,state:'complete',usage_override_applied:true,
  request_token_estimate:{source:'codex_estimate',estimated:true,state:'available',input_tokens:230000},
  upstream_usage:{input_tokens:19643,input_tokens_details:{cached_tokens:15000}},reported_usage:{input_tokens:500000},relay_wire_bytes:95000,outbound_wire_bytes:91000});
assert.deepEqual(Object.keys(basicFacts()).filter(label=>label.startsWith('输入 Token')),['输入 Token']);
assert.equal(metric('input').textContent,'19,643');
assert.match(metricDescription('input'),/缓存命中 · 15,000 · 76.4%/);
assert.equal(forwardedFacts()['上游实际输入 Token'],undefined);
assert.equal(protectionFacts()['大小预测'],'✓');
assert.deepEqual(fields(details('predictive')),{'上下文占用':'19,643 Token'});
assert.deepEqual(roundFacts(),[['第1轮','complete','1.00 MB → 95.0 KB']]);
assert.deepEqual(roundTimes(),[undefined],'No synthetic timing for old packets');
assert.equal(details('overflow').children[0].lastChild.dataset.hint,'1,004,951 B → 95,000 B');
context.renderHeaders({...interrupted,overflow_compaction_calls:4,overflow_final_wire_bytes:95000});
assert.deepEqual(roundFacts(),[['共 4 轮','complete','1.00 MB → 95.0 KB']],'Do not invent individual rounds for historical totals');
context.renderHeaders({...interrupted,usage_override_applied:true});
assert.deepEqual(fields(details('predictive')),{'上下文占用':'—'});
context.renderHeaders({...interrupted,state:'complete',usage_override_applied:false,reported_usage:{input_tokens:500000}});
assert.equal(protectionFacts()['大小预测'],'—');
assert.equal(details('predictive'),undefined);
context.renderHeaders({source:'live',relay_content_encoding:'zstd',relay_zstd_level:1});
assert.equal(compressionMethod(),'zstd · 1 级');
assert.equal(forwardedFacts()['文本压缩'],undefined);
assert.equal(forwardedFacts()['压缩方式'],undefined);
assert.equal(forwardedFacts()['压缩等级'],undefined);
for(const meta of [{},{relay_zstd_level:1}]) {
  context.renderHeaders(meta);
  assert.equal(forwardingPart('forwarding-transport'),undefined,'Missing encoding must remain unknown');
  assert.equal(compressionMethod(),undefined);
}
context.renderHeaders({relay_content_encoding:'identity',relay_zstd_level:1});
assert.equal(forwardingPart('forwarding-transport'),undefined);
assert.equal(compressionMethod(),undefined);
context.renderHeaders({relay_content_encoding:'gzip'});
assert.equal(compressionMethod(),'gzip');
const plainRequest={decoded_bytes:1119700,transport_wire_bytes:503100,transport_content_encoding:'zstd',transport_zstd_level:16};
for(const transport_input_bytes of [1119700,undefined]){
  context.renderHeaders({...plainRequest,transport_input_bytes});
  const total=forwardingPart('forwarding-total');
  assert.deepEqual(sizeRow(total),['请求大小','1,119.7 KB','↓ 55.1%','503.1 KB']);
  assert.equal(forwardingPart('forwarding-method',total.children[3]).text,'zstd · 16 级');
  assert.equal(forwardingPart('forwarding-transport'),undefined,'Do not repeat the total for a single compression step');
}
context.renderHeaders({...plainRequest,transport_input_bytes:1119699});
assert.equal(forwardingPart('forwarding-method',forwardingPart('forwarding-total')),undefined);
assert.equal(compressionMethod(),'zstd · 16 级','Retain a distinct compression input even when rounded sizes match');
const historicalImageRequest={source:'live',model:'example',state:'complete',status:200,duration_ms:1300,response_summary:{status:'completed'},
  decoded_bytes:2806092,transport_input_bytes:1931967,inline_image_bytes:874125,
  transport_content_encoding:'zstd',transport_zstd_level:16,overflow_original_wire_bytes:954743};
context.renderHeaders(historicalImageRequest);
assert.deepEqual(basicFacts(),{'模型':'example','状态':'完成'});
const statusField=descendants(rendered).find(n=>n.id==='request-status-value');
assert.equal(statusField.children[0].children[0],metric('duration'));
assert.equal(metric('duration').lastChild.textContent,'1.3 秒');
const oldBar=descendants(rendered).find(n=>n.className==='request-duration-bar');
assert.equal(oldBar.children.length,0);
assert.equal(metricDescription('duration'),'完成 · 耗时 · 1.3 秒');
assert.equal(metric('duration').disabled,true);
const phases=packet=>Array.from(context.requestDurationParts(packet),p=>[p.phase,p.value]);
for(const state of ['captured','streaming']){
  const active={...modelCall,state,headers_ms:230,send_started_ms:80,upstream_usage:usage};
  assert.equal(context.requestPending(active),true);
  assert.deepEqual(phases(active),[]);
  context.renderHeaders(active);
  const metrics=descendants(rendered).filter(el=>el.className==='request-metric');
  assert.equal(metrics.length,0);
  assert.equal(basicFacts()['状态'],state==='streaming'?'响应中':'待响应');
  assert.equal(descendants(rendered).some(n=>n.className==='request-result-fields'),false);
}
for(const [failure,phase] of [
  [{status:429},'failed'],[{response_summary:{status:'failed'}},'failed'],
  [{response_summary:{status:'cancelled'}},'interrupted'],[{state:'client_disconnected'},'interrupted'],
  [{state:'relay_error',client_error_status:502,network_error:{message:'Timeout'}},'failed']
]){
  const packet={...modelCall,source:'live',duration_ms:1250,upstream_usage:usage,...failure};
  context.renderHeaders(packet);
  assert.equal(context.packetStatus(packet),phase);
  assert.equal(metric('duration').children[0].className,'request-status request-'+phase);
  assert.equal(basicFacts()['输入 Token'],undefined);
  assert.equal(basicFacts()['输出 Token'],undefined);
  assert.equal(metric('duration').lastChild.textContent,'1.3 秒');
  assert.equal(basicFacts()['错误代码'],undefined);
  const expected=failure.network_error?'HTTP 502 · Timeout':failure.status===429?'HTTP 429 · 请求过于频繁':
    phase==='failed'?'未记录具体原因':undefined;
  assert.equal(basicFacts()['错误原因'],expected);
}
const diagnosticId='abcde0123456789ffedcba9876543210';
const proxyError={source:'live',state:'relay_error',client_error_status:407,network_error:{
  diagnostic_id:diagnosticId,phase:'proxy_connect',proxy_status:407,
  message:'代理 CONNECT 失败（proxy.example:8080）: HTTP 407 Proxy Authentication Required；请求正文尚未发送。 诊断 ID: '+diagnosticId
}};
function errorContent(){
  return descendants(rendered.children[0]).find(n=>n.className==='request-error-content').children.map(n=>n.textContent);
}
context.renderHeaders(proxyError);
assert.equal(basicFacts()['错误原因'],'HTTP 407 · 代理要求身份验证');
assert.equal(metric('error').attributes['aria-describedby'],'request-breakdown-error');
assert.deepEqual(errorContent(),['代理要求身份验证HTTP 407','代理地址','proxy.example:8080','发送状态','请求正文尚未发送',
  'Proxy Authentication Required','诊断 ID',diagnosticId]);
english=true;
context.renderHeaders({state:'relay_error',network_error:{message:proxyError.network_error.message}});
assert.equal(basicFacts()['Error reason'],'HTTP 407 · Proxy authentication required');
assert.deepEqual(errorContent(),['Proxy authentication requiredHTTP 407','Proxy address','proxy.example:8080',
  'Send status','Request body not sent','Diagnostic ID',diagnosticId]);
english=false;
context.renderHeaders({state:'relay_error',client_error_status:407,network_error:{message:'Unrecognized proxy response'}});
assert.deepEqual(errorContent(),['代理要求身份验证HTTP 407','Unrecognized proxy response'],'A 407 alone does not establish the send status');
context.renderHeaders({state:'relay_error',client_error_status:502,network_diagnostic_id:diagnosticId,
  network_error:{message:'DNS 或 TCP 连接失败: TimeoutError: timeout\nsecond line'}});
assert.equal(basicFacts()['错误原因'],'HTTP 502 · DNS 或 TCP 连接失败');
assert.deepEqual(errorContent(),['DNS 或 TCP 连接失败HTTP 502','TimeoutError: timeout\nsecond line','诊断 ID',diagnosticId]);
context.renderHeaders({state:'relay_error',relay_error:'Unrecognized failure\nOriginal details'});
assert.equal(basicFacts()['错误原因'],'Unrecognized failure');
assert.deepEqual(errorContent(),['错误原因','Unrecognized failure\nOriginal details']);
for(const state of ['interrupted','client_disconnected','complete','relay_error'])
  assert.equal(context.requestPending({state}),false);
const timed={duration_ms:2000,headers_ms:800,send_started_ms:100,retry_started_ms:300,sent_ms:500};
assert.deepEqual(phases(timed),[['prepare',100],['retry',200],['send',200],['wait',300],['receive',1200]]);
const compressed={...timed,transport_compression_ms:10,overflow_compaction_ms:60,overflow_round_durations_ms:[20,30]};
assert.deepEqual(phases(compressed),[['prepare',30],['compress',10],['compact',60],['retry',200],
  ['send',200],['wait',300],['receive',1200]]);
assert.deepEqual(phases({...timed,transport_compression_ms:.011}).map(([key])=>key),
  ['prepare','compress','retry','send','wait','receive']);
assert.deepEqual(phases({...timed,transport_compression_ms:90,overflow_compaction_ms:50}),phases(timed));
assert.deepEqual(phases({...timed,transport_compression_ms:-2,overflow_compaction_ms:101}),phases(timed));
assert.deepEqual(phases({duration_ms:900,state:'relay_error',request_stage:'compacting',
  transport_compression_ms:10,overflow_compaction_ms:850}),[['prepare',40],['compress',10],['compact',850]]);
assert.deepEqual(phases({duration_ms:2000,headers_ms:800,overflow_compaction_ms:600}),
  [['compact',600],['wait',200],['receive',1200]]);
assert.deepEqual(phases({duration_ms:2000,headers_ms:800}),[['wait',800],['receive',1200]]);
assert.deepEqual(phases({duration_ms:2000,headers_ms:800,send_started_ms:100}),[['prepare',100],['wait',700],['receive',1200]]);
assert.deepEqual(phases({...timed,sent_ms:210}),[['prepare',100],['retry',200],['wait',500],['receive',1200]]);
assert.deepEqual(phases({...timed,headers_ms:null}),[['prepare',100],['retry',200],['send',200],['wait',1500]]);
for(const bad of [{duration_ms:0},{duration_ms:null},{headers_ms:-1},{headers_ms:2100}]){
  assert.deepEqual(phases({...timed,...bad}),[]);
}
assert.equal(context.durationText(87.1),'87.1 ms');
assert.equal(context.requestDurationValue(460,true).textContent,'0 秒');
assert.equal(context.requestDurationValue(12600,true).textContent,'12 秒');
assert.equal(context.durationText(.01),'<0.1 ms');
assert.equal(context.durationText(1000),'1.0 秒');
assert.equal(context.durationText(1234),'1.2 秒');
assert.equal(context.durationText(1250),'1.3 秒');
assert.equal(context.durationText(10821554),'10,821.6 秒');
assert.equal(context.durationText(null),'—');
for(const [ms,expected] of [[0,'0.00 秒'],[2,'<0.01 秒'],[20,'0.02 秒'],[435,'0.44 秒'],
    [1000,'1.0 秒'],[12560,'12.6 秒'],[10821554,'10,821.6 秒']])
  assert.equal(context.requestDurationValue(ms).textContent,expected);
assert.notEqual(context.packetDetailVersion(timed),context.packetDetailVersion({...timed,sent_ms:510}));
for(const field of ['transport_compression_ms','overflow_compaction_ms'])
  assert.notEqual(context.packetDetailVersion(timed),context.packetDetailVersion({...timed,[field]:10}));
english=true;
context.renderHeaders({...historicalImageRequest,...timed});
assert.equal(context.requestDurationValue(375).textContent,'0.38 s');
const durationBar=descendants(rendered).find(n=>n.className==='request-duration-bar');
assert.equal(basicFacts().Duration,undefined);
assert.equal(metric('duration').lastChild.textContent,'2.0 s');
assert.ok(metricDescription('duration').startsWith(metric('duration').children[0].textContent+' · Duration · 2.0 s'));
assert.deepEqual(durationBar.children.map(s=>Number(s.style.flexGrow)),[5,10,10,15,60]);
assert.match(metricDescription('duration'),/Prior attempts · 200 ms · 10%/);
assert.match(metricDescription('duration'),/Receive response · 1.2 s · 60%/);
context.renderHeaders({...historicalImageRequest,...compressed});
const hint=metricDescription('duration');
assert.match(hint,/Transfer compression · 10 ms · 0.5%/);
assert.match(hint,/Over-limit compaction · 60 ms · 3%/);
english=false;
context.renderHeaders(historicalImageRequest);
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','2,806.1 KB','↓ 66.0%','954.7 KB']);
assert.equal(forwardingPart('forwarding-parts'),undefined);
assert.equal(compressionMethod(),'zstd · 16 级');
assert.deepEqual(sizeRow(forwardingPart('forwarding-transport').children[0]),['整包压缩','1,932.0 KB','↓ 50.6%','954.7 KB']);
assert.deepEqual(overviewTitles(),['基本信息','转发处理','请求保护']);
const list=rendered.children[0].children[1];
assert.equal(list.tag,'dl');
assert(list.children.every(row=>row.children[0].tag==='dt'&&row.children[1].tag==='dd'));
assert.equal(forwardingPart('forwarding-table').tag,'table');
// The original JSON, both image files and the input to zstd have different byte counts.
const twoImages={source:'live',decoded_bytes:3124488,inline_image_bytes:1376700,transport_content_encoding:'zstd',
  transport_zstd_level:16,transport_input_bytes:1802350,transport_wire_bytes:965083,image_upload_optimized:true,
  image_upload_images:[{original_bytes:551366,bytes:13032,original_format:'PNG',format:'WEBP',field:'/input/28/content/2/image_url'},
                       {original_bytes:481123,bytes:27854,original_format:'PNG',format:'WEBP',field:'/input/28/content/3/image_url'}]};
context.renderHeaders(twoImages);
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','3,124.5 KB','↓ 69.1%','965.1 KB']);
assert.equal(forwardingPart('forwarding-method',forwardingPart('forwarding-total')),undefined);
assert.equal(forwardingPart('forwarding-change smaller'),undefined);
assert.equal(forwardingPart('forwarding-percent').dataset.hint,'-2,159.405 KB');
assert.equal(forwardingPart('forwarding-parts'),undefined);
const summary=forwardingPart('forwarding-images').children[0];
assert.deepEqual(sizeRow(summary),['图片转换','1,032.5 KB','↓ 96.0%','40.9 KB']);
assert.equal(summary.children[1].dataset.hint,'1,032.489 KB');
assert.equal(summary.children[3].dataset.hint,'40.886 KB');
assert.deepEqual(comparisonRows(),[['@28.2','551.4 KB','↓ 97.6%','13.0 KB','对比视图'],['@28.3','481.1 KB','↓ 94.2%','27.9 KB','对比视图']]);
const zstd=forwardingPart('forwarding-transport').children[0];
assert.deepEqual(sizeRow(zstd),['整包压缩','1,802.4 KB','↓ 46.5%','965.1 KB']);
assert.equal(forwardingPart('forwarding-percent',zstd).dataset.hint,'-837.267 KB');
assert.equal(zstd.children[1].dataset.hint,'1,802.35 KB');
assert.deepEqual(descendants(forwardingPart('forwarding-table')).filter(n=>n.className==='forwarding-method').map(n=>n.text),
  ['PNG','WebP','PNG','WebP','zstd · 16 级']);
context.renderHeaders({...twoImages,transport_input_bytes:twoImages.decoded_bytes});
assert(forwardingPart('forwarding-transport'),'Keep conversion and compression distinct even when image rewriting preserves size');
context.renderHeaders({...twoImages,image_upload_images:[null,twoImages.image_upload_images[1]]});
assert.equal(forwardingPart('image-comparison-row').dataset.renderKey,'image:1');
assert.deepEqual(sizeRow(forwardingPart('forwarding-images').children[0]),['图片转换','—','—','—'],'Never show a partial sum');
context.renderHeaders({decoded_bytes:500,outbound_wire_bytes:530,relay_content_encoding:'identity'});
assert.equal(forwardingPart('forwarding-change larger'),undefined);
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','500 B','↑ 6.0%','530 B']);
assert.equal(forwardingPart('forwarding-percent').dataset.hint,'+30 B');
assert.equal(forwardingPart('forwarding-images'),undefined);
assert.equal(forwardingPart('forwarding-parts'),undefined);
assert.equal(forwardingPart('forwarding-transport'),undefined);
context.renderHeaders({decoded_bytes:500,outbound_wire_bytes:500});
assert.equal(sizeRow(forwardingPart('forwarding-total'))[2],'0%');
context.renderHeaders({decoded_bytes:0,outbound_wire_bytes:30});
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','0 B','—','30 B']);
context.renderHeaders({decoded_bytes:2000,outbound_wire_bytes:500});
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','2,000 B','↓ 75.0%','500 B']);
assert.equal(forwardingPart('forwarding-percent').dataset.hint,'-1,500 B');
context.renderHeaders({decoded_bytes:999,outbound_wire_bytes:1000});
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','999 B','↑ 0.1%','1,000 B']);
context.renderHeaders({decoded_bytes:1000,outbound_wire_bytes:1100});
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','1.0 KB','↑ 10.0%','1.1 KB']);
assert.equal(forwardingPart('forwarding-percent').dataset.hint,'+0.1 KB');
context.renderHeaders({decoded_bytes:2000000,outbound_wire_bytes:1999999});
assert.deepEqual(sizeRow(forwardingPart('forwarding-total')),['请求大小','2,000,000 B','↓ <0.1%','1,999,999 B']);
assert.equal(forwardingPart('forwarding-percent').dataset.hint,'-1 B');
context.renderHeaders({decoded_bytes:2000,outbound_wire_bytes:0});
assert.equal(sizeRow(forwardingPart('forwarding-total'))[2],'↓ 100.0%');
context.renderHeaders({decoded_bytes:500});
assert.equal(sizeRow(forwardingPart('forwarding-total'))[2],'—');
context.renderHeaders({source:'history',details_evicted:true,state:'relay_error',network_error:{message:'Test network failure'}});
assert.equal(basicFacts()['数据来源'],'历史重建（大小为估算）');
assert.equal(basicFacts()['请求详情'],'已回收');
assert.equal(basicFacts()['错误原因'],'Test network failure');
assert.equal(forwardedFacts()['错误原因'],undefined);
context.renderHeaders({...historicalImageRequest,transport_content_encoding:'identity'});
assert.equal(forwardingPart('forwarding-transport'),undefined,'Image-to-path size changes alone do not qualify as compression');
const resizedAndCompacted={decoded_bytes:2000000,inline_image_bytes:800000,image_upload_optimized:true,
  transport_content_encoding:'zstd',transport_input_bytes:1200000,transport_wire_bytes:600000,
  outbound_wire_bytes:100000,overflow_original_wire_bytes:600000,overflow_cache_hit:true};
context.renderHeaders(resizedAndCompacted);
assert.deepEqual(sizeRow(forwardingPart('forwarding-transport').children[0]),['整包压缩','1,200.0 KB','↓ 50.0%','600.0 KB'],
  'Use only the measured transport stage');
context.renderHeaders({...resizedAndCompacted,transport_input_bytes:undefined});
assert.deepEqual(sizeRow(forwardingPart('forwarding-transport').children[0]),['整包压缩','—','—','600.0 KB'],
  'A resize with no before-size cannot use the original request size');
context.renderHeaders({relay_content_encoding:'zstd'});
assert.equal(compressionMethod(),'zstd','A missing level must not hide a known compression method');
context.renderHeaders({...interrupted,overflow_compaction_calls:0,overflow_cache_hit:true});
assert.equal(forwardingPart('forwarding-transport'),undefined);
context.renderHeaders({source:'live',relay_error:'overflow_invalid_json',overflow_original_wire_bytes:1234567});
assert.equal(protectionFacts()['超限压缩'],'✓');
assert.deepEqual(roundFacts(),[]);
context.renderHeaders(resizedAndCompacted);
assert.deepEqual(roundFacts(),[['复用摘要','complete','600.0 KB → 100.0 KB']]);
assert.deepEqual(roundTimes(),[undefined]);
context.renderHeaders({source:'live',state:'relay_error',status:413,relay_error:'overflow_compaction_limit',
  request_stage:'compacting',overflow_original_wire_bytes:952705,overflow_budget_bytes:100000,
  overflow_covered_items:281,overflow_input_items:372,overflow_current_wire_bytes:302323,overflow_round:3,
  overflow_round_sizes:[952705,738192,302323,null],overflow_round_durations_ms:[6530,315.2,16000]});
assert.equal(basicFacts()['状态'],'未发送 · 压缩超时');
assert.equal(basicFacts()['错误代码'],undefined);
assert.equal(basicFacts()['错误原因'],'HTTP 413');
assert.equal(protectionFacts()['超限压缩'],'✓');
assert.deepEqual(roundFacts(),[['第1轮','complete','952.7 KB → 738.2 KB'],['第2轮','complete','738.2 KB → 302.3 KB'],['第3轮','failed','302.3 KB → 超时']]);
assert.deepEqual(roundTimes(),['6.5 秒','315 ms','16.0 秒']);
assert.equal(details('overflow').children[0].lastChild.lastChild.dataset.hint,'本轮耗时 · 6,530 ms');
assert.deepEqual([1,10,11,20,32].map(context.overflowRoundLabel),['第1轮','第10轮','第11轮','第20轮','第32轮']);
context.renderHeaders({state:'complete',overflow_cache_hit:true,overflow_compaction_calls:1,overflow_original_wire_bytes:952705,
  overflow_round_sizes:[302323,96248]});
assert.deepEqual(roundFacts(),[['第1轮','complete','302.3 KB → 96.2 KB']],'First round starts with the measured cache replacement');
// Image information belongs to forwarding, never to request protection.
context.renderHeaders({source:'live',image_direct_count:2,image_direct_bytes:75200});
assert.equal(forwardedFacts()['直传图片'],undefined);
assert.equal(details('optimization'),undefined);
const folder='C:\\retained-images\\',image=folder+'example.png';
context.renderHeaders({source:'live',request_kind:'turn',image_isolation_applied:true,image_paths:[image,image]});
assert.deepEqual(Array.from(headings(),row=>row.label),labels);
assert.equal(descendants(protection()).some(child=>child.className==='image-path-item'),false);
context.sessionSummaries=[{thread_id:'image-session',title:'示例会话',title_source:'native'}];
context.renderHeaders({source:'live',request_kind:'image_analysis',thread_id:'image-session',image_paths:[image]});
assert.equal(descendants(rendered).some(child=>child.className==='image-path-size'),false);
assert.deepEqual(overviewTitles(),['基本信息','转发处理','请求保护']);
assert.equal(basicFacts()['独立会话名称'],'示例会话');
assert.equal(basicFacts()['独立会话 ID'],'image-session');
assert.equal(basicFacts()['任务类型'],undefined);
function imagePathField(label='图片路径'){
  const basic=rendered.children[0];
  const list=basic.lastChild,row=list.lastChild;
  assert.equal(list.tag,'dl','The path belongs inside a basic information list');
  assert.equal(row.children[0].tag,'dt');
  assert.equal(row.children[0].text,label);
  assert.equal(row.lastChild.tag,'dd');
  return row.lastChild;
}
assert.deepEqual(descendants(imagePathField()).filter(child=>child.tag==='code').map(child=>child.text),[image]);
const remoteImage='/tmp/synthetic-image-request/target-preview.png';
const previewPacketId='a'.repeat(32);
context.state.status.image_preview_supported=true;
english=true;
context.renderHeaders({source:'live',state:'captured',request_stage:'compacting',overflow_round_sizes:[302323,null]});
assert.equal(basicFacts().Status,'Compacting oversized request');
assert.deepEqual(roundFacts(),[['Round 1','working','302.3 KB → ']]);
context.renderHeaders({state:'relay_error',relay_error:'overflow_compaction_incomplete',overflow_round_sizes:[302323,null],
  overflow_round_durations_ms:[3280]});
assert.deepEqual(roundFacts(),[['Round 1','failed','302.3 KB → Incomplete']]);
assert.deepEqual(roundTimes(),['3.3 s']);
context.renderHeaders({id:previewPacketId,source:'live',request_kind:'image_analysis',ssh_connection_key:'server',image_paths:[remoteImage]});
const remoteField=imagePathField('Image paths');
assert.deepEqual(descendants(remoteField).filter(child=>child.tag==='code').map(child=>child.text),[remoteImage]);
assert.deepEqual(descendants(remoteField).filter(child=>child.tag==='button').map(child=>child.dataset.hint),['Quick preview']);
english=false;
context.renderHeaders({source:'live',request_kind:'image_analysis'});
assert.equal(imagePathField().text,'—');
context.renderHeaders({source:'live',request_kind:'title_generation',thread_id:'title-session'});
assert.equal(basicFacts()['独立会话 ID'],'title-session');
assert.equal(basicFacts()['独立会话名称'],undefined);
assert.equal(basicFacts()['图片路径'],undefined);
context.sessionSummaries.push({thread_id:'index-session',title:'会话索引 · 原会话',title_source:'index_task'});
context.renderHeaders({source:'live',thread_id:'index-session'});
assert.equal(basicFacts()['独立会话 ID'],'index-session');
assert.equal(basicFacts()['独立会话名称'],undefined,'The source session title is not the independent session name');
context.renderHeaders({source:'live',image_paths:[image]});
assert.deepEqual(overviewTitles(),['基本信息','转发处理','请求保护']);
assert.equal(basicFacts()['独立会话 ID'],undefined);
assert.equal(basicFacts()['独立会话名称'],undefined);
assert.deepEqual(Array.from(headings(),row=>row.label),labels);
context.renderHeaders({source:'live',image_upload_optimized:true,image_upload_before_bytes:1200000,image_upload_images:[
  {original_width:2560,original_height:1440,width:1600,height:900,field:'/images/0/image_url'},
  {mask:true,original_width:1000,original_height:1000,width:800,height:800}]});
assert.equal(protectionFacts()['缩图保护'],undefined);
assert.equal(details('resize'),undefined);
assert.equal(rendered.children.length,3,'Resolution details belong inside forwarding, without a separate card');
assert.deepEqual(comparisonRows(),[['@0','2560×1440','—','1600×900','对比视图'],['编辑蒙版','1000×1000','—','800×800','对比视图']]);
assert.deepEqual(sizeRow(forwardingPart('forwarding-images').children[0]),['图片转换','—','—','—']);
context.renderHeaders({source:'live',image_upload_optimized:true});
assert.equal(forwardingPart('forwarding-images'),undefined,'Missing resolutions must not add an empty row');
context.renderHeaders({image_upload_optimized:true,image_upload_images:[null,{},
  {original_width:2560,original_height:1440,width:0,height:900}]});
assert.equal(forwardingPart('forwarding-images'),undefined,'Invalid dimensions must not be shown');
context.renderHeaders({source:'live',image_upload_optimized:false,image_upload_images:[{original_width:2560,original_height:1440,width:2560,height:1440}]});
assert.equal(forwardingPart('forwarding-images'),undefined,'Unmodified images must not show an image compression row');
// Direct WebP viewing is independent of request-size protection.
const direct={image_direct_count:1,image_direct_bytes:50000,image_upload_optimized:true,
  image_upload_images:[{bytes:50000,original_bytes:100000}]};
for(const cached of [true,false]) {
  const meta={...direct,image_upload_images:[{...direct.image_upload_images[0],cached}]};
  assert.equal(context.renderProtectionMarkers(context.packetProtection(meta)),null);
  context.renderHeaders({source:'live',...meta});
  assert.equal(forwardedFacts()['直传图片'],undefined);
  assert.deepEqual(comparisonRows(),[['@0','100.0 KB','↓ 50.0%','50.0 KB','对比视图']]);
  assert.deepEqual(Array.from(headings(),row=>row.label),labels);
}
context.state.status.packet_size_protection_enabled=false;context.state.status.capacity_retry_enabled=false;
context.renderHeaders({source:'live',...direct});
assert.equal(rows()[0].classList.contains('protection-inactive'),true);
english=true;
context.renderHeaders({source:'live',transport_content_encoding:'zstd',transport_zstd_level:1,image_upload_optimized:true,image_upload_before_bytes:1200000,
  image_upload_images:[{original_width:2560,original_height:1440,width:1600,height:900}]});
assert.equal(compressionMethod(),'zstd · Level 1');
assert.deepEqual(comparisonRows(),[['@0','2560×1440','—','1600×900','Compare']]);
assert.deepEqual(overviewTitles(),['Basic information','Forwarding','Request protection']);
context.renderHeaders({source:'live',request_kind:'image_analysis',thread_id:'image-session',image_paths:[image]});
assert.deepEqual(overviewTitles(),['Basic information','Forwarding','Request protection']);
assert.equal(basicFacts()['Independent session name'],'示例会话');
assert.equal(basicFacts()['Independent session ID'],'image-session');
context.renderHeaders({transport_content_encoding:'identity'});
assert.equal(forwardingPart('forwarding-transport'),undefined);
context.renderHeaders(interrupted);
assert.equal(protectionFacts()['Size prediction'],'—');
context.renderHeaders({...interrupted,state:'streaming'});
assert.equal(protectionFacts()['Size prediction'],'—');
context.renderHeaders({...interrupted,usage_override_applied:false,reported_usage:{input_tokens:500000}});
assert.equal(protectionFacts()['Size prediction'],'—');
context.renderHeaders(packet({outcome:'capacity_error',capacity_error_seen:true,stop_reason:'retry_limit'},3));
assert.deepEqual(Array.from(headings(),row=>row.label),['Size prediction','Over-limit compaction','Capacity retry']);
assert.equal(headings()[2].value,'✓');
assert.deepEqual(fields(details('retry')),{});
(async()=>{
  english=false;
  context.renderHeaders({source:'live',request_kind:'image_analysis',image_paths:[image]});
  const actions=descendants(imagePathField()).filter(child=>child.tag==='button');
  for(const action of actions)await action.onclick({currentTarget:action});
  assert.deepEqual(opened,[['/api/open-directory',folder],['/api/open-image',image],['/api/reveal-image',image]]);
  context.renderHeaders({id:previewPacketId,source:'live',request_kind:'image_analysis',ssh_connection_key:'server',
    image_paths:[remoteImage]});
  const [preview,...extra]=descendants(imagePathField()).filter(child=>child.tag==='button');
  assert.equal(preview.dataset.hint,'快速预览');assert.equal(extra.length,0);
  const previews=[];context.openImagePreview=(id,path)=>previews.push([id,path]);
  await preview.onclick({currentTarget:preview});
  assert.deepEqual(previews,[[previewPacketId,remoteImage]]);
  console.log('Direct images, request size and compression fields, protection indicators, file actions, refresh and English labels passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
