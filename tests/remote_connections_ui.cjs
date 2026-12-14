const assert=require('node:assert/strict');
const fs=require('node:fs');
const {chromium}=require('playwright');
const app=fs.readFileSync('packet_inspector/ui/app.js','utf8');
const connections=app.slice(0,app.indexOf('\n// Saved configuration'));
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
        window.api=async(path,data)=>{
            if(path==='/api/status')return structuredClone(fixture.local);
            if(path==='/api/link') {
              fixture.localCalls.push(data.action);
              const active=data.action==='activate';
              fixture.local.profile={active,can_restore:active};
              fixture.rows[0].state=active?'connected':'disconnected';
              return {active,reload_required:true};
            }
            if(path!=='/api/connections')throw Error('Unexpected fixture path '+path);
            if(fixture.unavailable)throw Object.assign(Error('ui_route_not_found'),{status:404});
            if(fixture.networkError)throw Object.assign(Error('forwarding_service_unavailable'),{status:502});
            if(!data){fixture.reads++;return {targets:structuredClone(fixture.rows),error:'',revision:'fixture-revision'};}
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
      const controls=page.locator('#connection-controls'),panel=page.locator('#connection-panel');
      const localLabel=controls.locator('.connection-local-label'),localConnect=page.locator('#compression-connect');
      const localToggle=page.locator('#request-compression'),serverAddress=panel.locator('.connection-device-info strong');
      const actions=panel.locator('.connection-device-actions'),reconnect=panel.locator('.connection-device-reconnect');
      assert.equal(await localLabel.isHidden(),true);
      const reopenPanel=async()=>{
        await page.mouse.move(0,page.viewportSize().height-1);
        await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
        await page.locator('#compression-connect').hover();await panel.waitFor({state:'visible'});
      };
      const textLeft=locator=>locator.evaluate(node=>{
        const text=document.createRange();
        text.selectNodeContents(node);
        return text.getBoundingClientRect().left;
      });
      const assertAlignment=async()=>{
        const divider=toggle=>toggle.evaluate(node=>{
          const [disconnect,connect]=node.children;
          return (disconnect.getBoundingClientRect().right+connect.getBoundingClientRect().left)/2;
        });
        assert(Math.abs(await textLeft(localLabel)-await textLeft(serverAddress))<1,'The local label starts at the same position as the server address');
        assert(Math.abs(await divider(localToggle)-await divider(actions))<1,'The local and remote toggle dividers align');
        const metrics=locator=>locator.evaluate(node=>{
          const {top,height}=node.getBoundingClientRect();
          return {size:parseFloat(getComputedStyle(node).fontSize),centerY:top+height/2};
        });
        const [local,remote,localButton,remoteButton]=await Promise.all([localLabel,serverAddress,localConnect,actions.locator('button').first()].map(metrics));
        assert(local.size<remote.size,'The local tag uses a compact font size');
        assert(remote.size>remoteButton.size,'The server address is larger than the action text');
        assert(Math.abs(local.centerY-localButton.centerY)<1&&Math.abs(remote.centerY-remoteButton.centerY)<1,'Each device label is vertically centered with its controls');
        assert.equal(await serverAddress.evaluate(node=>node.scrollWidth<=node.clientWidth),true,'A full IPv4 address fits');
      };
      const assertDropdownFrame=async()=>{
        const frame=await controls.evaluate(node=>{
          const trigger=node.getBoundingClientRect(),surface=getComputedStyle(node,'::before');
          return {left:trigger.left+parseFloat(surface.left),width:parseFloat(surface.width),
            bottom:trigger.bottom-parseFloat(surface.bottom),topBorder:surface.borderTopWidth,
            topRadii:[surface.borderTopLeftRadius,surface.borderTopRightRadius]};
        });
        const dropdown=await panel.boundingBox();
        assert.equal(frame.topBorder,'1px','The dropdown encloses the local controls');
        assert.deepEqual(frame.topRadii,['10px','10px'],'The top corners match the dropdown');
        assert.equal(await panel.locator('#connection-devices-list').evaluate(node=>getComputedStyle(node).borderTopWidth),'1px',
          'One divider separates the local controls from the servers');
        assert.equal(await page.locator('#server-list-trigger').getAttribute('aria-expanded'),'true');
        assert(Math.abs(frame.left-dropdown.x)<1&&Math.abs(frame.width-dropdown.width)<1,'Both parts use the same left and right edges');
        assert(Math.abs(frame.bottom-dropdown.y)<1,'The dropdown starts flush with the local row');
        const [localActions,settings]=await Promise.all([localToggle.boundingBox(),page.locator('#settings-open').boundingBox()]);
        const midpoint=(localActions.x+localActions.width+settings.x)/2;
        assert(Math.abs(dropdown.x+dropdown.width-midpoint)<1,'The right edge bisects the gap before Settings');
      };
      const paused=await page.addStyleTag({content:'.connection-panel {animation-play-state: paused}'});
      await reopenPanel();
      const [start,middle]=await panel.evaluate(menu=>{
        const menuMotion=menu.getAnimations().find(animation=>animation.animationName==='connection-drop');
        const {duration}=menuMotion.effect.getTiming();
        const maskParts=style=>style.maskSize.match(/calc\([^)]*\)|\S+/g);
        const box=menu.getBoundingClientRect();
        return [0,duration/2].map(time=>{
          menuMotion.currentTime=time;
          const style=getComputedStyle(menu);
          const [width,height]=maskParts(style);
          const keepsHover=menu.contains(document.elementFromPoint(box.left+30,box.top+30));
          return {width,height,keepsHover,position:style.maskPosition};
        });
      });
      assert.equal(start.height,'0%','The remote rows start collapsed');
      assert.equal(start.width,middle.width,'The dropdown keeps its full width throughout the reveal');
      assert.notEqual(start.height,middle.height,'The dropdown grows downward');
      for(const state of [start,middle]){
        assert.equal(state.position,'50% 0%','The reveal is anchored at the top edge');
        assert(state.keepsHover,'The dropdown can receive the pointer during the reveal');
      }
      await paused.evaluate(node=>node.remove());
      await page.emulateMedia({reducedMotion:'reduce'});
      await reopenPanel();
      assert.equal(await panel.evaluate(menu=>getComputedStyle(menu).animationName),'none','Reduced motion opens the dropdown immediately');
      await page.emulateMedia({reducedMotion:'no-preference'});
      const waitForReconnectPrompt=async()=>{
        await page.getByRole('dialog',{name:'现在重新连接 Codex？'}).waitFor({state:'visible'});
        assert.equal(await page.locator('#devices-confirm-apply').textContent(),'立即重连');
        assert.equal(await page.locator('#devices-confirm-cancel').textContent(),'稍后重连');
        assert.equal(await page.evaluate(()=>document.activeElement.id),'devices-confirm-cancel','The follow-up focuses the safe action');
        assert.deepEqual(await page.locator('#devices-confirm-targets strong').allTextContents(),[address]);
      };
      const trigger=page.locator('#server-list-trigger');
      assert.equal(await trigger.isVisible(),true);
      await trigger.click();
      assert.equal(await reconnect.evaluate(btn=>document.activeElement===btn),true,'Explicit activation enters the server list');
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      assert.equal(await trigger.getAttribute('aria-expanded'),'false');
      await controls.focus();await page.keyboard.press('Escape');
      for(const id of ['compression-disconnect','compression-connect']){
        await page.mouse.move(0,790);
        await page.locator('#'+id).hover();await panel.waitFor({state:'visible'});
        await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      }
      await page.mouse.move(0,790);
      await page.locator('#compression-connect').hover();await panel.waitFor({state:'visible'});
      assert.doesNotMatch(await panel.textContent(),/本机/);
      assert.equal(await localLabel.isVisible(),true);
      const labelBox=await localLabel.boundingBox(),localPillBox=await localToggle.boundingBox();
      assert(labelBox.x+labelBox.width<localPillBox.x,'The local label sits to the left of the local controls');
      await assertAlignment();
      await assertDropdownFrame();
      assert.equal(await controls.evaluate(node=>{
        const {right,bottom}=node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(right-8,bottom+2));
      }),true,'The joined edge keeps the hovering pointer inside the dropdown');
      const actionsBox=await actions.boundingBox(),reconnectBox=await reconnect.boundingBox();
      assert(reconnectBox.x+reconnectBox.width<actionsBox.x,'Reconnect sits before the server connection controls');
      assert.equal(await actions.locator('[aria-pressed="true"]').evaluate(button=>getComputedStyle(button).opacity),'1');
      const bounds=await panel.boundingBox();assert(bounds.x>=0&&bounds.x+bounds.width<=1201&&bounds.y>=0&&bounds.y+bounds.height<=801);
      assert(bounds.width<332,'The address and actions determine the compact panel width');
      assert.equal(await page.evaluate(()=>document.activeElement.id),'connection-controls','Hover must not move keyboard focus');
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
      await page.evaluate(()=>{fixture.rows[1].busy=true;});
      await reopenPanel();
      await page.locator('.connection-device[aria-busy="true"]').waitFor({state:'visible'});
      await reconnect.click();
      await page.getByRole('dialog',{name:'重新连接 Codex',exact:true}).waitFor({state:'visible'});
      assert.equal(await page.locator('#devices-confirm-apply').isDisabled(),true,'The dialog opens during a device check without allowing an overlapping operation');
      await page.locator('#devices-confirm-cancel').click();
      await page.locator('#compression-connect').click();
      await page.locator('#connect-confirm-dialog').waitFor({state:'visible'});
      assert.match(await page.locator('#connect-confirm-description').textContent(),/本机.*WSL/);
      assert.equal(await page.evaluate(()=>fixture.localCalls.length),0,'The local pill still requires confirmation');
      await page.locator('#connect-confirm-apply').click();
      await page.locator('#connect-confirm-dialog').waitFor({state:'hidden'});
      assert.equal(await page.locator('#compression-connect').getAttribute('aria-pressed'),'true');
      // Borrowed quota uses separate recovery data; the local endpoint is still connected.
      await page.evaluate(async()=>{fixture.local.profile.can_restore=false;await refreshStatus();});
      await page.locator('#compression-disconnect').click();
      await page.locator('#compression-confirm-dialog').waitFor({state:'visible'});
      assert.match(await page.locator('#compression-confirm-description').textContent(),/本机.*WSL/);
      await page.locator('#compression-confirm-apply').click();
      await page.locator('#compression-confirm-dialog').waitFor({state:'hidden'});
      assert.deepEqual(await page.evaluate(()=>fixture.localCalls),['activate','restore']);
      assert.equal(await page.evaluate(()=>fixture.calls.length),1,'Neither local button calls the SSH device API');
      assert.equal(await page.evaluate(()=>fixture.rows[1].state),'connected');
      assert.equal(await page.locator('#compression-disconnect').getAttribute('aria-pressed'),'true');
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
      await controls.focus();await page.keyboard.press('ArrowDown');await panel.waitFor({state:'visible'});
      assert.equal(await reconnect.evaluate(button=>button===document.activeElement),true,'ArrowDown focuses the first available server action');
      assert.equal(await panel.evaluate(menu=>getComputedStyle(menu).animationName),'none','Keyboard navigation gets an immediately visible focus target');
      const narrow=await panel.boundingBox();assert(narrow.x>=0&&narrow.x+narrow.width<=701&&narrow.y>=0&&narrow.y+narrow.height<=701);
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      await page.evaluate(()=>fixture.unavailable=true);
      await page.locator('#compression-connect').hover();await panel.waitFor({state:'visible'});
      await page.waitForFunction(()=>document.getElementById('connection-devices-status').textContent.includes('请更新 EXE'));
      assert.equal(await page.locator('#request-compression').getAttribute('aria-busy'),'false','A missing backend feature must not appear to be loading');
      assert.equal(await page.locator('.connection-device').count(),0,'Unavailable device states must not remain actionable');
      assert.equal(await page.locator('#compression-connect').isDisabled(),false,'Unavailable SSH management leaves local controls available');
      await page.evaluate(()=>{fixture.unavailable=false;fixture.networkError=true;});
      await reopenPanel();
      await page.waitForFunction(()=>document.getElementById('connection-devices-status').textContent==='forwarding_service_unavailable');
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
      await page.locator('#compression-connect').hover();await panel.waitFor({state:'visible'});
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
      await page.locator('#compression-connect').hover();await panel.waitFor({state:'visible'});
      const pendingDot=panel.locator('.connection-device-state[data-status="pending"]');
      const pendingHint='待重连生效设置：\n• 容量重试次数\n• 图片解析';
      assert.equal(await pendingDot.getAttribute('title'),pendingHint);
      assert.equal(await reconnect.getAttribute('title'),pendingHint);
      assert.equal(await reconnect.getAttribute('aria-description'),pendingHint);
      assert.equal(await pendingDot.evaluate(node=>getComputedStyle(node,'::before').outlineStyle),'none',
        'The pending server dot has no outer ring');
      await reconnect.click();await page.locator('#devices-confirm-apply').click();
      await page.waitForFunction(()=>document.querySelector('#devices-confirm-apply').textContent==='重试');
      assert.match(await page.locator('#devices-confirm-targets').textContent(),/Native restart timed out/);
      assert.equal(await page.evaluate(()=>fixture.rows[1].reload_required),true,'Unconfirmed restart preserves the reload reminder');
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
      assert.equal(await panel.getAttribute('aria-label'),'Server connections');
      assert.equal(await localLabel.textContent(),'Local');
      await assertAlignment();
      await assertDropdownFrame();
      await page.evaluate(()=>{
        fixture.rows.push({id:'remote-b',name:'10.0.0.1',kind:'ssh',state:'connected'});
      });
      await reopenPanel();
      await page.waitForFunction(()=>document.querySelectorAll('.connection-device').length===2);
      const alignedToggles=await page.locator('#request-compression,.connection-device-actions').evaluateAll(
        nodes=>nodes.map(node=>Math.round(node.getBoundingClientRect().width)));
      assert.equal(new Set(alignedToggles).size,1,'Server switches keep their width in both states and languages');
      const restartBadge=page.locator('#restart-notice-open');
      await restartBadge.evaluate(node=>{node.dataset.visible='true';node.dataset.state='pending';});
      const restartSurface=restartBadge.locator('.restart-notice-surface');
      const restartOutline=restartBadge.locator('.restart-notice-outline path');
      const waitForRestart=()=>page.waitForFunction(()=>!document.getElementById('restart-notice-open').hasAttribute('data-morphing'));
      await page.mouse.move(0,page.viewportSize().height-1);
      const closingStartsAtDot=await restartOutline.evaluate(node=>{
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        const [outline]=node.getAnimations();
        return outline.playbackRate===-1&&outline.currentTime===outline.effect.getTiming().duration;
      });
      assert(closingStartsAtDot,'Closing after the badge settles plays the outline backwards from the dot');
      await panel.waitFor({state:'hidden'});
      await waitForRestart();
      const staticCapsule=await restartSurface.boundingBox();
      await page.evaluate(fallback=>{
        const random=Math.random;
        fixture.restoreRandom=()=>{Math.random=random;};
        Math.random=()=>fallback ? .12 : .88;
      },fallback);
      await reopenPanel();
      const {frames,continuous,reverseRate}=await restartOutline.evaluate(async node=>{
        fixture.restoreRandom();
        const caption=node.closest('button').querySelector('.restart-notice-caption');
        const [outline]=node.getAnimations(), [label]=caption.getAnimations();
        const {duration}=outline.effect.getTiming();
        outline.pause();label.pause();
        const sample=progress=>{
          outline.currentTime=label.currentTime=duration*progress;
          const {left,top,width,height}=node.getBoundingClientRect();
          return {left,x:left+width/2,y:top+height/2,width,height,captionOpacity:Number(getComputedStyle(caption).opacity)};
        };
        const frames=[0,.22,.57,.83,1].map(sample);
        sample(.57);
        const before=getComputedStyle(node).d;
        document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        const continuous=node.getAnimations()[0]===outline&&getComputedStyle(node).d===before;
        await outline.ready;
        const reverseRate=outline.playbackRate;
        outline.finish();
        return {frames,continuous,reverseRate};
      });
      const [capsule,captionFaded,taper,tail,dot]=frames;
      assert(Math.abs(capsule.left-staticCapsule.x-.5)<.1&&Math.abs(capsule.width-staticCapsule.width+1)<.1,
        'The outline starts at the original badge bounds with a half-pixel inset for the stroke');
      assert.equal(capsule.captionOpacity,1,'The caption begins in place');
      assert.equal(captionFaded.captionOpacity,0,'The caption fades before the body reaches the dot');
      assert(capsule.width>taper.width&&taper.width>tail.width&&tail.width>dot.width,'The outline progressively narrows');
      assert(capsule.height>taper.height&&taper.height>dot.height,'The outline gets rounder as it shrinks');
      assert((taper.x-capsule.x)*(taper.x-dot.x)<0,'The badge moves toward the dot while shrinking');
      const progress=(taper.x-capsule.x)/(dot.x-capsule.x);
      const bend=taper.y-(capsule.y+(dot.y-capsule.y)*progress);
      assert(bend>1&&bend<=7,'The outline follows a shallow downward arc');
      const leadingEdge=frame=>dot.x>capsule.x?frame.left+frame.width:frame.left;
      assert(Math.abs(leadingEdge(tail)-leadingEdge(dot))<.25&&tail.width>dot.width+.5,
        'The near edge reaches the dot while the tail is still merging');
      assert.equal(dot.width,7,'The round path and its stroke form an 8px dot');
      assert.equal(dot.height,dot.width,'The settled dot is round');
      assert(continuous&&reverseRate===-1,'Reversing mid-arc reuses the visible outline and runs backwards');
      await panel.waitFor({state:'hidden'});
      await waitForRestart();
      await reopenPanel();
      await waitForRestart();
      const staticDot=await restartSurface.boundingBox();
      assert(Math.hypot(dot.x-staticDot.x-staticDot.width/2,dot.y-staticDot.y-staticDot.height/2)<.25,
        'The path settles at the center of the static dot');
      const localStart=await textLeft(localLabel);
      for(const server of await serverAddress.all()){
        assert(Math.abs(localStart-await textLeft(server))<1,'Addresses of different lengths align with the local label');
      }
      const restart=await restartBadge.boundingBox();
      const viewSwitch=await page.locator('#view-toggle').boundingBox();
      const dropdown=await panel.boundingBox();
      const labelWithBadge=await localLabel.boundingBox();
      const serverStatus=await panel.locator('.connection-device-state').first().boundingBox();
      assert(Math.abs(viewSwitch.x+viewSwitch.width/2-page.viewportSize().width/2)<1,'The server list does not shift the view switch');
      assert(viewSwitch.x+viewSwitch.width<=restart.x,'The restart badge clears the view switch');
      assert.equal(restart.width,24,'The status dot keeps a 24px target');
      assert(Math.abs(restart.x+restart.width-labelWithBadge.x)<1,'The restart dot sits to the left of the local label');
      assert(Math.abs(restart.x+restart.width/2-serverStatus.x-serverStatus.width/2)<1,'Status dots align across device rows');
      assert(viewSwitch.x+viewSwitch.width<=dropdown.x+1,'The joined frame leaves the view switch uncovered');
      const dotColor=node=>getComputedStyle(node).backgroundColor;
      const pendingColor=await restartSurface.evaluate(dotColor);
      await restartBadge.evaluate(node=>{node.dataset.state='error';});
      assert.notEqual(await restartSurface.evaluate(dotColor),pendingColor,'A connection error has its own dot color');
      await restartBadge.evaluate(node=>{node.dataset.state='pending';});
      await assertDropdownFrame();
      await restartBadge.evaluate(node=>node.addEventListener('click',()=>fixture.badgeClicked=true,{once:true}));
      await restartBadge.click();
      assert.equal(await page.evaluate(()=>fixture.badgeClicked),true,'The restart notice stays clickable inside the open dropdown');
      await page.emulateMedia({reducedMotion:'reduce'});
      await reopenPanel();
      assert(await restartOutline.isHidden(),'Reduced motion keeps the badge static');
      assert.equal((await restartSurface.boundingBox()).width,8,'Reduced motion keeps the final dot shape');
      await page.emulateMedia({reducedMotion:'no-preference'});
      await page.evaluate(()=>{
        for(let index=1;index<=20;index++)fixture.rows.push({id:`scroll-${index}`,name:`10.0.1.${index}`,kind:'ssh',state:'connected'});
      });
      await reopenPanel();
      assert(await panel.evaluate(node=>{node.scrollTop=60;return node.scrollTop>0;}),'A long server list still scrolls');
      await assertDropdownFrame();
      await page.mouse.move(0,page.viewportSize().height-1);
      await page.keyboard.press('Escape');await panel.waitFor({state:'hidden'});
      assert(await restartBadge.evaluate(node=>getComputedStyle(node).whiteSpace==='nowrap'&&
        getComputedStyle(node.firstElementChild).position!=='absolute'&&node.scrollWidth<=node.clientWidth),
        'Closing the dropdown restores the full label on one line');
      await page.evaluate(()=>fixture.rows.splice(1));
      const buttonColors=button=>{const style=getComputedStyle(button);return [style.color,style.backgroundColor];};
      const normalColors=await localConnect.evaluate(buttonColors);
      await localConnect.hover();
      await page.locator('.connection-device').waitFor({state:'detached'});
      assert.equal(await panel.isHidden(),true,'A local-only configuration has no hover panel');
      assert.equal(await trigger.isHidden(),true,'No redundant server button without SSH targets');
      assert.equal(await localLabel.isHidden(),true,'A local-only configuration has no hover label');
      assert.deepEqual(await localConnect.evaluate(buttonColors),normalColors,'A local-only configuration has no hover color change');
      assert.equal(await localConnect.isEnabled(),true);
      assert.deepEqual(errors,[]);
      await page.close();
    }
    console.log('Remote connection UI: native/fallback hover, scoped actions, immediate/deferred reconnect, manual reconnect and recovery passed.');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
