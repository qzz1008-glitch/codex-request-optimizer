/* Run the real tray page independently of the main window and the local relay. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch{console.log(JSON.stringify({skipped:'Playwright unavailable'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'Browser unavailable'}));process.exit(0);}

(async()=>{
  const browser=await chromium.launch({executablePath,headless:true,ignoreDefaultArgs:['--hide-scrollbars']});
  try {
    const page=await browser.newPage({viewport:{width:240,height:560},reducedMotion:'no-preference'});
    page.setDefaultTimeout(4000);
    const errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>{
      const file=new URL(route.request().url()).pathname.slice(1);
      if(!['tray.html','tray.js','tray.css','session_ui.js','session_ui.css','i18n.js'].includes(file))return route.abort();
      return route.fulfill({body:fs.readFileSync(path.join(__dirname,'../packet_inspector/ui',file),'utf8'),
        contentType:({'html':'text/html','js':'text/javascript','css':'text/css'})[file.split('.')[1]]+'; charset=utf-8',
        headers:{'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'"}});
    });
    await page.goto('http://tray.test/tray.html');
    const section=page.locator('#tray-sessions'),rows=section.locator('.session-row');
    assert.equal(await section.isVisible(),false);
    assert.deepEqual(await page.locator('.tray-panel button').evaluateAll(nodes=>nodes.map(n=>n.id)),['tray-restart','tray-exit']);
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'tray-exit');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'tray-restart');
    await page.evaluate(()=>{
      window.actions=[];
      window.pywebview={api:{restart_service:async()=>actions.push('restart'),exit_app:async()=>actions.push('exit'),
        open_session:async id=>actions.push(id)}};
    });
    await page.locator('#tray-restart').click();
    await page.locator('#tray-exit').click();
    assert.deepEqual(await page.evaluate(()=>actions),['restart','exit']);
    await page.evaluate(()=>{
      const now=Date.now()/1000;
      window.clock=now;
      Date.now=()=>clock*1000;
      window.stats={language:'zh',connection_state:'connected',relay_state:'running',recorded_requests:12};
      window.payload={state:'available',version:'7.0',packet_size_protection_enabled:true,budget_bytes:1000000,
        context:{model:'x',default_context_tokens:200000,model_defaults:[{model:'x',context_tokens:100000}]},
        sessions:[
          {thread_id:'a',title:'一个很长的活跃会话名称，用来检查长标题的显示效果和指标的对齐情况 <b>标题</b>',
            updated_at:now,in_flight:true,token_window:{model:'x',state:'available',input_tokens:25000},
            meter_wire_bytes:400000,latest_packet:{created:now-500,wire_bytes:2050,in_flight:false}},
          {thread_id:'b',title:'工具调用',updated_at:now-1,
            latest_packet:{created:now-140,finished_at:now-130,tool_calls:true,wire_bytes:1200000}},
          {thread_id:'c',title:'已完成',updated_at:now-2,latest_packet:{created:now-80,finished_at:now-19}},
          {thread_id:'d',title:'不活跃',updated_at:now-400,latest_packet:{created:now-401,finished_at:now-400,tool_calls:true}},
          {thread_id:'child',session_kind:'image_analysis',parent_thread_id:'a',in_flight:true},
          {thread_id:'',in_flight:true}
        ]};
      window.paths=[];
      window.fetch=async path=>{
        paths.push(path);
        const data=path==='/api/tray-status'?stats:path.endsWith('&after='+payload.version)?{state:'unchanged'}:payload;
        return {ok:true,json:async()=>structuredClone(data)};
      };
      trayPanel.setVisible(true);
    });
    await section.waitFor();
    assert.deepEqual(await rows.evaluateAll(nodes=>nodes.map(n=>[n.dataset.session,n.dataset.active])),
      [['a','request'],['b','tool'],['c','recent']]);
    const list=page.locator('#tray-session-list');
    const rowWidth=await list.evaluate(n=>n.clientWidth);
    const first=rows.first(),ring=first.locator('.session-token'),bar=first.locator('.session-size');
    const checkMeterAlignment=async()=>{
      const right=await page.locator('.record-totals').evaluate(n=>n.getBoundingClientRect().right);
      assert.ok(await rows.evaluateAll((nodes,edge)=>nodes.every(node=>
        Math.abs(node.querySelector('.session-meters').lastElementChild.getBoundingClientRect().right-edge)<1
      ),right),'Session meters must end at the same edge as the tray statistics');
    };
    await checkMeterAlignment();
    assert.equal(await ring.locator('circle').count(),2);
    assert.equal(await ring.evaluate(n=>n.style.getPropertyValue('--session-fill')),'25');
    assert.equal(await bar.evaluate(n=>n.style.getPropertyValue('--session-fill')),'40');
    assert.equal((await ring.boundingBox()).width,10);
    assert.equal((await bar.boundingBox()).width,42);
    assert.deepEqual(await first.locator('.session-meter .session-light').evaluateAll(nodes=>nodes.map(n=>getComputedStyle(n).animationName)),
      ['session-spin','session-sweep']);
    assert.equal(await rows.nth(1).locator('.session-size.over-limit').count(),1);
    const names=rows.locator('.tray-session-name');
    assert.ok(await names.evaluateAll(nodes=>nodes.every(n=>{
      const style=getComputedStyle(n);
      return style.fontSize==='11px'&&style.whiteSpace==='nowrap'&&style.textOverflow==='ellipsis';
    })));
    assert.ok(await names.first().evaluate(n=>n.textContent===payload.sessions[0].title&&n.scrollWidth>n.clientWidth));
    assert.ok(await first.evaluate(n=>n.scrollWidth===n.clientWidth&&n.querySelector('b')===null));
    assert.match(await first.locator('button').getAttribute('aria-label'),/请求中[\s\S]*25,000 \/ 100,000[\s\S]*400 kB \/ 1,000 kB/);
    assert.equal(await section.locator('[data-hint],[data-hint-overflow],[title]').count(),0);
    for(const target of [first.locator('.tray-session-name'),ring,bar]){
      await target.hover();
      await page.waitForTimeout(400);
      assert.equal(await page.locator('.hover-hint').isVisible(),false);
      await target.click();
    }
    await first.locator('button').press('ArrowDown');
    await page.keyboard.press('Enter');
    assert.deepEqual(await page.evaluate(()=>actions.slice(2)),['a','a','a','b']);
    await page.mouse.move(0,0);
    await page.evaluate(()=>{window.originalRing=document.querySelector('.session-token');clock+=3;});
    // A heartbeat alone must expire the completed row, even on an unchanged response.
    await page.waitForFunction(()=>paths.includes('/api/session-summaries?view=tray&after=7.0')&&document.querySelectorAll('.session-row').length===2);
    await page.evaluate(()=>{
      payload.version='8.0';
      payload.sessions[0].latest_packet={created:clock,in_flight:true};
      payload.sessions[0].meter_wire_bytes=null;
      payload.sessions[0].token_window.input_tokens=35000;
      payload.sessions[1].updated_at=clock+1;
      trayPanel.setVisible(true);
    });
    await page.waitForFunction(()=>originalRing.style.getPropertyValue('--session-fill')==='35');
    assert.ok(await ring.evaluate(n=>n===originalRing));
    assert.equal(await bar.evaluate(n=>n.style.getPropertyValue('--session-fill')),'40');
    await page.evaluate(()=>{
      stats.language='en';
      payload.version='9.0';
      payload.packet_size_protection_enabled=false;
      for(let i=0;i<6;i++)payload.sessions.push({thread_id:'new'+i,title:'More '+i,in_flight:true});
      payload.sessions.at(-1).title='i'.repeat(36);
      trayPanel.setVisible(true);
    });
    await page.waitForFunction(()=>document.querySelectorAll('.session-row').length===8);
    assert.equal(await section.locator('h2').innerText(),'Active sessions');
    assert.match(await first.locator('button').getAttribute('aria-label'),/In progress/);
    assert.equal(await rows.locator('.session-size').count(),0);
    assert.ok(await names.last().evaluate(n=>n.textContent===payload.sessions.at(-1).title&&
      n.scrollWidth===n.clientWidth&&getComputedStyle(n).fontSize==='11px'),
      'A narrow title that fits must not be truncated at the sidebar character limit');
    assert.ok(await list.evaluate(n=>n.clientHeight===5*n.firstChild.offsetHeight&&
      n.scrollHeight>n.clientHeight&&n.scrollWidth===n.clientWidth&&document.body.scrollWidth<=240));
    assert.equal(await list.evaluate(n=>n.clientWidth),rowWidth,'The scrollbar must not shift session meters');
    await checkMeterAlignment();
    assert.deepEqual(await list.evaluate(n=>{
      const thumb=getComputedStyle(n,'::-webkit-scrollbar-thumb');
      return [getComputedStyle(n,'::-webkit-scrollbar').width,thumb.borderLeftWidth,thumb.backgroundClip,
        thumb.borderRadius,getComputedStyle(n,'::-webkit-scrollbar-button').display];
    }),['10px','3px','padding-box','999px','none']);
    await page.evaluate(()=>{
      document.querySelector('#tray-session-list').scrollTop=52;
      payload.version='9.1';
      payload.sessions.at(-1).title='Renamed';
    });
    await page.waitForFunction(()=>document.querySelector('.session-row:last-child .tray-session-name')?.textContent==='Renamed');
    assert.equal(await list.evaluate(n=>n.scrollTop),52);
    await rows.last().locator('button').click();
    assert.equal(await page.evaluate(()=>actions.at(-1)),'new5');
    const requests=await page.evaluate(()=>{trayPanel.setVisible(false);return paths.length;});
    await page.waitForTimeout(1100);
    assert.equal(await page.evaluate(()=>paths.length),requests);
    await page.evaluate(()=>{payload.version='10.0';payload.sessions=[];trayPanel.setVisible(true);});
    await section.waitFor({state:'hidden'});
    assert.equal(await page.locator('[data-stat="recorded_requests"]').textContent(),'12');
    assert.deepEqual(errors,[]);
    console.log(JSON.stringify({traySessions:'passed'}));
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
