/* Exercise sidebar grouping and relationship selection with synthetic session metadata. */
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const source=fs.readFileSync('packet_inspector/ui/app.js','utf8'),context={t:value=>value};
vm.createContext(context);
vm.runInContext(fs.readFileSync('packet_inspector/ui/session_ui.js','utf8'),context);
vm.runInContext(source.slice(source.indexOf('function sessionConnections('),source.indexOf('function renderSessionConnections(')),context);
vm.runInContext(source.slice(source.indexOf('function preserveSessionTitles('),source.indexOf('function purposeFromMetadata(')),context);
const group=(id,extra={})=>({thread_id:id,members:[{thread_id:id}],...extra});
const links=(rows,selected)=>JSON.parse(JSON.stringify(context.sessionConnections(rows,selected)));
const session=(id,extra={})=>({thread_id:id,packet_count:1,updated_at:100,...extra});
const grouped=rows=>{
 context.sessionSummaries=rows;
  context.sessionMetadataAt=1;
 context.state={sessions:rows.filter(row=>row.packet_count!==0).map(row=>row.thread_id),filters:{thread:''}};
 return JSON.parse(JSON.stringify(context.sessionGroups()));
};
let passed=0;
function test(name,fn){try{fn();passed++;}catch(error){error.message=name+': '+error.message;throw error;}}

