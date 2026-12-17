const assert=require('node:assert/strict');
const fs=require('node:fs');
const {chromium}=require('playwright');
const app=fs.readFileSync('packet_inspector/ui/app.js','utf8');
const connections=app.slice(0,app.indexOf('\n// The relay persists the restart notice'));
assert(connections.includes('globalThis.InspectorConnections ='),'Connection controls load through the existing app.js route');
const section=(start,end)=>app.slice(app.indexOf(start),app.indexOf(end,app.indexOf(start)));
const localControls=[
  app.match(/^const \$ = .*$/m)[0],
  `const state={status:null}, restartNotices={connection(){}};
   let settingsOpening=false, settingsEditing=false, settingsSaving=false, compressionSaving=false,
       exitSaving=false, connectSaving=false, connectChecking=false, linkSaving='', compressionTarget=null,
       connectSource=null, exitFinished=false, firstRunWindow=null, firstRunChecking=false, desktopOpenRevision=0,
       compressionRevision=0, linkRevision=0;
   function setText(node,value) {node.textContent=value;}
   function fail(error) {throw error;}
   function updateSettingsSaveState() {}
   function renderConnectionActions() {renderCompressionMode();}
   function renderStatus() {renderCompressionMode();renderConnectPrompt();}
   async function refreshStatus() {state.status=await api('/api/status');renderStatus();}`,
  app.match(/^function action\(id, fn\).*$/m)[0],
  section('function renderCompressionMode()','function renderExitRequest()'),
  section('async function applyLinkAction(which)','$("session-search").addEventListener'),
  ...app.split(/\r?\n/).filter(line=>/^action\("(compression-|connect-confirm-)/.test(line))
].join('\n');

(async()=>{
  const browser=await chromium.launch({channel:'msedge',headless:true});
  try {
    for(const fallback of [false,true]) {
      const page=await browser.newPage({viewport:{width:1200,height:800},reducedMotion:'no-preference'});
      const address='192.168.100.254';
      const errors=[];page.on('pageerror',error=>errors.push(error.message));
      const html=fs.readFileSync('packet_inspector/ui/index.html','utf8').replace(/<script[^>]*>[\s\S]*?<\/script>/g,'').replace(/<link[^>]*>/g,'');
      assert(!fs.readFileSync('packet_inspector/ui/index.html','utf8').includes('/connections.js'),'No new asset route is required for live reload');
      await page.setContent(html);
      const style=fs.readFileSync('packet_inspector/ui/style.css','utf8');
      await page.addStyleTag({content:fallback?style.replace('@supports (top: anchor(bottom))','@supports (top: unsupported-anchor)'):style});
      await page.addScriptTag({path:'packet_inspector/ui/i18n.js'});
      if(fallback)await page.evaluate(()=>{delete HTMLElement.prototype.popover;});
      await page.addScriptTag({content:connections});
      await page.addScriptTag({content:localControls});
      await page.evaluate(address=>{
        document.documentElement.classList.add('desktop-titlebar');
        document.getElementById('window-controls').hidden=false;
        window.fixture={rows:[{id:'local',name:'本机',kind:'local',state:'disconnected'},
          {id:'remote-a',name:address,kind:'ssh',state:'disconnected',codex_restart:{supported:true}}],
          calls:[],reads:0,localCalls:[],local:{profile:{active:false,can_restore:false}},failRemote:false,reconnectError:'',
          needsReload:true,holdRemote:false,completeRemote:null};
        window.api=async(path,data,signal)=>{
            if(path==='/api/status')return structuredClone(fixture.local);
            if(path==='/api/link') {
              fixture.localCalls.push(data.action);
              const active=data.action==='activate';
              fixture.local.profile={active,can_restore:active};
              fixture.rows[0].state=active?'connected':'disconnected';
              return {active,reload_required:true};
            }
            if(path==='/api/connections?after=sync')return new Promise((resolve,reject)=>{
              fixture.finishSync=()=>{fixture.finishSync=null;resolve(api('/api/connections'));};
              signal.addEventListener('abort',()=>{
                fixture.interrupted=true;fixture.finishSync=null;reject(signal.reason);
              },{once:true});
            });
            if(path!=='/api/connections')throw Error('Unexpected fixture path '+path);
            if(fixture.networkError)throw Object.assign(Error('forwarding_service_unavailable'),{status:502});
            if(!data){
              const trigger=document.getElementById('server-list-trigger');
              if(trigger.matches(':hover[aria-busy="true"]'))fixture.hoverCursor=getComputedStyle(trigger).cursor;
              fixture.reads++;return {targets:structuredClone(fixture.rows),error:'',revision:'fixture-revision',watch:fixture.watch};
            }
            fixture.calls.push(structuredClone(data));
            const accepted={};
            for(const id of data.targets){
              const row=fixture.rows.find(row=>row.id===id),operation=String(Math.random());accepted[id]=operation;
              Object.assign(row,{busy:true,action:data.action,operation_id:operation,error:''});
              if(data.action==='reconnect')delete row.codex_reconnect;
              const complete=()=>{
                if(data.action==='reconnect'){
                  Object.assign(row,{busy:false,codex_reconnect:fixture.reconnectError?
                    {state:'unconfirmed',error:fixture.reconnectError}:{state:'reloaded',error:''}});
                  if(!fixture.reconnectError)row.reload_required=false;
                  return;
                }
                const fail=id==='remote-a'&&fixture.failRemote;
                Object.assign(row,{busy:false,state:fail?'error':data.action==='activate'?'connected':'disconnected',error:fail?'Synthetic SSH failure':'',reload_required:!fail&&fixture.needsReload});
              };
              if(fixture.holdRemote&&data.action!=='reconnect')fixture.completeRemote=complete;
              else setTimeout(complete,40);
            }
            if(fixture.holdAcceptance)return new Promise(resolve=>{fixture.acceptOperation=()=>resolve({accepted});});
            return {accepted};
        };
        window.InspectorConnectionControls=InspectorConnections.create({request:api});
        return refreshStatus();
      },address);
      await page.waitForFunction(()=>document.querySelectorAll('.connection-device').length===1);
      const header=page.locator('.app-header'),panel=page.locator('#connection-panel');
      const menuBody=panel.locator('.connection-panel-body');
      const trigger=page.locator('#server-list-trigger'),localConnect=page.locator('#compression-connect');
      const localToggle=page.locator('#request-compression'),serverAddress=panel.locator('.connection-device-info strong');
      const actions=panel.locator('.connection-device-actions'),reconnect=panel.locator('.connection-device-reconnect');
      assert.equal(await reconnect.getAttribute('data-hint'),'重连 Codex');
      assert.match(await reconnect.getAttribute('aria-description'),/重载此服务器/);
      // A settings save starts a watch even with the server menu closed.
      for(const enabled of [true,false]){
        await page.evaluate(()=>{
          Object.assign(fixture.rows[1],{busy:true,action:'settings',state:'connected'});
          fixture.watch='sync';
          return InspectorConnectionControls.poll();
        });
        await page.waitForFunction(()=>!!fixture.finishSync);
        assert.equal(await trigger.evaluate(el=>el.classList.contains('needs-reconnect')),!enabled);
        await page.evaluate(enabled=>{
          fixture.watch=null;
          Object.assign(fixture.rows[1],{busy:false,reload_required:enabled,pending_settings:enabled?['capacity_retry']:[]});
          if(enabled)fixture.finishSync();
          else return InspectorConnectionControls.poll(); // A new save supersedes the previous wait.
        },enabled);
        await page.waitForFunction(enabled=>['#server-list-trigger','.connection-device-reconnect']
          .every(s=>document.querySelector(s).classList.contains('needs-reconnect')===enabled),enabled);
      }
      assert(await page.evaluate(()=>fixture.interrupted),'A new save cancels the outstanding status wait');
      assert(await panel.isHidden(),'Badge updates must not open the server menu');
      await page.evaluate(()=>{
        Object.assign(fixture.rows[1],{state:'disconnected',action:null});
        return InspectorConnectionControls.poll();
      });
      const reopenPanel=async()=>{
        await page.mouse.move(0,page.viewportSize().height-1);
        await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
        await trigger.hover();await panel.waitFor({state:'visible'});
      };
      const assertAlignment=async(english=false)=>{
        const [brand,local,server,views,settings]=await Promise.all(['.brand','#request-compression','#server-list-trigger','#view-toggle','#settings-open']
          .map(selector=>page.locator(selector).boundingBox()));
        assert(brand.x+brand.width<local.x&&local.x+local.width<server.x,'Local switch immediately follows the logo, before the server picker');
        assert(server.x+server.width<views.x&&views.x+views.width<settings.x);
        assert(Math.abs(views.x+views.width/2-page.viewportSize().width/2)<1,'Center is independent of left and right actions');
        assert.equal(await serverAddress.first().evaluate(node=>node.scrollWidth<=node.clientWidth),true,'A full IP fits without truncation');
        const groups=await page.locator('#request-compression,.connection-device-actions').evaluateAll(nodes=>
          nodes.map(node=>[node.offsetWidth,node.offsetHeight].join('x')));
        assert.equal(new Set(groups).size,1,'Same shape and size for local and remote switches');
        const pairs=await page.locator('#request-compression,.connection-device-actions').evaluateAll(nodes=>
          nodes.map(group=>[...group.querySelectorAll('button')].map(button=>({
            label:button.getAttribute('aria-label'),title:button.dataset.hint,text:button.textContent.trim(),
            icon:button.querySelector('svg[aria-hidden="true"] path')?.getAttribute('d')
          }))));
        for(const [index,pair] of pairs.entries()){
          assert.deepEqual(pair.map(b=>b.label),english?['Disconnected','Connected']:['断开','接入']);
          assert(pair.every(b=>!b.text&&b.icon&&b.title),'Every connection action has just an icon and a tooltip');
          assert.notEqual(pair[0].icon,pair[1].icon,'Connection states have distinct shapes');
          assert.deepEqual(pair.map(b=>b.icon),pairs[0].map(b=>b.icon),'Server actions use the same icons as local actions');
          if(index)assert.deepEqual(pair.map(b=>b.title),english?['Disconnect','Connect']:['断开','接入']);
          else assert(pair.every(b=>b.title.includes(english?'local':'本机')));
        }
      };
      const assertDropdownFrame=async()=>{
        await menuBody.evaluate(menu=>Promise.all(menu.getAnimations().map(a=>a.finished)));
        const [bar,menu]=await Promise.all([header.boundingBox(),panel.boundingBox()]);
        const [local,...remote]=await page.locator('#request-compression,.connection-device-actions').evaluateAll(groups=>
          groups.map(group=>[...group.querySelectorAll('button')].map(button=>button.getBoundingClientRect().left)));
        assert(remote.length&&remote.every(row=>local.every((x,i)=>Math.abs(x-row[i])<1)),
          'Both buttons in every server row align with their counterparts in the header');
        const border=await header.evaluate(node=>parseFloat(getComputedStyle(node).borderBottomWidth));
        assert(Math.abs(menu.y-(bar.y+bar.height-border))<0.02,'The menu overlaps exactly the header rule');
        assert(await menuBody.evaluate(node=>{
          const rect=node.getBoundingClientRect(),header=node.closest('.app-header');
          const y=(rect.top+header.getBoundingClientRect().bottom)/2;
          return getComputedStyle(node).backgroundColor===getComputedStyle(header).backgroundColor&&
            [rect.left+2,rect.left+rect.width/2,rect.right-2].every(x=>node.contains(document.elementFromPoint(x,y)))&&
            !node.contains(document.elementFromPoint(rect.right+2,y));
        }),'The menu covers the divider only inside its own width');
        assert(menu.x+menu.width<page.viewportSize().width);
        assert.equal(await trigger.getAttribute('aria-expanded'),'true');
      };
      const pinnedBounds=await localToggle.boundingBox();
      assert.equal(await trigger.locator('svg').count(),1,'Only the server icon is shown');
      assert.equal(await panel.locator('h2').count(),0,'The server list has no visible heading');
      await localConnect.hover();
      await page.waitForTimeout(250);
      assert(await panel.isHidden(),'Hovering a local action never opens the server picker');
      await trigger.focus();
      assert(await panel.isHidden(),'Tab focus is independent of activation');
      const checkSlide=async (target,opening)=>{
        await menuBody.evaluate(node=>{
          window.menuMotion=null;
          node.addEventListener('transitionrun',function sample(event){
            if(event.target!==node||event.propertyName!=='transform')return;
            const slide=node.getAnimations().find(a=>a.transitionProperty==='transform');
            if(!slide)return; // A previously finished reversal can still have a queued event.
            node.removeEventListener('transitionrun',sample);
            const panel=node.parentElement,frame=panel.getBoundingClientRect(),row=node.querySelector('.connection-device-actions');
            const duration=slide.effect.getTiming().duration;
            slide.pause();
            const samples=[0,.3,.6,1].map(fraction=>{
              slide.currentTime=duration*fraction;
              return {y:row.getBoundingClientRect().top,clipped:!node.contains(document.elementFromPoint(frame.x+12,frame.y-2))};
            });
            window.menuMotion={samples,height:frame.height,duration,interactive:getComputedStyle(panel).pointerEvents!=='none'};
            slide.finish();
          });
        });
        await target.hover();
        await page.waitForFunction(()=>window.menuMotion!==null,null,{timeout:2500});
        const motion=await page.evaluate(()=>window.menuMotion);
        const positions=motion.samples.map(sample=>sample.y);
        assert.equal(motion.duration,opening?300:200);
        assert.equal(motion.interactive,opening,'The closing panel no longer intercepts clicks');
        assert(motion.samples.every(sample=>sample.clipped),'The menu never draws over the header controls');
        assert(positions.every((y,i)=>!i||(opening?y>positions[i-1]:y<positions[i-1]))&&
          Math.abs(Math.abs(positions.at(-1)-positions[0])-motion.height)<.1,'The menu slides its full height in both directions');
        await panel.waitFor({state:opening?'visible':'hidden'});
      };
      await checkSlide(trigger,true);
      assert.equal(await page.evaluate(()=>fixture.hoverCursor),'pointer','Opening the server list keeps the hand cursor during refresh');
      await assertDropdownFrame();
      assert.deepEqual(await menuBody.evaluate(menu=>{
        const style=getComputedStyle(menu);
        return [style.borderTopWidth,style.borderTopLeftRadius,style.borderTopRightRadius];
      }),['0px','0px','0px'],'No second line or rounded gap at the top edge');
      assert(await trigger.evaluate(btn=>btn===document.activeElement),'Preview does not steal focus');
      const reverse=await menuBody.evaluate(node=>{
        const frame=node.parentElement,trigger=document.getElementById('server-list-trigger');
        const offset=()=>node.getBoundingClientRect().top-frame.getBoundingClientRect().top;
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}));
        const slide=node.getAnimations().find(a=>a.transitionProperty==='transform');
        slide.pause();slide.currentTime=100;
        const before=offset();
        trigger.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
        const after=offset();
        node.getAnimations().forEach(a=>a.finish());
        return {before,after,end:offset(),expanded:trigger.getAttribute('aria-expanded')};
      });
      assert(reverse.before<0&&Math.abs(reverse.before-reverse.after)<.1&&reverse.end===0&&reverse.expanded==='true',
        'Returning to the trigger mid-exit reverses the slide without jumping');
      await checkSlide(localConnect,false);
      await trigger.hover();await panel.waitFor({state:'visible'});
      await trigger.click();
      await localConnect.hover();await page.waitForTimeout(250);
      assert(await panel.isVisible(),'Click pins a hover preview');
      await trigger.click();await panel.waitFor({state:'hidden'});
      assert.equal(await trigger.getAttribute('aria-expanded'),'false','Second click closes the list');
      await trigger.click();await panel.waitFor({state:'visible'});
      assert.equal(await menuBody.evaluate(menu=>getComputedStyle(menu).transitionProperty),'transform','A direct click also drops the menu');
      await page.locator('#view-records').click();await panel.waitFor({state:'hidden'});
      assert.deepEqual(await localToggle.boundingBox(),pinnedBounds,'Opening the list never moves the switch');
      await page.emulateMedia({reducedMotion:'reduce'});
      await page.evaluate(()=>document.documentElement.classList.remove('desktop-titlebar'));
      await reopenPanel();
      await assertDropdownFrame();
      assert.equal(await menuBody.evaluate(menu=>getComputedStyle(menu).transitionDuration),'0s','Reduced motion opens the dropdown immediately');
      await page.evaluate(()=>document.documentElement.classList.add('desktop-titlebar'));
      await page.emulateMedia({reducedMotion:'no-preference'});
      const waitForReconnectPrompt=async()=>{
        await page.getByRole('dialog',{name:'现在重新连接 Codex？'}).waitFor({state:'visible'});
        assert.equal(await page.locator('#devices-confirm-apply').textContent(),'立即重连');
        assert.equal(await page.locator('#devices-confirm-cancel').textContent(),'稍后重连');
        assert.equal(await page.evaluate(()=>document.activeElement.id),'devices-confirm-cancel','The follow-up focuses the safe action');
        assert.deepEqual(await page.locator('#devices-confirm-targets strong').allTextContents(),[address]);
      };
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      await trigger.press('Enter');await panel.waitFor({state:'visible'});
      assert(await actions.locator('button:enabled').evaluate(btn=>document.activeElement===btn),'Keyboard activation enters the switch');
      await page.keyboard.press('Tab');
      assert(await reconnect.evaluate(btn=>document.activeElement===btn),'Tab moves right to reconnect');
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      assert.equal(await trigger.evaluate(btn=>document.activeElement===btn),true,'Escape restores the server trigger');
      await reopenPanel();
      assert.doesNotMatch(await panel.textContent(),/本机/);
      await assertAlignment();
      await assertDropdownFrame();
      const [actionsBox,addressBox,reconnectBox]=await Promise.all([actions.boundingBox(),serverAddress.boundingBox(),reconnect.boundingBox()]);
      assert(actionsBox.x+actionsBox.width<addressBox.x&&addressBox.x+addressBox.width<reconnectBox.x,
        'The server address sits between the switch and reconnect');
      assert.equal(await actions.locator('[aria-pressed="true"]').evaluate(button=>getComputedStyle(button).opacity),'1');
      const bounds=await panel.boundingBox();assert(bounds.x>=0&&bounds.x+bounds.width<=1201&&bounds.y>=0&&bounds.y+bounds.height<=801);
      assert(bounds.width===244&&bounds.height<=56,'Removing the indicator reclaims its 20px without shrinking the address');
      assert.equal(await panel.locator('.connection-device-state').count(),0);
      assert.equal(await reconnect.evaluate(btn=>getComputedStyle(btn,'::after').content),'none');
      assert.equal(await page.evaluate(()=>document.activeElement.id),'server-list-trigger','Hover must not move keyboard focus');
      await page.locator('.connection-device').last().getByRole('button',{name:'接入',exact:true}).click();
      await page.locator('#devices-confirm-dialog').waitFor({state:'visible'});
      assert.equal(await page.locator('#devices-confirm-targets li').count(),1);
      assert.equal(await page.evaluate(()=>fixture.calls.length),0,'No changes before confirmation');
      assert.match(await page.locator('#devices-confirm-description').textContent(),/先验证连接，再备份并更新此服务器/);
      await page.locator('#devices-confirm-apply').click();
      await waitForReconnectPrompt();
      assert.deepEqual(await page.evaluate(()=>fixture.calls),[{targets:['remote-a'],action:'activate',revision:'fixture-revision'}],
        'A connection change prompts before any reconnect POST');
      assert.equal(await page.evaluate(()=>fixture.local.profile.active),false,'A remote action leaves local state unchanged');
      await page.locator('#devices-confirm-cancel').click();
      assert.equal(await page.locator('#compression-disconnect').getAttribute('aria-pressed'),'true','A connected server does not affect the local pill');
      await reopenPanel();
      await page.locator('.connection-device-reconnect.needs-reconnect').waitFor({state:'visible'});
      assert(await trigger.evaluate(node=>node.classList.contains('needs-reconnect')),'Server picker indicates a pending device');
      assert.equal(await page.locator('.restart-dot:visible').count(),0,'SSH changes never turn on local restart dots');
      await page.evaluate(()=>{fixture.rows[1].busy=true;});
      await reopenPanel();
      await page.locator('.connection-device[aria-busy="true"]').waitFor({state:'visible'});
      assert(await reconnect.evaluate(btn=>btn.classList.contains('needs-reconnect')),'Checking does not clear a pending change');
      await reconnect.click();
      await page.getByRole('dialog',{name:'重新连接 Codex',exact:true}).waitFor({state:'visible'});
      assert.equal(await page.locator('#devices-confirm-apply').isDisabled(),true,'The dialog opens during a device check without allowing an overlapping operation');
      await page.locator('#devices-confirm-cancel').click();
      await page.locator('#compression-connect').click();
      await page.locator('#connect-confirm-dialog').waitFor({state:'visible'});
      assert.match(await page.locator('#connect-confirm-description').textContent(),/本机/);
      assert.doesNotMatch(await page.locator('#connect-confirm-description').textContent(),/WSL/);
      const logoState=()=>page.locator('.brand').evaluate(async el=>{
        const animations=()=>el.getAnimations({subtree:true});
        await Promise.all(animations().filter(a=>a instanceof CSSTransition).map(a=>a.finished));
        return [getComputedStyle(el.querySelector('svg')).filter,animations().length>0];
      });
      const disconnected=['grayscale(1) brightness(0.78)',false];
      assert.deepEqual(await logoState(),disconnected,'A pending local connection leaves the logo monochrome and still');
      assert.equal(await page.evaluate(()=>fixture.localCalls.length),0,'The local pill still requires confirmation');
      await page.locator('#connect-confirm-apply').click();
      await page.locator('#connect-confirm-dialog').waitFor({state:'hidden'});
      assert.equal(await page.locator('#compression-connect').getAttribute('aria-pressed'),'true');
      assert.deepEqual(await logoState(),['none',true],'A confirmed connection restores the color and sweep');
      // Borrowed quota uses separate recovery data; the local endpoint is still connected.
      await page.evaluate(async()=>{fixture.local.profile.can_restore=false;await refreshStatus();});
      await page.locator('#compression-disconnect').click();
      await page.locator('#compression-confirm-dialog').waitFor({state:'visible'});
      assert.equal(await page.locator('#compression-confirm-description').textContent(),'断开后，本软件将停止转发、记录和优化本机的 Codex 请求。');
      await page.locator('#compression-confirm-apply').click();
      await page.locator('#compression-confirm-dialog').waitFor({state:'hidden'});
      assert.deepEqual(await page.evaluate(()=>fixture.localCalls),['activate','restore']);
      assert.equal(await page.evaluate(()=>fixture.calls.length),1,'Neither local button calls the SSH device API');
      assert.equal(await page.evaluate(()=>fixture.rows[1].state),'connected');
      assert.equal(await page.locator('#compression-disconnect').getAttribute('aria-pressed'),'true');
      assert.deepEqual(await logoState(),disconnected,'Local disconnect stops the sweep even when a server stays connected');
      await page.evaluate(()=>{fixture.rows[1].busy=false;fixture.failRemote=true;});
      await reopenPanel();
      await page.locator('.connection-device').getByRole('button',{name:'断开',exact:true}).click();
      assert.match(await page.locator('#devices-confirm-description').textContent(),/中转服务保持运行/);
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').textContent==='重试');
      assert.equal(await page.evaluate(()=>fixture.local.profile.active),false);
      assert.match(await page.locator('#devices-confirm-targets').textContent(),/Synthetic SSH failure/);
      await page.evaluate(()=>{fixture.failRemote=false;fixture.holdRemote=true;});
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>typeof fixture.completeRemote==='function');
      assert.deepEqual(await page.evaluate(()=>fixture.calls.at(-1).targets),['remote-a'],'Retry only the failed scope');
      await page.locator('#devices-confirm-cancel').click();
      await page.locator('#compression-connect').click();
      await page.locator('#connect-confirm-dialog').waitFor({state:'visible'});
      const reads=await page.evaluate(()=>{fixture.completeRemote();fixture.holdRemote=false;return fixture.reads;});
      await page.waitForFunction(reads=>fixture.reads>reads,reads);
      assert.equal(await page.locator('#devices-confirm-dialog').isVisible(),false,'A follow-up waits for the other confirmation to close');
      await page.locator('#connect-confirm-cancel').click();
      await waitForReconnectPrompt();
      assert.equal(await page.evaluate(()=>fixture.calls.at(-1).action),'restore');
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').hidden);
      assert.deepEqual(await page.evaluate(()=>fixture.calls.at(-1)),{targets:['remote-a'],action:'reconnect',revision:'fixture-revision'});
      assert.equal(await page.evaluate(()=>fixture.rows[1].state),'disconnected','A confirmed reconnect keeps the new provider state');
      await page.locator('#devices-confirm-cancel').click();
      await page.setViewportSize({width:700,height:700});
      await trigger.focus();await page.keyboard.press('ArrowDown');await panel.waitFor({state:'visible'});
      assert(await actions.locator('button:enabled').evaluate(btn=>document.activeElement===btn),'ArrowDown focuses the first available server action');
      await assertDropdownFrame();
      assert.equal(await menuBody.evaluate(menu=>getComputedStyle(menu).animationName),'none','Keyboard navigation gets an immediately visible focus target');
      const narrow=await panel.boundingBox();assert(narrow.x>=0&&narrow.x+narrow.width<=701&&narrow.y>=0&&narrow.y+narrow.height<=701);
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      await page.evaluate(()=>{fixture.networkError=true;});
      await reopenPanel();
      await page.waitForFunction(()=>document.getElementById('connection-devices-status').textContent==='forwarding_service_unavailable');
      assert.equal(await page.locator('#request-compression').getAttribute('aria-busy'),'false');
      assert.equal(await page.locator('#compression-connect').isDisabled(),false,'Local controls remain available');
      await page.evaluate(()=>fixture.networkError=false);
      await reopenPanel();
      await page.waitForFunction(()=>document.querySelectorAll('.connection-device').length===1);
      assert.equal(await page.locator('#connection-devices-status').isHidden(),true);
      assert.equal(await reconnect.getAttribute('aria-label'),'重连 Codex · '+address);
      assert.equal(await reconnect.textContent(),'','Reconnect displays an icon without visible text');
      assert.equal(await reconnect.locator('svg[aria-hidden="true"]:visible').count(),1,'The named button has a visible decorative reconnect icon');
      assert.equal(await page.locator('.connection-device-reconnect:visible').count(),1,'Only SSH devices offer daemon reconnect');
      const beforeReconnect=await page.evaluate(()=>({calls:fixture.calls.length,states:fixture.rows.map(row=>row.state)}));
      await reconnect.click();
      await page.locator('#devices-confirm-dialog').waitFor({state:'visible'});
      assert.equal(await page.evaluate(()=>document.activeElement.id),'devices-confirm-cancel','The safe action receives initial focus');
      assert.match(await page.locator('#devices-confirm-description').textContent(),/当前账号.*正在执行或排队的任务可能中断/);
      assert.match(await page.locator('#devices-confirm-hint').textContent(),/中转服务保持运行/);
      assert.equal(await page.locator('#devices-confirm-targets li').count(),1);
      assert.equal(await page.evaluate(()=>fixture.calls.length),beforeReconnect.calls,'Opening a restart dialog does not execute it');
      await page.keyboard.press('Escape');
      await page.locator('#devices-confirm-dialog').waitFor({state:'hidden'});
      await reopenPanel();
      await reconnect.click();await page.locator('#devices-confirm-apply').click();
      assert.equal(await page.locator('#devices-confirm-apply').isDisabled(),true);
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').hidden);
      assert.deepEqual(await page.evaluate(()=>fixture.calls.at(-1)),{targets:['remote-a'],action:'reconnect',revision:'fixture-revision'});
      assert.match(await page.locator('#devices-confirm-targets').textContent(),/后台已重载，等待 ChatGPT 恢复连接/);
      assert.deepEqual(await page.evaluate(()=>fixture.rows.map(row=>row.state)),beforeReconnect.states,'Daemon restart does not alter provider connection states');
      assert.equal(await page.evaluate(()=>fixture.local.profile.active),false);
      await page.locator('#devices-confirm-cancel').click();
      await page.evaluate(()=>{
        fixture.reconnectError='Native restart timed out; reminder retained';
        Object.assign(fixture.rows[1],{reload_required:true,pending_settings:['capacity_retry','image_analysis_mode']});
      });
      await reopenPanel();
      const pendingHint='待重连生效设置：\n• 容量重试次数\n• 恢复原生图片查看';
      assert.deepEqual(await reconnect.evaluate(btn=>{
        const badge=getComputedStyle(btn,'::after');
        return [badge.position,badge.top,badge.right,badge.width,badge.height,badge.outlineStyle,badge.pointerEvents];
      }),['absolute','1px','1px','7px','7px','none','none']);
      const markedBox=await reconnect.boundingBox();
      for(const key of ['x','width','height'])assert(Math.abs(markedBox[key]-reconnectBox[key])<0.01,'The marker does not change the layout');
      if(!fallback&&await page.evaluate(()=>'interestForElement' in HTMLButtonElement.prototype&&CSS.supports('position-area: right'))){
        const hint=panel.getByRole('tooltip');
        await reconnect.hover();
        await hint.waitFor({state:'visible',timeout:2500});
        assert.equal(await hint.textContent(),pendingHint);
        assert.equal(await reconnect.getAttribute('aria-describedby'),await hint.getAttribute('id'));
        assert.equal(await reconnect.getAttribute('title'),null,'No duplicate native title');
        const hintBox=await hint.boundingBox();
        assert(hintBox.x>=bounds.x+bounds.width&&hintBox.y>=0,'Hint sits beside the menu');
        await page.keyboard.press('Escape');
        await hint.waitFor({state:'hidden',timeout:1500});
        assert(await panel.isVisible(),'Escape dismisses the hint first');
        await actions.locator('button:enabled').focus();
        await page.keyboard.press('Tab');
        await hint.waitFor({state:'visible',timeout:2500});
        assert(await reconnect.evaluate(btn=>document.activeElement===btn),'Keyboard focus shows the hint without activating reconnect');
      }else{
        assert.equal(await reconnect.getAttribute('data-hint'),pendingHint);
        assert.equal(await reconnect.getAttribute('aria-description'),pendingHint);
      }
      await reconnect.click();await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').textContent==='重试');
      assert.match(await page.locator('#devices-confirm-targets').textContent(),/Native restart timed out/);
      assert.equal(await page.evaluate(()=>fixture.rows[1].reload_required),true,'Unconfirmed restart preserves the reload reminder');
      assert(await reconnect.evaluate(btn=>btn.classList.contains('needs-reconnect')));
      const failedCalls=await page.evaluate(()=>fixture.calls.length);
      await page.evaluate(()=>fixture.reconnectError='');
      assert.equal(await page.evaluate(()=>fixture.calls.length),failedCalls,'Retry requires another explicit click');
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').hidden);
      assert.deepEqual(await page.evaluate(()=>fixture.calls.at(-1).targets),['remote-a']);
      assert.equal(await page.evaluate(()=>fixture.rows[1].reload_required),false);
      await page.locator('#devices-confirm-cancel').click();
      await page.evaluate(()=>fixture.needsReload=false);
      await reopenPanel();
      assert.equal(await panel.locator('.needs-reconnect,.connection-reconnect-hint').count(),0,'Successful reconnect clears the marker and hint');
      assert.equal(await trigger.getAttribute('aria-description'),null,'The last successful reconnect also clears the server indicator');
      await page.locator('.connection-device').getByRole('button',{name:'接入',exact:true}).click();
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').hidden);
      assert.equal(await page.locator('#devices-confirm-title').textContent(),'接入服务器','No prompt when no reload is pending');
      assert.equal(await page.locator('#devices-confirm-hint').isHidden(),true);
      await page.locator('#devices-confirm-cancel').click();
      const reconnectError='远程 Codex 后台进程刚发生变化，请等 ChatGPT 恢复连接后再试。';
      await page.evaluate(error=>{
        fixture.needsReload=true;
        fixture.rows[1].codex_restart={supported:false,reason:'远程 Codex 不支持原生后台重载，请在 ChatGPT 中重新连接此服务器。'};
        fixture.reconnectError=error;
      },reconnectError);
      await reopenPanel();
      await page.locator('.connection-device').getByRole('button',{name:'断开',exact:true}).click();
      await page.locator('#devices-confirm-apply').click();
      await waitForReconnectPrompt();
      assert.equal(await page.evaluate(()=>fixture.calls.at(-1).action),'restore','The previous capability check does not block the follow-up or trigger a restart');
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').textContent==='重试');
      assert.equal(await page.evaluate(()=>fixture.calls.at(-1).action),'reconnect');
      assert.match(await page.locator('#devices-confirm-targets').textContent(),/后台进程刚发生变化/);
      assert.equal(await page.evaluate(()=>fixture.rows[1].reload_required),true);
      await page.locator('#devices-confirm-cancel').click();
      await page.evaluate(()=>fixture.reconnectError='');
      await reopenPanel();
      assert.equal(await reconnect.isEnabled(),true,'A disconnected server with an old negative probe still allows reconnect');
      assert(await reconnect.evaluate(node=>node.classList.contains('needs-reconnect')));
      const beforeManualReconnect=await page.evaluate(()=>fixture.calls.length);
      await reconnect.press('Enter');
      await page.getByRole('dialog',{name:'重新连接 Codex',exact:true}).waitFor({state:'visible'});
      assert.equal(await page.evaluate(()=>fixture.calls.length),beforeManualReconnect,'Keyboard opens confirmation without restarting');
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').hidden);
      assert.equal(await page.evaluate(()=>fixture.rows[1].reload_required),false,'A fresh successful restart clears the reminder');
      await page.locator('#devices-confirm-cancel').click();
      await page.evaluate(()=>{delete fixture.rows[1].codex_restart;fixture.holdAcceptance=true;});
      await reopenPanel();
      await page.locator('.connection-device').getByRole('button',{name:'接入',exact:true}).click();
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>typeof fixture.acceptOperation==='function');
      await page.locator('#devices-confirm-cancel').click();
      await reopenPanel();
      await reconnect.click();
      await page.getByRole('dialog',{name:'重新连接 Codex',exact:true}).waitFor({state:'visible'});
      assert.equal(await page.locator('#devices-confirm-apply').isDisabled(),true,'The entry works while the previous operation is being accepted');
      await page.locator('#devices-confirm-cancel').click();
      await page.evaluate(()=>{fixture.holdAcceptance=false;fixture.acceptOperation();});
      await waitForReconnectPrompt();
      assert.equal(await page.evaluate(()=>fixture.calls.at(-1).action),'activate','Missing capability data also allows the choice after a connection change');
      await page.locator('#devices-confirm-cancel').click();
      await page.setViewportSize({width:1200,height:800});
      await page.evaluate(()=>{
        document.getElementById('view-sharing').hidden=false;
        uiI18n.setLanguage('en',{persist:false});
      });
      await reopenPanel();
      assert.equal(await panel.getAttribute('aria-label'),'SSH connections');
      assert.equal(await trigger.getAttribute('aria-label'),'SSH connections');
      assert.equal((await panel.boundingBox()).width,bounds.width,'Translation preserves the compact width');
      await assertAlignment(true);
      assert.equal((await localToggle.boundingBox()).width,pinnedBounds.width,'Language changes do not resize the switch');
      await assertDropdownFrame();
      await page.evaluate(()=>{
        Object.assign(fixture.rows[1],{reload_required:true,pending_settings:['connection']});
        fixture.rows.push({id:'remote-b',name:'10.0.0.1',kind:'ssh',state:'connected',codex_reconnect:{warning:'Check configuration'}});
      });
      await reopenPanel();
      await page.waitForFunction(()=>document.querySelectorAll('.connection-device').length===2);
      assert.deepEqual(await reconnect.evaluateAll(buttons=>buttons.map(b=>b.classList.contains('needs-reconnect'))),[true,false]);
      assert.match(await reconnect.first().evaluate(btn=>btn.interestForElement?.textContent||btn.dataset.hint),/Settings requiring reconnection:/);
      await serverAddress.last().hover();
      assert.equal(await serverAddress.last().getAttribute('data-status'),'warning');
      assert.match(await serverAddress.last().getAttribute('data-hint'),/Check configuration/);
      await assertAlignment(true);
      const restartBadge=page.locator('#restart-notice-open');
      await restartBadge.evaluate(node=>{node.dataset.visible='true';node.dataset.state='error';});
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      const stableBadge=await restartBadge.boundingBox();
      await reopenPanel();
      assert.deepEqual(await restartBadge.boundingBox(),stableBadge,'The error badge stays visible and stationary beside Settings');
      const [views,settings]=await Promise.all([page.locator('#view-toggle').boundingBox(),page.locator('#settings-open').boundingBox()]);
      assert(views.x+views.width<stableBadge.x&&stableBadge.x+stableBadge.width<settings.x);
      assert(await trigger.evaluate(node=>node.classList.contains('needs-reconnect')),'Connection errors do not suppress pending server changes');
      await restartBadge.evaluate(node=>node.addEventListener('click',()=>fixture.badgeClicked=true,{once:true}));
      await restartBadge.click();assert.equal(await page.evaluate(()=>fixture.badgeClicked),true);
      await panel.waitFor({state:'hidden'});
      await page.evaluate(()=>{
        for(let index=1;index<=20;index++)fixture.rows.push({id:`scroll-${index}`,name:`10.0.1.${index}`,kind:'ssh',state:'connected'});
      });
      await reopenPanel();
      assert(await menuBody.evaluate(node=>{node.scrollTop=60;return node.scrollTop>0;}),'A long server list still scrolls');
      assert(await serverAddress.first().evaluate(node=>node.scrollWidth<=node.clientWidth),'The scrollbar leaves room for a full IPv4 address');
      await assertDropdownFrame();
      await page.mouse.move(0,page.viewportSize().height-1);
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      assert(await restartBadge.evaluate(node=>getComputedStyle(node).whiteSpace==='nowrap'&&
        getComputedStyle(node.firstElementChild).position!=='absolute'&&node.scrollWidth<=node.clientWidth),
        'Closing the dropdown restores the full label on one line');
      await page.evaluate(()=>fixture.rows.splice(1));
      await trigger.hover();
      await page.locator('.connection-device').first().waitFor({state:'detached'});
      assert.equal(await panel.isHidden(),true,'A local-only configuration has no hover panel');
      assert.equal(await trigger.isHidden(),true,'No redundant server button without SSH targets');
      assert.equal(await localConnect.isEnabled(),true);
      await page.mouse.move(0,page.viewportSize().height-1);
      await page.evaluate(()=>{
        fixture.needsReload=true;
        fixture.rows.push({id:'remote-ssh-discovered:wsl-local',name:'wsl-local',kind:'ssh',state:'disconnected'});
      });
      await localConnect.hover();await trigger.waitFor({state:'visible'});
      assert(await panel.isHidden(),'Discovery of a new server must not interrupt local controls');
      await trigger.click();await panel.waitFor({state:'visible'});
      const alias=panel.locator('.connection-device').filter({hasText:'wsl-local'});
      assert.equal(await panel.locator('.connection-device').count(),1);
      const localBefore=await page.evaluate(()=>fixture.localCalls.length);
      await alias.locator('.connection-device-actions button').last().click();
      assert.doesNotMatch(await page.locator('#devices-confirm-title').textContent(),/WSL/);
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').textContent==='Reconnect now');
      await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').hidden);
      assert.deepEqual(await page.evaluate(()=>fixture.calls.slice(-2).map(call=>[call.action,...call.targets])),
        [['activate','remote-ssh-discovered:wsl-local'],['reconnect','remote-ssh-discovered:wsl-local']]);
      assert.equal(await page.evaluate(()=>fixture.localCalls.length),localBefore);
      await page.locator('#devices-confirm-cancel').click();
      await page.evaluate(()=>fixture.rows.push({id:'new-device',name:'192.0.2.9',kind:'ssh',state:'connected'}));
      await trigger.click();
      await panel.locator('.connection-device').filter({hasText:'192.0.2.9'}).waitFor();
      assert.equal(await panel.locator('.connection-device').count(),2);
      assert.deepEqual(errors,[]);
      await page.close();
    }
    console.log('Remote connection UI: native/fallback hover, scoped actions, immediate/deferred reconnect, manual reconnect and recovery passed.');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
