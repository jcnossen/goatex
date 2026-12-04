// Online smoke test. Both the project and its bibliography live in the temporary browser profile.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const doi = '10.1002/j.1538-7305.1948.tb01338.x';
async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    await page.evaluate(async () => {
      const content = '\\documentclass{article}\n\\begin{document}\nA paper.\n\\end{document}';
      const file = {path:'main.tex', data:new TextEncoder().encode(content)};
      const project = await LP.create('Reference lookup', [file]);
      go('local:' + project, file.path);
    });
    await page.waitForFunction(() => LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]), null, {timeout:120000});
    const ribbon = page.getByRole('button', {name:'Add reference', exact:true});
    assert.equal(await ribbon.locator('svg').count(),1);
    await ribbon.click();
    const dialog = page.getByRole('dialog');
    const query = dialog.locator('[name=query]'), search = dialog.locator('[name=search]');
    await query.fill('Claude Shannon A Mathematical Theory of Communication');
    await search.click();
    await dialog.locator('.refresults button').first().waitFor({timeout:20000});
    assert.match(await dialog.locator('.refresults').innerText(),/Shannon|Communication/i);
    await query.fill('https://doi.org/' + doi);
    await search.click();
    await page.waitForFunction(d => document.querySelector('[name=record]').value.toLowerCase().includes(d),doi);
    await dialog.getByRole('button',{name:'Add reference',exact:true}).click();
    await dialog.waitFor({state:'hidden'});
    const record = await page.evaluate(async () => {
      const file = await api('/api/file?' + new URLSearchParams({repo:S.repo, path:'references.bib'}));
      return file.d.content;
    });
    assert.match(record,/shannon/i);
    assert(record.toLowerCase().includes(doi));
    console.log('PASS ribbon, signed-out title search, DOI import and project bibliography');
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
