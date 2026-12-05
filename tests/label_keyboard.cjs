// Real keyboard selection on the typeset page, in a reopened reference, and in source.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const main=String.raw`\documentclass{article}
\usepackage{amsmath}
\begin{document}
Start here. Already Figure~\ref{fig:old} and Eq.~\eqref{eq:old}.
\begin{figure}[h]\caption{Old observation}\label{fig:old}\end{figure}
\begin{equation}x=0\label{eq:old}\end{equation}
\begin{verbatim}
\begin{equation}\label{fig:phantom-block}
\end{verbatim}
\verb|\label{fig:phantom-inline}|
\input{chapters/results}
\end{document}`;
const chapter=String.raw`\begin{figure}[h]
\caption{A study of phase transitions at several temperatures including a distinctive ultraviolet plateau}
\label{fig:sample}
\end{figure}
\begin{equation}y=1\label{eq:momentum-transfer}\end{equation}
\begin{figure}[h]
\verb|%|\caption{Control figure}\label{fig:phantom-real}
\end{figure}`;
(async()=>{
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage({viewport:{width:950,height:600},colorScheme:'dark'});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    await page.evaluate(async ({main,chapter})=>{
      const files=[['main.tex',main],['chapters/results.tex',chapter]].map(([path,s])=>({path,data:new TextEncoder().encode(s)}));
      const id=await LP.create('Label keyboard',files);go('local:'+id,'main.tex');
    },{main,chapter});
    await page.waitForFunction(()=>LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]),null,{timeout:120000});
    const cmd=page.getByRole('textbox',{name:'A LaTeX command'}), raw=page.getByRole('textbox',{name:'LaTeX source'});
    const search=page.getByRole('searchbox',{name:'Find a document label'});
    const row=key=>page.locator('[data-id="local:'+key+'"]');
    async function typeCommand(command,q,key) {
      await page.evaluate(()=>setCaret(docText().indexOf(' here'),1));
      await page.waitForFunction(()=>PV.cd && document.activeElement?.id==='pkb');
      await page.keyboard.insertText('\\');await cmd.pressSequentially(command+'{');
      await cmd.pressSequentially(q);await row(key).waitFor();
      assert.equal(await page.locator('.citeresults button').count(),1);
      await cmd.press('ArrowDown');await page.keyboard.press('Enter');
      await page.waitForFunction(s=>docText().includes(s+' here'), '\\'+command+'{'+key+'}');
    }
    // The only real matching label is in a linked chapter, after a literal percent.
    await page.evaluate(()=>setCaret(docText().indexOf(' here'),1));
    await page.waitForFunction(()=>PV.cd && document.activeElement?.id==='pkb');
    await page.keyboard.insertText('\\');await cmd.pressSequentially('ref{phantom');
    const real=row('fig:phantom-real');await real.waitFor();
    assert.match(await real.innerText(),/Figure/);
    assert.deepEqual(await page.locator('.citeresults button').evaluateAll(bs=>bs.map(b=>b.dataset.id)),['local:fig:phantom-real']);
    await cmd.press('Escape');
    await typeCommand('ref','ultraviolet plat','fig:sample');
    await typeCommand('eqref','mentum','eq:momentum-transfer');
    async function reopen(command,oldKey,newKey,q) {
      await page.evaluate(s=>setCaret(docText().indexOf(s),1),'\\'+command+'{'+oldKey+'}');
      await page.waitForFunction(()=>PV.fb?.view);
      await page.keyboard.press('Enter');await raw.waitFor();await search.fill(q);
      await row(newKey).waitFor();await search.press('ArrowDown');await page.keyboard.press('Tab');
      await page.waitForFunction(s=>!PV.fb?.editing && !docText().includes(s),'\\'+command+'{'+oldKey+'}');
    }
    await reopen('ref','fig:old','fig:sample','ultraviolet');
    await reopen('eqref','eq:old','eq:momentum-transfer','momentum');
    console.log('PASS new and reopened refs with full chapter captions, partial equation keys and arrow/Enter/Tab selection');
    await page.locator('#vsplit').click();
    await page.evaluate(()=>{const o=docText().indexOf(' here');S.view.dispatch({selection:{anchor:o}});S.view.focus();});
    await page.keyboard.type('\\ref{ultraviolet',{delay:15});
    const completion=page.locator('.cm-tooltip-autocomplete li').filter({hasText:'fig:sample'});
    await completion.waitFor({timeout:10000});await page.keyboard.press('Enter');
    await page.waitForFunction(()=>docText().includes('\\ref{fig:sample} here') && !docText().includes('ultraviolet'));
    await page.evaluate(()=>{
      const start=docText().indexOf('\\eqref{eq:momentum-transfer}')+'\\eqref{'.length;
      S.view.dispatch({selection:{anchor:start,head:start+'eq:momentum-transfer'.length}});
      S.view.focus();
    });
    await page.keyboard.type('momentum',{delay:15});
    await page.locator('.cm-tooltip-autocomplete li').filter({hasText:'eq:momentum-transfer'}).waitFor();
    await page.keyboard.press('Tab');
    assert((await page.evaluate(()=>docText())).includes('\\eqref{eq:momentum-transfer}\\ref{fig:sample} here'));
    const before=await page.evaluate(()=>docText());
    await page.evaluate(()=>setCaret(docText().indexOf(' here'),1));
    await page.waitForFunction(()=>PV.cd && document.activeElement?.id==='pkb');
    await page.keyboard.insertText('\\');await cmd.pressSequentially('ref{ultraviolet');
    await row('fig:sample').waitFor();await cmd.press('Escape');
    assert.equal(await page.evaluate(()=>docText()),before);
    assert.deepEqual(errors,[]);
    console.log('PASS Split source completion, existing equation-key replacement, closing braces and Escape');
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
