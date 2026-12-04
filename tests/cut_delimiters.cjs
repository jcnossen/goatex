const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async()=>{
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage({permissions:['clipboard-read','clipboard-write']});
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    const body='North $\\frac{wx}{yz}+\\left(mn\\right)$ beside $pq$ at dawn.';
    await page.evaluate(async body=>{
      const text='\\documentclass{article}\n\\begin{document}\n'+body+'\n\\end{document}';
      const id=await LP.create('Cut delimiters',[{path:'main.tex',data:new TextEncoder().encode(text)}]);
      go('local:'+id,'main.tex');
    },body);
    await page.waitForFunction(()=>LT.ready && pageNow(PV.hashes[1]),null,{timeout:90000});
    await page.evaluate(()=>{const pos=docText().indexOf('North');setCaret(pos+13,1);PV.anchor=pos+13;setCaret(pos+27,1,true);});
    await page.keyboard.press('Control+x');
    assert((await page.evaluate(()=>docText())).includes('North $\\left(mn\\right)$ beside $pq$ at dawn.'));
    const clipboard=await page.evaluate(()=>navigator.clipboard.readText());
    assert(clipboard.includes('\\frac{wx}{yz}') && !clipboard.includes('\\left'));
    console.log('PASS cross-argument cut keeps balanced math in the document and clipboard');
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
