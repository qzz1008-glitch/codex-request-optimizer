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
const compressionLevels=source.slice(source.indexOf('function fillImageTarget()'),source.indexOf('function renderZstdLevelRows()'));
const draft=source.slice(source.indexOf('function readSettingsDraft()'),source.indexOf('function setSettingsMessage('));
const formats=source.slice(source.indexOf('const nf = '),source.indexOf('let workspaceView='));
const storage=source.slice(source.indexOf('function renderStorageInfo()'),source.indexOf('function signed('));
let browser,cases=0;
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
      packet_size_protection_enabled:false,budget_bytes:1000000,auto_zstd_level_enabled:false,
      zstd_level:3,image_lossy_compression_enabled:false,image_direct_limit_bytes:35000,
    }};
    window.contextSettings=null;window.contextCustomValues=new Map();
    window.renderRecordScope=()=>{};
    window.setText=(node,value)=>node.textContent=value;
    window.el=(tag,cls,text='')=>Object.assign(document.createElement(tag),{className:cls||'',textContent:text});
    window.settingsBaseline=null;
  });
  await page.addScriptTag({content:[controls,protection,compressionLevels,draft,formats,storage].join('\n')});
  await page.evaluate(()=>{
    fillBadRequestRetry();fillCapacityRetry();fillPacketProtection();fillImageTarget();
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
  assert.equal(await settings.getByRole('switch',{includeHidden:true}).count(),8);
  assert.equal(await settings.getByRole('checkbox',{includeHidden:true}).count(),0);
  await go('compression');
  const compressionMode=settings.getByRole('group',{name:'请求压缩'});
  const manual=compressionMode.getByRole('radio',{name:'手动'});
  const automatic=compressionMode.getByRole('radio',{name:'自动'});
  const lossy=settings.getByRole('switch',{name:'有损压缩'});
  const imageLimit=settings.getByRole('spinbutton',{name:'大小阈值'});
  const sizeProtection=settings.locator('#packet-size-protection');
  const protectionRow=page.locator('.settings-nav [data-panel="request-protection-settings"]');
  const protectionBackground=()=>protectionRow.evaluate(row=>getComputedStyle(row).backgroundColor);
  const sizeRowDimensions=()=>protectionRow.evaluate(row=>[row.offsetWidth,row.offsetHeight]);
  const dialogLevel=settings.locator('#zstd-level-open');
  const hint=settings.locator('#auto-zstd-level-hint');
  assert.deepEqual(await compressionMode.locator('label').allTextContents(),['自动','手动']);
  assert.equal(await manual.isChecked(),true);
  assert.equal(await automatic.isDisabled(),true);
  assert.equal(await lossy.isChecked(),false);
  assert.equal(await imageLimit.isDisabled(),true);
  const webp=settings.getByRole('button',{name:'WebP 压缩'}),details=page.locator('#webp-details-dialog');
  assert.equal(await settings.getByRole('group',{name:'图片压缩'}).getByRole('radio').count(),0);
  assert.match(await settings.locator('#image-lossy-hint').innerText(),/固定使用 WebP 无损压缩.*大小阈值为参考/);
  await webp.press('Enter');
  assert(await details.isVisible());
  assert.equal(await details.locator('button').count(),1);
  assert.equal(await details.locator('input,select').count(),0);
  await page.keyboard.press('Escape');
  assert(await details.isHidden());
  assert(await webp.evaluate(el=>el===document.activeElement));
  assert(await imageLimit.isDisabled());
  await lossy.press('Space');
  assert(await imageLimit.isEnabled(),'Lossy compression works independently of size protection');
  await imageLimit.fill('75');
  assert.equal(await page.evaluate(()=>readSettingsDraft().image_lossy_compression_enabled),true);
  const normalBackground=await protectionBackground(),normalSize=await sizeRowDimensions();
  const autoLabel=settings.locator('label[for="auto-zstd-level"]');
  await autoLabel.hover();
  assert.notEqual(await protectionBackground(),normalBackground,'Hovering unavailable Auto highlights its prerequisite');
  assert.deepEqual(await sizeRowDimensions(),normalSize,'The highlight preserves layout');
  await page.mouse.move(1,1);
  assert.equal(await protectionBackground(),normalBackground);
  await go('request-protection');
  await sizeProtection.check();
  await go('compression');
  await autoLabel.hover();
  assert.equal(await protectionBackground(),normalBackground,'Enabled Auto does not highlight size protection');
  await manual.press('ArrowLeft');
  assert.equal(await automatic.isChecked(),true);
  assert.equal(await dialogLevel.isDisabled(),true);
  assert.equal(await page.evaluate(()=>readSettingsDraft().auto_zstd_level_enabled),true);
  assert.equal(await hint.textContent(),'按大小保护上限动态调整 zstd 压缩策略');
  assert.equal(await imageLimit.inputValue(),'75');
  const unsaved=await page.evaluate(()=>readSettingsDraft());
  await webp.click();
  await details.getByRole('button',{name:'关闭压缩效果'}).click();
  assert.deepEqual(await page.evaluate(()=>readSettingsDraft()),unsaved,'Inspecting WebP savings preserves edits');
  await automatic.press('ArrowRight');
  assert.equal(await manual.isChecked(),true);
  assert.equal(await dialogLevel.isDisabled(),false);
  assert.equal(await hint.textContent(),'手动选择 zstd 压缩等级');
  await page.evaluate(()=>uiI18n.setLanguage('en',{persist:false}));
  assert.equal(await hint.textContent(),'Manually select a zstd compression level');
  assert.match(await settings.locator('#image-lossy-hint').textContent(),/lossless WebP.*as a target for each image/);
  await page.evaluate(()=>uiI18n.setLanguage('zh',{persist:false}));
  assert.equal(await page.evaluate(()=>readSettingsDraft().auto_zstd_level_enabled),false);
  await manual.press('ArrowLeft');
  await go('request-protection');
  await sizeProtection.uncheck();
  await go('compression');
  assert.equal(await manual.isChecked(),true);
  assert.equal(await lossy.isChecked(),true);
  assert.equal(await imageLimit.inputValue(),'75');
  assert.equal(await hint.textContent(),'手动选择 zstd 压缩等级。开启大小保护后可切换为自动');
  await lossy.uncheck();
  assert(await imageLimit.isDisabled());
  assert.equal(await imageLimit.inputValue(),'35');
  assert.deepEqual(await page.evaluate(()=>changedSettings()),[]);
  cases++;
  const interactive='input:not([type=hidden]),select,button,a[href],[tabindex]';
  assert.deepEqual(await settings.locator('.settings-row').locator(interactive).evaluateAll(nodes=>
    nodes.filter(node=>!node.closest('.settings-controls')).map(node=>node.id)),['updates-repository','context-defaults-open'],
    'Only the GitHub and model defaults links belong in settings descriptions');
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
    for(const id of ['auto-zstd-level','zstd-level-open'])$(id).disabled=false;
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
      ?['大小上限','重试次数','等待时间','重试次数','压缩等级','有损压缩','大小阈值','窗口大小','触发用量','代理地址']
      :['Size limit','Retry count','Wait time','Retry count','Compression level','Lossy compression','Size threshold','Window size','Token threshold','Proxy address']);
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
        return items.length===(group.id==='image-compression-row'?2:1)&&items.every((item,i)=>
          (i?items[i-1]:primary).bottom<item.top&&Math.abs(primary.right-item.right)<1);
      })),`Compression controls align with their dependent fields at ${width}px in ${language}`);
      const dark=width===540||width===1120;
      const scheme=page.locator('meta[name="color-scheme"]');
      await scheme.evaluate((meta,dark)=>{meta.content=dark?'dark':'light';},dark);
      await settings.locator('#webp-details-open').click();
      assert.equal(await details.locator('h2').innerText(),language==='zh'?'WebP 无损压缩效果':'Lossless WebP results');
      assert.deepEqual(await details.locator('thead th[scope="col"]').allTextContents(),
        language==='zh'?['图片类型','平均压缩率']:['Image type','Average compression']);
      assert.deepEqual(await details.locator('tbody th[scope="row"]').allTextContents(),
        language==='zh'?['代码截图','数据表格','折线图','渐变纹理']:['Code','Data tables','Line charts','Textures']);
      assert.deepEqual(await details.locator('tbody td').allTextContents(),['83.2%','72.5%','51.5%','43.6%']);
      assert.equal(await details.locator('p').count(),0);
      assert.equal(await details.getAttribute('aria-describedby'),null);
      assert.equal(await details.locator('thead th').last().evaluate(th=>getComputedStyle(th).textAlign),'center');
      assert(await details.evaluate(node=>[node,node.querySelector('#webp-details-scroll'),...node.querySelectorAll('th,td')].every(
        part=>part.scrollWidth<=part.clientWidth+1)),language+' WebP results fit at '+width);
      assert.equal(await details.evaluate(node=>getComputedStyle(node).colorScheme),dark?'dark':'light');
      assert(await details.evaluate(node=>{
        const cells=[...node.querySelectorAll('td')],first=node.querySelector('meter').getBoundingClientRect();
        return node.clientWidth<=420&&cells.every(cell=>{
          const bar=cell.querySelector('meter'),label=cell.querySelector('strong'),box=bar.getBoundingClientRect();
          return bar.max===100&&Math.abs(bar.value-parseFloat(label.textContent))<.01&&
            box.width>40&&Math.abs(box.left-first.left)<1&&Math.abs(box.right-first.right)<1&&
            box.right<label.getBoundingClientRect().left;
        });
      }),'Savings bars align and leave room for percentages in both themes');
      await details.locator('button').click();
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
        const primary=controls.querySelector('input[switch],.settings-value-unit,.image-mode-pills,.language-toggle,input[type=number],#webp-details-open');
        const hasDivider=node=>getComputedStyle(node,'::before').height==='1px';
        const divider=hasDivider(row)||(row===row.parentElement.firstElementChild&&hasDivider(row.parentElement));
        const subrows=[...row.querySelectorAll('.settings-subrow')].map((sub,i,siblings)=>{
          const text=sub.querySelector('.settings-subkey').getBoundingClientRect();
          const field=sub.querySelector('.settings-value-unit,.settings-switch,button').getBoundingClientRect();
          const rule=getComputedStyle(sub,'::before'),box=sub.getBoundingClientRect();
          const above=i?box.top-siblings[i-1].getBoundingClientRect().bottom:-parseFloat(rule.top)-parseFloat(rule.borderTopWidth);
          const next=nodes[index+1];
          const end=siblings[i+1]?siblings[i+1].getBoundingClientRect().top:
            next?next.getBoundingClientRect().top+parseFloat(getComputedStyle(next,'::before').top):
            row.closest('section').getBoundingClientRect().bottom;
          return {indent:text.left-label.left,right:field.right-values.right,centered:centered(text,field),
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
          assert(sub.below&&sub.indent===indent&&indent>0,name+' groups and indents secondary fields');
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
    ['zh',1120,'单次请求可用的上下文上限，未设置时使用模型默认值','触发会话压缩的上下文阈值，未设置时为窗口上限的 90%'],
    ['en',320,'Maximum usable context per request. If unset, uses Model defaults','Context threshold for automatic compaction. If unset, uses 90% of the context window limit'],
  ]){
    await page.evaluate(language=>uiI18n.setLanguage(language,{persist:false}),language);
    await page.setViewportSize({width,height:900});
    const draft=await page.evaluate(()=>readSettingsDraft());
    assert.equal(await windowHelp.textContent(),windowText);
    assert.equal(await compactHelp.textContent(),compactText);
    assert((await defaultsTrigger.boundingBox()).height>=24,'Model defaults retains its click target');
    await page.mouse.move(0,0);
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
