/* Desktop appearance drafts, live theme changes and shared tray colors. */
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
let chromium;
try {({chromium}=require('playwright'));} catch (_) {console.log('Appearance checks skipped: Playwright unavailable');process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(process.platform==='win32'&&fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log('Appearance checks skipped: browser unavailable');process.exit(0);}

const assets=path.join(__dirname,'../packet_inspector/ui');
const scheme=page=>page.evaluate(()=>getComputedStyle(document.documentElement).colorScheme==='dark'?'dark':'light');
const styles=(page,selector)=>page.locator(selector).evaluate(node=>{
  const style=getComputedStyle(node);
  return {background:style.backgroundColor,text:style.color};
});
function luminance(color){
  const channels=color.match(/\d+/g).slice(0,3).map(value=>Number(value)/255).map(value=>value<=.04045?value/12.92:((value+.055)/1.055)**2.4);
  return channels[0]*.2126+channels[1]*.7152+channels[2]*.0722;
}
function contrastRatio(first,second){
  const levels=[luminance(first),luminance(second)];
  return (Math.max(...levels)+.05)/(Math.min(...levels)+.05);
}

async function checkLogoMotion(page){
  await page.bringToFront();
  const logo=page.locator('.brand');
  assert.equal(await logo.locator('button,[role="button"],[tabindex],[title]').count(),0,'The mark has no toggle or tooltip');
  const motion=await logo.evaluate(async el=>{
    const lights=el.getAnimations({subtree:true}),svg=el.querySelector('svg');
    const fixedColors=[...el.querySelectorAll('stop')].every(stop=>!stop.getAnimations().length);
    const continuous=lights.every(a=>a.effect.getTiming().iterations===Infinity&&a.playState==='running');
    el.click();
    await refreshStatus();
    const stable=lights.every(a=>el.getAnimations({subtree:true}).includes(a));
    const inverse=svg.getScreenCTM().inverse();
    const traces=[...el.querySelectorAll('.logo-trace')].map((node,index)=>{
      const path=el.querySelector(index?'#header-logo-funnel-cross-lower':'#header-logo-funnel-cross-upper');
      const ribbon=path.getBBox(),light=node.getBBox();
      const [loop]=node.getAnimations();
      const {duration,delay}=loop.effect.getTiming();
      // Sample the bright head in the original mark's coordinates, including the mirrored ribbon.
      const points=Array.from({length:65},(_,i)=>{
        loop.currentTime=delay+duration*(1+Math.min(i/64,.9999));
        return new DOMPoint(0,0).matrixTransform(inverse.multiply(node.getScreenCTM()));
      });
      const visible=points.filter(p=>p.x>ribbon.x&&p.x<ribbon.x+ribbon.width);
      const steps=points.slice(1).map((p,i)=>Math.hypot(p.x-points[i].x,p.y-points[i].y));
      return {
        phase:-delay/duration,
        onCurve:visible.length>32&&visible.every(p=>path.isPointInFill(p)),
        forward:points.slice(1).every((p,i)=>p.x>points[i].x),
        uniform:Math.min(...steps)>.8*Math.max(...steps),
        hiddenWrap:points[0].x+light.x+light.width<=ribbon.x&&points.at(-1).x+light.x>=ribbon.x+ribbon.width
      };
    });
    return {continuous,stable,traces,fixedColors};
  });
  assert.ok(motion.continuous&&motion.stable,'Clicks and polling leave the continuous highlights running');
  assert.ok(motion.fixedColors,'The underlying logo colors stay fixed');
  assert.equal(motion.traces.length,2);
  assert.ok(Math.abs(motion.traces[1].phase-motion.traces[0].phase-.5)<.001,'Highlights alternate at the crossing');
  for(const trace of motion.traces){
    assert.ok(trace.onCurve,'The light travels inside its ribbon');
    assert.ok(trace.forward&&trace.uniform,'The light moves forward at a steady speed');
    assert.ok(trace.hiddenWrap,'The entire trail clears the ribbon before the loop restarts');
  }
  for(const media of [{reducedMotion:'reduce'},{forcedColors:'active',reducedMotion:'no-preference'}]){
    await page.emulateMedia(media);
    assert.equal(await logo.evaluate(el=>el.getAnimations({subtree:true}).length),0,'Accessibility overrides keep the original logo static');
    assert.equal(await logo.locator('.logo-light').isVisible(),false);
  }
  await page.emulateMedia({reducedMotion:'no-preference',forcedColors:'none'});
}

async function checkViewMotion(page){
  await page.bringToFront();
  await page.locator('#view-sharing').waitFor({state:'visible'});
  const switches=await page.evaluate(()=>{
    const group=document.getElementById('view-toggle'),buttons=[...group.querySelectorAll('button')];
    const anchored=CSS.supports('(position-anchor:--active-view) and (width:anchor-size(width))');
    const center=()=>{
      const style=getComputedStyle(group,'::before');
      return parseFloat(style.left)+parseFloat(style.width)/2;
    };
    const checks=[];
    let current=0;
    for(const next of [1,2,0,2,1,0]){
      const panel=document.getElementById(current===2||next===2?'sharing-view':'token-trend-view');
      const from=center(),target=buttons[next].getBoundingClientRect();
      const to=target.left+target.width/2-group.getBoundingClientRect().left;
      buttons[next].click();
      const marker=group.getAnimations({subtree:true}).find(a=>a.transitionProperty==='left');
      const slide=panel.getAnimations().find(a=>a.transitionProperty==='transform');
      if(anchored){
        if(!marker||!slide)throw Error('Missing view transition '+current+' -> '+next);
        const timing=slide.effect.getTiming(),other=marker.effect.getTiming();
        checks.push(timing.duration===other.duration&&timing.easing===other.easing);
        marker.currentTime=slide.currentTime=timing.duration/4;
        const dx=new DOMMatrixReadOnly(getComputedStyle(panel).transform).m41/panel.offsetWidth;
        const distance=(center()-from)/(to-from);
        checks.push(distance>0&&distance<1&&Math.abs(distance-(next>current?1-dx:dx))<.002);
      }
      for(const effect of [...group.getAnimations({subtree:true}),...panel.getAnimations()])effect.finish();
      checks.push(buttons[next].getAttribute('aria-pressed')==='true'&&(!anchored||Math.abs(center()-to)<.1));
      checks.push([group,buttons[next]].every(node=>getComputedStyle(node,'::after').content==='none'));
      const face=getComputedStyle(anchored?group:buttons[next],'::before');
      checks.push(face.content!=='none'&&face.boxShadow.includes('inset'));
      current=next;
    }
    return checks;
  });
  assert.ok(switches.every(Boolean),'The selected background tracks all six view changes without an underline');
  await page.emulateMedia({reducedMotion:'reduce'});
  const immediate=await page.evaluate(()=>{
    const group=document.getElementById('view-toggle');
    document.getElementById('view-trends').click();
    const moving=group.getAnimations({subtree:true}).length||document.getElementById('token-trend-view').getAnimations().length;
    document.getElementById('view-records').click();
    return !moving;
  });
  assert.ok(immediate,'Reduced motion switches both views immediately');
  await page.emulateMedia({reducedMotion:'no-preference'});
}

async function run(){
  const browser=await chromium.launch({executablePath,headless:true});
  try {
    const context=await browser.newContext({viewport:{width:1280,height:760},colorScheme:'dark',reducedMotion:'no-preference'});
    const status={profile:{active:false},storage:{count:0,stored:0,revision:1},max_packets:2000,ui_language:'zh'};
    const responses={
      '/api/status':status,'/api/context-settings':{context_tokens:null,compact_tokens:null,max_context_tokens:500000},
      '/api/packet-filters':{statuses:[],kinds:[],threads:[]},'/api/packets':[],
      '/api/session-summaries':{state:'available',sessions:[]},'/api/connections':{targets:[]},'/api/updates':{state:'idle'}
    };
    let saved='light',rejectSave=false,olderDesktop=false;
    const writes=[],acknowledgements=[];
    await context.route('http://appearance.test/**',async route=>{
      const request=route.request(),url=new URL(request.url()),endpoint=url.pathname;
      if(endpoint==='/api/updates'&&request.method()==='POST'){
        const data=request.postDataJSON();
        acknowledgements.push(data);
        if(data.action==='acknowledge')responses[endpoint].seen_version=data.version;
        return route.fulfill({json:responses[endpoint]});
      }
      if(request.method()==='POST'){
        const data=request.postDataJSON();writes.push([endpoint,data]);
        if(rejectSave)return route.fulfill({status:500,json:{error:'界面主题未保存，请重试。'}});
        saved=data.theme;return route.fulfill({json:{theme:saved}});
      }
      if(endpoint.startsWith('/api/'))return route.fulfill({json:responses[endpoint]??{}});
      const file=endpoint==='/'?'index.html':endpoint.slice(1);
      const extension=path.extname(file),types={'.html':'text/html','.js':'text/javascript','.css':'text/css'};
      if(!types[extension])return route.fulfill({status:404});
      let body=fs.readFileSync(path.join(assets,file),'utf8');
      if(extension==='.html'&&!olderDesktop){
        body=body.replace('name="color-scheme" content="light"',`name="color-scheme" content="${saved==='system'?'light dark':saved}" data-saved-theme="${saved}"`);
      }
      return route.fulfill({contentType:types[extension]+'; charset=utf-8',body});
    });

    const page=await context.newPage(),tray=await context.newPage(),errors=[];
    for(const view of [page,tray])view.on('pageerror',error=>errors.push(error.message));
    await Promise.all([page.goto('http://appearance.test/'),tray.goto('http://appearance.test/tray.html')]);
    assert.equal(await scheme(page),'light','Existing installs remain light even on a dark OS');
    assert.equal(await page.locator('.app-header :is(#ui-refresh,#desktop-build,.brand-wordmark)').count(),0);
    assert.equal(await page.locator('.brand svg').isVisible(),true,'Logo renders even on a host serving only the original UI files');
    assert.equal(await page.locator('.brand img').count(),0);
    assert.deepEqual(await page.locator('#view-toggle button').evaluateAll(buttons=>buttons.map(button=>
      [button.textContent.trim(),button.title,button.getAttribute('aria-label')])),
      ['记录','趋势','共享'].map(name=>['',name,name]));
    assert.equal(await page.locator('.app-header').evaluate(header=>{
      const views=header.querySelector('#view-toggle').getBoundingClientRect();
      const actions=header.querySelector('.header-actions').getBoundingClientRect();
      return Math.abs(views.left+views.width/2-innerWidth/2)<1 && views.right<actions.left;
    }),true,'The view switch stays at the window center');
    await checkLogoMotion(page);
    await checkViewMotion(page);
    const open=async()=>{
      await page.locator('#settings-open').click();
      await page.locator('#settings-dialog').waitFor({state:'visible'});
    };
    const close=()=>page.locator('#settings-close').click();
    const choice=page.locator('#ui-theme'),dark=page.locator('#ui-theme-dark'),light=page.locator('#ui-theme-light');
    const saveButton=page.locator('#settings-save'),save=()=>saveButton.click();
    const waitForTheme=(view,dark)=>view.waitForFunction(dark=>(getComputedStyle(document.documentElement).colorScheme==='dark')===dark,dark);
    await page.evaluate(()=>{renderWindowState({enabled:true,maximized:false});});
    assert.equal(await page.evaluate(()=>document.elementFromPoint(innerWidth/2,2).closest('.app-header')!==null),true);
    await open();
    assert.equal(await choice.evaluate(node=>node.closest('.settings-row').previousElementSibling.dataset.settingsField),'language');
    const group=page.getByRole('group',{name:'界面主题'});
    assert.equal(await group.getByRole('radio').count(),2);
    assert.deepEqual(await group.locator('label span').evaluateAll(labels=>labels.map(label=>getComputedStyle(label).fontWeight)),
      ['400','400'],'Theme choices use regular font weight');
    assert.equal(await group.getByRole('radio',{name:'浅色'}).isChecked(),true);
    await light.press('ArrowLeft');
    assert.equal(await dark.isChecked(),true,'The arrow key changes the selected theme');
    assert.equal(await dark.evaluate(input=>getComputedStyle(input.nextElementSibling).outlineStyle),'solid');
    assert.equal(await scheme(page),'dark','Changing the selection previews the new theme');
    assert.equal(await scheme(tray),'light','A preview does not change the tray');
    assert.equal(await page.evaluate(()=>uiAppearance.theme),'light');
    assert.equal(await page.evaluate(()=>{
      const settings=document.getElementById('settings-dialog');
      return document.elementFromPoint(innerWidth/2,2)===settings;
    }),true,'The settings backdrop covers the top of the desktop title bar');
    assert.equal(await page.locator('#settings-dialog').evaluate(dialog=>getComputedStyle(dialog,'::backdrop').backgroundColor),
      'rgba(5, 8, 13, 0.7)','The dark backdrop dims the desktop title bar with the rest of the page');
    await page.locator('#settings-restore').click();
    assert.equal(await light.isChecked(),true);assert.equal(await scheme(page),'light');
    await dark.click();await close();await open();
    assert.equal(await light.isChecked(),true);assert.equal(await scheme(page),'light');assert.deepEqual(writes,[]);

    await dark.click();await save();
    await waitForTheme(tray,true);
    assert.deepEqual(writes,[['/api/appearance',{theme:'dark'}]]);
    for(const [view,selector] of [
      [page,'.app-header'],[page,'.sessions-sidebar'],[page,'.requests-sidebar'],[page,'.detail'],[page,'.app-footer'],
      [page,'.trend-charts'],[page,'.sharing-section:first-child'],[page,'#settings-dialog'],[tray,'.tray-panel']
    ]){
      const {background,text}=await styles(view,selector),luminanceBG=luminance(background);
      assert(!background.startsWith('rgba')&&luminanceBG<.1,`${selector} uses a dark surface (${background})`);
      assert(contrastRatio(text,background)>=4.5,`${selector} text contrasts with the dark surface`);
    }
    const darkChoiceSelector='#ui-theme-dark+span';
    const darkChoice=await styles(page,darkChoiceSelector),track=await styles(page,'#ui-theme');
    assert(contrastRatio(darkChoice.background,track.background)>=3,'The dark choice stands out from its control');
    assert(contrastRatio(darkChoice.text,darkChoice.background)>=4.5,'The dark choice text is readable');
    await dark.hover();
    const hoveredChoice=await styles(page,darkChoiceSelector);
    assert.notEqual(hoveredChoice.background,darkChoice.background,'The dark choice changes shade on hover');
    assert(contrastRatio(hoveredChoice.text,hoveredChoice.background)>=4.5,'The hovered dark choice text is readable');
    const button=await styles(page,'#settings-save');
    assert(contrastRatio(button.background,button.text)>=4.5,'Filled buttons use a readable foreground');
    await page.emulateMedia({colorScheme:'light'});
    assert.equal(await scheme(page),'dark','An explicit choice does not follow OS changes');
    await close();await page.reload();await open();
    assert.equal(await dark.isChecked(),true);
    await page.evaluate(()=>uiI18n.setLanguage('en',{persist:false}));
    const englishGroup=page.getByRole('group',{name:'Appearance'});
    assert.equal(await englishGroup.getByRole('radio',{name:'Dark'}).isChecked(),true);
    assert.equal(await englishGroup.getByRole('radio',{name:'Light'}).isChecked(),false);
    await page.emulateMedia({forcedColors:'active'});
    assert.equal(await dark.evaluate(input=>getComputedStyle(input.nextElementSibling).forcedColorAdjust),'none');
    await page.emulateMedia({forcedColors:'none'});

    saved='system';
    await close();await page.reload();await open();
    await waitForTheme(page,false);
    assert.equal(await light.isChecked(),true);
    assert.equal(await saveButton.isDisabled(),true,'An existing system preference is preserved until a choice is made');
    await page.emulateMedia({colorScheme:'dark'});await waitForTheme(page,true);
    assert.equal(await dark.isChecked(),true);
    await page.emulateMedia({colorScheme:'light'});await waitForTheme(page,false);
    rejectSave=true;
    await dark.click();await save();
    await page.waitForFunction(()=>document.querySelector('#settings-message').classList.contains('error'));
    assert.equal(await page.evaluate(()=>uiAppearance.theme),'system','A failed write keeps the saved choice');
    await close();assert.equal(await scheme(page),'light','Closing after a failed write discards the preview');

    rejectSave=false;await open();await light.click();await save();
    await page.waitForFunction(()=>uiAppearance.theme==='light'&&!settingsSaving);
    assert.deepEqual(writes.at(-1),['/api/appearance',{theme:'light'}],'Clicking the current system color chooses a fixed theme');
    await page.emulateMedia({colorScheme:'dark'});
    assert.equal(await scheme(page),'light');

    olderDesktop=true;
    await page.goto('http://appearance.test/');await open();
    const count=writes.length;
    await dark.click();await save();
    await page.waitForFunction(()=>uiAppearance.theme==='dark'&&!settingsSaving);
    await page.reload();await waitForTheme(page,true);
    assert.equal(writes.length,count,'A hot reload under an older desktop can use local storage');

    const gear=page.locator('#settings-open'),dot=page.locator('#settings-open.has-update');
    const gearBounds=await gear.boundingBox();
    assert.equal(await dot.count(),0);
    const release=responses['/api/updates']={state:'available',repository:'owner/app',current_version:'1.0.0',latest_version:'1.1.0',seen_version:''};
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
    await dot.waitFor({state:'visible'});
    assert.deepEqual(await gear.boundingBox(),gearBounds);
    assert.equal(await gear.getAttribute('aria-description'),'发现新版本，可以升级。');
    assert.deepEqual(await gear.evaluate(button=>{
      const style=getComputedStyle(button,'::after');
      return [style.position,style.width,style.height,style.top,style.right,style.pointerEvents];
    }),['absolute','6px','6px','3px','3px','none']);
    assert.deepEqual(acknowledgements,[]);
    await gear.click({position:{x:30,y:6}});
    await page.locator('#settings-dialog').waitFor({state:'visible'});
    assert.equal(await dot.count(),0);
    assert.equal(await gear.getAttribute('aria-description'),null);
    assert(await page.locator('#updates-install').isVisible());
    await close();
    assert.deepEqual(acknowledgements,[{action:'acknowledge',repository:'owner/app',version:'1.1.0'}]);
    await page.reload();
    await page.waitForFunction(()=>updateStatus?.seen_version==='1.1.0');
    assert.equal(await dot.count(),0);
    release.latest_version='1.2.0';
    await page.evaluate(()=>loadUpdates());
    await dot.waitFor({state:'visible'});
    await gear.press('Enter');
    await page.locator('#settings-dialog').waitFor({state:'visible'});
    await close();
    assert.equal(await dot.count(),0);
    assert.deepEqual(acknowledgements.map(item=>item.version),['1.1.0','1.2.0']);
    release.latest_version='1.3.0';
    delete release.seen_version;
    await page.evaluate(()=>loadUpdates());
    await dot.waitFor({state:'visible'});
    await open();await close();await page.reload();
    await page.waitForFunction(()=>updateStatus?.latest_version==='1.3.0');
    assert.equal(await dot.count(),0,'Older services remember this release in the browser');
    assert.equal(acknowledgements.length,2,'No new commands are sent to legacy services');
    assert.deepEqual(errors,[]);
    console.log('Appearance: segmented controls, keyboard preview, saving, tray synchronization, legacy preferences and contrast passed.');
  } finally {await browser.close();}
}

run().catch(error=>{console.error(error);process.exitCode=1;});
