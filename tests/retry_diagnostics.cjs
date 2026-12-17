const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync('packet_inspector/ui/app.js', 'utf8');
const translations = fs.readFileSync('packet_inspector/ui/i18n.js', 'utf8');
const dictionaryStart = translations.indexOf('const english = {');
const dictionaryEnd = translations.indexOf('\n  };', dictionaryStart) + 5;
const dictionary = vm.runInNewContext(translations.slice(dictionaryStart, dictionaryEnd) + '\nenglish;');
let english = false;
const context = {nf:new Intl.NumberFormat('en-US'), t:key=>english?(dictionary[key]||key):key};
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf('function autoRetryCount('), source.indexOf('function listTokens(')), context);
vm.runInContext(source.slice(source.indexOf('function sortInputTokens('),source.indexOf('function sortedTokenPackets(')),context);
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
  return {tag,tagName:tag,localName:tag,text,textContent:text,children:[],dataset:{},attributes:{},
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
  document:{createDocumentFragment:()=>node('fragment'),createElementNS:(_,tag)=>node(tag)},
  el:(tag,cls,text)=>Object.assign(node(tag,text),{className:cls||''}),
  bytes:value=>value==null?'—':String(value),
  $:id=>id==='packet-protection-panel'?rendered?.children.find(child=>child.id===id):null,
  reconcileContent:(_,root)=>{rendered=root;},api:async(route,data)=>{opened.push([route,data.path]);return {opened:true};},
  fail:error=>{throw error;}
});
vm.runInContext(source.split(/\r?\n/).filter(line=>/^function (originalBytes|compressedBytes|auxiliarySessionKind|sessionTitle|compact)\(|^const (states|auxiliaryLabels)\b/.test(line)).join('\n'),context);
vm.runInContext(source.slice(source.indexOf('function panel('),source.indexOf('function table(')),context);
vm.runInContext(source.slice(source.indexOf('function fact('),source.indexOf('function showTab(')),context);
vm.runInContext(source.slice(source.indexOf('function purposeFromMetadata('),source.indexOf('const dateFormat =')),context);
vm.runInContext(source.slice(source.indexOf('function localImagePath('),source.indexOf('function renderHeaders(')),context);
vm.runInContext(source.slice(source.indexOf('function renderProtectionPanelState('),source.indexOf('function bars(')),context);
vm.runInContext(source.slice(source.indexOf('function renderHeaders('),source.indexOf('async function setInterfaceLanguage(')),context);
vm.runInContext(source.slice(source.indexOf('function packetDetailVersion('),source.indexOf('async function selectPacket(')),context);
const pictureA='C:\\saved-images\\a.png',pictureB='C:\\saved-images\\b.png';
const imagePacket=(id,created,image_paths,extra={})=>({id,created,thread_id:'session-a',image_isolation_applied:true,image_paths,...extra});
const uniqueImageRows=packets=>Array.from(context.imageOptimizationRows(packets));
const repeatedImages=[imagePacket('first',1,[pictureA]),imagePacket('repeat',2,[pictureA]),
  imagePacket('new-image',3,[pictureA,pictureB]),imagePacket('repeat-both',4,[pictureA,pictureB])];
for(const order of [repeatedImages,[...repeatedImages].reverse(),[repeatedImages[2],repeatedImages[0],repeatedImages[3],repeatedImages[1]]])
  assert.deepEqual(uniqueImageRows(order),['first','new-image'],'List sorting must not change the first image occurrence');
assert.deepEqual(repeatedImages.map(row=>row.id),['first','repeat','new-image','repeat-both'],'Deduplication must not reorder source records');
assert.equal(context.packetProtection(repeatedImages[1]).optimization,true,'Request details must retain the actual processing flag');
assert.deepEqual(uniqueImageRows([imagePacket('first',1,[pictureA,pictureA]),imagePacket('alias',2,['c:/SAVED-images/a.png','file:///C:/saved-images/a.png'])]),['first']);
assert.deepEqual(uniqueImageRows([imagePacket('source',1,['C:\\clipboard.png'],{image_path_rewrites:{'C:\\clipboard.png':pictureA}}),imagePacket('retained',2,[pictureA])]),['source']);
const retiredImage='C:\\Temp\\CodexRequestOptimizer\\'+'a'.repeat(32)+'.png';
assert.deepEqual(uniqueImageRows([imagePacket('permanent',1,[pictureA]),imagePacket('old-duplicate',2,[pictureA,retiredImage])]),
  ['permanent'],'Removed temporary copies must not create extra image markers');
assert.deepEqual(uniqueImageRows([imagePacket('first',1,[pictureA]),imagePacket('other-session',2,[pictureA],{thread_id:'session-b'})]),['first','other-session']);
assert.deepEqual(uniqueImageRows([imagePacket('upper',1,['/home/user/A.png']),imagePacket('lower',2,['/home/user/a.png'])]),['upper','lower'],'Linux paths are case sensitive');
assert.deepEqual(uniqueImageRows([imagePacket('tie-b',1,[pictureA]),imagePacket('tie-a',1,[pictureA])]),['tie-a']);
assert.deepEqual(uniqueImageRows([imagePacket('native',1,[pictureA],{image_isolation_applied:false}),imagePacket('optimized',2,[pictureA])]),['optimized']);
assert.deepEqual(uniqueImageRows([imagePacket('tools-only',1,[]),imagePacket('missing',2,undefined),imagePacket('invalid',3,['https://example.invalid/a.png'])]),[],
  'A changed tool catalog or missing image identity must not create a per-image marker');
const manyPictures=Array.from({length:33},(_,index)=>`C:\\saved-images\\picture-${index}.png`);
assert.deepEqual(uniqueImageRows([imagePacket('old-images',1,manyPictures.slice(0,32)),imagePacket('image-33',2,manyPictures)]),['old-images','image-33']);
assert.deepEqual(uniqueImageRows(repeatedImages.slice(1)),['repeat','new-image']);
assert.deepEqual(uniqueImageRows(repeatedImages),['first','new-image'],'Loading older history must remove the duplicate marker from the later row');
const waitingPacket={id:'pending',state:'captured',status:null};
for(const fields of [{image_isolation_applied:true},{image_paths:['C:\\image.png']},
  {upstream_usage:{input_tokens:123},reported_usage:{input_tokens:500000}},
  {configured_retry_delay_ms:30000},{upstream_retry_delay_ms:355000},{overflow_round_sizes:[300000,200000,null]},
  {overflow_round_durations_ms:[2300]},{overflow_round_started_ms:1700000000000},
  {inline_image_bytes:123},{transport_input_bytes:1000},{transport_wire_bytes:500},
  {overflow_cache_hit:true,relay_wire_bytes:1000},{image_upload_before_bytes:1200000},{image_upload_images:[{width:1600,height:900}]}])
  assert.notEqual(context.packetDetailVersion({...waitingPacket,...fields}),context.packetDetailVersion(waitingPacket),
    'Protection details must refresh even if request status has not changed');
const labels=['大小预测','超限压缩','容量重试','解图优化'];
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
function basicFacts(){return fields(rendered.children[0]);}
function forwardedFacts(){return fields(rendered.children[1]);}
function protectionFacts(){return Object.fromEntries(headings().map(row=>[row.label,row.value]));}
const mechanisms=['predictive','overflow','retry','optimization'];
for(let mask=0;mask<16;mask++) {
  const active=mechanisms.filter((_,index)=>mask&(1<<index));
  const meta={source:'live',usage_override_applied:active.includes('predictive'),overflow_cache_hit:active.includes('overflow'),
    native_retry_advised:active.includes('retry'),image_isolation_applied:active.includes('optimization'),image_upload_optimized:true};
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
assert.equal(context.packetProtection({image_isolation_removed:1}).optimization,true);
assert.equal(context.packetProtection({image_isolation_removed:'1'}).optimization,false);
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
// A summary can turn a compressed packet into a small identity upload. The
// encoding/level displayed next to the pre-summary size must describe that size.
const interrupted={source:'live',state:'relay_error',status:200,
  relay_content_encoding:'identity',relay_zstd_level:null,
  overflow_compaction_calls:1,overflow_original_wire_bytes:1004951,
  usage_override_request_bytes:1004951,usage_override_trigger_bytes:950000};
context.renderHeaders(interrupted);
assert.equal(forwardedFacts()['请求压缩'],'-');
assert.equal(protectionFacts()['大小预测'],'—');
assert.equal(protectionFacts()['超限压缩'],'✓');
assert.deepEqual(roundFacts(),[],'A missing original result cannot prove that a round completed');
context.renderHeaders({...interrupted,transport_content_encoding:'zstd',transport_zstd_level:17});
assert.equal(forwardedFacts()['请求压缩'],'zstd · 17 级');
context.renderHeaders({...interrupted,transport_content_encoding:'zstd',transport_zstd_level:22});
assert.equal(forwardedFacts()['请求压缩'],'zstd · 22 级');
context.renderHeaders({...interrupted,state:'streaming'});
assert.equal(protectionFacts()['大小预测'],'—');
context.renderHeaders({...interrupted,state:'complete',usage_override_applied:true,
  request_token_estimate:{source:'codex_estimate',estimated:true,state:'available',input_tokens:230000},
  upstream_usage:{input_tokens:19643},reported_usage:{input_tokens:500000},relay_wire_bytes:95000,outbound_wire_bytes:91000});
assert.deepEqual(Object.entries(forwardedFacts()).slice(-2),[
  ['输入 Token（估算）','≈ 230,000'],['上游实际输入 Token','19,643']]);
assert.equal(basicFacts()['输入 Token（估算）'],undefined);
assert.equal(descendants(rendered.children[1]).find(row=>row.children[0]?.text==='输入 Token（估算）').dataset.hint,'超限摘要前估算值');
assert.equal(basicFacts()['上游实际输入 Token'],undefined);
assert.equal(protectionFacts()['大小预测'],'✓');
assert.deepEqual(fields(details('predictive')),{'上下文占用':'19,643 Token'});
assert.deepEqual(roundFacts(),[['第1轮','complete','1.00 MB → 95.0 KB']]);
assert.deepEqual(roundTimes(),[undefined],'No synthetic timing for old packets');
assert.equal(details('overflow').children[0].lastChild.dataset.hint,'1004951 → 95000');
context.renderHeaders({...interrupted,overflow_compaction_calls:4,overflow_final_wire_bytes:95000});
assert.deepEqual(roundFacts(),[['共 4 轮','complete','1.00 MB → 95.0 KB']],'Do not invent individual rounds for historical totals');
context.renderHeaders({...interrupted,usage_override_applied:true});
assert.deepEqual(fields(details('predictive')),{'上下文占用':'—'});
context.renderHeaders({...interrupted,state:'complete',usage_override_applied:false,reported_usage:{input_tokens:500000}});
assert.equal(protectionFacts()['大小预测'],'—');
assert.equal(details('predictive'),undefined);
context.renderHeaders({source:'live',relay_content_encoding:'zstd',relay_zstd_level:1});
assert.equal(forwardedFacts()['请求压缩'],'zstd · 1 级');
assert.equal(forwardedFacts()['文本压缩'],undefined);
assert.equal(forwardedFacts()['压缩方式'],undefined);
assert.equal(forwardedFacts()['压缩等级'],undefined);
for(const meta of [{},{relay_zstd_level:1}]) {
  context.renderHeaders(meta);
  assert.equal(forwardedFacts()['请求压缩'],'-','Missing encoding must remain unknown');
}
context.renderHeaders({relay_content_encoding:'identity',relay_zstd_level:1});
assert.equal(forwardedFacts()['请求压缩'],'-');
context.renderHeaders({relay_content_encoding:'gzip'});
assert.equal(forwardedFacts()['请求压缩'],'gzip');
const historicalImageRequest={source:'live',model:'example',state:'complete',status:200,duration_ms:1300,response_summary:{status:'completed'},
  decoded_bytes:2806092,image_isolation_removed:3,image_isolation_applied:true,
  image_isolation_decoded_before:2806092,image_isolation_decoded_after:1931967,
  transport_content_encoding:'zstd',transport_zstd_level:16,overflow_original_wire_bytes:954743};
context.renderHeaders(historicalImageRequest);
assert.deepEqual(basicFacts(),{'模型':'example','结果':'完成 · HTTP 200','总耗时':'1.3 秒'});
assert.deepEqual(Object.entries(forwardedFacts()),[
  ['原始请求','2806092'],['转发请求','954743'],['请求压缩','zstd · 16 级'],['压缩比例','49.4%'],['图片大小','≈ 874125']]);
assert.deepEqual(overviewTitles(),['基本信息','转发处理','请求保护']);
for(const section of rendered.children.slice(0,2)) {
  const list=section.children[1];
  assert.equal(list.tag,'dl');
  assert(list.children.every(row=>row.children[0].tag==='dt'&&row.children[1].tag==='dd'));
}
context.renderHeaders({source:'history',details_evicted:true,state:'relay_error',network_error:{message:'Test network failure'}});
assert.equal(basicFacts()['数据来源'],'历史重建（大小为估算）');
assert.equal(basicFacts()['请求详情'],'已回收');
assert.equal(basicFacts()['错误原因'],'Test network failure');
assert.equal(forwardedFacts()['错误原因'],undefined);
context.renderHeaders({...historicalImageRequest,transport_content_encoding:'identity'});
assert.equal(forwardedFacts()['请求压缩'],'-');
assert.equal(forwardedFacts()['压缩比例'],undefined,'Image-to-path size changes alone do not qualify as compression');
const resizedAndCompacted={decoded_bytes:2000000,inline_image_bytes:800000,image_upload_optimized:true,
  transport_content_encoding:'zstd',transport_input_bytes:1200000,transport_wire_bytes:600000,
  outbound_wire_bytes:100000,overflow_original_wire_bytes:600000,overflow_cache_hit:true};
context.renderHeaders(resizedAndCompacted);
assert.equal(forwardedFacts()['图片大小'],'800000');
assert.equal(forwardedFacts()['压缩比例'],'50.0%','Use only the measured transport stage');
context.renderHeaders({...resizedAndCompacted,transport_input_bytes:undefined});
assert.equal(forwardedFacts()['压缩比例'],undefined,'A resize with no before-size cannot use the original request size');
context.renderHeaders({relay_content_encoding:'zstd'});
assert.equal(forwardedFacts()['请求压缩'],'zstd','A missing level must not hide a known compression method');
context.renderHeaders({...interrupted,overflow_compaction_calls:0,overflow_cache_hit:true});
assert.equal(forwardedFacts()['请求压缩'],'-');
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
assert.equal(basicFacts()['结果'],'未发送 · 压缩超时');
assert.equal(basicFacts()['错误原因'],undefined);
assert.equal(protectionFacts()['超限压缩'],'✓');
assert.deepEqual(roundFacts(),[['第1轮','complete','952.7 KB → 738.2 KB'],['第2轮','complete','738.2 KB → 302.3 KB'],['第3轮','failed','302.3 KB → 超时']]);
assert.deepEqual(roundTimes(),['6.5 秒','315 ms','16.0 秒']);
assert.equal(details('overflow').children[0].lastChild.lastChild.dataset.hint,'本轮耗时 · 6,530 ms');
assert.deepEqual([1,10,11,20,32].map(context.overflowRoundLabel),['第1轮','第10轮','第11轮','第20轮','第32轮']);
context.renderHeaders({state:'complete',overflow_cache_hit:true,overflow_compaction_calls:1,overflow_original_wire_bytes:952705,
  overflow_round_sizes:[302323,96248]});
assert.deepEqual(roundFacts(),[['第1轮','complete','302.3 KB → 96.2 KB']],'First round starts with the measured cache replacement');
// A normal generation request must expose its retained images inside protection.
context.renderHeaders({source:'live',image_direct_count:2,image_direct_bytes:75200});
assert.equal(forwardedFacts()['直传图片'],'2 张 · 75.2 KB');
assert.equal(details('optimization'),undefined);
const folder='C:\\retained-images\\',image=folder+'example.png';
context.renderHeaders({source:'live',request_kind:'turn',image_isolation_applied:true,image_paths:[image,image]});
assert.equal(protectionFacts()['解图优化'],'✓');
assert.equal(protectionFacts()['缩图保护'],undefined);
assert.equal(details('resize'),undefined);
const codes=descendants(details('optimization')).filter(child=>child.tag==='code');
assert.deepEqual(codes.map(child=>child.text),['example.png']);
assert.deepEqual(descendants(details('optimization')).filter(child=>child.tag==='button')
  .map(button=>button.attributes['aria-label']),['查看图片','在文件夹中显示']);
const imageRows=()=>descendants(details('optimization')).filter(child=>child.className==='image-path-item');
assert.equal(imageRows()[0].children[1].text,'—');
const alternate='D:\\other\\example.png',alias=folder+'original.png';
context.renderHeaders({source:'live',image_isolation_applied:true,image_path_rewrites:{[alias]:folder+'su92.png'},
  image_paths:[image,alternate,alias,image,folder+'unknown.png'],image_path_bytes:[483,1234567,92500,483,null]});
assert.deepEqual(imageRows().map(row=>row.children.slice(0,2).map(child=>child.text)),[
  ['example.png','483 B'],['su92.png','92.5 KB'],['unknown.png','—'],['example.png','1.23 MB']]);
assert.equal(imageRows()[1].children[1].dataset.hint,context.bytes(92500));
context.sessionSummaries=[{thread_id:'image-session',title:'示例会话',title_source:'native'}];
context.renderHeaders({source:'live',request_kind:'image_analysis',thread_id:'image-session',image_paths:[image]});
assert.equal(descendants(rendered).some(child=>child.className==='image-path-size'),false);
assert.deepEqual(overviewTitles(),['基本信息','转发处理','请求保护']);
assert.equal(basicFacts()['独立会话名称'],'示例会话');
assert.equal(basicFacts()['独立会话 ID'],'image-session');
assert.equal(basicFacts()['任务类型'],undefined);
function imagePathField(label='图片路径'){
  const basic=rendered.children[0];
  assert.equal(basic.children.length,2,'The path belongs inside the basic information list');
  const list=basic.children[1],row=list.lastChild;
  assert.equal(list.tag,'dl');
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
assert.equal(basicFacts().Result,'Not sent · Compacting');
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
assert.equal(protectionFacts()['解图优化'],'—','A path in a request does not prove that this request optimized an image');
assert.equal(details('optimization'),undefined);
context.renderHeaders({source:'live',image_isolation_applied:true});
assert.deepEqual(fields(details('optimization')),{'图片路径':'—'});
context.renderHeaders({source:'live',image_upload_optimized:true,image_upload_before_bytes:1200000,image_upload_images:[
  {original_width:2560,original_height:1440,width:1600,height:900},
  {mask:true,original_width:1000,original_height:1000,width:800,height:800}]});
assert.equal(protectionFacts()['缩图保护'],undefined);
assert.equal(details('resize'),undefined);
assert.equal(rendered.children.length,3,'Resolution details belong inside forwarding, without a separate card');
assert.equal(forwardedFacts()['图片压缩'],'参考图 1 · 2560 × 1440 → 1600 × 900\n编辑蒙版 · 1000 × 1000 → 800 × 800');
assert.equal(descendants(rendered).some(child=>child.tag==='h4'),false,'Image compression belongs in a fact row');
context.renderHeaders({source:'live',image_upload_optimized:true});
assert.equal(forwardedFacts()['图片压缩'],undefined,'Missing resolutions must not add an empty row');
context.renderHeaders({image_upload_optimized:true,image_upload_images:[null,{},
  {original_width:2560,original_height:1440,width:0,height:900}]});
assert.equal(forwardedFacts()['图片压缩'],undefined,'Invalid dimensions must not be shown');
context.renderHeaders({source:'live',image_upload_optimized:false,image_upload_images:[{original_width:2560,original_height:1440,width:2560,height:1440}]});
assert.equal(forwardedFacts()['图片压缩'],undefined,'Unmodified images must not show an image compression row');
// Direct WebP viewing is independent of request-size protection.
const direct={image_direct_count:1,image_upload_optimized:true,image_upload_images:[{bytes:50,original_bytes:100}]};
assert(context.packetProtection(direct).optimization);
assert.deepEqual(uniqueImageRows([{id:'direct',...direct}]),['direct']);
assert.deepEqual(uniqueImageRows([{id:'cached',...direct,image_upload_images:[{cached:true}]}]),[]);
assert.deepEqual(uniqueImageRows([{id:'legacy',...direct,image_upload_images:[null]}]),[]);
context.renderHeaders({source:'live',...direct});
assert.match(fields(details('optimization'))['图片大小'],/100.*→.*50/);
context.renderHeaders({source:'live',...direct,image_upload_images:[null,{}]});
assert.equal(fields(details('optimization'))['图片大小'],'—');
context.state.status.packet_size_protection_enabled=false;context.state.status.capacity_retry_enabled=false;
context.renderHeaders({source:'live',image_isolation_applied:true,image_paths:[image]});
assert.equal(rows()[3].classList.contains('protection-inactive'),false);
assert.equal(rows()[0].classList.contains('protection-inactive'),true);
context.state.status.image_analysis_mode='native';context.renderProtectionPanelState();
assert.equal(rows()[3].dataset.hint,'');
assert.equal(descendants(details('optimization')).filter(child=>child.tag==='button').every(button=>!button.disabled),true,
  'Turning a feature off must not disable access to images saved in an earlier request');
english=true;
const englishMarkers=context.renderProtectionMarkers(context.packetProtection({image_isolation_applied:true,image_upload_optimized:true}));
assert.equal(englishMarkers.attributes['aria-label'],'Image analysis optimization · Triggered');
context.renderHeaders({source:'live',transport_content_encoding:'zstd',transport_zstd_level:1,image_upload_optimized:true,image_upload_before_bytes:1200000,
  image_upload_images:[{original_width:2560,original_height:1440,width:1600,height:900}]});
assert.equal(forwardedFacts()['Request compression'],'zstd · Level 1');
assert.equal(forwardedFacts()['Image compression'],'2560 × 1440 → 1600 × 900');
assert.deepEqual(overviewTitles(),['Basic information','Forwarding','Request protection']);
context.renderHeaders({source:'live',request_kind:'image_analysis',thread_id:'image-session',image_paths:[image]});
assert.deepEqual(overviewTitles(),['Basic information','Forwarding','Request protection']);
assert.equal(basicFacts()['Independent session name'],'示例会话');
assert.equal(basicFacts()['Independent session ID'],'image-session');
context.renderHeaders({transport_content_encoding:'identity'});
assert.equal(forwardedFacts()['Request compression'],'-');
context.renderHeaders(interrupted);
assert.equal(protectionFacts()['Size prediction'],'—');
context.renderHeaders({...interrupted,state:'streaming'});
assert.equal(protectionFacts()['Size prediction'],'—');
context.renderHeaders({...interrupted,usage_override_applied:false,reported_usage:{input_tokens:500000}});
assert.equal(protectionFacts()['Size prediction'],'—');
context.renderHeaders(packet({outcome:'capacity_error',capacity_error_seen:true,stop_reason:'retry_limit'},3));
assert.deepEqual(Array.from(headings(),row=>row.label),['Size prediction','Over-limit compaction','Capacity retry','Image analysis optimization']);
assert.equal(headings()[2].value,'✓');
assert.deepEqual(fields(details('retry')),{});
(async()=>{
  english=false;
  context.renderHeaders({source:'live',image_isolation_applied:true,image_paths:[image]});
  const actions=descendants(details('optimization')).filter(child=>child.tag==='button');
  for(const action of actions)await action.onclick({currentTarget:action});
  assert.deepEqual(opened,[['/api/open-image',image],['/api/reveal-image',image]]);
  context.renderHeaders({id:previewPacketId,source:'live',image_isolation_applied:true,ssh_connection_key:'server',
    image_paths:[remoteImage],image_path_bytes:[35000]});
  assert.equal(imageRows()[0].children[1].text,'35.0 KB');
  const [preview,...extra]=descendants(details('optimization')).filter(child=>child.tag==='button');
  assert.equal(preview.dataset.hint,'快速预览');assert.equal(extra.length,0);
  const previews=[];context.openImagePreview=(id,path)=>previews.push([id,path]);
  await preview.onclick({currentTarget:preview});
  assert.deepEqual(previews,[[previewPacketId,remoteImage]]);
  console.log('Image markers, request size and compression fields, protection indicators, file actions, refresh and English labels passed.');
})().catch(error=>{console.error(error);process.exitCode=1;});
