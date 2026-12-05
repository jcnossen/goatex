// Run against a GOATeX server with browser TeX enabled. Each run uses a temporary browser profile.
// GOATEX_URL=http://localhost:8000 PLAYWRIGHT_MODULE=playwright node tests/math_workflows.cjs
// MATH_FILTER matches a case ID. --list prints the inventory without starting a browser.
const assert = require('node:assert/strict');
const {waitForBrowserCheck} = require('./browser_check.cjs');

const cases = [];
function add(id, body, open = '$', close = '$') {
  cases.push({id, body, open, close});
}
function symbols(family, names) {
  for (const name of names.split(' ')) add(family + '/' + name, '\\' + name);
}
symbols('greek', 'alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa lambda mu nu xi pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega');
symbols('relation', 'sim simeq approx cong equiv ne neq le leq ge geq ll gg propto in ni notin subset subseteq supset supseteq parallel perp mid');
symbols('binary', 'pm mp times div cdot circ bullet ast star oplus otimes cap cup setminus wedge vee');
symbols('arrow', 'to gets mapsto leftarrow rightarrow leftrightarrow Leftarrow Rightarrow Leftrightarrow longrightarrow hookrightarrow uparrow downarrow');
symbols('special', 'infty partial nabla forall exists neg emptyset ell hbar Re Im aleph angle prime ldots cdots vdots ddots');
for (const name of 'sin cos tan arcsin arccos arctan sinh cosh exp log ln det dim gcd ker min max inf sup lim'.split(' '))
  add('operator/' + name, '\\' + name + ' x');
for (const name of 'sum prod coprod bigcup bigcap bigoplus int iint iiint oint'.split(' '))
  add('operator/' + name, '\\' + name + '_{a}^{b}x');
for (const name of 'frac dfrac tfrac binom dbinom tbinom overset underset stackrel'.split(' '))
  add('layout/' + name, '\\' + name + '{a}{b}');
for (const name of 'sqrt overline underline hat widehat tilde widetilde vec bar dot ddot overbrace underbrace boxed mathrm mathit mathbf mathsf mathtt mathcal mathbb mathfrak boldsymbol text operatorname'.split(' ')) {
  const operand = name === 'mathcal' || name === 'mathbb' ? 'R' : 'x';
  add('layout/' + name, '\\' + name + '{' + operand + '}');
}
add('layout/indexed-root', '\\sqrt[3]{x}');
add('layout/scripts', 'a_{i}^{2}');
add('layout/left-right', '\\left(\\frac{x}{y}\\right)');
add('layout/middle', '\\left\\{x\\middle|y\\right\\}');
add('layout/angle-brackets', '\\langle x,y\\rangle');
add('layout/floor-ceiling', '\\lfloor x\\rfloor+\\lceil y\\rceil');
add('layout/abs-norm', '\\lvert x\\rvert+\\lVert y\\rVert');
add('layout/spacing', 'x\\,y\\:z\\;a\\!b\\quad c\\qquad d');
for (const env of 'matrix pmatrix bmatrix Bmatrix vmatrix Vmatrix smallmatrix'.split(' '))
  add('array/' + env, '\\begin{' + env + '}a&b\\\\c&d\\end{' + env + '}');
add('array/array', '\\begin{array}{cc}a&b\\\\c&d\\end{array}');
add('array/cases', '\\begin{cases}a&x>0\\\\b&x\\le0\\end{cases}');
add('delimiter/parentheses', 'x+y', '\\(', '\\)');
add('delimiter/brackets', 'x+y', '\\[', '\\]');
add('delimiter/double-dollar', 'x+y', '$$', '$$');
for (const env of 'equation equation* align align* alignat alignat* gather gather* multline multline* displaymath math'.split(' ')) {
  const alignat = env.startsWith('alignat');
  const body = alignat ? '{1}a&=b\\\\c&=d' : env.startsWith('align') ? 'a&=b\\\\c&=d'
    : /^(gather|multline)/.test(env) ? 'a+b\\\\c+d' : 'a+b';
  add('environment/' + env, body, '\\begin{' + env + '}', '\\end{' + env + '}');
}
add('nested/aligned', '\\begin{aligned}a&=b\\\\c&=d\\end{aligned}', '\\[', '\\]');
add('nested/split', '\\begin{split}a&=b\\\\&=c\\end{split}', '\\begin{equation}', '\\end{equation}');

symbols('relation', 'prec succ preceq succeq vdash models');
symbols('arrow', 'implies iff longleftarrow');
symbols('binary', 'ominus odot');
symbols('special', 'varnothing nexists triangle wp dagger top bot square Box diamond clubsuit heartsuit spadesuit flat sharp natural');

