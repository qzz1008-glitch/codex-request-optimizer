/* Isolated browser checks; no live service, application or user profile. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch(_){console.log(JSON.stringify({skipped:'Playwright is not installed'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(process.platform==='win32'&&fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'No browser engine is installed'}));process.exit(0);}
const root=path.join(__dirname,'../packet_inspector/ui'),read=name=>fs.readFileSync(path.join(root,name),'utf8'),app=read('app.js');
const extract=(start,end)=>app.slice(app.indexOf(start),app.indexOf(end,app.indexOf(start)));
const updateLabels={
 zh:{check:'检查更新',install:'立即升级',checking:'正在检查更新',downloading:'正在下载 100%',upgrading:'升级中'},
 en:{check:'Check for updates',install:'Install update',checking:'Checking for updates',downloading:'Download 100%',upgrading:'Updating'},
};
let browser,cases=0;
async function load(tray=false){
 const page=await browser.newPage({viewport:{width:1280,height:900}});
 await page.setContent(read(tray?'tray.html':'index.html').replace(/<script\b(?![^>]*type="application\/json")[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link\b[^>]*>/g,''));
 for(const file of tray?['tray.css','session_ui.css']:['style.css','session_ui.css','sharing.css'])await page.addStyleTag({content:read(file)});
 await page.addScriptTag({content:read('i18n.js')});
 await page.evaluate(()=>{
  window.t=value=>uiI18n.t(value);window.feedback=uiI18n.floatingFeedback();
  const storage=new Map();Object.defineProperty(window,'localStorage',{value:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)}});
  window.feedbackText=(id,value,error=false)=>{const node=document.getElementById(id);uiI18n.text(node,value);node.hidden=!value;node.classList.toggle('error',error);};
 });
 return page;
}
const settle=page=>page.evaluate(()=>new Promise(resolve=>setTimeout(resolve,0)));
const geometry=(page,ids)=>page.evaluate(ids=>ids.map(id=>{const r=document.getElementById(id).getBoundingClientRect();return [r.x,r.y,r.width,r.height];}),ids);
async function noPopup(page){await settle(page);assert.equal(await page.locator('.floating-feedback').evaluate(node=>node.hidden),true,'reviewed feedback must not open a floating notification');}
async function checkDownloadPolling(page){
 const start=Date.now();
 await page.clock.install({time:start});
 await page.clock.pauseAt(start+1000);
 await page.addScriptTag({content:[
  extract('$("settings-dialog").addEventListener("close",','$("ui-theme").addEventListener("click",'),
  extract('function refreshUpdateNotice()', 'action("compression-connect"')
 ].join('\n')});
 await page.evaluate(async()=>{
  window.pollCount=0;
  window.cachedUpdate={state:'downloading',current_version:'1.0.0',download_percent:0};
  window.api=async(path,data)=>{
   if(path!=='/api/updates'||(data&&data.action!=='install'))throw Error('Unexpected update request');
   if(!data){
    pollCount++;
    if(window.holdPoll)await new Promise(resolve=>{window.releasePoll=resolve;});
   }
   return {...cachedUpdate};
  };
  $('settings-dialog').showModal();
  updateStatus={state:'available',current_version:'1.0.0',latest_version:'1.0.1'};
  await performUpdate('install');
 });
 const polls=async ms=>{
  await page.clock.runFor(ms);
  return page.evaluate(()=>{const count=pollCount;pollCount=0;return count;});
 };
 assert.equal(await polls(199),0);
 assert.equal(await polls(801),5,'A visible download polls local status every 200 ms');
 await page.evaluate(()=>{window.holdPoll=true;});
 assert.equal(await polls(800),1,'A pending request skips subsequent ticks');
 await page.evaluate(()=>{window.holdPoll=false;cachedUpdate.download_percent=37;releasePoll();});
 assert.match(await page.locator('#updates-status-text').textContent(),/37%/);
 // Native dialog events run outside the simulated JavaScript clock.
 await page.evaluate(()=>new Promise(resolve=>{
  $('settings-dialog').addEventListener('close',()=>resolve(),{once:true});
  closeSettings();
 }));
 assert.equal(await polls(900),0,'Closing settings stops fast polling');
 assert.equal(await polls(200),1,'Background downloads return to one-second polling');
 await page.evaluate(async()=>{await openSettings();});
 assert.equal(await polls(400),3,'Reopening refreshes immediately and then twice in 400 ms');
 await page.evaluate(()=>{Object.defineProperty(document,'hidden',{value:true,configurable:true});document.dispatchEvent(new Event('visibilitychange'));});
 assert.equal(await polls(1500),0,'A hidden document suspends polling');
 await page.evaluate(()=>{delete document.hidden;document.dispatchEvent(new Event('visibilitychange'));});
 assert.equal(await polls(400),3,'Restoring the window resumes a single fast timer');
 await page.evaluate(()=>{cachedUpdate.state='upgrading';});
 assert.equal(await polls(1199),1,'Finishing the download immediately ends fast polling');
 assert.equal(await polls(1),1,'Installing polls once per second');
 await page.evaluate(()=>{cachedUpdate.state='complete';});
 assert.equal(await polls(3000),1,'A terminal status stops active polling');
 cases++;
 const install=page.locator('#updates-install'),check=page.locator('#updates-check');
 const versionX=()=>page.locator('#updates-versions').evaluate(node=>node.getBoundingClientRect().left);
 for(const language of ['zh','en']){
  await page.evaluate(lang=>{
   uiI18n.setLanguage(lang,{persist:false});
   window.actions=[];
   window.offer={state:'available',current_version:'1.0.0',latest_version:'1.0.1'};
   window.api=async(path,data)=>{
    if(path!=='/api/updates')throw Error('Unexpected request');
    if(data){
     actions.push(data);
     if(data.action==='install')cachedUpdate={...offer,state:'downloading',download_percent:1,cancel_id:'job'};
     if(data.action==='cancel')cachedUpdate={...offer,state:cachedUpdate.state,cancelling:true};
    }
    return {...cachedUpdate};
   };
   updateStatus={...offer};renderUpdates();
   document.getAnimations().filter(a=>a.id==='update-version').forEach(a=>a.finish());
  },language);
  const initial=await versionX();
  const click=()=>install.evaluate(button=>button.click());
  await click();
  assert.equal(await versionX(),initial);
  assert(await install.isEnabled()&&await check.isDisabled());
  assert(await install.locator('rect').isVisible()&&await install.locator('path').isHidden());
  assert.equal(await install.getAttribute('aria-label'),language==='zh'?'中止升级':'Stop update');
  assert.equal(await install.locator('.update-spinner').isVisible(),false);
  if(language==='en'){
   await page.evaluate(()=>{cachedUpdate.state='upgrading';});
   await page.clock.runFor(200);
   assert(await install.isEnabled(),'Preparation remains cancellable while the installer holds a ticket');
  }
  await click();
  assert(await install.isDisabled()&&await check.isDisabled());
  assert.deepEqual(await page.evaluate(()=>actions),[{action:'install'},{action:'cancel',cancel_id:'job'}]);
  await page.evaluate(()=>{cachedUpdate={...offer};});
  await page.clock.runFor(200);
  assert.equal(await page.locator('#updates-status-text').textContent(),language==='zh'?'已中止升级':'Update stopped');
  assert.equal(await versionX(),initial);
  assert(await install.isEnabled()&&await check.isEnabled());
  await page.clock.runFor(1400);
  assert(await page.locator('#updates-notes-open').isVisible());
  await click();
  await page.evaluate(()=>{cachedUpdate={...offer,state:'upgrading'};});
  await page.clock.runFor(200);
  assert(await install.isDisabled()&&await install.locator('.update-spinner').isVisible(),'A sealed installer cannot be stopped');
  await page.evaluate(()=>{cachedUpdate={state:'complete',current_version:'1.0.1'};});
  await page.clock.runFor(1000);
  assert(await install.isHidden());
  cases++;
 }
}
async function run(){
 browser=await chromium.launch({executablePath,headless:true,ignoreDefaultArgs:['--hide-scrollbars']});
 const hints=await load();
 hints.setDefaultTimeout(3500);
 await hints.evaluate(()=>{
  uiI18n.hoverHints();
  document.documentElement.classList.add('desktop-titlebar','desktop-maximized');
  for(const id of ['view-sharing','window-controls'])document.getElementById(id).hidden=false;
  const label=document.createElement('span');
  label.id='clipped-feedback';label.textContent='Short';label.dataset.hintOverflow='';
  label.style.cssText='position:fixed;right:20px;bottom:20px;z-index:200;width:130px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
  document.body.append(label);
 });
 const popup=hints.locator('.hover-hint'),field=hints.locator('#clipped-feedback');
 for(const id of ['settings-open','window-minimize','window-maximize','window-close','updates-repository','updates-check','updates-install']){
  const button=hints.locator('#'+id);
  assert.equal(await button.getAttribute('data-hint'),null,id+' should not repeat its icon label on hover');
  assert(await button.getAttribute('aria-label'),id+' must still have an accessible label');
 }
 assert.equal(await hints.locator('th:has([data-sort="input_tokens"])').getAttribute('data-hint'),null);
 assert.equal(await hints.locator('#trend-range-slider').getAttribute('data-hint'),'滚轮平移，Ctrl + 滚轮缩放');
 for(const id of ['view-records','view-trends','view-sharing']){
  const button=hints.locator('#'+id);
  await button.hover({position:{x:5,y:5}});await popup.waitFor({state:'visible'});
  assert.equal(await popup.textContent(),await button.getAttribute('data-hint'));
  const box=await button.boundingBox(),icon=await button.locator('svg:visible').boundingBox(),tip=await popup.boundingBox();
  assert(tip.y>=box.y+box.height,id+' hint must leave the full button clickable');
  assert(tip.y<=Math.max(box.y+box.height,icon.y+icon.height+12)+1,id+' hint is too far from the visible icon');
  assert(Math.abs(tip.x+tip.width/2-icon.x-icon.width/2)<=1,id+' hint must center on its icon');
  await hints.keyboard.press('Escape');await popup.waitFor({state:'hidden'});
 }
 await field.hover();await hints.waitForTimeout(400);
 assert(await popup.isHidden(),'Fully visible text should not repeat');
 await hints.mouse.move(20,20);
 await field.evaluate(node=>node.textContent='This long label does not fit in the available space');
 await field.hover({position:{x:12,y:6}});await popup.waitFor({state:'visible'});
 assert.equal(await popup.textContent(),await field.textContent());
 const fieldBox=await field.boundingBox(),tipBox=await popup.boundingBox();
 const pointer=await popup.evaluate(node=>parseFloat(node.style.getPropertyValue('--hint-pointer')));
 assert(Math.abs(tipBox.x+pointer-fieldBox.x-12)<=1,'Wide hint should point to the hovered position');
 assert(tipBox.y+tipBox.height<=fieldBox.y&&tipBox.x+tipBox.width<=1280,'Hint fits above a bottom-right label');
 await field.evaluate(node=>node.textContent='Short');
 await popup.waitFor({state:'hidden'});await hints.close();cases++;
 const page=await load();
 await page.addScriptTag({content:[
  "window.$=id=>document.getElementById(id);window.state={status:{version:'1.0.0',entry_port:{pending:false}}};",
  "window.updateStatus=null;window.updateBusy=false;window.settingsSaving=false;window.updateAction='';",
  "window.updateRevision=0;window.updateStatusLoading=false;window.settingsOpening=false;window.compressionSaving=false;window.exitSaving=false;window.connectSaving=false;window.connectChecking=false;",
  "window.firstRunChecking=false;window.refreshStatus=async()=>{};window.loadContextSettings=async()=>{};window.readSettingsDraft=()=>({});",
  "window.statusPollInterval=2000;window.fillSettings=()=>{};window.settingsEditing=false;",
  "window.renderLanguageSelection=()=>{};window.renderThemeSelection=()=>{};",
  "window.renderConnectionActions=()=>{};window.updateSettingsSaveState=()=>{};",
  "window.closeLevelPicker=()=>{};window.discardSettingsDraft=()=>setSettingsMessage('');",
  "window.fail=error=>{throw error;};",
  "function el(tag,cls,value){const node=document.createElement(tag);node.className=cls;node.textContent=value;return node;}",
  extract('function showLoading(','function setText('),
  extract('function renderListLoading(','function renderTokenSortLoading('),
  app.match(/^function setText\(.*$/m)[0],
  extract('function motionEnabled(','function renderWindowState('),
  extract('let serverList=null;', 'async function detectServers('),
  extract('function renderUpdates(','async function selectPacket('),
  app.match(/^function action\(.*$/m)[0],
  app.match(/^action\("updates-(?:check|install|notes-open|versions)",.*$/gm).join('\n'),
  extract('globalThis.InspectorRestartNotice = {','\nconst $ ='),
  "window.restartNotices=InspectorRestartNotice.create({status:()=>state.status,request:async()=>{},openSettings:async()=>{}});",
  extract('function setSettingsMessage(','function updateSettingsSaveState('),
  extract('function finishSettingsSave()','async function saveSettings()'),
  extract('function closeSettings()','const openImagePreview='),
  extract('function message(','function fail(')
 ].join('\n')});
 await page.evaluate(()=>document.getElementById('settings-dialog').showModal());
 const updates=page.locator('#general-settings > #updates-settings');
 const checkButton=updates.locator('#updates-check'),installButton=updates.locator('#updates-install');
 const notesLink=updates.locator('#updates-notes-open'),notesDialog=page.locator('#updates-notes-dialog');
 const installedLink=updates.locator('#updates-versions'),archive=notesDialog.locator('#updates-notes-archive');
 const repositoryLink=updates.locator('#updates-repository');
 const feedback=updates.locator('#updates-message'),controls=updates.locator('.updates-controls');
 const updateLayout=['updates-repository','settings-dialog','settings-save','settings-restore'];
 const checkUpdateAlignment=async()=>{
  const offsets=await updates.evaluate(row=>{
   const caption=row.querySelector('.settings-caption').getBoundingClientRect();
   const controls=row.querySelector('.settings-controls').getBoundingClientRect();
   if(controls.left<caption.right)return [];
   return [...row.querySelectorAll('#updates-versions,#updates-message,button')].filter(el=>!el.hidden).map(el=>{
    const rect=el.getBoundingClientRect();
    return {id:el.id,offset:(rect.top+rect.bottom-caption.top-caption.bottom)/2};
   });
  });
  for(const {id,offset} of offsets)assert(Math.abs(offset)<1,id+' centers on the full software version caption');
 };
 assert.equal(await updates.locator('button').count(),4);
 await page.evaluate(()=>{document.documentElement.dataset.clientAnimations='false';});
 for(const width of [320,480,500,740,1120,1600]){await page.setViewportSize({width,height:900});
 for(const language of ['zh','en']){
  await page.evaluate(language=>{uiI18n.setLanguage(language,{persist:false});updateStatus={state:'idle',current_version:'1.0.0'};renderUpdates();},language);
  assert.equal(await updates.locator('.settings-key').textContent(),language==='zh'?'软件版本':'Software version');
  assert.equal(await installedLink.textContent(),'1.0.0');
  assert.equal(await installedLink.getAttribute('aria-label'),language==='zh'?'查看 1.0.0 的更新内容':'View release notes for 1.0.0');
  assert.equal(await installButton.isVisible(),false);
  assert.equal(await notesLink.isVisible(),false);
  assert.equal(await updates.locator('.settings-note').count(),0);
  assert.equal(await checkButton.getAttribute('aria-describedby'),null);
  for(const [button,label] of [[checkButton,updateLabels[language].check],[installButton,updateLabels[language].install]]){
   assert.equal((await button.textContent()).trim(),'','The controls use icons only');
    assert.equal(await button.getAttribute('data-hint'),null);
   assert.equal(await button.getAttribute('aria-label'),label);
   assert.equal(await button.locator('svg').getAttribute('aria-hidden'),'true');
  }
  assert(await checkButton.locator('svg').evaluate(icon=>icon.getBBox().width>0),'The refresh icon renders');
  const [keyFont,versionFont,latestFont,hintFont,statusFont]=await page.evaluate(()=>[
   '#updates-settings .settings-key','#updates-versions','#updates-notes-open','#startup-hint','#updates-message'
  ].map(selector=>{
   const {fontFamily,fontSize,fontWeight,lineHeight}=getComputedStyle(document.querySelector(selector));
   return {fontFamily,fontSize,fontWeight,lineHeight};
  }));
  assert.deepEqual(versionFont,keyFont,'The installed version matches the software version caption');
  assert.deepEqual(latestFont,versionFont,'Both version links use the same typography');
  assert.deepEqual(statusFont,hintFont,'The update status uses the settings hint typography');
  const before=await geometry(page,['updates-check',...updateLayout]);
  const [button,repository]=before;
  const [current]=await geometry(page,['updates-versions']);
  const [languageToggle]=await geometry(page,['language-toggle']);
  assert.equal(button[0]+button[2],languageToggle[0]+languageToggle[2],'Update actions align with the other controls on the right');
  await checkUpdateAlignment();
  assert(Math.abs(button[0]-current[0]-current[2]-6)<=1,'The check icon follows the current version');
  const title=await updates.locator('.settings-key').boundingBox();
  assert(Math.abs(repository[0]-title.x-title.width-4)<=1,'The GitHub link follows the software version title');
  assert(Math.abs(repository[1]+repository[3]/2-title.y-title.height/2)<1,'The GitHub link centers on the title');
  assert(repository[2]>=24&&repository[3]>=24,'The GitHub link keeps a usable hit target');
  assert.equal(await repositoryLink.getAttribute('href'),'https://github.com/qzz1008-glitch/codex-request-optimizer');
  assert.equal(await repositoryLink.getAttribute('aria-label'),language==='zh'?'GitHub 仓库':'GitHub repository');
  const logo=await repositoryLink.locator('svg').boundingBox();
  assert.deepEqual([logo.width,logo.height],[16,16]);
  let offeredLeft;
  for(const status of ['checking','current','available','downloading','upgrading','complete','error']){
   await page.evaluate(status=>{
    const result={state:status,current_version:'1.0.0',latest_version:'1.1.0',download_percent:100,error:'Synthetic update error '.repeat(30)};
    if(status==='current'){
     manualUpdateCheck={};
     Object.assign(result,{latest_version:'1.0.0',manually_confirmed_version:'1.0.0'});
    }
    receiveUpdateStatus(result);
    renderUpdates();
   },status);
   const checking=status==='checking',installing=['downloading','upgrading'].includes(status);
   const busy=checking||installing;
   const hasInstall=status==='available'||installing;
   assert.equal(await checkButton.isDisabled(),busy);
   assert.equal(await checkButton.getAttribute('aria-busy'),String(checking));
   assert.equal(await checkButton.locator('.update-spinner').isVisible(),checking);
   assert.equal(await installButton.isVisible(),hasInstall);
   assert.deepEqual(await geometry(page,['updates-check',...updateLayout]),before,
    'Check stays fixed at the right edge across all update states');
   assert.equal(await notesLink.isVisible(),status==='available');
   assert.equal(await notesLink.textContent(),status==='available'?'1.1.0':'');
   assert(await repositoryLink.isVisible());
   await checkUpdateAlignment();
   assert.equal(await installButton.getAttribute('aria-busy'),String(installing));
   if(hasInstall)assert.equal(await installButton.isDisabled(),installing);
   assert.equal(await installButton.locator('.update-spinner').isVisible(),installing);
   await noPopup(page);
   const hasFeedback=status!=='complete';
   assert.equal(await feedback.isVisible(),hasFeedback);
   const feedbackText=(await feedback.textContent()).trim();
   assert.equal(await feedback.getAttribute('title'),null);
   assert.equal(await feedback.getAttribute('data-hint-overflow'),'','Only clipped feedback needs a hint');
   const [version,result]=await geometry(page,hasFeedback?['updates-versions','updates-message']:['updates-versions']);
   if(status==='available')offeredLeft=version[0];
   if(installing)assert.equal(version[0],offeredLeft,`No version movement on ${status} in ${language} at ${width}px`);
   assert.deepEqual(version.slice(1),current.slice(1),'The version stays on the same line when feedback appears');
   if(!hasFeedback){
    assert.equal(feedbackText,'','Completion clears the status text and tooltip');
    continue;
   }
   const textGap=result[0]-(version[0]+version[2]);
   assert(Math.abs(textGap-6)<=1,'Update feedback follows the version');
   assert(Math.abs(result[1]+result[3]/2-version[1]-version[3]/2)<=1);
   if(busy){
    const context=language+' '+status+' at '+width+'px';
    assert.equal(feedbackText,updateLabels[language][status],context);
    assert(await feedback.evaluate(node=>node.scrollWidth<=node.clientWidth&&
      node.parentElement.scrollWidth<=node.parentElement.clientWidth&&getComputedStyle(node).textOverflow!=='ellipsis'),
      context+' shows all progress text without truncation or horizontal scrolling');
   }
   if(hasInstall){
    const [install,check]=await geometry(page,['updates-install','updates-check']);
    assert(Math.abs(check[0]-install[0]-install[2]-6)<=1,'Install sits immediately to the left of Check');
    assert.deepEqual(install.slice(1),check.slice(1),'Both update buttons have the same size and vertical position');
    assert(await installButton.evaluate(node=>node.nextElementSibling?.id==='updates-check'),
      'The tab order follows the visible update actions');
   }
   if(status==='available'){
    assert(await installButton.locator('svg').evaluate(icon=>icon.getBBox().width>0),'The upgrade icon renders');
    assert.equal(await installButton.locator('svg circle').count(),0,'The upgrade icon has no outer ring');
    assert.equal(await notesLink.getAttribute('aria-label'),language==='zh'?'查看 1.1.0 的更新内容':'View release notes for 1.1.0');
    assert.equal(await updates.getByText(language==='zh'?'更新内容':'Release notes',{exact:true}).count(),0);
    const [prefix,notes]=await geometry(page,['updates-status-text','updates-notes-open']);
    assert(Math.abs(notes[0]-prefix[0]-prefix[2])<=4,'The clickable version follows the latest version label');
    assert(await notesLink.evaluate(node=>{
     const {borderTopWidth,backgroundColor}=getComputedStyle(node);
     return borderTopWidth==='0px'&&backgroundColor==='rgba(0, 0, 0, 0)';
    }),'The latest version looks like clickable text');
    assert(await controls.evaluate(node=>{
     const {left,right}=node.getBoundingClientRect(),notes=node.querySelector('#updates-notes-open');
     const priorScroll=node.scrollLeft;
     node.scrollLeft+=notes.getBoundingClientRect().right-right;
     const bounds=notes.getBoundingClientRect();
     node.scrollLeft=priorScroll;
     return bounds.left>=left-1&&bounds.right<=right+1;
    }),'The latest version can scroll into view on a narrow row');
   }
   if(status==='current'){
    assert.equal(feedbackText,language==='zh'?'已是最新版本':'You are up to date');
    const {scrollWidth,clientWidth}=await feedback.evaluate(node=>({scrollWidth:node.scrollWidth,clientWidth:node.clientWidth}));
    assert.equal(scrollWidth,clientWidth,`The ${language} up-to-date message fits at ${width}px`);
   }
   if(width>=1120)assert(await controls.evaluate(node=>node.scrollWidth===node.clientWidth),'The desktop update row fits without scrolling');
  }
  const positions=await page.evaluate(()=>{
   const show=(state,download_percent,latest_version)=>{
    updateStatus={state,current_version:'1.0.0',download_percent,latest_version};
    renderUpdates();
    return $('updates-versions').getBoundingClientRect().left;
   };
   const offered=show('available',undefined,'1.12.103');
   const active=[0,1,9,10,37,99,100,undefined].map(percent=>show('downloading',percent));
   active.push(show('upgrading'));
   return {offered,active,complete:show('complete')};
  });
  assert(positions.active.every(x=>x===positions.offered),`The version stays at the available-update position through installation in ${language} at ${width}px`);
  assert.equal(positions.complete,current[0],'Completion releases the progress space');
  if(width===320){
   await page.evaluate(()=>{updateStatus={state:'idle',current_version:'1.0.0-'+'prerelease'.repeat(10)};renderUpdates();});
   assert(await controls.evaluate(node=>node.scrollWidth===node.clientWidth),'A long version leaves room for both icons');
  }
  cases++;
 }}
 const touch=await page.context().newCDPSession(page);
 await touch.send('Emulation.setTouchEmulationEnabled',{enabled:true});
 await page.setViewportSize({width:320,height:900});
 for(const language of ['zh','en'])for(const status of ['downloading','upgrading']){
  await page.evaluate(({language,status})=>{
   uiI18n.setLanguage(language,{persist:false});
   if(status==='downloading'){
    updateStatus={state:'available',current_version:'1.10.100',latest_version:'1.10.101'};renderUpdates();
   }
   updateStatus={state:status,current_version:'1.10.100',download_percent:100};renderUpdates();
  },{language,status});
  assert.equal((await installButton.boundingBox()).width,44);
  assert(await controls.evaluate(node=>node.scrollWidth===node.clientWidth),'Touch buttons leave room for the full upgrade status');
 }
 await touch.send('Emulation.setTouchEmulationEnabled',{enabled:false});
 await touch.detach();
 await page.setViewportSize({width:1600,height:900});cases++;
 const slides=await page.evaluate(()=>{
  const version=$('updates-versions'),group=version.parentElement,check=$('updates-check');
  const position=()=>[version.getBoundingClientRect().left,check.getBoundingClientRect().left];
  const show=state=>{
   const result={state,current_version:'1.0.0',latest_version:'1.1.0'};
   if(state==='current'){
    manualUpdateCheck={};
    Object.assign(result,{latest_version:'1.0.0',manually_confirmed_version:'1.0.0'});
   }
   receiveUpdateStatus(result);renderUpdates();
  };
  show('idle');
  const reduced=group.getAnimations().length;
  document.documentElement.dataset.clientAnimations='true';
  const moves=['checking','current','idle','available','idle'].map(state=>{
   const prior=position();
   show(state);
   const animation=group.getAnimations().find(a=>a.id==='update-version');
   if(!animation)throw Error('Missing version slide for '+state);
   animation.pause();animation.currentTime=0;
   const start=position();
   animation.currentTime=animation.effect.getTiming().duration/2;
   const mid=position();
   animation.finish();
   return {state,prior,start,mid,end:position()};
  });
  delete document.documentElement.dataset.clientAnimations;
  return {reduced,moves};
 });
 assert.equal(slides.reduced,0,'Reduced motion changes the update row immediately');
 for(const {state,prior,start,mid,end} of slides.moves){
  assert(Math.abs(prior[0]-start[0])<1,'No jump at the start of '+state);
  assert((mid[0]-start[0])*(end[0]-mid[0])>0,'The installed version slides continuously during '+state);
  assert([start,mid,end].every(point=>point[1]===prior[1]),'Refresh stays fixed during '+state);
  cases++;
 }
 await page.evaluate(()=>closeSettings());
 for(const language of ['zh','en']){
  await page.evaluate(async language=>{
   uiI18n.setLanguage(language,{persist:false});updateStatus=null;
   window.updateRequests=[];window.cachedUpdate={state:'idle',current_version:'1.0.0'};
   $('recent-release-notes').textContent=JSON.stringify([
    {version:'1.0.0',zh:'已安装版本\n\n### 压缩对比\n\n| 格式 | 大小 |\n|---|---:|\n| `WebP` | **50 KB** |',en:'Installed version'},
    ...[9,8,7,6].map(n=>({version:'0.9.'+n,zh:'上个版本\n\n'.repeat(10),en:'Previous release\n\n'.repeat(10)})),
   ]);
   window.api=async(path,data)=>{
    if(path!=='/api/updates')throw Error('Unexpected request: '+path);
    updateRequests.push(data?.action||'status');
    if(data?.action==='check'&&cachedUpdate.current_version==='1.1.0'){
     cachedUpdate={...cachedUpdate,state:'checking'};
     return {...cachedUpdate};
    }
    if(data?.action==='check')cachedUpdate={state:'available',current_version:'1.0.0',latest_version:'1.1.0',release_notes:[
     {version:'1.1.0',zh:'这个版本的说明\n\n'.repeat(30)+'- **优化** <img src=x>',en:'Notes for this version\n\n'.repeat(30)+'- **Improved** <img src=x>'},
     {version:'1.0.5',en:'Earlier version notes'},
    ]};
    if(data?.action==='install')cachedUpdate.state='downloading';
    return {...cachedUpdate};
   };
   await openSettings();
  },language);
  assert.equal(await feedback.isVisible(),false,'unchecked settings show only the current version and check icon');
  await page.context().setOffline(true);
  await installedLink.press('Enter');
  assert(await notesDialog.getByText(language==='zh'?'已安装版本':'Installed version').isVisible());
  const bundled=['v1.0.0','v0.9.9','v0.9.8','v0.9.7','v0.9.6'];
  assert.deepEqual(await notesDialog.locator('nav a[data-version]').allTextContents(),bundled);
  assert.equal(await notesDialog.locator('.update-new-badge').count(),0);
  assert.equal((await notesDialog.boundingBox()).height,600);
  assert(await archive.isVisible());
  if(language==='zh'){
   assert.equal(await notesDialog.locator('h4').textContent(),'压缩对比');
   assert.deepEqual(await notesDialog.locator('th').allTextContents(),['格式','大小']);
   assert.equal(await notesDialog.locator('td code').textContent(),'WebP');
   assert.equal(await notesDialog.locator('td strong').textContent(),'50 KB');
  }
  assert.equal(await archive.innerText(),language==='zh'?'更多':'More');
  assert.equal(await archive.getAttribute('aria-label'),language==='zh'?'更多版本（GitHub）':'More releases on GitHub');
  assert(await archive.evaluate(link=>!link.matches('[data-hint],[data-hint-overflow],[title]')),'More has no hover hint');
  assert.equal(await archive.getAttribute('href'),'https://github.com/qzz1008-glitch/codex-request-optimizer/releases');
  assert.equal(await archive.getAttribute('target'),'_blank');
  assert.equal(await notesDialog.locator('.dialog-heading a').count(),0);
  const versions=notesDialog.locator('#updates-notes-versions');
  const lastBox=await versions.locator('a').last().boundingBox(),moreBox=await archive.boundingBox();
  assert(moreBox.y>=lastBox.y+lastBox.height&&moreBox.x===lastBox.x&&moreBox.width===lastBox.width,
    'More follows the last version and aligns with the version links');
  assert(await archive.evaluate(link=>{
   let external=false;
   link.addEventListener('click',event=>{external=!event.defaultPrevented;event.preventDefault();},{once:true});
   link.click();
   return external&&!link.hasAttribute('aria-current');
  }),'In-page version navigation leaves the GitHub link alone');
  assert.deepEqual(await page.evaluate(()=>updateRequests),['status'],'Opening bundled notes sends no requests');
  await page.keyboard.press('Escape');
  await page.context().setOffline(false);
  assert(await installedLink.evaluate(node=>node===document.activeElement));
  assert.equal(await feedback.isVisible(),false);cases++;
  assert.equal(await checkButton.isDisabled(),false);
  assert.equal(await installButton.isVisible(),false);
  await page.evaluate(()=>performUpdate('install'));
  assert.deepEqual(await page.evaluate(()=>updateRequests.filter(action=>action!=='status')),[]);
  await checkButton.press('Space');
  await page.waitForFunction(()=>updateStatus?.state==='available'&&!updateBusy);
  assert(await installButton.isVisible());
  assert.equal(await checkButton.isDisabled(),false);
  assert.deepEqual(await page.evaluate(()=>updateRequests.filter(action=>action!=='status')),['check']);cases++;
  const notesLabel=language==='zh'?'更新内容':'Release notes';
  assert.equal(await notesLink.textContent(),'1.1.0');
  assert.equal(await notesDialog.isVisible(),false);
  await controls.evaluate(node=>Promise.all(node.getAnimations({subtree:true}).filter(a=>a.id==='update-version').map(a=>a.finished.catch(()=>{}))));
  await notesLink.press('Enter');
  await notesDialog.waitFor({state:'visible'});
  assert.equal(await page.getByRole('dialog',{name:notesLabel,exact:true}).count(),1);
  const merged=['v1.1.0','v1.0.5',...bundled];
  assert.deepEqual(await notesDialog.locator('section h3').allTextContents(),merged);
  assert.equal(await notesDialog.locator('section').first().locator('strong').textContent(),language==='zh'?'优化':'Improved');
  assert.equal(await notesDialog.locator('img').count(),0,'External Markdown is rendered as text');
  assert((await notesDialog.textContent()).includes(language==='zh'?'此版本未提供当前语言的更新内容':'Earlier version notes'));
  const closeNotes=notesDialog.getByRole('button',{name:language==='zh'?'关闭':'Close',exact:true});
  const navigation=notesDialog.getByRole('navigation',{name:language==='zh'?'版本导航':'Version navigation'});
  const firstVersion=navigation.getByRole('link',{name:'v1.1.0'}),earlierVersion=navigation.getByRole('link',{name:'v0.9.6'});
  const scroller=notesDialog.getByRole('region',{name:language==='zh'?'版本说明':'Version notes'});
  const versionLabels=navigation.locator('.update-version-label'),badges=navigation.locator('.update-new-badge');
  const badge=language==='zh'?'新':'New';
  assert.deepEqual(await versionLabels.allTextContents(),merged);
  assert.deepEqual(await badges.allTextContents(),[badge,badge]);
  assert(await versionLabels.evaluateAll(labels=>labels.every(label=>{
   const style=getComputedStyle(label);
   return Number(style.fontWeight)>=600&&style.fontVariantNumeric.includes('tabular-nums');
  })),'Selected and unselected versions use semibold tabular numbers');
  assert.equal(await firstVersion.getAttribute('aria-current'),'location');
  const navBox=await navigation.boundingBox(),contentBox=await scroller.boundingBox();
  assert(navBox.x+navBox.width<contentBox.x,'The version links are left of the release notes');
  assert(await closeNotes.evaluate(node=>node===document.activeElement));
  const smooth=language==='zh';
  await page.emulateMedia({reducedMotion:smooth?'no-preference':'reduce'});
  const scrollEnd=await scroller.evaluate(node=>{
   window.notesScrollOffsets=[];
   node.onscroll=()=>window.notesScrollOffsets.push(node.scrollTop);
   return node.scrollHeight-node.clientHeight;
  });
  assert(scrollEnd>0);
  const hash=await page.evaluate(()=>location.hash);
  await earlierVersion.press('Enter');
  assert.equal(await earlierVersion.getAttribute('aria-current'),'location');
  assert.equal(await page.evaluate(()=>location.hash),hash);
  const target=notesDialog.getByRole('region',{name:'v0.9.6'});
  await page.waitForFunction(()=>Math.abs($('updates-notes-content').scrollTop-
   ($('updates-notes-content').scrollHeight-$('updates-notes-content').clientHeight))<=1);
  await page.waitForFunction(id=>document.activeElement.id===id,await target.getAttribute('id'));
  assert.equal(await page.evaluate(end=>window.notesScrollOffsets.some(offset=>offset>1&&offset<end-1),scrollEnd),smooth);
  assert((await target.boundingBox()).y<contentBox.y+contentBox.height,'The earlier version is visible after selecting it');
  await firstVersion.click();
  assert.equal(await firstVersion.getAttribute('aria-current'),'location');
  await page.waitForFunction(()=>$('updates-notes-content').scrollTop===0);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.keyboard.press('Escape');
  assert.equal(await notesDialog.isVisible(),false);
  assert(await notesLink.evaluate(node=>node===document.activeElement));
  await notesLink.click();
  await closeNotes.click();
  assert.equal(await notesDialog.isVisible(),false);
  assert.equal(await page.locator('#settings-dialog').isVisible(),true);cases++;
  if(language==='zh'){
   await page.setViewportSize({width:360,height:520});
   await notesLink.press('Space');
   await notesDialog.waitFor({state:'visible'});
   const mobileNav=await navigation.boundingBox(),mobileContent=await scroller.boundingBox();
   assert(mobileNav.y+mobileNav.height<mobileContent.y,'The version links are above the notes on narrow screens');
   assert(await scroller.evaluate(node=>node.scrollHeight>node.clientHeight));
   await scroller.press('End');
   await page.waitForFunction(()=>document.getElementById('updates-notes-content').scrollTop>0);
   await page.waitForFunction(()=>document.querySelector('#updates-notes-navigation [aria-current]').textContent==='v0.9.6');
   const more=await archive.boundingBox(),strip=await versions.boundingBox();
   assert(more.x>=strip.x+strip.width&&more.x+more.width<=mobileNav.x+mobileNav.width+1,
     'More remains visible beside the horizontally scrolling versions');
   const box=await notesDialog.boundingBox();
   assert(box.x>=0&&box.x+box.width<=360&&box.y>=0&&box.y+box.height<=520);
   await page.keyboard.press('Escape');
   await page.setViewportSize({width:1600,height:900});cases++;
  }
  for(let reopen=0;reopen<2;reopen++){
   await page.evaluate(async()=>{closeSettings();await openSettings();});
   assert(await feedback.isVisible(),'an available update remains visible after reopening settings');
   assert(await notesLink.isVisible());
   assert.equal(await notesLink.textContent(),'1.1.0');
   assert(await installButton.isVisible());
   assert.equal(await installButton.isDisabled(),false);
   assert.equal(await page.evaluate(()=>updateRequests.filter(action=>action==='check').length),1,'reopening reads cached status without another release check');cases++;
  }
  await page.evaluate(()=>{updateStatus={state:'checking',current_version:'1.0.0'};renderUpdates({animate:false});});
  await installedLink.click();
  const selectedVersion=navigation.locator('[aria-current]');
  assert.deepEqual(await versionLabels.allTextContents(),bundled);
  await page.evaluate(async()=>{
   cachedUpdate={state:'available',current_version:'1.0.0',latest_version:'1.0.3',release_notes:
    [2,3,0,1,2].map(n=>({version:'1.0.'+n,zh:'来自 GitHub 的版本说明',en:'Release notes from GitHub'}))};
   await loadUpdates();
  });
  const newVersions=['v1.0.3','v1.0.2','v1.0.1'];
  for(const entry of ['background','latest','installed']){
   if(entry!=='background')await (entry==='latest'?notesLink:installedLink).click();
   assert.deepEqual(await versionLabels.allTextContents(),[...newVersions,...bundled]);
   assert.deepEqual(await navigation.locator('a:has(.update-new-badge) .update-version-label').allTextContents(),newVersions);
   assert.deepEqual(await badges.allTextContents(),[badge,badge,badge]);
   assert.deepEqual(await notesDialog.locator('section h3').allTextContents(),[...newVersions,...bundled]);
   assert(await notesDialog.getByText(language==='zh'?'已安装版本':'Installed version').isVisible());
   const selected=entry==='latest'?'1.0.3':'1.0.0';
   assert.equal(await selectedVersion.getAttribute('data-version'),selected);
   const selectedBox=await notesDialog.getByRole('region',{name:'v'+selected,exact:true}).boundingBox();
   assert(Math.abs(selectedBox.y-(await scroller.boundingBox()).y-2)<=1);
   await page.keyboard.press('Escape');cases++;
  }
  await page.evaluate(()=>{
   updateStatus={state:'available',current_version:'1.0.0',latest_version:'1.0.25',release_notes:
    Array.from({length:25},(_,i)=>({version:'1.0.'+(i+1),zh:'更新',en:'Update'}))};
   renderUpdates({animate:false});
  });
  await installedLink.click();
  assert(await versions.evaluate(node=>node.scrollTop>0),'The selected release scrolls into view in a long list');
  await page.mouse.move(0,0); // Compare the scrollbars with none of their thumbs hovered.
  const [mainBar,versionsBar,contentBar]=await page.evaluate(()=>
   ['packet-list','updates-notes-versions','updates-notes-content'].map(id=>{
    const node=$(id),thumb=getComputedStyle(node,'::-webkit-scrollbar-thumb');
    return [getComputedStyle(node,'::-webkit-scrollbar').width,thumb.borderLeftWidth,thumb.backgroundColor,
     thumb.backgroundClip,thumb.borderRadius,getComputedStyle(node,'::-webkit-scrollbar-button').display,
     getComputedStyle(node).scrollbarGutter];
   }));
  assert.equal(mainBar[0],'10px');
  assert.deepEqual(versionsBar,mainBar);
  assert.deepEqual(contentBar,mainBar);
  assert(await versions.evaluate(node=>node.clientWidth===node.nextElementSibling.clientWidth &&
   [...node.querySelectorAll('.update-version-label')].every(label=>{
    const range=document.createRange();
    range.selectNodeContents(label);
    return range.getClientRects().length===1;
   })),'The scrollbar leaves version numbers on one line and aligned with More');
  const pinned=await archive.boundingBox(),longNav=await navigation.boundingBox();
  assert(pinned.y+pinned.height<=longNav.y+longNav.height+1,'More fits inside the version column');
  await versions.evaluate(node=>{node.scrollTop=0;});
  assert.deepEqual(await archive.boundingBox(),pinned,'Scrolling the version list keeps More visible');
  await page.keyboard.press('Escape');cases++;
  await page.evaluate(async()=>{
   closeSettings();updateStatus=null;updateRequests.length=0;
   cachedUpdate={state:'available',current_version:'1.0.0',latest_version:'1.0.10'};
   await openSettings();
  });
  assert(await feedback.isVisible(),'a background release result is visible on opening settings');
  assert.equal(await notesLink.textContent(),'1.0.10');
  assert.deepEqual(await page.evaluate(()=>updateRequests),['status']);
  assert(await installButton.isVisible());cases++;
  await notesLink.click();
  assert((await notesDialog.textContent()).includes(language==='zh'?'暂无更新内容，可重新检查更新':'Check for updates again to load release notes'));
  assert.deepEqual(await versionLabels.allTextContents(),['v1.0.10',...bundled]);
  assert.deepEqual(await badges.allTextContents(),[badge]);
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(()=>updateRequests),['status'],'The dialog reads the cached release notes');
  await page.evaluate(()=>{
   receiveUpdateStatus({...cachedUpdate,release_notes_complete:false,release_notes:[
    {version:'1.0.3',zh:'部分记录',en:'Partial history'},{version:'1.0.10',zh:'最新记录',en:'Latest entry'},
   ]});
  });
  await installedLink.click();
  assert.deepEqual(await versionLabels.allTextContents(),['v1.0.10','v1.0.3',...bundled]);
  assert.deepEqual(await badges.allTextContents(),[badge,badge]);
  assert((await notesDialog.locator('section').first().textContent()).includes(language==='zh'?'部分版本的更新内容暂不可用':'Release notes for some versions are temporarily unavailable'));
  await page.keyboard.press('Escape');cases++;
  await page.evaluate(()=>{updateStatus={...cachedUpdate,state:'checking',periodic_check:true};renderUpdates();});
  assert(await notesLink.isVisible(),'Background checks keep the cached latest version clickable');
  assert.equal(await notesLink.textContent(),'1.0.10');
  await page.evaluate(()=>{updateStatus.latest_version=updateStatus.current_version;renderUpdates();});
  assert.equal(await notesLink.isVisible(),false,'A background check never links the installed version');
  await page.evaluate(()=>{updateStatus={...cachedUpdate};renderUpdates();});
  await page.evaluate(async()=>{
   const request=window.api;
   window.api=async()=>{throw Error('offline');};
   try {await loadUpdates();await performUpdate('check');}
   finally {window.api=request;}
  });
  assert((await feedback.textContent()).includes('1.0.10'),'failed checks leave the previously displayed version');
  assert(await checkButton.isEnabled());
  await noPopup(page);cases++;
  await checkButton.click();
  await page.waitForFunction(()=>updateRequests.filter(action=>action==='check').length===1&&!updateBusy);
  assert(await installButton.isVisible());
  await installButton.click();
  await page.waitForFunction(()=>updateStatus?.state==='downloading'&&!updateBusy);
  assert.deepEqual(await page.evaluate(()=>updateRequests.filter(action=>action!=='status')),['check','install']);
  assert.equal(await checkButton.isDisabled(),true);
  assert.equal(await installButton.getAttribute('aria-busy'),'true');
  assert.equal(await installButton.isDisabled(),true);
  assert.equal((await feedback.textContent()).trim(),language==='zh'?'正在下载并校验':'Downloading',
    'Older relays without download progress keep their generic status');
  for(const percent of [0,37,37,100]){
   await page.evaluate(async value=>{cachedUpdate.download_percent=value;await loadUpdates();},percent);
   assert.equal((await feedback.textContent()).trim(),(language==='zh'?'正在下载 ':'Download ')+percent+'%');
  }
  await page.evaluate(async()=>{cachedUpdate={state:'idle',current_version:'1.1.0'};await loadUpdates();});
  assert.equal(await updates.locator('#updates-versions').textContent(),'1.1.0');
  assert(await checkButton.isEnabled());
  assert(await installButton.isHidden());
  assert(await notesLink.isHidden());
  assert(await feedback.isHidden());
  assert.equal(await updates.locator('.update-spinner:visible').count(),0);
  await page.evaluate(async()=>{cachedUpdate={state:'upgrading',current_version:'1.0.0'};await loadUpdates();});
  assert.equal((await feedback.textContent()).trim(),updateLabels[language].upgrading);
  await page.evaluate(async()=>{cachedUpdate={state:'complete',current_version:'1.1.0'};await loadUpdates();});
  assert.equal(await feedback.isVisible(),false);
  assert.equal(await updates.locator('#updates-versions').textContent(),'1.1.0');
  assert.equal(await checkButton.isDisabled(),false);
  assert.equal(await installButton.isVisible(),false);cases++;
  await page.evaluate(async()=>{closeSettings();cachedUpdate={state:'current',current_version:'1.1.0',latest_version:'1.1.0'};updateStatus=null;await openSettings();});
  assert.equal(await feedback.isVisible(),false,'a background up-to-date result is hidden when settings open');
  assert.equal((await feedback.textContent()).trim(),'');
  assert.equal(await checkButton.isDisabled(),false);
  assert.equal(await installButton.isVisible(),false);
  await checkButton.click();
  await page.waitForFunction(()=>updateStatus?.state==='checking'&&!updateBusy);
  await page.evaluate(async()=>{
   cachedUpdate={...cachedUpdate,state:'current',manually_confirmed_version:'1.1.0',checked:1};
   await loadUpdates();
  });
  assert(await feedback.isVisible(),'a manual up-to-date result is visible after polling');
  assert.equal((await feedback.textContent()).trim(),language==='zh'?'已是最新版本':'You are up to date');
  assert.equal(await checkButton.isDisabled(),false);
  assert.equal(await installButton.isVisible(),false);cases++;
  const confirmationTimer=await page.evaluate(()=>manualUpdateCheck.timer);
  await page.evaluate(async()=>{renderUpdates();await loadUpdates();});
  assert.equal(await page.evaluate(()=>manualUpdateCheck.timer),confirmationTimer,'Polling does not extend a confirmation');
  await feedback.waitFor({state:'hidden',timeout:5000});
  await page.evaluate(()=>loadUpdates());
  assert(await feedback.isHidden(),'The cached manual result stays hidden after the timeout');cases++;
  const finishCheck=()=>page.evaluate(async()=>{
   cachedUpdate={...cachedUpdate,state:'current',checked:cachedUpdate.checked+1};
   await loadUpdates();
  });
  await checkButton.click();
  await finishCheck();
  assert(await feedback.isVisible(),'Another manual check shows a fresh confirmation');
  await page.evaluate(async()=>{closeSettings();await openSettings();});
  assert(await feedback.isHidden(),'Closing settings dismisses the confirmation immediately');cases++;
  await checkButton.click();
  await page.evaluate(async()=>{closeSettings();await openSettings();});
  await finishCheck();
  assert(await feedback.isHidden(),'A check finishing after the dialog closed cannot revive the confirmation');cases++;
  await checkButton.click();
  await page.evaluate(async()=>{cachedUpdate.state='current';await loadUpdates();});
  assert(await feedback.isHidden(),'A failed check returning stale cached data does not confirm the version');cases++;
  await checkButton.click();
  await finishCheck();
  assert(await feedback.isVisible());
  await page.evaluate(async()=>{
   delete cachedUpdate.manually_confirmed_version;
   await loadUpdates();
  });
  assert.equal(await feedback.isVisible(),false,'a later background result clears the manual confirmation');
  await page.evaluate(()=>closeSettings());
 }
 await page.evaluate(()=>document.getElementById('settings-dialog').showModal());
 await page.setViewportSize({width:1280,height:900});
 await page.evaluate(()=>uiI18n.setLanguage('zh',{persist:false}));
 const settingsIds=['settings-dialog','settings-save','settings-restore','context-settings'],beforeSave=await geometry(page,settingsIds);
 const checkFooterMessage=async()=>{
  const aligned=await page.locator('#settings-inline-feedback .help').evaluate(node=>{
   const range=document.createRange();range.selectNodeContents(node);
   const text=range.getBoundingClientRect(),restore=document.getElementById('settings-restore').getBoundingClientRect();
   const gap=parseFloat(getComputedStyle(node.closest('.settings-footer')).columnGap);
   return text.width>0&&Math.abs(text.right+gap-restore.left)<1&&text.top>=restore.top-1&&text.bottom<=restore.bottom+1;
  });
  assert(aligned,'Settings feedback stays immediately to the left of Restore');
 };
 await page.evaluate(()=>setSettingsMessage('有未保存的修改'));await noPopup(page);
 await checkFooterMessage();
 await page.evaluate(()=>{
  settingsSaving=true;
  renderSettingsSaveProgress();setSettingsMessage('正在保存设置… 2/3');
 });
 await noPopup(page);
 const footerMessage=page.locator('#settings-inline-feedback');
 assert.equal(await footerMessage.getAttribute('role'),'status');
 assert.equal(await footerMessage.textContent(),'正在保存设置… 2/3');
 await checkFooterMessage();
 assert.equal(await page.locator('#settings-inline-feedback [id]').count(),0);
 assert.deepEqual(await geometry(page,settingsIds),beforeSave);
 await page.evaluate(()=>{settingsSaving=false;renderSettingsSaveProgress();finishSettingsSave();});
 await noPopup(page);assert(await page.locator('#settings-dialog').isHidden());
 await page.evaluate(()=>$('settings-dialog').showModal());
 assert.equal((await footerMessage.textContent()).trim(),'');
 assert.deepEqual(await geometry(page,settingsIds),beforeSave);cases++;
 for(const id of ['entry-port-message','context-message','image-migration-message','storage-dir-message']){
  await page.evaluate(id=>{setSettingsMessage('');feedbackText(id,'Synthetic field error: '+id,true);},id);await noPopup(page);
  assert((await page.locator('#settings-inline-feedback').textContent()).includes(id));
  await checkFooterMessage();
  assert.deepEqual(await geometry(page,settingsIds),beforeSave);await page.evaluate(id=>feedbackText(id,''),id);cases++;
 }
 await page.evaluate(()=>{
  restartNotices.adopt({revision:1,items:[{key:'compact_tokens',target:'chatgpt',group:'settings'}]});
  finishSettingsSave();
 });await noPopup(page);
 assert(await page.locator('#settings-dialog').isHidden());
 assert.equal(await page.locator('#settings-open.has-restart').count(),1);
 await page.evaluate(()=>{$('settings-dialog').showModal();setSettingsMessage('有未保存的修改');});
 await settle(page);
 assert.equal(await page.locator('.settings-footer #restart-notice-title').textContent(),'部分配置将在重启 ChatGPT 后生效');
 assert.equal((await footerMessage.textContent()).trim(),'有未保存的修改');
 const [restartBounds,feedbackBounds]=await geometry(page,['restart-notice','settings-inline-feedback']);
 await checkFooterMessage();
 assert(restartBounds[0]+restartBounds[2]<=feedbackBounds[0],'the restart reminder leaves room for save feedback');
 assert.equal(await page.locator('#context-settings-tab[data-restart-pending]').count(),1);
 assert.equal(await page.locator('#settings-restart-dialog').count(),0);
 assert(await page.locator('#restart-notice').isVisible());
 assert.deepEqual(await geometry(page,settingsIds.slice(0,3)),beforeSave.slice(0,3),'showing pending items keeps the dialog and footer stable');
 const longFailure='保存失败：\n'+'无法写入设置目录。'.repeat(20);
 await page.evaluate(text=>setSettingsMessage(text,true),longFailure);await noPopup(page);
 assert.equal(await footerMessage.getAttribute('role'),'alert');
 assert.equal(await footerMessage.textContent(),longFailure);
 assert(await footerMessage.evaluate(node=>node.scrollWidth>node.clientWidth&&node.scrollHeight<=node.clientHeight+1&&
  getComputedStyle(node).textOverflow==='ellipsis'&&node.hasAttribute('data-hint-overflow')),'long errors use one line and keep the full hover text');
 assert.deepEqual(await geometry(page,settingsIds.slice(0,3)),beforeSave.slice(0,3));cases++;
 await page.evaluate(()=>closeSettings());await noPopup(page);
 assert(await page.locator('#settings-restart-dot').isVisible());
 assert.equal(await page.locator('#connection-inline-feedback').count(),0);cases++;
 for(const id of ['compression-confirm-dialog','connect-confirm-dialog','exit-confirm-dialog']){
  await page.evaluate(id=>document.getElementById(id).showModal(),id);const before=await geometry(page,[id]),messageId=id.replace('-dialog','-message');
  await page.evaluate(id=>feedbackText(id,'Synthetic confirmation error '.repeat(25),true),messageId);await noPopup(page);
  assert(await page.locator('#'+messageId).isVisible());assert.deepEqual(await geometry(page,[id]),before);
  await page.evaluate(id=>document.getElementById(id).close(),id);cases++;
 }
 const beforeLoading=await geometry(page,['packet-list','requests-inline-feedback']);
 await page.evaluate(()=>renderListLoading(true));await noPopup(page);
 const listSpinner=page.locator('#requests-inline-feedback progress:indeterminate');
 assert.equal(await listSpinner.getAttribute('aria-label'),'正在加载更多记录…');
 await page.evaluate(()=>{state.sort='input_tokens';renderListLoading(true);});await noPopup(page);
 assert.equal(await listSpinner.getAttribute('aria-label'),'正在读取输入 Token…');
 assert.deepEqual(await geometry(page,['packet-list','requests-inline-feedback']),beforeLoading);
 await page.evaluate(()=>renderListLoading(false));await noPopup(page);assert.equal(await page.locator('#requests-inline-feedback').textContent(),'');cases++;
 const beforeFailure=await geometry(page,['records-view','app-inline-feedback']);
 await page.evaluate(()=>message('Synthetic content failure',true));await noPopup(page);
 assert.equal(await page.locator('#app-inline-feedback').textContent(),'Synthetic content failure');
 assert.deepEqual(await geometry(page,['records-view','app-inline-feedback']),beforeFailure);cases++;
 await require('./fixtures/settings_navigation.cjs')(page,app);
 await page.evaluate(()=>{
  document.getElementById('settings-dialog').showModal();document.getElementById('settings-message').textContent='';
  document.addEventListener('invalid',event=>{window.invalidPrevented=event.defaultPrevented;},true);
  const input=document.getElementById('entry-port');input.value='1';input.reportValidity();
 });
 await noPopup(page);assert(await page.evaluate(()=>window.invalidPrevented));
 assert(await page.locator('#entry-port').evaluate(input=>document.activeElement===input));
 assert.equal(await page.locator('#entry-port').getAttribute('aria-invalid'),'true');
 assert((await page.locator('#settings-inline-feedback').textContent()).includes('1024'));
 await page.evaluate(()=>uiI18n.setLanguage('en',{persist:false}));await settle(page);
 assert((await page.locator('#settings-inline-feedback').textContent()).includes('Must be at least'));
 await page.locator('#entry-port').fill('47844');assert.equal(await page.locator('#entry-port').getAttribute('aria-invalid'),'false');cases++;
 await page.evaluate(()=>document.getElementById('settings-dialog').close());
 await checkDownloadPolling(page);
 const recovery=await load();
 await recovery.addScriptTag({content:"window.$=id=>document.getElementById(id);\n"+extract('function message(','uiI18n.floatingFeedback();')});
 await recovery.evaluate(async()=>{
  window.replies=[];window.serviceFailure={ok:false,status:502,body:{error:'forwarding_service_unavailable'}};
  window.fetch=async()=>{
   const reply=replies.shift();if(!reply)throw Error('Missing synthetic API response');
   if(reply.hold)await new Promise(resolve=>{window.releaseResponse=resolve;});
   return {ok:reply.ok!==false,status:reply.status||200,json:async()=>reply.body||{}};
  };
  window.callApi=async(path,data)=>{try{await api(path,data);}catch(error){fail(error);}};
  replies.push(serviceFailure);await callApi('/api/packets?limit=100');
 });await noPopup(recovery);
 assert.equal(await recovery.locator('#app-inline-feedback').textContent(),'forwarding_service_unavailable');
 await recovery.evaluate(async()=>{replies.push({});await callApi('/api/status');});
 assert.equal(await recovery.locator('#notice').evaluate(node=>node.hidden),false,'another endpoint cannot clear the failed operation');
 await recovery.evaluate(async()=>{replies.push({});await callApi('/api/packets?limit=50');});await noPopup(recovery);
 assert.equal(await recovery.locator('#notice').evaluate(node=>node.hidden),true);
 assert.equal(await recovery.locator('#app-inline-feedback').textContent(),'');cases++;
 await recovery.evaluate(async()=>{
  replies.push(serviceFailure);await callApi('/api/settings',{});
  replies.push({});await callApi('/api/settings');
 });
 assert.equal(await recovery.locator('#notice').evaluate(node=>node.hidden),false,'a read cannot confirm a failed write recovered');
 await recovery.evaluate(async()=>{replies.push({});await callApi('/api/settings',{});});await noPopup(recovery);
 assert.equal(await recovery.locator('#notice').evaluate(node=>node.hidden),true);cases++;
 await recovery.evaluate(async()=>{
  replies.push({ok:false,status:400,body:{error:'Synthetic save failure'}});await callApi('/api/settings',{});
  replies.push({});await callApi('/api/settings',{});
 });await noPopup(recovery);
 assert.equal(await recovery.locator('#notice').evaluate(node=>node.hidden),false);
 assert.equal(await recovery.locator('#app-inline-feedback').textContent(),'Synthetic save failure');cases++;
 await recovery.evaluate(async()=>{
  replies.push(serviceFailure);await callApi('/api/status');message('Synthetic operation failure',true);
  replies.push({});await callApi('/api/status');
 });await noPopup(recovery);
 assert.equal(await recovery.locator('#app-inline-feedback').textContent(),'Synthetic operation failure');cases++;
 await recovery.evaluate(()=>{replies.push({hold:true});window.earlierRequest=api('/api/status');});
 await recovery.evaluate(async()=>{replies.push(serviceFailure);await callApi('/api/status');releaseResponse();await earlierRequest;});
 assert.equal(await recovery.locator('#notice').evaluate(node=>node.hidden),false,'an older success cannot clear a newer failure');
 await recovery.evaluate(async()=>{replies.push({});await callApi('/api/status');});await noPopup(recovery);
 assert.equal(await recovery.locator('#notice').evaluate(node=>node.hidden),true);cases++;
 await recovery.evaluate(async()=>{
  document.getElementById('settings-dialog').showModal();
  for(let i=0;i<5;i++){replies.push(serviceFailure);await callApi('/api/status');}
 });await noPopup(recovery);
 assert.equal(await recovery.locator('#settings-inline-feedback').textContent(),'正在重新连接…');
 await recovery.evaluate(async()=>{replies.push({});await callApi('/api/status');});await noPopup(recovery);
 assert.equal(await recovery.locator('#settings-dialog').evaluate(dialog=>dialog.open),true);
 assert.equal(await recovery.locator('#settings-inline-feedback').textContent(),'');cases++;
 const sharing=await load();
 await sharing.emulateMedia({reducedMotion:'reduce'});
 await sharing.evaluate(()=>{
  document.getElementById('records-view').inert=true;document.getElementById('sharing-view').inert=false;
  const credentials=['quota','exit'].map(kind=>({id:kind+'1',kind,direction:'out',label:kind,enabled:true,expires_at:null,weekly_reset:false,budget_nanos:10e9,totals:{},daily:{}}));
  credentials.push({id:'quota2',kind:'quota',direction:'in',label:'Borrowed',snapshot:{budget_nanos:2e9,period_cost_nanos:1e9,expires_at:null,weekly_reset:false,totals:{}}});
  const state={supported:true,protocol:4,credentials_supported:true,weekly_reset_days_supported:true,used_quota_edit_supported:true,host:{active:true,running:true},client:{active:false},egress:{supported:true,host:{active:false},selection:{mode:'local'}},credentials};
  window.showQuotaRows=show=>{
   state.credentials=show?credentials:credentials.filter(row=>row.kind!=='quota');
   return window.sharingPoll();
  };
  window.fetch=async(_,options)=>{
   const action=options.body?JSON.parse(options.body).action:null;
   if(action==='credential_copy')await new Promise(resolve=>{window.finishCopy=resolve;});
   if(window.failNext){window.failNext=false;return {ok:false,json:async()=>({error:'Synthetic sharing failure'})};}
   return {ok:true,json:async()=>({...state,...(action==='credential_copy'?{link:'synthetic-secret'}:{})})};
  };
  window.setInterval=fn=>{window.sharingPoll=fn;return 1;};window.clearInterval=()=>{};
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copiedValue=value;}},configurable:true});
 });
 await sharing.addScriptTag({content:read('sharing.js')});
 const tableColumns=kind=>sharing.locator('#'+kind+'-table-head th').evaluateAll(cells=>cells.map(cell=>{
  const {x,y,width,height}=cell.getBoundingClientRect();
  return [x,y,width,height];
 }));
 const switchQuota=view=>sharing.locator(`.sharing-switch [data-kind="quota"][data-view="${view}"]`).evaluate(button=>button.click());
 for(const language of ['zh','en']){
  await sharing.evaluate(language=>{uiI18n.setLanguage(language,{persist:false});InspectorSharing.setActive(true);},language);
  const selector='[data-action=copy][data-id=quota1]';await sharing.waitForSelector(selector);
  const copy=sharing.locator(selector),check=copy.locator('.sharing-copy-check'),glyph=copy.locator('.sharing-copy-glyph');
  for(const [width,zoom] of [[1200,1],[1024,1],[851,1],[480,1],[1200,1.5],[1200,.8],[1600,1]]){
   await sharing.setViewportSize({width,height:width===1200&&zoom===1?720:900});
   await sharing.evaluate(zoom=>{
    document.documentElement.style.zoom=zoom;
    return new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
   },zoom);
   if(zoom===1){
    const layout=await sharing.locator('#sharing-view').evaluate(view=>{
     const area=view.getBoundingClientRect(),sections=[...view.querySelectorAll('.sharing-section')];
     const [quota,network]=sections.map(section=>section.getBoundingClientRect());
     return {
      fullWidth:sections.every(section=>{
       const rect=section.getBoundingClientRect(),style=getComputedStyle(section);
       return rect.left===area.left&&rect.width===view.clientWidth&&style.borderLeftWidth==='0px'&&style.borderRadius==='0px';
      }),
      divider:network.top-quota.bottom,
      formsFit:sections.every(section=>{
       const form=section.querySelector('.sharing-config');
       return form.scrollHeight<=form.clientHeight;
      }),
      headingsFit:sections.every(section=>{
       const count=section.querySelector('.sharing-credential-count').getBoundingClientRect();
       const modes=section.querySelector('.sharing-switch').getBoundingClientRect();
       return count.right<=modes.left||count.bottom<=modes.top;
      })
     };
    });
    assert.deepEqual(layout,{fullWidth:true,divider:1,formsFit:true,headingsFit:true},`Sharing layout: ${language} ${width}px`);
   }
   for(const id of ['quota1','exit1']){
    const buttons=sharing.locator(`.sharing-row-actions button[data-id="${id}"]`);
    assert.deepEqual(await buttons.evaluateAll(nodes=>nodes.map(node=>node.getAttribute('aria-label'))),language==='zh'?['复制凭据','删除凭据']:['Copy credential','Delete credential']);
    const [first,second,status]=await buttons.evaluateAll(nodes=>{
     const toggle=nodes[0].closest('tr').querySelector('.sharing-status-button');
     return [...nodes,toggle].map(node=>{
      const rect=node.getBoundingClientRect(),cell=node.closest('td').getBoundingClientRect();
      return {left:rect.left,right:rect.right,y:rect.y,width:node.offsetWidth,height:node.offsetHeight,
       icon:node.querySelector('svg')?.getAttribute('aria-hidden'),text:node.textContent.trim(),
       fits:rect.left>=cell.left&&rect.right<=cell.right&&rect.top>=cell.top&&rect.bottom<=cell.bottom};
     });
    });
    const scenario=`${id} ${language} ${width}px zoom=${zoom}`;
    assert([first,second].every(({width,height,icon,text})=>width===26&&height===26&&icon==='true'&&!text),scenario);
    assert(first.fits&&second.fits&&status.fits,`Clipped credential controls: ${scenario}`);
    assert(first.y===second.y&&first.right<second.left,`Actions must stay on one line: ${scenario}`);
   }
   const quota=await tableColumns('quota'),network=await tableColumns('exit');
   assert.equal(quota.length,7);
   assert.equal(network.length,6);
   await switchQuota('in');
   assert(await sharing.locator('[data-credential-id="quota2"]').isVisible());
   assert.deepEqual(await tableColumns('quota'),quota,`Borrowing shifted quota columns: ${language} ${width}px zoom=${zoom}`);
   await switchQuota('out');
   assert.deepEqual(await tableColumns('quota'),quota);
   await sharing.evaluate(()=>showQuotaRows(false));
   assert(await sharing.locator('#quota-empty').isVisible());
   assert.deepEqual(await tableColumns('quota'),quota,`Empty quota table shifted columns: ${language} ${width}px zoom=${zoom}`);
   assert.deepEqual(await tableColumns('exit'),network,`Quota rows shifted network columns: ${language} ${width}px zoom=${zoom}`);
   await sharing.evaluate(()=>showQuotaRows(true));
   assert.deepEqual(await tableColumns('exit'),network);
  }
  const before=await geometry(sharing,['quota-credential-rows','sharing-copy-quota1']);
  await sharing.locator(selector).click();await sharing.waitForFunction(()=>typeof window.finishCopy==='function');
  assert.deepEqual(await geometry(sharing,['quota-credential-rows','sharing-copy-quota1']),before);
  await sharing.evaluate(()=>{window.finishCopy();window.finishCopy=null;});await noPopup(sharing);
  await sharing.waitForFunction(()=>document.getElementById('sharing-copy-quota1').dataset.copied==='true');
  assert(await check.isVisible());assert(!await glyph.isVisible());
  assert.equal(await sharing.evaluate(()=>window.copiedValue),'synthetic-secret');
  assert(!await sharing.locator('body').textContent().then(value=>value.includes('synthetic-secret')));
  await sharing.evaluate(()=>window.sharingPoll());await noPopup(sharing);
  assert(await check.isVisible());assert(!await glyph.isVisible());
  assert.deepEqual(await geometry(sharing,['quota-credential-rows','sharing-copy-quota1']),before);
  await sharing.waitForFunction(()=>document.getElementById('sharing-copy-quota1').dataset.copied!=='true');
  assert(!await check.isVisible());assert(await glyph.isVisible());cases++;
 }
 await sharing.evaluate(()=>{uiI18n.setLanguage('zh',{persist:false});feedbackText('sharing-message','已更新，新请求使用当前设置。');});await noPopup(sharing);
 assert((await sharing.locator('#quota-inline-feedback').textContent()).includes('已更新'));cases++;
 await sharing.locator('[data-action=field][data-id=quota1][data-field=label]').click();const beforeEdit=await geometry(sharing,['sharing-inline-editor']);
 await sharing.locator('#sharing-inline-value').fill('New name');await sharing.evaluate(()=>window.failNext=true);await sharing.locator('#sharing-inline-save').click();
 await sharing.waitForFunction(()=>!document.getElementById('sharing-inline-message').hidden);await noPopup(sharing);
 assert.deepEqual(await geometry(sharing,['sharing-inline-editor']),beforeEdit);
 await sharing.locator('#sharing-inline-cancel').click();cases++;
 await sharing.locator('[data-action=delete][data-id=quota1]').click();const beforeDelete=await geometry(sharing,['sharing-delete-dialog']);
 await sharing.evaluate(()=>window.failNext=true);await sharing.locator('#sharing-delete-confirm').click();
 await sharing.waitForFunction(()=>!document.getElementById('sharing-delete-message').hidden);await noPopup(sharing);
 assert.deepEqual(await geometry(sharing,['sharing-delete-dialog']),beforeDelete);await sharing.locator('#sharing-delete-cancel').click();cases++;
 await sharing.locator('#quota-budget').fill('0');await sharing.evaluate(()=>document.getElementById('quota-budget').reportValidity());await noPopup(sharing);
 assert.equal(await sharing.locator('#quota-budget').getAttribute('aria-invalid'),'true');assert((await sharing.locator('#quota-inline-feedback').textContent()).includes('1'));cases++;
 const tray=await load(true),beforeTray=await tray.locator('.tray-panel').boundingBox();
 assert(await tray.locator('#tray-status progress:indeterminate').isVisible());
 assert(await tray.locator('#tray-dot').isHidden());
 await tray.evaluate(()=>feedbackText('tray-error','无法完成操作，请稍后重试。',true));await noPopup(tray);
 assert(await tray.locator('#tray-error').isVisible());assert(!await tray.locator('#tray-status').isVisible());assert.deepEqual(await tray.locator('.tray-panel').boundingBox(),beforeTray);
 await tray.evaluate(()=>feedbackText('tray-error',''));assert(await tray.locator('#tray-status').isVisible());cases++;
 console.log(JSON.stringify({floating_feedback:'passed',browser_cases:cases,updates:'inline beside version',reviewed_feedback:'inline',copy_acknowledgement:'fixed-width button',validation:'no native bubble',layout:'stable'}));
}
run().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
