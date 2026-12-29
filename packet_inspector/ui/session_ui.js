"use strict";

// The main window and tray group the same summaries, even when only one window is open.
const OTHER_SESSION_GROUP="group:other";
const auxiliaryLabels={image_analysis:"图片解析",next_message_suggestion:"消息建议",title_generation:"自动标题",session_index:"会话索引",ambient_suggestions:"任务推荐",subagent:"子任务"};
function auxiliarySessionKind(row) {return Object.hasOwn(auxiliaryLabels,row?.session_kind)?row.session_kind:row?.title_source==="index_task"?"session_index":row?.title_source==="subagent"?"subagent":null;}
function sessionTitle(row) {return typeof row?.title==="string"&&row.title.trim()?row.title:null;}
function knownSessionTitle(row) {return row?.title_source==="input"?null:sessionTitle(row);}
const SIDEBAR_SESSION_TITLE_LIMIT = 32;
const sidebarTitleSegmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : null;
function sidebarSessionTitle(title) {
  const oneLine = title.replace(/\s+/g, " ").trim();
  if (oneLine.length <= SIDEBAR_SESSION_TITLE_LIMIT) return oneLine;
  const characters = sidebarTitleSegmenter
    ? Array.from(sidebarTitleSegmenter.segment(oneLine), ({segment}) => segment)
    : Array.from(oneLine);
  if (characters.length <= SIDEBAR_SESSION_TITLE_LIMIT) return oneLine;
  return characters.slice(0, SIDEBAR_SESSION_TITLE_LIMIT - 1).join("").trimEnd() + "…";
}
function sessionIdentifier(row) {
  const id=row?.thread_id;
  return typeof id==="string"&&id.trim()&&id!==OTHER_SESSION_GROUP?id:null;
}
function mergeSessionTitles(rows,prior) {
  // Capture records can load while native names are temporarily unreadable.
  // Retain known names only for the same explicit session ID.
  const previous=new Map(prior.map(row=>[row.thread_id,row]));
  return rows.map(row=>{
    if(typeof row.thread_id!=="string"||!row.thread_id)return row;
    const known=previous.get(row.thread_id),title=knownSessionTitle(row);
    if(!knownSessionTitle(known))return row;
    if(title&&!(row.title_source==="subagent"&&!["subagent","index_task"].includes(known.title_source)))return row;
    const merged={...row,title:known.title,title_cached:true};
    const kind=auxiliarySessionKind(row);if(kind)merged.session_kind=kind;
    if(known.title_source)merged.title_source=known.title_source;else delete merged.title_source;
    return merged;
  });
}
function groupSessionSummaries(sessionSummaries,sessions,threads) {
  const capturedIds=new Set(sessions);
  const rows=new Map(sessionSummaries.map(row=>[row.thread_id,row]));
  for(const id of capturedIds)if(!rows.has(id))rows.set(id,{thread_id:id});
  const imageParents=new Set([...rows.values()].filter(row=>auxiliarySessionKind(row)==="image_analysis"&&
    typeof row.parent_thread_id==="string"&&row.parent_thread_id&&row.parent_thread_id!==row.thread_id).map(row=>row.parent_thread_id));
  for(const id of imageParents)if(!rows.has(id))rows.set(id,{thread_id:id,packet_count:0});
  const groups=new Map();
  for(const member of rows.values()) {
    if(member.packet_count===0&&!capturedIds.has(member.thread_id))continue;
    const memberId=sessionIdentifier(member);
    let current=memberId?member:null,owner=null;const visited=new Set();
    for(let depth=0;current&&depth<32;depth++) {
      if(visited.has(current.thread_id))break;
      visited.add(current.thread_id);
      const kind=auxiliarySessionKind(current);
      const named=knownSessionTitle(current);
      if(sessionIdentifier(current)&&((kind==="subagent"&&named)||
        (!kind&&(named||current.has_conversation===true||current.codex_exec===true||
          imageParents.has(current.thread_id))))) {owner=current;break;}
      current=rows.get(current.parent_thread_id);
    }
    const id=owner?.thread_id||OTHER_SESSION_GROUP;
    if(!groups.has(id)) {
      const title=owner?sessionTitle(owner)||id:t("其他");
      groups.set(id,{...(owner||{}),thread_id:id,title,members:[],packet_count:0,updated_at:owner?.updated_at||0});
    }
    const group=groups.get(id);group.members.push(member);
    group.packet_count+=Number.isFinite(member.packet_count)?member.packet_count:
      threads?.find(row=>(row.thread||"")===member.thread_id)?.count||0;
    group.updated_at=Math.max(group.updated_at,member.updated_at||0);
    if(member.latest_packet&&(!group.latest_packet||member.latest_packet.created>group.latest_packet.created))group.latest_packet=member.latest_packet;
  }
  return [...groups.values()];
}
const SESSION_IDLE_SECONDS=20,SESSION_TOOL_WAIT_SECONDS=300;
const activeSessionOrder=new Map();
function orderSidebarSessions(groups) {
  const now=Date.now()/1000,recent=now-SESSION_IDLE_SECONDS;
  const active=new Map(),idle=[];
  groups.sort((a,b)=>(b.updated_at||0)-(a.updated_at||0));
  for(const group of groups) {
    const id=group.thread_id,latest=group.latest_packet;
    // An older stream can outlive a newer short request in the same thread.
    const pending=group.members.some(member=>member.in_flight||member.latest_packet?.in_flight);
    const lastBusy=pending?now:(activeSessionOrder.get(id)??-Infinity);
    const justFinished=group.members.some(({latest_packet:p})=>(p?.finished_at??p?.created)>=recent);
    // Only the latest response can be waiting for a tool. Any follow-up supersedes it.
    const waiting=latest?.tool_calls&&(latest.finished_at??latest.created)>=now-SESSION_TOOL_WAIT_SECONDS;
    group.activity=pending?"request":waiting?"tool":(lastBusy>=recent||justFinished)?"recent":null;
    group.active=group.activity!==null;
    if(group.active) {
      activeSessionOrder.set(id,lastBusy);
      active.set(id,group);
    } else idle.push(group);
  }
  // Map updates retain their insertion order. Only newly active groups join the tail.
  for(const id of activeSessionOrder.keys())if(!active.has(id))activeSessionOrder.delete(id);
  return [...Array.from(activeSessionOrder.keys(),id=>active.get(id)),...idle];
}

