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

async function checkRequestBarContrast(page,theme){
  const bars=await page.evaluate(()=>{
    const panel=requestBasicsPanel({source:'live',state:'complete',duration_ms:7000,headers_ms:6000,
      send_started_ms:3000,retry_started_ms:4000,sent_ms:5000,transport_compression_ms:1000,overflow_compaction_ms:1000,
      upstream_usage:{input_tokens:10000,input_tokens_details:{cached_tokens:9999},
        output_tokens:10000,output_tokens_details:{reasoning_tokens:1}}});
    document.body.append(panel);
    try{
      return [...panel.querySelectorAll('.request-duration-bar,.token-subset')].map(bar=>{
        const edge=getComputedStyle(bar,'::after');
        const legend=requestBreakdownHint(bar).element;
        panel.append(legend);
        return {kind:bar.dataset.kind||'duration',outline:edge.borderTopWidth,
          legend:[...legend.querySelectorAll('i')].map(dot=>getComputedStyle(dot).backgroundColor),
          colors:[...bar.children].map(part=>getComputedStyle(part).backgroundColor)};
      });
    }finally{panel.remove();}
  });
  assert.deepEqual(bars.map(b=>b.colors.length),[7,2,2]);
  for(const {kind,outline,colors,legend} of bars){
    assert.equal(outline,'0px',theme+' '+kind+' has no outer contour');
    assert.deepEqual(legend,colors,theme+' '+kind+' legend matches the bar');
    if(theme==='light'){
      const gray='rgb(148, 161, 175)';
      assert.equal(colors[kind==='duration'?0:1],gray,kind+' uses the shared neutral fill');
      assert(colors.every(color=>luminance(color)<=luminance(gray)),kind+' fills are no lighter than the neutral');
    }else if(kind==='input'){
      assert(luminance(colors[0])>luminance(colors[1]),'Dark theme cache hits are lighter than misses');
    }
    for(let i=1;i<colors.length;i++){
      assert(contrastRatio(colors[i-1],colors[i])>=(kind==='duration'?2:3),theme+' '+kind+' adjacent fills at '+i);
    }
  }
}

async function checkActionFocus(page,tray){
  const gear=page.locator('#settings-open'),close=page.locator('#settings-close');
  const dialog=page.locator('#settings-dialog');
  const checkFocus=async (button,keyboard=true)=>{
    const actual=await button.evaluate(node=>{
      const style=getComputedStyle(node);
      return {focused:node===document.activeElement,visible:node.matches(':focus-visible'),
        outline:style.outlineStyle,shadow:style.boxShadow,decoration:style.textDecorationLine};
    });
    assert.ok(actual.focused,button.toString());
    assert.equal(actual.outline,'none',button.toString());
    if(keyboard)assert.ok(actual.visible,button.toString());
    assert.equal(actual.shadow,'none',button.toString());
    assert.equal(actual.decoration,'none',button.toString());
  };
  await gear.click();
  await dialog.waitFor({state:'visible'});
  await checkFocus(close,false);
  await page.keyboard.press('Escape');
  await dialog.waitFor({state:'hidden'});
  await checkFocus(gear);
  await page.emulateMedia({forcedColors:'active'});
  await checkFocus(gear);
  await page.emulateMedia({forcedColors:'none'});
  await page.keyboard.press('Enter');
  await dialog.waitFor({state:'visible'});
  await checkFocus(close);
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('#general-settings-tab:focus').evaluate(node=>getComputedStyle(node).outlineStyle),'solid');
  await page.keyboard.press('Shift+Tab');
  await checkFocus(close);
  const update=page.locator('#updates-check');
  await update.focus();
  await checkFocus(update);
  await close.click();
  await dialog.waitFor({state:'hidden'});
  await checkFocus(gear,false);
  const idle=await styles(tray,'#tray-restart');
  await tray.locator('#tray-exit').press('ArrowDown');
  await checkFocus(tray.locator('#tray-restart'));
  assert.deepEqual(await styles(tray,'#tray-restart'),idle,'Keyboard focus leaves tray button colors unchanged');
}

async function checkActionPalette(context){
  const page=await context.newPage();
  try{
    await page.goto('http://appearance.test/');
    await page.locator('#compression-connect[aria-pressed=true]').waitFor();
    await page.locator('#view-sharing').click();
    await page.locator('#quota-generate').waitFor({state:'visible'});
    // The controls are visible before the first sharing response enables switching.
    await page.locator('#exit-credential-count:not(:empty)').waitFor({state:'attached'});
    const fadingOnThemeChange=await page.evaluate(()=>{
      const controls=document.querySelectorAll('#quota-generate,#request-compression,.sharing-switch');
      return ['dark','light'].some(theme=>{
        uiAppearance.previewTheme(theme);
        return [...controls].some(control=>control.getAnimations({subtree:true}).some(
          effect=>effect.playState==='running'&&['color','background-color'].includes(effect.transitionProperty)));
      });
    });
    assert.equal(fadingOnThemeChange,false,'Theme changes swap button text and fill without passing through low contrast');
    for(const theme of ['light','dark']){
      await page.evaluate(theme=>uiAppearance.previewTheme(theme),theme);
      await checkRequestBarContrast(page,theme);
      for(const reduced of [false,true]){
        await page.emulateMedia({reducedMotion:reduced?'reduce':'no-preference'});
        const result=await page.evaluate(()=>{
          const groups=[document.querySelector('#request-compression'),...document.querySelectorAll('.sharing-switch')];
          const resolveMotion=()=>{
            for(const group of groups)for(const effect of group.getAnimations({subtree:true}))effect.finish();
          };
          resolveMotion();
          const targets=groups.slice(1).map(group=>group.querySelector('[aria-pressed=false]'));
          const initial=targets.map(node=>node.offsetLeft);
          for(const button of targets)button.click();
          const slides=groups.slice(1).map(group=>group.getAnimations({subtree:true}).some(a=>a.transitionProperty==='translate'));
          resolveMotion();
          const markers=groups.map(group=>{
            const active=group.querySelector('[aria-pressed=true]'),marker=getComputedStyle(group,'::before');
            return {fits:parseFloat(marker.width)===active.offsetWidth&&parseFloat(marker.height)===active.offsetHeight,
              visible:marker.opacity==='1',shifted:marker.translate!=='none',last:active===group.lastElementChild,
              background:marker.backgroundColor,text:getComputedStyle(active).color};
          });
          return {markers,slides,stable:targets.every((node,i)=>node.offsetLeft===initial[i]&&node.getAttribute('aria-pressed')==='true')};
        });
        assert(result.stable,'Sharing actions keep their hit targets while switching');
        assert.deepEqual(result.slides,[!reduced,!reduced]);
        for(const marker of result.markers){
          assert(marker.visible&&marker.fits&&marker.shifted===marker.last,'Selection covers only its own button');
          assert(contrastRatio(marker.text,marker.background)>=4.5);
        }
        const action=await styles(page,reduced?'#quota-generate':'#quota-activate');
        assert(contrastRatio(action.text,action.background)>=4.5);
        assert.equal(luminance(action.background)>luminance(action.text),theme==='light','The button uses a tinted surface in both themes');
      }
    }
    // This context also checks the initial Records → Trends transition on a new page.
    await page.locator('#view-records').click();
  }finally{await page.close();}
}

