// localtex.js -- the editor typesets in the browser (texworker.js: pdfTeX in WebAssembly).
//
// Once the worker has the document's files and has run TeX once, an edit goes to the worker,
// never to the server: its pages come back as views (the same shape as the server's) and are drawn
// by preview.js. The server is only told the new text, to save it (debounced, retried while it is
// unreachable; a copy stays in localStorage until it is saved). Until the worker is ready (first
// load), edits go to the server's checkpointing TeX as before.
//
// The default (where the server provides the engine); ?tex=server (remembered) uses the server's TeX,
// ?tex=local back.
const LT_TE = new TextEncoder();
const LT_ASCII_RE = /[^\x00-\x7f]/;
// A text's UTF-8 layout as the worker has it (its file is bytes): the UTF-16 positions of the
// non-ASCII characters and the bytes each adds; an edit goes as a delta in byte offsets, also in a
// text with a few non-ASCII characters (a whole-text send and encode cost ~15-30 ms a key).
function ltVer(text) {
  const na = [], ex = [];
  let extra = 0;
  for (const m of text.matchAll(/[^\x00-\x7f]/g)) {
    const c = m[0].charCodeAt(0), e = c < 0x800 ? 1 : c >= 0xd800 && c < 0xdc00 ? 2 : c >= 0xdc00 && c < 0xe000 ? 0 : 2;
    na.push(m.index); ex.push(e); extra += e;
    if (na.length > 4096) return {len: text.length, bytes: LT_TE.encode(text).length, na: null};   // (many: whole texts)
  }
  return {len: text.length, bytes: text.length + extra, na, ex};
}
// the text TeX reads of text (conflicts.js: git's conflict markers commented out)
function ltTex(text) { return typeof cfTex === 'function' ? cfTex(text) : text; }
// the byte offset of a UTF-16 position
function ltByte(v, pos) { let b = pos; for (let i = 0; i < v.na.length && v.na[i] < pos; i++) b += v.ex[i]; return b; }
// the layout after replacing [from, to) by ins (positions in the old text)
function ltSplice(v, from, to, ins, insBytes) {
  const d = ins.length - (to - from), na = [], ex = [];
  for (let i = 0; i < v.na.length; i++) {
    if (v.na[i] < from) { na.push(v.na[i]); ex.push(v.ex[i]); }
  }
  const add = ltVer(ins);
  if (!add.na) return null;
  for (let i = 0; i < add.na.length; i++) { na.push(from + add.na[i]); ex.push(add.ex[i]); }
  for (let i = 0; i < v.na.length; i++) if (v.na[i] >= to) { na.push(v.na[i] + d); ex.push(v.ex[i]); }
  if (na.length > 4096) return null;
  return {len: v.len + d, bytes: v.bytes - (ltByte(v, to) - ltByte(v, from)) + insBytes, na, ex};
}
const LT = {
  w: null, ready: false, seq: 0, texts: {}, saveT: null, saving: false, unsaved: null, info: null,
  backupT: null, backupDirty: false, backedBase: {}, workerVer: {},
  base: {},   // repo:path -> hash of the server's text the edits here started from (saves send it)
  baseText: {},   // repo:path -> that text (to merge with changes made elsewhere)

  enabled() {
    const q = new URLSearchParams(location.search).get('tex');
    if (q === 'local' || q === 'server') localStorage.setItem('gtxTex', q);
    const pick = localStorage.getItem('gtxTex');
    // the default when the server provides it (me.tex_local; a server without it: its own TeX)
    // (a project kept in the browser: only here, whatever was picked)
    const here = typeof S !== 'undefined' && typeof LP !== 'undefined' && LP.is(S.repo);
    const on = pick === 'local' || ((pick !== 'server' || here) && typeof me !== 'undefined' && me && me.tex_local);
    return !!on && typeof WebAssembly === 'object' && typeof Worker === 'function';
  },

  // the worker for the open document (S.repo, S.doc)
  // (file: started for the document being opened, before the server's view of it is attached:
  // its messages wait until then, see attached)
  start(file, fresh, gen) {
    const repo = S.repo, doc = file || S.doc;
    // (a PDF asked of the worker this one replaces: this one answers it if it is of the same
    // document; else it fails)
    const keepPdf = !!(this.pdfFor && this.pdfFor.repo === repo && this.pdfFor.doc === doc && this.enabled());
    this.stop(keepPdf);
    if (!this.enabled()) return;
    if (!fresh) this.restarts = 0;
    this.fetchedN = 0; this.diagnostic = '';
    PV.aux = null;
    this.docFor = doc; this.held = []; this.workerVer = {}; this.vdelta = new URLSearchParams(location.search).get('vdelta') === '1';
    this.w = new Worker('/static/texworker.js', {type: 'module'});
    this.texts = {};
    this.seq = 0; this.lastPageRun = 0; clearTimeout(this.dogT); this.dogT = null; this.coldDone = false;
    this.w.onmessage = (e) => {
      if (S.repo !== repo) return;
      if (S.doc !== doc || !$('#pages')) { this.held.push(e.data); return; }
      this.onMsg(e.data);
    };
    this.w.onerror = (e) => { console.warn('texworker', e.message || e); this.fail(e.message || 'worker error'); };
    // (the open file's text as it is in the editor: the worker typesets that, not the server's copy,
    // which may be older: unsaved, or offline)
    const cur = S.view && S.file ? {path: this.rel(S.file), text: S.view.state.doc.toString()} : null;
    const curText = cur && cur.text;
    this.texSent = {}; this.masked = {};
    if (cur) { cur.text = ltTex(cur.text); this.texSent[cur.path] = cur.text; this.masked[cur.path] = cur.text !== curText; this.workerVer[cur.path] = ltVer(cur.text); }
    // The opening run installs cur.path's exact text, including when it is a chapter.
    // Its first painted glyphs therefore already map to this file's editor.
    this.texts[0] = cur ? curText : undefined;
    this.textAt = {0: S.editSeq || 0};
    this.texRun = {0: cur && cur.text !== curText ? cur.text : undefined};
    this.paths = {0: cur?.path};
    const open = {type: 'open', repo, main: doc, cur, defer: new URLSearchParams(location.search).get('defer'),
                  wtrace: new URLSearchParams(location.search).get('wtrace') === '1',
                  verify: new URLSearchParams(location.search).get('verify') === '1', fresh: !!fresh, gen: gen || null};
    // (a project kept in the browser: its files from there, with the worker's first message)
    const w = this.w;
    if (LP.is(repo)) LP.workerFiles(repo, doc).then((local) => { if (this.w === w) w.postMessage(Object.assign(open, {local})); })
      .catch((e) => this.fail(e && e.message || e));
    else w.postMessage(open);
    if (keepPdf && this.filesWait) w.postMessage({type: 'files'});
    GTX.mark('local-start');
  },
  refetch() {
    clearTimeout(this.refetchT);
    const w = this.w;
    this.refetchT = setTimeout(() => {
      if (this.w !== w || this.sh || !this.fetchedN || this.restarts >= 4 || !LP.is(S.repo)) return;
      this.restarts++;
      $('#pstat').textContent = 'typesetting again with the packages and fonts it needs…';
      LP.flushTree().then(() => { if (this.w === w) this.restart(); });
    }, 2000);
  },
  // TeX from scratch again for the open document, a ready worker's .aux, .bbl ... carried over
  // (texworker.js GEN): the new one's first run then shows the pages as they are, not ?? for every
  // reference until its reruns. It starts beside the one running (shadow), which goes on typesetting
  // the edits until the new one has caught up: typing never waits for the new one's first run.
  restart(file) {
    const w = this.w;
    this.dropShadow();
    if (!w || !this.ready) { this.start(file, true); return; }
    new Promise((res) => {
      const t = setTimeout(() => res(null), 1500);
      this.genWait = (g) => { clearTimeout(t); res(g); };
      w.postMessage({type: 'gen'});
    }).then((gen) => {
      if (this.genWait) this.genWait = null;
      if (this.w !== w) return;
      if ((file || S.doc) === this.docFor && this.ready) this.shadow(gen); else this.start(file, true, gen);
    });
  },
  // the new worker: its messages kept until it takes over (shadowCheck). Its first run is left to
  // finish as it started (an edit meanwhile would cut it short: no checkpoints, no .aux of its own);
  // then the newest text, and from there on every edit to both (edit), to it as whole texts.
  shadow(gen) {
    const repo = S.repo, doc = this.docFor, q = new URLSearchParams(location.search);
    const w = new Worker('/static/texworker.js', {type: 'module'});
    const cur = S.view && S.file ? {path: this.rel(S.file), text: S.view.state.doc.toString()} : null;
    const curText = cur && cur.text;
    if (cur) cur.text = ltTex(cur.text);
    const sh = this.sh = {w, gen, repo, doc, msgs: [], ready: null, cold: false, top: 0, first: 0, sent: 0, seq: this.seq,
                          text: cur ? curText : undefined, tex: cur && cur.text !== curText ? cur.text : undefined,
                          path: cur?.path, at: S.editSeq || 0, ver: cur ? {[cur.path]: ltVer(cur.text)} : {}};
    w.onmessage = (e) => {
      if (this.sh !== sh) return;
      const m = e.data;
      if (m.type === 'error' && !sh.ready) { console.warn('texworker (restarted):', m.error); this.shadowFail(); return; }
      sh.msgs.push(m);
      if (m.type === 'ready') sh.ready = m;
      if ((m.type === 'cold' || m.type === 'done') && !sh.cold) { sh.cold = true; this.shadowNewest(sh); }
      if ((m.type === 'page' || m.type === 'done') && m.run) sh.top = Math.max(sh.top, m.run);
      this.shadowCheck();
    };
    w.onerror = (e) => { if (this.sh === sh) { console.warn('texworker (restarted)', e.message || e); this.shadowFail(); } };
    // (not caught up in 20 s -- a long document's first run --: it takes over as it is)
    sh.timer = setTimeout(() => {
      if (this.sh !== sh) return;
      if (!sh.ready) { this.shadowFail(); return; }
      if (!sh.cold) { sh.cold = true; this.shadowNewest(sh); }
      this.swap(sh, Infinity);
    }, 20000);
    const open = {type: 'open', repo, main: doc, cur, defer: q.get('defer'), wtrace: q.get('wtrace') === '1',
                  verify: q.get('verify') === '1', fresh: true, gen: gen || null};
    if (LP.is(repo)) LP.workerFiles(repo, doc).then((local) => { if (this.sh === sh) w.postMessage(Object.assign(open, {local})); })
      .catch(() => { if (this.sh === sh) this.shadowFail(); });
    else w.postMessage(open);
    GTX.mark('local-start', {shadow: true});
  },
  // (the newest text, if edited since it started: one edit of it)
  shadowNewest(sh) {
    const run = this.seq, path = this.paths[run], tex = path !== undefined && this.texSent[path];
    if (run > sh.seq && typeof tex === 'string') {
      sh.w.postMessage({type: 'edit', path, text: tex, run}); sh.ver[path] = ltVer(tex); sh.first = sh.sent = run;
    }
  },
  // it takes over once its first run is done and it has typeset at least the newest edit shown (its
  // first run: the text of edit sh.seq)
  shadowCheck() {
    const sh = this.sh;
    if (!sh || !sh.ready || !sh.cold) return;
    const shown = this.lastPageRun || 0;
    if (Math.max(sh.top, sh.seq) < shown) return;
    this.swap(sh, sh.top);
  },
  // (its messages again, those of runs older than top left out: they would show older text; top 0:
  // its first run's too)
  swap(sh, top) {
    clearTimeout(sh.timer); this.sh = null;
    if (this.w) this.w.terminate();
    const repo = sh.repo, doc = sh.doc, w = this.w = sh.w;
    w.onmessage = (e) => {
      if (S.repo !== repo) return;
      if (S.doc !== doc || !$('#pages')) { this.held.push(e.data); return; }
      this.onMsg(e.data);
    };
    w.onerror = (e) => { console.warn('texworker', e.message || e); this.fail(e.message || 'worker error'); };
    this.ready = true; this.info = sh.ready;
    this.workerVer = sh.ver;
    this.texts[0] = sh.text; this.textAt[0] = sh.at; this.texRun[0] = sh.tex; this.paths[0] = sh.path;
    this.fetchedN = 0; this.coldDone = true;
    this.lastPageRun = Math.max(this.lastPageRun || 0, sh.seq);   // (its first run has that text)
    GTX.mark('local-swap', {top: top === Infinity ? -1 : top, sent: sh.sent});
    for (const m of sh.msgs) {
      if (m.type === 'ready' || m.type === 'status') continue;
      if ((m.type === 'page' || m.type === 'done' || m.type === 'cold' || m.type === 'para') && (m.run || 0) < top) continue;
      this.onMsg(m);
    }
    if (this.auxQ && this.auxQ.length) w.postMessage({type: 'aux'});
    if (this.filesWait) w.postMessage({type: 'files'});
    if ($('#pstat').textContent.startsWith('typesetting again')) $('#pstat').textContent = this.diagnostic || 'TeX in the browser · ready';
    this.refetch();
  },
  // (it could not start: started again the way it was before, in place of the running one)
  shadowFail() {
    const sh = this.sh;
    this.dropShadow();
    if (sh && this.w && S.repo === sh.repo && this.docFor === sh.doc) this.start(undefined, true, sh.gen);
  },
  dropShadow() {
    const sh = this.sh;
    if (!sh) return;
    this.sh = null; clearTimeout(sh.timer); sh.w.terminate();
  },
  // the document's pages are attached: what the worker said meanwhile, now
  attached() {
    const h = this.held || []; this.held = [];
    for (const m of h) this.onMsg(m);
  },
  stop(keepPdf) {
    this.dropShadow();
    if (this.w) this.w.terminate();
    this.w = null; this.ready = false;
    // (a PDF it was to answer: none now -- the document closed, or TeX stopped on a loop)
    if (!keepPdf && this.pdfReject) this.pdfReject(new Error('TeX stopped before it had typeset the document'));
  },
  // (it starts again when the server is back, or in a while: e.g. its files could not be loaded)
  fail(why) {
    this.dropShadow();
    this.ready = false; if (this.w) this.w.terminate(); this.w = null;
    $('#pstat').textContent = 'TeX in the browser could not start (retrying)';
    $('#pstat').title = String(why || '');
    clearTimeout(this.retryT);
    this.retryDelay = Math.min(30000, (this.retryDelay || 2500) * 2);   // 5 s, 10 s, 20 s, 30 s...
    this.retryT = setTimeout(() => this.retry(), this.retryDelay);
  },
  retry() { if (!this.w && S.doc && this.enabled()) this.start(); },

  // the open file's path relative to the main file's directory (null: not under it)
  rel(file) {
    const from = (this.docFor || S.doc).split('/').slice(0, -1), to = file.split('/');
    let k = 0;
    while (k < from.length && k < to.length - 1 && from[k] === to[k]) k++;
    return '../'.repeat(from.length - k) + to.slice(k).join('/');
  },

  dogCheck() {
    this.dogT = null;
    if (!this.w) return;
    if (this.dogRun === 0 ? this.coldDone : (this.lastPageRun || 0) >= this.dogRun) {   // (answered: watch the newest edit, if any is open)
      if (this.seq > this.lastPageRun) { this.dogRun = this.seq; this.dogT = setTimeout(() => this.dogCheck(), 10000); }
      return;
    }
    // stalled once: start it again (it goes on from its kept checkpoints); again soon after: the text
    // itself (an endless loop?): stopped (a TeX stuck expanding never takes messages); the next edit
    // starts it
    if (Date.now() - (this.dogAt || 0) < 120000) {
      this.stop(); this.waitEdit = true;
      $('#pstat').textContent = 'TeX did not finish (check for an unclosed brace or a loop): it goes on at the next edit';
      return;
    }
    this.dogAt = Date.now();
    console.warn('texworker: no page 10 s after an edit; restarting it');
    this.start();
    $('#pstat').textContent = 'TeX in the browser stalled: restarting it';
  },

  // after a stall on the text: an edit starts TeX in the browser again (it typesets the text as it is
  // then); meanwhile the text is saved
  kick() {
    if (!this.waitEdit || this.w) return false;
    this.waitEdit = false;
    this.start();
    this.queueSave(S.repo, S.file, S.view.state.doc.toString());
    return true;
  },

  // an edit (the editor's text changed): typeset here; save in the background
  // (retex: the text as it was, typeset again -- a conflict's choice hovered, conflicts.js --; not saved)
  edit(u, retex) {
    const hint = S.editHint && S.editHint.file === S.file ? S.editHint : null;
    const text = hint ? hint.text : S.view.state.doc.toString(), path = this.rel(S.file);
    if (path === null) return false;
    const run = ++this.seq;
    this.texts[run] = text; (this.textAt = this.textAt || {})[run] = S.editSeq || 0; (this.paths = this.paths || {})[run] = path;
    (this.sentAt = this.sentAt || {})[run] = performance.now();
    for (const k of Object.keys(this.texts)) if (+k < run - 30 && +k !== 0) { delete this.texts[k]; delete this.textAt[k]; delete this.paths[k]; if (this.texRun) delete this.texRun[k]; }
    S.lastSent = text;
    this.t0 = performance.now();
    GTX.mark('send', {local: true, run});
    // fast path: send only a small ASCII splice delta instead of cloning & re-encoding the whole file
    let delta = hint ? {from: hint.from, to: hint.to, insert: hint.insert} : null;
    if (!delta && u && u.changes) {
      let n = 0;
      u.changes.iterChanges((fA, tA, fB, tB, ins) => { if (++n === 1) delta = {from: fA, to: tA, insert: ins.toString()}; else delta = null; });
    }
    // (the text TeX reads: a file with conflict markers has them commented out (conflicts.js); its
    // change is then that of the text TeX read last -- a marker typed or removed changes more)
    this.texSent = this.texSent || {}; this.masked = this.masked || {};
    const tex = ltTex(text), last = this.texSent[path];
    if (tex !== text || retex || this.masked[path]) delta = last !== undefined ? cfDelta(last, tex) : null;
    this.masked[path] = tex !== text;
    this.texSent[path] = tex;
    (this.texRun = this.texRun || {})[run] = tex !== text ? tex : undefined;   // (the text TeX read: its byte offsets, preview.js srcPg)
    const wv = this.workerVer[path], sent = performance.timeOrigin + performance.now();
    let nv = null;
    if (wv && wv.na && delta && wv.len - (delta.to - delta.from) + delta.insert.length === tex.length) {
      const bytes = LT_TE.encode(delta.insert);
      nv = ltSplice(wv, delta.from, delta.to, delta.insert, bytes.length);
      if (nv) {
        const m = {type: 'edit', path, delta: {from: ltByte(wv, delta.from), to: ltByte(wv, delta.to), bytes, oldLen: wv.bytes}, run, sent};
        if (this.vdelta) m.full = tex;   // (?vdelta=1: the worker checks the delta against the whole text)
        this.workerVer[path] = nv;
        this.w.postMessage(m, [bytes.buffer]);
      }
    }
    if (!nv) {
      this.workerVer[path] = ltVer(tex);
      this.w.postMessage({type: 'edit', path, text: tex, run, sent});
    }
    // (TeX starting again beside this one: the whole text to it too)
    const sh = this.sh;
    if (sh && sh.cold) { sh.w.postMessage({type: 'edit', path, text: tex, run, sent}); sh.ver[path] = ltVer(tex); sh.first = sh.first || run; sh.sent = run; }
    // watchdog: the oldest edit without a page, 10 s on (not reset by later edits: a TeX stuck in
    // a loop takes none of them)
    if (!this.dogT) { this.dogRun = run; this.dogT = setTimeout(() => this.dogCheck(), 10000); }
    if (!retex) this.queueSave(S.repo, S.file, text);
    return true;
  },

  // the cursor entered a paragraph (index.html cursorMoved): the worker runs on to its start
  prepare(pos, text) {
    const path = this.rel(S.file);
    if (path === null || !this.w) return;
    this.w.postMessage({type: 'prepare', path, offset: LT_TE.encode(text.slice(0, pos)).length});
  },

  // The document's PDF, made in the browser (pdfworker.js: started now, never before -- its engine,
  // fonts and figures load only then) from the files this worker typesets; downloaded as <job>.pdf.
  // Resolves {pages, bytes, ms, runs}; rejects when it cannot be made here (e.noEngine: the server
  // has no PDF engine).
  pdf(onStatus) {
    if (this.pdfBusy) return this.pdfBusy;
    if (!this.w || !this.ready) return Promise.reject(new Error('TeX in the browser is not ready yet'));
    const w0 = this.w;
    this.pdfBusy = new Promise((resolve, reject) => {
      this.pdfFor = {repo: S.repo, doc: this.docFor}; this.pdfReject = reject;
      this.filesWait = async (m) => {
        if (!m.man || !m.man.engine || !m.man.engine['pdftex-pdf.wasm']) { reject(Object.assign(new Error('no PDF engine on this server'), {noEngine: true})); return; }
        // (a project kept in the browser: the font programs its pages name, of all the tree's: see
        // app.py local_font_files)
        // (a page's display list: parsed, or its text as it came, or as texworker.js kept it in Cache
        // Storage (keepPage); never from the server, which has nothing of such a project -- getPage's
        // fetch works only while the service worker answers it from that cache)
        if (m.man.stubs) {
          const used = new Set();
          let unknown = 0;
          for (let p = 1; p <= PV.pages; p++) {
            const h = PV.hashes[p];
            const pg = h && DL[h] && !(DL[h] instanceof Promise) ? DL[h] : null;
            if (pg) { for (const fd of Object.values(pg.fonts)) used.add(fd.pfb); continue; }
            let t = h ? RAW[h] : undefined;
            if (t === undefined && h && typeof caches !== 'undefined') {
              try { const r = await (await caches.open('gtx-app-v1')).match('/api/doc/dl?' + new URLSearchParams({repo: m.repo, h})); if (r) t = await r.text(); } catch (e) { /* */ }
            }
            if (t === undefined) { unknown++; continue; }
            for (const f of ltDlFonts(t)) used.add(f);
          }
          if (unknown && onStatus) onStatus(`PDF: the fonts of ${unknown} page${unknown === 1 ? '' : 's'} are not known here (fetched if TeX asks for them)`);
          m.man = Object.assign({}, m.man, {pdf: (m.man.pdf || []).concat(m.man.stubs.filter((t) => used.has(t[0]))), stubs: undefined});
        }
        const pw = new Worker('/static/pdfworker.js', {type: 'module'});
        const end = () => pw.terminate();   // (its memory: ~200 MB while it runs)
        pw.onmessage = (e) => {
          const d = e.data;
          if (d.type === 'status') { if (onStatus) onStatus(d.text); return; }
          end();
          if (d.type === 'error') { reject(Object.assign(new Error(d.error), {log: d.log})); return; }
          const blob = new Blob([d.pdf], {type: 'application/pdf'}), url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url; a.download = m.man.job + '.pdf';
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 60000);
          GTX.mark('pdf-local', {pages: d.pages, bytes: blob.size, ms: d.ms, runs: d.runs, T: d.T});
          resolve({pages: d.pages, bytes: blob.size, ms: d.ms, runs: d.runs, warn: d.warn});
        };
        pw.onerror = (e) => { end(); reject(new Error(e.message || 'PDF worker failed')); };
        pw.postMessage({type: 'pdf', repo: m.repo, main: m.main, man: m.man, docDir: m.docDir, files: m.files, missing: m.missing, found: m.found, local: m.local});
      };
      w0.postMessage({type: 'files'});
    }).finally(() => { this.pdfBusy = null; this.filesWait = null; this.pdfFor = null; this.pdfReject = null; });
    return this.pdfBusy;
  },

  // the .aux files of the last run (a promise of their text; '' when TeX does not answer in time)
  aux() {
    if (!this.w || !this.ready) return Promise.resolve('');
    return new Promise((res) => {
      const q = this.auxQ = this.auxQ || [];
      q.push(res);
      if (q.length === 1) this.w.postMessage({type: 'aux'});
      setTimeout(() => { const i = q.indexOf(res); if (i >= 0) { q.splice(i, 1); res(''); } }, 6000);   // (TeX busy: its run finished first -- texworker whenIdle)
    });
  },

  onMsg(m) {
    if (m.type === 'labels') {
      PV.aux = {of:S.repo + '\n' + S.doc,text:m.text};
      PV.cb?.updateAux?.(m.text);
      PV.fb?.updateAux?.(m.text);
      return;
    }
    if (m.type === 'gen') { const f = this.genWait; this.genWait = null; if (f) f(m); return; }
    if (m.type === 'aux') { const q = this.auxQ || []; this.auxQ = []; for (const f of q) f(m.text || ''); return; }
    if (m.type === 'fetched' || m.type === 'missed' || m.type === 'stale') {   // (a project kept here: remembered for next time)
      // (pre: a file of the preamble's, fetched before TeX ran: texworker.js prefetchDeps)
      if (LP.is(S.repo)) { LP.noteTree(S.repo, m); if (m.type === 'fetched' && m.tree && !m.pre) { this.fetchedN++; if (this.coldDone) this.refetch(); } }
      return;
    }
    if (m.type === 'files') { const f = this.filesWait; this.filesWait = null; this.pdfFor = null; this.pdfReject = null; if (f) f(m); return; }
    if (m.type === 'trace') { GTX.mark('wt', Object.assign({}, m, {t: m.t - performance.timeOrigin})); return; }   // (on the page's clock)
    if (m.type === 'resend') {   // a delta edit did not fit the worker's text: the whole text, if still the newest
      delete this.workerVer[m.path];
      if (m.run === this.seq && this.texts[m.run] !== undefined) {
        const tex = ltTex(this.texts[m.run]);
        this.workerVer[m.path] = ltVer(tex); (this.texSent = this.texSent || {})[m.path] = tex;
        (this.texRun = this.texRun || {})[m.run] = tex !== this.texts[m.run] ? tex : undefined;
        this.w.postMessage({type: 'edit', path: m.path, text: tex, run: m.run});
      }
      return;
    }
    if (m.type === 'para') {   // the edited paragraph's lines from TeX, before its page
      GTX.mark('para', {run: m.run, ms: m.ms});
      const text = this.texts[m.run];
      if (text !== undefined) pvTexPara(m.text, text, this.textAt && this.textAt[m.run], this.texRun && this.texRun[m.run]);
      return;
    }
    if (m.type === 'kept') { GTX.mark('kept', {n: m.checkpoints, mb: m.mb, new_mb: m.new_mb, ms: m.ms, sync_ms: m.sync_ms, ph: m.ph, stopped: m.stopped, gc: m.gc, error: m.error}); }
    if (m.type === 'status') { $('#pstat').textContent = m.text; return; }   // (also: bibliography…, cross-references…)
    if (m.type === 'error') { console.warn('texworker:', m.error); if (!this.ready) this.fail(m.error); return; }
    if (m.type === 'ready') {
      this.ready = true; this.info = m; this.retryDelay = 0;
      // (the watchdog also for this first run: TeX may not finish on the text as it is)
      if (!this.coldDone && !this.dogT) { this.dogRun = 0; this.dogT = setTimeout(() => this.dogCheck(), 15000); }
      GTX.mark('local-ready', m);
      $('#pstat').textContent = this.diagnostic || 'TeX in the browser · ready';
      $('#pstat').title = `files ${m.load_ms} ms, first run ${m.run_ms} ms, ${m.checkpoints} checkpoints, ${m.mem_mb} MB`;
      this.warmCache();
      // edits made meanwhile went to the server: the worker typesets the text as it is now
      if (S.view && S.file && (this.rel(S.file) !== this.paths[0] || S.view.state.doc.toString() !== this.texts[0])) this.edit();
      return;
    }
    if (m.type === 'cold' || (m.type === 'done' && !m.run)) this.coldDone = true;
    // a project kept here, its first run having fetched TeX Live files it did not have: once more from
    // scratch, with them all at hand from the start (a font fetched while TeX ships a page -- a
    // virtual font's base font, an expanded font's -- can break that run: "undefined local font",
    // "auto expansion is only possible with scalable fonts"), until a run needs nothing new (at most 4)
    // (once the first run and its reruns for cross-references fetched all they will: 2 s without
    // another file)
    if (m.type === 'cold') {
      this.refetch();
      // (the first run's rerun for cross-references ends as 'cold' too: its status line done)
      if (this.ready && !this.seq && !m.status) $('#pstat').textContent = 'TeX in the browser · ready';
    }
    if (m.type === 'page' || m.type === 'done' || m.type === 'cold') {
      const run = m.run || 0, text = this.texts[run];
      if (run) this.lastPageRun = Math.max(this.lastPageRun || 0, run);
      if (m.type === 'page') GTX.mark('reply', {local: true, run, pages: m.n, server_ms: m.ms, view: 'preview'});
      if (run && m.type === 'page' && this.lastShown !== run) {   // the run's first page: the edited one
        this.lastShown = run;
        $('#pstat').textContent = `page ${m.n} · ${Math.round(performance.now() - this.t0)} ms`;
      }
      if (run === this.seq && m.type !== 'page') {
        this.diagnostic = m.status ? 'TeX error · ' + (m.diagnostic || 'Check the LaTeX source') : '';
        if (this.diagnostic || m.type === 'done')
          $('#pstat').textContent = this.diagnostic || `complete · ${m.ms} ms`;
      }
      const kind = m.type === 'page' ? 'preview' : 'done';
      if (text === undefined && run) return;
      pvOnView({view: 0, kind, pages: m.n, hashes: m.hashes, srcb: m.srcb, status: m.status, srcPath: this.paths && this.paths[run], dl: m.dl || {}, text, at: this.textAt && this.textAt[run],
                tex: this.texRun && this.texRun[run],
                stale: !S.view || text === undefined || S.view.state.doc.toString() !== text});
    }
  },

  // what a reload needs, fetched again now that the service worker surely handles requests (on a
  // first visit the page's own first requests can come before it does): it keeps them
  warmCache() {
    if (!navigator.serviceWorker || !navigator.serviceWorker.controller || LP.is(S.repo)) return;
    const post = (url, body) => fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}).catch(() => {});
    fetch('/api/me').catch(() => {});
    post('/api/open', {repo: S.repo});
    if (S.file) fetch('/api/file?' + new URLSearchParams({repo: S.repo, path: S.file})).catch(() => {});
    if (S.doc) post('/api/doc/open', {repo: S.repo, main: S.doc});
  },

  // ---- saving: the server keeps the file (and git); typing never waits for it ----
  // localStorage backup is debounced (250 ms) and flushed on pagehide/beforeunload so typing
  // never pays synchronous JSON.stringify + storage writes on the UI thread; baseText is stored
  // once under a separate key instead of re-serialized on every keystroke.
  flushBackup() {
    if (!this.backupDirty || !this.unsaved) return;
    this.backupDirty = false;
    clearTimeout(this.backupT); this.backupT = null;
    const {repo, path, text} = this.unsaved, key = repo + ':' + path;
    const base = this.base[key] || null, bt = this.baseText[key];
    try {
      if (bt != null && this.backedBase[key] !== bt) {
        localStorage.setItem('gtxUnsavedBase:' + key, bt);
        this.backedBase[key] = bt;
      }
      localStorage.setItem('gtxUnsaved:' + key, JSON.stringify({t: text, base}));
    } catch (e) { /* full */ }
  },
  queueSave(repo, path, text) {
    this.unsaved = {repo, path, text};
    this.backupDirty = true;
    clearTimeout(this.backupT);
    this.backupT = setTimeout(() => this.flushBackup(), 250);
    clearTimeout(this.saveT);
    this.saveT = setTimeout(() => this.save(), 800);
  },
  // (a save of repo:path made needless -- the open document's edit wrote that text, or newer --: dropped,
  // backup too, so that an older text is not saved over it)
  dropUnsaved(u) {
    if (!u || this.unsaved !== u) return;
    const key = u.repo + ':' + u.path;
    clearTimeout(this.saveT); this.saveT = null;
    this.unsaved = null; this.backupDirty = false; clearTimeout(this.backupT); this.backupT = null;
    delete this.backedBase[key];
    try { localStorage.removeItem('gtxUnsaved:' + key); localStorage.removeItem('gtxUnsavedBase:' + key); } catch (e) { /* */ }
  },
  async save() {
    if (this.saving || !this.unsaved) return;
    const u = this.unsaved;
    this.saving = true;
    let ok = false, r = null;
    const key = u.repo + ':' + u.path;
    try {
      r = await api('/api/file', {repo: u.repo, path: u.path, content: u.text, base: this.base[key] || undefined, force: u.force || undefined});
      ok = r.ok;
    } catch (e) { ok = false; }
    this.saving = false;
    if (r && r.status === 409 && r.d && r.d.conflict) { this.saving = false; this.conflict(u, r.d); return; }
    // (a project kept in this browser that was deleted meanwhile, here or in another tab: nothing to
    // save it to; dropped, with the copy kept in case)
    if (r && r.d && r.d.gone && LP.is(u.repo)) {
      if (this.unsaved && this.unsaved.repo === u.repo) { this.unsaved = null; this.backupDirty = false; clearTimeout(this.backupT); this.backupT = null; }
      delete this.backedBase[key];
      try { localStorage.removeItem('gtxUnsaved:' + key); localStorage.removeItem('gtxUnsavedBase:' + key); } catch (e) { /* */ }
      $('#estat').innerHTML = '<span class="err">not saved: this project is no longer in this browser</span>';
      return;
    }
    if (ok && r.d && r.d.hash) {
      this.base[key] = r.d.hash; this.baseText[key] = u.text;
      // what an offline reload loads (sw.js): the text as saved now
      if (typeof caches !== 'undefined') caches.open('gtx-app-v1').then((c) => c.put('/api/file?' + new URLSearchParams({repo: u.repo, path: u.path}),
        new Response(JSON.stringify({content: u.text, hash: r.d.hash}), {headers: {'Content-Type': 'application/json'}}))).catch(() => {});
    }
    if (ok) {
      if (this.unsaved === u) {
        this.unsaved = null; this.backupDirty = false;
        clearTimeout(this.backupT); this.backupT = null;
        delete this.backedBase[key];
        try { localStorage.removeItem('gtxUnsaved:' + key); localStorage.removeItem('gtxUnsavedBase:' + key); } catch (e) { /* */ }
        if (!S.pending) $('#estat').textContent = 'saved';
        // (the Git panel showing no changes yet: told now, not at its next refresh)
        // (the panel shown; at most every 5 s: with no changes to list -- a file git ignores -- it stays empty)
        const ws = document.querySelector('.ws');
        if ($('#gchg') && !$('#gchg').textContent && typeof gitRefresh === 'function' && !S.gitBusy && ws && !ws.classList.contains('nogit')
            && !(performance.now() - (this.grAt || -1e9) < 5000)) {
          this.grAt = performance.now(); clearTimeout(this.grT); this.grT = setTimeout(() => { if (!S.gitBusy) gitRefresh(false); }, 250);
        }
      } else this.save();
    } else if (r && r.d && r.d.error && LP.is(u.repo)) {   // (kept in this browser: not the network -- e.g. its storage is full)
      this.flushBackup();
      $('#estat').innerHTML = `<span class="err" title="The text is kept in this browser's localStorage meanwhile; saving is tried again">not saved: ${esc(r.d.error)}</span>`;
      clearTimeout(this.saveT);
      this.saveT = setTimeout(() => this.save(), 15000);
    } else {
      this.flushBackup();
      $('#estat').innerHTML = '<span class="muted" title="The server cannot be reached: the text is kept in this browser and saved when it can be">offline · not saved yet</span>';
      clearTimeout(this.saveT);
      this.saveT = setTimeout(() => this.save(), 3000);
    }
  },
};
// the server's copy changed since the text here was based on it (edited elsewhere while this
// browser could not save): the person chooses; neither text is lost
LT.conflict = function (u, server) {   // (a promise: settled when the text is)
  const key = u.repo + ':' + u.path;
  const open = S.repo === u.repo && S.file === u.path && S.view;
  // (the text here now: typed since the save left too -- not only what that save carried)
  const here = open ? S.view.state.doc.toString()
    : this.unsaved && this.unsaved.repo === u.repo && this.unsaved.path === u.path ? this.unsaved.text : u.text;
  // first: both sets of changes, when they do not touch (a three-way merge against the common base)
  const base = this.baseText[key];
  const merged = base != null ? merge3(base, here, server.content) : null;
  if (merged !== null) {
    this.base[key] = server.hash; this.baseText[key] = server.content;
    this.unsaved = null;
    if (open && merged !== here) setEditorText(merged);
    this.queueSave(u.repo, u.path, merged);
    $('#estat').textContent = 'merged with changes made elsewhere';
    return Promise.resolve();
  }
  return chooseVersion(u.path, here, server.content).then((mine) => {
    this.base[key] = server.hash; this.baseText[key] = server.content;
    const keep = mine ? here : server.content, aside = mine ? server.content : here;
    keepAside(u.repo, u.path, aside);
    if (S.repo === u.repo && S.file === u.path && S.view) setEditorText(keep);
    this.unsaved = null;
    if (mine) this.queueSave(u.repo, u.path, keep);
    else { delete this.backedBase[key]; try { localStorage.removeItem('gtxUnsaved:' + key); localStorage.removeItem('gtxUnsavedBase:' + key); } catch (e) { /* */ } }
  });
};

