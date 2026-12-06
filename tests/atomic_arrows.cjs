const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const source=String.raw`\documentclass{article}
\usepackage{amsmath,amssymb}
\begin{document}
Startpoint.

Alphabefore $x+1$ Alphaafter.

Hiddenbefore \iffalse $hidden$ \fi $v$ Hiddenafter.

Betabefore \( \frac{a}{b} + \sqrt{x^2+y^2} \) Betaafter.

Gammabefore.

\begin{equation}\label{eq:long}
\sum_{n=1}^{N} \frac{a_n}{1+n^2} = \int_0^1 x^2 \,dx
\end{equation}

Gammaafter.

Deltabefore. See \ref{eq:long}, \LaTeX{} and \cite{ref}. Deltaafter.

Epsilonbefore.

$\sim$

Epsilonafter.

Zetabefore.

\begin{align*}
a&=b+c\\
x&=\frac{y}{z}
\end{align*}

Zetaafter.

Adjacentbefore \(x\)\(y\) Adjacentafter.

\begin{thebibliography}{1}
\bibitem{ref} Work.
\end{thebibliography}
\end{document}`;
// Click just inside the first or last glyph, so native hit testing establishes the caret.
async function clickWord(page,word,edge) {
  const point=await page.evaluate(([word,edge])=>{
    const rendered=pageNow(PV.hashes[1]), item=pageWords(rendered).find(w=>w.t===word);
    if (!item) throw Error('Missing rendered word '+word);
    const scale=pageScale(1), el=pgEl(1), scroller=document.querySelector('#pages');
    const y=(item.y0+item.y1)*scale/2;
    scroller.scrollTop+=el.getBoundingClientRect().top + y - scroller.getBoundingClientRect().top - scroller.clientHeight/2;
    const rect=el.getBoundingClientRect(), xs=item.nx;
    const x=edge==='left' ? xs[0]+.1*(xs[1]-xs[0]) : xs.at(-1)-.1*(xs.at(-1)-xs.at(-2));
    return [rect.left+x*scale,rect.top+y];
  },[word,edge]);
  await page.mouse.click(...point);
  await page.waitForFunction(()=>PV.caret && PV.cd && document.activeElement?.id==='pkb');
}

