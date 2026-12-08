// Run against an editor with the browser TeX engine. Each case uses a private,
// temporary browser context and saves only to its own IndexedDB project.
// GOATEX_URL=http://127.0.0.1:8080 PLAYWRIGHT_MODULE=playwright node tests/latex_authoring.cjs
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://127.0.0.1:8080/';
const timeout = Number(process.env.GOATEX_TEST_TIMEOUT || 45000);
const raw = String.raw;
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==';
const cases = [
  {
    name:'undefined command recovery in Split',
    body:raw`A \textbf{Recoveredtext}.`,words:['Recoveredtext'],recover:true,
  },
  {
    name:'native heading and list creation',
    body:'Headingword\n\nListword\n\nTailword.',
    words:['Headingword','Listword','Tailword'],native:true,
  },
  {
    name:'book parts, chapters and page styles',cls:'book',
    body:raw`\frontmatter\chapter*{Preface}Introductory text.
\mainmatter\part{Foundation}\chapter{Chaptername}\section*{Unnumbered}
\subparagraph{Details} Readable.
\backmatter\chapter{Afterword}\pagestyle{plain}\thispagestyle{empty}Closing.`,
    words:['Preface','Introductorytext','Foundation','Chaptername','Unnumbered','Details','Readable','Afterword','Closing'],
  },
  {
    name:'presentation frames, blocks and overlays',cls:'beamer',
    body:raw`\begin{frame}{Firstslide}
\begin{block}{Panelheading}Panelbody\end{block}
\pause Revealed.\end{frame}
\begin{frame}\frametitle{Secondslide}Lastslide.\end{frame}`,
    words:['Firstslide','Panelheading','Panelbody','Revealed','Secondslide','Lastslide'],pages:3,
  },
  {
    name: 'front matter and section hierarchy',
    pre: raw`\title{Proof ledger}\author{Ada North}\date{April}\setcounter{tocdepth}{3}`,
    body: raw`\maketitle\begin{abstract}Summary.\end{abstract}
\tableofcontents
\section{First}\label{sec:first}\subsection{Second}\subsubsection{Third}
\paragraph{Fourth} Editablehere. \ref{sec:first}\appendix\section{Last}`,
    words: ['Proofledger','AdaNorth','April','Summary','Contents','First','Second','Third','Fourth','Last'],
    visual: 'Editablehere',
  },
  {
    name: 'formatting, typefaces, sizes and accents',
    body: raw`\textbf{Bold} \textit{Italic} \emph{Nested \textbf{Editablehere}}
\underline{Underlined} \texttt{Monospaced} \textsf{Sans} \textrm{Roman}
\textsc{Capitals} {\small Tiny} {\large Larger} {\itshape Slant} {\bfseries Heavy}
Caf\'{e}, Stra\ss{}e, na\"{\i}ve.`,
    typography:true,
    words: ['Bold','Italic','NestedEditablehere','Underlined','Monospaced','Sans','Roman','Capitals','Tiny','Larger','Slant','Heavy','Straße'],
    visual:'Editablehere',
  },
  {
    name:'lists, quotes, footnotes and literal text',
    body:raw`\begin{itemize}\item Alpha \begin{enumerate}\item Beta\end{enumerate}\item Gamma\end{itemize}
\begin{description}\item[Term] Definition\end{description}
\begin{quote}Quotation\end{quote}\begin{quotation}Long quotation.\end{quotation}
\begin{center}Centered\end{center}
\begin{verbatim}
literal text
\end{verbatim}
\verb|inline| paragraph\footnote{Notebody}.`,
    words:['Alpha','Beta','Gamma','TermDefinition','Quotation','Longquotation','Centered','literaltext','inline','Notebody'],
    visual:'Gamma',
  },
  {
    name:'tables, rows, columns and floats',
    pre:raw`\usepackage{booktabs}`,
    body:raw`\begin{table}[ht]\centering
\begin{tabular}{l|r}\hline Header & Value\\\hline
Cell & Editablehere\\\cline{1-2}\multicolumn{2}{c}{Across}\\\hline
\end{tabular}
\begin{tabular}{lr}\toprule Planet & Moons\\\midrule Earth & One\\\bottomrule\end{tabular}
\caption{Tablecaption}\label{tab:values}\end{table}
Table~\ref{tab:values}.`,
    words:['HeaderValue','CellEditablehere','Across','PlanetMoons','EarthOne','Tablecaption','Table1'],visual:'Editablehere',
  },
  {
    name:'figures, captions, graphics and cross-references',
    pre:raw`\usepackage{graphicx}\graphicspath{{art/}}`,
    files:{'art/pixel.png':{base64:png}},
    body:raw`\begin{figure}[ht]\centering
\includegraphics[width=1cm]{pixel.png}
\caption{Editablehere}\label{fig:pixel}\end{figure}
Figure~\ref{fig:pixel} on page~\pageref{fig:pixel}.`,
    words:['Editablehere','Figure1onpage1'],graphic:true,visual:'Editablehere',
  },
  {
    name:'links, URLs, bibliography and citations',
    pre:raw`\usepackage{hyperref}`,
    body:raw`\href{https://example.org/paper}{Linkedpaper} and \url{https://example.org}.
See \cite{atlas} and \cite{atlas,beta}.
\begin{thebibliography}{99}
\bibitem{atlas} Alpha Author, Atlas.
\bibitem{beta} Beta Author, Observations.
\end{thebibliography}`,
    words:['Linkedpaper','example','References','AlphaAuthor','BetaAuthor','Observations'],
    contains:['[1]','[1,2]'],
  },
  {
    name:'external BibTeX database and bibliography style',
    files:{'refs.bib':'@article{atlas, author={Ada North}, title={Measured flux}, journal={Sky}, year={2020}}'},
    body:raw`See \cite{atlas}.\bibliographystyle{plain}\bibliography{refs}`,
    words:['References','North','Measuredflux','Sky','2020'],contains:['[1]'],
  },
  {
    name:'paragraphs, breaks, spacing, boxes and reserved characters',
    body:raw`\noindent First\quad Middle\qquad Last.\par
Next\hspace{1em}line\\Forced\newline Again.\vspace{2pt}
\fbox{Boxed} \mbox{Unbroken} \rule{6pt}{1pt}
\% \# \& \_ \$ \{ \} \textbackslash{}.
\newpage Secondpage.`,
    words:['FirstMiddleLast','Nextline','Forced','Again','BoxedUnbroken','Secondpage'],pages:2,
    contains:['%','#','&','$'],
  },
  {
    name:'multifile project, new commands and environments',
    pre:raw`\newcommand{\planet}[1]{Orbital #1}
\renewcommand{\planet}[1]{Revised #1}
\providecommand{\mission}{Mission}
\newenvironment{observation}{\begin{quote}Observation }{\end{quote}}
\newtheorem{claim}{Claim}`,
    files:{'child.tex':raw`\begin{observation}\planet{Venus} \mission{}\end{observation}
\begin{claim}Known fact.\end{claim}`,'part.tex':'Included body.'},
    body:raw`\input{child}\include{part}`,
    words:['ObservationRevisedVenusMission','Claim','Knownfact','Includedbody'],
  },
];
const template = c => ['\\documentclass{'+(c.cls || 'article')+'}', c.pre || '', '\\begin{document}', c.body, '\\end{document}'].join('\n');