// The two versions of a file changed here and elsewhere in the same places: shown side by side
// where they differ; resolves true for this browser's. (Neither is lost: see keepAside.)
function chooseVersion(path, mine, theirs) {
  return new Promise((resolve) => {
    let a = 0; const n = Math.min(mine.length, theirs.length);
    while (a < n && mine.charCodeAt(a) === theirs.charCodeAt(a)) a++;
    let z = 0;
    while (z < n - a && mine.charCodeAt(mine.length - 1 - z) === theirs.charCodeAt(theirs.length - 1 - z)) z++;
    const cut = (t, k) => t.length > k ? t.slice(0, k) + ' …' : t;
    const before = mine.slice(Math.max(0, a - 160), a), after = mine.slice(mine.length - z, mine.length - z + 160);
    const box = document.createElement('div');
    box.id = 'gtxcf';
    box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:1000;display:flex;align-items:center;justify-content:center';
    const side = (label, t) => `<div style="flex:1;min-width:0"><div class="muted" style="margin-bottom:4px">${label}</div>
      <pre style="white-space:pre-wrap;margin:0;padding:8px;border:1px solid #ccc;border-radius:4px;max-height:40vh;overflow:auto;font-size:12px">${esc(before.length ? '…' + before : '')}<mark>${esc(cut(t, 1500))}</mark>${esc(after ? after + '…' : '')}</pre></div>`;
    box.innerHTML = `<div class="card" style="background:#fff;max-width:960px;width:92vw;padding:18px 20px;border-radius:8px">
      <h3 style="margin-top:0">"${esc(path)}" was changed here and elsewhere, in the same place</h3>
      <p class="muted" style="margin-top:0">The changes in other places are not in conflict. Choose the text for this place; the other version is kept in this browser (the status bar can bring it back).</p>
      <div style="display:flex;gap:12px">${side('This browser', mine.slice(a, mine.length - z))}${side('Elsewhere (the server\'s copy)', theirs.slice(a, theirs.length - z))}</div>
      <div style="display:flex;gap:10px;justify-content:flex-end;margin-top:14px">
        <button class="btn" id="gtxcf-theirs">Use the other version</button>
        <button class="btn primary" id="gtxcf-mine">Keep this browser's</button></div></div>`;
    document.body.appendChild(box);
    const done = (v) => { box.remove(); resolve(v); };
    box.querySelector('#gtxcf-mine').onclick = () => done(true);
    box.querySelector('#gtxcf-theirs').onclick = () => done(false);
  });
}