const left='ArrowLeft', right='ArrowRight', up='ArrowUp', down='ArrowDown';
function span(token) {
  const start = source.indexOf(token);
  assert.notEqual(start,-1,token);
  return [start,start+token.length];
}
async function cursor(page) {
  return page.evaluate(()=>({offset:PV.caret.offset,selection:selRange(),focus:document.activeElement?.id,
    popup:PV.fb?.view?.textContent ?? null,page:PV.cd?.p}));
}
async function press(page,key,offset,selection=null) {
  await page.keyboard.press(key);
  try {
    await page.waitForFunction(([o,r])=>PV.caret?.offset===o && JSON.stringify(selRange())===JSON.stringify(r)
      && document.activeElement?.id==='pkb',[offset,selection],{timeout:2500});
  } catch(e) { throw Error(key+' expected '+JSON.stringify([offset,selection])+' got '+JSON.stringify(await cursor(page))); }
}
async function bounds(page,word,edge,atom,dir) {
  const [a,b]=span(atom), forward=dir===right;
  await clickWord(page,word,edge);
  const target=forward?b:a;
  await press(page,dir,target,[a,b]);
  await page.waitForFunction(()=>PV.fb?.view && !PV.fb.editing);
  await press(page,dir,target);
  await page.waitForFunction(()=>!PV.fb?.view);
}
async function scenario(browser,mode) {
  const page=await browser.newPage({viewport:{width:1250,height:940}}), errors=[];
  try {
    const passed=msg=>console.log('PASS',mode,msg);
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(process.env.GOATEX_URL||'http://localhost:8000');
    await page.evaluate(async src=>{
      const id=await LP.create('Equation arrow audit',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');
    },source);
    await page.waitForFunction(src=>LT.ready && LT.coldDone && docText()===src &&
      PV.srct[1]?.text===src && pageNow(PV.hashes[1]),source,{timeout:120000});

    if (mode==='Split') {
      await page.locator('#vsplit').click();
      await page.waitForFunction(()=>mode()==='split' && pgEl(1)?.clientWidth>0);
    }
    await bounds(page,'Alphabefore','right','$x+1$',right);
    await bounds(page,'Alphaafter','left','$x+1$',left);
    await bounds(page,'Hiddenbefore','right','$v$',right);
    passed('inline equation from prose in both directions, including after unprinted math');

    const fraction=String.raw`\( \frac{a}{b} + \sqrt{x^2+y^2} \)`;
    await bounds(page,'Betaafter','left',fraction,left);
    await clickWord(page,'Betaafter','left');
    const [fa,fb]=span(fraction);
    await press(page,left,fa,[fa,fb]);
    await page.keyboard.press('Enter');
    const editor=page.locator('.fbox.editing textarea');
    await editor.waitFor();
    assert.equal(await editor.inputValue(),fraction.slice(2,-2));
    await editor.press('Home');
    await editor.press('ArrowRight');
    assert.equal(await editor.evaluate(el=>el.selectionStart),1);
    await editor.press('Escape');
    await press(page,right,fb);
    passed('character movement in the source box and exit to prose');

    await clickWord(page,'Alphabefore','right');
    const start=(await cursor(page)).offset,[a,b]=span('$x+1$');
    await press(page,'Shift+ArrowRight',b,[start,b]);
    await press(page,'Shift+ArrowLeft',a,[start,a]);
    await press(page,'Shift+ArrowLeft',start);
    passed('Shift selection extends and retracts across the complete source');

    const [x0,x1]=span(String.raw`\(x\)`), [y0,y1]=span(String.raw`\(y\)`);
    assert.equal(x1,y0);
    await clickWord(page,'Adjacentbefore','right');
    await press(page,right,x1,[x0,x1]); await press(page,right,x1);
    await press(page,right,y1,[y0,y1]); await press(page,right,y1);
    await clickWord(page,'Adjacentafter','left');
    await press(page,left,y0,[y0,y1]); await press(page,left,y0);
    await press(page,left,x0,[x0,x1]); await press(page,left,x0);
    passed('adjacent formulas share an exterior and are each reachable');

    const display=source.slice(source.indexOf(String.raw`\begin{equation}`),source.indexOf(String.raw`\end{equation}`)+String.raw`\end{equation}`.length);
    const [d0,d1]=span(display);
    await clickWord(page,'Gammabefore','right');
    await press(page,right,source.indexOf('Gammabefore.')+'Gammabefore.'.length);
    await press(page,right,d1,[d0,d1]); await press(page,right,d1);
    await clickWord(page,'Gammaafter','right');
    await press(page,up,d0,[d0,d1]);
    await page.keyboard.press(up);
    await page.waitForFunction(([a,b])=>PV.caret.offset>=a && PV.caret.offset<=b && !selRange(),span('Gammabefore.'));
    passed('long numbered display reached and left from neighboring paragraphs');

    const align=source.slice(source.indexOf(String.raw`\begin{align*}`),source.indexOf(String.raw`\end{align*}`)+String.raw`\end{align*}`.length);
    const [m0,m1]=span(align);
    await clickWord(page,'Zetabefore','right');
    await press(page,down,m1,[m0,m1]);
    await page.keyboard.press(down);
    await page.waitForFunction(([a,b])=>PV.caret.offset>=a && PV.caret.offset<=b && !selRange(),span('Zetaafter.'));
    await press(page,up,m0,[m0,m1]);
    await page.keyboard.press(up);
    await page.waitForFunction(([a,b])=>PV.caret.offset>=a && PV.caret.offset<=b && !selRange(),span('Zetabefore.'));
    passed('multiline align crossed vertically in both directions');

    const fields=[String.raw`\ref{eq:long}`,String.raw`\LaTeX{}`,String.raw`\cite{ref}`].map(span);
    for(const dir of [right,left]) {
      const forward=dir===right, from=forward?'Deltabefore':'Deltaafter', to=forward?'Deltaafter':'Deltabefore';
      await clickWord(page,from,forward?'right':'left');
      const [limitStart,limitEnd]=span(to), reached=new Set();
      for(let i=0;i<80;i++) {
        const previous=await cursor(page);
        if(previous.offset>=limitStart && previous.offset<=limitEnd) break;
        await page.keyboard.press(dir);
        await page.waitForFunction(old=>PV.caret.offset!==old.offset||JSON.stringify(selRange())!==JSON.stringify(old.selection),previous,{timeout:2500});
        const current=await cursor(page);
        assert.equal(current.focus,'pkb'); assert.equal(current.page,1);
        for(const [a,b] of fields) {
          assert(current.offset<=a || current.offset>=b,'landed inside '+source.slice(a,b));
          if(current.offset===a || current.offset===b) reached.add(a);
        }
      }
      const c=await cursor(page);
      assert(c.offset>=limitStart && c.offset<=limitEnd,'failed to reach '+to);
      assert.equal(reached.size,fields.length);
    }
    passed('reference, citation and text command crossings in both directions');
    assert.equal(await page.evaluate(()=>docText()),source);
    assert.deepEqual(errors,[]);
  } finally { await page.close(); }
}
async function lineEdgesAndBodyGuards(browser,mode) {
  const src=[
    '\\documentclass{article}',
    '% Example opener: \\begin{document}',
    '\\usepackage{amsmath}',
    '\\begin{document}',
    '\\section{Edge}\\label{sec:e}',
    'Tight($x+1$)after.',
    '',
    'Period $x+1$. Nextword.',
    '',
    '$m+n$ trailing text here.',
    '',
    'Leading text here $p+q$',
    '',
    '\\(a+b\\) trailing paren math.',
    '',
    'Leading paren math \\(c+d\\)',
    '',
    '\\ref{sec:e} trailing ref.',
    '',
    'Leading ref \\ref{sec:e}',
    '',
    "Accent Caf\\'{e} end.",
    '\\end{document}',
    '% Example closer: \\end{document}',
  ].join('\n');
  const page=await browser.newPage({viewport:{width:1280,height:900}}), errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  try {
    await page.goto(process.env.GOATEX_URL||'http://localhost:8000');
    await page.evaluate(async({src,mode})=>{
      localStorage.setItem('gtxMode',mode==='Split'?'split':'doc');
      const id=await LP.create('Line edge boundaries',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');
    },{src,mode});
    await page.waitForFunction(s=>LT.ready && LT.coldDone && docText()===s && PV.srct[1]?.text===s && pageNow(PV.hashes[1]),src,{timeout:120000});
    if(mode==='Split' && await page.evaluate(()=>mode()!=='split')) await page.locator('#vsplit').click();
    const clickW=async(word,copy=0,edge='middle')=>{
      const pt=await page.evaluate(([word,copy,edge])=>{
        const pg=pageNow(PV.hashes[1]), w=pageWords(pg).filter(u=>u.t===word)[copy];
        if(!w) throw Error('Missing '+word+' #'+copy);
        const k=pageScale(1), el=pgEl(1), sc=document.querySelector('#pages');
        sc.scrollTop+=el.getBoundingClientRect().top+(w.y0+w.y1)*k/2-sc.getBoundingClientRect().top-sc.clientHeight/2;
        const r=el.getBoundingClientRect(), nx=w.nx, n=nx.length-1;
        const x=edge==='left'?nx[0]+.1*(nx[1]-nx[0]):edge==='right'?nx[n]-.1*(nx[n]-nx[n-1]):(w.x0+w.x1)/2;
        return [r.left+x*k,r.top+(w.y0+w.y1)*k/2];
      },[word,copy,edge]);
      await page.mouse.click(...pt);
      await page.waitForFunction(()=>PV.caret && PV.cd && document.activeElement?.id==='pkb');
    };
    const settle=()=>page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));

    // Tight($x+1$)after. Right steps across "(" to exterior before focusing $x+1$.
    const tOpen=src.indexOf('('), ta=tOpen+1, tb=ta+5;
    await page.evaluate(o=>setCaret(o,1),tOpen); await settle();
    await press(page,right,ta);
    await press(page,right,tb,[ta,tb]);
    await press(page,right,tb);
    await press(page,right,tb+1);
    // Period $x+1$. Left steps across "." to exterior before focusing $x+1$.
    const pIdx=src.indexOf('Period $x+1$.'), pa=pIdx+7, pb=pa+5;
    await page.evaluate(o=>setCaret(o,1),pb+1); await settle();
    await press(page,left,pb);
    await press(page,left,pa,[pa,pb]);
    await press(page,left,pa);
    console.log('PASS',mode,'arrows stop at exterior before focusing math across tight punctuation');

    // Home/End and Shift+Home/Shift+End land outside leading/trailing math and references.
    const edgeCases=[
      ['trailing',0,'Home',src.indexOf('$m+n$')],
      ['Leading',0,'End',src.indexOf('$p+q$')+5],
      ['paren',0,'Home',src.indexOf('\\(a+b\\)')],
      ['paren',1,'End',src.indexOf('\\(c+d\\)')+7],
      ['trailing',2,'Home',src.indexOf('\\ref{sec:e} trailing')],
      ['Leading',2,'End',src.indexOf('Leading ref \\ref{sec:e}')+'Leading ref \\ref{sec:e}'.length],
    ];
    for(const [word,copy,key,expected] of edgeCases) {
      await clickW(word,copy);
      await press(page,key,expected);
      await clickW(word,copy);
      const start=(await cursor(page)).offset;
      await press(page,'Shift+'+key,expected,start<expected?[start,expected]:[expected,start]);
    }
    console.log('PASS',mode,'Home/End and Shift+Home/End land outside leading/trailing math and refs');

    // Ctrl+A selects body only (never preamble/\begin/\end{document}); Backspace preserves wrapper.
    const bodyStart=src.indexOf('\\section{Edge}'), bodyEnd=src.indexOf('\n\\end{document}');
    await clickW('Tight',0);
    await page.keyboard.press('Control+a'); await settle();
    await page.keyboard.press('ArrowLeft'); await settle();
    assert((await cursor(page)).offset>=bodyStart,'Ctrl+A ArrowLeft stays out of preamble');
    await page.keyboard.press('Control+a'); await settle();
    await page.keyboard.press('Backspace'); await settle();
    const wiped=await page.evaluate(()=>docText());
    assert.equal(wiped,src.slice(0,bodyStart)+src.slice(bodyEnd),'Ctrl+A Backspace preserves both wrappers and all surrounding comments');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(s=>docText()===s && PV.srct[1]?.text===s,src,{timeout:15000});

    // Backspace on Caf\'{e} removes the whole accented letter without leaving broken \'{}.
    await clickW('Cafe',0,'right');
    await page.keyboard.press('Backspace'); await settle();
    const afterAcc=await page.evaluate(()=>docText());
    assert(afterAcc.includes('Accent Caf end.')&&!afterAcc.includes("\\'{}"),'accent deletion leaves clean LaTeX');
    await page.keyboard.press('Control+z');
    await page.waitForFunction(s=>docText()===s,src,{timeout:10000});
    assert.deepEqual(errors,[]);
    console.log('PASS',mode,'Ctrl+A body bounds and TeX accent Backspace cleanup');
  } finally { await page.close(); }
}

(async()=>{
  const browser=await chromium.launch();
  try {
    for(const mode of ['Document','Split']) {
      await scenario(browser,mode);
      await lineEdgesAndBodyGuards(browser,mode);
    }
  }
  finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
