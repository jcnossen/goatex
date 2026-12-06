// Check navigation and actual editing around source-backed and generated page text.
const assert = require('node:assert/strict');
const {waitForBrowserCheck}=require('./browser_check.cjs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://localhost:8080';
const source = String.raw`\documentclass{article}
\begin{document}
Startpoint.

\begin{abstract}Abstractbody.\end{abstract}
\tableofcontents
\section{Sectiontitle}\label{sec:target}
Textlead \ref{sec:target}, \cite{ref}, $x+\sim y$. Continue.

\begin{enumerate}\item Listtext.\end{enumerate}
\begin{equation}x=1\label{eq:one}\end{equation}
\begin{tabular}{cc}Leftcell & Rightcell\\\end{tabular}

\begin{figure}[h!]\centering\fbox{Figurebody}\caption{Captiontext}\end{figure}
Anchorword\footnote{Footbody} footer.

\begin{thebibliography}{9}\bibitem{ref} Bibentry.\end{thebibliography}
Endpoint.
\end{document}`;

const protectedWords = [
  {id:'abstract heading', word:'Abstract', hint:/abstract/i},
  {id:'contents heading', word:'Contents', hint:/contents|toc/i},
  {id:'TOC section number', word:'1', beside:'Sectiontitle', side:'left', copy:0, hint:/contents|toc/i},
  {id:'TOC entry', word:'Sectiontitle', copy:0, hint:/contents|toc|section/i},
  {id:'TOC page number', word:'1', beside:'Sectiontitle', side:'right', copy:0, hint:/contents|toc|page/i},
  {id:'section number', word:'1', beside:'Sectiontitle', side:'left', copy:1, hint:/section|heading|number/i},
  {id:'list item number', word:'1', beside:'Listtext', side:'left', hint:/item|list|enumerat/i},
  {id:'equation number', word:'1', beside:'x', side:'rightmost', copy:1, hint:/equation|number|tag/i},
  {id:'figure caption label', word:'Figure', hint:/figure|caption/i},
  {id:'figure number', word:'1', beside:'Captiontext', side:'left', hint:/figure|caption/i},
  {id:'footnote marker', word:'1', beside:'Anchorword', side:'right', hint:/footnote/i},
  {id:'bibliography heading', word:'References', hint:/bibliograph|reference/i},
  {id:'bibliography item number', word:'1', beside:'Bibentry', side:'left', hint:/bibliograph|citation|bibitem|reference/i},
  {id:'footnote counter', word:'1', beside:'Footbody', side:'left', hint:/footnote/i},
  {id:'page number', word:'1', footer:true, hint:/page/i},
];
const editableWords = [
  {word:'Abstractbody'}, {word:'Sectiontitle',copy:1}, {word:'Listtext'}, {word:'Leftcell'},
  {word:'Rightcell'}, {word:'Figurebody'}, {word:'Captiontext'}, {word:'Footbody'}, {word:'Bibentry'},
];
const timeout = Number(process.env.GOATEX_TEST_TIMEOUT || 7000);
const selector = new RegExp(process.env.CARET_FILTER || '.');

async function loadFixture(page) {
  await page.goto(url);
  const id = await page.evaluate(async content => {
    const id = await LP.create('Caret boundary workflows', [{path:'main.tex',data:new TextEncoder().encode(content)}]);
    go('local:'+id,'main.tex');
    return id;
  },source);
  await page.waitForFunction(id => S.repo === 'local:'+id && LT.ready && LT.coldDone &&
    PV.hashes[1] && pageNow(PV.hashes[1]) && PV.srct[1]?.text === docText() &&
    pageWords(pageNow(PV.hashes[1])).filter(w => w.t === 'Sectiontitle').length >= 2,
    id, {timeout:120000});
  return id;
}

async function wordGeometry(page, spec, scroll = false) {
  const {word,beside,copy = 0,side,footer} = spec;
  return page.evaluate(async ({word,beside,copy,side,footer,scroll}) => {
    const all = [];
    for (let p = 1; p <= PV.pages; p++) {
      const pg = await getPage(PV.hashes[p]);
      if (pg) all.push(...pageWords(pg).map(w => ({p,w})));
    }
    let candidates = all.filter(t => t.w.t === word);
    let match;
    if (beside) {
      const near = all.filter(t=>t.w.t===beside)[copy];
      if (!near) throw Error('Missing adjacent word ' + beside);
      const left = side==='left';
      candidates = candidates.filter(t => t.p===near.p && t.w.line===near.w.line &&
        (left ? t.w.x0 < near.w.x0 : t.w.x0 > near.w.x0)).sort((a,b)=>a.w.x0-b.w.x0);
      match = left || side === 'rightmost' ? candidates.at(-1) : candidates[0];
    } else match = footer ? candidates.at(-1) : candidates[copy];
    if (!match) throw Error('Missing rendered word '+word+' beside '+beside);
    const {w,p} = match, el = pgEl(p), k = pageScale(p), view = document.querySelector('#pages');
    const y = (w.y0+w.y1)/2*k;
    if (scroll) view.scrollTop += el.getBoundingClientRect().top + y - view.getBoundingClientRect().top - view.clientHeight/2;
    const rect = el.getBoundingClientRect();
    return {p,v:w.v,x0:w.x0,x1:w.x1,y0:w.y0,y1:w.y1,x:rect.left+(w.x0+w.x1)/2*k,y:rect.top+y};
  }, {word,beside,copy,side,footer,scroll});
}

async function clickWord(page, value) {
  await wordGeometry(page,value,true);
  await page.waitForFunction(()=>!PV.glide,null,{timeout});
  await settle(page);
  const point = await wordGeometry(page,value);
  await page.mouse.click(point.x,point.y);
  await settle(page);
  return point;
}
function settle(page) {
  return page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
}
function state(page) {
  return page.evaluate(()=>({o:PV.caret?.offset,sel:selRange(),p:PV.cd?.p,x:PV.cd?.x,v:PV.cd?.v,focus:document.activeElement?.id,gen:PV.caret?.generated && {x0:PV.caret.generated.x0,x1:PV.caret.generated.x1}}));
}
function onWord(c,r) {
  const horizontal = c.x >= r.x0-65536 && c.x <= r.x1+65536;
  // Bracketed labels are one protected unit; its edge can lie outside the numeral's own ink.
  const unit = c.gen && c.gen.x1>=r.x0 && c.gen.x0<=r.x1;
  return c.p===r.p && (horizontal||unit) && c.v>=r.y0-65536 && c.v<=r.y1+65536;
}
function identity(c) { return [c.o,c.sel?.join(','),c.p,Math.round(c.x/256),Math.round(c.v/256)].join('/'); }

async function leaveWord(page,spec,key) {
  const r = await clickWord(page,spec);
  assert(onWord(await state(page),r),'click should land on '+spec.id);
  const seen = new Set();
  for (let n=0; n<spec.word.length+12; n++) {
    await page.keyboard.press(key);
    await settle(page);
    const c=await state(page);
    assert(c.x!=null && c.focus==='pkb','page caret lost on '+key);
    if (!onWord(c,r)) return;
    const id=identity(c);
    assert(!seen.has(id),'repeated '+key+' target '+id);
    seen.add(id);
  }
  throw Error('Did not leave '+spec.id+' with '+key);
}

async function protectedCase(page,spec,index) {
  const r = await clickWord(page,spec);
  assert(onWord(await state(page),r),'caret did not land on rendered '+spec.id);
  const previousFade=await page.evaluateHandle(()=>document.querySelector('#pvnote')?.getAnimations()[0] || null);
  const action=['type','Backspace','Delete','Enter','paste'][index%5];
  if (action==='type') await page.keyboard.insertText('Q');
  else if (action==='paste') {
    await page.evaluate(()=>navigator.clipboard.writeText('Pasted'));
    await page.keyboard.press('Control+v');
  } else await page.keyboard.press(action);
  await settle(page);
  assert.equal(await page.evaluate(()=>docText()),source,action+' changed the manuscript');
  const note=page.locator('#pvnote');
  await note.waitFor({state:'visible',timeout});
  await page.waitForFunction(old=>document.querySelector('#pvnote')?.getAnimations().some(a=>a!==old),previousFade,{timeout});
  await previousFade.dispose();
  const message=await note.innerText();
  assert.match(message,/edit|change|update|rename|set|modify/i,'give an actionable alternative');
  assert.match(message,spec.hint,'explain '+spec.id);
  assert.match(message,/automat|generat|LaTeX|numbered|controlled|derived/i,'explain why the text is protected');
  if (spec.id==='abstract heading') {
    const faded=await page.evaluate(()=>new Promise(resolve=>{
      const end=performance.now()+8000;
      let blending=false;
      function frame(){
        const n=document.querySelector('#pvnote'),s=n&&getComputedStyle(n),a=s&&Number(s.opacity);
        if(a>0 && a<1) blending=true;
        if(!s || s.display==='none' || s.visibility==='hidden' || a===0) return resolve(blending);
        if(performance.now()>end) return resolve(false);
        requestAnimationFrame(frame);
      }
      frame();
    }));
    assert(faded,'the generated-content note should fade away');
  }
  await leaveWord(page,spec,'ArrowLeft');
  if (!spec.footer) await leaveWord(page,spec,'ArrowRight');
}

async function traversal(page,key) {
  const forwards=key==='ArrowRight',start=forwards?'Startpoint':'Endpoint',end=forwards?'Endpoint':'Startpoint';
  await clickWord(page,{word:start});
  const destination=await wordGeometry(page,{word:end});
  const targets=await Promise.all(protectedWords.filter(t=>['abstract heading','contents heading','TOC entry','section number','list item number','bibliography heading'].includes(t.id)).map(async t=>[t.id,await wordGeometry(page,t)]));
  const seen=new Set(), reached=new Set();
  for(let n=0;n<3*source.length;n++) {
    const c=await state(page);
    assert(c.x!=null && c.focus==='pkb','page caret lost');
    if(onWord(c,destination)) {
      assert.deepEqual([...reached].sort(), targets.map(t=>t[0]).sort(),'generated targets visited');
      return;
    }
    for(const [name,r] of targets) if(onWord(c,r)) reached.add(name);
    const id=identity(c);
    assert(!seen.has(id),'repeated '+key+' target '+id);
    seen.add(id);
    await page.keyboard.press(key); await settle(page);
  }
  throw Error('Document traversal exceeded its bounded number of steps');
}

async function commandEdit(page,token,expected) {
  const pos=source.indexOf(token);
  const point=await page.evaluate(async pos=>{
    for(let p=1;p<=PV.pages;p++){
      const pg=await getPage(PV.hashes[p]),sp=srcPg(pg);
      const op=pg.ops.find(g=>g.t==='g'&&srcOff(sp,g)===pos);
      if(!op)continue;
      const el=pgEl(p),k=pageScale(p),info=glyphInfo(pg.fonts[op.f],op.c),pages=document.querySelector('#pages');
      const y=(op.Y+(info.top+info.bottom)*op.sc/2)*k;
      pages.scrollTop+=el.getBoundingClientRect().top + y - pages.getBoundingClientRect().top - pages.clientHeight/2;
      const rect=el.getBoundingClientRect();
      return {x:rect.left+(op.X+info.a*op.sc/2)*k,y:rect.top+y};
    }
    throw Error('Missing source-mapped command glyph');
  },pos);
  await page.mouse.click(point.x,point.y);
  await page.waitForFunction(t=>PV.fb?.view?.textContent===t,expected,{timeout});
  await page.keyboard.press('Enter');
  const field=page.locator('.fbox.editing textarea');
  assert.equal(await field.inputValue({timeout}),expected);
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(()=>docText()),source);
}
async function vertical(page,spec) {
  for(const key of ['ArrowUp','ArrowDown']) {
    const r=await clickWord(page,spec);
    await page.keyboard.press(key); await settle(page);
    const c=await state(page);
    assert(c.x!=null && (key==='ArrowUp' ? c.p<r.p || c.v<r.y0 : c.p>r.p || c.v>r.y1),
      key+' from '+spec.id+' should reach a different rendered line');
  }
}

