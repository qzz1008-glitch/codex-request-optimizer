"use strict";
const assert=require("node:assert/strict"),fs=require("node:fs"),vm=require("node:vm");
const source=fs.readFileSync("packet_inspector/ui/app.js","utf8");
class Element{
  constructor(tag){this.tagName=tag;this.children=[];this.dataset={};this.attributes={};this.disabled=false;this.textContent="";}
  append(...children){this.children.push(...children);}
  setAttribute(name,value){this.attributes[name]=value;}
}
const el=(tag,cls,text)=>Object.assign(new Element(tag),{className:cls||"",textContent:text??""});
const requests=[],errors=[],context={URL,t:value=>value,el,
  state:{status:{open_directory_supported:true,open_image_supported:true,reveal_image_supported:true}},
  document:{createElementNS:(namespaceURI,tag)=>Object.assign(new Element(tag),{namespaceURI})},
  panel:title=>{const node=el("section","panel");node.append(el("h3","",title));return node;},
  api:async(route,data)=>{requests.push({route,data});return {opened:true};},fail:error=>errors.push(error.message)};
vm.createContext(context);
vm.runInContext(source.slice(source.indexOf("function localImagePath("),source.indexOf("function renderHeaders(")),context);
const descendants=(node,tag)=>[...(node.tagName===tag?[node]:[]),...node.children.flatMap(child=>descendants(child,tag))];
const buttons=panel=>descendants(panel,"button");
const click=button=>button.onclick({currentTarget:button});
const directory="D:\\ip-scaling\\.codex_runtime\\marketplace_listing\\browser-blue-icon-fix\\";
const filename="0123456789abcdef0123456789abcdef.png";
const paths=[directory+filename,directory+"参考图 & icon.PNG","C:\\Other\\second.webp"];
(async()=>{
  const upload="C:\\Temp\\codex-isolated-vision-123\\upload.jpg",marker={
    codex_inspector_request_kind:"image_analysis",codex_inspector_image_source_path:paths[0]};
  const oldMeta={image_paths:[upload]},body={input:[{role:"user",content:upload}]};
  for(const field of ["client_metadata","metadata"])for(const value of [marker,
    {"x-codex-turn-metadata":JSON.stringify(marker)},{"x-codex-client-metadata":marker}]) {
    const original=Array.from(context.requestImagePaths(oldMeta,{...body,[field]:value}));
    assert.deepEqual(original,[paths[0]],"An old relay's temporary upload path must yield to the explicit source");
    const info=context.renderImagePaths(original),sourceActions=buttons(info);
    assert.deepEqual(descendants(info,"code").map(node=>node.textContent),[paths[0]]);
    await click(sourceActions[0]);await click(sourceActions[1]);
    assert.deepEqual(requests.splice(0).map(({route,data})=>[route,data.path]),[
      ["/api/open-directory",directory],["/api/open-image",paths[0]]]);
  }
  for(const value of [{codex_inspector_image_source_path:paths[0]},
    {...marker,codex_inspector_image_source_path:"https://example.org/a.png"},
    {codex_inspector_request_kind:"image_analysis","x-codex-turn-metadata":{codex_inspector_image_source_path:paths[0]}},
    {"x-codex-turn-metadata":" ".repeat(65537)+JSON.stringify(marker)}])
    assert.deepEqual(Array.from(context.requestImagePaths(oldMeta,{...body,client_metadata:value})),[upload]);
  assert.deepEqual(Array.from(context.requestImagePaths(oldMeta,{...body,client_metadata:marker,
    metadata:{...marker,codex_inspector_image_source_path:paths[1]}})),[upload],"Conflicting sources must not be guessed");
  assert.deepEqual(Array.from(context.requestImagePaths({...oldMeta,image_path_rewrites:{[paths[0]]:paths[1]}},
    {...body,client_metadata:marker})),[paths[1]],"An explicit retained clipboard copy still takes precedence");
  const savedDirectory="C:\\Users\\example\\.codex-packet-inspector\\image-attachments\\";
  const saved=[savedDirectory+"i-"+"a".repeat(30)+".png",savedDirectory+"i-"+"b".repeat(30)+".png"];
  const retired="C:\\Users\\example\\AppData\\Local\\Temp\\CodexRequestOptimizer\\";
  const temporary=[retired+"1".repeat(32)+".png",retired+"2".repeat(32)+".png"];
  const clipboardPath="C:\\Temp\\codex-clipboard-03e0b476-9b71-4aab-8be6-dd96754b0f1d.png";
  const original={input:[{role:"user",content:'<image path="'+clipboardPath+'">'}]};
  const optimized={image_isolation_applied:true,image_paths:[...saved,...temporary],
    image_path_rewrites:{[clipboardPath]:temporary[0]}};
  const actual=Array.from(context.requestImagePaths(optimized,original));
  assert.deepEqual(actual,saved,"Only the permanent context paths are displayed for optimized requests");
  assert.deepEqual(descendants(context.renderImagePaths(actual),"code").map(node=>node.textContent),
    [savedDirectory,...saved.map(path=>path.slice(savedDirectory.length))]);
  assert.deepEqual(Array.from(context.requestImagePaths({image_isolation_removed:1,image_paths:[saved[0]]},original)),
    [saved[0]],"The original clipboard path must not be added back");
  assert.deepEqual(Array.from(context.requestImagePaths({image_isolation_applied:true,image_paths:[clipboardPath],
    image_path_rewrites:{[clipboardPath]:saved[0]}},original)),[saved[0]]);
  assert.deepEqual(Array.from(context.requestImagePaths({image_isolation_applied:true,image_paths:[]},original)),[]);
  assert.deepEqual(Array.from(context.requestImagePaths({image_paths:temporary},null)),[]);
  assert.deepEqual(Array.from(context.requestImagePaths({}, {client_metadata:{...marker,
    codex_inspector_image_source_path:temporary[0]}})),[],"Retired paths are also hidden in old image analysis records");
  const info=context.renderImagePaths(paths),actions=buttons(info);
  assert.equal(actions.length,8,"One folder action per directory and viewer/folder actions beside every image");
  assert.deepEqual(actions.map(button=>button.dataset.hint),["打开路径","查看图片","在文件夹中显示","查看图片","在文件夹中显示","打开路径","查看图片","在文件夹中显示"]);
  assert.deepEqual(descendants(info,"code").map(node=>node.textContent),[directory,filename,"参考图 & icon.PNG","C:\\Other\\","second.webp"]);
  for(const button of actions){
    assert.equal(button.type,"button");assert.equal(button.attributes["aria-label"],button.dataset.hint);
    assert.equal(button.children[0].tagName,"svg");assert.equal(button.children[0].attributes["aria-hidden"],"true");
    assert.equal(button.disabled,false);assert.equal(button.textContent,"");
  }
  await click(actions[0]);await click(actions[1]);await click(actions[3]);
  assert.deepEqual(requests.splice(0).map(({route,data})=>[route,data.path]),[
    ["/api/open-directory",directory],["/api/open-image",paths[0]],["/api/open-image",paths[1]]]);
  await click(actions[2]);await click(actions[4]);await click(actions[7]);
  assert.deepEqual(requests.splice(0).map(({route,data})=>[route,data.path]),[
    ["/api/reveal-image",paths[0]],["/api/reveal-image",paths[1]],["/api/reveal-image",paths[2]]]);
  const clipboard=directory+"codex-clipboard-03e0b476-9b71-4aab-8be6-dd96754b0f1d.png";
  await click(buttons(context.renderImagePaths([clipboard],{showDirectoryRow:false}))[1]);
  assert.deepEqual(requests.splice(0).map(({route,data})=>[route,data.path]),[["/api/reveal-image",clipboard]],"The full file path must be used even when only the filename is displayed");

  let finish;
  context.api=(route,data)=>{requests.push({route,data});return new Promise(resolve=>{finish=resolve;});};
  const live=actions[1],replacement=buttons(context.renderImagePaths(paths))[1];
  live.onclick=replacement.onclick; // The real DOM reconciler refreshes handlers on retained buttons.
  const pending=click(live);
  assert.equal(live.disabled,true);assert.equal(live.attributes["aria-busy"],"true");
  const refreshed=buttons(context.renderImagePaths(paths))[1];assert.equal(refreshed.disabled,true);
  await click(refreshed);assert.equal(requests.length,1,"Polling and repeated clicks must not open duplicate viewers");
  finish({opened:true});await pending;
  assert.equal(live.disabled,false);assert.equal(live.attributes["aria-busy"],"false");
  assert.equal(buttons(context.renderImagePaths(paths))[1].disabled,false);

  context.api=async()=>{throw Error("图片不存在。");};
  await click(live);assert.deepEqual(errors,["图片不存在。"]);assert.equal(live.disabled,false);
  context.state.status.open_image_supported=false;
  const unsupported=buttons(context.renderImagePaths(paths));
  assert.equal(unsupported[0].disabled,false);assert.equal(unsupported[1].disabled,true);assert.equal(unsupported[2].disabled,false);
  await click(unsupported[1]);assert.equal(errors.length,1);
  delete context.state.status.reveal_image_supported;
  const legacy=buttons(context.renderImagePaths(paths));
  assert.equal(legacy[2].disabled,true);assert.equal(legacy[2].dataset.hint,"更新桌面程序后可在文件夹中选中图片。");
  await click(legacy[2]);assert.equal(errors.length,1,"An old desktop must not silently open only the folder");
  assert.equal(buttons(context.renderImagePaths([])).length,0);
  const packetId="a".repeat(32),remotePath="/home/test/cache/images/73k3.jpg";
  const remoteOptions={remote:true,packetId,showDirectoryRow:false};
  const [legacyRemote]=buttons(context.renderImagePaths([remotePath],remoteOptions));
  assert.equal(legacyRemote.disabled,true);
  context.state.status.image_preview_supported=true;
  context.state.status.reveal_image_supported=true;
  const previews=[];context.openImagePreview=(id,path)=>previews.push([id,path]);
  const [localPreview,reveal]=buttons(context.renderImagePaths([paths[1]],{packetId,showDirectoryRow:false}));
  const remoteActions=buttons(context.renderImagePaths([remotePath],remoteOptions));
  assert.deepEqual(remoteActions.map(button=>button.dataset.hint),["快速预览"]);
  assert.equal(localPreview.attributes["aria-haspopup"],"dialog");
  assert.equal(remoteActions[0].className,localPreview.className);
  assert.equal(reveal.dataset.hint,"在文件夹中显示");
  await click(localPreview);await click(remoteActions[0]);
  assert.deepEqual(previews,[[packetId,paths[1]],[packetId,remotePath]]);
  console.log("image info actions passed");
})().catch(error=>{console.error(error);process.exitCode=1;});
