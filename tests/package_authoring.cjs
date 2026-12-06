// GOATEX_URL=http://127.0.0.1:8080 PLAYWRIGHT_MODULE=playwright node tests/package_authoring.cjs
// The hyperref case reads the downloaded PDF's actual link annotations with Poppler pdfinfo.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://127.0.0.1:8080/';
const timeout = Number(process.env.GOATEX_TEST_TIMEOUT || 60000);
const raw = String.raw;
const pt = 65536;
const make = (pre,body) => ['\\documentclass{article}',pre,'\\begin{document}',body,'\\end{document}'].join('\n');

async function until(page, description, read, accept) {
  const end = Date.now()+timeout;
  let last;
  do {
    last = await read();
    if (accept(last)) return last;
    await page.waitForTimeout(100);
  } while (Date.now()<end);
  throw Error('Timed out waiting for '+description+': '+JSON.stringify(last).slice(0,2000));
}
async function snapshot(page) {
  return page.evaluate(async () => {
    if (typeof LT==='undefined' || !LT.ready || !S.view || !PV.pages) return null;
    const words=[],rules=[],images=[],glyphs=[];
    for (let p=1;p<=PV.pages;p++) {
      const hash=PV.hashes[p]; if (!hash) return null;
      const pg=pageNow(hash) || await getPage(hash); if (!pg) return null;
      for (const w of pageWords(pg)) words.push({t:w.t,p,x:w.x0,y:w.v,color:w.ops[0]?.col});
      for (const op of pg.ops) {
        if (op.t==='g') glyphs.push(glyphInfo(pg.fonts[op.f],op.c)?.text || '');
        if (op.t==='r') rules.push({p,x:op.h,y:op.v,w:op.w,h:op.ht});
        if (op.t==='i') {
          const img=image(op);
          const m=op.m || [1,0,0,1];
          images.push({p,w:op.w*Math.hypot(m[0],m[1]),h:op.ht*Math.hypot(m[2],m[3]),
            natural:img.complete ? [img.naturalWidth,img.naturalHeight] : null});
        }
      }
    }
    return {error:LT.diagnostic || '',ink:glyphs.join('').replace(/\s/g,''),digits:words.map(w=>w.t).join(''),words,rules,images};
  });
}
function out(c,description,accept) {
  return until(c.page,description,()=>snapshot(c.page),s=>s && !s.error && accept(s));
}
const word = (s,t) => s.words.find(w=>w.t===t);
async function saved(c) {
  await until(c.page,'exact saved source',()=>c.page.evaluate(async ({id,source})=>{
    const file=await LP.readFile(id,'main.tex'), bytes=new TextEncoder().encode(source);
    return file?.length===bytes.length && bytes.every((b,i)=>file[i]===b);
  },{id:c.id,source:c.source}),matches=>matches===true);
}

