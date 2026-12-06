// Playwright E2E test for collapsible file tree in the left sidebar:
// - Folders render in a nested tree and are closed by default
// - Opening/closing persists per-project in localStorage (never written as a project/git file)
// - Clicking nested files opens them while preserving folder open/close state across navigation and reload
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://127.0.0.1:18975';

async function run() {
  const browser = await chromium.launch({headless: true});
  try {
    const context = await browser.newContext({viewport: {width: 1280, height: 800}});
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(url);
    const id = await page.evaluate(async () => {
      const enc = (s) => new TextEncoder().encode(s);
      const id = await LP.create('Tree Test', [
        {path: 'main.tex', data: enc('\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n')},
        {path: 'refs.bib', data: enc('@article{a, title={A}}\n')},
        {path: 'sections/intro.tex', data: enc('% intro\nIntro text.\n')},
        {path: 'sections/methods/model.tex', data: enc('% model\nModel text.\n')},
        {path: 'figures/plot.png', data: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])},
      ]);
      go('local:' + id, 'main.tex');
      return id;
    });

    await page.locator('.side .dir[data-dir="sections"]').waitFor({state: 'visible', timeout: 30000});

    // 1. Default state: folders closed, nested files hidden, top-level refs.bib visible
    const secBtn = page.locator('.side .dir[data-dir="sections"]');
    const figBtn = page.locator('.side .dir[data-dir="figures"]');
    const methBtn = page.locator('.side .dir[data-dir="sections/methods"]');
    const introFile = page.locator('.side .f[data-f="sections/intro.tex"]');
    const modelFile = page.locator('.side .f[data-f="sections/methods/model.tex"]');
    const refsFile = page.locator('.side .f[data-f="refs.bib"]');

    assert.equal(await secBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await figBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await introFile.isVisible(), false, 'nested file must be hidden by default');
    assert.equal(await methBtn.isVisible(), false, 'nested folder must be hidden by default');
    assert.equal(await refsFile.isVisible(), true, 'top-level file must be visible');

    // 2. Open "sections" -> intro.tex and nested "methods" folder become visible; "methods" stays closed
    await secBtn.click();
    assert.equal(await secBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(await introFile.isVisible(), true);
    assert.equal(await methBtn.isVisible(), true);
    assert.equal(await methBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(await modelFile.isVisible(), false);

    // 3. Open "sections/methods" and click "model.tex" -> navigates and keeps open state
    await methBtn.click();
    assert.equal(await modelFile.isVisible(), true);
    await modelFile.click();
    await page.waitForFunction(() => S.file === 'sections/methods/model.tex' && S.view && S.view.state.doc.toString().includes('Model text.'));
    assert.equal(await page.locator('.side .dir[data-dir="sections"]').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.side .dir[data-dir="sections/methods"]').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.side .dir[data-dir="figures"]').getAttribute('aria-expanded'), 'false');

    // 4. Reload -> exact open/closed state persists from localStorage
    await page.reload();
    await page.locator('.side .dir[data-dir="sections"]').waitFor({state: 'visible', timeout: 30000});
    assert.equal(await page.locator('.side .dir[data-dir="sections"]').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.side .dir[data-dir="sections/methods"]').getAttribute('aria-expanded'), 'true');
    assert.equal(await page.locator('.side .dir[data-dir="figures"]').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.side .f[data-f="sections/methods/model.tex"]').isVisible(), true);

    // 5. Close "sections" -> highlights as .hascur since active file is inside, persists closed across reload
    await page.locator('.side .dir[data-dir="sections"]').click();
    assert.equal(await page.locator('.side .dir[data-dir="sections"]').getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.side .dir[data-dir="sections"]').evaluate((el) => el.classList.contains('hascur')), true);
    await page.reload();
    await page.locator('.side .dir[data-dir="sections"]').waitFor({state: 'visible', timeout: 30000});
    assert.equal(await page.locator('.side .dir[data-dir="sections"]').getAttribute('aria-expanded'), 'false');

    // 6. Verify state is strictly in localStorage and no extra files were written into the project
    const {storedKey, projectFiles} = await page.evaluate(async (id) => {
      const all = await LP.readAll(id);
      return {
        storedKey: localStorage.getItem('gtxDirs:local:' + id),
        projectFiles: [...all.keys()].sort(),
      };
    }, id);
    assert(storedKey !== null, 'open/close state should live in localStorage');
    assert.deepEqual(projectFiles, ['figures/plot.png', 'main.tex', 'refs.bib', 'sections/intro.tex', 'sections/methods/model.tex']);
    assert.deepEqual(errors, [], 'no uncaught page errors: ' + errors.join('; '));

    console.log('PASS file_tree.cjs (default closed, nested toggle, reload persistence, localStorage-only)');
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