for (const env of ['flalign', 'flalign*', 'eqnarray', 'eqnarray*']) {
  const body = env.startsWith('flalign') ? 'a&=b&&\\\\c&=d&&' : 'a&=&b\\\\c&=&d';
  add('environment/' + env, body, '\\begin{' + env + '}', '\\end{' + env + '}');
}

const selection = new RegExp(process.env.MATH_FILTER || '.');
const selected = cases.filter(c => selection.test(c.id));
if (!selected.length) throw Error('MATH_FILTER selected zero cases.');
if (process.argv.includes('--list')) {
  for (const test of selected) console.log(test.id, test.open + test.body + test.close);
  process.exit(0);
}
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://localhost:8000';
const timeout = Number(process.env.GOATEX_TEST_TIMEOUT || 10000);

function sourceOf(group) {
  return '\\documentclass{article}\n\\usepackage{amsmath,amssymb}\n\\begin{document}\n' +
    group.map(({open, body, close}, i) => 'Sample ' + i + '. ' + open + body + close + ' End.').join('\n\n') +
    '\n\\end{document}\n';
}

// Use TeX's glyph coordinates as input. The popup, keyboard events and edits themselves use the UI.
async function targetPoint(page, span) {
  return page.evaluate(async ({start, end, before, after}) => {
    for (let p = 1; p <= PV.pages; p++) {
      const pg = await getPage(PV.hashes[p]);
      if (!pg || pg.pred) continue;
      const sp = srcPg(pg);
      let glyph = pg.ops.find(op => {
        if (op.t !== 'g') return false;
        const o = srcOff(sp, op);
        const info = glyphInfo(pg.fonts[op.f], op.c);
        return o >= start && o < end && info.a > 0 && !info.space;
      });
      if (!glyph) {
        // Some TeX primitives discard their arguments' source locations. In these fixtures the
        // full formula is the only content between the label's period and the trailing 'End.'.
        const first = pg.ops.findIndex(op => op.t === 'g' && srcOff(sp, op) === before);
        const last = pg.ops.findIndex(op => op.t === 'g' && srcOff(sp, op) === after);
        if (first < 0 || last <= first + 1) continue;
        glyph = pg.ops.slice(first + 1, last).find(op => op.t === 'g' && glyphInfo(pg.fonts[op.f], op.c).a > 0);
        if (!glyph) continue;
      }
      const el = pgEl(p), pages = document.querySelector('#pages'), k = pageScale(p);
      const fd = pg.fonts[glyph.f], info = glyphInfo(fd, glyph.c);
      const bounds = fd.font && glyphBounds(fd, glyph.c);
      const hasInk = bounds && bounds.length === 4;
      const unit = fd.size * glyph.sc * (fd.font?.m || 0);
      const gx = glyph.X + (hasInk ? ((bounds[0] + bounds[2]) * fd.xs + (bounds[1] + bounds[3]) * fd.slant) * unit / 2 : info.a * glyph.sc / 2);
      const gy = glyph.Y - (hasInk ? (bounds[1] + bounds[3]) * unit / 2 : .3 * fd.size * glyph.sc);
      const y = gy * k;
      const adjust = el.getBoundingClientRect().top + y - pages.getBoundingClientRect().top - pages.clientHeight * .42;
      pages.scrollTop += adjust;
      const rect = el.getBoundingClientRect();
      return {x: rect.left + gx * k, y: rect.top + y, p};
    }
    return null;
  }, span);
}

async function centered(box, editing) {
  const geometry = await box.evaluate(el => {
    const rect = el.getBoundingClientRect(), page = el.closest('.pg'), parent = page.getBoundingClientRect();
    const highlights = [...page.querySelectorAll('.fhl')].map(e => e.getBoundingClientRect());
    const last = highlights.sort((a,b) => a.bottom - b.bottom).pop();
    if (!last) return null;
    const midpoint = last.left + last.width / 2;
    const clampedLeft = Math.max(parent.left + 4, Math.min(midpoint - rect.width / 2, parent.right - rect.width - 4));
    return {delta: Math.abs(rect.left - clampedLeft), below: rect.top >= last.bottom - 1,
      border: parseFloat(getComputedStyle(el).borderTopWidth)};
  });
  assert(geometry && geometry.below && geometry.delta < 2, 'Popup placement: ' + JSON.stringify(geometry));
  assert.equal(geometry.border > 0, editing, 'Preview and editable borders');
}