// the version not chosen: kept in localStorage, and the status bar offers it back
function keepAside(repo, path, text) {
  const key = repo + ':' + path;
  try { localStorage.setItem('gtxConflict:' + key, text); } catch (e) { /* */ }
  const est = $('#estat'); if (!est) return;
  let st = document.getElementById('gtxaside');
  if (!st) { st = document.createElement('span'); st.id = 'gtxaside'; st.style.marginLeft = '8px'; est.after(st); }
  st.innerHTML = '<a href="#" id="gtxcf-swap" title="Use the version that was not chosen (this one is kept instead)">other version kept · use it</a>';
  st.querySelector('#gtxcf-swap').onclick = (e) => {
    e.preventDefault();
    if (S.repo !== repo || S.file !== path || !S.view) return;
    const other = localStorage.getItem('gtxConflict:' + key);
    if (other === null) return;
    keepAside(repo, path, S.view.state.doc.toString());
    setEditorText(other);   // (then saved as an edit)
  };
}

// replace the editor's text by `text`, as one change of the part that differs (the caret stays)
function setEditorText(text) {
  const cur = S.view.state.doc.toString();
  let a = 0; const n = Math.min(cur.length, text.length);
  while (a < n && cur.charCodeAt(a) === text.charCodeAt(a)) a++;
  let z = 0;
  while (z < n - a && cur.charCodeAt(cur.length - 1 - z) === text.charCodeAt(text.length - 1 - z)) z++;
  S.view.dispatch({changes: {from: a, to: cur.length - z, insert: text.slice(a, text.length - z)}});
}
// the font programs a page's display list names (its 'F' lines, field 5, '-': a virtual font; all
// 'F' lines come first: texlayout.js parseDL, texworker.js noteFonts)
function ltDlFonts(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (line.startsWith('F ')) { const a = line.split(' '); if (a[5] && a[5] !== '-') out.push(a[5]); }
    else if (!line.startsWith('P ') && line) break;
  }
  return out;
}
async function sha1hex(text) {
  const d = await crypto.subtle.digest('SHA-1', LT_TE.encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
window.addEventListener('online', () => { LT.save(); LT.retry(); });
window.addEventListener('pagehide', () => LT.flushBackup());
document.addEventListener('visibilitychange', () => { if (document.hidden) LT.flushBackup(); });
window.addEventListener('beforeunload', (e) => { LT.flushBackup(); if (LT.unsaved) { e.preventDefault(); e.returnValue = ''; } });
