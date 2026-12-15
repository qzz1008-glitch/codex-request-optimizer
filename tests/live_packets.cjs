/* Verify packet notifications with the normal two-second heartbeat disabled. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch{console.log(JSON.stringify({skipped:'Playwright unavailable'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'Browser unavailable'}));process.exit(0);}
const read=name=>fs.readFileSync(path.join(__dirname,'../packet_inspector/ui',name),'utf8');
async function run(browser){
  const page=await browser.newPage({viewport:{width:1280,height:760}}),errors=[];
  page.setDefaultTimeout(4000);
  page.on('pageerror',error=>errors.push(error.message));
  const html=read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link\b[^>]*>/g,'');
  await page.route('**/*',route=>route.request().isNavigationRequest()?route.fulfill({contentType:'text/html',body:html}):route.abort());
  await page.goto('http://live.test/');
  await page.addStyleTag({content:read('style.css')});
  await page.addScriptTag({content:read('i18n.js')});
  await page.addScriptTag({content:read('app.js').replace('initializePage().catch(fail);','clearInterval(pollTimer);')});
  await page.evaluate(async()=>{
    const now=Date.now()/1000,first=now-100;
    const packet=(n,thread_id='s'+n)=>({thread_id,id:String(n).padStart(32,'0'),method:'POST',path:'/responses',
      created:first+n,model:'test',state:'complete',status:200,decoded_bytes:200,outbound_wire_bytes:165,
      upstream_usage:{input_tokens:n*100}});
    const rows=Array.from({length:24},(_,i)=>packet(24-i));
    const data=window.data={rows,revision:1,snapshots:0,errors:[],publish(){
      data.revision++;data.wake?.();
    },add(n,thread){rows.unshift(packet(n,thread));data.publish();}};
    fail=error=>data.errors.push(error.message);
    api=tokenTrendView.services.api=async(path,body,signal)=>{
      const {pathname,searchParams:q}=new URL(path,location.href);
      const ids=[...new Set(rows.map(p=>p.thread_id))];
      if(pathname==='/api/status')return {packet_updates_supported:true,trend_packets_supported:true,
        storage:{revision:data.revision,count:rows.length,oldest_created:first},budget_bytes:1000000,profile:{active:true}};
      if(pathname==='/api/packets/wait'){
        if(data.wake)data.errors.push('Unexpected concurrent wait');
        if(Number(q.get('after'))===data.revision)await new Promise(resolve=>{
          data.wake=()=>{data.wake=null;resolve();};
          signal.addEventListener('abort',data.wake,{once:true});
        });
        signal.throwIfAborted();
        if(data.drop){data.drop=false;throw Error('Connection closed during upgrade');}
        return {revision:data.revision};
      }
      if(pathname==='/api/tray-status')return {recorded_sessions:ids.length,first_recorded_at:first,last_recorded_at:rows[0].created};
      if(pathname==='/api/packet-filters')return {kinds:[],statuses:[],threads:ids};
      if(pathname==='/api/session-summaries'){
        data.snapshots++;
        const sessions=ids.map(thread_id=>{
          const group=rows.filter(p=>p.thread_id===thread_id),latest=group[0];
          return {thread_id,title:thread_id,updated_at:latest.created,packet_count:group.length,
            token_window:{state:'available',input_tokens:latest.upstream_usage.input_tokens}};
        });
        if(data.hold){data.hold=false;await new Promise(resolve=>data.release=resolve);}
        return {state:'available',sessions};
      }
      if(pathname==='/api/packets'){
        return structuredClone(rows.filter(p=>!q.has('thread')||p.thread_id===q.get('thread')).slice(0,+q.get('limit')));
      }
      if(pathname.endsWith('/token-window'))return {state:'unavailable'};
      if(pathname.endsWith('/export'))return {view:{body:{input:[]}}};
      const row=rows.find(p=>pathname==='/api/packets/'+p.id);
      if(row)return structuredClone(row);
      throw Error('Unexpected request '+path);
    };
    await poll();
  });
  const first=page.locator('#session-list .session-item').first();
  await page.waitForFunction(()=>data.wake&&state.detail);
  assert.equal(await first.getAttribute('data-session'),'thread:s24');
  await page.evaluate(()=>{data.hold=true;data.add(25,'s3');});
  await page.waitForFunction(()=>!!data.release);
  await page.evaluate(()=>{data.add(26,'s9');data.add(27,'s3');data.release();});
  await page.waitForFunction(()=>state.sessionRevision===data.revision&&data.wake);
  assert.equal(await first.getAttribute('data-session'),'thread:s3');
  assert.match(await first.locator('.session-token').innerText(),/2,700/);
  assert.equal(await page.locator('#session-list').evaluate(el=>el.scrollTop),0);
  assert.equal(await page.locator('.session-item.selected').getAttribute('data-session'),'thread:s24');
  assert.equal(await page.evaluate(()=>data.snapshots),3,'Two writes during the first refresh coalesce');
  await page.evaluate(()=>{const p=data.rows.find(p=>p.thread_id==='s24');p.status=429;p.state='error';data.publish();});
  await page.waitForFunction(()=>state.detail.status===429&&state.packets[0].status===429);
  await page.evaluate(()=>{setWorkspaceView('trends');data.add(28,'s5');});
  await page.waitForFunction(()=>tokenTrendView.packets.has(data.rows[0].id)&&data.wake);
  await page.evaluate(()=>{
    data.hidden=value=>{
      Object.defineProperty(document,'hidden',{value,configurable:true});
      document.dispatchEvent(new Event('visibilitychange'));
    };
    data.hidden(true);setWorkspaceView('records');data.add(29,'s7');
  });
  assert.equal(await page.evaluate(()=>!!data.wake),false);
  await page.evaluate(()=>data.hidden(false));
  await page.waitForFunction(()=>data.wake&&state.sessionRevision===data.revision);
  assert.equal(await first.getAttribute('data-session'),'thread:s7');
  // The trend view folds each session from three lines to two. Wait for the
  // reverse transition before measuring scroll anchoring in the records view.
  await page.waitForFunction(()=>!$('session-list').getAnimations({subtree:true}).some(a=>a instanceof CSSTransition));
  const anchor=page.locator('.session-item[data-session="thread:s14"]');
  await anchor.evaluate(el=>el.scrollIntoView({block:'center'}));
  const top=(await anchor.boundingBox()).y;
  await page.evaluate(()=>{data.drop=true;data.add(30,'s1');});
  await page.waitForFunction(()=>state.sessionRevision===data.revision&&data.wake);
  assert.ok(Math.abs((await anchor.boundingBox()).y-top)<1,'The reader keeps their place further down the sidebar');
  await page.evaluate(()=>data.add(31,'s24'));
  await page.waitForFunction(()=>state.packets[0]?.id===data.rows[0].id);
  assert.equal(await first.getAttribute('data-session'),'thread:s24');
  assert.deepEqual(await page.evaluate(()=>data.errors),[]);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({livePackets:'passed'}));
}
(async()=>{const browser=await chromium.launch({executablePath,headless:true});
  try{await run(browser);}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