async function checkLogoMotion(page){
  await page.bringToFront();
  await page.locator('#compression-connect[aria-pressed=true]').waitFor();
  const logo=page.locator('.brand');
  assert.equal(await logo.locator('button,[role="button"],[tabindex],[title],[data-hint]').count(),0,'The mark has no toggle or tooltip');
  // Hit testing checks the clip outline, but does not see transparency inside it.
  const fade=await logo.evaluate(el=>{
    const flow=el.querySelector('.logo-flow'),mask=el.querySelector('#header-logo-opacity');
    const sources=[...mask.querySelectorAll('use')].flatMap(use=>{
      const source=el.querySelector(use.href.baseVal);
      return source.matches('path')?[source]:[...source.querySelectorAll('path')];
    });
    const transfer=el.querySelector('#header-logo-falloff feFuncA[type="gamma"]');
    const strength=alpha=>transfer.amplitude.baseVal*alpha**transfer.exponent.baseVal+transfer.offset.baseVal;
    return {
      linked:getComputedStyle(flow).maskImage.includes('#'+mask.id)&&
        getComputedStyle(mask.querySelector('g')).filter.includes('#header-logo-falloff'),
      mode:getComputedStyle(mask).maskType,
      paths:sources.map(p=>p.id),art:[...el.querySelectorAll('path')].map(p=>p.id),
      clear:strength(0),tail:strength(.2),solid:strength(1)
    };
  });
  assert.ok(fade.linked&&fade.mode==='alpha','The sweep follows the opacity of the mark');
  assert.deepEqual(fade.paths,fade.art,'The mask reuses both arrows and both gradient ribbons');
  assert.ok(fade.clear===0&&fade.tail<=.01&&fade.solid===1,'Light recedes at fading ends and retains full strength in the center');
  const motion=await logo.evaluate(async el=>{
    const lights=el.getAnimations({subtree:true}),svg=el.querySelector('svg');
    const fixedColors=[...el.querySelectorAll('stop')].every(stop=>!stop.getAnimations().length);
    const continuous=lights.every(a=>a.effect.getTiming().iterations===Infinity&&a.playState==='running');
    const staticArtwork=lights.length===5&&lights.every(a=>a.effect.target instanceof HTMLElement);
    const paced=lights.every(({effect})=>{
      const {duration,delay}=effect.getTiming(),frames=effect.getKeyframes();
      return delay%50===0&&frames.slice(0,-1).every(({easing,computedOffset},i)=>{
        const steps=Number(/^steps\((\d+)/.exec(easing)?.[1]);
        const span=duration*(frames[i+1].computedOffset-computedOffset);
        return Math.abs(span-50*steps)<.01;
      });
    });
    el.click();
    await refreshStatus();
    const stable=lights.every(a=>el.getAnimations({subtree:true}).includes(a));
    const flow=el.querySelector('.logo-flow'),waves=[...flow.querySelectorAll('.logo-wave')];
    const strips=waves.map(wave=>{
      const loop=wave.getAnimations().find(a=>a.animationName==='logo-flow');
      const {duration,delay}=loop.effect.getTiming();
      const [sequence,copy]=wave.querySelector('svg').children,span=sequence.getBBox().width;
      const tile=sequence.querySelector('rect'),width=tile.width.baseVal.value;
      const tiles=[...sequence.children].map(node=>({
        inverse:node.getCTM().inverse().multiply(sequence.getCTM()),strength:+getComputedStyle(node).opacity
      }));
      const gradient=el.querySelector(tile.getAttribute('fill').slice(4,-1));
      const [cx,cy,r]=[gradient.cx,gradient.cy,gradient.r].map(v=>v.baseVal.value);
      const stops=[...gradient.querySelectorAll('stop')].map(s=>[s.offset.baseVal,+getComputedStyle(s).stopOpacity]);
      // Interpolate between the SVG stops, including the translucent shoulders.
      const arc=({x,y})=>{
        if(x<0||x>width)return 0;
        const distance=Math.hypot(x-cx,y-cy)/r;
        const i=stops.findIndex(([offset])=>offset>=distance);
        if(i<=0)return 0;
        const [a,from]=stops[i-1],[b,to]=stops[i];
        return from+(to-from)*(distance-a)/(b-a);
      };
      const opacity=({x,y})=>{
        if(x<0||x>=2*span)return 0;
        const local=new DOMPoint(x%span,y);
        return tiles.reduce((alpha,{inverse,strength})=>alpha+(1-alpha)*strength*arc(local.matrixTransform(inverse)),0);
      };
      // The arc fades out before either vertical edge, so adjacent copies have no seam.
      const edge=Math.min(Math.abs(cx),Math.abs(width-cx));
      const soft=stops[0][1]===0&&stops.at(-1)[1]===0&&
        Math.hypot(edge,Math.max(cy,tile.height.baseVal.value-cy))<=r*stops[0][0]&&
        Math.max(Math.abs(cx),Math.abs(width-cx))>=r*stops.at(-1)[0];
      const tiled=copy.href.baseVal==='#'+sequence.id&&copy.x.baseVal.value===span;
      // Sample the first, middle, last and next frames away from step boundaries.
      const count=duration/50;
      const seamless=tiled&&soft&&[0,count/2,count-1,count].every(frame=>{
        loop.currentTime=delay+duration+(frame+.5)*50;
        const x=new DOMMatrix(getComputedStyle(wave).transform).e;
        return Math.abs(x-span*((frame%count)/count-1))<.02;
      });
      return {wave,opacity,seamless,span,speed:span/duration,steps:[]};
    });
    const screen=svg.getScreenCTM();
    const points=coords=>coords.map(([x,y])=>new DOMPoint(x,y).matrixTransform(screen));
    const parts=points([[45,124],[68,100],[76,212],[72,40],[95,124],[116,80],[143,128],
      [181,86],[185,173],[198,136],[212,112],[231,121]]);
    const gaps=points([[20,72],[40,180],[184,32],[205,207]]);
    const original=flow.style.pointerEvents;
    flow.style.pointerEvents='auto';
    const inside=point=>flow.contains(document.elementFromPoint(point.x,point.y));
    let clipped=true,alwaysLit=true;
    const lit=new Set();
    // Check multiple wraps, including times when the crest overtakes the swell.
    for(let t=0;t<=16000;t+=100){
      lights.forEach(a=>a.currentTime=t);
      clipped&&=!gaps.some(inside);
      const light=parts.map(()=>0);
      for(const strip of strips){
        const {wave,opacity,span,steps}=strip,ctm=wave.querySelector('svg').getScreenCTM();
        const x=new DOMPoint(0,128).matrixTransform(screen.inverse().multiply(ctm)).x;
        // Unwrap the travel by one sequence at the loop boundary.
        if(t)steps.push(x-strip.lastX+(x<strip.lastX-span/2?span:0));
        strip.lastX=x;
        const inverse=ctm.inverse();
        parts.forEach((point,i)=>{
          light[i]+=(1-light[i])*opacity(point.matrixTransform(inverse));
        });
      }
      const visible=parts.filter((point,i)=>light[i]>.2&&inside(point));
      visible.forEach(point=>lit.add(point));
      alwaysLit&&=visible.length>0;
    }
    flow.style.pointerEvents=original;
    return {continuous,stable,fixedColors,staticArtwork,paced,speeds:strips.map(s=>s.speed),clipped,alwaysLit,
      varied:strips.every(({steps})=>Math.min(...steps)>0&&Math.max(...steps)>1.5*Math.min(...steps)),
      seamless:strips.every(s=>s.seamless),allPartsLit:parts.every(p=>lit.has(p))};
  });
  assert.ok(motion.continuous&&motion.stable,'Clicks and polling leave the current running');
  assert.ok(motion.fixedColors,'The underlying logo colors stay fixed');
  assert.ok(motion.staticArtwork,'Move the layers without animating SVG geometry');
  assert.ok(motion.paced,'Each ambient logo track advances on the same 50ms cadence');
  assert.ok(motion.speeds.length===2&&motion.speeds[1]>motion.speeds[0],'The crest overtakes the wider swell');
  assert.ok(motion.varied,'Both layers vary their pace without stopping or reversing');
  assert.ok(motion.seamless&&motion.alwaysLit,'The light loops without a hard edge or an empty interval');
  assert.ok(motion.allPartsLit&&motion.clipped,'The light reaches both arrows and both ribbons without filling the gaps');
  const connection=await logo.evaluate(el=>{
    const svg=el.querySelector('svg'),current=el.querySelector('.logo-current'),wake=el.querySelector('.logo-wake');
    const select=mode=>{
      for(const button of document.querySelectorAll('#request-compression button'))
        button.setAttribute('aria-pressed',String(button.dataset.compression===mode));
    };
    const transitions=()=>el.getAnimations({subtree:true}).filter(a=>a instanceof CSSTransition);
    const position=()=>new DOMMatrix(getComputedStyle(wake).transform).e;
    select('disconnected');
    const stopped=!el.getAnimations({subtree:true}).length&&getComputedStyle(el.querySelector('.logo-flow')).visibility==='hidden';
    const idle=getComputedStyle(svg).filter,start=position();
    select('connected');
    const opening=transitions();
    opening.forEach(a=>a.currentTime=350);
    const mid=position(),opacity=+getComputedStyle(current).opacity;
    select('connected');
    const stable=opening.every(a=>transitions().includes(a));
    opening.forEach(a=>a.finish());
    const end=position(),restored=getComputedStyle(svg).filter==='none'&&getComputedStyle(current).opacity==='1';
    select(null);
    const pending=position();
    select('connected');
    const quietStart=pending===end&&!transitions().length;
    return {stopped,idle,start,mid,end,opacity,stable,restored,quietStart};
  });
  assert.ok(connection.stopped&&connection.idle.includes('grayscale(1)'),'Disconnect leaves a stationary monochrome mark');
  assert.ok(connection.start<=-224&&connection.mid>-180&&connection.mid<64&&connection.end>=256,
    'The first wave crosses the logo once and fully clears both edges');
  assert.ok(connection.opacity>0&&connection.opacity<1&&connection.restored,'The current fades in behind the first wave');
  assert.ok(connection.stable&&connection.quietStart,'Neither polling nor initial status resolution restarts the entrance');
  for(const media of [{reducedMotion:'reduce'},{forcedColors:'active',reducedMotion:'no-preference'}]){
    await page.emulateMedia(media);
    assert.equal(await logo.evaluate(el=>el.getAnimations({subtree:true}).length),0,'Accessibility overrides keep the original logo static');
    assert.equal(await logo.locator('.logo-flow').isVisible(),false);
  }
  await page.emulateMedia({reducedMotion:'no-preference',forcedColors:'none'});
}

async function checkWorkspaceSizing(page){
  const initial=page.viewportSize();
  for(const [width,expected] of [
    [1200,[300,400,500]], [1600,[380,520,700]], [1920,[444,616,860]],
    [2560,[460,640,1460]], [1200,[300,400,500]]
  ]){
    await page.setViewportSize({...initial,width});
    const layout=await page.evaluate(()=>{
      const rect=selector=>document.querySelector(selector).getBoundingClientRect();
      const list=document.querySelector('#packet-list');
      return {
        columns:['.sessions-sidebar','.requests-sidebar','.detail'].map(selector=>rect(selector).width),
        searchGap:rect('.sessions-title').right-rect('#session-search').right,
        trends:rect('#token-trend-view').width,
        overflow:list.scrollWidth-list.clientWidth
      };
    });
    assert.deepEqual(layout.columns,expected,`Record columns at ${width}px`);
    assert.equal(layout.searchGap,0,'Search expands with the session list');
    assert.equal(layout.trends,expected[1]+expected[2],'Trends span both right columns');
    assert.equal(layout.overflow,0,'Request table fits its column');
  }
  await page.setViewportSize(initial);
}

async function checkViewMotion(page){
  await page.bringToFront();
  await page.locator('#view-sharing').waitFor({state:'visible'});
  const switches=await page.evaluate(()=>{
    const group=document.getElementById('view-toggle'),buttons=[...group.querySelectorAll('button')];
    const footer=document.querySelector('.footer-summaries'),summaries=[...footer.children];
    const feedback=document.getElementById('app-inline-feedback'),feedbackWidth=feedback.offsetWidth;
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
      const effects=footer.getAnimations({subtree:true});
      for(const index of [current,next]){
        const summary=summaries[index];
        if(!summary)continue; // Sharing has no summary.
        const move=effects.find(a=>a.effect.target===summary&&a.transitionProperty==='transform');
        if(!move||!slide)throw Error('Missing footer slide '+current+' -> '+next);
        const timing=slide.effect.getTiming(),motion=move.effect.getTiming();
        checks.push(timing.duration===motion.duration&&timing.easing===motion.easing);
        move.currentTime=timing.duration/4;
        const offset=new DOMMatrixReadOnly(getComputedStyle(summary).transform).m41;
        checks.push(Math.sign(offset)===Math.sign(index===next?next-current:current-next)&&Math.abs(offset)<footer.offsetWidth);
      }
      for(const effect of [...group.getAnimations({subtree:true}),...panel.getAnimations(),...effects])effect.finish();
      checks.push(summaries.every((node,index)=>(getComputedStyle(node).visibility==='visible')===(index===next)));
      checks.push(feedback.offsetWidth===feedbackWidth);
      checks.push(buttons[next].getAttribute('aria-pressed')==='true'&&(!anchored||Math.abs(center()-to)<.1));
      checks.push([group,buttons[next]].every(node=>getComputedStyle(node,'::after').content==='none'));
      const face=getComputedStyle(anchored?group:buttons[next],'::before');
      checks.push(face.content!=='none'&&face.boxShadow.includes('inset'));
      current=next;
    }
    return checks;
  });
  assert.ok(switches.every(Boolean),'The selected tab and footer follow all six view changes without shifting feedback');
  await page.emulateMedia({reducedMotion:'reduce'});
  const immediate=await page.evaluate(()=>{
    const group=document.getElementById('view-toggle');
    document.getElementById('view-trends').click();
    const moving=group.getAnimations({subtree:true}).length||document.getElementById('token-trend-view').getAnimations().length
      ||document.querySelector('.footer-summaries').getAnimations({subtree:true}).length;
    document.getElementById('view-records').click();
    return !moving;
  });
  assert.ok(immediate,'Reduced motion switches both views immediately');
  await page.emulateMedia({reducedMotion:'no-preference'});
}

