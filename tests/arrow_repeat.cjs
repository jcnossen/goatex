// Real repeated key events while TeX's next page is still loading.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://localhost:8000';
const source = String.raw`\documentclass{article}
\pagestyle{empty}
\begin{document}
First.
\newpage
Second.
\end{document}`;
const second = source.indexOf('Second.');

async function firstPagePoint(page, end) {
  return page.evaluate(end => {
    const pg = pageNow(PV.hashes[1]), word = pageWords(pg).find(w=>w.t==='First');
    const k=pageScale(1), el=pgEl(1), pane=document.querySelector('#pages');
    pane.scrollTop+=el.getBoundingClientRect().top+(word.y0+word.y1)*k/2-pane.getBoundingClientRect().top-pane.clientHeight/2;
    const rect=el.getBoundingClientRect();
    return [rect.left+(end ? word.x1+8*65536 : word.x0+.1*(word.nx[1]-word.x0))*k,rect.top+(word.y0+word.y1)*k/2];
  },end);
}

async function delaySecondPage(page) {
  await page.evaluate(async () => {
    const hash=PV.hashes[2], pg=await getPage(hash), original=getPage;
    const gate=new Promise(resolve=>window.releaseSecondPage=resolve);
    delete DL[hash];
    window.waitingForSecondPage=false;
    getPage=async(h,...args)=>{
      if(h!==hash) return original(h,...args);
      window.waitingForSecondPage=true;
      await gate;
      DL[h]=pg;
      getPage=original;
      return pg;
    };
  });
}
async function run(browser,mode) {
  const page=await browser.newPage();
  try {
    await page.goto(url);
    await page.evaluate(async ({mode,source})=>{
      localStorage.setItem('gtxMode',mode);
      const id=await LP.create('Held arrows',[{path:'main.tex',data:new TextEncoder().encode(source)}]);
      go('local:'+id,'main.tex');
    },{mode,source});
    await page.waitForFunction(()=>PV.pages===2 && LT.coldDone && pageNow(PV.hashes[1]),null,{timeout:90000});
    for (const cancel of [false,true]) {
      await page.mouse.click(...await firstPagePoint(page,true));
      assert.equal(await page.evaluate(()=>PV.caret.offset),source.indexOf('First.')+6);
      await delaySecondPage(page);
      await page.keyboard.down('ArrowRight');
      await page.waitForFunction(()=>window.waitingForSecondPage);
      await page.keyboard.down('ArrowRight');
      await page.keyboard.up('ArrowRight');
      if (cancel) await page.mouse.click(...await firstPagePoint(page,false));
      await page.evaluate(()=>window.releaseSecondPage());
      await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
      const pos=await page.evaluate(()=>[PV.cd.p,PV.caret.offset,docText()]);
      assert.deepEqual(pos,cancel ? [1,source.indexOf('First.'),source] : [2,second+1,source]);
    }
    console.log('PASS',mode,'both repeated arrows cross a delayed page and a newer click cancels pending movement');
  } finally {await page.close();}
}
(async()=>{
  const browser=await chromium.launch();
  try {for(const mode of ['doc','split']) await run(browser,mode);}
  finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
