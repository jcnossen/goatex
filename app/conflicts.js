// conflicts.js -- a file with git's conflict markers (a pull whose changes clash with yours):
// both versions typeset on the page, one after the other, yours tinted blue and the other one
// orange, with a card at each conflict: Keep mine / Keep theirs / Keep both / Edit. Hovering a
// choice typesets the page with it (a preview); a click makes it an edit of the text (undoable).
//
// The marker lines never reach TeX: the text TeX reads (cfTex) has them -- and, in a preview, the
// lines of the side not shown -- turned into comments by putting a % in place of each line's first
// character. That keeps the text exactly as long, so every position on the page is still the
// editor's (clicking, the caret, the marks).

const CF = {
  preview: null,   // {i, side: 'mine' | 'theirs'}: the conflict whose choice is hovered
  memo: {text: null, list: []},
  hold: {},        // conflict index -> the card's place while it is hovered (it does not jump)
};
const CF_START = /^<{7}(?: |\r?$)/m;

// the conflicts of text: [{a, b: the whole block [a, b) (its last line's newline included),
//   mine, theirs: [from, to) of each side's lines, base: [from, to) | null (diff3 style),
//   marks: the marker lines' starts, mineFirst}]
function cfList(text) {
  if (CF.memo.text === text) return CF.memo.list;
  const list = [];
  if (CF_START.test(text)) {
    let pos = 0, cur = null;
    while (pos < text.length) {
      const nl = text.indexOf('\n', pos), end = nl < 0 ? text.length : nl + 1;
      const line = text.slice(pos, nl < 0 ? text.length : nl).replace(/\r$/, '');
      if (/^<{7}(?: |$)/.test(line)) cur = {a: pos, l1: line.slice(8).trim(), s1: [end, end], marks: [pos], st: 1};
      else if (cur && cur.st === 1 && /^\|{7}(?: |$)/.test(line)) { cur.s1[1] = pos; cur.base = [end, end]; cur.marks.push(pos); cur.st = 2; }
      else if (cur && cur.st < 3 && line === '=======') {
        if (cur.st === 1) cur.s1[1] = pos; else cur.base[1] = pos;
        cur.s2 = [end, end]; cur.marks.push(pos); cur.st = 3;
      } else if (cur && cur.st === 3 && /^>{7}(?: |$)/.test(line)) {
        cur.s2[1] = pos; cur.marks.push(pos); cur.b = end;
        // (whose side comes first: yours, but for a pull's autostash -- "Updated upstream" first --
        // and a rebase's, where HEAD is the other side's commits)
        const mineFirst = !/^Updated upstream$/.test(cur.l1) && !CF.rebase;
        list.push({a: cur.a, b: cur.b, base: cur.base || null, marks: cur.marks, mineFirst,
                   mine: mineFirst ? cur.s1 : cur.s2, theirs: mineFirst ? cur.s2 : cur.s1});
        cur = null;
      }
      pos = end;
    }
  }
  CF.memo = {text, list};
  return list;
}

// the text TeX reads: the markers (and a hovered choice's other side) commented out, same length
function cfTex(text) {
  const cs = cfList(text);
  if (!cs.length) return text;
  const at = [];
  const lines = (r) => { for (let p = r[0]; p < r[1]; p = text.indexOf('\n', p) + 1 || r[1]) at.push(p); };
  cs.forEach((c) => {
    for (const m of c.marks) at.push(m);
    if (c.base) lines(c.base);
    const pv = cfPv(text, c);
    if (pv === 'mine') lines(c.theirs);
    else if (pv === 'theirs') lines(c.mine);
  });
  at.sort((x, y) => x - y);
  let out = '', last = 0;
  for (const p of at) {
    if (p < last || p >= text.length) continue;
    const c = text.charCodeAt(p), two = c >= 0xd800 && c < 0xdc00;   // (a surrogate pair: both halves)
    out += text.slice(last, p) + (two ? '%%' : '%');
    last = p + (two ? 2 : 1);
  }
  return out + text.slice(last);
}

// the change from text a to b as one replacement {from, to, insert} (their differing middle)
function cfDelta(a, b) {
  const n = Math.min(a.length, b.length);
  let p = 0;
  while (p < n && a.charCodeAt(p) === b.charCodeAt(p)) p++;
  if (p > 0 && (a.charCodeAt(p - 1) & 0xfc00) === 0xd800) p--;
  let s = 0;
  while (s < n - p && a.charCodeAt(a.length - 1 - s) === b.charCodeAt(b.length - 1 - s)) s++;
  if (s > 0 && (a.charCodeAt(a.length - s) & 0xfc00) === 0xdc00) s--;
  return {from: p, to: a.length - s, insert: b.slice(p, b.length - s)};
}

// the conflicts of the open file
function cfNow() { return S.view ? cfList(docText()) : []; }

// the side a hovered choice shows of conflict c of text (null: both). A preview is of the text as it
// was when hovered, the conflict at its place in it: any edit since (typing, undo, another file) ends it.
function cfPv(text, c) { const v = CF.preview; return v && v.a === c.a && v.text === text ? v.side : null; }