// Place the mouse on the CodeMirror source, extend the selection with the
// keyboard and type the replacement through the browser's real input path.
async function replaceSource(c,before,after) {
  const {page}=c, at=c.source.indexOf(before);
  assert(at>=0 && c.source.indexOf(before,at+before.length)===-1,'unique source target '+before);
  await page.locator('#vsplit').click();
  const point=await page.evaluate(async pos=>{
    S.view.dispatch({effects:CM.EditorView.scrollIntoView(pos,{y:'center'})});
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const rect=S.view.coordsAtPos(pos);
    if (!rect) throw Error('Target source is outside the viewport');
    return [rect.left+.1,(rect.top+rect.bottom)/2];
  },at);
  await page.mouse.click(...point);
  assert.equal(await page.evaluate(()=>S.view.state.selection.main.head),at,'source caret starts on '+before);
  for (let i=0;i<before.length;i++) await page.keyboard.press('Shift+ArrowRight');
  assert.equal(await page.evaluate(()=>S.view.state.sliceDoc(S.view.state.selection.main.from,S.view.state.selection.main.to)),before);
  await page.keyboard.insertText(after);
  c.source=c.source.slice(0,at)+after+c.source.slice(at+before.length);
  assert.equal(await page.evaluate(()=>docText()),c.source);
  await saved(c);
}
async function insertOnPage(c,token,inside,letter) {
  const {page}=c, start=c.source.indexOf(token);
  assert(start>=0 && c.source.indexOf(token,start+1)===-1,'unique visible source '+token);
  await page.locator('#vdoc').click();
  const point=await page.evaluate(({token,inside})=>{
    const sc=document.querySelector('#pages');
    for(let p=1;p<=PV.pages;p++) {
      const pg=pageNow(PV.hashes[p]), w=pg && pageWords(pg).find(w=>w.t===token);
      if(!w) continue;
      const el=pgEl(p), k=el.clientWidth/pg.w, y=(w.y0+w.y1)*k/2;
      sc.scrollTop+=el.getBoundingClientRect().top+y-sc.getBoundingClientRect().top-sc.clientHeight/2;
      const r=el.getBoundingClientRect();return [r.left+w.nx[inside]*k,r.top+y];
    }
    throw Error('Missing rendered token '+token);
  },{token,inside});
  await page.mouse.click(...point);
  await page.waitForFunction(pos=>PV.caret?.offset===pos && !PV.caret.generated,start+inside,{timeout:3500});
  await page.keyboard.insertText(letter);
  c.source=c.source.slice(0,start+inside)+letter+c.source.slice(start+inside);
  await saved(c);
  const target=token.slice(0,inside)+letter+token.slice(inside);
  await out(c,'edited rendered word '+target,s=>word(s,target));
}
async function clickImage(page,index) {
  const point=await page.evaluate(index=>{
    const pg=pageNow(PV.hashes[1]), op=pg.ops.filter(o=>o.t==='i')[index];
    const [a,b,c,d,tx,ty]=op.m || [1,0,0,1,0,0];
    const x=op.h+op.w/2,y=op.v-op.ht/2,el=pgEl(1),scale=el.clientWidth/pg.w;
    const cx=(a*x+c*y+tx)*scale,cy=(b*x+d*y+ty)*scale,sc=document.querySelector('#pages');
    sc.scrollTop+=el.getBoundingClientRect().top+cy-sc.getBoundingClientRect().top-sc.clientHeight/2;
    const rect=el.getBoundingClientRect();
    return [rect.left+cx,rect.top+cy];
  },index);
  await page.mouse.click(...point);
}
async function reopened(c,verify) {
  await saved(c); await c.page.reload();
  await out(c,'the reopened document',verify);
  assert.equal(await c.page.evaluate(()=>docText()),c.source);
  await saved(c);
}

