/* Exercise the actual dialog and layout with synthetic, in-memory image sizes. */
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
let chromium;
try{({chromium}=require('playwright'));}catch(_){console.log(JSON.stringify({skipped:'Playwright unavailable'}));process.exit(0);}
const edge=path.join(process.env['ProgramFiles(x86)']||'C:/Program Files (x86)','Microsoft/Edge/Application/msedge.exe');
const executablePath=process.env.CRO_TEST_BROWSER||(fs.existsSync(edge)?edge:chromium.executablePath());
if(!fs.existsSync(executablePath)){console.log(JSON.stringify({skipped:'Browser unavailable'}));process.exit(0);}
const read=name=>fs.readFileSync(path.join(__dirname,'../packet_inspector/ui',name),'utf8');
const source=read('app.js'),html=read('index.html');
const chunk=(start,end)=>source.slice(source.indexOf('function '+start+'('),source.indexOf('function '+end+'('));
const dialog=html.match(/<dialog id="image-preview-dialog"[\s\S]*?<\/dialog>/)[0];
const common=source.split(/\r?\n/).filter(line=>/^function (bytes|compact|el)\(/.test(line)).join('\n');
const fixture='<div class="detail-content" id="headers-content"><dl class="request-overview-facts"></dl></div>';
let browser;
async function run(){
  browser=await chromium.launch({executablePath,headless:true});
  const page=await browser.newPage({viewport:{width:1120,height:730}});
  page.setDefaultTimeout(5000);
  const errors=[],requests=[];
  let releaseImages;
  const pendingImages=new Promise(resolve=>{releaseImages=resolve;});
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('http://images.test/**',async route=>{
    const url=new URL(route.request().url()),query=url.searchParams;
    if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><body>'+fixture+dialog+'</body></html>'});
    if(!url.pathname.endsWith('/image-preview'))return route.fulfill({status:404});
    requests.push(query.toString());
    await pendingImages;
    if(query.get('index')==='2')return route.fulfill({status:404});
    const [w,h]=query.get('side')==='after'?[622,585]:[1076,1012];
    return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'"/>'});
  });
  await page.goto('http://images.test/');
  await page.addStyleTag({content:read('style.css')});
  await page.addScriptTag({content:read('i18n.js')});
  await page.addScriptTag({content:'const $=id=>document.getElementById(id), nf=new Intl.NumberFormat("en-US");\n'+
    common+chunk('showLoading','setText')+chunk('fact','showTab')+chunk('imageComparisonRows','requestForwardingPanel')+
    chunk('imageCompressionSummary','imagePathAction')+'const openImagePreview=bindImagePreview($("image-preview-dialog"));'});
  assert.deepEqual(errors,[]);
  await page.evaluate(()=>{
    const image={original_format:'PNG',format:'WEBP',original_width:1076,original_height:1012,
      width:622,height:585,original_bytes:551366,bytes:7254,lossless:false,palette_colors:16,comparison_id:'sample'};
    const items=[image,{...image,width:1076,height:1012,original_bytes:603,bytes:305,lossless:true,palette_colors:null},
      {...image,original_bytes:1000123,bytes:100234,quality:66,palette_colors:null},{...image,comparison_id:null}];
    window.render=(width,lang)=>{
      uiI18n.setLanguage(lang,{persist:false});
      const facts=document.querySelector('dl');
      facts.replaceChildren();facts.style.width=width+'px';
      imageComparisonRows(facts,{id:'a'.repeat(32),image_upload_optimized:true,image_upload_images:items});
      const bounds=facts.getBoundingClientRect();
      return Array.from(document.querySelectorAll('.image-comparison-row'),row=>Array.from(row.children,child=>{
        const box=child.getBoundingClientRect();
        return [Math.round(box.right),box.left>=bounds.left&&box.right<=bounds.right+1,box.height];
      }));
    };
  });
  for(const lang of ['en','zh'])for(const width of [258,320,390,560]){
    const rows=await page.evaluate(([width,lang])=>window.render(width,lang),[width,lang]);
    assert.equal(rows.length,4);
    for(const row of rows){
      assert.deepEqual(row,rows[0],'aligned columns');
      assert(row.every(([,inside,height])=>inside&&height<30),lang+' '+width+' '+JSON.stringify(row));
    }
  }
  const buttons=page.locator('.image-compare-button'),modal=page.locator('dialog'),images=modal.locator('img:visible');
  const close=async()=>{await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});};
  await buttons.first().click();
  const spinners=modal.locator('.image-preview-stage progress:indeterminate');
  assert.equal(await spinners.count(),2);
  releaseImages();
  await images.nth(1).waitFor();
  await images.first().waitFor();
  assert.equal(await spinners.count(),0);
  assert.equal(await modal.locator('#image-preview-title').textContent(),'图1 · 对比视图');
  assert.match(await modal.locator('#image-preview-params').textContent(),/WebP 压缩.*有损处理.*缩放至.*16 色/);
  assert.deepEqual(await modal.locator('figcaption').allTextContents(),['处理前PNG · 551.4 KB · 1076 × 1012','处理后WebP · 7.3 KB · 622 × 585']);
  assert.deepEqual(requests.sort(),['index=0&side=after','index=0&side=before']);
  const [a,b]=await Promise.all([images.first().boundingBox(),images.last().boundingBox()]);
  assert(a.width>400&&a.x+a.width<b.x&&a.y===b.y&&a.width===b.width&&a.height===b.height);
  const stage=modal.locator('.image-preview-stage').last();
  await stage.press('+');
  await stage.press('ArrowRight');
  const transforms=()=>images.evaluateAll(nodes=>nodes.map(img=>img.style.transform));
  const zoom=await transforms();
  assert.equal(zoom[0],zoom[1]);assert.match(zoom[0],/-48px.*scale\(1.25\)/);
  await stage.press('0');assert.match((await transforms())[0],/scale\(1\)/);
  await close();
  assert(await buttons.first().evaluate(button=>document.activeElement===button));
  await buttons.nth(1).click();
  assert.equal(await modal.locator('#image-preview-params').textContent(),'WebP 无损压缩');
  await close();
  await buttons.nth(2).click();
  await modal.locator('#image-preview-note').waitFor();
  assert.equal(await modal.locator('#image-preview-note').textContent(),'对比图片已过期或暂时无法加载。');
  assert((await modal.boundingBox()).height<200);
  assert.match(await modal.locator('#image-preview-params').textContent(),/编码质量 66/);
  await close();
  await buttons.nth(3).click();
  assert.equal(await modal.locator('#image-preview-note').textContent(),'此记录未保留对比图片。');
  assert((await modal.boundingBox()).height<200);
  await close();
  await page.evaluate(()=>openImagePreview('a'.repeat(32),'legacy.png'));
  await images.first().waitFor();
  assert.equal(await modal.locator('figure:visible').count(),1);
  assert.equal(requests.at(-1),'path=legacy.png');
  await modal.locator('button').click();await modal.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({comparison:'passed'}));
}
run().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
