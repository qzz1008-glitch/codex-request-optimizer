/* Verify packet notifications with the normal two-second heartbeat disabled. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch{console.log(JSON.stringify({skipped:'Playwright unavailable'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'Browser unavailable'}));process.exit(0);}
const read=name=>fs.readFileSync(path.join(__dirname,'../packet_inspector/ui',name),'utf8');
async function checkTypePicker(page) {
  if(!await page.evaluate(()=>CSS.supports('appearance:base-select')&&CSS.supports('selector(::picker(select))')))return;
  await page.emulateMedia({reducedMotion:'no-preference'});
  const filter=page.locator('#filter-kind'),rows=page.locator('#packet-rows');
  const viewport=page.viewportSize();
  const open=async width=>{
    await page.setViewportSize({...viewport,width});
    const header=await filter.boundingBox(),top=(await rows.boundingBox()).y;
    await filter.click();
    await page.waitForFunction(()=>$('filter-kind').matches(':open')&&getComputedStyle($('filter-kind'),'::picker(select)').opacity==='1');
    const first=await filter.locator('option').first().boundingBox();
    const menuWidth=await filter.evaluate(el=>parseFloat(getComputedStyle(el,'::picker(select)').width));
    assert.ok(Math.abs(menuWidth-header.width)<1,'The type picker must match the column width');
    assert.ok(first.y>=header.y+header.height&&Math.abs(first.x+first.width/2-header.x-header.width/2)<1);
    assert.equal((await rows.boundingBox()).y,top,'Opening the picker must not move the list');
  };
  await open(1200);
  assert.match(await filter.evaluate(el=>getComputedStyle(el,'::picker(select)').transitionProperty),/translate/);
  const count=await filter.locator('option').count();
  await page.evaluate(()=>setFilterOptions('kind',[]));
  assert.equal(await filter.locator('option').count(),count,'A live refresh must preserve the open options');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>state.filters.kind==='generation'&&!$('filter-kind').options[0].getClientRects().length);
  await open(1920);
  await filter.locator('option[value="compaction"]').hover();
  await page.waitForTimeout(380);
  assert.equal(await page.locator('.hover-hint:visible').count(),0,'The previous selection must not cover another option');
  await filter.locator('option').first().click();
  await page.waitForFunction(()=>!state.filters.kind&&!$('filter-kind').options[0].getClientRects().length);
  await page.setViewportSize(viewport);
}
async function checkRequestColumns(page) {
  const viewport=page.viewportSize();
  for(const width of [1200,1440]) {
    await page.setViewportSize({width,height:720});
    for(const language of ['en','zh']) {
      const samples=await page.evaluate(lang=>{
        uiI18n.setLanguage(lang,{persist:false});
        const saved=state.detail,comparison=breakdownComparison;
        const sizes=n=>({top_fields:[{name:'input',bytes:n}],input_groups:{message:n}});
        const rect=node=>node.getBoundingClientRect();
        const measure=(n,previous,{images=false,edgeTokens=1}={})=>{
          const total=n+(images?32:10);
          const packet={...saved,...sizes(n),inspection:'json',decoded_bytes:total,
            duration_ms:images?10821554:50,headers_ms:40,transport_input_bytes:total,transport_wire_bytes:Math.ceil(n/2),
            send_started_ms:10,transport_compression_ms:.015,sent_ms:20,
            upstream_usage:{input_tokens:50000,input_tokens_details:{cached_tokens:50000-edgeTokens},
              output_tokens:2000,output_tokens_details:{reasoning_tokens:edgeTokens}},
            overflow_compaction_calls:1,overflow_round_sizes:[n,Math.ceil(n/2)],overflow_round_durations_ms:[30],
            image_upload_optimized:images,image_upload_images:images?[{original_bytes:551366,bytes:13032,
              original_format:'PNG',format:'WEBP',lossless:false,field:'/input/1/content/2/image_url'}]:[]};
          if(images)for(let i=0;i<32;i++)packet.top_fields.push({name:'long_field_name_'.repeat(3)+i,bytes:1});
          state.detail=packet;
          breakdownComparison=previous==null?null:{previous:sizes(previous),
            items:[{index:1000,kind:'message',delta:n-previous,change:'grow'},
              {index:1001,kind:'message',delta:0,change:'changed'}]};
          $('tab-headers').hidden=true;$('tab-overview').hidden=false;
          renderOverview(packet);
          const columns=row=>{
            const [name,size,delta,bar,percent]=row.children;
            if(size.scrollWidth>size.clientWidth+1||rect(delta).left<rect(size).right)
              throw Error('Overlapping breakdown values: '+row.textContent);
            return [rect(name).right,rect(size).right,rect(delta).right,rect(bar).left,rect(bar).width,rect(percent).left];
          };
          const rows=()=>[...$('overview').querySelectorAll('.detail-section>.bar-row')].map(columns);
          const tracks=rows();
          if(images){
            const button=$('overview').querySelector('button.bar-delta');
            button.click();
            tracks.push(...rows());
            const items=$('overview').querySelectorAll('.bar-change-details>.bar-row');
            if(items.length!==2)throw Error('Missing expanded changes');
            for(const item of items){
              const [,status,change]=item.children;
              if(status.scrollWidth>status.clientWidth+1||rect(status).right!==tracks[0][1]||rect(change).right!==tracks[0][2])
                throw Error('Misaligned change: '+item.textContent);
            }
            $('overview').querySelector('button.bar-delta').click();
          }
          $('tab-overview').hidden=true;$('tab-headers').hidden=false;
          renderHeaders(packet);
          const metrics=$('headers-content').querySelectorAll('.request-metric');
          if(metrics.length!==3)throw Error('Missing request totals');
          for(const button of metrics){
            const tip=button.nextElementSibling,bar=tip.firstChild,kind=bar.dataset.kind;
            if(rect(tip).height||!button.textContent||Math.abs(rect(button).right-rect(button.closest('.fact-row')).right)>.5)
              throw Error('Only totals should be visible, aligned to the right');
            const before=rect($('packet-protection-panel')).top;
            button.click();
            const index=kind==='duration'?1:kind==='input'?1:0;
            const segment=bar.children[index],share=tip.children[index+1].lastChild.textContent;
            if(kind!=='duration'&&edgeTokens===0?rect(segment).width!==0:rect(segment).width<3||share!=='<0.1%')
              throw Error('Keep tiny measured shares visible without showing zero widths as nonzero');
            if(rect(tip).right>rect(button).left||rect(tip).left<0||rect($('packet-protection-panel')).top!==before)
              throw Error('The breakdown must leave numbers visible and preserve the layout');
            button.click();
          }
          const anchors=[...$('headers-content').querySelectorAll(
            '.request-duration .request-metric,.forwarding-table thead th,.overflow-round-after,.overflow-round-time'
          )].map(node=>node.matches('.request-metric')?rect(node).right:rect(node).left);
          return {tracks,anchors};
        };
        const values=[measure(5),measure(128*1024*1024-32,1,{images:true}),measure(328,134217728),measure(328,328,{edgeTokens:0})];
        state.detail=saved;breakdownComparison=comparison;
        renderOverview(saved);renderHeaders(saved);
        return values;
      },language);
      const {tracks:[first],anchors}=samples[0];
      assert.ok(first[4]>0&&anchors.length===7);
      for(const sample of samples){
        for(const row of sample.tracks)assert.deepEqual(row,first,'Breakdown columns must be independent of request data');
        assert.deepEqual(sample.anchors,anchors,'Overview columns must be independent of request data');
      }
    }
  }
  await page.setViewportSize(viewport);
}
async function checkRequestErrors(page) {
  const viewport=page.viewportSize(),result=page.locator('#headers-content .request-result-fields');
  const summary=result.locator('.request-error-value button'),hint=result.locator('#request-breakdown-error');
  await page.setViewportSize({width:1200,height:720});
  const failure={id:'proxy-error',source:'live',state:'relay_error',duration_ms:1900,client_error_status:407,
    network_error:{message:'代理 CONNECT 失败（proxy.example:8080）: HTTP 407 Proxy Authentication Required；请求正文尚未发送。 诊断 ID: '+'a'.repeat(32)}};
  await page.evaluate(packet=>renderHeaders(packet),failure);
  assert.deepEqual(await result.locator('dt').allTextContents(),['错误原因']);
  assert.equal(await summary.textContent(),'HTTP 407 · 代理要求身份验证');
  const height=await result.evaluate(n=>n.offsetHeight);
  await summary.hover();
  await hint.waitFor({state:'visible'});
  assert.ok(await summary.evaluate(button=>{
    const tip=button.nextElementSibling.getBoundingClientRect(),row=button.getBoundingClientRect();
    return tip.right<row.left&&tip.left>=0&&getComputedStyle(button).color===getComputedStyle(document.querySelector('.request-status')).color;
  }),'The error remains red while its details open to the left');
  assert.equal(await result.evaluate(n=>n.offsetHeight),height);
  await hint.hover();
  await page.waitForTimeout(180);
  assert.equal(await summary.getAttribute('aria-expanded'),'true','The diagnostic ID is reachable within the hover panel');
  const raw='<test> '+('long-error-'.repeat(300))+'\nmore details';
  await page.evaluate(packet=>renderHeaders(packet),{...failure,id:'other-error',client_error_status:502,network_error:{message:raw}});
  assert.equal(await hint.isVisible(),false,'A new request must not inherit the old panel');
  assert.equal(await result.evaluate(n=>n.offsetHeight),height);
  assert.ok(await summary.evaluate(b=>b.scrollWidth>b.clientWidth&&getComputedStyle(b).textOverflow==='ellipsis'&&
    b.getBoundingClientRect().right===b.closest('.fact-row').getBoundingClientRect().right));
  await summary.hover();
  await hint.waitFor({state:'visible'});
  assert.equal(await hint.locator('.request-error-message').textContent(),raw);
  assert.ok(await hint.locator('.request-error-content').evaluate(n=>n.scrollHeight>n.clientHeight&&n.scrollWidth===n.clientWidth));
  await page.keyboard.press('Escape');
  assert.equal(await hint.isVisible(),false);
  await page.mouse.move(1,1);
  await page.evaluate(()=>renderHeaders(state.detail));
  await page.setViewportSize(viewport);
}
async function checkPacketProgress(page) {
  const tokenStates=await page.evaluate(()=>{
    const cell=document.createElement('td'),packet={id:'usage-test',method:'POST',path:'/responses',state:'complete',status:200};
    const read=changes=>{
      renderListTokens({...packet,...changes},cell);
      return cell.ariaBusy==='true'?'waiting':cell.textContent;
    };
    const results={tool:read({state:'captured',request_kind:'tool_search'}),
      compacting:read({state:'streaming',is_compaction:true}),compacted:read({is_compaction:true}),
      protected:read({usage_override_applied:true,reported_usage:{input_tokens:500000}}),lookup:read({})};
    for(const state of ['loading','pending','unavailable']){
      cacheListTokens(packet,{state});
      results[state]=read({});
    }
    cacheListTokens({...packet,state:'streaming'},{state:'unavailable'});
    results.streaming=read({state:'streaming'});
    listTokenCache.delete(packet.id);
    return results;
  });
  assert.deepEqual(tokenStates,{tool:'—',compacting:'waiting',compacted:'—',protected:'—',
    lookup:'waiting',loading:'waiting',pending:'waiting',unavailable:'—',streaming:'waiting'});
  const row=page.locator('#packet-rows .selected'),details=page.locator('#headers-content');
  const overflow=details.locator('[data-mechanism="overflow"]');
  const rounds=overflow.locator('.protection-details .fact-row');
  const color=()=>row.evaluate(n=>getComputedStyle(n).getPropertyValue('--row-bg').trim());
  const height=()=>row.evaluate(n=>n.offsetHeight);
  const original=await page.evaluate(()=>data.rows.find(p=>p.thread_id==='s24'));
  const refresh=async packet=>{
    await page.evaluate(packet=>{
      data.rows[data.rows.findIndex(p=>p.thread_id==='s24')]=packet;
      data.publish();
    },packet);
    await page.waitForFunction(p=>data.wake&&state.detail?.state===p.state&&
      state.detail?.request_stage===p.request_stage&&state.detail?.overflow_round===p.overflow_round,packet);
  };
  const baseline=await height();
  const listTokens=row.locator('.packet-tokens');
  const duration=details.locator('.request-duration .request-metric'),elapsed=()=>duration.locator('.request-metric-value').textContent();
  const durationBar=details.locator('.request-duration-bar');
  const status=details.locator('.request-status');
  const clock=details.locator('.request-duration[role=timer]');
  const checkStatus=async()=>{
    assert.ok(await status.evaluate(label=>{
      const selected=document.querySelector('#packet-rows .selected');
      const phase=node=>getComputedStyle(node).getPropertyValue('--phase');
      return selected.classList.contains(label.classList[1])&&phase(selected)===phase(label);
    }),'The status text shares the selected row’s phase and palette');
  };
  const checkLoading=async()=>{
    await checkStatus();
    assert.equal(await details.locator('.request-metric:enabled,.request-result-fields,.request-breakdown-hint').count(),0);
    assert.doesNotMatch(await status.textContent(),/HTTP|[.·…]/);
    assert.ok(await status.evaluate(label=>{
      const style=getComputedStyle(label),text=document.createRange();
      text.selectNodeContents(label);
      const clock=label.nextElementSibling;
      const gap=clock.getBoundingClientRect().left-text.getBoundingClientRect().right;
      const dot=getComputedStyle(clock,'::before');
      return style.animationName==='none'&&style.backgroundImage==='none'&&Math.abs(gap)<1&&
        getComputedStyle(label,'::before').content==='none'&&dot.width==='2px'&&dot.height==='2px'&&dot.backgroundColor===dot.color&&
        label.parentElement.disabled&&/^[\d,]+ 秒$/.test(clock.textContent)&&
        Math.abs(clock.lastElementChild.getBoundingClientRect().right-clock.getBoundingClientRect().right)<.5&&
        Math.abs(clock.getBoundingClientRect().right-label.parentElement.getBoundingClientRect().right)<1;
    }),'Use plain phase text separated from whole seconds by one solid dot');
  };
  const checkStaticStatus=async()=>assert.ok(await status.evaluate(label=>{
    const style=getComputedStyle(label);
    return style.animationName==='none'&&style.backgroundImage==='none'&&style.webkitTextFillColor===style.color;
  }),'Static states should have readable text with no moving highlight');
  const breakdown=details.locator('.request-breakdown-hint:visible');
  const started_at_ms=Date.now()-13500;
  const p={...original,state:'captured',status:null,upstream_usage:null,outbound_wire_bytes:null,request_stage:'preparing',
    live_timing:{started_at_ms,stage_started_ms:0}};
  await refresh(p);
  await checkLoading();
  assert.ok(await listTokens.evaluate(cell=>{
    const dots=getComputedStyle(cell.querySelector('.packet-token-dots'));
    return cell.ariaBusy==='true'&&cell.ariaLabel==='等待输入 Token 记录'&&cell.dataset.hint===''&&!cell.textContent&&
      dots.display==='block'&&Math.abs(parseFloat(dots.left)*2+parseFloat(dots.width)-cell.clientWidth)<=1;
  }),'Awaiting input tokens should use centered dots in the list');
  assert.ok(await listTokens.evaluate(node=>{
    const dots=node.querySelector('.packet-token-dots'),mask=getComputedStyle(dots);
    const sweep=dots.getAnimations({subtree:true}).find(a=>a.animationName==='metric-shimmer');
    const style=getComputedStyle(dots,'::before'),pitch=parseFloat(mask.maskSize);
    if(!mask.maskImage.startsWith('radial-gradient(')||mask.maskRepeat!=='repeat-x'||
       pitch!==8||parseFloat(mask.height)!==pitch||parseFloat(mask.width)!==3*pitch)return false;
    if(!style.backgroundImage.startsWith('linear-gradient(')||parseFloat(style.width)!==6*pitch||
       sweep.effect.getTiming().duration!==1900)return false;
    // Leave the mask and gradient unchanged throughout the compositor animation.
    const allowed=new Set(['offset','computedOffset','easing','composite','transform','opacity']);
    if(sweep.effect.getKeyframes().some(frame=>Object.keys(frame).some(key=>!allowed.has(key))))return false;
    // Sample all three centers and both handoffs, then the invisible return.
    const originalTime=sweep.currentTime;
    try{
      // Sample the rendered gradient independently of the display refresh rate.
      const frames=new Set();
      for(let ms=0;ms<1900;ms+=10){
        sweep.currentTime=ms;
        frames.add(style.transform+' '+style.opacity);
      }
      if(frames.size<31||frames.size>39)return false;
      return [275,550,825,1100,1375].every((ms,i)=>{
        sweep.currentTime=ms;
        const x=new DOMMatrixReadOnly(style.transform).m41+parseFloat(style.width)/2;
        return Math.abs(x-(i+1)*pitch/2)<.01&&Number(style.opacity)===1;
      })&&[0,1650,1775,1899].every(ms=>{
        sweep.currentTime=ms;
        return Number(style.opacity)===0;
      });
    }finally{sweep.currentTime=originalTime;}
  }),'The list dots should sweep at about 20 fps and go dark between passes');
  assert.equal(await height(),baseline);
  const preparing=await color();
  assert.equal(await clock.getAttribute('data-started-ms'),String(started_at_ms));
  const initialTime=await elapsed();
  assert.notEqual(await page.evaluate(()=>requestClockTimer),null);
  await listTokens.hover();
  await page.waitForTimeout(390);
  assert.equal(await page.locator('.hover-hint:visible').count(),0,'Loading tokens must not show their own or the row tooltip');
  await status.hover();
  await page.waitForTimeout(390);
  assert.equal(await page.locator('.hover-hint:visible').count(),0);
  assert.equal(await breakdown.count(),0);
  await page.waitForFunction(initial=>document.querySelector('.request-duration .request-metric-value').textContent!==initial,initialTime);
  await page.mouse.move(1,1);
  // Details can be opened long after the row started waiting for tokens.
  await page.evaluate(()=>{$('headers-content').replaceChildren();renderHeaders(state.detail);});
  await checkLoading();
  await page.waitForFunction(()=>document.querySelector('#packet-rows .selected .packet-tokens')
    .getAnimations({subtree:true}).some(a=>a.animationName==='metric-shimmer'&&a.startTime===0));
  await checkStaticStatus();
  await page.evaluate(()=>{document.documentElement.dataset.clientAnimations='false';});
  await checkStaticStatus();
  assert.ok(await listTokens.evaluate(cell=>{
    const dots=cell.querySelector('.packet-token-dots');
    return dots.getClientRects().length===1&&!dots.getAnimations({subtree:true}).length;
  }),'With animations disabled the three dots should stay visible and still');
  await page.evaluate(()=>{delete document.documentElement.dataset.clientAnimations;});
  await checkLoading();
  await refresh(Object.assign(p,{request_stage:'compressing',live_timing:{started_at_ms,stage_started_ms:1000}}));
  await checkLoading();
  assert.equal(await clock.getAttribute('data-started-ms'),String(started_at_ms),'Changing phase must not reset elapsed time');
  assert.match(await details.textContent(),/传输压缩中/);
  const purple=await color();
  await refresh(Object.assign(p,{request_stage:'compacting',overflow_original_wire_bytes:953650,overflow_budget_bytes:100000,
    live_timing:{started_at_ms,stage_started_ms:2000},transport_compression_ms:1000,
    overflow_round:1,overflow_input_items:381,overflow_covered_items:0,overflow_current_wire_bytes:953650,
    overflow_round_sizes:[953650,null],overflow_round_started_ms:Date.now()-5100,overflow_round_durations_ms:[]}));
  await checkLoading();
  assert.match(await row.getAttribute('class'),/request-compressing/);
  assert.equal(await color(),purple);
  assert.equal(await status.textContent(),'超限压缩中');
  assert.equal(await overflow.locator('.protection-status').textContent(),'✓');
  assert.equal(await rounds.count(),1);
  const icon=rounds.first().locator('.overflow-round-after .overflow-round-spinner');
  const times=rounds.locator('.overflow-round-time');
  const checkSpinnerCenter=async()=>{
    const offset=await overflow.locator('.overflow-round-spinner').evaluate(spinner=>{
      const result=spinner.parentElement,arrow=document.createRange();
      arrow.selectNodeContents(result.firstChild);
      const row=spinner.closest('.fact-row').getBoundingClientRect(),ring=spinner.getBoundingClientRect();
      return [(ring.left+ring.right-arrow.getBoundingClientRect().right-result.getBoundingClientRect().right)/2,
        (ring.top+ring.bottom-row.top-row.bottom)/2];
    });
    assert.ok(offset.every(n=>Math.abs(n)<0.5),'Spinner offset from the result column and row centers: '+offset);
  };
  assert.equal(await icon.evaluate(n=>getComputedStyle(n).animationName),'update-spin');
  assert.equal(await icon.getAttribute('aria-label'),'压缩中');
  await checkSpinnerCenter();
  const firstTick=await times.first().textContent();
  assert.match(firstTick,/^\d+ 秒$/);
  await page.waitForFunction(previous=>$('overflow-round-clock').textContent!==previous,firstTick);
  assert.ok(parseInt(await times.first().textContent(),10)>parseInt(firstTick,10));
  await refresh(Object.assign(p,{overflow_round:2,overflow_current_wire_bytes:738453,overflow_covered_items:114,
    overflow_round_sizes:[953650,738453,null],overflow_round_started_ms:Date.now()-2100,overflow_round_durations_ms:[6750]}));
  assert.equal(await icon.count(),0);
  assert.deepEqual(await rounds.locator(':scope > span:first-child').allTextContents(),['第1轮','第2轮']);
  assert.deepEqual(await rounds.locator('.overflow-round-after').allTextContents(),[' → 738.5 KB',' → ']);
  assert.equal(await times.first().textContent(),'6.8 秒');
  assert.equal(await rounds.last().locator('#overflow-round-clock').count(),1);
  assert.equal(await clock.getAttribute('data-started-ms'),String(started_at_ms),'Round and request clocks have separate origins');
  assert.doesNotMatch(await overflow.textContent(),/已保存进度|原请求|大小上限|当前大小|处理前大小/);
  const hint=await row.locator('.packet-compressed').getAttribute('data-hint');
  assert.match(hint,/114 \/ 381 条/);
  assert.match(hint,/100,000 B/);
  assert.equal(await height(),baseline);
  await refresh({...p,state:'relay_error',status:413,relay_error:'overflow_compaction_limit',
    overflow_round_durations_ms:[6750,228200],overflow_round_started_ms:null});
  assert.equal(await listTokens.textContent(),'—');
  assert.equal(await listTokens.getAttribute('aria-busy'),null);
  assert.equal(await listTokens.getAttribute('data-hint'),'暂无对应的输入 Token 记录');
  assert.match(await details.textContent(),/未发送 · 压缩超时/);
  assert.equal(await overflow.locator('.protection-status').textContent(),'✓');
  assert.deepEqual(await rounds.locator('.overflow-round-after').allTextContents(),[' → 738.5 KB',' → 超时']);
  assert.deepEqual(await times.allTextContents(),['6.8 秒','228.2 秒']);
  assert.equal(await page.evaluate(()=>requestClockTimer),null);
  assert.equal(await clock.count(),0);
  await checkStatus();
  await checkStaticStatus();
  assert.equal(await duration.count(),0,'A missing duration leaves no dangling separator');
  assert.deepEqual(await details.locator('.request-result-fields dd').allTextContents(),['HTTP 413']);
  assert.equal(await durationBar.locator('span').count(),0);
  await refresh(Object.assign(p,{request_stage:'sending',overflow_compaction_calls:2,relay_wire_bytes:90000,outbound_wire_bytes:90000,
    send_started_ms:10000,overflow_compaction_ms:8000,
    overflow_round_sizes:[953650,738453,90000],overflow_round_durations_ms:[6750,875],overflow_round_started_ms:null}));
  await checkLoading();
  assert.match(await details.textContent(),/发送中/);
  assert.doesNotMatch(await details.textContent(),/已发送/);
  assert.match(await row.getAttribute('class'),/request-sending/);
  const sending=await color();
  await refresh(Object.assign(p,{request_stage:'sent',sent_ms:11000}));
  await checkLoading();
  assert.match(await row.getAttribute('class'),/request-waiting/);
  assert.equal(await listTokens.getAttribute('aria-busy'),'true','Overflow processing can still receive real usage');
  assert.equal(await status.textContent(),'等待响应');
  assert.doesNotMatch((await rounds.allTextContents()).join(''),/✓/);
  assert.deepEqual(await times.allTextContents(),['6.8 秒','875 ms']);
  assert.match(await rounds.last().textContent(),/738.5 KB → 90.0 KB/);
  assert.doesNotMatch(await details.textContent(),/未发送/);
  const waiting=await color();
  assert.equal(await height(),baseline);
  await refresh({...p,state:'streaming',status:200,headers_ms:13000,upstream_usage:{input_tokens:200},
    live_timing:{started_at_ms:Date.now()-22000,stage_started_ms:13000}});
  await checkLoading();
  assert.equal(await listTokens.textContent(),'','A usage event alone must not finish the list before the three totals');
  assert.equal(await listTokens.getAttribute('aria-busy'),'true');
  assert.equal(await height(),baseline);
  const receiving=await color();
  assert.ok(await clock.evaluate(n=>+n.querySelector('.request-duration-whole').textContent>=22),'Count from the request start, not the response headers');
  await page.evaluate(()=>showTab('overview'));
  assert.equal(await page.evaluate(()=>requestClockTimer),null,'Hidden details must not keep the clock running');
  await page.evaluate(()=>showTab('headers'));
  await checkLoading();
  assert.notEqual(await page.evaluate(()=>requestClockTimer),null);
  await clock.hover();
  const pendingHeight=await status.evaluate(n=>n.closest('section').offsetHeight);
  const completed={...p,state:'complete',status:200,native_retry_advised:true,native_retry_delay_ms:30000,
    transport_compression_ms:1000,overflow_compaction_ms:8000,
    send_started_ms:10000,sent_ms:11000,headers_ms:13000,duration_ms:20000,
    usage_override_applied:true,reported_usage:{input_tokens:500000},upstream_usage:{input_tokens:9456,
      input_tokens_details:{cached_tokens:7092},output_tokens:460,output_tokens_details:{reasoning_tokens:125}}};
  delete completed.live_timing;
  // Keep both sidebar metadata and the full detail read in flight. Neither
  // should hold up the terminal state already available from the packet list.
  await page.evaluate(packet=>{
    const read=api;
    api=async(path,...rest)=>{
      if(path==='/api/packets/'+packet.id+'?view=detail')await new Promise(resolve=>{data.releaseDetail=resolve;});
      return read(path,...rest);
    };
    data.restoreReads=()=>{api=read;data.releaseDetail?.();data.release?.();};
    data.rows[data.rows.findIndex(p=>p.id===packet.id)]=packet;
    data.hold=true;delete data.release;data.publish();
  },completed);
  try {
    await page.waitForFunction(()=>!!data.releaseDetail&&!!data.release,null,{timeout:5000});
    const stopped=await page.evaluate(()=>{
      const snapshot=()=>({
        green:!!document.querySelector('#packet-rows .selected.request-complete'),
        elapsed:$('request-duration-value').querySelector('.request-metric-value').textContent,running:!!document.querySelector('.request-metric[aria-busy]'),
        timer:requestClockTimer!==null
      });
      const first=snapshot();
      renderHeaders(state.detail);
      showTab('overview');showTab('headers');
      refreshRequestClocks();
      return [first,snapshot()];
    });
    for(const snapshot of stopped)assert.deepEqual(snapshot,{green:true,elapsed:'20.0 秒',running:false,timer:false});
  } finally {
    await page.evaluate(()=>data.restoreReads());
  }
  await page.waitForFunction(()=>data.wake&&state.detail?.state==='complete'&&!state.listController);
  await page.waitForFunction(()=>!document.querySelector('.request-metric[inert]'));
  assert.equal(await elapsed(),'20.0 秒');
  assert.equal(await clock.count(),0);
  await checkStatus();
  assert.equal(await status.textContent(),'完成');
  await checkStaticStatus();
  assert.doesNotMatch(await details.textContent(),/HTTP 200/);
  assert.ok(await duration.evaluate(b=>b.closest('.fact-row').querySelector('.request-status')!==null));
  assert.equal(await status.evaluate(n=>n.closest('section').offsetHeight)-pendingHeight,
    await details.locator('.request-result-fields').evaluate(n=>n.offsetHeight));
  assert.equal(new Set([preparing,purple,sending,waiting,receiving,await color()]).size,6,
    'Prepare, compress, send, wait, receive and complete must be visually distinct');
  assert.deepEqual(await details.locator('.request-token-value .request-metric').allTextContents(),['9,456','460']);
  await breakdown.waitFor({state:'visible',timeout:2000});
  assert.equal(await breakdown.getAttribute('id'),'request-breakdown-duration','A stationary pointer opens details once the totals have unfolded');
  assert.equal(await duration.evaluate(b=>getComputedStyle(b,'::before').maskImage),'none','Hovering must not restore the placeholder');
  await page.mouse.move(1,1);
  await breakdown.waitFor({state:'hidden'});
  await status.hover();
  await breakdown.waitFor({state:'visible'});
  assert.ok(await duration.evaluate(button=>{
    const [label,reading]=button.children;
    return [getComputedStyle(label),getComputedStyle(reading,'::before'),getComputedStyle(reading)]
      .every(style=>style.color===getComputedStyle(button).color)&&
      button.nextElementSibling.getBoundingClientRect().right<button.getBoundingClientRect().left;
  }),'Hovering the status should highlight the label, dot and time together, with the breakdown beside them');
  await page.mouse.move(1,1);
  await breakdown.waitFor({state:'hidden'});
  const colors=nodes=>nodes.map(n=>getComputedStyle(n).backgroundColor);
  for(const [kind,parts] of [
    ['input',['缓存命中','7,092','75%','未命中','2,364','25%']],
    ['output',['推理','125','27.2%','非推理输出','335','72.8%']]
  ]){
    const bar=details.locator(`.token-subset[data-kind="${kind}"]`);
    const button=details.locator(`[aria-controls="request-breakdown-${kind}"]`);
    await button.hover();
    await breakdown.waitFor({state:'visible'});
    assert.deepEqual(await breakdown.locator('.request-breakdown-part span').allTextContents(),parts);
    assert.deepEqual(await breakdown.locator('i').evaluateAll(colors),await bar.locator('span').evaluateAll(colors));
    const shares=await bar.evaluate(node=>{
      const widths=[...node.children].map(s=>s.getBoundingClientRect().width);
      return widths.map(w=>Math.round(w*100/(widths[0]+widths[1])));
    });
    assert.deepEqual(shares,kind==='input'?[75,25]:[27,73]);
    await breakdown.hover();
    await page.waitForTimeout(200);
    assert.equal(await button.getAttribute('aria-expanded'),'true','The pointer can enter the breakdown');
    await page.mouse.move(1,1);
    await breakdown.waitFor({state:'hidden'});
  }
  assert.equal(await page.evaluate(()=>requestClockTimer),null);
  assert.equal(await details.locator('.request-metric[aria-busy]').count(),0);
  const viewport=page.viewportSize();
  await page.setViewportSize({width:1200,height:720});
  const aligned=await details.locator('.request-metric').evaluateAll(buttons=>buttons.every(button=>{
    const row=button.closest('.fact-row');
    return row.offsetHeight===row.closest('section').querySelector('.fact-row').offsetHeight&&row.scrollWidth<=row.clientWidth&&
      Math.abs(button.getBoundingClientRect().right-row.getBoundingClientRect().right)<1;
  }));
  assert.ok(aligned,'Metric totals align with existing rows at the minimum window width');
  assert.equal(await page.evaluate(()=>packetFollowPaused),false,'Hovering keeps live following active');
  await duration.click();
  await page.mouse.move(1,1);
  await page.waitForTimeout(240);
  assert.equal(await duration.getAttribute('aria-expanded'),'true');
  assert.equal(await page.evaluate(()=>packetFollowPaused),true);
  const timing=await durationBar.evaluate(bar=>{
    const widths=[...bar.children].map(part=>part.getBoundingClientRect().width);
    const width=widths.reduce((sum,w)=>sum+w,0);
    return {segments:widths.map(w=>Math.round(w/width*100)),
      colors:new Set([...bar.children].map(part=>getComputedStyle(part).backgroundColor)).size};
  });
  assert.deepEqual(timing,{segments:[5,5,40,5,10,35],colors:6});
  const hintCursors=await details.locator('.request-duration-bar > span,.protection-status').evaluateAll(
    nodes=>[...new Set(nodes.map(node=>getComputedStyle(node).cursor))]);
  assert.deepEqual(hintCursors,['default'],'Time and protection hints keep the standard arrow');
  assert.deepEqual(await breakdown.locator('.request-breakdown-part span').allTextContents(),
    ['请求准备','1.0 秒','5%','传输压缩','1.0 秒','5%','超限压缩','8.0 秒','40%',
      '连接与发送','1.0 秒','5%','等待响应','2.0 秒','10%','接收响应','7.0 秒','35%']);
  assert.deepEqual(await breakdown.locator('i').evaluateAll(colors),await durationBar.locator('span').evaluateAll(colors));
  await page.evaluate(()=>renderHeaders(state.detail));
  assert.equal(await breakdown.count(),1,'Same-request refresh keeps pinned details');
  await page.keyboard.press('Escape');
  assert.equal(await breakdown.count(),0);
  await page.keyboard.press('Tab');
  assert.equal(await breakdown.getAttribute('id'),'request-breakdown-input','Keyboard focus shows details');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  assert.equal(await breakdown.count(),0);
  await page.mouse.move(1,1);
  await page.setViewportSize(viewport);
  for(const language of ['en','zh'])for(const reused of [true,false]){
    const alignment=await details.evaluate((root,{lang,reused})=>{
      uiI18n.setLanguage(lang,{persist:false});
      const packet=reused?{...state.detail,overflow_compaction_calls:0,overflow_cache_hit:true,
        overflow_round_sizes:null,overflow_original_wire_bytes:953650,overflow_final_wire_bytes:90000}:state.detail;
      root.querySelector('#packet-protection-panel').replaceWith(requestProtectionPanel(packet));
      return [...root.querySelectorAll('.protection-details .fact-row')].map(r=>{
        const left=r.firstElementChild.getBoundingClientRect(),right=r.lastElementChild.getBoundingClientRect();
        const text=document.createRange();
        text.selectNodeContents(r.lastElementChild.firstChild);
        const start=text.getBoundingClientRect().left;
        return [left.x,start,right.right,r.getBoundingClientRect().height,getComputedStyle(r.lastElementChild).fontSize,
          start-left.right===14&&right.width>0&&right.height<=r.getBoundingClientRect().height];
      });
    },{lang:language,reused});
    assert.equal(alignment.length,reused?3:4);
    assert.ok(alignment.every(a=>a.at(-1)&&a.every((n,i)=>n===alignment[0][i])),language+' '+JSON.stringify(alignment));
  }
  const sizePositions=()=>rounds.evaluateAll(rows=>rows.map(r=>{
    const key=r.firstElementChild,value=r.lastElementChild,origin=r.getBoundingClientRect().left;
    const range=document.createRange();
    range.selectNodeContents(value.firstChild);
    const start=range.getBoundingClientRect().left;
    return [start-origin,start-key.getBoundingClientRect().right,
      value.querySelector('.overflow-round-after').getBoundingClientRect().left-origin,
      value.querySelector('.overflow-round-time').getBoundingClientRect().left-origin,r.getBoundingClientRect().height];
  }));
  const [first]=await sizePositions();
  await refresh({...p,request_stage:'compacting',overflow_round:11,overflow_original_wire_bytes:1053650,
    overflow_round_started_ms:Date.now()-4200,overflow_round_durations_ms:[6750,800,3210,108220,3814,5500,1000,3200,6040,10002],
    overflow_round_sizes:[1053650,953650,738453,601523,542150,416701,323000,270000,180000,152000,112358,null]});
  assert.equal(await rounds.count(),11);
  assert.equal(await rounds.last().locator(':scope > span:first-child').textContent(),'第11轮');
  await checkSpinnerCenter();
  const positions=await sizePositions();
  assert.equal(positions[0][0],first[0],'Reaching double digits must not shift the size column');
  assert.equal(positions[0][1],14,'Sizes start next to the round number');
  assert.ok(positions.every(pos=>pos.every((n,i)=>n===positions[0][i])),JSON.stringify(positions));
  const seconds=await times.evaluateAll(cells=>cells.filter(cell=>cell.textContent.endsWith('秒')).map(cell=>{
    const unit=document.createRange();
    unit.selectNodeContents(cell.firstChild);
    unit.setStart(cell.firstChild,cell.textContent.length-1);
    return unit.getBoundingClientRect().left;
  }));
  assert.equal(seconds.length,10);
  assert.ok(Math.max(...seconds)-Math.min(...seconds)<0.5,'The 秒 suffix must align across completed and live rounds');
  await refresh(original);
  assert.equal(await page.evaluate(()=>requestClockTimer),null);
}
async function checkPacketMotion(page) {
  await page.waitForFunction(()=>!state.listController&&!state.polling&&data.wake);
  await page.emulateMedia({reducedMotion:'no-preference'});
  assert.equal(await page.evaluate(()=>typeof globalThis.inspectorMemoryMetrics),'undefined');
  const probe=fs.readFileSync(path.join(__dirname,'../packet_inspector/memory_probe.js'),'utf8');
  const metrics=await page.evaluate(probe);
  assert.equal(metrics.view,'records');
  assert.equal(metrics.tab,await page.evaluate(()=>state.tab));
  assert.equal(metrics.packet_rows,await page.locator('#packet-rows > *').count());
  assert.equal(metrics.detail_reads,await page.evaluate(()=>state.detailRequest));
  assert.ok(metrics.session_rows>1);
  assert.equal(metrics.session_rows,await page.locator('#session-list .session-item').count());
  assert.ok(Object.entries(metrics).every(([key,v])=>['view','tab','hidden'].includes(key)||v===undefined||Number.isInteger(v)),
    'Memory counters must exclude request and session content');
  await page.route('**/api/status?*',route=>route.fulfill({json:{}}));
  await page.evaluate(async()=>{
    await fetch('/api/status?ignore=private-example').then(r=>r.json());
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
  const interval=await page.evaluate(probe);
  assert.equal(interval.status_count,1);
  assert.equal(interval.status_ms,interval.status_max_ms);
  assert.ok(!JSON.stringify(interval).includes('private-example'));
  assert.equal((await page.evaluate(probe)).status_count,0);
  await page.evaluate(async()=>{
    stopPacketWatch();
    const list=$('packet-list'),body=$('packet-rows'),header=list.querySelector('th');
    const slide=()=>packetScroll;
    const top=row=>row.getBoundingClientRect().top;
    const check=(condition,message)=>{if(!condition)throw Error(message);};
    const live=()=>loadPackets({background:true});
    data.add(32,'s24');await live();
    check(slide()&&list.scrollHeight===list.clientHeight&&body.getAnimations().length===1,
      'A short list must still slide when there is no scroll range');
    await slide().finished;
    for(let n=33;n<=68;n++)data.add(n,'s24');
    data.rows[0].state='streaming';
    await loadPackets();
    await selectPacket(state.packets[0].id);
    check(!slide(),'Initial page loads must not slide');
    const first=body.firstElementChild,origin=top(first),headerTop=top(header);
    const head=body.parentElement.tHead;
    const checkOutline=()=>{
      check(body.querySelector('tr.selected')===first&&getComputedStyle(first).outlineStyle==='solid',
        'The outline must move with the selected request while it streams');
      check(getComputedStyle(head,'::after').outlineStyle==='none','The header must not draw a fixed outline');
    };
    first.querySelector('button').focus({preventScroll:true});
    data.add(69,'s24');data.add(70,'s24');await live();
    const batch=slide();
    check(batch&&body.children[2]===first&&Math.abs(top(first)-origin)<1,'A batch must start at the old visual position');
    check(top(body.firstElementChild)<origin&&top(header)===headerTop,'New packets must enter under the fixed header');
    checkOutline();
    check(list.scrollTop>0&&!body.getAnimations().length,'Long lists must scroll without a table-sized animation layer');
    while(top(first)<=origin&&slide())await new Promise(requestAnimationFrame);
    const midway=top(first);
    check(midway>origin&&top(body.firstElementChild)<origin,'Existing rows must move down');
    checkOutline();
    const rect=header.getBoundingClientRect();
    check(header.contains(document.elementFromPoint(rect.left+rect.width/2,rect.bottom-4)),'Sliding rows must not cover header controls');
    data.rows[0].status=429;await live();
    check(slide()===batch,'A status-only update must not restart scrolling');
    data.add(71,'s24');await live();
    check(slide()!==batch&&Math.abs(top(first)-midway)<1,'A second arrival must continue from the current offset');
    checkOutline();
    await slide().finished;
    await Promise.resolve();
    checkOutline();
    check(Math.abs(top(body.firstElementChild)-origin)<1&&list.scrollTop===0,'Newest packet must settle below the header');
    check(document.activeElement===first.querySelector('button'),'Live arrivals must preserve focus');
    list.scrollTop=240;
    const anchor=body.children[10],position=top(anchor);
    data.add(72,'s24');await live();await new Promise(requestAnimationFrame);
    checkOutline();
    check(!slide()&&Math.abs(top(anchor)-position)<1,'Reading history must not scroll to the new packet');
    check(top(header)===headerTop,'The header must stay fixed when reading history');
    data.rows.find(row=>row.id===first.dataset.packetId).state='complete';
    list.scrollTop=0;
    document.documentElement.dataset.clientAnimations='false';
    data.add(73,'s24');await live();
    check(!slide()&&body.firstElementChild.dataset.packetId===data.rows[0].id,'Disabled motion must update instantly');
    delete document.documentElement.dataset.clientAnimations;
    state.sort='decoded_bytes';
    data.add(74,'s24');await live();
    check(!slide(),'A size sort must not trigger a chronological slide');
    state.sort='created';
  });
}
async function checkPacketFollowing(page) {
  await page.evaluate(async()=>{
    const add=()=>data.add(Number(data.rows[0].id)+1,'s24');
    const live=()=>{
      state.status.storage.revision=data.revision;
      return loadPackets({background:true});
    };
    const selected=(id,reason)=>{
      const rows=$('packet-rows').querySelectorAll('tr.selected');
      if(state.selected!==id||state.detail?.id!==id||rows.length!==1||rows[0].dataset.packetId!==id)throw Error(reason);
    };
    const until=async(test,reason)=>{
      const start=performance.now();
      while(!test()){
        if(performance.now()-start>3000)throw Error(reason);
        await new Promise(requestAnimationFrame);
      }
    };
    const followed=async reason=>{
      await until(()=>state.selected===data.rows[0].id,reason);
      selected(data.rows[0].id,reason);
    };
    const pickFirst=async()=>{
      const id=state.packets[0].id;
      await selectPacket(id);
      return id;
    };
    const historical=state.packets[3].id;
    await selectPacket(historical);
    if(document.querySelector('.request-metric[inert]'))throw Error('Reading history should show totals immediately');
    add();await live();
    selected(historical,'Reading a historical request must stop following');
    const source=data.rows[0];
    Object.assign(source,{state:'streaming',headers_ms:35,upstream_usage:{}});
    await live();await pickFirst();
    add();add();await live();
    await packetScroll?.finished;
    selected(source.id,'New arrivals must wait for the streaming request');
    const timer=$('request-duration-value'),started=timer.dataset.startedMs;
    const running=timer.querySelector('.request-duration-whole'),reading=running.closest('.request-metric-value');
    const unit=reading.lastElementChild,unitLeft=unit.getBoundingClientRect().left;
    const separator=()=>{
      const dot=getComputedStyle(reading,'::before');
      return reading.getBoundingClientRect().left+parseFloat(dot.left)+parseFloat(dot.width)/2;
    };
    function checkClockAlignment(offset=0){
      const dot=separator(),before=dot-reading.previousElementSibling.getBoundingClientRect().right;
      const after=running.getBoundingClientRect().left-dot;
      if(Math.abs(before-6-offset)>.5||Math.abs(after-6)>.5)
        throw Error('Unexpected separator spacing: '+before+' / '+after);
      if(Math.abs(unit.getBoundingClientRect().left-unitLeft)>.5||
          Math.abs(unit.getBoundingClientRect().right-timer.getBoundingClientRect().right)>.5)
        throw Error('Keep the unit anchored to the right edge');
    }
    const phaseStyle=label=>{
      const style=getComputedStyle(label);
      return [style.transitionProperty,style.transitionDuration,style.transitionTimingFunction].join(' ');
    };
    const before=phaseStyle(timer.querySelector('.request-status'));
    for(const sec of [0,9,10,19,98,99,100,999,1000,9999]){
      timer.dataset.startedMs=String(Date.now()-sec*1000);
      refreshRequestClocks();
      if(running.textContent!==nf.format(sec))throw Error('Expected the live clock to show '+sec);
      checkClockAlignment();
      if(Math.abs(running.getBoundingClientRect().right-unitLeft)>.5)
        throw Error('Do not reserve decimal space while the clock is running');
      const slide=running.getAnimations()[0];
      if(![9,99,999,9999].includes(sec)){
        if(slide)throw Error('Ordinary ticks must not animate');
        continue;
      }
      const {duration,delay}=slide.effect.getTiming();
      if(duration!==240||Math.abs(delay+duration/2-1000)>50)throw Error('Center the slide on the rollover');
      slide.pause();
      const dots=[];
      for(const p of [0,.25,.49,.5,.75,.99]){
        slide.currentTime=delay+p*duration;
        if(p===.5)refreshDurationSeconds(timer,(sec+1)*1000,1000);
        if(running.textContent!==nf.format(sec+(p>=.5?1:0))||running.getAnimations()[0]!==slide)
          throw Error('Change the digits once without restarting the slide');
        checkClockAlignment();
        const text=document.createRange();text.selectNodeContents(running);
        if(Math.abs(text.getBoundingClientRect().right-unitLeft)>.5)throw Error('Keep the entire number right-aligned');
        dots.push(separator());
      }
      slide.cancel();
      if(dots.some((x,i)=>i&&x>=dots[i-1])||dots[2]-dots[3]>.5||Math.abs(dots.at(-1)-separator())>.1)
        throw Error('The dot must move continuously through '+sec+': '+dots);
    }
    document.documentElement.dataset.clientAnimations='false';
    timer.dataset.startedMs=String(Date.now()-99000);refreshRequestClocks();
    if(running.getAnimations().length)throw Error('Respect disabled motion on rollover');
    delete document.documentElement.dataset.clientAnimations;
    timer.dataset.startedMs=started;
    refreshRequestClocks();
    const whole=running.firstChild,seconds=Number(whole.nodeValue);
    const clockOrigin=running.getBoundingClientRect(),dotLeft=separator();
    Object.assign(source,{state:'complete',duration_ms:seconds*1000+500,upstream_usage:{
      input_tokens:6500,input_tokens_details:{cached_tokens:3000},
      output_tokens:200,output_tokens_details:{reasoning_tokens:120}}});
    await live();
    const metrics=Array.from($('headers-content').querySelectorAll('.request-metric'));
    const values=metrics.map(b=>b.lastElementChild.textContent);
    if(values.join('|')!==seconds+(seconds?'.5':'.50')+' 秒|6,500|200')throw Error('Show the three final totals before switching: '+values);
    const header=$('headers-content'),status=header.querySelector('.request-status');
    if(before!==phaseStyle(status)||!before.startsWith('color ')||getComputedStyle(status).transitionDuration==='0s')
      throw Error('Use the same color transition when the final status replaces a live phase');
    const fields=header.querySelector('.request-result-fields');
    const expansion=fields.getAnimations().find(a=>a.effect.getKeyframes().some(frame=>frame.gridTemplateRows));
    if(!expansion||expansion.effect.getTiming().delay!==0||status.textContent!=='完成')
      throw Error('Expand the details in the same frame as the final status');
    const fraction=metrics[0].querySelector('.request-duration-fraction');
    const digits=fraction.getAnimations()[0];
    if(!digits||digits.effect.getTiming().duration!==expansion.effect.getTiming().duration)
      throw Error('Open the decimal places in sync with the details');
    const gap=status.getAnimations().find(a=>a.effect.getKeyframes().some(frame=>frame.marginRight));
    if(!gap||gap.effect.getTiming().duration!==240)throw Error('Let the shorter label share the decimal expansion');
    const widths=[],shift=parseFloat(gap.effect.getKeyframes()[0].marginRight);
    const finalWidth=parseFloat(digits.effect.getKeyframes().at(-1).width);
    if(!(shift>0&&Math.abs(shift-finalWidth*.6)<.1))throw Error('Absorb part of the decimal width in the temporary gap');
    const settledText=[status,running,...metrics.map(b=>b.lastElementChild),...fields.querySelectorAll('dt')];
    const heights=[0,.15,.5,.95].map(progress=>{
      for(const a of [expansion,digits,gap]){a.pause();a.currentTime=a.effect.getTiming().duration*progress;}
      const current=fraction.previousElementSibling,rect=current.getBoundingClientRect();
      checkClockAlignment(shift*(1-gap.effect.getComputedTiming().progress));
      const opened=fraction.getBoundingClientRect().width;
      widths.push(opened);
      if(Math.abs(separator()-dotLeft+opened)>.5)throw Error('Move the separator with the visible decimal width');
      if(current.firstChild!==whole||Math.abs(rect.left-clockOrigin.left+opened)>.5||Math.abs(rect.top-clockOrigin.top)>.5)
        throw Error('Keep the original seconds and move them left by the visible decimal width');
      if(settledText.some(node=>{
        const style=getComputedStyle(node);
        return style.opacity!=='1'||style.maskImage!=='none'||style.transform!=='none'||
          node.getAnimations().some(a=>a!==gap&&(node!==status||a.transitionProperty!=='color'));
      }))throw Error('Show the status and field text without a separate fade, wipe or slide');
      return fields.offsetHeight;
    });
    if(heights[0]!==0||heights[1]<=0||heights[1]>=heights[2])throw Error('Expected a smooth two-row expansion: '+heights);
    if(widths[0]!==0||widths[0]>=widths[1]||widths[1]>=widths[2])
      throw Error('Expand the decimal smoothly without a leading gap: '+widths);
    const ends=metrics.map(b=>b.lastElementChild.getBoundingClientRect().right);
    if(Math.max(...ends)-Math.min(...ends)>.5)throw Error('Align the right edges of all three totals');

    // The list count and the expanding details share a finish time.
    const token=$('packet-rows').querySelector('tr.selected .packet-token-value');
    const reveals=token.getAnimations(),range=document.createRange();
    range.selectNodeContents(token);
    if(Math.abs(token.getBoundingClientRect().width-range.getBoundingClientRect().width)>1)
      throw Error('The list reveal must use the text width even for short totals');
    const fade=token.parentElement.querySelector('.packet-token-dots').getAnimations()
      .find(a=>a.transitionProperty==='opacity');
    const wipe=reveals.find(a=>a.transitionProperty?.includes('mask-position'));
    if(!wipe||wipe.effect.getTiming().delay!==0)throw Error('Unfold the list count as soon as its dots disappear');
    const {duration}=wipe.effect.getTiming();
    if(duration!==240||duration!==expansion.effect.getTiming().duration)
      throw Error('Finish the list transition and the details together in 240 ms');
    if(!fade||fade.effect.getTiming().delay!==0||fade.effect.getTiming().duration>=duration)
      throw Error('List dots must fade immediately and clear before the number finishes opening');
    const style=getComputedStyle(token);
    if(!style.maskImage.includes('to left'))throw Error('Anchor the list reveal to the right edge');
    const frames=[.35,.65].map(fraction=>{
      for(const animation of reveals){animation.pause();animation.currentTime=duration*fraction;}
      return {offset:parseFloat(style.maskPosition),opacity:+style.opacity};
    });
    if(frames[0].opacity<=0||frames[0].opacity>=1||frames[0].offset<=50||frames[1].offset>=50)
      throw Error('The list token count should still appear from left to right');

    renderHeaders(state.detail);
    if(!fields.getAnimations().includes(expansion)||metrics.some(b=>!b.isConnected||!b.inert))
      throw Error('Refreshing must keep the original expansion and interaction lock');
    await until(()=>!token.parentElement.getAnimations({subtree:true}).some(a=>a.animationName==='metric-shimmer'),
      'Finished totals must not keep a shimmer running');
    for(const animation of [expansion,digits,gap,...reveals]){animation.currentTime=0;animation.play();}
    await Promise.all([expansion.ready,wipe.ready,digits.ready,gap.ready]);
    if([wipe,digits,gap].some(a=>Math.abs(expansion.startTime-a.startTime)>.1))
      throw Error('The list, fractional digits and details must use the same frame');
    // If the compositor delays one column, the other must not start the hold early.
    wipe.pause();
    await expansion.finished;
    if(metrics.some(b=>!b.inert)||packetResult.ready)throw Error('The input count is still moving');
    wipe.play();
    await wipe.finished;
    const settled=performance.now();
    await until(()=>metrics.every(b=>!b.inert),'Details must unlock after expanding');
    checkClockAlignment();
    if(getComputedStyle(token).maskImage!=='none')throw Error('Finished list numbers should not keep a mask');
    if(metrics.some(b=>getComputedStyle(b,'::before').maskImage!=='none'))
      throw Error('The placeholder must disappear without a background flash when the totals unlock');
    selected(source.id,'The completed request must stay visible through the final totals');
    add();data.rows[0].duration_ms=80;await live();
    selected(source.id,'Another arrival during the hold must not skip the completed result');
    await followed('A burst should go directly to the newest request without another poll');
    if(performance.now()-settled<285)throw Error('Keep the final totals visible for 300 ms');
    if(document.querySelectorAll('.request-metric[inert] .request-metric-value').length!==3)
      throw Error('Automatic follow must also unfold results that are already complete');
    await until(()=>!document.querySelector('.request-metric[inert]'),'Fast requests must unlock after unfolding');
    document.documentElement.dataset.clientAnimations='false';
    const failed=data.rows[0];
    Object.assign(failed,{state:'captured',status:null,upstream_usage:{}});
    await live();
    Object.assign(failed,{state:'relay_error',duration_ms:80});
    add();await live();
    selected(failed.id,'A terminal error must also be visible before the next selection');
    if(document.querySelector('.request-metric[inert],.request-metric[aria-busy]'))throw Error('Reduced motion must reveal failures immediately');
    await followed('A failed request with no usage must finish the hold with motion disabled');
    delete document.documentElement.dataset.clientAnimations;
    for(const [sort,direction,kind] of [['created','desc','generation'],['decoded_bytes','desc',''],
      ['compressed_bytes','desc',''],['input_tokens','desc',''],['created','asc','']]){
      state.sort=sort;state.direction=direction;state.filters.kind=kind;
      await loadPackets();
      const previous=state.packets.find(p=>p.id===data.rows[0].id);
      await selectPacket(previous.id);
      add();await live();
      if(state.packets.at(direction==='desc'?0:-1).id!==data.rows[0].id)throw Error('Expected arrival under '+sort);
      selected(previous.id,'Do not follow under '+[sort,direction,kind].join(' '));
    }
    state.direction='desc';await loadPackets();
    await pickFirst();
    add();await live();
    await followed('Returning to default order and selecting the newest request resumes following');
    const old=state.packets[2].id,read=api;
    let release;
    api=async(path,...args)=>{
      if(path==='/api/packets/'+old+'?view=detail')await new Promise(resolve=>release=resolve);
      return read(path,...args);
    };
    try{
      const click=selectPacket(old);
      add();await live();
      release();await click;
      selected(old,'A newer packet cannot override a pending manual selection');
    }finally{api=read;}
    const beforeDelay=await pickFirst();
    add();
    const latest=data.rows[0].id,body=$('packet-rows');
    let resume;
    api=async(path,...args)=>{
      if(path==='/api/packets/'+latest+'?view=detail')await new Promise(resolve=>resume=resolve);
      return read(path,...args);
    };
    try{
      const update=live();
      await until(()=>resume,'Expected an automatic detail read');
      await packetScroll?.finished;
      selected(beforeDelay,'Keep the actual selected row outlined until delayed details arrive');
      if(body.firstElementChild.matches('.selected'))throw Error('The first row must not be selected ahead of its details');
      resume();await update;
      await followed('Delayed selection must land on the newest request');
    }finally{api=read;}

    const list=$('packet-list'),panel=$('tab-headers');
    const checkReading=async(id,top)=>{
      selected(id,'Interacting with request details must keep the current selection');
      if(body.firstElementChild.dataset.packetId!==data.rows[0].id)throw Error('Paused following must still fetch arrivals');
      if(!packetScroll)throw Error('Reading details must still slide in new rows');
      await packetScroll.finished;
      if(list.scrollTop!==0||body.querySelector('tr.selected').getBoundingClientRect().top<=top+1)
        throw Error('While reading details, the selected row must move down and expose the newest request');
      selected(id,'Scrolling the middle pane must not change the open details');
    };
    const origin=body.firstElementChild.getBoundingClientRect().top;
    $('request-tab-overview').click();
    data.rows[0].status=429;
    add();add();await live();
    await checkReading(latest,origin);
    if(state.detail.status!==429||state.tab!=='overview')throw Error('Keep the open tab and refresh the selected request');
    const moved=body.querySelector('tr.selected').getBoundingClientRect().top;
    add();await live();
    await checkReading(latest,moved);
    $('request-tab-headers').click();
    const duringHold=await pickFirst();
    add();await live();
    panel.dispatchEvent(new PointerEvent('pointerdown'));
    await checkReading(duringHold,origin);
    await until(()=>packetResult?.ready,'The result hold should end even when reading');
    selected(duringHold,'Right-pane interaction during the hold must cancel the queued switch');
    for(const event of [new WheelEvent('wheel',{deltaY:80}),new KeyboardEvent('keydown',{key:'PageDown'}),new InputEvent('input')]){
      list.scrollTop=0;
      const first=await pickFirst();
      panel.dispatchEvent(event);
      add();await live();
      await checkReading(first,origin);
    }
    list.scrollTop=0;
    const current=await pickFirst();
    await until(()=>packetResult?.ready,'Wait until the selected result has been shown');
    data.rows[0].status=503;
    add();
    api=async(path,...args)=>{
      if(path==='/api/packets/'+data.rows[0].id+'?view=detail'){
        await Promise.resolve();
        panel.dispatchEvent(new PointerEvent('pointerdown'));
      }
      return read(path,...args);
    };
    try{await live();}finally{api=read;}
    await checkReading(current,origin);
    if(state.detail.status!==503)throw Error('An interrupted automatic selection must not lose a status change');
    list.scrollTop=0;
    await pickFirst();
    panel.dispatchEvent(new WheelEvent('wheel'));
    await pickFirst();
    panel.dispatchEvent(new PointerEvent('pointerover'));
    panel.dispatchEvent(new Event('scroll'));
    add();await live();
    await followed('Reselecting the latest row resumes following, unaffected by hover or rendered content scrolling');
    panel.dispatchEvent(new WheelEvent('wheel'));
    await selectSession('thread:s1');
    await selectSession('thread:s24');
    add();await live();
    await followed('Reading a request must not disable following across sessions');
  });
}
async function checkSessionMotion(page) {
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.evaluate(async()=>{
    stopPacketWatch();
    const check=(condition,message)=>{if(!condition)throw Error(message);};
    const list=$('session-list'),search=$('session-search');
    const row=id=>list.querySelector(`.session-row[data-session="thread:${id}"]`);
    const draw=(...ids)=>{
      state.sessions=ids;
      sessionSummaries=ids.map((thread_id,i)=>({thread_id,title:'Session '+thread_id,updated_at:100-i,packet_count:1,
        ...(thread_id==='child'?{session_kind:'subagent',parent_thread_id:'parent'}:{})}));
      renderSessions();
    };
    const top=node=>node.getBoundingClientRect().top;
    const settle=()=>Promise.all([...list.querySelectorAll('.session-row')].flatMap(node=>node.getAnimations().map(a=>a.finished)));
    document.documentElement.dataset.clientAnimations='false';
    state.filters.thread='thread:parent';
    list.scrollTop=0;draw('parent','child','last');
    check(!row('parent').getAnimations().length&&!document.querySelector('.session-exits'),'Disabled motion must update instantly');
    delete document.documentElement.dataset.clientAnimations;
    const parent=row('parent'),child=row('child'),initial=top(parent),button=parent.querySelector('.session-item');
    button.focus({preventScroll:true});
    draw('new','parent','child','last');
    check(row('new').getAnimations().length&&Number(getComputedStyle(row('new')).opacity)<1,'A new session must fade in');
    check(parent.getAnimations().length&&Math.abs(top(parent)-initial)<1,'Existing rows must start from their previous positions');
    const move=parent.getAnimations()[0];
    sessionSummaries[0].updated_at++;renderSessions();
    check(parent.getAnimations()[0]===move,'Timestamp refresh must not replay the animation');
    await settle();
    check(top(parent)>initial+20,'The new row must open space');
    const selection=window.getSelection();
    selection.selectAllChildren(child.querySelector('.session-title'));
    const initialChild=top(child);
    draw('child','new','parent','last');
    check(row('child')===child&&Math.abs(top(child)-initialChild)<1,'Reorder must reuse the row without jumping');
    check(selection.toString()==='Session child','Moving a row must preserve selected text');
    selection.removeAllRanges();
    const slide=child.getAnimations()[0];
    slide.currentTime=slide.effect.getTiming().duration/3;
    const midway=top(child);
    check(midway<initialChild&&midway>initial,'Reordering must interpolate the row position');
    draw('parent','child','new','last');
    check(Math.abs(top(child)-midway)<1&&document.activeElement===button,'Interrupted reorder must preserve visual position and focus');
    await new Promise(requestAnimationFrame);
    const dot=list.querySelector('circle.session-connection-node').getBoundingClientRect();
    const label=child.querySelector('.session-heading').getBoundingClientRect();
    check(Math.abs(dot.top+dot.height/2-label.top-label.height/2)<1,'Connection endpoint must follow its row');
    await settle();
    const oldTop=top(child);
    search.value='parent';search.dispatchEvent(new Event('input'));
    const exits=document.querySelector('.session-exits');
    check(!row('child')&&exits?.inert&&exits.contains(child)&&exits.getAnimations().length,'Filtered rows must exit outside the active list');
    check(Math.abs(top(child)-oldTop)<1&&getComputedStyle(exits).pointerEvents==='none','Exits must start in place without intercepting input');
    await exits.getAnimations()[0].finished;
    await new Promise(requestAnimationFrame);
    check(!exits.isConnected,'Completed exits must be removed');
    search.value='';search.dispatchEvent(new Event('input'));
    check(row('child').getAnimations().length,'Clearing a filter must animate returning sessions');
    await settle();
    const removed=row('child');
    draw('parent','new','last');
    check(!row('child')&&document.querySelector('.session-exits')?.contains(removed),'Deleted sessions must fade separately');
    draw('child','parent','new','last');
    check(!document.querySelector('.session-exits')&&row('child').isConnected,'Fast reinsert must clear stale exits');
    await settle();
    const now=Date.now()/1000;
    const active=id=>({thread_id:id,title:'Session '+id,updated_at:now,packet_count:1,latest_packet:{created:now}});
    sessionSummaries=[active('parent'),active('child')];
    state.sessions=['parent','child'];
    renderSessions();
    await settle();
    const pinned=row('parent'),second=row('child');
    sessionSummaries.reverse();
    sessionSummaries[0].updated_at++;
    renderSessions();
    check(list.querySelector('.session-row')===pinned&&row('child')===second&&
      !pinned.getAnimations().length&&!second.getAnimations().length,'Active sessions must not move with each new request');
    search.value='child';renderSessions();
    const single=getComputedStyle(row('child'),'::before');
    const gap=parseFloat(getComputedStyle(row('child').parentElement).rowGap);
    check(single.content!=='none'&&parseFloat(single.top)===-gap/2&&parseFloat(single.bottom)===-gap/2,
      'A single filtered row keeps the same half-gap on both sides');
    search.value='';renderSessions();
    check(list.querySelector('.session-row')===row('parent'),'Searching must not reset active session order');
    sessionSummaries[0].latest_packet.created=100;
    renderSessions();
    const backdrop=getComputedStyle(row('parent'),'::before');
    check(backdrop.content!=='none'&&getComputedStyle(row('child'),'::before').content==='none'&&
      row('parent').offsetHeight-parseFloat(backdrop.bottom)<row('child').offsetTop,
      'The last active backdrop stops before the first idle row');
    await settle();
  });
  await page.emulateMedia({reducedMotion:'reduce'});
  for(const theme of ['dark','light']){
    const [idle,active]=await page.evaluate(theme=>{
      document.querySelector('meta[name="color-scheme"]').content=theme;
      return [100,Date.now()/1000].map(created=>{
        for(const row of sessionSummaries)row.latest_packet.created=created;
        renderSessions();
        const list=$('session-list').querySelector('.session-items'),[first,second]=list.querySelectorAll('.session-row');
        const upper=getComputedStyle(first,'::before'),lower=getComputedStyle(second,'::before');
        const item=list.querySelector('.session-item:not(.selected)'),style=getComputedStyle(item);
        const selected=getComputedStyle(list.querySelector('.session-item.selected'));
        const gap=second.offsetTop-first.offsetTop-first.offsetHeight;
        return {background:style.backgroundColor,wash:style.backgroundImage,edge:style.borderColor,
          time:getComputedStyle(item.querySelector('.session-updated')).color,
          selected:[selected.background,selected.border,selected.boxShadow],
          backdrop:upper.content,tint:upper.backgroundImage,panels:[upper.backgroundColor,lower.backgroundColor],
          seam:gap+parseFloat(upper.bottom)+parseFloat(lower.top),
          corners:[upper.borderBottomLeftRadius,lower.borderTopLeftRadius],
          frame:[style.borderWidth,style.borderRadius,style.boxShadow,item.offsetWidth,item.offsetHeight,gap]};
      });
    },theme);
    assert.equal(idle.backdrop,'none');
    assert.notEqual(active.tint,'none');
    assert.equal(active.seam,0,theme+' neighboring backdrops meet across the card gap');
    assert.deepEqual(active.corners,['0px','0px']);
    assert.equal(active.panels[0],active.panels[1]);
    assert.equal(active.background,idle.background,theme+' preserve the original card surface');
    assert.notEqual(active.background,active.panels[0]);
    assert.notEqual(active.background,'rgba(0, 0, 0, 0)');
    assert.equal(active.wash,active.tint,theme+' the same light tint covers panel and card');
    assert.notEqual(active.edge,idle.edge,theme+' the existing border remains visible');
    assert.equal(active.time,idle.time,theme+' timestamp keeps its normal color');
    assert.deepEqual(active.selected,idle.selected,theme+' keep the selected card intact');
    assert.deepEqual(active.frame,idle.frame,theme+' activity must not change card geometry or spacing');
  }
  assert.deepEqual(await page.evaluate(()=>{
    $('session-search').value='parent';renderSessions();
    return [$('session-list').querySelectorAll('.session-row').length,!!document.querySelector('.session-exits'),
      $('session-list').querySelector('.session-row').getAnimations().length];
  }),[1,false,0],'Reduced motion must skip exits and moves');
}
async function checkSessionContextCache(browser){
  const {page,errors}=await openPage(browser);
  await page.evaluate(async()=>{
    const check=(ok,label)=>{if(!ok)throw Error(label);};
    const read=api,maximum=()=>document.querySelector('#session-list .session-token').dataset.maximum;
    const limits={model:'small',context_tokens:null,default_context_tokens:258400,
      model_defaults:[{model:'small',context_tokens:258400},{model:'large',context_tokens:500000}]};
    let revision='v1',model='small',payloads=0,reads=0,release;
    sessionContext=null;sessionContextRevision='';
    api=async(path,...args)=>{
      if(path==='/api/context-settings'){reads++;throw Error('Extra context lookup');}
      const result=await read(path,...args);
      if(!path.startsWith('/api/session-summaries'))return result;
      const query=new URL(path,location.href).searchParams;
      check(query.get('view')==='sidebar','Request the cached windows with the session list');
      for(const row of result.sessions)row.token_window.model=model;
      result.context_revision=revision;
      if(query.get('context_revision')!==revision){
        payloads++;result.context=structuredClone(limits);
      }
      if(revision==='slow')await new Promise(resolve=>{release=resolve;});
      return result;
    };
    const refresh=()=>refreshSessionSummaries(true);
    await refresh();
    check(maximum()==='258,400','Use the initial window snapshot');
    model='large';await refresh();
    check(maximum()==='500,000','Switch to a known model from the same snapshot');
    model='unknown';await refresh();await refresh();
    check(maximum()==='—'&&reads===0&&payloads===1,'Unknown models must not start periodic lookups');
    revision='v2';limits.context_tokens=200000;await refresh();
    check(maximum()==='200,000','A manual limit applies to every model');
    revision='slow';
    const pending=refresh();
    await new Promise(resolve=>setTimeout(resolve,0));
    setSessionContext({...limits,context_tokens:210000});
    release();await pending;
    check(maximum()==='210,000','An old session snapshot must not overwrite saved settings');
    model='large';revision='v3';limits.context_tokens=null;await refresh();await refresh();
    check(maximum()==='500,000'&&reads===0&&payloads===4,'Clearing the override restores model defaults');
  });
  await page.reload();
  assert.deepEqual(await page.evaluate(()=>[sessionContextRevision,sessionTokenLimit(sessionContext,'large')]),
    ['v3',500000],'A page reload should reuse the last window snapshot before any request');
  assert.deepEqual(errors,[]);
  await page.close();
}
async function checkIncrementalRecords(page) {
  const result=await page.evaluate(async()=>{
    const packets=state.packets,titles=data.titles,detail=state.detail,create=el;
    const built={sessions:0,packets:0,panels:0};
    try {
      // Count templates as well as live nodes. Reconciliation used to retain the
      // live DOM while creating an entire throwaway tree for a one-row change.
      state.packets=structuredClone(data.rows);
      renderList();
      const root=$('packet-rows'),first=root.firstElementChild,second=root.children[1];
      const tokens=second.querySelector('.packet-tokens');
      el=(tag,cls,...rest)=>{
        if(cls?.startsWith('session-row'))built.sessions++;
        if(tag==='tr')built.packets++;
        if(cls==='detail-section')built.panels++;
        return create(tag,cls,...rest);
      };
      data.titles={...titles,s2:'New title'};
      await refreshSessionSummaries(true);
      state.packets[0].usage_override_request_bytes=42000;
      renderList();
      [state.packets[0],state.packets[1]]=[state.packets[1],state.packets[0]];
      renderList();
      const reordered=root.children[1]===first&&root.firstElementChild===second;
      const sameCell=listTokenCells.get(state.packets[0].id)===tokens;
      const changed=first.querySelector('.packet-compressed').textContent;
      const title=document.querySelector('.session-row[data-session="thread:s2"] .session-title').textContent;
      state.packets.shift();renderList();
      const removed=!listTokenCells.has(second.dataset.packetId)&&!second.isConnected;
      el=create;
      state.detail={...detail,image_isolation_worker:true};
      renderHeaders(state.detail);
      data.titles[detail.thread_id]='Independent image task';
      await refreshSessionSummaries(true);
      const newName=$('headers-content').textContent.includes('Independent image task');
      return {built,reordered,sameCell,changed,title,removed,newName};
    } finally {
      el=create;state.packets=packets;data.titles=titles;state.detail=detail;
      await refreshSessionSummaries(true);
      renderHeaders(detail);
    }
  });
  assert.deepEqual(result.built,{sessions:1,packets:1,panels:0});
  assert.ok(result.reordered&&result.sameCell&&result.removed);
  assert.ok(result.newName,'A late name for the selected independent session must refresh its details');
  assert.match(result.changed,/42\.0 KB/);
  assert.equal(result.title,'New title');
}
async function checkSessionContextRecovery(page){
  await page.evaluate(async()=>{
    const check=(ok,label)=>{if(!ok)throw Error(label);};
    const read=api,clock=Date.now;
    let now=clock(),reads=0,release;
    Date.now=()=>now;
    const limits={model:'test',default_context_tokens:258400};
    const rings=()=>[...document.querySelectorAll('#session-list .session-token')];
    const matching=value=>rings().length>1&&rings().every(ring=>ring.dataset.maximum===value);
    api=async (path,...rest)=>{
      if(path!=='/api/context-settings')return read(path,...rest);
      reads++;
      if(reads===1)throw new DOMException('Startup timeout','TimeoutError');
      if(reads===2)return {model:'test',model_defaults:[]};
      return new Promise(resolve=>{release=resolve;});
    };
    sessionContext=null;sessionContextRetryAt=0;
    try{
      await refreshSessionSummaries(true);
      await refreshSessionSummaries(true);
      check(reads===1&&matching('—'),'A failed settings read must not block the list or retry per packet');
      now+=6000;
      await refreshSessionSummaries();
      check(reads===2&&matching('—'),'An empty catalog must not supply a guessed window');
      now+=86400000;
      await refreshSessionSummaries();
      await refreshSessionSummaries(true);
      check(reads===3&&release,'Resume one shared lookup after an idle day without a packet write');
      release(limits);
      await new Promise(resolve=>setTimeout(resolve,0));
      check(matching('258,400')&&rings().every(ring=>Number(ring.style.getPropertyValue('--session-fill'))>0),
        'All rings recover when the window becomes available');
      now+=65000;
      await refreshSessionSummaries();
      check(reads===3,'Resolved limits must not be polled');
      sessionContext=null;
      const pending=loadSessionContext();
      setSessionContext({...limits,context_tokens:200000});
      release(limits);await pending;
      check(matching('200,000'),'A delayed read must not undo a newer setting');
    }finally{
      api=read;Date.now=clock;sessionMetadataAt=clock();sessionContextRetryAt=0;
    }
  });
}
async function checkSessionMeters(page){
  await page.setViewportSize({width:1200,height:720});
  await page.evaluate(async()=>{
    const check=(ok,message)=>{if(!ok)throw Error(message);};
    const config={model:'main',default_context_tokens:250000,compact_tokens:90000,
      model_defaults:[{model:'large',context_tokens:500000}]};
    $('session-search').value='';sessionContext=null;sessionContextRetryAt=0;
    api=async path=>{check(path==='/api/context-settings','Unexpected session lookup');return config;};
    const list=$('session-list'),row=id=>list.querySelector('[data-session="thread:'+id+'"]');
    const meter=(id,key)=>row(id).querySelector('.session-'+key);
    const hint=id=>meter(id,'meters').dataset.hint;
    const fill=(id,key)=>{
      const value=meter(id,key).style.getPropertyValue('--session-fill');
      return value===''?null:Number(value);
    };
    const session=(id,model,input_tokens,wire_bytes)=>({thread_id:id,title:'Session '+id,packet_count:1,updated_at:100,
      origin:{address:'10.170.22.176'},latest_packet:{id,created:100,wire_bytes},
      token_window:{state:'available',input_tokens,model}});
    sessionSummaries=[session('regular',undefined,125000,80000),session('other-model','large',125000,120000),
      session('missing','unknown',null,null),session('zero','main',0,0)];
    sessionSummaries[1].origin.address='192.168.125.233';
    state.sessions=sessionSummaries.map(r=>r.thread_id);
    Object.assign(state.status,{packet_size_protection_enabled:false,budget_bytes:100000});
    await loadSessionContext();
    check(fill('regular','token')===50&&fill('other-model','token')===25,'Use each model window, not the compact threshold');
    check(!list.querySelector('.session-size'),'No size meter while protection is disabled');
    const checkAddress=()=>{
      for(const id of ['regular','other-model']){
        const card=meter(id,'item').getBoundingClientRect(),ip=meter(id,'origin').getBoundingClientRect();
        const left=(meter(id,'size')||meter(id,'token')).getBoundingClientRect(),time=meter(id,'updated').getBoundingClientRect();
        check(Math.abs((ip.left+ip.right-card.left-card.right)/2)<.5,'Center the IP on the session card');
        check(left.right+2<ip.left&&ip.right+2<time.left,'Keep the IP clear of usage and time');
      }
    };
    checkAddress();
    const singleHeight=row('regular').offsetHeight;
    const ringRect=()=>meter('regular','token').getBoundingClientRect();
    const singleRing=ringRect(),arc=meter('regular','token').querySelector('circle+circle');
    const arcStyle=getComputedStyle(arc);
    const onArc=fraction=>{
      const angle=fraction*2*Math.PI;
      return arc.isPointInStroke(new DOMPoint(6+5*Math.cos(angle),6+5*Math.sin(angle)));
    };
    check(singleRing.width===10&&singleRing.height===10&&arcStyle.strokeWidth==='2px'&&arcStyle.strokeLinecap==='round',
      'Use a compact vector ring with rounded stroke ends');
    const timestamp=meter('regular','updated').getBoundingClientRect();
    check(singleRing.top>timestamp.top&&singleRing.bottom<timestamp.bottom,'Fit the ring within the timestamp line');
    check(onArc(.49)&&!onArc(.51),'Rounded caps must not extend a half-full ring beyond the midpoint');
    sessionSummaries[0].token_window.input_tokens=250000;renderSessions();
    check([4.1,5,5.9].every(radius=>arc.isPointInStroke(new DOMPoint(6+radius,6))),'A full ring must close across its entire stroke');
    sessionSummaries[0].token_window.input_tokens=125000;renderSessions();
    for(const id of ['zero','missing']){
      check(getComputedStyle(meter(id,'token').querySelector('circle+circle')).opacity==='0','No residual dot on an empty ring');
    }
    check(!hint('other-model').includes('≈')&&!hint('regular').includes('\n'),'Show only real token details on hover');
    state.status.packet_size_protection_enabled=true;renderSessions();
    checkAddress();
    list.style.maxHeight='100px';
    check(list.scrollHeight>list.clientHeight,'Exercise the scrollable session list');
    checkAddress();
    list.style.removeProperty('max-height');
    check(row('regular').offsetHeight===singleHeight,'The size bar must fit on the same line as the ring');
    check(!meter('regular','meters').textContent&&hint('regular').split('\n').length===2,'Show both values only on hover');
    check(fill('regular','size')===80&&fill('other-model','size')===100,'Use the configured byte limit and clamp the fill');
    const bar=meter('regular','size'),rect=bar.getBoundingClientRect(),ring=ringRect();
    check(ring.width===singleRing.width&&ring.x===singleRing.x&&ring.right<rect.left,'Keep ring on the left');
    check(rect.width===42,'Keep the packet size bar at 42px');
    check(rect.height===4&&Math.abs(ring.y+ring.height/2-rect.y-rect.height/2)<1,'Center size bar with token ring');
    check(Math.abs(bar.querySelector('.session-size-fill').getBoundingClientRect().width-rect.width*.8)<1,'Size bar follows budget');
    // Preparation and compression can span multiple refreshes before a measurement arrives.
    sessionSummaries[0].latest_packet={id:'next',created:Date.now()/1000};
    for(const [wireBytes,shown,ratio] of [[null,'80',.8],[undefined,'80',.8],[72917,'72.9',.72917],
      [null,'72.9',.72917],[84040,'84',.8404],[84076,'84.1',.84076],[73050,'73',.7305],
      [0,'0',0],[null,'0',0],[80000,'80',.8]]){
      sessionSummaries[0].latest_packet.wire_bytes=wireBytes;
      renderSessions();
      check(meter('regular','size')===bar,'Update the existing meter in place');
      check(!meter('regular','meters').getAnimations({subtree:true}).length,'Respect reduced motion');
      check(getComputedStyle(bar.querySelector('.session-light')).display==='none'&&
        getComputedStyle(meter('regular','token').querySelector('.session-ring-light')).display==='none',
        'Reduced motion must not leave a stationary highlight');
      check(hint('missing').includes('— / 100 kB'),'Never borrow a measurement from another session');
      const width=bar.querySelector('.session-size-fill').getBoundingClientRect().width;
      check(hint('regular').includes(shown+' kB / 100 kB')&&Math.abs(width-rect.width*ratio)<.1,
        'Rendered fill must match the latest request size in the tooltip: '+shown);
    }
    check(hint('other-model').includes('120 kB / 100 kB'),'Keep the actual size in decimal kB when over budget');
    check(meter('other-model','size').classList.contains('over-limit'),'Distinguish over-budget requests');
    for(const key of ['token','size']){
      check(fill('zero',key)===0&&fill('missing',key)===null&&hint('missing').includes('—'),'Distinguish unknown and zero');
    }
    state.status.budget_bytes=200000;renderSessions();
    check(fill('regular','size')===40,'Budget changes without a new request');
    setSessionContext({...config,context_tokens:200000});
    check(fill('other-model','token')===62.5&&fill('regular','token')===62.5,'Override model defaults when configured');
    check(arc.isConnected&&onArc(.615)&&!onArc(.635),'Reused token ring reflects window changes');
    for(const el of list.querySelectorAll('.session-meter,.session-updated,.session-origin')){
      check(el.scrollWidth<=el.clientWidth+1,'Clipped session metric '+el.className);
    }
    state.status.packet_size_protection_enabled=false;renderSessions();
    check(!list.querySelector('.session-size')&&list.querySelectorAll('.session-token').length===4,'Switch back to token only');
  });
  const session=page.locator('#session-list .session-item[data-session="thread:regular"]');
  const hint=page.locator('.hover-hint .session-meter-hint');
  async function checkGuides(side='above') {
    await hint.waitFor({state:'visible'});
    const result=await session.evaluate(item=>{
      const popup=document.querySelector('.hover-hint'),paths=popup.querySelectorAll('.session-meter-layout path');
      const meters=[...item.querySelectorAll('.session-meter')];
      const frame=popup.getBoundingClientRect(),table=popup.querySelector('.session-meter-hint');
      const labels=[...table.querySelectorAll('th')];
      const anchor=item.querySelector('.session-meters').getBoundingClientRect(),above=popup.dataset.side==='above';
      const gap=above?anchor.top-frame.bottom:frame.top-anchor.bottom;
      const placed=gap>=2&&gap<=4&&frame.top>=0&&frame.bottom<=innerHeight&&frame.left>=0&&frame.right<=innerWidth;
      const connected=meters.every((meter,i)=>{
        const path=paths[i],source=meter.getBoundingClientRect();
        const label=labels[above?i:meters.length-1-i],target=label.getBoundingClientRect();
        const text=document.createRange();
        text.selectNodeContents(label);
        const caption=text.getBoundingClientRect();
        const color=meter.matches('.session-token')?getComputedStyle(meter.querySelector('circle+circle')).stroke
          :getComputedStyle(meter.querySelector('.session-size-fill')).backgroundColor;
        const point=distance=>path.getPointAtLength(distance).matrixTransform(path.getScreenCTM());
        const start=point(0),end=point(path.getTotalLength());
        const anchorX=meter.matches('.session-token')?source.left+source.width/2:source.left+5;
        const line=path.getBoundingClientRect();
        return label.textContent===meter.dataset.label&&getComputedStyle(path).stroke===color
          &&line.left>frame.left&&line.right<caption.left&&end.y>frame.top&&end.y<frame.bottom
          &&Math.abs(start.x-anchorX)<1&&Math.abs(start.y-(above?source.top-1.5:source.bottom+1.5))<1
          &&end.x-start.x>6&&end.x-start.x<22
          &&(i!==meters.length-1||Math.abs(target.left-start.x-(meters.length>1?8:14))<2)
          &&Math.abs(end.x-caption.left+6)<1&&Math.abs(end.y-target.top-target.height/2)<1;
      });
      return {side:popup.dataset.side,placed,connected:connected&&paths.length===meters.length,icons:popup.querySelectorAll('.session-meter').length};
    });
    assert.deepEqual(result,{side,placed:true,connected:true,icons:0});
  }
  await session.locator('.session-token').hover();
  await checkGuides();
  assert.equal(await hint.evaluate(table=>table.closest('.hover-hint').getAnimations({subtree:true}).length),0,
    'Reduced motion must expose the entire hint immediately');
  assert.deepEqual(await hint.locator('th').allTextContents(),['上下文窗口']);
  await hint.hover();
  await page.waitForTimeout(200); // Longer than the gap-crossing delay.
  assert.equal(await hint.isVisible(),true);
  await page.keyboard.press('Escape');
  await hint.waitFor({state:'hidden'});
  await page.evaluate(()=>{
    state.status.packet_size_protection_enabled=true;
    sessionSummaries[0].latest_packet.wire_bytes=80500;
    state.status.budget_bytes=1000000;
    setSessionContext({context_tokens:1000000});
  });
  await page.emulateMedia({reducedMotion:'no-preference'});
  await session.locator('.session-size').hover();
  await checkGuides();
  const result=await hint.evaluate(table=>{
    const [token,size]=table.rows;
    const textBounds=cell=>{
      const range=document.createRange();
      range.selectNodeContents(cell);
      return range.getBoundingClientRect();
    };
    return {
      rows:[...table.rows].map(row=>[...row.cells].map(c=>c.textContent)),
      aligned:[0,1,2,3].every(i=>Math.abs(textBounds(token.cells[i]).right-textBounds(size.cells[i]).right)<1),
      compact:[token,size].every(row=>textBounds(row.cells[3]).left-textBounds(row.cells[2]).right<=12)
    };
  });
  assert.deepEqual(result,{rows:[['上下文窗口','125,000','/','1,000,000'],['请求大小','80.5 kB','/','1,000 kB']],aligned:true,compact:true});
  await hint.evaluate(async table=>{
    const check=(ok,message)=>{if(!ok)throw Error(message);};
    const layout=table.parentElement,host=layout.parentElement;
    const motion=host.getAnimations().find(a=>a.id==='meter-reveal');
    motion.pause();
    const [long,short]=layout.querySelectorAll('path');
    const drawn=path=>path.getTotalLength()-parseFloat(getComputedStyle(path).strokeDashoffset);
    const tipX=(path,at=drawn(path))=>path.getPointAtLength(at).matrixTransform(path.getScreenCTM()).x;
    const outerEnd=tipX(long,long.getTotalLength()),innerEnd=tipX(short,short.getTotalLength());
    const bounds=table.getBoundingClientRect(),panel=getComputedStyle(layout,'::before');
    const panelEdge=()=>layout.getBoundingClientRect().left+parseFloat(panel.width)-12;
    const origin=outerEnd-long.getTotalLength(),travel=bounds.right-origin;
    const duration=motion.effect.getTiming().duration;
    check(duration===300,'The full reveal must take 300 ms');
    const startRatio=duration/(105+travel*6.75);
    let previous=0,step=0;
    for(let tick=1;tick<=10;tick++){
      motion.currentTime=duration*tick/10;
      const guide=drawn(long);
      const distance=guide<long.getTotalLength()-.1?guide:panelEdge()-origin;
      const t=tick/10;
      check(Math.abs(distance/travel-t*(startRatio+(1-startRatio)*t))<.001,'Guides and text must share one acceleration curve');
      check(distance-previous>step,'The reveal must keep accelerating from the guide through the last characters');
      if(tick<=2)check(drawn(short)>0&&drawn(short)<guide&&Math.abs(parseFloat(panel.height)-guide)<.1,
        'The panel must follow the outer guide while the shorter guide approaches its bend');
      step=distance-previous;
      previous=distance;
    }
    // Invert the quadratic to inspect specific horizontal positions.
    const timeAt=x=>{
      const progress=(x-origin)/travel,quadratic=1-startRatio;
      return duration*(Math.sqrt(startRatio**2+4*quadratic*progress)-startRatio)/(2*quadratic);
    };
    const midX=(bounds.left+innerEnd)/2;
    motion.currentTime=timeAt(midX);
    check(Math.abs(tipX(short)-midX)<.5&&Math.abs(panelEdge()-midX)<1,
      'The inner guide must track the horizontal reveal while the outer label appears');
    for(const fraction of [.25,.5,.75]){
      const x=outerEnd+(bounds.right-outerEnd)*fraction;
      motion.currentTime=timeAt(x);
      check(Math.abs(panelEdge()-x)<1,'The panel must follow both rows with constant padding');
      for(const row of table.rows){
        const rect=row.getBoundingClientRect(),y=rect.top+rect.height/2;
        check(row.contains(document.elementFromPoint(x-2,y))&&!row.contains(document.elementFromPoint(x+2,y)),
          'Both rows must stay aligned and continue at the guide speed');
      }
    }
    motion.currentTime=duration/2;
    const packet=sessionSummaries[0].latest_packet,pausedAt=motion.currentTime;
    packet.wire_bytes=81500;renderSessions();await Promise.resolve();
    check(host.textContent.includes('81.5 kB')&&host.getAnimations().includes(motion)&&motion.currentTime===pausedAt,
      'Live values must not restart the reveal');
    motion.finish();
    packet.wire_bytes=80500;renderSessions();
  });
  await page.mouse.move(600,400);
  await hint.waitFor({state:'hidden'});
  for(const edge of [{top:'0',bottom:'auto'},{top:'auto',bottom:'16px'}]){
    await page.mouse.move(600,400);
    await session.evaluate((el,edge)=>Object.assign(el.style,{position:'fixed',left:'20px',width:'260px',zIndex:999},edge),edge);
    await session.locator('.session-token').hover();
    await checkGuides(edge.top==='0'?'below':'above');
    await page.keyboard.press('Escape');
  }
  await session.evaluate(el=>el.removeAttribute('style'));
}
async function checkSessionMeterMotion(page){
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.evaluate(async()=>{
    const check=(ok,message)=>{if(!ok)throw Error(message);};
    const row=sessionSummaries[0],meters=$('session-list').querySelector('[data-session="thread:regular"] .session-meters');
    const ring=meters.querySelector('.session-token'),bar=meters.querySelector('.session-size');
    const barFill=bar.querySelector('.session-size-fill');
    const width=()=>barFill.getBoundingClientRect().width;
    const fill=el=>{
      if(el===bar)return Math.round(new DOMMatrix(getComputedStyle(barFill).transform).a*10000)/100;
      const style=getComputedStyle(arc);
      const length=value=>Number(value.match(/-?[\d.]+/)[0]);
      return Math.round(100*(length(style.strokeDasharray)-2*length(style.strokeDashoffset))*style.opacity)/100;
    };
    const band=el=>el.querySelector('.session-light');
    const sweep=el=>band(el).getAnimations().find(a=>a.animationName===(el===bar?'session-sweep':'session-spin'));
    const advance=el=>band(el).getAnimations().find(a=>a.id==='session-advance');
    const matrix=el=>new DOMMatrix(getComputedStyle(band(el)).transform);
    const light=ring.querySelector('.session-ring-light'),arc=ring.querySelector('circle+circle');
    const transition=el=>(el===bar?barFill:arc).getAnimations().find(a=>a.transitionProperty===(el===bar?'transform':'stroke-dasharray'));
    const transitionsStarted=async()=>{
      await Promise.all([transition(ring).ready,transition(bar).ready]);
      await new Promise(requestAnimationFrame);
    };
    const update=(tokens,bytes)=>{
      row.token_window.input_tokens=tokens;
      row.latest_packet.wire_bytes=bytes;
      renderSessions();
    };
    row.latest_packet={id:'stream',created:100,in_flight:true,wire_bytes:80500};
    renderSessions();
    const ringSweep=sweep(ring),barSweep=sweep(bar);
    meters.scrollIntoView({block:'nearest',behavior:'instant'});
    await Promise.all([ringSweep.ready,barSweep.ready]);
    const aligned=a=>a.startTime!=null&&Math.abs(a.startTime-50*Math.round(a.startTime/50))<.01;
    const waitForSweeps=async state=>{
      for(let i=0;i<12;i++){
        await new Promise(requestAnimationFrame);
        if([ringSweep,barSweep].every(a=>a.playState===state&&(state==='paused'||aligned(a))))return;
      }
      throw Error('Expected both sweeps to be '+state+' on the shared frame cadence');
    };
    await waitForSweeps('running');
    check(ringSweep&&barSweep&&fill(ring)===12.5&&Math.abs(fill(bar)-8.05)<.01,'Keep active meters lit during a long request');
    for(const activity of [ringSweep,barSweep]){
      const frames=activity.effect.getKeyframes();
      const steps=Number(/^steps\((\d+)/.exec(frames[0].easing)?.[1]);
      check(activity.effect.getTiming().duration===50*steps,'New active rows use the shared frame cadence');
      check(frames.every(frame=>(frame.transform||frame.rotate)&&!(frame.transform||frame.rotate).includes('var(')&&!('--session-sweep' in frame)),
        'Ambient sweeps move a fixed gradient without animating the meter value');
    }
    meters.style.transform='translateY(-1500px)';
    await waitForSweeps('paused');
    meters.style.removeProperty('transform');
    await waitForSweeps('running');
    const midTransition=(el,min,max)=>{
      const animation=transition(el);
      check(animation,'Expected a smooth fill change on '+el.className);
      animation.pause();
      const {duration,delay}=animation.effect.getTiming();
      animation.currentTime=delay+duration*.25;
      check(fill(el)>min&&fill(el)<max,'Fill must interpolate between the previous and new readings');
      if(el===bar)check(barFill.offsetWidth===bar.offsetWidth&&Math.abs(width()-42*fill(bar)/100)<.1,
        'Rendered width tracks the animation without changing layout width');
      return animation;
    };
    update(650000,740000);
    await transitionsStarted();
    for(const el of [ring,bar])check(advance(el)&&Math.abs(advance(el).startTime-transition(el).startTime)<1,
      'Growth and light must share the same start');
    const rising=[midTransition(ring,12.5,65),midTransition(bar,8.05,74)];
    const lights=[advance(ring),advance(bar)];
    check(aligned(ringSweep)&&aligned(barSweep),'Both sweeps rejoin the shared clock after a reading change');
    const ringAngle=()=>{
      const paint=getComputedStyle(band(ring));
      const {a,b}=matrix(ring).rotate(parseFloat(paint.rotate)||0);
      return (Math.atan2(b,a)*180/Math.PI+360)%360;
    };
    for(const fraction of [.25,.5,.75]){
      rising.forEach((motion,i)=>{
        const {duration,delay}=motion.effect.getTiming();
        motion.currentTime=lights[i].currentTime=delay+duration*fraction;
      });
      const peak=.5+matrix(bar).e/barFill.offsetWidth;
      check(Math.abs(peak-1)<.001,'The bar highlight stays at the moving right edge');
      check(Math.abs(ringAngle()-fill(ring)*3.6)<.03,'The ring highlight stays at the growing arc tip: '+ringAngle()+' vs '+fill(ring)*3.6);
    }
    row.latest_packet={id:'search',created:Date.now()/1000,wire_bytes:2050,in_flight:false};
    row.meter_wire_bytes=740000;
    renderSessions();
    check(transition(bar)===rising[1]&&advance(bar)===lights[1]&&meters.dataset.hint.includes('740 kB / 1,000 kB'),
      'A tool search must not interrupt the conversation size animation or change its hint');
    row.latest_packet={id:'preparing',created:Date.now()/1000,wire_bytes:null};
    row.meter_wire_bytes=null;
    renderSessions();
    check(transition(bar)===rising[1]&&advance(bar)===lights[1]&&sweep(bar)===barSweep,'A pending size must not clear or restart an in-progress change');
    check(row.latest_packet.wire_bytes===null&&meters.dataset.hint.includes('740 kB / 1,000 kB'),'Only the display keeps the last reading');
    [...rising,...lights].forEach(a=>a.finish());
    check(fill(ring)===65&&fill(bar)===74,'Both fills reach the higher readings');
    const sweepAt=phase=>{
      for(const activity of [ringSweep,barSweep])activity.currentTime=activity.effect.getTiming().duration*phase;
      const paint=getComputedStyle(band(bar)),glow=getComputedStyle(light);
      check(getComputedStyle(meters).filter==='none'&&paint.backgroundImage.includes('linear-gradient'),
        'Highlight the filled bar without pulsing the whole row');
      check(glow.display!=='none'&&glow.maskImage.includes('65%')&&glow.maskImage.includes('radial-gradient')&&
        glow.maskComposite.startsWith('intersect')&&fill(ring)===65,'Highlight stays on the filled arc');
      return {x:matrix(bar).e,angle:ringAngle()};
    };
    const early=sweepAt(.25),late=sweepAt(.75);
    check(early.x<late.x&&early.angle<late.angle,'Sweep left to right on the bar and clockwise on the ring');
    check(fill(ring)===65&&Math.abs(width()-42*.74)<.1,'Moving light must not move the fill endpoints');
    row.meter_wire_bytes=50000;
    update(80000,50000);
    await transitionsStarted();
    check(!advance(ring)&&!advance(bar),'Shrinking values keep the normal directional sweep');
    const falling=[midTransition(ring,8,65),midTransition(bar,5,74)];
    falling.forEach(a=>a.finish());
    check(fill(ring)===8&&fill(bar)===5,'Both fills shrink after compaction');
    row.meter_wire_bytes=50400;
    update(80400,50400);
    check(fill(ring)===8.04&&fill(bar)===5.04&&!transition(ring)&&!transition(bar),
      'Subpixel changes show exact readings without starting a fill animation');
    check(sweep(ring)===ringSweep&&sweep(bar)===barSweep&&meters.dataset.hint.includes('50.4 kB'),
      'Small changes retain both sweeps and update the displayed size');
    row.latest_packet={id:'failed',created:Date.now()/1000,wire_bytes:null,in_flight:false};
    row.meter_wire_bytes=null;
    renderSessions();
    check(meters.dataset.hint.includes('— / 1,000 kB'),'A finished request with no measurement must not reuse an earlier size');
    state.status.packet_size_protection_enabled=false;renderSessions();
    check(!meters.querySelector('.session-size')&&sweep(ring)===ringSweep,'Activity works with just the token ring');
    row.latest_packet.created=100;
    const clock=Date.now;
    try{Date.now=()=>clock()+21000;renderSessions();}finally{Date.now=clock;}
    check(!sweep(ring)&&!meters.closest('[data-active]')&&getComputedStyle(light).display==='none','Activity stops for an idle session');
    row.latest_packet.in_flight=true;
    update(915000,50000);
    await transition(ring).ready;
    await new Promise(requestAnimationFrame);
    check(advance(ring),'Growth can resume on a token-only row');
    document.documentElement.dataset.clientAnimations='false';
    check(fill(ring)===91.5&&!sweep(ring)&&getComputedStyle(light).display==='none',
      'Disabling motion mid-growth shows the final reading immediately');
  });
}
async function checkSidebarTitles(page){
  await page.setViewportSize({width:1200,height:720});
  const full='这是一个很长的会话名称，用于检查省略位置和完整会话名称的显示效果';
  await page.evaluate(title=>{
    state.sessions=['long','narrow'];state.filters.thread='thread:long';
    sessionSummaries=[
      {thread_id:'long',title,updated_at:200,packet_count:1,latest_packet:{created:200,wire_bytes:345678},
        token_window:{state:'available',model:'test-model',input_tokens:12345}},
      {thread_id:'narrow',title:'i'.repeat(40),updated_at:100,packet_count:1}
    ];
    $('session-list').scrollTop=0;
    renderSessions();
  },full);
  const row=page.locator('#session-list .session-row[data-session="thread:long"]');
  const title=row.locator('.session-title'),popup=page.locator('#session-title-tooltip');
  await row.evaluate(n=>Promise.all(n.getAnimations().map(a=>a.finished)));
  const before=await title.boundingBox();
  await title.hover();await popup.waitFor();
  assert.deepEqual(await title.boundingBox(),before,'Showing the copy button does not move or resize the title');
  const copy=await row.locator('[data-session-copy="title"]').boundingBox();
  assert.ok(Math.abs(copy.x-before.x-before.width)<1,'Reserve just the copy button hit area');
  assert.equal(await popup.textContent(),full,'The title hover shows only the name, without model or usage');
  await page.keyboard.press('Escape');
  const narrow=page.locator('#session-list [data-session="thread:narrow"] .session-title');
  assert.equal(await narrow.textContent(),'i'.repeat(40));
  await narrow.hover();await page.waitForTimeout(360);
  assert.equal(await popup.isVisible(),false,'Fitting names do not need a tooltip');
  const preview='首条消息'.repeat(18)+'，后面的内容仅供悬停预览。';
  const excerpt=preview.slice(0,48)+'…';
  await page.evaluate(({preview,excerpt})=>{
    const read=api;
    data.previewReads=0;
    api=async(path,...rest)=>{
      if(path!=='/api/packets/first?view=title')return read(path,...rest);
      data.previewReads++;
      if(data.previewReads===2)await new Promise(resolve=>{data.finishTitlePreview=resolve;});
      if(data.previewReads===3)throw Error('Details pruned');
      return {preview};
    };
    data.restoreTitleReads=()=>{api=read;};
    Object.assign(sessionSummaries[0],{title:excerpt,title_source:'input',title_packet_id:'first',has_conversation:true});
    renderSessions();
  },{preview,excerpt});
  assert.equal(await title.textContent(),excerpt);
  assert.equal(await page.evaluate(()=>data.previewReads),0);
  await title.hover();await popup.waitFor();
  assert.equal(await popup.textContent(),preview);
  const bounds=await popup.boundingBox();
  assert.ok(bounds.width>440&&bounds.x+bounds.width<=1192,'Only the tooltip can grow wider, inside the window');
  assert.equal(await title.textContent(),excerpt,'The hover preview must not replace the list title');
  assert.deepEqual(await title.boundingBox(),before);
  await page.keyboard.press('Escape');
  await narrow.hover();await title.hover();
  await page.waitForFunction(()=>!!data.finishTitlePreview);
  await narrow.hover();await page.evaluate(()=>data.finishTitlePreview());
  assert.equal(await popup.isVisible(),false,'A late response must not reopen a title after moving away');
  await title.hover();await popup.waitFor();
  assert.equal(await popup.textContent(),excerpt,'An evicted detail falls back to the same short title');
  await page.keyboard.press('Escape');
  await page.evaluate(()=>data.restoreTitleReads());
}
async function openPage(browser,initialSession=null){
  const page=await browser.newPage({viewport:{width:1280,height:760}}),errors=[];
  page.setDefaultTimeout(4000);
  page.on('pageerror',error=>errors.push(error.message));
  if(initialSession)await page.addInitScript(id=>{
    let pending=id;
    window.pywebview={api:{take_session_request:async()=>{const value=pending;pending=null;return value;}}};
    window.pickSession=thread=>{
      pending=thread;
      window.dispatchEvent(new Event('desktop-session-request'));
    };
  },initialSession);
  // Match the desktop page's same-origin stylesheet policy, including on subsequent renders.
  const html=read('index.html').replace(/^.*\/sharing\.js".*$/gm,'');
  const app=read('app.js').replace('initializePage().catch(fail);','clearInterval(pollTimer);');
  await page.route('**/*',route=>{
    const file=new URL(route.request().url()).pathname.slice(1);
    if(route.request().isNavigationRequest())return route.fulfill({contentType:'text/html',body:html,
      headers:{'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'"}});
    if(file==='style.css'||file==='session_ui.css'||file==='sharing.css')return route.fulfill({contentType:'text/css',body:read(file)});
    if(file==='app.js'||file==='session_ui.js'||file==='i18n.js')return route.fulfill({contentType:'application/javascript',body:file==='app.js'?app:read(file)});
    return route.abort();
  });
  await page.goto('http://live.test/');
  const emptyDetail=page.locator('#empty-state');
  await page.evaluate(()=>{
    document.body.dataset.desktopStartup='service';
    renderSessions();
  });
  assert.equal(await emptyDetail.isVisible(),false,'Do not prompt for a request before the relay is ready');
  await page.evaluate(()=>{document.body.dataset.desktopStartup='sessions';});
  assert.equal(await emptyDetail.isVisible(),false,'Keep the detail pane quiet while the first session loads');
  await page.evaluate(()=>{delete document.body.dataset.desktopStartup;});
  assert.equal(await emptyDetail.isVisible(),true,'An empty workspace still has selection guidance');
  assert.equal(await page.locator('#empty-connect').isVisible(),false,'Wait for connection status before offering setup');
  const sessionLoading=page.locator('#session-list progress:indeterminate');
  assert.equal(await sessionLoading.count(),1,'Show the session indicator even before the first status response');
  await page.evaluate(async()=>{
    const now=Date.now()/1000,first=now-100;
    const packet=(n,thread_id='s'+n)=>({thread_id,id:String(n).padStart(32,'0'),method:'POST',path:'/responses',
      created:first+n,model:'test',state:'complete',status:200,decoded_bytes:200,outbound_wire_bytes:165,
      upstream_usage:{input_tokens:n*100}});
    const rows=Array.from({length:24},(_,i)=>packet(24-i));
    const data=window.data={rows,revision:1,snapshots:0,errors:[],publish(visible=true){
      data.revision++;
      if(visible&&data.visibleRevision!=null)data.visibleRevision++;
      if(visible||data.watchAll)data.wake?.();
    },add(n,thread){rows.unshift(packet(n,thread));data.publish();}};
    fail=error=>data.errors.push(error.message);
    api=tokenTrendView.services.api=async(path,body,signal)=>{
      const {pathname,searchParams:q}=new URL(path,location.href);
      const ids=[...new Set(rows.map(p=>p.thread_id))];
      if(pathname==='/api/status')return {packet_updates_supported:true,trend_packets_supported:true,
        storage:{revision:data.revision,visible_revision:data.visibleRevision,count:rows.length,oldest_created:first},budget_bytes:1000000,profile:{active:true}};
      if(pathname==='/api/packets/wait'){
        if(data.wake)data.errors.push('Unexpected concurrent wait');
        const all=data.watchAll=q.get('include_get')!=='0';
        const revision=()=>all?data.revision:data.visibleRevision;
        if(Number(q.get('after'))===revision())await new Promise(resolve=>{
          data.wake=()=>{data.wake=null;resolve();};
          signal.addEventListener('abort',data.wake,{once:true});
        });
        signal.throwIfAborted();
        if(data.drop){data.drop=false;throw Error('Connection closed during upgrade');}
        return {revision:revision()};
      }
      if(pathname==='/api/tray-status')return {recorded_sessions:ids.length,first_recorded_at:first,last_recorded_at:rows[0].created};
      if(pathname==='/api/context-settings')return {model:'test',default_context_tokens:258400};
      if(pathname==='/api/packet-filters')return {kinds:[],statuses:[],threads:ids};
      if(pathname==='/api/session-summaries'){
        data.snapshots++;
        const sessions=ids.map(thread_id=>{
          const group=rows.filter(p=>p.thread_id===thread_id),latest=group[0];
          return {thread_id,title:data.titles?.[thread_id]||thread_id,updated_at:latest.created,packet_count:group.length,
            token_window:{state:'available',input_tokens:latest.upstream_usage.input_tokens}};
        });
        if(data.hold){data.hold=false;await new Promise(resolve=>data.release=resolve);}
        return {state:'available',sessions};
      }
      if(pathname==='/api/packets'){
        return structuredClone(rows.filter(p=>(p.method!=='GET'||q.get('include_get')==='1')&&
          (!q.has('thread')||p.thread_id===q.get('thread'))).slice(0,+q.get('limit')));
      }
      if(pathname.endsWith('/token-window'))return {state:'unavailable'};
      if(pathname.endsWith('/export'))return {view:{body:{input:[]}}};
      const row=rows.find(p=>pathname==='/api/packets/'+p.id);
      if(row)return structuredClone(row);
      throw Error('Unexpected request '+path);
    };
    await poll();
  });
  return {page,errors,sessionLoading};
}
async function checkHiddenRequests(browser){
  const {page,errors}=await openPage(browser);
  await page.waitForFunction(()=>data.wake&&state.detail&&!state.listController);
  const reads=await page.evaluate(async()=>{
    // Switch from a legacy worker to one that can wait only for non-GET writes.
    data.visibleRevision=data.revision;
    await poll();
    const before=state.listRequest;
    const models={...data.rows[0],method:'GET',path:'/models',id:'e'.repeat(32)};
    data.rows.unshift(models);
    for(const stage of ['captured','sending','streaming','complete']){
      models.state=stage;data.publish(false);
      await poll();
      loadMorePackets();
    }
    return [data.watchAll,state.listRequest-before,state.packets.some(p=>p.method==='GET')];
  });
  assert.deepEqual(reads,[false,0,false],'Hidden model refreshes must not reload the default list');
  await page.selectOption('#filter-kind','other');
  await page.waitForFunction(()=>data.wake&&data.watchAll&&!state.listController&&state.packets[0]?.method==='GET');
  await page.evaluate(()=>{data.rows[0].status=403;data.publish(false);});
  await page.waitForFunction(()=>state.packets[0]?.status===403&&!state.listController);
  await page.selectOption('#filter-kind','');
  await page.waitForFunction(()=>data.wake&&!data.watchAll&&!state.listController&&state.packets[0]?.method==='POST');
  await page.evaluate(()=>data.add(25,'s24'));
  await page.waitForFunction(()=>state.packets[0]?.upstream_usage.input_tokens===2500&&!state.listController);
  assert.deepEqual(await page.evaluate(()=>data.errors),[]);
  assert.deepEqual(errors,[]);
  await page.close();
}
async function checkPacketMetricSync(browser){
  const {page,errors}=await openPage(browser);
  await page.waitForFunction(()=>data.wake&&state.detail&&!state.listController);
  await page.evaluate(async()=>{
    const [first,live,native]=data.rows;
    Object.assign(live,{thread_id:first.thread_id,state:'streaming',upstream_usage:{}});
    Object.assign(native,{thread_id:first.thread_id,upstream_usage:null,duration_ms:170});
    let lookups=0,release,holdPage;
    const read=api;
    api=async(path,...args)=>{
      if(path.endsWith('/token-window')){
        lookups++;
        if(!path.includes(native.id))throw Error('Do not re-read confirmed usage or consult history during a stream');
        await new Promise(resolve=>{release=resolve;});
        return {state:'available',source:'codex_history',input_tokens:1700,output_tokens:54};
      }
      const response=await read(path,...args);
      if(holdPage&&path.startsWith('/api/packets?'))await holdPage();
      return response;
    };
    const cell=p=>listTokenCells.get(p.id);
    const totals=()=>[...$('headers-content').querySelectorAll('.request-metric-value')].map(b=>b.textContent).join('|');
    const check=(p,value,expected)=>{
      if(state.selected!==p.id||cell(p).ariaBusy||cell(p).textContent!==value||totals()!==expected)
        throw Error('List/detail mismatch: '+cell(p).textContent+' vs '+totals());
    };
    await loadPackets();
    await selectPacket(native.id);
    await selectPacket(native.id);
    if(!release||lookups!==1)throw Error('Selection should join the same history lookup');
    release();
    await new Promise(requestAnimationFrame);
    check(native,'1,700','0.17 秒|1,700|54');
    if(listTokenCells.get(live.id).ariaBusy!=='true')throw Error('Unrelated stream was changed');

    // Hold a stale list response while the user opens newly finished details.
    let resume;
    holdPage=()=>new Promise(resolve=>{resume=resolve;});
    const pageRead=loadPackets({background:true});
    await new Promise(requestAnimationFrame);
    Object.assign(live,{state:'complete',duration_ms:435,upstream_usage:{input_tokens:2310,output_tokens:84}});
    await selectPacket(live.id);
    check(live,'2,310','0.44 秒|2,310|84');
    holdPage=null;resume();await pageRead;
    check(live,'2,310','0.44 秒|2,310|84');
    let mutations=0;
    const changes=new MutationObserver(records=>{mutations+=records.length;});
    for(const p of [native,live])changes.observe(cell(p),{attributeFilter:['aria-busy'],subtree:true,childList:true});
    cacheListTokens(native,{state:'pending'});
    cacheListTokens({...native,state:'streaming'},{state:'unavailable'});
    for(const p of [native,live,native,live,live]){
      await selectPacket(p.id);
      if(p===native)check(native,'1,700','0.17 秒|1,700|54');
      else check(live,'2,310','0.44 秒|2,310|84');
    }
    if(lookups!==1||mutations||changes.takeRecords().length)throw Error('Reselecting a resolved packet restarted its loading indicator');
    changes.disconnect();

    // Pagination may be paused while a selected stream finishes.
    Object.assign(first,{state:'streaming',upstream_usage:{}});
    await loadPackets();
    await selectPacket(first.id);
    state.older=true;state.canLoadPrevious=true;
    Object.assign(first,{state:'complete',duration_ms:480,upstream_usage:{input_tokens:2100,output_tokens:88}});
    data.revision++;
    await poll(true);
    check(first,'2,100','0.48 秒|2,100|88');
    if(!state.older||!state.canLoadPrevious)throw Error('Finishing the selection must not reset pagination');
  });
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.waitForFunction(()=>!document.querySelector('.request-metric[inert]'));
  await page.evaluate(()=>{
    const live={...state.detail,state:'streaming',live_timing:{started_at_ms:Date.now()-99000}};
    renderHeaders(live,null);
    const whole=document.querySelector('.request-duration-whole'),carry=whole.getAnimations()[0];
    const {duration,delay}=carry.effect.getTiming();
    carry.pause();carry.currentTime=delay+duration*.4;
    const left=()=>whole.parentElement.getBoundingClientRect().left;
    const midway=left();
    renderHeaders(live,null);
    if(whole.getAnimations()[0]!==carry)throw Error('Do not restart an in-flight rollover on refresh');
    renderHeaders({...live,state:'complete',duration_ms:99995},null);
    if(carry.playState!=='idle'||Math.abs(left()-midway)>.1||whole.parentElement.textContent!=='100.0 秒')
      throw Error('The final decimal must take over from the current position of the rollover');
  });
  assert.deepEqual(errors,[]);
  await page.close();
}
async function checkTrayNavigation(browser){
  const {page,errors}=await openPage(browser,'s2');
  const selected=async id=>{
    await page.waitForFunction(thread=>workspaceView==='records'&&state.detail?.thread_id===thread&&
      state.packets[0]?.thread_id===thread&&$('session-list').querySelector('.session-item.selected')?.dataset.session==='thread:'+thread,id);
    await page.waitForFunction(()=>{
      const list=$('session-list'),row=list.querySelector('.session-item.selected').getBoundingClientRect(),bounds=list.getBoundingClientRect();
      return row.top>=bounds.top-1&&row.bottom<=bounds.bottom+1;
    });
  };
  // A tray-only startup must select the requested session before loading a default packet.
  await selected('s2');
  await page.evaluate(()=>{
    $('session-search').value='s24';$('session-search').dispatchEvent(new Event('input'));
    $('filter-kind').value='compaction';syncPacketFilter($('filter-kind'));
    setWorkspaceView('trends');
    pickSession('s1');
  });
  await selected('s1');
  assert.deepEqual(await page.evaluate(()=>[$('session-search').value,tokenTrendView.query,state.filters.kind]),['','','']);
  await page.evaluate(()=>{
    $('session-search').value='s2';$('session-search').dispatchEvent(new Event('input'));
    $('view-sharing').hidden=false;setWorkspaceView('sharing');
    pickSession('s24');
  });
  await selected('s24');
  assert.equal(await page.inputValue('#session-search'),'s2','A matching search can stay in place');
  await page.evaluate(()=>{
    $('session-search').value='';$('session-search').dispatchEvent(new Event('input'));
    setWorkspaceView('trends');$('session-list').scrollTop=0;
  });
  const settled=()=>page.waitForFunction(()=>!$('session-list').getAnimations({subtree:true}).some(a=>a instanceof CSSTransition));
  await settled();
  await page.evaluate(()=>pickSession('s1'));
  await page.waitForFunction(()=>state.detail?.thread_id==='s1');
  await settled();
  await selected('s1');
  // The tray may know about a session that arrived after the main window began reading.
  await page.evaluate(()=>{data.hold=true;void refreshSessionSummaries(true);});
  await page.waitForFunction(()=>!!data.release);
  await page.evaluate(()=>{
    data.titles={s24:'Same title',fresh:'Same title'};
    data.rows.unshift({...data.rows[0],id:'a'.repeat(32),thread_id:'fresh'});
    pickSession('fresh');
  });
  await page.waitForFunction(()=>sessionMetadataRefreshQueued);
  await page.evaluate(()=>data.release());
  await selected('fresh');
  assert.equal(await page.locator('#session-list .session-title:text-is("Same title")').count(),2);
  await page.evaluate(()=>{pickSession('s1');pickSession('s12');});
  await selected('s12');
  await page.evaluate(()=>window.dispatchEvent(new Event('pywebviewready')));
  assert.equal(await page.evaluate(()=>state.filters.thread),'thread:s12');
  assert.deepEqual(await page.evaluate(()=>data.errors),[]);
  assert.deepEqual(errors,[]);
  await page.close();
}
async function run(browser){
  const {page,errors,sessionLoading}=await openPage(browser);
  const first=page.locator('#session-list .session-item').first();
  await page.waitForFunction(()=>data.wake&&state.detail);
  assert.equal(await sessionLoading.count(),0);
  assert.equal(await first.getAttribute('data-session'),'thread:s24');
  await page.evaluate(()=>{data.hold=true;data.add(25,'s3');});
  await page.waitForFunction(()=>!!data.release);
  await page.evaluate(()=>{data.add(26,'s9');data.add(27,'s3');data.release();});
  await page.waitForFunction(()=>state.sessionRevision===data.revision&&data.wake);
  assert.equal(await first.getAttribute('data-session'),'thread:s3');
  assert.match(await first.locator('.session-meters').getAttribute('data-hint'),/2,700/);
  assert.equal(await page.locator('#session-list').evaluate(el=>el.scrollTop),0);
  assert.equal(await page.locator('.session-item.selected').getAttribute('data-session'),'thread:s24');
  assert.equal(await page.evaluate(()=>data.snapshots),3,'Two writes during the first refresh coalesce');
  await checkSessionContextRecovery(page);
  await checkIncrementalRecords(page);
  await checkTypePicker(page);
  await checkRequestColumns(page);
  // The size breakdown above was expanded in the detail pane. Resume live following.
  await page.locator('#packet-rows tr.selected .packet-open').click();
  await checkPacketProgress(page);
  await checkRequestErrors(page);
  // Pinning a breakdown pauses the detail pane until the reader reselects the latest row.
  await page.locator('#packet-rows tr.selected .packet-open').click();
  await page.waitForFunction(()=>!packetFollowPaused);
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
  await page.waitForFunction(()=>!state.listController&&state.packets[0]?.id===data.rows[0].id&&state.detail?.id===data.rows[0].id);
  assert.equal(await page.locator('#packet-rows tr.selected').getAttribute('data-packet-id'),await page.evaluate(()=>data.rows[0].id));
  assert.equal(await first.getAttribute('data-session'),'thread:s24');
  await checkPacketMotion(page);
  await checkPacketFollowing(page);
  await checkSessionMotion(page);
  await checkSessionMeters(page);
  await checkSessionMeterMotion(page);
  await checkSidebarTitles(page);
  const work=await page.evaluate(()=>globalThis.inspectorMemoryMetrics());
  assert.ok(work.ring_transitions>0&&work.bar_transitions>0,'Count short meter transitions between desktop snapshots');
  assert.deepEqual(await page.evaluate(()=>data.errors),[]);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({livePackets:'passed'}));
}
(async()=>{const browser=await chromium.launch({executablePath,headless:true});
  try{await checkSessionContextCache(browser);await checkTrayNavigation(browser);await checkHiddenRequests(browser);await checkPacketMetricSync(browser);await run(browser);}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