test('sidebar titles fit one line and keep their full text searchable',()=>{
 const prefix='会'.repeat(30)+'👩‍💻';
 const title=prefix+'\n'+'议'.repeat(460)+'\nsearchable tail';
 assert.equal(context.sidebarSessionTitle(title),title.replaceAll('\n',' '));
 assert.equal(context.sidebarSessionTitle('短标题\n第二行'),'短标题 第二行');
 assert.equal(context.sidebarSessionTitle('i'.repeat(40)),'i'.repeat(40));
 assert.equal(context.sessionGroupMatchesQuery(group('long',{title}),'searchable tail'),true);
});
test('ordinary fork provenance never creates subagent links',()=>{
 const rows=[group('main',{title:'UI work'}),group('fork',{title:'Feature work',parent_thread_id:'main',session_kind:null})];
 for(const selected of ['thread:main','thread:fork'])assert.deepEqual(links(rows,selected),[]);
});
test('confirmed subagent connects to its parent from either selection',()=>{
 const rows=[group('main'),group('fork',{parent_thread_id:'main'}),group('child',{parent_thread_id:'main',session_kind:'subagent'})];
 for(const selected of ['thread:main','thread:child'])assert.deepEqual(links(rows,selected),[{parent:'main',child:'child'}]);
});
test('a normal fork can parent a subagent without linking its own fork origin',()=>{
 const rows=[group('main'),group('fork',{parent_thread_id:'main'}),group('child',{parent_thread_id:'fork',session_kind:'subagent'})];
 assert.deepEqual(links(rows,'thread:main'),[]);
 for(const selected of ['thread:fork','thread:child'])assert.deepEqual(links(rows,selected),[{parent:'fork',child:'child'}]);
});
test('only direct parents and children connect, never siblings or unrelated descendants',()=>{
 const rows=[group('main'),group('a',{parent_thread_id:'main',session_kind:'subagent'}),
  group('b',{parent_thread_id:'main',session_kind:'subagent'}),group('grandchild',{parent_thread_id:'a',session_kind:'subagent'})];
 assert.deepEqual(links(rows,'thread:a'),[{parent:'main',child:'a'},{parent:'a',child:'grandchild'}]);
 assert.deepEqual(links(rows,'thread:main'),[{parent:'main',child:'a'},{parent:'main',child:'b'}]);
});
test('missing parents, self references and other auxiliary kinds cannot create edges',()=>{
 const rows=[group('main'),group('missing',{parent_thread_id:'absent',session_kind:'subagent'}),
  group('self',{parent_thread_id:'self',session_kind:'subagent'}),group('image',{parent_thread_id:'main',session_kind:'image_analysis'})];
 for(const row of rows)assert.deepEqual(links(rows,'thread:'+row.thread_id),[]);
});
test('cycles and descendants of cycles are rejected',()=>{
 const rows=[group('a',{parent_thread_id:'b',session_kind:'subagent'}),group('b',{parent_thread_id:'a',session_kind:'subagent'}),
  group('child',{parent_thread_id:'a',session_kind:'subagent'})];
 for(const row of rows)assert.deepEqual(links(rows,'thread:'+row.thread_id),[]);
});
test('native subagent title source is accepted but an ordinary title cannot imply a relationship',()=>{
 const rows=[group('main'),group('native',{parent_thread_id:'main',title_source:'subagent'}),
  group('named',{parent_thread_id:'main',title:'Subtask - child'})];
 assert.deepEqual(links(rows,'thread:main'),[{parent:'main',child:'native'}]);
});
test('grouped members resolve their owner while absent selections and the other bucket stay unlinked',()=>{
 const rows=[group('main',{members:[{thread_id:'main'},{thread_id:'aux'}]}),
  group('child',{parent_thread_id:'main',session_kind:'subagent'}),group('group:other',{parent_thread_id:'main',session_kind:'subagent'})];
 assert.deepEqual(links(rows,'thread:aux'),[{parent:'main',child:'child'}]);
 for(const selected of ['thread:absent','group:other',''])assert.deepEqual(links(rows,selected),[]);
 assert.deepEqual(links([rows[1]],'thread:child'),[]);
});
test('image requests join their named parent while keeping their own request identity and purpose',()=>{
 const rows=[session('main',{title:'Frontend',packet_count:2,latest_packet:{id:'turn',created:100,wire_bytes:719997}}),
  session('image',{parent_thread_id:'main',session_kind:'image_analysis',title:'Temporary analysis',updated_at:200,
    latest_packet:{id:'analysis',created:200,wire_bytes:2050}})];
 const before=JSON.stringify(rows),groups=grouped(rows);
 assert.equal(groups.length,1);assert.equal(groups[0].thread_id,'main');assert.equal(groups[0].title,'Frontend');
 assert.deepEqual(groups[0].members.map(row=>row.thread_id),['main','image']);
 assert.equal(groups[0].members[1].session_kind,'image_analysis');assert.equal(groups[0].packet_count,3);
 assert.equal(groups[0].updated_at,200);assert.equal(groups[0].latest_packet.id,'analysis');assert.equal(JSON.stringify(rows),before);
 assert.equal(context.updatedSessionSizes(groups,new Map()).get('main'),719997);
 const parentOnly=session('main',{title:'Frontend',packet_count:0,latest_packet:null});
 assert.equal(context.updatedSessionSizes(grouped([parentOnly,rows[1]]),new Map()).size,0);
});
test('active groups keep their order, including long-running member requests',()=>{
 const recent=Date.now()/1000;
 const row=(id,updated_at)=>session(id,{title:id,updated_at,latest_packet:{created:updated_at}});
 const ordered=(...rows)=>Array.from(context.orderSidebarSessions(grouped(rows)),g=>g.thread_id);
 const idle=row('idle',recent-90),parent=row('parent',recent-150);
 const image=session('image',{session_kind:'image_analysis',parent_thread_id:'parent',updated_at:recent-160,
  latest_packet:{created:recent-160,in_flight:true}});
 const a=row('a',recent-3),b=row('b',recent-2);
 assert.deepEqual(ordered(idle,a,parent,b,image),['b','a','parent','idle']);
 const latest=row('a',recent);
 assert.deepEqual(ordered(latest,b,idle,image,parent),['b','a','parent','idle']);
 const c=row('c',recent);
 assert.deepEqual(ordered(c,latest,b,idle,parent,image),['b','a','parent','c','idle']);
 image.latest_packet.in_flight=false;
 assert.deepEqual(ordered(c,latest,b,idle,parent,image),['b','a','parent','c','idle'],'No drop as a long stream closes');
 assert.deepEqual(ordered(c,latest,idle,row('b',recent-70)),['a','c','b','idle']);
 assert.deepEqual(ordered(b,c,latest,idle),['a','c','b','idle'],'Reactivated sessions join the tail');
 assert.deepEqual(ordered(c,idle),['c','idle']);
 assert.deepEqual(ordered(latest,c,idle),['c','a','idle'],'Removed sessions leave no reserved slot');
 ordered();
});
test('streaming, concurrent requests and tool waits use separate activity signals',()=>{
 let now=1000;
 context.Date={now:()=>now*1000};
 const active=(packet,in_flight=false)=>context.orderSidebarSessions(grouped([
  session('a',{title:'A',in_flight,latest_packet:packet})
 ]))[0].active;
 try{
  assert.equal(active({created:100,in_flight:true}),true,'HTTP 200 without usage is still streaming');
  now+=500;
  assert.equal(active({created:200,in_flight:false},true),true,'An earlier stream is still running');
  now+=20;
  assert.equal(active({created:200}),true,'Keep the observed stream through the normal grace period');
  now+=1;
  assert.equal(active({created:200}),false);
  const finished={created:now-89.23,finished_at:now};
  now+=20;
  assert.equal(active(finished),true,'A long request starts its grace period at completion');
  now+=1;
  assert.equal(active(finished),false);
  const tools={...finished,tool_calls:true};
  now=tools.finished_at+230;
  assert.equal(active(tools),true,'A tool can take longer than three minutes');
  now=tools.finished_at+300;
  assert.equal(active(tools),true,'Wait for a long tool after the model finishes');
  now+=1;
  assert.equal(active(tools),false,'Do not pin an abandoned tool forever');
  const parent=session('a',{title:'A',latest_packet:{created:now-21}});
  const image=session('child',{parent_thread_id:'a',session_kind:'image_analysis',
   latest_packet:{created:now-100,tool_calls:true}});
  assert.equal(context.orderSidebarSessions(grouped([parent,image]))[0].active,false,
   'A later request supersedes a tool call within the same group');
 }finally{context.orderSidebarSessions([]);delete context.Date;}
});
test('a confirmed image parent remains a group before its name or native record loads',()=>{
 for(const parents of [[],[session('main',{title:null,packet_count:0})]]){
  const groups=grouped([...parents,session('image',{parent_thread_id:'main',session_kind:'image_analysis'})]);
  assert.equal(groups.length,1);assert.equal(groups[0].thread_id,'main');assert.equal(groups[0].title,'main');
  assert.deepEqual(groups[0].members.map(row=>row.thread_id),['image']);assert.equal(groups[0].packet_count,1);
  assert.equal(context.otherTaskSessions().length,0);
 }
});
test('an SSH session can be found by IP before and after its native title arrives',()=>{
 const origin={kind:'remote',address:'192.0.2.25'};
 const pending=[session('remote',{origin,has_conversation:true}),session('helper',{origin,parent_thread_id:'remote',session_kind:'title_generation'}),
  session('unresolved'),session('')];
 const untitled=grouped(pending);
 assert.deepEqual(untitled.map(group=>group.title),['remote','其他']);
 assert.equal(context.sessionGroupMatchesQuery(untitled[0],'192.0.2.25'),true);
 const groups=grouped([{...pending[0],title:'Real SSH title'},...pending.slice(1),
  session('remote-v6',{title:'IPv6 session',origin:{kind:'remote',address:'2001:DB8::25'}})]);
 const remote=groups.find(group=>group.thread_id==='remote');
 assert.equal(remote.title,'Real SSH title');
 assert.deepEqual(remote.origin,origin);
 assert.deepEqual(remote.members.map(row=>row.thread_id),['remote','helper']);
 assert.deepEqual(Array.from(context.otherTaskSessions(),row=>row.thread_id),['unresolved','']);
 const matches=query=>groups.filter(group=>context.sessionGroupMatchesQuery(group,query)).map(group=>group.thread_id);
 assert.deepEqual(matches('192.0.2.25'),['remote']);
 assert.deepEqual(matches('0.2.25'),['remote']);
 assert.deepEqual(matches('2001:db8::25'),['remote-v6']);
 assert.deepEqual(matches('db8::'),['remote-v6']);
 assert.deepEqual(matches('real ssh title'),['remote']);
 assert.deepEqual(matches('helper'),['remote']);
 assert.deepEqual(matches('198.51.100'),[]);
});
test('image requests belong to their direct subtask or fork without merging unrelated parents',()=>{
 const rows=[session('main',{title:'Main'}),session('child',{parent_thread_id:'main',session_kind:'subagent',title:'Builder'}),
  session('fork',{parent_thread_id:'main',title:null}),session('main-image',{parent_thread_id:'main',session_kind:'image_analysis'}),
  session('child-image',{parent_thread_id:'child',session_kind:'image_analysis'}),session('fork-image',{parent_thread_id:'fork',session_kind:'image_analysis'})];
 const groups=grouped(rows);
 assert.deepEqual(groups.map(group=>[group.thread_id,group.members.map(row=>row.thread_id)]),[
  ['main',['main','main-image']],['child',['child','child-image']],['fork',['fork','fork-image']]]);
});
test('missing or cyclic image parent metadata never assigns a request to an arbitrary conversation',()=>{
 const groups=grouped([session('main',{title:'Main'}),session('orphan',{session_kind:'image_analysis'}),
  session('self',{parent_thread_id:'self',session_kind:'image_analysis'}),
  session('a',{parent_thread_id:'b',session_kind:'image_analysis'}),session('b',{parent_thread_id:'a',session_kind:'image_analysis'})]);
 assert.deepEqual(groups.find(group=>group.thread_id==='main').members.map(row=>row.thread_id),['main']);
 assert.deepEqual(groups.slice(1).map(group=>[group.thread_id,...group.members.map(row=>row.thread_id)]),
  [['group:other','orphan','self','a','b']]);
});

