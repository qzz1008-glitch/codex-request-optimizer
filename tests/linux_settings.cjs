/* Linux capability gating and compatibility with existing Windows workers. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch(_){console.log(JSON.stringify({skipped:'Playwright is not installed'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(process.platform==='win32'&&fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'No browser engine is installed'}));process.exit(0);}
const root=path.join(__dirname,'../packet_inspector/ui'),read=name=>fs.readFileSync(path.join(root,name),'utf8'),source=read('app.js');
const html=read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link\b[^>]*>/g,'');
let browser,cases=0;
(async()=>{
  browser=await chromium.launch({executablePath,headless:true});
  const page=await browser.newPage({viewport:{width:1120,height:900}});
  await page.setContent(html);await page.addStyleTag({content:read('style.css')});
  await page.addScriptTag({content:read('i18n.js')});
  await page.addScriptTag({content:source.slice(0,source.indexOf('globalThis.InspectorConnections ='))});
  await page.evaluate(()=>{
    window.$=id=>document.getElementById(id);window.settingsSaving=false;window.settingsEditing=false;
    window.state={status:{image_analysis_mode:'native',image_isolation_supported:true,image_analysis_modes:['native','disabled']}};
    Object.assign(window,{linkSaving:false,settingsLanguage:null,settingsBaseline:null,settingsRevision:0,contextSettings:null,
      imageSaves:[],imageRestarts:null});
    window.storageLimitSettings=()=>({toBackend:value=>Number(value)*1000000});
    window.renderEntryPortStatus=()=>{};
    window.renderStatus=()=>{};
    window.fillSettings=()=>fillImageAnalysisMode();
    window.el=(tag,cls,text)=>Object.assign(document.createElement(tag),{className:cls,textContent:text});
    window.restartNotices={ingest(){imageRestarts=state.status.restart_notice;}};
    window.api=async(path,values)=>{
      imageSaves.push({path,values});
      return {...values,restart_notice:{revision:1,items:[{key:'image_analysis_mode',target:'chatgpt'}]}};
    };
    window.updateStatus={supported:false,current_version:'0.8.7',state:'idle'};
    window.updateBusy=false;window.updateAction='';window.updateFeedbackVisible=false;
    window.fetch=()=>{throw new Error('Capability changes must not send requests');};
    $('storage-limit').value=500;$('packet-limit').value=10000;
    $('settings-dialog').showModal();
  });
  await page.addScriptTag({content:source.slice(source.indexOf('function renderSettingsIndicator('),source.indexOf('const $ = (id)'))+
    '\n'+source.slice(source.indexOf('function motionEnabled('),source.indexOf('function renderWindowState('))+
    '\n'+source.slice(source.indexOf('function setText('),source.indexOf('function renderNodeKey('))+
    '\n'+source.slice(source.indexOf('function imageAnalysisMode('),source.indexOf('function fillZstdLevel('))+
    '\n'+source.slice(source.indexOf('function storageDirectoryBytes('),source.indexOf('function fillDirectoryOpenButtons('))+
    '\n'+source.slice(source.indexOf('function readSettingsDraft('),source.indexOf('async function loadUpdates('))});
  await page.evaluate(()=>{
    bindStorageDirectoryLimit($('storage-dir'));
    $('image-analysis-mode').addEventListener('change',()=>{fillImageAnalysisMode();updateSettingsSaveState();});
  });
  const go=await require('./fixtures/settings_navigation.cjs')(page,source);
  const toggle=page.locator('#request-protection-settings #image-analysis-mode');
  const hint=page.locator('#image-isolation-hint');
  const modeMessage=page.locator('#image-isolation-message');
  const englishHint='Images over the limit use a separate session. Set to 0 to analyze all images separately.';
  const directLimit=page.locator('#image-direct-limit');
  for(const lang of ['zh','en']){
    await page.evaluate(lang=>{uiI18n.setLanguage(lang);fillImageAnalysisMode();renderUpdates();},lang);
    const name=lang==='zh'?'解图优化':'Image analysis optimization';
    await go('request-protection');
    assert.equal(await page.getByRole('switch',{name,exact:true}).getAttribute('id'),'image-analysis-mode');
    const modeBox=await toggle.boundingBox();
    const protectionBox=await page.locator('#packet-size-protection').boundingBox();
    assert.equal(modeBox.x,protectionBox.x,'The image switch aligns with the other protection switches');
    const labelBox=await page.locator('#image-analysis-mode-label').boundingBox(),hintBox=await hint.boundingBox();
    assert(hintBox.x===labelBox.x&&hintBox.y>=labelBox.y+labelBox.height&&hintBox.x+hintBox.width<modeBox.x,
      'The mode hint sits under its label, clear of the switch');
    assert.equal(await toggle.isChecked(),false);
    assert.equal(await toggle.isDisabled(),true);
    assert.equal(await hint.textContent(),lang==='zh'?'单张图片超过上限时由独立会话解析，设为 0 则全部独立解析':englishHint);
    assert.equal(await directLimit.isDisabled(),true);
    assert.equal(await modeMessage.textContent(),lang==='zh'?'当前中转仅支持原生图片解析':'This relay supports native image analysis only');
    await go('general');
    assert.equal(await page.locator('#updates-settings .settings-note').count(),0);
    assert.equal(await page.locator('#updates-notes-open').isVisible(),false);
    assert.equal(await page.locator('#updates-check').isDisabled(),true);
    assert.equal(await page.locator('#updates-install').isVisible(),false);
    assert.match(await page.locator('#updates-message').textContent(),/Linux/);cases++;
  }
  await page.evaluate(()=>{state.status.image_analysis_modes=['native','optimized'];state.status.updates_supported=true;state.status.image_analysis_mode='optimized';updateStatus={state:'available',latest_version:'1.0.1'};fillImageAnalysisMode();renderUpdates();});
  assert.equal(await toggle.isDisabled(),false);
  assert.equal(await toggle.isChecked(),true);
  assert.equal(await hint.textContent(),englishHint);
  assert.equal(await page.locator('#updates-check').isDisabled(),false);
  assert.equal(await page.locator('#updates-notes-open').innerText(),'1.0.1');
  assert(await page.locator('#updates-install').isVisible());
  assert.equal(await page.locator('#updates-install').isDisabled(),false);
  assert.equal(await page.locator('#updates-install').getAttribute('aria-label'),'Install update');cases++;
  await go('request-protection');
  const save=page.locator('#settings-save');
  for(const [status,before,after,values] of [
    [{image_analysis_mode:'optimized',image_analysis_modes:['native','optimized']},'optimized','native',{image_analysis_mode:'native'}],
    [{image_analysis_mode:'disabled',image_analysis_modes:['native','disabled']},'disabled','native',{image_analysis_mode:'native'}],
    [{image_analysis_modes:['native','optimized'],image_analysis_mode:'native'},'native','optimized',{image_analysis_mode:'optimized'}],
  ]){
    await page.evaluate(status=>{
      state.status=status;settingsEditing=false;settingsBaseline=null;fillImageAnalysisMode();
      settingsBaseline=readSettingsDraft();settingsEditing=true;updateSettingsSaveState();
    },status);
    assert.equal(await toggle.isChecked(),before==='optimized');
    if(before==='disabled'){
      assert.equal(await modeMessage.textContent(),'Save to restore native image analysis');
      assert.equal(await page.locator('#settings-restore').isDisabled(),true);
    }else{
      assert.equal(await save.isDisabled(),true);
      await toggle.press('Space');
    }
    assert.equal(await toggle.isChecked(),after==='optimized');
    assert.equal(await directLimit.isEnabled(),after==='optimized');
    if(before==='optimized'){
      assert.equal(await hint.textContent(),englishHint);
    }
    assert.deepEqual(await page.evaluate(()=>imageSaves),[],'Choosing a mode does not save it');
    assert.equal(await save.isDisabled(),false);
    await page.evaluate(()=>saveSettings());
    assert.deepEqual(await page.evaluate(()=>imageSaves.splice(0)),[{path:'/api/settings',values}]);
    assert.deepEqual(await page.evaluate(()=>imageRestarts),{revision:1,items:[{key:'image_analysis_mode',target:'chatgpt'}]});
    assert.equal(await page.evaluate(()=>imageAnalysisMode()),after);
    assert.equal(await save.isDisabled(),true);cases++;
  }
  assert.equal(await directLimit.inputValue(),'100');
  await directLimit.fill('0');
  await page.evaluate(()=>updateSettingsSaveState());
  assert.deepEqual(await page.evaluate(()=>imageSaves),[]);
  await page.evaluate(()=>saveSettings());
  assert.deepEqual(await page.evaluate(()=>imageSaves.splice(0)),[{path:'/api/settings',values:{image_direct_limit_bytes:0}}]);
  await page.evaluate(()=>{
    uiI18n.floatingFeedback();
    state.status={image_analysis_mode:'native',storage_dir_supported:true,storage_dir_max_bytes:111,
      linux_data_directories:{'ssh-build':'~/saved','offline':'~/offline'}};
    settingsEditing=false;settingsBaseline=null;
    renderLinuxStorageTargets({targets:[{kind:'ssh',id:'ssh-build',name:'192.0.2.10',
      image_storage:{data_dir:'~/saved',directory:'/home/test/saved/images',error:'Storage error'}},
      {kind:'local',id:'local',name:'local'},
      {kind:'ssh',id:'remote-ssh-discovered:wsl-local',name:'wsl-local',
       image_storage:{data_dir:'',directory:'/home/test/.cache/codex-request-optimizer/images'}}]});
    fillImageAnalysisMode();settingsBaseline=readSettingsDraft();settingsEditing=true;updateSettingsSaveState();
  });
  await go('linux');
  const folderName={name:'Data folder',exact:true};
  const directories=page.locator('#linux-settings').getByRole('table',{name:'SSH connections'});
  const localFolder=page.locator('#record-storage-settings').getByRole('textbox',folderName);
  const sshFolder=directories.getByRole('textbox',{name:'192.0.2.10 Data folder',exact:true});
  const wslFolder=directories.getByRole('textbox',{name:'wsl-local Data folder',exact:true});
  assert.equal(await directories.getByRole('textbox').count(),2);
  const checkTargetRow=async folder=>{
    const input=await folder.boundingBox(),row=folder.locator('xpath=../..');
    const label=folder.locator('xpath=../label');
    const host=await row.locator('.server-name').boundingBox();
    const toggle=await row.locator('.connection-device-actions').boundingBox();
    assert.equal(toggle.height,input.height,'Server actions and paths have the same height');
    assert(Math.abs(host.y+host.height/2-toggle.y-toggle.height/2)<1,'The server name stays centered on the action row');
    assert.equal((await row.getByRole('rowheader').innerText()).trim(),await row.locator('.server-name').textContent());
    assert(input.width>=100);
    if(await label.isVisible()){
      const text=await label.boundingBox();
      assert.equal(await directories.locator('.server-folder-heading').isVisible(),false);
      assert(text.x+text.width<=input.x&&Math.abs(text.y+text.height/2-input.y-input.height/2)<1);
      assert(input.y>=toggle.y+toggle.height);
    }else{
      const heading=await directories.getByRole('columnheader',{name:'Data folder'}).boundingBox();
      assert(Math.abs(heading.x-input.x)<1&&host.x+host.width<=input.x&&input.x+input.width<=toggle.x);
    }
    return input;
  };
  const checkDirectoryAlignment=async()=>{
    await go('record-storage');
    const local=await localFolder.boundingBox();
    const open=await page.locator('#storage-dir-open').boundingBox();
    assert.equal(open.height,local.height,'The folder button and input have the same height');
    assert(local.width>=24&&local.x+local.width<=open.x);
    assert(Math.abs(local.y+local.height/2-open.y-open.height/2)<1);
    await go('linux');
    const ssh=await checkTargetRow(sshFolder);
    const wsl=await checkTargetRow(wslFolder);
    assert(ssh.y<wsl.y);
    if(await directories.locator('.server-folder-heading').isVisible())
      assert(Math.abs(local.x-ssh.x)<1,'Local and SSH data folder fields start in the same column');
    assert(Math.abs((await directories.boundingBox()).width-(await page.locator('#linux-settings').boundingBox()).width)<1);
    assert.equal(ssh.x,wsl.x);
    assert.equal(ssh.width,wsl.width);
  };
  await checkDirectoryAlignment();
  assert.equal(await page.getByText('Linux data folders',{exact:true}).count(),0);
  assert.equal(await directories.locator('#linux-storage-hint').count(),0);
  assert.equal(await sshFolder.inputValue(),'~/saved');
  assert.equal(await sshFolder.getAttribute('placeholder'),'~/.cache/codex-request-optimizer');
  assert.equal(await sshFolder.getAttribute('aria-describedby'),'linux-data-dir-0-message');
  const issue=directories.locator('#linux-data-dir-0-message');
  assert(await issue.isVisible()&&await issue.textContent()==='Storage error');
  assert.equal(await issue.locator('td').getAttribute('colspan'),'3');
  assert(await directories.locator('#linux-data-dir-1-message').isHidden());
  assert.equal(await wslFolder.inputValue(),'');
  assert.equal(await wslFolder.getAttribute('placeholder'),'/home/test/.cache/codex-request-optimizer');
  for(const [field,prefix] of [[localFolder,'C:/'],[wslFolder,'/']]){
    await go(field===localFolder?'record-storage':'linux');
    const remaining=111-Buffer.byteLength(prefix),boundary=prefix+'图'.repeat(Math.floor(remaining/3))+'a'.repeat(remaining%3);
    await field.fill(boundary);
    assert.equal(await field.inputValue(),boundary);
    await field.press('End');await page.keyboard.insertText('x');
    assert.equal(await field.inputValue(),boundary);
    await field.selectText();await page.keyboard.insertText(boundary+'x');
    assert.equal(await field.inputValue(),boundary,'An overlong replacement is rejected in full');
    assert.match(await page.locator('#settings-message').textContent(),/at most 111 UTF-8 bytes/);
    await field.evaluate(input=>{
      input.dispatchEvent(new CompositionEvent('compositionstart'));
      input.value+='图';
      input.dispatchEvent(new InputEvent('input',{isComposing:true,bubbles:true}));
      input.dispatchEvent(new CompositionEvent('compositionend'));
    });
    assert.equal(await field.inputValue(),boundary,'An overlong IME edit is reverted on commit');
    await field.evaluate((input,value)=>{input.value=value;},boundary+'x');
    await page.evaluate(()=>saveSettings());
    assert.equal(await field.getAttribute('aria-invalid'),'true');
    assert.deepEqual(await page.evaluate(()=>imageSaves),[],'Programmatic changes are also checked at save');
    await field.fill('');cases++;
  }
  for(const invalid of ['~/cache','relative/cache','C:/cache','/srv\\cache']){
    await wslFolder.fill(invalid);
    await page.evaluate(()=>{updateSettingsSaveState();return saveSettings();});
    assert.equal(await wslFolder.getAttribute('aria-invalid'),'true');
    assert.equal(await wslFolder.evaluate(input=>document.activeElement===input),true);
    assert.match(await page.locator('#settings-message').textContent(),/Enter an absolute Linux path starting with \//);
    assert.deepEqual(await page.evaluate(()=>imageSaves),[]);
  }
  await sshFolder.fill('');await wslFolder.fill(' /srv/cache path ');
  await page.evaluate(()=>{updateSettingsSaveState();return saveSettings();});
  assert.deepEqual(await page.evaluate(()=>imageSaves.splice(0)),
    [{path:'/api/settings',values:{linux_data_directories:{offline:'~/offline','remote-ssh-discovered:wsl-local':'/srv/cache path'}}}]);cases++;
  for(const width of [600,320]){
    await page.setViewportSize({width,height:900});
    await checkDirectoryAlignment();
  }
  await go('request-protection');
  assert.equal(await toggle.evaluate(node=>node.closest('.settings-controls').scrollWidth<=node.closest('.settings-controls').clientWidth+1),true);
  await go('linux');
  await page.evaluate(()=>renderLinuxStorageTargets({targets:[],error:'unavailable'}));
  assert(await page.locator('#server-empty').isHidden(),'A failed detection must not be presented as an empty list');
  assert(await directories.locator('thead #server-detect').isEnabled()&&await directories.isVisible());
  await page.evaluate(()=>renderLinuxStorageTargets(null));
  assert.equal(await page.locator('#linux-storage-targets').isVisible(),false);
  assert(await page.locator('#server-empty').isVisible()&&await page.locator('#server-detect').isVisible());
  await go('record-storage');
  assert(await page.locator('#server-detect').isHidden());
  assert(await localFolder.isVisible());
  await page.evaluate(()=>{settingsSaving=true;fillImageAnalysisMode();renderUpdates();});
  assert.equal(await toggle.isDisabled(),true);cases++;
  console.log(JSON.stringify({linux_settings:'passed',browser_cases:cases}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
