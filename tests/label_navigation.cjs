// Headless UI regression for new and existing LaTeX cross-references in disposable local projects.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const keys=Array.from({length:85},(_,i)=>'eq:k'+String(i).padStart(3,'0'));
keys[7]='eq:seven-longer';
const url=process.env.GOATEX_URL||'http://localhost:8000';
function makeSource(old){
  return ['\\documentclass{article}','\\usepackage{amsmath}','\\begin{document}',
    'Find '+old+', continued.', '', 'Write here.', '',
    ...keys.map(k=>'\\refstepcounter{equation}\\label{'+k+'}%'),'\\newpage','Another page.','\\end{document}'].join('\n');
}
async function point(page,token){
  return page.evaluate(t=>{
    const pg=pageNow(PV.hashes[1]),sp=srcPg(pg),offset=docText().indexOf(t);
    const op=pg.ops.find(g=>g.t==='g'&&srcOff(sp,g)===offset);
    if(!op)throw Error('Missing glyph for '+t);
    const k=pageScale(1),r=pgEl(1).getBoundingClientRect(),g=glyphInfo(pg.fonts[op.f],op.c);
    const x=r.left+(op.X+op.sc*g.a*.4)*k,y=r.top+(op.Y+op.sc*(g.top+g.bottom)/2)*k;
    return {x,y};
  },token);
}
async function state(page){
 return page.evaluate(()=>({off:PV.caret?.offset,peek:PV.fb?.view?.textContent||'',edit:PV.fb?.ta?.value||'',
   focus:document.activeElement?.id||document.activeElement?.tagName,sel:selRange(),pageCarets:[...document.querySelectorAll('.pg .caret')].filter(e=>e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden').length,
   line:docText().split('\n').find(l=>l.startsWith('Find'))}));
}
async function visibleChoice(page,key){
  const wanted='local:'+key;
  await page.waitForFunction(key=>document.activeElement?.dataset.id===key,wanted);
  const visible=await page.evaluate(()=>{
    const row=document.activeElement.getBoundingClientRect(),scroll=document.querySelector('.citescroll').getBoundingClientRect();
    const pane=document.querySelector('#pages').getBoundingClientRect();
    return row.top>=Math.max(scroll.top,pane.top)-1 && row.bottom<=Math.min(scroll.bottom,pane.bottom)+1 &&
      row.left>=pane.left-1 && row.right<=pane.right+1;
  });
  assert(visible,'focused row stays visible: '+key);
}
async function longList(page,input,split){
  const list=page.locator('.citescroll');
  await page.waitForFunction(n=>document.querySelectorAll('.citeresults button[data-id]').length===n,keys.length);
  const box=await list.boundingBox();
  const ids=await list.locator('button[data-id]').evaluateAll(rows=>rows.map(b=>b.dataset.id.slice('local:'.length)));
  assert.deepEqual([...ids].sort(),[...keys].sort());
  const pane=page.locator('#pages');
  if(split)assert((await pane.boundingBox()).width<500,'narrow rendered Split pane');
  await page.mouse.move(box.x+box.width/2,box.y+box.height/2);
  const before=await pane.evaluate(e=>e.scrollTop);
  await page.mouse.wheel(0,15000);
  await page.waitForFunction(()=>{
    const l=document.querySelector('.citescroll'),last=l.querySelector('button:last-child');
    return l.scrollHeight>3*l.clientHeight && l.scrollTop+l.clientHeight>=l.scrollHeight-2 &&
      last.getBoundingClientRect().bottom<=l.getBoundingClientRect().bottom+1;
  });
  await page.mouse.wheel(0,3000);await page.waitForTimeout(100);
  assert(Math.abs((await pane.evaluate(e=>e.scrollTop))-before)<2,'wheel at bottom stays inside the list');
  await input.press('ArrowDown');await visibleChoice(page,ids[0]);
  await page.keyboard.press('PageDown');
  const paged=await page.evaluate(()=>document.activeElement.dataset.id?.slice('local:'.length));
  assert(paged&&paged!==ids[0]&&paged!==ids[1]);await visibleChoice(page,paged);
  await page.keyboard.press('End');await visibleChoice(page,ids.at(-1));
  await page.keyboard.press('Home');await visibleChoice(page,ids[0]);
  await page.keyboard.press('ArrowDown');await visibleChoice(page,ids[1]);
  await page.keyboard.press('ArrowUp');await visibleChoice(page,ids[0]);
  await page.mouse.move(10,10);
  return ids;
}
async function contents(page){return page.evaluate(()=>docText());}
async function pageCaret(page,expected){
  const s=await state(page);
  assert.equal(s.focus,'pkb',JSON.stringify(s));assert.equal(s.pageCarets,1,JSON.stringify(s));
  assert.equal(s.sel,null,JSON.stringify(s));assert.equal(s.off,expected,JSON.stringify(s));
}
async function scenario(browser,cmd,split,trace){
  const page=await browser.newPage({viewport:{width:920,height:600},colorScheme:'dark',reducedMotion:'reduce'});
  page.setDefaultTimeout(6000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  const old=cmd+'{'+keys[0]+'}',changed=cmd+'{'+keys[7]+'}',short=cmd+'{'+keys[3]+'}',source=makeSource(old);
  const raw=page.getByRole('textbox',{name:'LaTeX source'}),search=page.getByRole('searchbox',{name:'Find a document label'});
  const command=page.getByRole('textbox',{name:'A LaTeX command'}),start=source.indexOf(old);
  const progress=msg=>console.log('PASS',cmd,split?'Split':'Document',msg);
  async function pick(key){
    await search.fill(key);await search.press('ArrowDown');await visibleChoice(page,key);await page.keyboard.press('Enter');
  }
  async function openEditing(value){
    await page.keyboard.press('Enter');
    const s=await state(page);
    assert.equal(s.edit,value,'Enter at the command boundary opens '+value+'; '+JSON.stringify(s));
    assert.equal(await raw.inputValue(),value);
    assert.equal(s.focus,'TEXTAREA');assert.equal(s.pageCarets,0,'only textarea has the caret');
  }
  try{
    await page.goto(url);
    await page.evaluate(async src=>{
      const id=await LP.create('Label navigation',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');
    },source);
    await page.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.hashes[1]&&pageNow(PV.hashes[1]),null,{timeout:120000});
    if(split)await page.locator('#vsplit').click();
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));

    // A real click is used only to initially place the caret in each independent workflow.
    const p=await point(page,'Find ');
    await page.mouse.click(p.x,p.y);await page.mouse.move(10,10);
    for(let i=0;i<6 && (await state(page)).off<start;i++)await page.keyboard.press('ArrowRight');
    await pageCaret(page,start);await openEditing(old);
    await longList(page,raw,split);
    progress('reopened picker: 85 labels, wheel to bottom, no page scroll, visible keyboard navigation');
    await pick(keys[7]);
    let expected=source.replace(old,changed);
    assert.equal(await contents(page),expected);
    await pageCaret(page,start+changed.length);
    // No reset, click, DVI wait or second Enter between choosing and returning to the field.
    await page.keyboard.press('ArrowLeft');await pageCaret(page,start);await openEditing(changed);
    await search.press('ArrowDown');await page.keyboard.press('Escape');
    assert.equal(await contents(page),expected);
    await pageCaret(page,start+changed.length);
    progress('longer replacement, immediate Left/Enter, Escape from focused list, one caret');

    await page.keyboard.press('ArrowLeft');await pageCaret(page,start);await openEditing(changed);
    await pick(keys[3]);expected=source.replace(old,short);
    await pageCaret(page,start+short.length);assert.equal(await contents(page),expected);
    await page.keyboard.press('ArrowRight');await pageCaret(page,start+short.length+1);
    await page.keyboard.press('ArrowLeft');await pageCaret(page,start+short.length);
    await page.keyboard.insertText('R');expected=expected.replace(short+',',short+'R,');
    assert.equal(await contents(page),expected);
    await page.keyboard.press('ArrowLeft');await pageCaret(page,start+short.length);
    await page.keyboard.press('ArrowLeft');await pageCaret(page,start);
    await page.keyboard.press('ArrowLeft');await pageCaret(page,start-1);
    await page.keyboard.press('ArrowRight');await pageCaret(page,start);
    await page.keyboard.insertText('L');expected=expected.replace('Find '+short,'Find L'+short);
    assert.equal(await contents(page),expected);
    await page.keyboard.press('ArrowLeft');await pageCaret(page,start);
    await page.keyboard.press('ArrowRight');await pageCaret(page,start+1);
    progress('shorter replacement, bidirectional exits and typing on both sides preserves LaTeX');

    // Use a different paragraph for the fresh command insertion and cancellation workflows.
    await page.waitForFunction(s=>PV.srct[1]?.text===s,expected,{timeout:20000});
    const q=await point(page,'here.');
    await page.mouse.click(q.x,q.y);await page.mouse.move(10,10);
    const insert=(await state(page)).off;
    assert(insert>=expected.indexOf('Write') && insert<=expected.indexOf('here.')+1);
    await page.keyboard.insertText('\\');await command.fill(cmd+'{');
    const ids=await longList(page,command,split);
    await page.keyboard.press('End');await visibleChoice(page,ids.at(-1));
    await page.keyboard.press('Escape');await pageCaret(page,insert);assert.equal(await contents(page),expected);
    await page.keyboard.insertText('\\');await command.fill(cmd+'{');await command.press('ArrowDown');
    await page.keyboard.press('End');await visibleChoice(page,ids.at(-1));await page.keyboard.press('Enter');
    const tie=/[A-Za-z0-9.,;:)\]}]/.test(expected[insert-1])?'~':'';
    const inserted=cmd+'{'+ids.at(-1)+'}';
    expected=expected.slice(0,insert)+tie+inserted+expected.slice(insert);
    assert.equal(await contents(page),expected);await pageCaret(page,insert+tie.length+inserted.length);
    await page.keyboard.press('ArrowLeft');await pageCaret(page,insert+tie.length);await openEditing(inserted);
    await page.keyboard.press('Escape');assert.equal(await contents(page),expected);
    progress('fresh command, wheel and keyboard pick last label, cancel and re-enter from page');
    assert.deepEqual(errors,[]);
  }catch(e){if(trace)console.error('State at failure',await state(page).catch(()=>null));throw e;}
  finally{await page.close();}
}
(async()=>{
  const browser=await chromium.launch();
  const failures=[];
  try{
    for(const split of [false,true])for(const cmd of ['\\ref','\\eqref']){
      try{await scenario(browser,cmd,split,true);}
      catch(e){failures.push([cmd,split?'Split':'Document',e.message]);console.error(cmd,split?'Split':'Document',e);}
    }
  }finally{await browser.close();}
  if(failures.length)throw Error(JSON.stringify(failures));
})().catch(e=>{console.error(e);process.exitCode=1;});