// a choice for the conflict at offset a: the block replaced by the side(s) kept -- an edit like any
// other (undo brings it back)
function cfChoose(a, how) {
  const text = docText(), c = cfList(text).find((x) => x.a === a);
  if (!c) return;
  CF.preview = null; CF.hold = {};
  const side = (r) => text.slice(r[0], r[1]);
  const ins = how === 'mine' ? side(c.mine) : how === 'theirs' ? side(c.theirs) : side(c.mine) + side(c.theirs);
  if (!PV.caret) PV.caret = {offset: c.a, p: null, file: S.file};
  edit(c.a, c.b, ins);
  // (the caret where the conflict was -- Edit: both kept, to be edited there --; the page has the
  // keys, so Ctrl+Z brings the conflict back)
  setCaret(c.a + ins.search(/\S|$/));
  cfRedraw();
  if (typeof drawOpConflicts === 'function') drawOpConflicts();
}

// a choice hovered for the conflict at offset a: the page typeset with it (side null: both again)
function cfPreview(a, side) {
  const text = S.view ? docText() : null;
  const cur = CF.preview && CF.preview.text === text ? CF.preview : null;
  if (side ? cur && cur.a === a && cur.side === side : !cur) { if (!side) CF.preview = null; return; }
  CF.preview = side ? {a, side, text} : null;
  if (typeof LT !== 'undefined' && LT.ready && LT.w) LT.edit(null, true);
  cfRedraw();
}

// (every page drawn: a card on a page out of view must not be left showing a conflict that moved)
function cfRedraw() { for (let p = 1; p <= PV.pages; p++) if (PV.drawn[p]) drawMarks(p); }

// the token index of offset o (srcTokens is sorted)
function cfTok(toks, o) {
  let lo = 0, hi = toks.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (toks[m].s < o) lo = m + 1; else hi = m; }
  return lo;
}

// where conflict c starts on page p, in CSS px of the page element: {x, y} (null: not on it)
function cfPlace(c, p, pg, s) {
  const toks = srcTokens();
  for (const r of [c.mine, c.theirs]) {
    for (let i = cfTok(toks, r[0]), n = 0; i < toks.length && toks[i].s < r[1] && n < 40; i++, n++) {
      if (toks[i].hid) continue;
      const pos = posOfSync(toks[i].s, p);
      if (pos && pos.p === p) { const g = xyOf(pos.pg, pos.k, pos.c); return {x: g.x * s, y: g.y0 * s}; }
    }
  }
  return null;
}

// a conflict's card (made once; drawing again moves it and updates it -- never replaced under the
// pointer, which would lose a click)
function cfCard(box, a) {
  let card = box.querySelector(`.cfcard[data-a="${a}"]`);
  if (card) return card;
  card = document.createElement('div');
  card.className = 'cfcard'; card.dataset.a = a;
  const host = (S.info && S.info.host) || 'GitHub';
  card.innerHTML = `<span class="cfw">Conflict<span class="n"></span>: <b class="m">yours</b> and <b class="t">${esc(host)}'s</b></span>`
    + '<button data-k="mine">Keep mine</button><button data-k="theirs">Keep theirs</button><button data-k="both">Keep both</button><button data-k="edit">Edit</button>';
  // (the page under it takes no click: a card is not text to put the caret in)
  for (const ev of ['pointerdown', 'mousedown', 'touchstart', 'contextmenu', 'dblclick']) card.addEventListener(ev, (e) => e.stopPropagation());
  const ca = () => +card.dataset.a;
  card.onpointerenter = () => { CF.hold[ca()] = {p: +card.dataset.p, x: +card.dataset.x, y: +card.dataset.y}; };
  card.onpointerleave = () => { delete CF.hold[ca()]; clearTimeout(CF.leaveT); CF.leaveT = setTimeout(() => cfPreview(ca(), null), 120); };
  for (const b of card.querySelectorAll('button')) {
    const k = b.dataset.k;
    b.onpointerenter = (e) => { if (e.pointerType === 'touch') return; clearTimeout(CF.leaveT); cfPreview(ca(), k === 'mine' || k === 'theirs' ? k : null); };
    b.onclick = (e) => { e.stopPropagation(); cfChoose(ca(), k); };
  }
  box.appendChild(card);
  return card;
}