test('unparented automated tasks stay in Other even when they have a title or a conversation flag',()=>{
  for(const kind of ['ambient_suggestions','title_generation','session_index','next_message_suggestion','image_analysis']){
    const groups=grouped([session('main',{title:'Main'}),
      session('temporary',{session_kind:kind,title:'Temporary task',has_conversation:true})]);
    assert.deepEqual(groups.map(group=>group.thread_id),['main','group:other']);
    assert.deepEqual(groups[1].members.map(row=>row.thread_id),['temporary']);
    assert.deepEqual(groups.find(group=>group.thread_id==='main').members.map(row=>row.thread_id),['main']);
  }
});
test('parent metadata refresh moves an image from Other into its parent and resolves child selections',()=>{
 const rows=[session('main',{title:'Frontend'}),session('image',{session_kind:'image_analysis'})];
 assert.equal(grouped(rows).find(group=>group.thread_id==='group:other').members[0].thread_id,'image');
 rows[1]={...rows[1],parent_thread_id:'main'};
 const groups=grouped(rows);context.state.filters.thread='thread:image';
 assert.equal(groups.length,1);assert.equal(context.selectedSessionGroup().thread_id,'main');
 assert.equal(context.otherTaskSessions().length,0);
 rows[0].title='Renamed frontend';assert.equal(grouped(rows)[0].title,'Renamed frontend');
});
test('unnamed subagents with a known parent join it, and unparented ones stay in Other',()=>{
 const rows=[session('main',{title:'Main'}),session('child',{parent_thread_id:'main',session_kind:'subagent',title:'Audit input',title_source:'input'}),
  session('unparented',{session_kind:'subagent',title:'  '}),session('named-child',{parent_thread_id:'main',session_kind:'subagent',title:'Builder'})];
 const groups=grouped(rows);
 assert.deepEqual(groups.map(group=>[group.title,group.members.map(row=>row.thread_id)]),[
  ['Main',['main','child']],['其他',['unparented']],['Builder',['named-child']]]);
 assert.deepEqual(links(groups,'thread:main'),[{parent:'main',child:'named-child'}]);
});
test('unresolved sessions and requests without an ID stay in Other',()=>{
 const groups=grouped([session('main',{title:'Input excerpt',title_source:'input'}),session('child',{title:null,session_kind:'subagent',parent_thread_id:'main'}),
  session('orphan',{session_kind:'subagent',parent_thread_id:'absent'}),
  session('',{session_kind:'title_generation',parent_thread_id:'main'})]);
 assert.deepEqual(groups.map(group=>[group.thread_id,group.title,group.members.map(row=>row.thread_id)]),
  [['group:other','其他',['main','child','orphan','']]]);
});
test('unnamed conversations have their own rows while filter-only IDs stay in Other',()=>{
 grouped([session('resumed',{packet_count:3,title:'Inspect the first request',title_source:'input',has_conversation:true}),
          session('summary-only',{has_conversation:true}),session('manual',{title:'SSH session at 14:28',title_source:'manual'})]);
 context.state.sessions.push('filter-only');
 context.state.status={storage:{threads:[{thread:'filter-only',count:2}]}};
 const groups=context.sessionGroups();
 assert.deepEqual(Array.from(groups,group=>[group.thread_id,group.title,group.packet_count]),
  [['resumed','Inspect the first request',3],['summary-only','summary-only',1],['manual','SSH session at 14:28',1],['group:other','其他',2]]);
 context.state.filters.thread='thread:resumed';
 assert.equal(context.selectedSessionGroup(groups).thread_id,'resumed');
});
test('temporarily missing native names retain the last loaded title without retaining old request metrics',()=>{
 context.sessionSummaries=[session('main',{title:'Frontend',updated_at:100,latest_packet:{id:'old',created:100}})];
 const rows=[session('main',{title:'First request',title_source:'input',updated_at:200,latest_packet:{id:'new',created:200},token_window:{input_tokens:500}})];
 const before=JSON.stringify(rows),result=JSON.parse(JSON.stringify(context.preserveSessionTitles(rows)));
 assert.equal(result[0].title,'Frontend');assert.equal(result[0].title_cached,true);
 assert.equal(result[0].title_source,undefined);
 assert.equal(result[0].updated_at,200);assert.equal(result[0].latest_packet.id,'new');assert.equal(result[0].token_window.input_tokens,500);
 assert.equal(JSON.stringify(rows),before);
 assert.equal(grouped(result)[0].thread_id,'main');
 context.sessionSummaries=rows;
 const native=session('main',{title:'Renamed natively'});
 assert.equal(context.preserveSessionTitles([native])[0],native);
});
test('a generated subtask fallback cannot replace a previously loaded native name and fresh names still win',()=>{
 context.sessionSummaries=[session('child',{title:'Review routing',session_kind:'subagent',parent_thread_id:'main'})];
 const fallback=session('child',{title:'子任务 · audit',title_source:'subagent',session_kind:'subagent',parent_thread_id:'main'});
 const cached=JSON.parse(JSON.stringify(context.preserveSessionTitles([fallback])))[0];
 assert.equal(cached.title,'Review routing');assert.equal(cached.title_source,undefined);
 assert.equal(cached.title_cached,true);assert.equal(cached.session_kind,'subagent');assert.equal(cached.parent_thread_id,'main');
 const legacy=JSON.parse(JSON.stringify(context.preserveSessionTitles([{...fallback,session_kind:undefined}])))[0];
 assert.equal(legacy.title,'Review routing');assert.equal(legacy.session_kind,'subagent');
 context.sessionSummaries=[cached];
 const renamed=session('child',{title:'Review the new route',session_kind:'subagent'});
 assert.equal(context.preserveSessionTitles([renamed])[0],renamed);
 assert.equal(context.preserveSessionTitles([renamed])[0].title_cached,undefined);
});
test('title retention does not invent names for new or unidentified sessions or resurrect removed sessions',()=>{
 context.sessionSummaries=[session('',{title:'Unidentified request'}),session('removed',{title:'Removed'})];
 const rows=[session('',{title:null}),session('new',{title:null})];
 const result=context.preserveSessionTitles(rows);
 assert.equal(result[0],rows[0]);assert.equal(result[1],rows[1]);
 assert.equal(context.preserveSessionTitles([]).length,0);
});
(async()=>{
  const saved=Object.fromEntries(['AbortSignal','Date','document','queueMicrotask','fail','api','state','sessionSummaries','sessionContext','sessionContextRevision','sessionMetadataAt','sessionMetadataLoading','sessionMetadataFailed','sessionLabelWaiting','sessionLabelRevision','sessionMetadataRefreshQueued','renderSessions','renderStorageInfo','setFilterOptions','renderList','selectSession'].map(key=>[key,context[key]]));
  const sidebarPath='/api/session-summaries?view=sidebar';
  const requests=[],renders=[],selections=[];
  let resolveSummaries;
  const summaries=new Promise(resolve=>{resolveSummaries=resolve;});
  try {
    vm.runInContext(source.slice(source.indexOf('async function refreshFilters('),source.indexOf('function hasTextSelectionWithin(')),context);
    Object.assign(context,{
      AbortSignal,queueMicrotask,document:{hidden:false},fail:error=>{throw error;},
      state:{status:{storage:{revision:1}},sessions:[],filters:{thread:''}},sessionSummaries:[],sessionContext:{},sessionContextRevision:'',
      sessionMetadataAt:0,sessionMetadataLoading:false,sessionMetadataFailed:false,
      sessionLabelWaiting:false,sessionLabelRevision:null,sessionMetadataRefreshQueued:false,
      api:async path=>{requests.push(path);if(path==='/api/packet-filters')return {kinds:[],statuses:[],threads:['main','image']};if(path===sidebarPath)return summaries;throw Error('Unexpected API request: '+path);},
      requestKinds:{generation:'Generation',compaction:'Compaction'},statusLabel:value=>value,
      setFilterOptions(){},renderStorageInfo(){},renderList(){},
      renderSessions:()=>renders.push(JSON.parse(JSON.stringify(context.sessionGroups()))),
      selectSession:async value=>{selections.push(value);context.state.filters.thread=value;context.renderSessions();},
    });
    await context.refreshFilters();
    assert.deepEqual(renders,[[]],'Raw session IDs must not be published as Other during startup');
    const loading=context.refreshSessionSummaries();
    context.renderSessions();
    assert.equal(context.sessionMetadataLoading,true);assert.deepEqual(renders.at(-1),[]);
    resolveSummaries({state:'available',sessions:[
      session('main',{title:'Frontend'}),
      session('image',{parent_thread_id:'main',session_kind:'image_analysis',latest_packet:{created:100,in_flight:true}}),
      session('idle',{title:'Newer idle session',updated_at:200})
    ]});
    await loading;
    assert.deepEqual(selections,['thread:main'],'Startup selects the first active group');
    assert.deepEqual(renders.at(-1).map(group=>[group.thread_id,group.members.map(row=>row.thread_id)]),[['main',['main','image']],['idle',['idle']]]);
    assert.ok(renders.every(rows=>rows.every(group=>group.thread_id!=='group:other')));
    assert.deepEqual(requests,['/api/packet-filters',sidebarPath]);
    assert.equal(context.sessionMetadataLoading,false);passed++;
    const stale=session('main',{title:null,updated_at:200});
    context.api=async path=>{assert.equal(path,sidebarPath);return {state:'available',sessions:[stale,session('image',{parent_thread_id:'main',session_kind:'image_analysis'})]};};
    context.sessionMetadataAt=0;
    await context.refreshSessionSummaries();
    assert.equal(context.sessionSummaries[0].title,'Frontend');assert.equal(context.sessionSummaries[0].title_cached,true);
    assert.equal(context.sessionSummaries[0].updated_at,200);assert.equal(context.state.filters.thread,'thread:main');
    assert.deepEqual(renders.at(-1).map(group=>[group.thread_id,group.title]),[['main','Frontend']]);passed++;
    const before=requests.length;
    context.sessionMetadataAt=0;
    context.api=async path=>{requests.push(path);throw Error('Temporarily unavailable');};
    await context.refreshSessionSummaries();
    assert.equal(context.sessionMetadataFailed,true);assert.equal(context.sessionSummaries[0].title,'Frontend');
    assert.equal(context.sessionSummaries[0].updated_at,200,'Preserve the last snapshot during a handover');
    assert.equal(context.state.filters.thread,'thread:main');
    context.api=async path=>{requests.push(path);return {state:'available',sessions:[session('main',{updated_at:300})]};};
    await context.refreshSessionSummaries();
    assert.equal(context.sessionMetadataFailed,false);assert.equal(context.sessionSummaries[0].updated_at,300);
    assert.deepEqual(requests.slice(before),[sidebarPath,sidebarPath],'No per-thread lookups');passed++;

    let now=100000, reads=0, id='remote', title=null;
    const origin={kind:'remote',address:'192.0.2.25'};
    let resolveNotice;
    const notice=new Promise(resolve=>{resolveNotice=resolve;});
    const labelRequests=[];
    Object.assign(context,{Date:{now:()=>now},sessionMetadataFailed:false,sessionMetadataAt:0,sessionSummaries:[],
      state:{status:{storage:{revision:2}},sessions:[id],filters:{thread:''}},
      api:async path=>{
        labelRequests.push(path);
        if(path==='/api/session-labels/wait?after=0')return notice;
        assert.equal(path,sidebarPath);reads++;
        return {state:'available',sessions:[session(id,{title,origin,codex_exec:true})],...(title?{}:{label_revision:0})};
      }});
    await context.refreshSessionSummaries();
    assert.deepEqual(renders.at(-1).map(group=>[group.thread_id,group.title]),[['remote','remote']]);
    assert.deepEqual(labelRequests,[sidebarPath,'/api/session-labels/wait?after=0']);
    title='Actual remote chat';resolveNotice({changed:true,pending:false});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(reads,2,'A completed lookup refreshes the list without a poll or time advancing');
    assert.deepEqual(renders.at(-1).map(group=>[group.thread_id,group.title]),[['remote','Actual remote chat']]);
    now+=2000;
    await context.refreshSessionSummaries();
    assert.equal(reads,2,'A resolved title returns to normal refresh timing');passed++;

    now=110000;id='missing';context.state.sessions=[id];
    let waits=0;
    context.api=async path=>{
      if(path==='/api/session-labels/wait?after=1')return {changed:false,pending:++waits===1};
      assert.equal(path,sidebarPath);reads++;
      return {state:'available',sessions:[session(id,{origin})],label_revision:1};
    };
    await context.refreshSessionSummaries();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(waits,2,'A bounded wait is only renewed while the backend is still looking');
    assert.equal(reads,3,'Completing a lookup without a change does not reload the summaries');passed++;

    id='concurrent';context.state.sessions=[id];now=120000;
    const snapshot={state:'available',sessions:[session(id,{origin})],label_revision:2};
    let finishLookup,finishSnapshot,summaryCalls=0;
    const lookup=new Promise(resolve=>{finishLookup=resolve;});
    const slowSnapshot=new Promise(resolve=>{finishSnapshot=resolve;});
    context.api=async path=>{
      if(path==='/api/session-labels/wait?after=2')return lookup;
      assert.equal(path,sidebarPath);
      summaryCalls++;
      if(summaryCalls===1)return snapshot;
      if(summaryCalls===2)return slowSnapshot;
      return {state:'available',sessions:[session(id,{origin,title:'Title from concurrent lookup'})]};
    };
    await context.refreshSessionSummaries();now+=5000;
    const inFlight=context.refreshSessionSummaries();
    finishLookup({changed:true,pending:false});
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(context.sessionMetadataRefreshQueued,true);
    finishSnapshot({...snapshot,label_revision:undefined});await inFlight;
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(summaryCalls,3);
    assert.deepEqual(renders.at(-1).map(group=>group.title),['Title from concurrent lookup']);passed++;
  } finally {Object.assign(context,saved);}
  console.log(JSON.stringify({passed}));
})().catch(error=>{console.error(error);process.exitCode=1;});