async function verifyCase(page, test, source, i, project) {
  await page.evaluate(() => {
    if (window.mathAuditWorker === LT.w) return;
    window.mathAuditWorker = LT.w;
    window.mathAuditDone = null;
    LT.w.addEventListener('message', ({data}) => {
      if (data.type === 'done') window.mathAuditDone = {run:data.run, status:data.status};
    });
  });
  const anchor = 'Sample ' + i + '. ';
  const a = source.indexOf(anchor) + anchor.length + test.open.length;
  assert.equal(source.slice(a, a + test.body.length), test.body);
  await page.mouse.move(1, 1);
  if (await page.locator('.fbox:not(.cbox)').count()) await page.keyboard.press('Escape');
  await page.waitForFunction(source => docText() === source && !Object.keys(PV.pred || {}).length &&
    PV.srct[1]?.text === source, source, {timeout});
  const target = await targetPoint(page, {start:a, end:a + test.body.length,
    before:a - test.open.length - 2, after:a + test.body.length + test.close.length + 1});
  assert(target, 'No rendered formula glyph between source markers');
  await page.mouse.move(target.x, target.y);
  const box = page.locator('.pg .fbox:not(.cbox)');
  await page.waitForFunction(body => document.querySelector('.fview')?.textContent === body, test.body, {timeout});
  await centered(box, false);
  await page.keyboard.press('Enter');
  const input = box.locator('textarea');
  await input.waitFor({timeout});
  assert.equal(await input.inputValue(), test.body);
  await centered(box, true);
  await input.press('Control+End');
  await page.keyboard.insertText('+7');
  assert.equal(await input.inputValue(), test.body + '+7');
  await input.press('Enter');
  const pos = a + test.body.length, expected = source.slice(0, pos) + '+7' + source.slice(pos);
  assert.equal(await page.evaluate(() => docText()), expected, 'Only the formula body is modified');

  // Wait for the edited token to appear in the real TeX output at its new source location.
  // A stale page, a prediction or a source-only edit cannot satisfy this check.
  await page.waitForFunction(({p, offset}) => {
    const pg = pageNow(PV.hashes[p]);
    if (!pg || pg.pred || PV.srct[p]?.text !== docText()) return false;
    const sp = srcPg(pg);
    return pg.ops.some(op => op.t === 'g' && srcOff(sp, op) === offset && glyphInfo(pg.fonts[op.f], op.c).text === '7');
  }, {p:target.p, offset:pos + 1}, {timeout});
  await page.waitForFunction(() => window.mathAuditDone?.run === LT.seq, undefined, {timeout});
  assert.equal(await page.evaluate(() => window.mathAuditDone.status), 0, 'TeX compiler exit status');
  await waitForBrowserCheck(page, async ({project, expected}) => {
    const bytes = await LP.readFile(project, 'main.tex');
    return bytes != null && new TextDecoder().decode(bytes) === expected;
  }, {project, expected}, {timeout});
  return expected;
}

async function main() {
  const browser = await chromium.launch();
  const failures = [];
  let passed = 0;
  try {
    const page = await browser.newPage({viewport:{width:1200, height:920}});
    await page.goto(url);
    // Keep each document short so reflow does not move a test formula across page boundaries.
    for (let batch = 0; batch < selected.length; batch += 8) {
      const group = selected.slice(batch, batch + 8);
      let source = sourceOf(group);
      const project = await page.evaluate(async source => {
        const id = await LP.create('Math audit', [{path:'main.tex', data:new TextEncoder().encode(source)}]);
        go('local:' + id, 'main.tex');
        return id;
      }, source);
      await page.waitForFunction(({project, source}) => S.repo === 'local:' + project && LT.ready && LT.coldDone &&
        PV.hashes[1] && docText() === source && PV.srct[1]?.text === source && pageNow(PV.hashes[1]), {project, source}, {timeout:120000});
      for (let i = 0; i < group.length; i++) {
        const test = group[i];
        try {
          source = await verifyCase(page, test, source, i, project);
          console.log('PASS', test.id);
          passed++;
        } catch (error) {
          failures.push(test.id);
          const diagnostic = await page.evaluate(() => ({compiled:window.mathAuditDone, preview:document.querySelector('.fview')?.textContent,
            editor:document.querySelector('.fbox textarea')?.value, status:document.querySelector('#pstat')?.textContent}));
          console.error('FAIL', test.id, error.message, diagnostic);
          if (await page.locator('.fbox textarea').count()) await page.keyboard.press('Escape');
          const actual = await page.evaluate(() => docText());
          // Do not continue from corrupted source; remaining cases need an intact fixture.
          const prefix = 'Sample ' + i + '. ' + test.open;
          const original = prefix + test.body + test.close;
          const edited = prefix + test.body + '+7' + test.close;
          if (actual !== source && actual !== source.replace(original, edited)) throw Error('Unexpected change outside ' + test.id);
          source = actual;
        }
      }
    }
  } finally { await browser.close(); }
  console.log('Math workflows:', passed + '/' + selected.length, 'passed.');
  if (failures.length) throw Error('Failed: ' + failures.join(', '));
}
main().catch(error => { console.error(error); process.exitCode = 1; });