async function until(page, check, argument, description) {
  const end=Date.now()+timeout;
  do {
    if (await page.evaluate(check,argument)) return;
    await page.waitForTimeout(100);
  } while (Date.now()<end);
  throw Error('Timed out waiting for '+description);
}
async function visibleDocument(page, spec) {
  // Assert what TeX drew, including the digits it resolved, instead of checking
  // source tokens or the existence of an old canvas.
  await until(page, async ({words,contains,pages,graphic}) => {
    if (typeof S==='undefined' || !S.view || !LT.ready || PV.pages < (pages || 1)) return false;
    const glyphs = [], wordsOnPages = [];
    let images = 0;
    for (let p = 1; p <= PV.pages; p++) {
      const hash=PV.hashes[p]; if (!hash) return false;
      const pg = pageNow(hash) || await getPage(hash);
      if (!pg) return false;
      wordsOnPages.push(...pageWords(pg).map(w => w.t));
      if (graphic) images += (pg.imgs || []).filter(op=>{
        const img=image(op); return img.complete && img.naturalWidth===3 && img.naturalHeight===2;
      }).length;
      for (const op of pg.ops) {
        if (op.t === 'g') glyphs.push(glyphInfo(pg.fonts[op.f], op.c)?.text || '');
      }
    }
    const ink = glyphs.join('').replace(/\s/g,'');
    const text = wordsOnPages.join('').toLowerCase();
    return words.every(w => text.includes(w.toLowerCase())) &&
      (contains || []).every(s => ink.includes(s)) && (!graphic || images > 0);
  }, spec,'rendered output for '+(spec.name || spec.words.join(', ')));
}

async function persisted(page,id,expected) {
  await until(page, async ({id,expected}) => {
    const file=await LP.readFile(id,'main.tex'), bytes=new TextEncoder().encode(expected);
    return file?.length===bytes.length && bytes.every((b,i)=>file[i]===b);
  },{id,expected},'IndexedDB to contain the exact edited source');
}