// page p's conflict layer: the words of each side tinted, a card at each conflict
function cfDrawPage(p, pg, el, ws, al, s) {
  let box = el.querySelector('.cfl');
  const cs = cfNow(), text = docText();
  if (cs.length !== CF.shownN) { CF.shownN = cs.length; if (typeof drawOpConflicts === 'function') setTimeout(drawOpConflicts, 0); }
  if (!cs.length) { if (box) box.remove(); return; }
  if (!box) {
    box = document.createElement('div'); box.className = 'cfl';
    box.innerHTML = '<div class="cft"></div>';
    el.insertBefore(box, el.querySelector('canvas').nextSibling);
  }
  const toks = srcTokens();
  const inR = (o, r) => o >= r[0] && o < r[1];
  let html = '';
  for (let k = 0; k < ws.length; k++) {
    if (al[k] < 0) continue;
    const o = toks[al[k]] && toks[al[k]].s;
    const c = cs.find((c) => o >= c.a && o < c.b);
    if (!c) continue;
    const cls = inR(o, c.mine) ? 'm' : inR(o, c.theirs) ? 't' : null;
    if (!cls) continue;
    const w = ws[k];
    html += `<i class="${cls}" style="left:${(w.x0 * s - 1).toFixed(1)}px;top:${(w.y0 * s - 1).toFixed(1)}px;width:${((w.x1 - w.x0) * s + 2).toFixed(1)}px;height:${((w.y1 - w.y0) * s + 2).toFixed(1)}px"></i>`;
  }
  box.firstChild.innerHTML = html;
  // (the card in the page's right margin, beside the conflict, where it is wide enough: else above it)
  let colR = 0;
  for (const w of ws) if (w.x1 > colR) colR = w.x1;
  colR *= s;
  const room = el.clientWidth - colR - 14, side = room >= 108, shown = new Set();
  cs.forEach((c, i) => {
    const at = CF.hold[c.a] && CF.hold[c.a].p === p ? CF.hold[c.a] : cfPlace(c, p, pg, s);
    if (!at) return;
    shown.add(String(c.a));
    const card = cfCard(box, c.a);
    card.classList.toggle('side', side);
    Object.assign(card.dataset, {p, x: at.x, y: at.y});
    const top = side ? Math.max(2, at.y - 8) : Math.max(2, at.y - 62);
    const left = side ? colR + 10 : Math.max(4, Math.min(at.x - 12, el.clientWidth - 330));
    Object.assign(card.style, {left: left.toFixed(0) + 'px', top: top.toFixed(0) + 'px', width: side ? Math.min(150, room).toFixed(0) + 'px' : ''});
    card.querySelector('.n').textContent = cs.length > 1 ? ` ${i + 1}/${cs.length}` : '';
    const pv = cfPv(text, c);
    for (const b of card.querySelectorAll('button')) b.classList.toggle('on', b.dataset.k === pv);
  });
  for (const card of box.querySelectorAll('.cfcard')) {
    if (shown.has(card.dataset.a)) continue;
    // (its conflict gone or moved: a preview it was showing ends with it)
    if (CF.preview && String(CF.preview.a) === card.dataset.a) setTimeout(() => cfPreview(+card.dataset.a, null), 0);
    card.remove();
  }
}

// the page scrolled to conflict i, its card a third of the way down (the Git panel's links)
function cfShow(i) {
  const c = cfNow()[i], box = $('#pages');
  if (!c || !box) return;
  const to = (y) => { const b = box.getBoundingClientRect(); glideTo(box, box.scrollTop + y - b.top - b.height / 3); };
  const card = document.querySelector(`.cfcard[data-a="${c.a}"]`);
  if (card) { to(card.getBoundingClientRect().top); return; }
  // (its page not drawn yet: by its first word that is on a page)
  const toks = srcTokens();
  for (let t = cfTok(toks, c.a); t < toks.length && toks[t].s < c.b; t++) {
    for (let p = 1; p <= PV.pages; p++) {
      const pos = posOfSync(toks[t].s, p);
      if (pos && pos.p === p) { const g = xyOf(pos.pg, pos.k, pos.c); to(pgEl(p).getBoundingClientRect().top + g.y0 * pageScale(p) - 40); return; }
    }
  }
}

(function cfCss() {
  const st = document.createElement('style');
  st.textContent = `.pg .cfl { position:absolute; left:0; top:0; right:0; bottom:0; pointer-events:none; }
.pg .cfl i { position:absolute; border-radius:2px; }
.pg .cfl i.m { background:rgba(47,111,235,.17); }
.pg .cfl i.t { background:rgba(234,120,30,.24); }
.cfcard { position:absolute; pointer-events:auto; z-index:5; display:flex; align-items:center; gap:4px; flex-wrap:wrap; max-width:330px;
  background:#fff; border:1px solid #d6d9de; border-radius:8px; box-shadow:0 2px 10px rgba(0,0,0,.14); padding:4px 6px; font:12px system-ui, sans-serif; color:#333; }
.cfcard .cfw { width:100%; color:#555; }
.cfcard.side { flex-direction:column; align-items:stretch; padding:5px; }
.cfcard.side .cfw { line-height:1.3; margin-bottom:1px; }
.cfcard.side button { text-align:left; }
.cfcard b.m { color:#2f6feb; } .cfcard b.t { color:#d0650f; }
.cfcard button { font:12px system-ui, sans-serif; border:1px solid #cfd3d8; background:#f6f7f9; border-radius:5px; padding:2px 7px; cursor:pointer; }
.cfcard button:hover, .cfcard button.on { background:#e9eef8; border-color:#9db4e8; }
.cfcard button[data-k=theirs]:hover, .cfcard button[data-k=theirs].on { background:#fbeee2; border-color:#e7b58a; }`;
  document.head.appendChild(st);
})();