async function checkSessionMotion(page){
  // Simulate reconnecting while the browser still reports the last session's preference.
  await page.evaluate(()=>{
    window.pywebview={api:{window_state:async()=>({enabled:false,clientAnimations:window.sessionMotion})}};
  });
  for(const [enabled,event] of [[true,'focus'],[false,'focus'],[true,'desktop-window-state']]){
    await page.emulateMedia({reducedMotion:enabled?'reduce':'no-preference'});
    await page.evaluate(([value,event])=>{
      if(event==='focus'){
        window.sessionMotion=value;
        window.dispatchEvent(new Event('focus'));
      }else{
        window.dispatchEvent(new CustomEvent(event,{detail:{clientAnimations:value}}));
        window.sessionMotion=value;
      }
    },[enabled,event]);
    // A restored window can receive the notification before the previous view has settled.
    await page.waitForFunction(value=>document.documentElement.dataset.clientAnimations===String(value)
      &&getComputedStyle(document.getElementById('token-trend-view')).visibility==='hidden',enabled);
    const result=await page.evaluate(()=>{
      const trend=document.getElementById('token-trend-view'),sharing=document.getElementById('sharing-view');
      const slide=target=>target.getAnimations().some(a=>a.transitionProperty==='transform');
      const panel=document.querySelector('.connection-panel');
      panel.setAttribute('data-animate','');
      const drop=getComputedStyle(panel.querySelector('.connection-panel-body')).transitionProperty==='transform';
      panel.removeAttribute('data-animate');
      const logo=document.querySelector('.logo-wave').getAnimations().length>0;
      document.getElementById('view-trends').click();
      const first=slide(trend);
      trend.getAnimations().forEach(a=>a.finish());
      document.getElementById('view-sharing').click();
      const second=slide(sharing);
      sharing.getAnimations().forEach(a=>a.finish());
      document.getElementById('view-records').click();
      sharing.getAnimations().forEach(a=>a.finish());
      return [motionEnabled(),first,second,logo,drop];
    });
    assert.deepEqual(result,Array(5).fill(enabled),'Windows session preference applies to scripts, both slides, the logo and the server menu');
  }
  await page.emulateMedia({reducedMotion:'no-preference'});
  await page.evaluate(async()=>{
    window.sessionMotion=null;
    await initializeWindowControls();
    delete window.pywebview;
    delete window.sessionMotion;
  });
  assert.equal(await page.evaluate(()=>motionEnabled()),true,'Missing native preference falls back to the browser');
}

