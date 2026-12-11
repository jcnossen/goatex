// New GitHub repositories from the browser: "New paper" -> "In a new GitHub repository" (a template's
// files), and a project kept in the browser -> "Put on GitHub…" (its files). The server is faked here
// (/api/me signed in, /api/github/new answered by the test): what is sent, what is shown, where it goes.
// Run against a local GOATeX instance with Playwright and its Chromium browser installed.
// Usage: GOATEX_URL=http://127.0.0.1:8080 node tests/github_new.cjs
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = new URL(process.env.GOATEX_URL || 'http://127.0.0.1:8080/');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw Error('Use an isolated local instance');

const ME_OUT = {logged_in: false, oauth_configured: true, tex_local: true};
const ME_IN = {logged_in: true, login: 'tester', name: 'Test Er', tex_local: true, avatar: '', gitlab: {configured: false}};

// the multipart body: its fields and files, in order
function parts(req) {
  const ct = req.headers()['content-type'] || '', b = ct.split('boundary=')[1];
  const body = req.postDataBuffer().toString('latin1');
  const out = [];
  for (const chunk of body.split('--' + b).slice(1, -1)) {
    const [head, ...rest] = chunk.replace(/^\r\n/, '').split('\r\n\r\n');
    out.push({name: /name="([^"]+)"/.exec(head)[1], value: rest.join('\r\n\r\n').replace(/\r\n$/, '')});
  }
  return out;
}

(async () => {
  const browser = await chromium.launch();
  // (no service worker: else sw.js answers, not page.route)
  const ctx = await browser.newContext({viewport: {width: 1300, height: 860}, serviceWorkers: 'block'});
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message));
  let me = ME_OUT, answer = null;
  const sent = [];
  await page.route('**/api/me', r => r.fulfill({json: me}));
  await page.route('**/api/projects', r => r.fulfill({json: []}));
  await page.route('**/api/github/new', async r => {
    const req = r.request();
    sent.push({header: req.headers()['x-gtx'], parts: parts(req)});
    const a = answer.shift();
    await r.fulfill({status: a.status, json: a.json});
  });
  try {
    // 1. signed out: the choice is there; GitHub asks to sign in first, Create off
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    await page.locator('input[name=lpwhere][value=github]').check();
    assert.equal(await page.locator('#lpgh a[href^="/auth/github"]').isVisible(), true, 'sign-in link');
    assert.equal(await page.locator('#lpmake').isDisabled(), true, 'Create off while signed out');
    console.log('signed out: sign in first');

    // 2. signed in: a new paper in a new public repository
    me = ME_IN;
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    assert.equal(await page.locator('#lpgh').isHidden(), true, 'GitHub fields hidden until chosen');
    await page.locator('#lpname').fill('My paper (v2)');
    await page.locator('input[name=lpwhere][value=github]').check();
    assert.equal(await page.locator('#lprepo').inputValue(), 'My-paper-v2', 'repository name from the paper name');
    assert.equal(await page.locator('#lpmake').innerText(), 'Create repository');
    assert.equal(await page.locator('#lpgh').innerText().then(t => t.includes('github.com/tester/')), true);
    await page.locator('input[name=lpvis][value="0"]').check();
    answer = [{status: 200, json: {full_name: 'tester/My-paper-v2', private: false, mains: ['main.tex']}}];
    await page.locator('#lpmake').click();
    await page.waitForFunction(() => location.hash.includes('repo=tester%2FMy-paper-v2') || location.hash.includes('repo=tester/My-paper-v2'));
    let p = sent[0].parts, f = Object.fromEntries(p.filter(x => x.name !== 'f').map(x => [x.name, x.value]));
    console.log('new paper sent:', f.name, 'private=' + f.private, JSON.parse(f.paths).join(','), '| files:', p.filter(x => x.name === 'f').length);
    assert.equal(sent[0].header, '1');
    assert.equal(f.name, 'My-paper-v2'); assert.equal(f.private, '0');
    assert(JSON.parse(f.paths).includes('main.tex'));
    assert.equal(p.filter(x => x.name === 'f').length, JSON.parse(f.paths).length);
    assert(p.find(x => x.name === 'f').value.includes('\\documentclass'), 'the template\'s text sent');
    assert.equal(await page.locator('.card h3', {hasText: 'New paper'}).count(), 0, 'dialog closed');

    // 3. a project in this browser: Put on GitHub (an error first, then made)
    await page.goto(url.href);
    await page.locator('#lpnew').waitFor();
    await page.evaluate(async () => {
      const te = new TextEncoder();
      const id = await LP.create('Old draft', [{path: 'main.tex', data: te.encode('\\documentclass{article}\\begin{document}Old draft.\\end{document}\n')},
        {path: 'fig/plot.png', data: new Uint8Array([137, 80, 78, 71, 1, 2, 3])}]);
      go('local:' + id, 'main.tex');
    });
    await page.locator('#lpghb').waitFor({timeout: 60000});
    await page.locator('#lpghb').click();
    assert.equal(await page.locator('#lprepo').inputValue(), 'Old-draft');
    assert.equal(await page.locator('input[name=lpvis]:checked').getAttribute('value'), '1', 'private by default');
    answer = [{status: 409, json: {error: 'GitHub: you already have a repository named Old-draft'}},
              {status: 200, json: {full_name: 'tester/old-draft-2', private: true, mains: ['main.tex']}}];
    await page.locator('#lpmake').click();
    await page.locator('#lpghmsg .err').waitFor();
    console.log('error shown:', await page.locator('#lpghmsg').innerText());
    assert.equal(await page.locator('#lpmake').isDisabled(), false, 'can try again');
    await page.locator('#lprepo').fill('old-draft-2');
    await page.locator('#lprepo').press('Enter');
    await page.waitForFunction(() => /repo=tester(%2F|\/)old-draft-2/.test(location.hash));
    p = sent[2].parts; f = Object.fromEntries(p.filter(x => x.name !== 'f').map(x => [x.name, x.value]));
    console.log('put on GitHub sent:', f.name, 'private=' + f.private, f.paths);
    assert.equal(f.private, '1');
    assert.deepEqual(JSON.parse(f.paths), ['fig/plot.png', 'main.tex']);
    assert.equal(p.filter(x => x.name === 'f')[0].value, String.fromCharCode(137, 80, 78, 71, 1, 2, 3), 'the figure\'s bytes as they are');
    assert(/[?&#]file=main\.tex/.test(await page.evaluate(() => location.hash)), 'the same file opened');

    // 4. bad name: said, nothing sent
    await page.goto(url.href);
    await page.locator('#lpnew').click();
    await page.locator('input[name=lpwhere][value=github]').check();
    await page.locator('#lprepo').fill('no spaces please');
    await page.locator('#lpmake').click();
    await page.locator('#lpghmsg .err').waitFor();
    assert.equal(sent.length, 3, 'nothing sent for a bad name');

    assert.deepEqual(errs, [], 'no page errors');
    console.log('github_new: OK');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exit(1); });