function updatedSessionSizes(groups,previousSizes) {
  const sizes=new Map();
  for(const {thread_id,members,active} of groups) {
    if(thread_id===OTHER_SESSION_GROUP)continue;
    // An attached image task can own the group's latest activity, but never its size bar.
    const owner=members.find(row=>row.thread_id===thread_id);
    if(!owner?.latest_packet)continue;
    const {latest_packet,meter_wire_bytes=latest_packet.wire_bytes}=owner;
    const pending=latest_packet.in_flight??active;
    const size=meter_wire_bytes??(pending?previousSizes.get(thread_id):null);
    if(Number.isSafeInteger(size)&&size>=0)sizes.set(thread_id,size);
  }
  return sizes;
}
function sessionLimits(data) {
  const defaults=Object.fromEntries((data.model_defaults||[]).map(row=>[row.model,row.context_tokens]));
  return {configured:data.context_tokens,model:data.model,fallback:data.default_context_tokens,defaults};
}
function sortInputTokens(data) {
  return data?.state==="available" && !data.estimated && Number.isSafeInteger(data.input_tokens) && data.input_tokens>=0?data.input_tokens:null;
}
function sessionTokenLimit(sessionContext,model) {
  if(!sessionContext)return null;
  const {configured,defaults,fallback,model:current}=sessionContext;
  return configured??defaults[model||current]??(!model||model===current?fallback:null);
}
function sessionTokenRing() {
  const ring=document.createElementNS("http://www.w3.org/2000/svg","svg");
  ring.setAttribute("viewBox","0 0 12 12");
  ring.setAttribute("aria-hidden","true");
  const track=document.createElementNS(ring.namespaceURI,"circle");
  track.setAttribute("cx","6");track.setAttribute("cy","6");track.setAttribute("r","5");
  const arc=track.cloneNode();
  arc.setAttribute("pathLength","100");
  arc.setAttribute("transform","rotate(-90 6 6)");
  ring.append(track,arc);
  return ring;
}
const sessionNumber=new Intl.NumberFormat("zh-CN");
function sessionUsageBar(kind,value,limit) {
  const tokens=kind==="token",bar=document.createElement("span");
  bar.className="session-meter session-"+kind;
  if(tokens)bar.append(sessionTokenRing());
  const clip=document.createElement("span"),light=document.createElement("span");
  clip.className=tokens?"session-ring-light":"session-size-fill";
  light.className="session-light";
  clip.append(light);
  bar.append(clip);
  const known=Number.isSafeInteger(value)&&value>=0,hasLimit=Number.isSafeInteger(limit)&&limit>0;
  // Round like compact() before grouping the digits, including at half steps.
  const format=n=>sessionNumber.format(tokens?n:(n/1000).toFixed(1));
  const current=known?format(value):"—";
  const maximum=hasLimit?format(limit):"—";
  if(known&&hasLimit) {
    bar.style.setProperty("--session-fill",Math.min(100,value/limit*100));
    if(value>limit)bar.classList.add("over-limit");
  }
  Object.assign(bar.dataset,{label:tokens?t("上下文窗口"):t("请求大小"),current,maximum,unit:tokens?"":"kB"});
  return bar;
}
// Quantize start times as well as frame durations. Otherwise rows added at
// different times can collectively wake WebView2 on every display refresh.
const ambientFrameMs=50;
function bindSessionMotion(list) {
  list.addEventListener("transitionrun",animateSessionMeter);
  const loops=new Set(["logo-current","logo-flow","logo-drift","session-spin","session-sweep"]);
  // Observe the stationary meter, never the moving (and clipped) highlight.
  const visibility=new IntersectionObserver(entries=>{
    for(const {target,isIntersecting} of entries){
      if(!target.isConnected){visibility.unobserve(target);continue;}
      const sweep=target.querySelector(".session-light")?.getAnimations().find(a=>loops.has(a.animationName));
      if(!sweep)continue;
      if(!isIntersecting)sweep.pause();
      else if(sweep.playState==="paused"){
        sweep.startTime=Math.floor(document.timeline.currentTime/ambientFrameMs)*ambientFrameMs;
      }
    }
  });
  list.addEventListener("animationcancel",event=>{
    const meter=event.target.closest(".session-meter");
    if(meter&&loops.has(event.animationName))visibility.unobserve(meter);
  });
  document.addEventListener("animationstart",event=>{
    if(!loops.has(event.animationName))return;
    const loop=event.target.getAnimations().find(a=>a.animationName===event.animationName);
    if(loop?.startTime==null)return;
    const meter=event.target.closest(".session-meter");
    if(meter)visibility.observe(meter);
    const aligned=Math.round(loop.startTime/ambientFrameMs)*ambientFrameMs;
    if(Math.abs(loop.startTime-aligned)>.01)loop.startTime=aligned;
  });
}
// Catch the moving edge on growth, then hand back to the next ambient sweep.
function animateSessionMeter(event) {
  const node=event.target,ring=event.propertyName==="stroke-dasharray";
  if(!ring&&event.propertyName!=="transform")return;
  if(!node.matches(ring?".session-token circle+circle":".session-size-fill"))return;
  const meter=node.closest(".session-meter");
  if(!meter.closest(".session-row[data-active]"))return;
  const light=meter.querySelector(".session-light"),animations=light.getAnimations();
  const sweep=animations.find(a=>a.animationName===(ring?"session-spin":"session-sweep"));
  const fill=node.getAnimations().find(a=>a.transitionProperty===event.propertyName);
  if(!sweep||sweep.playState==="paused"||!fill)return;
  // Keep the ring's ambient rotate and its brief catch-up transform on separate
  // properties. Competing transforms force WebView2 to rebuild layers each frame.
  const paint=getComputedStyle(light);
  const start=ring&&paint.rotate!=="none"?"rotate("+paint.rotate+")":paint.transform;
  const interrupted=animations.find(a=>a.id==="session-advance");
  if(interrupted){
    interrupted.cancel();
    sweep.startTime=Math.floor(fill.startTime/ambientFrameMs)*ambientFrameMs;
  }
  // Read the actual start, including an interrupted transition and both round caps.
  const style=getComputedStyle(node),target=Number(style.getPropertyValue("--session-fill"));
  // Chromium can serialize an interpolated SVG length as either 6px or calc(6px).
  const length=value=>parseFloat(value.replace(/^calc\(/,""));
  const previous=ring?(length(style.strokeDasharray)-2*length(style.strokeDashoffset))*Number(style.opacity)
    :new DOMMatrix(style.transform).a*100;
  if(!(target>previous))return;
  // The bar light rides the scaled fill. The ring travels through the same
  // angles as the stroke, with the exact same clock and easing.
  const {duration,delay,easing}=fill.effect.getTiming();
  // Only extend the light's exit to the next shared frame. Keep the actual
  // progress transition at full display speed and exactly on the reading.
  const resume=Math.ceil((fill.startTime+duration+2*delay)/ambientFrameMs)*ambientFrameMs;
  const total=resume-fill.startTime;
  const tip=value=>ring?"rotate("+value*3.6+"deg)":"translateX(50%)";
  const advance=light.animate([
    {transform:start,easing:"ease-out"},
    {transform:tip(previous),offset:delay/total,easing},
    {transform:tip(target),offset:(delay+duration)/total,easing:"ease-in"},
    {transform:ring?tip(Math.min(100,target+14)):"translateX(100%)"}
  ],{id:"session-advance",duration:total});
  advance.startTime=fill.startTime;
  sweep.startTime=resume;
}
function sessionMeterSuffix(value,unit) {
  return unit&&value!=="—"?" "+unit:"";
}
function sessionMeters(group,limits,size,budget,previousRow) {
  const tokens=group.token_window,meters=document.createElement("span");
  meters.className="session-meters";
  meters.append(sessionUsageBar("token",sortInputTokens(tokens),sessionTokenLimit(limits,tokens?.model)));
  if(budget!=null)meters.append(sessionUsageBar("size",size,budget));
  // Interpolating an SVG stroke repaints the ring for the whole transition,
  // even when the tip moves less than half a pixel. Always use the exact
  // new reading, but skip that transition and leave the ambient sweep alone.
  for(const meter of meters.children) {
    const ring=meter.classList.contains("session-token");
    const previous=previousRow?.querySelector(ring?".session-token":".session-size");
    if(!previous)continue;
    const from=previous.style.getPropertyValue("--session-fill"),to=meter.style.getPropertyValue("--session-fill");
    const distance=Math.abs(to-from)/100*(ring?Math.PI*10*10/12:42);
    if(from&&to&&distance>0&&distance<.5)meter.dataset.instant="";
  }
  meters.dataset.hint=Array.from(meters.children,({dataset:{label,current,maximum,unit}})=>
    label+" "+[current,maximum].map(value=>value+sessionMeterSuffix(value,unit)).join(" / ")).join("\n");
  return meters;
}

// Retain matching UI nodes so live updates preserve focus, scroll and meter transitions.
function renderNodeKey(node) {
  if(node.nodeType!==Node.ELEMENT_NODE)return null;
  if(node.id)return "id:"+node.id;
  if(node.dataset.packetId)return "packet:"+node.dataset.packetId;
  if(node.dataset.session!==undefined)return "session:"+node.dataset.session;
  return node.dataset.renderKey||null;
}
function reconcileNodes(root,content) {
  const keyed=new Map(Array.from(root.childNodes,node=>[renderNodeKey(node),node]).filter(([key])=>key!==null));
  let cursor=root.firstChild;
  // A row list can include live nodes. Move them in place without detaching
  // them into a fragment first, or comparing their descendants to themselves.
  for(const next of Array.isArray(content)?content:Array.from(content.childNodes)) {
    const key=renderNodeKey(next);
    let current=key!==null?keyed.get(key):cursor&&renderNodeKey(cursor)===null?cursor:null;
    if(current?.nodeType!==next.nodeType || current?.nodeName!==next.nodeName)current=null;
    if(!current) {root.insertBefore(next,cursor);current=next;}
    else {
      if(current!==cursor) {
        if(root.moveBefore&&current.dataset?.session!==undefined)root.moveBefore(current,cursor);
        else root.insertBefore(current,cursor);
      }
      if(current===next){cursor=current.nextSibling;continue;}
      if(current.nodeType===Node.ELEMENT_NODE) {
        for(const attribute of Array.from(current.attributes))if(!next.hasAttribute(attribute.name))current.removeAttribute(attribute.name);
        for(const {name,value} of next.attributes) {
          if(current.getAttribute(name)===value)continue;
          // Keep app-generated styles on the CSSOM path. The desktop CSP blocks inline style attributes.
          if(name==="style")current.style.cssText=next.style.cssText;
          else current.setAttribute(name,value);
        }
        current.onclick=next.onclick;current.onpointerdown=next.onpointerdown;
        reconcileNodes(current,next);
      } else if(current.nodeValue!==next.nodeValue)current.nodeValue=next.nodeValue;
    }
    cursor=current.nextSibling;
  }
  while(cursor) {const next=cursor.nextSibling;cursor.remove();cursor=next;}
}
