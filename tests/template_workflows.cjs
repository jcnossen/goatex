// Run against a local GOATeX instance with Playwright and its Chromium browser installed.
// Usage: GOATEX_URL=http://127.0.0.1:8080 node tests/template_workflows.cjs
// The APS, AIP, IEEE and Elsevier templates need a TeX server that serves the site's added
// TeX tree (TEXMFLOCAL: REVTeX, IEEEtran, elsarticle); an older one reports the class missing.
const assert = require('node:assert/strict');
const {waitForBrowserCheck} = require('./browser_check.cjs');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');
const timeout = 120000;
const marker = 'Quasar';
const insertion = '\\textit{' + marker + '} ';
async function rendered(page) {
  await page.waitForFunction(() => LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]) &&
    pageWords(pageNow(PV.hashes[1])).some(w => w.n.length > 1), null, {timeout});
}
async function renderedWord(page, word) {
  await waitForBrowserCheck(page, async mark => {
    for (const hash of PV.hashes.slice(1)) {
      if (!hash) continue;
      const pg = pageNow(hash) || await getPage(hash);
      if (pg && pageWords(pg).some(w => w.n === mark)) return true;
    }
    return false;
  }, word.toLowerCase(), {timeout, polling: 300});
}
async function run(context, template) {
  const page = await context.newPage();
  let step = 'open template';
  try {
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    await page.locator('input[name=lpt][value="'+template+'"]').check();
    await page.locator('#lpname').fill('Workflow test ' + template);
    await page.locator('#lpmake').click();
    await rendered(page);
    const original = await page.evaluate(() => docText());
    // Each template has a different layout. Edit a word in displayed text on its first page.
    const candidates = ['A short summary','The abstract:', 'Title of the talk', 'Write the letter here.'];
    const target = candidates.find(s => original.includes(s));
    assert(target, 'Add a visible edit target for the new template');
    const from = original.indexOf(target);
    const before = original.slice(0, from);
    const expected = before + insertion + original.slice(from);
    step = 'edit through Split';
    await page.locator('#vsplit').click();
    const editor = page.locator('#cm .cm-content');
    await editor.focus();
    // Use the source model only to find the test word; type through the normal editor.
    await page.evaluate(pos => S.view.dispatch({selection: {anchor: pos}, scrollIntoView: true}), from);
    await page.keyboard.insertText(insertion);
    assert.equal(await page.evaluate(() => docText()), expected);
    step = 'render and save';
    await renderedWord(page, marker);
    await waitForBrowserCheck(page, async expected => {
      const file = await LP.readFile(LP.cur.id, 'main.tex');
      return file && new TextDecoder().decode(file) === expected;
    }, expected, {timeout});
    step = 'reopen saved project';
    await page.reload();
    await rendered(page);
    assert.equal(await page.evaluate(() => docText()), expected);
    await renderedWord(page, marker);
    const journalWord = {mnras:'Bell', scientificreports:'Nature', plosone:'Nature'}[template];
    if (journalWord) {
      step = 'typeset the cited bibliography entry after reload';
      await renderedWord(page, journalWord);
    }
    console.log('PASS', template, 'open -> render -> Split source edit -> rendered edit -> stored file -> reload');
  } catch (e) {
    const status = await page.evaluate(() => [document.querySelector('#pstat')?.textContent,
      document.querySelector('#estat')?.textContent, typeof LT !== 'undefined' && LT.diagnostic].filter(Boolean).join(' / ')).catch(()=>'');
    throw Error(template+' at '+step+': '+e.message+' ('+status+')');
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({viewport:{width:1280,height:840}});
  try {
    const home = await context.newPage();
    await home.goto(url.href);
    await home.locator('#lpnew').click();
    const offered = await home.locator('input[name=lpt]').evaluateAll(els => els.map(e=>e.value));
    await home.close();
    const keys = process.argv.length > 2 ? process.argv.slice(2) : offered;
    for (const key of [...keys, 'mnras', 'scientificreports', 'plosone']) assert(offered.includes(key), key + ' missing from New paper');
    const failures = [];
    for (const key of keys) {
      try { await run(context, key); }
      catch (err) { failures.push(err.message); console.error('FAIL', err.message); }
    }
    console.log((keys.length-failures.length)+'/'+keys.length+' templates passed');
    if (failures.length) process.exitCode = 1;
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode=1; });
