// A new paper whose first run fetched TeX Live files: TeX starts again from scratch (localtex.js
// refetch). The restarted TeX gets the .aux and .bbl the first one wrote, so the pages keep their
// reference and citation numbers: none goes back to ?? and the lines do not move to and fro.
//   GOATEX_URL=http://127.0.0.1:8080 node tests/restart_keeps_labels.cjs
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');

(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({viewport: {width: 1280, height: 900}});
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    await page.locator('input[name=lpt][value="science"]').check();
    await page.locator('#lpname').fill('Restart keeps labels');
    await page.evaluate(() => {
      window.__paints = [];
      const orig = drawPage;
      window.drawPage = async function (p) {
        const res = await orig.apply(this, arguments);
        const pg = pageNow(PV.hashes[p]);
        if (pg && p === 1) {
          const ws = pageWords(pg).map((w) => w.t);
          const i = ws.indexOf('Equation');
          window.__paints.push({t: performance.now(), resolved: i >= 0 && ws[i + 1] === '1', starts: GTX.trace.filter((e) => e.kind === 'local-start').length});
        }
        return res;
      };
    });
    await page.locator('#lpmake').click();
    // the first TeX resolves the label; then (a fresh project fetches TeX Live files) TeX starts again
    await page.waitForFunction(() => window.__paints.some((e) => e.resolved), null, {timeout: 120000});
    await page.waitForFunction(() => GTX.trace.filter((e) => e.kind === 'local-start').length >= 2 && LT.ready, null, {timeout: 60000});
    await page.waitForTimeout(3000);
    const paints = await page.evaluate(() => window.__paints);
    const first = paints.findIndex((e) => e.resolved);
    const back = paints.slice(first).filter((e) => !e.resolved);
    assert.equal(back.length, 0, `after the label was resolved, ${back.length} page 1 paints showed it as ?? again`);
    const restarted = paints.filter((e) => e.starts >= 2).length;
    console.log(`PASS restart keeps labels: ${paints.length} page 1 paints, ${restarted} after the restart, none back to ??`);
  } finally { await browser.close(); }
})().catch((e) => { console.error(e); process.exitCode = 1; });
