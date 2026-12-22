/* Settings switches, dependent fields, pending saves and bilingual layout. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch(_){console.log(JSON.stringify({skipped:'Playwright is not installed'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(process.platform==='win32'&&fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'No browser engine is installed'}));process.exit(0);}
const root=path.join(__dirname,'../packet_inspector/ui'),read=name=>fs.readFileSync(path.join(root,name),'utf8'),source=read('app.js');
const html=read('index.html').replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link\b[^>]*>/g,'');
const controls=source.slice(source.indexOf('function contextMessage('),source.indexOf('let updateStatus=null'));
const protection=source.slice(source.indexOf('function fillPacketProtection()'),source.indexOf('async function applyLinkAction('));
const compressionLevels=source.slice(source.indexOf('function fillImageTarget()'),source.indexOf('function renderLanguageSelection()'));
const estimates=source.match(/const zstdLevelEstimates = \[[\s\S]*?\n\];/)[0];
const draft=source.slice(source.indexOf('function readSettingsDraft()'),source.indexOf('function setSettingsMessage('));
const formats=source.slice(source.indexOf('const nf = '),source.indexOf('let workspaceView='));
const storage=source.slice(source.indexOf('function renderStorageInfo()'),source.indexOf('function signed('));
let browser,cases=0;
async function checkLevelFrame(row) {
  assert(await row.evaluate(tr=>{
    const scroll=tr.closest('.zstd-level-scroll'),level=tr.cells[0];
    const frame=getComputedStyle(level,'::after'),cell=level.getBoundingClientRect(),box=tr.getBoundingClientRect();
    const left=scroll.getBoundingClientRect().left+scroll.clientLeft;
    return frame.content!=='none'&&frame.pointerEvents==='none'&&frame.boxSizing==='border-box'&&
      ['Top','Right','Bottom','Left'].every(side=>frame['border'+side+'Width']==='1px'&&frame['border'+side+'Style']==='solid')&&
      ['TopLeft','TopRight','BottomLeft','BottomRight'].every(corner=>parseFloat(frame['border'+corner+'Radius'])>0)&&
      Math.abs(cell.left+parseFloat(frame.left)-left)<1&&Math.abs(cell.top+parseFloat(frame.top)-box.top)<1&&
      Math.abs(parseFloat(frame.width)-scroll.clientWidth)<1&&Math.abs(parseFloat(frame.height)-box.height)<1;
  }),'One rounded frame covers the sticky column and the full visible row');
}
async function checkLevelRows(dialog,width) {
  assert(await dialog.evaluate(node=>{
    const heading=node.querySelector('th'),column=heading.getBoundingClientRect();
    const title=document.createRange();title.selectNodeContents(heading);
    const center=box=>(box.left+box.right)/2;
    if(node.getBoundingClientRect().width>520||column.width>88)return false;
    return [...node.querySelectorAll('.zstd-level-option')].every(button=>{
      const check=button.firstChild.getBoundingClientRect(),label=button.lastChild.getBoundingClientRect();
      return Math.abs(center(label)-center(title.getBoundingClientRect()))<1&&
        check.left>=column.left&&check.right<label.left&&label.right<=column.right;
    });
  }),'Level labels align with their heading independently of the checkmark');
  if(width<540)await dialog.locator('.zstd-level-scroll').evaluate(node=>{node.scrollLeft=node.scrollWidth;});
  const row=dialog.locator('tr.selected + tr');
  const cells=()=>row.evaluate(tr=>{
    const scroll=tr.closest('.zstd-level-scroll');
    return [scroll.scrollWidth,scroll.scrollHeight,...Array.from(tr.cells,cell=>{
      const {x,y,width,height}=cell.getBoundingClientRect();
      return [x,y,width,height,getComputedStyle(cell).backgroundColor];
    })];
  });
  const before=await cells();
  await row.locator('td:last-child').hover();
  assert(await row.evaluate(node=>node.matches(':hover')));
  await checkLevelFrame(row);
  assert.deepEqual(await cells(),before,'Hover frames the row without resizing cells or replacing the heatmap');
}
async function run(){
  browser=await chromium.launch({executablePath,headless:true});
  const page=await browser.newPage({viewport:{width:1120,height:900}});
  await page.route('http://retry-settings.test/**',route=>route.fulfill({contentType:'text/html',body:html}));
  await page.goto('http://retry-settings.test/');
  await page.addStyleTag({content:read('style.css')});
  await page.addScriptTag({content:read('i18n.js')});
  await page.evaluate(()=>{
    window.$=id=>document.getElementById(id);window.settingsSaving=false;window.settingsEditing=false;
    window.settingsLanguage=null;window.selectedImageAnalysisMode=()=> 'native';
    window.state={status:{
      bad_request_retry_enabled:false,bad_request_retry_supported:true,
      capacity_retry_supported:true,capacity_retry_mode:'native',capacity_retry_max_retries:15,capacity_retry_delay_seconds:30,
      packet_size_protection_enabled:false,budget_bytes:1000000,zstd_enabled:true,
      zstd_level:16,image_lossy_compression_enabled:false,image_direct_limit_bytes:35000,
    }};
    window.contextSettings=null;window.contextCustomValues=new Map();
    window.renderRecordScope=()=>{};
    window.setText=(node,value)=>node.textContent=value;
    window.el=(tag,cls,text='')=>Object.assign(document.createElement(tag),{className:cls||'',textContent:text});
    window.settingsBaseline=null;
  });
  await page.addScriptTag({content:[controls,protection,estimates,compressionLevels,draft,formats,storage].join('\n')});
  await page.evaluate(()=>{
    bindLevelPicker('zstd',fillZstdLevel);
    bindLevelPicker('webp',fillImageTarget);
    fillBadRequestRetry();fillCapacityRetry();fillPacketProtection();fillZstdLevel();fillImageTarget();
    fillContextSettings({context_tokens:null,compact_tokens:220000,max_context_tokens:500000,model_defaults:[
      {model:'fixture',context_tokens:475000,compact_tokens:450000},
      {model:'partial',context_tokens:null,compact_tokens:12345},
    ]});
    state.status.storage={count:10000,stored:711120000};
    $('packet-limit').value='100000';$('storage-limit').value='1000';
    renderStorageInfo();renderRecordLimit($('packet-limit'));renderRecordLimit($('storage-limit'));
    settingsEditing=true;settingsBaseline=readSettingsDraft();
    $('sharing-settings').hidden=false;$('proxy-settings').hidden=false;
    $('sharing-tab-setting').hidden=false;$('sharing-tab-enabled').disabled=false;
    $('settings-dialog').showModal();
  });
  const go=await require('./fixtures/settings_navigation.cjs')(page,source);
  const layout=()=>page.locator('.settings-content>section:not([hidden]) :is(.settings-row,input[switch],.settings-value-unit)')
    .evaluateAll(nodes=>nodes.map(node=>{
      const {x,y,width,height}=node.getBoundingClientRect();
      return [x,y,width,height];
    }));
  const enabled=page.locator('#bad-request-retry'),count=page.locator('#bad-request-retry-count');
  assert.equal(await enabled.isChecked(),false);assert.equal(await enabled.isDisabled(),false);
  assert.equal(await count.inputValue(),'3');assert.equal(await count.isDisabled(),true);cases++;
  const contextSwitch=page.locator('#context-custom'),context=page.locator('#context-tokens');
  const compactSwitch=page.locator('#compact-custom'),compact=page.locator('#compact-tokens');
  assert.equal(await contextSwitch.isChecked(),false);assert.equal(await context.isDisabled(),true);
  await go('context');
  const contextLayout=await layout();
  await page.locator('#context-unit').click({force:true});
  assert.equal(await contextSwitch.isChecked(),false,'A disabled input cannot enable the window override');
  await contextSwitch.press('Space');
  assert.equal(await context.isDisabled(),false);
  assert.deepEqual(await layout(),contextLayout);
  assert.equal(await context.evaluate(node=>node.validity.valueMissing),true);
  await context.fill('250.5');
  assert.equal(await page.evaluate(()=>readSettingsDraft().context_tokens),'250.5');
  await contextSwitch.uncheck();
  assert.equal(await context.isDisabled(),true);
  assert.equal(await page.evaluate(()=>readSettingsDraft().context_tokens),null);
  await contextSwitch.check();assert.equal(await context.inputValue(),'250.5');
  await contextSwitch.uncheck();
  assert.equal(await compactSwitch.isChecked(),true);assert.equal(await compact.inputValue(),'220');
  await compactSwitch.uncheck();assert.equal(await compact.isDisabled(),true);
  assert.equal(await page.evaluate(()=>readSettingsDraft().compact_tokens),null);
  await compactSwitch.check();assert.equal(await compact.inputValue(),'220');cases++;
  assert.deepEqual(await layout(),contextLayout,'Toggling overrides preserves both rows');
  await go('request-protection');
  const protectionLayout=await layout();
  for(const [toggleId,fieldIds] of [
    ['packet-size-protection',['budget']],
    ['capacity-retry',['capacity-retry-count','capacity-retry-delay']],
  ]){
    const toggle=page.locator('#'+toggleId);
    for(const id of fieldIds)assert.equal(await page.locator('#'+id).isDisabled(),true);
    await toggle.check();
    assert.deepEqual(await layout(),protectionLayout);
    for(const id of fieldIds){
      const field=page.locator('#'+id);
      assert.equal(await field.isDisabled(),false);
      await field.fill('');
    }
    await toggle.uncheck();
    assert.deepEqual(await layout(),protectionLayout);
    for(const id of fieldIds)assert.equal(await page.locator('#'+id).isDisabled(),true);
    assert.deepEqual(await page.evaluate(()=>changedSettings()),[],'Disabled inputs do not replace saved values');
    cases++;
  }
  await page.evaluate(()=>{settingsEditing=false;fillPacketProtection();fillCapacityRetry();settingsEditing=true;});
  const settings=page.locator('#settings-dialog .settings-content');
  assert.equal(await settings.getByRole('switch',{includeHidden:true}).count(),10);
  assert.equal(await settings.getByRole('checkbox',{includeHidden:true}).count(),0);
  await go('compression');
  const zstd=settings.getByRole('switch',{name:'请求压缩'});
  const lossyGroup=settings.getByRole('group',{name:'有损压缩',exact:true});
  const lossy=lossyGroup.getByRole('switch',{name:'有损压缩'});
  const imageLimit=lossyGroup.getByRole('spinbutton',{name:'大小上限',exact:true});
  const sizeProtection=settings.locator('#packet-size-protection');
  const dialogLevel=settings.locator('#zstd-level-open');
  const hint=settings.locator('#zstd-hint');
  assert.equal(await zstd.isChecked(),true);
  assert.equal(await dialogLevel.isEnabled(),true);
  assert.equal(await dialogLevel.innerText(),'16级');
  assert.equal(await settings.locator('#zstd-level-mode').count(),0);
  for(const codec of ['zstd','webp']){
    const dialog=page.locator('#'+codec+'-level-dialog');
    assert.equal(await dialog.getAttribute('aria-describedby'),null);
    assert.equal(await dialog.locator('.dialog-heading + .zstd-level-scroll').count(),1);
  }
  assert.equal(await lossy.isChecked(),false);
  assert.equal(await imageLimit.isDisabled(),true);
  const imageHint=settings.locator('#image-compression-hint');
  const images=settings.getByRole('switch',{name:'图片压缩',exact:true});
  const webpLevel=settings.locator('#webp-level-open'),picker=page.locator('#webp-level-dialog');
  assert.equal(await settings.getByRole('group',{name:'图片压缩'}).getByRole('radio').count(),0);
  assert.equal(await imageHint.innerText(),'使用 WebP 对图片进行无损压缩。');
  assert.equal(await imageHint.locator('strong').textContent(),'WebP');
  assert.equal(await page.locator('#webp-details-dialog').count(),0);
  assert.match(await settings.locator('#image-lossy-hint').innerText(),/单张图片.*无损压缩.*上限.*减少色数.*分辨率.*可能损失细节/);
  assert(await images.isChecked());
  assert.equal(await webpLevel.innerText(),'3级');
  await webpLevel.click();
  assert(await picker.isVisible());
  assert.deepEqual(await picker.locator('tbody tr').evaluateAll(rows=>rows.map(row=>row.dataset.level)),['0','1','2','3','4','5','6']);
  assert.equal(await picker.locator('tbody td.zstd-quality').count(),35);
  assert.equal(await picker.locator('tr.selected').getAttribute('data-level'),'3');
  assert.deepEqual(await picker.locator('tr.selected td.zstd-quality').allTextContents(),
    ['83.21%','72.45%','53.61%','43.30%','99.0 ms']);
  assert(await picker.locator('tbody tr').evaluateAll(rows=>rows.every(row=>{
    const cells=[...row.querySelectorAll('td.zstd-quality')];
    return cells.length===5&&cells.every((cell,i)=>(i===4?/^\d+\.\d ms$/ : /^-?\d+\.\d{2}%$/).test(cell.textContent));
  })));
  await picker.locator('tr.selected td:first-child').hover();
  await checkLevelFrame(picker.locator('tr.selected'));
  await picker.locator('tbody tr:last-child td:last-child').hover();
  await checkLevelFrame(picker.locator('tbody tr:last-child'));
  await page.mouse.move(0,0);
  await page.keyboard.press('Home');
  await checkLevelFrame(picker.locator('tbody tr:first-child'));
  await page.keyboard.press('Enter');
  assert(await picker.isHidden());
  assert.equal(await webpLevel.innerText(),'0级');
  assert.equal(await page.evaluate(()=>readSettingsDraft().webp_level),'0');
  assert(await webpLevel.evaluate(el=>el===document.activeElement));
  await images.uncheck();
  assert(await webpLevel.isDisabled()&&await lossy.isDisabled()&&await imageLimit.isDisabled());
  assert(await dialogLevel.isEnabled());
  await images.check();
  assert.equal(await webpLevel.innerText(),'0级');
  assert(await lossy.isEnabled()&&await imageLimit.isDisabled());
  await webpLevel.click();await picker.locator('tr[data-level="4"] td').last().click();
  assert.equal(await webpLevel.innerText(),'4级');
  assert(await imageLimit.isDisabled());
  await lossy.press('Space');
  assert(await imageLimit.isEnabled(),'Lossy compression works independently of size protection');
  await imageLimit.fill('75');
  assert.equal(await page.evaluate(()=>readSettingsDraft().image_lossy_compression_enabled),true);
  await zstd.press('Space');
  assert.equal(await dialogLevel.isDisabled(),true);
  assert.equal(await page.evaluate(()=>readSettingsDraft().zstd_enabled),false);
  assert.equal(await page.evaluate(()=>readSettingsDraft().zstd_level),'16');
  await go('request-protection');
  await sizeProtection.check();
  await go('compression');
  assert.equal(await zstd.isChecked(),false);
  assert.equal(await dialogLevel.isDisabled(),true);
  assert.equal(await imageLimit.inputValue(),'75');
  const unsaved=await page.evaluate(()=>readSettingsDraft());
  await imageHint.locator('strong').click();
  assert.equal(await page.locator('dialog[open]:not(#settings-dialog)').count(),0);
  assert.deepEqual(await page.evaluate(()=>readSettingsDraft()),unsaved,'Clicking the WebP text leaves settings unchanged');
  await zstd.check();
  assert.equal(await dialogLevel.isEnabled(),true);
  assert.equal(await dialogLevel.innerText(),'16级');
  assert.equal(await hint.textContent(),'使用 zstd 对请求进行无损压缩。');
  assert.equal(await hint.locator('strong').textContent(),'zstd');
  await page.evaluate(()=>uiI18n.setLanguage('en',{persist:false}));
  assert.equal(await hint.textContent(),'Use zstd for lossless request compression.');
  assert.equal(await hint.locator('strong').textContent(),'zstd');
  assert.equal(await imageHint.textContent(),'Use WebP for lossless image compression.');
  assert.equal(await imageHint.locator('strong').textContent(),'WebP');
  assert.match(await settings.locator('#image-lossy-hint').textContent(),/lossless WebP.*per-image limit.*colors.*resolution.*detail may be lost/);
  await page.evaluate(()=>uiI18n.setLanguage('zh',{persist:false}));
  assert.equal(await page.evaluate(()=>readSettingsDraft().zstd_enabled),true);
  await go('request-protection');
  await sizeProtection.uncheck();
  await go('compression');
  assert.equal(await zstd.isChecked(),true);
  assert.equal(await lossy.isChecked(),true);
  assert.equal(await imageLimit.inputValue(),'75');
  assert.equal(await dialogLevel.isEnabled(),true);
  await lossy.uncheck();
  assert(await imageLimit.isDisabled());
  assert.equal(await imageLimit.inputValue(),'35');
  assert.deepEqual(await page.evaluate(()=>changedSettings()),['webp_level']);
  await webpLevel.click();await picker.locator('tr[data-level="3"] td').last().click();
  assert.equal(await webpLevel.innerText(),'3级');
  assert.deepEqual(await page.evaluate(()=>changedSettings()),[]);
  cases++;
  const interactive='input:not([type=hidden]),select,button,a[href],[tabindex]';
  assert.deepEqual(await settings.locator('.settings-row').locator(interactive).evaluateAll(nodes=>
    nodes.filter(node=>!node.closest('.settings-controls')).map(node=>node.id)),['updates-repository','context-defaults-open'],
    'Settings descriptions only contain the GitHub and model defaults links');
  assert.deepEqual(await settings.locator('input[type="number"]').evaluateAll(inputs=>
    inputs.filter(input=>getComputedStyle(input).appearance!=='textfield').map(input=>input.id)),[],
  'Numeric settings use an appearance without spinner controls');
  await settings.evaluate((section,selector)=>{
    window.settingInteractions=[];
    for(const event of ['click','focusin','change']){
      section.addEventListener(event,({target})=>{
        if(target.closest(selector))settingInteractions.push([event,target.id]);
      });
    }
  },interactive);
  const panels=await settings.locator(':scope > section').evaluateAll(nodes=>nodes.map(node=>node.id.replace(/-settings$/,'')));
  for(const panel of panels){
    await go(panel);
    for(const key of await settings.locator('#'+panel+'-settings .settings-key').all()){
      assert.equal(await key.evaluate(node=>node.tagName),'SPAN');
      await key.click();
    }
  }
  async function measureAcrossPanels(selector,measure){
    const result=[];
    for(const panel of panels){
      const elements=settings.locator('#'+panel+'-settings').locator(selector);
      if(!await elements.count())continue;
      await go(panel);
      result.push(...await elements.evaluateAll(measure));
      assert.equal(await settings.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true,panel+' fits the dialog');
    }
    return result;
  }
  assert.deepEqual(await page.evaluate(()=>settingInteractions),[],'Clicking a key never activates or focuses a setting');cases++;
  for(const language of ['zh','en']){
    await page.evaluate(language=>{uiI18n.setLanguage(language,{persist:false});renderContextPlaceholders();settingsLanguage=language;settingsBaseline=readSettingsDraft();},language);
    const names=await settings.locator('.settings-key').allTextContents();
    assert.deepEqual(await settings.locator('.settings-subkey').allTextContents(),language==='zh'
      ?['大小上限','重试次数','等待时间','重试次数','压缩等级','压缩等级','有损压缩','大小上限','自定义值','自定义值','代理地址']
      :['Size limit','Retry count','Wait time','Retry count','Compression level','Compression level','Lossy compression','Size limit','Custom value','Custom value','Proxy address']);
    if(language==='zh'){
      assert.deepEqual(names.filter(name=>!/^\p{Script=Han}{4}$/u.test(name)),[],'Settings keep four-character titles');
    }else{
      assert.deepEqual(names.filter(name=>/\p{Script=Han}/u.test(name)),[],'Setting names are translated');
    }
    await go('request-protection');
    const typography=await page.evaluate(()=>{
      const weight=selector=>Number(getComputedStyle(document.querySelector(selector)).fontWeight);
      return ['.settings-nav [aria-selected=true]','.settings-nav [aria-selected=false]',
        '#packet-size-protection-label','#packet-size-protection-hint','#budget-label','#budget','#budget-unit'].map(weight);
    });
    assert.deepEqual(typography,[600,600,600,400,400,400,400],'All navigation categories and primary labels are semibold');
    assert.equal(await page.locator('#packet-size-protection-hint').evaluate(el=>getComputedStyle(el).fontSize),'11px');
    await enabled.check();assert.equal(await count.isDisabled(),false);
    const retryLayout=await layout();
    await page.locator('#bad-request-retry-count-unit').click();
    assert.equal(await count.evaluate(input=>input===document.activeElement),true,'The unit focuses the number field');
    await count.fill('4');
    const value=await page.evaluate(()=>({draft:readSettingsDraft(),changed:changedSettings()}));
    assert.equal(value.draft.bad_request_retry_enabled,true);
    assert.equal(value.draft.bad_request_retry_max_retries,'4');
    assert.deepEqual(value.changed.sort(),['bad_request_retry_enabled','bad_request_retry_max_retries']);
    await count.fill('10');assert.equal(await count.evaluate(node=>node.checkValidity()),false);
    await count.fill('9');assert.equal(await count.evaluate(node=>node.checkValidity()),true);
    assert.equal(await page.getByRole('switch',{name:language==='zh'?'异常重试':'Retry request errors',exact:true}).getAttribute('id'),'bad-request-retry');
    assert.equal(await context.getAttribute('placeholder'),language==='zh'?'默认':'Default');
    await go('connection');
    assert.equal(await page.getByRole('spinbutton',{name:language==='zh'?'中转入口':'Relay entry',exact:true}).getAttribute('id'),'entry-port');
    await go('record-storage');
    assert.equal(await page.getByRole('spinbutton',{name:language==='zh'?'记录条数':'Request count',exact:true}).getAttribute('id'),'packet-limit');
    assert.equal(await page.getByRole('spinbutton',{name:language==='zh'?'存储容量':'Storage capacity',exact:true}).getAttribute('id'),'storage-limit');
    assert.equal(await page.locator('#budget-label').textContent(),language==='zh'?'大小上限':'Size limit');
    assert.deepEqual(await settings.locator('#context-unit,#compact-unit').allTextContents(),['k','k']);
    assert.equal(await page.locator('#packet-limit-unit').textContent(),language==='zh'?'条':'req.');
    for(const width of [320,540,600,1120]){
      await page.setViewportSize({width,height:900});
      await go('compression');
      assert(await settings.locator('#compression-settings .settings-row').evaluateAll(groups=>groups.length===2&&groups.every(group=>{
        const [primary,...items]=[...group.querySelectorAll('.settings-controls')].map(node=>node.getBoundingClientRect());
        return items.length===(group.id==='image-compression-row'?3:1)&&items.every((item,i)=>
          (i?items[i-1]:primary).bottom<item.top&&Math.abs(primary.right-item.right)<1);
      })),`Compression controls align with their dependent fields at ${width}px in ${language}`);
      assert(await settings.locator('#image-direct-limit').evaluate(input=>{
        const field=input.closest('[data-settings-field]'),row=field.closest('.settings-subrow');
        const dirty=field.classList.contains('settings-dirty');
        field.classList.add('settings-dirty');
        const frame=getComputedStyle(row,'::after'),box=row.getBoundingClientRect();
        const left=box.left+parseFloat(frame.left),right=left+parseFloat(frame.width);
        const aligned=input.labels[0].getBoundingClientRect().left-left===6&&right-box.right===6;
        const parentUnmarked=getComputedStyle(row.previousElementSibling,'::after').content==='none';
        field.classList.toggle('settings-dirty',dirty);
        return aligned&&parentUnmarked;
      }),`The edit outline follows the nested size limit at ${width}px in ${language}`);
      const dark=width===540||width===1120;
      const scheme=page.locator('meta[name="color-scheme"]');
      await scheme.evaluate((meta,dark)=>{meta.content=dark?'dark':'light';},dark);
      await webpLevel.click();
      assert.equal(await picker.locator('h2').innerText(),language==='zh'?'选择 WebP 压缩等级':'Choose WebP compression level');
      assert.deepEqual(await picker.locator('thead tr:first-child th').allTextContents(),
        language==='zh'?['等级','平均压缩率','压缩耗时']:['Level','Average compression','Compression time']);
      assert.equal(await picker.locator('th[scope=colgroup]').getAttribute('colspan'),'4');
      assert.deepEqual(await picker.locator('thead tr:last-child th').allTextContents(),
        language==='zh'?['代码截图','数据表格','折线图','渐变纹理']:['Code','Data tables','Line charts','Textures']);
      assert.doesNotMatch(await picker.innerText(),/50 KB|有损|Lossy/);
      // Measure the labels without the row-wide hover frame extending past the first cell.
      await page.mouse.move(0,0);
      assert(await picker.evaluate(node=>{
        const scroll=node.querySelector('.zstd-level-scroll');
        if(window.innerWidth>=540&&scroll.scrollWidth>scroll.clientWidth+1)return false;
        const labels=[...node.querySelectorAll('thead tr:last-child th')];
        const [level,...values]=node.querySelector('tbody tr').cells;
        const left=level.getBoundingClientRect().left;
        scroll.scrollLeft=scroll.scrollWidth;
        if(Math.abs(left-level.getBoundingClientRect().left)>1)return false;
        scroll.scrollLeft=0;
        if(!labels.every((th,i)=>Math.abs(th.getBoundingClientRect().left-values[i].getBoundingClientRect().left)<1))return false;
        const colors=new Set([...node.querySelectorAll('td.zstd-quality')].map(c=>getComputedStyle(c).backgroundColor));
        return colors.size>=7&&node.scrollWidth<=node.clientWidth+1&&node.getBoundingClientRect().width<=window.innerWidth&&
          [...node.querySelectorAll('th,td')].every(part=>part.scrollWidth<=part.clientWidth+1);
      }),language+' WebP estimates fit inside the scroll area at '+width);
      assert.equal(await picker.evaluate(node=>getComputedStyle(node).colorScheme),dark?'dark':'light');
      await checkLevelRows(picker,width);
      await page.keyboard.press('Escape');
      assert(await picker.isHidden());
      await dialogLevel.click();
      await checkLevelRows(page.locator('#zstd-level-dialog'),width);
      await page.keyboard.press('Escape');
      await scheme.evaluate(meta=>{meta.content='light';});
      cases++;
      const hintOffsets=await measureAcrossPanels('.settings-caption > .settings-note:not([hidden])',notes=>
        notes.filter(note=>note.textContent.trim()).map(note=>{
          const text=document.createRange();
          text.selectNodeContents([...note.childNodes].find(node=>node.textContent.trim()));
          return text.getBoundingClientRect().top-note.previousElementSibling.getBoundingClientRect().bottom;
        }));
      assert.equal(new Set(hintOffsets).size,1,`Description text lines up below each title at ${width}px in ${language}`);
      const rows=await measureAcrossPanels('.settings-row',nodes=>nodes.map((row,index)=>{
        const [caption,controls]=row.children,key=row.querySelector('.settings-key');
        const names=caption.getBoundingClientRect(),values=controls.getBoundingClientRect();
        const label=key.getBoundingClientRect(),hint=row.querySelector('.settings-note:not([hidden])')?.getBoundingClientRect();
        const centered=(a,b)=>Math.abs((a.top+a.bottom)-(b.top+b.bottom))<2;
        const primary=controls.querySelector('input[switch],.settings-value-unit,.image-mode-pills,.language-toggle,input[type=number]');
        const hasDivider=node=>getComputedStyle(node,'::before').height==='1px';
        const divider=hasDivider(row)||(row===row.parentElement.firstElementChild&&hasDivider(row.parentElement));
        const subrows=[...row.querySelectorAll('.settings-subrow')].map((sub,i,siblings)=>{
          const key=sub.querySelector('.settings-subkey'),text=key.getBoundingClientRect();
          const field=sub.querySelector('.settings-value-unit,.settings-switch,button').getBoundingClientRect();
          const rule=getComputedStyle(sub,'::before'),box=sub.getBoundingClientRect();
          const above=i?box.top-siblings[i-1].getBoundingClientRect().bottom:-parseFloat(rule.top)-parseFloat(rule.borderTopWidth);
          const next=nodes[index+1];
          const end=siblings[i+1]?siblings[i+1].getBoundingClientRect().top:
            next?next.getBoundingClientRect().top+parseFloat(getComputedStyle(next,'::before').top):
            row.closest('section').getBoundingClientRect().bottom;
          const caption=sub.querySelector('.settings-caption')?.getBoundingClientRect()||text;
          return {id:key.id,indent:text.left-label.left,right:field.right-values.right,centered:centered(caption,field),
            below:text.top>=Math.max(names.bottom,values.bottom),divider:rule.content!=='none',
            above,after:end-box.bottom,
            insetDash:rule.borderBlockStartStyle==='dashed'&&rule.borderBlockStartWidth==='1px'&&
              Math.abs(box.left+parseFloat(rule.left)-text.left)<1&&parseFloat(rule.right)===0&&
              Math.abs(box.top+parseFloat(rule.top)-Math.max(names.bottom,values.bottom)-above)<=1};
        });
        return {name:key.textContent,x:label.left,below:!hint||hint.top>=label.bottom&&hint.left===label.left,
          subrows,dividerCorrect:divider===(index>0),
          centered:!primary||centered(names,primary.getBoundingClientRect()),
          captionAligned:names.right>values.left||centered(names,values),
          aligned:Math.abs(values.right-row.getBoundingClientRect().right)<1,
          separate:names.right<values.left||names.bottom<values.top};
      }));
      const indent=rows.flatMap(row=>row.subrows)[0].indent;
      for(const {name,x,below,aligned,separate,subrows,dividerCorrect,centered,captionAligned} of rows){
        assert.equal(x,rows[0].x,name+' aligns with the left column');
        if(width>=1120)assert(centered,name+' centers controls on the full caption');
        assert(captionAligned,name+' centers the controls even when the description wraps');
        assert(below,name+' keeps its description beneath the title');
        assert(aligned&&separate,name+' keeps the controls on the right without overlapping the caption');
        assert(dividerCorrect,name+' has a separator only when another setting precedes it');
        if(subrows.length){
          const before=subrows[0].above,after=subrows.at(-1).after;
          assert.equal(before,6,name+' keeps the same divider spacing across settings panels');
          assert(Math.abs(before-after)<=1,name+' balances space outside the dependent fields');
        }
        for(const [index,sub] of subrows.entries()){
          const depth=sub.id==='image-direct-limit-label'?2:1;
          assert(sub.below&&sub.indent===depth*indent&&indent>0,name+' indents fields by their nesting level');
          if(depth===2)assert.equal(subrows[index-1].id,'image-lossy-label');
          assert.equal(sub.divider,index===0,name+' separates the primary control from its dependent fields only once');
          if(index===0)assert(sub.insetDash,name+' uses a dashed divider aligned to the secondary label inside the gap');
          else assert.equal(sub.above,8,name+' leaves 4px between adjacent status frames');
          assert(Math.abs(sub.right)<1,name+' aligns secondary controls with the primary control');
          if(width>=1120)assert(sub.centered,name+' centers secondary labels and controls');
        }
      }
      await go('request-protection');
      if(width===1120&&language==='zh')assert(await settings.evaluate(node=>node.scrollHeight<=node.clientHeight),
        'The default request protection panel fits without scrolling');
      const groups=await settings.locator('#request-protection-settings .settings-row:has(.settings-subrow)').evaluateAll(nodes=>nodes.map(group=>
        [...group.querySelectorAll('input[switch],.settings-value-unit')].map(node=>{
          const {top,right,bottom}=node.getBoundingClientRect();
          const row=node.closest('.settings-subrow');
          if(!row)return {top,right,bottom};
          const control=node.closest('[data-settings-field]'),original=control.className;
          const gaps=['settings-dirty','restart-pending-field'].map(state=>{
            control.classList.remove('settings-dirty','restart-pending-field');
            control.classList.add(state);
            const frame=getComputedStyle(row,'::after');
            const frameTop=row.getBoundingClientRect().top+parseFloat(frame.top);
            const frameBottom=frameTop+parseFloat(frame.height);
            return [top-frameTop-parseFloat(frame.borderTopWidth),frameBottom-parseFloat(frame.borderBottomWidth)-bottom];
          });
          control.className=original;
          return {top,right,bottom,gaps};
        })));
      assert.deepEqual(groups.map(group=>group.length),[2,3,2]);
      for(const group of groups)for(const [index,rect] of group.entries()){
        assert.equal(rect.right,groups[0][0].right,'Switches and numeric inputs share a right edge');
        if(index){
          assert(rect.top>group[index-1].bottom,'Each dependent value occupies a line below the switch');
          for(const [above,below] of rect.gaps)assert(above>=1&&above===below,
            `Expected equal input gaps at ${width}px in ${language}, got ${above}px and ${below}px`);
        }
      }
      await go('context');
      const contextRows=await settings.locator('#context-settings .settings-row').evaluateAll(rows=>rows.map(row=>{
        const [toggle,field]=Array.from(row.querySelectorAll('input[switch],.settings-value-unit'),child=>child.getBoundingClientRect());
        return {fieldLeft:field.left,aligned:toggle.bottom<field.top&&Math.abs(toggle.right-field.right)<1};
      }));
      assert(contextRows.length===2&&contextRows.every(row=>row.aligned&&row.fieldLeft===contextRows[0].fieldLeft),'Context fields line up below their switches');
      const controlSelector='.settings-value-unit,.entry-port-row input,.zstd-level-trigger,.language-toggle,.image-mode-pills';
      const controls=await measureAcrossPanels(controlSelector,fields=>fields.map(field=>{
        const box=field.getBoundingClientRect(),{width,height}=box;
        const id=field.id||field.querySelector('input').id;
        const segmented=field.matches('.language-toggle,.image-mode-pills');
        if(!field.matches('.settings-value-unit'))return {id,width,height,segmented};
        const [input,unit]=field.children;
        const number=input.getBoundingClientRect(),suffix=unit.getBoundingClientRect();
        const style=getComputedStyle(field),border=parseFloat(style.borderRightWidth);
        const unitIsInside=border>0&&number.width>0&&number.right<suffix.left&&suffix.top>=box.top&&suffix.bottom<=box.bottom
          &&Math.abs(box.right-suffix.right-border-parseFloat(style.paddingRight))<1;
        return {id,width,height,segmented,unitIsInside};
      }));
      assert.equal(controls.filter(field=>'unitIsInside' in field).length,9);
      for(const {id,width:controlWidth,height,segmented,unitIsInside} of controls){
        assert.equal(height,30,id+' matches the height of the other settings controls');
        if(width>=1120)assert.equal(controlWidth,segmented?140:96,id+' shares its control column width');
        if(unitIsInside!==undefined)assert(unitIsInside,id+' shows its unit on the right inside the field');
      }
      await go('record-storage');
      const limits=await settings.locator('.record-limit-value').evaluateAll(fields=>fields.map(field=>{
        const [prefix,edit]=field.children;
        const formatted=edit.querySelector('.record-limit-formatted');
        const [row,left,right]=[field,prefix,edit].map(node=>node.getBoundingClientRect());
        return {prefix:prefix.textContent,formatted:formatted.textContent,
          fits:left.right<right.left&&right.right<=row.right+1&&formatted.scrollWidth<=formatted.clientWidth+1,
          separate:getComputedStyle(field).borderInlineEndWidth==='0px'&&parseFloat(getComputedStyle(edit).borderInlineEndWidth)>0};
      }));
      assert.deepEqual(limits,[
        {prefix:'10,000/',formatted:'100,000',fits:true,separate:true},
        {prefix:'711.12/',formatted:'1,000',fits:true,separate:true},
      ],`Only the limit and unit share a field at ${width}px in ${language}`);
      cases++;
    }
    assert.equal(await enabled.getAttribute('data-settings-field'),null,'no native restart is needed');
    await go('request-protection');
    await enabled.uncheck();await count.evaluate(node=>{node.value='';});
    assert.equal(await count.isDisabled(),true);
    assert.deepEqual(await layout(),retryLayout,'Disabled retry fields keep their position');
    assert.deepEqual(await page.evaluate(()=>changedSettings()),[],'an unchecked count does not leave a dirty draft');cases++;
  }
  await go('context');
  const windowHelp=page.locator('#context-window-hint'),compactHelp=page.locator('#context-compact-hint');
  const defaultsTrigger=windowHelp.locator('#context-defaults-open'),defaultsDialog=page.locator('#context-defaults-dialog');
  for(const [language,width,windowText,compactText] of [
    ['zh',1120,'模型一次可处理的 token 数量上限，未设置时使用模型默认值','上下文用量达到此值时自动压缩会话历史，未设置时使用模型默认值'],
    ['en',320,'Maximum tokens the model can process at once. Leave unset to use Model defaults','Codex compacts the conversation at this token count. Leave unset to use the model default'],
  ]){
    await page.evaluate(language=>uiI18n.setLanguage(language,{persist:false}),language);
    await page.setViewportSize({width,height:900});
    const draft=await page.evaluate(()=>readSettingsDraft());
    assert.equal(await windowHelp.textContent(),windowText);
    assert.equal(await compactHelp.textContent(),compactText);
    const customNames=language==='zh'?['窗口大小 自定义值','压缩阈值 自定义值']
      :['Window size Custom value','Auto-compaction threshold Custom value'];
    for(const [i,id] of ['context-tokens','compact-tokens'].entries()){
      const field=page.getByRole('spinbutton',{name:customNames[i],exact:true});
      assert.equal(await field.getAttribute('id'),id,'The shared custom value label includes its setting for screen readers');
    }
    assert((await defaultsTrigger.boundingBox()).height>=24,'Model defaults retains its click target');
    await page.mouse.move(0,0);
    const protectionBackground=()=>page.locator('.settings-nav [data-panel="request-protection-settings"]')
      .evaluate(row=>getComputedStyle(row).backgroundColor);
    const idle=await protectionBackground();
    if(language==='zh'){
      await defaultsTrigger.hover();
      assert.notEqual(await protectionBackground(),idle,'Hover highlights size protection');
      await page.mouse.move(0,0);
      assert.equal(await protectionBackground(),idle);
      await defaultsTrigger.click();
    }else{
      await contextSwitch.focus();
      await page.keyboard.press('Shift+Tab');
      assert(await defaultsTrigger.evaluate(node=>node.matches(':focus-visible')));
      assert.notEqual(await protectionBackground(),idle,'Keyboard focus also highlights size protection');
      await page.keyboard.press('Enter');
    }
    assert(await defaultsDialog.evaluate(node=>node.matches(':modal')));
    assert.equal(await defaultsDialog.locator('thead th').nth(1).textContent(),language==='zh'?'窗口大小（k）':'Window size (k)');
    assert.deepEqual(await defaultsDialog.locator('tbody tr').evaluateAll(rows=>rows.map(row=>
      Array.from(row.cells,cell=>cell.textContent))),[['fixture','475','450'],['partial','—','12.345']]);
    const close=defaultsDialog.locator('button');
    assert(await close.evaluate(node=>node===document.activeElement));
    assert(await defaultsDialog.locator('#context-defaults-scroll').evaluate(node=>node.scrollWidth<=node.clientWidth+1));
    if(language==='zh')await close.click();
    else await page.keyboard.press('Escape');
    assert.equal(await defaultsDialog.isVisible(),false);
    assert(await defaultsTrigger.evaluate(node=>node===document.activeElement));
    assert.deepEqual(await page.evaluate(()=>readSettingsDraft()),draft);
    cases++;
  }
  await page.evaluate(()=>{delete contextSettings.model_defaults;});
  await defaultsTrigger.click();
  assert.equal(await defaultsDialog.locator('#context-defaults-message').textContent(),'No model defaults could be read from the local catalog');
  assert.equal(await defaultsDialog.locator('table').isVisible(),false);
  await page.keyboard.press('Escape');cases++;
  await go('record-storage');
  const storageLimit=page.locator('#storage-limit');
  const displayedLimit=storageLimit.locator('..').locator('.record-limit-formatted');
  assert.equal(await displayedLimit.isVisible(),true);
  await storageLimit.fill('1200');
  assert.equal(await displayedLimit.isVisible(),false,'Editing shows the native numeric input');
  const outlines=await storageLimit.evaluate(input=>[
    getComputedStyle(input).outlineStyle,
    getComputedStyle(input.closest('.settings-value-unit')).outlineStyle,
  ]);
  assert.deepEqual(outlines,['none','none'],'Editing a number adds no focus frame around the input or its unit');
  await page.evaluate(()=>{
    renderRecordLimit($('storage-limit'));
    state.status.storage={count:10001,stored:1711120000};renderStorageInfo();
  });
  assert.equal(await storageLimit.inputValue(),'1200','A storage refresh preserves the edit');
  await storageLimit.blur();
  assert.equal(await displayedLimit.isVisible(),true);
  assert.equal(await displayedLimit.textContent(),'1,200');
  assert.equal(await page.locator('#storage-limit-usage').textContent(),'1,711.12');
  assert.equal(await page.evaluate(()=>readSettingsDraft().max_storage_mb),'1200');cases++;
  for(const [panel,id] of [['record-storage','storage-dir'],['connection','entry-port']]){
    await go(panel);
    const input=page.locator('#'+id);
    await input.click();
    assert(await input.evaluate(node=>document.activeElement===node&&getComputedStyle(node).outlineStyle==='none'),
      'Focusing '+id+' adds no blue outline');
  }
  await page.evaluate(()=>{settingsSaving=true;fillBadRequestRetry();});
  assert.equal(await enabled.isDisabled(),true);assert.equal(await count.isDisabled(),true);cases++;
  await page.evaluate(()=>{settingsSaving=false;settingsEditing=false;state.status={bad_request_retry_enabled:true,bad_request_retry_max_retries:7};fillBadRequestRetry();});
  assert.equal(await enabled.isChecked(),true);assert.equal(await count.inputValue(),'7');assert.equal(await count.isDisabled(),false);cases++;
  console.log(JSON.stringify({bad_request_settings:'passed',browser_cases:cases}));
}
run().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{if(browser)await browser.close();});