async function checkSharingTabSlide(toggle){
  const frames=await toggle.evaluate(control=>{
    const group=document.getElementById('view-toggle'),[records,trends,sharing]=group.querySelectorAll('button');
    const sample=()=>{
      const box=group.getBoundingClientRect(),left=records.getBoundingClientRect().left;
      return {left,spacing:trends.getBoundingClientRect().left-left,center:box.left+box.width/2,
        opacity:Number(getComputedStyle(sharing).opacity)};
    };
    const seek=fraction=>{
      for(const animation of group.getAnimations({subtree:true}))animation.currentTime=animation.effect.getTiming().duration*fraction;
      return sample();
    };
    const off=sample();
    control.click();
    const entering=seek(.25),on=seek(1);
    control.click();
    const leaving=seek(.25);
    control.click();
    const reverse=sample(),back=seek(1);
    control.click();
    return {off,entering,on,leaving,reverse,back,end:seek(1)};
  });
  const {off,entering,on,leaving,reverse,back,end}=frames;
  for(const frame of Object.values(frames)){
    assert.equal(frame.center,off.center);
    assert.equal(frame.spacing,off.spacing);
  }
  for(const frame of [entering,leaving]){
    assert(on.left<frame.left&&frame.left<off.left,'Both tabs slide between centered positions');
    assert(frame.opacity>0&&frame.opacity<1,'Sharing fades while the other tabs move');
  }
  assert.deepEqual(reverse,leaving,'Reversing a slide must not jump');
  assert.deepEqual(back,on);
  assert.deepEqual(end,off);
}

async function checkSharingTabPreview(context,status){
  const page=await context.newPage(),writes=[];
  let enabled=false,failSave=false;
  try{
    page.setDefaultTimeout(5000);
    await page.route('http://appearance.test/api/status',route=>route.fulfill({json:{...status,sharing_tab_enabled:enabled}}));
    await page.route('http://appearance.test/api/settings',route=>{
      const data=route.request().postDataJSON();
      writes.push(data);
      if(failSave)return route.fulfill({status:500,json:{error:'Save failed'}});
      enabled=data.sharing_tab_enabled;
      return route.fulfill({json:{sharing_tab_enabled:enabled}});
    });
    await page.goto('http://appearance.test/');
    await page.waitForFunction(()=>state.status&&!firstRunChecking);
    const tab=page.locator('#view-sharing'),toggle=page.locator('#sharing-tab-enabled');
    const open=()=>page.locator('#settings-open').click(),close=()=>page.locator('#settings-close').click();
    const expectHidden=async()=>{
      assert(await tab.evaluate(node=>node.hidden&&node.inert),'A closing tab stops accepting input immediately');
      await tab.waitFor({state:'hidden'});
    };
    const save=async()=>{
      await page.locator('#settings-save').click();
      await page.waitForFunction(()=>!settingsSaving);
      assert.equal(await page.locator('#settings-dialog').isVisible(),failSave,
        'Only a successful save closes settings');
    };
    const selection=()=>page.evaluate(()=>[workspaceView,localStorage.getItem('packet-inspector-view')]);
    await open();
    await checkSharingTabSlide(toggle);
    await toggle.check();
    assert(await tab.isVisible(),'Show the sharing tab immediately');
    await page.evaluate(()=>refreshStatus(true));
    assert(await tab.isVisible(),'A status refresh must preserve the preview');
    await page.locator('#settings-restore').click();
    await expectHidden();
    assert(!await toggle.isChecked());
    await toggle.check();
    await close();
    await expectHidden();
    assert.deepEqual(writes,[]);

    await open();
    await toggle.check();
    await save();
    assert(await tab.isVisible());
    await tab.click();
    await open();
    await toggle.uncheck();
    await expectHidden();
    await page.evaluate(()=>refreshStatus());
    assert.deepEqual(await selection(),['records','sharing'],'A temporary fallback keeps the remembered tab');
    await toggle.check();
    assert.deepEqual(await selection(),['sharing','sharing']);
    await toggle.uncheck();
    await page.keyboard.press('Escape');
    assert.deepEqual(await selection(),['sharing','sharing'],'Cancel returns to the active sharing page');
    assert.deepEqual(writes,[{sharing_tab_enabled:true}]);

    await open();
    await toggle.uncheck();
    failSave=true;
    await save();
    await close();
    assert.deepEqual(await selection(),['sharing','sharing'],'A failed save cannot commit the fallback');
    failSave=false;
    await open();
    await toggle.uncheck();
    await save();
    await expectHidden();
    assert.deepEqual(await selection(),['records','records']);
    assert.deepEqual(writes,[true,false,false].map(sharing_tab_enabled=>({sharing_tab_enabled})));
    await page.emulateMedia({reducedMotion:'reduce'});
    await open();
    assert(await toggle.evaluate(control=>{
      const tab=document.getElementById('view-sharing');
      control.click();
      const shown=tab.offsetWidth>0&&!tab.getAnimations().length;
      control.click();
      return shown&&tab.offsetWidth===0;
    }),'Reduced motion shows and hides the tab immediately');

    // The sharing change commits before the context request, which fails on the first attempt.
    let contextWrites=0;
    await page.route('http://appearance.test/api/context-settings',route=>{
      if(route.request().method()!=='POST')return route.fallback();
      if(++contextWrites===1)return route.fulfill({status:500,json:{error:'Context save failed'}});
      return route.fulfill({json:{...route.request().postDataJSON(),max_context_tokens:500000,
        restart_notice:{revision:1,items:[{key:'context_tokens',target:'chatgpt',group:'settings'}]}}});
    });
    await toggle.check();
    await page.locator('#context-settings-tab').click();
    await page.locator('#context-custom').check();
    await page.locator('#context-tokens').fill('250');
    await page.locator('#settings-save').click();
    await page.locator('#settings-message.error').waitFor({state:'attached'});
    assert(await page.locator('#settings-dialog').isVisible());
    assert.deepEqual(await page.evaluate(()=>changedSettings()),['context_tokens']);
    const committed=writes.length;
    await save();
    assert.equal(contextWrites,2);
    assert.equal(writes.length,committed,'Retry skips the previously saved sharing change');
    assert.equal(await page.locator('#settings-open.has-restart').count(),1);
  }finally{await page.close();}
}

