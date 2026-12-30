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
const common=source.split(/\r?\n/).filter(line=>/^function (bytes|compact|signed|el|originalBytes|compressedBytes|overflowApplied)\(|^const kilobyteFormat=/.test(line)).join('\n');
const fixture='<div class="detail-content" id="headers-content"></div>';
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
    if(url.pathname==='/')return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><html lang="zh-CN"><body>'+fixture+dialog+'</body></html>'});
    if(!url.pathname.endsWith('/image-preview'))return route.fulfill({status:404});
    requests.push(query.toString());
    await pendingImages;
    if(query.get('index')==='2')return route.fulfill({status:404});
    const reduced=query.get('side')==='after'&&query.get('index')!=='1';
    const [w,h]=reduced?[622,585]:[1076,1012];
    // Include transparent pixels, a repeated color, and a unique color
    // outside the first tile. The encoder's palette cap is deliberately higher.
    const shapes='<rect fill="red" width="30" height="30"/><rect fill="blue" x="40" width="5" height="500"/>'+
      '<rect fill="red" y="550" width="4" height="4"/>'+
      (reduced?'':'<rect fill="green" x="1075" y="1011" width="1" height="1"/>');
    return route.fulfill({contentType:'image/svg+xml',headers:{'Cache-Control':'no-store'},
      body:'<svg xmlns="http://www.w3.org/2000/svg" width="'+w+'" height="'+h+'">'+shapes+'</svg>'});
  });
  await page.goto('http://images.test/');
  await page.addStyleTag({content:read('style.css')});
  await page.addScriptTag({content:read('i18n.js')});
  await page.addScriptTag({content:'const $=id=>document.getElementById(id), nf=new Intl.NumberFormat("en-US");\n'+
    common+chunk('showLoading','setText')+read('session_ui.js')+'\n'+chunk('reconcileContent','bindSelectableRow')+chunk('panel','table')+chunk('fact','showTab')+
    chunk('forwardingHeader','renderRetryTime')+chunk('imageFileFormat','imagePathAction')+
    'const openImagePreview=bindImagePreview($("image-preview-dialog"));'});
  assert.deepEqual(errors,[]);
  const history=await page.evaluate(()=>{
    uiI18n.setLanguage('zh',{persist:false});
    const moved={original_bytes:551366,original_format:'PNG',bytes:82,comparison_source:'abcdef'+'0'.repeat(26),
      path_index:0,slot:0};
    const inline={original_bytes:16004,bytes:5210,format:'WEBP',lossless:true,comparison_source:'bbbbbb'+'1'.repeat(26)};
    const packet={id:'a'.repeat(32),image_history_count:1,image_paths:['/images/a.png'],image_history_images:[moved],
      image_upload_optimized:true,image_upload_images:[inline],image_history_readbacks:[
        {file:'a.png',call_id:'tool1',evidence:'view_image'},{file:'a.png',call_id:'tool2',evidence:'view_image_path'}]};
    const panel=requestForwardingPanel(packet), body=panel.querySelector('.forwarding-images');
    const [total,first,second]=body.rows;
    const legacy=requestForwardingPanel({...packet,image_history_images:undefined,image_history_count:3,image_history_bytes:500});
    const single=requestForwardingPanel({...packet,image_upload_images:[]});
    const failed=requestForwardingPanel({image_upload_optimized:true,image_upload_images:[inline],image_history_unavailable:true});
    return {pathHint:first.lastChild.hasAttribute('data-hint'),inlineHint:second.lastChild.dataset.hint,
      total:[...total.querySelectorAll('.forwarding-value')].map(c=>c.textContent),
      view:first.querySelector('button')?.getAttribute('aria-label'),singleTotal:single.querySelector('.forwarding-images tr').innerText,
      legacyView:legacy.querySelector('.image-view-button')?.getAttribute('aria-label'),
      first:first.innerText,second:second.innerText,firstActions:first.querySelectorAll('button').length,
      secondActions:second.querySelectorAll('button').length,onlyPath:single.querySelector('.forwarding-images').innerText,
      noReads:!/(tool1|tool2|回读|同图返回|历史图片)/.test(panel.outerHTML),
      legacy:Array.from(legacy.querySelectorAll('.image-comparison-row'),row=>row.innerText),
      legacyTotal:legacy.querySelector('.forwarding-images tr .forwarding-value').textContent,
      failed:failed.querySelector('.forwarding-images tr th').dataset.hint};
  });
  assert.deepEqual(history.total,['567.4 KB','5.2 KB']);
  assert.match(history.first,/#ABCDEF.*PNG.*551\.4 KB.*↓ 100%.*路径引用.*0 KB/s);
  assert.equal(history.pathHint,false);
  assert.match(history.inlineHint,/WebP/);
  assert.equal(history.view,'#ABCDEF · 查看图片');
  assert.match(history.singleTotal,/551\.4 KB.*↓ 100%.*0 KB/s);
  assert.match(history.second,/#BBBBBB.*WebP.*无损/s);
  assert.deepEqual([history.firstActions,history.secondActions,history.noReads],[1,1,true]);
  assert.match(history.onlyPath,/图片转换.*路径引用/s);
  assert.equal(history.legacy.length,4);
  for(let i=0;i<3;i++)assert.match(history.legacy[i],/^—.*路径引用.*0 KB/s);
  assert.match(history.legacy[3],/#BBBBBB.*WebP/s);
  assert.equal(history.legacyView,'— · 查看图片');
  assert.equal(history.legacyTotal,'—');
  assert.equal(history.failed,'保存失败，保留图片');
  const stills=await page.evaluate(()=>['first','poster'].map(animation_frame=>{
    const image={original_format:'PNG',format:'WEBP',original_bytes:9000,bytes:1700,lossless:false,animation_frame};
    const row=forwardingRow('1',9000,1700,{image});
    return [...row.querySelectorAll('.forwarding-method')].map(node=>node.textContent);
  }));
  assert.deepEqual(stills,[['APNG','WebP 首帧'],['APNG','WebP 封面']]);
  await page.evaluate(()=>{
    const image={original_format:'PNG',format:'WEBP',original_width:1076,original_height:1012,
      width:622,height:585,original_bytes:551366,bytes:7254,lossless:false,palette_colors:16,comparison_id:'sample'};
    const original={...image,comparison_source:'a3f82c'+'1'.repeat(26)};
    const items=[original,{...image,width:1076,height:1012,original_bytes:603,bytes:305,lossless:true,palette_colors:null,comparison_id:'unchanged',field:'/input/28/content/2/image_url'},
      {...image,original_bytes:1000123,bytes:100234,quality:66,palette_colors:null},{...image,comparison_id:null}];
    window.hasTableDividers=table=>Array.from(table.querySelectorAll('th,td')).some(cell=>{
      const css=getComputedStyle(cell);
      return css.borderWidth!=='0px'||css.boxShadow.includes('inset');
    });
    window.summaryRule=table=>{
      const label=table.querySelector('.forwarding-total th'),rule=getComputedStyle(label,'::after');
      if(rule.content==='none')return null;
      return {pattern:rule.backgroundImage,height:rule.height,bottom:rule.bottom,
        start:rule.insetInlineStart,indent:getComputedStyle(label).paddingInlineStart,
        end:table.getBoundingClientRect().width-parseFloat(rule.left)-parseFloat(rule.width)};
    };
    window.render=(width,lang,dark=false,mixed=false)=>{
      uiI18n.setLanguage(lang,{persist:false});
      document.documentElement.toggleAttribute('data-system-dark',dark);
      const filesInPacket=mixed?[original,{...original,bytes:551366,lossless:true,comparison_id:'another-result'},
        {...image,bytes:1551365,lossless:undefined,comparison_id:null,comparison_source:'7b21d5'+'0'.repeat(26)},
        {...image,bytes:30551366,lossless:true,field:'/input/629/output/0/image_url',comparison_id:'f'.repeat(32)}]:items;
      const next=requestForwardingPanel({id:'a'.repeat(32),image_upload_optimized:true,image_upload_images:filesInPacket,
        decoded_bytes:6124488,inline_image_bytes:3376700,transport_content_encoding:'zstd',
        transport_zstd_level:16,transport_input_bytes:2962350,transport_wire_bytes:965083});
      const facts=el('dl','request-overview-facts');
      fact(facts,t('模型'),'example');
      next.append(facts);
      next.style.width=width+'px';
      reconcileContent($('headers-content'),next);
      const section=$('headers-content').firstElementChild;
      const table=section.querySelector('table'),bounds=section.getBoundingClientRect();
      const referenceRow=section.querySelector('.fact-row').getBoundingClientRect();
      const tableBox=table.getBoundingClientRect();
      const files=Array.from(table.querySelectorAll('.image-comparison-row'));
      const outside=Array.from(table.querySelectorAll('td,th,.forwarding-measure,.image-comparison-key,.image-comparison-label,.forwarding-percent')).filter(node=>{
        const box=node.getBoundingClientRect();
        return box.left<bounds.left-1||box.right>bounds.right+1||node.scrollWidth>node.clientWidth+1;
      }).map(node=>node.tagName+':'+node.innerText.slice(0,16)+':'+(node.scrollWidth-node.clientWidth));
      const changes=files.map(row=>row.querySelector('.forwarding-percent'));
      const backgrounds=Array.from(table.rows,row=>[1,3].map(index=>getComputedStyle(row.cells[index]).backgroundColor));
      const labelStyle=node=>{
        const css=getComputedStyle(node),range=document.createRange();
        range.selectNodeContents(node);
        return {indent:range.getBoundingClientRect().left-bounds.left,color:css.color,
          font:css.fontFamily,size:css.fontSize,weight:css.fontWeight};
      };
      return {outside,scheme:getComputedStyle(table).colorScheme,
        reference:labelStyle(section.querySelector('dt')),
        mainLabels:Array.from(table.querySelectorAll('.forwarding-total th,.forwarding-aggregate th'),labelStyle),
        childLabels:files.map(row=>labelStyle(row.cells[0])),
        names:files.map(row=>row.cells[0].textContent),
        labelHasHint:files.some(row=>row.querySelector('.image-comparison-label').closest('[data-hint],[data-hint-overflow],[title]')),
        backgrounds,hasDividers:window.hasTableDividers(table),rule:window.summaryRule(table),
        changeWidth:table.tHead.rows[0].cells[2].offsetWidth,
        sizes:Array.from(table.querySelectorAll('.forwarding-value'),el=>el.textContent),
        totalWeights:Array.from(table.querySelectorAll('.forwarding-total :is(.forwarding-value,.forwarding-percent)'),el=>getComputedStyle(el).fontWeight),
        detailWeights:changes.map(el=>getComputedStyle(el).fontWeight),
        deltas:changes.map(n=>n.textContent),colors:changes.map(n=>getComputedStyle(n).color),
        firstHint:changes[0].dataset.hint,labels:Array.from(table.tHead.rows[0].cells,c=>c.getAttribute('aria-label')),
        columns:files.map(row=>Array.from(row.cells,c=>Math.round(c.getBoundingClientRect().right))),
        referenceHeight:referenceRow.height,heights:Array.from(table.querySelectorAll('tbody tr:not(.image-comparison-row)'),row=>row.offsetHeight),
        imageHeights:files.map(row=>row.offsetHeight),
        titleGap:tableBox.top-section.querySelector('h2').getBoundingClientRect().bottom,
        factsGap:referenceRow.top-tableBox.bottom,
        formats:Array.from(files[0].querySelectorAll('.forwarding-method'),el=>el.firstChild.textContent.trim()),
        modes:files.map(row=>row.cells[3].querySelector('.forwarding-image-mode')?.textContent||null),
        modeColors:Array.from(table.querySelectorAll('.forwarding-image-mode'),el=>getComputedStyle(el).color),
        compressionLabel:section.querySelector('.forwarding-transport th').textContent,
        encoding:section.querySelector('.forwarding-transport .forwarding-method').textContent,
        headings:Array.from(table.tHead.rows[0].cells,cell=>cell.innerText.trim()),
        headerHeight:table.tHead.getBoundingClientRect().height};
    };
  });
  for(const dark of [true,false])for(const lang of ['en','zh'])for(const width of [258,290,320,330,365,390,425,448,560]){
    const layout=await page.evaluate(args=>window.render(...args),[width,lang,dark,true]);
    assert.equal(layout.scheme==='dark',dark);
    assert.deepEqual(layout.outside,[],lang+' '+width+' '+JSON.stringify(layout.outside));
    assert.equal(layout.mainLabels.length,3);
    assert.deepEqual(layout.mainLabels[0],{...layout.reference,weight:'600'},'Emphasize the summary without changing its alignment');
    for(const label of layout.mainLabels.slice(1))assert.deepEqual(label,layout.reference,'Align the first column with the overview fields');
    for(const label of layout.childLabels){
      assert.equal(label.indent,layout.reference.indent*2,'Indent image rows one extra level');
      assert.equal(label.size,width<400?'10px':'11px','Keep image details smaller than the aggregate row');
    }
    assert.equal(layout.columns.length,4);
    for(const columns of layout.columns)assert.deepEqual(columns,layout.columns[0],'Aligned comparison columns');
    assert.equal(layout.titleGap,6);
    assert.equal(layout.factsGap,0);
    assert.equal(layout.referenceHeight,26);
    assert(layout.heights.every(h=>h===layout.referenceHeight),'Match overview row heights: '+lang+' '+width+' '+layout.heights);
    assert(layout.imageHeights.every(h=>h===20),'Compact image rows: '+lang+' '+width+' '+layout.imageHeights);
    assert.deepEqual(layout.formats,['PNG','WebP']);
    assert.deepEqual(layout.modes,lang==='en'?['Lossy','Lossless',null,'Lossless']:['有损','无损',null,'无损']);
    assert.equal(layout.modeColors.length,3,'Only label output formats with a known compression mode');
    assert.notEqual(layout.modeColors[0],layout.modeColors[1]);
    assert.equal(layout.modeColors[1],layout.modeColors[2]);
    assert.equal(layout.compressionLabel,lang==='en'?'Body compression':'整包压缩');
    assert.equal(layout.encoding,lang==='en'?'zstd · Level 16':'zstd · 16 级');
    const englishHeadings=width<425?['','Before','','After']:['','Original request','','Forwarded request'];
    assert.deepEqual(layout.headings,lang==='en'?englishHeadings:['','原始请求','','转发请求']);
    assert.deepEqual(layout.labels,lang==='en'?['Field',null,'Percentage change',null]:['字段',null,'变化百分比',null]);
    assert.equal(layout.headerHeight,layout.referenceHeight);
    assert(layout.changeWidth<=62,'Keep the percentage column compact');
    assert.equal(layout.hasDividers,false,'Keep individual cells free of borders and inset lines');
    assert.match(layout.rule.pattern,/repeating-linear-gradient/);
    assert.equal(layout.rule.height,'1px');
    assert.equal(layout.rule.bottom,'0px');
    assert.equal(layout.rule.start,layout.rule.indent,'Align the dashed rule with the request label');
    assert(Math.abs(layout.rule.end-4)<1,'Span all four columns with a small end inset');
    assert.notEqual(layout.backgrounds[0][0],layout.backgrounds[0][1]);
    for(const pair of layout.backgrounds){
      assert.deepEqual(pair,layout.backgrounds[0],'Tint the full before and after columns');
      assert(!pair.includes('rgba(0, 0, 0, 0)'));
    }
    assert(layout.sizes.every(size=>size.endsWith(' KB')));
    assert.deepEqual(layout.sizes.slice(0,2),['6,124.5 KB','965.1 KB']);
    assert.deepEqual(layout.deltas,['↓ 98.7%','0%','↑ 181.4%','↑ 5441.0%']);
    assert.deepEqual(layout.totalWeights,['600','600','600']);
    assert(layout.detailWeights.every(weight=>weight==='400'));
    assert.equal(new Set(layout.colors).size,3,'Distinguish decreases, unchanged sizes and increases');
    assert.equal(layout.firstHint,'-544.112 KB');
    const compare=page.locator('.image-compare-button');
    const hint=lang==='en'?'Compare':'对比视图';
    assert.equal(await compare.locator('svg').count(),0);
    assert.deepEqual(await compare.allTextContents(),layout.names);
    assert.deepEqual(layout.names,['#A3F82C','#A3F82C','#7B21D5','@629.0']);
    assert.equal(layout.labelHasHint,false,'Image IDs and positions should have no hover hint');
    assert.equal(await compare.first().getAttribute('aria-label'),'#A3F82C · '+hint);
    const aligned=await compare.evaluateAll(buttons=>buttons.every(button=>{
      const row=button.closest('tr'),label=button.querySelector('.image-comparison-label');
      if(!row.cells[0].contains(button)||!label)return false;
      const hit=button.getBoundingClientRect();
      const name=label.getBoundingClientRect(),delta=row.querySelector('.forwarding-percent').getBoundingClientRect();
      const column=row.cells[2].getBoundingClientRect();
      return hit.width>=24&&hit.height===row.offsetHeight&&hit.left<=name.left&&hit.right>=name.right&&
        hit.right<=row.cells[0].getBoundingClientRect().right&&Math.abs(hit.top+hit.height/2-name.top-name.height/2)<=1&&
        Math.abs(delta.left+delta.width/2-column.left-column.width/2)<=1;
    }));
    assert(aligned,'The ID opens Compare and the percentage stays centered: '+lang+' '+width);
  }
  // Switch the live panel from converted images to a plain request, then back.
  for(const lang of ['en','zh'])for(const width of [258,390,448,560]){
    const plain=await page.evaluate(({lang,width})=>{
      uiI18n.setLanguage(lang,{persist:false});
      const next=requestForwardingPanel({decoded_bytes:1119700,transport_input_bytes:1119700,
        transport_wire_bytes:503100,transport_content_encoding:'zstd',transport_zstd_level:16});
      next.style.width=width+'px';
      reconcileContent($('headers-content'),next);
      const table=$('headers-content').querySelector('table');
      const output=table.querySelector('.forwarding-total td:last-child');
      const method=output.querySelector('.forwarding-method').getBoundingClientRect();
      const value=output.querySelector('.forwarding-value').getBoundingClientRect();
      return {rows:table.querySelectorAll('tbody tr').length,height:output.offsetHeight,headerHeight:table.tHead.offsetHeight,
        hasDividers:window.hasTableDividers(table),rule:window.summaryRule(table),
        labelWeight:getComputedStyle(table.querySelector('.forwarding-total th')).fontWeight,
        labels:Array.from(output.querySelector('.forwarding-measure').children,node=>node.textContent),
        fits:output.scrollWidth<=output.clientWidth+1&&(method.right<value.left||method.bottom<=value.top)};
    },{lang,width});
    assert.equal(plain.rows,1);
    assert.equal(plain.hasDividers,false,'A single request row needs no divider');
    assert.equal(plain.rule,null,'Omit the dashed rule when there are no details');
    assert.equal(plain.labelWeight,'400','Keep a standalone request label consistent with the overview');
    assert(plain.headerHeight>=26,'Keep the request headers visible even without image details');
    assert.deepEqual(plain.labels,[lang==='en'?'zstd · Level 16':'zstd · 16 级','503.1 KB']);
    assert(plain.fits,'Keep the compression label separate from the final size');
    assert.equal(plain.height,26);
  }
  await page.evaluate(()=>window.render(560,'zh',false,true));
  assert.equal(await page.locator('.forwarding-total .forwarding-method').count(),0);
  await page.evaluate(()=>window.render(560,'zh'));
  const legacyLabel=page.locator('.image-comparison-label').nth(1);
  assert.equal(await legacyLabel.textContent(),'@28.2');
  assert.equal(await legacyLabel.getAttribute('data-hint'),null,'A reused row must not show an image position hint');
  assert.equal(await page.locator('.image-comparison-row .forwarding-percent').nth(1).textContent(),'↓ 49.4%');
  assert.deepEqual(await page.locator('.image-comparison-row').nth(1).locator('.forwarding-value').allTextContents(),['603 B','305 B']);
  assert.deepEqual(await page.locator('.image-comparison-row').nth(2).locator('.forwarding-value').allTextContents(),['1,000.1 KB','100.2 KB']);
  const hovered=page.locator('.image-comparison-row').first();
  await hovered.hover();
  const hoverColors=await hovered.evaluate(row=>Array.from(row.cells,cell=>getComputedStyle(cell).backgroundColor));
  assert.notEqual(hoverColors[1],hoverColors[3],'Hover preserves the column colors');
  assert.equal(await page.locator('.forwarding-parts,.forwarding-info,.forwarding-formula').count(),0);
  const buttons=page.locator('.image-compare-button'),modal=page.locator('dialog'),images=modal.locator('img:visible');
  const nav=modal.locator('#image-compare-nav'),previous=nav.locator('#image-compare-prev'),next=nav.locator('#image-compare-next');
  const position=modal.locator('#image-compare-position'),title=modal.locator('#image-preview-title');
  const assertSideArrows=async()=>{
    const layout=await nav.evaluate(node=>{
      const dialog=node.closest('dialog'),bounds=dialog.getBoundingClientRect();
      const area=dialog.querySelector('#image-preview-note:not([hidden])')||dialog.querySelector('#image-preview-stage');
      const {top,height}=area.getBoundingClientRect();
      return Array.from(node.querySelectorAll('button'),(button,i)=>{
        const box=button.getBoundingClientRect();
        return {inset:i?bounds.right-box.right:box.left-bounds.left,offset:box.top+box.height/2-top-height/2,
          size:Math.min(box.width,box.height),background:getComputedStyle(button).backgroundColor};
      });
    });
    assert(layout.length===2&&layout.every(b=>b.inset>=0&&b.inset<12&&Math.abs(b.offset)<1&&b.size>=24&&
      b.background==='rgba(0, 0, 0, 0)'),'Transparent arrows flank the preview: '+JSON.stringify(layout));
  };
  const navOpacity=()=>nav.evaluate(node=>getComputedStyle(node).opacity);
  const close=async()=>{await page.keyboard.press('Escape');await modal.waitFor({state:'hidden'});};
  const captions=modal.locator('figcaption');
  const values=()=>captions.evaluateAll(nodes=>nodes.map(node=>Array.from(node.querySelectorAll('dd'),dd=>dd.textContent)));
  const changes=()=>modal.locator('dd[data-change]').evaluateAll(nodes=>Object.fromEntries(
    nodes.map(node=>[node.parentNode.dataset.field,node.dataset.change])));
  const counted=()=>page.waitForFunction(()=>{
    const counts=document.querySelectorAll('figcaption [data-field="colors"] dd');
    return counts.length===2&&Array.from(counts).every(dd=>dd.textContent!=='—');
  });
  await buttons.first().press('Enter');
  assert(await position.isVisible());
  assert.equal(await position.textContent(),'1 / 4');
  assert(await previous.isDisabled()&&await next.isEnabled());
  assert.equal(await next.getAttribute('aria-label'),'下一张');
  await page.keyboard.press('ArrowLeft');
  assert.equal(await position.textContent(),'1 / 4');
  const spinners=modal.locator('.image-preview-stage progress:indeterminate');
  assert.equal(await spinners.count(),2);
  releaseImages();
  await images.nth(1).waitFor();
  await images.first().waitFor();
  await counted();
  assert.equal(await spinners.count(),0);
  assert.equal(await modal.locator('#image-preview-title').textContent(),'#A3F82C · 对比视图');
  assert.equal(await modal.locator('#image-preview-params').count(),0);
  assert.deepEqual(await captions.locator('strong').allTextContents(),['处理前','处理后']);
  assert.deepEqual(await captions.first().locator('dt').allTextContents(),['格式','大小','分辨率','色数']);
  assert.deepEqual(await values(),[['PNG','551.4 KB','1076 × 1012','3'],['WebP','7.3 KB','622 × 585','2']]);
  assert.equal(await captions.first().locator('dd[data-change]').count(),0);
  assert.deepEqual(await changes(),{format:'changed',size:'smaller',resolution:'changed',colors:'changed'});
  assert.deepEqual(requests.sort(),['index=0&side=after','index=0&side=before']);
  const [a,b]=await Promise.all([images.first().boundingBox(),images.last().boundingBox()]);
  assert(a.width>400&&a.x+a.width<b.x&&a.y===b.y&&a.width===b.width&&a.height===b.height);
  const stage=modal.locator('.image-preview-stage').last();
  await assertSideArrows();
  await page.mouse.move(0,0);
  assert.equal(await navOpacity(),'0');
  await stage.hover();
  assert.equal(await navOpacity(),'1');
  await next.hover();
  assert.equal(await navOpacity(),'1');
  await assertSideArrows();
  await title.hover();
  assert.equal(await navOpacity(),'0');
  await stage.press('+');
  await stage.press('ArrowRight');
  const transforms=()=>images.evaluateAll(nodes=>nodes.map(img=>img.style.transform));
  const zoom=await transforms();
  assert.equal(zoom[0],zoom[1]);assert.match(zoom[0],/-48px.*scale\(1.25\)/);
  assert.equal(await position.textContent(),'1 / 4','Arrow keys pan at zoom');
  await stage.press('0');assert.match((await transforms())[0],/scale\(1\)/);
  await stage.press('ArrowRight');
  await images.nth(1).waitFor();
  await counted();
  assert.equal(await position.textContent(),'2 / 4');
  assert.equal(await title.textContent(),'@28.2 · 对比视图');
  assert.deepEqual(await values(),[['PNG','603 B','1076 × 1012','3'],['WebP','305 B','1076 × 1012','3']]);
  await next.focus();
  assert.equal(await navOpacity(),'1','Keyboard focus reveals navigation');
  await stage.evaluate(node=>{
    const {left,top,width,height}=node.getBoundingClientRect();
    node.dispatchEvent(new WheelEvent('wheel',{deltaY:-140,clientX:left+width/2,clientY:top+height/2}));
  });
  const zoomed=await transforms();
  await page.keyboard.press('ArrowRight');
  assert.equal(await position.textContent(),'2 / 4','Wheel zoom preserves keyboard panning with toolbar focus');
  const panned=await transforms();
  assert.equal(panned.length,2);
  assert.equal(panned[0],panned[1]);
  assert.notEqual(panned[0],zoomed[0]);
  await previous.click();
  await images.nth(1).waitFor();
  assert.equal(await position.textContent(),'1 / 4');
  assert.equal(await title.textContent(),'#A3F82C · 对比视图');
  assert((await transforms()).every(value=>value.includes('scale(1)')));
  await page.keyboard.press('ArrowRight');
  assert.equal(await position.textContent(),'2 / 4','Keyboard navigation survives reaching the first image');
  await close();
  assert(await buttons.first().evaluate(button=>document.activeElement===button));
  await buttons.nth(1).click();
  await counted();
  assert.deepEqual(await changes(),{format:'changed',size:'smaller'});
  assert.deepEqual(await values(),[['PNG','603 B','1076 × 1012','3'],['WebP','305 B','1076 × 1012','3']]);
  await close();
  await buttons.nth(2).click();
  await modal.locator('#image-preview-note').waitFor();
  assert.equal(await position.textContent(),'3 / 4');
  assert.equal(await modal.locator('#image-preview-note').textContent(),'对比图片已过期或暂时无法加载。');
  await assertSideArrows();
  assert((await modal.boundingBox()).height<200);
  assert.equal(await modal.locator('[data-field="quality"] dd[data-change]').textContent(),'66');
  await next.click();
  assert.equal(await position.textContent(),'4 / 4');
  assert(await next.isDisabled());
  await page.keyboard.press('ArrowRight');
  assert.equal(await position.textContent(),'4 / 4');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await images.nth(1).waitFor();
  assert.equal(await position.textContent(),'2 / 4');
  assert(await modal.locator('#image-preview-note').isHidden());
  await close();
  await buttons.nth(3).click();
  assert.equal(await modal.locator('#image-preview-note').textContent(),'此记录未保留对比图片。');
  assert((await modal.boundingBox()).height<200);
  assert.deepEqual(await captions.locator('[data-field="colors"] dd').allTextContents(),['—','—']);
  await close();
  const preview=(overrides={},lang='zh')=>page.evaluate(([overrides,lang])=>{
    uiI18n.setLanguage(lang,{persist:false});
    const image={original_format:'PNG',format:'WEBP',original_width:1076,original_height:1012,width:1076,height:1012,
      original_bytes:551366,bytes:22200,palette_colors:64,lossless:false,webp_level:0,comparison_id:'sample',...overrides};
    openImagePreview('a'.repeat(32),null,{image,index:0,name:'1'});
  },[overrides,lang]);
  await page.evaluate(()=>{
    const measure=countPreviewColors;
    window.scans=0;
    countPreviewColors=(...args)=>{window.scans++;return measure(...args);};
  });
  await preview();
  await images.nth(1).waitFor();
  assert(await nav.isHidden());
  assert(await position.isHidden());
  assert.equal(await page.evaluate(()=>window.scans),0,'Reopening the same pair uses cached counts');
  assert.deepEqual(await values(),[['PNG','551.4 KB','1076 × 1012','3'],['webP · 0级','22.2 KB','1076 × 1012','2']]);
  assert.deepEqual(await changes(),{format:'changed',size:'smaller',colors:'changed'});
  assert.equal(await modal.locator('[data-field="level"]').count(),0);
  assert.equal(await captions.last().locator('[data-field="size"] dd').getAttribute('data-hint'),'22.2 KB');
  await close();
  await preview({animation_frame:'poster'});
  assert.deepEqual((await values()).map(fields=>fields[0]),['APNG','webP · 0级 · 封面']);
  await close();
  await preview({original_bytes:1250,bytes:720});
  assert.deepEqual((await values()).map(fields=>fields[1]),['1,250 B','720 B']);
  await close();
  await preview({original_format:'WebP',original_bytes:22201,bytes:22202,palette_colors:null,bilevel:true,webp_level:null});
  assert.deepEqual(await changes(),{size:'larger',colors:'changed'});
  assert.match(await captions.last().locator('[data-field="size"] dd').evaluate(dd=>getComputedStyle(dd,'::after').content),/↑/);
  assert.deepEqual(await values(),[['WebP','22,201 B','1076 × 1012','3'],['WebP','22,202 B','1076 × 1012','2']]);
  await close();
  await preview({original_format:null,original_bytes:22200,palette_colors:null,webp_level:null,original_width:null,width:null});
  assert.deepEqual(await changes(),{resolution:'changed',colors:'changed'});
  assert.deepEqual(await captions.locator('[data-field="resolution"] dd').allTextContents(),['1076 × 1012','622 × 585']);
  await close();
  for(const lang of ['en','zh'])for(const width of [1120,880,640,400]){
    await page.setViewportSize({width,height:730});
    await page.evaluate(dark=>document.documentElement.toggleAttribute('data-system-dark',dark),width===880||width===400);
    await preview({},lang);
    await images.nth(1).waitFor();
    assert(await captions.last().evaluate(caption=>{
      const value=field=>caption.querySelector('[data-field="'+field+'"] dd');
      const same=getComputedStyle(value('resolution')),changed=getComputedStyle(value('format'));
      return changed.backgroundColor!==same.backgroundColor&&Number(changed.fontWeight)>Number(same.fontWeight)&&
        getComputedStyle(value('size'),'::after').content.includes('↓');
    }),'Changed fields are visually distinct from unchanged resolution');
    assert(await captions.evaluateAll(captions=>{
      const columns=captions.map(caption=>[...caption.querySelectorAll('dd')].map(dd=>{
        const rect=dd.getBoundingClientRect(),box=caption.getBoundingClientRect();
        return {left:rect.left-box.left,top:rect.top-box.top,fits:rect.right<=box.right&&rect.bottom<=box.bottom};
      }));
      return columns[0].every(({left,top,fits},i)=>fits&&columns[1][i].fits&&
        Math.abs(columns[1][i].left-left)<1&&Math.abs(columns[1][i].top-top)<1);
    }),'Comparison fields stay aligned at '+width+' in '+lang);
    const [before,after]=await Promise.all([images.first().boundingBox(),images.last().boundingBox()]);
    assert.equal(before.y,after.y);
    await close();
  }
  await page.setViewportSize({width:1120,height:730});
  // Older packet IDs no longer resolve after a relay restart. The comparison
  // may use a different request only when its source is independently verified.
  await page.evaluate(()=>{
    uiI18n.setLanguage('zh',{persist:false});
    window.compareHistorical=(mode)=>{
      const image={field:'/input/12/content/2/image_url',original_format:'PNG',format:'WEBP',
        original_bytes:551366,bytes:22154,comparison_id:'old',palette_colors:64};
      const packet={id:'a'.repeat(32),thread_id:'test'};
      const full={...packet,input_items:[{index:12,fingerprint:'1'.repeat(64)}]};
      const stable=mode==='stable'||mode==='different-source';
      if(stable)image.comparison_source='source';
      const candidate={...image,field:'/input/1/content/2/image_url',bytes:22160,webp_level:4,comparison_id:'new'};
      if(mode==='different-source')candidate.comparison_source='mismatch';
      if(mode==='wrong-slot')candidate.field='/input/1/content/1/image_url';
      const same={id:'b'.repeat(32),thread_id:'test',image_upload_images:mode==='cleared'?[null,null,candidate]:[candidate]};
      const other={...same,id:'c'.repeat(32),image_upload_images:[{...candidate,comparison_id:'different',comparison_source:'wrong'}]};
      window.lookups=[];
      window.api=async (path,data,signal)=>{
        window.lookups.push(path);
        if(mode==='wait')return new Promise(resolve=>{window.pendingLookup={resolve,signal};});
        if(path.startsWith('/api/packets?'))return [{...same,thread_id:'other'},other,same];
        if(path==='/api/packets/'+packet.id)return full;
        const selected=path.endsWith(same.id)?same:other;
        const match=selected===same&&mode!=='wrong-item';
        return {...selected,input_items:[{index:1,fingerprint:(match?'1':'2').repeat(64)}]};
      };
      openImagePreview(packet.id,null,{packet:mode==='legacy'?full:packet,image,index:mode==='exact'?0:2,name:'图1'});
    };
  });
  const compare=mode=>page.evaluate(mode=>window.compareHistorical(mode),mode);
  const reference=modal.locator('#image-preview-reference');
  await compare('exact');
  await images.nth(1).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.lookups),[]);
  assert(await reference.isHidden());
  await close();
  for(const mode of ['legacy','stable','lazy']){
    await compare(mode);
    await images.nth(1).waitFor();
    assert(await reference.isVisible());
    assert.deepEqual(await captions.locator('strong').allTextContents(),['处理前','同图参考']);
    assert.equal(await captions.last().locator('[data-field="size"] dd').getAttribute('data-hint'),'22.16 KB');
    assert.equal(await captions.last().locator('[data-field="format"] dd').innerText(),'webP · 4级');
    await counted();
    assert.deepEqual(await captions.locator('[data-field="colors"] dd').allTextContents(),['3','2']);
    assert((await images.first().getAttribute('src')).includes('/'+'b'.repeat(32)+'/image-preview?'));
    assert.equal(await page.evaluate(()=>window.lookups.length),{legacy:3,stable:1,lazy:4}[mode]);
    await close();
  }
  for(const mode of ['wrong-item','wrong-slot','different-source','cleared']){
    await compare(mode);
    await modal.locator('#image-preview-note').waitFor();
    assert(await reference.isHidden());
    assert.equal(await images.count(),0);
    assert.equal(await captions.last().locator('[data-field="size"] dd').getAttribute('data-hint'),'22.154 KB');
    await close();
  }
  await compare('wait');
  await page.waitForFunction(()=>window.pendingLookup);
  await close();
  await page.waitForFunction(()=>window.pendingLookup.signal.aborted);
  await page.evaluate(()=>window.pendingLookup.resolve([]));
  // Ignore non-renderable entries without renumbering the indices sent to the relay.
  await page.setViewportSize({width:420,height:610});
  await page.evaluate(()=>{
    uiI18n.setLanguage('en',{persist:false});
    const image={original_bytes:603,bytes:305,comparison_id:'unchanged'};
    const files=[null,image,{},{...image,comparison_id:null,comparison_source:'b'.repeat(32)}];
    window.api=async (path,data,signal)=>new Promise(resolve=>{window.slowLookup={resolve,signal};});
    const panel=requestForwardingPanel({id:'a'.repeat(32),thread_id:'test',image_upload_optimized:true,image_upload_images:files,
      image_history_count:2,image_paths:['/pictures/test.png','/pictures/图 & 2.png'],image_history_images:[0,3].map((slot,i)=>({
        slot,original_format:'PNG',original_bytes:1024851,bytes:95,path_index:i,comparison_source:'4'.repeat(32)}))});
    reconcileContent($('headers-content'),panel);
    const methods=Array.from($('headers-content').querySelectorAll('.image-comparison-row'),r=>r.querySelector('.image-compare-button')?'WebP':r.lastChild.querySelector('.forwarding-method').textContent);
    if(methods.join()!=='Path reference,WebP,Path reference,WebP')throw Error('Incorrect image order: '+methods);
  });
  const views=page.locator('.image-view-button');
  assert.equal(await views.count(),2);
  assert.match(await views.first().getAttribute('aria-label'),/ · View image$/);
  assert(await page.locator('.image-comparison-key button').evaluateAll(nodes=>{
    const first=nodes[0].getBoundingClientRect();
    return nodes.length===4&&nodes.every(n=>{
      const row=n.closest('tr').getBoundingClientRect(),hit=n.getBoundingClientRect();
      return !n.querySelector('svg')&&n.querySelector('.image-comparison-label')&&Math.abs(hit.left-first.left)<1&&
        Math.abs(hit.top+hit.height/2-row.top-row.height/2)<1;
    });
  }),'Short legacy IDs line up with current IDs');
  await views.nth(1).click();
  await images.first().waitFor();
  assert.equal(await images.count(),1);
  assert.equal(await title.textContent(),'图 & 2.png');
  await assertSideArrows();
  assert.equal(await position.textContent(),'2 / 2');
  assert.equal(new URLSearchParams(requests.at(-1)).get('path'),'/pictures/图 & 2.png');
  await previous.click();
  await images.first().waitFor();
  assert.equal(await title.textContent(),'test.png');
  assert.equal(new URLSearchParams(requests.at(-1)).get('path'),'/pictures/test.png');
  await close();
  await buttons.first().click();
  assert.equal(await previous.getAttribute('aria-label'),'Previous image');
  assert.equal(await position.textContent(),'1 / 2');
  await assertSideArrows();
  assert(await position.evaluate(node=>{
    const box=node.getBoundingClientRect(),heading=node.parentElement;
    const title=heading.querySelector('h2').getBoundingClientRect(),close=heading.querySelector('form button').getBoundingClientRect();
    return title.right<box.left&&box.right<close.left&&heading.scrollWidth<=heading.clientWidth;
  }),'The title, image counter and close button fit on one line');
  await next.click();
  await page.waitForFunction(()=>window.slowLookup);
  assert.equal(await position.textContent(),'2 / 2');
  await previous.click();
  await page.waitForFunction(()=>window.slowLookup.signal.aborted);
  await page.evaluate(()=>window.slowLookup.resolve([]));
  await images.nth(1).waitFor();
  assert.equal(await position.textContent(),'1 / 2');
  assert.deepEqual(await images.evaluateAll(nodes=>nodes.map(n=>new URL(n.src).search)),
    ['?index=1&side=before','?index=1&side=after']);
  assert(await modal.locator('#image-preview-note').isHidden());
  await close();
  // Captures without individual metadata still have one row and preview per saved path.
  const pathRows=page.locator('.forwarding-images .image-comparison-row');
  for(const lang of ['zh','en']) {
    await page.evaluate(lang=>{
      uiI18n.setLanguage(lang,{persist:false});
      const panel=requestForwardingPanel({id:'a'.repeat(32),image_upload_optimized:true,image_upload_images:[],
        image_history_count:3,image_history_original_bytes:540000,
        image_path_sources:['abcdef','f12345','bbbbbb'].map((source,i)=>({
          comparison_source:source+'0'.repeat(26),original_bytes:(i+1)*90000,original_format:'PNG'})),
        image_paths:['/images/1.png','/images/2.png','/images/3.png']});
      reconcileContent($('headers-content'),panel);
    },lang);
    assert.equal(await pathRows.count(),3);
    assert.equal(await views.count(),3);
    assert.deepEqual(await pathRows.locator('.image-comparison-label').allTextContents(),
      ['#ABCDEF','#F12345','#BBBBBB']);
    assert.deepEqual(await page.locator('.forwarding-images tr:first-child .forwarding-value').allTextContents(),
      ['540.0 KB','0 KB']);
    for(let i=0;i<3;i++) {
      const row=pathRows.nth(i);
      assert.deepEqual(await row.locator('.forwarding-value').allTextContents(),[(i+1)*90+'.0 KB','0 KB']);
      assert.equal(await row.locator('.forwarding-percent').textContent(),'↓ 100%');
      assert.equal(await views.nth(i).getAttribute('aria-label'),['#ABCDEF','#F12345','#BBBBBB'][i]+' · '+(lang==='zh'?'查看图片':'View image'));
      assert.equal(await row.locator('td:last-child').getAttribute('data-hint'),null);
      await views.nth(i).click();
      await images.first().waitFor();
      assert.equal(await position.textContent(),(i+1)+' / 3');
      assert.equal(new URLSearchParams(requests.at(-1)).get('path'),'/images/'+(i+1)+'.png');
      await close();
    }
  }
  // A resized read can have its own source ID and later become a path itself.
  await page.mouse.move(0,0);
  await page.evaluate(()=>{
    const source=key=>key.repeat(32);
    const moved=(slot,path_index,key,read_from_slot)=>({slot,path_index,read_from_slot,original_bytes:30000,
      original_format:'PNG',comparison_source:source(key)});
    const inline={original_format:'PNG',original_bytes:10000,format:'WEBP',bytes:3000,lossless:true,comparison_id:'pair'};
    window.familyPacket={id:'b'.repeat(32),image_upload_optimized:true,image_history_count:2,
      image_paths:['/images/a.png','/images/b.png'],image_history_images:[moved(0,0,'a'),moved(2,1,'b',0)],
      image_upload_images:[{...inline,comparison_source:source('d')},{...inline,comparison_source:source('c'),read_from_slot:2}]};
    window.paintFamily=(width,lang,overrides={})=>{
      uiI18n.setLanguage(lang,{persist:false});
      const panel=requestForwardingPanel({...familyPacket,...overrides});
      panel.style.width=width+'px';
      reconcileContent($('headers-content'),panel);
    };
    paintFamily(340,'zh');
  });
  const toggle=page.locator('.image-history-toggle');
  const arrowBounds=()=>toggle.evaluate(button=>{
    const path=button.querySelector('svg[aria-hidden=true] path'),icon=path.getBoundingClientRect();
    const {a,b}=path.getScreenCTM();
    const stroke=parseFloat(getComputedStyle(path).strokeWidth)*Math.hypot(a,b);
    const label=button.parentElement.querySelector('.image-comparison-label').getBoundingClientRect();
    return {x:icon.left+icon.width/2-label.left,y:icon.top+icon.height/2-label.top-label.height/2,
      width:icon.width+stroke,height:icon.height+stroke};
  });
  const visibleIDs=()=>page.locator('.image-comparison-row:visible .image-comparison-label').allTextContents();
  const columns=()=>page.locator('.forwarding-table thead th').evaluateAll(cells=>cells.map(c=>c.getBoundingClientRect().right));
  const collapsedColumns=await columns();
  assert.deepEqual(await visibleIDs(),['#DDDDDD','#CCCCCC']);
  assert.equal(await toggle.getAttribute('aria-expanded'),'false');
  const closedArrow=await arrowBounds();
  assert(closedArrow.height>closedArrow.width&&closedArrow.height<=6.1&&Math.abs(closedArrow.y+.5)<.1,
    'Keep the rounded stroke inside the image ID cap height');
  assert.deepEqual(await page.locator('.forwarding-images tr:first-child .forwarding-value').allTextContents(),
    ['80.0 KB','6.0 KB']);
  await toggle.press('Enter');
  assert.deepEqual(await visibleIDs(),['#DDDDDD','#CCCCCC','#BBBBBB','#AAAAAA']);
  assert.deepEqual(await columns(),collapsedColumns);
  const openArrow=await arrowBounds();
  assert(Math.abs(openArrow.x-closedArrow.x)<.1&&Math.abs(openArrow.y-closedArrow.y)<.1&&
    Math.abs(openArrow.width-closedArrow.height)<.1&&Math.abs(openArrow.height-closedArrow.width)<.1,
    'Rotating the history arrow keeps its center fixed relative to the image ID');
  for(const lang of ['zh','en'])for(const width of [258,289,290,325,365,390,400,425,436,475,560]) {
    await page.evaluate(([w,l])=>paintFamily(w,l),[width,lang]);
    assert.equal(await toggle.getAttribute('aria-expanded'),'true');
    assert(await pathRows.evaluateAll(rows=>{
      // A zero-height inline block measures the text baseline, even when line boxes are centered.
      const metrics=node=>{
        const style=getComputedStyle(node),marker=document.createElement('span');
        marker.style.cssText='display:inline-block;width:0;height:0;vertical-align:baseline;overflow:hidden';
        node.append(marker);
        const baseline=marker.getBoundingClientRect().top;
        marker.remove();
        return [style.fontFamily,style.fontSize,baseline].join('|');
      };
      return rows.every(row=>{
        const values=row.querySelectorAll('.image-comparison-label,.forwarding-value,.forwarding-percent');
        return values.length===4&&new Set(Array.from(values,metrics)).size===1;
      });
    }),'Image ID, sizes and percentage share font metrics and baseline: '+lang+' '+width+'px');
    assert(await pathRows.evaluateAll(rows=>{
      const summary=rows[0].parentElement.querySelector('.forwarding-aggregate th');
      const start=summary.getBoundingClientRect().left,indent=parseFloat(getComputedStyle(summary).paddingLeft);
      return rows.every(r=>{
        const label=r.querySelector('.image-comparison-label'),toggle=r.querySelector('.image-history-toggle');
        const hit=label.closest('button').getBoundingClientRect();
        const child=r.classList.contains('image-history-child');
        const offset=indent*2+(child?10:0);
        const branch=getComputedStyle(r.cells[0],'::after'),tail=getComputedStyle(r.cells[0],'::before');
        return !r.hidden&&r.offsetHeight===20&&hit.height===r.offsetHeight&&
          (branch.content!=='none')===child&&(!child||parseFloat(branch.left)>=indent*2)&&
          (tail.content!=='none')===(child&&!r.classList.contains('image-history-end'))&&
          (!toggle||(toggle.getBoundingClientRect().left>=start+indent&&toggle.getBoundingClientRect().right<=hit.left))&&
          Math.abs(label.getBoundingClientRect().left-start-offset)<1&&
          label.scrollWidth<=label.clientWidth+1&&hit.right<=r.cells[0].getBoundingClientRect().right;
      });
    }),'Family controls and IDs stay indented on one line: '+lang+' '+width+'px');
    assert(await page.locator('.image-history-child .image-identifier').first().evaluate(label=>{
      const original=label.textContent;
      label.textContent='#DDDDDD';
      const fits=label.scrollWidth<=label.clientWidth;
      label.textContent=original;
      return fits;
    }),'A wide hexadecimal ID fits in an indented row: '+lang+' '+width+'px');
  }
  const thumbnail=page.locator('img.image-thumbnail');
  await page.emulateMedia({reducedMotion:'no-preference'});
  // Leave space to the left, as in the desktop layout, so a viewport-based flip would fit.
  await page.setViewportSize({width:1120,height:730});
  await page.evaluate(()=>{
    $('headers-content').style.cssText='position:fixed;right:24px;top:110px;width:420px;height:210px;padding:10px';
    paintFamily(325,'zh');
  });
  const previewInDetail=(maxScale=1)=>thumbnail.evaluate((img,limit)=>{
    const box=img.getBoundingClientRect(),pane=document.querySelector('.detail-content').getBoundingClientRect();
    const table=document.querySelector('.forwarding-table').getBoundingClientRect();
    const blue=document.querySelector('.image-history-parent td:nth-child(2)').getBoundingClientRect();
    const labels=document.querySelectorAll('.image-comparison-label');
    return box.width>0&&box.width<=240*limit&&box.height>0&&box.height<=180*limit&&
      Math.abs(blue.left-box.left-4)<0.5&&Array.from(labels).every(label=>box.left>label.getBoundingClientRect().right)&&
      box.right<=Math.min(table.right,pane.right)&&box.top>=pane.top&&box.bottom<=pane.bottom;
  },maxScale);
  const wheelOver=(target,deltaY,count=1)=>target.evaluate((node,[delta,n])=>{
    const box=node.getBoundingClientRect();
    for(let i=0;i<n;i++){
      const event=new WheelEvent('wheel',{deltaY:delta,bubbles:true,cancelable:true,clientX:box.right-4,clientY:box.bottom-4});
      if(node.dispatchEvent(event))return false;
    }
    return true;
  },[deltaY,count]);
  const narrowColumns=await columns(),beforeHover=requests.length;
  await toggle.hover();
  assert.equal(await toggle.evaluate(node=>getComputedStyle(node).cursor),'default');
  await views.first().evaluate(node=>{
    node.dispatchEvent(new PointerEvent('pointerenter',{pointerType:'mouse'}));
    node.dispatchEvent(new PointerEvent('pointerleave',{pointerType:'mouse'}));
  });
  await buttons.last().hover();
  await thumbnail.waitFor();
  assert.equal(await buttons.last().evaluate(node=>getComputedStyle(node).cursor),'default');
  assert.equal(requests.length,beforeHover+1,'Hover loads one preview only');
  assert.equal(requests.at(-1),'index=1&side=before&thumbnail=1');
  assert(await thumbnail.evaluate(img=>{
    const style=getComputedStyle(img);
    const lengths=style.boxShadow.match(/-?[\d.]+px/g)||[];
    return style.borderWidth==='0px'&&style.padding==='0px'&&style.borderRadius==='4px'&&
      lengths.length===4&&parseFloat(lengths[2])>=20&&
      style.animationName==='hint-in'&&style.animationDuration==='0.1s';
  }),'The borderless preview fades in with one broad shadow and no tight rim');
  assert(await previewInDetail(),'The preview begins 4px before the blue column and clears the image IDs');
  const initialWidth=(await thumbnail.boundingBox()).width;
  assert(await wheelOver(buttons.last(),100),'The visible preview consumes wheel events over its ID');
  const smallerWidth=(await thumbnail.boundingBox()).width;
  assert(smallerWidth<initialWidth&&smallerWidth>initialWidth*.85,'One notch changes the size gradually');
  assert(await wheelOver(buttons.last(),-100,10));
  assert((await thumbnail.boundingBox()).width>initialWidth);
  assert(await previewInDetail(1.5),'Zoom stays inside the detail pane even at its upper limit');
  assert.deepEqual(await columns(),narrowColumns);
  await page.evaluate(()=>paintFamily(325,'zh'));
  assert(await thumbnail.isVisible(),'An unchanged refresh keeps the preview');
  const previewWidth=await thumbnail.evaluate(img=>img.offsetWidth);
  await page.evaluate(()=>paintFamily(258,'zh'));
  await page.waitForFunction(width=>document.querySelector('.image-thumbnail')?.offsetWidth<width,previewWidth);
  assert(await previewInDetail(),'Narrowing the table resizes the open preview');
  const smallBox=await thumbnail.boundingBox();
  await page.mouse.move(smallBox.x+smallBox.width-4,smallBox.y+smallBox.height-4);
  assert(await thumbnail.isVisible(),'The pointer can move to the thumbnail');
  assert(await wheelOver(thumbnail,120,10));
  const reducedBox=await thumbnail.boundingBox();
  assert(reducedBox.width>=smallBox.width*.64&&reducedBox.width<smallBox.width);
  assert(await thumbnail.evaluate(img=>img.matches(':hover')),'Shrinking near the edge keeps the preview open');
  await page.keyboard.press('Escape');
  await thumbnail.waitFor({state:'detached'});
  assert(!await wheelOver(buttons.last(),100),'Wheel scrolling is restored after dismissal');
  await page.mouse.move(0,0);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.evaluate(()=>paintFamily(325,'zh'));
  await buttons.last().hover();
  await thumbnail.waitFor();
  assert.equal(requests.length,beforeHover+1,'Reopening a thumbnail does not request the image again');
  assert.equal((await thumbnail.boundingBox()).width,initialWidth,'A cached thumbnail starts at its default size');
  assert(await previewInDetail(),'A reused preview still follows the current pane size');
  assert.equal(await thumbnail.evaluate(img=>getComputedStyle(img).animationName),'none','Reduced motion skips the fade');
  await page.emulateMedia({reducedMotion:'no-preference'});
  await views.first().hover();
  await thumbnail.waitFor();
  assert.equal(await views.first().evaluate(node=>getComputedStyle(node).cursor),'default');
  assert(await previewInDetail(),'Path previews also stay inside the pane at the lower edge');
  const pathQuery=new URL(await thumbnail.getAttribute('src'),'http://images.test/').searchParams;
  assert.equal(pathQuery.get('path'),'/images/b.png');
  assert.equal(pathQuery.get('thumbnail'),'1');
  await views.first().click();await images.first().waitFor();
  assert.equal(await thumbnail.count(),0);
  assert.equal(await toggle.getAttribute('aria-expanded'),'true');
  assert.equal(new URLSearchParams(requests.at(-1)).get('path'),'/images/b.png');
  assert(!new URLSearchParams(requests.at(-1)).has('thumbnail'),'The dialog loads the full original');
  await close();
  await buttons.last().click();await images.nth(1).waitFor();
  assert.equal(new URLSearchParams(requests.at(-1)).get('index'),'1');
  await close();
  await toggle.press('Space');
  assert.deepEqual(await visibleIDs(),['#DDDDDD','#CCCCCC']);
  assert.deepEqual(await columns(),narrowColumns);
  await toggle.click();
  await views.last().hover();await thumbnail.waitFor();
  await page.evaluate(()=>paintFamily(380,'en',{id:'c'.repeat(32)}));
  await thumbnail.waitFor({state:'detached'});
  await page.mouse.move(0,0);
  await page.evaluate(()=>paintFamily(325,'zh',{image_history_images:[],image_history_count:0,image_paths:[]}));
  const afterSwitch=requests.length;
  await buttons.last().hover();await thumbnail.waitFor();
  assert.equal(requests.length,afterSwitch+1,'Changing packets clears previously opened previews');
  assert.deepEqual(await columns(),narrowColumns,'Single images use the same columns as expanded groups');
  await page.evaluate(()=>paintFamily(380,'en',{id:'c'.repeat(32)}));
  assert.equal(await toggle.getAttribute('aria-expanded'),'false');
  assert.match(await toggle.getAttribute('aria-label'),/Image history/);
  await page.evaluate(()=>paintFamily(380,'zh',{image_upload_images:[],image_paths:['/first/same.png','/second/same.png'],
    image_history_images:familyPacket.image_history_images.map((p,slot)=>({...p,slot,read_from_slot:undefined}))}));
  assert.equal(await toggle.count(),0,'Different folders must not merge files with the same name');
  // A legacy read is only attributable if both its output field and saved file are known.
  await page.evaluate(()=>{
    const field='/input/6/output/0/image_url';
    paintFamily(380,'zh',{id:'d'.repeat(32),image_history_images:undefined,image_paths:['C:\\images\\a.png','C:\\images\\b.png'],
      image_upload_images:[{...familyPacket.image_upload_images[0],field}],
      image_history_readbacks:[{field,file:'a.png',evidence:'view_image_path'}]});
  });
  assert.deepEqual(await visibleIDs(),['—','#DDDDDD']);
  await toggle.click();
  const legacyChild=page.locator('.image-history-child');
  assert.equal(await legacyChild.locator('td:last-child').getAttribute('data-hint'),null);
  await legacyChild.locator('.image-view-button').click();
  await images.first().waitFor();
  assert.equal(new URLSearchParams(requests.at(-1)).get('path'),'C:\\images\\a.png');
  await close();
  await page.evaluate(()=>paintFamily(380,'zh',{id:'e'.repeat(32),image_upload_images:[],image_paths:['/images/one.png'],
    image_history_images:familyPacket.image_history_images.map((p,slot)=>({...p,slot,path_index:0,read_from_slot:undefined}))}));
  assert.deepEqual(await visibleIDs(),['#BBBBBB']);
  await toggle.click();
  assert.deepEqual(await visibleIDs(),['#BBBBBB','#AAAAAA']);
  await page.evaluate(()=>openImagePreview('a'.repeat(32),'legacy.png'));
  await images.first().waitFor();
  assert(await reference.isHidden());
  assert(await modal.locator('#image-preview-note').isHidden());
  assert.equal(await modal.locator('figure:visible').count(),1);
  assert(await nav.isHidden());
  assert.equal(requests.at(-1),'path=legacy.png');
  await modal.locator('form button').click();await modal.waitFor({state:'hidden'});
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({comparison:'passed'}));
}
run().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{await browser?.close();});
