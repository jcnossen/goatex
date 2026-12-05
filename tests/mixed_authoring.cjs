// Exercise mixed Document and Split editing in a disposable, linked LaTeX and BibTeX project.
const assert=require('node:assert/strict');
const {waitForBrowserCheck}=require('./browser_check.cjs');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const source=['\\documentclass{article}','\\begin{document}','\\begin{abstract}Abstractbody.\\end{abstract}','\\section{Local}\\label{sec:local}','Lead $\\sim$ and \\ref{sec:local} plus \\cite{first}.','\\input{results}','\\bibliographystyle{plain}','\\bibliography{refs}','\\end{document}'].join('\n');
const chapter='\\section{Crosslinked observations}\\label{sec:remote}\nChapterword.';
const bib='@article{first, author={Brown, Ava}, title={Local study}, journal={Sky}, year={2020}}\n@article{second, author={Dale, Kim}, title={Telescope measurements}, journal={Sky}, year={2021}}';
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
async function main(){
 const b=await chromium.launch();
 try{
  const p=await b.newPage({viewport:{width:1080,height:800}});p.setDefaultTimeout(11000);
  await p.goto(process.env.GOATEX_URL||'http://localhost:8000');
  const id=await p.evaluate(async files=>{const id=await LP.create('Mixed editor critic',Object.entries(files).map(([path,src])=>({path,data:new TextEncoder().encode(src)})));go('local:'+id,'main.tex');return id;},{'main.tex':source,'results.tex':chapter,'refs.bib':bib});
  await p.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.srct[1]?.text===docText()&&pageNow(PV.hashes[1]),null,{timeout:120000});
  const raw=p.getByRole('textbox',{name:'LaTeX source'});
  async function enter(token,rawText){
    const xy=await glyph(p,token);await p.mouse.move(xy.x,xy.y);
    await p.waitForFunction(t=>PV.fb?.view?.textContent===t,rawText);
    await p.mouse.click(xy.x,xy.y);await p.keyboard.press('Enter');assert.equal(await raw.inputValue(),rawText);
  }
  async function compiled(expected){
    assert.equal(await p.evaluate(()=>docText()),expected);
    await p.waitForFunction(s=>PV.srct[1]?.text===s,expected,{timeout:60000});
  }
  let expected=source;
  const g=await p.evaluate(()=>{
    const pg=pageNow(PV.hashes[1]),w=pageWords(pg).find(w=>w.t==='Abstract'),k=pageScale(1),r=pgEl(1).getBoundingClientRect();
    return {x:r.left+(w.x0+w.x1)/2*k,y:r.top+(w.y0+w.y1)/2*k};
  });
  await p.mouse.click(g.x,g.y);
  assert(await p.evaluate(()=>!!PV.caret.generated));
  await p.keyboard.insertText('Z');
  assert.match(await p.locator('#pvnote').innerText(),/abstract/i);assert.equal(await p.evaluate(()=>docText()),source);
  await p.keyboard.press('ArrowRight');assert.equal(await p.evaluate(()=>!!PV.caret.generated),false);
  console.log('PASS generated Abstract rejects typing, explains, and lets arrows leave');
  await enter('\\sim','\\sim');await raw.fill('\\approx');await raw.press('Enter');expected=expected.replace('\\sim','\\approx');await compiled(expected);
  await p.mouse.move(10,10);await p.keyboard.insertText('Q');expected=expected.replace('$\\approx$','$\\approx$Q');await compiled(expected);
  console.log('PASS math commit and ordinary typing outside delimiters');
  await enter('\\ref{sec:local}','\\ref{sec:local}');
  const labels=p.getByRole('searchbox',{name:'Find a document label'});
  await labels.fill('Crosslinked observations');await labels.press('ArrowDown');await p.waitForFunction(()=>document.activeElement?.dataset.id==='local:sec:remote');await p.keyboard.press('Enter');
  expected=expected.replace('\\ref{sec:local}','\\ref{sec:remote}');await compiled(expected);
  console.log('PASS cross-file title lookup and running-text reference replacement');
  await enter('\\cite{first}','\\cite{first}');await raw.fill('\\cite{first, ');
  const refs=p.getByRole('searchbox',{name:'Find a reference'});await refs.fill('Telescope');
  await refs.press('ArrowDown');await p.waitForFunction(()=>document.activeElement?.dataset.id==='local:second');await p.keyboard.press('Enter');
  assert.equal(await raw.inputValue(),'\\cite{first, second}');await raw.press('Enter');expected=expected.replace('\\cite{first}','\\cite{first, second}');await compiled(expected);
  console.log('PASS re-entered citation picks from project bibliography');
  await p.locator('#vsplit').click();await p.locator('.side [data-f="results.tex"]').click();await p.waitForFunction(()=>S.file==='results.tex'&&docText().includes('Chapterword'));
  const line=p.locator('.cm-line').filter({hasText:'Chapterword.'});await line.click();await p.keyboard.press('End');await p.keyboard.insertText(' Editedsection.');
  const newChapter=chapter+' Editedsection.';assert.equal(await p.evaluate(()=>docText()),newChapter);
  await waitForBrowserCheck(p,async({id,newChapter})=>{const bytes=await LP.readFile(id,'results.tex'),expected=new TextEncoder().encode(newChapter);
    return bytes&&bytes.length===expected.length&&expected.every((b,i)=>b===bytes[i]);},{id,newChapter});
  await p.locator('.side [data-f="main.tex"]').click();await p.waitForFunction(()=>S.file==='main.tex'&&LT.ready);await p.reload();
  await p.waitForFunction(s=>LT.ready&&LT.coldDone&&docText()===s&&PV.srct[1]?.text===s,expected,{timeout:120000});
  const restored=await p.waitForFunction(()=>{
    const pages=PV.hashes.slice(1).map(h=>pageNow(h));
    if(pages.some(pg=>!pg||pg.pred))return null;
    const words=pages.flatMap(pg=>pageWords(pg).map(w=>w.t)).join(' ');
    const o=docText().indexOf('\\ref{sec:remote}');
    const resolved=pages.map(pg=>{const sp=srcPg(pg);return sp?pg.ops.filter(g=>g.t==='g'&&srcOff(sp,g)===o).map(g=>String.fromCharCode(g.c)).join(''):'';}).join('');
    return /Editedsection/.test(words)&&/Telescope/i.test(words)&&resolved==='2' ? words : null;
  },null,{timeout:90000}).catch(async e=>{console.log('final diagnostics',await p.evaluate(async id=>({
    file:S.file,source:docText(),pages:PV.pages,status:document.querySelector('#pstat')?.textContent,
    chapter:new TextDecoder().decode(await LP.readFile(id,'results.tex')),aux:auxNow().slice(-800),asset:LT.seq,words:PV.hashes.slice(1).flatMap(h=>{const pg=pageNow(h);return pg?pageWords(pg).map(w=>w.t):[];}).join(' ')}),id));throw e;});
  assert((await restored.jsonValue()).includes('References'));
  console.log('PASS source chapter edit, saved files, reload, resolved cross-file section 2 and bibliography');
 }finally{await b.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