async function checkSettingsOpening(context){
  const page=await context.newPage();
  try{
    await page.goto('http://appearance.test/');
    await page.waitForFunction(()=>state.status&&!state.polling&&!updateStatusLoading&&!firstRunChecking);
    const checks=await page.evaluate(async()=>{
      clearInterval(pollTimer);
      const dialog=$('settings-dialog'),content=dialog.querySelector('.settings-content');
      const holds=[],request=api;
      // Delay each response independently, even after cancellation, to test stale callbacks.
      api=(path,data,signal)=>['/api/status','/api/context-settings','/api/connections','/api/updates'].includes(path)
        ?new Promise(resolve=>holds.push({path,signal,resolve})):request(path,data,signal);
      const pending=path=>holds.filter(request=>request.path==='/api/'+path).at(-1);
      const status={...state.status,max_storage_bytes:1200_000_000,linux_data_directories:{server:'/cache'}};
      state.status=status;state.statusUpdatedAt=Date.now();
      $('settings-open').click();
      await Promise.resolve();
      const immediate=dialog.open&&settingsEditing&&!content.inert&&!$('storage-limit').disabled&&
        $('storage-limit').value==='1200'&&$('context-custom').disabled&&!pending('status');
      const firstContext=pending('context-settings'),firstServers=pending('connections');
      closeSettings();
      const cancelled=firstContext.signal.aborted&&firstServers.signal.aborted;
      const second=openSettings();
      $('storage-limit').value='1300';
      $('storage-limit').dispatchEvent(new Event('input',{bubbles:true}));
      const readyToSave=!$('settings-save').disabled;
      const contextData={context_tokens:240000,compact_tokens:null,max_context_tokens:500000};
      pending('context-settings').resolve(contextData);
      await Promise.resolve();
      const independent=!$('context-custom').disabled&&$('context-tokens').value==='240'&&
        $('linux-storage-targets').hidden;
      pending('connections').resolve({targets:[{kind:'ssh',id:'server',name:'Example'}]});
      await second;
      const directory=$('linux-storage-targets').querySelector('input');
      const initialized=directory.value==='/cache'&&changedSettings().join()==='max_storage_mb';
      directory.value='/draft';$('context-tokens').value='260';
      firstContext.resolve({...contextData,context_tokens:100000});
      firstServers.resolve({targets:[]});
      pending('updates').resolve({state:'idle'});
      await new Promise(resolve=>setTimeout(resolve,0));
      const preserved=directory.isConnected&&directory.value==='/draft'&&$('context-tokens').value==='260'&&
        $('storage-limit').value==='1300'&&changedSettings().length===3;
      closeSettings();
      // Reopen before the old close event fires, while the resume poll is still pending.
      holds.length=0;
      state.statusUpdatedAt=0;
      const resume=poll(true);
      const editing=openSettings();
      const singlePoll=holds.filter(request=>request.path==='/api/status').length===1;
      $('record-storage-settings-tab').click();
      const limit=$('storage-limit');
      limit.focus();
      const interactive=dialog.open&&settingsEditing&&!content.inert&&document.activeElement===limit&&
        limit.value==='1200'&&!$('settings-close').disabled;
      limit.value='1350';
      limit.dispatchEvent(new Event('input',{bubbles:true}));
      if(!singlePoll||!interactive)throw Error('Settings not interactive during the resume poll');
      if(!pending('context-settings')||!pending('connections'))throw Error('Settings sections waited for status');
      pending('context-settings').resolve(contextData);
      pending('connections').resolve({targets:[]});pending('updates').resolve({state:'idle'});
      await editing;
      const usable=!$('settings-save').disabled&&!$('context-custom').disabled;
      pending('status').resolve({...status,max_storage_bytes:1250_000_000,bad_request_retry_max_retries:7,
        linux_data_directories:{server:'/updated'}});
      await resume;
      const keptEdit=state.status.max_storage_bytes===1250_000_000&&limit.value==='1350'&&document.activeElement===limit&&
        changedSettings().join()==='max_storage_mb'&&!$('settings-save').disabled;
      closeSettings();
      state.statusUpdatedAt=0;
      const stale=openSettings();
      const reopened=dialog.open&&settingsEditing&&!content.inert&&limit.value==='1250'&&!changedSettings().length&&
        holds.filter(request=>request.path==='/api/status').length===2;
      pending('status').resolve({...status,max_storage_bytes:1400_000_000});
      await new Promise(resolve=>setTimeout(resolve,0));
      pending('context-settings').resolve(contextData);
      pending('connections').resolve({targets:[]});pending('updates').resolve({state:'idle'});
      await stale;
      const refreshed=!content.inert&&$('storage-limit').value==='1400'&&!changedSettings().length;
      return {immediate,cancelled,readyToSave,independent,initialized,preserved,usable,keptEdit,reopened,refreshed};
    });
    for(const [name,passed] of Object.entries(checks))assert.ok(passed,'Settings open: '+name);
    await page.setViewportSize({width:1200,height:720});
    const dialog=page.locator('#settings-dialog'),nav=dialog.getByRole('tablist');
    const tabs=nav.getByRole('tab'),panel=dialog.getByRole('tabpanel');
    const checkLabels=async()=>assert(await tabs.evaluateAll(items=>items.every(tab=>{
      const label=tab.querySelector('span');
      return label.clientWidth>1&&label.scrollWidth<=label.clientWidth+1&&tab.offsetHeight===items[0].offsetHeight;
    })),'All category names remain visible on one line');
    let firstTitleTop;
    const checkFit=async title=>{
      assert(await dialog.locator('.settings-content').evaluate(el=>
        el.scrollWidth<=el.clientWidth+1&&el.scrollHeight<=el.clientHeight+1),
        title+' fits the default dialog without scrolling');
      const first=await panel.locator('.settings-row,.server-heading').first().evaluate(row=>{
        const key=row.querySelector('.settings-key,#server-column-title');
        const caption=(key.closest('.settings-caption')||key).getBoundingClientRect();
        const control=row.querySelector('.settings-controls,#server-detect').getBoundingClientRect();
        return {top:row.getBoundingClientRect().top,label:key.getBoundingClientRect().top,
          offset:(control.top+control.bottom-caption.top-caption.bottom)/2};
      });
      assert.equal(first.top,(await tabs.first().boundingBox()).y,title+' starts level with the first navigation tab');
      firstTitleTop??=first.label;
      assert.equal(first.label,firstTitleTop,title+' keeps the first title fixed regardless of description length');
      assert(Math.abs(first.offset)<1,title+' centers the first control on the full caption');
    };
    const titles=['通用设置','请求保护','传输压缩','上下文设置','端口与代理','记录与存储','SSH 连接'];
    assert.deepEqual(await tabs.allInnerTexts(),titles);
    assert.equal(await dialog.locator('.settings-content h3').count(),0,'Only the navigation shows the category titles');
    const frame=await dialog.boundingBox(),footer=await dialog.locator('.settings-footer').boundingBox();
    assert.deepEqual([frame.width,frame.height],[768,496]);
    const rail=await nav.boundingBox();
    assert(rail.height>rail.width&&frame.y>=0&&frame.y+frame.height<=720);
    await checkLabels();
    await tabs.first().focus();
    for(const [i,title] of titles.entries()){
      if(i)await page.keyboard.press('ArrowDown');
      assert.equal(await panel.count(),1);
      assert.equal(await dialog.getByRole('tabpanel',{name:title,exact:true}).count(),1);
      await checkFit(title);
      assert.equal(await nav.locator('[aria-selected=true]:focus').innerText(),title);
      assert(await tabs.evaluateAll(items=>items.every(tab=>getComputedStyle(tab.querySelector('span')).fontWeight==='600')),
        'Selected and unselected settings categories keep the same semibold weight');
      assert.equal(await nav.locator('button:not([tabindex="-1"])').count(),1);
      const body=await panel.boundingBox();
      assert(body.x>=rail.x+rail.width&&body.x+body.width<=frame.x+frame.width);
      assert.deepEqual(await dialog.boundingBox(),frame);
      assert.deepEqual(await dialog.locator('.settings-footer').boundingBox(),footer);
    }
    for(const [key,position] of [['Home',0],['End',6],['ArrowUp',5],['ArrowDown',6],['ArrowDown',0]]){
      await page.keyboard.press(key);
      assert.equal(await dialog.getByRole('tabpanel',{name:titles[position],exact:true}).count(),1,key);
    }
    const preview=await page.evaluate(async()=>{
      const dialog=$('settings-dialog'),titles=[];
      const filter=$('filter-kind'),calls=[];
      const request=api;
      api=(path,...args)=>{calls.push(path);return request(path,...args);};
      const stored=localStorage.getItem('packet-inspector-language');
      for(const lang of ['en','zh','en']){
        const button=$('language-'+lang);
        button.click();
        await Promise.resolve();
        if(button.disabled||button.getAttribute('aria-pressed')!=='true')throw Error('Language preview locked the switch');
        titles.push($('settings-title').textContent);
      }
      const immediate=dialog.lang==='en'&&document.documentElement.lang==='zh-CN';
      await new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)));
      api=request;
      return {titles,immediate,applied:!dialog.lang&&document.documentElement.lang==='en',
        filter:filter.options[0].textContent,refetched:calls.includes('/api/packet-filters'),
        unsaved:stored===localStorage.getItem('packet-inspector-language')};
    });
    assert.deepEqual(preview,{titles:['Settings','设置','Settings'],immediate:true,applied:true,
      filter:'All types',refetched:false,unsaved:true});
    assert.equal(await dialog.getByRole('tabpanel',{name:'General settings',exact:true}).count(),1);
    assert.equal(await nav.getByRole('tab',{name:'Ports and proxy',exact:true}).count(),1);
    assert(await tabs.evaluateAll(items=>items.every(tab=>document.getElementById(tab.dataset.panel).getAttribute('aria-labelledby')===tab.id)));
    await checkLabels();
    for(const tab of await tabs.all()){
      await tab.click();
      await checkFit(await tab.innerText());
    }
  }finally{await page.close();}
}

