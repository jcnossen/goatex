const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const timeout=90000;
(async()=>{
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage();
    page.on('console',m=>{if(m.type()==='warning') console.log(m.text().slice(0,200));});
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    const main='\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\nE\\ref{eq:one}N and F\\ref{fig:one}N.\\include{parts/body}\n\\end{document}';
    const body='\\begin{equation}x=1\\label{eq:one}\\end{equation}\n\\begin{figure}[h]\\caption{Sample}\\label{fig:one}\\end{figure}';
    await page.evaluate(async ({main,body})=>{
      const id=await LP.create('Live references',[['main.tex',main],['parts/body.tex',body]].map(([path,s])=>({path,data:new TextEncoder().encode(s)})));
      go('local:'+id,'main.tex');
      window.words=()=>pageWords(pageNow(PV.hashes[1]) || {ops:[],fonts:[]}).map(w=>w.t).join('');
    },{main,body});
    async function check(n) {
      await page.waitForFunction(n=>words().includes('E'+n+'N') && words().includes('F'+n+'N') &&
        ['eq:one','fig:one'].every(k=>docLabels(docText(),auxNow()).find(l=>l.key===k)?.n===String(n)),n,{timeout});
    }
    await check(1);
    await page.locator('#vsplit').click();
    const prefix='\\begin{equation}y=2\\end{equation}\n\\begin{figure}[h]\\caption{First}\\end{figure}\n';
    await page.evaluate(()=>{const o=docText().indexOf('\\include');S.view.dispatch({selection:{anchor:o}});S.view.focus();});
    const start=Date.now(); await page.keyboard.insertText(prefix); await check(2);
    console.log('PASS forward equation and figure references, including nested chapter labels, renumbered in',Date.now()-start,'ms');
    await page.keyboard.press('Control+z'); await check(1);
    assert.equal(await page.evaluate(()=>docText()),main);
    console.log('PASS undo restored both rendered references and picker numbers');
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
