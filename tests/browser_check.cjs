// Some Playwright versions finish waitForFunction as soon as the predicate
// returns a Promise. Poll its resolved value when the check reads IndexedDB.
async function waitForBrowserCheck(page, predicate, argument, {timeout = 30000, polling = 100} = {}) {
  const deadline = Date.now() + timeout;
  do {
    if (await page.evaluate(predicate, argument)) return;
    if (Date.now() >= deadline) break;
    await new Promise(resolve => setTimeout(resolve, polling));
  } while (true);
  throw Error('Timed out waiting for the browser check after ' + timeout + ' ms');
}

// Click a file in the sidebar tree the way a person does: folders start folded, so
// unfold each enclosing folder first.
async function openSideFile(page, path) {
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) {
    const dir = page.locator('.side .dir[data-dir="' + parts.slice(0, i).join('/') + '"]');
    if (await dir.getAttribute('aria-expanded') !== 'true') await dir.click();
  }
  await page.locator('.side [data-f="' + path + '"]').first().click();
}

module.exports = {waitForBrowserCheck, openSideFile};
