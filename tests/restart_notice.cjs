/* Isolated UI contracts: persistence, accurate actions, bilingual fixed layout. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch(_){console.log(JSON.stringify({skipped:'Playwright is not installed'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(process.platform==='win32'&&fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'No browser engine is installed'}));process.exit(0);}
const root=path.join(__dirname,'../packet_inspector/ui'),read=name=>fs.readFileSync(path.join(root,name),'utf8');
const app=read('app.js'),moduleSource=app.slice(app.indexOf('globalThis.InspectorRestartNotice = {'),app.indexOf('\nconst $ ='));
const resumeSource=app.slice(app.indexOf('function connectionResumeBusy()'),app.indexOf('function renderConnectPrompt()'));
const messageSource=app.slice(app.indexOf('function message('),app.indexOf('function fail('));
const openLogSource=app.slice(app.indexOf('async function openLogDirectory()'),app.indexOf('async function openSettingsDirectory('));
const html=read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link\b[^>]*>/g,'');
let browser,cases=0;
const rects=(page,ids)=>page.evaluate(ids=>ids.map(id=>{const r=document.getElementById(id).getBoundingClientRect();return [r.x,r.y,r.width,r.height];}),ids);
async function assertPendingOutline(field) {
  const appearance=await field.evaluate(node=>{
    const row=node.closest('.settings-row');
    const {outlineStyle,outlineColor}=getComputedStyle(row);
    return [outlineStyle,outlineColor,getComputedStyle(row.querySelector('.settings-key'),'::before').content,
      getComputedStyle(node,'::after').content,node.getAttribute('data-restart-label')];
  });
  assert.deepEqual(appearance,['solid','rgb(234, 200, 131)','none','none',null]);
}
async function assertMarkedLine(field,color='rgb(234, 200, 131)') {
  const appearance=await field.evaluate(node=>{
    const row=node.closest('.settings-row,.settings-subrow');
    const frame=getComputedStyle(row,'::after');
    const bounds=row.getBoundingClientRect();
    const left=bounds.left+parseFloat(frame.left),top=bounds.top+parseFloat(frame.top);
    const right=left+parseFloat(frame.width),bottom=top+parseFloat(frame.height);
    const inside=element=>{
      const r=element.getBoundingClientRect();
      return r.width>0&&r.left>=left&&r.right<=right&&r.top>=top&&r.bottom<=bottom;
    };
    const label=row.querySelector('.settings-key,.settings-subkey');
    let next=row.querySelector('.settings-subrow')||row.nextElementSibling;
    while(next&&!next.getClientRects().length)next=next.nextElementSibling;
    const nextFrame=next&&getComputedStyle(next,'::after');
    let nextTop=next?next.getBoundingClientRect().top:Infinity;
    if(nextFrame&&nextFrame.content!=='none')nextTop+=parseFloat(nextFrame.top);
    return {
      color:frame.borderTopColor,pointerEvents:frame.pointerEvents,controlOutline:getComputedStyle(node).outlineStyle,
      dot:getComputedStyle(label,'::before').content,containsKey:inside(label),containsControl:inside(node.querySelector('input')),
      sideGaps:[label.getBoundingClientRect().left-left,right-bounds.right],
      spaced:nextTop-bottom>=4
    };
  });
  assert.deepEqual(appearance,{
    color,pointerEvents:'none',controlOutline:'none',dot:'none',
    containsKey:true,containsControl:true,sideGaps:[6,6],spaced:true
  });
}
async function assertSettingsHintLines(panel,itemCount) {
  const {content,items,line}=await panel.evaluate(node=>{
    const style=getComputedStyle(node);
    return {
      content:node.clientHeight-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom),
      items:node.querySelector('#settings-restart-items').getBoundingClientRect().height,
      line:parseFloat(style.lineHeight)
    };
  });
  assert(Math.abs(items-itemCount*line)<1,'Each pending setting keeps its own line');
  assert(Math.abs(content-items-line)<1,'Only the title and pending items occupy the tooltip');
}
async function load(page,initial={},fallback=false) {
  await page.goto('http://restart.test/');
  if(fallback)await page.evaluate(()=>{
    delete HTMLElement.prototype.popover;
    const supports=CSS.supports.bind(CSS);
    CSS.supports=(...args)=>!String(args[0]).includes('anchor(')&&supports(...args);
  });
  const style=read('style.css');
  await page.addStyleTag({content:fallback?style.replace('@supports (top:anchor(bottom))','@supports (top: unsupported-anchor)'):style});
  await page.addScriptTag({content:read('i18n.js')});
  await page.addScriptTag({content:moduleSource});
  await page.addScriptTag({content:'let updateStatus;\n'+app.slice(app.indexOf('let seenUpdateKey='),app.indexOf('function wireUpdateNotesNavigation('))});
  await page.evaluate(initial=>{
    window.t=value=>uiI18n.t(value);window.calls=[];window.noticeBusy=false;window.requestFailure='';
    window.statusData={data_dir:'test',log_dir:'C:/fixture/logs',connection_diagnostics_supported:true,profile:{active:true,config_path:'config.toml'},entry_port:{pending:false,current_port:47844,configured_port:47844},...initial};
    window.state={status:statusData};window.$=id=>document.getElementById(id);
    statusData.restart_notice??={revision:0,items:[]};
    window.report=(...keys)=>notice.adopt({
      revision:statusData.restart_notice.revision+1,
      items:keys.map(key=>({key,target:'chatgpt',group:key==='connection'?'connection':'settings'}))
    });
    window.connectionResumeSeen='';
    window.api=async(path,body)=>{calls.push([path,body]);return {ok:true};};
    window.settingsSaving=false;window.linkSaving='';window.renderConnectionActions=()=>{};
    window.notice=InspectorRestartNotice.create({status:()=>statusData,busy:()=>noticeBusy,
      openLogs:()=>openLogDirectory(),
      request:async(path,body)=>{calls.push([path,body]);if(requestFailure)throw Error(requestFailure);
        return {revision:statusData.restart_notice.revision+1,items:statusData.restart_notice.items.filter(row=>row.target!==body.target&&row.group!==body.target)};}});
    $('settings-open').addEventListener('click',()=>{$('settings-dialog').showModal();acknowledgeUpdateDot();});
    notice.ingest();
    window.restartNotices=notice;
  },initial);
  await page.addScriptTag({content:messageSource+'\n'+resumeSource+'\n'+openLogSource});
  await page.evaluate(()=>{window.feedback=uiI18n.floatingFeedback();renderConnectionResume();});
  return require('./fixtures/settings_navigation.cjs')(page,app);
}
async function run() {
  browser=await chromium.launch({executablePath,headless:true});
  const context=await browser.newContext({viewport:{width:1120,height:900}}),page=await context.newPage();
  await page.route('http://restart.test/**',route=>route.fulfill({contentType:'text/html',body:html}));
  const go=await load(page);
  const headerIds=['request-compression','settings-open'],header=await rects(page,headerIds);
  const pendingTabs=page.locator('.settings-nav [data-restart-pending]');
  const pendingPanels=()=>pendingTabs.evaluateAll(tabs=>tabs.map(tab=>tab.dataset.panel));
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-visible'),'false');
  assert.equal(await page.locator('#connection-details').count(),0,'settings contain no connection details section');
  assert.equal(await page.locator('#notice').evaluate(node=>node.hidden),true,'a healthy connection stays quiet');
  await page.evaluate(()=>document.getElementById('settings-dialog').showModal());
  assert.equal(await page.locator('#restart-notice').isVisible(),false,'applied settings have no status card');
  assert.equal(await page.locator('#restart-notice').evaluate(node=>node.getBoundingClientRect().height),0,'ready status reserves no blank space');
  await page.evaluate(()=>document.getElementById('settings-dialog').close());
  await page.evaluate(()=>report('connection'));
  const connection=page.locator('#connection-restart-dot'),settingsDot=page.locator('#settings-restart-dot');
  const connectionPanel=page.locator('#connection-restart-panel'),settingsPanel=page.locator('#settings-restart-panel');
  const settingsItems=settingsPanel.locator('#settings-restart-items');
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-visible'),'false');
  assert(await connection.isVisible());assert(await settingsDot.isHidden());
  assert.deepEqual(await rects(page,headerIds),header,'pending dots do not move the controls');
  assert.equal(await page.locator('#connection-inline-feedback').count(),0);
  await page.locator('#request-compression').hover();
  await connectionPanel.waitFor({state:'visible',timeout:2000});
  assert.match(await connectionPanel.textContent(),/Codex 接入/);
  await page.locator('#settings-open').click();
  assert.equal(await page.locator('#settings-dialog').evaluate(node=>node.open),true);
  assert(await page.locator('#restart-notice').isHidden(),'local connection does not appear in settings');
  await go('context');
  const settingsIds=['settings-dialog','settings-title','settings-close','settings-save','settings-restore','context-settings'];
  const settings=await rects(page,settingsIds);
  await page.evaluate(()=>report('connection','context_tokens'));
  assert(await page.locator('#restart-notice').isVisible());
  assert.equal(await page.locator('#restart-notice-title').textContent(),'部分配置将在重启 ChatGPT 后生效');
  assert.deepEqual(await rects(page,settingsIds),settings,'the reminder fits without moving the title, form or footer');
  await page.evaluate(()=>report('connection','context_tokens','compact_tokens'));
  assert.deepEqual(await rects(page,settingsIds),settings,'adding pending settings must not move the form');
  assert.deepEqual(await pendingPanels(),['context-settings']);
  assert.equal(await pendingTabs.getAttribute('aria-description'),'有待重启生效的设置');
  const ring=tab=>tab.evaluate(node=>{
    const style=getComputedStyle(node,'::after');
    return [style.borderTopColor,style.inlineSize,style.blockSize,style.borderTopWidth,style.boxSizing,style.backgroundColor];
  });
  const yellowRing=['rgb(228, 154, 37)','6px','6px','3px','content-box','rgba(0, 0, 0, 0)'];
  assert.deepEqual(await ring(pendingTabs),yellowRing);
  await assertPendingOutline(page.locator('[data-settings-field="context_tokens"]'));
  await assertPendingOutline(page.locator('[data-settings-field="compact_tokens"]'));
  assert.equal(await page.locator('#connection-settings.restart-pending-field').count(),0);
  assert.equal(await page.locator('#connection-settings').getAttribute('aria-labelledby'),'connection-settings-tab');
  assert.equal(await page.locator('#connection-settings-tab').innerText(),'端口与代理');
  assert.equal(await page.locator('[data-settings-field="entry_port"].restart-pending-field').count(),0);
  const top=(await rects(page,['restart-notice']))[0];
  await page.locator('.settings-content').evaluate(node=>node.scrollTop=node.scrollHeight);
  assert.deepEqual((await rects(page,['restart-notice']))[0],top,'the restart notice stays in the footer when settings scroll');cases++;

  await load(page,{restart_notice:await page.evaluate(()=>statusData.restart_notice)});
  assert.deepEqual(await pendingPanels(),['context-settings']);
  await assertPendingOutline(page.locator('[data-settings-field="context_tokens"]'));
  await assertPendingOutline(page.locator('[data-settings-field="compact_tokens"]'));
  await page.evaluate(()=>report('connection','compact_tokens'));
  assert.equal(await page.locator('[data-settings-field="context_tokens"].restart-pending-field').count(),0);
  assert.deepEqual(await pendingPanels(),['context-settings']);
  await page.evaluate(()=>notice.acknowledge('settings'));
  await page.evaluate(()=>notice.ingest());
  assert.deepEqual(await pendingPanels(),[]);
  assert(await connection.isVisible());assert(await settingsDot.isHidden());
  await connection.click();await connectionPanel.locator('button').click();
  assert.deepEqual(await page.evaluate(()=>calls.map(call=>call[1].target)),['settings','connection']);
  await load(page,{restart_notice:await page.evaluate(()=>statusData.restart_notice)});
  assert(await connection.isHidden(),'Acknowledgements persist after loading the relay snapshot');cases++;
  await page.evaluate(()=>notice.connection({restart_notice:{revision:7,items:[
    {key:'connection',target:'chatgpt',group:'connection'},{key:'wsl',target:'wsl',scope:'Ubuntu'}
  ]}}));
  assert(await connection.isVisible());assert(await settingsDot.isHidden());
  await page.evaluate(()=>notice.acknowledge('connection'));
  assert(await connection.isHidden());assert(await settingsDot.isHidden(),'WSL does not create local dots');cases++;

  await load(page,{data_dir:'wsl-index'});
  await page.evaluate(()=>notice.connection({restart_notice:{revision:1,items:[]},
    wsl:{targets:[{distribution:'Ubuntu',changed:true,reload_required:false,migrated_sessions:1}]}}));
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-visible'),'false','WSL metadata alone needs no reload');cases++;

  await load(page,{data_dir:'wsl'});
  await page.evaluate(()=>{
    const result={reload_required:true,local_reload_required:false,wsl:{targets:[{distribution:'Ubuntu',active:true,changed:true}],
      warnings:[{distribution:'HCE',reason:'relay_unreachable',detail:'bash: connection refused'}]},warnings:[{provider:'<img onerror=alert(1)>',file:'custom/config.toml',reason:'unsupported_upstream',detail:'HTTPS required'}]};
    statusData.wsl_connection=result.wsl;statusData.provider_warnings=result.warnings;notice.connection(result);renderConnectionResume();
  });
  assert(await settingsDot.isHidden()&&await connection.isHidden(),'WSL alone does not require a local restart');
  assert.equal(await page.locator('#restart-notice-chatgpt').evaluate(node=>node.hidden),true);
  assert.equal(await page.locator('#restart-notice-open img').count(),0);
  assert((await page.locator('#restart-notice-open').getAttribute('data-hint')).includes('HTTPS required'));
  const problems=await page.evaluate(()=>InspectorRestartNotice.connectionProblems(statusData));
  assert.equal(problems.length,1);assert(problems[0].detail.includes('HTTPS required'),'Legacy WSL warnings are ignored');
  await page.evaluate(()=>report('compact_tokens'));
  assert.deepEqual(await pendingPanels(),['context-settings']);
  assert.equal(await page.locator('#restart-notice-title').textContent(),'部分配置将在重启 ChatGPT 后生效');cases++;

  await load(page,{data_dir:'paths',storage_paths_pending:true,log_dir:'new-log',active_log_dir:'old-log',cache_dir:'cache',active_cache_dir:'cache'});
  assert.equal(await page.locator('#settings-restart-title').textContent(),'重启本软件后生效');
  assert.equal(await settingsItems.textContent(),'• 数据目录');
  assert.equal(await page.locator('#restart-notice-title').textContent(),'重启本软件后生效');
  assert.equal(await page.locator('#restart-notice-chatgpt').evaluate(node=>node.hidden),true);
  assert.deepEqual(await pendingPanels(),['record-storage-settings']);
  await assertPendingOutline(page.locator('[data-settings-field="storage_dir"]'));
  await page.evaluate(()=>report('compact_tokens'));
  assert.equal(await page.locator('#settings-restart-title').textContent(),'重启本软件与 ChatGPT 后生效');
  assert.equal(await settingsItems.textContent(),'• 压缩阈值 · ChatGPT\n• 数据目录 · 本软件');
  assert.equal(await page.locator('#restart-notice-title').textContent(),'重启本软件与 ChatGPT 后生效');
  assert.deepEqual(await pendingPanels(),['context-settings','record-storage-settings']);
  await page.evaluate(()=>report());
  assert.equal(await page.locator('#settings-restart-title').textContent(),'重启本软件后生效');
  await page.evaluate(()=>{statusData.storage_paths_pending=false;notice.ingest();});
  assert.deepEqual(await pendingPanels(),[]);
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-visible'),'false');cases++;

  await load(page,{data_dir:'resume'});
  await page.evaluate(()=>{
    const wsl={targets:[{distribution:'Ubuntu',changed:true,active:true}],warnings:[{distribution:'HCE',reason:'relay_unreachable',detail:'connection refused'}]};
    statusData.wsl_connection=wsl;statusData.connection_resume={id:'sync-1',state:'recovering',attempt:1,max_attempts:3,result:{changed:true,local_reload_required:false,reload_required:true,wsl}};
    renderConnectionResume();notice.ingest();
  });
  assert.equal(await page.locator('#notice').evaluate(node=>node.hidden),true,'automatic recovery uses no extra notification');
  await page.evaluate(()=>{statusData.connection_resume.state='attention';statusData.connection_resume.attempt=3;renderConnectionResume();notice.ingest();});
  assert.equal(await page.locator('dialog[open]').count(),0,'automatic synchronization must not open a result window');
  assert.equal(await page.locator('#connection-resume-dialog').count(),0);
  assert(await settingsDot.isHidden()&&await connection.isHidden(),'WSL alone does not require a local restart');
  assert(!(await page.locator('#restart-notice-open').getAttribute('data-hint')).includes('WSL'));
  assert.equal(await page.locator('a[href*="connection-diagnostics"]').count(),0);
  await page.evaluate(()=>{
    statusData.wsl_connection={targets:[],warnings:[]};statusData.connection_resume={id:'sync-2',state:'complete',result:{changed:false,reload_required:true}};
    renderConnectionResume();notice.ingest();
  });
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-visible'),'false','old native flags must not resurrect a WSL notice');
  assert.equal(await page.locator('#restart-notice').isVisible(),false);
  assert.equal(await page.locator('#notice').evaluate(node=>node.hidden),true,'successful recovery clears its own notification');
  const syncIds=['records-view','app-inline-feedback'],syncReady=await rects(page,syncIds);
  await page.evaluate(()=>{
    statusData.connection_resume={id:'sync-3',state:'attention',attempt:3,error:'Synthetic sync failure',result:{}};renderConnectionResume();notice.ingest();
  });
  assert((await page.locator('#restart-notice-open').getAttribute('data-hint')).includes('Synthetic sync failure'));
  assert.equal(await page.locator('#notice').evaluate(node=>node.hidden),true,'connection failures do not appear in the footer');
  assert.equal(await page.locator('dialog[open]').count(),0,'errors use the header without a window');
  assert.deepEqual(await rects(page,syncIds),syncReady);cases++;

  await load(page,{data_dir:'backend',connection_reload_required:true,restart_notice:{revision:40,items:[{key:'entry_port',target:'chatgpt',group:'settings',scope:''},{key:'wsl',target:'wsl',scope:'Ubuntu'}]},
    entry_port:{pending:true,current_port:47844,configured_port:47848}});
  await page.evaluate(()=>document.getElementById('settings-dialog').showModal());
  await go('connection');
  assert.equal(await page.locator('#settings-restart-title').textContent(),'先重启本软件，再重启 ChatGPT');
  assert.equal(await settingsItems.textContent(),'• 中转入口');
  assert.equal(await page.locator('#restart-notice-title').textContent(),'先重启本软件，再重启 ChatGPT');
  assert.deepEqual(await pendingPanels(),['connection-settings']);
  await assertPendingOutline(page.locator('[data-settings-field="entry_port"]'));
  assert.equal(await page.locator('#restart-notice-chatgpt').isDisabled(),true);
  await page.evaluate(()=>notice.acknowledge('settings'));
  assert.equal(await page.evaluate(()=>calls.length),0,'port changes cannot be acknowledged before applying the port');
  await page.evaluate(()=>{statusData.entry_port.pending=false;notice.ingest();});
  assert.equal(await page.locator('#settings-restart-title').textContent(),'部分配置将在重启 ChatGPT 后生效');
  assert.equal(await page.locator('#restart-notice-chatgpt').isDisabled(),false);
  await page.evaluate(()=>{requestFailure='配置又有变更，请确认最新待生效项目后重试。';});
  await page.locator('#restart-notice-chatgpt').click();
  await page.evaluate(()=>notice.ingest());
  assert((await page.locator('#restart-notice-title').textContent()).includes('配置又有变更'));
  assert.equal(await page.locator('#restart-notice-chatgpt').isEnabled(),true,'the inline action remains available after a failed acknowledgement');
  assert.equal(await page.locator('.floating-feedback:not([hidden])').count(),0);cases++;

  for(const language of ['zh','en'])for(const width of [1120,1600]) {
    await page.setViewportSize({width,height:900});
    await page.evaluate(language=>{uiI18n.setLanguage(language,{persist:false});requestFailure='';notice.render();},language);
    const ids=['settings-dialog','settings-title','settings-close','settings-save','settings-restore','connection-settings'];
    const before=await rects(page,ids);
    await page.evaluate(()=>{statusData.restart_notice={revision:41,items:['connection','context_tokens','compact_tokens','capacity_retry','image_analysis_mode','entry_port','sharing'].map(key=>({key,target:'chatgpt',group:['connection','sharing'].includes(key)?'connection':'settings',scope:''})).concat([{key:'wsl',target:'wsl',scope:'Ubuntu'}])};notice.ingest();});
    assert.deepEqual(await rects(page,ids),before);
    assert.deepEqual(await pendingPanels(),['request-protection-settings','context-settings','connection-settings']);
    const overflow=await page.locator('#restart-notice').evaluate(node=>node.scrollHeight>node.clientHeight);
    assert.equal(overflow,false,'the notice stays on one line');
    await page.locator('.settings-content').evaluate(node=>node.scrollTop=0);
    const connection=await page.locator('#connection-settings').boundingBox();
    assert(connection.width>0);
    cases++;
  }
  await page.evaluate(()=>{noticeBusy=true;notice.render();});
  assert.equal(await page.locator('#restart-notice-chatgpt').isDisabled(),true);
  await page.evaluate(()=>{noticeBusy=false;notice.render();});
  await page.locator('#restart-notice-chatgpt').press('Space');
  assert.equal(await page.locator('#restart-notice-chatgpt').isVisible(),false,'confirming by keyboard clears only settings');
  assert(await settingsDot.isHidden()&&await connection.isVisible());
  assert(await page.locator('#restart-notice').isHidden());
  assert.equal(await page.locator('#settings-dialog .restart-pending-field').count(),0);
  assert.deepEqual(await pendingPanels(),[]);
  await page.evaluate(()=>document.getElementById('settings-dialog').close());
  await connection.click();await connectionPanel.locator('button').click();
  assert.deepEqual(await page.evaluate(()=>statusData.restart_notice.items.map(row=>row.target)),['wsl']);cases++;

  const mixed={revision:73,items:[
    {target:'chatgpt',group:'connection',key:'connection',scope:''},
    {target:'chatgpt',group:'connection',key:'sharing',scope:''},
    {target:'chatgpt',group:'settings',key:'compact_tokens',scope:''},
    {target:'chatgpt',group:'settings',key:'context_tokens',scope:''},
    {target:'wsl',key:'wsl',scope:'Ubuntu'}]};
  for(const language of ['zh','en']) {
    await load(page,{data_dir:'grouped-'+language,restart_notice:mixed});
    await page.evaluate(language=>{
      document.documentElement.classList.add('desktop-titlebar');$('window-controls').hidden=false;
      $('server-list-trigger').hidden=false;
      $('server-list-trigger').classList.add('needs-reconnect');
      uiI18n.setLanguage(language,{persist:false});notice.render();
      updateStatus={state:'available',repository:'a/b',current_version:'1',latest_version:'2',seen_version:''};renderUpdateDot(true);
    },language);
    const gear=page.locator('#settings-open');
    const updateVisible=()=>gear.evaluate(node=>getComputedStyle(node,'::after').content!=='none');
    const headerIds=['request-compression','view-toggle','settings-open','window-controls'];
    const bounds=await rects(page,headerIds);
    const [serverMark,settingsMark]=await page.evaluate(()=>{
      function position(button,marker){
        const base=button.getBoundingClientRect(),box=marker.getBoundingClientRect();
        const dot=getComputedStyle(marker,'::after');
        const shift=new DOMMatrixReadOnly(dot.transform==='none'?undefined:dot.transform);
        const x=box.right-parseFloat(dot.right)-parseFloat(dot.width)/2+shift.e;
        const y=box.top+parseFloat(dot.top)+parseFloat(dot.height)/2+shift.f;
        return {dx:x-base.left-base.width/2,dy:y-base.top-base.height/2,y};
      }
      return [position($('server-list-trigger'),$('server-list-trigger')),position($('settings-open'),$('settings-restart-dot'))];
    });
    assert.deepEqual(settingsMark,serverMark,'Both yellow dots align relative to their button centers and share a baseline');
    assert.equal(serverMark.dx,10.5);
    assert.equal(serverMark.dy,-10.5);
    assert.equal(await updateVisible(),false,'yellow dot takes priority over the green update dot');
    assert.equal(await gear.getAttribute('aria-description'),language==='zh'?'部分配置将在重启 ChatGPT 后生效':'Settings pending a ChatGPT restart');
    for(const [target,dot,panel] of [[page.locator('#request-compression'),connection,connectionPanel],[gear,settingsDot,settingsPanel]]){
      const outer=await target.boundingBox(),box=await dot.boundingBox();
      if(dot===connection)assert(Math.abs(box.x+box.width/2-outer.x-outer.width)<=7&&Math.abs(box.y+box.height/2-outer.y)<=7);
      assert.equal(await dot.evaluate(node=>getComputedStyle(node,'::after').backgroundColor),'rgb(228, 154, 37)');
      await target.hover();await panel.waitFor({state:'visible',timeout:2000});
      const rect=await panel.boundingBox();
      assert(rect.y>=outer.y+outer.height&&rect.y-outer.y-outer.height<16&&rect.x>=0&&rect.x+rect.width<=page.viewportSize().width,
        JSON.stringify({rect,outer}));
      assert(!/Ubuntu|WSL/.test(await panel.textContent()));
      if(panel===settingsPanel)await assertSettingsHintLines(panel,2);
      await panel.hover();
      assert(await panel.isVisible(),'moving into the reminder keeps it visible');
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden',timeout:1500});
    }
    assert.match(await connectionPanel.textContent(),/Codex/);
    assert(!/Codex/.test(await settingsPanel.textContent()));
    assert.equal(await settingsItems.textContent(),language==='zh'?'• 压缩阈值\n• 窗口上限':'• Auto-compaction threshold\n• Context window');
    assert.equal(await settingsPanel.locator('button').count(),0,'the settings hover is informational');
    assert.equal(await page.evaluate(()=>calls.length),0,'hover never acknowledges a reminder');
    await gear.click();await page.evaluate(()=>$('settings-dialog').close());
    assert.deepEqual(await page.evaluate(()=>calls),[],'opening settings does not consume a hidden update dot');
    const first=language==='zh'?'connection':'settings',last=language==='zh'?'settings':'connection';
    for(const group of [first,last]){
      const dot=page.locator('#'+group+'-restart-dot'),panel=page.locator('#'+group+'-restart-panel');
      await dot.press('Enter');await panel.waitFor({state:'visible',timeout:2000});
      if(group==='connection')await panel.locator('button').press('Space');
      else {
        await page.keyboard.press('Escape');
        assert(await dot.isVisible(),'closing the hover preserves the pending setting');
        await gear.click();
        await page.locator('#restart-notice-chatgpt').press('Space');
        await page.evaluate(()=>$('settings-dialog').close());
      }
      assert(await dot.isHidden());assert(await panel.isHidden());
      if(group===first)assert(await page.locator('#'+last+'-restart-dot').isVisible());
      assert.deepEqual(await rects(page,headerIds),bounds);
    }
    assert.deepEqual(await page.evaluate(()=>calls.map(call=>call[1])),[{target:first,revision:73},{target:last,revision:74}]);
    assert.deepEqual(await page.evaluate(()=>statusData.restart_notice.items.map(item=>item.scope)),['Ubuntu']);
    assert(await updateVisible(),'unread update reappears after settings are dismissed');
    await gear.click();assert.equal(await updateVisible(),false);
    assert.equal(await page.evaluate(()=>calls.at(-1)[1].action),'acknowledge');cases++;
  }

  await load(page,{data_dir:'revisions',restart_notice:mixed});
  await page.evaluate(()=>notice.acknowledge('settings'));
  assert.deepEqual(await page.evaluate(()=>calls),[['/api/restart-notice',{target:'settings',revision:mixed.revision}]]);
  await page.evaluate(old=>notice.adopt(old),mixed);
  assert(await connection.isVisible()&&await settingsDot.isHidden(),'Out-of-order status cannot restore a cleared reminder');
  await page.evaluate(()=>report('connection','context_tokens'));
  assert(await settingsDot.isVisible(),'A later revision can add a new pending setting');cases++;

  await page.setViewportSize({width:760,height:520});
  await load(page,{data_dir:'fallback',restart_notice:mixed},true);
  await page.locator('#compression-connect').hover();
  await connectionPanel.waitFor({state:'visible',timeout:2000});
  await connectionPanel.locator('button').click();
  assert(await connection.isHidden()&&await settingsDot.isVisible());
  await page.locator('#settings-open').hover();
  await settingsPanel.waitFor({state:'visible',timeout:2000});
  const fallbackPanel=await settingsPanel.boundingBox();
  assert(fallbackPanel.x>=0&&fallbackPanel.x+fallbackPanel.width<=760);
  await assertSettingsHintLines(settingsPanel,2);
  await page.keyboard.press('Escape');assert(await settingsPanel.isHidden());
  await settingsDot.click();assert(await settingsPanel.isVisible());
  assert.equal(await settingsPanel.locator('button').count(),0);
  assert.deepEqual(await page.evaluate(()=>calls.map(call=>call[1].target)),['connection']);
  await page.locator('#settings-open').click();
  await page.locator('#restart-notice-chatgpt').click();
  await page.evaluate(()=>$('settings-dialog').close());
  assert.deepEqual(await page.evaluate(()=>calls.map(call=>call[1].target)),['connection','settings']);cases++;

  const imageMigration={revision:1,auto_detect_supported:true,
    items:[{key:'image_analysis_mode',target:'chatgpt',group:'settings',scope:''},{key:'wsl',target:'wsl',scope:'Ubuntu'}]};
  await load(page,{image_analysis_mode:'optimized',restart_notice:imageMigration});
  assert(await settingsPanel.isHidden(),'a hot-reloaded UI must not announce restoration on an older backend');
  await page.evaluate(()=>{delete statusData.image_analysis_mode;statusData.image_migration_error='deferred';notice.ingest();});
  assert(await settingsPanel.isHidden(),'a deferred migration must not claim success');
  await page.evaluate(()=>{$('settings-dialog').showModal();statusData.image_migration_error='';notice.ingest();});
  assert(await settingsPanel.isHidden(),'a pending settings dialog takes priority');
  await page.evaluate(()=>$('settings-dialog').close());
  await settingsPanel.waitFor({state:'visible',timeout:2000});
  await page.evaluate(()=>report());
  assert(await settingsPanel.isHidden()&&await settingsDot.isHidden(),'automatic restart detection closes an open reminder');
  cases++;

  await load(page,{},true);
  await page.evaluate(()=>{
    document.body.dataset.desktopStartup='service';
    report('image_analysis_mode');
  });
  assert(await settingsPanel.isHidden(),'the startup overlay must finish first');
  await page.evaluate(()=>{
    delete document.body.dataset.desktopStartup;
    Object.defineProperty(document,'hidden',{value:true,configurable:true});
    notice.offerImageRestart();
  });
  assert(await settingsPanel.isHidden(),'tray startup must wait for the home page to be visible');
  await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
  assert(await settingsPanel.isVisible(),'the fallback popover opens when the app becomes visible');
  cases++;

  await load(page,{data_dir:'automatic-restart',connection_reload_required:true,restart_notice:imageMigration});
  assert(await settingsPanel.isVisible(),'the home page shows the reason without a hover');
  assert.match(await settingsPanel.innerText(),/请完全退出并重新打开 ChatGPT[\s\S]*图片解析已改用 Codex 原生工具/);
  await page.keyboard.press('Escape');
  await page.evaluate(()=>{notice.ingest();document.dispatchEvent(new Event('visibilitychange'));});
  assert(await settingsPanel.isHidden()&&await settingsDot.isVisible(),'dismissing leaves the dot without prompting again');
  assert.equal(await page.evaluate(()=>calls.length),0);
  cases++;
  await page.locator('#settings-open').click();
  await go('request-protection');
  const footer=page.locator('#settings-dialog > .settings-footer');
  const inlineConfirmation=footer.locator('#restart-notice-chatgpt');
  for(const language of ['zh','en'])for(const width of [320,420,520,640,1120]) {
    await page.setViewportSize({width,height:900});
    await page.evaluate(language=>{
      uiI18n.setLanguage(language,{persist:false});notice.render();
      document.getElementById('settings-message').textContent=t('有未保存的修改');
    },language);
    assert.equal(await page.locator('[data-settings-field="image_analysis_mode"]').count(),0);
    assert.equal(await settingsItems.textContent(),language==='zh'?'• 图片解析已改用 Codex 原生工具':'• Image analysis now uses the built-in Codex tool');
    assert.equal(await page.locator('#restart-notice-title').textContent(),language==='zh'?'请完全退出并重新打开 ChatGPT':'Quit and reopen ChatGPT');
    assert.equal(await inlineConfirmation.textContent(),language==='zh'?'已重启':'Restarted');
    assert.equal(await inlineConfirmation.getAttribute('aria-label'),language==='zh'?'ChatGPT 已重启':'Restarted ChatGPT');
    assert.deepEqual(await pendingPanels(),[],'A one-time migration does not mark the live image target as pending');
    assert.equal(await inlineConfirmation.isEnabled(),true);
    const appearance=await inlineConfirmation.evaluate(node=>{
      const {textDecorationLine,borderTopStyle,borderTopWidth}=getComputedStyle(node);
      return [textDecorationLine,borderTopStyle,borderTopWidth];
    });
    assert.deepEqual(appearance,['none','solid','1px']);
    const [text,action,restore,save,message]=await rects(page,[
      'restart-notice-title','restart-notice-chatgpt','settings-restore','settings-save','settings-inline-feedback'
    ]);
    const footerBox=await footer.boundingBox();
    const padding=await footer.evaluate(node=>parseFloat(getComputedStyle(node).paddingLeft));
    const centerY=box=>box[1]+box[3]/2;
    assert.deepEqual(restore.slice(2),save.slice(2),'Restore and Save have equal dimensions');
    assert(action[3]>=24,'the confirmation has a 24px minimum height');
    assert(Math.abs(text[0]-footerBox.x-padding)<1,'the reminder starts at the left edge of the footer content');
    assert(text[0]+text[2]<=action[0]&&Math.abs(centerY(text)-centerY(action))<1,'the reminder and confirmation share one line');
    assert(message[2]>0&&action[0]+action[2]<=message[0]&&message[0]+message[2]<=restore[0],'the feedback fits between the reminder and Restore');
    assert([action,message,restore].every(box=>Math.abs(centerY(box)-centerY(save))<1),'the footer stays on one line');
    const overflow=await page.locator('#restart-notice-title').evaluate(node=>({
      inline:node.scrollWidth>node.clientWidth,
      block:node.scrollHeight>node.clientHeight,
      ellipsis:getComputedStyle(node).textOverflow
    }));
    assert.equal(overflow.block,false,'the status text never wraps');
    if(width>=640)assert.equal(overflow.inline,false,`the ${language} notice fits at ${width}px`);
    if(overflow.inline)assert.equal(overflow.ellipsis,'ellipsis');
    cases++;
  }
  await page.evaluate(()=>{document.getElementById('settings-message').textContent='';});
  await page.evaluate(()=>{statusData.restart_notice={revision:2,auto_detect_supported:true,items:[{key:'wsl',target:'wsl',scope:'Ubuntu'}]};notice.ingest();});
  assert.equal(await page.locator('#restart-notice-chatgpt').evaluate(node=>node.hidden),true);
  assert(await settingsDot.isHidden()&&await connection.isHidden());
  await page.evaluate(()=>{statusData.restart_notice={revision:3,auto_detect_supported:true,items:[]};notice.ingest();});
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-visible'),'false','backend restart detection removes the badge despite legacy sticky flags');
  assert.equal(await page.locator('#restart-notice').isVisible(),false);
  assert.deepEqual(await pendingPanels(),[]);
  assert.equal(await page.evaluate(()=>calls.length),0,'automatic refresh must not send a manual acknowledgement');cases++;

  await load(page,{data_dir:'warning-priority',active_log_dir:'C:/fixture/active-logs',log_dir:'C:/fixture/new-logs',
    restart_notice:{revision:1,items:[{key:'connection',target:'chatgpt',group:'connection',scope:''}]},provider_warnings:[]});
  const warningHeaderIds=['view-toggle',...headerIds];
  const normalHeader=await rects(page,warningHeaderIds);
  const surface=page.locator('#restart-notice-open');
  const pendingColor=await surface.evaluate(node=>getComputedStyle(node).backgroundColor);
  await page.evaluate(()=>{statusData.provider_warnings=[{provider:'fixture',detail:'Synthetic connection warning'}];notice.ingest();});
  assert.deepEqual(await rects(page,warningHeaderIds),normalHeader,'errors replace the badge without shifting the other controls');
  assert.notEqual(await surface.evaluate(node=>getComputedStyle(node).backgroundColor),pendingColor,'errors have a distinct color');
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-state'),'error');
  assert.equal(await page.locator('#restart-notice-open').textContent(),'接入异常','errors take priority over a pending restart');
  assert((await page.locator('#restart-notice-open').getAttribute('data-hint')).includes('Synthetic connection warning'));
  assert(!(await page.locator('#restart-notice-open').getAttribute('data-hint')).includes('待重启'));
  assert.equal(await page.locator('#notice').evaluate(node=>node.hidden),true);
  for(const language of ['zh','en']) {
    await page.evaluate(language=>{uiI18n.setLanguage(language,{persist:false});notice.render();},language);
    assert.equal(await page.locator('#restart-notice-open').textContent(),language==='en'?'Connection issue':'接入异常');
    assert((await page.locator('#restart-notice-open').getAttribute('data-hint')).includes(language==='en'?'Click to open the log folder':'点击打开日志目录'));
    await page.locator('#restart-notice-open').click();
    assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['/api/open-directory',{path:'C:/fixture/active-logs'}],'open the active log folder, not a pending setting');
    assert.equal(await page.locator('dialog[open]').count(),0,'the warning badge opens logs instead of settings');
    assert.equal(await page.locator('a[href*="connection-diagnostics"]').count(),0);
    cases++;
  }
  await page.evaluate(()=>{uiI18n.setLanguage('zh',{persist:false});statusData.provider_warnings=[];renderConnectionResume();notice.ingest();});
  assert(await connection.isVisible()&&await page.locator('#restart-notice-open').isHidden(),'pending dot survives the error');
  await page.evaluate(()=>notice.acknowledge('connection'));
  assert.equal(await page.locator('#notice').evaluate(node=>node.hidden),true);
  assert.equal(await page.locator('#restart-notice-open').getAttribute('data-visible'),'false');cases++;
  await load(page,{data_dir:'warning-only',restart_notice:{revision:1,items:[]},provider_warnings:[{provider:'fixture',detail:'Warning with no pending restart'}]});
  await page.locator('#restart-notice-open').click();
  assert.equal(await page.locator('#restart-notice').isVisible(),false);
  assert.deepEqual(await page.evaluate(()=>calls.at(-1)),['/api/open-directory',{path:'C:/fixture/logs'}]);cases++;

  await load(page,{data_dir:'retry-fields',capacity_retry_max_retries:15,restart_notice:{revision:1,items:[]}});
  await page.evaluate(()=>document.getElementById('settings-dialog').showModal());
  await go('request-protection');
  const capacityKey=page.locator('#capacity-retry-label');
  const retryOutlines=page.locator('[data-settings-field^="capacity_retry_"].restart-pending-field');
  for(const width of [420,1120])for(const [field,enabled] of [
    ['capacity_retry_max_retries',true],
    ['capacity_retry_delay_seconds',true],
    ['capacity_retry_enabled',true],
    [null,true],
    [null,false],
  ]) {
    await page.setViewportSize({width,height:900});
    await page.evaluate(([field,enabled])=>{
      const item={key:'capacity_retry',target:'chatgpt',group:'settings',scope:''};
      if(field)item.field=field;
      statusData.capacity_retry_enabled=enabled;
      statusData.restart_notice={revision:2,items:[item]};
      notice.ingest();
    },[field,enabled]);
    assert.equal(await capacityKey.evaluate(node=>getComputedStyle(node,'::before').content),'none');
    assert.deepEqual(await pendingPanels(),['request-protection-settings']);
    assert.deepEqual(await retryOutlines.evaluateAll(nodes=>nodes.map(node=>node.dataset.settingsField)),field?[field]:[]);
    if(field)await assertMarkedLine(retryOutlines);
    else await assertPendingOutline(page.locator('[data-settings-field="capacity_retry"]'));
    cases++;
  }
  const countField=page.locator('[data-settings-field="capacity_retry_max_retries"]');
  const setDraft=dirty=>countField.evaluate((node,dirty)=>{
    node.classList.toggle('settings-dirty',dirty);
    renderSettingsTabMarkers(node.closest('dialog'));
  },dirty);
  const blue='rgb(49, 95, 215)';
  await setDraft(true);
  assert.equal(await page.locator('[data-settings-field="capacity_retry"]').evaluate(node=>getComputedStyle(node).outlineStyle),
    'none','a specific edit takes priority over an older reminder for the whole group');
  await assertMarkedLine(countField,blue);
  for(const field of ['capacity_retry_enabled','capacity_retry_delay_seconds','capacity_retry_max_retries']){
    await page.evaluate(field=>notice.adopt({revision:3,items:[{key:'capacity_retry',group:'settings',target:'chatgpt',field}]}),field);
    assert.deepEqual(await ring(pendingTabs),[blue,...yellowRing.slice(1)]);
    assert.equal(await pendingTabs.getAttribute('aria-description'),'有未保存的修改');
    assert.equal(await capacityKey.evaluate(node=>getComputedStyle(node,'::before').content),'none');
    await assertMarkedLine(countField,blue);
    if(field!=='capacity_retry_max_retries')await assertMarkedLine(retryOutlines);
    cases++;
  }
  await setDraft(false);
  assert.deepEqual(await ring(pendingTabs),yellowRing);
  assert.equal(await pendingTabs.getAttribute('aria-description'),'有待重启生效的设置');
  await assertMarkedLine(countField);
  await page.locator('#restart-notice-chatgpt').press('Space');
  assert.equal(await capacityKey.evaluate(node=>getComputedStyle(node,'::before').content),'none');
  assert.deepEqual(await pendingPanels(),[]);
  assert.equal(await retryOutlines.count(),0);cases++;
  console.log(JSON.stringify({restart_notice:'passed',browser_cases:cases}));
}
run().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
