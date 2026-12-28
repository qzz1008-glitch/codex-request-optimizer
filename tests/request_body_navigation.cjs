// Run the request panel in isolation, with synthetic messages and no service or local packet data.
const assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
let chromium;
try {({chromium}=require("playwright"));} catch {console.log("Skipped: Playwright unavailable");process.exit(0);}
const edge=path.join(process.env["ProgramFiles(x86)"]||"C:/Program Files (x86)","Microsoft/Edge/Application/msedge.exe");
const executablePath=process.env.CRO_TEST_BROWSER||(fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log("Skipped: browser unavailable");process.exit(0);}
const read=name=>fs.readFileSync(path.join(__dirname,"../packet_inspector/ui",name),"utf8");
const source=read("app.js"),html=read("index.html");
function chunk(start,end) {
  const a=source.indexOf(start),b=source.indexOf(end,a);
  assert(a>=0&&b>a,start);
  return source.slice(a,b);
}
async function run(browser) {
  const page=await browser.newPage({viewport:{width:1200,height:720},reducedMotion:"no-preference"});
  page.setDefaultTimeout(5000);
  const errors=[];
  page.on("pageerror",error=>errors.push(error.message));
  const panel=html.slice(html.indexOf('<div id="tab-tree"'),html.indexOf('</section>',html.indexOf('<div id="tab-tree"')));
  await page.setContent('<!doctype html><html lang="zh"><body><div class="detail-content" style="width:480px;height:520px;--detail-content-inset:14px;--detail-scrollbar-size:10px">'+panel+"</body></html>");
  await page.addStyleTag({content:read("style.css")});
  await page.addScriptTag({content:[
    chunk("function motionEnabled(","function renderWindowState("),
    chunk("function el(","function setText("),
    chunk("function link(","function fact("),
    chunk("function jsonValueNode(","function reasoningItemCiphertextBytes("),
    'const $=id=>document.getElementById(id),t=value=>value,uiI18n={language:"zh"},bytes=String;',
    'const state={tab:"tree",selected:1,detail:{id:1}},breakdownComparison={data:null};',
    'let requestBodyView,requestBodyCache,requestBodyHighlight,treeQueryTimer,requestBodyTextMode=true,requestBodySequence=0;',
    'function clearCopyFeedback(){} function showTab(){} function renderHeaders(){} function hasTextSelectionWithin(){return false;} function fail(e){throw e;}',
    'const input=Array.from({length:118},(_,i)=>i===1?{type:"reasoning"}:{role:"assistant",content:i===0?"needle":i===110?"second":"repeat"});',
    'input[117].content=[{type:"output_text",text:"repeat"}];',
    'input.push({type:"function_call",name:"run",call_id:"a",arguments:"first"},{type:"reasoning"},{type:"function_call_output",call_id:"a",output:"same"},{type:"function_call_output",call_id:"a",output:"same"});',
    'async function api(url){return url.endsWith("/export")?{view:{body:state.selected===4?{messages:"single".repeat(80)}:{input}}}:[{path:"/input/0/content",preview:"needle"}];}',
    '$("tab-tree").hidden=false;',
    chunk('$("tree-query").addEventListener("input"','function isTrendGeneration(')
  ].join("\n")});
  await page.evaluate(()=>{
    const create=URL.createObjectURL,serialize=requestExportText;
    window.bodyCounts={blobs:0,exports:0};
    URL.createObjectURL=blob=>{bodyCounts.blobs++;return create.call(URL,blob);};
    requestExportText=(...args)=>{bodyCounts.exports++;return serialize(...args);};
  });
  await page.evaluate(()=>loadTree(""));
  assert.deepEqual(await page.evaluate(()=>bodyCounts),{blobs:0,exports:0});
  async function verifyDownload(extension) {
    const [file]=await Promise.all([page.waitForEvent("download"),page.evaluate(()=>$("json-export").click())]);
    assert(file.suggestedFilename().endsWith("."+extension));
    assert.equal(fs.readFileSync(await file.path(),"utf8"),await page.evaluate(()=>requestBodyView.output.text));
    await page.waitForFunction(()=>$("json-export").getAttribute("href")==="#");
  }
  await verifyDownload("txt");
  const query=page.locator("#tree-query"),chat=page.locator("#request-body-text");
  const chatMode=page.locator('label[for="request-body-chat-mode"]');
  const dataMode=page.locator('label[for="request-body-json-mode"]'),json=page.locator("#json-tree");
  const settled=()=>page.waitForFunction(()=>!$("request-body-pages").slide);
  const laidOut=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  async function checkOverlay(button) {
    const {withArrow,withoutArrow,edge,dy,message}=await button.evaluate(node=>{
      const header=node.parentElement;
      const message=node.closest(".request-message");
      const root=node.closest("#request-body-text"),rect=node.getBoundingClientRect();
      const edge=root.getBoundingClientRect().left+root.clientWidth-rect.right;
      const bubble=message?.querySelector(".request-message-text");
      const target=(bubble||header).getBoundingClientRect();
      const dy=rect.top+rect.height/2-target.top-target.height/2;
      const measure=()=>[header,...header.children,bubble].filter(el=>el&&el!==node).map(el=>{
        const {x,y,width,height}=el.getBoundingClientRect();
        return [x,y,width,height];
      });
      const withArrow=measure();
      node.style.display="none";
      const withoutArrow=measure();
      node.style.removeProperty("display");
      return {withArrow,withoutArrow,edge,dy,message:!!message};
    });
    assert.deepEqual(withArrow,withoutArrow,"The jump button must not reserve space or move the text");
    assert(Math.abs(edge)<1,"The arrow must sit directly against the chat scrollport, offset "+edge);
    assert(Math.abs(dy)<(message?1:4),"The arrow must center on the message bubble or tool block, offset "+dy);
    const rect=await button.boundingBox();
    await page.mouse.move(rect.x+rect.width/2,rect.y+rect.height/2,{steps:10});
    assert(await button.evaluate(node=>node.matches(":hover")),"The arrow must stay reachable across the row");
  }
  async function noReturn(line) {
    await line.hover();
    assert.equal(await line.locator(".request-chat-jump").count(),0,"No separate return arrow on "+line);
  }
  async function checkSelectedBlock(item,field="") {
    await laidOut();
    const block=await item.evaluate((node,field)=>{
      const rect=node.getBoundingClientRect(),header=node.firstElementChild.getBoundingClientRect();
      const overlay=node.querySelector(":scope > summary > .json-block-overlay");
      const bounds=overlay.getBoundingClientRect(),arrow=overlay.querySelector("button").getBoundingClientRect();
      const line=field?node.querySelector(`[data-json-path="${node.dataset.jsonPath}/${field}"]`).jsonLine.getBoundingClientRect():header;
      return {
        selected:node.matches(".json-focused"),nested:node.querySelectorAll(".json-focused").length,
        background:getComputedStyle(node).backgroundColor,rail:getComputedStyle(overlay,"::before").width,
        height:rect.height,header:header.height,top:bounds.top-rect.top,bottom:bounds.bottom-rect.bottom,
        center:arrow.top+arrow.height/2-line.top-line.height/2
      };
    },field);
    assert(block.selected&&block.nested===0,"Only the containing JSON item should be highlighted");
    assert.notEqual(block.background,"rgba(0, 0, 0, 0)");
    assert.equal(block.rail,"2px");
    assert(Math.abs(block.top)<1&&Math.abs(block.bottom)<1,"The rail spans the entire block");
    assert(Math.abs(block.center)<1,"The return arrow follows "+(field||"the folded summary")+", offset "+block.center);
    return block;
  }
  async function returnToChat(line) {
    await settled();
    await line.hover();
    const arrow=line.locator(".request-chat-jump");
    await arrow.click();
    await settled();
    assert.equal(await query.inputValue(),"");
    assert(await chat.isVisible());
    assert(await json.isHidden());
    assert.equal(await chat.locator(".json-focused").count(),1);
  }
  const start=await chat.evaluate(root=>root.scrollTop);
  assert(start>1500);
  await page.evaluate(()=>{
    window.directions=[];
    const pages=$("request-body-pages"),move=pages.animate.bind(pages);
    pages.animate=(frames,options)=>{directions.push(frames.transform);return move(frames,options);};
    window.slides=[];
    const root=$("body-results"),animate=root.animate.bind(root);
    root.animate=(frames,options)=>{slides.push(frames.map(frame=>frame.height));return animate(frames,options);};
    window.positions=[];
    $("request-body-text").onscroll=event=>positions.push(event.target.scrollTop);
  });
  await query.fill("needle");
  await page.waitForFunction(()=>$("request-body-text").scrollTop===0&&document.querySelector(".request-message.json-focused"));
  assert(await page.evaluate(()=>positions.some(top=>top>0&&top<positions[0])));
  await query.fill("second");
  await page.waitForFunction(()=>document.querySelector(".request-message.json-focused p")?.textContent==="second");
  assert.equal(await page.evaluate(()=>slides.length),1,"Replacing equal-sized hits should not collapse the results");
  await query.press("Escape");
  await page.waitForFunction(top=>$("body-results").hidden&&$("request-body-text").scrollTop===top,start);
  assert.deepEqual(await page.evaluate(()=>[slides[0][0],slides.at(-1)[1]]),["0px","0px"]);
  assert.equal(await page.locator(".json-focused").count(),0);
  assert(await query.evaluate(node=>document.activeElement===node));

  // The source index counts hidden items and passes the lazy loading page boundary.
  const message=chat.locator(".request-message").last(),jump=message.locator("button");
  await query.hover();
  await page.waitForFunction(()=>getComputedStyle(document.querySelector(".request-message:last-of-type button")).opacity==="0");
  const before=await message.boundingBox();
  await message.hover();
  await checkOverlay(jump);
  await jump.click();
  assert.equal(await query.inputValue(),"/input/117");
  await page.waitForFunction(()=>document.activeElement.matches('[data-json-path="/input/117"][open].json-focused>summary'));
  await settled();
  const entry=json.locator('[data-json-path="/input/117"]');
  await noReturn(entry.locator('[data-json-path="/input/117/role"]'));
  const content=entry.locator('[data-json-path="/input/117/content"]');
  await noReturn(content);
  await noReturn(entry.locator(":scope > .json-closing"));
  assert.equal(await entry.locator(".request-chat-jump").count(),1,"One jump for the entire message");
  await page.waitForFunction(()=>getComputedStyle(document.querySelector(".json-focused .request-chat-jump")).opacity==="1");
  const expanded=await checkSelectedBlock(entry,"content");
  assert(expanded.height>expanded.header);
  await content.locator("summary").click();
  await noReturn(content.locator('[data-json-path="/input/117/content/0"]'));
  assert((await checkSelectedBlock(entry,"content/0")).height>expanded.height,"The highlight grows with nested fields");
  const summary=entry.locator(":scope > summary");
  await summary.click();
  const folded=await checkSelectedBlock(entry);
  assert.equal(folded.height,folded.header,"Folding reduces the highlight to a single line");
  await summary.press("Enter");
  assert((await checkSelectedBlock(entry,"content/0")).height>expanded.height);
  await chatMode.click();
  await settled();
  assert.deepEqual(await page.evaluate(()=>directions),[
    ["translateX(-100%)","translateX(0)"],["translateX(0)","translateX(-100%)"]
  ],"Data slides right and chat slides left");
  assert.deepEqual(await message.boundingBox(),before);
  const tool=chat.locator(".request-event");
  await tool.locator("summary").hover();
  await checkOverlay(tool.locator("summary button"));
  assert(await tool.evaluate(node=>node.querySelector("summary button").getBoundingClientRect().left>
    node.querySelector(".request-message-time").getBoundingClientRect().right),"Tool arrow follows the time");
  await tool.locator("summary button").click();
  assert.equal(await query.inputValue(),"/input/118");
  assert.equal(await tool.evaluate(node=>node.open),false,"Jump must not also toggle the disclosure");
  await settled();
  await checkSelectedBlock(json.locator('[data-json-path="/input/118"]'),"arguments");
  await query.fill("");
  await page.waitForFunction(()=>$("json-tree").scrollTop===0);
  await returnToChat(json.locator('[data-json-path="/input/118"]>summary'));
  assert(await tool.evaluate(node=>!node.open&&node.classList.contains("json-focused")&&document.activeElement===node.firstElementChild));
  assert(await json.locator('[data-json-path="/input/118"]').evaluate(node=>node.open),"Back must not close the JSON node");
  await tool.locator("summary").click();
  const parts=tool.locator(".request-tool-part");
  assert.equal(await parts.count(),3,"Two results without timestamps keep distinct targets");
  await parts.last().hover();
  await checkOverlay(parts.last().locator("button"));
  await parts.last().locator("button").click();
  assert.equal(await query.inputValue(),"/input/121");
  await page.waitForFunction(()=>document.activeElement.matches('[data-json-path="/input/121"].json-focused>summary'));
  assert.equal(await page.locator("#json-tree .json-focused").count(),1);

  await settled();
  const nested=json.locator('[data-json-path="/input/121/output"]');
  await checkSelectedBlock(json.locator('[data-json-path="/input/121"]'),"output");
  assert.equal(await json.locator(".json-root>.json-line").first().evaluate(line=>getComputedStyle(line).paddingLeft),
    "16px","The root keeps its original inset without an extra arrow column");
  const keyBefore=await nested.locator(".json-key").boundingBox();
  const size=await nested.boundingBox();
  await noReturn(nested);
  const output=json.locator('[data-json-path="/input/121"]>summary');
  await output.hover();
  const back=output.locator("button");
  assert.deepEqual(await nested.boundingBox(),size,"Hover must not move JSON rows");
  assert.deepEqual(await nested.locator(".json-key").boundingBox(),keyBefore,"The sticky arrow must not shift a nested key");
  assert(Math.abs((await back.boundingBox()).x-(await json.boundingBox()).x)<=2,"The output row uses the left gutter");
  const savedTop=await json.evaluate(node=>node.scrollTop);
  await returnToChat(output);
  assert(await parts.last().locator(".request-tool-detail-heading").evaluate(node=>node.classList.contains("json-focused")&&document.activeElement===node));
  await parts.last().hover();
  await parts.last().locator("button").click();
  await settled();
  await query.fill("");
  await page.waitForFunction(top=>Math.abs($("json-tree").scrollTop-top)<1,savedTop);
  await page.evaluate(()=>{$("json-tree").scrollTop=630;});
  const reader=await json.locator('[data-json-path="/input/32"]').boundingBox();
  await query.fill("needle");
  await page.waitForFunction(()=>$("json-tree").scrollTop===0&&document.querySelector('[data-json-path="/input/0/content"].json-focused'));
  await query.fill("");
  await page.waitForFunction(y=>$("body-results").hidden&&
    Math.abs(document.querySelector('[data-json-path="/input/32"]').getBoundingClientRect().top-y)<1,reader.y);

  await chatMode.click();
  await settled();
  await page.evaluate(()=>appendRequestReply({id:1,response_detail:{status:"completed",text:"actual response"}}));
  const reply=chat.locator("[data-reply] button");
  await chat.locator("[data-reply]").hover();
  await checkOverlay(reply);
  await reply.focus();
  await reply.press("Enter");
  await page.waitForFunction(()=>document.activeElement.matches('.json-response [data-json-path="/response_detail/text"].json-focused'));
  assert.equal(await json.locator(".json-response .json-focused").textContent(),'"text": "actual response"');
  assert(await page.evaluate(()=>requestBodyView.output.text===requestJsonText({input})));
  await settled();
  assert.equal(await page.evaluate(()=>bodyCounts.blobs),1);
  await verifyDownload("json");
  await noReturn(json.locator('.json-response [data-json-path="/response_detail/status"]'));
  await noReturn(json.locator(".json-response .json-closing"));
  assert.equal(await json.locator(".json-response .request-chat-jump").count(),1);
  await page.keyboard.press("Tab");
  assert(await page.evaluate(()=>document.activeElement.matches(".json-response .request-chat-jump")));
  await page.keyboard.press("Enter");
  await settled();
  assert.equal(await chat.locator("[data-reply].json-focused").count(),1);
  assert.equal(await json.locator(".json-response").count(),0);

  // Reverse a slide partway through. The old search must not apply focus when its animation ends.
  await page.evaluate(async()=>{
    $("tree-query").value="needle";
    const opening=submitTreeQuery();
    await new Promise(requestAnimationFrame);
    const results=$("body-results");
    results.slide.currentTime=65;
    $("tree-query").value="";
    await Promise.all([opening,submitTreeQuery()]);
  });
  assert(await page.locator("#body-results").isHidden());
  assert.equal(await page.locator(".json-focused").count(),0);
  // Change direction midway through a mode switch, without restarting at the edge.
  const reversed=await page.evaluate(async()=>{
    const pages=$("request-body-pages");
    await switchRequestBodyTextMode(false);
    const slide=pages.slide;
    slide.currentTime=110;
    const x=pages.getBoundingClientRect().left;
    await switchRequestBodyTextMode(true);
    return slide===pages.slide&&Math.abs(x-pages.getBoundingClientRect().left)<1;
  });
  assert(reversed);
  await settled();
  assert(await json.isHidden());
  assert(await chat.isVisible());
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.evaluate(()=>{slides.length=directions.length=0;});
  await dataMode.click();
  await chatMode.click();
  assert.equal(await page.evaluate(()=>directions.length),0,"Reduced motion also skips the horizontal slide");
  await query.fill("second");
  await page.waitForFunction(()=>document.querySelector(".request-message.json-focused p")?.textContent==="second");
  await query.fill("");
  await page.waitForFunction(()=>$("body-results").hidden);
  assert.equal(await page.evaluate(()=>slides.length),0);
  await page.emulateMedia({reducedMotion:"no-preference"});
  await page.evaluate(async()=>{
    $("tree-query").value="needle";
    const opening=submitTreeQuery();
    await new Promise(requestAnimationFrame);
    state.selected=2;state.detail={id:2};
    await Promise.all([opening,loadTree("")]);
  });
  assert.equal(await query.inputValue(),"");
  assert.equal(await page.locator(".json-focused,.search-hit").count(),0);
  assert(await page.locator("#body-results").isHidden());
  // A new packet opened in JSON has no rendered chat rows yet.
  await dataMode.click();
  await page.evaluate(async()=>{
    state.selected=3;state.detail={id:3};
    await loadTree("/input/118/arguments");
  });
  assert(await page.evaluate(()=>!$("request-body-pages").slide&&!requestBodyView.messages));
  const hidden=json.locator('[data-json-path="/input/1"]>summary');
  await hidden.hover();
  assert.equal(await hidden.locator("button").count(),0,"Hidden reasoning has no chat destination");
  await noReturn(json.locator('[data-json-path="/input/118/arguments"]'));
  await noReturn(json.locator('[data-json-path="/input/118/call_id"]'));
  assert.equal(await json.locator('[data-json-path="/input/118"] .request-chat-jump').count(),1,
    "Hovering a nested field exposes the parent tool's single return arrow");
  assert.equal(await json.locator(".json-focused").getAttribute("data-json-path"),"/input/118/arguments",
    "The exact search target stays selected when hovering sibling fields");
  await returnToChat(json.locator('[data-json-path="/input/120"]>summary'));
  assert(await tool.evaluate(node=>node.open),"Returning to a tool result expands the previously unopened call");
  assert(await parts.nth(1).locator(".request-tool-detail-heading").evaluate(node=>node===document.activeElement&&node.classList.contains("json-focused")));
  await page.evaluate(async()=>{
    state.selected=4;state.detail={id:4};
    await loadTree("");
  });
  const user=chat.locator(".request-message[data-role=user]");
  await query.hover();
  const beforeTime=await user.locator(".request-message-time").boundingBox();
  await user.hover();
  await checkOverlay(user.locator("button"));
  assert.deepEqual(await user.locator(".request-message-time").boundingBox(),beforeTime);
  assert(await user.locator("button").evaluate(button=>{
    const rect=button.getBoundingClientRect();
    const actions=document.getElementById("json-actions").getBoundingClientRect();
    return actions.right<=rect.left&&button.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
  }),"A first user message has an unobscured trailing arrow");
  await user.locator("button").click();
  assert.equal(await query.inputValue(),"/messages");
  await settled();
  const longLine=json.locator('[data-json-path="/messages"]>summary');
  await json.evaluate(node=>{node.scrollLeft=660;});
  assert.equal(await json.evaluate(node=>node.scrollLeft),660);
  const bounds=await json.boundingBox(),line=await longLine.boundingBox();
  await page.mouse.move(bounds.x+150,line.y+8);
  const left=longLine.locator("button");
  assert(Math.abs((await left.boundingBox()).x-bounds.x)<=2,"The return arrow stays on the left when reading long values");
  await left.click();
  await settled();
  assert(await user.evaluate(node=>node===document.activeElement));

  // A single message can span several screens in either view. Keep the pointer still
  // while scrolling from the visible start, through the middle, to the visible end.
  await page.evaluate(async()=>{
    state.selected=5;state.detail={id:5};
    const short={role:"assistant",content:"short"};
    const header="Script completed\nWall time 0.6 seconds\nOutput:\n";
    input.splice(0,input.length,...Array(12).fill(short),{role:"user",content:[
      {type:"input_text",text:"<environment_context>hidden</environment_context>"},
      {type:"input_text",text:"visible text\n".repeat(100)}
    ],metadata:Array.from({length:90},(_,i)=>i)},
    {type:"custom_tool_call",name:"exec",call_id:"b",input:"command\n".repeat(24)},
    {type:"custom_tool_call_output",call_id:"b",output:header+"result\n".repeat(24)},
    {type:"custom_tool_call_output",call_id:"b",output:header},...Array(12).fill(short));
    await loadTree("");
  });
  async function checkVisibleCenter(root,block,arrow,toolPart=false) {
    const bounds=await root.boundingBox(),height=await root.evaluate(node=>node.clientHeight);
    const size=(await block.boundingBox()).height;
    assert(toolPart?size>100&&size<height:size>height*2);
    const positions=toolPart?[height-size/2,(height-size)/2,-size/2]:[height*.2,-height*.5,height*.8-size];
    for(const y of positions) {
      await block.evaluate((node,y)=>{
        const scroll=node.closest(".json-content");
        scroll.scrollTop+=node.getBoundingClientRect().top-scroll.getBoundingClientRect().top-y;
      },y);
      if(toolPart||y>0) {
        const hoverY=toolPart?(Math.max(0,y)+Math.min(height,y+size))/2:height/2;
        await page.mouse.move(bounds.x+bounds.width/2,bounds.y+hoverY);
      }
      await laidOut();
      const rect=await block.boundingBox(),btn=await arrow.boundingBox();
      const center=(Math.max(bounds.y,rect.y)+Math.min(bounds.y+height,rect.y+rect.height))/2;
      assert(Math.abs(btn.y+btn.height/2-center)<1,"The arrow follows the visible middle at "+y);
      assert(await arrow.evaluate(node=>{
        const r=node.getBoundingClientRect();
        return node.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
      }),"The floating arrow stays clickable");
    }
  }
  const bubble=user.locator(".request-message-text");
  await checkVisibleCenter(chat,bubble,user.locator("button"));
  await user.locator("button").click();
  await settled();
  const long=json.locator('[data-json-path="/input/12"]');
  await long.locator('[data-json-path="/input/12/content"]>summary').click();
  await long.locator('[data-json-path="/input/12/content/1"]>summary').click();
  await checkSelectedBlock(long,"content/1/text");
  await long.locator('[data-json-path="/input/12/metadata"]>summary').click();
  const backToMessage=long.locator(".request-chat-jump");
  await checkVisibleCenter(json,long,backToMessage);
  await backToMessage.click();
  await settled();
  assert(await user.evaluate(node=>node===document.activeElement));
  // Each tool input or result owns its own arrow, even when its heading has scrolled away.
  await tool.locator("summary").click();
  assert.equal(await parts.count(),3);
  for(const part of [parts.first(),parts.nth(1)]) {
    await checkVisibleCenter(chat,part,part.locator("button"),true);
  }
  await parts.last().hover();
  await checkOverlay(parts.last().locator("button"));
  await parts.last().locator("button").click();
  assert.equal(await query.inputValue(),"/input/15");
  await settled();
  assert.deepEqual(errors,[]);
  console.log("Request navigation: visible centers, field anchors, two-way slides, search, rapid reversal, keyboard and reduced motion passed.");
}
(async()=>{
  const browser=await chromium.launch({executablePath,headless:true});
  try {await run(browser);} finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
