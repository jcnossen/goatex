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

module.exports = {waitForBrowserCheck};
