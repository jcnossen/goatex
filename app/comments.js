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
    peek: false,         // (that thread open only while the mouse is over it -- its marker or its text)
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
      // (a repository with no comments yet has no file: asked as optional, not a 404 -- a project
      // kept in the browser, localproj.js, answers /api/file itself)
      const local = typeof LP !== 'undefined' && LP.is(repo);
      const r = local ? await api('/api/file?' + new URLSearchParams({repo, path: FILE}))
        : await api('/api/file/version?' + new URLSearchParams({repo, path: FILE, optional: '1', content: '1'}));
      if (C.repo !== repo) return;
      if (r.ok && r.d && r.d.exists !== false && typeof r.d.content === 'string') {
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
    } finally {
      C.loading = false;
    }
  }

  function onFileLoaded(file, text) {
    if (!C.loaded) return;
    if (reanchorForFile(file, text)) scheduleSave(400);
    render();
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
    // (the selection where the last focus was: the pages' or the source's)
    const onPage = pagesShown() && C.lastFocus !== 'src';
    const pr = onPage && typeof selRange === 'function' ? selRange() : null;
    if (pr && pr[1] > pr[0]) {
      a = pr[0]; b = pr[1];
    } else {
      const sel = S.view.state.selection.main;
      if (sel.from !== sel.to) {
        a = sel.from; b = sel.to;
      } else {
        const caret = (onPage && typeof PV !== 'undefined' && PV.caret && PV.caret.file === S.file) ? PV.caret.offset : sel.head;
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

  // ---------- the overlay: comments on the pages and in the LaTeX source ----------
  // No panel: every root comment is a highlight over the text it is anchored to (from..to) and a
  // folded marker beside its first line, on the page and in the source. A click on a marker
  // unfolds the thread there, as a card over the page or the source: the conversation, a reply,
  // Resolve, Delete. The Comment button (or Ctrl+Alt+M): a new comment's card at the selection.
  // The Comments button shows or hides them all.
  const hidden = () => localStorage.getItem('gtxCmtHide') === '1';
  const NEW = '__new';
  function syncButton() {
    const btn = document.getElementById('ctog'), on = !hidden();
    if (btn) { btn.classList.toggle('on', on); btn.setAttribute('aria-pressed', String(on)); }
  }
  function toggle(show) {
    const want = show === undefined ? hidden() : !!show;
    localStorage.setItem('gtxCmtHide', want ? '0' : '1');
    if (!want) { C.activeId = null; C.composer = null; }
    syncButton();
    redrawAll();
  }
  function openPanel(show) { toggle(show); }   // (the old name)

  // (where the last focus was: the source or the pages -- a new comment's card goes there)
  document.addEventListener('focusin', (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('.cm-editor')) C.lastFocus = 'src';
    else if (t.id === 'pkb' || t.closest('#pages')) C.lastFocus = 'page';
  });
  const pagesShown = () => typeof mode === 'function' && mode() !== 'latex' && !!document.getElementById('pages') &&
    typeof PV !== 'undefined' && PV.pages > 0;
  const sourceShown = () => {
    if (typeof S === 'undefined' || !S.view) return false;
    const ws = document.querySelector('.ws');
    return !!ws && (ws.classList.contains('nopv') || !ws.classList.contains('docview'));
  };

  function startNew() {
    if (typeof S === 'undefined' || !S.file || !S.view) return;
    const anc = captureAnchor();
    if (!anc) return;
    if (hidden()) toggle(true);
    C.composer = anc;
    C.activeId = null;
    C.where = !pagesShown() ? 'src' : !sourceShown() ? 'page' : (C.lastFocus === 'src' ? 'src' : 'page');
    C.focusNext = true;   // (its card's textarea focused when it is made: in the source, a frame later)
    redrawAll();
    // (the selection not on a page -- the preamble, another file's text: the card in the source)
    if (!document.querySelector('.cmtcard') && C.where === 'page' && sourceShown()) { C.where = 'src'; drawSource(); }
  }

  function openThread(id, where) {
    if (C.activeId === id && C.where === where && C.peek) C.peek = false;   // (hovered, then clicked: kept open)
    else if (C.activeId === id && C.where === where) C.activeId = null;   // (its marker again: folded)
    else { C.activeId = id; C.where = where; C.peek = false; }
    C.composer = null;
    redrawAll();
  }
  function fold() {
    C.activeId = null; C.composer = null; C.peek = false;
    redrawAll();
  }
  function focusCard() {
    const ta = document.querySelector('.cmtcard textarea');
    if (ta) ta.focus({preventScroll: true});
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
    C.activeId = null;   // (posted: folded to its marker)
    C.composer = null;
    scheduleSave(50);
    redrawAll();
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
    C.focusNext = true;
    redrawAll(true);
    return reply;
  }

  function setStatus(id, status) {
    const c = C.data.comments.find(x => x.id === id && !x.parent_id);
    if (!c) return;
    c.status = status === 'resolved' ? 'resolved' : 'open';
    c.updated_at = nowIso();
    if (c.status === 'resolved' && C.activeId === id) C.activeId = null;
    scheduleSave(50);
    redrawAll(true);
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
    redrawAll(true);
  }

  // ---------- navigation: the comment's text selected, its thread open ----------
  async function jumpTo(id) {
    const c = C.data.comments.find(x => x.id === id && !x.parent_id);
    if (!c) return;
    const goHere = async () => {
      if (typeof S === 'undefined' || !S.view) return;
      const docLen = S.view.state.doc.length;
      const from = Math.max(0, Math.min(docLen, typeof c.from === 'number' ? c.from : lineColToOffset(S.view.state.doc.toString(), c.start_line, c.start_col)));
      const to = Math.max(from, Math.min(docLen, typeof c.to === 'number' ? c.to : from));
      if (!pagesShown()) {
        S.view.dispatch({selection: {anchor: from, head: to}, effects: CM.EditorView.scrollIntoView(from, {y: 'center'})});
        openThread(id, 'src');
        return;
      }
      if (typeof placeOf === 'function') {
        const pos = await placeOf(from);
        if (pos && typeof scrollToPage === 'function') {
          const ws = pageWords(pos.pg), w = ws && ws[pos.k];
          if (w) scrollToPage(pos.p, w.y0 * pageScale(pos.p));
        }
      }
      openThread(id, 'page');
    };
    if (typeof S !== 'undefined' && c.file && c.file !== S.file && typeof withFile === 'function') withFile(c.file, goHere);
    else await goHere();
  }

  // ---------- the cards ----------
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

  const signedIn = () => typeof me !== 'undefined' && me && me.logged_in && me.login;
  function cardHtml(key) {
    if (key === NEW) {
      return `<form class="cmtnew">
        ${signedIn() ? '' : `<label class="cmtwho">As <input class="cmtuser" value="${esc(currentUser())}" placeholder="Your name" maxlength="60"></label>`}
        <textarea rows="3" placeholder="Add a comment… (Ctrl+Enter to post, Esc to cancel)"></textarea>
        <div class="cmtcbtns"><button class="btn small primary" type="submit">Comment</button>
          <button class="btn small" type="button" data-act="fold">Cancel</button></div>
      </form>`;
    }
    const c = C.data.comments.find(x => x.id === key);
    if (!c) return '';
    const isRes = c.status === 'resolved';
    const reps = repliesOf(c.id);
    const msg = (x, root) => `<div class="cmtmsg${root ? '' : ' rep'}">
        <div class="cmtbar"><strong class="cmtauth">${esc(x.user || 'Author')}</strong><span class="cmttime">${esc(fmtTime(x.created_at))}</span>
        ${root ? '' : `<span class="sp"></span><button type="button" class="cmtlink danger" data-act="delreply" data-cid="${esc(x.id)}" title="Delete this reply">×</button>`}</div>
        <div class="cmttext">${esc(x.text)}</div></div>`;
    return `<div class="cmttop">
        <button type="button" class="cmtlink" data-act="${isRes ? 'reopen' : 'resolve'}" data-cid="${esc(c.id)}">${isRes ? 'Reopen' : 'Resolve'}</button>
        <button type="button" class="cmtlink danger" data-act="delete" data-cid="${esc(c.id)}">Delete</button>
        <span class="sp"></span>
        <button type="button" class="cmtfold" data-act="fold" title="Fold (Esc)" aria-label="Fold">▴</button></div>
      ${msg(c, true)}${reps.map(r => msg(r, false)).join('')}
      <form class="cmtreplyform" data-parent="${esc(c.id)}">
        <textarea rows="1" placeholder="Reply… (Enter to send)"></textarea>
        <button class="btn small" type="submit">Reply</button></form>`;
  }

  // the open card in `layer` at (x, y) px -- kept while it is the same (what is typed in it stays)
  function placeCard(layer, key, x, y, width) {
    let card = layer.querySelector(':scope > .cmtcard');
    const sig = key === NEW ? NEW : key + ':' + repliesOf(key).length + ':' + ((C.data.comments.find(c => c.id === key) || {}).status || '');
    if (card && card.dataset.sig !== sig) {
      const ta = card.querySelector('textarea');
      C.draft = ta && ta.value ? {key, text: ta.value} : C.draft;
      card.remove(); card = null;
    }
    if (!card) {
      for (const other of document.querySelectorAll('.cmtcard')) other.remove();   // (one open at a time)
      card = document.createElement('div');
      card.className = 'cmtcard' + (key === NEW ? ' new' : '');
      card.dataset.sig = sig;
      card.dataset.key = key;
      card.innerHTML = cardHtml(key);
      bindCard(card, key);
      if (C.draft && C.draft.key === key) { const ta = card.querySelector('textarea'); if (ta) ta.value = C.draft.text; }
      layer.appendChild(card);
      if (C.focusNext) { C.focusNext = false; focusCard(); }
    }
    card.style.left = x.toFixed(0) + 'px';
    card.style.top = y.toFixed(0) + 'px';
    card.style.width = width.toFixed(0) + 'px';
    return card;
  }

  function bindCard(card, key) {
    // (the page's and the editor's own mouse and key handling stay out of it)
    for (const ev of ['pointerdown', 'mousedown', 'touchstart', 'dblclick', 'contextmenu', 'keydown', 'keypress', 'keyup', 'input', 'paste', 'copy', 'cut'])
      card.addEventListener(ev, (e) => e.stopPropagation());
    // (a card shown by hovering, then clicked or typed in: it stays)
    for (const ev of ['pointerdown', 'focusin']) card.addEventListener(ev, () => { if (key !== NEW) C.peek = false; });
    card.addEventListener('click', (e) => {
      e.stopPropagation();
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act, id = b.dataset.cid;
      if (act === 'fold') fold();
      else if (act === 'resolve') setStatus(id, 'resolved');
      else if (act === 'reopen') setStatus(id, 'open');
      else if (act === 'delete' || act === 'delreply') remove(id);
    });
    const user = card.querySelector('.cmtuser');
    if (user) user.oninput = () => setLocalUser(user.value);
    const nf = card.querySelector('form.cmtnew');
    if (nf) {
      const ta = nf.querySelector('textarea');
      const post = () => { if (createRoot(ta.value)) C.draft = null; };
      nf.onsubmit = (e) => { e.preventDefault(); post(); };
      ta.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); post(); }
        else if (e.key === 'Escape') { e.preventDefault(); C.draft = null; fold(); }
      });
    }
    const rf = card.querySelector('form.cmtreplyform');
    if (rf) {
      const ta = rf.querySelector('textarea');
      const send = () => { if (addReply(rf.dataset.parent, ta.value)) C.draft = null; };
      rf.onsubmit = (e) => { e.preventDefault(); send(); };
      ta.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
        else if (e.key === 'Escape') { e.preventDefault(); fold(); }
      });
    }
  }

  // what the overlay shows: the open roots of the open file (a resolved one: its marker, faint),
  // and the new comment's selection
  function shownHere() {
    if (hidden() || typeof S === 'undefined') return [];
    const list = C.data.comments.filter(c => !c.parent_id && c.file === S.file);
    if (C.composer && C.composer.file === S.file) list.push(Object.assign({id: NEW, status: 'open'}, C.composer));
    return list;
  }
  const isOpen = (c) => c.id === NEW ? !!C.composer : c.id === C.activeId;

  function redrawAll(rebuild) {
    updateBadge();
    if (rebuild) for (const card of document.querySelectorAll('.cmtcard')) card.dataset.sig = '';
    redrawPages();
    drawSource();
  }
  function render() { syncButton(); redrawAll(); }

  // ---------- on the pages (called from preview.js drawMarks) ----------
  function redrawPages() {
    if (typeof PV === 'undefined' || typeof drawMarks !== 'function' || !PV.pages) return;
    for (let p = 1; p <= PV.pages; p++) {
      if (PV.drawn && PV.drawn[p]) drawMarks(p);
    }
  }

  function drawPage(p, pg, el, ws, al, s) {
    if (!el || !pg || typeof S === 'undefined') return;
    let layer = el.querySelector('.cmtlayer');
    const visible = shownHere();
    const toks = visible.length && typeof srcTokens === 'function' ? srcTokens() : [];
    if (!visible.length || !toks.length) {
      if (layer) layer.remove();
      return;
    }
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
      const open = isOpen(c), res = c.status === 'resolved';
      let firstL = null;
      for (const L of lines.values()) {
        if (!firstL || L.y0 < firstL.y0) firstL = L;
        if (res && !open) continue;   // (resolved: no highlight, only its marker)
        html += `<div class="cmthl${open ? ' active' : ''}${res ? ' resolved' : ''}"${c.id === NEW ? '' : ` data-cid="${esc(c.id)}"`} style="left:${(L.x0 * s - 1).toFixed(1)}px;top:${(L.y0 * s - 1).toFixed(1)}px;width:${Math.max(4, (L.x1 - L.x0) * s + 2).toFixed(1)}px;height:${((L.y1 - L.y0) * s + 2).toFixed(1)}px"></div>`;
      }
      pins.push({c, y: firstL.y0 * s, open, res, count: c.id === NEW ? 0 : 1 + repliesOf(c.id).length});
    }
    if (!pins.length) {
      if (layer) layer.remove();
      return;
    }
    const pinLeft = Math.min(el.clientWidth - 26, Math.max(4, maxRight * s + 8));
    pins.sort((x, y) => x.y - y.y);
    let lastPinY = -99, card = null;
    for (const pin of pins) {
      const py = Math.max(2, Math.max(pin.y - 2, lastPinY + 22));
      lastPinY = py;
      if (pin.c.id !== NEW) html += pinHtml(pin.c, pin.open, pin.res, pin.count, pinLeft, py);
      if (pin.open && C.where === 'page') card = {key: pin.c.id, y: py};
    }
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'cmtlayer';
      bindLayer(layer, 'page');
      el.insertBefore(layer, el.querySelector('canvas').nextSibling);
    }
    setMarks(layer, html);
    if (card) {
      const w = Math.min(300, el.clientWidth - 12);
      placeCard(layer, card.key, Math.max(6, Math.min(el.clientWidth - w - 6, pinLeft + 22 - w)), card.y + 22, w);
    } else {
      const old = layer.querySelector(':scope > .cmtcard');
      if (old) old.remove();
    }
  }

  function pinHtml(c, open, res, count, x, y) {
    const first = String(c.text || '').split('\n')[0];
    return `<button type="button" class="cmtpin${open ? ' active' : ''}${res ? ' resolved' : ''}" data-cid="${esc(c.id)}"
      aria-label="${esc((c.user || 'Author') + ': ' + first.slice(0, 120))}${count > 1 ? ' (' + count + ')' : ''}${res ? ' -- resolved' : ''}"
      style="left:${x.toFixed(0)}px;top:${y.toFixed(0)}px">${ICON_BUBBLE}${count > 1 ? `<span>${count}</span>` : ''}</button>`;
  }
  const ICON_BUBBLE = '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path fill="currentColor" d="M2 2.5A1.5 1.5 0 0 1 3.5 1h9A1.5 1.5 0 0 1 14 2.5v7a1.5 1.5 0 0 1-1.5 1.5H7l-3.2 2.7c-.3.3-.8 0-.8-.4V11h0a1.5 1.5 0 0 1-1-1.5z"/></svg>';

  // (the highlights and markers rebuilt, the open card kept)
  function setMarks(layer, html) {
    let marks = layer.querySelector(':scope > .cmtmarks');
    if (!marks) { marks = document.createElement('div'); marks.className = 'cmtmarks'; layer.prepend(marks); }
    if (marks._html !== html) { marks.innerHTML = html; marks._html = html; }
  }

  function bindLayer(layer, where) {
    for (const ev of ['pointerdown', 'mousedown', 'touchstart', 'dblclick']) {
      layer.addEventListener(ev, (e) => { if (e.target.closest('.cmtpin')) { e.stopPropagation(); if (ev === 'mousedown') e.preventDefault(); } });
    }
    layer.addEventListener('click', (e) => {
      const pin = e.target.closest('.cmtpin');
      if (!pin) return;
      e.stopPropagation();
      openThread(pin.dataset.cid, where);
    });
  }

  // ---------- in the LaTeX source: a layer in CodeMirror's scroller ----------
  // (called on the editor's updates -- index.html -- and when the comments change)
  function drawSource() {
    if (typeof S === 'undefined' || !S.view) return;
    const view = S.view;
    view.requestMeasure({
      key: 'gtx-comments',
      read: () => {
        const list = sourceShown() ? shownHere() : [];
        if (!list.length) return null;
        const sd = view.scrollDOM, sr = sd.getBoundingClientRect(), cr = view.contentDOM.getBoundingClientRect();
        const ox = sd.scrollLeft - sr.left, oy = sd.scrollTop - sr.top;
        const left = cr.left + ox + 4, right = Math.min(cr.right, sr.right) + ox - 30;
        const vp = view.viewport, len = view.state.doc.length;
        const items = [];
        for (const c of list) {
          let a = Math.max(0, Math.min(len, typeof c.from === 'number' ? c.from : 0));
          let b = Math.max(a, Math.min(len, typeof c.to === 'number' ? c.to : a));
          if (b < vp.from || a > vp.to) continue;
          const ca = view.coordsAtPos(Math.max(a, vp.from), 1), cb = view.coordsAtPos(Math.min(b, vp.to), -1);
          if (!ca || !cb) continue;
          const rects = [];
          if (Math.abs(ca.top - cb.top) < 3) rects.push([ca.left + ox, ca.top + oy, Math.max(cb.right, ca.left + 4) + ox, cb.bottom + oy]);
          else {
            rects.push([ca.left + ox, ca.top + oy, right, ca.bottom + oy]);
            if (cb.top - ca.bottom > 1) rects.push([left, ca.bottom + oy, right, cb.top + oy]);
            rects.push([left, cb.top + oy, cb.right + ox, cb.bottom + oy]);
          }
          items.push({c, rects, y: ca.top + oy, firstLine: a >= vp.from});
        }
        return {items, pinX: Math.min(cr.right, sr.right) + ox - 26, width: Math.min(320, sr.width - 24), cardRight: Math.min(cr.right, sr.right) + ox - 4};
      },
      write: (m) => {
        let layer = view.scrollDOM.querySelector(':scope > .cmtsrc');
        if (!m || !m.items.length) { if (layer) layer.remove(); return; }
        if (!layer) {
          layer = document.createElement('div');
          layer.className = 'cmtsrc';
          bindLayer(layer, 'src');
          view.scrollDOM.appendChild(layer);
        }
        let html = '', card = null, lastY = -99;
        m.items.sort((x, y) => x.y - y.y);
        for (const it of m.items) {
          const open = isOpen(it.c), res = it.c.status === 'resolved';
          if (!res || open) for (const [x0, y0, x1, y1] of it.rects) {
            html += `<div class="cmthl${open ? ' active' : ''}${res ? ' resolved' : ''}"${it.c.id === NEW ? '' : ` data-cid="${esc(it.c.id)}"`} style="left:${x0.toFixed(1)}px;top:${y0.toFixed(1)}px;width:${Math.max(3, x1 - x0).toFixed(1)}px;height:${Math.max(4, y1 - y0).toFixed(1)}px"></div>`;
          }
          if (!it.firstLine) continue;
          const py = Math.max(it.y - 1, lastY + 22);
          lastY = py;
          if (it.c.id !== NEW) html += pinHtml(it.c, open, res, 1 + repliesOf(it.c.id).length, m.pinX, py);
          if (open && C.where === 'src') card = {key: it.c.id, y: py};
        }
        setMarks(layer, html);
        if (card) placeCard(layer, card.key, Math.max(4, m.cardRight - m.width), card.y + 22, m.width);
        else { const old = layer.querySelector(':scope > .cmtcard'); if (old) old.remove(); }
      },
    });
  }

  // a click elsewhere on the page or in the source: the open thread folds (a new comment's card
  // stays until it is posted or cancelled)
  document.addEventListener('pointerdown', (e) => {
    if (!C.activeId || !e.target || !e.target.closest) return;
    if (e.target.closest('.cmtcard, .cmtpin, #addcmt, #ctog')) return;
    if (e.target.closest('#pages, .cm-editor')) fold();
  });

  // hovering a comment -- its marker, or its highlighted text on the pages or in the source -- shows
  // its thread at once; it folds again a moment after the mouse leaves it (time enough to reach the card)
  let hoverT = null, hoverRaf = 0, hoverEv = null;
  const unhover = () => { clearTimeout(hoverT); hoverT = null; };
  function hoveredComment(e) {
    const t = e.target;
    if (!t || !t.closest) return null;
    const pin = t.closest('.cmtpin');
    if (pin) return {id: pin.dataset.cid, where: pin.closest('.cmtsrc') ? 'src' : 'page'};
    if (!t.closest('#pages, .cm-editor')) return null;
    for (const hl of document.querySelectorAll('.cmthl[data-cid]')) {
      const r = hl.getBoundingClientRect();
      if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom)
        return {id: hl.dataset.cid, where: hl.closest('.cmtsrc') ? 'src' : 'page'};
    }
    return null;
  }
  // (a card in use -- focused, or with text typed in it -- is not taken away by the mouse)
  function cardBusy() {
    const card = document.querySelector('.cmtcard');
    if (!card) return false;
    if (card.contains(document.activeElement)) return true;
    return [...card.querySelectorAll('textarea')].some(ta => ta.value.trim());
  }
  function onHover() {
    hoverRaf = 0;
    const e = hoverEv;
    if (!e || hidden() || C.composer) return;
    if (e.target && e.target.closest && e.target.closest('.cmtcard')) { unhover(); return; }
    if (e.buttons) return;   // (selecting text: no cards in its way)
    const h = hoveredComment(e);
    if (h) {
      unhover();
      if (h.id === C.activeId && h.where === C.where) return;
      if (C.activeId && cardBusy()) return;
      C.activeId = h.id; C.where = h.where; C.peek = true;
      redrawAll();
    } else if (C.activeId && C.peek && !hoverT) {
      hoverT = setTimeout(() => {
        hoverT = null;
        if (!C.peek || !C.activeId || document.querySelector('.cmtcard:hover') || cardBusy()) return;
        fold();
      }, 450);
    }
  }
  document.addEventListener('pointermove', (e) => {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    hoverEv = e;
    if (!hoverRaf) hoverRaf = requestAnimationFrame(onHover);
  }, {passive: true});
  document.documentElement.addEventListener('mouseleave', () => {
    if (C.activeId && C.peek && !hoverT) hoverT = setTimeout(() => { hoverT = null; if (C.peek && !cardBusy()) fold(); }, 450);
  });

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
    drawSource,
    redrawPages,
    openPanel,
    toggle,
    shown: () => !hidden(),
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
