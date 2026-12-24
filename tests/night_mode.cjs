// Run against the local editor, like atomic_arrows.cjs.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const source = String.raw`\documentclass{article}
\usepackage{xcolor}
\begin{document}
\section{Night and day}
An evening of observations with SIMFLUX. A second sentence with a blue \textcolor{blue}{reference}.
\[ \frac{a+b}{c} = \sqrt{x^2+y^2} \]
\newpage
Page two.
\end{document}`;

(async () => {
  const browser = await chromium.launch({executablePath: process.env.CHROMIUM_PATH});
  try {
    const page = await browser.newPage({viewport:{width:1360,height:840},colorScheme:'light'});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    await page.evaluate(async src => {
      localStorage.setItem('gtxMode', 'doc');
      const id = await LP.create('Evening notes', [{path:'main.tex', data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');
    }, source);
    async function check(night) {
      await page.waitForFunction(n => {
        const c = pgEl(1)?.querySelector('canvas');
        return PV.drawn[1] && c?.width > 1 && c.getContext('2d').getImageData(5,5,1,1).data[0] === (n ? 32 : 255);
      }, night, {timeout:90000});
      const result = await page.evaluate(() => {
        const c = pgEl(1).querySelector('canvas');
        const data = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
        const bg = data[0];
        let ink = 0;
        for (let i=0;i<data.length;i+=4) if (Math.abs(data[i]-bg)>120) ink++;
        return {source:docText(), ink, night:document.documentElement.hasAttribute('data-night')};
      });
      assert.equal(result.source,source);
      assert.equal(result.night,night);
      assert.ok(result.ink > 100);
    }
    await check(false);
    for (let i=0;i<3;i++) await page.locator('#themebtn').click();
    await check(true);
    if (process.env.NIGHT_SCREENSHOT) await page.screenshot({path:process.env.NIGHT_SCREENSHOT});
    await page.locator('#vsplit').click();
    await check(true);
    await page.reload();
    await check(true);
    await page.locator('#themebtn').click();
    await check(false);
    assert.deepEqual(errors,[]);
    console.log('PASS Night mode in Document and Split, reload and return to light paper');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
