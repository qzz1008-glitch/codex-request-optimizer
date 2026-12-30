"use strict";

// The home menu and SSH settings have separate buttons for the same device.
const reconnectHints=(()=>{
  const native="popover" in HTMLElement.prototype&&"interestForElement" in HTMLButtonElement.prototype&&CSS.supports("position-area: right");
  const labels={connection:"Codex 接入",capacity_retry:"容量重试次数",image_analysis_mode:"恢复原生图片查看",unrecorded:"设置项未记录"};
  const tr=value=>uiI18n.t(value);
  let nextId=0;
  function pendingTooltip(row) {
    if(!row.reload_required)return "";
    const pending=new Set(Array.isArray(row.pending_settings)?row.pending_settings:[]);
    const names=Object.entries(labels).filter(([key])=>pending.has(key)).map(([,label])=>tr(label));
    return [tr("待重连生效设置："),...(names.length?names:[tr("设置项未记录")]).map(name=>"• "+name)].join("\n");
  }
  function render(button,row,{showIdle=false}={}) {
    const pending=pendingTooltip(row);
    const detail=row.codex_reconnect?.error||row.codex_reconnect?.warning;
    const description=[pending,tr(detail||"")].filter(Boolean).join("\n");
    button.classList.toggle("needs-reconnect",!!pending);
    let hint=button.interestForElement;
    if(pending&&native){
      if(!hint){
        hint=document.createElement("div");
        hint.className="connection-reconnect-hint pending-settings-hint";
        hint.id="reconnect-hint-"+(++nextId);
        hint.setAttribute("popover","hint");
        hint.setAttribute("role","tooltip");
        button.after(hint);
        delete button.dataset.hint;
        button.removeAttribute("aria-description");
        button.setAttribute("aria-describedby",hint.id);
        button.setAttribute("interestfor",hint.id);
      }
      if(hint.textContent!==description)hint.textContent=description;
    }else{
      if(hint){
        button.removeAttribute("interestfor");
        button.removeAttribute("aria-describedby");
        hint.remove();
      }
      if(pending||showIdle){
        button.dataset.hint=pending?description:[tr("重连")+" Codex",description].filter(Boolean).join("\n");
        button.setAttribute("aria-description",description||tr("重载此服务器当前账号的 Codex 后台，使配置生效。"));
      }else{
        delete button.dataset.hint;
        button.removeAttribute("aria-description");
      }
    }
    return pending;
  }
  return {native,render};
})();

globalThis.InspectorConnections = {
  create({request,onDevicesChange}) {
    const get=id=>document.getElementById(id), tr=value=>uiI18n.t(value);
    const panel=get("connection-panel"), controls=get("connection-controls");
    const header=controls.closest(".app-header");
    const servers=get("server-list-trigger");
    const dialog=get("devices-confirm-dialog"), list=get("connection-devices-list");
    const applyButton=get("devices-confirm-apply"), cancelButton=get("devices-confirm-cancel");
    const nativePopover="popover" in HTMLElement.prototype;
    const nativeExit=nativePopover&&CSS.supports("overlay: auto")&&CSS.supports("transition-behavior: allow-discrete");
    const nodes=new Map(), confirmNodes=new Map(), pending=new Map(), reconnectPrompts=new Map();
    let rows=[],hasServers=false,loading=false,pollAgain=false,submitting=false,catalogError="",revision="",timer=null;
    let mode=null,openTimer=null,closeTimer=null,focusOnOpen=false,watchRequest=null;
    let plan=null,finished=false,disposed=false;
    const text=(node,value)=>{if(node.textContent!==value)node.textContent=value;};
    const isOpen=()=>nativePopover?panel.matches(":popover-open"):!panel.hidden;
    const isClosing=()=>panel.inert||panel.getAnimations?.().some(animation=>animation.transitionProperty==="display");
    const inDropdown=node=>servers.contains(node)||panel.contains(node);
    const busy=row=>!!row.busy;
    const desired=action=>action==="activate"?"connected":"disconnected";
    const operationError=(row,action)=>row.error||(action==="reconnect"?row.codex_reconnect?.error:"");
    const completed=(row,action)=>action==="reconnect"?row.codex_reconnect?.state==="reloaded":row.state===desired(action);
    const needsReconnect=row=>row.reload_required&&!row.error;
    function stateText(row) {
      if(row.busy)return tr(row.action==="reconnect"?"正在重新连接…":row.action==="activate"?"正在接入…":row.action==="restore"?"正在断开…":"正在检查…");
      if(row.error||row.state==="error")return tr("接入异常");
      const value=tr(row.state==="connected"?"已接入":row.state==="disconnected"?"已断开":"待检查");
      if(row.reload_required)return value+" · "+tr("请重新连接远程 Codex");
      return value+(row.warning_count?" · "+tr("部分配置未完成，请检查此设备的接入详情。"):"");
    }
    function statusIndicator(row,reload) {
      const error=row.error||row.codex_reconnect?.error;
      if(error||row.state==="error")return {kind:"error",message:[
        tr(row.error||row.state==="error"?"接入异常":"重连结果未确认"),error?tr(error):"",reload].filter(Boolean).join("\n")};
      let message=reload||stateText(row);
      if(reload&&row.warning_count)message+="\n"+tr("部分配置未完成，请检查此设备的接入详情。");
      if(row.codex_reconnect?.warning)message+="\n"+tr(row.codex_reconnect.warning);
      const kind=row.warning_count||row.codex_reconnect?.warning?"warning":"";
      return {kind,message};
    }
    function element(tag,cls="") {const node=document.createElement(tag);node.className=cls;return node;}
    function rowNodes(row) {
      if(nodes.has(row.id))return nodes.get(row.id);
      const root=element("div","connection-device"),info=element("div","connection-device-info");
      const label=element("strong");
      label.dataset.hintOverflow="";
      const buttons=element("div","language-toggle connection-device-actions");buttons.setAttribute("role","group");
      const actions={};
      for(const action of ["restore","activate"]) {
        const button=element("button");button.type="button";
        const local=get(action==="activate"?"compression-connect":"compression-disconnect");
        button.append(local.querySelector("svg").cloneNode(true));
        button.addEventListener("click",()=>confirm(action,row.id));buttons.append(button);actions[action]=button;
      }
      const reconnect=element("button","connection-device-reconnect");
      reconnect.type="button";
      reconnect.append(get("server-item").content.querySelector('[data-action="reconnect"] svg').cloneNode(true));
      reconnect.addEventListener("click",()=>confirm("reconnect",row.id));
      info.append(label);root.append(buttons,info,reconnect);list.append(root);
      const value={root,label,buttons,actions,reconnect};nodes.set(row.id,value);return value;
    }
    function render() {
      servers.hidden=!hasServers;
      const pendingRemote=rows.some(row=>row.reload_required);
      servers.classList.toggle("needs-reconnect",pendingRemote);
      if(pendingRemote)servers.setAttribute("aria-description",tr("有设备需要重新连接 Codex"));
      else servers.removeAttribute("aria-description");
      for(const [id,value] of nodes)if(!rows.some(row=>row.id===id)){value.root.remove();nodes.delete(id);}
      for(const row of rows) {
        const value=rowNodes(row);text(value.label,row.name);
        value.reconnect.setAttribute("aria-label",tr("重连")+" Codex · "+row.name);
        const pending=reconnectHints.render(value.reconnect,row,{showIdle:true}),indicator=statusIndicator(row,pending);
        const stateLabel=row.busy?stateText(row):indicator.message;
        value.label.dataset.status=indicator.kind;
        value.label.dataset.hint=row.busy||indicator.kind?stateLabel:"";
        value.root.setAttribute("aria-busy",String(!!row.busy));
        value.buttons.setAttribute("aria-label",row.name);
        value.buttons.setAttribute("aria-description",stateLabel);
        for(const [action,button] of Object.entries(value.actions)) {
          const label=action==="activate"?"接入":"断开";
          button.setAttribute("aria-label",tr(label));
          button.dataset.hint=uiI18n.language==="en"?(action==="activate"?"Connect":"Disconnect"):label;
          button.setAttribute("aria-pressed",String(row.state===desired(action)&&!row.error));
          button.disabled=busy(row)||submitting||(row.state===desired(action)&&!row.error);
        }
      }
      const note=get("connection-devices-status");
      text(note,tr(catalogError));note.hidden=!catalogError;
      renderConfirmation();
      place();
    }
    function renderConfirmation() {
      if(!plan)return;
      const notice=get("devices-confirm-error"), noticeText=catalogError||plan.error;
      text(notice,tr(noticeText));notice.hidden=!noticeText;
      const selected=plan.targets.map(target=>rows.find(row=>row.id===target.id)||{...target,state:"error",error:tr("设备列表已变化，请重新确认影响范围。")});
      for(const row of selected) {
        let node=confirmNodes.get(row.id);
        if(!node){node=element("li");const title=element("strong"),detail=element("span");node.append(title,detail);confirmNodes.set(row.id,node);get("devices-confirm-targets").append(node);}
        const error=operationError(row,plan.action),reloaded=plan.action==="reconnect"&&finished&&completed(row,plan.action);
        text(node.firstChild,row.name);text(node.lastChild,error?tr(error):reloaded?tr(row.codex_reconnect?.warning||"Codex 后台已重载，等待 ChatGPT 恢复连接。"):stateText(row));
        node.dataset.state=error?"error":row.state;
      }
      const running=selected.some(row=>pending.has(row.id));
      const failed=finished&&selected.some(row=>operationError(row,plan.action)||!completed(row,plan.action));
      const followup=plan.followup&&!plan.submitted;
      applyButton.hidden=finished&&!failed;
      applyButton.disabled=submitting||running||selected.some(busy)||!!catalogError;
      text(applyButton,tr(submitting||running?"正在执行…":failed?"重试":followup?"立即重连":
        plan.action==="reconnect"?"确认重新连接":plan.action==="activate"?"确认接入":"确认断开"));
      text(cancelButton,tr(finished?"完成":running?"关闭":followup?"稍后重连":"取消"));
      get("devices-confirm-hint").hidden=finished&&!failed&&plan.action!=="reconnect"&&!selected[0].reload_required;
      dialog.setAttribute("aria-busy",String(submitting||running));
    }
    function place() {
      if(!isOpen())return;
      const top=header.getBoundingClientRect().bottom-parseFloat(getComputedStyle(header).borderBottomWidth);
      const left=controls.getBoundingClientRect().left;
      panel.style.setProperty("--connection-panel-top",top+"px");
      panel.style.setProperty("--connection-panel-left",left+"px");
    }
    async function hide() {
      clearTimeout(openTimer);clearTimeout(closeTimer);openTimer=closeTimer=null;
      mode=null;focusOnOpen=false;
      servers.removeAttribute("aria-busy");
      servers.setAttribute("aria-expanded","false");
      // Without a top-layer exit transition, wait for the moving body before hiding its frame.
      if(!nativeExit&&isOpen()&&!disposed){
        if(panel.inert)return;
        panel.inert=true;
        const slide=panel.querySelector(".connection-panel-body").getAnimations?.().find(a=>a.transitionProperty==="transform");
        if(slide)await slide.finished.catch(()=>{});
        if(!panel.inert)return; // Reopened while sliding up.
        panel.inert=false;
      }
      if(nativePopover){if(isOpen())panel.hidePopover();}else panel.hidden=true;
    }
    function show(nextMode="pinned",focus=false) {
      if(disposed||!hasServers||document.querySelector("dialog[open]"))return;
      clearTimeout(openTimer);clearTimeout(closeTimer);openTimer=closeTimer=null;
      mode=nextMode;focusOnOpen ||= focus;
      // Reverse a slide immediately, then refresh changes made while closing.
      if(isClosing()){openAfterPoll();poll();}
      else if(isOpen())openAfterPoll();
      else {
        servers.setAttribute("aria-busy","true");
        poll();
      }
    }
    function openAfterPoll() {
      if(!mode||disposed)return;
      if(!hasServers||document.querySelector("dialog[open]")){hide();return;}
      servers.removeAttribute("aria-busy");
      panel.inert=false;
      servers.setAttribute("aria-expanded","true");
      if(!isOpen()){
        panel.toggleAttribute("data-animate",!focusOnOpen);
        if(nativePopover)panel.showPopover({source:servers});else panel.hidden=false;
        place();
      }
      if(focusOnOpen){
        focusOnOpen=false;
        panel.querySelector("button:enabled:not([hidden])")?.focus();
      }
    }
    function leave() {
      clearTimeout(openTimer);clearTimeout(closeTimer);openTimer=closeTimer=null;
      if(mode==="hover")closeTimer=setTimeout(hide,200);
    }
    function schedule(watch) {
      clearTimeout(timer);
      if(disposed)return;
      if(watch&&rows.some(busy))timer=setTimeout(()=>poll(watch),0);
      else if(pending.size||rows.some(busy))timer=setTimeout(poll,700);
      else if(isOpen()||dialog.open)timer=setTimeout(poll,15000);
    }
    async function poll(after) {
      if(disposed)return;
      // Never let a completion wait delay a user action or a new save.
      if(loading){pollAgain=true;watchRequest?.abort();return;}
      clearTimeout(timer);
      loading=true;
      let watch;
      // A status request already in flight may predate a new operation.
      const observed=[...pending];
      try {
        if(after)watchRequest=new AbortController();
        const path=after?"/api/connections?after="+encodeURIComponent(after):"/api/connections";
        const value=await request(path,undefined,watchRequest?.signal);
        if(disposed||watchRequest?.signal.aborted)return;
        if(!Array.isArray(value.targets))throw Error(tr("无法读取设备接入状态。"));
        watch=value.watch;
        rows=value.targets.filter(row=>row.kind==="ssh");
        hasServers=rows.length>0;catalogError=value.error||"";revision=value.revision;
        if(!hasServers)hide();
        for(const [id,{operationId,action}] of observed) {
          const row=rows.find(target=>target.id===id);
          if(!row||row.operation_id!==operationId){
            pending.delete(id);catalogError=tr("设备状态已变化，请刷新后检查操作结果。");continue;
          }
          if(row.busy)continue;
          pending.delete(id);
          if(action!=="reconnect"&&completed(row,action)&&needsReconnect(row))reconnectPrompts.set(id,operationId);
        }
        if(plan?.submitted&&!plan.targets.some(row=>pending.has(row.id)))finished=true;
      } catch(error) {
        if(!watchRequest?.signal.aborted)catalogError=error.message;
      }
      finally {
        const cancelled=watchRequest?.signal.aborted;
        watchRequest=null;loading=false;
        if(!disposed&&!cancelled){
          offerReconnect();render();openAfterPoll();
          if(!catalogError)onDevicesChange?.(rows);
        }
        if(pollAgain){pollAgain=false;void poll();}else schedule(watch);
      }
    }
    function offerReconnect() {
      if(!reconnectPrompts.size||disposed||submitting||catalogError)return;
      const fromSettings=dialog.open&&plan?.fromSettings;
      if(document.querySelector("dialog[open]:not(#devices-confirm-dialog)"+(fromSettings?":not(#settings-dialog)":"")))return;
      if(dialog.open&&(!finished||plan.action==="reconnect"))return;
      for(const [id,operationId] of reconnectPrompts) {
        const row=rows.find(target=>target.id===id);
        if(!row||row.operation_id!==operationId||!needsReconnect(row)){reconnectPrompts.delete(id);continue;}
        if(row.busy||(dialog.open&&plan.targets[0].id!==id))continue;
        reconnectPrompts.delete(id);
        openConfirmation("reconnect",row,true,fromSettings);
        return;
      }
    }
    async function confirm(action,id,fromSettings=false) {
      if(action!=="reconnect"||fromSettings)await poll();
      if(disposed||document.querySelector(fromSettings?"dialog[open]:not(#settings-dialog)":"dialog[open]"))return;
      const target=rows.find(row=>row.id===id);
      if(fromSettings){
        if(!get("settings-dialog").open)return;
        if(catalogError)throw Error(catalogError);
        if(!target||action!=="reconnect"&&completed(target,action)&&!target.error)
          throw Error(tr("设备状态已变化，请刷新后检查操作结果。"));
      }
      if(!target||(catalogError&&action!=="reconnect")){show();return;}
      openConfirmation(action,target,false,fromSettings);
      if(action==="reconnect"&&!fromSettings)poll();
    }
    function openConfirmation(action,target,followup=false,fromSettings=false) {
      hide();finished=false;plan={action,targets:[{id:target.id,name:target.name}],revision,submitted:false,followup,fromSettings,error:""};
      confirmNodes.clear();get("devices-confirm-targets").replaceChildren();
      const reconnect=action==="reconnect",title=action==="activate"?"接入服务器":"断开服务器";
      text(get("devices-confirm-title"),tr(followup?"现在重新连接 Codex？":reconnect?"重新连接 Codex":title));
      const description=reconnect?"将重载所选服务器当前账号的 Codex 后台，使配置生效。该账号正在执行或排队的任务可能中断。":
        action==="activate"?"软件会先验证连接，再备份并更新此服务器的 Codex 配置。":"将恢复此服务器的原始出口并开启 Codex 原生压缩。中转服务保持运行。";
      text(get("devices-confirm-description"),tr(description));
      text(get("devices-confirm-hint"),tr(reconnect?"ChatGPT 将短暂断开该服务器并尝试自动恢复连接。中转服务保持运行。":"配置变更后，请重新连接该服务器的 Codex。"));
      renderConfirmation();
      if(dialog.open)cancelButton.focus();
      else dialog.showModal();
      schedule();
    }
    async function apply() {
      const current=plan;
      if(!current||submitting||current.targets.some(row=>pending.has(row.id)))return;
      const {action,revision}=current;
      const targets=current.targets.filter(target=>{const row=rows.find(row=>row.id===target.id);return !finished||!row||operationError(row,action)||!completed(row,action);});
      if(targets.some(target=>{const row=rows.find(row=>row.id===target.id);return !row||busy(row);}))return;
      submitting=true;current.error="";render();
      try {
        const value=await request("/api/connections",{targets:targets.map(row=>row.id),action,revision});
        if(!value.accepted||typeof value.accepted!=="object")throw Error(tr("未能确认操作已开始，请刷新状态后检查。"));
        current.submitted=true;finished=false;
        for(const [id,operationId] of Object.entries(value.accepted)) {
          pending.set(id,{operationId,action});
          const row=rows.find(target=>target.id===id);
          if(row) {
            Object.assign(row,{busy:true,action,error:"",operation_id:operationId});
            if(action==="reconnect")delete row.codex_reconnect;
          }
        }
      } catch(error) {current.error=error.message;}
      finally {
        submitting=false;offerReconnect();render();onDevicesChange?.(rows);
        if(pending.size)void poll();else schedule();
      }
    }
    if(!nativePopover){panel.hidden=true;panel.classList.add("connection-panel-fallback");}
    else panel.addEventListener("toggle",()=>{if(!isOpen()&&servers.getAttribute("aria-expanded")==="true")hide();});
    // Discover the first SSH target without covering the local switch.
    for(const event of ["pointerenter","focusin"])controls.addEventListener(event,()=>{
      if(!hasServers)poll();
    });
    servers.addEventListener("pointerenter",event=>{
      if(event.pointerType==="touch")return;
      clearTimeout(closeTimer);clearTimeout(openTimer);
      if(!mode){
        if(isClosing())show("hover");
        else openTimer=setTimeout(()=>show("hover"),160);
      }
    });
    servers.addEventListener("pointerleave",leave);
    panel.addEventListener("pointerenter",()=>clearTimeout(closeTimer));
    panel.addEventListener("pointerleave",leave);
    panel.addEventListener("focusin",()=>{clearTimeout(closeTimer);mode="pinned";});
    servers.addEventListener("click",event=>{
      event.preventDefault();
      if(mode==="pinned")hide();
      else show("pinned",event.detail===0);
    });
    controls.addEventListener("keydown",event=>{
      if(event.key==="ArrowDown"&&hasServers&&!event.target.closest(".restart-popover,.restart-dot")){event.preventDefault();show("pinned",true);}
    });
    for(const event of ["pointerdown","focusin"])document.addEventListener(event,ev=>{
      if((mode||openTimer)&&!inDropdown(ev.target))hide();
    });
    document.addEventListener("keydown",event=>{
      if(event.key!=="Escape")return;
      const hint=reconnectHints.native&&document.querySelector(".connection-reconnect-hint:popover-open");
      if(hint){
        event.preventDefault();event.stopPropagation();hint.hidePopover();return;
      }
      if(!mode&&!openTimer)return;
      const returnFocus=panel.contains(document.activeElement);
      hide();
      if(returnFocus)servers.focus();
      event.stopPropagation();
    });
    globalThis.addEventListener("resize",place);
    applyButton.addEventListener("click",apply);
    cancelButton.addEventListener("click",()=>dialog.close());
    document.addEventListener("close",event=>{
      if(event.target instanceof HTMLDialogElement)offerReconnect();
      if(event.target===dialog)schedule();
    },true);
    globalThis.addEventListener("pagehide",()=>{disposed=true;clearTimeout(timer);watchRequest?.abort();hide();});
    render();poll();
    return {render,hide,poll,confirm};
  }
};

// The relay persists the restart notice across desktop reloads and worker handovers.
globalThis.InspectorRestartNotice = {
  connectionProblems(s={},details=null) {
    const event=s?.connection_resume;
    if(["pending","checking","recovering"].includes(event?.state))return [];
    const rows=[],add=(scope,reason,detail="")=>rows.push({scope,reason,detail:String(detail).slice(0,1000)});
    const error=event?.error||s?.provider_sync_error;
    if(error)add("","接入配置同步失败",error);
    const providerReasons={session_provider_migration_failed:"会话提供商配置迁移失败",
      session_provider_ambiguous:"会话提供商配置存在冲突，未自动迁移。"};
    for(const row of s?.provider_warnings??event?.result?.warnings??details?.warnings??[])
      add(row.provider||row.file||"Provider",providerReasons[row.reason]||"上游配置不支持接入",row.detail||row.reason);
    if(!rows.length&&event?.state==="attention")add("","接入配置同步失败");
    return rows.slice(0,32);
  },
  create({status, request, busy=()=>false, openLogs=()=>{}}) {
    const $=id=>document.getElementById(id), labels={connection:"Codex 接入",context_tokens:"窗口大小",
      compact_tokens:"压缩阈值",capacity_retry:"容量重试",image_analysis_mode:"图片解析工具",
      entry_port:"中转入口",sharing:"共享额度来源",storage_dir:"数据目录"};
    const notice=$("restart-notice"),badge=$("restart-notice-open");
    const dialog=$("settings-dialog");
    let ledger={revision:0,items:[]},scope="",details=null,working=false,error="",backendError="",renderKey="";
    let imageRestartShown=false;
    function indicator(group) {
      const anchor=$(group+"-restart"),dot=$(group+"-restart-dot"),panel=$(group+"-restart-panel");
      const control=anchor.firstElementChild,title=$(group+"-restart-title"),body=title.nextElementSibling;
      const clear=panel.querySelector("button");
      const native="popover" in HTMLElement.prototype;
      const open=()=>native?panel.matches(":popover-open"):!panel.hidden;
      const sync=()=>dot.setAttribute("aria-expanded",String(open()));
      let timer;
      function place(){
        if(CSS.supports("top:anchor(bottom)"))return;
        const box=anchor.getBoundingClientRect();
        panel.style.setProperty("--restart-top",box.bottom+7+"px");
        panel.style.setProperty("--restart-left",(group==="settings"?box.right-panel.offsetWidth:box.left)+"px");
      }
      function hide(){
        clearTimeout(timer);
        if(native){if(open())panel.hidePopover();}
        else {panel.hidden=true;sync();}
      }
      function show(){
        clearTimeout(timer);
        if(dot.hidden||document.querySelector("dialog[open]"))return false;
        if(open())return true;
        globalThis.InspectorConnectionControls?.hide();
        if(native)panel.showPopover({source:dot});
        else {panel.hidden=false;place();sync();}
        return true;
      }
      if(native){
        panel.hidden=false;
        panel.addEventListener("toggle",()=>{sync();if(open())place();});
      }else{
        panel.removeAttribute("popover");
        dot.removeAttribute("popovertarget");
        dot.addEventListener("click",show);
        document.addEventListener("pointerdown",event=>{if(!anchor.contains(event.target))hide();});
        document.addEventListener("keydown",event=>{
          if(event.key==="Escape"&&open()){
            if(panel.contains(document.activeElement))dot.focus();
            hide();
          }
        });
      }
      globalThis.addEventListener("resize",()=>{if(open())place();});
      anchor.addEventListener("pointerenter",event=>{
        clearTimeout(timer);
        if(event.pointerType!=="touch"&&!dot.hidden&&!open())timer=setTimeout(show,180);
      });
      anchor.addEventListener("pointerleave",()=>{
        clearTimeout(timer);
        if(!anchor.querySelector(":focus-visible"))timer=setTimeout(hide,200);
      });
      anchor.addEventListener("focusout",event=>{if(!anchor.contains(event.relatedTarget))hide();});
      dot.addEventListener("focus",()=>{if(dot.matches(":focus-visible"))show();});
      control.addEventListener("click",hide);
      clear?.addEventListener("click",()=>acknowledge(group));
      function update(heading,description){
        const active=!!description;
        const label=active?heading:"";
        dot.hidden=!active;
        control.classList.toggle("has-restart",active);
        if(!active)hide();
        title.textContent=label;
        body.textContent=description;
        dot.setAttribute("aria-label",[label,description].filter(Boolean).join(" · "));
        if(clear){
          clear.hidden=!active;
          clear.disabled=working||busy();
          clear.setAttribute("aria-label",t("清除接入提醒"));
        }
        if(open())place();
        if(group==="settings")renderSettingsIndicator(control,label);
      }
      return {update,show};
    }
    const connectionIndicator=indicator("connection"),settingsIndicator=indicator("settings");
    function imageToolRestored() {
      // A hot-reloaded UI can still be connected to a backend with the old mode selector.
      const s=status();
      return s&&!s.image_analysis_mode&&!s.image_migration_error&&
        ledger.items.some(row=>row.group==="settings"&&row.key==="image_analysis_mode");
    }
    function offerImageRestart() {
      if(imageRestartShown||document.hidden||document.body.dataset.desktopStartup||!imageToolRestored())return;
      imageRestartShown=settingsIndicator.show();
    }
    document.addEventListener("visibilitychange",offerImageRestart);
    document.addEventListener("close",offerImageRestart,true);
    function adopt(value) {
      if(value&&Array.isArray(value.items)&&Number.isInteger(value.revision)&&value.revision>=ledger.revision) {
        ledger={revision:value.revision,items:value.items.filter(row=>row&&Object.hasOwn(labels,row.key)&&row.target==="chatgpt")};
        backendError=value.error||"";
        if(status())status().restart_notice=value;
      }
      render();
    }
    function ingest(s=status()) {
      if(!s)return;
      const key=JSON.stringify([s.data_dir,s.profile?.config_path]);
      if(key!==scope) {
        scope=key;ledger={revision:0,items:[]};details=null;error="";backendError="";renderKey="";
        imageRestartShown=false;
      }
      adopt(s.restart_notice);
    }
    function connection(result) {
      error="";
      details={warnings:result.warnings};
      adopt(result.restart_notice);
    }
    function sharing(result) {adopt(result.restart_notice);}
    function pendingLabel(row) {
      const label=row.field==="capacity_retry_max_retries"?"容量重试次数":labels[row.key];
      return t(label)+(row.scope?" · "+row.scope:"");
    }
    function render() {
      const s=status();
      const connectionItems=ledger.items.filter(row=>row.group==="connection");
      const items=ledger.items.filter(row=>row.group==="settings");
      if(s?.storage_paths_pending)items.push({key:"storage_dir",target:"optimizer",scope:""});
      const chatgpt=items.some(row=>row.target==="chatgpt"),optimizer=items.some(row=>row.target==="optimizer");
      const portPending=!!s?.entry_port?.pending,problems=InspectorRestartNotice.connectionProblems(s,details),warning=problems.length>0;
      const log=s?.active_log_dir||s?.log_dir||s?.data_dir||"";
      const failure=error||backendError,active=items.length>0||!!failure;
      const restored=imageToolRestored();
      const pendingFields=new Set(items.map(row=>row.field||row.key));
      const nextKey=JSON.stringify([
        ledger.revision,connectionItems,items,restored,[...pendingFields],details,s?.provider_warnings,s?.profile?.active,
        s?.connection_resume,portPending,problems,log,failure,working,!!busy(),uiI18n.language
      ]);
      if(nextKey===renderKey)return;renderKey=nextKey;
      const both=optimizer&&chatgpt;
      const requirement=t(
        portPending?"先重启本软件，再重启 ChatGPT":
        both?"重启本软件与 ChatGPT 后生效":
        optimizer?"重启本软件后生效":
        restored?"请完全退出并重新打开 ChatGPT":
        chatgpt?"部分配置将在重启 ChatGPT 后生效":"");
      const settingsLines=items.map(row=>{
        const target=both?" · "+(row.target==="optimizer"?t("本软件"):"ChatGPT"):"";
        const label=restored&&row.key==="image_analysis_mode"?t("图片解析已改用 Codex 原生工具"):pendingLabel(row);
        return "• "+label+target;
      });
      connectionIndicator.update(t("ChatGPT 待重启"),connectionItems.map(pendingLabel).join(uiI18n.language==="en"?", ":"、"));
      settingsIndicator.update(requirement,settingsLines.join("\n"));
      if(restored)offerImageRestart();
      else imageRestartShown=false;
      // Keep diagnostics accessible even when one or both restart dots are visible.
      badge.dataset.visible=String(warning||!!failure);badge.tabIndex=warning||failure?0:-1;
      badge.dataset.state=warning||failure?"error":"ready";
      const badgeLabel=warning?t("接入异常"):failure?t("状态异常"):"";
      $("restart-notice-label").textContent=badgeLabel;
      badge.dataset.hint=warning||failure?[...problems.map(row=>[row.scope,t(row.reason),row.detail].filter(Boolean).join(" · ")),
        failure?t(failure):"",log?t("日志目录：{path}").replace("{path}",()=>log):"",t("点击打开日志目录")].filter(Boolean).join("\n"):"";
      badge.setAttribute("aria-label",[badgeLabel,badge.dataset.hint,t("打开日志目录")].filter(Boolean).join(" · "));
      notice.hidden=!active;
      notice.classList.toggle("error",!!failure);
      $("restart-notice-title").textContent=[requirement,t(failure)].filter(Boolean).join(" · ");
      const button=$("restart-notice-chatgpt");
      button.hidden=!chatgpt;button.disabled=working||busy()||portPending;
      for(const wrapper of dialog.querySelectorAll("[data-settings-field]")) {
        wrapper.classList.toggle("restart-pending-field",pendingFields.has(wrapper.dataset.settingsField));
      }
      renderSettingsTabMarkers(dialog);
    }
    async function acknowledge(group) {
      if(working||busy()||group==="settings"&&status()?.entry_port?.pending)return;
      if(!ledger.items.some(row=>row.group===group))return;
      working=true;error="";render();
      try {
        adopt(await request("/api/restart-notice",{target:group,revision:ledger.revision}));
      } catch(failure) {error=failure.message||String(failure);}
      finally {working=false;render();}
    }
    badge.addEventListener("click",openLogs);
    $("restart-notice-chatgpt").addEventListener("click",()=>acknowledge("settings"));
    const settings = $("settings-open"), viewToggle = $("view-toggle");
    const badgeSizeObserver = new ResizeObserver(() => {
      const gap = parseFloat(getComputedStyle(badge.parentElement).columnGap) || 0;
      const available = settings.getBoundingClientRect().left - viewToggle.getBoundingClientRect().right - gap - 4;
      badge.style.setProperty("--restart-badge-max-width", `${Math.max(24, available)}px`);
    });
    for (const element of [badge.closest(".app-header"), viewToggle, settings, $("window-controls")]) {
      badgeSizeObserver.observe(element);
    }
    globalThis.addEventListener("pagehide", () => badgeSizeObserver.disconnect(), {once:true});
    return {ingest,adopt,connection,sharing,render,acknowledge,offerImageRestart};
  }
};

function renderSettingsIndicator(button,label=document.getElementById("settings-restart-title").textContent) {
  const description=label||(button.classList.contains("has-update")?t("发现新版本，可以升级。"):"");
  if(description)button.setAttribute("aria-description",description);
  else button.removeAttribute("aria-description");
}
function renderSettingsTabMarkers(dialog) {
  for(const tab of dialog.querySelectorAll(".settings-nav [data-panel]")) {
    const panel=document.getElementById(tab.dataset.panel);
    const dirty=!!panel.querySelector(".settings-dirty");
    const pending=!!panel.querySelector(".restart-pending-field");
    tab.toggleAttribute("data-settings-dirty",dirty);
    tab.toggleAttribute("data-restart-pending",pending);
    if(dirty||pending)tab.setAttribute("aria-description",t(dirty?"有未保存的修改":"有待重启生效的设置"));
    else tab.removeAttribute("aria-description");
  }
}
const $ = (id) => document.getElementById(id);
function motionEnabled() {
  const native=document.documentElement?.dataset?.clientAnimations;
  return native===undefined?!!globalThis.matchMedia?.("(prefers-reduced-motion: no-preference)").matches:native==="true";
}
function renderWindowState(value) {
  // WebView2 can retain the previous session's motion preference after reconnect.
  if(typeof value?.clientAnimations==="boolean"){
    document.documentElement.dataset.clientAnimations=String(value.clientAnimations);
  }else if(value?.clientAnimations===null){
    delete document.documentElement.dataset.clientAnimations;
  }
  const enabled=!!value?.enabled,maximized=!!value?.maximized;
  document.documentElement.classList.toggle("desktop-titlebar",enabled);
  document.documentElement.classList.toggle("native-drag",enabled&&value.nativeDrag===true);
  document.documentElement.classList.toggle("desktop-maximized",maximized);
  $("window-controls").hidden=!enabled;
  const button=$("window-maximize"),label=t(maximized?"还原":"最大化");
  button.setAttribute("aria-label",label);
}
async function initializeWindowControls() {
  const api=window.pywebview?.api;
  if(typeof api?.window_state!=="function")return;
  try {renderWindowState(await api.window_state());} catch(_) {}
}
window.addEventListener("pywebviewready",initializeWindowControls);
window.addEventListener("desktop-window-state",event=>renderWindowState(event.detail));
window.addEventListener("focus",initializeWindowControls);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)initializeWindowControls();});
globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.addEventListener?.("change",initializeWindowControls);
for(const [id,method] of [["window-minimize","minimize_window"],["window-maximize","toggle_maximize"],["window-close","close_window"]]) {
  $(id).addEventListener("click",async()=>{
    try {const value=await window.pywebview.api[method]();if(value)renderWindowState(value);} catch(_) {}
  });
}
document.querySelector(".app-header").addEventListener("dblclick",async event=>{
  if(!event.target.matches(".desktop-titlebar:not(.native-drag) :is(.app-header,.brand)"))return;
  try {renderWindowState(await window.pywebview.api.toggle_maximize());} catch(_) {}
});
initializeWindowControls();
history.replaceState(null, "", "/");
const state = { status: null, packets: [], sessions: [], selected: null, detail: null, tab: "headers", path: "", text: null, older: false, polling: false, detailVersion: "", detailRequest: 0, listSort: "", sessionVersion: "", sort: "created", direction: "desc", filters: {kind:"",status:"",thread:""}, canLoadMore: false, canLoadPrevious: false, listRequest: 0, listController: null, listRevision: null, filterRevision: null };
let breakdownComparison=null;
const expandedBreakdownRows=new Set();
const nf = new Intl.NumberFormat("zh-CN");
const kilobyteFormat=new Intl.NumberFormat("zh-CN",{minimumFractionDigits:1,maximumFractionDigits:1});
const storageUsageFormat = new Intl.NumberFormat("zh-CN", {minimumFractionDigits:2, maximumFractionDigits:2});
let workspaceView="records",tokenTrendView=null,restoreSharingView=false;
let requestBodyCache=null, requestBodySequence=0;
let treeQueryTimer=null,requestBodyView=null,requestBodyHighlight=null;
let requestBodyTextMode=true;
let contextSettings = null;
let sessionContext = null, sessionContextRevision = "", sessionContextLoading = false, sessionContextRetryAt = 0;
try {
  const cached=JSON.parse(sessionStorage.getItem("session-window-limits"));
  if(cached?.limits?.defaults&&typeof cached.revision==="string") {
    sessionContext=cached.limits;
    sessionContextRevision=cached.revision;
  }
} catch {} // Storage can be unavailable in a private webview.
const contextCustomValues = new Map();
const statusPollInterval = 2000;
let settingsEditing = false, settingsSaving = false, settingsOpening = null, settingsRevision = 0;
let linkSaving = "", linkRevision = 0;
let settingsBaseline = null, settingsLanguage = null;
let interfaceLanguageRevision = 0;
const directoryOpening = new Set();
// Offline benchmarks, three randomized passes per level. Columns: level,
// size reduction below / at least 1,500,000 B (%), single-compression median (ms).
// Conversation: 120 retained requests, 61 exact originals and 59 sanitized copies.
// Images: seven generated PNG/JPEG/WebP fixtures; includes base64 JSON overhead.
const zstdLevelEstimates = [
  [1,48.3494,46.0992,2.827],
  [2,50.6355,48.0554,3.482],
  [3,51.8433,49.2755,4.441],
  [4,52.0046,49.4677,5.665],
  [5,52.5504,50.0394,8.728],
  [6,52.8725,50.3377,10.219],
  [7,52.973,50.4553,12.185],
  [8,53.1289,50.5485,13.88],
  [9,53.1362,50.5589,16.801],
  [10,53.1779,50.6168,23.731],
  [11,53.1976,50.6434,28.797],
  [12,53.1976,50.6434,28.328],
  [13,53.281,50.7022,58.257],
  [14,53.2976,50.727,62.246],
  [15,53.3038,50.7386,63.367],
  [16,53.7208,51.1575,140.005],
  [17,53.6927,50.9378,154.583],
  [18,53.3808,50.4464,223.843],
  [19,53.4301,50.5424,310.901],
  [20,53.4301,50.5424,308.92],
  [21,53.4394,50.5626,321.027],
  [22,53.4337,50.5681,334.609]
];
let compressionTarget = null, compressionSaving = false, compressionRevision = 0;
const restartNotices = InspectorRestartNotice.create({status:()=>state.status,request:api,
  busy:()=>settingsSaving||linkSaving||compressionSaving||exitSaving||connectSaving||connectionResumeBusy(),
  openLogs:()=>openLogDirectory().catch(fail)});
globalThis.inspectorRestartNotices=restartNotices;
let connectionResumeSeen = "";
let exitRequest = null, exitSaving = false, exitFinished = false, exitRevision = 0;
let serviceRestartRequest = null, serviceRestartSaving = false, serviceRestartRevision = 0, serviceRestartAction = "";
let connectSource = null, connectSaving = false, connectChecking = false;
let firstRunWindow = null, firstRunChecking = false;
let desktopOpenRevision = null;
let tokenTimer=null, tokenController=null, tokenPendingRetries=0;
const listTokenCache = new Map(), listTokenRequests = new Map(), listTokenCells = new Map(), visibleTokenRows = new Set();
let tokenSortCache = null, tokenSortTimer = null;
const listTokenObserver = new IntersectionObserver(entries=>{
  for(const entry of entries) {
    const id=entry.target.dataset.packetId;
    if(entry.isIntersecting && entry.target.isConnected)visibleTokenRows.add(id);else visibleTokenRows.delete(id);
  }
  loadListTokens();
},{root:$("packet-list"),rootMargin:"100px"});
let sessionSummaries = [], sessionMetadataAt = 0, sessionMetadataLoading = false, sessionMetadataFailed = false;
let sessionMeterSizes=new Map();
let sessionLabelWaiting = false, sessionLabelRevision = null, sessionMetadataRefreshQueued = false;
const sessionConnectionObserver=new ResizeObserver(()=>renderSessionConnections());
function preserveSessionTitles(rows) {
  return mergeSessionTitles(rows,sessionSummaries);
}
function sessionGroups() {
  return sessionMetadataAt?groupSessionSummaries(sessionSummaries,state.sessions,state.status?.storage?.threads):[];
}
function sessionGroupMatchesQuery(group,query) {
  const memberSearch=group.members.map(member=>{
    const kindLabel=auxiliaryLabels[auxiliarySessionKind(member)];
    return [member.thread_id,member.title,kindLabel&&t(kindLabel),member.origin?.address].join(" ");
  });
  const id=group.thread_id===OTHER_SESSION_GROUP?"":group.thread_id;
  return [group.title,id,group.origin?.address,...memberSearch].join("\n").toLowerCase().includes(query);
}
function otherTaskSessions() {return sessionGroups().find(group=>group.thread_id===OTHER_SESSION_GROUP)?.members||[];}
function selectedSessionGroup(groups=sessionGroups()) {
  const value=state.filters.thread;
  if(!value)return;
  const id=value===OTHER_SESSION_GROUP?value:value==="unknown"?"":value.slice(7);
  return groups.find(group=>group.thread_id===id||group.members.some(row=>row.thread_id===id));
}
function sessionMembership(group) {
  return JSON.stringify(group?.members.map(row=>row.thread_id).sort());
}
function purposeFromMetadata(meta) {
  if(meta.image_isolation_worker===true)return "image_analysis";
  const kinds=[meta.request_purpose,meta.request_kind,meta.session_kind];
  return kinds.find(kind=>kind!=="subagent"&&Object.hasOwn(auxiliaryLabels,kind))??(kinds.includes("subagent")?"subagent":null);
}
function packetRevision(storage,includeGet=false) {
  // An older relay can still serve the desktop during an upgrade.
  return includeGet?storage?.revision:storage?.visible_revision??storage?.revision;
}
function listRevision(storage) {
  return packetRevision(storage,state.filters.kind==="other");
}
const dateFormat = new Intl.DateTimeFormat("zh-CN",{month:"2-digit",day:"2-digit"});
const minuteFormat = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",hourCycle:"h23"});
const clockFormat = new Intl.DateTimeFormat("zh-CN",{hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});
const timestampFormat = new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",second:"2-digit",hour12:false});
const names = uiI18n.labels({"message:user":"用户消息","message:assistant":"助手消息","message:developer":"开发者指令","message:system":"系统指令",reasoning:"推理（含密文）",function_call_output:"函数工具返回",custom_tool_call_output:"自定义工具返回",function_call:"函数工具调用",custom_tool_call:"自定义工具调用",additional_tools:"增量工具目录",tool_definition:"工具定义",compaction_trigger:"压缩触发项",compaction:"压缩状态",context_compaction:"压缩内容"});
const states = uiI18n.labels({captured:"待响应",streaming:"响应中",complete:"完成",client_disconnected:"客户端断开",relay_error:"转发失败",interrupted:"进程中断"});
function el(tag, cls, text) { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; }
function showLoading(container,label) {
  const name=t(label),current=container.firstElementChild;
  // Preserve the animation and its delay across refreshes of the same pending view.
  if(current?.classList.contains("loading-spinner")&&current.getAttribute("aria-label")===name)return;
  const spinner=el("progress","loading-spinner",name);
  spinner.setAttribute("aria-label",name);
  container.replaceChildren(spinner);
}
function setText(node,text) {if(node.textContent!==String(text))node.textContent=text;}
function reconcileContent(root,content) {
  if(!Array.isArray(content)&&content.nodeType!==Node.DOCUMENT_FRAGMENT_NODE)content=[content];
  const selection=window.getSelection(),range=selection?.rangeCount&&!selection.isCollapsed?selection.getRangeAt(0):null;
  const saved=range&&selection.containsNode(root,true)?{
    start:range.startContainer,startOffset:range.startOffset,end:range.endContainer,endOffset:range.endOffset,
    anchor:selection.anchorNode,anchorOffset:selection.anchorOffset,focus:selection.focusNode,focusOffset:selection.focusOffset,
    text:selection.toString()
  }:null;
  reconcileNodes(root,content);
  // Moving an existing row can reset browser ranges. Restore the same endpoints
  // only while those nodes remain attached and still select exactly the same text.
  if(!saved||!saved.start.isConnected||!saved.end.isConnected)return;
  try {
    const after=document.createRange();after.setStart(saved.start,saved.startOffset);after.setEnd(saved.end,saved.endOffset);
    if(after.toString()!==saved.text)return;
    if(selection.anchorNode!==saved.anchor||selection.anchorOffset!==saved.anchorOffset||selection.focusNode!==saved.focus||selection.focusOffset!==saved.focusOffset)
      selection.setBaseAndExtent(saved.anchor,saved.anchorOffset,saved.focus,saved.focusOffset);
  } catch(_) {}
}
function bindSelectableRow(row,activate) {
  row.onpointerdown=event=>{event.currentTarget.selectionStartPoint={x:event.clientX,y:event.clientY};};
  row.onclick=event=>{
    const current=event.currentTarget,start=current.selectionStartPoint;
    current.selectionStartPoint=null;
    const dragged=start&&Math.hypot(event.clientX-start.x,event.clientY-start.y)>3;
    if(event.detail>0&&(dragged||event.detail>1)&&hasTextSelectionWithin(current))return;
    Promise.resolve().then(()=>activate(current)).catch(fail);
  };
}
function bytes(n) { return n === undefined || n === null ? "—" : nf.format(n) + " B"; }
function uploadBytes(p) { return Number.isFinite(p.outbound_wire_bytes) && p.outbound_wire_bytes >= 0 ? p.outbound_wire_bytes : null; }
function compressedBytes(p) { return [p.overflow_original_wire_bytes,p.usage_override_request_bytes,p.outbound_wire_bytes].find(value=>Number.isSafeInteger(value)&&value>=0)??null; }
async function sessionPacketPage(query,signal) {
  const selectedKind=query.get("kind");
  if(["generation","image_analysis","other"].includes(selectedKind)) {
    // The storage index groups auxiliary POSTs with generation. Filter by the displayed type.
    const scan=new URLSearchParams(query),matches=[],limit=Number(query.get("limit")||100);
    scan.set("limit","300");
    if(selectedKind==="other"){scan.delete("kind");scan.set("include_get","1");}
    else scan.set("kind","generation");
    for(;;) {
      signal?.throwIfAborted();
      const page=await rawSessionPacketPage(scan,signal);
      signal?.throwIfAborted();
      matches.push(...page.filter(packet=>requestFilterKind(packet)===selectedKind));
      if(matches.length>=limit||page.length<300)return matches.slice(0,limit);
      scan.set("after",page.at(-1).id);
    }
  }
  return rawSessionPacketPage(query,signal);
}
async function rawSessionPacketPage(query,signal) {
  if(!query.has("thread_group"))return api("/api/packets?"+query,undefined,signal);
  const ids=query.getAll("thread"), records=[];
  const base=new URLSearchParams(query);base.delete("thread_group");base.delete("thread");
  let cursor=0;
  async function read() {
    while(cursor<ids.length) {
      signal.throwIfAborted();
      const scan=new URLSearchParams(base),id=ids[cursor++];
      if(id)scan.set("thread",id);else scan.set("thread_unknown","1");
      records.push(...await api("/api/packets?"+scan,undefined,signal));
    }
  }
  await Promise.all(Array.from({length:Math.min(3,ids.length)},read));signal.throwIfAborted();
  const sort=query.get("sort"),direction=query.get("direction")==="asc"?1:-1;
  const value=packet=>sort==="decoded_bytes"?(originalBytes(packet)??-1):sort==="upload_bytes"?(uploadBytes(packet)??-1):sort==="compressed_bytes"?(compressedBytes(packet)??-1):packet.created;
  records.sort((a,b)=>(value(a)-value(b)||a.created-b.created||a.id.localeCompare(b.id))*direction);
  return records.slice(0,Number(query.get("limit")||100));
}
// Read towards either edge from a packet ID. Client-side sorts keep equal
// values in date order, so they must traverse the existing order backwards.
function cachedPacketPage(sorted,query,previous) {
  const index=query.has("after")?sorted.findIndex(packet=>packet.id===query.get("after")):-1;
  const limit=Number(query.get("limit"));
  if(previous)return index<0?[]:sorted.slice(Math.max(0,index-limit),index).reverse();
  return sorted.slice(index+1,index+1+limit);
}
function orderedPacketPage(query,signal,previous) {
  if(!previous)return sessionPacketPage(query,signal);
  const reverse=new URLSearchParams(query);
  reverse.set("direction",query.get("direction")==="asc"?"desc":"asc");
  return sessionPacketPage(reverse,signal);
}
function originalBytes(p) { return Number.isFinite(p.decoded_bytes) && p.decoded_bytes >= 0 ? p.decoded_bytes : null; }
function compact(n) { if (n === undefined || n === null) return "—"; return n >= 1000000 ? (n/1000000).toFixed(2)+" MB" : n >= 1000 ? (n/1000).toFixed(1)+" KB" : n+" B"; }
let recordScope = null, recordScopePending = false;
function renderRecordScope() {
  const empty = state.status?.storage?.count === 0;
  const scope = empty ? null : state.status?.storage?.record_scope ?? recordScope;
  const protectedCount = empty ? 0 : scope?.protected_requests;
  const samples = scope?.compaction_samples, average = scope?.average_compact_input_tokens;
  setText($("trend-protection-count"), Number.isSafeInteger(protectedCount) && protectedCount >= 0 ? nf.format(protectedCount) : "—");
  setText($("trend-average-context"), Number.isSafeInteger(samples) && samples > 0 && Number.isFinite(average) && average >= 0
    ? nf.format(Math.round(average)) : "—");
  const count = empty ? 0 : scope?.recorded_sessions;
  setText($("recorded-session-count"), count === undefined ? "—" : t("{count} 个会话").replace("{count}", nf.format(count)));
  const range = $("recorded-time-range");
  const first = scope?.first_recorded_at, last = scope?.last_recorded_at;
  const title = t("记录时间范围");
  if (!Number.isFinite(first) || !Number.isFinite(last) || first < 0 || last < first || last > 8.64e12) {
    setText(range, "—");
    delete range.dataset.hint;
    return;
  }
  const start = new Date(first * 1000), end = new Date(last * 1000);
  const startLabel = dateFormat.format(start) + " " + minuteFormat.format(start);
  const endLabel = dateFormat.format(end) + " " + minuteFormat.format(end);
  setText(range, startLabel === endLabel ? startLabel : startLabel + " – " + endLabel);
  const hint = title + " · " + timestampFormat.format(start) + (first === last ? "" : " – " + timestampFormat.format(end));
  if(range.dataset.hint!==hint)range.dataset.hint=hint;
}
async function refreshRecordScope(storage) {
  // A previous relay can still serve the desktop while an upgrade drains.
  if(storage?.record_scope)return;
  const revision = storage?.revision;
  if (!storage?.count || recordScopePending || (Number.isSafeInteger(revision) && recordScope?.revision === revision)) return;
  recordScopePending = true;
  try {
    const summary = await api("/api/tray-status", undefined, AbortSignal.timeout(2500));
    const {recorded_sessions} = summary;
    if (!Number.isSafeInteger(recorded_sessions) || recorded_sessions < 0) return;
    recordScope = {...summary, revision};
    renderRecordScope();
  } catch {
    // Keep the last known scope during brief relay outages.
  } finally {
    recordScopePending = false;
    const latest=state.status?.storage;
    if(!document.hidden&&latest?.revision!==revision)void refreshRecordScope(latest);
  }
}
function renderStorageInfo() {
  const {stored} = state.status?.storage ?? {};
  setText($("storage-limit-usage"), Number.isFinite(stored) && stored >= 0
    ? storageUsageFormat.format(stored / 1_000_000) : "—");
  renderRecordScope();
}
function renderRecordLimit(input) {
  const value = input.valueAsNumber;
  const formatted = input.parentElement.querySelector(".record-limit-formatted");
  setText(formatted, input.validity.valid && value >= 1000 ? nf.format(value) : "");
}
function signed(n) { return (n > 0 ? "+" : "") + bytes(n); }
function kind(n) { return names[n] || n; }
function hasModelTokenUsage(p) {
  return p.method==="POST" && !p.is_compaction && p.request_kind!=="tool_search" &&
    (!p.path || /\/responses\/*(?:\?.*)?$/.test(p.path));
}
function isToolSearch(p) { return p?.request_kind==="tool_search" || /\/alpha\/search\/*(?:\?.*)?$/.test(p?.path||""); }
function requestKind(p) {
  if(p.request_kind==="image_generation" || /\/images\/generations\/*(?:\?.*)?$/.test(p.path||""))return t("图片生成");
  if(p.request_kind==="image_edit" || /\/images\/edits\/*(?:\?.*)?$/.test(p.path||""))return t("图片编辑");
  if(isToolSearch(p))return t("工具搜索");
  if(p.is_compaction)return t("上下文压缩");
  const purpose=purposeFromMetadata(p)||auxiliarySessionKind(sessionSummaries.find(row=>row.thread_id===p.thread_id));
  return purpose&&purpose!=="subagent"?t(auxiliaryLabels[purpose]):p.method==="POST"?t("对话生成"):String(p.method||t("未知")).slice(0,10);
}
const requestKinds = uiI18n.labels({generation:"对话生成",compaction:"上下文压缩",image_analysis:"图片解析",image_generation:"图片生成",image_edit:"图片编辑",other:"其他请求"});
function requestFilterKind(packet) {
  const label=requestKind(packet);
  return Object.keys(requestKinds).find(value=>value!=="other"&&requestKinds[value]===label)||"other";
}
function statusLabel(value) { return value.startsWith("http:") ? "HTTP "+value.slice(5) : states[value.slice(6)] || t("未知状态"); }
function setFilterOptions(key, options) {
  const select=$("filter-"+key), current=state.filters[key];
  if(!select)return;
  if(current && !options.some(o=>o.value===current)) options.push({value:current,label:select.selectedOptions[0]?.textContent||current});
  const all=key==="kind"?t("全部类型"):t("全部");
  const signature=JSON.stringify([current,all,options]);
  if(select.dataset.optionsVersion===signature)return;
  if(select.contains(document.activeElement)){
    select.addEventListener("blur",renderFilterOptions,{once:true});
    return;
  }
  select.dataset.optionsVersion=signature;
  const entries=[{value:"",label:all},...options];
  select.replaceChildren(...entries.map(entry=>{const option=el("option","",entry.label);option.value=entry.value;return option;}));
  select.value=current;
  select.classList.toggle("filtered",!!current);
  const chosen=options.find(o=>o.value===current);
  select.dataset.hint=chosen?chosen.title||chosen.label:"";
}
async function refreshFilters() {
  const storage=state.status?.storage,revision=packetRevision(storage);
  const {kinds,statuses,threads}=storage?.filter_options??await api("/api/packet-filters");
  if(revision!==packetRevision(state.status?.storage))return;
  const same=(a,b)=>a?.length===b.length&&b.every((value,i)=>value===a[i]);
  if(!same(state.filterOptions?.kinds,kinds)||!same(state.filterOptions?.statuses,statuses)){
    state.filterOptions={kinds,statuses};
    renderFilterOptions();
  }
  state.filterRevision=revision;
  if(!same(state.sessions,threads)){
    state.sessions=threads;
    if(!storage?.filter_options)renderSessions();
  }
}
function renderFilterOptions() {
  const options=state.filterOptions;
  if(!options)return;
  setFilterOptions("kind",["generation","compaction","image_analysis",...["image_generation","image_edit"].filter(value=>options.kinds.includes(value)),"other"].map(value=>({value,label:requestKinds[value]})));
  setFilterOptions("status",options.statuses.map(value=>({value,label:statusLabel(value)})));
}
async function watchSessionLabels(revision) {
  if(!Number.isSafeInteger(revision)||document.hidden)return;
  sessionLabelRevision=revision;
  if(sessionLabelWaiting)return;
  sessionLabelWaiting=true;
  let changed=false;
  try {
    while(sessionLabelRevision!==null&&!document.hidden) {
      const after=sessionLabelRevision;sessionLabelRevision=null;
      const update=await api("/api/session-labels/wait?after="+after,undefined,AbortSignal.timeout(20000));
      changed=update.changed===true;
      if(changed)break;
      if(update.pending===true)sessionLabelRevision??=after;
    }
  } catch(_) {} finally {
    sessionLabelWaiting=false;sessionLabelRevision=null;
  }
  if(changed)await refreshSessionSummaries(true);
}
async function refreshSessionSummaries(fromLabels=false) {
  if(!state.status)return;
  const revision=packetRevision(state.status.storage);
  const changed=revision!==state.sessionRevision;
  // Names and native token lookups can change without a packet write.
  if(!fromLabels&&!changed&&!sessionMetadataFailed&&Date.now()-sessionMetadataAt<5000)return;
  if(sessionMetadataLoading) {
    if(fromLabels||changed)sessionMetadataRefreshQueued=true;
    return;
  }
  state.sessionRevision=revision;
  const previousMembers=sessionMembership(selectedSessionGroup());
  sessionMetadataLoading=true;
  const previousContext=sessionContext,previousSummaries=sessionSummaries;
  let detail,previousSession;
  const revisionQuery=sessionContextRevision?"&context_revision="+encodeURIComponent(sessionContextRevision):"";
  try {
    const result=await api("/api/session-summaries?view=sidebar"+revisionQuery,undefined,AbortSignal.timeout(5000));
    if(result.state!=="available"||!Array.isArray(result.sessions))throw Error("session summaries unavailable");
    detail=state.detail;
    if(detail)previousSession=requestSessionInfo(detail);
    sessionSummaries=preserveSessionTitles(result.sessions);
    if(sessionContext===previousContext) {
      if(result.context)cacheSessionContext(result.context,result.context_revision);
      else if(!("context_revision" in result)&&!sessionContext)void loadSessionContext();
    }
    sessionMetadataFailed=false;
    watchSessionLabels(result.label_revision).catch(fail);
  } catch {
    // Retain the last good snapshot across a relay handover. Retry on the next status check.
    sessionMetadataFailed=true;
  } finally {
    sessionMetadataAt=Date.now();sessionMetadataLoading=false;
    const queued=sessionMetadataRefreshQueued;
    if(queued) {
      sessionMetadataRefreshQueued=false;
      queueMicrotask(()=>refreshSessionSummaries(true).catch(fail));
    }
    const groups=sessionGroups();
    const requested=state.traySession&&groups.find(group=>group.thread_id===state.traySession);
    if(state.traySession&&!requested&&!queued&&!sessionMetadataFailed) {
      state.traySession=null;
      message(t("记录或字段不存在"),true);
    }
    const group=requested||selectedSessionGroup(groups)||groups.find(group=>group.members.some(row=>row.thread_id===state.detail?.thread_id))||
      orderSidebarSessions(groups)[0];
    const selection=group?(group.thread_id===OTHER_SESSION_GROUP?OTHER_SESSION_GROUP:"thread:"+group.thread_id):"";
    if(requested)await openTraySession(requested);
    else if(selection!==state.filters.thread)await selectSession(selection);
    else {
      renderSessions();
      if(state.filters.thread&&previousMembers!==sessionMembership(selectedSessionGroup()))state.listRevision=null;
    }
    // A title, activity or token update only affects the list count. The one
    // packet label derived from session metadata is its auxiliary kind.
    const kinds=rows=>new Map(rows.map(row=>[row.thread_id,auxiliarySessionKind(row)]).filter(([,kind])=>kind));
    const before=kinds(previousSummaries),after=kinds(sessionSummaries);
    renderList({countsOnly:before.size===after.size&&[...before].every(([id,kind])=>after.get(id)===kind)});
    if(detail&&detail===state.detail) {
      const current=requestSessionInfo(detail);
      if(current.kind!==previousSession.kind||current.name!==previousSession.name)renderHeaders(detail);
    }
  }
}
function hasTextSelectionWithin(node) {
  const selection=window.getSelection();
  return !!selection&&!selection.isCollapsed&&selection.containsNode(node,true);
}
function sessionConnections(groups,selected) {
  const rows=new Map(groups.filter(group=>group.thread_id!==OTHER_SESSION_GROUP).map(group=>[group.thread_id,group]));
  const focus=[...rows.values()].find(group=>selected==="thread:"+group.thread_id||group.members.some(row=>selected==="thread:"+row.thread_id));
  if(!focus)return [];
  // A normal fork also carries a parent ID; only confirmed subagents form sidebar links.
  const parents=new Map([...rows.values()].filter(group=>auxiliarySessionKind(group)==="subagent"&&group.parent_thread_id!==group.thread_id&&rows.has(group.parent_thread_id)).map(group=>[group.thread_id,group.parent_thread_id]));
  const valid=id=>{
    const visited=new Set();
    while(parents.has(id)) {if(visited.has(id))return false;visited.add(id);id=parents.get(id);}
    return true;
  };
  return [...parents].filter(([child,parent])=>(child===focus.thread_id||parent===focus.thread_id)&&valid(child)).map(([child,parent])=>({parent,child}));
}
function renderSessionConnections(links) {
  const list=$("session-list"),items=list.querySelector(".session-items");
  if(!items)return;
  items.querySelector(".session-connections")?.remove();
  for(const item of items.querySelectorAll(".session-linked"))item.classList.remove("session-linked");
  if($("records-view").dataset.view==="trends")return;
  links??=sessionConnections(sessionGroups(),state.filters.thread);
  if(!links.length)return;
  const nodes=new Map(Array.from(items.querySelectorAll(".session-item"),item=>[item.dataset.session,item]));
  const connections=links.filter(link=>nodes.has("thread:"+link.parent)&&nodes.has("thread:"+link.child));
  if(!connections.length)return;
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("class","session-connections");svg.setAttribute("aria-hidden","true");
  svg.setAttribute("width","14");svg.setAttribute("height","100%");
  const add=(tag,attributes)=>{
    const node=document.createElementNS(svg.namespaceURI,tag);
    for(const [name,value] of Object.entries(attributes))node.setAttribute(name,String(value));
    svg.append(node);return node;
  };
  const parents=[...new Set(connections.map(link=>link.parent))];
  // The incoming parent uses the outer rail; this session's children use the inner rail.
  parents.sort((a,b)=>Number("thread:"+a===state.filters.thread)-Number("thread:"+b===state.filters.thread));
  const paths=connections.map(({parent,child})=>({
    parent,child,rail:2+parents.indexOf(parent)*4,path:add("path",{class:"session-connection-path"})
  }));
  const points=new Map();
  for(const id of new Set(connections.flatMap(link=>[link.parent,link.child]))) {
    const item=nodes.get("thread:"+id),heading=item.querySelector(".session-heading,.session-id");
    item.classList.add("session-linked");
    const selected="thread:"+id===state.filters.thread,attributes={class:"session-connection-node"+(selected?" selected":"")};
    const dot=parents.includes(id)?add("rect",{...attributes,x:7,y:-2,width:4,height:4,rx:.7}):add("circle",{...attributes,cx:9,r:2});
    points.set(id,{heading,row:item.parentElement,dot});
  }
  items.append(svg);
  // Transforms move headings without firing ResizeObserver. Track only the linked rows.
  function positionLinks() {
    if(!svg.isConnected)return;
    const top=items.getBoundingClientRect().top;
    let moving=false;
    for(const point of points.values()) {
      const rect=point.heading.getBoundingClientRect();
      point.y=Math.round((rect.top-top+Math.min(rect.height,20)/2)*2)/2;
      moving ||= point.row.getAnimations?.().some(animation=>animation.id==="session-row"&&animation.playState==="running");
    }
    for(const {parent,child,rail,path} of paths)
      path.setAttribute("d",`M 9 ${points.get(parent).y} H ${rail} V ${points.get(child).y} H 9`);
    for(const {dot,y} of points.values())dot.setAttribute("transform",`translate(0 ${y})`);
    if(moving)requestAnimationFrame(positionLinks);
  }
  positionLinks();
}
function showCopyFeedback(status,result) {
  status.dataset.copyFeedback=result;
  status.textContent=t(result==="success"?"已复制":"复制失败");
}
function clearCopyFeedback(status) {
  clearTimeout(status.copyFeedbackTimer);
  delete status.dataset.copyFeedback;
  status.textContent="";
}
async function copyWithFeedback(text,status) {
  const request=Symbol();
  status.copyRequest=request;
  let result="success";
  try {await navigator.clipboard.writeText(text);}
  catch(_) {result="error";}
  if(!status.isConnected||status.copyRequest!==request)return;
  clearCopyFeedback(status);
  showCopyFeedback(status,result);
  status.copyFeedbackTimer=setTimeout(()=>clearCopyFeedback(status),result==="success"?900:1600);
}
function sessionCopy(field,text,previousFeedback) {
  const button=el("button","session-copy"),label=t(field==="id"?"复制会话 ID":"复制会话名称");
  button.type="button";button.setAttribute("aria-label",label);
  button.dataset.sessionCopy=field;
  const icon=document.createElementNS("http://www.w3.org/2000/svg","svg"),path=document.createElementNS(icon.namespaceURI,"path");
  const check=document.createElementNS(icon.namespaceURI,"path");
  icon.setAttribute("viewBox","0 0 24 24");icon.setAttribute("aria-hidden","true");
  path.setAttribute("d","M9 9h11v11H9zM15 6V4H4v11h2");
  check.setAttribute("d","M5 12l4 4L19 6");
  check.classList.add("session-copy-check");
  icon.append(path,check);button.append(icon);
  const feedback=el("span","session-copy-feedback");
  feedback.setAttribute("role","status");
  if(previousFeedback)showCopyFeedback(feedback,previousFeedback);
  button.onclick=event=>copyWithFeedback(text,event.currentTarget.nextElementSibling);
  return [button,feedback];
}
function bindSessionTitleTooltip(list,popup) {
  const titleSelector=".session-title[data-full-title]",popover=typeof popup.showPopover==="function";
  if(!popover)popup.removeAttribute("popover");
  let title=null,timer=null,pending=null;
  function hide() {
    clearTimeout(timer);title=null;pending?.abort();pending=null;
    if(popover&&popup.matches(":popover-open"))popup.hidePopover();
    popup.hidden=true;
  }
  function show(label) {
    clearTimeout(timer);
    if(label===title&&!popup.hidden&&(!popover||popup.matches(":popover-open")))return;
    hide();
    title=label;
    timer=setTimeout(async()=>{
      const {fullTitle,titlePacket}=label.dataset,row=label.closest(".session-row");
      if(!fullTitle||!row||!label.getClientRects().length||(!titlePacket&&label.scrollWidth<=label.clientWidth)){hide();return;}
      let text=fullTitle;
      if(titlePacket) {
        const controller=new AbortController();
        pending=controller;
        try {
          const {preview}=await api("/api/packets/"+titlePacket+"?view=title",undefined,controller.signal);
          if(typeof preview==="string"&&preview.startsWith(fullTitle.slice(0,-1))&&preview.length>=fullTitle.length)text=preview;
        } catch { /* Pruned details still have the original short title. */ }
        if(controller.signal.aborted)return;
        pending=null;
        if(!label.getClientRects().length){hide();return;}
      }
      popup.textContent=text;
      popup.hidden=false;
      if(popover)popup.showPopover();
      const margin=8;
      const left=Math.max(margin,Math.min(row.getBoundingClientRect().right+6,innerWidth-popup.offsetWidth-margin));
      const top=Math.max(margin,Math.min(label.getBoundingClientRect().top-2,innerHeight-popup.offsetHeight-margin));
      popup.style.inset=`${top}px auto auto ${left}px`;
    },300);
  }
  function leave() {
    if(popup.hidden){hide();return;}
    clearTimeout(timer);
    timer=setTimeout(hide,180);
  }
  list.addEventListener("pointerover",event=>{
    const label=event.target.closest(titleSelector);
    if(label&&event.pointerType!=="touch")show(label);
  });
  list.addEventListener("pointerout",event=>{
    if(event.target===title&&!popup.contains(event.relatedTarget))leave();
  });
  popup.addEventListener("pointerenter",()=>clearTimeout(timer));
  popup.addEventListener("pointerleave",leave);
  list.addEventListener("focusin",event=>{
    const label=event.target.matches(".session-item:focus-visible")&&event.target.querySelector(titleSelector);
    if(label)show(label);
  });
  list.addEventListener("focusout",event=>{if(title&&event.target.contains(title))hide();});
  list.addEventListener("scroll",hide,{passive:true});
  window.addEventListener("resize",hide);
  document.addEventListener("keydown",event=>{if(event.key==="Escape"&&title)hide();});
  return hide;
}
const hideSessionTitleTooltip=bindSessionTitleTooltip($("session-list"),$("session-title-tooltip"));
const listMoveTiming={duration:260,easing:"cubic-bezier(.22,.72,.26,1)"};
function prepareSessionMotion(list,items,next) {
  // Metadata and selection refreshes must not restart an in-flight move.
  if(items.length===next.length&&items.every((item,i)=>item.dataset.session===next[i].dataset.session&&
    item.parentElement.className===next[i].className))return;
  hideSessionTitleTooltip();
  list.parentElement.querySelector(".session-exits")?.remove();
  if(!list.animate||!list.getAnimations)return;
  const active=list.getAnimations({subtree:true}).filter(animation=>animation.id==="session-row");
  if(document.hidden||list.closest("[inert]")||!motionEnabled()) {
    for(const animation of active)animation.cancel();
    return;
  }

  // Measure the current visual positions before cancelling interrupted animations.
  // Scroll anchoring below uses the untransformed layout, even during a second reorder.
  const bounds=list.getBoundingClientRect(),before=new Map();
  for(const item of items) {
    const row=item.parentElement,rect=row.getBoundingClientRect();
    const visible=rect.bottom>bounds.top&&rect.top<bounds.bottom;
    const opacity=visible&&active.length?Number(getComputedStyle(row).opacity):1;
    before.set(row,{rect,visible,opacity});
  }
  for(const animation of active)animation.cancel();

  return updatedItems=>{
    const viewport=list.getBoundingClientRect();
    const after=updatedItems.map(item=>({row:item.parentElement,rect:item.parentElement.getBoundingClientRect()}));
    // Retire detached rows outside the scroller. They cannot take focus, match a
    // session lookup or change scrollHeight while the remaining rows close the gap.
    let exits;
    for(const [row,{rect,visible,opacity}] of before) {
      if(!visible||row.isConnected)continue;
      if(!exits) {
        exits=el("div","session-exits");exits.inert=true;exits.setAttribute("aria-hidden","true");
        Object.assign(exits.style,{left:list.offsetLeft+"px",top:list.offsetTop+"px",width:list.clientWidth+"px",height:list.clientHeight+"px"});
      }
      Object.assign(row.style,{left:rect.left-bounds.left+"px",top:rect.top-bounds.top+"px",width:rect.width+"px",opacity});
      exits.append(row);
    }
    if(exits) {
      list.after(exits);
      const exit=exits.animate([{opacity:1,transform:"none"},{opacity:0,transform:"translateX(-9px)"}],
        {duration:135,easing:"ease-in",fill:"forwards"});
      exit.onfinish=exit.oncancel=()=>exits.remove();
      list.querySelector(".session-empty")?.animate([{opacity:0},{opacity:1}],{duration:140,delay:100,fill:"backwards"});
    }
    for(const {row,rect} of after) {
      const old=before.get(row);
      if(!old?.visible&&(rect.bottom<=viewport.top||rect.top>=viewport.bottom))continue;
      const delta=old?old.rect.top-rect.top:0;
      if(!old||(!old.visible&&Math.abs(delta)>rect.height*2)) {
        // A distant session coming into view should not fly across the entire list.
        const shift=old?Math.sign(delta)*16:-9;
        row.animate([{opacity:0,transform:`translateY(${shift}px)`},{opacity:1,transform:"none"}],
          {id:"session-row",duration:210,delay:exits?90:before.size?45:0,fill:"backwards",easing:"ease-out"});
      } else if(Math.abs(delta)>=.5||old.opacity<1) {
        const zIndex=delta>0?1:0;
        row.animate([{transform:`translateY(${delta}px)`,opacity:old.opacity,zIndex},{transform:"none",opacity:1,zIndex}],
          {...listMoveTiming,id:"session-row",delay:exits?65:0,fill:"backwards"});
      }
    }
  };
}
function cacheSessionContext(data,revision="") {
  sessionContext=sessionLimits(data);
  sessionContextRevision=revision;
  try {sessionStorage.setItem("session-window-limits",JSON.stringify({limits:sessionContext,revision}));} catch {}
}
function setSessionContext(data) {
  cacheSessionContext(data);
  renderSessions();
}
// A running relay from before the sidebar snapshot API needs a single settings read.
async function loadSessionContext() {
  if(sessionContext||sessionContextLoading||Date.now()<sessionContextRetryAt)return;
  sessionContextLoading=true;
  let data;
  try {
    data=await api("/api/context-settings",undefined,AbortSignal.timeout(5000));
  } catch {
    return; // Keep known limits while the relay is unavailable.
  } finally {
    sessionContextLoading=false;
    sessionContextRetryAt=Date.now()+5000;
  }
  // Settings opened or saved while the read was in flight take precedence.
  if(sessionContext)return;
  if(!data?.context_tokens&&!data?.default_context_tokens&&!data?.model_defaults?.length)return;
  setSessionContext(data);
}
bindSessionMotion($("session-list"));
function sessionMeterHint(node) {
  if(!node.classList.contains("session-meters"))return;
  let travel;
  const element=el("div","session-meter-layout"),table=el("table","session-meter-hint");
  const guides=document.createElementNS("http://www.w3.org/2000/svg","svg");
  guides.setAttribute("aria-hidden","true");
  element.append(guides,table);
  const meters=Array.from(node.children,bar=>{
    const {label,current,maximum,unit}=bar.dataset;
    const row=table.insertRow();
    function addValue(value) {
      const cell=row.insertCell(),suffix=sessionMeterSuffix(value,unit);
      cell.textContent=value;
      if(suffix)cell.append(el("span","",suffix));
    }
    const heading=el("th"),caption=el("span","",label);
    heading.scope="row";
    heading.append(caption);
    row.append(heading);
    addValue(current);
    row.insertCell().textContent="/";
    addValue(maximum);
    const rect=bar.getBoundingClientRect();
    const anchorX=rect.left+(bar.classList.contains("session-size")?5:rect.width/2);
    return {row,caption,bar,rect,anchorX};
  });
  const left=meters[0].anchorX-12;
  // The shorter, right-aligned request label leaves extra room for its bend.
  const labelInset=meters.length>1?8:14;
  element.style.paddingLeft=(meters.at(-1).anchorX-left+labelInset)+"px";
  function placed(above) {
    // Keep the longer, leftmost guide on the outside when the popup flips.
    if(!above&&meters.length>1)table.tBodies[0].prepend(meters[1].row);
    const origin=guides.getBoundingClientRect(),bounds=table.getBoundingClientRect();
    const routes=meters.map(({caption,bar,rect,anchorX})=>{
      const target=caption.getBoundingClientRect(),endX=target.left-origin.left-6;
      const y=(above?rect.top-1.5:rect.bottom+1.5)-origin.top;
      const x=anchorX-origin.left,endY=target.top+target.height/2-origin.top;
      const bend=Math.min(6,endX-x),turnX=x+bend;
      const path=document.createElementNS(guides.namespaceURI,"path");
      path.setAttribute("d",`M ${x} ${y} V ${endY+(above?bend:-bend)} Q ${x} ${endY} ${turnX} ${endY} H ${endX}`);
      path.setAttribute("stroke",getComputedStyle(bar).getPropertyValue("--meter-color"));
      guides.append(path);
      const length=path.getTotalLength();
      path.style.setProperty("--guide-length",length+"px");
      return {path,length,turnX,endX};
    });
    // One distance drives the outer path, both labels and the backdrop.
    const outer=routes[0],startX=outer.endX-outer.length,right=bounds.right-origin.left;
    travel=right-startX;
    for(const {path,length,turnX,endX} of routes) {
      const tail=endX-turnX,approach=turnX-startX;
      path.style.setProperty("--guide-turn",turnX+"px");
      path.style.setProperty("--guide-tail",tail+"px");
      // Fade the shorter route's distance correction to zero at the bend.
      path.style.setProperty("--guide-run",travel/approach);
      path.style.setProperty("--guide-lag",approach/(length-tail)-1);
    }
    element.style.setProperty("--meter-start",startX+"px");
    element.style.setProperty("--meter-right",right+"px");
    element.style.setProperty("--meter-travel",travel+"px");
    element.style.setProperty("--meter-anchor",(meters.at(-1).anchorX-origin.left)+"px");
  }
  function enter(content) {
    if(!motionEnabled()||!content.animate||!window.CSS?.registerProperty)return;
    // Keep the initial speed independent of the full reveal duration.
    // Keep some acceleration even for unusually short labels.
    const duration=300;
    const startRatio=Math.min(.9,duration/(105+travel*6.75));
    const easing=`cubic-bezier(${1/3},${startRatio/3},${2/3},${(1+startRatio)/3})`;
    return content.animate({"--meter-progress":[0,1]},{duration,easing,fill:"both",id:"meter-reveal"});
  }
  return {element,left,gap:3,placed,enter,live:true};
}
// Keep only the displayed values for a live row. Removed rows and their
// signatures can be collected together, even after paging or filtering.
const rowVersions=new WeakMap();
function renderSessions() {
  const list=$("session-list");
  if(!state.status&&!document.body.dataset.desktopStartup)return;
  const trends=$("records-view").dataset.view==="trends";
  const groups=orderSidebarSessions(sessionGroups()).filter(group=>!trends||group.thread_id!==OTHER_SESSION_GROUP);
  const selected=trends?null:state.filters.thread;
  const query=$("session-search").value.trim().toLowerCase();
  const protection=state.status?.packet_size_protection_enabled===true,budget=state.status?.budget_bytes;
  const signature=JSON.stringify([trends,sessionMetadataFailed,!!sessionMetadataAt,!!query,uiI18n.language]);
  const summaries=new Map(groups.map(group=>[group.thread_id,group])),connections=sessionConnections(groups,selected);
  sessionMeterSizes=updatedSessionSizes(groups,sessionMeterSizes);
  const items=Array.from(list.querySelectorAll(".session-item"));
  const focused=list.contains(document.activeElement)?document.activeElement:null;
  const focusedId=focused?.closest(".session-row")?.dataset.session;
  const copyFocused=focused?.dataset.sessionCopy;
  const copyFeedback=new Map(Array.from(list.querySelectorAll(".session-copy-feedback[data-copy-feedback]"),status=>[
    status.parentElement.dataset.session+" "+status.previousElementSibling.dataset.sessionCopy,status.dataset.copyFeedback
  ]));
  const rows=[],existing=new Map(items.map(item=>[item.dataset.session,item.parentElement]));
  for(const data of groups) {
    const id=data.thread_id,otherGroup=id===OTHER_SESSION_GROUP;
    const value=otherGroup?OTHER_SESSION_GROUP:id?"thread:"+id:"unknown";
    const title=data.title,idOnly=!otherGroup&&title===id;
    const origin=data.origin?.address;
    if(query&&!sessionGroupMatchesQuery(data,query))continue;
    const label=[title];
    if(!otherGroup&&id&&!idOnly)label.push(id);
    if(origin)label.push(origin);
    if(data.title_cached)label.push(t("会话名称暂不可用，显示上次加载的名称"));
    for(const link of connections) {
      if(link.child===id)label.push(t("父会话名称")+"："+summaries.get(link.parent).title);
      if(link.parent===id)label.push(t("子任务")+"："+summaries.get(link.child).title);
    }
    const tokens=data.token_window,size=sessionMeterSizes.get(id),limit=protection?budget:null;
    const titlePacket=data.title_source==="input"?data.title_packet_id:null;
    const version=JSON.stringify([uiI18n.language,trends,value===selected,!!data.active,label,titlePacket,data.updated_at,
      sortInputTokens(tokens),sessionTokenLimit(sessionContext,tokens?.model),limit,limit==null?null:size]);
    const current=existing.get(value);
    if(current&&rowVersions.get(current)===version){rows.push(current);continue;}
    const row=el("div",idOnly?"session-row session-row-id-only":"session-row");row.dataset.session=value;
    rowVersions.set(current||row,version);
    if(data.active)row.dataset.active="";
    tokenTrendView?.styleSessionRow(row);
    const item=el("button","session-item"+(otherGroup?" other-session-group":"")+(value===selected?" selected":""));
    item.type="button";item.dataset.session=value;
    item.setAttribute("aria-label",label.join("\n"));
    if(value===selected)item.setAttribute("aria-current","page");
    if(!idOnly) {
      const heading=el("div","session-heading"),name=el("span","session-title",sidebarSessionTitle(title));
      if(!otherGroup)name.dataset.fullTitle=title;
      if(titlePacket)name.dataset.titlePacket=titlePacket;
      heading.append(name);
      item.append(heading);
    }
    if(!otherGroup&&id)item.append(el("code","session-id",id));
    const updated=Number.isFinite(data.updated_at)?new Date(data.updated_at*1000):null;
    const meta=el("div","session-meta");
    if(!otherGroup) {
      const meters=sessionMeters(data,sessionContext,size,limit,current);
      meters.dataset.hintDelay="65";
      item.setAttribute("aria-description",meters.dataset.hint);
      meta.append(meters);
      if(origin)meta.append(el("span","session-origin has-address",origin));
    }
    meta.append(el("span","session-updated",updated?dateFormat.format(updated)+" "+clockFormat.format(updated):"—"));
    item.append(meta);
    bindSelectableRow(item,()=>{
      if(hasTextSelectionWithin($("session-list")))window.getSelection().removeAllRanges();
      if(trends)return tokenTrendView.revealSession(value);
      return selectSession(value);
    });
    row.append(item);
    if(!otherGroup) {
      if(!idOnly)row.append(...sessionCopy("title",title,copyFeedback.get(value+" title")));
      if(id)row.append(...sessionCopy("id",id,copyFeedback.get(value+" id")));
    }
    rows.push(row);
  }
  if(signature===state.sessionVersion&&rows.length===items.length&&rows.every((row,i)=>row===items[i].parentElement))return;
  state.sessionVersion=signature;
  const playMotion=prepareSessionMotion(list,items,rows);
  const scrollTop=list.scrollTop, bounds=list.getBoundingClientRect();
  const visible=item=>{const rect=item.getBoundingClientRect();return rect.bottom>bounds.top&&rect.top<bounds.bottom;};
  // Keep a visible selected session in place when metadata changes the ordering.
  const selectedItem=items.find(item=>item.dataset.session===selected);
  const anchor=selectedItem&&visible(selectedItem)?selectedItem:items.find(visible);
  const anchorId=anchor?.dataset.session, anchorOffset=anchor?anchor.getBoundingClientRect().top-bounds.top:0;
  if(list.getAttribute("aria-busy")!==String(!sessionMetadataAt))list.setAttribute("aria-busy",String(!sessionMetadataAt));
  let container=list.querySelector(".session-items");
  if(!container){
    sessionConnectionObserver.disconnect();
    container=el("div","session-items");list.replaceChildren(container);
    sessionConnectionObserver.observe(container);
  }
  container.classList.toggle("session-loading",!rows.length&&!sessionMetadataAt);
  if(rows.length)reconcileContent(container,rows);
  else if(!sessionMetadataAt)showLoading(container,"正在加载会话…");
  else {
    const empty=el("p","session-empty",query?t("未找到匹配的会话"):t("暂无会话"));
    empty.setAttribute("role","status");reconcileContent(container,empty);
  }
  const updatedItems=Array.from(list.querySelectorAll(".session-item"));
  const nextAnchor=updatedItems.find(item=>item.dataset.session===anchorId);
  const focusedItem=updatedItems.find(item=>item.dataset.session===focusedId);
  const nextFocus=copyFocused?focusedItem?.parentElement.querySelector(`[data-session-copy="${copyFocused}"]`):focusedItem;
  $("session-metadata-note").hidden=!sessionMetadataFailed;
  if(nextFocus&&nextFocus!==document.activeElement)nextFocus.focus({preventScroll:true});
  const currentScroll=list.scrollTop;
  // Follow new requests at the top. Keep the reading position further down.
  const restoredScroll=scrollTop<1?0:nextAnchor
    ?currentScroll+nextAnchor.getBoundingClientRect().top-list.getBoundingClientRect().top-anchorOffset
    :scrollTop;
  // Keep an in-progress smooth scroll when the refreshed rows have the same position.
  if(Math.abs(restoredScroll-currentScroll)>=.5)list.scrollTop=restoredScroll;
  playMotion?.(updatedItems);
  renderSessionConnections(connections);
  tokenTrendView?.scheduleRender();
}
function revealSessionRow(value) {
  const row=Array.from($("session-list").querySelectorAll(".session-row")).find(node=>node.dataset.session===value);
  if(!row)return;
  // Leaving trends expands every preceding row. Track the selection while the
  // row gap and ID lines expand together, without following the looping meters.
  const moves=[...row.parentElement.getAnimations(),...row.getAnimations()]
    .filter(animation=>animation.transitionProperty==="row-gap"||animation.id==="session-row");
  function follow() {
    if(!row.isConnected||workspaceView!=="records"||state.filters.thread!==value)return;
    row.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
    if(moves.some(animation=>animation.playState==="running"))requestAnimationFrame(follow);
  }
  follow();
}
async function selectSession(value,targetId=null,{reveal=false}={}) {
  if(value===state.filters.thread&&!targetId&&!reveal)return;
  packetScroll?.cancel();
  packetFollowPaused=false;
  packetFollowFrom=null;packetResult=null;
  cancelTokenRead();
  state.filters.thread=value;
  state.listController?.abort();state.listRequest++;
  state.detailRequest++;
  state.selected=null;state.detail=null;state.detailVersion="";state.text=null;
  breakdownComparison=null;expandedBreakdownRows.clear();
  releaseRequestBody();
  state.packets=[];state.older=false;state.canLoadMore=false;state.canLoadPrevious=false;state.listRevision=null;
  $("packet-detail").hidden=true;$("empty-state").hidden=false;
  $("packet-list").scrollTop=0;
  renderSessions();renderList();
  if(reveal)revealSessionRow(value);
  await loadPackets({targetId});
}
function message(text, error=false) {
  const notice=$("notice");uiI18n.text($("notice-text"),text);notice.className="notice"+(error?" error":"");
  delete notice.dataset.recoverEndpoint;delete notice.dataset.recoverSequence;
  notice.dataset.feedbackTarget=$("settings-dialog").open?"settings-inline-feedback":"app-inline-feedback";
  notice.hidden=false;
}
function fail(err) {
  const unavailable=err.message==="forwarding_service_unavailable";
  message(unavailable&&err.requestKey==="GET /api/status"?"正在重新连接…":err.message || String(err), true);
  if(unavailable&&err.requestSequence) {
    const notice=$("notice");notice.dataset.recoverEndpoint=err.requestKey;notice.dataset.recoverSequence=String(err.requestSequence);
  }
}
let apiRequestSequence=0;
async function api(path, data, signal) {
  const method=data===undefined?"GET":"POST",requestKey=method+" "+path.split("?")[0],requestSequence=++apiRequestSequence;
  const r=await fetch(path,{method,headers:data===undefined?{}:{"Content-Type":"application/json"},body:data===undefined?undefined:JSON.stringify(data),signal});
  const value=await r.json();
  if(!r.ok)throw Object.assign(Error(value.error||("HTTP "+r.status)),{status:r.status,requestKey,requestSequence});
  const notice=$("notice");
  if(notice.dataset.recoverEndpoint===requestKey&&requestSequence>Number(notice.dataset.recoverSequence)) {
    notice.hidden=true;delete notice.dataset.recoverEndpoint;delete notice.dataset.recoverSequence;
  }
  return value;
}
function action(id, fn) { $(id).addEventListener("click", () => Promise.resolve().then(fn).catch(fail)); }
action("notice-dismiss",()=>{$("notice").hidden=true;});
uiI18n.floatingFeedback();
uiI18n.hoverHints((node,hint)=>{
  if(node.closest("#request-compression.has-restart"))return "";
  if(node.matches(":is(#filter-kind:open)"))return "";
  // The same byte count is already visible for the selected request in Request info.
  if(!node.matches(".packet-size,.packet-compressed"))return hint;
  const row=node.closest("[data-packet-id]");
  if(!row||row.dataset.packetId!==state.detail?.id||!$("tab-headers").getClientRects().length)return hint;
  const value=node.closest(".packet-compressed")?compressedBytes(state.detail):originalBytes(state.detail);
  return hint===bytes(value)?"":hint;
},sessionMeterHint);
function tokenVersion(packet) { return [packet.state,packet.status,packet.duration_ms,packet.method,packet.path,packet.is_compaction,packet.request_kind,packet.overflow_compaction_calls,packet.overflow_cache_hit,packet.usage_override_applied,packet.upstream_usage?.input_tokens].join(":"); }
function cancelTokenRead() {
  clearTimeout(tokenTimer);tokenTimer=null;
  tokenController?.abort();tokenController=null;
  tokenPendingRetries=0;
}
async function loadTokenWindow() {
  if(workspaceView!=="records"||document.hidden||!state.detail||tokenController)return;
  const packet=finishedRequestSummary(state.detail)||state.detail;
  if(packet.state!=="complete"||packet.id!==state.selected)return;
  // Only retry an unresolved history lookup. The visible row may already
  // have the count or be reading it on the same request.
  const known=listTokens(packet);
  if(known&&!["loading","pending"].includes(known.state))return;
  clearTimeout(tokenTimer);tokenTimer=null;
  const controller=new AbortController();tokenController=controller;
  try {
    const data=await readListTokens(packet,controller.signal);
    if(tokenController!==controller)return;
    const delay=data.state==="loading"?50:data.state==="pending"?(++tokenPendingRetries<=30?300:1000):null;
    if(delay!==null)tokenTimer=setTimeout(loadTokenWindow,delay);
  } catch(error) {
    if(!controller.signal.aborted)cacheListTokens(packet,{state:"unavailable"});
  } finally {
    if(tokenController===controller)tokenController=null;
  }
}
function panel(title,{headingTag="h3"}={}) {
  const n=el("section","detail-section");
  n.dataset.renderKey="panel:"+title;
  n.append(el(headingTag,"",title));
  return n;
}
function table(headings, rows) {
  const wrap=el("div","table-scroll"), grid=el("table"), head=grid.createTHead().insertRow(), body=grid.createTBody();
  for(const heading of headings) {
    const cell=el("th","",heading);
    cell.scope="col";
    head.append(cell);
  }
  for(const cells of rows) {
    const row=body.insertRow();
    for(const cell of cells)row.insertCell().append(cell);
  }
  wrap.append(grid);
  return wrap;
}
function link(text, fn) { const n=el("button","link-button",text); n.onclick=()=>Promise.resolve().then(fn).catch(fail); return n; }
function fact(n,label,value) {
  const row=el("div","fact-row"),description=n.localName==="dl";
  row.dataset.renderKey="fact:"+label;
  row.append(el(description?"dt":"span","",label),el(description?"dd":"span","",value));
  n.append(row);
  return row;
}
function showTab(tab,{loadBody=true}={}) {
  const basic=!!state.detail?.details_evicted;
  let refocus=false;
  if(basic&&tab==="tree") {
    const focused=document.activeElement;
    refocus=$("request-tab-"+tab)===focused||$("tab-"+tab).contains(focused);
    tab="headers";
  }
  state.tab=tab;
  for(const button of $("request-info-tabs").querySelectorAll("[data-tab]")) {
    const key=button.dataset.tab,active=key===tab;
    button.hidden=basic&&key==="tree";
    button.setAttribute("aria-selected",String(active));
    button.tabIndex=active?0:-1;
    $("tab-"+key).hidden=!active;
  }
  if(tab==="tree") {
    highlightAddedToolCalls();
    scrollRequestTextOnFirstShow();
  }
  refreshRequestClocks();
  if(tab==="overview"&&state.detail) {
    renderOverview(state.detail);
    loadBreakdownComparison(state.detail).catch(fail);
  }
  if(refocus)$("request-tab-headers").focus();
  if(!state.detail)return;
  if(tab==="tree") {
    if(loadBody&&requestBodyView?.id!==state.selected)return loadTree("");
  } else loadLegacyFields(state.detail).catch(fail);
}
function packetStatus(p) {
  if(p.state==="relay_error"||p.status>=400||p.client_error_status>=400)return "failed";
  if(["client_disconnected","interrupted"].includes(p.state))return "interrupted";
  if(p.state==="streaming")return "streaming";
  // A stream can report an unsuccessful final result after HTTP 200.
  const ended=p.response_summary?.status;
  if(ended==="failed")return "failed";
  if(["interrupted","cancelled","incomplete"].includes(ended))return "interrupted";
  if(p.state==="complete")return "complete";
  if(p.state==="captured"&&["compressing","compacting"].includes(p.request_stage))return "compressing";
  if(p.state==="captured"&&["preparing","sending"].includes(p.request_stage))return p.request_stage;
  return "waiting";
}
function requestStatusLabel(m,phase) {
  if(m.relay_error==="overflow_compaction_limit")return t("未发送 · 压缩超时");
  if(["relay_error","client_disconnected","interrupted"].includes(m.state))return states[m.state];
  if(phase==="failed")return t("失败");
  if(m.state==="captured"&&m.request_stage==="compacting")return t("超限压缩中");
  if(m.state==="captured"&&m.request_stage==="sent")return t("等待响应");
  if(requestPending(m))return requestStageLabel(m)||states[m.state];
  const endings={completed:"完成",failed:"失败",incomplete:"未完成",cancelled:"已取消",interrupted:"已中断"};
  const ended=m.response_summary?.status;
  return Object.hasOwn(endings,ended)?t(endings[ended]):states[m.state]||t("尚未收到");
}
function requestErrorCode(m,fallback) {
  return [m.status,m.client_error_status,fallback].find(n=>Number.isInteger(n)&&n>=400&&n<=599);
}
function autoRetryCount(p) {
  return [p.capacity_retry_count,p.bad_request_retry_count].reduce((sum,n)=>sum+(Number.isInteger(n)&&n>0?n:0),0);
}
function packetProtection(p) {
  return {
    predictive:p.usage_override_applied===true,
    overflow:overflowTriggered(p),
    retry:p.native_retry_advised===true||autoRetryCount(p)>0
  };
}
const protectionLabels={predictive:"大小预测",overflow:"超限压缩",retry:"容量重试"};
function renderProtectionMarkers(flags) {
  const markers=el("span","packet-protection-markers"),labels=[];
  for(const [key,label] of Object.entries(protectionLabels))if(flags[key]) {
    const marker=el("span","packet-protection-marker");marker.dataset.mechanism=key;marker.dataset.renderKey="protection-marker:"+key;
    marker.dataset.hint=t(label)+" · "+t("已触发");marker.setAttribute("aria-hidden","true");markers.append(marker);labels.push(t(label));
  }
  if(!labels.length)return null;
  markers.setAttribute("role","img");markers.setAttribute("aria-label",labels.join(" · ")+" · "+t("已触发"));return markers;
}
function overflowApplied(p) {return p.overflow_compaction_calls>0||p.overflow_cache_hit===true;}
function overflowTriggered(p) {
  return overflowApplied(p)||p.request_stage==="compacting"||String(p.relay_error||"").startsWith("overflow_");
}
function requestStageLabel(p) {
  if(p.state!=="captured")return "";
  switch(p.request_stage) {
    case "preparing":return t("准备中");
    case "compressing":return t("传输压缩中");
    case "compacting":return p.overflow_round>0?t("超限压缩中 · 第 {round} 轮").replace("{round}",p.overflow_round):t("等待超限压缩");
    case "sending":return t("发送中");
    case "sent":return t("已发送 · 等待响应");
    default:return "";
  }
}
function overflowSizeRows(p) {
  if(!overflowTriggered(p))return [];
  const rows=[[t("超限压缩前"),p.overflow_original_wire_bytes]];
  const limit=p.overflow_budget_bytes??p.relay_auto_zstd_budget_bytes;
  if(Number.isSafeInteger(limit)&&limit>0)rows.push([t("大小上限"),limit]);
  const notSent=(p.state==="captured"&&p.request_stage==="compacting")||
    (p.state==="relay_error"&&String(p.relay_error||"").startsWith("overflow_")&&p.relay_wire_bytes==null);
  if(notSent) {
    if(Number.isSafeInteger(p.overflow_current_wire_bytes)&&p.overflow_current_wire_bytes>=0&&p.overflow_current_wire_bytes<p.overflow_original_wire_bytes)
      rows.push([t("当前大小"),p.overflow_current_wire_bytes]);
    if(p.overflow_covered_items>0&&p.overflow_input_items>=p.overflow_covered_items)
      rows.push([t("已保存进度"),t("{covered} / {total} 条").replace("{covered}",nf.format(p.overflow_covered_items)).replace("{total}",nf.format(p.overflow_input_items))]);
    rows.push([t("原请求"),t("未发送")]);
  } else {
    const uploaded=Number.isSafeInteger(p.outbound_wire_bytes)&&p.outbound_wire_bytes>=0&&
      ["streaming","complete"].includes(p.state);
    rows.push(uploaded?[t("实际上传"),p.outbound_wire_bytes]:[t("处理后大小"),p.relay_wire_bytes??p.outbound_wire_bytes]);
  }
  return rows;
}
function requestPending(m) {
  return m.state==="captured"||m.state==="streaming";
}
function requestTokenUsage(p,data=null) {
  const real=p.upstream_usage?.input_tokens;
  if(Number.isSafeInteger(real)&&real>=0)return {state:"available",input_tokens:real};
  // Codex may have received a synthetic protection signal instead of the actual count.
  return p.usage_override_applied||overflowApplied(p)||p.is_compaction?{state:"unavailable"}:data;
}
function listTokens(p) {
  if(!p.is_compaction&&!hasModelTokenUsage(p))return {state:"unavailable"};
  // The usage event can precede the end of the stream. Reveal both panes
  // from the terminal snapshot, including the final duration and counters.
  if(requestPending(p))return {state:"pending"};
  const direct=requestTokenUsage(p);if(direct)return direct;
  if(p.method!=="POST"||p.status!==200||p.state!=="complete")return {state:"unavailable"};
  const sorted=tokenSortCache?.entries.get(p.id);
  const version=tokenVersion(p);
  for(const entry of [sorted,listTokenCache.get(p.id)]) {
    if(entry?.version===version&&(entry.expires>Date.now()||sortInputTokens(entry.data)!==null))return entry.data;
  }
  return null;
}
function renderListTokens(p,cell=listTokenCells.get(p.id)) {
  if(!cell)return;
  const data=listTokens(p), value=sortInputTokens(data), available=value!==null;
  const waiting=!available && (p.status??0)<400 && (!data || ["loading","pending"].includes(data.state));
  // An explicit empty hint also blocks the parent row's progress tooltip.
  const hint=available||waiting?"":t("暂无对应的输入 Token 记录");
  const busy=waiting?"true":null,label=waiting?t("等待输入 Token 记录"):null;
  if(cell.ariaBusy!==busy)cell.ariaBusy=busy;
  if(cell.ariaLabel!==label)cell.ariaLabel=label;
  setText(cell.firstElementChild||cell,available?nf.format(value):waiting?"":"—");
  if(cell.dataset.hint!==hint)cell.dataset.hint=hint;
}
function tokenDataLifetime(data) {
  return data?.state==="available"?300000:["loading","pending"].includes(data?.state)?1500:30000;
}
function cacheListTokens(p,data) {
  if(!p)return;
  const current=state.packets.find(packet=>packet.id===p.id);
  const version=tokenVersion(p);
  if(current&&tokenVersion(current)!==version)return;
  const previous=listTokenCache.get(p.id);
  if(previous?.version===version&&sortInputTokens(previous.data)!==null&&sortInputTokens(data)===null)return;
  listTokenCache.delete(p.id);
  const lifetime=tokenDataLifetime(data);
  listTokenCache.set(p.id,{version,expires:Date.now()+lifetime,data});
  const sorted=tokenSortCache?.entries.get(p.id);
  if(sorted?.version===version) {
    if(sortInputTokens(sorted.data)!==sortInputTokens(data)) {
      tokenSortCache.dirty=true;tokenSortCache.orders.clear();
      if(tokenSortTimer===null)tokenSortTimer=setTimeout(()=>{tokenSortTimer=null;refreshTokenSort();},80);
    }
    sorted.data=data;sorted.expires=Date.now()+lifetime;
  }
  while(listTokenCache.size>4096)listTokenCache.delete(listTokenCache.keys().next().value);
  if(current)renderListTokens(current);
  if(state.detail?.id===p.id&&tokenVersion(finishedRequestSummary(state.detail)||state.detail)===version&&
     sortInputTokens(data)!==null&&!requestTokenUsage(p))renderHeaders(state.detail);
}
function readListTokens(p,signal) {
  signal?.throwIfAborted();
  if(!hasModelTokenUsage(p))return Promise.resolve({state:"unavailable"});
  const version=tokenVersion(p);let request=listTokenRequests.get(p.id);
  if(!request || request.version!==version || request.controller.signal.aborted) {
    request?.controller.abort();
    const controller=new AbortController(),timeout=setTimeout(()=>controller.abort(),6000);
    request={version,controller,users:0,settled:false,promise:null};
    const current=request;listTokenRequests.set(p.id,current);
    current.promise=api("/api/packets/"+p.id+"/token-window",undefined,controller.signal)
      .then(data=>{if(listTokenRequests.get(p.id)===current)cacheListTokens(p,data);return data;})
      .catch(error=>{if(controller.signal.aborted)throw error;const data={state:"unavailable"};if(listTokenRequests.get(p.id)===current)cacheListTokens(p,data);return data;})
      .finally(()=>{current.settled=true;clearTimeout(timeout);if(listTokenRequests.get(p.id)===current)listTokenRequests.delete(p.id);queueMicrotask(loadListTokens);});
  }
  const current=request;current.users++;
  return new Promise((resolve,reject)=>{
    let done=false;
    const finish=(callback,value)=>{
      if(done)return;done=true;signal?.removeEventListener("abort",cancel);
      current.users--;if(!current.users && !current.settled)current.controller.abort();
      callback(value);
    };
    const cancel=()=>finish(reject,signal.reason);
    signal?.addEventListener("abort",cancel,{once:true});
    current.promise.then(data=>finish(resolve,data),error=>finish(reject,error));
  });
}
function loadListTokens() {
  if(document.hidden||workspaceView!=="records")return;
  for(const id of visibleTokenRows) {
    const p=state.packets.find(packet=>packet.id===id);if(!p)continue;
    renderListTokens(p);
    if(listTokens(p) || listTokenRequests.has(id))continue;
    if(listTokenRequests.size>=3)break;
    readListTokens(p).catch(()=>cacheListTokens(p,{state:"unavailable"}));
  }
}
function renderSort() {
  const sort=state.sort+":"+state.direction;
  if(state.listSort===sort)return;
  state.listSort=sort;
  for (const b of document.querySelectorAll("[data-sort]")) {
    const active=b.dataset.sort===state.sort;
    b.closest("th").setAttribute("aria-sort",active?(state.direction==="asc"?"ascending":"descending"):"none");
    b.querySelector(".sort-arrow").textContent=active?(state.direction==="asc"?"↑":"↓"):"";
  }
}
function sortedTokenPackets(cache,direction) {
  if(cache.orders.has(direction))return cache.orders.get(direction);
  const counts=new Map(cache.records.map(p=>[p.id,sortInputTokens(listTokens(p))]));
  const sorted=cache.records.slice().sort((a,b)=>{
    const x=counts.get(a.id), y=counts.get(b.id);
    if(x===null && y!==null)return 1;
    if(y===null && x!==null)return -1;
    return (x!==null && y!==null?(x-y)*(direction==="asc"?1:-1):0) || b.created-a.created || b.id.localeCompare(a.id);
  });
  cache.orders.set(direction,sorted);return sorted;
}
function refreshTokenSort() {
  const cache=tokenSortCache;
  if(state.sort!=="input_tokens" || !cache?.dirty || state.listController)return;
  cache.dirty=false;
  const sorted=sortedTokenPackets(cache,state.direction);
  const selected=state.canLoadPrevious?state.packets.findIndex(packet=>packet.id===state.selected):-1;
  const position=selected<0?-1:sorted.findIndex(packet=>packet.id===state.selected);
  const start=position<0?0:Math.max(0,Math.min(position-selected,sorted.length-state.packets.length));
  state.packets=sorted.slice(start,start+state.packets.length);
  state.canLoadPrevious=start>0;
  state.canLoadMore=start+state.packets.length<sorted.length;
  renderList();
}
function renderListLoading(visible) {
  const status=$("list-loading");
  status.hidden=!visible;
  if(visible)showLoading(status,state.sort==="input_tokens"?"正在读取输入 Token…":"正在加载更多记录…");
}
function renderTokenSortLoading() {
  if(state.sort==="input_tokens")renderListLoading(!!state.listController||!!tokenSortCache?.loading);
}
function tokenSortExpiry(cache) {
  cache.expires=Infinity;
  if(!cache.loading)for(const entry of cache.entries.values())cache.expires=Math.min(cache.expires,entry.expires);
}
function hydrateTokenSort(cache) {
  if(cache!==tokenSortCache || state.sort!=="input_tokens" || cache.loading && !cache.controller.signal.aborted)return;
  const records=cache.records.filter(p=>cache.entries.get(p.id).expires<=Date.now());
  if(!records.length){tokenSortExpiry(cache);return;}
  const controller=new AbortController(),signal=controller.signal;
  cache.controller=controller;cache.loading=true;tokenSortExpiry(cache);renderTokenSortLoading();
  let cursor=0;
  const read=async()=>{
    while(cursor<records.length) {
      signal.throwIfAborted();const p=records[cursor++];
      if(cache.entries.get(p.id).expires>Date.now())continue;
      let data;
      try {
        const deadline=Date.now()+3000;
        do {
          data=await readListTokens(p,signal);signal.throwIfAborted();
          if(data.state==="loading")await new Promise(resolve=>setTimeout(resolve,75));
        } while(data.state==="loading" && Date.now()<deadline);
      } catch(error) {signal.throwIfAborted();data={state:"unavailable"};cacheListTokens(p,data);}
    }
  };
  Promise.all(Array.from({length:Math.min(3,records.length)},read))
    .catch(error=>{if(!signal.aborted)fail(error);})
    .finally(()=>{
      if(cache!==tokenSortCache || cache.controller!==controller)return;
      cache.loading=false;cache.controller=null;tokenSortExpiry(cache);refreshTokenSort();renderTokenSortLoading();
    });
}
async function tokenSortedPackets(query,revision,signal,backward=false) {
  const filters=new URLSearchParams(query);
  for(const key of ["limit","sort","direction","after"])filters.delete(key);
  const key=filters.toString(), previous=tokenSortCache?.key===key?tokenSortCache:null;
  let cache=previous;
  if(!cache || ((backward||!query.has("after")) && cache.revision!==revision)) {
    const records=[],scan=new URLSearchParams(filters);scan.set("limit","300");scan.set("sort","created");scan.set("direction","desc");
    for(;;) {
      const page=await sessionPacketPage(scan,signal);
      signal.throwIfAborted();records.push(...page);
      if(page.length<300)break;
      scan.set("after",page.at(-1).id);
    }
    const entries=new Map();
    for(const p of records) {
      const version=tokenVersion(p),data=listTokens(p);
      const reusable=[previous?.entries.get(p.id),listTokenCache.get(p.id)].find(entry=>entry?.version===version && entry.data===data);
      const native=hasModelTokenUsage(p) && p.status===200 && p.state==="complete" && requestTokenUsage(p)===null;
      entries.set(p.id,{version,data,expires:!native?Infinity:reusable?.expires??(data?Date.now()+tokenDataLifetime(data):0)});
    }
    tokenSortCache?.controller?.abort();
    cache={key,revision,records,entries,dirty:false,loading:false,controller:null,orders:new Map(),expires:Infinity};
    tokenSortCache=cache;
  }
  signal.throwIfAborted();hydrateTokenSort(cache);
  const sorted=sortedTokenPackets(cache,query.get("direction"));
  cache.dirty=false;
  return cachedPacketPage(sorted,query,backward);
}
function renderListEmpty() {
  const empty=$("list-empty");
  const hidden=!state.status||!!state.listController||state.listRevision===null||state.packets.length>0;
  if(empty.hidden!==hidden)empty.hidden=hidden;
  setText(empty,Object.values(state.filters).some(Boolean)?t("没有符合筛选条件的请求。"):t("暂无请求记录。"));
}
function renderList({countsOnly=false}={}) {
  if(!state.status)return;
  renderListEmpty();
  const filtered=Object.values(state.filters).some(Boolean);
  const sessionCount=selectedSessionGroup()?.packet_count;
  const total=!filtered?state.status.storage.count:!state.filters.kind && !state.filters.status && state.filters.thread && Number.isFinite(sessionCount)?sessionCount:null;
  setText($("record-count"),total===null?nf.format(state.packets.length)+(state.canLoadMore?"+":"")+t(" 条"):nf.format(total)+t(" 条"));
  if(countsOnly)return;
  renderSort();
  const root=$("packet-rows"),rows=[],added=[];
  const remaining=new Map(Array.from(root.children,row=>[row.dataset.packetId,row]));
  let refreshVisible=false;
  for (const p of state.packets) {
    const current=remaining.get(p.id);
    remaining.delete(p.id);
    const flags=packetProtection(p),type=requestKind(p),status=packetStatus(p),selected=state.selected===p.id;
    const original=originalBytes(p),upload=compressedBytes(p),stage=requestStageLabel(p),details=overflowSizeRows(p);
    const version=JSON.stringify([uiI18n.language,p.created,p.thread_id,type,status,p.response_summary?.status,p.client_error_status,original,upload,stage,details,
      flags,autoRetryCount(p),p.native_retry_advised,tokenVersion(p)]);
    if(current&&rowVersions.get(current)===version){
      current.classList.toggle("selected",selected);
      rows.push(current);continue;
    }
    const row=el("tr",["request-"+status,selected?"selected":""].filter(Boolean).join(" ")), date=new Date(p.created*1000);
    rowVersions.set(current||row,version);
    const time=el("button","packet-open");
    time.append(el("span","packet-date",dateFormat.format(date)),el("span","packet-clock",clockFormat.format(date)));
    time.dataset.hint="";
    time.setAttribute("aria-label",t("查看 ")+timestampFormat.format(date)+t(" 的请求"));
    const before=el("span","packet-size",compact(original));
    before.dataset.hint=original===null?t("原始请求大小未记录"):bytes(original);
    const after=el("span","packet-size",compact(upload));
    const sizes=details.length?details.map(([key,value])=>key+"  "+(typeof value==="string"?value:bytes(value))):
      [upload===null?t("转发请求大小未记录"):bytes(upload)];
    after.dataset.hint=[stage,...sizes].filter(Boolean).join("\n");
    row.dataset.packetId=p.id;row.dataset.session=p.thread_id||"";
    const hints=[];
    if(status!=="complete"){
      const code=requestErrorCode(p);
      hints.push((stage||requestStatusLabel(p,status))+(code?" · HTTP "+code:""));
    }
    if(flags.retry)hints.push(p.native_retry_advised===true?t("已向 Codex 发送重试提示"):t("自动重试：{count} 次").replace("{count}",nf.format(autoRetryCount(p))));
    if(hints.length)row.dataset.hint=hints.join("\n");
    for (const [index,value] of [time,type,before].entries()) {
      const td=el("td",index===1?"packet-kind":"");
      if(value instanceof Node)td.append(value);else td.textContent=value;
      row.append(td);
    }
    const compressed=el("td","packet-compressed"),markers=renderProtectionMarkers(flags);
    compressed.dataset.hint=after.dataset.hint;compressed.append(after);if(markers)compressed.append(markers);row.append(compressed);
    const tokens=el("td","packet-tokens");
    tokens.append(el("span","packet-token-value"),el("span","packet-token-dots"));
    renderListTokens(p,tokens);row.append(tokens);
    bindSelectableRow(row,current=>selectPacket(current.dataset.packetId));rows.push(row);
    if(!current)added.push(row);
    else if(visibleTokenRows.has(p.id))refreshVisible=true;
  }
  if(!remaining.size&&rows.every((row,i)=>row===root.children[i]))return;
  for(const [id,row] of remaining) {
    listTokenObserver.unobserve(row);
    visibleTokenRows.delete(id);listTokenCells.delete(id);
  }
  reconcileContent(root,rows);
  // Show the final totals as soon as the list has them, even while the
  // full detail read is pending.
  if(state.detail&&$("request-status-value")?.dataset.pendingRequest===state.detail.id) {
    const finished=finishedRequestSummary(state.detail);
    if(finished)renderHeaders(state.detail,finished);
  }
  for(const row of added) {
    listTokenCells.set(row.dataset.packetId,row.querySelector(".packet-tokens"));
    listTokenObserver.observe(row);
  }
  if(refreshVisible)loadListTokens();
}
const packetPageSize=100;
let packetFollowPaused=false,packetScroll=null,packetFollowFrom=null,packetResult=null;
function pausePacketFollow(event) {
  if(!state.selected||packetFollowPaused)return;
  if(event.type==="keydown"&&["Shift","Control","Alt","Meta"].includes(event.key))return;
  packetFollowPaused=true;
  packetFollowFrom=null;
}
function followsLatestPackets() {
  return !state.older||(!state.canLoadPrevious&&(packetScroll!==null||$("packet-list").scrollTop<1));
}
function canFollowPackets() {
  return !packetFollowPaused&&!state.canLoadPrevious&&!state.filters.kind&&!state.filters.status&&
    state.sort==="created"&&state.direction==="desc"&&state.manualPacketRequest!==state.detailRequest;
}
function newerPacket(next,latest) {
  // Use the same tie-break as the list. Losing the first row to retention isn't an arrival.
  return next&&latest&&next.id!==latest.id&&
    (next.created>latest.created||next.created===latest.created&&next.id.localeCompare(latest.id)>0);
}
async function followLatestPacket() {
  if(!packetFollowFrom||packetFollowFrom!==state.selected||state.listController||!canFollowPackets()||
     workspaceView!=="records"||document.hidden||!packetResult?.ready||packetResult.id!==state.selected)return;
  // Resolve the target now. More requests may have arrived while the old result was on screen.
  const latest=state.packets[0];
  if(newerPacket(latest,state.detail))await selectPacket(latest.id,false,{expectedListRequest:state.listRequest,follow:true});
}
function loadMorePackets() {
  if(state.listController || document.hidden)return;
  const list=$("packet-list");
  if(followsLatestPackets()&&state.listRevision!==listRevision(state.status?.storage))
    return loadPackets({background:true}).catch(fail);
  if(state.canLoadPrevious&&list.scrollTop<180)return loadPackets({page:"previous"}).catch(fail);
  if(state.canLoadMore&&list.scrollHeight-list.scrollTop-list.clientHeight<=180)return loadPackets({page:"next"}).catch(fail);
}
function revealPacket(id) {
  const row=$("packet-rows").querySelector("tr.selected");
  if(!row||row.dataset.packetId!==id)return;
  const list=$("packet-list"),bounds=row.getBoundingClientRect();
  list.scrollTop+=bounds.top-list.getBoundingClientRect().top-(list.clientHeight-bounds.height)/2;
  row.querySelector(".packet-open")?.focus({preventScroll:true});
}
function slidePacketList(list,body,distance) {
  if(list.scrollHeight-list.clientHeight<distance) {
    // A short list has no scroll range. Its layer is bounded by the viewport.
    return body.animate([{transform:`translateY(-${distance}px)`},{transform:"none"}],listMoveTiming);
  }
  // Scroll the viewport instead of compositing a layer as tall as the history.
  let resolve;
  const finished=new Promise(done=>resolve=done);
  list.scrollTop=distance;
  const start=list.scrollTop;
  function end(event) {
    // The initial jump can also dispatch scrollend, before smooth scrolling starts.
    if(event&&list.scrollTop===start)return;
    list.removeEventListener("scrollend",end);
    resolve();
  }
  list.addEventListener("scrollend",end);
  list.scrollTo({top:0,behavior:"smooth"});
  return {finished,cancel(){list.scrollTo({top:list.scrollTop,behavior:"instant"});end();}};
}
function preparePacketScroll(list,packets,live) {
  const body=$("packet-rows"),first=body.firstElementChild;
  const active=packetScroll;
  if(!live||!packets.length||state.sort!=="created"||state.direction!=="desc") {
    active?.cancel();
    return;
  }
  if(first?.dataset.packetId===packets[0].id)return;
  // Capture the running slide before cancelling it, so bursts continue from the visible position.
  // Reading the right pane only pauses selection. Anchor rows solely when browsing list history.
  const reading=!active&&list.scrollTop>=1,top=first?.getBoundingClientRect().top;
  active?.cancel();
  if(active&&!reading)list.scrollTop=0;
  if(!reading&&(document.hidden||!motionEnabled()||!body.animate))return;
  return ()=>{
    if(first&&first.parentElement!==body)return;
    const shift=first?first.getBoundingClientRect().top-top:body.getBoundingClientRect().height;
    if(reading) {
      // The browser may already have anchored the scroller. Correct only the residual shift.
      if(Math.abs(shift)>=.5)list.scrollTop+=shift;
      return;
    }
    const distance=Math.min(shift+list.scrollTop,list.clientHeight);
    if(distance<.5)return;
    const slide=slidePacketList(list,body,distance);
    packetScroll=slide;
    const clear=()=>{if(packetScroll===slide)packetScroll=null;};
    slide.finished.then(clear,clear);
  };
}
// A detail read can finish before an older page or while browsing a page
// that doesn't follow live updates. Keep only the summary in the list.
function applyPacketCompletion(rows,detail) {
  if(!detail||requestPending(detail))return;
  const index=rows.findIndex(p=>p.id===detail.id&&requestPending(p));
  if(index<0)return;
  const {headers,input_items,top_fields,input_groups,response_detail,...summary}=detail;
  rows[index]=summary;
}
async function loadPackets({page="first",background=false,targetId=null}={}) {
  if(workspaceView!=="records")return;
  // The middle pane must always belong to a selected session, including at startup.
  const group=selectedSessionGroup();
  if(!group)return;
  const append=page!=="first",previous=page==="previous";
  if((append || background) && state.listController)return;
  state.listController?.abort();
  if(state.sort!=="input_tokens")tokenSortCache?.controller?.abort();
  const controller=new AbortController();state.listController=controller;
  const requestId=++state.listRequest;
  const detailAtStart=state.detail;
  const list=$("packet-list");
  if(!append && !background){packetFollowFrom=null;list.scrollTop=0;}
  list.setAttribute("aria-busy","true");
  renderListEmpty();
  renderListLoading(append||state.sort==="input_tokens");
  let loaded=false;
  const revision=listRevision(state.status?.storage);
  const q=new URLSearchParams({limit:String(packetPageSize),sort:state.sort,direction:state.direction});
  if(state.filters.kind)q.set("kind",state.filters.kind);
  if(state.filters.status)q.set("status",state.filters.status);
  q.set("thread_group",group.thread_id||state.filters.thread);
  for(const row of group.members)q.append("thread",row.thread_id);
  if(append&&state.packets.length)q.set("after",state.packets.at(previous?0:-1).id);
  const read=(query,backward=false)=>state.sort==="input_tokens"?tokenSortedPackets(query,revision,controller.signal,backward):
    orderedPacketPage(query,controller.signal,backward);
  try {
    // A historical point may be thousands of rows down. Seek to the start of
    // its page with one reverse cursor, then read the page in display order.
    if(targetId){
      const seek=new URLSearchParams(q),distance=Math.floor(packetPageSize/2)+1;
      seek.set("after",targetId);seek.set("limit",String(distance));
      const preceding=await read(seek,true);
      controller.signal.throwIfAborted();
      if(preceding.length===distance)q.set("after",preceding.at(-1).id);
    }
    const values=await read(q,previous);
    controller.signal.throwIfAborted();
    if(requestId!==state.listRequest)return;
    if(state.detail!==detailAtStart)applyPacketCompletion(values,state.detail);
    // A concurrent sidebar update can add or regroup a child session. Let
    // loadMorePackets re-read the new membership instead of marking it fresh.
    if(background&&!append&&sessionMembership(group)!==sessionMembership(selectedSessionGroup())) {
      state.listRevision=null;loaded=true;return;
    }
    const live=background&&!append&&!targetId;
    const latest=state.packets[0];
    if(live&&canFollowPackets()&&state.selected===latest?.id&&newerPacket(values[0],latest))
      packetFollowFrom=state.selected;
    const playScroll=preparePacketScroll(list,values,live);
    if(!append)state.listRevision=revision;
    const anchor=previous?$("packet-rows").firstElementChild:null;
    const anchorTop=anchor?.getBoundingClientRect().top;
    if(previous){
      state.packets.unshift(...values.reverse());
      state.canLoadPrevious=values.length===packetPageSize;
    }else{
      state.canLoadMore=values.length===packetPageSize;
      if(append){state.packets.push(...values);state.older=true;}
      else{state.packets=values;state.canLoadPrevious=q.has("after");state.older=state.canLoadPrevious;}
    }
    renderList();
    playScroll?.();
    if(anchor) {
      const shift=$("packet-rows").children[values.length].getBoundingClientRect().top-anchorTop;
      list.scrollTop+=shift;
    }
    loaded=true;
    if(targetId&&!values.some(packet=>packet.id===targetId))throw Error(t("记录或字段不存在"));
    // A click takes precedence even while its detail response is still in flight.
    if(state.manualPacketRequest===state.detailRequest)return;
    if(!state.selected&&state.packets.length) {
      const id=targetId||state.packets[0].id;
      await selectPacket(id,false,{expectedListRequest:requestId,reveal:!!targetId});
    }else if(state.selected) {
      // The same update can finish the selected request and insert its successor.
      const current=state.packets.find(p=>p.id===state.selected);
      if(!current||packetDetailVersion(current)!==state.detailVersion)await selectPacket(state.selected,true);
    }
  } catch(e) {if(e.name!=="AbortError")throw e;}
  finally {
    if(state.listController===controller) {
      state.listController=null;
      list.setAttribute("aria-busy","false");$("list-loading").hidden=true;refreshTokenSort();renderTokenSortLoading();
      renderListEmpty();
      if(loaded){
        requestAnimationFrame(loadMorePackets);
        await followLatestPacket();
      }
    }
  }
}
async function refreshStatus(fill=false,signal) {
  const revision=settingsRevision, connectionRevision=linkRevision, modeRevision=compressionRevision, quittingRevision=exitRevision, restartRevision=serviceRestartRevision;
  let status;
  try {status=await api("/api/status",undefined,signal);}
  catch(error) {
    if(signal?.aborted)return;
    try {const result=await api("/api/service-restart");if(restartRevision===serviceRestartRevision)renderServiceRestart(result.request);}catch {}
    throw error;
  }
  if(signal?.aborted||settingsSaving||compressionSaving||exitSaving||serviceRestartSaving||revision!==settingsRevision||connectionRevision!==linkRevision||modeRevision!==compressionRevision||quittingRevision!==exitRevision||restartRevision!==serviceRestartRevision)return;
  // A resumed poll may finish after the user has already started editing.
  const refreshDraft=settingsEditing&&state.settingsRefreshPending&&
    !$("settings-dialog").querySelector(".settings-content :focus")&&!changedSettings().length;
  state.settingsRefreshPending=false;
  const refreshRows=fill||!state.status||status.packet_size_protection_enabled!==state.status.packet_size_protection_enabled||
    status.budget_bytes!==state.status.budget_bytes;
  state.status=status;
  state.statusUpdatedAt=Date.now();
  if(refreshDraft)restoreSettings();
  if(!settingsEditing&&["zh","en"].includes(status.ui_language)&&uiI18n.language!==status.ui_language)
    await setInterfaceLanguage(status.ui_language);
  if(signal?.aborted)return;
  renderStatus(fill,refreshRows);
  void refreshRecordScope(status.storage);
}
function renderConnectionActions() {
  const s=state.status;if(!s)return;
  renderCompressionMode();
}
function renderStatus(fill=false,refreshRows=true) {
  const s=state.status;if(!s)return;
  renderConnectionActions();
  $("empty-connect").hidden=!!s.profile.active;
  renderStorageInfo();
  if(fill) fillSettings();else {renderSharingNavigation(s);fillEntryPort();renderLanguageSelection();}
  // Packet and session reads render their own rows. Avoid walking the old
  // lists on every status poll immediately before their new snapshots arrive.
  if(refreshRows){renderSessions();renderList();}
  renderProtectionPanelState();
  renderExitRequest();
  renderServiceRestart(s.ui_restart_request);
  restartNotices.ingest(s);
  renderConnectionResume();
  renderConnectPrompt();
  offerFirstConnection().catch(fail);
}
function storageLimitSettings(status) {
  const bytesPerMB=1_000_000;
  const min=Math.ceil((status.storage_limit_min_bytes??17*bytesPerMB)/bytesPerMB);
  const max=Math.floor((status.storage_limit_max_bytes??8590*bytesPerMB)/bytesPerMB);
  const size=status.max_storage_bytes??status.storage?.max_bytes??500*bytesPerMB;
  const value=Math.min(max,Math.max(min,Math.ceil(size/bytesPerMB)));
  return {value,min,max,toBackend:value=>Number(value)*bytesPerMB};
}
function fillSettings() {
  const s=state.status,p=s.profile;
  const storage=storageLimitSettings(s),storageInput=$("storage-limit");
  const sharingTab=$("sharing-tab-enabled");
  storageInput.min=storage.min;storageInput.max=storage.max;
  fillEntryPort();
  if(!settingsEditing) {
    storageInput.value=storage.value;
    $("start-on-login").checked=!!s.start_on_login;
    sharingTab.checked=s.sharing_tab_enabled===true;
    $("sharing-port").value=s.sharing_port??47846;
    $("exit-port").value=s.egress_port??47847;
  }
  storageInput.disabled=settingsSaving;
  renderRecordLimit(storageInput);
  for(const id of ["sharing-port","exit-port","sharing-tab-enabled"])$(id).disabled=settingsSaving;
  renderSharingTabSetting();
  $("start-on-login").disabled=settingsSaving||!s.start_on_login_supported;
  fillCapacityRetry();
  fillBadRequestRetry();
  fillProxySettings();
  fillImageTarget();
  $("startup-hint").textContent=t(s.start_on_login_supported?(s.startup_state_known===false?"无法读取开机启动状态，请重新保存设置":"登录 Windows 后自动启动"):"开机启动仅支持已安装的 Windows 版本");
  renderConnectionActions();
  renderCompressionMode();renderLanguageSelection();fillStorageDirectories();fillPacketProtection();fillZstdLevel();syncContextControls();
  updateSettingsSaveState(false);
}
function renderSharingTabSetting() {
  uiI18n.text($("sharing-tab-hint"),$("sharing-tab-enabled").checked
    ?"显示额度与网络共享页面":"隐藏额度与网络共享页面");
  renderSharingNavigation(state.status);
}
function selectedProxyMode() {
  return $("proxy-mode").querySelector("input:checked")?.value??"auto";
}
function proxySettingsDraft() {
  const mode=selectedProxyMode();
  return JSON.stringify(mode==="auto"?{mode}:{mode,address:$("proxy-address").value});
}
function fillProxySettings(force=false) {
  const s=state.status,proxy=s.proxy_settings;
  $("proxy-settings").hidden=!proxy;
  if(!proxy)return;
  if(!settingsEditing||force) {
    for(const input of $("proxy-mode").querySelectorAll("input"))input.checked=input.value===proxy.mode;
    $("proxy-address").value=proxy.manual.address;
  }
  const manual=selectedProxyMode()==="manual",detected=proxy.detected;
  $("proxy-manual").hidden=!manual;$("proxy-detected").hidden=manual;
  $("proxy-address-label").htmlFor=manual?"proxy-address":"proxy-detected-address";
  for(const input of $("proxy-mode").querySelectorAll("input"))input.disabled=settingsSaving;
  $("proxy-address").disabled=settingsSaving||!manual;
  const testing=$("proxy-test").getAttribute("aria-busy")==="true";
  $("proxy-test").disabled=settingsSaving||testing;$("proxy-test").textContent=t(testing?"测试中…":"测试");
  const scheme=s.profile?.upstream?.toLowerCase().startsWith("http://")?"http":"https";
  const value=detected[scheme]??detected.https??detected.http;
  const address=value?.invalid?t("代理地址无效"):value?.address||t("直接连接");
  $("proxy-detected-address").value=address;$("proxy-detected-address").dataset.hintOverflow=address;
  const warnings=[];
  if(detected.pac_url||detected.auto_discovery)warnings.push(t("检测到 PAC/自动发现。转发依照 HTTP/HTTPS 代理配置")+(detected.pac_url?" "+detected.pac_url:""));
  if(detected.unsupported_all_proxy)warnings.push(t("ALL_PROXY 未用于转发，请配置 HTTP/HTTPS 代理"));
  $("proxy-detection-warning").textContent=warnings.join(" · ");$("proxy-detection-warning").hidden=manual||!warnings.length;
}
function setProxyTestStatus(status="",elapsedMs) {
  const labels={ok:"已连通",rejected:"响应异常",failed:"连接失败",timeout:"测试超时",stale:"需重测",error:"测试失败"};
  const output=$("proxy-test-result");
  const elapsed=$("proxy-test-elapsed");
  const showElapsed=status==="ok"&&Number.isFinite(elapsedMs)&&elapsedMs>=0;
  output.classList.toggle("success",status==="ok");
  output.classList.toggle("error",Boolean(status)&&status!=="ok"&&status!=="stale");
  uiI18n.text($("proxy-test-state"),status?labels[status]??labels.error:"");
  elapsed.textContent=showElapsed?`${elapsedMs.toLocaleString()} ms`:"";
  elapsed.hidden=!showElapsed;
}
async function testProxySettings() {
  const button=$("proxy-test");
  if(settingsSaving||button.getAttribute("aria-busy")==="true")return;
  if(!$("proxy-address").reportValidity())return;
  const draft=proxySettingsDraft();
  button.setAttribute("aria-busy","true");
  setProxyTestStatus();
  fillProxySettings();
  let status,elapsedMs;
  try {
    const result=await api("/api/proxy-test",JSON.parse(draft),AbortSignal.timeout(15000));
    status=result.state??"error";
    elapsedMs=result.elapsed_ms;
  } catch(error) {
    status=error?.name==="TimeoutError"?"timeout":"error";
  } finally {
    button.setAttribute("aria-busy","false");
    fillProxySettings();
  }
  if($("settings-dialog").open)setProxyTestStatus(draft===proxySettingsDraft()?status:"stale",elapsedMs);
}
function fillImageTarget() {
  const s=state.status,toggle=$("image-compression-enabled"),input=$("webp-level");
  const lossy=$("image-lossy-compression"),imageLimit=$("image-direct-limit");
  if(!settingsEditing){
    toggle.checked=s.image_compression_enabled!==false;
    input.value=String(s.webp_level??3);
    lossy.checked=s.image_lossy_compression_enabled!==false;
  }
  if(!settingsEditing||!toggle.checked||!lossy.checked)imageLimit.value=s.image_direct_limit_bytes>0?s.image_direct_limit_bytes/1000:imageLimit.defaultValue;
  toggle.disabled=settingsSaving;
  $("webp-level-open").disabled=input.disabled=lossy.disabled=settingsSaving||!toggle.checked;
  imageLimit.disabled=lossy.disabled||!lossy.checked;
  $("webp-level-value").textContent=t("{level}级").replace("{level}",input.value);
  if($("webp-level-dialog").open){
    if(input.disabled)closeLevelPicker("webp");else renderLevelRows("webp");
  }
  const migration=$("image-migration-message");
  migration.hidden=!s.image_migration_error;
  migration.textContent=t(s.image_migration_error||"");
}
$("image-compression-enabled").addEventListener("change",fillImageTarget);
$("image-lossy-compression").addEventListener("change",fillImageTarget);
// python -m scripts.benchmark_webp: level, lossless % saved for code, tables,
// line charts and textures, then median ms across all samples.
const webpLevelEstimates=[
  [0, 39.69, -89.31, 34.66, -17.08, 42.9],
  [1, 83.21, 72.25, 51.55, 42.46, 89.9],
  [2, 83.21, 72.45, 52.69, 43.30, 94.7],
  [3, 83.21, 72.45, 53.61, 43.30, 99.0],
  [4, 83.21, 72.45, 51.55, 43.57, 98.9],
  [5, 83.21, 72.45, 53.87, 45.09, 202.5],
  [6, 83.21, 72.45, 51.55, 45.09, 96.7],
];
function fillZstdLevel() {
  const toggle=$("zstd-enabled"),input=$("zstd-level");
  if(!settingsEditing){
    toggle.checked=state.status.zstd_enabled!==false;
    input.value=String(state.status.zstd_level??16);
  }
  toggle.disabled=settingsSaving;
  $("zstd-level-open").disabled=input.disabled=settingsSaving||!toggle.checked;
  $("zstd-level-value").textContent=t("{level}级").replace("{level}",input.value);
  if($("zstd-level-dialog").open) {
    if(input.disabled)closeLevelPicker("zstd");else renderLevelRows("zstd");
  }
}
function renderLevelRows(codec) {
  const webp=codec==="webp",estimates=webp?webpLevelEstimates:zstdLevelEstimates;
  const selected=Number($(codec+"-level").value),digits=webp?[2,2,2,2,1]:[2,2,3];
  const rankedValues=digits.map((precision,column)=>
    [...new Set(estimates.map(row=>Number(row[column+1].toFixed(precision))))].sort((a,b)=>a-b));
  const estimateCell=(column,value)=>{
    const time=column===digits.length-1,formatted=value.toFixed(digits[column]);
    const values=rankedValues[column],rank=values.indexOf(Number(formatted));
    // Spread displayed ranks across the palette; equal displayed values share a color.
    const ratio=values.length===1?0.5:rank/(values.length-1);
    const quality=time?1-ratio:ratio;
    const text=time?formatted+" ms":(webp?"":"-")+formatted+"%";
    return el("td",`num zstd-quality zstd-quality-${Math.round(quality*21)}`,text);
  };
  $(codec+"-level-options").replaceChildren(...estimates.map(([level,...values])=>{
    const current=level===selected,row=el("tr",current?"selected":"");row.dataset.level=String(level);
    const cell=el("td"),button=el("button","zstd-level-option");button.type="button";
    button.setAttribute("aria-pressed",String(current));button.tabIndex=current?0:-1;
    const mark=el("span","zstd-level-check",current?"✓":"");mark.setAttribute("aria-hidden","true");
    button.append(mark,el("span","",t("{level}级").replace("{level}",level)));
    cell.append(button);row.append(cell,...digits.map((_,column)=>estimateCell(column,values[column])));
    return row;
  }));
}
function openLevelPicker(codec) {
  const dialog=$(codec+"-level-dialog"),trigger=$(codec+"-level-open");
  if(!$("settings-dialog").open||dialog.open||trigger.disabled)return;
  renderLevelRows(codec);dialog.showModal();trigger.setAttribute("aria-expanded","true");
  const selected=dialog.querySelector(".zstd-level-option[aria-pressed='true']");
  selected?.focus({preventScroll:true});selected?.scrollIntoView({block:"center"});
}
function closeLevelPicker(codec,restoreFocus=true) {
  const dialog=$(codec+"-level-dialog"),trigger=$(codec+"-level-open");
  if(dialog.open)dialog.close();
  trigger.setAttribute("aria-expanded","false");
  if(restoreFocus&&$("settings-dialog").open&&!trigger.disabled)trigger.focus({preventScroll:true});
}
function selectLevel(codec,value) {
  const input=$(codec+"-level"),level=Number(value);
  const estimates=codec==="webp"?webpLevelEstimates:zstdLevelEstimates;
  if(codec==="webp")fillImageTarget();else fillZstdLevel();
  if(input.disabled||!estimates.some(row=>row[0]===level))return;
  input.value=String(level);input.dispatchEvent(new Event("change",{bubbles:true}));
  closeLevelPicker(codec);
}
function navigateLevels(codec,event) {
  if(!["ArrowUp","ArrowDown","Home","End"].includes(event.key))return;
  const options=[...$(codec+"-level-options").querySelectorAll(".zstd-level-option")],index=options.indexOf(document.activeElement);
  if(index<0)return;
  event.preventDefault();
  const next=event.key==="Home"?0:event.key==="End"?options.length-1:Math.max(0,Math.min(options.length-1,index+(event.key==="ArrowDown"?1:-1)));
  options.forEach((option,i)=>option.tabIndex=i===next?0:-1);
  options[next].focus({preventScroll:true});options[next].scrollIntoView({block:"nearest"});
}
function bindLevelPicker(codec,refresh) {
  const dialog=$(codec+"-level-dialog"),trigger=$(codec+"-level-open");
  $(codec+"-level").addEventListener("change",refresh);
  trigger.addEventListener("click",()=>openLevelPicker(codec));
  $(codec+"-level-close").addEventListener("click",()=>closeLevelPicker(codec));
  $(codec+"-level-options").addEventListener("click",event=>{
    const row=event.target.closest("tr[data-level]");if(row)selectLevel(codec,row.dataset.level);
  });
  dialog.addEventListener("keydown",event=>navigateLevels(codec,event));
  dialog.addEventListener("cancel",event=>{event.preventDefault();closeLevelPicker(codec);});
  dialog.addEventListener("close",()=>trigger.setAttribute("aria-expanded","false"));
  dialog.addEventListener("click",event=>{
    const rect=dialog.getBoundingClientRect();
    if(event.target===dialog&&(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom))closeLevelPicker(codec);
  });
}
function renderLanguageSelection() {
  for(const button of document.querySelectorAll("#language-toggle button")) {
    button.setAttribute("aria-pressed",String(button.dataset.language===(settingsEditing?settingsLanguage:uiI18n.language)));
    button.disabled=settingsSaving;
  }
}
function renderThemeSelection() {
  const theme=uiAppearance.dark?"dark":"light";
  for(const option of $("ui-theme").querySelectorAll("input"))option.checked=option.value===theme;
}
function renderCompressionMode() {
  const s=state.status;if(!s)return;
  const connected=s.profile?.active===true;
  const unknown=typeof s.profile?.active!=="boolean"||!!s.profile?.config_error;
  const busy=compressionSaving||settingsSaving||exitSaving||connectSaving||connectChecking||!!linkSaving||connectionResumeBusy();
  for(const button of document.querySelectorAll("#request-compression button")) {
    const disconnect=button.dataset.compression==="disconnected";
    button.setAttribute("aria-pressed",String(!unknown&&(disconnect?!connected:connected)));
    const explain=!disconnect&&s.profile?.active===false&&s.profile.config_message;
    button.disabled=busy||(unknown&&!explain)||(disconnect?!connected:connected);
  }
  $("request-compression").setAttribute("aria-busy",String(busy));
  setText($("compression-hint"),t(connectionResumeBusy()?"正在检查接入配置…":unknown?"本机接入状态暂不可用。":
    connected?"由本软件管理 zstd 压缩，保留完整内容。":"直连原上游，由 Codex 管理原生压缩。"));
  $("compression-confirm-dialog").setAttribute("aria-busy",String(compressionSaving));
  for(const id of ["compression-confirm-cancel","compression-confirm-apply"])$(id).disabled=compressionSaving;
  setText($("compression-confirm-apply"),t(compressionTarget==="disconnected"?(compressionSaving?"正在取消接入…":"确认断开"):(compressionSaving?"正在切换…":"确认断开")));
  if(!connected&&!compressionSaving&&$("compression-confirm-dialog").open)cancelCompressionChange();
}
function requestCompressionChange(mode) {
  if(mode==="connected")return requestConnection("header");
  const s=state.status,dialog=$("compression-confirm-dialog");
  if(!s?.profile?.active||compressionSaving||settingsSaving||settingsOpening||settingsEditing||linkSaving||exitSaving||
    connectSaving||connectChecking||connectionResumeBusy()||document.querySelector("dialog[open]"))return;
  const disconnect=mode==="disconnected";
  if(!disconnect||s.profile.config_error)return;
  compressionTarget=mode;
  $("compression-confirm-title").textContent=t("取消接入");
  $("compression-confirm-description").textContent=t("断开后，本软件将停止转发、记录和优化本机的 Codex 请求。");
  $("compression-confirm-hint").textContent=t("重启 ChatGPT App 生效。");
  renderCompressionMode();
  $("compression-confirm-message").hidden=true;
  globalThis.InspectorConnectionControls?.hide();
  dialog.showModal();
}
function cancelCompressionChange() {
  if(compressionSaving)return;
  $("compression-confirm-dialog").close();compressionTarget=null;
}
async function confirmCompressionChange() {
  const s=state.status,mode=compressionTarget,disconnect=mode==="disconnected";
  if(!s||!s.profile?.active||compressionSaving||settingsSaving||linkSaving)return;
  if(!disconnect||s.profile.config_error)return;
  compressionSaving=true;compressionRevision++;renderConnectionActions();
  $("compression-confirm-message").hidden=true;
  try {
    const result=await applyLinkAction("restore");
    $("compression-confirm-dialog").close();compressionTarget=null;
    restartNotices.connection(result);
    renderStatus();
  } catch(error) {
    uiI18n.text($("compression-confirm-message"),error.message);
    $("compression-confirm-message").hidden=false;
  } finally {compressionSaving=false;compressionRevision++;renderConnectionActions();}
}
function connectionResumeBusy() {
  return ["pending","checking"].includes(state.status?.connection_resume?.state);
}
function rememberConnectionResume() {
  const event=state.status?.connection_resume;
  if(event?.id&&!connectionResumeBusy()) {
    connectionResumeSeen=event.id;
    try {localStorage.setItem("connection-resume-seen",event.id);}catch {}
  }
}
function renderConnectionResume() {
  const event=state.status?.connection_resume;
  if(!connectionResumeSeen)try {connectionResumeSeen=localStorage.getItem("connection-resume-seen")||"";}catch {}
  if(!event?.id||!["complete","attention"].includes(event.state))return;
  if(event.id===connectionResumeSeen)return;
  const result=event.result||{};
  if(result.changed||event.state==="attention"||result.restart_notice?.items?.length) {
    restartNotices.connection(result);
  }
  rememberConnectionResume();
}
function renderConnectPrompt() {
  const s=state.status;if(!s)return;
  const dialog=$("connect-confirm-dialog");
  if(s.ui_desktop&&s.ui_window_opened!==desktopOpenRevision) {
    desktopOpenRevision=s.ui_window_opened;
    exitFinished=false;
  }
  dialog.setAttribute("aria-busy",String(connectSaving));
  $("connect-confirm-cancel").disabled=connectSaving;
  $("connect-confirm-apply").disabled=connectSaving||!!dialog.dataset.blocked;
  setText($("connect-confirm-apply"),t(connectSaving?"正在接入…":dialog.dataset.switchRevision?"切换并接入":"确认接入"));
  if(dialog.open&&!connectSaving&&(s.profile?.active||connectSource==="startup"&&!firstRunContextCurrent()))cancelConnectPrompt();
}
function firstRunContextCurrent() {
  const s=state.status;
  return s.ui_window_opened===firstRunWindow&&!s.ui_exit_request&&!s.ui_restart_request&&!exitFinished;
}
async function offerFirstConnection() {
  const s=state.status;
  if(!s.ui_first_run_pending||firstRunWindow!==null||s.ui_exit_request||s.ui_restart_request||exitFinished||
    connectChecking||connectSaving||linkSaving||settingsOpening||settingsEditing||settingsSaving||compressionSaving||exitSaving||
    connectionResumeBusy()||document.querySelector("dialog[open]"))return;
  firstRunWindow=s.ui_window_opened;
  firstRunChecking=true;
  let result;
  try {result=await api("/api/first-run",{});}
  finally {firstRunChecking=false;}
  if(result.show&&firstRunContextCurrent())await requestConnection("startup");
}
async function requestConnection(source="header") {
  const s=state.status,dialog=$("connect-confirm-dialog");
  if(s?.profile?.active!==false||firstRunChecking||connectSaving||connectChecking||linkSaving||settingsSaving||
    settingsOpening||compressionSaving||exitSaving||connectionResumeBusy()||document.querySelector("dialog[open]"))return;
  if(settingsEditing)return;
  connectChecking=true;renderConnectionActions();
  try {await refreshStatus();}
  finally {connectChecking=false;renderConnectionActions();}
  const current=state.status;
  if(current.profile?.active!==false||current.ui_exit_request||current.ui_restart_request||exitSaving||exitFinished||
    (source==="startup"&&!firstRunContextCurrent())||document.querySelector("dialog[open]"))return;
  connectSource=source;
  const change=current.profile.native_switch,blocked=!!current.profile.config_error;
  dialog.dataset.switchRevision=change?.revision||"";
  dialog.dataset.blocked=blocked?"1":"";
  $("connect-confirm-description").textContent=change?t(change.target==="api"?
    "当前服务配置不支持接入。将备份配置，把本机默认服务切换到 OpenAI API，使用本机 API 凭据计费。断开时恢复原选择。":
    "当前服务配置不支持接入。将备份配置，把本机默认服务切换到 OpenAI，使用本机 ChatGPT 账号。断开时恢复原选择。"):
    t("接入后，本软件将转发、记录和优化本机的 Codex 请求。");
  $("connect-confirm-cancel").textContent=t(source==="startup"?"暂不接入":"取消");
  $("connect-confirm-hint").hidden=blocked;
  $("connect-confirm-hint").textContent=(current.loopback_proxy_repair_supported?t("接入时自动检查并补齐本机代理例外。"):"")+t("接入后关闭原生压缩，由本软件管理 zstd。配置变更后需重启 ChatGPT App。");
  $("connect-confirm-message").hidden=!blocked;
  if(blocked)$("connect-confirm-message").textContent=t(current.profile.config_message||"无法读取 Codex 配置。");
  renderConnectPrompt();
  globalThis.InspectorConnectionControls?.hide();
  dialog.showModal();
}
function cancelConnectPrompt() {
  if(connectSaving)return;
  $("connect-confirm-dialog").close();connectSource=null;
}
async function confirmConnection() {
  if(connectSaving||!connectSource||$("connect-confirm-dialog").dataset.blocked)return;
  connectSaving=true;renderConnectionActions();renderConnectPrompt();
  $("connect-confirm-message").hidden=true;
  try {
    const result=await linkAction("activate");
    if(!state.status.profile.active)throw Error("接入未完成，请检查 Codex 配置后重试。");
    $("connect-confirm-dialog").close();connectSource=null;
    restartNotices.connection(result);
  } catch(error) {
    uiI18n.text($("connect-confirm-message"),error.message);$("connect-confirm-message").hidden=false;
  } finally {connectSaving=false;renderConnectionActions();renderConnectPrompt();}
}
function renderExitRequest() {
  const s=state.status,dialog=$("exit-confirm-dialog");
  if(!s||exitFinished||serviceRestartSaving||$("service-restart-dialog").open)return;
  const id=s.ui_exit_request;
  if(!id) {
    if(!exitSaving){exitRequest=null;if(dialog.open)dialog.close();}
    return;
  }
  if(settingsSaving||settingsOpening||compressionSaving||linkSaving||$("compression-confirm-dialog").open)return;
  if(connectSaving)return;
  if($("connect-confirm-dialog").open)cancelConnectPrompt();
  const fresh=exitRequest!==id;
  exitRequest=id;
  const p=s.profile||{},unknown=typeof p.active!=="boolean"||!!(p.config_error||s.provider_sync_error),connected=!!p.active;
  $("exit-confirm-description").textContent=t(unknown?"无法确认当前接入状态。退出后中转服务将停止，仍使用此出口的 Codex 将无法发送请求。":connected?
    "当前仍处于接入状态。退出后中转服务将停止，Codex 将无法通过当前出口发送请求。":
    "当前为“断开”状态，退出将停止中转服务。");
  $("exit-confirm-hint").textContent=t(connected||unknown?
    "建议选择“切换并退出”，恢复原出口后重启 ChatGPT App。直接退出会保留接入配置，下次使用前需重新打开本程序。":
    "如刚切换为“断开”，请重启 ChatGPT App 使原出口生效。");
  dialog.setAttribute("aria-busy",String(exitSaving));
  for(const key of ["cancel","direct","restore"])$("exit-confirm-"+key).disabled=exitSaving;
  $("exit-confirm-restore").disabled=exitSaving||unknown||connected&&!p.can_restore;
  $("exit-confirm-restore").dataset.hint=unknown||connected&&!p.can_restore?t("无法自动恢复原出口，请检查接入配置。"):"";
  if(fresh)$("exit-confirm-message").hidden=true;
  if(fresh&&!connected&&!unknown){confirmExit("disconnected");return;}
  if(!dialog.open)dialog.showModal();
}
async function confirmExit(which) {
  if(!exitRequest||exitSaving||exitFinished)return;
  if(which==="restore"&&$("exit-confirm-restore").disabled)return;
  exitSaving=true;exitRevision++;renderConnectionActions();renderExitRequest();
  $("exit-confirm-message").hidden=true;
  try {
    const result=await api("/api/exit",{request_id:exitRequest,action:which});
    if(which==="cancel"?!result.cancelled:!result.stopped)throw Error("退出未完成，请稍后重试。");
    exitFinished=which!=="cancel";
    state.status.ui_exit_request=null;exitRequest=null;$("exit-confirm-dialog").close();
  } catch(error) {
    uiI18n.text($("exit-confirm-message"),error.message);$("exit-confirm-message").hidden=false;
    if(!$("exit-confirm-dialog").open)$("exit-confirm-dialog").showModal();
  } finally {
    exitSaving=false;exitRevision++;renderConnectionActions();renderExitRequest();
    if(!exitFinished)try{await refreshStatus();}catch(_){}
  }
}
function renderServiceRestart(request=serviceRestartRequest) {
  const dialog=$("service-restart-dialog");
  if(!request) {
    if(!serviceRestartSaving){serviceRestartRequest=null;if(dialog.open)dialog.close();}
    return;
  }
  if(settingsSaving||settingsOpening||compressionSaving||linkSaving||connectSaving||exitSaving||$("exit-confirm-dialog").open)return;
  if($("connect-confirm-dialog").open)cancelConnectPrompt();
  const fresh=serviceRestartRequest?.id!==request.id;
  serviceRestartRequest=request;
  dialog.setAttribute("aria-busy",String(serviceRestartSaving));
  $("service-restart-cancel").disabled=serviceRestartSaving;
  $("service-restart-apply").disabled=serviceRestartSaving||!!request.error;
  uiI18n.text($("service-restart-apply"),serviceRestartSaving&&serviceRestartAction==="restart"?"正在重启…":"重启服务");
  if(request.error){uiI18n.text($("service-restart-message"),request.error);$("service-restart-message").hidden=false;}
  else if(fresh)$("service-restart-message").hidden=true;
  if(!dialog.open)dialog.showModal();
}
async function confirmServiceRestart(action) {
  if(!serviceRestartRequest||serviceRestartSaving||action==="restart"&&serviceRestartRequest.error)return;
  serviceRestartSaving=true;serviceRestartAction=action;serviceRestartRevision++;renderServiceRestart();
  $("service-restart-message").hidden=true;
  try {
    const result=await api("/api/service-restart",{request_id:serviceRestartRequest.id,action});
    if(action==="cancel"?!result.cancelled:!result.restarting)throw Error("未能确认服务重启，请稍后重试。");
    if(state.status)state.status.ui_restart_request=null;
    serviceRestartRequest=null;$("service-restart-dialog").close();
  } catch(error) {
    uiI18n.text($("service-restart-message"),error.message);$("service-restart-message").hidden=false;
  } finally {serviceRestartSaving=false;serviceRestartAction="";serviceRestartRevision++;renderServiceRestart();}
}
function storageDirectoryBytes(value) {
  return new TextEncoder().encode(value).length;
}
function storageDirectoryLengthError(value) {
  const limit=state.status?.storage_dir_max_bytes;
  return Number.isInteger(limit)&&storageDirectoryBytes(value)>limit
    ?t("数据目录最多 {limit} 个 UTF-8 字节，请缩短路径。").replace("{limit}",limit):"";
}
function bindStorageDirectoryLimit(input) {
  let previous=input.value,start=0,end=0;
  function remember() {
    previous=input.value;start=input.selectionStart;end=input.selectionEnd;
  }
  function check(event) {
    if(event.isComposing) {
      event.stopPropagation();
      return;
    }
    const error=storageDirectoryLengthError(input.value);
    // An existing longer path can be shortened in more than one edit.
    if(error&&storageDirectoryBytes(input.value)>=storageDirectoryBytes(previous)) {
      input.value=previous;
      input.setSelectionRange(start,end);
      event.stopPropagation();
      setSettingsMessage(error,true);
      return;
    }
    input.setCustomValidity("");
    remember();
    if(event.type==="compositionend")updateSettingsSaveState();
  }
  input.addEventListener("focus",remember);
  input.addEventListener("beforeinput",event=>{if(!event.isComposing)remember();});
  input.addEventListener("compositionstart",remember);
  input.addEventListener("compositionend",check);
  input.addEventListener("input",check);
}
function fillStorageDirectories() {
  const s=state.status,input=$("storage-dir");
  if(!settingsEditing) {
    input.value=s.storage_dir||s.data_dir||"";
    input.setCustomValidity("");
  }
  input.placeholder=s.data_dir||"";
  input.disabled=settingsSaving;
  $("storage-paths-hint").hidden=!s.storage_paths_pending;
  $("storage-paths-hint").textContent=s.storage_paths_pending?t("目录已保存，重启本软件后生效，原目录数据保留"):"";
  fillDirectoryOpenButtons();
}
let serverList=null;
function resetServerTargets() {
  serverList?.request?.abort();
  serverList={rows:new Map(),ready:false,request:null};
  $("server-empty").hidden=true;
  serverFeedback("");serverBusy(false);
}
function serverFeedback(message,error=false) {
  const node=$("server-targets-message");
  node.hidden=!message;node.textContent=message;node.className="help "+(error?"error":"muted");
}
function serverBusy(busy) {
  $("server-detect").disabled=busy;
  $("server-detect").setAttribute("aria-busy",String(busy));
  if(serverList.rows.size)refreshServerCards();
}
async function detectServers() {
  const list=serverList;
  if(!list||list.request||!settingsEditing||settingsSaving)return;
  const request=list.request=new AbortController();
  serverBusy(true);serverFeedback("");updateSettingsSaveState(false);
  try {
    await loadSettingsTargets(request.signal,true);
  } finally {
    if(!request.signal.aborted&&list===serverList){
      list.request=null;serverBusy(false);updateSettingsSaveState(false);
    }
  }
}
function serverItemState(card,device) {
  const {name,state,busy,reload_required:reload,action}=device;
  const connected=state==="connected";
  card.setAttribute("aria-busy",String(!!busy));
  if(busy){
    const progress={activate:"正在接入…",restore:"正在断开…",reconnect:"正在重新连接…"};
    card.setAttribute("aria-description",t(progress[action]||"正在检查…"));
  }else card.removeAttribute("aria-description");
  // Each device has a full-width feedback row immediately after its controls.
  const issue=card.nextElementSibling;
  const error=device.error||device.codex_reconnect?.error||(state==="error"&&"接入异常");
  const detail=[device.image_storage?.error,!busy&&error].filter(Boolean);
  setText(issue.cells[0],[...new Set(detail)].map(t).join(" · "));
  issue.hidden=!issue.textContent;
  const field=card.querySelector("input");
  if(issue.hidden)field.removeAttribute("aria-describedby");
  else field.setAttribute("aria-describedby",issue.id);
  const actions=card.querySelector(".server-actions");
  const blocked=!!busy||settingsSaving||!!serverList?.request;
  const labels=uiI18n.language==="en"
    ?{activate:"Connect",restore:"Disconnect"}
    :{activate:"接入",restore:"断开"};
  for(const button of actions.querySelectorAll(".connection-device-actions button")){
    const key=button.dataset.action;
    const selected=!device.error&&state===(key==="activate"?"connected":"disconnected");
    button.setAttribute("aria-pressed",String(selected));
    button.setAttribute("aria-label",labels[key]+" · "+name);
    button.disabled=blocked||selected;
  }
  const reconnect=actions.querySelector('[data-action="reconnect"]');
  reconnect.disabled=blocked||!(connected||reload);
  reconnect.setAttribute("aria-label",t("重连")+" · "+name);
  reconnectHints.render(reconnect,device);
}
function refreshServerCards() {
  for(const card of $("linux-storage-targets").querySelectorAll(".server-device")){
    setText(card.querySelector("label"),t("数据目录"));
    const device=serverList?.rows.get(card.dataset.deviceId);
    if(device)serverItemState(card,device);
  }
}
function syncServerStates(current) {
  const list=serverList;
  if(!settingsEditing||!list?.ready||list.request)return;
  if(current.length!==list.rows.size||current.some(row=>list.rows.get(row.id)?.name!==row.name)){
    renderLinuxStorageTargets({targets:current},linuxStorageDraft());
    updateSettingsSaveState(false);
    return;
  }
  // A status refresh must not replace the user's directory inputs.
  for(const row of current)list.rows.set(row.id,row);
  refreshServerCards();
}
async function serverAction(id,action) {
  const list=serverList,device=list?.rows.get(id);
  if(!device||device.busy||settingsSaving||list.request)return;
  serverFeedback("");
  try {await globalThis.InspectorConnectionControls.confirm(action,id,true);}
  catch(error){if(serverList===list)serverFeedback(t(error.message),true);}
}
function renderLinuxStorageTargets(remote,values=state.status.linux_data_directories) {
  const targets=new Map((remote?.targets||[]).filter(row=>row.kind==="ssh").map(row=>[row.id,row]));
  if(serverList)serverList.rows=targets;
  const list=$("linux-storage-targets"),rows=[];
  list.hidden=!targets.size;
  $("server-empty").hidden=targets.size>0||!!remote?.error;
  for(const [identity,device] of targets) {
    const {name,image_storage:storage}=device;
    const row=$("server-item").content.cloneNode(true);
    const card=row.querySelector(".server-device"),title=row.querySelector(".server-name");
    card.dataset.deviceId=identity;
    title.id="server-name-"+rows.length;title.textContent=name;
    const toggle=card.querySelector(".connection-device-actions");
    toggle.setAttribute("aria-labelledby",title.id);
    for(const button of toggle.children){
      const local=$(button.dataset.action==="activate"?"compression-connect":"compression-disconnect");
      button.append(local.querySelector("svg").cloneNode(true));
    }
    const input=row.querySelector("input"),label=row.querySelector("label");
    input.id="linux-data-dir-"+rows.length;input.name=input.id;label.htmlFor=input.id;
    label.id=input.id+"-label";label.textContent=t("数据目录");
    input.setAttribute("aria-labelledby",title.id+" "+label.id);
    row.querySelector(".server-error").id=input.id+"-message";
    input.dataset.linuxStorageTarget=identity;
    input.placeholder=storage?.data_dir===""&&storage.directory?.endsWith("/images")
      ? storage.directory.slice(0,-"/images".length)||"/"
      : "~/.cache/codex-request-optimizer";
    input.value=values?.[identity]||"";
    bindStorageDirectoryLimit(input);
    serverItemState(card,device);
    for(const button of row.querySelectorAll(".server-actions button"))
      button.addEventListener("click",()=>serverAction(identity,button.dataset.action));
    rows.push(row);
  }
  list.replaceChildren(...rows);
}
function linuxStorageDraft({forSave=false}={}) {
  // Compare edits with the opened draft, but apply only edited paths to the latest status.
  const current=state.status.linux_data_directories||{};
  const original=settingsBaseline?JSON.parse(settingsBaseline.linux_data_directories):current;
  const values=new Map(Object.entries(forSave?current:original));
  for(const input of $("linux-storage-targets").querySelectorAll("input")) {
    const value=input.value.trim(),key=input.dataset.linuxStorageTarget;
    if(forSave&&value===(original[key]??""))continue;
    if(value)values.set(key,value);
    else values.delete(key);
  }
  return Object.fromEntries([...values].sort(([a],[b])=>a.localeCompare(b)));
}
function fillDirectoryOpenButtons() {
  $("storage-dir-open").disabled=settingsSaving||!state.status.open_directory_supported||directoryOpening.has("storage-dir");
}
async function openLogDirectory() {
  const s=state.status;
  await api("/api/open-directory",{path:s?.active_log_dir||s?.log_dir||s?.data_dir||""});
}
async function openSettingsDirectory(id) {
  if(settingsSaving||!state.status.open_directory_supported||directoryOpening.has(id))return;
  const input=$(id),path=input.value.trim()||input.placeholder;
  directoryOpening.add(id);fillDirectoryOpenButtons();setSettingsMessage("");
  try {await api("/api/open-directory",{path});}
  catch(error) {setSettingsMessage(error.message,true);}
  finally {directoryOpening.delete(id);fillDirectoryOpenButtons();}
}
function fillEntryPort() {
  const s=state.status,port=s.entry_port,supported=!!port;
  if(!settingsEditing)$("entry-port").value=port?.configured_port??port?.current_port??s.relay_port??47844;
  $("entry-port").disabled=settingsSaving||!supported;
  renderEntryPortStatus();
}
function renderEntryPortStatus() {
  const s=state.status;if(!s)return;
  const port=s.entry_port,node=$("link-status"),supported=!!port;
  let label="未接管",kind="inactive";
  if(!supported)label="入口端口暂不可用。";
  else if(port.error){label=port.error;kind="error";}
  else if(s.profile?.config_error||s.provider_sync_error){label="无法读取 Codex 配置。";kind="error";}
  else if(settingsEditing&&settingsBaseline&&$("entry-port").value!==settingsBaseline.entry_port){label="未保存";kind="unsaved";}
  else if(port.pending){label="先重启优化器，再重启 ChatGPT App";kind="pending";}
  else if(s.profile?.active){label="";kind="active";}
  node.textContent=t(label);node.dataset.state=kind;node.hidden=!label;
  node.dataset.hint=supported&&port.pending
    ?t("当前端口：{port}").replace("{port}",port.current_port)+" · "+t("待生效端口：{port}").replace("{port}",port.configured_port):"";
}
function contextMessage(text,error=false) { const node=$("context-message");uiI18n.text(node,text);node.className="help"+(error?" error":"");node.hidden=!node.textContent; }
function syncContextControls() {
  const unavailable=settingsSaving||!contextSettings;
  $("context-defaults-open").disabled=unavailable;
  for(const key of ["context","compact"]) {
    const toggle=$(key+"-custom");
    toggle.disabled=unavailable;
    $(key+"-tokens").disabled=unavailable||!toggle.checked;
  }
  renderContextPlaceholders();
}
function fillContextSettings(data,initialize=false) {
  contextSettings=data;
  if(initialize)setSessionContext(data);
  const maximum=data.max_context_tokens/1000;
  for(const [key,value] of [["context",data.context_tokens],["compact",data.compact_tokens]]) {
    const input=$(key+"-tokens");
    input.max=String(maximum);
    if(!settingsEditing||initialize) {
      $(key+"-custom").checked=value!=null;
      input.value=value==null?"":String(value/1000);
      if(value!=null)contextCustomValues.set(key,input.value);
      if(initialize)settingsBaseline[key+"_tokens"]=value==null?null:input.value;
    }
  }
  syncContextControls();
}
function fillCapacityRetry() {
  const s=state.status,enabled=$("capacity-retry"),count=$("capacity-retry-count"),delay=$("capacity-retry-delay");
  if(!settingsEditing) {
    enabled.checked=!!s.capacity_retry_enabled;
    count.value=s.capacity_retry_max_retries??15;
    delay.value=s.capacity_retry_delay_seconds??30;
  }
  enabled.disabled=settingsSaving;
  count.disabled=delay.disabled=settingsSaving||!enabled.checked;
}
$("capacity-retry").addEventListener("change",fillCapacityRetry);
function fillBadRequestRetry() {
  const s=state.status,enabled=$("bad-request-retry"),count=$("bad-request-retry-count");
  if(!settingsEditing){enabled.checked=!!s.bad_request_retry_enabled;count.value=s.bad_request_retry_max_retries??3;}
  enabled.disabled=settingsSaving;
  count.disabled=enabled.disabled||!enabled.checked;
}
$("bad-request-retry").addEventListener("change",fillBadRequestRetry);
function renderContextPlaceholders() {
  for(const key of ["context","compact"])$(key+"-tokens").placeholder=$(key+"-custom").checked?"":t("默认");
}
async function loadContextSettings(signal) {
  contextMessage("");contextSettings=null;syncContextControls();
  try {
    const data=await api("/api/context-settings",undefined,signal);
    if(!signal.aborted)fillContextSettings(data,true);
  } catch(error) {
    if(!signal.aborted)contextMessage(()=>t("上下文配置读取失败：")+t(error.message),true);
  }
}
function openContextDefaults() {
  const dialog=$("context-defaults-dialog"),scroll=$("context-defaults-scroll");
  const defaults=contextSettings?.model_defaults;
  const models=Array.isArray(defaults)?defaults:[];
  const format=tokens=>Number.isSafeInteger(tokens)?nf.format(tokens/1000):"—";
  $("context-defaults-rows").replaceChildren(...models.map(model=>{
    const row=el("tr"),name=el("th","",model.model);
    name.scope="row";
    row.append(name,el("td","num",format(model.context_tokens)),el("td","num",format(model.compact_tokens)));
    return row;
  }));
  const message=$("context-defaults-message");
  scroll.hidden=!models.length;
  message.hidden=!!models.length;
  if(message.hidden)uiI18n.text(message,"");
  else uiI18n.text(message,"暂未读取到本机模型默认值");
  dialog.showModal();
  scroll.scrollTop=0;
}
$("context-defaults-open").addEventListener("click",openContextDefaults);
for(const key of ["context","compact"]) {
  const input=$(key+"-tokens"),toggle=$(key+"-custom");
  input.addEventListener("input",()=>contextMessage(""));
  toggle.addEventListener("change",()=>{
    if(toggle.checked)input.value=contextCustomValues.get(key)||"";
    else {
      if(input.value&&input.validity.valid)contextCustomValues.set(key,input.value);
      input.value="";
    }
    syncContextControls();contextMessage("");
  });
}
let updateStatus=null, updateBusy=false, updateAction="";
let updateRevision=0,updateStatusLoading=false;
function readSettingsDraft() {
  const sizeProtection=$("packet-size-protection").checked;
  const draft={
    entry_port:$("entry-port").value,
    proxy_settings:state.status.proxy_settings?proxySettingsDraft():"",
    sharing_port:$("sharing-port").value,
    egress_port:$("exit-port").value,
    zstd_level:$("zstd-level").value,
    packet_size_protection_enabled:sizeProtection,
    zstd_enabled:$("zstd-enabled").checked,
    budget:$("budget").value,
    start_on_login:$("start-on-login").checked,
    sharing_tab_enabled:$("sharing-tab-enabled").checked,
    capacity_retry_enabled:$("capacity-retry").checked,
    capacity_retry_max_retries:$("capacity-retry-count").value,
    capacity_retry_delay_seconds:$("capacity-retry-delay").value,
    bad_request_retry_enabled:$("bad-request-retry").checked,
    bad_request_retry_max_retries:$("bad-request-retry-count").value,
    image_compression_enabled:$("image-compression-enabled").checked,
    webp_level:$("webp-level").value,
    image_lossy_compression_enabled:$("image-lossy-compression").checked,
    image_direct_limit_bytes:$("image-direct-limit").value,
    storage_dir:$("storage-dir").value,
    linux_data_directories:state.status.linux_data_directories?JSON.stringify(linuxStorageDraft()):"{}",
    max_storage_mb:$("storage-limit").value,
    language:settingsLanguage??uiI18n.language,
    theme:uiAppearance.activeTheme
  };
  if(settingsBaseline&&(!draft.image_compression_enabled||!draft.image_lossy_compression_enabled))draft.image_direct_limit_bytes=settingsBaseline.image_direct_limit_bytes;
  if(settingsBaseline&&!draft.packet_size_protection_enabled)draft.budget=settingsBaseline.budget;
  if(settingsBaseline&&!draft.capacity_retry_enabled) {
    draft.capacity_retry_max_retries=settingsBaseline.capacity_retry_max_retries;
    draft.capacity_retry_delay_seconds=settingsBaseline.capacity_retry_delay_seconds;
  }
  if(settingsBaseline&&!draft.bad_request_retry_enabled)draft.bad_request_retry_max_retries=settingsBaseline.bad_request_retry_max_retries;
  for(const key of ["context","compact"])draft[key+"_tokens"]=$(key+"-custom").checked?$(key+"-tokens").value:null;
  return draft;
}
function changedSettings(draft=readSettingsDraft()) {
  return settingsBaseline?Object.keys(draft).filter(key=>draft[key]!==settingsBaseline[key]):[];
}
function setSettingsMessage(text,error=false) {
  const node=$("settings-message");uiI18n.text(node,text);node.className="help "+(error?"error":"muted");
}
function renderSettingsSaveProgress() {
  $("settings-save").setAttribute("aria-busy",String(settingsSaving));
  $("settings-save-label").textContent=t(settingsSaving?"保存中":"保存");
}
function updateSettingsSaveState(clearMessage=true) {
  const changed=new Set(settingsEditing?changedSettings():[]),dirty=changed.size>0;
  const dialog=$("settings-dialog");
  const directories=changed.has("linux_data_directories")?JSON.parse(settingsBaseline.linux_data_directories):null;
  for(const node of dialog.querySelectorAll("[data-settings-field]")){
    const target=node.dataset.linuxStorageTarget;
    node.classList.toggle("settings-dirty",changed.has(node.dataset.settingsField)&&
      (!target||node.value.trim()!==(directories?.[target]||"")));
  }
  renderSettingsTabMarkers(dialog);
  const canSave=dirty;
  $("settings-save").disabled=settingsSaving||!!linkSaving||!canSave||!!serverList?.request;
  $("settings-restore").disabled=settingsSaving||!dirty;$("settings-close").disabled=settingsSaving;
  if(clearMessage&&settingsEditing&&!settingsSaving)setSettingsMessage(dirty?"有未保存的修改":"");
  if(state.status)renderEntryPortStatus();
}
function finishSettingsSave() {
  restartNotices.ingest();
  closeSettings();
}
async function saveSettings() {
  if(!settingsEditing||settingsSaving||linkSaving||!settingsBaseline||serverList?.request)return;
  const draft=readSettingsDraft(),changed=new Set(changedSettings(draft)),s=state.status;
  if(!changed.size)return;
  if(["image_compression_enabled","webp_level"].some(key=>changed.has(key)&&!(key in s))){
    setSettingsMessage("请先升级优化器后台，再保存图片压缩开关或 WebP 等级。",true);
    return;
  }
  for(const input of $("settings-dialog").querySelectorAll(".settings-content input:not(:disabled)")) {
    const target=input.dataset.linuxStorageTarget;
    if(input.id==="storage-dir"&&changed.has("storage_dir"))
      input.setCustomValidity(storageDirectoryLengthError(input.value));
    if(target&&changed.has("linux_data_directories")) {
      const value=input.value.trim(),previous=s.linux_data_directories?.[target];
      const valid=!value||value===previous||(value.startsWith("/")&&!/[\u0000-\u001f\\]/.test(value));
      const lengthError=value===previous?"":storageDirectoryLengthError(input.value);
      input.setCustomValidity(valid?lengthError:"数据目录须为 Linux 绝对路径。");
    }
    if(!input.reportValidity())return;
  }
  const storage=storageLimitSettings(s);
  const entries=[
    ["zstd_level","zstd_level",Number(draft.zstd_level)],
    ["sharing_port","sharing_port",Number(draft.sharing_port)],
    ["egress_port","egress_port",Number(draft.egress_port)],
    ["packet_size_protection_enabled","packet_size_protection_enabled",draft.packet_size_protection_enabled],
    ["zstd_enabled","zstd_enabled",draft.zstd_enabled],
    ["budget","budget_bytes",Math.round(Number(draft.budget)*1000)],
    ["start_on_login","start_on_login",draft.start_on_login,s.start_on_login_supported],
    ["sharing_tab_enabled","sharing_tab_enabled",draft.sharing_tab_enabled],
    ["capacity_retry_enabled","capacity_retry_enabled",draft.capacity_retry_enabled],
    ["capacity_retry_max_retries","capacity_retry_max_retries",Number(draft.capacity_retry_max_retries)],
    ["capacity_retry_delay_seconds","capacity_retry_delay_seconds",Number(draft.capacity_retry_delay_seconds)],
    ["bad_request_retry_enabled","bad_request_retry_enabled",draft.bad_request_retry_enabled],
    ["bad_request_retry_max_retries","bad_request_retry_max_retries",Number(draft.bad_request_retry_max_retries)],
    ["image_compression_enabled","image_compression_enabled",draft.image_compression_enabled],
    ["webp_level","webp_level",Number(draft.webp_level)],
    ["image_lossy_compression_enabled","image_lossy_compression_enabled",draft.image_lossy_compression_enabled],
    ["image_direct_limit_bytes","image_direct_limit_bytes",Math.round(Number(draft.image_direct_limit_bytes)*1000)],
    ["storage_dir","storage_dir",draft.storage_dir===s.data_dir?"":draft.storage_dir],
    ["linux_data_directories","linux_data_directories",s.linux_data_directories&&linuxStorageDraft({forSave:true}),!!s.linux_data_directories],
    ["max_storage_mb","max_storage_bytes",storage.toBackend(draft.max_storage_mb)]
  ].filter(([field,,,supported=true])=>supported&&changed.has(field));
  const contextChanged=contextSettings&&["context_tokens","compact_tokens"].some(key=>changed.has(key));
  const portChanged=s.entry_port&&changed.has("entry_port");
  const proxyChanged=s.proxy_settings&&changed.has("proxy_settings");
  const steps=[];
  if(proxyChanged)steps.push(async()=>{
    state.status.proxy_settings=await api("/api/proxy-settings",JSON.parse(draft.proxy_settings));
    fillProxySettings(true);
    settingsBaseline.proxy_settings=proxySettingsDraft();
  });
  if(entries.length)steps.push(async()=>{
    const values=Object.fromEntries(entries.map(([,key,value])=>[key,value]));
    const result=await api("/api/settings",values);
    state.status={...state.status,...result};
    restartNotices.ingest();
    if(entries.some(([field])=>["capacity_retry_enabled","capacity_retry_max_retries","linux_data_directories"].includes(field)))
      globalThis.InspectorConnectionControls?.poll?.();
    for(const [field] of entries)settingsBaseline[field]=draft[field];
  });
  if(contextChanged)steps.push(async()=>{
    const values=Object.fromEntries(["context_tokens","compact_tokens"].map(key=>[key,draft[key]===null?null:Math.round(Number(draft[key])*1000)]));
    contextSettings=await api("/api/context-settings",values);
    setSessionContext(contextSettings);
    restartNotices.adopt(contextSettings.restart_notice);
    settingsBaseline.context_tokens=draft.context_tokens;settingsBaseline.compact_tokens=draft.compact_tokens;
  });
  if(portChanged)steps.push(async()=>{
    state.status.entry_port=await api("/api/entry-port",{port:Number(draft.entry_port)});
    restartNotices.adopt(state.status.entry_port.restart_notice);
    settingsBaseline.entry_port=draft.entry_port;
  });
  if(changed.has("language"))steps.push(async()=>{
    const result=await api("/api/settings",{ui_language:draft.language});
    if(result.ui_language!==draft.language)throw Error("语言设置未保存，请重试。");
    state.status={...state.status,...result};
    try {await setInterfaceLanguage(draft.language);}
    finally {if(uiI18n.language===draft.language)settingsBaseline.language=draft.language;}
  });
  if(changed.has("theme"))steps.push(async()=>{
    const result=await api("/api/appearance",{theme:draft.theme});
    if(result.theme!==draft.theme)throw Error("界面主题未保存，请重试。");
    uiAppearance.setTheme(draft.theme);
    settingsBaseline.theme=draft.theme;
  });
  const controls=new Map([...$("settings-dialog").querySelectorAll("input,select,button")].map(node=>[node,node.disabled]));
  let saved=0,error=null;
  settingsSaving=true;settingsRevision++;
  $("linux-storage-targets").inert=true;
  for(const node of controls.keys())node.disabled=true;
  $("settings-dialog").setAttribute("aria-busy","true");renderSettingsSaveProgress();
  try {
    for(const apply of steps) {
      const progress=steps.length>1?` ${saved}/${steps.length}`:"";
      setSettingsMessage(()=>t("正在保存设置…")+progress);
      await apply();
      saved++;
    }
    if(changedSettings().length)throw Error("有未保存的修改");
  } catch(failure) {error=failure;}
  finally {
    settingsSaving=false;settingsRevision++;
    $("linux-storage-targets").inert=false;
    for(const [node,disabled] of controls)if(node.isConnected)node.disabled=disabled;
    $("settings-dialog").setAttribute("aria-busy","false");
    renderSettingsSaveProgress();
    fillSettings();renderUpdates();renderStatus();updateSettingsSaveState(false);
    if(s.linux_data_directories)refreshServerCards();
    if(error)setSettingsMessage(()=>t(saved?"部分设置已保存，剩余修改未保存：":"保存失败：")+t(error.message),true);
    else finishSettingsSave();
  }
}
function renderUpdates({animate=true}={}) {
  const u=updateStatus;
  const supported=u?.supported!==false&&state.status?.updates_supported!==false;
  renderUpdateDot(supported);
  const version=$("updates-versions");
  const before=animate&&$("settings-dialog").open&&!document.hidden&&motionEnabled()?version.getBoundingClientRect():null;
  const currentVersion=u?.current_version||state.status?.version;
  const versionLink=(button,value)=>{
    setText(button,value||"");
    button.disabled=settingsSaving||!value;
    if(value)button.setAttribute("aria-label",t("查看 {version} 的更新内容").replace("{version}",value));
    else button.removeAttribute("aria-label");
  };
  versionLink(version,currentVersion);
  const displayedState=updateAction==="check"?"checking":updateAction==="install"?"downloading":u?.state;
  const checking=displayedState==="checking",installing=["downloading","upgrading"].includes(displayedState);
  const busy=checking||installing,available=displayedState==="available";
  const cancelling=installing&&(updateAction==="cancel"||u?.cancelling);
  const canStop=!!(supported&&installing&&!updateBusy&&!cancelling&&u?.cancel_id);
  const stopped=available&&!!updateStoppedTimer;
  const cachedUpdate=checking&&!updateBusy&&u?.periodic_check&&u.latest_version!==currentVersion;
  const latestVersion=supported&&!stopped&&(available||cachedUpdate)?u.latest_version||"":"";
  const checkButton=$("updates-check"),installButton=$("updates-install");
  const installWasHidden=installButton.hidden;
  const disabled=settingsSaving||busy||!supported;
  checkButton.disabled=disabled;
  checkButton.setAttribute("aria-busy",String(supported&&checking));
  installButton.hidden=!supported||!(available||installing);
  installButton.disabled=canStop?settingsSaving:disabled;
  installButton.toggleAttribute("data-stop",canStop);
  installButton.setAttribute("aria-label",t(canStop?"中止升级":"立即升级"));
  if(canStop)installButton.dataset.hint=t("中止升级");
  else delete installButton.dataset.hint;
  installButton.setAttribute("aria-busy",String(supported&&installing&&!canStop));
  const notesLink=$("updates-notes-open"),message=$("updates-message");
  // Keep the space used by the localized label and the clickable release number.
  if(!supported||(!installing&&!stopped))message.style.removeProperty("inline-size");
  else if(!notesLink.hidden){
    const width=message.getBoundingClientRect().width;
    if(width)message.style.inlineSize=`${width}px`;
  }
  notesLink.hidden=!latestVersion;
  versionLink(notesLink,latestVersion);
  const labels={idle:"可检查 GitHub 上的最新版本。",checking:"正在检查更新",current:"已是最新版本",
    available:"发现新版本，可以升级。",downloading:"正在下载并校验",upgrading:"升级中"};
  const showCurrent=!!manualUpdateCheck?.timer&&u?.manually_confirmed_version===currentVersion;
  const percent=updateBusy?0:u?.download_percent;
  const downloadLabel=value=>t("正在下载 {percent}%").replace("{percent}",value);
  message.hidden=supported&&(
    !displayedState||["idle","complete"].includes(displayedState)||(displayedState==="current"&&!showCurrent)
  );
  const statusText=message.hidden?""
    :!supported?t("Linux 版请通过替换安装包更新")
    :displayedState==="error"?t(u.error)
    :cancelling?t("正在中止")
    :stopped?t("已中止升级")
    :latestVersion?t("最新版本：")
    :displayedState==="downloading"&&Number.isInteger(percent)&&percent>=0&&percent<=100
      ?downloadLabel(percent)
    :t(labels[displayedState]||labels.idle);
  const status=$("updates-status-text");
  if(supported&&installing){
    const labelsByLine=[downloadLabel(100),t(labels.downloading),t(labels.upgrading)].join("\n");
    if(status.dataset.progressLabels!==labelsByLine)status.dataset.progressLabels=labelsByLine;
  }else delete status.dataset.progressLabels;
  setText(status,statusText);
  message.dataset.hintOverflow="";
  message.classList.toggle("error",supported&&displayedState==="error");
  if(before?.width&&before.left!==version.getBoundingClientRect().left)
    slideUpdateVersion(version,before,installWasHidden&&!installButton.hidden);
}
function slideUpdateVersion(version,before,showInstall) {
  // Move the text together so the scrolling container never clips the returning version.
  const group=version.parentElement;
  for(const animation of group.parentElement.getAnimations({subtree:true}))
    if(animation.id==="update-version")animation.cancel();
  const after=version.getBoundingClientRect(),shift=before.left-after.left;
  if(!after.width||Math.abs(shift)<1)return;
  const timing={id:"update-version",duration:220,easing:"cubic-bezier(.2,.8,.2,1)"};
  const reveal=Math.max(0,Math.min(shift,group.clientWidth-after.width));
  group.animate([
    {transform:`translateX(${shift}px)`,clipPath:`inset(0 ${reveal}px 0 0)`},
    {transform:"none",clipPath:"inset(0 0 0 0)"}
  ],timing);
  if(showInstall)$("updates-install").animate([{opacity:0},{opacity:1}],
    {...timing,delay:70,duration:150,fill:"backwards"});
}
let manualUpdateCheck=null,updateStoppedTimer=null;
function clearUpdateConfirmation() {
  clearTimeout(manualUpdateCheck?.timer);
  manualUpdateCheck=null;
  clearTimeout(updateStoppedTimer);
  updateStoppedTimer=null;
}
function receiveUpdateStatus(result) {
  if(result.state==="available"&&(updateAction==="cancel"||updateStatus?.cancelling)&&$("settings-dialog").open){
    clearUpdateConfirmation();
    updateStoppedTimer=setTimeout(()=>{updateStoppedTimer=null;renderUpdates();},1400);
  }
  const previous=updateStatus;
  updateStatus=result;
  if($("updates-notes-dialog")?.open){
    const notesKey=u=>JSON.stringify([u?.current_version,u?.latest_version,u?.release_notes,u?.release_notes_complete]);
    if(notesKey(previous)!==notesKey(result)){
      const active=$("updates-notes-versions").querySelector("[aria-current]");
      renderUpdateNotes(active?.dataset.version||result.current_version);
    }
  }
  if(!manualUpdateCheck||result.state==="checking")return;
  // A failed check can return the last successful result from the on-disk cache.
  if(result.state!=="current"||!result.current_version||result.manually_confirmed_version!==result.current_version||
     (result.checked&&result.checked===manualUpdateCheck.previousCheck)||!$("settings-dialog").open){
    clearUpdateConfirmation();return;
  }
  manualUpdateCheck.timer??=setTimeout(()=>{manualUpdateCheck=null;renderUpdates();},3000);
}
let seenUpdateKey="";
function updateKey(u) {return [u.repository,u.latest_version].join("@");}
function renderUpdateDot(supported) {
  const button=$("settings-open"),u=updateStatus;
  const available=supported&&u?.latest_version&&u.latest_version!==u.current_version&&
    (u.state==="available"||(u.state==="checking"&&button.classList.contains("has-update")));
  const unread=!!available&&u.seen_version!==u.latest_version&&seenUpdateKey!==updateKey(u);
  button.classList.toggle("has-update",unread);
  renderSettingsIndicator(button);
}
function acknowledgeUpdateDot() {
  const u=updateStatus;
  if(!u?.latest_version||$("settings-open").classList.contains("has-restart")||!$("settings-open").classList.contains("has-update"))return;
  seenUpdateKey=updateKey(u);
  renderUpdateDot(true);
  // Do not block opening settings or replace a newer check with this response.
  void api("/api/updates",{action:"acknowledge",repository:u.repository,version:u.latest_version}).catch(()=>{});
}
function wireUpdateNotesNavigation(navigation, content, dialog, initialIndex, offset) {
  const links=[...navigation.children],releases=[...content.querySelectorAll(".update-release-notes")];
  const nativeTracking=CSS.supports("scroll-target-group: auto");
  let lastPosition=0,navigationRequest=0;
  const position=release=>content.scrollTop+release.getBoundingClientRect().top-content.getBoundingClientRect().top-2;
  const select=link=>{
    if(!link||link.hasAttribute("aria-current"))return;
    navigation.querySelector("[aria-current]")?.removeAttribute("aria-current");
    link.setAttribute("aria-current","location");
    link.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant",container:"nearest"});
  };
  for(const [index,link] of links.entries()){
    link.addEventListener("click",async event=>{
      event.preventDefault();
      const release=releases[index];
      const request=++navigationRequest,invoker=document.activeElement;
      const destination=Math.max(0,Math.min(position(release),content.scrollHeight-content.clientHeight));
      lastPosition=destination;
      select(link);
      const scroll=content.scrollTo({top:destination,behavior:motionEnabled()?"smooth":"instant"});
      if(scroll){
        await scroll;
        if(Math.abs(content.scrollTop-destination)>1)return;
      }
      if(request===navigationRequest&&dialog.open&&release.isConnected&&document.activeElement===invoker)
        release.focus({preventScroll:true});
    });
  }
  content.onscrollend=links.length<2?null:()=>{
    if(Math.abs(content.scrollTop-lastPosition)<=1)return;
    lastPosition=content.scrollTop;
    if(lastPosition>0&&content.scrollHeight-content.clientHeight-lastPosition<=1){
      select(links.at(-1));
      return;
    }
    const current=nativeTracking?navigation.querySelector(":target-current"):null;
    const top=content.getBoundingClientRect().top+3;
    select(current||links[releases.findLastIndex(release=>release.getBoundingClientRect().top<=top)]);
  };
  if(!links.length)return;
  content.scrollTop=position(releases[initialIndex])+offset;
  lastPosition=content.scrollTop;
  select(links[initialIndex]);
}
// Support the formatting used by our bilingual release notes without inserting remote HTML.
function releaseNoteBlock(paragraph) {
  const inline=text=>text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part,index)=>{
    if(index%2===0)return part;
    return part.startsWith("`")?el("code","",part.slice(1,-1)):el("strong","",part.slice(2,-2));
  });
  const lines=paragraph.split("\n");
  if(lines.every(line=>/^[-*] +/.test(line))){
    const list=el("ul");
    for(const line of lines){
      const item=el("li");
      item.append(...inline(line.replace(/^[-*] +/,"")));
      list.append(item);
    }
    return list;
  }
  if(lines.length>2&&lines.every(line=>/^\|.*\|\s*$/.test(line))&&/^\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[1])){
    const table=el("table");
    for(const [index,line] of lines.entries()){
      if(index===1)continue;
      const row=table.insertRow();
      for(const text of line.trim().slice(1,-1).split("|")){
        const cell=el(index===0?"th":"td");
        cell.append(...inline(text.trim()));
        row.append(cell);
      }
    }
    return table;
  }
  const heading=paragraph.match(/^#{3,6}\s+(.+)$/);
  const block=el(heading?"h4":"p");
  block.append(...inline(heading?heading[1]:paragraph));
  return block;
}
function openUpdateNotes(triggerId="updates-notes-open") {
  const trigger=$(triggerId);
  if(trigger.hidden||trigger.disabled||$("updates-notes-dialog").open)return;
  renderUpdateNotes(trigger.textContent);
}
function mergedUpdateNotes() {
  const bundled=JSON.parse($("recent-release-notes").textContent);
  const current=updateStatus?.current_version||state.status?.version||bundled[0]?.version;
  const latest=updateStatus?.latest_version;
  const compare=new Intl.Collator("en",{numeric:true}).compare;
  const versions=new Map(bundled.map(note=>[note.version,note]));
  if(current&&latest&&compare(latest,current)>0){
    for(const note of updateStatus.release_notes||[]){
      if(compare(note.version,current)>0&&compare(note.version,latest)<=0)
        versions.set(note.version,{...note,newer:true});
    }
    // Older update caches can identify the latest release without its notes.
    if(!versions.has(latest))versions.set(latest,{version:latest,newer:true,missing:true});
  }
  return [...versions.values()].sort((a,b)=>compare(b.version,a.version));
}
function renderUpdateNotes(version) {
  const dialog=$("updates-notes-dialog"),content=$("updates-notes-content");
  const navigation=$("updates-notes-versions");
  const notes=mergedUpdateNotes();
  const initialIndex=notes.findIndex(note=>note.version===version);
  // A background check can prepend releases while someone is reading the history.
  const active=dialog.open&&initialIndex>=0&&navigation.querySelector("[aria-current]");
  const offset=active?content.getBoundingClientRect().top+2-$(active.hash.slice(1)).getBoundingClientRect().top:0;
  navigation.replaceChildren();
  navigation.hidden=!notes.length;
  content.replaceChildren();
  for(const [index,entry] of notes.entries()){
    const release=el("section","update-release-notes");
    release.id=`update-release-${index}`;
    release.tabIndex=-1;
    const heading=el("h3","",`v${entry.version}`);
    heading.id=`${release.id}-heading`;
    release.setAttribute("aria-labelledby",heading.id);
    release.append(heading);
    const link=el("a");
    link.dataset.version=entry.version;
    link.append(el("span","update-version-label",heading.textContent));
    if(entry.newer)link.append(el("span","update-new-badge",t("新")));
    link.href="#"+release.id;
    navigation.append(link);
    if(index===0&&entry.newer&&updateStatus.release_notes_complete===false)
      release.append(el("p","muted",t("部分版本的更新内容暂不可用")));
    const body=entry[uiI18n.language];
    if(body){
      for(const paragraph of body.split(/\n[ \t]*\n+/))release.append(releaseNoteBlock(paragraph));
    }else release.append(el("p","muted",t(entry.missing?"暂无更新内容，可重新检查更新":"此版本未提供当前语言的更新内容")));
    content.append(release);
  }
  if(!notes.length)content.append(el("p","muted",t("暂时无法加载更新内容，请前往 GitHub 查看")));
  if(!dialog.open)dialog.showModal();
  navigation.scrollTo(0,0);
  wireUpdateNotesNavigation(navigation,content,dialog,Math.max(0,initialIndex),offset);
}
let updatePollTimer=null,updatePollDelay=0;
function syncUpdatePolling() {
  const phase=updateStatus?.state;
  const active=!document.hidden&&["checking","downloading","upgrading"].includes(phase);
  const delay=!active?0:(phase==="downloading"||updateStatus.cancelling)&&$("settings-dialog").open?200:1000;
  if(delay===updatePollDelay)return;
  clearInterval(updatePollTimer);
  updatePollDelay=delay;
  updatePollTimer=delay?setInterval(()=>{
    if(!document.hidden&&!settingsSaving)void loadUpdates();
  },delay):null;
}
async function loadUpdates() {
  if(updateStatusLoading||updateBusy)return;
  const revision=updateRevision;updateStatusLoading=true;
  try {const result=await api("/api/updates");if(revision===updateRevision&&!updateBusy)receiveUpdateStatus(result);}
  catch(error){
    if(revision===updateRevision&&!updateBusy&&["downloading","upgrading"].includes(updateStatus?.state))
      updateStatus={...updateStatus,state:"error",error:error.message};
  }
  finally {updateStatusLoading=false;syncUpdatePolling();renderUpdates();}
}
async function performUpdate(which) {
  if(updateStatus?.supported===false||state.status?.updates_supported===false)return;
  if(settingsSaving||updateBusy)return;
  const cancelling=which==="cancel";
  if(cancelling){
    if(!updateStatus?.cancel_id||!["downloading","upgrading"].includes(updateStatus.state))return;
  }else if(["checking","downloading","upgrading"].includes(updateStatus?.state))return;
  if(which==="install"&&updateStatus?.state!=="available")return;
  clearUpdateConfirmation();
  if(which==="check")manualUpdateCheck={previousCheck:updateStatus?.checked};
  updateRevision++;updateBusy=true;updateAction=which;renderUpdates();
  try {
    const data={action:which};
    if(cancelling)data.cancel_id=updateStatus.cancel_id;
    receiveUpdateStatus(await api("/api/updates",data));
  }
  catch(error){
    clearUpdateConfirmation();
    if(which==="install")updateStatus={...updateStatus,state:"error",error:error.message};
    if(cancelling)setSettingsMessage(error.message,true);
  }
  finally {updateBusy=false;updateAction="";syncUpdatePolling();renderUpdates();}
}
async function loadSettingsTargets(signal,refresh=false) {
  const list=serverList;
  if(!state.status.linux_data_directories||!list)return;
  let remote;
  try {
    remote=await api(refresh?"/api/connections?refresh=1":"/api/connections",undefined,signal);
    if(!Array.isArray(remote?.targets))throw Error(t("无法读取设备接入状态。"));
  } catch(error) {
    remote={targets:[],error:error.message||"无法读取设备接入状态。"};
  }
  if(signal.aborted||list!==serverList||(!refresh&&(list.ready||list.request)))return;
  list.ready=true;
  renderLinuxStorageTargets(remote,linuxStorageDraft());
  if(remote.error)serverFeedback(t(remote.error),true);
  else if(refresh&&list.rows.size)serverFeedback(t("已检测到 {count} 台服务器").replace("{count}",list.rows.size));
  if(refresh||[...list.rows.values()].some(row=>row.busy))globalThis.InspectorConnectionControls?.poll();
  updateSettingsSaveState(false);
}
function bindSettingsNavigation(dialog) {
  const nav=dialog.querySelector(".settings-nav"),content=dialog.querySelector(".settings-content");
  const tabs=Array.from(nav.querySelectorAll('[role="tab"]'));
  function select(tab) {
    if(tab.getAttribute("aria-selected")==="true")return;
    for(const item of tabs) {
      const active=item===tab;
      item.setAttribute("aria-selected",String(active));
      item.toggleAttribute("focusgroupstart",active);
      item.tabIndex=active?0:-1;
      document.getElementById(item.dataset.panel).hidden=!active;
    }
    content.scrollTop=0;
    tab.scrollIntoView({block:"nearest"});
  }
  for(const tab of tabs) {
    tab.addEventListener("focus",()=>select(tab));
    tab.addEventListener("click",()=>select(tab));
  }
  if(!Object.hasOwn(HTMLElement.prototype,"focusGroup"))nav.addEventListener("keydown",event=>{
    const i=tabs.indexOf(event.target),last=tabs.length-1;
    const next={ArrowUp:i?i-1:last,ArrowDown:i===last?0:i+1,Home:0,End:last}[event.key];
    if(i<0||next===undefined)return;
    event.preventDefault();
    tabs[next].focus();
  });
  // Saving validates all categories, including fields that cannot receive focus while hidden.
  content.addEventListener("invalid",event=>{
    const panel=event.target.closest('[role="tabpanel"]');
    if(!panel?.hidden)return;
    select(tabs.find(tab=>tab.dataset.panel===panel.id));
    event.target.focus();
  },true);
  dialog.addEventListener("close",()=>{if(!dialog.open)select(tabs[0]);});
}
function cancelSettingsLoad() {
  if(!settingsOpening)return;
  settingsOpening.abort();settingsOpening=null;
}
async function openSettings() {
  if(settingsOpening||compressionSaving||exitSaving||connectSaving||connectChecking||firstRunChecking||$("connect-confirm-dialog").open||$("exit-confirm-dialog").open||$("compression-confirm-dialog").open||$("settings-dialog").open)return;
  const dialog=$("settings-dialog");
  const load=new AbortController();
  settingsOpening=load;
  try {
    if(!state.status) {
      await refreshStatus(true,load.signal);
      if(load.signal.aborted||!state.status)return;
    }
    resetServerTargets();
    const targets=$("linux-storage-targets");
    targets.hidden=true;targets.replaceChildren();
    fillSettings();
    renderThemeSelection();
    renderSettingsSaveProgress();
    renderUpdates();dialog.showModal();restartNotices.render();
    void loadUpdates();
    settingsLanguage=uiI18n.language;
    settingsBaseline=readSettingsDraft();settingsEditing=true;
    updateSettingsSaveState();
    // Use the cached values immediately and reuse any poll already started on resume.
    state.settingsRefreshPending=Date.now()-state.statusUpdatedAt>2*statusPollInterval;
    if(state.settingsRefreshPending)void poll();
    // Each section initializes just its own fields, even if another draft is already dirty.
    await Promise.all([loadContextSettings(load.signal),loadSettingsTargets(load.signal)]);
  } catch(error) {
    if(load.signal.aborted)return;
    if(!settingsEditing&&dialog.open)dialog.close();
    throw error;
  } finally {
    if(settingsOpening===load)settingsOpening=null;
  }
}
function packetDetailVersion(p) {
  return JSON.stringify([p.state,p.status,p.client_error_status,p.network_error,p.network_diagnostic_id,p.relay_error,
    transferVersion(p),p.live_timing?.started_at_ms,p.overflow_round_sizes,p.overflow_round_durations_ms,
    p.overflow_round_started_ms,p.transport_compression_ms,p.overflow_compaction_ms,
    p.send_started_ms,p.retry_started_ms,p.sent_ms,p.headers_ms,p.duration_ms,
    p.outbound_wire_bytes,p.outbound_content_encoding,
    p.relay_content_encoding,p.relay_zstd_level,p.transport_content_encoding,p.transport_zstd_level,
    p.decoded_bytes,p.transport_input_bytes,p.transport_wire_bytes,
    p.usage_override_request_bytes,p.usage_override_applied,p.capacity_retry_count,p.bad_request_retry_count,p.native_retry_advised,
    p.native_retry_delay_ms,p.configured_retry_delay_ms,p.upstream_retry_delay_ms,p.details_evicted,
    p.upstream_usage,p.reported_usage,p.response_summary?.status,p.overflow_compaction_calls,p.overflow_cache_hit,p.overflow_original_wire_bytes,
    p.image_paths,p.image_history_count,p.image_history_images,p.image_history_original_bytes,p.image_history_unavailable,
    p.image_upload_optimized,p.image_upload_before_bytes,p.image_upload_images]);
}
function transferVersion(p) {
  return [p.request_stage,p.overflow_round,p.overflow_budget_bytes,p.overflow_input_items,
    p.overflow_covered_items,p.overflow_current_wire_bytes,p.relay_wire_bytes];
}
async function selectPacket(id,refresh=false,{expectedListRequest=null,reveal=false,follow=false}={}) {
  const requestId=++state.detailRequest;
  const superseded=()=>requestId!==state.detailRequest||
    (follow&&(packetFollowFrom!==state.selected||packetFollowPaused||document.hidden||workspaceView!=="records"));
  if(!refresh&&expectedListRequest===null){packetFollowFrom=null;state.manualPacketRequest=requestId;}
  let m;
  try {m=await api("/api/packets/"+id+"?view=detail");}
  catch(error) {
    if(superseded())return;
    if(error.status!==404||!refresh||state.selected!==id)throw error;
    cancelTokenRead();
    state.selected=null;state.detail=null;state.detailVersion="";state.text=null;
    breakdownComparison=null;expandedBreakdownRows.clear();
    releaseRequestBody();
    $("packet-detail").hidden=true;$("empty-state").hidden=false;renderList();return;
  } finally {
    if(state.manualPacketRequest===requestId)state.manualPacketRequest=null;
  }
  if(superseded() || (refresh && state.selected!==id) || (expectedListRequest!==null && expectedListRequest!==state.listRequest)) return;
  const version=packetDetailVersion(m);
  // A heartbeat checking a still-open stream must not repaint its details.
  if(refresh&&requestPending(m)&&version===state.detailVersion)return;
  if(!refresh){packetFollowPaused=false;packetFollowFrom=null;}
  const changed=state.selected!==id, previousDetail=state.detail, detailsChanged=!!m.details_evicted!==!!previousDetail?.details_evicted;
  state.selected=id;state.detail=m;state.detailVersion=version;
  applyPacketCompletion(state.packets,m);
  if(changed||detailsChanged) {
    breakdownComparison=null;
    releaseRequestBody();
    if(state.tab!=="overview")$("overview").replaceChildren();
  }
  if(changed){
    expandedBreakdownRows.clear();
    // A fast request can finish before automatic follow reaches its row.
    packetResult=follow?{id,unfold:true}:null;
  }
  showTab(state.tab,{loadBody:false});
  $("empty-state").hidden=true; $("packet-detail").hidden=false; renderList();
  if(reveal&&workspaceView==="records")revealPacket(id);
  if(changed || tokenVersion(m)!==tokenVersion(previousDetail||{}))cancelTokenRead();
  loadTokenWindow();
  renderHeaders(m);
  if(state.tab==="tree"&&(changed||detailsChanged))await loadTree("");
  else if(m.response_summary)appendRequestReply(m);
}
function renderProtectionPanelState() {
  const panel=$("packet-protection-panel");if(!panel)return;
  const enabled={size:state.status?.packet_size_protection_enabled===true,retry:state.status?.capacity_retry_enabled===true||state.status?.bad_request_retry_enabled===true};
  for(const row of panel.querySelectorAll("[data-protection]")) {
    const inactive=!enabled[row.dataset.protection];
    row.classList.toggle("protection-inactive",inactive);
    const hint=inactive?t(row.dataset.protection==="retry"?"可在设置中开启自动重试":"可在设置中开启请求大小保护"):"";
    if(row.dataset.hint!==hint)row.dataset.hint=hint;
  }
}
const durationSecondsFormat=new Intl.NumberFormat("zh-CN",{minimumFractionDigits:1,maximumFractionDigits:1});
const shortSecondsFormat=new Intl.NumberFormat("zh-CN",{minimumFractionDigits:2,maximumFractionDigits:2});
const packetResultHoldMs=300;
function requestClockMotion(node) {
  const css=getComputedStyle(node);
  return {duration:Number(css.getPropertyValue("--result-reveal-ms")),easing:css.getPropertyValue("--result-ease")};
}
function packetResultReveal(id,previous) {
  // A late usage lookup may only animate the list count, while a fast
  // request may only expand the details. Never wait on the looping dots.
  const pending=[];
  if(previous?.reveal)pending.push(previous.reveal);
  const count=listTokenCells.get(id)?.firstElementChild?.getAnimations()
    .find(a=>a.transitionProperty?.includes("mask-position"));
  if(count)pending.push(count.finished);
  if(previous?.unfold){
    const root=$("headers-content"),fields=root.querySelector(".request-result-fields");
    const fraction=root.querySelector(".request-duration-fraction");
    const motion=requestClockMotion(root);
    const expand=(node,frames)=>{
      const slide=node.animate(frames,motion);
      if(count?.startTime!=null)slide.startTime=count.startTime;
      pending.push(slide.finished);
    };
    if(fraction){
      const whole=fraction.previousElementSibling,status=root.querySelector(".request-status");
      const width=fraction.getBoundingClientRect().width;
      // A shorter final label gives back space while the decimal opens.
      // Absorb part of that travel in the gap so the word doesn't bounce.
      const offset=Math.min(width*.6,(previous.labelWidth??0)-status.getBoundingClientRect().width);
      if(offset>0)expand(status,{marginRight:[offset+"px","0px"]});
      if(previous.wholeWidth!=null){
        const end=whole.getBoundingClientRect().width;
        if(Math.abs(previous.wholeWidth-end)>.1)expand(whole,{width:[previous.wholeWidth+"px",end+"px"]});
      }
      expand(fraction,{width:["0px",width+"px"]});
    }
    if(fields)expand(fields,[
      {gridTemplateRows:"0fr",overflow:"hidden"},{gridTemplateRows:"1fr",overflow:"hidden"}
    ]);
  }
  return pending.length?Promise.allSettled(pending):null;
}
function trackPacketResult(m,metrics) {
  if(!m.id||m.id!==state.selected)return;
  if(requestPending(m)){packetResult={id:m.id,unfold:true};return;}
  const previous=packetResult?.id===m.id?packetResult:null;
  // Only the visible totals matter. A later breakdown or a hover animation
  // must not restart the hold. Failed requests can have no usage at all.
  const signature=Array.from(metrics,metric=>metric.textContent).join("\n");
  const changed=previous?.signature!==signature;
  const reveal=changed&&motionEnabled()?packetResultReveal(m.id,previous):previous?.reveal;
  if(reveal)for(const button of metrics)button.inert=true;
  if(!changed)return;
  const result=packetResult={id:m.id,signature,reveal,ready:false};
  requestAnimationFrame(async()=>{
    if(result.reveal)await result.reveal;
    if(result!==packetResult)return;
    if(result.reveal){
      result.reveal=null;
      requestMetrics.unlock();
    }
    setTimeout(()=>{
      if(result!==packetResult)return;
      result.ready=true;
      followLatestPacket().catch(fail);
    },packetResultHoldMs);
  });
}
function durationText(ms) {
  if(!Number.isFinite(ms)||ms<0)return "—";
  if(ms>0&&ms<.1)return "<0.1 ms";
  return ms<1000?nf.format(Math.round(ms*10)/10)+" ms":durationSecondsFormat.format(ms/1000)+" "+t("秒");
}
function requestDurationValue(ms,running=false) {
  const value=el("span","request-metric-value");
  const whole=el("span","request-duration-whole"),fraction=el("span","request-duration-fraction");
  value.append(whole,fraction,el("span","request-duration-unit"," "+t("秒")));
  if(running)whole.textContent=nf.format(Math.floor(ms/1000));
  else{
    const format=ms<1000?shortSecondsFormat:durationSecondsFormat;
    const seconds=ms>0&&ms<10?"<0.01":format.format(ms/1000);
    const [integer,decimal]=seconds.split(".");
    whole.textContent=integer;
    fraction.textContent="."+decimal;
  }
  return value;
}
function finishedRequestSummary(m) {
  if(!requestPending(m))return null;
  const row=state.packets?.find(packet=>packet.id===m.id);
  return row&&!requestPending(row)?row:null;
}
function requestDurationParts(m) {
  const total=m.duration_ms,headers=m.headers_ms??total,parts=[];
  if(requestPending(m)||!Number.isFinite(total)||total<=0||!Number.isFinite(headers)||headers<0||headers>total)return parts;
  let cursor=0;
  const valid=end=>Number.isFinite(end)&&end>=cursor&&end<=headers;
  const part=(phase,label,ms)=>{
    if(ms>0)parts.push({phase,label:t(label),value:ms});
  };
  const through=(phase,label,end)=>{
    part(phase,label,end-cursor);
    cursor=end;
  };
  const sending=valid(m.send_started_ms);
  const preparing=m.state==="relay_error"&&m.headers_ms==null&&
    ["preparing","compressing","compacting"].includes(m.request_stage);
  const before=sending?m.send_started_ms:headers;
  // Both measurements are durations within preparation, not additional time.
  // Overflow already includes every round, including any summary requests.
  const measured=ms=>Number.isFinite(ms)&&ms>0&&ms<=before?ms:0;
  const compression=measured(m.transport_compression_ms);
  const compaction=measured(m.overflow_compaction_ms);
  const combined=compression+compaction<=before?compression+compaction:0;
  if(sending||preparing)part("prepare","请求准备",before-combined);
  if(combined){
    part("compress","传输压缩",compression);
    part("compact","超限压缩",compaction);
  }
  if(sending){
    cursor=before;
    if(valid(m.retry_started_ms))through("retry","前序尝试",m.retry_started_ms);
    if(valid(m.sent_ms)){
      through("send","连接与发送",m.sent_ms);
      through("wait","等待响应",headers);
    } else through("wait","发送与等待",headers);
  } else {
    // Older captures have no upload boundary. Only split out measured work.
    cursor=preparing?before:combined;
    through("wait","响应前",headers);
  }
  through("receive","接收响应",total);
  return parts.length>1?parts:[];
}
function requestMetricButton(value,kind,m) {
  const button=el("button","request-metric");
  button.type="button";
  button.dataset.kind=kind;
  button.dataset.renderKey=kind+":"+m.id;
  value.append(button);
  return button;
}
function requestMetricHint(value,button) {
  const tip=el("div","request-breakdown-hint");
  tip.id="request-breakdown-"+button.dataset.kind;
  tip.setAttribute("popover","manual");
  tip.setAttribute("role","tooltip");
  button.setAttribute("aria-controls",tip.id);
  button.setAttribute("aria-expanded","false");
  value.append(tip);
  return tip;
}
function requestMetric(value,label,kind,m,total,parts,format,status=null) {
  const button=requestMetricButton(value,kind,m),duration=kind==="duration";
  value.classList.add(duration?"request-duration":"request-token-value");
  if(duration)value.id="request-duration-value";
  const running=duration&&requestPending(m);
  const reading=duration?requestDurationValue(total,running):
    el("span","request-metric-value",Number.isFinite(total)&&total>=0?format(total):"—");
  if(status)button.append(status);
  button.append(reading);
  button.disabled=parts.length===0;
  if(running)return;
  const labels=[(status?status.textContent+" · ":"")+label+" · "+reading.textContent];
  const tip=requestMetricHint(value,button),bar=el("div",duration?"request-duration-bar":"token-subset");
  bar.dataset.kind=kind;
  bar.setAttribute("aria-hidden","true");
  tip.append(bar);
  for(const {phase,label,value} of parts){
    const percent=value/total*100,rounded=Math.round(percent*10)/10,amount=format(value);
    const share=percent>0&&percent<.1?"<0.1%":percent<100&&percent>99.9?">99.9%":nf.format(rounded)+"%";
    const segment=el("span"),dot=el("i"),part=el("div","request-breakdown-part");
    segment.dataset.phase=dot.dataset.phase=phase;
    // Zero counts belong in the tooltip but must not use any bar width.
    segment.hidden=value===0;
    segment.style.flexGrow=String(percent);
    bar.append(segment);
    part.append(dot,el("span","",label),el("span","",amount),el("span","",share));
    tip.append(part);
    labels.push(label+" · "+amount+" · "+share);
  }
  button.setAttribute("aria-label",labels.join("\n"));
}
function renderRequestTokens(facts,m) {
  const valid=value=>Number.isSafeInteger(value)&&value>=0;
  const lookup=m.state==="complete"&&!valid(m.upstream_usage?.input_tokens)?listTokens(m):null;
  const usage=sortInputTokens(lookup)!==null?lookup:m.upstream_usage;
  const imageRequest=m.request_kind==="image_generation"||m.request_kind==="image_edit";
  if(!usage&&!overflowApplied(m)&&!m.is_compaction&&!imageRequest&&!hasModelTokenUsage(m))return;
  function addRow(kind,label,total,partLabel,part,otherLabel) {
    // A total can be known without its breakdown. Do not infer a 0% share.
    const parts=valid(total)&&total>0&&valid(part)&&part<=total?[
      {phase:kind==="input"?"cached":"reasoning",label:partLabel,value:part},
      {phase:kind==="input"?"uncached":"remainder",label:otherLabel,value:total-part}
    ]:[];
    const row=fact(facts,label);
    requestMetric(row.lastChild,label,kind,m,valid(total)?total:null,parts,nf.format);
    return row;
  }
  const input=addRow("input",t("输入 Token"),usage?.input_tokens,t("缓存命中"),usage?.input_tokens_details?.cached_tokens,t("未命中"));
  if(!requestPending(m)&&valid(usage?.input_tokens)&&usage?.source!=="codex_history")
    input.children[0].dataset.hint=t("上游实际输入 Token");
  const output=valid(m.upstream_usage?.output_tokens)?m.upstream_usage:usage;
  addRow("output",t("输出 Token"),output?.output_tokens,t("推理"),output?.output_tokens_details?.reasoning_tokens,t("非推理输出"));
}
function specialRequestKind(m,session) {
  return [purposeFromMetadata(m),auxiliarySessionKind(session)].find(kind=>kind&&kind!=="subagent");
}
function requestSessionInfo(m) {
  const session=sessionSummaries.find(row=>row.thread_id===m.thread_id);
  const kind=specialRequestKind(m,session);
  const name=kind&&!["index_task","subagent","input"].includes(session?.title_source)?sessionTitle(session):null;
  return {kind,name};
}
function requestErrorInfo(m) {
  const network=m.network_error,timeout=m.relay_error==="overflow_compaction_limit";
  const reason=network?.message||network?.cause?.message||(timeout?null:m.relay_error);
  let message=typeof reason==="string"?reason.trim():"";
  // The relay includes the diagnostic ID in the client-facing message too.
  // Older records may only have that message. Keep unknown formats intact.
  const suffix=message.match(/诊断 ID\s*[:：]\s*([\w-]+)$/);
  const id=network?.diagnostic_id||m.network_diagnostic_id||suffix?.[1];
  if(suffix&&suffix[1]===id)message=message.slice(0,suffix.index).trimEnd();
  // Only split the known RequestTrace.client_error formats. HTTP status alone
  // cannot tell us whether the request body left this machine.
  const proxy=message.match(/^代理 CONNECT 失败（([^）]*)）[:：]\s*(.*?)；请求正文尚未发送。$/s);
  const transport=message.match(/^(DNS 或 TCP 连接失败|TLS 连接失败|上游请求上传失败|等待上游响应失败|读取上游响应失败|上游连接失败)[:：]\s*(.+)$/s);
  const proxyCode=network?.proxy_status??Number(proxy?.[2].match(/^HTTP ([45]\d\d)\b/)?.[1]);
  const code=requestErrorCode(m,proxyCode);
  const http=code?"HTTP "+code:"";
  let title="",detail=message;
  if(proxy){
    title=t("代理 CONNECT 失败");
    detail=proxy[2];
  }else if(transport){
    title=t(transport[1]);
    detail=transport[2];
  }
  if(code===407)title=t("代理要求身份验证");
  if(http&&(detail===http||detail.startsWith(http+" ")))detail=detail.slice(http.length).trimStart();
  if(!title&&!detail&&!timeout){
    const reasons={400:"请求无效",401:"需要身份验证",403:"拒绝访问",404:"未找到资源",408:"请求超时",
      413:"请求正文过大",429:"请求过于频繁",500:"服务器内部错误",502:"网关错误",503:"服务不可用",504:"网关超时"};
    if(reasons[code])title=t(reasons[code]);
  }
  if(title&&title.toLowerCase()===detail.toLowerCase())detail="";
  return {http,title,detail,id,address:proxy?.[1],unsent:!!proxy};
}
function renderRequestError(rows,m,phase) {
  const {http,title,detail,id,address,unsent}=requestErrorInfo(m);
  const summary=[http,title||t(detail.split(/\r?\n/,1)[0])].filter(Boolean).join(" · ");
  if(!summary&&!id&&(phase!=="failed"||m.relay_error==="overflow_compaction_limit"))return;
  const value=fact(rows,t("错误原因")).lastChild;
  value.classList.add("request-error-value");
  const button=requestMetricButton(value,"error",m);
  button.textContent=summary||t("未记录具体原因");
  if(!detail&&!unsent&&!id){button.disabled=true;return;}
  const tip=requestMetricHint(value,button);
  button.setAttribute("aria-describedby",tip.id);
  const content=el("div","request-error-content"),heading=el("div","request-error-heading");
  heading.append(el("strong","",title||t("错误原因")));
  if(http)heading.append(el("span","",http));
  content.append(heading);
  const field=(label,text,cls="")=>content.append(el("span","request-error-label",t(label)),el("span",cls,text));
  if(address)field("代理地址",address);
  if(unsent)field("发送状态",t("请求正文尚未发送"));
  if(detail)content.append(el("div","request-error-message",t(detail)));
  if(id)field("诊断 ID",id,"request-error-id");
  tip.append(content);
}
function renderRequestResult(section,facts,m) {
  const phase=packetStatus(m);
  const value=fact(facts,t("状态")).lastChild;
  value.id="request-status-value";
  const status=el("span","request-status request-"+phase,requestStatusLabel(m,phase));
  status.dataset.renderKey="status:"+m.id;
  const running=requestPending(m);
  // Keep the same keyed button and number throughout the request. Only
  // enable the duration breakdown after the final timings arrive.
  let elapsed=m.duration_ms;
  const timing=el("div");
  if(running){
    value.dataset.pendingRequest=m.id;
    const started=Math.round(m.live_timing?.started_at_ms??m.created*1000);
    if(!Number.isFinite(started)||started<=0){value.append(status);return;}
    timing.setAttribute("role","timer");
    timing.dataset.startedMs=String(started);
    elapsed=Math.max(0,Date.now()-started);
  }
  if(Number.isFinite(elapsed)&&elapsed>=0){
    requestMetric(timing,t("耗时"),"duration",m,elapsed,requestDurationParts(m),durationText,status);
    value.append(timing);
  }else value.append(status);
  if(running)return;
  const rows=el("dl","request-overview-facts");
  if(phase==="failed"||phase==="interrupted")renderRequestError(rows,m,phase);
  else renderRequestTokens(rows,m);
  if(rows.children.length){
    const fields=el("div","request-result-fields");
    fields.dataset.renderKey="result:"+m.id;
    fields.append(rows);section.append(fields);
  }
}
function requestBasicsPanel(m) {
  const section=panel(t("基本信息"),{headingTag:"h2"}),head=el("dl","request-overview-facts");
  fact(head,t("模型"),m.model||t("未标记"));
  section.append(head);
  renderRequestResult(section,head,m);
  const facts=el("dl","request-overview-facts");
  if(m.source!=="live")fact(facts,t("数据来源"),t("历史重建（大小为估算）"));
  if(m.details_evicted)fact(facts,t("请求详情"),t("已回收"));
  const {kind:specialKind,name}=requestSessionInfo(m);
  if(specialKind) {
    if(name)fact(facts,t("独立会话名称"),name);
    fact(facts,t("独立会话 ID"),m.thread_id||"—");
    if(specialKind==="image_analysis") {
      const body=requestBodyView&&requestBodyView.id===m.id?requestBodyView.body:null;
      const paths=requestImagePaths(m,body);
      const value=fact(facts,t("图片路径"),paths.length?"":"—").lastChild;
      if(paths.length) {
        value.classList.add("image-path-value");
        value.append(renderImagePaths(paths,{remote:!!(m.ssh_connection_key||m.wsl_connection_key),packetId:m.id}));
      }
    }
  }
  if(facts.children.length)section.append(facts);
  return section;
}
function forwardingHeader() {
  const head=el("thead"),row=el("tr");
  for(const label of ["字段","原始请求","变化百分比","转发请求"]) {
    const cell=el("th");
    cell.scope="col";
    if(label==="字段"||label==="变化百分比")cell.setAttribute("aria-label",t(label));
    else cell.append(el("span","forwarding-heading-full",t(label)),
      el("span","forwarding-heading-short",label==="原始请求"?t("处理前"):t("处理后")));
    row.append(cell);
  }
  head.append(row);
  return head;
}
function comparisonSizeFormatter(before,after) {
  const kb=size=>kilobyteFormat.format(size/1000)+" KB";
  // Choose once for the pair so a small size or a rounded-away change uses bytes on both sides.
  if([before,after].some(size=>size!=null&&size<1000)||
     (before!=null&&after!=null&&before!==after&&kb(before)===kb(after)))return bytes;
  return (size,exact=false)=>exact?nf.format(size/1000)+" KB":kb(size);
}
function forwardingPercent(before,after) {
  if(before==null||after==null)return "—";
  if(before===after)return "0%";
  if(!before)return "—";
  const percentage=Math.abs(after-before)*100/before;
  if(after>0&&after<before&&percentage>=99.95)return ">99.9%";
  return percentage<0.1?"<0.1%":percentage.toFixed(1)+"%";
}
function forwardingSize(size,formatSize,{format="",shortFormat,width,height,lossless,frame,showHint=true}={}) {
  const cell=el("td","forwarding-size"),value=el("span","forwarding-measure");
  const resolution=[width,height].every(n=>Number.isSafeInteger(n)&&n>0)?width+"×"+height:"";
  const hint=[format];
  if(format) {
    const note=el("span","forwarding-note"),method=el("span","forwarding-method",format);
    if(format==="WebP"&&typeof lossless==="boolean") {
      const mode=el("span","forwarding-image-mode",imageFrameLabel(frame)||t(lossless?"无损":"有损"));
      mode.dataset.mode=lossless?"lossless":"lossy";
      method.append(" ",mode);
      hint.push(mode.textContent);
    }
    note.append(method);
    if(shortFormat)note.append(el("span","forwarding-method-short",shortFormat));
    value.append(note);
  }
  value.append(el("span","forwarding-value",size==null?resolution||"—":formatSize(size)));
  if(showHint)cell.dataset.hint=[...hint,size!=null&&formatSize(size,true),resolution].filter(Boolean).join(" · ");
  cell.append(value);
  return cell;
}
function forwardingRow(label,before,after,{total=false,method="",image,button,identifier,hasPaths=false}={}) {
  const row=el("tr",image?"image-comparison-row":total?"forwarding-total":"forwarding-aggregate");
  const key=el("th","",image?"":label);
  key.scope="row";
  if(image) {
    const group=el("span","image-comparison-key"),name=el("span","image-comparison-label",label);
    if(identifier)name.classList.add("image-identifier");
    if(button)button.append(name);
    group.append(button||name);
    key.append(group);
  }
  const cell=el("td","forwarding-delta");
  const pathOnly=hasPaths&&after===0;
  const formatSize=comparisonSizeFormatter(before,pathOnly?null:after);
  const change=el("span","forwarding-percent",pathOnly?"100%":forwardingPercent(before,after));
  const delta=before!=null&&after!=null?after-before:null;
  if(delta!=null)change.dataset.hint=(delta>0?"+":"")+formatSize(delta,true);
  if(pathOnly||(before>0&&delta)) {
    const decrease=pathOnly||delta<0;
    change.textContent=(decrease?"↓ ":"↑ ")+change.textContent;
    change.classList.add(decrease?"bar-delta-decrease":"bar-delta-increase");
  }
  cell.append(change);
  const input=forwardingSize(before,formatSize,{format:imageFileFormat(image?.original_format,image?.animation_frame),
    width:image?.original_width,height:image?.original_height});
  const pathReference=pathOnly&&!!method;
  const output=forwardingSize(after,pathOnly?()=>"0 KB":formatSize,{format:method||imageFileFormat(image?.format),
    shortFormat:pathReference?t("路径"):null,showHint:!pathReference,
    width:image?.width,height:image?.height,lossless:image?.lossless,frame:image?.animation_frame});
  row.append(key,input,cell,output);
  return row;
}
function imageRowButton(item,items,name=item.name) {
  const view=!!item.path,button=el("button",view?"image-view-button":"image-compare-button");
  button.type="button";
  button.dataset.renderKey=JSON.stringify([item.packet.id,item.path||item.index,item.image?.comparison_id]);
  button.setAttribute("aria-label",name+" · "+t(view?"查看图片":"对比视图"));
  button.setAttribute("aria-haspopup","dialog");
  button.setAttribute("aria-controls","image-preview-dialog");
  button.onpointerenter=event=>previewImageThumbnail(event,item);
  button.onclick=()=>openImagePreview(item.packet.id,item.path,item,items);
  return button;
}
function imageComparisonIdentifier(image,index) {
  // A comparison_id identifies a pair, not the original across different encodings.
  const id=image.comparison_source;
  if(typeof id==="string"&&/^[0-9a-f]{32}$/i.test(id))return "#"+id.slice(0,6).toUpperCase();
  // Older captures only identify a location. Keep the zero-based request indices.
  const field=typeof image.field==="string"?image.field:"";
  const location=/^\/(?:input|images)\/(\d+)(?:\/(?:content|output)\/(\d+))?(?:\/(?:image_url|url))*$/.exec(field);
  if(location)return "@"+location[1]+(location[2]?"."+location[2]:"");
  return image.mask?null:"@"+index;
}
const imageHistoryExpansion={packet:null,open:new Set()};
const imageThumbnails=new Map();
function appendImageFamily(body,family) {
  const latest=family.at(-1);
  body.append(latest);
  if(family.length===1)return;
  const key=family[0].dataset.renderKey,history=family.slice(0,-1).reverse();
  const expanded=imageHistoryExpansion.open.has(key);
  latest.classList.add("image-history-parent");
  const label=latest.querySelector(".image-comparison-label");
  const toggle=el("button","image-history-toggle");
  toggle.type="button";
  toggle.setAttribute("aria-label",label.textContent+" · "+t("历史图片")+" ("+history.length+")");
  toggle.setAttribute("aria-expanded",String(expanded));
  const arrow=document.createElementNS("http://www.w3.org/2000/svg","svg"),path=document.createElementNS(arrow.namespaceURI,"path");
  arrow.setAttribute("viewBox","0 0 10 10");arrow.setAttribute("aria-hidden","true");
  path.setAttribute("d","M3.5 2 6.5 5 3.5 8");
  arrow.append(path);toggle.append(arrow);
  latest.querySelector(".image-comparison-key").prepend(toggle);
  for(const row of history) {
    row.classList.add("image-history-child");
    row.id="image-history-"+row.dataset.renderKey;
    row.hidden=!expanded;
    body.append(row);
  }
  history.at(-1).classList.add("image-history-end");
  toggle.setAttribute("aria-controls",history.map(row=>row.id).join(" "));
  toggle.onclick=event=>{
    // A detail refresh can reuse the live controls and replace their handlers.
    const button=event.currentTarget,open=button.getAttribute("aria-expanded")!=="true";
    button.setAttribute("aria-expanded",String(open));
    if(open)imageHistoryExpansion.open.add(key);
    else imageHistoryExpansion.open.delete(key);
    let child=button.closest("tr").nextElementSibling;
    while(child?.classList.contains("image-history-child")) {
      child.hidden=!open;
      child=child.nextElementSibling;
    }
  };
}
function imageComparisonRows(table,packet) {
  if(imageHistoryExpansion.packet!==packet.id) {
    imageHistoryExpansion.packet=packet.id;
    imageHistoryExpansion.open.clear();
    imageThumbnails.clear();
  }
  const inline=packet.image_upload_optimized&&Array.isArray(packet.image_upload_images)?packet.image_upload_images:[];
  // Each path retains its original slot. The comparison API indexes only inline images.
  const paths=new Map();
  for(const image of packet.image_history_images||[])paths.set(image.slot,image);
  const originals=Array.isArray(packet.image_paths)?packet.image_paths.map(path=>({packet,path})):[];
  const families=new Set(),bySlot=new Map(),byPath=new Map();
  const items=[],valid=value=>Number.isSafeInteger(value)&&value>0;
  let before=0,after=0,complete=true,nextInline=0;
  // Earlier captures only have a readback event on the first observed request.
  const reads=new Map();
  for(const r of packet.image_history_readbacks||[]) {
    if(!r.field||!r.file)continue;
    const matches=originals.filter(({path})=>typeof path==="string"&&path.split(/[\\/]/).pop()===r.file);
    if(matches.length===1)reads.set(r.field,matches[0].path);
  }
  function add(row,image) {
    const path=originals[image.path_index]?.path;
    const family=bySlot.get(image.read_from_slot)||byPath.get(reads.get(image.field))||byPath.get(path)||[];
    if(Number.isInteger(image.slot))bySlot.set(image.slot,family);
    if(path)byPath.set(path,family);
    family.push(row);
    // Keep each group at its latest position. Preview indices stay in wire order.
    families.delete(family);
    families.add(family);
  }
  function pathRow(image,slot) {
    const name=image.comparison_source||image.field?imageComparisonIdentifier(image,slot):"—";
    const original=originals[image.path_index];
    const button=original?.path?imageRowButton(original,originals,name):null;
    // The path text is included in the request, not the image payload.
    const row=forwardingRow(name,valid(image.original_bytes)?image.original_bytes:null,0,
      {image,identifier:name,method:t("路径引用"),hasPaths:true,button});
    row.dataset.renderKey="path:"+slot;
    return row;
  }
  // Older captures only list distinct paths in first-seen order. A single path
  // can be reused for all occurrences; don't guess which of several was repeated.
  if(!paths.size&&valid(packet.image_history_count)) {
    for(let slot=0;slot<packet.image_history_count;slot++) {
      const pathIndex=originals.length===1?0:slot;
      const image={...packet.image_path_sources?.[pathIndex],path_index:pathIndex};
      if(valid(image.original_bytes))before+=image.original_bytes;
      else complete=false;
      add(pathRow(image,slot),image);
    }
    if(valid(packet.image_history_original_bytes)) {
      before=packet.image_history_original_bytes;
      complete=true;
    }
  }
  for(let slot=0;slot<inline.length+paths.size;slot++) {
    if(paths.has(slot)) {
      const image=paths.get(slot);
      if(valid(image.original_bytes))before+=image.original_bytes;
      else complete=false;
      add(pathRow(image,slot),image);
      continue;
    }
    const index=nextInline++,image=inline[index];
    const sizes=valid(image?.original_bytes)&&valid(image?.bytes);
    if(sizes){before+=image.original_bytes;after+=image.bytes;}
    else complete=false;
    const resolution=[image?.original_width,image?.original_height,image?.width,image?.height].every(valid);
    if(!sizes&&!resolution)continue;
    const identifier=imageComparisonIdentifier(image,slot),name=identifier??t("编辑蒙版");
    const item={packet,image,index,name:image.mask&&identifier?t("编辑蒙版")+" "+name:name};
    items.push(item);
    const row=forwardingRow(name,sizes?image.original_bytes:null,sizes?image.bytes:null,
      {image,identifier,button:imageRowButton(item,items)});
    row.dataset.renderKey="image:"+index;
    add(row,image);
  }
  if(!families.size)return;
  const group=el("tbody","forwarding-images");
  const summary=forwardingRow(t("图片转换"),complete?before:null,complete||!inline.length?after:null,
    {hasPaths:paths.size>0||valid(packet.image_history_count)});
  if(packet.image_history_unavailable)summary.firstChild.dataset.hint=t("保存失败，保留图片");
  group.append(summary);
  for(const family of families)appendImageFamily(group,family);
  table.append(group);
}
function requestForwardingPanel(m) {
  const section=panel(t("转发处理"),{headingTag:"h2"});
  section.classList.add("request-forwarding");
  const original=originalBytes(m),summaryTriggered=overflowApplied(m);
  const measured=n=>Number.isSafeInteger(n)&&n>=0;
  const compressed=measured(m.transport_wire_bytes)?m.transport_wire_bytes:compressedBytes(m);
  const hasTransport=typeof m.transport_content_encoding==="string";
  // The final encoding may belong to a replacement summary, not the packet in this table.
  const encoding=hasTransport?m.transport_content_encoding:summaryTriggered?null:m.relay_content_encoding||m.outbound_content_encoding;
  const level=hasTransport?m.transport_zstd_level:summaryTriggered?null:m.relay_zstd_level;
  const method=typeof encoding==="string"?encoding.trim().toLowerCase():"";
  const compression=method==="zstd"&&Number.isInteger(level)&&level>=1&&level<=22
    ?t("zstd · {level} 级").replace("{level}",level):method==="identity"?"":method;
  // Compare exact inputs. A converted image can change the content even if the byte count is unchanged.
  const input=measured(m.transport_input_bytes)?m.transport_input_bytes:m.image_upload_optimized?null:original;
  const singleStage=!m.image_upload_optimized&&input===original;
  const table=el("table","forwarding-table"),totals=el("tbody");
  table.dataset.renderKey="forwarding";
  table.setAttribute("aria-label",t("转发处理"));
  totals.append(forwardingRow(t("请求大小"),original,compressed,{total:true,method:singleStage?compression:""}));
  table.append(forwardingHeader(),totals);
  imageComparisonRows(table,m);
  if(compression&&!singleStage) {
    const group=el("tbody","forwarding-transport");
    group.append(forwardingRow(t("整包压缩"),input,compressed,{method:compression}));
    table.append(group);
  }
  section.append(table);
  return section;
}
function renderRetryTime(details,m) {
  const valid=value=>Number.isSafeInteger(value)&&value>=0;
  const wait=m.native_retry_delay_ms,configured=m.configured_retry_delay_ms,upstream=m.upstream_retry_delay_ms;
  if(!valid(wait))return;
  const duration=value=>nf.format(value/1000)+" "+t("秒");
  const hint=[];
  if(valid(configured)&&valid(upstream))hint.push(`max(${configured/1000}, ${upstream/1000})`);
  hint.push(`${valid(configured)?duration(configured):t("未记录")} · ${t("本地设置")}`);
  const upstreamText=valid(upstream)?duration(upstream):t(upstream===null?"未提供有效值":"未记录");
  hint.push(`${upstreamText} · ${t("上游要求（Retry-After）")}`);
  const value=fact(details,t("重试时间"),duration(wait)).lastChild;
  value.dataset.hint=hint.join("\n");
}
function overflowRoundLabel(number) {
  return t("第{round}轮").replace("{round}",number);
}
let requestClockTimer=null;
function refreshDurationSeconds(clock,elapsed,remaining) {
  const whole=clock.querySelector(".request-duration-whole"),second=Math.floor(elapsed/1000);
  const text=nf.format(second);
  setText(whole,text);
  const carry=whole.getAnimations()[0];
  if(carry){
    if(carry.id===clock.dataset.startedMs&&motionEnabled())return;
    carry.cancel();
  }
  if(second%10!==9||!motionEnabled())return;
  const next=nf.format(second+1);
  if(next.length===text.length)return;
  // Center the width change on the tick. The clock still updates all digits
  // at once, right-aligned against the stationary unit. Measure grouping too.
  const probe=el("span","",next);
  probe.style.cssText="position:absolute;visibility:hidden;white-space:pre";
  whole.after(probe);
  const from=whole.getBoundingClientRect().width,to=probe.getBoundingClientRect().width;
  probe.remove();
  const motion=requestClockMotion(whole);
  whole.animate({width:[from+"px",to+"px"]},{
    ...motion,id:clock.dataset.startedMs,delay:remaining-motion.duration/2
  });
}
function refreshRequestClocks() {
  if(requestClockTimer!==null)clearTimeout(requestClockTimer);
  requestClockTimer=null;
  if(document.hidden||workspaceView!=="records"||$("packet-detail").hidden||$("tab-headers").hidden){
    requestMetrics.close();
    return;
  }
  const now=Date.now();
  let delay=Infinity;
  const duration=$("request-duration-value");
  for(const clock of [duration,$("overflow-round-clock")]){
    if(!clock?.dataset.startedMs)continue;
    const elapsed=Math.max(0,now-Number(clock.dataset.startedMs));
    const remaining=1000-elapsed%1000;
    if(clock===duration)refreshDurationSeconds(clock,elapsed,remaining);
    else setText(clock,nf.format(Math.floor(elapsed/1000))+" "+t("秒"));
    delay=Math.min(delay,remaining);
  }
  if(Number.isFinite(delay))requestClockTimer=setTimeout(refreshRequestClocks,Math.ceil(delay));
}
function renderOverflowRounds(details,m) {
  details.classList.add("overflow-rounds");
  const valid=n=>Number.isSafeInteger(n)&&n>=0;
  const active=m.state==="captured"&&m.request_stage==="compacting";
  const add=(label,before,after,index)=>{
    const done=valid(after);
    const value=fact(details,label,compact(before)).lastChild;
    const failure=m.relay_error==="overflow_compaction_limit"?t("超时"):t("未完成");
    const result=el("span","overflow-round-after"," → "+(done?compact(after):active?"":failure));
    result.dataset.state=done?"complete":active?"working":"failed";
    if(!done&&active) {
      const spinner=el("span","overflow-round-spinner");
      spinner.setAttribute("role","img");
      spinner.setAttribute("aria-label",t("压缩中"));
      result.append(spinner);
    }
    value.append(result);
    value.dataset.hint=bytes(before)+" → "+(done?bytes(after):active?t("压缩中"):failure);
    if(index===undefined)return;
    const ms=m.overflow_round_durations_ms?.[index],started=m.overflow_round_started_ms;
    const duration=el("span","overflow-round-time");
    duration.dataset.hint=t("本轮耗时");
    if(!done&&active&&valid(started)&&started>0&&index===m.overflow_round_sizes.length-2) {
      duration.id="overflow-round-clock";
      duration.dataset.startedMs=String(started);
    } else if(Number.isFinite(ms)&&ms>=0) {
      duration.textContent=ms<1000?Math.round(ms)+" ms":(ms/1000).toFixed(1)+" "+t("秒");
      duration.dataset.hint+=" · "+nf.format(ms)+" ms";
    } else return;
    value.append(duration);
  };
  // A result becomes the input to the next round. The initial value already
  // reflects any reused summary and is not the size of the summary request.
  const sizes=m.overflow_round_sizes;
  if(Array.isArray(sizes)&&sizes.length>1) {
    for(let i=1;i<sizes.length;i++)if(valid(sizes[i-1]))add(overflowRoundLabel(i),sizes[i-1],sizes[i],i-1);
    return;
  }
  // Earlier relays retained only the aggregate. Never interpolate missing rounds.
  const before=m.overflow_original_wire_bytes,after=m.overflow_final_wire_bytes??m.relay_wire_bytes??m.outbound_wire_bytes;
  if(active&&m.overflow_round>0&&valid(m.overflow_current_wire_bytes)) {
    add(overflowRoundLabel(m.overflow_round),m.overflow_current_wire_bytes,null);
  } else if(overflowApplied(m)&&valid(before)&&valid(after)) {
    const calls=m.overflow_compaction_calls;
    if(calls>1)add(t("共 {count} 轮").replace("{count}",calls),before,after);
    else if(m.overflow_cache_hit)add(t("复用摘要"),before,after);
    else add(overflowRoundLabel(1),before,after);
  } else if(valid(m.overflow_current_wire_bytes)&&m.overflow_current_wire_bytes!==before) {
    fact(details,t("当前大小"),bytes(m.overflow_current_wire_bytes));
  }
}
function requestProtectionPanel(m) {
  const flags=packetProtection(m);
  const title=t("请求保护"),steps=panel(title,{headingTag:"h2"});
  steps.id="packet-protection-panel";
  steps.setAttribute("aria-label",title);
  const item=(key,category)=>{
    const triggered=flags[key];
    const section=el("section","protection-item");section.dataset.renderKey="protection:"+key;
    section.dataset.protection=category;section.dataset.mechanism=key;section.dataset.triggered=String(triggered);
    const heading=fact(section,t(protectionLabels[key]),triggered?"✓":"—"),status=heading.lastChild;
    heading.classList.add("protection-heading");status.classList.add("protection-status");
    status.setAttribute("role","img");status.setAttribute("aria-label",t(triggered?"已触发":"未触发"));steps.append(section);
    if(!triggered)return null;
    const details=el("div","protection-details");details.dataset.renderKey="protection-details";section.append(details);return details;
  };
  const tokens=value=>Number.isSafeInteger(value)&&value>=0?nf.format(value)+" Token":"—";
  const predictive=item("predictive","size");
  if(predictive)fact(predictive,t("上下文占用"),tokens(m.upstream_usage?.input_tokens));
  const overflow=item("overflow","size");
  if(overflow)renderOverflowRounds(overflow,m);
  const retry=item("retry","retry");
  if(retry)renderRetryTime(retry,m);
  return steps;
}
function bars(section, title, rows, total, bodyAvailable, detailsFor) {
  const p=panel(title), max=total||1;
  for(const [index,r] of rows.entries()) {
    const row=el("div","bar-row");
    row.dataset.renderKey="bar:"+r.key;
    const label=bodyAvailable&&r.path!==null?link(r.name,()=>goPath(r.path)):el("span","",r.name);
    label.classList.add("bar-label");
    label.dataset.hintOverflow="";
    const size=el("span","bar-value",bytes(r.bytes));
    const progress=el("progress");
    progress.max=max;
    progress.value=r.bytes??0;
    progress.setAttribute("aria-hidden","true");
    const percentage=el("span","bar-value",r.bytes==null?"—":(r.bytes/max*100).toFixed(1)+"%");
    const value=r.delta===0?"":signed(r.delta??null);
    const renderDetails=value?detailsFor?.(r):null;
    const tone=r.delta>0?" bar-delta-increase":r.delta<0?" bar-delta-decrease":"";
    const delta=el(renderDetails?"button":"span","bar-value bar-delta"+tone,value);
    if(value)delta.dataset.hint=t("相对上条可比请求");
    row.append(label,size,delta,progress,percentage);
    if(renderDetails) {
      const key=section+":"+r.key, expanded=expandedBreakdownRows.has(key);
      const details=el("ul","bar-change-details");
      details.setAttribute("role","list");
      details.id=section+"-size-change-"+index;
      details.hidden=!expanded;
      delta.type="button";
      delta.setAttribute("aria-label",r.name+" "+t("变化值")+" "+value);
      delta.setAttribute("aria-expanded",String(expanded));
      delta.setAttribute("aria-controls",details.id);
      delta.onclick=()=>{
        if(expandedBreakdownRows.has(key))expandedBreakdownRows.delete(key);
        else expandedBreakdownRows.add(key);
        renderOverview(state.detail);
      };
      if(expanded)details.append(renderDetails());
      row.append(details);
    }
    p.append(row);
  }
  return p;
}
function inputGroupRows(m) {
  if(!m?.input_groups||typeof m.input_groups!=="object"||Array.isArray(m.input_groups))return null;
  const legacy=requestBodyView&&requestBodyView.id===m.id&&!m.details_evicted
    ?requestBodyView.reasoningEncryptedBytes:null;
  const encrypted=m.reasoning_encrypted_bytes??(m.encrypted_content_bytes===0?0:legacy);
  const groups=[];
  for(const [category,size] of Object.entries(m.input_groups)) {
    if(!Number.isSafeInteger(size)||size<0)continue;
    if(category==="reasoning"&&Number.isSafeInteger(encrypted)&&encrypted>=0&&encrypted<=size) {
      groups.push({key:"reasoning/encrypted",category,component:"encrypted",name:t("推理密文"),bytes:encrypted,path:"/input"},
                  {key:"reasoning/plain",category,component:"plain",name:t("推理非密文"),bytes:size-encrypted,path:"/input"});
    } else {
      groups.push({key:"kind/"+category,category,name:kind(category),bytes:size,path:"/input"});
    }
  }
  return groups;
}
function inputBreakdown(m, comparison) {
  const rows=inputGroupRows(m), previous=comparison?.previous, before=inputGroupRows(previous);
  if(!rows)return [];
  if(before) {
    const beforeByKey=new Map(before.map(r=>[r.key,r.bytes]));
    const currentCategories=new Set(rows.map(r=>r.category));
    for(const r of before) {
      if(!currentCategories.has(r.category))rows.push({...r,bytes:0,path:null});
    }
    for(const r of rows) {
      const existed=Object.hasOwn(previous.input_groups,r.category);
      const previousSize=!existed?0:!r.component?previous.input_groups[r.category]:beforeByKey.get(r.key);
      r.delta=Number.isSafeInteger(previousSize)?r.bytes-previousSize:null;
    }
  }
  const itemsByCategory=Map.groupBy(comparison?.items??[],item=>item.kind);
  for(const r of rows) {
    const items=itemsByCategory.get(r.category)??[];
    if(r.component) {
      r.items=items.map(item=>({...item,...(item.components?.[r.component]??{delta:null,change:null})}))
        .filter(item=>item.delta!==0);
    } else if(Number.isSafeInteger(r.delta))r.items=items;
  }
  return rows.sort((a,b)=>b.bytes-a.bytes);
}
function fieldBreakdown(m, comparison) {
  const current=Array.isArray(m.top_fields)?m.top_fields:[];
  const previous=comparison?.previous;
  const data=comparison?.data;
  const before=Array.isArray(previous?.top_fields)?new Map(previous.top_fields.map(r=>[r.name,r.bytes])):null;
  const compared=Array.isArray(data?.fields)&&data.fields_available!==false&&data.state!=="details_unavailable"&&(!previous||before);
  const changes=new Map((compared?data.fields:[]).map(r=>[r.name,r]));
  const rows=current.map(r=>({...r,key:"field/"+r.name,path:"/"+r.name.replaceAll("~","~0").replaceAll("/","~1"),
    delta:before?r.bytes-(before.get(r.name)??0):compared?r.bytes-(changes.get(r.name)?.before??r.bytes):null}));
  if(Array.isArray(m.top_fields)) {
    const present=new Set(current.map(r=>r.name));
    for(const [name,size] of before??[...changes.values()].map(r=>[r.name,r.before])) {
      if(!present.has(name)&&size>0)rows.push({key:"field/"+name,name,bytes:0,path:null,delta:-size});
    }
  }
  const currentEnvelope=m.json_envelope_bytes, previousEnvelope=previous?.json_envelope_bytes;
  rows.push({key:"envelope",name:t("字段名、标点及空白"),bytes:currentEnvelope,path:"",
    delta:Number.isSafeInteger(currentEnvelope)&&Number.isSafeInteger(previousEnvelope)?currentEnvelope-previousEnvelope:null});
  return rows.sort((a,b)=>(b.bytes??0)-(a.bytes??0));
}
function inputItemChanges(items, bodyAvailable) {
  const labels={
    added:t("新增"),removed:t("移除"),grow:t("增大"),shrink:t("缩小"),changed:t("内容改变")
  };
  const fragment=document.createDocumentFragment();
  for(const item of items) {
    const row=el("li","bar-row");
    const entry=el("div","breakdown-item-entry"), index="#"+item.index;
    entry.append(bodyAvailable&&item.path?link(index,()=>goPath(item.path)):el("span","",index));
    if(item.name)entry.append(el("span","",item.name));
    const tone=item.delta>0?" bar-delta-increase":item.delta<0?" bar-delta-decrease":"";
    const status=el("span","bar-value"+tone), change=el("span","bar-value bar-delta"+tone);
    if(item.change)status.append(el("span","sr-only",t("变化")+" "),labels[item.change]);
    if(item.delta!==0)change.append(el("span","sr-only",t("变化值")+" "),signed(item.delta));
    row.append(entry,status,change);
    fragment.append(row);
  }
  return fragment;
}
function inputChangeDetails(row, current, comparison, bodyAvailable) {
  if(row.component&&comparison?.reasoningLookup&&!comparison.reasoningLookup.loading)
    loadReasoningChangeSizes(current,comparison).catch(fail);
  if(row.items?.length)return inputItemChanges(row.items,bodyAvailable);
  const summaryOnly=current.details_evicted||["summary_only","details_unavailable"].includes(comparison?.data?.state);
  const message=summaryOnly?"请求详情已回收，仅保留基本信息。":"暂无可比较的条目。";
  return el("li","muted",t(message));
}
function renderOverview(m) {
  const root=$("overview");
  if(m.inspection!=="json") {reconcileContent(root,el("p","muted",t("正文未展开：")+(t(m.inspection_error)||t("正文为空"))+t("。转发仍按原始正文进行。")));return;}
  const breakdown=el("div","size-breakdown"), bodyAvailable=!m.details_evicted;
  const fields=fieldBreakdown(m,breakdownComparison), input=inputBreakdown(m,breakdownComparison);
  const inputSize=m.top_fields?.find(r=>r.name==="input")?.bytes;
  breakdown.append(
    bars("fields",t("字段构成"),fields,m.decoded_bytes,bodyAvailable),
    bars("input",t("input 构成"),input,inputSize,bodyAvailable,
      row=>row.component||row.items?.length?()=>inputChangeDetails(row,m,breakdownComparison,bodyAvailable):null)
  );
  reconcileContent(root,breakdown);
}
function jsonValueNode(value,key=null,comma=false,root=false,path="",nodes=new Map(),depth=0) {
  const object=value!==null&&typeof value==="object", array=Array.isArray(value);
  const keys=object?Object.keys(value):[];
  const longString=!root&&typeof value==="string"&&value.length>180;
  const expandable=keys.length>0||longString;
  const collapsible=expandable&&!root;
  const node=el(collapsible?"details":"div",expandable?(root?"json-root":"json-node"):"json-line");
  const line=expandable?el(root?"div":"summary",root?"json-line":""):node;
  node.dataset.jsonPath=path;node.jsonLine=line;nodes.set(path,node);
  if(key!==null)line.append(el("span","json-key",JSON.stringify(key)),document.createTextNode(": "));
  if(longString) {
    const preview=el("span","json-string-short");
    preview.append(el("span","json-string",JSON.stringify(value.slice(0,120))),el("span","json-ellipsis"," …"));
    const full=el("span","json-string json-string-full");
    line.append(preview,full,document.createTextNode(comma?",":""));node.append(line);
    const expand=()=>{if(node.open&&!full.hasChildNodes())full.textContent=JSON.stringify(value);};
    node.jsonExpand=()=>{node.open=true;expand();};node.addEventListener("toggle",expand);
    return node;
  }
  if(!object||!keys.length) {
    const kind=value===null?"null":typeof value;
    line.append(el("span","json-"+kind,JSON.stringify(value)),document.createTextNode(comma?",":""));
    return node;
  }
  const close=(array?"]":"}")+(comma?",":"");
  line.append(document.createTextNode(array?"[":"{"));
  if(!root)line.append(el("span","json-collapsed"," … "+close));
  const children=el("div","json-children");
  // Indent the content, leaving a continuous left gutter for the return arrow.
  children.style.setProperty("--json-indent",(depth+1)*2+"ch");
  node.append(line,children,el("div","json-closing",close));
  let loaded=false,offset=0,more=null;
  const childPath=childKey=>path+"/"+childKey.replaceAll("~","~0").replaceAll("/","~1");
  function appendPage() {
    more?.remove();more=null;
    const fragment=document.createDocumentFragment(),end=Math.min(offset+100,keys.length);
    for(;offset<end;offset++) {
      const childKey=keys[offset];
      fragment.append(jsonValueNode(value[childKey],array?null:childKey,offset<keys.length-1,false,childPath(childKey),nodes,depth+1));
    }
    children.append(fragment);
    if(offset<keys.length) {
      more=el("button","json-more",t("展开更多…"));more.type="button";
      more.addEventListener("click",appendPage);children.append(more);
    }
  }
  function expand() {if((root||node.open)&&!loaded){loaded=true;appendPage();}}
  node.jsonExpand=()=>{if(collapsible)node.open=true;expand();};
  node.jsonReveal=childKey=>{
    const index=keys.indexOf(childKey);if(index<0)return null;
    node.jsonExpand();while(offset<=index)appendPage();
    return nodes.get(childPath(childKey));
  };
  if(root)expand();
  else node.addEventListener("toggle",expand);
  return node;
}
function requestTextMessages(body,sourceSizes) {
  const input=body?.input??body?.messages;
  const items=typeof input==="string"?[{role:"user",content:input}]:input;
  if(!Array.isArray(items))return [];
  const inputPath=body?.input!=null?"/input":"/messages";
  const calls=new Map();
  const messages=[];
  for(const [index,item] of items.entries()) {
    if(!item||typeof item!=="object")continue;
    const type=item.type??"message", path=typeof input==="string"?inputPath:`${inputPath}/${index}`;
    if(typeof type!=="string")continue;
    const created=item.internal_chat_message_metadata_passthrough?.create_time;
    const time=Number.isFinite(created)&&created>0?created:null;
    const size=sourceSizes?.[path];
    if(type==="message") {
      const role=item.role;
      if(role!=="user"&&role!=="assistant")continue;
      const text=requestContentText(item.content,role);
      if(text)messages.push({role,text,path,created:time});
      continue;
    }
    if(type==="agent_message") {
      const route=[item.author,item.recipient].filter(value=>typeof value==="string"&&value).join(" → ");
      messages.push({role:"agent",path,label:t("Agent 消息"),name:route,
        text:requestContentText(item.content),created:time});
      continue;
    }
    const output=type.endsWith("_output");
    const callType=type==="tool_search_output"?"tool_search_call":output?type.slice(0,-7):type;
    if(!Object.hasOwn(requestToolLabels,callType))continue;
    const callId=item.call_id||item.id;
    if(output) {
      const call=calls.get(callId);
      if(!call||isRequestAgentNotice(item))continue;
      const result=item.output??item.tools;
      const text=requestToolDetailText(result);
      const execution=call.type==="custom_tool_call"&&call.name==="exec"&&type==="custom_tool_call_output"
        ?requestExecResult(text,result):null;
      call.parts.push({label:t("工具返回"),path,size,text,execution,created:time});
      continue;
    }
    const toolLabel=requestToolLabels[callType];
    const name=typeof item.name==="string"&&item.name?item.name:toolLabel?t(toolLabel):"";
    const key=requestToolInputKey(item);
    const payload=key?item[key]:undefined;
    const text=requestToolDetailText(payload);
    const parts=text?[{label:requestEntryLabel({label:t("调用输入"),name}),path:path+"/"+key,text}]:[];
    const call={kind:"tool-call",type,path,label:t("工具调用"),name,size,preview:requestToolPreview(payload,text)||name,parts,created:time};
    messages.push(call);
    if(typeof callId==="string"&&callId)calls.set(callId,call);
  }
  return messages;
}
const requestToolLabels=Object.freeze({
  function_call:"",custom_tool_call:"",tool_search_call:"工具搜索",web_search_call:"网页搜索",
  file_search_call:"文件搜索",computer_call:"电脑操作",local_shell_call:"终端执行",image_generation_call:"图片生成"
});
function requestToolInputKey(item) {
  return ["arguments","input","action","queries","revised_prompt"].find(name=>item[name]!=null);
}
function requestContentText(content,role) {
  // Codex can send workspace context and image markers as standalone user text parts.
  const nativeUserContext=/^(?:# AGENTS\.md instructions[^\r\n]*\s+<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>|<environment_context>[\s\S]*<\/environment_context>|<image(?: name=[^<>\r\n]+)? path="[^"\r\n]+">(?:\s*<\/image>)?|<\/image>)$/u;
  const parts=Array.isArray(content)?content.map(part=>{
    if(role==="assistant"&&part?.type==="refusal")return part.refusal;
    if(["input_text","output_text","text"].includes(part?.type))return part.text;
  }):[content];
  return parts.filter(part=>{
    if(typeof part!=="string")return false;
    const trimmed=part.trim();
    return trimmed!==""&&(role!=="user"||!nativeUserContext.test(trimmed));
  }).join("\n");
}
function requestToolDetailText(value) {
  if(value==null)return "";
  if(typeof value==="string")return value.trim()?value:"";
  if(Array.isArray(value)&&value.every(part=>["input_text","output_text","text"].includes(part?.type)))
    return requestContentText(value);
  return JSON.stringify(value,null,2);
}
function requestExecResult(text,output) {
  const heading=/^Script completed\r?\nWall time ([0-9]+(?:\.[0-9]+)?) seconds?\r?\nOutput:(?:\r?\n|$)/u.exec(text);
  if(!heading)return null;
  let body=text.slice(heading[0].length);
  if(Array.isArray(output)&&body.startsWith("\n")) {
    const firstPart=output.find(part=>typeof part?.text==="string"&&part.text.trim());
    // A separate header block already ends with a newline before the text blocks are joined.
    if(firstPart?.text===heading[0])body=body.slice(1);
  }
  return {seconds:heading[1],body};
}
function requestToolPreview(payload,text) {
  let value=payload;
  if(typeof payload==="string"&&payload.trimStart().startsWith("{")) {
    try {value=JSON.parse(payload);} catch { /* Plain tool input can also start with a brace. */ }
  }
  const command=value?.cmd??value?.command;
  if(typeof command==="string"&&command.trim())return command.trim();
  if(Array.isArray(command)&&command.every(argument=>typeof argument==="string")) {
    return command.join(" ").trim()||text.trim();
  }
  return text.trim();
}
function isRequestAgentNotice(item) {
  if(item.type!=="function_call_output"||item.call_id!=null||typeof item.id!=="string"||!item.id)return false;
  const metadata=item.internal_chat_message_metadata_passthrough;
  if(item.namespace==="agent"&&typeof item.name==="string"&&item.name&&Object.hasOwn(item,"output")&&
      metadata&&typeof metadata==="object"&&!Array.isArray(metadata)) {
    return true;
  }
  if(!item.id.startsWith("fco_")||item.id.length<=4||Object.hasOwn(item,"call_id")||typeof item.output!=="string")return false;
  return /^<codex_delegation>\s*<source_thread_id>[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}<\/source_thread_id>\s*<input>[\s\S]*<\/input>\s*<\/codex_delegation>$/u.test(item.output.trim());
}
function requestEntryLabel({role,label=role,name}) {
  return name?`${label} · ${name}`:label;
}
function requestEntrySize(entry) {
  return Number.isSafeInteger(entry.size)&&entry.size>=0?bytes(entry.size):"";
}
function renderRequestEntryTime(created) {
  const date=created===null?null:new Date(created*1000),hasTime=date&&Number.isFinite(date.getTime());
  const time=hasTime
    ?el("time","request-message-time",dateFormat.format(date)+" "+clockFormat.format(date))
    :el("span","request-message-time","—");
  if(hasTime)time.setAttribute("datetime",date.toISOString());
  if(!hasTime)time.dataset.hint=t("未记录消息时间");
  return time;
}
function requestViewJump(entry,target=null) {
  const button=el("button","request-view-jump "+(target?"request-chat-jump":"request-data-jump"));
  button.type="button";
  button.dataset.hint=target?t("跳转到聊天视图"):t("跳转到数据视图");
  button.setAttribute("aria-label",button.dataset.hint+" · "+entry.path);
  button.setAttribute("aria-controls",target?"request-body-text":"json-tree");
  const icon=document.createElementNS("http://www.w3.org/2000/svg","svg"),arrow=document.createElementNS(icon.namespaceURI,"path");
  icon.setAttribute("viewBox","0 0 24 24");icon.setAttribute("aria-hidden","true");
  arrow.setAttribute("d","M4 12h12m-5-5 5 5-5 5M20 5v14");
  icon.append(arrow);button.append(icon);
  button.onclick=event=>{
    event.preventDefault();event.stopPropagation();
    jumpRequestBody(entry,target).catch(fail);
  };
  return button;
}
// Keep the return button in the summary's tab order while its overlay spans the whole item.
function jsonBlockOverlay(node) {
  if(!node.jsonOverlay) {
    node.jsonOverlay=el("span","json-block-overlay");
    node.jsonLine.prepend(node.jsonOverlay);
  }
  return node.jsonOverlay;
}
// Prefer the field actually shown in chat, skipping images and hidden context parts.
function requestChatFields(item,entry) {
  const call=entry.kind==="tool-call";
  const key=call?requestToolInputKey(item)??(item.name?"name":"type"):
    entry.role?"content":item.output!=null?"output":"tools";
  const value=item[key];
  if(Array.isArray(value)) {
    const index=value.findIndex(part=>{
      const text=requestContentText([part],entry.role);
      // The execution header can be a separate part, displayed as status rather than output.
      if(entry.execution?.body&&requestExecResult(text)?.body==="")return false;
      return Boolean(text);
    });
    if(index>=0)return [key,index,value[index].type==="refusal"?"refusal":"text"];
  }
  if(call&&value?.cmd!=null)return [key,"cmd"];
  if(call&&value?.command!=null)return [key,"command"];
  return [key];
}
function prepareRequestChatJump(element) {
  const view=requestBodyView;
  if(requestBodyTextMode||!view||view.id!==state.selected)return;
  // Hovering a field or closing bracket belongs to its containing message or tool item.
  const field=element.closest("[data-json-path]"),path=field?.dataset.jsonPath;
  if(field?.jsonOverlay?.firstElementChild)return field.jsonOverlay;
  const match=path?.match(/^\/(input|messages)(?:\/(\d+)(?=\/|$)|$)/);
  if(!match||(!match[2]&&typeof view.body[match[1]]!=="string"))return;
  const node=view.nodes.get(match[0]);
  if(!node||node.jsonOverlay?.firstElementChild)return node?.jsonOverlay;
  if(!view.chatTargets) {
    // A request can be opened directly in data mode. Reuse the same filtered and paired entries.
    const entries=view.messages??(view.inputEntries=requestTextMessages(view.body,view.sourceSizes));
    view.chatTargets=new Map();
    entries.forEach((entry,index)=>{
      if(entry.reply)return;
      view.chatTargets.set(entry.path,{entry,index});
      entry.parts?.forEach((part,partIndex)=>view.chatTargets.set(part.path,{entry:part,index,partIndex}));
    });
  }
  const target=view.chatTargets.get(match[0]);
  if(!target)return;
  const overlay=jsonBlockOverlay(node);
  if(match[2])overlay.fields=requestChatFields(view.body[match[1]][match[2]],target.entry);
  overlay.append(requestViewJump(target.entry,target));
  return overlay;
}
function positionRequestJump(block,top,bottom) {
  const button=block.querySelector(".request-view-jump");
  const box=(block.querySelector(".request-message-text")||block).getBoundingClientRect();
  const start=Math.max(top,box.top),end=Math.min(bottom,box.bottom);
  if(end<=start) {button.style.translate="";return;}
  let center=(start+end)/2;
  if(block.fields&&box.height<=bottom-top) {
    // Even hidden details descendants can report a size. Only follow open, loaded levels.
    let node=block.closest("[data-json-path]");
    for(const key of block.fields) {
      if(!node.open)break;
      const child=requestBodyView?.nodes.get(node.dataset.jsonPath+"/"+key);
      if(!child)break;
      node=child;
    }
    const line=node.jsonLine.getBoundingClientRect();
    if(line.top>=top&&line.bottom<=bottom)center=line.top+line.height/2;
  }
  const offset=center-box.top-box.height/2;
  button.style.translate=offset?"0 "+offset+"px":"";
}
function trackRequestJumps(root,findBlock) {
  // Only the hovered and keyboard-focused items can show arrows. Keep work independent of request size.
  const active=new Set();
  const resize=new ResizeObserver(update);
  function update() {
    if(!active.size)return;
    const top=root.getBoundingClientRect().top+root.clientTop,bottom=top+root.clientHeight;
    for(const block of active) {
      if(block.isConnected)positionRequestJump(block,top,bottom);
      else {resize.unobserve(block);active.delete(block);}
    }
  }
  function track(event) {
    const block=findBlock(event.target);
    if(!block||active.has(block))return;
    active.add(block);
    resize.observe(block);
    update();
  }
  function release(event) {
    for(const block of active) {
      const owner=block.closest("[data-json-path]")||block;
      if(owner.contains(event.relatedTarget)||owner.matches(":hover,:focus-within"))continue;
      block.querySelector(".request-view-jump").style.translate="";
      active.delete(block);
      resize.unobserve(block);
    }
  }
  resize.observe(root);
  root.addEventListener("pointerover",track);
  root.addEventListener("focusin",track);
  root.addEventListener("pointerout",release);
  root.addEventListener("focusout",release);
  root.addEventListener("scroll",update,{passive:true});
  root.addEventListener("toggle",update,true);
}
function renderRequestTextEntry(entry) {
  if(entry.role) {
    const message=el("div","request-message");
    message.dataset.role=entry.role;
    if(entry.reply)message.dataset.reply="true";
    const meta=el("div","request-message-meta");
    meta.append(el("strong","request-message-author",requestEntryLabel(entry)),renderRequestEntryTime(entry.created),requestViewJump(entry));
    message.append(meta);
    if(entry.text)message.append(el("p","request-message-text",entry.text));
    return message;
  }
  const expandable=Boolean(entry.parts?.length);
  const event=el(expandable?"details":"div","request-event");
  event.dataset.kind=entry.kind;
  const heading=el(expandable?"summary":"div","request-event-heading");
  heading.append(el("span","request-event-preview",entry.preview||entry.type),renderRequestEntryTime(entry.created),requestViewJump(entry));
  event.append(heading);
  if(expandable) {
    const panel=el("div","request-tool-details");
    for(const part of entry.parts) {
      const block=el("div","request-tool-part");
      const header=el("div","request-tool-detail-heading");
      header.append(el("strong","request-tool-detail-label",part.label));
      if(part.execution||part.created!==undefined) {
        const metadata=el("span","request-tool-detail-meta");
        if(part.execution)metadata.append(el("span","request-tool-detail-status",t("脚本完成")),el("span","",part.execution.seconds+" s"));
        if(part.created!==undefined)metadata.append(renderRequestEntryTime(part.created));
        header.append(metadata);
      }
      block.append(header);
      const text=part.execution?.body??part.text;
      if(text) {
        const detail=el("pre","request-event-detail");
        detail.append(el("code","",text));
        block.append(detail);
      }
      block.append(requestViewJump(part));
      panel.append(block);
    }
    event.append(panel);
  }
  return event;
}
function highlightAddedToolCalls() {
  const view=requestBodyView;
  if(state.tab!=="tree"||!requestBodyTextMode||!view?.toolRows?.size||view.id!==state.selected)return;
  if(!breakdownComparison) {
    loadBreakdownComparison(state.detail).catch(fail);
    return;
  }
  if(!breakdownComparison.data)return;
  // Diff paths refer to the original input, before hidden items and paired outputs are folded.
  for(const item of breakdownComparison.items) {
    if(item.change!=="added")continue;
    const row=view.toolRows.get(item.path);
    if(row)row.dataset.added="true";
  }
  view.toolRows.clear();
}
function scrollRequestTextOnFirstShow() {
  const view=requestBodyView;
  if(!view?.messages||view.id!==state.selected||view.textScrollInitialized)return;
  const root=$("request-body-text");
  // The body can finish loading while its tab is hidden.
  if(root.hidden||!root.clientHeight)return;
  root.scrollTop=root.scrollHeight;
  view.textScrollInitialized=true;
}
function requestReplyEntry(m) {
  if(!m||m.details_evicted)return null;
  const summary=m.response_summary;
  const reply=m.response_detail??summary;
  if(typeof reply?.text!=="string"||!reply.text.trim())return null;
  const incomplete=["failed","cancelled","incomplete","interrupted"].includes(summary?.status);
  const created=Number.isFinite(m.created)&&Number.isFinite(m.duration_ms)?m.created+m.duration_ms/1000:null;
  return {role:"assistant",reply:true,created,text:reply.text,response:reply,
    path:m.response_detail?"/response_detail":"/response_summary",
    name:reply.text_truncated?t("已截断"):incomplete?t("未完成"):""};
}
function appendRequestReply(m) {
  const view=requestBodyView;
  if(!view?.messages||view.id!==m.id||view.id!==state.selected||view.messages.at(-1)?.reply)return;
  const reply=requestReplyEntry(m);
  if(!reply)return;
  const root=$("request-body-text"),query=$("tree-query").value.trim();
  const follow=root.clientHeight>0&&!query&&root.scrollHeight-root.scrollTop-root.clientHeight<=3&&!hasTextSelectionWithin(root);
  const node=renderRequestTextEntry(reply);
  // Leave selected text and expanded tool calls intact when the response finishes.
  if(view.messages.length)root.append(node);
  else root.replaceChildren(node);
  view.messages.push(reply);
  if(!requestBodyTextMode)return;
  view.output=null;
  setRequestBodyActions(view,true);
  if(follow)root.scrollTop=root.scrollHeight;
  if(query&&!query.startsWith("/")&&!$("body-results").hidden)searchBody(query,false).catch(fail);
}
function showRequestBodyPage(chat,animate) {
  const pages=$("request-body-pages"),data=$("json-tree"),text=$("request-body-text");
  data.inert=chat;
  text.inert=!chat;
  const settle=()=>{
    data.hidden=data.inert;
    text.hidden=text.inert;
    pages.slide?.cancel();
    pages.slide=null;
    if(data.hidden)clearResponseSection();
  };
  if(!animate||!pages.animate||!pages.clientWidth||!motionEnabled())return settle();
  if(pages.slide) {
    // Reversing the running track preserves its exact position on rapid switches.
    pages.slide.reverse();
    return;
  }
  data.hidden=text.hidden=false;
  const ends=["translateX(-100%)","translateX(0)"];
  const slide=pages.slide=pages.animate({transform:chat?ends.reverse():ends},{
    duration:260,easing:"cubic-bezier(.22,.75,.25,1)",fill:"both"
  });
  slide.onfinish=()=>{if(pages.slide===slide)settle();};
}
function setRequestBodyTextMode(enabled,animate=false) {
  const changed=requestBodyTextMode!==enabled;
  requestBodyTextMode=enabled;
  const view=requestBodyView,root=$("request-body-text"),available=view?.id===state.selected;
  const showText=enabled&&available;
  if(showText&&!view.messages) {
    view.messages=view.inputEntries??requestTextMessages(view.body,view.sourceSizes);
    const reply=state.detail?.id===view.id?requestReplyEntry(state.detail):null;
    if(reply)view.messages.push(reply);
    const fragment=document.createDocumentFragment();
    view.toolRows=new Map();
    for(const entry of view.messages) {
      const row=renderRequestTextEntry(entry);
      if(entry.kind==="tool-call")view.toolRows.set(entry.path,row);
      fragment.append(row);
    }
    if(!fragment.firstChild)fragment.append(el("p","muted",t("没有可显示的消息或活动。")));
    root.replaceChildren(fragment);
  }
  const jsonMode=$("request-body-json-mode"),chatMode=$("request-body-chat-mode");
  jsonMode.checked=!enabled;
  chatMode.checked=enabled;
  jsonMode.disabled=chatMode.disabled=!available;
  showRequestBodyPage(showText,animate&&changed&&available);
  if(showText) {
    highlightAddedToolCalls();
    scrollRequestTextOnFirstShow();
  }
  if(available)setRequestBodyActions(view,showText);
}
function clearRequestBodyExport() {
  $("json-export").removeAttribute("href");
  const feedback=$("json-copy-feedback");delete feedback.copyRequest;clearCopyFeedback(feedback);
}
function requestExportText(view,showText) {
  return showText
    ?view.messages.map(entry=>{
      const lines=[[requestEntryLabel(entry),requestEntrySize(entry)].filter(Boolean).join(" · ")];
      if(entry.parts) {
        for(const part of entry.parts) {
          lines.push([part.label,requestEntrySize(part)].filter(Boolean).join(" · "));
          if(part.text)lines.push(part.text);
        }
      } else if(entry.text)lines.push(entry.text);
      return lines.join("\n")+"\n";
    }).join("\n")
    :requestJsonText(view.body);
}
function setRequestBodyActions(view,showText) {
  const extension=showText?"txt":"json";
  if(view.output?.extension===extension)return;
  // Large bodies are already available in the view. Serialize only when the user
  // actually copies or saves one, without holding a second string and a Blob.
  view.output={extension,get text(){return requestExportText(view,showText);}};
  clearRequestBodyExport();
  const copy=$("json-copy"),exportLink=$("json-export");
  const empty=showText&&!view.messages.length;
  const copyLabel=t(showText?"复制文本":"复制 JSON"),exportLabel=t(showText?"导出文本":"导出 JSON");
  copy.dataset.hint=copyLabel;copy.setAttribute("aria-label",copyLabel);copy.disabled=empty;
  exportLink.dataset.hint=exportLabel;exportLink.setAttribute("aria-label",exportLabel);
  exportLink.setAttribute("aria-disabled",String(empty));
  if(empty)return;
  exportLink.href="#";exportLink.download="codex-request-"+view.id+"."+extension;
}
function exportRequestBody(event) {
  const link=event.currentTarget,view=requestBodyView;
  if(!view||view.id!==state.selected||!view.output||link.getAttribute("aria-disabled")==="true") {
    event.preventDefault();return;
  }
  const type=view.output.extension==="txt"?"text/plain;charset=utf-8":"application/json;charset=utf-8";
  const url=URL.createObjectURL(new Blob([view.output.text],{type}));
  link.href=url;
  setTimeout(()=>{
    if(link.href===url)link.href="#";
    URL.revokeObjectURL(url);
  },1000);
}
function clearResponseSection() {
  if(requestBodyView?.responseSection) {
    if(requestBodyView.responseSection.contains(requestBodyHighlight))clearJsonFocus();
    requestBodyView.responseSection.remove();requestBodyView.responseSection=null;
  }
}
function beginBodyQuery(keepResponse=false) {
  clearTimeout(treeQueryTimer);
  $("body-search-loading").hidden=true;
  if(!keepResponse)clearResponseSection();
  return ++requestBodySequence;
}
async function setBodyResults(content,animate=true) {
  const root=$("body-results");
  const slideEnabled=animate&&root.animate&&motionEnabled();
  const from=slideEnabled?root.offsetHeight:0;
  root.slide?.cancel();
  root.slide=null;
  root.inert=!content;
  if(content) {
    root.replaceChildren(content);root.scrollTop=0;root.hidden=false;
  }
  const to=slideEnabled&&content?root.offsetHeight:0;
  if(from!==to) {
    // Animate the actual occupied space, including the padding at the ends of the slide.
    const frame=height=>height?{height:height+"px",opacity:1}
      :{height:"0px",paddingBlock:"0px",borderBlockEndWidth:"0px",opacity:0};
    const slide=root.slide=root.animate([frame(from),frame(to)],{duration:180,easing:"cubic-bezier(.22,.8,.28,1)"});
    try {await slide.finished;} catch {return;} // Replaced by another query or packet.
    if(root.slide!==slide)return;
    root.slide=null;
  }
  if(!content){root.hidden=true;root.replaceChildren();}
}
function clearJsonActions() {
  clearRequestBodyExport();
  $("json-actions").hidden=true;
  $("request-body-text").replaceChildren();
  setBodyResults(null,false);
  setRequestBodyTextMode(requestBodyTextMode);
}
function releaseRequestBody() {
  state.path="";state.text=null;
  $("tree-query").value="";
  beginBodyQuery();
  requestBodyCache?.controller?.abort();
  requestBodyCache=null;requestBodyView=null;
  clearJsonFocus();clearJsonActions();
  $("json-tree").replaceChildren();
}
function copyRequestBody() {
  const view=requestBodyView;
  if(view?.id!==state.selected)return;
  const text=view?.output?.text;
  if(text)return copyWithFeedback(text,$("json-copy-feedback"));
}
function clearJsonFocus() {
  requestBodyHighlight?.classList.remove("json-focused");requestBodyHighlight=null;
}
function retainedReasoningItemBytes(item,path,sizes,total) {
  if(item?.type!=="reasoning"||!Number.isSafeInteger(total)||total<=0||sizes?.[path]!==total)return null;
  if(typeof item.encrypted_content!=="string")return 0;
  const ciphertext=sizes[`${path}/encrypted_content`];
  return Number.isSafeInteger(ciphertext)&&ciphertext>=2&&ciphertext<=total?ciphertext-2:null;
}
function retainedReasoningEncryptedBytes({body,source_sizes:sizes},reasoningBytes) {
  if(!Array.isArray(body?.input)||!sizes)return null;
  let total=0,encrypted=0;
  for(const [index,item] of body.input.entries()) {
    if(item?.type!=="reasoning")continue;
    const path=`/input/${index}`,size=sizes[path];
    const ciphertext=retainedReasoningItemBytes(item,path,sizes,size);
    if(ciphertext===null)return null;
    total+=size;
    encrypted+=ciphertext;
  }
  return total===reasoningBytes?encrypted:null;
}
function requestJsonText(body) {return JSON.stringify(body,null,2)+"\n";}
function requestBodyData(id) {
  if(requestBodyCache?.id===id)return requestBodyCache.promise;
  const pending={id,promise:null,controller:new AbortController()};
  pending.promise=api("/api/packets/"+id+"/export",undefined,pending.controller.signal).then(({view,metadata})=>{
    if(!view||!Object.hasOwn(view,"body"))throw new Error("此请求没有可解析的 JSON 正文");
    const reasoningBytes=metadata?.input_groups?.reasoning;
    const reasoningEncryptedBytes=metadata?.reasoning_encrypted_bytes==null&&reasoningBytes>0
      ?retainedReasoningEncryptedBytes(view,reasoningBytes):null;
    return {body:view.body,sourceSizes:view.source_sizes,reasoningEncryptedBytes};
  }).catch(error=>{if(requestBodyCache===pending)requestBodyCache=null;throw error;});
  if(state.selected===id)requestBodyCache=pending;
  return pending.promise;
}
async function loadLegacyFields(m) {
  if(m.details_evicted||m.inspection!=="json")return;
  const reasoning=state.tab==="overview"&&m.input_groups?.reasoning>0&&m.reasoning_encrypted_bytes==null&&m.encrypted_content_bytes!==0;
  const images=state.tab==="headers"&&!m.image_path_rewrites&&!Array.isArray(m.image_paths)&&
    specialRequestKind(m,sessionSummaries.find(row=>row.thread_id===m.thread_id))==="image_analysis";
  if(!reasoning&&!images)return;
  // Older captures lack these fields. Read the missing values without building
  // the JSON tree or the chat transcript for an inactive tab.
  try {
    const data=await requestBodyData(m.id);
    if(state.detail!==m)return;
    if(reasoning&&data.reasoningEncryptedBytes!=null) {
      m.reasoning_encrypted_bytes=data.reasoningEncryptedBytes;
      if(state.tab==="overview")renderOverview(m);
    }
    if(images) {
      m.image_paths=requestImagePaths(m,data.body);
      if(state.tab==="headers")renderHeaders(m);
    }
  } catch(error) {
    if(state.detail===m&&error.name!=="AbortError")throw error;
  }
}
async function ensureJsonView(id,sequence) {
  if(state.detail?.id===id&&state.detail.details_evicted)throw new Error("请求详情已回收，仅保留基本信息。");
  if(requestBodyView?.id===id&&requestBodyView.language===uiI18n.language)return requestBodyView;
  const root=$("json-tree");
  showLoading(root,"正在加载请求正文…");
  requestBodyView=null;clearJsonFocus();clearJsonActions();
  const {body,sourceSizes,reasoningEncryptedBytes}=await requestBodyData(id);
  if(state.selected!==id||sequence!==requestBodySequence)return null;
  const nodes=new Map(),node=jsonValueNode(body,null,false,true,"",nodes);
  root.replaceChildren(node);root.scrollTop=0;root.scrollLeft=0;
  requestBodyView={id,body,sourceSizes,nodes,root:node,language:uiI18n.language,reasoningEncryptedBytes};
  if(state.detail?.id===id) {
    if(state.tab==="overview"&&reasoningEncryptedBytes!=null&&state.detail.reasoning_encrypted_bytes==null)renderOverview(state.detail);
    renderHeaders(state.detail);
  }
  setRequestBodyTextMode(requestBodyTextMode);
  $("json-actions").hidden=false;
  return requestBodyView;
}
function rememberBodyPosition(view,container) {
  if(view.searchOrigin?.container===container)return;
  const {scrollTop:top,scrollLeft:left,scrollHeight,clientHeight}=container;
  const origin=view.searchOrigin={container,top,left,bottom:scrollHeight>clientHeight&&scrollHeight-top-clientHeight<=3};
  if(!top||origin.bottom)return;
  // Expanding an earlier tool or JSON node changes the scroll offset of the reading position.
  // Descend only through visible tree levels, even for very long requests.
  const edge=container.getBoundingClientRect().top;
  let parent=container;
  do {
    const rows=parent.children;
    let lo=0,hi=rows.length;
    while(lo<hi) {
      const mid=(lo+hi)>>>1;
      if(rows[mid].getBoundingClientRect().bottom<=edge)lo=mid+1;else hi=mid;
    }
    parent=rows[lo];
  } while(parent?.matches(".json-root,.json-children,.json-node[open]"));
  if(parent) {
    origin.anchor=parent;
    origin.offset=parent.getBoundingClientRect().top-edge;
  }
}
function scrollBodyTo(container,top,left=0,instant=false) {
  return container.scrollTo({top,left,behavior:!instant&&motionEnabled()?"smooth":"instant"});
}
function restoreBodyPosition({container,anchor,offset,top,left,bottom}) {
  if(bottom)return scrollBodyTo(container,container.scrollHeight,left);
  if(anchor?.getClientRects().length) {
    top=container.scrollTop+anchor.getBoundingClientRect().top-container.getBoundingClientRect().top-offset;
  }
  return scrollBodyTo(container,top,left);
}
function focusRequestBodyLine(container,item,instant=false) {
  if(item.jsonLine)jsonBlockOverlay(item);
  clearJsonFocus();requestBodyHighlight=item;item.classList.add("json-focused");
  const offset=item.getBoundingClientRect().top-container.getBoundingClientRect().top;
  return scrollBodyTo(container,Math.max(0,container.scrollTop+offset-container.clientHeight*.35),0,instant);
}
function focusJsonPath(view,path,instant=false) {
  if(path&&(!path.startsWith("/")||/~(?![01])/.test(path)))throw new Error("JSON 路径不存在。");
  const segments=path?path.slice(1).split("/").map(segment=>segment.replace(/~1/g,"/").replace(/~0/g,"~")):[];
  let value=view.body;
  for(const segment of segments) {
    if(value===null||typeof value!=="object"||!Object.prototype.hasOwnProperty.call(value,segment))throw new Error("JSON 路径不存在。");
    value=value[segment];
  }
  let node=view.root;
  for(const segment of segments)node=node.jsonReveal(segment);
  node.jsonExpand?.();
  return focusRequestBodyLine($("json-tree"),node,instant);
}
async function loadTree(path) {
  if(!state.selected)return;
  const id=state.selected,sequence=beginBodyQuery();
  state.path=path;$("tree-query").value=path;
  const closing=setBodyResults(null,!!path);
  $("request-body-view").hidden=false;clearJsonFocus();
  $("tree-query").disabled=!!state.detail?.details_evicted;
  if(state.detail?.details_evicted) {
    requestBodyView=null;requestBodyCache=null;clearJsonActions();
    $("json-tree").textContent=t("请求详情已回收，仅保留基本信息。");return;
  }
  try {
    const [view]=await Promise.all([ensureJsonView(id,sequence),closing]);
    if(!view||state.selected!==id||sequence!==requestBodySequence)return;
    if(path) {
      rememberBodyPosition(view,$("json-tree"));
      await focusJsonPath(view,path);
    } else {
      view.searchOrigin=null;
      $("json-tree").scrollTop=0;$("json-tree").scrollLeft=0;
    }
  } catch(error) {
    if(state.selected===id&&sequence===requestBodySequence) {
      if(!requestBodyView)$("json-tree").replaceChildren();
      fail(error);
    }
  }
}
async function goPath(path) {setRequestBodyTextMode(false,state.tab==="tree");showTab("tree",{loadBody:false});await loadTree(path);}
async function jumpRequestBody(entry,target) {
  const view=requestBodyView;
  if(!view||view.id!==state.selected)return;
  const chat=!!target,sequence=beginBodyQuery(chat);
  if(!$("body-results").hidden)await setBodyResults(null);
  if(sequence!==requestBodySequence||view!==requestBodyView||view.id!==state.selected)return;
  $("tree-query").value=state.path=chat||entry.reply?"":entry.path;
  setRequestBodyTextMode(chat,true);
  // Place the destination before the first slide frame, without a second vertical animation.
  if(chat) {
    view.searchOrigin=null;
    const root=$("request-body-text"),row=root.children[target.index];
    let line=row;
    if(target.partIndex!==undefined) {
      row.open=true;
      line=row.querySelectorAll(".request-tool-detail-heading")[target.partIndex];
    }
    focusRequestBodyLine(root,line,true);
  } else if(entry.reply) {
    view.searchOrigin=null;
    // The visible reply belongs to the response. Keep it out of the request's node map and export.
    const section=view.responseSection=el("section","json-response");
    const response=jsonValueNode(entry.response,null,false,true,entry.path);
    const text=response.jsonReveal("text");
    text.jsonExpand?.();
    jsonBlockOverlay(text).append(requestViewJump(entry,{index:view.messages.length-1}));
    section.append(el("h3","",t("本次响应")),response);
    $("json-tree").append(section);
    focusRequestBodyLine($("json-tree"),text,true);
  } else {
    rememberBodyPosition(view,$("json-tree"));
    focusJsonPath(view,entry.path,true);
  }
  const focus=requestBodyHighlight.matches("details")?requestBodyHighlight.firstElementChild:requestBodyHighlight;
  if(focus.tagName!=="SUMMARY")focus.tabIndex=-1;
  focus.focus({preventScroll:true});
}
async function switchRequestBodyTextMode(enabled) {
  if(enabled===requestBodyTextMode)return;
  beginBodyQuery(enabled);
  setRequestBodyTextMode(enabled,true);
  const query=$("tree-query").value.trim();
  if(query&&!query.startsWith("/"))await searchBody(query);
  else await setBodyResults(null);
}
function scheduleTreeQuery(event) {
  beginBodyQuery();
  $("body-results").inert=true;clearJsonFocus();
  if(event.isComposing||!state.selected)return;
  if(!$("tree-query").value.trim()) {submitTreeQuery().catch(fail);return;}
  treeQueryTimer=setTimeout(()=>submitTreeQuery().catch(fail),180);
}
async function submitTreeQuery() {
  clearTimeout(treeQueryTimer);
  if(!state.selected)return;
  const query=$("tree-query").value.trim();
  if(query.startsWith("/")) {
    await goPath(query);
  } else if(!query) {
    const view=requestBodyView;
    if(view?.id!==state.selected)return loadTree("");
    const sequence=beginBodyQuery(),origin=view.searchOrigin;
    state.path="";clearJsonFocus();
    await setBodyResults(null);
    if(sequence!==requestBodySequence||view!==requestBodyView)return;
    view.searchOrigin=null;
    if(origin&&!origin.container.hidden)await restoreBodyPosition(origin);
  } else await searchBody(query);
}
function requestTextSearchHits(messages,query) {
  const needle=query.toLowerCase(),hits=[];
  for(const [index,entry] of messages.entries()) {
    const label=requestEntryLabel(entry);
    let preview=null;
    for(const part of entry.parts??[entry]) {
      const offset=part.text.toLowerCase().indexOf(needle);
      if(offset<0&&(!entry.parts||!part.label.toLowerCase().includes(needle)))continue;
      preview=part.text.slice(Math.max(0,offset-45),Math.max(0,offset)+150);
      break;
    }
    if(preview===null) {
      if(entry.role==="user"||entry.role==="assistant")continue;
      const shown=entry.preview??entry.text??"";
      if(!label.toLowerCase().includes(needle)&&!shown.toLowerCase().includes(needle))continue;
      preview=shown.slice(0,150);
    }
    hits.push({index,label:label+" · "+(index+1),preview});
    if(hits.length===60)break;
  }
  return hits;
}
async function searchBody(query,focusFirst=true) {
  const id=state.selected,sequence=beginBodyQuery(),root=$("body-results"),textMode=requestBodyTextMode;
  const loading=$("body-search-loading");
  $("request-body-view").hidden=false;
  if(focusFirst)clearJsonFocus();
  try {
    const pending=ensureJsonView(id,sequence);
    root.inert=true;loading.hidden=textMode;
    const [view,jsonHits]=await Promise.all([pending,textMode?null:api("/api/packets/"+id+"/search?q="+encodeURIComponent(query))]);
    if(!view||state.selected!==id||sequence!==requestBodySequence||$("tree-query").value.trim()!==query)return;
    const results=textMode?requestTextSearchHits(view.messages,query):jsonHits;
    const textRoot=$("request-body-text");
    rememberBodyPosition(view,textMode?textRoot:$("json-tree"));
    const jump=hit=>{
      if(!textMode)return loadTree(hit.path);
      const line=textRoot.children[hit.index];
      if(!line)return;
      if(line.tagName==="DETAILS")line.open=true;
      return focusRequestBodyLine(textRoot,line);
    };
    const content=document.createDocumentFragment();
    content.append(el("small","muted",t("找到 ")+results.length+t(" 项（最多 60 项）")));
    for(const hit of results) {
      const n=el("div","search-hit");
      n.append(link(hit.label||hit.path||t("根节点"),()=>jump(hit)),el("p","",hit.preview));content.append(n);
    }
    loading.hidden=true;
    await setBodyResults(content);
    if(sequence!==requestBodySequence||view!==requestBodyView)return;
    if(results.length&&focusFirst) {
      if(textMode)await jump(results[0]);
      else {state.path=results[0].path||"";await focusJsonPath(view,state.path);}
    }
  } catch(error) {
    if(state.selected===id&&sequence===requestBodySequence) {
      setBodyResults(null);
      if(!requestBodyView)$("json-tree").replaceChildren();
      fail(error);
    }
  } finally {
    if(sequence===requestBodySequence)loading.hidden=true;
  }
}
function reasoningItemCiphertextBytes(item) {
  const size=item.reasoning_encrypted_bytes,total=item.bytes;
  return Number.isSafeInteger(total)&&Number.isSafeInteger(size)&&size>=0&&size<=total?size:null;
}
function packetDiffItems(data) {
  const measuredChange=(before,after)=>({before,after,delta:(after??0)-(before??0),
    change:before===null?"added":after===null?"removed":after>before?"grow":after<before?"shrink":"changed"});
  const componentChange=(before,after)=>before===after?{before,after,delta:0,change:null}:measuredChange(before||null,after||null);
  const slot=item=>JSON.stringify([item.index,item.kind,item.name||""]);
  const removed=data.removed||[],oldBySlot=new Map(removed.map(item=>[slot(item),item])),used=new Set(),items=[];
  const itemRow=(beforeItem,afterItem)=>{
    const item=afterItem||beforeItem,before=beforeItem?.bytes??null,after=afterItem?.bytes??null;
    const row={index:item.index,kind:item.kind,name:item.name||"",...measuredChange(before,after),
      path:afterItem?(afterItem.path||"/input/"+afterItem.index):null};
    if(item.kind==="reasoning") {
      const prior=beforeItem?reasoningItemCiphertextBytes(beforeItem):0;
      const next=afterItem?reasoningItemCiphertextBytes(afterItem):0;
      if(prior!==null&&next!==null) {
        const beforePlain=(before??0)-prior,afterPlain=(after??0)-next;
        row.components={encrypted:componentChange(prior,next),plain:componentChange(beforePlain,afterPlain)};
      }
    }
    return row;
  };
  for(const item of data.added||[]) {
    const previous=oldBySlot.get(slot(item));
    if(previous&&!used.has(previous)) {used.add(previous);items.push(itemRow(previous,item));}
    else items.push(itemRow(null,item));
  }
  for(const item of removed)if(!used.has(item))items.push(itemRow(item,null));
  return items.sort((a,b)=>a.index-b.index||Number(a.change!=="removed")-Number(b.change!=="removed"));
}
async function resolveReasoningItemSizes(items,id) {
  const needsSize=item=>item.kind==="reasoning"&&reasoningItemCiphertextBytes(item)===null;
  if(!items.some(needsSize))return items;
  let retained;
  try {retained=await requestBodyData(id);}
  catch(_) {return items;}
  return items.map(item=>{
    if(!needsSize(item))return item;
    const path=`/input/${item.index}`;
    const size=retainedReasoningItemBytes(retained.body?.input?.[item.index],path,retained.sourceSizes,item.bytes);
    return size===null?item:{...item,reasoning_encrypted_bytes:size};
  });
}
async function loadReasoningChangeSizes(current,comparison) {
  const lookup=comparison.reasoningLookup;
  if(!lookup||lookup.loading)return;
  lookup.loading=true;
  const [added,removed]=await Promise.all([
    resolveReasoningItemSizes(lookup.diff.added,current.id),
    resolveReasoningItemSizes(lookup.diff.removed,lookup.previousId)
  ]);
  if(breakdownComparison!==comparison||state.selected!==current.id)return;
  comparison.items=packetDiffItems({added,removed});
  comparison.reasoningLookup=null;
  renderOverview(state.detail);
}
function isPreviousComparisonPacket(previous,current) {
  return !!previous&&!isToolSearch(previous)&&(!previous.inspection||previous.inspection==="json")&&
    previous.thread_id===current.thread_id&&previous.source===current.source&&previous.created<current.created;
}
async function loadBreakdownComparison(current) {
  if(breakdownComparison||current.inspection!=="json"||!current.thread_id||isToolSearch(current))return;
  const comparison={data:null,previous:null,items:[]};
  breakdownComparison=comparison;
  const active=()=>breakdownComparison===comparison&&state.selected===current.id;
  try {
    const data=await api("/api/packets/"+current.id+"/diff");
    if(!active()||!data?.previous_id)return;
    const previousId=data.previous_id;
    let previous;
    try {previous=await api("/api/packets/"+previousId+"?view=detail");}
    catch(error) {if(error.status===404)return;throw error;}
    // Neither the field deltas nor the tool highlights are valid without the same baseline.
    if(!active()||previous?.id!==previousId||!isPreviousComparisonPacket(previous,current))return;
    const {state:comparisonState,fields,fields_available,decoded_delta,compressed_delta}=data;
    comparison.data={state:comparisonState,fields,fields_available,decoded_delta,compressed_delta};
    if(!current.details_evicted&&!previous.details_evicted) {
      const diff={added:data.added??[],removed:data.removed??[]};
      comparison.items=packetDiffItems(diff);
      if(comparison.items.some(item=>item.kind==="reasoning"&&!item.components))
        comparison.reasoningLookup={diff,previousId:previous.id,loading:false};
    }
    const {top_fields,input_groups,json_envelope_bytes,reasoning_encrypted_bytes,encrypted_content_bytes,decoded_bytes,
      outbound_wire_bytes,usage_override_request_bytes,overflow_original_wire_bytes}=previous;
    comparison.previous={top_fields,input_groups,json_envelope_bytes,reasoning_encrypted_bytes,encrypted_content_bytes,decoded_bytes,
      outbound_wire_bytes,usage_override_request_bytes,overflow_original_wire_bytes};
    if(state.tab==="tree")highlightAddedToolCalls();
    if(state.tab==="overview")renderOverview(state.detail);
  } catch(error) {
    if(!active())return;
    breakdownComparison=null;
    if(error.status!==404)throw error;
  }
}
function localImagePath(value) {
  if(typeof value!=="string"||value.length>4096)return null;
  value=value.trim();
  if(/^file:/i.test(value)) {
    try {const url=new URL(value);value=decodeURIComponent((url.hostname&&url.hostname!=="localhost"?"//"+url.hostname:"")+url.pathname).replace(/^\/([A-Za-z]:[/\\])/,"$1");}
    catch(_) {return null;}
  }
  return !/[\r\n]/.test(value)&&/\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif|avif)$/i.test(value)&&(/^(?:[A-Za-z]:[/\\]|\/|\\\\)/.test(value))?value:null;
}
function requestImagePaths(meta,body) {
  if(meta.image_path_rewrites)return [];
  const retired=/(?:^|[\\/])CodexRequestOptimizer[\\/](?:[a-f\d]{32}|codex-clipboard-[a-f\d-]{36})\.(?:png|jpe?g|webp|gif)$/i;
  const contextPath=value=>{const path=localImagePath(value);return path&&!retired.test(path)?path:null;};
  const sources=new Set();
  for(const value of [body?.client_metadata,body?.metadata]) {
    if(!value||typeof value!=="object"||Array.isArray(value))continue;
    const candidates=[value];
    for(const key of ["x-codex-turn-metadata","x-codex-client-metadata"]) {
      let nested=value[key];
      if(typeof nested==="string"&&nested.length<=65536)try{nested=JSON.parse(nested);}catch(_){continue;}
      if(nested&&typeof nested==="object"&&!Array.isArray(nested))candidates.push(nested);
    }
    for(const candidate of candidates)if(candidate.codex_inspector_request_kind==="image_analysis") {
      const path=localImagePath(candidate.codex_inspector_image_source_path);if(path)sources.add(path);
    }
  }
  if(sources.size===1)return [...sources].map(contextPath).filter(Boolean);
  const paths=new Set(), add=value=>{const path=contextPath(value);if(path&&paths.size<32)paths.add(path);};
  if(Array.isArray(meta.image_paths))meta.image_paths.forEach(add);
  for(const item of Array.isArray(body?.input)?body.input:[]) {
    if(item?.role!=="user")continue;
    for(const part of typeof item.content==="string"?[{text:item.content}]:Array.isArray(item.content)?item.content:[]) {
      if(!part||typeof part!=="object")continue;
      if(part.type==="input_image")for(const key of ["image_path","path","image_url"])add(part[key]);
      if(typeof part.text==="string") {
        add(part.text);
        for(const match of part.text.matchAll(/<image\b[^>]*\bpath=["']([^"'\r\n]+)["'][^>]*>/g))add(match[1]);
      }
    }
  }
  return [...paths];
}
function imagePathGroups(paths) {
  const groups=new Map();
  for(const path of paths) {
    const split=Math.max(path.lastIndexOf("/"),path.lastIndexOf("\\"));
    const directory=path.slice(0,split+1),name=path.slice(split+1);
    const windows=/^(?:[A-Za-z]:[/\\]|\\\\|\/\/)/.test(path);
    const key=windows?"windows:"+directory.replace(/\\/g,"/").replace(/\/+/g,"/").toLowerCase():"path:"+directory;
    if(!groups.has(key))groups.set(key,{directory,files:[]});
    groups.get(key).files.push({name,path});
  }
  return [...groups.values()];
}
const imagePathOpening=new Set();
function imageFileFormat(value,frame) {
  const name=typeof value==="string"?value.trim().toUpperCase():"";
  if(frame&&name==="PNG")return "APNG";
  return name==="WEBP"?"WebP":name==="JPG"?"JPEG":name;
}
function imageFrameLabel(frame) {
  return frame==="poster"?t("封面"):frame==="first"?t("首帧"):"";
}
function imageComparisonFields(image,measured=[]) {
  const valid=n=>Number.isSafeInteger(n)&&n>0;
  const resolution=(w,h,side)=>{
    if(valid(w)&&valid(h))return w+" × "+h;
    const actual=measured[side];
    return actual?actual.width+" × "+actual.height:"";
  };
  const colors=side=>Number.isSafeInteger(measured[side]?.colors)?nf.format(measured[side].colors):"";
  const sizes=[image.original_bytes,image.bytes].map(n=>valid(n)?n:null);
  const sizeChanged=sizes.every(valid)&&sizes[0]!==sizes[1];
  const formatSize=comparisonSizeFormatter(...sizes);
  const fields=[];
  function add(key,label,before,after,change,hints=[]) {
    fields.push({key,label,values:[before,after],hints,
      change:change??(before&&after&&before!==after?"changed":"")});
  }
  const mode=typeof image.lossless==="boolean"?t(image.lossless?"无损压缩":"有损压缩"):"";
  const frame=imageFrameLabel(image.animation_frame);
  const before=imageFileFormat(image.original_format,frame),after=imageFileFormat(image.format);
  const level=after==="WebP"&&Number.isInteger(image.webp_level)?t("{level}级").replace("{level}",image.webp_level):"";
  const output=[level?"webP · "+level:after,frame].filter(Boolean).join(" · ");
  add("format",t("格式"),before,output,before&&after&&(before!==after||frame)?"changed":"",["",frame||mode]);
  add("size",t("大小"),...sizes.map(n=>n?formatSize(n):""),
    sizeChanged?(sizes[1]<sizes[0]?"smaller":"larger"):"",sizes.map(n=>n?formatSize(n,true):""));
  add("resolution",t("分辨率"),resolution(image.original_width,image.original_height,0),resolution(image.width,image.height,1));
  add("colors",t("色数"),colors(0),colors(1));
  if(valid(image.quality))add("quality",t("编码质量"),"",String(image.quality),"added");
  return fields;
}
async function countPreviewColors(image,current) {
  // Count distinct visible RGB values at native resolution. Bound the color
  // set to 2 MiB and read small tiles, even for large photos.
  const width=image.naturalWidth,height=image.naturalHeight;
  const canvas=document.createElement("canvas");
  canvas.width=Math.min(width,1024);
  canvas.height=Math.min(height,256);
  const ctx=canvas.getContext("2d",{willReadFrequently:true});
  ctx.globalCompositeOperation="copy";
  const seen=new Uint32Array((1<<24)/32);
  let count=0,start=performance.now();
  for(let y=0;y<height;y+=canvas.height)for(let x=0;x<width;x+=canvas.width) {
    const w=Math.min(canvas.width,width-x),h=Math.min(canvas.height,height-y);
    ctx.drawImage(image,x,y,w,h,0,0,w,h);
    const pixels=ctx.getImageData(0,0,w,h).data;
    for(let i=0;i<pixels.length;i+=4) {
      if(!pixels[i+3])continue;
      const rgb=(pixels[i]<<16)|(pixels[i+1]<<8)|pixels[i+2];
      const word=rgb>>>5,bit=1<<(rgb&31);
      if(!(seen[word]&bit)) {seen[word]|=bit;count++;}
    }
    if(performance.now()-start>6) {
      await new Promise(resolve=>setTimeout(resolve,0));
      if(!current())return null;
      start=performance.now();
    }
  }
  return count;
}
function imageMessageKey(packet,image) {
  // Older records only have a random pair ID. A whole input item's fingerprint
  // plus the image's position inside it survives earlier items being compacted.
  const match=/^\/input\/(\d+)\/(.+)$/.exec(image?.field||"");
  if(!match||!Array.isArray(packet?.input_items))return "";
  const hash=packet.input_items.find(item=>item?.index===Number(match[1]))?.fingerprint;
  return /^[a-f0-9]{64}$/.test(hash||"")?hash+"/"+match[2]:"";
}
async function imageComparisonDetail(packet,signal) {
  if(Array.isArray(packet.input_items))return packet;
  try {
    const detail=await api("/api/packets/"+packet.id,undefined,signal);
    if(detail?.id===packet.id&&detail.thread_id===packet.thread_id)return detail;
  } catch(error){if(signal.aborted)throw error;}
  return null;
}
async function imageComparisonReference(packet,image,signal) {
  const thread=packet?.thread_id;
  if(!thread||(!image.comparison_source&&!image.field))return null;
  const recent=await api("/api/packets?"+new URLSearchParams({thread,limit:"50"}),undefined,signal);
  const seen=new Set([image.comparison_id]);
  let remaining=3,proof;
  for(const row of recent) {
    if(row.thread_id!==thread||row.id===packet.id||!/^[a-f0-9]{32}$/.test(row.id)||!Array.isArray(row.image_upload_images))continue;
    let detail;
    for(const [index,part] of row.image_upload_images.entries()) {
      if(!part?.comparison_id||seen.has(part.comparison_id))continue;
      if(image.comparison_source&&part.comparison_source) {
        if(part.comparison_source===image.comparison_source)return {id:row.id,index,image:part};
        continue;
      }
      // Size only limits the metadata lookups. Never identify an image by size.
      if(row.details_evicted||part.original_bytes!==image.original_bytes)continue;
      // Only legacy comparisons need the full set of input fingerprints.
      proof??=imageMessageKey(await imageComparisonDetail(packet,signal),image);
      if(!proof)continue;
      if(!detail) {
        if(!remaining)break;
        remaining--;
        detail=await imageComparisonDetail(row,signal);
        if(!detail)break;
      }
      const candidate=detail.image_upload_images?.[index];
      if(candidate?.comparison_id!==part.comparison_id)continue;
      if(imageMessageKey(detail,candidate)===proof)return {id:row.id,index,image:candidate};
      seen.add(part.comparison_id);
    }
  }
  return null;
}
function imagePreviewUrl(packetId,params) {
  return "/api/packets/"+packetId+"/image-preview?"+new URLSearchParams(params);
}
function rememberThumbnail(key,preview) {
  // Older relays can return full originals. Bound decoded pixels as well as entry count.
  const maxImages=12,maxPixels=6_000_000;
  const pixels=img=>img.naturalWidth*img.naturalHeight;
  let total=pixels(preview);
  if(total>maxPixels)return;
  imageThumbnails.delete(key);
  for(const img of imageThumbnails.values())total+=pixels(img);
  for(const [old,img] of imageThumbnails) {
    if(imageThumbnails.size<maxImages&&total<=maxPixels)break;
    total-=pixels(img);
    imageThumbnails.delete(old);
  }
  imageThumbnails.set(key,preview);
}
let closeImageThumbnail;
function previewImageThumbnail(event,{packet,path,index,image}) {
  if(event.pointerType==="touch"||!/^[a-f0-9]{32}$/.test(packet.id))return;
  closeImageThumbnail?.();
  closeImageThumbnail=hide;
  const button=event.currentTarget,controller=new AbortController(),{signal}=controller;
  const key=button.dataset.renderKey,cached=imageThumbnails.get(key);
  const preview=cached||el("img","image-thumbnail");
  preview.alt=t("快速预览");
  preview.setAttribute("role","tooltip");
  if("popover" in HTMLElement.prototype)preview.setAttribute("popover","hint");
  let timer,leaveTimer,resize;
  // The details pane can replace the hovered row without a pointerleave event.
  const observer=new MutationObserver(()=>{if(!button.isConnected||!button.getClientRects().length)hide();});
  observer.observe($("headers-content"),{childList:true,subtree:true});
  function hide() {
    if(signal.aborted)return;
    closeImageThumbnail=null;
    clearTimeout(timer);
    clearTimeout(leaveTimer);
    controller.abort();
    observer.disconnect();
    resize?.disconnect();
    preview.onload=preview.onerror=preview.ontoggle=preview.onpointerenter=preview.onpointerleave=null;
    if(!preview.complete)preview.removeAttribute("src");
    preview.remove();
  }
  async function recover() {
    preview.onerror=hide;
    const match=await imageComparisonReference(packet,image,signal).catch(()=>null);
    if(signal.aborted)return;
    if(!match)return hide();
    preview.src=imagePreviewUrl(match.id,{index:match.index,side:"before",thumbnail:1});
  }
  function show() {
    if(signal.aborted||!button.matches(":hover")||!button.getClientRects().length)return hide();
    rememberThumbnail(key,preview);
    const cell=button.closest("th"),table=cell.closest("table"),pane=cell.closest(".detail-content");
    let scale=1;
    // Viewport-based flipping would let the preview cover the adjacent request list.
    function position(pointer) {
      const anchor=cell.getBoundingClientRect(),bounds=pane.getBoundingClientRect(),gap=10;
      // Place the preview border just before the tinted original-size column.
      const left=anchor.right-4,top=Math.max(bounds.top,0)+gap;
      const right=Math.min(table.getBoundingClientRect().right,bounds.left+pane.clientWidth,innerWidth)-gap;
      const bottom=Math.min(bounds.bottom,innerHeight)-gap;
      if(right-left<=gap||bottom-top<=gap)return hide();
      preview.style.maxWidth=Math.min(240,right-left)+"px";
      preview.style.maxHeight=Math.min(180,bottom-top)+"px";
      // Integer offset sizes let the pointer drift off fractional edges on repeated zoom.
      const box=preview.getBoundingClientRect(),appliedScale=Number(preview.style.scale)||1;
      const w=box.width/appliedScale,h=box.height/appliedScale;
      scale=Math.min(scale,1.5,(right-left)/w,(bottom-top)/h);
      const width=w*scale,height=h*scale;
      let x=left,y=anchor.top+(anchor.height-height)/2;
      // Keep the hovered point under the pointer when shrinking near an edge.
      if(pointer) {
        x=pointer.clientX-(pointer.clientX-box.left)*width/box.width;
        y=pointer.clientY-(pointer.clientY-box.top)*height/box.height;
      }
      preview.style.scale=scale;
      preview.style.left=Math.max(left,Math.min(x,right-width))+"px";
      preview.style.top=Math.max(top,Math.min(y,bottom-height))+"px";
    }
    function adjustSize(event) {
      const mode=event.deltaMode;
      const delta=event.deltaY*(mode===1?16:mode===2?120:1);
      if(!delta||event.ctrlKey||event.metaKey||event.shiftKey)return;
      event.preventDefault();
      scale=Math.max(.65,scale*Math.exp(-Math.max(-120,Math.min(120,delta))/1000));
      position(event.currentTarget===preview?event:null);
    }
    document.body.append(preview);
    if(preview.showPopover) {
      preview.showPopover();
      preview.ontoggle=e=>{if(e.newState==="closed"&&!preview.matches(":popover-open"))hide();};
    }
    button.addEventListener("wheel",adjustSize,{passive:false,signal});
    preview.addEventListener("wheel",adjustSize,{passive:false,signal});
    resize=new ResizeObserver(()=>position());
    resize.observe(pane);
    resize.observe(table);
    position();
  }
  button.addEventListener("pointerleave",()=>{
    if(!preview.isConnected)return hide();
    leaveTimer=setTimeout(hide,150);
  },{signal});
  preview.onpointerenter=()=>clearTimeout(leaveTimer);
  preview.onpointerleave=hide;
  button.addEventListener("click",hide,{signal});
  window.addEventListener("scroll",hide,{capture:true,signal});
  window.addEventListener("resize",hide,{signal});
  window.addEventListener("blur",hide,{signal});
  window.addEventListener("keydown",e=>{if(e.key==="Escape")hide();},{signal});
  if(cached)return show();
  // Ignore quick passes over adjacent rows without delaying a previously seen image.
  timer=setTimeout(()=>{
    preview.onload=show;
    preview.onerror=path?hide:recover;
    if(path)preview.src=imagePreviewUrl(packet.id,{path,thumbnail:1});
    else if(image.comparison_id)preview.src=imagePreviewUrl(packet.id,{index,side:"before",thumbnail:1});
    else recover();
  },45);
}
function bindImagePreview(dialog) {
  const title=$("image-preview-title"),note=$("image-preview-note"),reference=$("image-preview-reference");
  const nav=$("image-compare-nav"),previous=$("image-compare-prev"),next=$("image-compare-next"),counter=$("image-compare-position");
  const measurements=new Map();
  const panes=Array.from($("image-preview-panes").querySelectorAll("figure"),figure=>({
    figure,stage:figure.querySelector(".image-preview-stage"),status:figure.querySelector("p"),
    caption:figure.querySelector("figcaption"),image:null
  }));
  const maxZoom=8,panKeys={ArrowLeft:[48,0],ArrowRight:[-48,0],ArrowUp:[0,48],ArrowDown:[0,-48]};
  let viewport=null,drag=null,zoom=1,panX=0,panY=0,failures=0,lookup=null;
  let gallery=null,position=-1;

  function setNavigation(items,current) {
    gallery=items?.length>1?items:null;
    position=gallery?gallery.indexOf(current):-1;
    nav.hidden=counter.hidden=!gallery;
    if(!gallery)return;
    counter.textContent=(position+1)+" / "+gallery.length;
    const focused=document.activeElement;
    previous.disabled=position===0;
    next.disabled=position===gallery.length-1;
    if((focused===previous&&previous.disabled)||(focused===next&&next.disabled))dialog.focus({preventScroll:true});
  }
  function navigate(step) {
    const item=gallery?.[position+step];
    if(item)openPreview(item.packet.id,item.path,item,gallery);
  }
  previous.onclick=()=>navigate(-1);
  next.onclick=()=>navigate(1);

  function moveTo(x,y) {
    const limitX=Math.max(0,(viewport.imageWidth*zoom-viewport.width)/2);
    const limitY=Math.max(0,(viewport.imageHeight*zoom-viewport.height)/2);
    panX=Math.min(limitX,Math.max(-limitX,x));
    panY=Math.min(limitY,Math.max(-limitY,y));
    for(const {image,stage} of panes) {
      if(!image||image.hidden)continue;
      image.style.transform="translate("+panX+"px, "+panY+"px) scale("+zoom+")";
      stage.toggleAttribute("data-pannable",limitX>0||limitY>0);
    }
  }
  function zoomAt(value,x=0,y=0) {
    const next=Math.min(maxZoom,Math.max(1,value));
    if(next===zoom)return;
    const ratio=next/zoom;
    zoom=next;
    moveTo(x+(panX-x)*ratio,y+(panY-y)*ratio);
  }
  function measureViewport() {
    const active=panes.find(pane=>pane.image&&!pane.image.hidden);
    if(!dialog.open||!active)return;
    const {width,height}=active.stage.getBoundingClientRect();
    if(!width||!height)return;
    if(dialog.hasAttribute("data-comparison")) {
      // Both originals and downscaled results use the same on-screen frame.
      const {naturalWidth:w,naturalHeight:h}=active.image;
      const fit=Math.min(width/w,height/h,1);
      viewport={width,height,imageWidth:w*fit,imageHeight:h*fit};
      for(const {image} of panes)if(image) {
        image.style.width=viewport.imageWidth+"px";
        image.style.height=viewport.imageHeight+"px";
      }
    } else {
      const fitted=active.image.getBoundingClientRect();
      viewport={width,height,imageWidth:fitted.width/zoom,imageHeight:fitted.height/zoom};
    }
    moveTo(panX,panY);
  }
  function stopDrag() {
    if(!drag)return;
    const {id,stage}=drag;
    drag=null;
    stage.removeAttribute("data-dragging");
    if(stage.hasPointerCapture(id))stage.releasePointerCapture(id);
  }
  function clear() {
    lookup?.abort();lookup=null;
    reference.hidden=true;
    stopDrag();
    for(const pane of panes) {
      const {image,stage}=pane;
      if(image) {
        image.onload=image.onerror=null;
        image.removeAttribute("src");
        image.remove();
      }
      pane.image=null;
      pane.status.replaceChildren();pane.status.hidden=true;
      stage.tabIndex=-1;
      stage.removeAttribute("data-pannable");
    }
    viewport=null;failures=0;note.hidden=true;
    zoom=1;panX=panY=0;
  }

  const resize=new ResizeObserver(measureViewport);
  for(const {stage} of panes) {
    resize.observe(stage);
    bindGestures(stage);
  }
  function bindGestures(stage) {
    stage.addEventListener("wheel",event=>{
      if(!viewport)return;
      const mode=event.deltaMode;
      const delta=event.deltaY*(mode===1?16:mode===2?viewport.height:1);
      if(!delta)return;
      event.preventDefault();
      const {left,top,width,height}=stage.getBoundingClientRect();
      zoomAt(zoom*Math.exp(-Math.min(240,Math.max(-240,delta))/500),
        event.clientX-left-width/2,event.clientY-top-height/2);
    },{passive:false});
    stage.addEventListener("pointerdown",event=>{
      if(!viewport||drag||event.button!==0||!event.isPrimary)return;
      stage.focus({preventScroll:true});
      if(!stage.hasAttribute("data-pannable"))return;
      stage.setPointerCapture(event.pointerId);
      drag={stage,id:event.pointerId,x:event.clientX,y:event.clientY};
      stage.setAttribute("data-dragging","");
    });
    stage.addEventListener("pointermove",event=>{
      if(drag?.id!==event.pointerId)return;
      moveTo(panX+event.clientX-drag.x,panY+event.clientY-drag.y);
      drag.x=event.clientX;drag.y=event.clientY;
    });
    stage.addEventListener("lostpointercapture",event=>{
      if(drag?.id===event.pointerId)stopDrag();
    });
    stage.addEventListener("dblclick",()=>{if(viewport)zoomAt(1);});
  }
  dialog.addEventListener("keydown",event=>{
    if(event.defaultPrevented||event.ctrlKey||event.altKey||event.metaKey)return;
    if(!gallery&&!panes.some(pane=>pane.stage===event.target))return;
    // Wheel zoom can leave focus on the toolbar. Use the same keys anywhere in the gallery.
    if(gallery&&zoom===1&&(event.key==="ArrowLeft"||event.key==="ArrowRight")) {
      navigate(event.key==="ArrowLeft"?-1:1);
    } else if(!viewport)return;
    else if(event.key==="+"||event.key==="=")zoomAt(zoom*1.25);
    else if(event.key==="-")zoomAt(zoom/1.25);
    else if(event.key==="0")zoomAt(1);
    else if(Object.hasOwn(panKeys,event.key)) {
      const [dx,dy]=panKeys[event.key];
      moveTo(panX+dx,panY+dy);
    } else return;
    event.preventDefault();
  });
  dialog.addEventListener("close",()=>{if(!dialog.open){clear();setNavigation(null);}});
  if(!("closedBy" in dialog)) {
    const outside=event=>{
      const bounds=dialog.getBoundingClientRect();
      return event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom;
    };
    let pressedOutside=false;
    dialog.addEventListener("pointerdown",event=>{pressedOutside=outside(event);});
    dialog.addEventListener("pointerup",event=>{
      if(pressedOutside&&outside(event))dialog.close();
      pressedOutside=false;
    });
  }

  function load(pane,label,url,error,onMissing,onLoaded) {
    const {stage,status}=pane;
    status.hidden=false;showLoading(status,"正在加载图片…");
    const next=el("img");next.alt=label;next.hidden=true;next.draggable=false;
    function showResult(message) {
      if(!dialog.open||pane.image!==next)return;
      status.hidden=!message;status.textContent=message;
      next.hidden=!!message;
      if(message&&++failures===2)onMissing(message);
      if(!message) {
        stage.tabIndex=0;
        measureViewport();
        onLoaded?.(next);
      }
    }
    next.onload=()=>showResult("");
    next.onerror=()=>showResult(error);
    pane.image=next;
    stage.append(next);
    next.src=url;
  }
  function captions(image,isReference) {
    const fields=imageComparisonFields(image,measurements.get(image.comparison_id));
    reference.hidden=!isReference;
    for(const [i,pane] of panes.entries()) {
      const label=i?(isReference?t("同图参考"):t("处理后")):t("处理前"),list=el("dl","image-comparison-fields");
      for(const {key,label:term,values,hints,change} of fields) {
        const field=el("div"),value=el("dd","",values[i]||"—");
        field.dataset.field=key;
        if(hints[i])value.dataset.hint=hints[i];
        if(i&&change){
          value.dataset.change=change;
          value.setAttribute("aria-label",values[i]+" · "+(change==="added"?t("新增"):t("已变更")));
        }
        field.append(el("dt","",term),value);
        list.append(field);
      }
      pane.caption.replaceChildren(el("strong","",label),list);
      pane.stage.setAttribute("aria-label",label);
    }
  }
  function openPreview(packetId,path,item=null,items=null) {
    clear();
    setNavigation(items,item);
    const comparison=path?null:item;
    const first=panes[0];
    const filename=comparison?comparison.name+" · "+t("对比视图"):path.split(/[\\/]/).at(-1);
    title.textContent=filename;title.dataset.hintOverflow="";
    dialog.toggleAttribute("data-comparison",!!comparison);
    first.caption.hidden=panes[1].figure.hidden=!comparison;
    first.stage.setAttribute("aria-label",comparison?t("处理前"):t("图片预览区"));
    if(!dialog.open)dialog.showModal();
    if(!comparison) {
      load(first,filename,imagePreviewUrl(packetId,{path}),t("无法预览图片，请检查文件是否仍可访问。"));
      return;
    }
    const {packet,image}=comparison;
    function unavailable(message) {
      if(!reference.hidden)captions(image,false);
      if(panes.some(pane=>pane.stage===document.activeElement))dialog.focus({preventScroll:true});
      note.textContent=message;note.hidden=false;
    }
    async function recover(message) {
      const controller=lookup=new AbortController();
      for(const {status} of panes) {
        status.hidden=false;
        showLoading(status,"正在加载图片…");
      }
      const match=await imageComparisonReference(packet,image,controller.signal).catch(()=>null);
      if(!dialog.open||lookup!==controller||controller.signal.aborted)return;
      if(!match)return unavailable(message);
      clear();
      showPair(match,true);
    }
    function showPair({id,index,image},isReference) {
      captions(image,isReference);
      if(!image.comparison_id||!/^[a-f0-9]{32}$/.test(id))return recover(t("此记录未保留对比图片。"));
      const measured=measurements.get(image.comparison_id)||[];
      async function measure(preview,side) {
        if(measured[side]?.colors!=null)return;
        const current=()=>dialog.open&&panes[side].image===preview;
        const colors=await countPreviewColors(preview,current).catch(()=>null);
        if(!current())return;
        measured[side]={width:preview.naturalWidth,height:preview.naturalHeight,colors};
        measurements.set(image.comparison_id,measured);
        if(measurements.size>256)measurements.delete(measurements.keys().next().value);
        captions(image,isReference);
      }
      for(const [i,pane] of panes.entries()) {
        const url=imagePreviewUrl(id,{index,side:i?"after":"before"});
        load(pane,pane.stage.getAttribute("aria-label"),url,
          t("对比图片已过期或暂时无法加载。"),isReference?unavailable:recover,preview=>measure(preview,i));
      }
    }
    showPair({id:packetId,index:comparison.index,image},false);
  }
  return openPreview;
}
function imagePathAction(kind,path,{packetId,remote}={}) {
  const directory=kind==="directory",reveal=kind==="reveal";
  const preview=kind==="image"&&/^[a-f0-9]{32}$/.test(packetId??"");
  const label=t(directory?"打开路径":reveal?"在文件夹中显示":preview||remote?"快速预览":"查看图片");
  const capability=directory?"open_directory_supported":reveal?"reveal_image_supported":"open_image_supported";
  const available=()=>preview||!remote&&!!state.status?.[capability];
  const route=directory?"/api/open-directory":reveal?"/api/reveal-image":"/api/open-image";
  const key=kind+":"+path,button=el("button","image-path-action");
  button.type="button";button.dataset.hint=label;button.setAttribute("aria-label",label);button.dataset.renderKey="image-action:"+key;
  if(preview) {
    button.setAttribute("aria-haspopup","dialog");
    button.setAttribute("aria-controls","image-preview-dialog");
  }
  button.disabled=!available()||imagePathOpening.has(key);
  button.setAttribute("aria-busy",String(imagePathOpening.has(key)));
  const icon=document.createElementNS("http://www.w3.org/2000/svg","svg"),shape=document.createElementNS(icon.namespaceURI,"path");
  icon.setAttribute("viewBox","0 0 24 24");icon.setAttribute("aria-hidden","true");icon.setAttribute("focusable","false");
  shape.setAttribute("d",directory||reveal?"M3 20h18V7h-9l-2-3H3z":"M3 3h18v18H3zM3 16l5-5 5 5 3-3 5 5M16 8h.01");icon.append(shape);button.append(icon);
  button.onclick=async event=>{
    if(!available()||imagePathOpening.has(key))return;
    if(preview) {openImagePreview(packetId,path);return;}
    const target=event.currentTarget;imagePathOpening.add(key);target.disabled=true;target.setAttribute("aria-busy","true");
    try {await api(route,{path});}
    catch(error) {fail(error);}
    finally {imagePathOpening.delete(key);target.disabled=!state.status?.[capability];target.setAttribute("aria-busy","false");}
  };
  return button;
}
function renderImagePaths(paths,{remote=false,packetId}={}) {
  const images=el("div","image-paths");
  const singlePath=paths.length===1;
  for(const group of imagePathGroups(paths)) {
    const section=el("section","image-path-group");section.dataset.renderKey="image-folder:"+group.directory;
    if(!singlePath) {
      section.setAttribute("aria-label",t("图片目录")+"："+group.directory);
      const directory=el("code","image-path-directory",group.directory);directory.dataset.hintOverflow="";
      const heading=el("div","image-path-directory-row");
      heading.append(directory);
      if(!remote)heading.append(imagePathAction("directory",group.directory));
      section.append(heading);
    }
    const list=el("ul","image-path-list");
    for(const {name,path} of group.files) {
      const item=el("li","image-path-item"),filename=el("code","image-path-name",singlePath?path:name);
      item.dataset.renderKey="image:"+path;
      filename.dataset.hintOverflow=path;
      item.append(filename);
      if(!remote&&singlePath)item.append(imagePathAction("directory",group.directory));
      if(!remote||packetId)item.append(imagePathAction("image",path,{packetId,remote}));
      if(!remote)item.append(imagePathAction("reveal",path));
      list.append(item);
    }
    section.append(list);images.append(section);
  }
  return images;
}
function renderHeaders(m,finished=finishedRequestSummary(m)) {
  // A delayed detail snapshot must not restore the loading state. Keep this
  // overlay local to the view so detail-only fields still refresh normally.
  if(finished)m={...m,...finished};
  const root=document.createDocumentFragment();
  root.append(requestBasicsPanel(m),requestForwardingPanel(m),requestProtectionPanel(m));
  const container=$("headers-content");
  if(m.id&&!requestPending(m)&&$("request-status-value")?.dataset.pendingRequest===m.id){
    // Capture only the live-to-final handoff, including a carry in progress.
    const whole=container.querySelector(".request-duration-whole"),carry=whole?.getAnimations()[0];
    if(whole&&packetResult?.id===m.id&&motionEnabled()){
      packetResult.labelWidth=container.querySelector(".request-status").getBoundingClientRect().width;
      if(carry)packetResult.wholeWidth=whole.getBoundingClientRect().width;
    }
    carry?.cancel();
  }
  reconcileContent(container,root);renderProtectionPanelState();
  requestMetrics.place();
  trackPacketResult(m,container.querySelectorAll(".request-metric"));
  refreshRequestClocks();
}
async function setInterfaceLanguage(language,{persist=true}={}) {
  const changed=language!==uiI18n.language;
  const dialog=$("settings-dialog"),preview=!persist&&settingsEditing&&dialog.open;
  uiI18n.setLanguage(language,{persist,scope:preview?dialog:null});
  if(!changed)return;
  const revision=++interfaceLanguageRevision;
  refreshServerCards();
  renderContextPlaceholders();renderSettingsSaveProgress();renderUpdates({animate:false});
  if(preview) {
    fillSettings();
    // Paint the dialog before changing the document language and rebuilding the workspace.
    await new Promise(resolve=>requestAnimationFrame(()=>setTimeout(resolve,0)));
    if(revision!==interfaceLanguageRevision)return;
    uiI18n.apply({skip:dialog});
  }
  if(dialog.lang)dialog.removeAttribute("lang");
  globalThis.InspectorConnectionControls?.render();
  tokenTrendView?.render();
  const classes=document.documentElement.classList;
  if(classes.contains("desktop-titlebar"))renderWindowState({enabled:true,
    maximized:classes.contains("desktop-maximized"),nativeDrag:classes.contains("native-drag")});
  state.listSort="";state.sessionVersion="";
  renderStatus(!preview);renderFilterOptions();
  if($("connect-confirm-dialog").open)renderConnectPrompt();
  if($("exit-confirm-dialog").open)renderExitRequest();
  if(state.detail) {
    showTab(state.tab,{loadBody:false});renderHeaders(state.detail);
    if(state.tab!=="tree"&&!requestBodyView)return;
    const selected=state.selected, path=state.path, query=$("tree-query").value, searchVisible=!$("body-results").hidden||!$("body-search-loading").hidden;
    await loadTree(path);
    if(revision!==interfaceLanguageRevision)return;
    if(state.selected===selected && state.path===path && $("tree-query").value===path) {
      $("tree-query").value=query;
      if(searchVisible&&query.trim()&&!query.trim().startsWith("/"))await searchBody(query.trim());
    }
  }
}
for(const button of document.querySelectorAll("#language-toggle button"))action(button.id,()=>{
  if(!settingsEditing||settingsSaving||settingsLanguage===button.dataset.language)return;
  settingsLanguage=button.dataset.language;
  updateSettingsSaveState();
  return setInterfaceLanguage(settingsLanguage,{persist:false});
});
action("settings-open",openSettings);action("empty-connect",openSettings);
$("settings-open").addEventListener("click",acknowledgeUpdateDot);
function discardSettingsDraft() {
  if(!settingsEditing&&!settingsBaseline&&settingsLanguage===null)return;
  const language=settingsBaseline?.language??state.status?.ui_language??uiI18n.language;
  settingsEditing=false;settingsBaseline=null;settingsLanguage=null;
  uiAppearance.previewTheme(null);
  renderThemeSelection();
  const restore=setInterfaceLanguage(language,{persist:false});
  renderSettingsSaveProgress();
  setProxyTestStatus();
  if(state.status)fillSettings();if(contextSettings)fillContextSettings(contextSettings);renderUpdates();
  setSettingsMessage("");
  return restore.catch(fail);
}
function restoreSettings() {
  if(!settingsEditing||settingsSaving)return;
  discardSettingsDraft();
  if(serverList?.ready)renderLinuxStorageTargets({targets:[...serverList.rows.values()]});
  settingsLanguage=uiI18n.language;settingsBaseline=readSettingsDraft();settingsEditing=true;
  renderLanguageSelection();renderConnectionActions();updateSettingsSaveState();
}
function closeSettings() {
  if(settingsSaving)return;
  clearUpdateConfirmation();
  cancelSettingsLoad();
  closeLevelPicker("zstd",false);closeLevelPicker("webp",false);
  $("settings-dialog").close();return discardSettingsDraft();
}
const openImagePreview=bindImagePreview($("image-preview-dialog"));
bindSettingsNavigation($("settings-dialog"));
action("settings-close",closeSettings);action("settings-restore",restoreSettings);
action("proxy-test",testProxySettings);
$("sharing-tab-enabled").addEventListener("change",renderSharingTabSetting);
$("proxy-mode").addEventListener("change",()=>{fillProxySettings();updateSettingsSaveState();});
$("proxy-settings").addEventListener("input",()=>setProxyTestStatus());
action("storage-dir-open",()=>openSettingsDirectory("storage-dir"));
action("server-detect",()=>detectServers());
$("settings-dialog").addEventListener("cancel",event=>{event.preventDefault();closeSettings();});
$("settings-dialog").addEventListener("close",()=>{
  if(!$("settings-dialog").open){
    syncUpdatePolling();
    clearUpdateConfirmation();
    serverList?.request?.abort();serverList=null;
    cancelSettingsLoad();closeLevelPicker("zstd",false);closeLevelPicker("webp",false);discardSettingsDraft();
  }
});
$("ui-theme").addEventListener("click",({target})=>{
  if(!settingsEditing||settingsSaving||!target.matches("input:checked"))return;
  // A click also makes an existing "system" setting explicit when the color is already active.
  uiAppearance.previewTheme(target.value===uiAppearance.theme?null:target.value);
  updateSettingsSaveState();
});
globalThis.addEventListener("inspector-appearance-change",()=>{
  renderThemeSelection();
  // The foreground and fill swap brightness across themes. Keep hover and slide motion independent.
  for(const transition of document.getAnimations()){
    if(transition.transitionProperty!=="color"&&transition.transitionProperty!=="background-color")continue;
    if(transition.effect.target.closest("button.primary,.compression-toggle,.connection-device-actions,.sharing-switch"))transition.finish();
  }
});
for(const id of ["capacity-retry-count","capacity-retry-delay"])$(id).addEventListener("input",event=>{
  if(event.target.valueAsNumber>99)event.target.value="99";
});
bindStorageDirectoryLimit($("storage-dir"));
$("settings-dialog").querySelector(".settings-content").addEventListener("input",event=>{
  if(event.target.matches("#storage-limit"))renderRecordLimit(event.target);
  updateSettingsSaveState();
});
$("settings-dialog").querySelector(".settings-content").addEventListener("change",()=>updateSettingsSaveState());
bindLevelPicker("zstd",fillZstdLevel);
bindLevelPicker("webp",fillImageTarget);
action("settings-save",saveSettings);
action("updates-check",()=>performUpdate("check"));
action("updates-install",()=>performUpdate($("updates-install").hasAttribute("data-stop")?"cancel":"install"));
action("updates-notes-open",openUpdateNotes);
action("updates-versions",()=>openUpdateNotes("updates-versions"));
// GET reads the local release cache. The service owns the GitHub check schedule.
function refreshUpdateNotice() {
  if(!document.hidden&&!settingsSaving&&state.status&&state.status.updates_supported!==false)void loadUpdates();
}
setInterval(()=>{if(!updatePollTimer)refreshUpdateNotice();},30000);
document.addEventListener("visibilitychange",()=>{syncUpdatePolling();refreshUpdateNotice();});
action("compression-connect",()=>requestCompressionChange("connected"));
action("compression-disconnect",()=>requestCompressionChange("disconnected"));
action("compression-confirm-cancel",cancelCompressionChange);action("compression-confirm-apply",confirmCompressionChange);
$("compression-confirm-dialog").addEventListener("cancel",event=>{event.preventDefault();cancelCompressionChange();});
$("compression-confirm-dialog").addEventListener("close",()=>{if(!$("compression-confirm-dialog").open)compressionTarget=null;});
action("exit-confirm-cancel",()=>confirmExit("cancel"));action("exit-confirm-direct",()=>confirmExit("direct"));action("exit-confirm-restore",()=>confirmExit("restore"));
$("exit-confirm-dialog").addEventListener("cancel",event=>{event.preventDefault();confirmExit("cancel");});
action("service-restart-cancel",()=>confirmServiceRestart("cancel"));action("service-restart-apply",()=>confirmServiceRestart("restart"));
$("service-restart-dialog").addEventListener("cancel",event=>{event.preventDefault();confirmServiceRestart("cancel");});
action("connect-confirm-cancel",cancelConnectPrompt);action("connect-confirm-apply",confirmConnection);
$("connect-confirm-dialog").addEventListener("cancel",event=>{event.preventDefault();cancelConnectPrompt();});
function fillPacketProtection() {
  const s=state.status;
  const protection=$("packet-size-protection"),budget=$("budget");
  if(!settingsEditing){
    protection.checked=!!s.packet_size_protection_enabled;
    budget.value=s.budget_bytes/1000;
  }
  budget.min=(s.packet_size_min_bytes||50001)/1000;budget.max=(s.packet_size_max_bytes||134217728)/1000;
  protection.disabled=settingsSaving;
  budget.disabled=settingsSaving||!protection.checked;
}
$("packet-size-protection").addEventListener("change",fillPacketProtection);
$("zstd-enabled").addEventListener("change",fillZstdLevel);
async function applyLinkAction(which) {
  linkRevision++;
  try {
    if(which==="activate") {
      const current=await api("/api/status");state.status={...state.status,...current};
      if(current.profile?.active&&!current.profile.config_error&&!current.provider_sync_error)
        return {active:true,changed:false,reload_required:false};
    }
    const revision=which==="activate"&&$("connect-confirm-dialog").dataset.switchRevision;
    const result=await api("/api/link",{action:which,...(revision?{switch_revision:revision}:{})});
    const status=await api("/api/status");state.status={...state.status,...status};
    if(which==="activate"&&(!status.profile.active||status.profile.config_error||status.provider_sync_error))
      throw Error("接入未完成，请检查 Codex 配置后重试。");
    if(which==="restore"&&(status.profile.active!==false||status.profile.config_error))
      throw Error("恢复未完成，请重试。");
    return result;
  } finally {linkRevision++;}
}
async function linkAction(which) {
  const s=state.status;
  if(linkSaving||settingsSaving||compressionSaving||!s)return;
  if(which==="activate"?(s.profile.active||s.profile.config_error):!s.profile.can_restore)return;
  linkSaving=which;renderConnectionActions();updateSettingsSaveState(false);
  try {
    const result=await applyLinkAction(which);renderStatus(true);
    return result;
  } finally {linkSaving="";renderConnectionActions();updateSettingsSaveState(false);}
}
$("session-search").addEventListener("input",renderSessions);
$("packet-list").addEventListener("scroll",loadMorePackets,{passive:true});
const requestInfoTabs=$("request-info-tabs");
const requestDetailPane=requestInfoTabs.closest(".detail");
// Pending list rows can mount in different frames. Keep their loading dots in sync.
document.addEventListener("animationstart",event=>{
  if(event.animationName!=="metric-shimmer")return;
  const sweep=event.target.getAnimations({subtree:true}).find(a=>a.animationName===event.animationName);
  if(sweep)sweep.startTime=0;
});
const requestMetrics=bindRequestMetrics($("headers-content"));
function bindRequestMetrics(root) {
  const selector="button.request-metric:enabled:not([inert])",viewport=root.closest(".detail-content");
  const wrapper=":is(.request-duration,.request-token-value,.request-error-value)";
  let anchor,tip,timer,pinned=false;
  const resize=new ResizeObserver(place);
  function close() {
    clearTimeout(timer);
    if(!anchor)return;
    resize.disconnect();
    anchor.setAttribute("aria-expanded","false");
    if(tip.hidePopover&&tip.matches(":popover-open"))tip.hidePopover();
    anchor=tip=null;pinned=false;
  }
  function place() {
    if(!anchor)return;
    if(!anchor.isConnected||anchor.disabled||anchor.inert)return close();
    // Detail refreshes reconcile attributes. Restore the open state only for
    // the same keyed button, never for a new request at the same coordinates.
    anchor.setAttribute("aria-expanded","true");
    const r=anchor.getBoundingClientRect(),bounds=viewport.getBoundingClientRect();
    const center=r.top+r.height/2;
    if(center<bounds.top||center>bounds.bottom)return close();
    const facts=anchor.closest(".detail-section"),height=tip.offsetHeight;
    const bottom=Math.min(bounds.bottom,facts.getBoundingClientRect().bottom);
    // Prefer the space between labels and values. Wider translations and
    // multi-attempt timings can extend below the facts instead of over the status.
    const labels=Array.from(facts.querySelectorAll("dt"),dt=>dt.getBoundingClientRect().right);
    const right=Math.min(r.left-12,Math.max(r.left-37,Math.max(...labels)+10+tip.offsetWidth));
    const status=facts.querySelector(".request-status").getBoundingClientRect();
    const minimum=right+8>status.left?status.bottom+3:bounds.top+8;
    const preferred=Math.max(minimum,Math.min(center-height/2,bottom-height));
    const top=Math.max(8,Math.min(bounds.bottom-height,preferred));
    tip.style.top=Math.round(top)+"px";
    tip.style.right=Math.round(innerWidth-right)+"px";
    tip.style.setProperty("--metric-arrow",Math.round(center-top)+"px");
    tip.style.setProperty("--metric-gap",Math.ceil(r.left-right+1)+"px");
  }
  function show(button,pin=false) {
    clearTimeout(timer);
    if(anchor===button){pinned=pin;return;}
    close();
    if(!button.isConnected||button.disabled||button.inert||!button.getClientRects().length)return;
    anchor=button;tip=button.nextElementSibling;pinned=pin;
    if(tip.showPopover)tip.showPopover({source:button});
    place();
    if(!anchor)return;
    resize.observe(tip);resize.observe(anchor);
  }
  function hover(button) {
    clearTimeout(timer);
    if(anchor!==button)timer=setTimeout(()=>show(button),anchor?30:95);
  }
  function unlock() {
    // Refreshes may have reconciled or replaced the rows while unfolding.
    for(const button of root.querySelectorAll(".request-metric[inert]"))button.inert=false;
    // A stationary pointer can stay on the wrapper without a new pointerover.
    if(pinned||!document.hasFocus()||!matchMedia("(any-hover: hover)").matches)return;
    const button=root.querySelector(wrapper+":hover > "+selector);
    if(button)hover(button);
  }
  // Delegate to the stable container so live replacements need no listeners.
  root.addEventListener("pointerover",event=>{
    if(pinned||event.pointerType==="touch"||event.buttons)return;
    if(tip?.contains(event.target)){clearTimeout(timer);return;}
    const button=event.target.closest(selector);
    if(button)hover(button);
  });
  root.addEventListener("pointerout",event=>{
    if(pinned||(!event.target.closest(wrapper)&&!tip?.contains(event.target)))return;
    const next=event.relatedTarget;
    if(next&&(anchor?.contains(next)||tip?.contains(next)))return;
    clearTimeout(timer);
    if(anchor)timer=setTimeout(close,155);
  });
  root.addEventListener("focusin",event=>{
    if(event.target.matches(selector+":focus-visible"))show(event.target);
  });
  root.addEventListener("focusout",event=>{
    if(event.target===anchor&&event.relatedTarget&&!tip.contains(event.relatedTarget))close();
  });
  root.addEventListener("click",event=>{
    const button=event.target.closest(selector);
    if(!button)return;
    if(button===anchor&&pinned)close();else show(button,true);
  });
  document.addEventListener("pointerdown",event=>{
    if(!anchor?.contains(event.target)&&!tip?.contains(event.target))close();
  },true);
  document.addEventListener("keydown",event=>{if(event.key==="Escape")close();},true);
  viewport.addEventListener("scroll",place,{passive:true});
  window.addEventListener("resize",place);
  window.addEventListener("blur",close);
  return {place,close,unlock};
}
// Listen for reader actions, not focus or scroll events caused by rendering a response.
for(const type of ["pointerdown","click","wheel","keydown","input"])
  requestDetailPane.addEventListener(type,pausePacketFollow,{capture:true,passive:true});
for(const button of requestInfoTabs.querySelectorAll("[data-tab]"))button.addEventListener("click",()=>showTab(button.dataset.tab));
requestInfoTabs.addEventListener("keydown",event=>{
  const tabs=Array.from(requestInfoTabs.querySelectorAll("[data-tab]:not([hidden])")),index=tabs.indexOf(event.target);
  const next={ArrowLeft:(index-1+tabs.length)%tabs.length,ArrowRight:(index+1)%tabs.length,Home:0,End:tabs.length-1}[event.key];
  if(index<0||next===undefined)return;
  event.preventDefault();showTab(tabs[next].dataset.tab);tabs[next].focus();
});
for(const b of document.querySelectorAll("[data-sort]")) b.addEventListener("click",()=>{
  const key=b.dataset.sort;
  state.direction=state.sort===key?(state.direction==="asc"?"desc":"asc"):"desc";
  state.sort=key;
  renderSort();
  loadPackets().catch(fail);
});
function syncPacketFilter(select) {
  state.filters[select.dataset.filter]=select.value;
  if(select.dataset.filter==="kind")void watchPackets();
  select.classList.toggle("filtered",!!select.value);
  select.dataset.hint=select.value?select.selectedOptions[0]?.textContent||select.value:"";
}
for(const select of document.querySelectorAll("[data-filter]")) select.addEventListener("change",()=>{
  syncPacketFilter(select);
  loadPackets().catch(fail);
});
$("tree-query").addEventListener("input",scheduleTreeQuery);
trackRequestJumps($("json-tree"),prepareRequestChatJump);
trackRequestJumps($("request-body-text"),element=>element.closest(".request-message,.request-event-heading,.request-tool-part"));
$("tree-query").addEventListener("compositionend",scheduleTreeQuery);
$("tree-query").addEventListener("keydown",e=>{if(e.key==="Enter" && !e.isComposing){e.preventDefault();Promise.resolve().then(submitTreeQuery).catch(fail);}});
$("request-body-modes").addEventListener("change",event=>{
  switchRequestBodyTextMode(event.target.value==="chat").catch(fail);
});
$("json-copy").addEventListener("click",copyRequestBody);
$("json-export").addEventListener("click",exportRequestBody);
function isTrendGeneration(packet) {
  const kinds=[purposeFromMetadata(packet),packet.request_purpose,packet.request_kind,packet.session_kind];
  return hasModelTokenUsage(packet)&&kinds.every(kind=>!kind||["turn","generation","subagent"].includes(kind));
}
class TokenTrendView {
  constructor(services) {
    this.services=services;this.active=false;this.loading=false;this.hydrating=false;
    this.packets=new Map();this.native=new Map();this.hours=1;this.windowEnd=null;this.loadedBounds=null;this.requestBounds=null;this.windowTimer=null;this.previewPackets=null;this.oldestCreated=null;this.boundsReady=false;this.paintRefresh=null;
    this.previewBounds=null;
    this.windowCenter=null;this.sessionSlide=null;this.pendingSlide=null;this.slideNeedsRender=false;
    this.revision=null;this.lastFull=0;this.query="";this.error=false;this.limited=false;
    this.series=[];this.hover=null;this.hoverChart=null;this.hoverSeries=null;this.hoverEvent=null;this.focusEvent=null;this.frame=null;
    this.chartModel=null;this.seriesIndex=null;this.panMotion=null;
    this.emphasis=null;this.focusSeries=null;this.highlightedSeries=null;this.sidebarColors=new Map();
    this.sidebarOutside=new Map();
    this.sessionList=$("session-list");
    this.charts=[{key:"size",field:"size",prefix:"trend-size"},{key:"token",field:"input",prefix:"trend"}].map(chart=>({
      ...chart,svg:$(chart.prefix+"-chart"),plot:$(chart.prefix+"-plot"),tooltip:$(chart.prefix+"-tooltip"),empty:$(chart.prefix+"-empty"),points:[],eventNodes:[],eventKey:null,bounds:null,focusLayer:null
    }));
    this.tooltipHost=$("trend-charts");
    this.timeAxis=$("trend-time-axis");this.guide=$("trend-focus");this.timeTooltip=$("trend-time-tooltip");
    for(const icon of document.querySelectorAll("[data-trend-marker]")) {
      const key=icon.dataset.trendMarker,shape=TokenTrendView.markerShape(key);if(!shape)continue;
      const {tag,...attrs}=shape;icon.replaceChildren(this.svgNode(tag,{...attrs,class:"trend-event trend-event-"+key}));
    }
    this.eventLegend=["predictive","overflow","retry","compact"].map(key=>({key,button:$("trend-event-"+key)}));
    this.selectEvent(null);
    const highlight=()=>{this.hover=null;this.hoverChart=null;this.hoverSeries=null;this.emphasis=null;this.renderFocus();};
    for(const {key,button} of this.eventLegend) {
      button.onpointerenter=()=>{this.hoverEvent=key;highlight();};
      button.onpointerleave=()=>{this.hoverEvent=null;highlight();};
      button.onfocus=()=>{this.focusEvent=key;highlight();};
      button.onblur=()=>{this.focusEvent=null;highlight();};
      button.onclick=()=>{
        this.hoverEvent=null;this.focusEvent=null;
        this.selectEvent(this.selectedEvent===key?null:key);
        highlight();
      };
    }
    this.range=$("trend-range-slider");
    this.statusRange();this.updateRange();
    this.range.oninput=()=>this.seek(Number(this.range.value));
    this.tooltipHost.addEventListener("wheel",event=>this.navigateWheel(event),{passive:false});
    $("trend-range").addEventListener("wheel",event=>this.navigateWheel(event,true),{passive:false});
    $("session-search").addEventListener("input",event=>{
      this.query=event.currentTarget.value.trim().toLowerCase();
      this.hover=null;this.hoverChart=null;this.hoverSeries=null;this.emphasis=null;
      this.scheduleRender();
    });
    this.sessionList.addEventListener("pointerover",event=>this.setSidebarEmphasis("emphasis",event.target));
    this.sessionList.addEventListener("pointerleave",()=>this.setSidebarEmphasis("emphasis",null));
    this.sessionList.addEventListener("focusin",event=>this.setSidebarEmphasis("focusSeries",event.target.matches(":focus-visible")?event.target:null));
    this.sessionList.addEventListener("focusout",()=>this.setSidebarEmphasis("focusSeries",null));
    this.resize=new ResizeObserver(()=>this.resizeCharts());
    for(const chart of this.charts) {
      this.resize.observe(chart.plot);
      // Pointer down can blur the focused legend before click picks the request.
      chart.svg.onpointerdown=event=>{chart.press={x:event.clientX,y:event.clientY,filter:this.eventKey()};};
      chart.svg.onpointercancel=()=>{chart.press=null;};
      chart.svg.onpointermove=event=>this.pointAt(event,chart);
      chart.svg.onpointerleave=()=>{this.hover=null;this.hoverChart=null;this.hoverSeries=null;this.renderFocus();};
      chart.svg.onclick=event=>{
        const press=chart.press;chart.press=null;
        if(!this.active||press&&Math.hypot(event.clientX-press.x,event.clientY-press.y)>5)return;
        this.pointAt(event,chart,true,press?.filter);
      };
    }
    // SVG redraws can drop pointerleave when the hovered child is replaced.
    document.addEventListener("pointermove",event=>{
      if(this.active&&this.hoverChart&&!this.charts.some(chart=>chart.svg.contains(event.target))) {
        this.hover=null;this.hoverChart=null;this.hoverSeries=null;this.renderFocus();
      }
    },{passive:true});
  }
  static events(packet) {
    const result=[];
    if(packet.usage_override_applied===true)result.push("predictive");
    if(overflowTriggered(packet))result.push("overflow");
    if(packet.native_retry_advised===true||[packet.capacity_retry_count,packet.bad_request_retry_count].some(n=>Number.isInteger(n)&&n>0))result.push("retry");
    if(packet.is_compaction)result.push("compact");
    return result;
  }
  static markerShape(key) {
    if(key==="predictive")return {tag:"path",d:"M0,-4.8L4.8,0L0,4.8L-4.8,0Z"};
    if(key==="overflow")return {tag:"path",d:"M0,-4.8L4.8,4.8L-4.8,4.8Z"};
    if(key==="retry")return {tag:"circle",cx:0,cy:0,r:4};
    if(key==="compact")return {tag:"rect",x:-4,y:-4,width:8,height:8};
    return null;
  }
  static input(packet,data) {
    return sortInputTokens(requestTokenUsage(packet,data));
  }
  static size(packet) {return compressedBytes(packet);}
  static windowPoints(points,start,end,connect=false) {
    const bound=(stamp,inclusive)=>{
      let lo=0,hi=points.length;
      while(lo<hi) {
        const mid=(lo+hi)>>>1,time=points[mid].packet.created;
        if(time<stamp||inclusive&&time===stamp)lo=mid+1;else hi=mid;
      }
      return lo;
    };
    const first=bound(start,false),last=bound(end,true);
    if(!connect)return points.slice(first,last);
    // Keep the two neighbours of the viewport, even when a segment crosses the entire plot.
    if(first===last&&(first===0||last===points.length))return [];
    return points.slice(Math.max(0,first-1),last+1);
  }
  static sizeLabel(bytes) {return bytes>=1000&&bytes<1000000?Math.round(bytes/1000)+" KB":compact(bytes);}
  static sizeScale(maximum) {
    return TokenTrendView.scale(maximum||1000);
  }
  static scale(maximum) {
    const rough=(maximum||1000)/5,power=10**Math.floor(Math.log10(rough));
    const step=[1,2,2.5,5,10].map(value=>value*power).find(value=>value>=rough)||power*10;
    return {step,max:Math.max(step,Math.ceil(maximum/step)*step)};
  }
  static toOklab(color) {
    const [red,green,blue]=[1,3,5].map(offset=>{
      const channel=Number.parseInt(color.slice(offset,offset+2),16)/255;
      return channel<=.04045?channel/12.92:((channel+.055)/1.055)**2.4;
    });
    // Linear sRGB to Oklab matrices from https://bottosson.github.io/posts/oklab/
    const l=Math.cbrt(.4122214708*red+.5363325363*green+.0514459929*blue);
    const m=Math.cbrt(.2119034982*red+.6806995451*green+.1073969566*blue);
    const s=Math.cbrt(.0883024619*red+.2817188376*green+.6299787005*blue);
    return [
      .2104542553*l+.7936177850*m-.0040720468*s,
      1.9779984951*l-2.4285922050*m+.4505937099*s,
      .0259040371*l+.7827717662*m-.8086757660*s
    ];
  }
  static seriesPalette=[
    "#245fcb","#b34a09","#087752","#b23873","#7046ac","#006e83","#b52e36","#816204",
    "#566479","#4d6f18","#2f3991","#864330","#13729e","#44255d","#8b2149","#04503f"
  ].map(color=>({color,lab:TokenTrendView.toOklab(color)}));
  // The same slots keep their hue family when the user changes appearance.
  static darkSeriesPalette=[
    "#80aaff","#f3a56f","#70d8ab","#f283ba","#bda3ff","#61cee2","#f0787d","#e5cd76",
    "#b2c1d4","#a7cc73","#8a95ed","#db8b7c","#6baed3","#bf7ae1","#e785a0","#70ad9b"
  ].map(color=>({color,lab:TokenTrendView.toOklab(color)}));
  static farthestSwatch(palette,available,usedLabs) {
    let bestSlot,bestDistance=-1;
    for(const slot of available) {
      const [lightness,a,b]=palette[slot].lab;
      const distance=Math.min(...usedLabs.map(([otherLightness,otherA,otherB])=>
        (lightness-otherLightness)**2+(a-otherA)**2+(b-otherB)**2));
      if(distance>bestDistance){bestSlot=slot;bestDistance=distance;}
    }
    return bestSlot;
  }
  static timeTickSpacing=100;
  static timeTicks(start,end,width) {
    const target=(end-start)/Math.max(2,Math.min(8,Math.floor(width/TokenTrendView.timeTickSpacing)));
    const step=[60,120,300,600,1200,1800,3600,7200,10800,21600,43200].find(value=>value>=target)||43200;
    const day=new Date(start*1000);day.setHours(0,0,0,0);const origin=day.getTime()/1000,ticks=[];
    for(let stamp=origin+Math.ceil((start-origin)/step)*step;stamp<=end;stamp+=step)ticks.push(stamp);
    return ticks;
  }
  static compactTimeScale(start,end,activity,coverage={start,end}) {
    const minimumGapSeconds=30*60;
    const intervals=activity.filter(([a,b])=>Number.isFinite(a)&&Number.isFinite(b)&&b>=a&&a-60<=coverage.end&&b+60>=coverage.start)
      .map(([a,b])=>[Math.max(coverage.start,a-60),Math.min(coverage.end,b+60)]).sort((a,b)=>a[0]-b[0]);
    // Keep one global time coordinate: each confirmed long idle interval retains one minute.
    const gaps=[],addGap=(a,b)=>{
      const from=Math.max(start,a),to=Math.min(end,b);
      if(b-a>=minimumGapSeconds&&to>from)gaps.push({start:from,end:to,length:60*(to-from)/(b-a)});
    };
    let cursor=coverage.start;
    for(const [a,b]of intervals){addGap(cursor,a);cursor=Math.max(cursor,b);}
    if(intervals.length)addGap(cursor,coverage.end);
    const segments=[];let virtual=0;cursor=start;
    for(const gap of gaps) {
      if(gap.start>cursor){segments.push({start:cursor,end:gap.start,a:virtual,b:virtual+gap.start-cursor});virtual+=gap.start-cursor;}
      const gapUnits=gap.length;
      gap.a=virtual;gap.b=virtual+gapUnits;segments.push({...gap,compressed:true});virtual+=gapUnits;cursor=gap.end;
    }
    if(cursor<end){segments.push({start:cursor,end,a:virtual,b:virtual+end-cursor});virtual+=end-cursor;}
    const locate=(value,key)=>{
      let lo=0,hi=segments.length-1;
      while(lo<hi){const mid=(lo+hi)>>1;if(segments[mid][key]<value)lo=mid+1;else hi=mid;}
      return segments[lo];
    };
    const offset=(value,extendStart=false)=>{
      if(extendStart&&value<start)return value-start;
      const stamp=Math.max(start,Math.min(end,value)),part=locate(stamp,"end");
      return part.a+(stamp-part.start)/(part.end-part.start)*(part.b-part.a);
    };
    const at=(value,extendStart=false)=>{
      if(extendStart&&value<0)return start+value;
      const position=Math.max(0,Math.min(virtual,value)),part=locate(position,"b");
      return part.start+(position-part.a)/(part.b-part.a)*(part.end-part.start);
    };
    return {start,end,length:virtual,offset,at,gaps,segments};
  }
  timeScale(now=Date.now()/1000,packets=this.previewPackets||this.packets,loaded=this.previewBounds||this.loadedBounds) {
    const bounds=this.timeline(now),cached=this.axisCache;
    if(cached&&cached.packets===packets&&cached.size===packets.size&&cached.revision===this.revision&&cached.loaded===loaded&&cached.limited===this.limited&&cached.oldest===this.oldestCreated&&Math.floor(cached.now)===Math.floor(now))return cached.scale;
    const activity=[];let first=now;
    for(const packet of packets.values()) {
      if(!Number.isFinite(packet.created))continue;first=Math.min(first,packet.created);
      if(!packet.is_compaction&&!this.services.isGeneration(packet))continue;
      const duration=Number.isFinite(packet.duration_ms)&&packet.duration_ms>=0?packet.duration_ms/1000:0;
      activity.push([packet.created,["captured","streaming"].includes(packet.state)?now:packet.created+duration]);
    }
    const coverage=loaded?{start:Math.max(bounds.start,loaded.since,first),end:Math.min(now,loaded.before??now)}:{start:bounds.start,end:bounds.start};
    const scale=TokenTrendView.compactTimeScale(bounds.start,bounds.end,activity,coverage);
    this.axisCache={packets,size:packets.size,revision:this.revision,loaded,limited:this.limited,oldest:this.oldestCreated,now,scale};return scale;
  }
  chartAxis(view,width) {
    const {start,end,scale,startOffset,duration}=view;
    const extendStart=startOffset<0;
    const fraction=stamp=>(scale.offset(stamp,extendStart)-startOffset)/duration;
    const timeAt=value=>scale.at(startOffset+Math.max(0,Math.min(1,value))*duration,extendStart);
    const gaps=scale.gaps.filter(gap=>gap.end>start&&gap.start<end);
    let candidates=TokenTrendView.timeTicks(start,end,width);
    if(gaps.length) {
      candidates=scale.segments.filter(part=>!part.compressed&&part.end>start&&part.start<end).flatMap(part=>{
        const a=Math.max(start,part.start),b=Math.min(end,part.end);
        return [a,...TokenTrendView.timeTicks(a,b,(fraction(b)-fraction(a))*width),b];
      });
    }
    const ticks=[];
    for(const stamp of candidates) {
      const previous=ticks.at(-1);
      if(previous!==undefined) {
        const pixelDistance=Math.round((fraction(stamp)-fraction(previous))*width);
        if(Math.floor(stamp/60)===Math.floor(previous/60)||pixelDistance<TokenTrendView.timeTickSpacing)continue;
      }
      ticks.push(stamp);
    }
    return {fraction,timeAt,gaps,ticks};
  }
  rangeLimit() {return !this.boundsReady?1:Math.min(12,Math.max(1,this.timeScale().length/3600));}
  timeline(now=Date.now()/1000) {return {start:Math.min(now-3600,this.boundsReady&&Number.isFinite(this.oldestCreated)?this.oldestCreated-1:now-3600),end:now};}
  viewport(now=Date.now()/1000,scale=this.timeScale(now)) {
    const duration=Math.min(scale.length,Math.max(1,Math.min(12,this.hours||1))*3600);
    // Centering can add room before the earliest request. The right edge ends at now.
    const endOffset=Number.isFinite(this.windowCenter)?Math.min(scale.length,scale.offset(this.windowCenter,true)+duration/2):
      Math.max(duration,Math.min(scale.length,Number.isFinite(this.windowEnd)?scale.offset(this.windowEnd):scale.length));
    const startOffset=endOffset-duration;
    return {start:scale.at(startOffset,true),end:scale.at(endOffset),startOffset,endOffset,duration,scale};
  }
  covers(bounds,view=this.viewport()) {
    const earliest=view.scale?.start??view.start;
    return !!bounds&&Math.max(view.start,earliest)>=bounds.since-.01&&
      (bounds.before===null||view.end<bounds.before+.01);
  }
  queryWindow(now=Date.now()/1000) {
    const count=this.services.status()?.storage?.count;
    if((Number.isSafeInteger(count)&&count<=20000)||(!Number.isSafeInteger(count)&&!this.segmented))return {since:this.timeline(now).start,before:null};
    const view=this.viewport(now),end=Math.min(now,view.end+Math.max(0,(12*3600-(view.end-view.start))/2));
    return {since:Math.min(view.start,end-12*3600),before:end>=now?null:end+.001};
  }
  navigateWheel(event,onRange=false) {
    if(!this.active||event.metaKey)return;
    const raw=Math.abs(event.deltaX||0)>Math.abs(event.deltaY||0)?event.deltaX:event.deltaY;
    if(!Number.isFinite(raw)||!raw)return;
    if(!this.boundsReady){if(event.ctrlKey)event.preventDefault();return;}
    event.preventDefault();const delta=raw*(event.deltaMode===1?16:event.deltaMode===2?400:1);
    if(event.ctrlKey) {
      let fraction=.5,anchorTime=null;
      if(Number.isFinite(event.clientX)) {
        if(onRange) {
          const rect=this.range.getBoundingClientRect(),width=rect.width,view=this.viewport();
          const thumb=Math.min(width,Math.max(12,width*view.duration/view.scale.length));
          fraction=(event.clientX-rect.left-(width-thumb)*Number(this.range.value))/Math.max(1,thumb);
        }else {
          const chart=this.charts[0],rect=chart.svg.getBoundingClientRect(),bounds=chart.bounds;
          if(bounds&&rect.width) {
            fraction=((event.clientX-rect.left)*bounds.width/rect.width-bounds.left)/(bounds.width-bounds.left-bounds.right);
            anchorTime=bounds.axis.timeAt(fraction);
          }
        }
      }
      this.setRange(this.hours*Math.exp(Math.max(-240,Math.min(240,delta))/450),Math.max(0,Math.min(1,fraction)),anchorTime);
    }else {
      const bounds=this.charts[0].bounds,width=bounds?bounds.width-bounds.left-bounds.right:500;
      this.pan(Math.max(-1,Math.min(1,delta/Math.max(1,width)))*this.viewport().duration,Math.abs(delta)>=40);
    }
  }
  statusRange() {
    const storage=this.services.status()?.storage;
    if(!storage||!Object.hasOwn(storage,"oldest_created"))return false;
    const oldest=storage.oldest_created;
    if(oldest!==null&&(!Number.isFinite(oldest)||oldest<0))return false;
    this.oldestCreated=oldest??Date.now()/1000;this.boundsReady=true;return true;
  }
  updateRange() {
    const width=this.range.clientWidth||180;
    const maximum=this.rangeLimit();this.hours=Math.max(1,Math.min(maximum,Number.isFinite(this.hours)?this.hours:1));
    const view=this.viewport(),duration=view.duration,travel=view.scale.length-duration;
    // A revealed session at the right edge rejoins the live view.
    if(view.endOffset===view.scale.length)this.windowCenter=null;
    if(Number.isFinite(this.windowEnd))this.windowEnd=view.end;
    this.range.disabled=!this.boundsReady;this.range.setAttribute("aria-busy",String(!this.boundsReady));
    this.range.max="1";this.range.value=String(travel>0?Math.max(0,Math.min(1,view.startOffset/travel)):1);
    this.range.style.setProperty("--trend-thumb-width",Math.min(width,Math.max(12,width*duration/view.scale.length))+"px");
    const label=t("{hours} 小时").replace("{hours}",nf.format(Math.round(this.hours*100)/100));
    this.range.setAttribute("aria-valuetext",this.time(view.start)+" – "+this.time(view.end)+" · "+label+(view.scale.gaps.length?" · "+t("已跳过空档"):""));
  }
  navigate(end,scale=this.timeScale(),smooth=false) {
    this.stopSessionSlide();
    this.panMotion=null;
    const duration=Math.min(scale.length,this.hours*3600);
    // Allow manual panning back through any space added before the earliest request.
    const centeredEnd=Number.isFinite(this.windowCenter)?scale.offset(this.windowCenter,true)+duration/2:null;
    const minEnd=Math.min(duration,centeredEnd??duration);
    end=Math.max(minEnd,Math.min(scale.length,end));
    this.windowCenter=end<duration?scale.at(end-duration/2,true):null;
    this.windowEnd=this.windowCenter!==null||end>=scale.length-.001?null:scale.at(end);
    this.hover=null;this.hoverChart=null;this.hoverSeries=null;this.updateRange();this.ensureWindow();
    const from=this.chartModel?.view;
    if(smooth&&from&&from.duration===duration&&Math.abs(scale.offset(from.end,true)-end)>.01&&this.covers(this.loadedBounds)&&
      motionEnabled()) {
      this.panMotion={from:from.end,start:Date.now()};
    }
    this.scheduleRender(true);
  }
  displayWindow() {
    const view=this.viewport(),motion=this.panMotion;
    if(!motion)return view;
    const progress=Math.min(1,Math.max(0,(Date.now()-motion.start)/120));
    if(progress>=1){this.panMotion=null;return view;}
    const endOffset=view.endOffset+(view.scale.offset(motion.from,true)-view.endOffset)*(1-progress)**3;
    const startOffset=endOffset-view.duration;
    return {...view,startOffset,endOffset,start:view.scale.at(startOffset,true),end:view.scale.at(endOffset,true)};
  }
  revealSession(session) {
    const stamp=this.sidebarOutside.get(session);
    if(!this.active||!Number.isFinite(stamp))return;
    this.stopSessionSlide();this.panMotion=null;
    const direction=stamp<this.viewport().start?"trend-earlier":"trend-later";
    this.windowCenter=stamp;this.windowEnd=null;
    this.hover=null;this.hoverChart=null;this.hoverSeries=null;
    this.ensureWindow();
    if(!this.covers(this.loadedBounds)){
      // A view transition needs two distinct snapshots. Keep the old one until the read completes.
      this.pendingSlide=direction;this.render(false,true);return;
    }
    this.slideToSession(direction);
  }
  slideToSession(direction) {
    const apply=()=>this.render(true,true);
    if(!document.startViewTransition||!globalThis.CSS?.supports("selector(:active-view-transition-type(trend-earlier))")||
      !motionEnabled()){apply();return;}
    this.slideNeedsRender=false;
    const slide=document.startViewTransition({types:[direction],update:()=>{if(this.sessionSlide===slide)apply();}});
    this.sessionSlide=slide;
    const finish=()=>{
      if(this.sessionSlide!==slide)return;
      this.sessionSlide=null;
      if(this.slideNeedsRender)this.scheduleRender();
    };
    slide.finished.then(finish,finish);
  }
  stopSessionSlide() {
    this.pendingSlide=null;this.sessionSlide?.skipTransition();this.sessionSlide=null;
  }
  setRange(hours,fraction=.5,anchorTime=null) {
    if(!this.boundsReady||!Number.isFinite(hours))return;
    const view=this.viewport(),next=Math.max(1,Math.min(this.rangeLimit(),hours));if(Math.abs(next-this.hours)<1e-9)return;
    fraction=Number.isFinite(fraction)?Math.max(0,Math.min(1,fraction)):.5;
    const anchor=Number.isFinite(anchorTime)?view.scale.offset(anchorTime,Number.isFinite(this.windowCenter)):view.startOffset+view.duration*fraction,duration=Math.min(view.scale.length,next*3600);
    this.hours=next;this.navigate(anchor+(1-fraction)*duration,view.scale);
  }
  pan(seconds,smooth=false) {if(this.boundsReady&&Number.isFinite(seconds)&&seconds){const view=this.viewport();this.navigate(view.endOffset+seconds,view.scale,smooth);}}
  seek(position) {
    if(!this.boundsReady||!Number.isFinite(position))return;
    const view=this.viewport();
    this.navigate(view.duration+Math.max(0,Math.min(1,position))*(view.scale.length-view.duration),view.scale);
  }
  ensureWindow() {
    if(!this.active||this.loading&&!this.requestBounds)return;
    if(this.loading&&!this.covers(this.requestBounds))this.cancelPending();
    clearTimeout(this.windowTimer);this.windowTimer=null;
    if(this.covers(this.loadedBounds)||this.covers(this.requestBounds))return;
    this.windowTimer=setTimeout(()=>{this.windowTimer=null;this.refresh(true);},120);
  }
  cancelPending() {this.controller?.abort();this.nativeController?.abort();clearTimeout(this.windowTimer);this.windowTimer=null;this.controller=null;this.nativeController=null;this.requestBounds=null;this.paintRefresh=null;this.previewPackets=null;this.previewBounds=null;this.loading=false;this.hydrating=false;}
  setActive(active) {
    this.active=active;this.hover=null;this.hoverChart=null;this.hoverSeries=null;this.hoverEvent=null;this.focusEvent=null;this.emphasis=null;this.focusSeries=null;
    if(!active){
      this.selectEvent(null);
      this.seriesIndex=null;
      if(this.frame!==null){globalThis.cancelAnimationFrame?.(this.frame);this.frame=null;}
      this.panMotion=null;this.stopSessionSlide();this.cancelPending();this.highlightSidebar(null);
      this.guide.replaceChildren();this.timeTooltip.hidden=true;for(const chart of this.charts)chart.tooltip.hidden=true;
    }
    else {
      const ticket={};this.paintRefresh=ticket;
      // Paint the grid on first entry. On return the previous plots are already in the sliding panel.
      if(!this.chartModel)this.render();
      else {
        for(const row of this.sessionList.querySelectorAll(".session-row"))this.styleSessionRow(row);
        this.renderFocus();this.resizeCharts();
      }
      requestAnimationFrame(()=>setTimeout(()=>{if(this.active&&this.paintRefresh===ticket){this.paintRefresh=null;this.refresh();}},0));
    }
  }
  scheduleRender(navigation=false) {
    if(!this.active)return;
    if(!navigation)this.seriesIndex=null;
    if(this.frame!==null)return;
    this.frame=requestAnimationFrame(()=>{this.frame=null;this.render(false,true);});
  }
  previewWindow(incoming,since,before) {
    // Pages arrive newest first. Never paint just the right part of a window.
    const now=Date.now()/1000,view=this.viewport(now),bounds={since,before};
    if(!Number.isFinite(since)||this.covers(this.previewBounds,view)||!this.covers(bounds,view))return false;
    const packets=this.packets.size?new Map([...this.packets,...incoming]):new Map(incoming);
    // Folding an idle period can move the visible left edge further into history.
    const scale=this.timeScale(now,packets,bounds);
    if(!this.covers(bounds,this.viewport(now,scale)))return false;
    this.previewPackets=packets;this.previewBounds=bounds;this.scheduleRender();
    return true;
  }
  async refresh(force=false) {
    const status=this.services.status();
    if(!status||!this.active||document.hidden||this.loading||this.paintRefresh)return;
    const revision=packetRevision(status.storage),now=Date.now();
    let full=force||!this.lastFull||now-this.lastFull>=30000||!this.covers(this.loadedBounds);
    if(!full&&revision===this.revision){this.render(false,true);this.hydrate();return;}
    const controller=new AbortController();this.controller=controller;this.loading=true;this.error=false;
    clearTimeout(this.windowTimer);this.windowTimer=null;
    const timeout=setTimeout(()=>controller.abort(),60000),incoming=new Map();
    const limit=300,maximum=20000;let published=0;
    try {
      this.statusRange();
      if(this.range)this.updateRange();
      if(!this.covers(this.loadedBounds))full=true;
      const queryBounds=full?this.queryWindow(now/1000):this.loadedBounds,{since,before}=queryBounds;this.requestBounds=queryBounds;
      let after=null,limited=false;
      for(let page=0;page<Math.ceil(maximum/limit);page++) {
        const query=new URLSearchParams({limit:String(limit),sort:"created",direction:"desc",view:"trend",since:String(since)});if(after)query.set("after",after);
        if(before!==null)query.set("before",String(before));
        const values=await this.services.api("/api/packets?"+query,undefined,controller.signal);
        controller.signal.throwIfAborted();if(!Array.isArray(values))throw Error("invalid trend data");
        for(const packet of values)if(packet?.id&&Number.isFinite(packet.created)&&packet.created>=since&&(before===null||packet.created<before))incoming.set(packet.id,packet);
        const lastPage=values.length<limit||values.at(-1).created<since||(!full&&values.some(packet=>this.packets.has(packet.id)));
        // Show the complete visible window without waiting for unrelated older pages.
        if(!lastPage&&!this.lastFull&&(!published||Date.now()-published>=100)) {
          if(!this.active||this.controller!==controller)return;
          if(this.previewWindow(incoming,values.at(-1).created,before))published=Date.now();
        }
        if(lastPage)break;
        const next=values.at(-1).id;if(next===after)throw Error("invalid trend cursor");after=next;
        if(page===Math.ceil(maximum/limit)-1)limited=true;
      }
      if(!full) {
        const pending=[...this.packets.values()].filter(packet=>["captured","streaming"].includes(packet.state)&&!incoming.has(packet.id));
        const offset=this.activeCursor||0,jobs=pending.length?Array.from({length:Math.min(12,pending.length)},(_,i)=>pending[(offset+i)%pending.length]):[];
        let at=0;await Promise.all(Array.from({length:Math.min(3,jobs.length)},async()=>{
          while(at<jobs.length){const packet=jobs[at++];try{const value=await this.services.api("/api/packets/"+packet.id+"?view=trend",undefined,controller.signal);if(value?.id)incoming.set(value.id,value);}catch(error){controller.signal.throwIfAborted();}}
        }));this.activeCursor=offset+jobs.length;
      }
      controller.signal.throwIfAborted();if(!this.active||this.controller!==controller)return;
      if(full){
        this.packets=incoming;this.loadedBounds=limited&&incoming.size?{...queryBounds,since:Math.min(...[...incoming.values()].map(packet=>packet.created))}:queryBounds;
        this.lastFull=now;this.limited=limited;this.segmented=limited;
      }else for(const [id,packet] of incoming)this.packets.set(id,packet);
      for(const [id,packet] of this.packets)if(packet.created<since||(before!==null&&packet.created>=before))this.packets.delete(id);
      if(this.packets.size>maximum){
        const keep=[...this.packets.values()].sort((a,b)=>b.created-a.created||b.id.localeCompare(a.id)).slice(0,maximum);
        this.packets=new Map(keep.map(packet=>[packet.id,packet]));this.limited=true;this.segmented=true;
        this.loadedBounds={...this.loadedBounds,since:Math.max(this.loadedBounds.since,keep.at(-1).created)};
      }
      for(const id of this.native.keys())if(!this.packets.has(id))this.native.delete(id);
      this.axisCache=null;this.revision=revision;this.error=false;
    } catch(error) {if(this.active&&this.controller===controller)this.error=true;}
    finally {
      clearTimeout(timeout);
      if(this.controller===controller){
        this.loading=false;this.controller=null;this.requestBounds=null;this.previewPackets=null;this.previewBounds=null;this.seriesIndex=null;
        const direction=this.pendingSlide;this.pendingSlide=null;
        if(this.active){
          // Folding newly discovered idle time can extend the viewport past the requested bounds.
          if(direction&&!this.error)this.slideToSession(direction);
          else this.render();
          this.hydrate();
          if(!this.error&&revision!==packetRevision(this.services.status()?.storage))void this.refresh();
        }
      }
    }
  }
  tokenData(packet) {
    const direct=this.services.peek(packet);if(direct?.state==="available")return direct;
    const cached=this.native.get(packet.id);return cached?.version===tokenVersion(packet)?cached.data:null;
  }
  input(packet) {return TokenTrendView.input(packet,this.tokenData(packet));}
  hydrate() {
    if(!this.active||document.hidden||this.hydrating)return;
    const now=Date.now(),jobs=[...this.packets.values()].filter(packet=>{
      if(!packet.thread_id||!this.services.isGeneration(packet)||requestTokenUsage(packet)!==null||packet.status!==200||!["streaming","complete"].includes(packet.state)||this.input(packet)!==null)return false;
      const cached=this.native.get(packet.id);return !cached||cached.version!==tokenVersion(packet)||cached.expires<=now;
    }).sort((a,b)=>b.created-a.created).slice(0,8);
    if(!jobs.length)return;
    const controller=new AbortController();this.nativeController=controller;this.hydrating=true;let at=0,changed=false;
    this.hydration=Promise.all(Array.from({length:Math.min(2,jobs.length)},async()=>{
      while(at<jobs.length&&!controller.signal.aborted) {
        const packet=jobs[at++],version=tokenVersion(packet);let data;
        try {data=await this.services.read(packet,controller.signal);}catch(error){if(controller.signal.aborted)return;data={state:"unavailable"};}
        if(controller.signal.aborted)return;
        if(!data||typeof data!=="object")data={state:"unavailable"};
        if(this.packets.has(packet.id)&&tokenVersion(this.packets.get(packet.id))===version){
          this.native.set(packet.id,{version,data,expires:Date.now()+(data.state==="available"?300000:["loading","pending"].includes(data.state)?1000:30000)});
          if(this.input(packet)!==null)changed=true;
        }
      }
    })).finally(()=>{if(this.nativeController===controller){this.hydrating=false;this.nativeController=null;if(changed)this.scheduleRender();}});
    return this.hydration;
  }
  indexSeries(packets) {
    const sessions=this.services.sessions().filter(session=>session.thread_id!==OTHER_SESSION_GROUP),ownerByThread=new Map();
    for(const session of sessions) {
      for(const member of session.members)ownerByThread.set(member.thread_id,session);
    }
    const groups=new Map(),others=[];
    for(const packet of packets.values()) {
      if(!Number.isFinite(packet.created))continue;
      const session=ownerByThread.get(packet.thread_id);
      const eligible=packet.is_compaction||this.services.isGeneration(packet);
      if(!eligible||!session){
        if(session||eligible)others.push({packet,session});
        continue;
      }
      const id=session.thread_id;
      if(!groups.has(id))groups.set(id,{id,title:session.title,session,points:[]});
      const group=groups.get(id);
      group.points.push({packet,input:this.input(packet),size:TokenTrendView.size(packet),events:TokenTrendView.events(packet)});
    }
    const order=(a,b)=>a.packet.created-b.packet.created||a.packet.id.localeCompare(b.packet.id);
    for(const group of groups.values()) {
      group.points.sort(order);
      group.input=group.points.filter(point=>point.input!==null);
      group.size=group.points.filter(point=>point.size!==null);
    }
    return {packets,sessions,groups,others:others.sort(order)};
  }
  model(view=this.viewport(),reuse=false) {
    const packets=this.previewPackets||this.packets;
    if(!reuse||this.seriesIndex?.packets!==packets)this.seriesIndex=this.indexSeries(packets);
    const {sessions,groups,others}=this.seriesIndex;
    const series=[],inRange=new Set(),now=view.end,since=view.start;let unknown=0;
    for(const {session} of TokenTrendView.windowPoints(others,since,now)) {
      if(session)inRange.add(session.thread_id);else unknown++;
    }
    for(const group of groups.values()) {
      const points=TokenTrendView.windowPoints(group.points,since,now);
      const lines={input:TokenTrendView.windowPoints(group.input,since,now,true),size:TokenTrendView.windowPoints(group.size,since,now,true)};
      if(points.length||lines.input.length||lines.size.length) {
        const {id,title,session}=group;
        series.push({id,title,session,points,lines,source:group,latest:points.at(-1)?.packet.created??0});inRange.add(id);
      }
    }
    const outside=new Map(),covered=this.covers(this.previewBounds||this.loadedBounds,view);
    for(const session of sessions) {
      const stamp=session.latest_packet?.created;
      if(Number.isFinite(stamp)&&!inRange.has(session.thread_id)&&(stamp<since||stamp>now&&covered))
        outside.set("thread:"+session.thread_id,stamp);
    }
    series.sort((a,b)=>b.latest-a.latest||a.id.localeCompare(b.id));
    const matched=series.filter(group=>!this.query||sessionGroupMatchesQuery(group.session,this.query));
    return {series,matched,visible:matched,outside,unknown,now,view};
  }
  assignSeriesColors(series) {
    const previous=new Map(this.series.map(group=>[group.id,group.colorSlot]));
    // Reserve retained colors before assigning any new session, even when it sorts first.
    const occupied=new Set(series.map(group=>previous.get(group.id)).filter(slot=>slot!==undefined));
    const dark=globalThis.uiAppearance?.dark;
    const palette=dark?TokenTrendView.darkSeriesPalette:TokenTrendView.seriesPalette;
    const available=new Set(),usedLabs=[];
    for(const [slot,swatch] of palette.entries()) {
      if(occupied.has(slot))usedLabs.push(swatch.lab);
      else available.add(slot);
    }
    let fallback=palette.length;
    for(const group of series) {
      let slot=previous.get(group.id);
      if(slot===undefined) {
        if(available.size) {
          slot=TokenTrendView.farthestSwatch(palette,available,usedLabs);
          available.delete(slot);usedLabs.push(palette[slot].lab);
        } else {
          while(occupied.has(fallback))fallback++;
          slot=fallback++;
        }
      }
      group.colorSlot=slot;
      group.color=palette[slot]?.color??`hsl(${((slot-palette.length)*137.508)%360} 68% ${dark?70:28}%)`;
    }
  }
  svgNode(tag,attrs={},text) {const node=document.createElementNS("http://www.w3.org/2000/svg",tag);for(const [name,value]of Object.entries(attrs))node.setAttribute(name,String(value));if(text!==undefined)node.textContent=text;return node;}
  time(value,withSeconds=false) {
    const locale=uiI18n.language==="en"?"en-GB":"zh-CN";
    if(this.clockFormats?.locale!==locale)this.clockFormats={locale};
    const key=withSeconds?"seconds":"minutes";
    this.clockFormats[key]??=new Intl.DateTimeFormat(locale,{month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",...(withSeconds?{second:"2-digit"}:{})});
    return this.clockFormats[key].format(value*1000);
  }
  setSidebarEmphasis(field,target) {
    if(!this.active)return;
    const session=target?.closest(".session-row")?.dataset.session;
    const series=this.sidebarColors.has(session)?session.slice(7):null;
    if(this[field]===series)return;
    this[field]=series;
    this.renderFocus();
  }
  styleSessionRow(row) {
    const color=this.active?this.sidebarColors.get(row.dataset.session):null;
    if(color)row.style.setProperty("--trend-series-color",color);
    else row.style.removeProperty("--trend-series-color");
    row.toggleAttribute("data-trend-series",!!color);
    row.toggleAttribute("data-trend-outside",this.active&&this.sidebarOutside.has(row.dataset.session));
    row.toggleAttribute("data-trend-highlight",!!color&&row.dataset.session==="thread:"+this.highlightedSeries);
  }
  highlightSidebar(series) {
    if(series===this.highlightedSeries)return;
    this.highlightedSeries=series;
    this.sessionList.toggleAttribute("data-trend-emphasis",!!series);
    for(const row of this.sessionList.querySelectorAll(".session-row[data-trend-series]")) {
      row.toggleAttribute("data-trend-highlight",!!series&&row.dataset.session==="thread:"+series);
    }
  }
  scrollSidebarToSession(series) {
    if(!this.active||!series)return;
    const list=this.sessionList,session="thread:"+series;
    const row=Array.from(list.querySelectorAll(".session-row")).find(node=>node.dataset.session===session);
    if(!row)return;
    const listTop=list.getBoundingClientRect().top+list.clientTop,listHeight=list.clientHeight;
    const bounds=row.getBoundingClientRect();
    const visible=bounds.top>=listTop&&bounds.bottom<=listTop+listHeight;
    const top=visible?0:bounds.top-listTop-(listHeight-bounds.height)/2;
    const behavior=motionEnabled()?"smooth":"instant";
    list.scrollBy({top,behavior});
  }
  selectEvent(key) {
    this.selectedEvent=key;
    for(const item of this.eventLegend)item.button.setAttribute("aria-pressed",String(item.key===key));
  }
  eventKey() {return this.hoverEvent||this.focusEvent||this.selectedEvent||null;}
  marker(point,layer) {
    const events=point.events.filter(value=>["overflow","compact","predictive","retry"].includes(value));
    const key=["overflow","compact","predictive","retry"].find(value=>events.includes(value)),shape=TokenTrendView.markerShape(key);
    if(!shape)return;
    const {tag,...attrs}=shape,x=point.x,y=point.y;
    const selected=this.eventKey(),node=this.svgNode("g",{class:"trend-event-node"+(selected?(events.includes(selected)?" highlighted":" dimmed"):""),"data-events":events.join(" "),"data-packet":point.packet.id,transform:`translate(${x} ${y})`});
    node.append(this.svgNode(tag,{...attrs,class:"trend-event trend-event-"+key,stroke:point.series.color}));
    if(key!=="overflow"&&events.length>1)node.append(this.svgNode("text",{x:6,y:-6,class:"trend-event-count",fill:point.series.color},"+"+(events.length-1)));
    layer.append(node);return node;
  }
  chartSizes() {
    // Fractional translations can perturb DOMRect widths without a layout resize.
    const stable=(value,previous)=>Math.abs(value-previous)<.001?previous:value;
    return this.charts.map(({plot,bounds})=>{
      const {width,height}=plot.getBoundingClientRect();
      return {width:stable(width,bounds?.width),height:stable(height,bounds?.height)};
    });
  }
  resizeCharts() {
    if(!this.active||!this.chartModel)return;
    const sizes=this.chartSizes();
    const changed=sizes.some(({width,height},index)=>{
      const bounds=this.charts[index].bounds;
      return bounds?width!==bounds.width||height!==bounds.height:width>0&&height>0;
    });
    if(!changed)return;
    if(this.sessionSlide){this.slideNeedsRender=true;return;}
    // ResizeObserver runs before paint; draw with the new size in that same frame.
    this.renderCharts(this.chartModel,sizes);
  }
  samePlot(view,sizes,budget) {
    const previous=this.chartModel,prior=previous?.view;
    if(!prior||previous.waiting||this.error||this.panMotion||previous.budget!==budget)return false;
    if(this.seriesIndex?.packets!==(this.previewPackets||this.packets))return false;
    if(prior.start!==view.start||prior.end!==view.end||prior.duration!==view.duration)return false;
    if(sizes.some(({width,height},i)=>width!==this.charts[i].bounds?.width||height!==this.charts[i].bounds?.height))return false;
    const gaps=view.scale.gaps;
    return prior.scale.gaps.length===gaps.length&&prior.scale.gaps.every((gap,i)=>
      gap.start===gaps[i].start&&gap.end===gaps[i].end&&gap.length===gaps[i].length);
  }
  render(duringSlide=false,reuse=false) {
    if(!this.active)return;
    if(this.sessionSlide&&!duringSlide){this.slideNeedsRender=true;return;}
    if(!reuse)this.seriesIndex=null;
    const sizes=this.chartSizes(),axisHeight=this.timeAxis.getBoundingClientRect().height;
    this.updateRange();
    const view=this.displayWindow(),status=this.services.status();
    const fetching=this.loading||this.windowTimer!==null||!!this.paintRefresh;
    const initializing=!status||this.services.sessionsReady?.()===false;
    const waiting=!!this.pendingSlide||(!this.error&&initializing)||(fetching&&!this.covers(this.previewBounds||this.loadedBounds,view));
    this.tooltipHost.setAttribute("aria-busy",String(waiting));
    // Do not swap an intact pair of plots for a pending, uncovered time range.
    this.holding=waiting&&!!this.chartModel&&this.charts.some(chart=>chart.linePoints?.length);
    if(this.holding){
      this.renderFocus();
      return;
    }
    // Polling still advances the scrollbar on historical views, but an unchanged plot needs no work.
    if(reuse&&!waiting&&this.samePlot(view,sizes,status?.budget_bytes)){this.renderFocus();return;}
    const model=this.model(view,reuse);
    model.waiting=waiting;model.budget=status?.budget_bytes;
    this.assignSeriesColors(model.series);this.series=model.series;
    this.sidebarColors=new Map(model.visible.map(group=>["thread:"+group.id,group.color]));
    this.sidebarOutside=model.outside;
    for(const row of this.sessionList.querySelectorAll(".session-row"))this.styleSessionRow(row);
    if(!model.visible.some(group=>group.id===this.hoverSeries&&(group.lines.input.length||group.lines.size.length)))this.hoverSeries=null;
    if(!this.sidebarColors.has("thread:"+this.emphasis))this.emphasis=null;
    if(!this.sidebarColors.has("thread:"+this.focusSeries))this.focusSeries=null;
    this.chartModel=model;
    this.renderCharts(model,sizes,axisHeight);
    if(this.panMotion)this.scheduleRender(true);
  }
  renderCharts(model,sizes,axisHeight=this.timeAxis.getBoundingClientRect().height) {
    const axis=this.chartAxis(model.view,Math.max(1,sizes[0].width-132));
    const pointSeries=this.hover?model.visible.find(group=>group.points.some(point=>point.packet.id===this.hover&&(point.input!==null||point.size!==null)))?.id:null;
    const emphasis=this.eventKey()?null:this.emphasis||this.hoverSeries||pointSeries||this.focusSeries;
    for(const [index,chart] of this.charts.entries())this.renderChart(chart,model,sizes[index],axis,emphasis);
    this.renderTimeAxis(axisHeight);
    this.renderFocus();
  }
  renderChart(chart,model,{width,height},axis,emphasis) {
    if(!width||!height){chart.points=[];chart.linePoints=[];chart.eventNodes=[];chart.bounds=null;return;}
    const {start,end}=model.view;
    chart.eventNodes=[];
    const left=104,right=28,top=30,bottom=12,plotWidth=Math.max(1,width-left-right),plotHeight=Math.max(1,height-top-bottom);
    const budget=this.services.status()?.budget_bytes,limit=chart.key==="size"&&Number.isSafeInteger(budget)&&budget>0?budget:null;
    let maximum=limit??0,known=false;
    for(const group of model.visible)for(const point of group.lines[chart.field]){
      known=true;maximum=Math.max(maximum,point[chart.field]);
    }
    const scale=chart.key==="size"?TokenTrendView.sizeScale(maximum):TokenTrendView.scale(maximum);
    const x=value=>left+axis.fraction(value)*plotWidth,y=value=>top+plotHeight-value/scale.max*plotHeight;
    const ticks=axis.ticks;
    chart.bounds={width,height,left,right,top,bottom,start,end,x,ticks,axis};
    const clipId=chart.prefix+"-viewport";
    if(!chart.layers){
      chart.layers=new Map();
      chart.frame=this.svgNode("g");chart.grid=this.svgNode("g");chart.seriesLayer=this.svgNode("g",{"clip-path":`url(#${clipId})`});
      chart.budget=this.svgNode("g");chart.focusLayer=this.svgNode("g",{"pointer-events":"none"});
      chart.svg.replaceChildren(chart.frame,chart.grid,chart.seriesLayer,chart.budget,chart.focusLayer);
    }
    const geometry=[width,height,scale.max,scale.step,limit,uiI18n.language].join("/");
    if(chart.geometry!==geometry) {
      chart.geometry=geometry;
      chart.svg.setAttribute("viewBox",`0 0 ${width} ${height}`);
      this.renderGrid(chart,{clipId,width,left,right,top,plotWidth,plotHeight,scale,y,limit});
    }
    const root=document.createDocumentFragment();
    for(const stamp of ticks) {
      const px=x(stamp);
      root.append(this.svgNode("line",{x1:px,y1:top,x2:px,y2:height-bottom,class:"trend-grid trend-time-grid","data-time":stamp}));
    }
    if(axis.gaps.length) {
      const id=chart.prefix+"-idle-hatch",defs=this.svgNode("defs"),pattern=this.svgNode("pattern",{id,width:7,height:7,patternUnits:"userSpaceOnUse"});
      pattern.append(this.svgNode("path",{d:"M-1,1L1,-1M0,7L7,0M6,8L8,6",class:"trend-fold-hatch"}));defs.append(pattern);root.append(defs);
      for(const gap of axis.gaps) {
        const a=x(Math.max(start,gap.start)),b=x(Math.min(end,gap.end)),center=(a+b)/2,span=Math.max(12,b-a);
        const from=Math.max(left,center-span/2),to=Math.min(width-right,center+span/2);
        const band=this.svgNode("g",{class:"trend-time-fold","data-start":gap.start,"data-end":gap.end});
        band.setAttribute("data-hint",t("无请求时间段：{start} – {end}").replace("{start}",this.time(gap.start,true)).replace("{end}",this.time(gap.end,true)));
        band.append(
          this.svgNode("rect",{x:from,y:top,width:to-from,height:plotHeight,class:"trend-fold-shade"}),
          this.svgNode("rect",{x:from,y:top,width:to-from,height:plotHeight,fill:`url(#${id})`}),
          this.svgNode("path",{d:`M${from},${top}V${height-bottom}M${to},${top}V${height-bottom}`,class:"trend-fold-edge"}));root.append(band);
      }
    }
    reconcileContent(chart.grid,root);
    chart.points=[];chart.linePoints=[];
    const visible=new Set();
    for(const group of model.visible) {
      visible.add(group.id);
      this.renderSeries(chart,group,model.view,x,y,emphasis);
    }
    for(const [id,layer] of chart.layers)if(!visible.has(id)){layer.node.remove();chart.layers.delete(id);}
    chart.empty.hidden=known;
    const missingWindow=!this.packets.size||!this.covers(this.loadedBounds,model.view);
    if(model.waiting&&!known)showLoading(chart.empty,"正在加载趋势…");
    else chart.empty.textContent=t(this.error&&missingWindow?"暂时无法加载趋势，请稍后重试":!model.matched.length?(this.query?"没有匹配的会话":"此时间范围内没有请求"):chart.key==="size"?"暂无可确认的请求大小":"暂无可确认的 Token 用量");
  }
  renderGrid(chart,{clipId,width,left,right,top,plotWidth,plotHeight,scale,y,limit}) {
    const root=document.createDocumentFragment(),clip=this.svgNode("clipPath",{id:clipId}),clipDefs=this.svgNode("defs");
    clip.append(this.svgNode("rect",{x:left,y:top,width:plotWidth,height:plotHeight}));clipDefs.append(clip);root.append(clipDefs);
    root.append(this.svgNode("text",{x:36,y:top+plotHeight/2,transform:`rotate(-90 36 ${top+plotHeight/2})`,"text-anchor":"middle","dominant-baseline":"central",class:"trend-axis-title"},t(chart.key==="size"?"请求大小":"输入 Token")));
    for(let value=0;value<=scale.max+scale.step*.01;value+=scale.step) {
      const py=y(value),label=chart.key==="size"?TokenTrendView.sizeLabel(value):value>=1000000?nf.format(value/1000000)+"M":value>=1000?nf.format(value/1000)+"k":nf.format(value);
      root.append(this.svgNode("line",{x1:left,y1:py,x2:width-right,y2:py,class:"trend-grid"}),this.svgNode("text",{x:left-12,y:py+4,"text-anchor":"end",class:"trend-axis-label"},label));
    }
    reconcileContent(chart.frame,root);
    const budget=document.createDocumentFragment();
    if(limit!==null) {
      const py=y(limit),guide=this.svgNode("g",{class:"trend-budget","pointer-events":"none"});
      guide.append(this.svgNode("line",{x1:left,y1:py,x2:width-right,y2:py,class:"trend-budget-line"}),
        this.svgNode("text",{x:width-right,y:py-8,"text-anchor":"end",class:"trend-budget-label"},t("阈值 {size}").replace("{size}",TokenTrendView.sizeLabel(limit))));
      budget.append(guide);
    }
    reconcileContent(chart.budget,budget);
  }
  renderSeries(chart,group,view,x,y,emphasis) {
    const {start,end,duration,scale,startOffset,endOffset}=view;
    let layer=chart.layers.get(group.id);
    if(!layer||layer.color!==group.color) {
      layer?.node.remove();
      const highlight=emphasis?(group.id===emphasis?" emphasized":" dimmed"):"";
      const node=this.svgNode("g",{class:"trend-series-line"+highlight,"data-series":group.id});
      const path=this.svgNode("path",{class:"trend-curve",stroke:group.color}),dots=this.svgNode("g"),events=this.svgNode("g");
      node.append(path,dots,events);chart.seriesLayer.append(node);
      layer={node,path,dots,events,color:group.color,markers:new Map(),shift:0};
      chart.layers.set(group.id,layer);
    }
    // Project a little past both edges. Ordinary pans only translate this clipped layer,
    // even as individual samples enter or leave. Reproject on zoom, resize or data changes.
    const source=group.source[chart.field],{width,left,right}=chart.bounds;
    const pixels=Math.max(1,width-left-right)/duration;
    let buffer=layer.buffer;
    if(!buffer||buffer.source!==source||buffer.scale!==scale||buffer.geometry!==chart.geometry||
      buffer.duration!==duration||startOffset<buffer.from||endOffset>buffer.to) {
      const from=startOffset-duration/4,to=endOffset+duration/4;
      const rows=TokenTrendView.windowPoints(source,scale.at(from,true),scale.at(to,true),true);
      const anchor=buffer?.points[0],delta=anchor?x(anchor.packet.created)-anchor.localX:0;
      const offset=Math.abs(delta)<2*width?delta:0;
      const points=rows.map(row=>{
        const value=row[chart.field],localX=x(row.packet.created)-offset;
        return {packet:row.packet,input:row.input,size:row.size,events:row.events,series:group,value,localX,x:localX,y:y(value),inView:false,mark:false,node:null};
      });
      const path=points.map((p,i)=>(i?"L":"M")+p.localX.toFixed(2)+","+p.y.toFixed(2)).join("");
      if(path!==layer.pathData){layer.path.setAttribute("d",path);layer.pathData=path;}
      buffer=layer.buffer={source,scale,geometry:chart.geometry,duration,from,to,points,startOffset,offset};
    }
    const shift=buffer.offset+(buffer.startOffset-startOffset)*pixels;
    if(shift!==layer.shift)layer.node.setAttribute("transform",`translate(${shift} 0)`);
    layer.shift=shift;
    // Only visible samples participate in hit tests, tooltip values and marker selection.
    const points=TokenTrendView.windowPoints(buffer.points,start,end,true);
    const markers=new Map();let lastDot=null,lastPoint=null;
    for(const point of points) {
      point.x=point.localX+shift;point.inView=point.packet.created>=start&&point.packet.created<=end;
      chart.linePoints.push(point);
      if(!point.inView)continue;
      chart.points.push(point);lastPoint=point;
      point.mark=point.events.length||!lastDot||Math.hypot(point.x-lastDot.x,point.y-lastDot.y)>=4;
      if(point.mark&&!point.events.length)lastDot=point;
    }
    if(lastPoint)lastPoint.mark=true;
    for(const point of points) {
      if(!point.inView||!point.mark)continue;
      const id=point.packet.id,old=layer.markers.get(id);
      if(old&&(old===point||old.events.join(" ")===point.events.join(" "))) {
        point.node=old.node;
        if(old.y!==point.y||Math.abs(old.localX-point.localX)>.0001) {
          if(point.events.length)point.node.setAttribute("transform",`translate(${point.localX} ${point.y})`);
          else {point.node.setAttribute("cx",point.localX);point.node.setAttribute("cy",point.y);}
        }
      }else if(point.events.length) {
        point.node=this.marker({...point,x:point.localX},layer.events);
      }else {
        point.node=this.svgNode("circle",{cx:point.localX,cy:point.y,r:2.1,fill:group.color,class:"trend-sample"});
        layer.dots.append(point.node);
      }
      if(point.events.length)chart.eventNodes.push(point.node);
      markers.set(id,point);
    }
    for(const [id,old] of layer.markers)if(markers.get(id)?.node!==old.node){old.node.remove();old.node=null;}
    layer.markers=markers;
  }
  renderTimeAxis(height) {
    const bounds=this.charts[0].bounds,root=document.createDocumentFragment();
    if(bounds&&height) {
      const {width,left,right,start,end,x,ticks,axis}=bounds;
      const locale=uiI18n.language==="en"?"en-GB":"zh-CN";
      if(this.tickFormats?.locale!==locale)this.tickFormats={locale,
        dateFormat:new Intl.DateTimeFormat(locale,{month:"2-digit",day:"2-digit"}),
        timeFormat:new Intl.DateTimeFormat(locale,{hour:"2-digit",minute:"2-digit",hourCycle:"h23"})};
      const {dateFormat,timeFormat}=this.tickFormats;
      this.timeAxis.setAttribute("viewBox",`0 0 ${width} ${height}`);
      root.append(this.svgNode("line",{x1:left,y1:1,x2:width-right,y2:1,class:"trend-time-tick"}));
      for(const stamp of ticks) {
        const px=x(stamp),instant=stamp*1000;
        const label=`${dateFormat.format(instant)} ${timeFormat.format(instant)}`;
        root.append(this.svgNode("line",{x1:px,y1:1,x2:px,y2:5,class:"trend-time-tick","data-time":stamp}),
          this.svgNode("text",{x:px,dx:Math.min(0,width-42-px),y:23,"text-anchor":"middle",class:"trend-axis-label","data-time":stamp},label));
      }
      for(const gap of axis.gaps) {
        const a=x(Math.max(start,gap.start)),b=x(Math.min(end,gap.end)),center=(a+b)/2,offset=3;
        const mark=this.svgNode("g",{class:"trend-time-break","data-start":gap.start,"data-end":gap.end});
        mark.setAttribute("data-hint",t("无请求时间段：{start} – {end}").replace("{start}",this.time(gap.start,true)).replace("{end}",this.time(gap.end,true)));
        mark.append(
          this.svgNode("rect",{x:center-11,y:0,width:22,height:13,rx:3}),this.svgNode("path",{d:`M${center-offset+1},2l-2,7M${center+offset+1},2l-2,7`}));root.append(mark);
      }
    }
    reconcileContent(this.timeAxis,root);
  }
  pointAt(event,chart,activate=false,filter=this.eventKey()) {
    if(!chart.bounds||this.holding||this.panMotion)return;
    const rect=chart.svg.getBoundingClientRect();if(!rect.width||!rect.height)return;
    const x=event.clientX-rect.left,y=event.clientY-rect.top,scaleX=rect.width/chart.bounds.width,scaleY=rect.height/chart.bounds.height;
    const margin=activate?5:0;
    if(x<chart.bounds.left*scaleX-margin||x>(chart.bounds.width-chart.bounds.right)*scaleX+margin||y<chart.bounds.top*scaleY-margin||y>(chart.bounds.height-chart.bounds.bottom)*scaleY+margin) {
      this.hover=null;this.hoverSeries=null;this.hoverChart=chart.key;this.renderFocus();return;
    }
    let nearest=null,distance=28*28,line=null,lineDistance=8*8,previous=null,lastX=0,lastY=0;
    for(const point of chart.linePoints) {
      if(filter&&!point.events.includes(filter))continue;
      const px=point.x*scaleX,py=point.y*scaleY,value=(px-x)**2+(py-y)**2;
      if(point.inView&&value<distance){nearest=point;distance=value;}
      // A legend filter selects individual markers, never the segments between them.
      if(filter)continue;
      // Match the rendered segments, including connections across missing values.
      if(previous?.series.id===point.series.id) {
        const dx=px-lastX,dy=py-lastY,length=dx*dx+dy*dy;
        const ratio=length?Math.max(0,Math.min(1,((x-lastX)*dx+(y-lastY)*dy)/length)):0;
        const gap=(lastX+ratio*dx-x)**2+(lastY+ratio*dy-y)**2;
        if(gap<lineDistance){line=point;lineDistance=gap;}
      }
      previous=point;lastX=px;lastY=py;
    }
    const series=line&&distance>4**2&&lineDistance<distance?line.series.id:nearest?.series.id||null;
    const hover=nearest?.series.id===series?nearest.packet.id:null,hoverSeries=hover?null:series;
    if(activate){
      if(!series)return;
      if(hover&&distance<=(event.pointerType==="touch"?20:12)**2)this.services.openRecord(nearest.packet);
      else this.scrollSidebarToSession(series);
      return;
    }
    if(this.hover===hover&&this.hoverSeries===hoverSeries&&this.hoverChart===chart.key)return series;
    this.hover=hover;this.hoverSeries=hoverSeries;
    this.hoverChart=chart.key;this.renderFocus();
    return series;
  }
  renderFocus() {
    if(!this.active)return;
    const event=this.eventKey();
    const anchor=this.hover?this.charts.map(chart=>chart.points.find(value=>value.packet.id===this.hover)).find(Boolean):null;
    const emphasis=this.emphasis||this.hoverSeries||anchor?.series.id||this.focusSeries;
    for(const {key,button} of this.eventLegend)button.classList.toggle("highlighted",key===event);
    this.highlightSidebar(emphasis||null);
    this.guide.replaceChildren();
    this.timeTooltip.hidden=true;
    const host=anchor?this.tooltipHost.getBoundingClientRect():null;
    const originX=host?host.left+(this.tooltipHost.clientLeft||0):0,originY=host?host.top+(this.tooltipHost.clientTop||0):0;
    if(anchor&&this.charts[0].bounds) {
      const first=this.charts[0],area=this.guide.getBoundingClientRect(),rect=first.svg.getBoundingClientRect(),axis=this.timeAxis.getBoundingClientRect();
      if(area.width&&area.height) {
        this.guide.setAttribute("viewBox",`0 0 ${area.width} ${area.height}`);
        const px=rect.left-area.left+first.bounds.x(anchor.packet.created)*rect.width/first.bounds.width;
        this.guide.append(this.svgNode("line",{x1:px,x2:px,y1:rect.top-area.top+first.bounds.top*rect.height/first.bounds.height,y2:axis.top-area.top+5,class:"trend-focus-line"}));
        this.timeTooltip.textContent=this.time(anchor.packet.created,true);this.timeTooltip.hidden=false;
        const timeX=rect.left-originX+first.bounds.x(anchor.packet.created)*rect.width/first.bounds.width;
        this.timeTooltip.style.left=Math.max(8,Math.min(this.tooltipHost.clientWidth-this.timeTooltip.offsetWidth-8,timeX-this.timeTooltip.offsetWidth/2))+"px";
        this.timeTooltip.style.top=axis.top-originY+Math.max(0,(Math.min(axis.height,28)-this.timeTooltip.offsetHeight)/2)+"px";
      }
    }
    for(const chart of this.charts) {
      chart.tooltip.hidden=true;
      if(!chart.bounds||!chart.focusLayer)continue;
      chart.svg.classList.toggle("trend-event-filtering",!!event);
      if(chart.eventKey!==event) {
        for(const node of chart.eventNodes) {
          const matched=!!event&&node.dataset.events.split(" ").includes(event);
          node.classList.toggle("highlighted",matched);node.classList.toggle("dimmed",!!event&&!matched);
        }
        chart.eventKey=event;
      }
      for(const line of chart.svg.querySelectorAll("[data-series]")) {
        line.classList.toggle("dimmed",!event&&!!emphasis&&line.dataset.series!==emphasis);
        line.classList.toggle("emphasized",line.dataset.series===emphasis);
      }
      chart.hoverNode?.classList.toggle("trend-hover-node",false);chart.hoverNode=null;
      chart.focusLayer.replaceChildren();if(!anchor)continue;
      const point=chart.points.find(value=>value.packet.id===this.hover);
      if(point?.node){chart.hoverNode=point.node;point.node.classList.toggle("trend-hover-node",true);}
      else if(point)chart.focusLayer.append(this.svgNode("circle",{cx:point.x,cy:point.y,r:3.6,fill:point.series.color,class:"trend-sample trend-hover-node"}));
      chart.tooltip.hidden=false;
      const isSize=chart.key==="size";
      const label=isSize?"转发请求":"输入 Token";
      const value=!point?"—":isSize?TokenTrendView.sizeLabel(point.value):nf.format(point.value);
      chart.tooltip.replaceChildren(el("span","",t(label)),el("strong","",value));
      const rect=chart.svg.getBoundingClientRect(),panelTop=rect.top-originY;
      const px=rect.left-originX+chart.bounds.x(anchor.packet.created)*rect.width/chart.bounds.width;
      const py=panelTop+(point?point.y:(chart.bounds.top+chart.bounds.height-chart.bounds.bottom)/2)*rect.height/chart.bounds.height;
      const width=chart.tooltip.offsetWidth,height=chart.tooltip.offsetHeight,minTop=panelTop+6,maxTop=panelTop+rect.height-height-6;
      const left=px+14+width>this.tooltipHost.clientWidth-8?px-width-14:px+14,top=py-height-10;
      chart.tooltip.style.left=Math.max(8,Math.min(this.tooltipHost.clientWidth-width-8,left))+"px";
      chart.tooltip.style.top=Math.max(minTop,Math.min(maxTop,top<minTop?py+10:top))+"px";
    }
  }
}
tokenTrendView=new TokenTrendView({api,status:()=>state.status,sessions:sessionGroups,sessionsReady:()=>!!sessionMetadataAt,peek:listTokens,read:readListTokens,isGeneration:isTrendGeneration,
  openRecord:packet=>setWorkspaceView("records",packet)});
function renderSharingNavigation(status) {
  const tab=$("view-sharing");
  const saved=status.sharing_tab_enabled===true;
  const visible=settingsEditing?$("sharing-tab-enabled").checked:saved;
  const moveFocus=!visible&&(document.activeElement===tab||$("sharing-view").contains(document.activeElement));
  tab.inert=!visible; // The tab can still be painted during its exit transition.
  tab.hidden=!visible;
  if(!visible&&workspaceView==="sharing") {
    // A preview may hide the active tab without changing the user's remembered view.
    setWorkspaceView("records",null,{preserveSharing:saved});
  } else if(restoreSharingView&&(visible||!saved)) {
    setWorkspaceView(visible?"sharing":"records");
  }
  if(moveFocus)$("view-records").focus();
}
function openTrendRecord(packet) {
  const group=sessionGroups().find(item=>item.members.some(member=>member.thread_id===packet.thread_id));
  if(!group){message(t("记录或字段不存在"),true);return;}
  const session=group.thread_id===OTHER_SESSION_GROUP?OTHER_SESSION_GROUP:"thread:"+group.thread_id;
  // Keep the user's sort and filters unless a filter would hide this request.
  const kind=state.filters.kind;
  if(kind&&kind!==requestFilterKind(packet)){
    const filter=$("filter-kind");filter.value="";syncPacketFilter(filter);
  }
  selectSession(session,packet.id,{reveal:true}).catch(fail);
}
function openTraySession(group) {
  state.traySession=null;
  const search=$("session-search"),query=search.value.trim().toLowerCase();
  if(query&&!sessionGroupMatchesQuery(group,query)) {
    search.value="";
    search.dispatchEvent(new Event("input"));
  }
  // Open the whole session, even if the previous one was filtered to a single request type.
  if(state.filters.kind) {
    const filter=$("filter-kind");filter.value="";syncPacketFilter(filter);
  }
  return selectSession("thread:"+group.thread_id,null,{reveal:true});
}
async function receiveTraySession() {
  const bridge=window.pywebview?.api;
  if(typeof bridge?.take_session_request!=="function")return;
  const thread=await bridge.take_session_request();
  if(!thread||thread===OTHER_SESSION_GROUP)return;
  state.traySession=thread;
  if(workspaceView!=="records"||restoreSharingView)setWorkspaceView("records");
  if(!state.status)return; // Startup will resolve the ID against its first session snapshot.
  const group=sessionGroups().find(item=>item.thread_id===thread);
  if(group)await openTraySession(group);
  else await refreshSessionSummaries(true);
}
function setWorkspaceView(view,packet=null,{preserveSharing=false}={}) {
  if(view==="sharing"&&$("view-sharing").hidden)return;
  restoreSharingView=preserveSharing;
  hideSessionTitleTooltip();
  const wasSharing=workspaceView==="sharing";
  workspaceView=["trends","sharing"].includes(view)?view:"records";
  const workspace=$("records-view"),sharing=workspaceView==="sharing",trends=workspaceView==="trends";
  workspace.inert=sharing;
  if(!sharing){
    // Settle the next view behind the sharing panel before it slides out.
    workspace.classList.toggle("skip-view-slide",wasSharing);
    const layoutChanged=workspace.dataset.view!==workspaceView;
    workspace.dataset.view=workspaceView;
    if(layoutChanged&&state.status)renderSessions();
  }
  if(workspaceView==="records"&&state.tab==="tree")scrollRequestTextOnFirstShow();
  $("token-trend-view").inert=!trends;
  $("record-summary").inert=workspaceView!=="records";
  $("trend-summary").inert=!trends;
  for(const pane of workspace.querySelectorAll(":scope > .requests-sidebar, :scope > .detail"))pane.inert=trends;
  if($("sharing-view"))$("sharing-view").inert=!sharing;
  $("view-records").setAttribute("aria-pressed",String(workspaceView==="records"));$("view-trends").setAttribute("aria-pressed",String(workspaceView==="trends"));
  $("view-sharing")?.setAttribute("aria-pressed",String(sharing));
  if(!preserveSharing) {
    try {localStorage.setItem("packet-inspector-view",workspaceView);} catch(_) {}
  }
  if(tokenTrendView.active!==trends)tokenTrendView.setActive(trends);
  globalThis.InspectorSharing?.setActive(sharing);
  refreshRequestClocks();
  if(wasSharing&&!sharing&&state.status)void poll(true);
  if(workspaceView!=="records"){packetFollowFrom=null;cancelTokenRead();state.listController?.abort();}
  else if(packet)openTrendRecord(packet);
  else if(state.status&&!state.traySession){loadPackets({background:true}).catch(fail);loadTokenWindow();loadListTokens();}
  if(state.status)void watchPackets();
}
$("view-records").onclick=()=>setWorkspaceView("records");$("view-trends").onclick=()=>setWorkspaceView("trends");
$("view-sharing")?.addEventListener("click",()=>setWorkspaceView("sharing"));
try {
  const saved=localStorage.getItem("packet-inspector-view");
  restoreSharingView=saved==="sharing";
  if(saved==="trends")setWorkspaceView(saved);
} catch(_) {}
// Keep at most one outstanding wait. A write during a refresh is picked up by
// the next wait against the revision actually read by /api/status.
let packetWatch=null,packetWatchTimer=null,pollQueued=false;
function stopPacketWatch() {
  clearTimeout(packetWatchTimer);packetWatchTimer=null;
  packetWatch?.controller.abort();packetWatch=null;
}
async function watchPackets() {
  const storage=state.status?.storage;
  const includeGet=storage?.visible_revision==null||workspaceView==="sharing"||
    (workspaceView==="records"&&state.filters.kind==="other");
  const after=packetRevision(storage,includeGet);
  if(document.hidden||state.polling||packetWatchTimer!==null||!Number.isSafeInteger(after))return;
  if(packetWatch?.includeGet===includeGet)return;
  if(packetWatch)stopPacketWatch();
  const controller=new AbortController();packetWatch={controller,includeGet};
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(17000)]);
  let delay=150;
  try {
    const update=await api("/api/packets/wait?after="+after+(includeGet?"":"&include_get=0"),undefined,signal);
    if(!Number.isSafeInteger(update?.revision))throw Error("invalid packet revision");
    if(!signal.aborted&&update.revision!==after&&update.revision!==packetRevision(state.status?.storage,includeGet))await poll(true);
  } catch {
    // The independent status check also covers restarts and writes by a draining worker.
    delay=statusPollInterval;
  } finally {
    if(packetWatch?.controller===controller) {
      packetWatch=null;
      packetWatchTimer=setTimeout(()=>{packetWatchTimer=null;void watchPackets();},delay);
    }
  }
}
function finishPoll() {
  state.polling=false;
  if(pollQueued){pollQueued=false;void poll(true);}
  else void watchPackets();
}
async function poll(urgent=false) {
  if(document.hidden)return;
  if(state.polling){if(urgent)pollQueued=true;return;}
  state.polling=true;
  try {
    const previous=state.status?.storage;
    await refreshStatus();
    if(document.hidden||!state.status)return;
    if(workspaceView==="sharing") {
      if(urgent||previous?.revision!==state.status.storage.revision)globalThis.InspectorSharing?.refreshUsage?.();
      return;
    }
    const revision=listRevision(state.status.storage);
    // Show a finished request without waiting for unrelated session names and filters.
    if(workspaceView==="records"&&state.detail&&requestPending(state.detail)){
      if(followsLatestPackets()&&state.listRevision!==revision)void loadPackets({background:true}).catch(fail);
      else if(!state.listController&&state.manualPacketRequest!==state.detailRequest&&(!urgent||listRevision(previous)!==revision)){
        // Scrolling into history freezes pagination, not the selected request.
        await selectPacket(state.selected,true);
      }
    }
    const filters=state.filterRevision!==packetRevision(state.status.storage)?refreshFilters():null;
    if(workspaceView==="trends")void tokenTrendView.refresh().catch(fail);
    await Promise.all([filters,refreshSessionSummaries()]);
    if(workspaceView!=="records"||document.hidden)return;
    if(followsLatestPackets() && (state.listRevision!==revision || state.sort==="input_tokens" && (tokenSortCache?.dirty || tokenSortCache?.expires<=Date.now())))void loadPackets({background:true}).catch(fail);
    void loadTokenWindow();loadListTokens();
  } catch(e) {fail(e);} finally {finishPoll();}
}
const pollTimer=setInterval(poll,statusPollInterval);
// Queried only after the desktop has stayed in the tray. An open dialog
// may contain unsaved changes even when no request is currently pending.
globalThis.inspectorCanRelease=()=>!document.querySelector("dialog[open]")
  && !settingsOpening && !settingsSaving && !linkSaving && !compressionSaving
  && !exitSaving && !serviceRestartSaving && !connectSaving && !updateBusy
  && !globalThis.InspectorSharing?.hasPendingWork?.();
globalThis.addEventListener("inspector-appearance-change",()=>tokenTrendView.render());
document.addEventListener("visibilitychange",()=>{
  refreshRequestClocks();
  if(document.hidden){stopPacketWatch();tokenTrendView.cancelPending();return;}
  void poll(true);
  if(workspaceView==="records"){loadMorePackets();followLatestPacket().catch(fail);}
});
globalThis.InspectorConnectionControls=InspectorConnections.create({request:(...args)=>api(...args),onDevicesChange:syncServerStates});
async function initializePage() {
  const startup=document.body.dataset.desktopStartup;
  const progress=$("desktop-startup-status");
  const workspace=document.querySelector(".workspace-stage");
  const controls=startup?[$("connection-controls"),$("view-toggle"),document.querySelector(".header-actions"),workspace]:[];
  state.polling=true;
  try {
    if(startup) {
      for(const control of controls)control.inert=true;
      if(startup==="service") {
        if(progress){uiI18n.text(progress,"正在启动中转…");progress.hidden=false;}
        let service;
        do {service=await api("/api/desktop-startup");} while(!service.ready);
        if(progress)progress.hidden=true;
      }
      renderSessions();
    }
    await refreshStatus(true);
    await refreshFilters();
    refreshUpdateNotice();
    if(workspaceView==="trends")void tokenTrendView.refresh();
    await refreshSessionSummaries();
  } finally {
    if(startup) {
      if(progress)progress.hidden=true;
      delete document.body.dataset.desktopStartup;
      for(const control of controls)control.inert=false;
      restartNotices.offerImageRestart();
    }
    finishPoll();
  }
}
const onTraySession=()=>receiveTraySession().catch(fail);
window.addEventListener("desktop-session-request",onTraySession);
window.addEventListener("pywebviewready",onTraySession);
if(window.pywebview?.api)onTraySession();
initializePage().catch(fail);