async function externalBibliography(context) {
  const page=await context.newPage();
  const tex=['\\documentclass{article}','\\begin{document}','Startpoint. See \\cite{atlas}.',
    '\\bibliographystyle{plain}','\\bibliography{refs}','\\newpage','Secondbody.','\\end{document}'].join('\n');
  const bib='@article{atlas, author={Ada North}, title={Measured flux}, journal={Sky}, year={2020}}';
  try {
    await page.goto(url);
    const id=await page.evaluate(async ({tex,bib})=>{
      const enc=new TextEncoder(),id=await LP.create('Bibliography boundary',[
        {path:'main.tex',data:enc.encode(tex)},{path:'refs.bib',data:enc.encode(bib)}]);
      go('local:'+id,'main.tex'); return id;
    },{tex,bib});
    // BibTeX first publishes a bibliography and then resolves citation numbers in a later pass.
    // Wait for that complete layout before measuring words for a real, single pointer click.
    await page.waitForFunction(tex=>{
      const pg=pageNow(PV.hashes[1]),sp=pg&&srcPg(pg);
      if(!LT.ready || !LT.coldDone || !sp || pg.pred || PV.pages!==2 || PV.glide ||
         PV.srct[1]?.text!==tex || !/ready|complete/.test(document.querySelector('#pstat').textContent))return false;
      const at=tex.indexOf('\\cite{atlas}'),citation=pg.ops.filter(o=>o.t==='g'&&srcOff(sp,o)===at)
        .map(o=>glyphInfo(pg.fonts[o.f],o.c).text).join('');
      return citation.includes('1') && pageWords(pg).some(w=>w.t==='Measured');
    },tex,{timeout:120000});
    for(const word of ['References','Ada','Measured']) {
      const r=await clickWord(page,{word});
      // Hit resolution can finish after the pointer event when source data was loaded on demand.
      await page.waitForFunction(r=>{
        const c=PV.cd,g=PV.caret?.generated;
        return c?.p===r.p && c.v>=r.y0-65536 && c.v<=r.y1+65536 &&
          ((c.x>=r.x0-65536 && c.x<=r.x1+65536) || (g&&g.x1>=r.x0&&g.x0<=r.x1));
      },r,{timeout});
      const c=await state(page);
      assert(onWord(c,r),'generated external bibliography '+word+': '+JSON.stringify({caret:c,target:r}));
      await page.keyboard.insertText('Q');
      const note=page.locator('#pvnote');
      await note.waitFor({state:'visible',timeout});
      assert.match(await note.innerText(),/bibliograph/i);
      const contents=await page.evaluate(async id=>[docText(),new TextDecoder().decode(await LP.readFile(id,'refs.bib'))],id);
      assert.deepEqual(contents,[tex,bib]);
    }
    const footer=await clickWord(page,{word:'1',footer:true});
    assert(onWord(await state(page),footer));
    // Model a page whose TeX output is ready but which has not been painted or parsed yet.
    await page.evaluate(()=>{delete DL[PV.hashes[2]];});
    await page.keyboard.press('ArrowRight');
    await page.waitForFunction(()=>PV.cd?.p===2,null,{timeout});
    const second=await wordGeometry(page,{word:'Secondbody'});
    assert(onWord(await state(page),second),'forward from footer to next page body');
    await page.keyboard.press('ArrowLeft');
    await page.waitForFunction(()=>PV.cd?.p===1 && PV.caret?.generated?.label==='page number',null,{timeout});
    assert(onWord(await state(page),footer),'reverse to previous page footer');
    const end=await clickWord(page,{word:'2',footer:true});
    for(let i=0;i<3;i++){await page.keyboard.press('ArrowRight');await settle(page);assert(onWord(await state(page),end),'hold at final edge');}
    await page.keyboard.press('ArrowLeft'); await settle(page);
    assert(!onWord(await state(page),end),'left should escape the final edge');
  } finally {await page.close();}
}

