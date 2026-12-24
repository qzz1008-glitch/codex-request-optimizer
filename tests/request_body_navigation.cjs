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
  await page.setContent('<!doctype html><html lang="zh"><body><div class="detail-content" style="width:480px;height:520px;--detail-content-inset:12px">'+panel+"</body></html>");
  await page.addStyleTag({content:read("style.css")});
  await page.addScriptTag({content:[
    chunk("function motionEnabled(","function renderWindowState("),
    chunk("function el(","function setText("),
    chunk("function link(","function fact("),
    chunk("function jsonValueNode(","function reasoningItemCiphertextBytes("),
    'const $=id=>document.getElementById(id),t=value=>value,uiI18n={language:"zh"},bytes=String;',
    'const state={tab:"tree",selected:1,detail:{id:1}},breakdownComparison={data:null};',
    'let requestBodyView,requestBodyCache,requestBodyHighlight,treeQueryTimer,requestBodyTextMode=true,requestBodySequence=0,requestBodyExportUrl="";',
    'function clearCopyFeedback(){} function showTab(){} function renderHeaders(){} function hasTextSelectionWithin(){return false;} function fail(e){throw e;}',
    'const input=Array.from({length:118},(_,i)=>i===1?{type:"reasoning"}:{role:"assistant",content:i===0?"needle":i===110?"second":"repeat"});',
    'input.push({type:"function_call",name:"run",call_id:"a",arguments:"first"},{type:"reasoning"},{type:"function_call_output",call_id:"a",output:"same"},{type:"function_call_output",call_id:"a",output:"same"});',
    'async function api(url){return url.endsWith("/export")?{view:{body:{input}}}:[{path:"/input/0/content",preview:"needle"}];}',
    '$("tab-tree").hidden=false;',
    chunk('$("tree-query").addEventListener("input"','$("json-copy").addEventListener("click"')
  ].join("\n")});
  await page.evaluate(()=>loadTree(""));
  const query=page.locator("#tree-query"),chat=page.locator("#request-body-text");
  const chatMode=page.locator('label[for="request-body-chat-mode"]');
  const start=await chat.evaluate(root=>root.scrollTop);
  assert(start>1500);
  await page.evaluate(()=>{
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
  await jump.click();
  assert.equal(await query.inputValue(),"/input/117");
  await page.waitForFunction(()=>document.activeElement.matches('[data-json-path="/input/117"][open]>.json-focused'));
  await chatMode.click();
  assert.deepEqual(await message.boundingBox(),before);
  const tool=chat.locator(".request-event");
  await tool.locator("summary").hover();
  await tool.locator("summary button").click();
  assert.equal(await query.inputValue(),"/input/118");
  assert.equal(await tool.evaluate(node=>node.open),false,"Jump must not also toggle the disclosure");
  await chatMode.click();
  await tool.locator("summary").click();
  const parts=tool.locator(".request-tool-detail-heading");
  assert.equal(await parts.count(),3,"Two results without timestamps keep distinct targets");
  await parts.last().hover();
  await parts.last().locator("button").click();
  assert.equal(await query.inputValue(),"/input/121");
  await page.waitForFunction(()=>document.activeElement.matches('[data-json-path="/input/121"]>.json-focused'));
  assert.equal(await page.locator("#json-tree .json-focused").count(),1);

  const json=page.locator("#json-tree");
  await query.fill("");
  await page.waitForFunction(()=>$("json-tree").scrollTop===0);
  await page.evaluate(()=>{$("json-tree").scrollTop=630;});
  const reader=await json.locator('[data-json-path="/input/32"]').boundingBox();
  await query.fill("needle");
  await page.waitForFunction(()=>$("json-tree").scrollTop===0&&document.querySelector('[data-json-path="/input/0/content"].json-focused'));
  await query.fill("");
  await page.waitForFunction(y=>$("body-results").hidden&&
    Math.abs(document.querySelector('[data-json-path="/input/32"]').getBoundingClientRect().top-y)<1,reader.y);

  await chatMode.click();
  await page.evaluate(()=>appendRequestReply({id:1,response_detail:{text:"actual response"}}));
  const reply=chat.locator("[data-reply] button");
  await reply.focus();
  await reply.press("Enter");
  await page.waitForFunction(()=>document.activeElement.matches('.json-response [data-json-path="/response_detail/text"].json-focused'));
  assert.equal(await json.locator(".json-response .json-focused").textContent(),'"text": "actual response"');
  assert(await page.evaluate(()=>requestBodyView.output.text===requestJsonText({input})));
  await chatMode.click();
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
  await page.emulateMedia({reducedMotion:"reduce"});
  await page.evaluate(()=>{slides.length=0;});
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
  assert.deepEqual(errors,[]);
  console.log("Request navigation: search slides, return positions, hover, original paths, paired outputs, response, keyboard and reduced motion passed.");
}
(async()=>{
  const browser=await chromium.launch({executablePath,headless:true});
  try {await run(browser);} finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
