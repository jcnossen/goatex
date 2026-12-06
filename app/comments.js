// comments.js -- Overleaf-style comments stored in .goatex/comments.json alongside the project.
//
// Each root comment anchors to a file, git commit SHA, 1-based line range, 0-based column range,
// character offsets [from, to], and surrounding quote/prefix/suffix context. While the user edits
// (Document or Split mode, including undo/redo), CodeMirror's transaction ChangeSet maps every
// anchor live so .goatex/comments.json stays in sync with uncommitted working-tree text. Replies
// link to their root comment via parent_id.

const Comments = (() => {
  const FILE = '.goatex/comments.json';
  const C = {
    repo: null,
    data: {version: 1, commit: null, comments: []},
    baseHash: null,
    exists: false,
    loaded: false,
    loading: false,
    dirty: false,
    saving: false,
    saveT: null,
    savePromise: null,
    watchBusy: false,
    filter: 'open',      // 'open' | 'resolved' | 'all'
    activeId: null,      // currently selected root comment id
    composer: null,      // {file, from, to, start_line, end_line, start_col, end_col, quote, prefix, suffix}
    deletedIds: new Set(),
    dirtyAnchors: new Set(),
    lastRenderKey: null,
  };

  function genId() {
    const t = Date.now().toString(36);
    const r = Math.random().toString(36).slice(2, 8);
    return 'c_' + t + '_' + r;
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function currentUser() {
    if (typeof me !== 'undefined' && me && me.logged_in && me.login) return me.login;
    const saved = (localStorage.getItem('gtxCommentUser') || '').trim();
    return saved || 'Author';
  }

  function setLocalUser(name) {
    const clean = String(name || '').trim().slice(0, 60);
    if (clean) localStorage.setItem('gtxCommentUser', clean);
    else localStorage.removeItem('gtxCommentUser');
  }

  function currentCommit() {
    if (typeof S === 'undefined') return null;
    const g = S.gitLast && S.gitLast.commits && S.gitLast.commits[0];
    if (g && (g.full || g.hash)) return g.full || g.hash;
    if (S.info && S.info.head) return S.info.head;
    return null;
  }

  function normData(raw) {
    if (!raw || typeof raw !== 'object') return {version: 1, commit: currentCommit(), comments: []};
    const list = Array.isArray(raw.comments) ? raw.comments.filter(x => x && typeof x === 'object' && typeof x.id === 'string') : [];
    return {
      version: 1,
      commit: typeof raw.commit === 'string' ? raw.commit : (currentCommit() || null),
      comments: list,
    };
  }

  function parseJson(text) {
    try {
      return normData(JSON.parse(text));
    } catch (e) {
      return normData(null);
    }
  }

  function serialize() {
    const commit = currentCommit() || C.data.commit || null;
    C.data.commit = commit;
    return JSON.stringify({
      version: 1,
      commit,
      comments: C.data.comments,
    }, null, 2) + '\n';
  }

  // ---------- offset <-> 1-based line, 0-based col ----------
  function offsetToLineCol(text, off) {
    const n = text.length;
    const clamped = Math.max(0, Math.min(n, off | 0));
    let line = 1, lastNl = -1;
    for (let i = 0; i < clamped; i++) {
      if (text.charCodeAt(i) === 10) { line++; lastNl = i; }
    }
    return {line, col: clamped - lastNl - 1};
  }

  function lineColToOffset(text, line, col) {
    const targetLine = Math.max(1, (line | 0) || 1);
    const targetCol = Math.max(0, (col | 0) || 0);
    let curLine = 1, pos = 0, n = text.length;
    while (curLine < targetLine && pos < n) {
      const nl = text.indexOf('\n', pos);
      if (nl < 0) return n;
      pos = nl + 1;
      curLine++;
    }
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl < 0 ? n : nl;
    return Math.min(lineEnd, pos + targetCol);
  }

  function computeAnchorFromText(text, from, to) {
    const n = text.length;
    const a = Math.max(0, Math.min(n, from | 0));
    const b = Math.max(a, Math.min(n, to | 0));
    const lcA = offsetToLineCol(text, a);
    const lcB = offsetToLineCol(text, b);
    return {
      from: a,
      to: b,
      start_line: lcA.line,
      start_col: lcA.col,
      end_line: lcB.line,
      end_col: lcB.col,
      quote: text.slice(a, Math.min(b, a + 200)),
      prefix: text.slice(Math.max(0, a - 32), a),
      suffix: text.slice(b, Math.min(n, b + 32)),
    };
  }

  function computeAnchorFromDoc(doc, from, to, prevQuote) {
    const n = doc.length;
    const a = Math.max(0, Math.min(n, from | 0));
    const b = Math.max(a, Math.min(n, to | 0));
    const la = doc.lineAt(a);
    const lb = doc.lineAt(b);
    const quote = b > a ? doc.sliceString(a, Math.min(b, a + 200)) : (prevQuote || '');
    return {
      from: a,
      to: b,
      start_line: la.number,
      start_col: a - la.from,
      end_line: lb.number,
      end_col: b - lb.from,
      quote,
      prefix: doc.sliceString(Math.max(0, a - 32), a),
      suffix: doc.sliceString(b, Math.min(n, b + 32)),
    };
  }

  function findNearest(text, needle, nearPos) {
    if (!needle) return -1;
    let best = -1, bestDist = Infinity, idx = 0;
    while (idx <= text.length) {
      const hit = text.indexOf(needle, idx);
      if (hit < 0) break;
      const d = Math.abs(hit - nearPos);
      if (d < bestDist) { bestDist = d; best = hit; }
      idx = hit + Math.max(1, needle.length);
    }
    return best;
  }

  function reanchorForFile(file, text) {
    if (!file || typeof text !== 'string') return false;
    let changed = false;
    for (const c of C.data.comments) {
      if (c.parent_id || c.file !== file) continue;
      let a = typeof c.from === 'number' ? Math.max(0, Math.min(text.length, c.from)) : null;
      let b = typeof c.to === 'number' ? Math.max(0, Math.min(text.length, c.to)) : null;
      if (a === null || b === null || b < a) {
        a = lineColToOffset(text, c.start_line || 1, c.start_col || 0);
        b = c.end_line != null ? lineColToOffset(text, c.end_line, c.end_col != null ? c.end_col : 999999) : a;
        if (b < a) b = a;
        changed = true;
      }
      const q = typeof c.quote === 'string' ? c.quote : '';
      if (q && q.length < 200 && text.slice(a, b) !== q) {
        let hit = -1;
        if (c.prefix || c.suffix) {
          const ctx = (c.prefix || '') + q + (c.suffix || '');
          const pos = findNearest(text, ctx, Math.max(0, a - (c.prefix || '').length));
          if (pos >= 0) hit = pos + (c.prefix || '').length;
        }
        if (hit < 0) hit = findNearest(text, q, a);
        if (hit >= 0) {
          a = hit;
          b = hit + q.length;
          changed = true;
        }
      }
      const anc = computeAnchorFromText(text, a, b);
      if (anc.from !== c.from || anc.to !== c.to || anc.start_line !== c.start_line || anc.end_line !== c.end_line ||
          anc.start_col !== c.start_col || anc.end_col !== c.end_col) {
        Object.assign(c, anc);
        C.dirtyAnchors.add(c.id);
        changed = true;
      } else {
        if (!c.quote && anc.quote) c.quote = anc.quote;
        if (c.prefix == null) c.prefix = anc.prefix;
        if (c.suffix == null) c.suffix = anc.suffix;
      }
    }
    return changed;
  }

  // ---------- persistence (conflict-safe merge with remote/MCP) ----------
  function mergeLists(localList, remoteList) {
    const byId = new Map();
    for (const r of remoteList) {
      if (!r || !r.id || C.deletedIds.has(r.id)) continue;
      byId.set(r.id, Object.assign({}, r));
    }
    for (const l of localList) {
      if (!l || !l.id || C.deletedIds.has(l.id)) continue;
      const r = byId.get(l.id);
      if (!r) {
        byId.set(l.id, Object.assign({}, l));
      } else {
        const lNewer = String(l.updated_at || l.created_at || '') >= String(r.updated_at || r.created_at || '');
        const merged = Object.assign({}, lNewer ? r : l, lNewer ? l : r);
        // If local editor has live anchor shifts for this comment, prefer local anchor coordinates
        if (!l.parent_id && C.dirtyAnchors.has(l.id)) {
          for (const k of ['from', 'to', 'start_line', 'end_line', 'start_col', 'end_col', 'quote', 'prefix', 'suffix']) {
            merged[k] = l[k];
          }
        }
        byId.set(l.id, merged);
      }
    }
    return [...byId.values()];
  }

  async function load(repo) {
    if (!repo) return;
    if (C.repo !== repo) {
      C.repo = repo;
      C.data = {version: 1, commit: currentCommit(), comments: []};
      C.baseHash = null;
      C.exists = false;
      C.loaded = false;
      C.dirty = false;
      C.activeId = null;
      C.composer = null;
      C.deletedIds.clear();
      C.dirtyAnchors.clear();
      clearTimeout(C.saveT);
      C.saveT = null;
    }
    if (C.loading) return;
    C.loading = true;
    try {
      const r = await api('/api/file?' + new URLSearchParams({repo, path: FILE}));
      if (C.repo !== repo) return;
      if (r.ok && r.d && typeof r.d.content === 'string') {
        C.data = parseJson(r.d.content);
        C.baseHash = r.d.hash || null;
        C.exists = true;
      } else {
        C.data = {version: 1, commit: currentCommit(), comments: []};
        C.baseHash = null;
        C.exists = false;
      }
      C.loaded = true;
      if (typeof S !== 'undefined' && S.file && S.view && S.repo === repo) {
        if (reanchorForFile(S.file, S.view.state.doc.toString())) scheduleSave(400);
      }
      render();
      redrawPages();
    } finally {
      C.loading = false;
    }
  }

  function onFileLoaded(file, text) {
    if (!C.loaded) return;
    if (reanchorForFile(file, text)) scheduleSave(400);
    render();
    redrawPages();
  }

  function scheduleSave(ms) {
    C.dirty = true;
    clearTimeout(C.saveT);
    C.saveT = setTimeout(() => { C.saveT = null; save(); }, ms == null ? 650 : ms);
  }

  async function save() {
    if (!C.repo || !C.dirty) return true;
    if (C.saving) {
      if (C.savePromise) await C.savePromise;
      if (!C.dirty) return true;
    }
    const repo = C.repo;
    C.saving = true;
    C.savePromise = (async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          if (C.repo !== repo) return false;
          const content = serialize();
          C.dirty = false;
          const body = {repo, path: FILE, content};
          if (C.baseHash) body.base = C.baseHash;
          const r = await api('/api/file', body);
          if (C.repo !== repo) return false;
          if (r.ok && r.d) {
            C.baseHash = r.d.hash || null;
            C.exists = true;
            C.deletedIds.clear();
            C.dirtyAnchors.clear();
            return true;
          }
          if (r.status === 409 && r.d && r.d.conflict && typeof r.d.content === 'string') {
            const remote = parseJson(r.d.content);
            C.data.comments = mergeLists(C.data.comments, remote.comments);
            C.baseHash = r.d.hash || null;
            C.exists = true;
            if (typeof S !== 'undefined' && S.file && S.view && S.repo === repo) {
              reanchorForFile(S.file, S.view.state.doc.toString());
            }
            C.dirty = true;
            render();
            redrawPages();
            continue;
          }
          C.dirty = true;
          return false;
        }
        return false;
      } finally {
        C.saving = false;
        C.savePromise = null;
        if (C.dirty && C.repo === repo && !C.saveT) scheduleSave(1500);
      }
    })();
    return C.savePromise;
  }

  async function flush() {
    if (C.saveT) { clearTimeout(C.saveT); C.saveT = null; }
    if (C.dirty) await save();
    else if (C.saving && C.savePromise) await C.savePromise;
  }

  // Pick up comments/replies added externally (e.g. by AI via MCP)
  async function watch() {
    if (C.watchBusy || !C.repo || !C.loaded || C.saving || C.dirty || C.saveT) return;
    if (typeof LP !== 'undefined' && LP.is(C.repo)) return;
    const repo = C.repo;
    C.watchBusy = true;
    try {
      const v = await api('/api/file/version?' + new URLSearchParams({repo, path: FILE, optional: '1'}));
      if (C.repo !== repo || C.saving || C.dirty) return;
      if (!v.ok || !v.d || v.d.exists === false || !v.d.hash) return;
      if (v.d.hash === C.baseHash) return;
      const r = await api('/api/file/version?' + new URLSearchParams({repo, path: FILE, content: '1'}));
      if (C.repo !== repo || C.saving || C.dirty || !r.ok || !r.d || typeof r.d.content !== 'string') return;
      const remote = parseJson(r.d.content);
      C.data = remote;
      C.baseHash = r.d.hash || null;
      C.exists = true;
      if (typeof S !== 'undefined' && S.file && S.view && S.repo === repo) {
        if (reanchorForFile(S.file, S.view.state.doc.toString())) scheduleSave(600);
      }
      render();
      redrawPages();
    } finally {
      C.watchBusy = false;
    }
  }

  // ---------- live CodeMirror transaction mapping ----------
  function mapped(u) {
    if (!u || !u.docChanged || !C.loaded || typeof S === 'undefined' || !S.file) return;
    const file = S.file;
    let anyChanged = false;
    for (const c of C.data.comments) {
      if (c.parent_id || c.file !== file) continue;
      let oldFrom = typeof c.from === 'number' ? c.from : null;
      let oldTo = typeof c.to === 'number' ? c.to : null;
      if (oldFrom === null || oldTo === null) {
        const oldText = u.startState.doc.toString();
        oldFrom = lineColToOffset(oldText, c.start_line || 1, c.start_col || 0);
        oldTo = c.end_line != null ? lineColToOffset(oldText, c.end_line, c.end_col != null ? c.end_col : 999999) : oldFrom;
      }
      oldFrom = Math.max(0, Math.min(u.startState.doc.length, oldFrom));
      oldTo = Math.max(oldFrom, Math.min(u.startState.doc.length, oldTo));
      let nf, nt;
      if (oldFrom < oldTo) {
        nf = u.changes.mapPos(oldFrom, 1);
        nt = u.changes.mapPos(oldTo, -1);
        if (nt < nf) nt = nf;
      } else {
        nf = nt = u.changes.mapPos(oldFrom, 1);
      }
      const anc = computeAnchorFromDoc(u.state.doc, nf, nt, c.quote);
      if (anc.from !== c.from || anc.to !== c.to || anc.start_line !== c.start_line || anc.end_line !== c.end_line ||
          anc.start_col !== c.start_col || anc.end_col !== c.end_col || anc.quote !== c.quote) {
        Object.assign(c, anc);
        C.dirtyAnchors.add(c.id);
        anyChanged = true;
      }
    }
    if (C.composer && C.composer.file === file) {
      const nf = u.changes.mapPos(Math.min(u.startState.doc.length, C.composer.from), 1);
      const nt = Math.max(nf, u.changes.mapPos(Math.min(u.startState.doc.length, C.composer.to), -1));
      C.composer = Object.assign({file}, computeAnchorFromDoc(u.state.doc, nf, nt, C.composer.quote));
    }
    if (anyChanged) {
      scheduleSave(700);
      render();
      redrawPages();
    }
  }

  // ---------- thread queries & mutations ----------
  function roots() {
    return C.data.comments.filter(c => !c.parent_id);
  }

  function repliesOf(rootId) {
    return C.data.comments
      .filter(c => c.parent_id === rootId)
      .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  }

  function openCount() {
    return C.data.comments.filter(c => !c.parent_id && c.status !== 'resolved').length;
  }

  function captureAnchor() {
    if (typeof S === 'undefined' || !S.file || !S.view) return null;
    const text = S.view.state.doc.toString();
    let a = null, b = null;
    const pr = typeof selRange === 'function' ? selRange() : null;
    if (pr && pr[1] > pr[0]) {
      a = pr[0]; b = pr[1];
    } else {
      const sel = S.view.state.selection.main;
      if (sel.from !== sel.to) {
        a = sel.from; b = sel.to;
      } else {
        const caret = (typeof PV !== 'undefined' && PV.caret && PV.caret.file === S.file) ? PV.caret.offset : sel.head;
        const pos = Math.max(0, Math.min(text.length, caret | 0));
        // Expand to word around caret, else current non-empty line
        let wa = pos, wb = pos;
        while (wa > 0 && /[^\s\\{}[\](),.;:!?]/.test(text[wa - 1])) wa--;
        while (wb < text.length && /[^\s\\{}[\](),.;:!?]/.test(text[wb])) wb++;
        if (wb > wa) {
          a = wa; b = wb;
        } else {
          const line = S.view.state.doc.lineAt(pos);
          const trimmed = line.text.trim();
          if (trimmed) {
            const lead = line.text.indexOf(trimmed);
            a = line.from + lead;
            b = a + trimmed.length;
          } else {
            a = pos; b = pos;
          }
        }
      }
    }
    return Object.assign({file: S.file}, computeAnchorFromText(text, a, b));
  }

  function openPanel(show) {
    const ws = document.querySelector('.ws');
    if (!ws) return;
    if (typeof narrow === 'function' && narrow()) {
      ws.classList.remove('showside', 'showgit');
      if (show === undefined) ws.classList.toggle('showcmt');
      else ws.classList.toggle('showcmt', !!show);
      return;
    }
    const want = show === undefined ? ws.classList.contains('nocmt') : !!show;
    ws.classList.toggle('nocmt', !want);
    localStorage.setItem('gtxCmt', want ? '1' : '0');
    const btn = document.getElementById('ctog');
    if (btn) { btn.classList.toggle('on', want); btn.setAttribute('aria-pressed', String(want)); }
    if (typeof applyCols === 'function') applyCols();
    if (document.getElementById('pages') && typeof pvRelayout === 'function') pvRelayout();
  }

  function startNew() {
    if (typeof S === 'undefined' || !S.file || !S.view) return;
    const anc = captureAnchor();
    if (!anc) return;
    C.composer = anc;
    if (C.filter === 'resolved') C.filter = 'open';
    openPanel(true);
    render(true);
    const ta = document.getElementById('cmtnewtxt');
    if (ta) { ta.focus(); }
  }

  function createRoot(text) {
    const body = String(text || '').trim();
    if (!body || !C.composer) return null;
    const ts = nowIso();
    const commit = currentCommit();
    const item = Object.assign({
      id: genId(),
      parent_id: null,
      user: currentUser(),
      text: body,
      created_at: ts,
      updated_at: ts,
      status: 'open',
      commit,
    }, C.composer);
    C.data.comments.push(item);
    C.activeId = item.id;
    C.composer = null;
    scheduleSave(50);
    render(true);
    redrawPages();
    return item;
  }

  function addReply(parentId, text) {
    const body = String(text || '').trim();
    if (!body) return null;
    const parent = C.data.comments.find(c => c.id === parentId && !c.parent_id);
    if (!parent) return null;
    const ts = nowIso();
    const reply = {
      id: genId(),
      parent_id: parent.id,
      user: currentUser(),
      text: body,
      created_at: ts,
      updated_at: ts,
    };
    C.data.comments.push(reply);
    parent.updated_at = ts;
    C.activeId = parent.id;
    scheduleSave(50);
    render(true);
    return reply;
  }

  function setStatus(id, status) {
    const c = C.data.comments.find(x => x.id === id && !x.parent_id);
    if (!c) return;
    c.status = status === 'resolved' ? 'resolved' : 'open';
    c.updated_at = nowIso();
    if (c.status === 'resolved' && C.activeId === id) C.activeId = null;
    scheduleSave(50);
    render(true);
    redrawPages();
  }

  function remove(id) {
    const target = C.data.comments.find(x => x.id === id);
    if (!target) return;
    const toRemove = new Set([id]);
    if (!target.parent_id) {
      for (const x of C.data.comments) if (x.parent_id === id) toRemove.add(x.id);
    }
    for (const rid of toRemove) C.deletedIds.add(rid);
    C.data.comments = C.data.comments.filter(x => !toRemove.has(x.id));
    if (C.activeId === id) C.activeId = null;
    scheduleSave(50);
    render(true);
    redrawPages();
  }

  // ---------- navigation: jump to anchored text on page & source ----------
  async function jumpTo(id) {
    const c = C.data.comments.find(x => x.id === id && !x.parent_id);
    if (!c) return;
    C.activeId = c.id;
    render(true);
    redrawPages();
    const goHere = async () => {
      if (typeof S === 'undefined' || !S.view) return;
      const docLen = S.view.state.doc.length;
      const from = Math.max(0, Math.min(docLen, typeof c.from === 'number' ? c.from : lineColToOffset(S.view.state.doc.toString(), c.start_line, c.start_col)));
      const to = Math.max(from, Math.min(docLen, typeof c.to === 'number' ? c.to : from));
      S.view.dispatch({selection: {anchor: from, head: to}, scrollIntoView: true});
      const box = document.getElementById('pages');
      if (box && typeof placeOf === 'function' && typeof PV !== 'undefined' && PV.pages) {
        const pos = await placeOf(from);
        if (pos && typeof pgEl === 'function') {
          const pel = pgEl(pos.p);
          const ws = typeof pageWords === 'function' ? pageWords(pos.pg) : null;
          const w = ws && ws[pos.k];
          if (pel && w) {
            const scale = pel.clientWidth / pos.pg.w;
            const y = pel.getBoundingClientRect().top + w.y0 * scale;
            const br = box.getBoundingClientRect();
            const targetScroll = box.scrollTop + y - br.top - br.height / 3;
            if (typeof glideTo === 'function') glideTo(box, targetScroll);
            else box.scrollTop = targetScroll;
          }
          if (typeof setCaret === 'function') {
            if (to > from) { PV.anchor = from; setCaret(to, pos.p, true); }
            else setCaret(from, pos.p, false);
          }
        }
      }
    };
    if (typeof S !== 'undefined' && c.file && c.file !== S.file && typeof withFile === 'function') {
      withFile(c.file, goHere);
    } else {
      await goHere();
    }
  }

  // ---------- page highlight overlay (called from preview.js drawMarks) ----------
  function redrawPages() {
    if (typeof PV === 'undefined' || typeof drawMarks !== 'function' || !PV.pages) return;
    for (let p = 1; p <= PV.pages; p++) {
      if (PV.drawn && PV.drawn[p]) drawMarks(p);
    }
  }

  function drawPage(p, pg, el, ws, al, s) {
    if (!el || !pg || typeof S === 'undefined') return;
    let layer = el.querySelector('.cmtlayer');
    const visible = C.data.comments.filter(c =>
      !c.parent_id && c.file === S.file && (c.status !== 'resolved' || c.id === C.activeId)
    );
    if (!visible.length) {
      if (layer) layer.remove();
      return;
    }
    const toks = typeof srcTokens === 'function' ? srcTokens() : [];
    if (!toks.length) {
      if (layer) layer.textContent = '';
      return;
    }
    // Build highlight boxes per comment grouped by rendered line
    let html = '';
    const pins = [];
    let maxRight = 0;
    for (let k = 0; k < ws.length; k++) if (ws[k].x1 > maxRight) maxRight = ws[k].x1;
    for (const c of visible) {
      const a = typeof c.from === 'number' ? c.from : 0;
      const b = typeof c.to === 'number' ? c.to : a;
      const lines = new Map();
      for (let k = 0; k < ws.length; k++) {
        const ti = al[k];
        if (ti < 0 || !toks[ti]) continue;
        const t = toks[ti];
        const hit = b > a ? (t.e > a && t.s < b) : (t.s <= a && a <= t.e);
        if (!hit) continue;
        const w = ws[k];
        const L = lines.get(w.line);
        if (L) { L.x0 = Math.min(L.x0, w.x0); L.x1 = Math.max(L.x1, w.x1); L.y0 = Math.min(L.y0, w.y0); L.y1 = Math.max(L.y1, w.y1); }
        else lines.set(w.line, {x0: w.x0, x1: w.x1, y0: w.y0, y1: w.y1});
      }
      if (!lines.size) continue;
      const active = c.id === C.activeId ? ' active' : '';
      const resolved = c.status === 'resolved' ? ' resolved' : '';
      let firstL = null;
      for (const L of lines.values()) {
        if (!firstL || L.y0 < firstL.y0) firstL = L;
        html += `<div class="cmthl${active}${resolved}" data-cid="${esc(c.id)}" style="left:${(L.x0 * s - 1).toFixed(1)}px;top:${(L.y0 * s - 1).toFixed(1)}px;width:${Math.max(4, (L.x1 - L.x0) * s + 2).toFixed(1)}px;height:${((L.y1 - L.y0) * s + 2).toFixed(1)}px"></div>`;
      }
      if (firstL) {
        pins.push({id: c.id, y: firstL.y0 * s, active: c.id === C.activeId, count: 1 + repliesOf(c.id).length});
      }
    }
    if (!html) {
      if (layer) layer.textContent = '';
      return;
    }
    const pinLeft = Math.min(el.clientWidth - 24, Math.max(4, maxRight * s + 6));
    pins.sort((x, y) => x.y - y.y);
    let lastPinY = -99;
    for (const pin of pins) {
      const py = Math.max(2, Math.max(pin.y, lastPinY + 20));
      lastPinY = py;
      html += `<button type="button" class="cmtpin${pin.active ? ' active' : ''}" data-cid="${esc(pin.id)}" title="Open comment thread" style="left:${pinLeft.toFixed(0)}px;top:${py.toFixed(0)}px">${pin.count}</button>`;
    }
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'cmtlayer';
      layer.addEventListener('pointerdown', (e) => {
        if (e.target.closest('.cmtpin')) e.stopPropagation();
      });
      layer.addEventListener('mousedown', (e) => {
        if (e.target.closest('.cmtpin')) e.stopPropagation();
      });
      layer.addEventListener('click', (e) => {
        const pin = e.target.closest('.cmtpin');
        if (!pin) return;
        e.stopPropagation();
        selectThread(pin.dataset.cid);
      });
      el.insertBefore(layer, el.querySelector('canvas').nextSibling);
    }
    layer.innerHTML = html;
  }

  function selectThread(id) {
    C.activeId = id;
    const c = C.data.comments.find(x => x.id === id);
    if (c && c.status === 'resolved' && C.filter === 'open') C.filter = 'all';
    openPanel(true);
    render(true);
    redrawPages();
    const card = document.querySelector(`.cmtcard[data-cid="${CSS.escape(id)}"]`);
    if (card) card.scrollIntoView({block: 'nearest'});
  }

  // ---------- panel rendering ----------
  function fmtTime(iso) {
    if (!iso) return '';
    const t = Date.parse(iso);
    if (!t) return '';
    if (typeof ago === 'function') return ago(t / 1000);
    return new Date(t).toLocaleString();
  }

  function locLabel(c) {
    const f = c.file || '';
    const base = f.includes('/') ? f.slice(f.lastIndexOf('/') + 1) : f;
    const l1 = c.start_line || 1;
    const l2 = c.end_line || l1;
    return `${base ? base + ':' : ''}L${l1}${l2 > l1 ? '-' + l2 : ''}`;
  }

  function updateBadge() {
    const n = openCount();
    const b = document.getElementById('cmtbadge');
    if (b) {
      b.textContent = n ? String(n) : '';
      b.style.display = n ? '' : 'none';
    }
  }

  function render(force) {
    updateBadge();
    const panel = document.getElementById('cmtpanel');
    if (!panel) return;
    // Preserve draft reply text and focus across background updates
    const focused = document.activeElement;
    const focusedId = focused && focused.id;
    const focusedReplyFor = focused && focused.dataset && focused.dataset.replyFor;
    const drafts = {};
    for (const inp of panel.querySelectorAll('textarea[data-reply-for], #cmtnewtxt')) {
      if (inp.value) drafts[inp.id || ('r:' + inp.dataset.replyFor)] = inp.value;
    }
    if (!force && focused && panel.contains(focused)) {
      // Avoid blowing away active typing unless forced; still update anchor badges in place
      for (const chip of panel.querySelectorAll('.cmtloc[data-cid]')) {
        const c = C.data.comments.find(x => x.id === chip.dataset.cid);
        if (c) chip.textContent = locLabel(c);
      }
      return;
    }
    const allRoots = roots();
    const openRoots = allRoots.filter(c => c.status !== 'resolved');
    const resolvedRoots = allRoots.filter(c => c.status === 'resolved');
    const shown = (C.filter === 'open' ? openRoots : C.filter === 'resolved' ? resolvedRoots : allRoots).slice();
    const curFile = typeof S !== 'undefined' ? S.file : null;
    shown.sort((a, b) => {
      const af = a.file === curFile ? 0 : 1, bf = b.file === curFile ? 0 : 1;
      if (af !== bf) return af - bf;
      if ((a.file || '') !== (b.file || '')) return String(a.file || '').localeCompare(String(b.file || ''));
      return (a.start_line || 0) - (b.start_line || 0) || String(a.created_at || '').localeCompare(String(b.created_at || ''));
    });

    const signedIn = typeof me !== 'undefined' && me && me.logged_in && me.login;
    const canAdd = typeof S !== 'undefined' && S.file && S.view && (typeof BIN === 'undefined' || !BIN.test(S.file));

    panel.innerHTML = `
      <div class="cmthead">
        <h3>Comments</h3>
        <span class="sp"></span>
        <button class="btn small primary" type="button" id="cmtaddbtn" ${canAdd ? '' : 'disabled'} title="Add a comment at selection or cursor (Ctrl+Alt+M)">+ Comment</button>
      </div>
      ${signedIn ? '' : `<div class="cmtwho"><label>As <input id="cmtuser" value="${esc(currentUser())}" placeholder="Your name" maxlength="60"></label></div>`}
      <div class="cmtfilter" role="tablist">
        <button type="button" data-f="open" class="${C.filter === 'open' ? 'on' : ''}">Open (${openRoots.length})</button>
        <button type="button" data-f="resolved" class="${C.filter === 'resolved' ? 'on' : ''}">Resolved (${resolvedRoots.length})</button>
        <button type="button" data-f="all" class="${C.filter === 'all' ? 'on' : ''}">All (${allRoots.length})</button>
      </div>
      ${C.composer ? `<form class="cmtcomp" id="cmtcomp">
        <div class="cmtcmeta">
          <span class="cmtloc">${esc(locLabel(C.composer))}</span>
          ${C.composer.quote ? `<span class="cmtquote" title="${esc(C.composer.quote)}">“${esc(C.composer.quote.slice(0, 80))}${C.composer.quote.length > 80 ? '…' : ''}”</span>` : ''}
        </div>
        <textarea id="cmtnewtxt" rows="3" placeholder="Add a comment… (Ctrl+Enter to post)">${esc(drafts['cmtnewtxt'] || '')}</textarea>
        <div class="cmtcbtns">
          <button class="btn small primary" type="submit">Comment</button>
          <button class="btn small" type="button" id="cmtcancel">Cancel</button>
        </div>
      </form>` : ''}
      <div class="cmtlist">
        ${shown.length ? shown.map(c => {
          const reps = repliesOf(c.id);
          const isRes = c.status === 'resolved';
          return `<article class="cmtcard${c.id === C.activeId ? ' active' : ''}${isRes ? ' resolved' : ''}" data-cid="${esc(c.id)}">
            <div class="cmtbar">
              <strong class="cmtauth">${esc(c.user || 'Author')}</strong>
              <span class="cmttime muted">${esc(fmtTime(c.created_at))}</span>
              <span class="sp"></span>
              <button type="button" class="cmtloc" data-cid="${esc(c.id)}" data-act="jump" title="Jump to ${esc(c.file || '')} line ${c.start_line || 1}">${esc(locLabel(c))}</button>
            </div>
            ${c.quote ? `<div class="cmtquote" data-act="jump" data-cid="${esc(c.id)}" title="Jump to anchored text">“${esc(c.quote.slice(0, 120))}${c.quote.length > 120 ? '…' : ''}”</div>` : ''}
            <div class="cmttext">${esc(c.text)}</div>
            <div class="cmtacts">
              <button type="button" class="cmtlink" data-act="${isRes ? 'reopen' : 'resolve'}" data-cid="${esc(c.id)}">${isRes ? 'Reopen' : 'Resolve'}</button>
              <button type="button" class="cmtlink danger" data-act="delete" data-cid="${esc(c.id)}">Delete</button>
            </div>
            ${reps.length ? `<div class="cmtreplies">${reps.map(r => `<div class="cmtrep" data-rid="${esc(r.id)}">
              <div class="cmtbar"><strong class="cmtauth">${esc(r.user || 'Author')}</strong><span class="cmttime muted">${esc(fmtTime(r.created_at))}</span>
              <span class="sp"></span><button type="button" class="cmtlink danger" data-act="delreply" data-cid="${esc(r.id)}" title="Delete reply">×</button></div>
              <div class="cmttext">${esc(r.text)}</div>
            </div>`).join('')}</div>` : ''}
            <form class="cmtreplyform" data-parent="${esc(c.id)}">
              <textarea rows="1" data-reply-for="${esc(c.id)}" placeholder="Reply…">${esc(drafts['r:' + c.id] || '')}</textarea>
              <button class="btn small" type="submit">Reply</button>
            </form>
          </article>`;
        }).join('') : `<div class="cmtempty muted">${C.filter === 'open' ? 'No open comments yet.' : C.filter === 'resolved' ? 'No resolved comments.' : 'No comments yet.'}</div>`}
      </div>`;

    // Bind events
    const addBtn = panel.querySelector('#cmtaddbtn');
    if (addBtn) addBtn.onclick = () => startNew();
    const userInp = panel.querySelector('#cmtuser');
    if (userInp) userInp.oninput = () => setLocalUser(userInp.value);
    for (const b of panel.querySelectorAll('.cmtfilter button')) {
      b.onclick = () => { C.filter = b.dataset.f; render(true); };
    }
    const comp = panel.querySelector('#cmtcomp');
    if (comp) {
      const ta = comp.querySelector('#cmtnewtxt');
      comp.onsubmit = (e) => { e.preventDefault(); createRoot(ta.value); };
      ta.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); createRoot(ta.value); }
        else if (e.key === 'Escape') { e.preventDefault(); C.composer = null; render(true); }
      });
      const cancel = comp.querySelector('#cmtcancel');
      if (cancel) cancel.onclick = () => { C.composer = null; render(true); };
    }
    for (const el of panel.querySelectorAll('[data-act]')) {
      el.onclick = (e) => {
        e.stopPropagation();
        const act = el.dataset.act, id = el.dataset.cid;
        if (act === 'jump') jumpTo(id);
        else if (act === 'resolve') setStatus(id, 'resolved');
        else if (act === 'reopen') setStatus(id, 'open');
        else if (act === 'delete' || act === 'delreply') remove(id);
      };
    }
    for (const card of panel.querySelectorAll('.cmtcard')) {
      card.onclick = (e) => {
        if (e.target.closest('button, textarea, input, form')) return;
        jumpTo(card.dataset.cid);
      };
    }
    for (const rf of panel.querySelectorAll('.cmtreplyform')) {
      const ta = rf.querySelector('textarea');
      const pid = rf.dataset.parent;
      rf.onsubmit = (e) => { e.preventDefault(); if (addReply(pid, ta.value)) ta.value = ''; };
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          if (addReply(pid, ta.value)) ta.value = '';
        }
      });
    }
    if (focusedId) { const el = document.getElementById(focusedId); if (el) el.focus(); }
    else if (focusedReplyFor) { const el = panel.querySelector(`textarea[data-reply-for="${CSS.escape(focusedReplyFor)}"]`); if (el) el.focus(); }
  }

  // Shortcut: Ctrl+Alt+M (Cmd+Alt+M) adds a comment at selection/caret
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.altKey && !e.shiftKey && e.key.toLowerCase() === 'm') {
      if (typeof S !== 'undefined' && S.repo && S.file && S.view) {
        e.preventDefault();
        startNew();
      }
    }
  });

  return {
    FILE,
    load,
    onFileLoaded,
    mapped,
    save,
    flush,
    watch,
    drawPage,
    redrawPages,
    openPanel,
    startNew,
    createRoot,
    addReply,
    setStatus,
    remove,
    jumpTo,
    render,
    getState: () => C,
  };
})();