async function markedWord(page, word) {
  // The actual mouse click and edit go through the public visual editor.
  const point=await page.evaluate(word=>{
    for(let n=1;n<=PV.pages;n++){
      const pg=pageNow(PV.hashes[n]), w=pg && pageWords(pg).find(w=>w.t === word);
      if(!w) continue;
      const el=pgEl(n), sc=document.querySelector('#pages'), k=el.clientWidth/pg.w;
      const middle=el.getBoundingClientRect().top+(w.y0+w.y1)*k/2;
      sc.scrollTop += middle - (sc.getBoundingClientRect().top+sc.clientHeight/2);
      const r=el.getBoundingClientRect();
      return {x:r.left+(w.x0+w.x1)*k/2,y:r.top+(w.y0+w.y1)*k/2};
    }
    throw Error('Rendered word is missing: '+word);
  },word);
  await page.mouse.click(point.x,point.y);
  return point;
}

async function runCase(browser,c) {
  const page=await browser.newPage({viewport:{width:1280,height:950}});
  const errors=[];
  let phase='open';
  page.on('pageerror', e=>errors.push(e.message));
  try {
    await page.goto(url);
    await page.locator('#main > .page').waitFor({state:'visible',timeout});
    const seed=template({body:'Initialseed.'}), source=template(c);
    const id=await page.evaluate(async ({seed,files})=>{
      const enc=new TextEncoder(), paths=[{path:'main.tex',data:enc.encode(seed)}];
      for(const [path,value] of Object.entries(files))
        paths.push({path,data:typeof value === 'string'?enc.encode(value):Uint8Array.from(atob(value.base64),c=>c.charCodeAt(0))});
      const id=await LP.create('Command workflow check',paths);
      go('local:'+id,'main.tex'); return id;
    },{seed,files:c.files || {}});
    await visibleDocument(page,{words:['Initialseed']});
    await page.locator('#vsplit').click();
    const enterSource=async value=>{
      const editor=await page.evaluateHandle(()=>S.view.contentDOM);
      await editor.asElement().focus();
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.insertText(value);
      await editor.dispose();
    };
    if(c.recover) {
      phase='observe invalid source';
      await page.evaluate(()=>{
        window.testTexRuns=[];
        LT.w.addEventListener('message',event=>{
          if(event.data.type==='done') window.testTexRuns.push({code:event.data.status,run:event.data.run});
        });
      });
      const invalid=source.replace('\\textbf{Recoveredtext}','\\undefinedGoatexCommand{Invalidtext}');
      await enterSource(invalid);
      await persisted(page,id,invalid);
      await page.waitForFunction(()=>window.testTexRuns.some(r=>r.code>0),undefined,{timeout});
      const result=await page.evaluate(()=>new Promise(resolve=>{
        const worker=LT.w;
        const listener=({data})=>{
          if(data.type!=='log') return;
          worker.removeEventListener('message',listener);
          resolve({log:data.text,status:document.querySelector('#pstat').textContent});
        };
        worker.addEventListener('message',listener); worker.postMessage({type:'log'});
      }));
      assert.match(result.log,/Undefined control sequence/);
      assert.equal(result.status,'TeX error · Undefined control sequence.','visible TeX diagnostic');
    }
    await enterSource(source);
    phase='inspect newly typed source';
    assert.equal(await page.evaluate(()=>docText()),source,'source entered through Split view');
    phase='save'; await persisted(page,id,source);
    await page.locator('#vdoc').click();
    phase='render saved source'; await visibleDocument(page,c);
    if(c.recover) await page.waitForFunction(()=>window.testTexRuns.at(-1)?.code===0 && /^complete/.test(document.querySelector('#pstat').textContent),undefined,{timeout});
    if(c.typography) {
      const fonts=await page.evaluate(()=>{
        const pg=pageNow(PV.hashes[1]), ws=pageWords(pg);
        const font=name=>pg.fonts[ws.find(w=>w.t===name).f];
        return Object.fromEntries(['Bold','Italic','Nested','Editablehere','Roman','Sans','Monospaced','Tiny','Larger'].map(w=>[w,{face:font(w).base,size:font(w).size}]));
      });
      assert.notEqual(fonts.Bold.face,fonts.Roman.face);
      assert.notEqual(fonts.Italic.face,fonts.Roman.face);
      assert.notEqual(fonts.Nested.face,fonts.Editablehere.face);
      assert.notEqual(fonts.Monospaced.face,fonts.Roman.face);
      assert.notEqual(fonts.Sans.face,fonts.Roman.face);
      assert(fonts.Tiny.size<fonts.Roman.size && fonts.Roman.size<fonts.Larger.size);
    }
    if(c.native) {
      const menu=async(word,action)=>{
        const point=await markedWord(page,word);
        await page.mouse.click(point.x,point.y,{button:'right'});
        // (a reference, an equation, a list: in the Insert submenu)
        if(['ref','eq','ul','ol'].includes(action)) await page.locator('#pvmenu [data-a="insert"]:not(.off)').click({timeout:3000});
        await page.locator('#pvmenu [data-a="'+action+'"]:not(.off)').click({timeout:3000});
      };
      await menu('Headingword','style1');
      await page.waitForFunction(()=>docText().includes('\\section{Headingword}'));
      await visibleDocument(page,{words:['1Headingword']});
      await menu('Listword','ol');
      await page.waitForFunction(()=>docText().includes('\\begin{enumerate}') && docText().includes('\\item Listword'));
      await visibleDocument(page,{words:['1Listword']});
      await markedWord(page,'Listword');
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await page.keyboard.insertText('Newitem');
      await page.waitForFunction(()=>/\\item Listword\s+\\item Newitem/.test(docText()));
      await visibleDocument(page,{words:['2Newitem']});
      const saved=await page.evaluate(()=>docText());
      await persisted(page,id,saved);
      await page.reload();
      await visibleDocument(page,{words:['1Headingword','1Listword','2Newitem','Tailword']});
      assert.equal(await page.evaluate(()=>docText()),saved);
      await persisted(page,id,saved);
    } else if(c.visual) {
      await markedWord(page,c.visual);
      const start=source.indexOf(c.visual);
      await page.waitForFunction(({start,len})=>PV.caret && PV.caret.offset>start && PV.caret.offset<start+len,
        {start,len:c.visual.length},{timeout:3000});
      const at=await page.evaluate(()=>PV.caret.offset);
      const changed=source.slice(0,at)+'z'+source.slice(at);
      await page.keyboard.insertText('z');
      await persisted(page,id,changed);
      const token=changed.slice(start,start+c.visual.length+1);
      await visibleDocument(page,{words:[token]});
      await page.reload();
      await visibleDocument(page,{words:[token]});
      assert.equal(await page.evaluate(()=>docText()),changed,'visual edit kept its surrounding LaTeX across reload');
      await persisted(page,id,changed);
    } else {
      phase='reload'; await page.reload();
      await visibleDocument(page,c);
      phase='inspect reloaded source';
      assert.equal(await page.evaluate(()=>docText()),source,'source edit survived reload');
      await persisted(page,id,source);
    }
    assert.deepEqual(errors,[],'browser errors');
  } catch(e) {
    const diag=await page.evaluate(()=>({status:document.querySelector('#pstat')?.textContent,pages:PV.pages,caret:PV.caret?.offset,near:S.view && docText().slice((PV.caret?.offset||0)-15,(PV.caret?.offset||0)+15),
      words:Array.from({length:PV.pages},(_,i)=>{const pg=pageNow(PV.hashes[i+1]);return pg && pageWords(pg).map(w=>w.t).join(' ');}),
      images:Array.from({length:PV.pages},(_,i)=>pageNow(PV.hashes[i+1])?.imgs?.length)})).catch(()=>null);
    throw Error(phase+' at '+page.url()+': '+e.message+' '+JSON.stringify({diag,errors}));
  } finally {await page.close();}
}
(async()=>{
  const browser=await chromium.launch();
  let failures=0;
  try {
    const selected=cases.filter(c=>!process.env.GOATEX_CASE || c.name.includes(process.env.GOATEX_CASE));
    assert(selected.length,'GOATEX_CASE did not match a workflow');
    for(const c of selected) {
      const exercised=template(c).concat(...Object.values(c.files || {}).filter(v=>typeof v==='string'),c.native?'\\section{}\\begin{enumerate}\\item\\end{enumerate}':'');
      const commands=[...new Set(exercised.match(/\\(?:[A-Za-z]+|.)/g))];
      try {await runCase(browser,c); console.log(JSON.stringify({pass:true,workflow:c.name,commands,environments:[...new Set(Array.from(exercised.matchAll(/\\begin\{([^}]+)\}/g),m=>m[1]))],visual:c.visual || c.native || false}));}
      catch(e) {failures++;console.error(JSON.stringify({pass:false,workflow:c.name,error:e.message}));}
    }
  } finally {await browser.close();}
  if(failures) process.exitCode=1;
})().catch(err=>{console.error(err);process.exitCode=1;});