async function normalEdit(page,id,spec) {
  const r=await clickWord(page,spec),c=await state(page);
  assert(onWord(c,r));
  const at=source.indexOf(spec.word);
  assert(c.o>at && c.o<at+spec.word.length,'caret should be inside source '+spec.word+' at '+c.o);
  const expected=source.slice(0,c.o)+'Q'+source.slice(c.o);
  await page.keyboard.insertText('Q');
  await waitForBrowserCheck(page,async ({id,expected})=>{
    if(docText()!==expected)return false;
    const bytes=await LP.readFile(id,'main.tex');
    const wanted=new TextEncoder().encode(expected);
    return bytes&&bytes.length===wanted.length&&wanted.every((v,i)=>bytes[i]===v);
  },{id,expected},{timeout});
  await page.keyboard.press('Control+z');
  await page.waitForFunction(text=>docText()===text,source,{timeout});
}

(async()=>{
  const browser=await chromium.launch();
  try {
    const context=await browser.newContext({viewport:{width:1140,height:940},permissions:['clipboard-read','clipboard-write']});
    const page=await context.newPage(),id=await loadFixture(page),errors=[],failures=[];
    page.on('pageerror', e=>errors.push(e.message));
    let count=0;
    async function check(name,run) {
      if(!selector.test(name))return;
      count++;
      try { await run(); console.log('PASS',name); }
      catch(e) {
        failures.push(name); console.error('FAIL',name,e.message,await state(page));
        if(await page.evaluate(()=>docText())!==source){
          await page.keyboard.press('Control+z');
          await page.waitForFunction(text=>docText()===text,source,{timeout});
        }
      }
    }
    await check('quiet caret navigation',async()=>{
      await clickWord(page,protectedWords[0]);
      const note=page.locator('#pvnote'); assert(!await note.isVisible(),'click should only position the caret');
      await page.keyboard.press('ArrowRight'); await settle(page);
      assert(!await note.isVisible(),'arrow navigation should be quiet');
    });
    for(const key of ['ArrowRight','ArrowLeft'])await check('whole document '+key,()=>traversal(page,key));
    for(const [i,t] of protectedWords.entries())await check('read-only '+t.id,()=>protectedCase(page,t,i));
    for(const t of protectedWords.filter(t=>['abstract heading','bibliography heading'].includes(t.id)))
      await check('vertical '+t.id,()=>vertical(page,t));
    for(const [command,editable] of [['\\ref{sec:target}','\\ref{sec:target}'],['\\cite{ref}','\\cite{ref}'],['\\sim','x+\\sim y']])
      await check('source box '+command,()=>commandEdit(page,command,editable));
    for(const spec of editableWords)await check('editing '+spec.word,()=>normalEdit(page,id,spec));
    await check('external bibliography and page boundaries',()=>externalBibliography(context));
    assert(count,'CARET_FILTER selected no cases');
    console.log((count-failures.length)+'/'+count+' caret workflows passed');
    assert.deepEqual(errors,[],'page errors');
    assert.deepEqual(failures,[],'failed boundaries');
  }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