// Every supported siunitx field is clicked on its printed glyphs. The adjacent
// ordinary group intentionally has no source whitespace before its brace.
const fields = [
  ['Alpha',raw`\num[round-mode=places,round-precision=2]{12.3456}`,raw`\num[round-mode=places,round-precision=2]{18.9494}`,['18.95']],
  ['Beta',raw`\ang{10;20;30}`,raw`\ang{12;21;36}`,['12','21','36']],
  ['Gamma',raw`\unit{\metre}`,raw`\unit{\kilogram}`,['kg']],
  ['Delta',raw`\si{\second}`,raw`\si{\ampere}`,['A']],
  ['Epsilon',raw`\numlist{1;2}`,raw`\numlist{1;7}`,['1','7']],
  ['Zeta',raw`\numrange{2}{5}`,raw`\numrange{4}{8}`,['4','8']],
  ['Eta',raw`\qty[round-mode=places,round-precision=2]{3.42} {\metre}`,raw`\qty[round-mode=places,round-precision=2]{8.14} {\second}`,['8.14','s']],
  ['Theta',raw`\SI{4}[\$]{\metre}`,raw`\SI{9}[\$]{\gram}`,['$','9','g']],
  ['Iota',raw`\qtylist{2;3}{\second}`,raw`\qtylist{4;9}{\metre}`,['4','9','m']],
  ['Kappa',raw`\SIlist{1;3}{\gram}`,raw`\SIlist{1;6}{\metre}`,['1','6','m']],
  ['Lambda',raw`\qtyrange{3}{6}{\second}`,raw`\qtyrange{7}{9}{\gram}`,['7','9','g']],
  ['Mu',raw`\SIrange{2}{4}{\metre}`,raw`\SIrange{1}{5}{\second}`,['1','5','s']],
];
async function fieldEdit(c,row,old,next,parts) {
  const {page}=c;
  const point=await page.evaluate(({row,old})=>{
    const sc=document.querySelector('#pages');
    for(let p=1;p<=PV.pages;p++) {
      const pg=pageNow(PV.hashes[p]);
      if (!pg) continue;
      const words=pageWords(pg), marker=words.find(w=>w.t==='Row'+row), guard=words.find(w=>w.t==='Guard'+row);
      if (!marker || !guard) continue;
      const ops=pg.ops.filter(op=>op.t==='g' && op.X>marker.x1 && op.X<guard.x0 && Math.abs(op.Y-marker.v)<8*65536);
      const op=ops.at(-1);
      if (!op) throw Error('Missing typeset quantity between marker words: '+old);
      const fd=pg.fonts[op.f], g=glyphInfo(fd,op.c), el=pgEl(p), k=el.clientWidth/pg.w;
      const y=(op.Y-fd.size*op.sc*.25)*k;
      sc.scrollTop+=el.getBoundingClientRect().top+y-sc.getBoundingClientRect().top-sc.clientHeight/2;
      const r=el.getBoundingClientRect();
      return [r.left+(op.X+g.a*op.sc/2)*k,r.top+y];
    }
    throw Error('Missing row '+row);
  },{row,old});
  await page.mouse.click(...point);
  await page.waitForFunction(old=>PV.fb?.view?.textContent===old,old,{timeout:3500});
  await page.keyboard.press('Enter');
  const box=page.locator('.fbox textarea');
  assert.equal(await box.inputValue(),old,'full field and only its own arguments: '+row);
  await box.press('ControlOrMeta+a'); await page.keyboard.insertText(next); await box.press('Enter');
  const previous=c.source; c.source=previous.replace(old,next);
  const compiled=s=>{
    const left=s.ink.indexOf('Row'+row), right=s.ink.indexOf('Guard'+row,left);
    const value=s.ink.slice(left+3+row.length,right);
    return left>=0 && right>left && parts.every(p=>value.includes(p));
  };
  await saved(c); await out(c,'edited quantity '+row,compiled);
  if (row==='Alpha') {
    await page.keyboard.press('ControlOrMeta+z'); c.source=previous; await saved(c);
    await out(c,'undone rounded value',s=>s.ink.includes('RowAlpha12.35GuardAlpha'));
    await page.keyboard.press('ControlOrMeta+Shift+z'); c.source=previous.replace(old,next); await saved(c);
    await out(c,'redone rounded value',compiled);
  }
  return compiled;
}
const packages = [
  {
    name:'siunitx generated fields in Document',pre:raw`\usepackage{siunitx}`,
    body:fields.map(([name,field])=>'\\noindent Row'+name+' '+field+'{~Guard'+name+'}.\\par').join('\n'),
    async run(c) {
      await out(c,'all quantity rows compiled',s=>fields.every(([name])=>s.ink.includes('Guard'+name)));
      const checks=[];
      for (const field of fields) {
        try { checks.push(await fieldEdit(c,...field)); }
        catch(e) { throw Error(field[1]+' '+e.message); }
      }
      await reopened(c,s=>checks.every(check=>check(s)));
    },
  },
  {
    name:'graphicx dimensions and preserved aspect ratio',
    pre:raw`\usepackage{graphicx}`,
    files:{'calibration.png':'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg=='},
    body:raw`\begin{figure}[h]
\centering\includegraphics[width=10mm]{calibration.png}
\caption{Calibration}\end{figure}
Observer.`,
    async run(c) {
      const loaded=s=>s.images.length===1 && s.images[0].natural?.join(',')==='3,2';
      const first=await out(c,'decoded calibration image',loaded), a=first.images[0];
      assert(Math.abs(a.w/pt-10*72.27/25.4)<.2,'original physical width of image');
      await replaceSource(c,'10mm','24mm');
      const resized=s=>loaded(s) && Math.abs(s.images[0].w/a.w-2.4)<.02 && Math.abs(s.images[0].h/a.h-2.4)<.02;
      await out(c,'2.4 times wider and taller graphic',resized);
      await insertOnPage(c,'Calibration',3,'X');
      await reopened(c,s=>resized(s) && word(s,'CalXibration'));
    },
  },
  {
    name:'graphicx repeated filename across included files',
    pre:raw`\usepackage{graphicx}`,
    files:{
      'calibration.png':'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==',
      'other.tex':Buffer.from(raw`Foreign \includegraphics[width=14pt]{calibration.png} endforeign.`).toString('base64'),
    },
    body:raw`First \includegraphics[width=28pt]{calibration.png} afterfirst.

\input{other}`,
    async run(c) {
      const both=s=>s.images.length===2 && word(s,'endforeign');
      await out(c,'two independently sized images in two source files',both);
      await clickImage(c.page,1);
      await c.page.keyboard.press('Delete');
      assert.match(await c.page.locator('#pvnote').textContent(),/source.*image/i);
      await saved(c);
      await clickImage(c.page,0);
      const atom=raw`\includegraphics[width=28pt]{calibration.png}`;
      assert.equal(await c.page.evaluate(()=>docText().slice(...selRange())),atom);
      await c.page.keyboard.press('Delete');
      const original=c.source; c.source=original.replace(atom,'');
      await saved(c);
      await out(c,'only the included image remains',s=>s.images.length===1 && Math.abs(s.images[0].w/pt-14)<.15);
      await c.page.keyboard.press('Control+z');
      c.source=original;
      await reopened(c,both);
    },
  },
  {
    name:'graphicx image-only page with no glyphs',
    pre:raw`\usepackage{graphicx}\pagestyle{empty}`,
    files:{'calibration.png':'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg=='},
    body:raw`\includegraphics[width=180pt]{calibration.png}`,
    async run(c) {
      const loaded=width=>s=>s.images.length===1 && !s.ink && Math.abs(s.images[0].w/pt/width-1)<.005;
      await out(c,'large image on a page without glyphs',loaded(180));
      await clickImage(c.page,0);
      assert.equal(await c.page.evaluate(()=>docText().slice(...selRange())),this.body);
      await c.page.keyboard.press('Enter');
      const input=c.page.getByRole('textbox',{name:'LaTeX source'}), next=this.body.replace('180pt','140pt');
      assert.equal(await input.inputValue(),this.body);
      await input.press('Control+a'); await c.page.keyboard.insertText(next); await input.press('Enter');
      c.source=c.source.replace(this.body,next);
      await out(c,'rendered image width edited through its source box',loaded(140));
      await saved(c);
      await clickImage(c.page,0);
      await c.page.keyboard.press('Backspace');
      const original=c.source; c.source=original.replace(next,'');
      await saved(c);
      await c.page.keyboard.press('Control+z');
      c.source=original;
      await reopened(c,loaded(140));
    },
  },
  {
    name:'tabularx column reflow',
    pre:raw`\usepackage{tabularx}`,
    body:raw`\begin{tabularx}{.65\linewidth}{lXr}
Method & Description & Edgeword\\
Alpha & Narrow column wraps the descriptive text at its measured width. & Neon\\
\end{tabularx}`,
    async run(c) {
      const before=await out(c,'typeset flexible columns',s=>word(s,'Edgeword') && word(s,'Alpha'));
      const right=word(before,'Edgeword').x,left=word(before,'Method').x;
      await replaceSource(c,'.65','.85');
      const resized=s=>word(s,'Edgeword')?.x-right>40*pt && Math.abs(word(s,'Method').x-left)<pt;
      await out(c,'wider flexible column',resized);
      await insertOnPage(c,'descriptive',4,'X');
      await reopened(c,s=>resized(s) && word(s,'descXriptive'));
    },
  },
  {
    name:'siunitx numerical rounding',
    pre:raw`\usepackage{siunitx}
\sisetup{round-mode=places,round-precision=2}`,
    body:raw`Reading \num{12.3456}. Units \SI{2}{\metre\per\second}. Summarytext.`,
    async run(c) {
      await out(c,'reading rounded to two decimal places',s=>s.ink.includes('Reading12.35'));
      await replaceSource(c,'precision=2','precision=3');
      await out(c,'reading rounded to three decimal places',s=>s.ink.includes('Reading12.346'));
      await replaceSource(c,'12.3456','18.9494');
      const final=s=>s.ink.includes('Reading18.949') && s.ink.includes('Units2');
      await out(c,'new three-place reading',final);
      await insertOnPage(c,'Summarytext',3,'X');
      await reopened(c,s=>final(s) && word(s,'SumXmarytext'));
    },
  },
  {
    name:'geometry and setspace',
    pre:raw`\usepackage[a4paper,left=20mm,right=20mm]{geometry}
\usepackage{setspace}
\setstretch{1.00}`,body:raw`\noindent Marginword\\
Secondline\\
Thirdline.`,
    async run(c) {
      const before=await out(c,'three line baselines',s=>word(s,'Thirdline'));
      const original=word(before,'Marginword'), spacing=word(before,'Thirdline').y-word(before,'Secondline').y;
      await replaceSource(c,'left=20mm','left=35mm');
      const moved=s=>word(s,'Marginword') && Math.abs((word(s,'Marginword').x-original.x)/pt-15*72.27/25.4)<.2;
      await out(c,'15 mm margin change',moved);
      await replaceSource(c,'1.00','1.50');
      const spaced=s=>moved(s) && Math.abs((word(s,'Thirdline').y-word(s,'Secondline').y)/spacing-1.5)<.02;
      await out(c,'one-and-a-half line spacing',spaced);
      await insertOnPage(c,'Secondline',3,'X');
      await reopened(c,s=>moved(s) && word(s,'SecXondline') && Math.abs((word(s,'Thirdline').y-word(s,'SecXondline').y)/spacing-1.5)<.02);
    },
  },
  {
    name:'booktabs rule extent and row spacing',
    pre:raw`\usepackage{booktabs}`,
    body:raw`\begin{tabular}{lll}
\toprule
Treatment & Pressure & Sample\\
\cmidrule(lr){1-1}
Baseline & Mercury & Cranberry\\
\addlinespace[2pt]
Followup & Neon & Strawberry\\
\bottomrule
\end{tabular}`,
    async run(c) {
      const before=await out(c,'three booktabs rules',s=>s.rules.length===3 && word(s,'Followup'));
      const mid=s=>s.rules.slice().sort((a,b)=>a.y-b.y)[1];
      const width=mid(before).w, separation=word(before,'Followup').y-word(before,'Baseline').y;
      await replaceSource(c,'1-1','1-2');
      const wider=s=>s.rules.length===3 && mid(s).w>width+20*pt;
      await out(c,'midrule spanning two columns',wider);
      await replaceSource(c,'2pt','14pt');
      const spaced=s=>wider(s) && Math.abs((word(s,'Followup').y-word(s,'Baseline').y-separation)/pt-12)<.2;
      await out(c,'12 pt extra row space',spaced);
      await insertOnPage(c,'Mercury',3,'X');
      await reopened(c,s=>spaced(s) && word(s,'MerXcury') && word(s,'Strawberry'));
    },
  },
  {
    name:'hyperref link target and xcolor ink',
    pre:raw`\usepackage{xcolor}\usepackage{hyperref}`,
    body:raw`See \href{https://example.org/old-paper}{Paperlink}.
\textcolor{red}{Chromatic}.`,
    async run(c) {
      await out(c,'red ink',s=>word(s,'Chromatic')?.color==='rgb(255,0,0)');
      await replaceSource(c,'old-paper','new-paper');
      await replaceSource(c,'{red}','{blue}');
      const blue=s=>word(s,'Chromatic')?.color==='rgb(0,0,255)';
      await out(c,'blue ink',blue);
      await insertOnPage(c,'Paperlink',4,'X');
      await reopened(c,s=>blue(s) && word(s,'PapeXrlink'));
      const pending=c.page.waitForEvent('download',{timeout});
      await c.page.locator('#pdfl').click();
      const pdf=await pending, path=await pdf.path();
      const urls=execFileSync(process.env.PDFINFO || 'pdfinfo',['-url',path],{encoding:'utf8'});
      assert.match(urls,/https:\/\/example\.org\/new-paper/);
      assert(!urls.includes('old-paper'),'the exported link no longer points to the old URI');
    },
  },
  {
    name:'authblk affiliations and abstract heading',
    pre:raw`\usepackage{authblk}
\renewcommand{\abstractname}{Overview}
\title{Measurement}
\author[1]{Ada Atlas}
\author[2]{Bob Baker}
\affil[1]{Delta Institute}
\affil[2]{Gamma Institute}
\date{}`,body:raw`\maketitle
\begin{abstract}Methodology.\end{abstract}`,
    async run(c) {
      await out(c,'two authors with distinct affiliation numbers',s=>s.digits.includes('AdaAtlas1') && s.digits.includes('BobBaker2'));
      await replaceSource(c,'[1]{Ada','[2]{Ada');
      const numbered=s=>s.digits.includes('AdaAtlas2') && s.digits.includes('BobBaker2');
      await out(c,'both authors assigned to the second institution',numbered);
      await replaceSource(c,'Overview','Summary');
      await out(c,'renamed abstract heading',s=>numbered(s) && word(s,'Summary') && !word(s,'Overview'));
      await insertOnPage(c,'Gamma',3,'X');
      await insertOnPage(c,'Methodology',4,'X');
      await reopened(c,s=>numbered(s) && s.digits.includes('2GamXmaInstitute') && s.digits.includes('1DeltaInstitute') && word(s,'Summary') && word(s,'MethXodology'));
    },
  },
  {
    name:'enumitem marker style and list indent',
    pre:raw`\usepackage{enumitem}
\setlist[enumerate]{label=\alph*),leftmargin=34pt}`,
    body:raw`\noindent Anchortext.
\begin{enumerate}
\item Deltaentry
\item Gammaentry
\end{enumerate}
Tailword.`,
    async run(c) {
      const before=await out(c,'lowercase list markers',s=>s.digits.includes('aDeltaentrybGammaentry'));
      const x=word(before,'Deltaentry').x, margin=word(before,'Anchortext').x;
      await replaceSource(c,'34pt','54pt');
      await replaceSource(c,'\\alph*','\\Alph*');
      const styled=s=>s.digits.includes('ADeltaentryBGammaentry') && Math.abs((word(s,'Deltaentry').x-x)/pt-20)<.2 && word(s,'Anchortext').x===margin;
      await out(c,'upper-case labels and a 20 pt deeper indent',styled);
      await insertOnPage(c,'Gammaentry',3,'X');
      await reopened(c,s=>s.digits.includes('ADeltaentryBGamXmaentry') && Math.abs((word(s,'Deltaentry').x-x)/pt-20)<.2 && word(s,'Tailword'));
    },
  },
];
(async()=>{
  const browser=await chromium.launch();let failed=0;
  try {
    const selected=packages.filter(q=>!process.env.GOATEX_CASE || q.name.includes(process.env.GOATEX_CASE));
    assert(selected.length,'GOATEX_CASE did not match a package workflow');
    for(const q of selected) {
      const page=await browser.newPage({viewport:{width:1440,height:950},acceptDownloads:true});
      const errors=[];page.on('pageerror',e=>errors.push(e.message));
      try {
        await page.goto(url);await page.locator('#main > .page').waitFor();
        const source=make(q.pre,q.body);
        const id=await page.evaluate(async({source,files})=>{
          const inputs=[{path:'main.tex',data:new TextEncoder().encode(source)}];
          for (const [path,b64] of Object.entries(files)) inputs.push({path,data:Uint8Array.from(atob(b64),s=>s.charCodeAt(0))});
          const id=await LP.create('Scientific package test',inputs);
          go('local:'+id,'main.tex');return id;
        },{source,files:q.files || {}});
        await q.run({page,id,source});
        assert.deepEqual(errors,[]);
        console.log('PASS '+q.name);
      } catch(e) {failed++;console.error('FAIL '+q.name+' '+e.stack);}
      finally {await page.close();}
    }
  } finally {await browser.close();}
  if(failed) process.exitCode=1;
})().catch(err=>{console.error(err);process.exitCode=1;});
