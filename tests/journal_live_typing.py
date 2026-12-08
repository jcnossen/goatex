#!/usr/bin/env python3
"""Systematic Document-view live-typing and flip-flop test across all 11 journal templates.

Runs against a local GOATeX instance (default http://127.0.0.1:8089) using Python Playwright:
  python tests/journal_live_typing.py [template ...]
"""
import json
import os
import sys
import time
from playwright.sync_api import sync_playwright

URL = os.environ.get('GOATEX_URL', 'http://127.0.0.1:8089/')
TIMEOUT_MS = 120_000

JOURNALS = [
    'optica', 'science', 'aps', 'aip', 'ieee', 'elsevier',
    'mnras', 'scientificreports', 'plosone', 'springer', 'pnas',
]

# Visible target words to click in each template: (section label, word in body/abstract)
TARGETS = {
    'optica': [('abstract', 'summary'), ('body', 'introduces')],
    'science': [('abstract', 'research'), ('body', 'starts'), ('summary', 'sentence')],
    'aps': [('abstract', 'found'), ('body', 'entries')],
    'aip': [('abstract', 'found'), ('body', 'entries')],
    'ieee': [('abstract', 'found'), ('body', 'starts')],
    'elsevier': [('abstract', 'found'), ('body', 'entries')],
    'mnras': [('abstract', 'observations'), ('body', 'astronomical')],
    'scientificreports': [('abstract', 'approach'), ('body', 'question'), ('results', 'findings')],
    'plosone': [('abstract', 'objective'), ('body', 'problem')],
    'springer': [('abstract', 'purpose'), ('body', 'entries')],
    'pnas': [('abstract', 'found'), ('body', 'entries')],
}

# Longer burst that also triggers line wrapping on narrow/starter lines (no trailing space before an existing space)
BURST = 'alpha beta gamma delta epsilon zeta'


def wait_settled(page, timeout=TIMEOUT_MS):
    page.wait_for_function(
        """() => (
            typeof LT !== 'undefined' && LT.ready &&
            PV.hashes[1] && pageNow(PV.hashes[1]) &&
            !Object.keys(PV.pred || {}).length &&
            PV.srct && PV.srct[1] && PV.srct[1].text === docText()
        )""",
        timeout=timeout,
    )


def click_word(page, word):
    pt = page.evaluate(
        """(target) => {
            const lc = target.toLowerCase();
            for (let p = 1; p <= PV.pages; p++) {
                const pg = pageNow(PV.hashes[p]);
                if (!pg) continue;
                const ws = pageWords(pg), al = alignPage(pg);
                const k = ws.findIndex((w, i) => w.n === lc && al[i] >= 0);
                if (k < 0) continue;
                const w = ws[k], el = pgEl(p), box = document.querySelector('#pages');
                const s = el.clientWidth / pg.w;
                // Scroll #pages so the target word sits vertically centered in the scroll viewport (below toolbar)
                if (box) {
                    const yInEl = ((w.y0 + w.y1) * 0.5) * s;
                    box.scrollTop = Math.max(0, el.offsetTop + yInEl - box.clientHeight * 0.5);
                }
                const r = el.getBoundingClientRect();
                return {
                    p,
                    x: r.left + w.x1 * s - 2,
                    y: r.top + ((w.y0 + w.y1) * 0.5) * s,
                    v: w.lv,
                    wText: w.t,
                    alTok: al[k],
                    elRect: {top: r.top, bottom: r.bottom, left: r.left, right: r.right},
                };
            }
            return null;
        }""",
        word,
    )
    if not pt:
        return None
    page.mouse.click(pt['x'], pt['y'])
    try:
        page.wait_for_function('() => !!PV.caret && !!PV.cd', timeout=15_000)
    except Exception:
        dbg = page.evaluate('() => ({caret: PV.caret, cd: PV.cd, pages: PV.pages, srct1: !!PV.srct?.[1], hash1: PV.hashes[1]})')
        raise AssertionError(f'Click at ({pt["x"]:.1f},{pt["y"]:.1f}) on "{pt["wText"]}" did not set caret; pt={pt} dbg={dbg}')
    return pt