async function checkServerSettings(context,{fallback=false}={}){
  const page=await context.newPage();
  if(fallback)await page.addInitScript(()=>{delete HTMLButtonElement.prototype.interestForElement;});
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  page.setDefaultTimeout(5000);
  try{
    await page.goto('http://appearance.test/');
    await page.waitForFunction(()=>state.status&&!state.polling&&!updateStatusLoading&&!firstRunChecking);
    await page.evaluate(async()=>{
      clearInterval(pollTimer);
      state.status={...state.status,storage_dir_supported:true,
        storage_dir:'C:/local',linux_data_directories:{'offline':'/saved'}};
      state.statusUpdatedAt=Date.now();
      window.serverWrites=[];window.serverOps=[];window.detections=0;
      window.testDevices=[{kind:'local',id:'local',name:'本机',state:'disconnected'},
        {kind:'ssh',id:'remote-ssh-codex-managed:lab',name:'lab',state:'disconnected'}];
      const previous=api;
      api=async(path,data,signal)=>{
        if(path==='/api/status')return state.status;
        if(path.startsWith('/api/connections')){
          if(path==='/api/connections?refresh=1')detections++;
          if(!data)return {revision:'list-v1',targets:structuredClone(testDevices)};
          serverOps.push(data);
          const device=testDevices.find(row=>row.id===data.targets[0]);
          device.operation_id='test-'+serverOps.length;
          if(data.action==='reconnect'){
            device.codex_reconnect={state:'reloaded'};device.reload_required=false;
          }else{
            device.state=data.action==='activate'?'connected':'disconnected';
            device.reload_required=true;
            device.pending_settings=data.action==='activate'?['capacity_retry','image_analysis_mode']:[];
          }
          return {accepted:{[device.id]:device.operation_id}};
        }
        if(path==='/api/settings'){serverWrites.push(data);return data;}
        return previous(path,data,signal);
      };
      await openSettings();
    });
    const sshTab=page.locator('.settings-nav [data-panel="linux-settings"]');
    assert(await page.locator('#server-detect').isHidden());
    await sshTab.click();
    const detect=page.locator('#server-detect');
    const rows=page.locator('#linux-storage-targets .server-device');
    const localPath=page.locator('#record-storage-settings #storage-dir');
    assert(await page.getByRole('tabpanel',{name:'SSH 连接',exact:true}).isVisible());
    assert.equal(await page.locator('#server-targets,#server-detect-note,#server-detect-label').count(),0);
    assert.equal((await detect.textContent()).trim(),'');
    const table=page.getByRole('table',{name:'SSH 连接',exact:true});
    assert(await table.getByRole('columnheader',{name:'服务器',exact:true}).locator('#server-detect').isVisible());
    assert.deepEqual((await table.getByRole('columnheader').allInnerTexts()).map(text=>text.trim()),['服务器','数据目录','操作']);
    assert.equal(await detect.getAttribute('aria-controls'),'linux-storage-targets');
    assert.equal(await page.locator('#settings-dialog > .dialog-heading #server-detect').count(),0);
    assert.equal(await detect.getAttribute('type'),'button');
    assert.equal(await detect.getAttribute('aria-label'),'刷新 SSH 连接');
    assert(await detect.locator('svg[aria-hidden=true]').isVisible());
    await page.evaluate(()=>serverBusy(true));
    assert(await detect.isDisabled()&&await detect.locator('.update-spinner').isVisible());
    assert(await detect.locator('svg').isHidden());
    await page.evaluate(()=>serverBusy(false));
    assert(await detect.isEnabled()&&await detect.locator('svg').isVisible());
    assert.equal(await rows.count(),1);
    const lab=rows.first();
    assert(await lab.getByRole('rowheader').locator('.server-name').filter({hasText:'lab'}).isVisible());
    assert.equal((await lab.getByRole('rowheader').innerText()).trim(),'lab');
    assert.equal(await table.locator('.needs-reconnect').count(),0);
    const serverToggle=lab.locator('.connection-device-actions');
    assert.equal(await serverToggle.getAttribute('aria-labelledby'),await lab.locator('.server-name').getAttribute('id'));
    assert.deepEqual(await lab.locator('.server-actions button').evaluateAll(buttons=>buttons.map(b=>b.dataset.action)),
      ['restore','activate','reconnect']);
    assert.deepEqual(await serverToggle.locator('button').evaluateAll(buttons=>buttons.map((b,i)=>[
      b.querySelector('svg').isEqualNode(document.querySelector(i?'#compression-connect svg':'#compression-disconnect svg')),
      b.getAttribute('aria-pressed'),b.disabled,b.getAttribute('aria-label')
    ])),[[true,'true',true,'断开 · lab'],[true,'false',false,'接入 · lab']]);
    assert(await lab.locator('[data-action=reconnect]').isDisabled());
    assert.equal(await lab.locator('[data-action=reconnect]').getAttribute('aria-label'),'重连 · lab');
    assert(await lab.locator('[data-action=reconnect] svg[aria-hidden=true]').isVisible());
    assert((await lab.locator('.server-actions button').allTextContents()).every(text=>!text.trim()));
    assert(await lab.evaluate(row=>{
      const table=row.closest('table'),headers=table.tHead.rows[0].cells;
      const rect=selector=>row.querySelector(selector).getBoundingClientRect();
      const refresh=table.querySelector('#server-detect').getBoundingClientRect();
      const title=table.querySelector('#server-column-title').getBoundingClientRect();
      return getComputedStyle(table).borderLeftWidth==='0px'&&getComputedStyle(table).borderRightWidth==='0px'
        &&['.server-name','input','.connection-device-actions'].every((selector,i)=>
          Math.abs(rect(selector).left-headers[i].getBoundingClientRect().left)<1)
        &&refresh.left>=title.right&&refresh.left-title.right<=4&&refresh.bottom<=row.getBoundingClientRect().top;
    }),'The SSH table aligns the fields with their headings and places refresh directly after the server heading');
    await lab.locator('input').fill('relative/path');
    await page.locator('.settings-nav [data-panel="general-settings"]').click();
    await page.locator('#settings-save').click();
    assert.equal(await sshTab.getAttribute('aria-selected'),'true');
    assert(await lab.locator('input').evaluate(input=>input===document.activeElement&&input.value==='relative/path'));
    assert.equal(await page.evaluate(()=>serverWrites.length),0);
    await lab.locator('input').fill('/srv/lab');
    const dirtyTabs=page.locator('.settings-nav [data-settings-dirty]');
    assert.equal(await dirtyTabs.getAttribute('data-panel'),'linux-settings');
    const pathFrame=()=>lab.evaluate(row=>{
      const cell=row.querySelector('.storage-directory-row'),frame=getComputedStyle(cell,'::after');
      const label=cell.querySelector('label').getClientRects().length?cell.querySelector('label'):row.querySelector('.server-name');
      const left=cell.getBoundingClientRect().left+parseFloat(frame.left);
      return frame.outlineColor==='rgb(49, 95, 215)'&&frame.outlineWidth==='1px'
        &&left<=label.getBoundingClientRect().left&&left+parseFloat(frame.width)>=cell.querySelector('input').getBoundingClientRect().right;
    });
    assert(await pathFrame(),'An SSH path edit frames the path and its label together');
    await page.evaluate(()=>testDevices.push({id:'remote-ssh-discovered:wsl-local',name:'wsl-local',kind:'ssh',state:'disconnected'}));
    const actionsBeforeDetection=await serverToggle.boundingBox();
    await detect.click();
    await rows.nth(1).waitFor();
    assert.deepEqual(await serverToggle.boundingBox(),actionsBeforeDetection);
    assert.match(await page.locator('#server-targets-message').textContent(),/已检测到 2 台服务器/);
    assert.equal(await rows.last().evaluate(row=>getComputedStyle(row.cells[0]).borderTopWidth),'1px');
    assert.equal(await rows.last().locator('.server-name').textContent(),'wsl-local');
    assert.equal(await rows.last().locator('.storage-directory-row').evaluate(cell=>getComputedStyle(cell,'::after').content),'none');
    assert.equal(await lab.locator('input').inputValue(),'/srv/lab');
    assert.deepEqual(await page.evaluate(()=>[detections,serverOps.length,serverWrites.length]),[1,0,0]);
    await page.evaluate(()=>{state.status.linux_data_directories.offline='/updated';});
    await page.locator('#settings-save').click();
    await page.waitForFunction(()=>!settingsSaving&&serverWrites.length);
    await page.locator('#settings-dialog').waitFor({state:'hidden'});
    assert.equal(await dirtyTabs.count(),0);
    assert.deepEqual(await page.evaluate(()=>serverWrites),[{linux_data_directories:{
      offline:'/updated','remote-ssh-codex-managed:lab':'/srv/lab'}}]);
    await page.locator('#settings-open').click();
    assert.equal(await localPath.inputValue(),'C:/local');
    await page.locator('.settings-nav [data-panel="record-storage-settings"]').click();
    await localPath.fill('D:/local');
    await page.locator('#settings-save').click();
    await page.waitForFunction(()=>!settingsSaving&&serverWrites.length===2);
    assert.deepEqual(await page.evaluate(()=>serverWrites[1]),{storage_dir:'D:/local'});
    await page.locator('#settings-dialog').waitFor({state:'hidden'});
    await page.locator('#settings-open').click();
    await page.locator('.settings-nav [data-panel="record-storage-settings"]').click();
    await localPath.fill('E:/unsaved');
    await sshTab.click();
    await lab.locator('input').fill('/unsaved');
    assert.deepEqual(await dirtyTabs.evaluateAll(nodes=>nodes.map(node=>node.dataset.panel)),['record-storage-settings','linux-settings']);
    await page.locator('#settings-restore').click();
    assert.equal(await dirtyTabs.count(),0);
    assert.equal(await localPath.inputValue(),'D:/local');
    assert.equal(await lab.locator('input').inputValue(),'/srv/lab');
    assert.equal(await rows.count(),2);
    assert.equal(await page.locator('#settings-save').isDisabled(),true);
    const ssh=rows.last(),activate=ssh.locator('[data-action=activate]');
    await lab.locator('input').fill('/still-a-draft');
    await activate.click();
    await page.locator('#devices-confirm-dialog').waitFor({state:'visible'});
    assert.deepEqual(await page.evaluate(()=>serverOps),[]);
    await page.locator('#devices-confirm-cancel').click();
    await ssh.locator('[data-action=activate]').click();
    await page.locator('#devices-confirm-apply').click();
    await page.locator('#devices-confirm-title').filter({hasText:'现在重新连接 Codex？'}).waitFor();
    assert.deepEqual(await page.evaluate(()=>serverOps.map(op=>[op.action,...op.targets])),
      [['activate','remote-ssh-discovered:wsl-local']]);
    await page.locator('#devices-confirm-cancel').click();
    assert.equal((await ssh.getByRole('rowheader').innerText()).trim(),'wsl-local');
    assert.equal(await activate.getAttribute('aria-pressed'),'true');
    assert(await activate.isDisabled());
    const restore=ssh.locator('[data-action=restore]'),reconnect=ssh.locator('[data-action=reconnect]');
    assert(await restore.isEnabled()&&await reconnect.isEnabled());
    assert.equal(await table.locator('.needs-reconnect').count(),1);
    const readHint=button=>button.evaluate(el=>el.interestForElement?.textContent||el.dataset.hint);
    const pendingHint='待重连生效设置：\n• 容量重试次数\n• 恢复原生图片查看';
    const homeReconnect=page.locator('.connection-device-reconnect.needs-reconnect');
    assert.equal(await readHint(reconnect),pendingHint);
    assert.equal(await readHint(homeReconnect),pendingHint);
    assert.equal(await readHint(lab.locator('[data-action=reconnect]')),undefined);
    assert(await reconnect.evaluate(button=>{
      const dot=getComputedStyle(button,'::after');
      const homeDot=getComputedStyle(document.querySelector('.connection-device-reconnect.needs-reconnect'),'::after');
      return button.classList.contains('needs-reconnect')&&getComputedStyle(button).position==='relative'
        &&dot.position==='absolute'&&dot.content!=='none'&&parseFloat(dot.width)>0
        &&['width','height','top','right','backgroundColor'].every(key=>dot[key]===homeDot[key]);
    }),'Pending SSH reconnect uses the same yellow dot as the main view');
    const pendingBounds=await reconnect.boundingBox();
    const nativeHint=await reconnect.getAttribute('interestfor');
    if(fallback)assert.equal(nativeHint,null);
    const hint=nativeHint?ssh.getByRole('tooltip'):page.locator('.hover-hint');
    if(nativeHint){
      assert.notEqual(nativeHint,await homeReconnect.getAttribute('interestfor'));
      assert.equal(await reconnect.getAttribute('aria-describedby'),nativeHint);
      assert.equal(await reconnect.getAttribute('data-hint'),null);
    }else assert.equal(await reconnect.getAttribute('aria-description'),pendingHint);
    await reconnect.hover({position:{x:pendingBounds.width-4,y:4}});
    await hint.waitFor({state:'visible'});
    assert.equal(await hint.textContent(),pendingHint);
    assert.equal(await page.evaluate(()=>serverOps.length),1,'Hovering the yellow dot never starts a reconnect');
    await page.evaluate(()=>refreshServerCards());
    assert.equal(await table.locator('.connection-reconnect-hint').count(),nativeHint?1:0);
    assert(await hint.isVisible(),'A status refresh must not close the tooltip');
    await page.keyboard.press('Escape');
    await hint.waitFor({state:'hidden'});
    assert(await table.isVisible(),'Escape dismisses the tooltip without closing settings');
    if(nativeHint){
      await restore.focus();
      await page.keyboard.press('Tab');
      await hint.waitFor({state:'visible'});
      assert(await reconnect.evaluate(button=>button===document.activeElement));
      await page.keyboard.press('Escape');
    }
    await reconnect.click();
    await page.locator('#devices-confirm-apply').click();
    await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').hidden);
    await page.locator('#devices-confirm-cancel').click();
    assert.equal(await table.locator('.needs-reconnect').count(),0);
    assert.equal(await table.locator('.connection-reconnect-hint').count(),0);
    assert.equal(await readHint(reconnect),undefined);
    assert.equal(await reconnect.getAttribute('aria-describedby'),null);
    assert.equal(await reconnect.getAttribute('interestfor'),null);
    assert.equal(await reconnect.getAttribute('aria-description'),null);
    assert.deepEqual(await reconnect.boundingBox(),pendingBounds);
    assert.equal((await ssh.getByRole('rowheader').innerText()).trim(),'wsl-local');
    await restore.click();
    await page.locator('#devices-confirm-apply').click();
    await page.locator('#devices-confirm-title').filter({hasText:'现在重新连接 Codex？'}).waitFor();
    await page.locator('#devices-confirm-cancel').click();
    assert.equal(await restore.getAttribute('aria-pressed'),'true');
    assert(await restore.isDisabled()&&await activate.isEnabled()&&await reconnect.isEnabled());
    assert(await reconnect.evaluate(button=>button.classList.contains('needs-reconnect')));
    assert.deepEqual(await page.evaluate(()=>serverOps.map(op=>op.action)),['activate','reconnect','restore']);
    assert.equal(await lab.locator('input').inputValue(),'/still-a-draft');
    await page.evaluate(async()=>{
      await setInterfaceLanguage('en',{persist:false});
      document.querySelector('#linux-storage-targets .server-name').textContent='Long-server-name-'.repeat(5);
    });
    assert.equal(await reconnect.getAttribute('aria-label'),'Reconnect · wsl-local');
    assert.equal(await readHint(reconnect),'Settings requiring reconnection:\n• Settings not recorded');
    assert.equal((await reconnect.textContent()).trim(),'');
    assert(await reconnect.locator('svg').isVisible());
    const englishTable=page.getByRole('table',{name:'SSH connections',exact:true});
    assert.deepEqual((await englishTable.getByRole('columnheader').allInnerTexts()).map(text=>text.trim()),['Server','Data folder','Actions']);
    assert.equal(await ssh.locator('label').textContent(),'Data folder');
    assert.equal(await detect.getAttribute('aria-label'),'Refresh SSH connections');
    for(const width of [320,375,470,600,768,1200]){
      await page.setViewportSize({width,height:800});
      assert(await pathFrame(),'The SSH path and its label stay together at '+width+'px');
      assert(await englishTable.evaluate(table=>{
        const header=table.tHead.getBoundingClientRect(),refresh=table.querySelector('#server-detect').getBoundingClientRect();
        const first=table.tHead.rows[0].cells[0],panel=table.closest('section');
        const title=first.querySelector('#server-column-title').getBoundingClientRect();
        return panel.scrollWidth<=panel.clientWidth+1&&refresh.right<=first.getBoundingClientRect().right+1
          &&refresh.left>=title.right&&refresh.left-title.right<=4
          &&refresh.top>=header.top&&refresh.bottom<=header.bottom&&header.bottom<=table.tBodies[0].getBoundingClientRect().top+1;
      }),"Refresh must stay within the table header at "+width+"px");
      assert(await rows.evaluateAll(rows=>rows.every(row=>{
        const controls=[...row.querySelectorAll('th,.connection-device-actions,[data-action=reconnect],input')]
          .map(node=>node.getBoundingClientRect());
        const [host,input,toggle,reconnect]=controls;
        return row.scrollWidth<=row.clientWidth+1&&input.width>100&&host.width>0
          &&reconnect.left-toggle.right<=10&&controls.every((a,i)=>controls.slice(i+1).every(b=>
            a.right<=b.left+1||b.right<=a.left+1||a.bottom<=b.top+1||b.bottom<=a.top+1));
      })),"Device controls must fit at "+width+"px");
    }
    await page.setViewportSize({width:320,height:760});
    await page.evaluate(()=>{
      testDevices.at(-1).codex_reconnect={warning:'Restart not confirmed. Refresh and check the current connection.'};
      syncServerStates(testDevices.filter(device=>device.kind==='ssh'));
    });
    await reconnect.hover();
    await hint.waitFor({state:'visible'});
    assert.match(await hint.textContent(),/Restart not confirmed/);
    const popup=await hint.boundingBox(),button=await reconnect.boundingBox();
    assert(popup.x>=0&&popup.x+popup.width<=320&&
      (popup.x+popup.width<=button.x||popup.y+popup.height<=button.y||popup.y>=button.y+button.height),
      'The pending hint stays on screen without covering its button');
    await page.keyboard.press('Escape');
    await page.setViewportSize({width:1200,height:800});
    await page.evaluate(()=>{for(let i=0;i<15;i++)testDevices.push({id:'ssh-'+i,kind:'ssh',name:'build-'+i,state:'connected'});});
    await detect.click();
    await rows.nth(16).waitFor();
    const scrolled=await englishTable.evaluate(table=>{
      const panel=table.closest('.settings-content');
      panel.scrollTop=panel.scrollHeight;
      const button=table.querySelector('#server-detect'),box=button.getBoundingClientRect();
      return panel.scrollTop>0&&box.top>=panel.getBoundingClientRect().top-1
        &&button.contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2));
    });
    assert(scrolled,'Refresh remains usable with the last row in view');
    await page.evaluate(()=>testDevices.splice(1));
    await detect.click();
    await page.locator('#server-empty').waitFor();
    assert(await detect.isVisible()&&await detect.isEnabled());
    assert(await detect.evaluate(el=>el.getBoundingClientRect().bottom<=document.querySelector('#server-empty svg').getBoundingClientRect().top));
    assert.equal(await rows.count(),0);
    assert.equal(await page.evaluate(()=>serverOps.length),3);
    assert.equal(await page.locator('#server-empty strong').textContent(),'No SSH connections');
    assert.match(await page.locator('#server-empty .settings-note').textContent(),/ChatGPT.*refresh/);
    assert.deepEqual(errors,[]);
  }finally{await page.close();}
}

