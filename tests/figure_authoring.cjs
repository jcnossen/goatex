// Complete user-facing figure workflows with a real headless Chromium clipboard.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const url=process.env.GOATEX_URL||'http://localhost:8000';
const source=['\\documentclass{article}','\\begin{document}','Beginning. Tailword.','','See here.','','\\begin{figure}[h]\\centering Control box.\\caption{Control caption}\\label{fig:control}\\end{figure}','\\end{document}'].join('\n');
const caption='Ultraviolet shoreline flux';
const label='fig:panel-b';
async function glyph(page,token,index=0){
  return page.evaluate(async({token,index})=>{
    const off=docText().indexOf(token)+index;
    for(let n=1;n<=PV.pages;n++){
      const pg=await getPage(PV.hashes[n]),sp=pg&&srcPg(pg);
      const op=pg?.ops.find(op=>op.t==='g'&&srcOff(sp,op)===off);
      if(!op)continue;
      pgEl(n).scrollIntoView({block:'start'});const pane=document.querySelector('#pages');
      const info=glyphInfo(pg.fonts[op.f],op.c),k=pageScale(n),g=pgEl(n);
      const coords=()=>{const p=g.getBoundingClientRect();return {x:p.left+(op.X+op.sc*info.a/2)*k,y:p.top+(op.Y+op.sc*(info.top+info.bottom)/2)*k};};
      const r=pane.getBoundingClientRect();pane.scrollTop+=coords().y-r.top-r.height/2;
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));return coords();
    }
    throw Error('Missing rendered glyph for '+token+' at '+off);
  },{token,index});
}
async function clipboard(page){
  await page.evaluate(async()=>{
    const canvas=document.createElement('canvas');canvas.width=80;canvas.height=16;
    const c=canvas.getContext('2d');c.fillStyle='#336699';c.fillRect(0,0,80,16);
    const png=await new Promise(r=>canvas.toBlob(r,'image/png'));
    await navigator.clipboard.write([new ClipboardItem({'image/png':png})]);
  });
}
async function create(page){
  await page.goto(url);
  const id=await page.evaluate(async src=>{
    const id=await LP.create('Figure workflow',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
    go('local:'+id,'main.tex');return id;
  },source);
  await page.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.hashes[1]&&pageNow(PV.hashes[1]),null,{timeout:120000});
  return id;
}
async function paste(page){
  const at=await glyph(page,'Tailword');await page.mouse.click(at.x,at.y);await clipboard(page);await page.keyboard.press('Control+v');
  await page.waitForFunction(()=>/\\caption\{Caption\}/.test(docText()) && PV.hashes.slice(1).some(h=>pageNow(h)?.imgs.length),null,{timeout:90000});
  return page.evaluate(()=>/\\label\{([^}]+)\}/.exec(docText())[1]);
}
async function imagePoint(page){
  return page.evaluate(async()=>{
    for(let n=1;n<=PV.pages;n++){
      const pg=await getPage(PV.hashes[n]),op=pg?.imgs[0];if(!op)continue;
      const k=pageScale(n),g=pgEl(n),pane=document.querySelector('#pages');
      const coords=()=>{const r=g.getBoundingClientRect();return {x:r.left+(op.h+op.w/2)*k,y:r.top+(op.v-op.ht/2)*k};};
      const r=pane.getBoundingClientRect();pane.scrollTop+=coords().y-r.top-r.height/2;
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));return coords();
    }
    throw Error('Missing pasted image');
  });
}
function sourceLine(page,part){
  return page.locator('.cm-content .cm-line').filter({hasText:part}).first();
}
async function sourceArg(page,command,before,after){
  const line=sourceLine(page,command+'{'+before+'}');
  await line.click();await page.keyboard.press('Home');
  for(const _ of command+'{')await page.keyboard.press('ArrowRight');
  for(const _ of before)await page.keyboard.press('Shift+ArrowRight');
  await page.keyboard.insertText(after);
}
async function splitPaste(page){
  const line=sourceLine(page,'Beginning. Tailword.');await line.click();
  await page.keyboard.press('Home');for(const _ of 'Beginning. ')await page.keyboard.press('ArrowRight');
  await clipboard(page);await page.keyboard.press('Control+v');
  await page.waitForFunction(()=>/\\caption\{Caption\}/.test(docText()) && PV.hashes.slice(1).some(h=>pageNow(h)?.imgs.length),null,{timeout:90000});
  return page.evaluate(()=>/\\label\{([^}]+)\}/.exec(docText())[1]);
}
async function splitRef(page){
  const line=sourceLine(page,'See here.');await line.click();await page.keyboard.press('End');await page.keyboard.press('ArrowLeft');
  await page.keyboard.type(' \\ref{shoreline',{delay:15});
  const option=page.locator('.cm-tooltip-autocomplete li').filter({hasText:label});
  await option.waitFor();assert((await option.innerText()).includes(caption));
  const choices=page.locator('.cm-tooltip-autocomplete li');
  assert.equal(await choices.count(),1,'caption-only search excludes the control figure');
  await page.keyboard.press('Enter');
}
async function verify(page,id,oldKey){
  const expected='\\ref{'+label+'}';
  await page.waitForFunction(r=>docText().includes(r),expected);
  const text=await page.evaluate(()=>docText());
  assert(text.includes('\\caption{'+caption+'}')&&text.includes('\\label{'+label+'}'));
  assert.equal(text.includes(oldKey),false);
  assert.match(text,/See here(?: |~)\\ref\{fig:panel-b\}\./);
  async function rendered(){
    await page.waitForFunction(({expected,caption})=>{
      const text=docText(),at=text.indexOf(expected),captionAt=text.indexOf(caption);
      const pages=PV.hashes.slice(1).map(h=>pageNow(h)).filter(Boolean);
      return at>=0&&captionAt>=0&&pages.some(pg=>pg.imgs.length) &&
        pages.some(pg=>{const sp=srcPg(pg);return sp&&pg.ops.filter(o=>o.t==='g'&&srcOff(sp,o)===at).map(o=>String.fromCharCode(o.c)).join('')==='1';}) &&
        pages.some(pg=>{const sp=srcPg(pg);return sp&&pg.ops.some(o=>o.t==='g'&&srcOff(sp,o)===captionAt&&String.fromCharCode(o.c)==='U');});
    },{expected,caption},{timeout:90000});
  }
  await rendered();
  await page.waitForFunction(()=>!LT.unsaved&&!LT.saving);
  assert.equal(await page.evaluate(async id=>new TextDecoder().decode(await LP.readFile(id,'main.tex')),id),text);
  const file=/\\includegraphics\[[^\]]+\]\{([^}]+)\}/.exec(text)[1];
  await page.reload();await page.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.hashes[1],null,{timeout:120000});
  assert.equal(await page.evaluate(()=>docText()),text);
  await rendered();
  await imagePixels(page);
  const dimensions=await page.evaluate(async({id,file})=>{
    const data=await LP.readFile(id,file),bitmap=await createImageBitmap(new Blob([data],{type:'image/png'}));
    return [bitmap.width,bitmap.height];
  },{id,file});
  assert.deepEqual(dimensions,[80,16]);
}
async function splitSource(page,id){
  await page.locator('#vsplit').click();const oldKey=await splitPaste(page);
  await sourceArg(page,'\\caption','Caption',caption);await sourceArg(page,'\\label',oldKey,label);
  await splitRef(page);await verify(page,id,oldKey);
}
async function imagePixels(page){
  const at=await imagePoint(page);
  await page.waitForFunction(({x,y})=>{
    const canvas=document.elementFromPoint(x,y);
    if(!(canvas instanceof HTMLCanvasElement))return false;
    const rect=canvas.getBoundingClientRect(),ctx=canvas.getContext('2d');
    const rgba=ctx.getImageData(Math.floor((x-rect.left)*canvas.width/rect.width),Math.floor((y-rect.top)*canvas.height/rect.height),1,1).data;
    return rgba[0]===51&&rgba[1]===102&&rgba[2]===153&&rgba[3]===255;
  },at,{timeout:15000});
}
async function fromPage(page){
  const p=await glyph(page,'here.');
  await page.mouse.click(p.x,p.y);await page.mouse.move(10,10);
  // Insert immediately before the final period using the visible page caret.
  const goal=await page.evaluate(()=>docText().indexOf('See here.')+'See here'.length);
  for(let i=0;i<6 && (await page.evaluate(()=>PV.caret.offset))<goal;i++)await page.keyboard.press('ArrowRight');
  assert.equal(await page.evaluate(()=>PV.caret.offset),goal);
  await page.keyboard.insertText('\\');
  const cmd=page.getByRole('textbox',{name:'A LaTeX command'}),row=page.locator('[data-id="local:'+label+'"]');
  await cmd.pressSequentially('ref{');
  await cmd.pressSequentially('shoreline');
  await row.waitFor();assert((await row.innerText()).includes(caption));assert.equal(await page.locator('.citeresults button').count(),1);
  await cmd.press('ArrowDown');await page.waitForFunction(k=>document.activeElement?.dataset.id==='local:'+k,label);await page.keyboard.press('Enter');
}
async function form(page,oldKey){
  const edit=page.getByRole('button',{name:'Edit figure',exact:true});
  await edit.click();
  const dialog=page.getByRole('dialog'),cap=dialog.getByLabel('Caption',{exact:true}),key=dialog.getByLabel('Label',{exact:true});
  const select=dialog.getByRole('combobox');
  await select.waitFor();
  const options=await select.locator('option').evaluateAll(rows=>rows.map(o=>({value:o.value,text:o.textContent})));
  assert.equal(options.length,2);
  const control=options.find(o=>/fig:control|Control caption/.test(o.text));
  assert(control,'figure selector identifies existing control figure');
  const pasted=options.find(o=>o.value!==control.value);
  await select.selectOption(control.value);
  assert.equal(await cap.inputValue(),'Control caption');assert.equal(await key.inputValue(),'fig:control');
  await select.selectOption(pasted.value);
  assert.equal(await cap.inputValue(),'Caption');assert.equal(await key.inputValue(),oldKey);
  const before=await page.evaluate(()=>docText());
  await cap.fill('Discard caption');await key.fill('fig:discard');await dialog.getByRole('button',{name:'Cancel'}).click();
  assert.equal(await page.evaluate(()=>docText()),before,'Cancel preserves both figures');
  await edit.click();await select.selectOption(pasted.value);await cap.fill(caption);await key.fill(label);
  await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden'});
  const changed=before.replace('\\caption{Caption}','\\caption{'+caption+'}').replace('\\label{'+oldKey+'}','\\label{'+label+'}');
  assert.equal(await page.evaluate(()=>docText()),changed,'only the selected figure caption and label changed');
}
async function ribbon(page,id,split){
  if(split)await page.locator('#vsplit').click();
  const oldKey=await paste(page);
  await imagePixels(page);
  await form(page,oldKey);
  await fromPage(page);
  await verify(page,id,oldKey);
}
(async()=>{
  const browser=await chromium.launch();
  const failures=[];
  try{
    for(const mode of ['Document','Split','Split source']){
      const page=await browser.newPage({permissions:['clipboard-read','clipboard-write'],viewport:{width:1080,height:800}});
      page.setDefaultTimeout(12000);
      const errors=[];page.on('pageerror',e=>errors.push(e.message));
      try{
        const id=await create(page);
        if(mode==='Split source')await splitSource(page,id);
        else await ribbon(page,id,mode==='Split');
        assert.deepEqual(errors,[]);
        console.log('PASS',mode,'clipboard PNG, edit existing caption and label, keyboard caption search, compiled reference, saved project and rendered pixels after reload');
      }catch(e){failures.push(mode+': '+e.message);console.error(mode,e);}
      finally{await page.close();}
    }
  }finally{await browser.close();}
  if(failures.length)throw Error(failures.join('\n'));
})().catch(e=>{console.error(e);process.exitCode=1;});