def install_trace(page):
    page.evaluate(
        """() => {
            if (window.__traceInstalled) {
                window.__trace = {paints: [], carets: [], tpara: [], errors: []};
                return;
            }
            window.__traceInstalled = true;
            window.__trace = {paints: [], carets: [], tpara: [], errors: []};
            const origDraw = drawPage;
            window.drawPage = async function (p, force, band) {
                const res = await origDraw.apply(this, arguments);
                const pg = pageNow(PV.hashes[p]);
                const txt = pg ? pageWords(pg).map(w => w.t).join(' ') : '';
                window.__trace.paints.push({
                    t: Math.round(performance.now()),
                    p,
                    h: PV.hashes[p],
                    pred: !!(pg && pg.pred),
                    shownAt: PV.shownAt ? PV.shownAt[p] : undefined,
                    predAt: PV.predAt ? PV.predAt[p] : undefined,
                    txt,
                });
                return res;
            };
            const origPaint = paintCaret;
            window.paintCaret = function () {
                const res = origPaint.apply(this, arguments);
                if (PV.cd) {
                    window.__trace.carets.push({
                        t: Math.round(performance.now()),
                        p: PV.cd.p,
                        x: Math.round(PV.cd.x / 65536),
                        v: Math.round(PV.cd.v / 65536),
                        o: PV.caret ? PV.caret.offset : -1,
                    });
                }
                return res;
            };
            const origTpara = pvTexPara;
            window.pvTexPara = function (text, ofText, seq, tex) {
                const beforeH = PV.cd ? PV.hashes[PV.cd.p] : null;
                const res = origTpara.apply(this, arguments);
                const afterH = PV.cd ? PV.hashes[PV.cd.p] : null;
                window.__trace.tpara.push({
                    seq,
                    used: afterH !== beforeH,
                    why: LEARN.why,
                });
                return res;
            };
        }"""
    )