async function run(){
  const browser=await chromium.launch({executablePath,headless:true});
  try {
    const context=await browser.newContext({viewport:{width:1280,height:760},colorScheme:'dark',reducedMotion:'no-preference'});
    const status={profile:{active:false},sharing_tab_enabled:true,storage:{count:0,stored:0,revision:1},max_storage_bytes:2000_000_000,ui_language:'zh'};
    const responses={
      '/api/status':status,'/api/context-settings':{context_tokens:null,compact_tokens:null,max_context_tokens:500000},
      '/api/packet-filters':{statuses:[],kinds:[],threads:[]},'/api/packets':[],
      '/api/session-summaries':{state:'available',sessions:[]},'/api/connections':{targets:[]},'/api/updates':{state:'idle'}
    };
    let saved='light',rejectSave=false;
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
      if(extension==='.html'){
        body=body.replace('name="color-scheme" content="light"',`name="color-scheme" content="${saved==='system'?'light dark':saved}" data-saved-theme="${saved}"`);
      }
      return route.fulfill({contentType:types[extension]+'; charset=utf-8',body});
    });

    await checkSettingsOpening(context);
    await checkServerSettings(context);
    await checkServerSettings(context,{fallback:true});
    status.profile.active=true;
    await checkSharingTabPreview(context,status);
    await checkActionPalette(context);
    const page=await context.newPage(),tray=await context.newPage(),errors=[];
    for(const view of [page,tray])view.on('pageerror',error=>errors.push(error.message));
    await Promise.all([page.goto('http://appearance.test/'),tray.goto('http://appearance.test/tray.html')]);
    assert.equal(await scheme(page),'light','Existing installs remain light even on a dark OS');
    assert.equal(await page.locator('.app-header :is(#ui-refresh,#desktop-build,.brand-wordmark)').count(),0);
    assert.equal(await page.locator('.brand > svg').isVisible(),true,'Logo renders even on a host serving only the original UI files');
    assert.equal(await page.locator('.brand img').count(),0);
    assert.deepEqual(await page.locator('#view-toggle button').evaluateAll(buttons=>buttons.map(button=>
      [button.textContent.trim(),button.dataset.hint,button.getAttribute('aria-label')])),
      ['记录','趋势','共享'].map(name=>['',name,name]));
    assert.equal(await page.locator('.app-header').evaluate(header=>{
      const views=header.querySelector('#view-toggle').getBoundingClientRect();
      const actions=header.querySelector('.header-actions').getBoundingClientRect();
      return Math.abs(views.left+views.width/2-innerWidth/2)<1 && views.right<actions.left;
    }),true,'The view switch stays at the window center');
    await checkWorkspaceSizing(page);
    await checkLogoMotion(page);
    await checkViewMotion(page);
    await checkSessionMotion(page);
    await checkActionFocus(page,tray);
    const open=async()=>{
      await page.locator('#settings-open').click();
      await page.locator('#settings-dialog').waitFor({state:'visible'});
    };
    const close=()=>page.locator('#settings-close').click();
    const choice=page.locator('#ui-theme'),dark=page.locator('#ui-theme-dark'),light=page.locator('#ui-theme-light');
    const saveButton=page.locator('#settings-save'),save=()=>saveButton.click();
    const waitForTheme=(view,dark)=>view.waitForFunction(dark=>(getComputedStyle(document.documentElement).colorScheme==='dark')===dark,dark);
    const dragState=()=>page.evaluate(()=>{
      const header=document.querySelector('.app-header');
      return {
        header:getComputedStyle(header).webkitAppRegion,
        excluded:[...header.querySelectorAll(':scope > :not(.brand),button,[popover]')]
          .every(node=>getComputedStyle(node).webkitAppRegion==='no-drag')
      };
    });
    await page.evaluate(()=>{renderWindowState({enabled:true,maximized:false,nativeDrag:false});});
    assert.notEqual((await dragState()).header,'drag');
    await page.evaluate(()=>{renderWindowState({enabled:true,maximized:false,nativeDrag:true});});
    assert.deepEqual(await dragState(),{header:'drag',excluded:true});
    assert.equal(await page.evaluate(()=>document.elementFromPoint(innerWidth/2,2).closest('.app-header')!==null),true);
    await open();
    assert.notEqual((await dragState()).header,'drag','A modal must block native title bar hit testing');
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
    await page.locator('#settings-dialog').waitFor({state:'hidden'});
    await open();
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

    await page.goto('http://appearance.test/');await open();
    const count=writes.length;
    await dark.click();await save();
    await page.waitForFunction(()=>uiAppearance.theme==='dark'&&!settingsSaving);
    await page.reload();await waitForTheme(page,true);
    assert.equal(writes.length,count+1);
    assert.deepEqual(writes.at(-1),['/api/appearance',{theme:'dark'}]);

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
    release.seen_version='1.2.0';
    await page.evaluate(()=>loadUpdates());
    await dot.waitFor({state:'visible'});
    await open();await close();await page.reload();
    await page.waitForFunction(()=>updateStatus?.latest_version==='1.3.0');
    assert.equal(await dot.count(),0,'Acknowledgements survive reloading the page');
    assert.equal(acknowledgements.at(-1).version,'1.3.0');
    assert.deepEqual(errors,[]);
    console.log('Appearance: segmented controls, keyboard preview, saving, tray synchronization, persistent preferences and contrast passed.');
  } finally {await browser.close();}
}

run().catch(error=>{console.error(error);process.exitCode=1;});
