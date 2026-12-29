"use strict";
(() => {
  let visible=false,timer=null,controller=null,sequence=0,busy=false,stateSync=0;
  const restart=document.getElementById("tray-restart"),exit=document.getElementById("tray-exit");
  const menuButtons=()=>[...document.querySelectorAll(".tray-panel button")];
  const sessions=document.getElementById("tray-sessions"),list=document.getElementById("tray-session-list");
  let snapshot=null,snapshotAt=0,sizes=new Map();
  bindSessionMotion(list);
  uiI18n.floatingFeedback();
  uiI18n.hoverHints();
  const api=()=>window.pywebview?.api;
  const setText=(node,text)=>{if(node.textContent!==text)node.textContent=text;};
  const knownRange=(first,last)=>Number.isFinite(first)&&Number.isFinite(last)&&first>=0&&last>=first&&last<=8.64e12;
  async function readJSON(path,signal) {
    const response=await fetch(path,{cache:"no-store",signal});
    if(!response.ok)throw Error("status unavailable");
    return response.json();
  }
  function renderSessions(data) {
    if(data?.state==="available"&&Array.isArray(data.sessions)) {
      const rows=mergeSessionTitles(data.sessions,snapshot?.sessions||[]);
      const ids=rows.filter(row=>row.packet_count!==0).map(row=>row.thread_id);
      snapshot={version:data.version,sessions:rows,groups:groupSessionSummaries(rows,ids),
        limits:data.context?sessionLimits(data.context):null,
        budget:data.packet_size_protection_enabled?data.budget_bytes:null};
      snapshotAt=Date.now();
    } else if(data?.state!=="unchanged") {
      snapshot=null;
    }
    // Inactive sessions can age out without any request or label changes.
    const groups=orderSidebarSessions(snapshot?.groups||[]);
    sizes=updatedSessionSizes(groups,sizes);
    const activity={request:t("请求中"),tool:t("等待工具"),recent:t("刚完成")};
    const content=document.createDocumentFragment();
    for(const group of groups) {
      if(!group.active||group.thread_id===OTHER_SESSION_GROUP)continue;
      const row=document.createElement("li"),item=document.createElement("button"),name=document.createElement("span");
      row.className="session-row";
      row.dataset.session=group.thread_id;
      row.dataset.active=group.activity;
      item.type="button";
      item.className="tray-session-item";
      name.className="tray-session-name";
      // The meters change the available width. Let CSS clip only what does not fit.
      name.textContent=group.title;
      const meters=sessionMeters(group,snapshot.limits,sizes.get(group.thread_id),snapshot.budget);
      item.setAttribute("aria-label",group.title+" · "+activity[group.activity]+"\n"+meters.dataset.hint);
      delete meters.dataset.hint;
      item.append(name,meters);
      row.append(item);
      content.append(row);
    }
    reconcileNodes(list,content);
    sessions.hidden=!list.childElementCount;
  }
  function render(status={}) {
    if(status.language&&status.language!==uiI18n.language) {
      uiI18n.setLanguage(status.language);
      if(snapshot)renderSessions({state:"unchanged"});
    }
    const linked={connected:t("已接入"),disconnected:t("未接入")}[status.connection_state]||t("接入状态未知");
    const relay={running:t("中转正常"),switching:t("中转切换中")}[status.relay_state];
    setText(document.getElementById("tray-status"),relay?linked+" · "+relay:t("状态暂不可用"));
    document.getElementById("tray-dot").dataset.state=relay?status.connection_state:"unavailable";
    const numbers=new Intl.NumberFormat(uiI18n.language==="en"?"en-US":"zh-CN",{maximumFractionDigits:0});
    for(const node of document.querySelectorAll("[data-stat]")) {
      const key=node.dataset.stat,value=status[key],known=key==="average_compact_input_tokens"
        ?Number.isSafeInteger(status.compaction_samples)&&status.compaction_samples>0&&Number.isFinite(value)&&value>=0
        :Number.isSafeInteger(value)&&value>=0;
      setText(node,known?numbers.format(value):"—");
    }
    const range=document.getElementById("tray-record-range"),first=status.first_recorded_at,last=status.last_recorded_at;
    if(knownRange(first,last)) {
      const start=new Date(first*1000),end=new Date(last*1000),pad=value=>String(value).padStart(2,"0");
      const short=date=>pad(date.getMonth()+1)+"/"+pad(date.getDate())+" "+pad(date.getHours())+":"+pad(date.getMinutes());
      setText(range,short(start)+(first===last?"":" – "+short(end)));
      range.dataset.hint=start.toLocaleString()+(first===last?"":" – "+end.toLocaleString());
    } else {setText(range,"—");delete range.dataset.hint;}
    measure();
  }
  function measure() {
    const bounds=document.body.getBoundingClientRect();
    if(api()?.resize_panel)return api().resize_panel(Math.ceil(bounds.width),Math.ceil(bounds.height)).catch(()=>{});
  }
  function hostOptions() {
    const style=getComputedStyle(document.documentElement),read=(name,fallback)=>style.getPropertyValue("--tray-"+name).trim()||fallback;
    return {horizontal:read("placement-x","auto"),vertical:read("placement-y","auto"),
      offset_x:parseFloat(read("offset-x","0")),offset_y:parseFloat(read("offset-y","0")),
      topmost:read("topmost","1")==="1",activate:read("activate","1")==="1",
      preserve_overflow_focus:read("preserve-overflow-focus","1")==="1",
      dismiss_outside:read("dismiss-outside","1")==="1",dismiss_escape:read("dismiss-escape","1")==="1",
      dismiss_switch:read("dismiss-switch","1")==="1"};
  }
  function cancel() {clearTimeout(timer);timer=null;sequence++;controller?.abort();controller=null;}
  async function refresh() {
    if(!visible||document.hidden)return;
    const request=++sequence,current=new AbortController();controller=current;const timeout=setTimeout(()=>current.abort(),2500);
    const update=async(path,draw)=>{
      const data=await readJSON(path,current.signal).catch(()=>null);
      if(visible&&request===sequence)draw(data||{});
    };
    // Session names and native usage may change without a packet write.
    const after=snapshot?.version&&Date.now()-snapshotAt<5000?"&after="+encodeURIComponent(snapshot.version):"";
    try {
      await Promise.all([update("/api/tray-status",render),update("/api/session-summaries?view=tray"+after,renderSessions)]);
    }
    finally {clearTimeout(timeout);if(request===sequence){controller=null;if(visible&&!document.hidden)timer=setTimeout(refresh,1000);}}
  }
  function setVisible(value) {cancel();visible=!!value;if(visible)timer=setTimeout(refresh,0);}
  async function sync() {
    const request=++stateSync;
    try {
      const state=await api().panel_state();if(request!==stateSync)return;
      const minimum=Number.isFinite(state.min_width)?state.min_width:240;
      document.documentElement.style.setProperty("--tray-min-width",minimum+"px");
      measure();setVisible(state.visible);
    } catch(_) {}
  }
  async function action(name,...args) {
    if(busy)return;
    const error=document.getElementById("tray-error");error.hidden=true;
    const bridge=api(),buttons=menuButtons();
    busy=true;for(const button of buttons)button.disabled=true;
    try {const result=await bridge[name](...args);if(result?.ok===false)throw Error(result.error);}
    catch(_) {setText(error,t("无法完成操作，请稍后重试。"));error.dataset.hintOverflow="";error.hidden=false;}
    finally {busy=false;for(const button of buttons)button.disabled=false;}
  }
  list.addEventListener("click",event=>{
    const row=event.target.closest(".session-row");
    if(row?.dataset.session)action("open_session",row.dataset.session);
  });
  restart.addEventListener("click",()=>action("restart_service"));
  exit.addEventListener("click",()=>action("exit_app"));
  document.addEventListener("keydown",event=>{
    if(event.key==="Escape"&&hostOptions().dismiss_escape){event.preventDefault();api()?.dismiss();}
    if(event.key==="ArrowDown"||event.key==="ArrowUp"){
      event.preventDefault();const buttons=menuButtons(),current=buttons.indexOf(document.activeElement),delta=event.key==="ArrowDown"?1:-1;
      const next=current<0?(delta>0?0:buttons.length-1):(current+delta+buttons.length)%buttons.length;
      buttons[next].focus();
    }
  });
  document.addEventListener("contextmenu",event=>event.preventDefault());
  document.addEventListener("visibilitychange",()=>{cancel();if(visible&&!document.hidden)refresh();});
  window.addEventListener("beforeunload",cancel);
  window.addEventListener("pywebviewready",async()=>{
    try {
      await document.fonts?.ready;
      await measure();
      if(api().configure_window)await api().configure_window(hostOptions());
      // Do not wait for requestAnimationFrame: a preloaded, hidden WebView may
      // suspend it. Layout readiness is independent of visibility and stats.
      await api().panel_ready();sync();
    } catch(_) {}
  });
  if(typeof ResizeObserver!=="undefined")new ResizeObserver(measure).observe(document.body);
  window.trayPanel={setVisible,render,sync};
})();