def test_template(context, template):
    page = context.new_page()
    console_errors = []
    page.on('pageerror', lambda e: console_errors.append(f'pageerror: {e}'))
    page.on('console', lambda m: console_errors.append(f'console.{m.type}: {m.text}') if m.type == 'error' else None)
    step = 'open'
    results = []
    try:
        page.goto(URL, timeout=30_000)
        page.locator('#lpnew').click()
        page.locator(f'input[name=lpt][value="{template}"]').check()
        page.locator('#lpname').fill(f'Live typing {template}')
        page.locator('#lpmake').click()
        step = 'initial render'
        wait_settled(page)

        # Verify TeX had no compilation error on open
        diag = page.evaluate('() => (typeof LT !== "undefined" && LT.diagnostic) || ""')
        if diag:
            raise AssertionError(f'Initial TeX diagnostic: {diag}')

        install_trace(page)

        for label, word in TARGETS.get(template, [('body', 'the')]):
            step = f'{label}: click "{word}"'
            pt = click_word(page, word)
            if not pt:
                # Fallback to first aligned word on page 1 if starter text changed
                raise AssertionError(f'Word "{word}" not found on rendered pages')

            page.evaluate('() => { window.__trace = {paints: [], carets: [], tpara: [], errors: []}; }')
            start_off = page.evaluate('() => PV.caret.offset')
            before_doc = page.evaluate('() => docText()')

            step = f'{label}: type burst'
            page.keyboard.type(' ' + BURST, delay=55)
            wait_settled(page)

            after_burst = page.evaluate('() => docText()')
            expected = before_doc[:start_off] + ' ' + BURST + before_doc[start_off:]
            if after_burst != expected:
                ctx_a = after_burst[max(0, start_off - 20):start_off + len(BURST) + 30]
                ctx_e = expected[max(0, start_off - 20):start_off + len(BURST) + 30]
                raise AssertionError(
                    f'Source mismatch after burst in {label}: got {ctx_a!r} vs expected {ctx_e!r}'
                )

            analysis = page.evaluate(
                """({p, words}) => {
                    const paints = window.__trace.paints.filter(e => e.p === p);
                    let maxSeen = 0;
                    const flips = [];
                    for (const e of paints) {
                        const lc = e.txt.toLowerCase();
                        let seen = 0;
                        for (const w of words) if (lc.includes(w)) seen++;
                        if (seen < maxSeen) {
                            flips.push({h: e.h, pred: e.pred, seen, maxSeen, shownAt: e.shownAt, predAt: e.predAt});
                        } else {
                            maxSeen = seen;
                        }
                    }
                    const carets = window.__trace.carets;
                    const wrongPage = carets.filter(c => c.p !== p).length;
                    // Check for wild vertical caret jumps (> 120pt) back and forth during single-para typing
                    let maxVJump = 0;
                    const vJumps = [];
                    for (let i = 1; i < carets.length; i++) {
                        const dv = Math.abs(carets[i].v - carets[i - 1].v);
                        if (dv > maxVJump) maxVJump = dv;
                        if (dv > 100) vJumps.push({from: carets[i - 1], to: carets[i], dv});
                    }
                    const tp = window.__trace.tpara;
                    const tpUsed = tp.filter(x => x.used).length;
                    const tpWhys = {};
                    for (const x of tp) if (!x.used && x.why) tpWhys[x.why] = (tpWhys[x.why] || 0) + 1;
                    return {
                        paints: paints.length,
                        predPaints: paints.filter(e => e.pred).length,
                        maxSeen,
                        flips,
                        wrongPage,
                        maxVJump,
                        vJumps,
                        tpTotal: tp.length,
                        tpUsed,
                        tpWhys,
                        finalCd: PV.cd ? {p: PV.cd.p, x: Math.round(PV.cd.x / 65536), v: Math.round(PV.cd.v / 65536)} : null,
                    };
                }""",
                {'p': pt['p'], 'words': ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta']},
            )

            if analysis['maxSeen'] < 6:
                raise AssertionError(f'{label}: only {analysis["maxSeen"]}/6 words rendered on page')
            if analysis['flips']:
                raise AssertionError(f'{label}: BACKWARD FLIP-FLOPS: {json.dumps(analysis["flips"])}')
            if analysis['wrongPage']:
                raise AssertionError(f'{label}: caret jumped to wrong page {analysis["wrongPage"]} times')
            if analysis['vJumps']:
                raise AssertionError(f'{label}: wild caret vertical jumps: {json.dumps(analysis["vJumps"])}')
            tp_excs = {k: v for k, v in analysis['tpWhys'].items() if k.startswith('exception ')}
            if tp_excs:
                raise AssertionError(f'{label}: texParaPage exceptions: {json.dumps(tp_excs)}')

            # Backspace " zeta"
            step = f'{label}: backspace'
            for _ in range(len(' zeta')):
                page.keyboard.press('Backspace', delay=40)
            wait_settled(page)
            after_del = page.evaluate('() => docText()')
            expected_del = before_doc[:start_off] + ' alpha beta gamma delta epsilon' + before_doc[start_off:]
            if after_del != expected_del:
                raise AssertionError(f'{label}: source mismatch after backspace')

            still_zeta = page.evaluate(
                '(p) => { const pg = pageNow(PV.hashes[p]); return pg ? pageWords(pg).some(w => w.n === "zeta") : false; }',
                pt['p'],
            )
            if still_zeta:
                raise AssertionError(f'{label}: deleted word "zeta" still visible after settle')

            results.append(
                f'{label}[paints={analysis["paints"]} tp={analysis["tpUsed"]}/{analysis["tpTotal"]} '
                f'flips=0 maxVJump={analysis["maxVJump"]}pt whys={analysis["tpWhys"]}]'
            )

        if console_errors:
            raise AssertionError('Console errors: ' + '; '.join(console_errors[:5]))
        print(f'PASS {template:18s} ' + ' | '.join(results), flush=True)
        return True
    except Exception as exc:
        try:
            st = page.evaluate(
                '() => [document.querySelector("#pstat")?.textContent, document.querySelector("#estat")?.textContent, typeof LT !== "undefined" && LT.diagnostic].filter(Boolean).join(" / ")'
            )
        except Exception:
            st = ''
        print(f'FAIL {template:18s} at {step}: {exc} ({st})', flush=True)
        return False
    finally:
        page.close()


def find_chromium():
    env = os.environ.get('GOATEX_CHROME')
    if env and os.path.isfile(env):
        return env
    base = os.path.join(os.environ.get('LOCALAPPDATA', ''), 'ms-playwright')
    if os.path.isdir(base):
        for name in sorted(os.listdir(base), reverse=True):
            for sub in ('chrome-win64/chrome.exe', 'chrome-win/chrome.exe'):
                cand = os.path.join(base, name, sub)
                if os.path.isfile(cand):
                    return cand
    return None


def main():
    keys = sys.argv[1:] if len(sys.argv) > 1 else JOURNALS
    ok = 0
    exe = find_chromium()
    with sync_playwright() as p:
        browser = p.chromium.launch(executable_path=exe) if exe else p.chromium.launch()
        context = browser.new_context(viewport={'width': 1280, 'height': 840})
        try:
            for k in keys:
                if test_template(context, k):
                    ok += 1
        finally:
            browser.close()
    print(f'\nSUMMARY: {ok}/{len(keys)} journal templates passed', flush=True)
    if ok != len(keys):
        sys.exit(1)


if __name__ == '__main__':
    main()
