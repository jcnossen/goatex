// Exercise the page's command picker using the same keystrokes as a writer.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://localhost:8000';
const source = String.raw`\documentclass{article}
\usepackage{amsmath,amssymb,hyperref,natbib}
\newtheorem{claim}{Claim}
\begin{document}
\section{Heading}\label{sample}
Start here.

\begin{thebibliography}{9}
\bibitem[Smith(2020)]{smith} Smith. Title.
\end{thebibliography}
\end{document}`;
async function main() {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.evaluate(async content => {
      const file = {path:'main.tex', data:new TextEncoder().encode(content)};
      const project = await LP.create('Command picker audit', [file]);
      go('local:' + project, file.path);
    }, source);
    await page.waitForFunction(() => LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]), null, {timeout:90000});
    const names = await page.evaluate(() => [...CMDS].map(([name,[,kind]]) => ({name,kind})));
    const at = source.indexOf(' here.');
    const input = page.getByRole('textbox', {name:'A LaTeX command'});
    const filter = new RegExp(process.env.PICKER_FILTER || '.');
    async function open(name) {
      await page.evaluate(o => setCaret(o, 1), at);
      await page.waitForFunction(() => PV.cd && document.activeElement?.id === 'pkb');
      await page.keyboard.insertText('\\');
      await input.fill('\\' + name);
    }
    const original = () => page.waitForFunction(expected => docText() === expected, source);
    async function undo() {
      await page.keyboard.press('Control+z');
      await original();
    }
    const completed = [];
    for (const {name,kind} of names.filter(e => filter.test(e.name))) {
      await open(name);
      await input.press('Enter');
      let insertion;
      if (kind === 'r' || kind === 'c') {
        const key = kind === 'c' ? 'smith' : 'sample';
        await input.fill('\\' + name + '{' + key);
        await input.press('Enter');
        insertion = '~\\' + name + '{' + key + '}';
        if (name === 'cref' || name === 'Cref') insertion = '~Section~\\ref{sample}';
      } else insertion = kind === 'm' ? '$\\' + name + '$' : '\\' + name + '{}';
      const expected = source.slice(0,at) + insertion + source.slice(at);
      assert.equal(await page.evaluate(() => docText()), expected, name + ' picker insertion');
      await undo();
      completed.push(name);
    }
    console.log('Picker insertion and undo (' + completed.length + '): ' + completed.join(' '));
    const envs = await page.evaluate(() => docEnvs(docText(),docPackages(docText(),auxNow())).map(e => e.name));
    for (const name of envs.filter(n => filter.test(n))) {
      await open('begin{' + name);
      await input.press('Enter');
      if (await page.locator('.fbox.editing textarea').count()) {
        await page.locator('.fbox.editing textarea').fill('x+y');
        await page.keyboard.press('Enter');
      }
      const updated = await page.evaluate(() => docText());
      assert(updated.includes('\\begin{' + name + '}') && updated.includes('\\end{' + name + '}'), name);
      // Reset via source view after verifying both environment boundaries.
      await page.evaluate(s => {
        S.view.dispatch({changes:{from:0,to:S.view.state.doc.length,insert:s}});
      }, source);
      await original();
      console.log('Environment picker:', name);
    }
  } finally { await browser.close(); }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
