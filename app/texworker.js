// texworker.js -- pdfTeX in the browser (a module Web Worker): the editor typesets on its own.
//
// The engine is TeX Live's pdfTeX compiled to WebAssembly (jit/build-wasm.sh gtx), with page
// display lists (gtxdl.c) and checkpoints (gtxwasm.c): after every page and at hint lines in the
// preamble and front matter, TeX unwinds its stack (Asyncify) and this worker snapshots the linear
// memory (64 KB chunks, shared with the previous snapshot when unchanged: hashed in wasm), the
// open file streams and the files TeX writes. An edit resumes from the latest snapshot whose inputs
// are unchanged as far as they had been read, so only the pages from the edit on are typeset again,
// and a newer edit abandons the run at its next checkpoint.
//
// Files: every file the document's run reads (GET /api/tex/manifest): the TeX tree's are cached in
// Cache Storage by hash (shared by all documents, and there when the server is not), the document's
// come with the manifest. After that no server is needed to typeset. (The format is fetched only when
// a run from scratch needs it, else after the first run: see fmtReady.)
//
// Messages in:  {type: 'open', repo}, {type: 'edit', path, text, run}, {type: 'files'} (for the PDF:
//               answered with {type: 'files', man, files}, see pdfworker.js)
// Messages out: {type: 'ready', ms, pages, hashes, dl}  (the cold run is done)
//               {type: 'page', run, n, hashes, srcb, dl: {hash: text}}  (a page shipped: hashes of 1..n;
//               srcb: their source bases, see texlayout.js srcAt)
//               {type: 'done', run, hashes, ms, status}, {type: 'status', text}, {type: 'error', error}
// (the engine is imported by its content hash, from the manifest: glue and module always match)
// man.cdn: the engine, the pack, the font map and the format are in a copy on Cloudflare R2
// (r2mirror.py): fetched from there, from this server when that fails (cdnOff from then on)
let cdnOff = false;
const cdnBase = () => (!cdnOff && man && man.cdn && man.cdn.base) || '';
const wasmUrl = (name) => (cdnBase() && man.engine && man.engine[name] ? cdnBase() + '/e/' + man.engine[name] + '/' + name
  : '/wasm/' + name + (man.engine && man.engine[name] ? '?v=' + man.engine[name] : ''));
async function viaCdn(path, url) {
  if (path && cdnBase()) {
    try { const r = await fetch(cdnBase() + '/' + path); if (r.ok) return r; } catch (e) { cdnOff = true; }
  }
  return fetch(url);
}
// (a module from the copy, else from this server)
// (the URL tried decides the retry: another download may have set cdnOff meanwhile)
const importEngine = (name) => { const u = wasmUrl(name); return import(u).catch((e) => { if (u[0] === '/') throw e; cdnOff = true; return import(wasmUrl(name)); }); };

const CH = 1 << 12;            // snapshot chunk size (4 KB: what a page of TeX changes is scattered)
const BYHASH = new Map();      // chunk hash -> stored chunk: equal blocks are stored once
let prunes = 0, pruneT = null;   // (pruneT: a prune waiting for the worker to be idle)
const TREE_CACHE = 'gtx-tex-v1';
// (.log is write-only and never read back by TeX or the editor: skip copying it on every checkpoint/restore)
const outputDirs = new Set(['']);
const GENERATED = /\.(aux|toc|lof|lot|out|nav|snm|bbl|ind|gls|idx|glo|brf)$/;
const GEN_IN = /\.(aux|toc|lof|lot|out|nav|snm|bbl)$/;   // made by a run (or BibTeX), read by the next
const post = (m) => self.postMessage(m);
const status = (text) => post({type: 'status', text});
const te = new TextEncoder(), td = new TextDecoder('latin1');

// A .tex file of the document with git's conflict markers (a pull that clashed), other than the one
// open in the editor (localtex.js masks that one, conflicts.js): the marker lines, and a diff3 base's
// lines, made comments -- a % for each line's first byte, so the bytes are as many and every position
// stays the file's. Both sides are typeset, as on the open file's page.
function cfMaskBytes(path, d) {
  if (!/\.(tex|ltx)$/i.test(path) || !d || d.length < 7) return d;
  const n = d.length, run = (ls, le, c) => {
    if (le - ls < 7) return false;
    for (let k = 0; k < 7; k++) if (d[ls + k] !== c) return false;
    return ls + 7 === le || d[ls + 7] === 32 || d[ls + 7] === 13;
  };
  let out = null, st = 0;   // (0: outside, 1: the first side, 2: the base, 3: the second side)
  for (let ls = 0; ls < n;) {
    let le = d.indexOf(10, ls); if (le < 0) le = n;
    let mask = st === 2;
    if (run(ls, le, 60)) { st = 1; mask = true; }
    else if (st === 1 && run(ls, le, 124)) { st = 2; mask = true; }
    else if ((st === 1 || st === 2) && run(ls, le, 61) && (le - ls === 7 || (le - ls === 8 && d[ls + 7] === 13))) { st = 3; mask = true; }
    else if (st === 3 && run(ls, le, 62)) { st = 0; mask = true; }
    if (mask) { if (!out) out = d.slice(); out[ls] = 37; }
    ls = le + 1;
  }
  return out || d;
}

let M = null;                  // the module
let man = null;                // the manifest
let docDir = '', job = '', mainPath = '';
const CANON = '/doc';          // (TeX's directory: see open)
const MKTEX_OFF = {MKTEXTFM: '0', MKTEXPK: '0', MKTEXMF: '0', MKTEXTEX: '0', MKTEXFMT: '0'};   // (see open)
let allHints = '';             // (GTX_HINTS: this document's hint checkpoints)
const files = {};              // document files TeX may read: abs path -> Uint8Array (current text)
let snaps = [];                // checkpoints: {chunks, hashes, size, reads, ver, streams, outs, pages, seq}
let prevChunks = null, prevHash = null;
let run = null;                // the run going on: {id, t0, pending edit?}
let settling = 0;              // runs ended whose BibTeX or rerun has not yet started
let opening = false;           // open() going on: its kept states and files still loading
// f once TeX has been idle for 200 ms (the module there; at most 2 minutes of waiting)
function whenIdle(f, t0 = performance.now(), calm = 0) {
  const busy = !M || !man || opening || run || pendingEdit || settling > 0;
  if ((!busy && calm >= 2) || performance.now() - t0 > 120000) { f(); return; }
  setTimeout(() => whenIdle(f, t0, busy ? 0 : calm + 1), 100);
}
let pendingEdit = null;        // the newest edit not yet started: {path, text, run}
let sent = new Set();          // display lists the page already has
let fastDefer = false;

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === 'open') { if (m.defer === 'micro') { DEFER = (f) => Promise.resolve().then(f); fastDefer = true; } WTRACE = !!m.wtrace; VERIFY = !!m.verify; mainName = m.main || ''; curFile = m.cur || null; LOCAL = m.local || null; FRESH = !!m.fresh; GEN = m.gen || null; opening = true; try { await open(m.repo); } finally { opening = false; } }
    else if (m.type === 'projectFiles') {
      for (const [rel, bytes] of m.inputs) files[norm(docDir + '/' + rel)] = bytes;
    }
    else if (m.type === 'edit') edit(m);
    else if (m.type === 'prepare') prepare(m);
    // (the PDF, made by pdfworker.js on the user's request: the document's files as typeset here)
    // (once TeX is done: a run going on, its BibTeX and reruns for cross-references still change
    // the pages and fetch the fonts the PDF needs)
    else if (m.type === 'files') whenIdle(() => post({type: 'files', repo: repoName, main: mainName, docDir, man, local: !!LOCAL, files: Object.entries(files), missing: [...missing],
                                         found: [...found.values()].filter((p) => !p.startsWith(docDir + '/')).map((p) => { try { return [p, M.FS.readFile(p)]; } catch (e) { return null; } }).filter(Boolean)}));
    // (TeX started again for this document -- localtex.js restart --: what the last run wrote for the
    // next to read, which the new worker's first run reads in its place)
    else if (m.type === 'gen') whenIdle(() => post({type: 'gen', bib: lastBib, files: generatedNames().filter((f) => GEN_IN.test(f))
      .map((f) => { const p = docDir + '/' + f; try { return [p, M.FS.readFile(p)]; } catch (e) { return null; } }).filter(Boolean)}));
    else if (m.type === 'log') { let text = ''; try { text = M.FS.readFile(docDir + '/' + job + '.log', {encoding: 'utf8'}); } catch (err) { /* none yet */ } post({type: 'log', text}); }   // (TeX's .log of the last run)
    else if (m.type === 'aux') whenIdle(() => {   // (the .aux files of the last run, once it is done: the labels' numbers, the citations' -- the page view's reference box)
      post({type:'aux', text:publishedAux});
    });
    else if (m.type === 'cks') wt('cks', {list: snaps.map((S) => S.pages + ':' + readPos(S, mainPath) + (S.spec ? 's' : '') + (valid(S) ? '' : '!')).join(' ')});   // (?wtrace=1: the checkpoints; s speculative, ! not valid)
  } catch (err) {
    post({type: 'error', error: String(err && err.stack || err)});
  }
};

const treeUrl = ([p, h]) => '/api/tex/file?' + new URLSearchParams({p, h});
async function getTree(entry) {
  const url = treeUrl(entry);
  const cache = await caches.open(TREE_CACHE);
  let r = await cache.match(url);
  if (!r) {
    r = await viaCdn((man.apart || []).includes(entry[0]) && 't/' + entry[1], url);
    if (!r.ok) throw Object.assign(new Error(`${entry[0]}: ${r.status}`), {status: r.status});
    await cache.put(url, r.clone());
  }
  return new Uint8Array(await r.arrayBuffer());
}
// the TeX tree as the manifest has it (the engine and its files' hashes): what a project kept in the
// browser remembers its lookups in vain for (localproj.js: looked up again after a TeX Live update)
function treeVer() {
  if (treeVer.m === man) return treeVer.v;
  let h = 2166136261;
  for (const t of man.tree) h = fnv(t[0] + ':' + t[1], h);
  treeVer.m = man;
  // (and the site's additions to the tree, TEXMFLOCAL: one added there is no longer missing)
  return treeVer.v = ((man.engine || {})['pdftex-gtx.wasm'] || '') + ':' + h.toString(16) + (man.sitetree ? ':' + man.sitetree : '');
}

let repoName = null, mainName = '', curFile = null;
// LOCAL: a project kept in the browser (localproj.js): {files: [[path relative to the main file's
// directory, bytes]...], tree: [[path, hash, size]...] (the TeX tree's files it needed before, beyond the
// base manifest)}. The server has nothing of it: the manifest is the base one (?local=1), the
// document's files come with the open message, and a missed file can only be one of the TeX tree.
let LOCAL = null, FRESH = false;
// (a worker started again for the same document: the .aux, .bbl, .toc ... the one before wrote. Its
// first run reads the labels' and citations' numbers the pages show: without them that run shows ??
// and [?], and its reruns put the numbers back -- the lines move to and fro three times)
let GEN = null;
const q = (o) => new URLSearchParams(Object.assign(LOCAL ? {local: 1} : {repo: repoName, main: mainName}, o));
// the TeX tree's files: one pack (cached by the digest of the files' hashes: immutable), else one by
// one; the files the manifest has 'apart' (the font map: the same for every document) on their own,
// cached by hash. The format is not among them: see fmtReady.
async function treeFiles() {
  const apart = new Set(man.apart || []);
  const packed = man.tree.filter((t) => !apart.has(t[0]));
  const solo = man.tree.filter((t) => apart.has(t[0]) && t !== fmtE);
  const soloP = Promise.all(solo.map(async (t) => [t[0], await getTree(t)]));
  let h = 2166136261;
  for (const t of packed) h = fnv(t[0] + ':' + t[1], h);
  const url = '/api/tex/pack?' + q(Object.assign({v: h.toString(16)}, apart.size ? {apart: 1} : {}));
  const packP = (async () => {
    try {
      const cache = await caches.open(TREE_CACHE);
      let r = await cache.match(url);
      if (!r) { r = await viaCdn(man.cdn && man.cdn.pack, url); if (!r.ok) throw new Error('pack ' + r.status); await cache.put(url, r.clone()); }
      const buf = new Uint8Array(await r.arrayBuffer()), out = [];
      let i = 0;
      while (i < buf.length) {
        let j = i; while (buf[j] !== 10) j++;
        const [p, n] = td.decode(buf.subarray(i, j)).split('\t');
        out.push([p, buf.subarray(j + 1, j + 1 + +n)]);
        i = j + 1 + +n;
      }
      if (out.length === packed.length) return out;
    } catch (e) { /* (offline: the files one by one, as kept from earlier visits) */ }
    return Promise.all(packed.map(async (t) => [t[0], await getTree(t)]));
  })();
  const [a, b] = await Promise.all([packP, soloP]);
  return a.concat(b);
}

// The format (pdflatex.fmt, ~2.2 MB of a first visit's bytes): only a run from scratch reads it. A
// first visit with the server's preamble state, or a visit with kept checkpoints, resumes TeX instead
// and never opens it: it is fetched after the first run (kept in Cache Storage: then there offline
// too), and a run from scratch (the preamble edited before then, the state not taken) waits for it.
// Sent with Content-Encoding gzip (app.py tex_file): it comes unpacked; a gzipped one is unpacked here.
let fmtE = null, fmtP = null, fmtIn = true, writeTree = null;
async function unpacked(d) {
  if (!(d && d[0] === 0x1f && d[1] === 0x8b) || typeof DecompressionStream === 'undefined') return d;   // (TeX reads a gzipped one too)
  try { return new Uint8Array(await new Response(new Blob([d]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()); } catch (e) { return d; }
}
const fmtGet = () => fmtP || (fmtP = getTree(fmtE).then(unpacked).catch((e) => { fmtP = null; throw e; }));
async function fmtReady() {
  if (fmtIn) return;
  const d = await fmtGet();
  if (!fmtIn) { writeTree(fmtE[0], d); fmtIn = true; fmtP = null; }
}
// (after the first run: into Cache Storage, not read now)
let fmtKeeping = false;
async function fmtKeep() {
  if (fmtIn || fmtP || fmtKeeping) return;
  fmtKeeping = true;
  try {
    const url = treeUrl(fmtE), cache = await caches.open(TREE_CACHE);
    if (!(await cache.match(url))) {
      const r = await viaCdn('t/' + fmtE[1], url);
      if (r.ok) await cache.put(url, r);
    }
    post({type: 'fmt', kept: true});
  } catch (e) { /* (offline: at the next first run) */ }
  fmtKeeping = false;
}

// A project kept in the browser: the TeX tree's files its preamble reads, at once before TeX's first
// run (else a round trip for each as TeX misses it, ~150 for a paper with tikz, and then a run from
// scratch with them all: localtex.js refetch). The server knows them by the preamble's class,
// packages and libraries (app.py local_deps): their names and options are all it is sent of the
// project. The project's own .sty, .cls and \input files are read here for theirs.
const DEPS_NAME = /^[A-Za-z0-9][\w+-]*(\.[\w+-]+)*$/, DEPS_OPTS = /^[\w=.,:+!* -]{0,200}$/, DEPS_MAX = 60;
// (of \iffalse and \ifpdf -- pdfTeX's: true -- ... \else ... \fi, the branch TeX takes; nested
// conditionals counted, \newif and \ifthenelse not; unbalanced: as it is)
function texBranches(t) {
  const tok = /\\(newif\s*\\[A-Za-z@]+|if[A-Za-z@]*|else|fi)(?![A-Za-z@])/g;
  for (let n = 0; n < 500; n++) {
    let m, at = -1, from = 0, keep = false, depth = 0, els = -1, elsTo = 0, done = false;
    tok.lastIndex = 0;
    while ((m = tok.exec(t))) {
      const w = m[1];
      if (at < 0) {
        if (w === 'iffalse' || w === 'ifpdf') { at = m.index; from = tok.lastIndex; keep = w === 'ifpdf'; }
        continue;
      }
      if (w.startsWith('newif') || w === 'ifthenelse') continue;
      if (w.startsWith('if')) depth++;
      else if (w === 'else') { if (!depth && els < 0) { els = m.index; elsTo = tok.lastIndex; } }
      else if (depth) depth--;
      else {
        const yes = t.slice(from, els < 0 ? m.index : els), no = els < 0 ? '' : t.slice(elsTo, m.index);
        t = t.slice(0, at) + (keep ? yes : no) + t.slice(tok.lastIndex);
        done = true;
        break;
      }
    }
    if (!done) return t;
  }
  return t;
}
function preambleDeps() {
  const local = new Map(LOCAL.files.map(([rel, d]) => [norm('/' + rel), d]));
  if (curFile && curFile.path) local.set(norm('/' + curFile.path), te.encode(curFile.text));
  // (comments out: a % not escaped, after an even number of backslashes)
  const text = (p) => (local.has(norm(p)) ? texBranches(td.decode(local.get(norm(p))).replace(/(^|[^\\])((?:\\\\)*)%.*$/gm, '$1$2')) : null);
  const upTo = (t) => { const i = t.indexOf('\\begin{document}'); return i < 0 ? t : t.slice(0, i); };
  const main = text('/' + man.main);
  if (main === null) return null;
  const d = {cls: '', co: '', pk: [], lb: [], bst: [], fd: []}, seen = new Set(), names = new Set();
  const add = (list, x, key) => { if (!names.has(key) && names.size < DEPS_MAX) { names.add(key); list.push(x); } };
  const re = /\\(documentclass|LoadClass(?:WithOptions)?|usepackage|RequirePackage(?:WithOptions)?|use(tikz|pgf|pgfplots)library|(tcb)uselibrary|input|include)\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}/g;
  const scan = (t, depth) => {
    for (const [, cmd, lib, tcb, o = '', arg] of t.matchAll(re)) {
      const opts = o.replace(/\s+/g, ''), ok = DEPS_OPTS.test(opts);
      for (const n of arg.split(',').map((s) => s.trim()).filter(Boolean)) {
        // (the project's own: what it loads, not it; TeX looks for it in the main file's directory)
        const own = cmd === 'input' || cmd === 'include' ? (local.has(norm('/' + n)) ? '/' + n : '/' + n + '.tex')
          : '/' + n + (/Class|documentclass/.test(cmd) ? '.cls' : '.sty');
        if (!lib && !tcb && local.has(norm(own))) {
          if (depth < 4 && !seen.has(norm(own))) { seen.add(norm(own)); scan(cmd === 'input' || cmd === 'include' ? upTo(text(own)) : text(own), depth + 1); }
          continue;
        }
        if (!DEPS_NAME.test(n) || cmd === 'input' || cmd === 'include') continue;
        if (lib || tcb) add(d.lb, (lib || tcb) + ':' + n, 'l:' + n);
        else if (/Class|documentclass/.test(cmd)) { if (!d.cls) { d.cls = n; d.co = ok ? opts : ''; } }
        else add(d.pk, n + (opts && ok ? '[' + opts + ']' : ''), 'p:' + n);
      }
    }
  };
  scan(upTo(main), 0);
  for (const [, n] of main.matchAll(/\\bibliographystyle\s*\{\s*([^}\s]+)\s*\}/g)) if (DEPS_NAME.test(n)) add(d.bst, n, 'b:' + n);
  // the fonts it names itself (\renewcommand{\rmdefault}{ptm}, \fontfamily{phv}): their shapes too
  for (const t of [upTo(main)].concat([...seen].map(text))) {
    for (const [, k, n] of t.matchAll(/\\(?:(?:re)?newcommand\*?|def)\s*\{?\s*\\(rm|sf|tt)default\s*\}?\s*\{\s*([^}\s]+)\s*\}/g)) if (DEPS_NAME.test(n)) add(d.fd, k + ':' + n, 'f:' + k + n);
    for (const [, n] of t.matchAll(/\\fontfamily\s*\{\s*([^}\s\\]+)\s*\}/g)) if (DEPS_NAME.test(n)) add(d.fd, 'ff:' + n, 'f:ff' + n);
  }
  return d.cls || d.pk.length ? d : null;
}
// {files: [[path, bytes, [path, hash, size]]...] new here, absent: ['type|name' not in the tree...]}, or
// null: on any error (offline, an old server, busy: 503, no answer in 5 s), none, and TeX finds them as
// before. (The server's answer within 5 s, its files within 20.)
async function prefetchDeps() {
  const ctl = new AbortController();
  let timer = 0;
  const ask = async (url) => {
    clearTimeout(timer); timer = setTimeout(() => ctl.abort(), 5000);
    const r = await fetch(url, {signal: ctl.signal});
    clearTimeout(timer); timer = setTimeout(() => ctl.abort(), 20000);
    if (!r.ok) throw new Error('deps ' + r.status);
    return r;
  };
  try {
    const d = preambleDeps();
    if (!d) return null;
    const u = new URLSearchParams({local: 1, cls: d.cls || 'article', co: d.co});
    for (const k of ['pk', 'lb', 'bst', 'fd']) for (const x of d[k]) u.append(k, x);
    const known = new Set(man.tree.map((t) => t[0]).concat((LOCAL.tree || []).map((t) => t[0])));
    // (the files with the list, unpacked as tree_pack has them, its hash on each header line)
    const bundle = async () => {
      const r = await ask('/api/tex/deps?' + u + '&get=1');
      const buf = new Uint8Array(await r.arrayBuffer()), out = new Map();
      let i = buf.indexOf(10);
      const head = JSON.parse(td.decode(buf.subarray(0, i)));
      for (i++; i < buf.length;) {
        let j = i; while (j < buf.length && buf[j] !== 10) j++;
        const [p, n, h] = td.decode(buf.subarray(i, j)).split('\t');
        if (j + 1 + +n > buf.length) break;
        out.set(p, [buf.subarray(j + 1, j + 1 + +n), h]);
        i = j + 1 + +n;
      }
      return {head, out};
    };
    // a first visit: all of them in one request; else the list, and those not had (if any)
    let head, got = new Map();
    if (!(LOCAL.tree || []).length) ({head, out: got} = await bundle());
    else {
      head = await (await ask('/api/tex/deps?' + u)).json();
      const need = head.files.filter((t) => !known.has(t[0]));
      if (need.length > 8) got = (await bundle()).out;
      else for (const x of await Promise.all(need.map((t) => getTree(t).then((b) => [t[0], [b, t[1]]], () => null)))) if (x) got.set(x[0], x[1]);
    }
    const files = [];
    for (const t of head.files) {
      const g = got.get(t[0]);
      if (!known.has(t[0]) && g && g[1] === t[1]) files.push([t[0], g[0], t]);
    }
    // (kept by hash, as getTree keeps them: the project's list has them for the next visit)
    caches.open(TREE_CACHE).then((c) => Promise.all(files.map(([, b, t]) => c.put(treeUrl(t), new Response(b))))).catch(() => {});
    return {files, absent: head.absent || []};
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function open(repo) {
  repoName = repo;
  const t0 = performance.now();
  status('loading TeX…');
  const r = await fetch('/api/tex/manifest?' + q({}));
  if (!r.ok) throw new Error('manifest: ' + r.status);
  man = await r.json();
  if (LOCAL) { man.main = mainName.split('/').pop(); man.job = man.main.replace(/\.tex$/, ''); }
  const T = {manifest: Math.round(performance.now() - t0)};
  // (TeX works in a fixed directory, whatever the project's: its state does not depend on where the
  // project lives, so a preamble's state made by the server fits every project with that preamble)
  docDir = CANON; job = man.job; mainPath = docDir + '/' + man.main;
  // the format on its own (manifest 'apart'): now only without a preamble state (a run from scratch
  // follows, unless checkpoints are kept: then it comes from Cache Storage)
  const apart = new Set(man.apart || []);
  fmtE = man.tree.find((t) => apart.has(t[0]) && /\.fmt$/.test(t[0])) || null;
  fmtIn = !fmtE;
  if (fmtE && !man.pre) fmtGet().catch(() => {});
  // Start tree pack, document files, Wasm module import, and IndexedDB checkpoint read in parallel
  let tq = performance.now();
  const keptRecP = readKeptRec();
  // the preamble's state, if the server has one for this preamble (used when nothing is kept)
  const preP = man.pre ? fetch('/api/tex/pre?' + new URLSearchParams({k: man.pre})).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null) : null;
  const modP = importEngine('pdftex-gtx.mjs');
  // the engine's code compiled while the files download (else only once they all came; the
  // browser's code cache serves a compile of the same URL); without streaming compile: as before
  const wasmU = wasmUrl('pdftex-gtx.wasm');
  const wasmP = WebAssembly.compileStreaming ? WebAssembly.compileStreaming(fetch(wasmU)).catch(() => { if (wasmU[0] !== '/') cdnOff = true; return null; }) : null;
  const docP = LOCAL ? Promise.resolve(LOCAL.files.map(([rel, d]) => [norm(docDir + '/' + rel), d])) : Promise.all(man.doc.map(async ([rel, h]) => {
    // (a PDF figure: only its pages' boxes -- the pages draw figures as images, and the PDF this
    // TeX writes is discarded --: a few hundred bytes instead of megabytes)
    const resp = await fetch('/api/doc/raw?' + q(Object.assign({p: rel, h}, /\.pdf$/i.test(rel) ? {stub: '1'} : {})));
    if (!resp.ok) throw new Error(`${rel}: ${resp.status}`);
    return [norm(docDir + '/' + rel), new Uint8Array(await resp.arrayBuffer())];
  }));
  // (a project kept in the browser: the tree's files it needed before, beyond the base manifest)
  // (one the server no longer has with that hash -- TeX Live updated --: forgotten there, fetched again
  // with its new hash if TeX needs it; other failures, e.g. offline, change nothing)
  const extraP = LOCAL ? Promise.all((LOCAL.tree || []).map(async (t) => {
    try { return [t[0], await getTree(t)]; } catch (e) { if ([404, 409, 410].includes(e.status)) post({type: 'stale', tree: t}); return null; }
  })) : null;
  const depsP = LOCAL ? prefetchDeps() : null;
  const [tree, doc, mod, wasmMod, extra, deps] = await Promise.all([treeFiles(), docP, modP, wasmP, extraP, depsP]);
  // (not asked again: LaTeX probes for optional files; only if looked up in this same TeX tree)
  if (LOCAL && LOCAL.missingVer && LOCAL.missingVer === treeVer()) for (const k of LOCAL.missing || []) missing.add(k);
  for (const x of extra || []) if (x && !man.tree.some((t) => t[0] === x[0])) { tree.push(x); found.set('x|' + x[0], x[0]); }
  // the preamble's files (prefetchDeps): kept in the project's list like those TeX fetches ('fetched'),
  // but not fetched during a run: no run from scratch for them (pre, localtex.js onMsg)
  if (deps) {
    for (const k of deps.absent) missing.add(k);
    for (const [p, data, t] of deps.files) {
      if (found.has('x|' + p)) continue;
      tree.push([p, data]); found.set('x|' + p, p);
      post({type: 'fetched', name: p.slice(p.lastIndexOf('/') + 1), path: p, bytes: data.length, tree: t, pre: true});
    }
  }
  T.deps = deps ? deps.files.length : -1;
  // (a server without 'apart': the format in the pack, gzipped -- unpacked here; in TeX it took ~0.1 s)
  for (const t of tree) if (/\.fmt$/.test(t[0])) t[1] = await unpacked(t[1]);
  const tLoad = performance.now() - t0;
  T.tree = Math.round(performance.now() - tq); T.doc = 0; tq = performance.now();
  status('starting TeX…');
  for (const x of doc) x[1] = cfMaskBytes(x[0], x[1]);
  for (const [p, data] of doc) {
    files[p] = data;
    if (p.startsWith(docDir + '/') && /\.tex$/i.test(p)) {
      const rel = p.slice(docDir.length + 1);
      outputDirs.add(rel.slice(0, rel.lastIndexOf('/') + 1));
    }
  }
  for (const [p, d] of GEN && GEN.files || []) {
    if (!GEN_IN.test(p) || !p.startsWith(docDir + '/') || files[p]) continue;
    files[p] = d; doc.push([p, d]);
  }
  if (GEN) lastBib = GEN.bib ?? null;
  // the file open in the editor: as it is there (newer than the server's copy when not saved yet)
  if (curFile && curFile.path) {
    const p = norm(docDir + '/' + curFile.path), d = te.encode(curFile.text);
    files[p] = d;
    const i = doc.findIndex((x) => x[0] === p);
    if (i >= 0) doc[i][1] = d; else doc.push([p, d]);
  }
  // checkpoints at hint lines: the main file's start, the preamble's lines, the front matter's
  // paragraphs (the module reads its environment once: set now)
  const hints = [0].concat(hintsOf(files[mainPath]));
  allHints = man.main + ' ' + hints.join(' ');
  // font_mem_size: texmf.cnf's 8M words are 64 MB of memory every snapshot and restore hashes;
  // documents use far less (a 40-page paper: 0.63M). MKTEX*=0: kpathsea does not try to make a missing font
  // (mktextfm: a fork, which fails here) before asking the host (find); tried while a virtual font is
  // being read, that failed attempt broke the reading ("undefined local font", a fatal error)
  const env = Object.assign({}, man.texmf, {GTX_SERVE: '/gtx', GTX_DL: '1', GTX_HINTS: man.main + ' ' + hints.join(' '),
                                            font_mem_size: '3000000'}, MKTEX_OFF);
  const createTeX = mod.default;
  M = await createTeX({
    thisProgram: '/bin/pdftex',
    locateFile: (f) => wasmUrl(f),
    preRun: [(mod) => {
      Object.assign(mod.ENV, env);
      mod.FS.mkdirTree('/bin'); mod.FS.writeFile('/bin/pdftex', '');
    }],
    print: () => {}, printErr: () => {},
    ...(wasmMod ? {instantiateWasm: (imports, ok) => { WebAssembly.instantiate(wasmMod, imports).then((inst) => ok(inst, wasmMod)); return {}; }} : {}),
  });
  M.gtxFind = find;
  const made = new Set();   // (directories made: one mkdirTree per directory, not per file)
  const write = writeTree = (path, data) => {
    const d = path.slice(0, path.lastIndexOf('/')) || '/';
    if (!made.has(d)) { M.FS.mkdirTree(d); made.add(d); }
    M.FS.writeFile(path, data);
  };
  for (const [p, data] of tree) write(p, data);
  for (const [p, data] of doc) { write(p, data); written.set(p, data); }
  // the fonts' programs (.pfb: man.pdf) only writing a PDF reads (pdfworker.js fetches them): the
  // display lists name them, so they are here, empty, for kpathsea to find
  const none = new Uint8Array(0);
  for (const [p] of man.pdf || []) write(p, none);
  // (a project kept in the browser: every font program of the tree so, app.py local_font_files)
  for (const [p] of man.stubs || []) write(p, none);
  // (all of the tree, as the manifest lists it: the format too, written when a run needs it)
  lsR(man.tree.map(t => t[0]).concat((man.pdf || []).map(t => t[0]), (man.stubs || []).map(t => t[0]), [...found.values()]));
  M.FS.mkdirTree('/gtx/dl');
  M.FS.chdir(docDir);
  try { M.FS.unlink(docDir + '/' + job + '.pdf'); } catch (err) { /* none */ }
  M.FS.symlink('/dev/null', docDir + '/' + job + '.pdf');   // the pages are display lists
  // the checkpoints kept from an earlier visit, if still valid for the files: TeX goes on from the
  // latest (no first run from scratch); else the first run, a snapshot at every checkpoint
  T.module = Math.round(performance.now() - tq);
  const t1 = performance.now();
  // memory as it is before TeX ever ran: a run from scratch restores it (the module as new)
  pristine = snapshot(0, {});
  pristine.streams = M.FS.streams.map(cloneStream);
  pristine.sp = M.stackSave();
  memHashes = null;
  // (fresh: a run from scratch, nothing kept used -- localtex.js after a first run that fetched files)
  let kept = FRESH ? null : await loadKept(await keptRecP);
  // else the server's state of this preamble: TeX goes on from it, the preamble not typeset here
  if (!kept && preP && !FRESH) {
    const S = await loadPre(await preP);
    if (S) { snaps = [S]; snapSeq = S.seq; kept = 'pre'; }
  }
  if (kept) {
    const from = latest(mainPath);
    prefetchFonts();
    post({type: 'ready', para: !!M._gtx_set_para, kept: true, pre: kept === 'pre', T, load_ms: Math.round(tLoad), run_ms: Math.round(performance.now() - t1), checkpoints: snaps.length,
          from_page: from.pages, mem_mb: Math.round(uniqueBytes() / 1e6)});
    startRun(0, from);
    return;
  }
  status('typesetting…');
  await startRun(0, null);
  schedulePersist(1000);   // (soon: a reload, also while the server is down, then starts from these instead of typesetting all again)
  prefetchFonts();
  post({type: 'ready', para: !!M._gtx_set_para, T, load_ms: Math.round(tLoad), run_ms: Math.round(performance.now() - t1), checkpoints: snaps.length,
        heap_mb: Math.round(M.HEAPU8.length / 1e6), tex_ms: Math.round(STATS.tex),
        cks: snaps.map((S) => S.pages + ':' + readPos(S, mainPath)).join(' '), snap_ms: Math.round(STATS.snap), gap_ms: Math.round(STATS.gap),
        mem_mb: Math.round(uniqueBytes() / 1e6)});
}

function norm(p) {   // (an absolute path without . and .. segments)
  const out = [];
  for (const seg of p.split('/')) {
    if (seg === '..') { if (out.length > 1) out.pop(); } else if (seg !== '.' && !(seg === '' && out.length)) out.push(seg);
  }
  return out.join('/') || '/';
}

// kpathsea finds the tree's files through ls-R: one per tree, listing the files we have
function lsR(paths) {
  // (TEXMFLOCAL: the site's additions to the TeX Live tree, a tree of its own)
  const trees = [man.texmf.TEXMFDIST, man.texmf.TEXMFSYSVAR, man.texmf.TEXMFLOCAL].filter(Boolean);
  for (const t of trees) {
    const byDir = new Map();
    for (const f of paths) {
      if (!f.startsWith(t + '/')) continue;
      const rel = f.slice(t.length + 1), d = rel.lastIndexOf('/');
      const dir = d < 0 ? '' : rel.slice(0, d);
      (byDir.get(dir) || byDir.set(dir, []).get(dir)).push(d < 0 ? rel : rel.slice(d + 1));
    }
    let out = '% ls-R -- filename database for kpathsea; do not change this line.\n';
    for (const [dir, fs] of byDir) out += '\n./' + dir + ':\n' + fs.join('\n') + '\n';
    M.FS.mkdirTree(t); M.FS.writeFile(t + '/ls-R', out);
  }
}

// offsets of the lines to checkpoint before (as live_server.preamble_hints, plus the paragraphs
// of the front matter: an edit of the title or abstract resumes close to it)
function hintsOf(buf) {
  const t = td.decode(buf);
  const bd = t.search(/^[^%\n]*\\begin\{document\}/m), dc = t.search(/^[^%\n]*\\documentclass/m);
  if (bd < 0 || dc < 0) return [];
  const start = t.indexOf('\n', dc) + 1;
  let offs = [];
  for (const m of t.slice(0, bd).matchAll(/^[ \t]*[^%\s]/gm)) if (m.index >= start) offs.push(m.index);
  // (every line: the engine skips those less than 60 ms of TeX after a checkpoint)
  if (offs.length > 1500) offs = offs.slice(0, 1500);
  // the front matter (\title, \author, ...): always a checkpoint just before it (negative: the
  // engine does not skip it), at the end of the code line before it, so an edit there, or a key
  // after a title edit whose confirming run was cut short, typesets the front matter again, not
  // the packages before it
  const fm = offs.findIndex((o) => /^[ \t]*\\(title|author|date|affil|affiliation|address|email|keywords|institute|thanks|abstract|begin\{abstract\})\b/.test(t.slice(o, o + 40)));
  if (fm > 0) {
    const e = t.indexOf('\n', offs[fm - 1]) + 1;
    if (e > 0 && e < offs[fm]) offs.splice(fm, 0, -e); else offs[fm] = -offs[fm];
  } else if (fm === 0) offs[0] = -offs[0];
  offs.push(bd);
  for (const m of t.slice(bd, bd + 8000).matchAll(/\n[ \t]*\n(?=[ \t]*[^%\s])/g)) offs.push(bd + m.index + m[0].length);
  return offs;
}

// ---- snapshots ----
const cloneStream = (s) => {
  if (!s) return s;
  const c = Object.assign(Object.create(Object.getPrototypeOf(s)), s);
  c.shared = Object.assign({}, s.shared);
  return c;
};
// An \include in a subdirectory writes its own .aux alongside the chapter.
function generatedNames() {
  const names = [];
  for (const dir of outputDirs) {
    for (const file of M.FS.readdir(docDir + '/' + dir)) if (GENERATED.test(file)) names.push(dir + file);
  }
  return names;
}
let publishedAux = '';
function currentAux() {
  const chunks = [], seen = new Set();
  function append(path) {
    if (seen.has(path) || !path.startsWith(docDir + '/')) return;
    seen.add(path);
    let text;
    try { text = M.FS.readFile(path, {encoding:'utf8'}); } catch { return; }
    chunks.push(text);
    for (const m of text.matchAll(/^\\@input\{([^{}]+\.aux)\}/gm)) append(norm(docDir + '/' + m[1]));
  }
  append(docDir + '/' + job + '.aux');
  return chunks.join('\n');
}
function generatedFiles() {
  const out = {};
  for (const f of generatedNames()) {
    try { out[f] = M.FS.readFile(docDir + '/' + f); } catch (e) { /* (a directory?) */ }
  }
  return out;
}
function readsNow() {
  return M.UTF8ToString(M._gtx_reads()).split('\n').filter(Boolean).map((l) => {
    const t = l.indexOf('\t');
    const name = l.slice(t + 1);
    return [name.startsWith('/') ? norm(name) : norm(docDir + '/' + name), +l.slice(0, t)];
  });
}
// memory in use: up to the heap's top (whole chunks)
const used = () => Math.min(M.HEAPU8.length, Math.ceil((M._gtx_heap_top() >>> 0) / CH) * CH);
// the hashes of memory as it is now, when known (it equals a snapshot: nothing ran since)
let memHashes = null;
const SLAB_CHUNKS = 64;        // 256 KB per slab: 64x fewer ArrayBuffer allocations, bounded retention
// the chunks whose hashes differ from ref (gtxwasm.c gtx_chunk_diff): of memory as it is now, up
// to size bytes (hashed in wasm), or (known: their hashes) of known.length chunks.
// {idx: chunk indices (a Uint32Array copy), hashes: the address of the hashes compared}
function chunkDiff(ref, size, known) {
  const R = new BigUint64Array(M.HEAPU8.buffer, M._gtx_diff_ref() >>> 0, ref.length + (known ? known.length : 0));
  R.set(ref);
  if (known) R.set(known, ref.length);
  const dp = (M._gtx_chunk_diff(CH, known ? known.length : size, ref.length, known ? 0 : 1) >>> 0) >>> 2;
  const D = new Uint32Array(M.HEAPU8.buffer);
  return {idx: D.slice(dp + 2, dp + 2 + D[dp]), hashes: D[dp + 1]};
}
// TeX's date: the local date and time here, as seconds since 1970 that TeX reads as UTC (gtxwasm.c
// gtx_set_date: a run from scratch takes it, a resumed state gets it unless the document set its own).
// A checkpoint after a page keeps that page as typeset on its day: on another day it is not gone on
// from (valid), so pages with 	oday are typeset again.
const texEpoch = () => { const d = new Date(); return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()) / 1000); };
const dayNow = () => { const d = new Date(); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };
const setDate = () => { if (M._gtx_set_date) M._gtx_set_date(texEpoch()); };
function snapshot(pages, runFiles) {
  const reads = readsNow();   // (first: no call into the module after the hashes)
  const H = M.HEAPU8, size = used(), n = Math.ceil(size / CH), chunks = new Array(n);
  const miss = [];
  let hs;
  const look = (i) => {
    const full = Math.min(CH, H.length - i * CH) === CH, d = full && BYHASH.get(hs[i]);
    if (d) chunks[i] = d;
    else miss.push(i);
  };
  if (M._gtx_chunk_diff && prevChunks) {
    // (hashed and compared with the previous snapshot's hashes in wasm: only the chunks that
    // changed are looked at here; chunks are whole, memory being a multiple of 64 KB)
    const D = chunkDiff(prevHash, size, null);
    hs = new BigUint64Array(H.buffer, D.hashes, n).slice();
    for (let i = 0; i < n && i < prevChunks.length; i++) chunks[i] = prevChunks[i];
    for (const i of D.idx) if (i < n) look(i);
  } else {
    const hp = M._gtx_chunk_hashes(CH, size) >>> 0;
    hs = new BigUint64Array(M.HEAPU8.buffer, hp, n).slice();
    for (let i = 0; i < n; i++) {
      const p = prevChunks && prevChunks[i];
      if (p && prevHash[i] === hs[i] && p.length === Math.min(CH, H.length - i * CH)) chunks[i] = p;
      else look(i);
    }
  }
  memHashes = hs;
  // (memory is as just hashed: the engine takes these hashes for what TeX does not write next)
  if (M._gtx_known_snap) M._gtx_known_snap(n);
  for (let k = 0; k < miss.length; ) {
    const end = Math.min(miss.length, k + SLAB_CHUNKS);
    let bytes = 0;
    for (let j = k; j < end; j++) bytes += Math.min(CH, H.length - miss[j] * CH);
    const slab = new Uint8Array(bytes);
    let o = 0;
    for (; k < end; k++) {
      const i = miss[k], off = i * CH, len = Math.min(CH, H.length - off);
      const view = slab.subarray(o, o + len);
      view.set(H.subarray(off, off + len));
      o += len;
      chunks[i] = view;
      if (len === CH) BYHASH.set(hs[i], view);
    }
  }
  prevChunks = chunks; prevHash = hs;
  const ver = {};
  // the document's inputs as this run read them (the run's own versions: an edit may have come
  // in since it started)
  for (const [p] of reads) if (runFiles[p]) ver[p] = runFiles[p];
  return {chunks, hashes: hs, size, reads, ver, pages, day: dayNow(),
          streams: M.FS.streams.map(cloneStream), outs: generatedFiles()};
}
function restore(S) {
  if (M.HEAPU8.length < S.size) throw new Error('memory shrank');
  // only the chunks that differ from memory as it is now (its hashes known, or hashed in wasm)
  const n = S.chunks.length, H = M.HEAPU8, top = used(), t0 = performance.now();
  let now = memHashes;
  RT.known = !!now; RT.n = 0; RT.grown = Math.max(0, top - S.size);
  if (M._gtx_chunk_diff) {
    // (the compare in wasm: hashing memory now, or with its known hashes; then only the chunks that
    // differ are written)
    const D = chunkDiff(S.hashes, Math.max(S.size, top), now);
    RT.diff = performance.now() - t0;
    // (not those whose content does not matter in S -- hash 0: TeX writes them before it reads them --:
    // in a fresh module, restoring a state made elsewhere, that is half of memory)
    let w = 0;
    for (const i of D.idx) if (i < n && S.hashes[i] !== 0n) { H.set(S.chunks[i], i * CH); w++; }
    RT.n = w;
  } else {
    if (!now) {
      const hp = M._gtx_chunk_hashes(CH, Math.max(S.size, top)) >>> 0;
      now = new BigUint64Array(H.buffer, hp, Math.ceil(Math.max(S.size, top) / CH)).slice();
    }
    for (let i = 0; i < n; i++) if (now[i] !== S.hashes[i] && S.hashes[i] !== 0n) H.set(S.chunks[i], i * CH);
  }
  // memory the heap had grown into since: zero again (the allocator takes new heap memory as zeroed)
  if (top > S.size) H.fill(0, S.size, top);
  memHashes = S.hashes;
  // (?verify=1: memory must now be the snapshot's, chunk for chunk; the module's own static
  // buffers excepted -- their hashes change as they are computed)
  if (VERIFY) {
    const hp2 = M._gtx_chunk_hashes(CH, S.size) >>> 0;
    const got = new BigUint64Array(H.buffer, hp2, n).slice();
    const rb = M._gtx_reads() >>> 0, skip = (i) => (i >= hp2 / CH && i < (hp2 + (2 << 20)) / CH) || (i >= rb / CH && i < (rb + (1 << 19)) / CH);
    let bad = 0;
    for (let i = 0; i < n; i++) if (got[i] !== S.hashes[i] && !skip(i)) bad++;
    if (bad) post({type: 'error', error: `restore: ${bad} chunks differ from the snapshot`});
    wt('verify', {bad});
  }
  // (memory is now S's, of its hashes: the engine takes them for what TeX does not write next --
  // its next hashing then reads less; after any hashing call, as the one above)
  if (M._gtx_known_restored && M._gtx_chunk_diff) M._gtx_known_restored(n);
  prevChunks = S.chunks; prevHash = S.hashes;
  RT.mem = performance.now() - t0;
  M.FS.streams.length = 0;
  S.streams.forEach((s, i) => { M.FS.streams[i] = cloneStream(s); });
  for (const f of generatedNames()) if (!(f in S.outs)) { try { M.FS.unlink(docDir + '/' + f); } catch (e) { /* */ } }
  for (const [f, c] of Object.entries(S.outs)) M.FS.writeFile(docDir + '/' + f, c);
  // the generated inputs this state has not read yet: as they are now (a refresh run reads the
  // .aux the last run wrote)
  for (const [p, data] of Object.entries(files)) if (GEN_IN.test(p) && !S.reads.some((r) => r[0] === p)) M.FS.writeFile(p, data);
  RT.ms = performance.now() - t0;
}
// (the last restore, for the trace: hashes known, chunks written, bytes the heap had grown, ms)
const RT = {};
function uniqueBytes() {
  const seen = new Set(); let n = 0;
  for (const s of snaps) for (const c of s.chunks) if (!seen.has(c)) { seen.add(c); n += c.length; }
  return n;
}

const PREFIX_CACHE = new WeakMap();
function prefix(a, b) {
  if (a === b) return a.length;
  let m = PREFIX_CACHE.get(a);
  if (m) {
    const cached = m.get(b);
    if (cached !== undefined) return cached;
  }
  const n = Math.min(a.length, b.length);
  let i = 0;
  if ((a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0 && n >= 16) {
    const n4 = n >> 2;
    const ua = new Uint32Array(a.buffer, a.byteOffset, n4);
    const ub = new Uint32Array(b.buffer, b.byteOffset, n4);
    let k = 0;
    while (k < n4 && ua[k] === ub[k]) k++;
    i = k << 2;
  }
  while (i < n && a[i] === b[i]) i++;
  if (!m) { m = new WeakMap(); PREFIX_CACHE.set(a, m); }
  m.set(b, i);
  return i;
}
// a snapshot can be resumed for the current files: each document input unchanged up to where it was read
// where the main file's \begin{document} is (byte offset; -1: none): a state from before it has
// typeset nothing yet
const BODY_AT = new WeakMap();
function bodyStart() {
  const t = files[mainPath];
  if (!t) return -1;
  if (!BODY_AT.has(t)) BODY_AT.set(t, td.decode(t).indexOf('\\begin{document}'));
  return BODY_AT.get(t);
}
// a generated input new since the checkpoints were made (a first run's .aux, a first .bbl): TeX
// looked for it and went on without it, which their reads do not show (valid() checks only the
// versions they read). Only the preamble's checkpoints stay: from before \begin{document}, where
// LaTeX reads the .aux (a main file without one, its body in another file: those with no page yet).
// (Only the job's own files: an \include'd chapter's .aux, which the server may not have sent, is
// read where the chapter is; its first appearance is left to the refresh as before.)
const isJobFile = (p) => p.slice(p.lastIndexOf('/') + 1).startsWith(job + '.');
function dropForNew() {
  const t = files[mainPath], b = t ? beginDoc(t) : -1;
  snaps = snaps.filter((S) => S.pages === 0 && (b < 0 || readPos(S, mainPath) <= b));
}
// BibTeX done while a run went on (an edit's, typed meanwhile): that run may have passed the
// bibliography without the .bbl; the next run to end refreshes
let bibLate = false;
function valid(S) {
  // (a state from another day -- see texEpoch -- only from the preamble: after \begin{document} the
  // title, with its date, may be typeset already, even before a page is shipped. The server's
  // preamble states, rearm, are from there.)
  if (S.day !== dayNow() && !S.rearm && (S.pages > 0 || !(readPos(S, mainPath) <= bodyStart()))) return false;
  for (const [p, pos] of S.reads) {
    const old = S.ver[p];
    if (!old) continue;                 // a tree file (never changes) or generated
    const cur = files[p];
    if (!cur || (cur !== old && prefix(old, cur) < pos)) return false;
  }
  return true;
}

// ---- runs ----
let runSeq = 0;
const shown = [];   // the hash of each page as last sent
// (?wtrace=1: what runs do, into the page's GTX trace)
let WTRACE = false, VERIFY = false;
const wt = (ev, o) => { if (WTRACE) post(Object.assign({type: 'trace', ev, t: performance.timeOrigin + performance.now()}, o)); };   // (absolute: the page's clock has another origin)
const PROF = {};   // the last edit's: choosing its checkpoint, restoring it (ms)
// where a run's time goes (TeX, snapshots, waiting for the event loop between checkpoints)
const STATS = {tex: 0, snap: 0, gap: 0, t: 0};
// the longest stretch the worker was busy (not taking messages) since the last edit: what, ms
const LAST = {what: '', ms: 0};
const busy = (what, ms) => { if (ms > LAST.ms) { LAST.what = what; LAST.ms = ms; } };
// (a turn of the event loop without setTimeout's 4 ms clamp: a run pauses every 5 ms -- 25 before the engine of 2026-12-02 evening)
const deferQ = [], deferCh = new MessageChannel();
deferCh.port1.onmessage = () => { const f = deferQ.shift(); if (f) f(); };
let DEFER = (f) => { deferQ.push(f); deferCh.port2.postMessage(0); };
function hashesNow(n) { return Array.from({length: n}, (_, i) => M.UTF8ToString(M._gtx_dl_hash(i + 1))); }
// the pages' source bases (gtxdl.c gtx_dl_srcbase: "<fid>:<offset> ..." per page; texlayout.js srcAt)
function srcbNow(n) { return M._gtx_dl_srcbase ? Array.from({length: n}, (_, i) => M.UTF8ToString(M._gtx_dl_srcbase(i + 1))) : undefined; }

let snapSeq = 0;
let pristine = null, ranOnce = false;   // memory before TeX ran (not a checkpoint: never resumed, restored for a run from scratch)
// The document's files TeX reads, as last written into its file system (an edit's text is written
// when the next run starts: a run going on never sees its files change under it)
const written = new Map();
function syncFiles() {
  for (const [p, d] of Object.entries(files)) {
    if (GEN_IN.test(p) || written.get(p) === d) continue;
    M.FS.mkdirTree(p.slice(0, p.lastIndexOf('/')) || '/');
    M.FS.writeFile(p, d);
    written.set(p, d);
  }
}

// Calls into TeX return when it pauses (a callback threw 'unwind': at a checkpoint, or now and then
// to let messages in) or ends.
function enter(R, fn) {
  STATS.t = performance.now();
  try { fn(); } catch (e) { if (e !== 'unwind' && !(e && e.name === 'ExitStatus')) throw e; }
  busy(R.paused === 'ck' ? 'tex+checkpoint' : 'tex', performance.now() - STATS.t);
  if (R === run && R.paused) {
    STATS.tex += performance.now() - STATS.t;
    const tp = performance.now();
    // right after an edit's changed page has shipped, pause briefly before typesetting trailing
    // pages: if the next keystroke arrives during a burst, it abandons immediately with memHashes warm
    // (else it waits for TeX's next pause, up to 5 ms, and restores from a state not hashed yet).
    // As long as the typing goes on: a bit longer than the time between its keys (holdMs)
    if (R.paused === 'ck' && R.id > 0 && R.changed && !R.held && !R.prepareOnly && !R.spec &&
        !R.isVerify && !R.verifyNext && !R.refresh && !pendingEdit && !fastDefer) {
      R.held = true;
      R.holdT = setTimeout(() => { R.holdT = null; goOn(R); }, holdMs());
    } else {
      DEFER(() => { STATS.gap += performance.now() - tp; goOn(R); });
    }
  }
}
// The hold after an edit's page (see enter): 160 ms, or while keys come at a steady pace, until a
// little after the next key is due (the larger of the last two gaps between keys, x1.25), at most
// HOLD_MAX ms after the key. (Pages after the edited one come that much later while typing goes on.)
const HOLD_MIN = 160, HOLD_MAX = 500, TYPING_GAP = 1000;
const keyTimes = [];   // (when the last three edits came in)
function noteKey() {
  keyTimes.push(performance.now());
  if (keyTimes.length > 3) keyTimes.shift();
}
function holdMs() {
  const n = keyTimes.length;
  if (n < 2) return HOLD_MIN;
  let gap = 0;
  for (let i = 1; i < n; i++) gap = Math.max(gap, keyTimes[i] - keyTimes[i - 1]);
  if (gap > TYPING_GAP) gap = keyTimes[n - 1] - keyTimes[n - 2];   // (a pause, then typing again)
  if (gap > TYPING_GAP) return HOLD_MIN;
  // (counted from the key that started this run)
  const due = keyTimes[n - 1] + Math.min(HOLD_MAX, 1.25 * gap);
  return Math.max(HOLD_MIN, Math.min(HOLD_MAX, due - performance.now()));
}
// a paused run: a newer edit abandons it (unless it is worth going on), else TeX goes on as it was
function goOn(R) {
  if (R !== run) return;
  if (pendingEdit && !worthGoingOn(R)) { wt('abandon', {run: R.id, at: R.paused, pages: R.pages}); R.resolve(); startPending(); return; }
  if (pendingEdit) wt('goon', {run: R.id, at: R.paused});
  R.paused = null;
  memHashes = null;   // (TeX runs on)
  M.stackRestore(M._gtx_sp_main() >>> 0);
  enter(R, () => M._gtx_resume(0));
}

function startRun(id, from, refresh = 0, hint = null, prepareOnly = false, over = null, verifyNext = null, para = null) {
  return new Promise((resolve) => {
    syncFiles();
    // (a speculative run's virtual text, for this run only: the next run writes the real one again)
    for (const [p, d] of Object.entries(over || {})) { M.FS.writeFile(p, d); written.set(p, d); }
    const R = run = {seq0: snapSeq, id, refresh, prepareOnly, verifyNext, spec: !!over, hint: hint && {file: norm(docDir + '/' + hint.rel), off: hint.off},
                     t0: performance.now(), resolve, pages: from ? from.pages : 0, first: null, files: Object.assign({}, files, over || {}),
                     from};
    M.gtxPage = (n) => {
      if (R !== run) return;
      R.pages = n;
      const hs = hashesNow(n), h = hs[n - 1];
      const dl = {};
      if (!sent.has(h)) {
        const path = '/gtx/dl/' + h + '.gdl';
        try { dl[h] = M.FS.readFile(path, {encoding: 'utf8'}); M.FS.unlink(path); sent.add(h); keepPage(h, dl[h]); noteFonts(dl[h]); } catch (e) { /* */ }
      }
      const firstPage = R.first === null;
      if (firstPage) R.first = performance.now() - R.t0;
      wt('page', {run: id, n, ms: Math.round(performance.now() - R.t0)});
      if (h !== shown[n - 1]) R.changed = true;
      if (R.paraSent && R.paraPage === undefined) R.paraPage = n;   // (the first page after its lines: see worthGoingOn)
      shown[n - 1] = h;
      post({type: 'page', run: id, n, hashes: hs, srcb: R.spec ? undefined : srcbNow(n), dl, ms: Math.round(performance.now() - R.t0),
            prof: firstPage ? R.prof : undefined});
    };
    // the edited paragraph's lines, before its page is done (the page shows them at once)
    M.gtxPara = (text) => {
      if (R !== run) return;
      R.paraSent = true;
      wt('para', {run: id, ms: Math.round(performance.now() - R.t0)});
      post({type: 'para', run: id, text, ms: Math.round(performance.now() - R.t0)});
    };
    // a checkpoint at TeX's main loop: the snapshot, then a pause (messages in: a newer edit
    // abandons the run here)
    M.gtxCheckpoint = (pages) => {
      if (R !== run) throw 'unwind';
      const t1 = performance.now();
      const S = snapshot(pages, R.files);
      S.seq = ++snapSeq; S.spec = R.spec;
      snaps.push(S);
      STATS.snap += performance.now() - t1;
      STATS.tex -= performance.now() - t1;
      // a prepare run stops at its paragraph's checkpoint
      if (R.prepareOnly && hint && readPos(S, norm(docDir + '/' + hint.rel)) >= hint.off) {
        wt('prepared', {off: hint.off, ms: Math.round(performance.now() - R.t0)});
        run = null; resolve();
        if (pendingEdit) setTimeout(() => { if (!run && pendingEdit) startPending(); }, 0);
        throw 'unwind';
      }
      R.paused = 'ck';
      throw 'unwind';
    };
    // now and then at the main loop (not in a first run from scratch: no edit waits for it)
    M.gtxYield = id === 0 && !from ? null : () => { if (R !== run) throw 'unwind'; R.paused = 'yield'; throw 'unwind'; };
    M.gtxDone = (code) => {
      if (R !== run) return;
      const hs = hashesNow(R.pages);
      run = null;
      memHashes = null;
      // (while idle: the hashes of memory now, so the next edit's restore need not hash it)
      setTimeout(() => {
        if (run || memHashes) return;
        const size = used(), hp = M._gtx_chunk_hashes(CH, size) >>> 0;
        memHashes = new BigUint64Array(M.HEAPU8.buffer, hp, Math.ceil(size / CH)).slice();
      }, 0);
      // cross-references: the run wrote a different .aux (.toc, .out, ...) than it read: the next
      // state of those inputs. The checkpoints that read the old one are no longer valid; a refresh
      // run (at most two per edit, as LaTeX's reruns) typesets with the new one
      let refresh = null;
      if (bibLate && !pendingEdit && !R.spec) {
        bibLate = false;
        dropForNew();
        refresh = {run: id, refresh: R.refresh + 1};
      }
      if (!code && !pendingEdit && !R.spec) {   // publish only complete runs of real text
        const aux = currentAux();
        if (aux !== publishedAux) {
          publishedAux = aux;
          post({type:'labels',run:id,text:aux});
        }
        const changed = [];
        for (const f of generatedNames()) {
          if (!GEN_IN.test(f) || f.endsWith('.bbl')) continue;   // (BibTeX's, not TeX's)
          const p = docDir + '/' + f;
          let c; try { c = M.FS.readFile(p); } catch (e) { continue; }
          if (!files[p] || !bytesEq(files[p], c)) changed.push([p, c.slice()]);
        }
        if (changed.length && R.refresh < 2) {
          const refreshLabels = changed.some(([p]) => p.endsWith('.aux') || (!files[p] && isJobFile(p)));
          for (const [p, c] of changed) files[p] = c;
          if (refreshLabels) dropForNew();
          refresh = {run: id, refresh: R.refresh + 1};
        }
      }
      schedulePersist(id === 0 ? 1000 : 4000);   // (when idle: storing blocks the worker a moment)
      // a speculative run done: the real one next (unless a newer edit came); a real run that
      // confirms a speculation's pages, or not (then no more speculation here)
      if (R.verifyNext && !pendingEdit) { pendingEdit = Object.assign({}, R.verifyNext, {specHashes: hs}); refresh = null; }
      if (R.id === lastSpecRun && specHashesOf && !R.spec) {
        if (JSON.stringify(specHashesOf) !== JSON.stringify(hs)) { noSpec = true; wt('spec-wrong', {run: id}); }
        specHashesOf = null;
      }
      // (the format into Cache Storage soon after: a little later than the first page's fonts)
      const srcb = R.spec ? undefined : srcbNow(R.pages);   // (a speculative run's positions: in its virtual text, which the page side does not have)
      let diagnostic;
      if (code) {
        try {
          const log = M.FS.readFile(docDir + '/' + job + '.log', {encoding:'utf8'});
          diagnostic = /^! (.+)$/m.exec(log)?.[1];
        } catch { /* a failed startup may have no log */ }
      }
      post({type: id === 0 ? 'cold' : 'done', run: id, hashes: hs, srcb,
        ms: Math.round(performance.now() - R.t0), status: code, diagnostic});
      if (id === 0 && fmtE) setTimeout(fmtKeep, 2000);
      resolve();
      // (what follows, after TeX's exit has unwound)
      settling++;
      setTimeout(() => {
        if (run) { settling--; return; }
        // the bibliography: BibTeX when the citations, styles or .bib files changed (then a refresh)
        const bib = !pendingEdit && bibNeeded(id === 0);
        if (bib) {
          bibtex().then((changed) => {
            settling--;
            // a new .bbl, or else the .aux's own change (also when BibTeX could not run)
            if (changed && (run || pendingEdit)) bibLate = true;
            if (!run && !pendingEdit) {
              if (changed && R.refresh < 3) pendingEdit = {run: id, refresh: R.refresh + 1};
              else if (refresh) pendingEdit = refresh;
            }
            if (pendingEdit && !run) startPending();
          });
          return;
        }
        settling--;
        if (refresh && !pendingEdit) pendingEdit = refresh;
        if (pendingEdit) startPending();
      }, 0);
    };
    if (!from) {
      // from scratch: in the module as it was before TeX ran (the first run: it is so already)
      const go = () => {
        if (R !== run) return;
        if (ranOnce) {
          restore(pristine);
          M.stackRestore(pristine.sp);
          wt('start', {run: id, from: 'scratch', refresh});
        }
        ranOnce = true;
        setDate();
        enter(R, () => M.callMain(['-fmt=pdflatex', '-progname=pdflatex', '-interaction=batchmode', `-jobname=${job}`, man.main]));
      };
      if (fmtIn) go();
      else {
        // (the format first: see fmtReady)
        const ts = performance.now();
        status('loading the format…');
        fmtReady().then(() => { wt('fmt', {run: id, ms: Math.round(performance.now() - ts)}); go(); }, (e) => {
          if (R !== run) return;
          run = null; resolve();
          post({type: 'error', error: 'the format could not be loaded (offline?): ' + String(e && e.message || e)});
        });
      }
    } else {
      ranOnce = true;
      const t0 = performance.now();
      restore(from);
      // (a state made elsewhere -- the server's preamble state -- has its maker's hints: this
      // document's again, as a cold run here would have them)
      if (from.rearm && M._gtx_set_hints) { M.stringToUTF8(allHints, M._gtx_hints_buf(), 1 << 16); M._gtx_set_hints(); }
      if (hint) { M.stringToUTF8(hint.rel, M._gtx_hint_buf(), 1024); M._gtx_set_hint(hint.off); }
      // (the edited paragraph's lines, as soon as TeX broke them: gtxwasm.c gtx_para_done)
      // (always set: a checkpoint keeps an earlier run's)
      if (M._gtx_set_para) { if (para) M.stringToUTF8(para.rel, M._gtx_hint_buf(), 1024); M._gtx_set_para(para ? para.at : -1); }
      // (also paragraphs in boxes -- captions, minipages --: texParaPage takes them where they fit)
      if (M._gtx_para_nested) M._gtx_para_nested(para ? 1 : 0);
      wt('start', {prof: JSON.stringify(PROF), run: id, from: from.pages, fromPos: mainPath ? readPos(from, mainPath) : 0, hint: hint && hint.off, prep: prepareOnly, refresh, restore: Math.round(performance.now() - t0),
          rt: Object.entries(RT).map(([k, v]) => k + ' ' + (typeof v === 'number' ? Math.round(v * 10) / 10 : v)).join(', ')});
      R.prof = Object.assign({restore: Math.round(performance.now() - t0)}, PROF);
      memHashes = null;
      M.stackRestore(M._gtx_sp_main() >>> 0);
      setDate();   // (after restore: the state's own is in its memory)
      enter(R, () => M._gtx_resume(1));
    }
  });
}

// A file kpathsea did not find among ours (a new package, font or figure): from the server, if it
// is there (TeX waits; gtx_js_find). What it does not have is remembered (LaTeX probes for
// optional files on every run).
const missing = new Set(), newFonts = new Set(), found = new Map();
function find(type, name) {
  const key = type + '|' + name;
  if (found.has(key)) return found.get(key);   // (fetched before: ls-R does not list it)
  if (missing.has(key) || /^gtx-ckpt/.test(name)) return null;
  // pdfTeX looks for a virtual font for every font (and expansion step): those the document uses
  // came with the manifest; only a font new here (its metrics fetched now) may have one. (A project
  // kept in the browser has no such manifest: the base set's fonts came without their virtual fonts,
  // so for those it is asked once, not for each expansion step. Without it pdfTeX takes Times as a
  // font of its own, with no outline: "auto expansion is only possible with scalable fonts".)
  if (type === 'vf' && !newFonts.has(name.replace(/([+-]\d+)?(\.vf)?$/, '')) && (!LOCAL || /[+-]\d+(\.vf)?$/.test(name))) return null;
  // (synchronous: TeX waits in its call; workers may)
  const get = (url, bin) => {
    const x = new XMLHttpRequest();
    x.open('GET', url, false);
    if (bin) x.responseType = 'arraybuffer';
    x.send();
    return x.status === 200 ? (bin ? new Uint8Array(x.response) : x.responseText) : null;
  };
  try {
    const t = get('/api/tex/find?' + q({type, name}));
    if (t === null) return null;   // (unreachable: not remembered, it may be found later)
    const j = JSON.parse(t);
    // (only a real "not there": anything else is not remembered, it may be found later)
    if (j.found === false && !j.retry) { missing.add(key); if (LOCAL) post({type: 'missed', key, ver: treeVer()}); return null; }
    if (!j.found) return null;
    let path, data;
    if (j.kind === 'tree') {
      path = j.p;
      const url = '/api/tex/file?' + new URLSearchParams({p: j.p, h: j.h});
      data = get(url, true);
      if (!data) return null;
      caches.open(TREE_CACHE).then((c) => c.put(url, new Response(data))).catch(() => {});
    } else {
      data = get('/api/doc/raw?' + q(Object.assign({p: j.p, h: j.h}, /\.pdf$/i.test(j.p) ? {stub: '1'} : {})), true);
      if (!data) return null;
      data = cfMaskBytes(j.p, data);
      path = norm(docDir + '/' + j.p);
      files[path] = data; written.set(path, data);
      if (run) run.files[path] = data;
    }
    M.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')) || '/');
    M.FS.writeFile(path, data);
    found.set(key, path);
    if (type === 'tfm') newFonts.add(name.replace(/([+-]\d+)?(\.tfm)?$/, ''));
    post({type: 'fetched', name, path, bytes: data.length, tree: j.kind === 'tree' ? [j.p, j.h, j.n] : null});
    return path;
  } catch (e) { return null; }
}

// a page is kept where the service worker (sw.js) finds it: after a reload without the server,
// the pages typeset here can be drawn
let appCache = null;
function keepPage(h, text) {
  if (typeof caches === 'undefined' || !repoName) return;
  (appCache || (appCache = caches.open('gtx-app-v1'))).then((c) =>
    c.put('/api/doc/dl?' + new URLSearchParams({repo: repoName, h}), new Response(text, {headers: {'Content-Type': 'text/plain'}})))
    .catch(() => {});
}

// the fonts the pages use: their outlines, metrics and virtual fonts are fetched once while the
// server is there (the service worker keeps them), so pages can be drawn without it
const fontsSeen = new Set(), fontQueue = [];
function noteFonts(text) {
  let i = 0, n = text.length;
  while (i < n) {
    const c0 = text.charCodeAt(i);
    const e = text.indexOf('\n', i), end = e < 0 ? n : e;
    if (c0 === 70 && text.charCodeAt(i + 1) === 32) {   // 'F '
      const a = text.slice(i, end).split(' ');
      const tfm = a[3], ex = tfm.match(/[+-]\d+$/), base = ex ? tfm.slice(0, -ex[0].length) : tfm;
      const urls = ['/api/doc/tfm?' + new URLSearchParams({name: base, v: 3})];   // (as preview.js getTfm)
      if (a[5] !== '-') urls.push('/api/doc/font?' + new URLSearchParams({pfb: a[5], enc: a[6]}));
      else urls.push('/api/doc/vf?' + new URLSearchParams({name: base}));
      for (const u of urls) if (!fontsSeen.has(u)) { fontsSeen.add(u); fontQueue.push(u); }
    } else if (c0 !== 80) {   // 'P ' precedes 'F ' lines; all F lines come first in a .gdl
      break;
    }
    i = end + 1;
  }
  if (!run) prefetchFonts();
}
let prefetching = false, enginesKept = false;
async function prefetchFonts() {
  if (prefetching) return;
  prefetching = true;
  // BibTeX's module too (loaded only when citations change: it must be at hand offline)
  if (!enginesKept) {
    for (const f of ['bibtex.mjs', 'bibtex.wasm', 'pdftex-gtx.mjs', 'pdftex-gtx.wasm']) if (man.engine && man.engine[f]) fontQueue.unshift(wasmUrl(f));
    enginesKept = true;
  }
  while (fontQueue.length) {
    const u = fontQueue.shift();
    try {
      const c = await (appCache || (appCache = caches.open('gtx-app-v1')));
      if (await c.match(u)) continue;
      const r = await fetch(u);
      if (r.ok) await c.put(u, r);
    } catch (e) {
      // (the copy on R2 unreachable: the engine from this server instead, at the next prefetch)
      if (u[0] !== '/') { cdnOff = true; enginesKept = false; for (let i = fontQueue.length - 1; i >= 0; i--) if (fontQueue[i][0] !== '/') fontQueue.splice(i, 1); break; }
      fontQueue.unshift(u); break;   // (offline: later)
    }
  }
  prefetching = false;
}

// where the paragraph around byte offset x of `buf` starts (after the blank line before it)
function paraStart(buf, x) {
  for (let i = Math.min(x, buf.length) - 1; i > 0; i--) {
    if (buf[i] !== 10) continue;
    let j = i - 1;
    while (j >= 0 && (buf[j] === 32 || buf[j] === 9 || buf[j] === 13)) j--;
    if (j >= 0 && buf[j] === 10) return i + 1;
  }
  return 0;
}

// a checkpoint for an edit in the paragraph starting at x: before the blank lines in front of it
// (TeX reads the paragraph's first line while it ends the one before, when a macro looks ahead:
// a checkpoint taken there would be past an edit in that first line)
function paraHint(buf, x) {
  let k = x;
  for (;;) {
    if (k <= 0) return 0;
    let a = k - 1; while (a > 0 && buf[a - 1] !== 10) a--;   // the line before: [a, k)
    let blank = true;
    for (let q = a; q < k; q++) if (buf[q] !== 32 && buf[q] !== 9 && buf[q] !== 13 && buf[q] !== 10) { blank = false; break; }
    if (!blank) return k;
    k = a;
  }
}

function edit(m) {
  // lag: how long the edit waited for the worker (busy with TeX, a snapshot, storing checkpoints...)
  wt('edit', {run: m.run, busy: !!run, lag: m.sent ? Math.round(performance.timeOrigin + performance.now() - m.sent) : null, last: LAST.what, lastMs: Math.round(LAST.ms)});
  LAST.what = ''; LAST.ms = 0;
  const p = norm(docDir + '/' + m.path);
  const old = files[p];
  let cur, at;
  // (a delta that does not fit the text here: the page sends the whole text again, for its newest edit)
  if (m.delta && !(old && old.length === m.delta.oldLen)) { post({type: 'resend', path: m.path, run: m.run}); return; }
  noteKey();
  if (m.delta) {
    // (byte offsets; the inserted text as UTF-8 bytes, or an ASCII string from an older page)
    const {from, to, insert, bytes} = m.delta, insLen = bytes ? bytes.length : insert.length;
    cur = new Uint8Array(old.length - (to - from) + insLen);
    if (from > 0) cur.set(old.subarray(0, from), 0);
    if (bytes) cur.set(bytes, from);
    else for (let i = 0; i < insLen; i++) cur[from + i] = insert.charCodeAt(i);
    if (to < old.length) cur.set(old.subarray(to), from + insLen);
    if (m.full !== undefined && !bytesEq(cur, te.encode(m.full))) { post({type: 'error', error: 'delta edit differs from the text (vdelta)'}); wt('vdelta-bad', {run: m.run}); cur = te.encode(m.full); }
    at = from;
    const lim = Math.min(old.length, cur.length);
    while (at < lim && old[at] === cur[at]) at++;
    let pm = PREFIX_CACHE.get(old);
    if (!pm) { pm = new WeakMap(); PREFIX_CACHE.set(old, pm); }
    pm.set(cur, at);
    // (\begin{document} of the new text: the old one's when the text is unchanged up to the end of
    // its line -- the first match of beginDoc's single-line pattern then is the same --: decoding
    // and searching a 100 KB text took ~0.4 ms of every keystroke)
    const b = BD.get(old);
    if (b !== undefined && b >= 0) { const e = old.indexOf(10, b); if (e >= 0 && at > e) BD.set(cur, b); }
  } else {
    cur = te.encode(m.text);
    at = old ? prefix(old, cur) : -1;
  }
  m.file = p; m.rel = m.path.replace(/^\.\//, '');
  m.at = at;   // (where the text changed: its paragraph's lines are sent at once)
  m.para = old ? paraHint(cur, paraStart(cur, m.at)) : 0;
  files[p] = cur;   // (into TeX's file system when the next run starts)
  pendingEdit = m;
  if (!run) startPending();   // (else at the run's next checkpoint)
  else if (run.holdT) { clearTimeout(run.holdT); run.holdT = null; goOn(run); }
}

// A newer edit is waiting: is this run still typesetting text before its paragraph checkpoint that
// the newer text has unchanged too? Then that work is the newer edit's as well: go on to the
// checkpoint (else, on a slow page, every keystroke would start again from the page before).
function worthGoingOn(R) {
  // the edited paragraph's lines are out and the page after them came out unchanged, and none
  // before: an edit that changes no page (a key in a % comment). The rules below would let it run
  // to the document's end (~0.4 s) before the newer edit's lines (jit/THREADS.md §6.2)
  if (R.paraPage !== undefined && !R.changed) return false;
  if (R.isVerify) return false;   // (a speculation's confirmation: in the background, never in the way)
  // a run that has not shown a changed page yet, and is not long under way: let it show it (else,
  // on pages slower than the keystrokes, nothing would be shown until typing stops)
  if (!R.changed && !R.prepareOnly && R.id > 0 && !(pendingEdit && pendingEdit.refresh) && performance.now() - R.t0 < 450) return true;
  // the same, longer (a float's page ships pages after where the float is defined: a caption
  // edit's run takes ~0.7 s to it), when the newer edit could start no later than this run did:
  // starting it again would only throw away the way already gone
  if (!R.changed && !R.prepareOnly && !R.spec && R.id > 0 && pendingEdit && !pendingEdit.refresh && performance.now() - R.t0 < 2500) {
    const p = pendingEdit.file || mainPath, key = (S) => S.pages * 1e10 + readPos(S, p);
    let bk = -1;
    for (const S of snaps) if (valid(S)) bk = Math.max(bk, key(S));
    // (and this run's start still holds for the newer text: else its way is no use to it)
    if (R.from && valid(R.from) && bk <= key(R.from)) return true;
  }
  const h = R.hint;
  if (!h || !pendingEdit || pendingEdit.refresh) return false;
  if (snaps.some((S) => S.seq > R.seq0 && readPos(S, h.file) >= h.off)) return false;   // (it has its checkpoint)
  const old = R.files[h.file], cur = files[h.file];
  if (!old || !cur || prefix(old, cur) < h.off) return false;   // (the newer text differs before it)
  let pos = 0;
  for (const [q, x] of readsNow()) if (q === h.file && x > pos) pos = x;
  return pos <= h.off;
}

// ---- title edits: speculation ----
// An edit within \title{...} (or \date) in the preamble makes TeX typeset the whole rest of the
// preamble again (packages: ~2 s here). In practice \title only stores its argument for \maketitle:
// so first, from the checkpoint before \begin{document} of the text before the edit, TeX typesets
// a virtual text with the new \title line put just there (fast); then the real run, from before the
// title, confirms or corrects those pages (if it corrects them, no more speculation here).
let specKeep = [], noSpec = false, lastSpecRun = -1, specHashesOf = null;
function lineAround(buf, a) {   // [start, end) of the line holding byte a (end: after its newline)
  let s0 = a; while (s0 > 0 && buf[s0 - 1] !== 10) s0--;
  let e0 = a; while (e0 < buf.length && buf[e0] !== 10) e0++;
  return [s0, Math.min(buf.length, e0 + 1)];
}
// [start, end) of the \title{...} / \date{...} holding byte a, on lines of its own (it may span
// several: a title broken with \\); null if a is not in one, or its braces do not balance. Bytes:
// the TeX specials are ASCII (never inside a UTF-8 sequence).
const DEF_RE = /^[ \t]*\\(title|date)[ \t]*(\[[^\]\n]*\])?[ \t]*\{/;
function defBlock(buf, a) {
  let [ls] = lineAround(buf, a);
  for (let n = 0; n < 40; n++) {
    const m = td.decode(buf.subarray(ls, Math.min(buf.length, ls + 200))).match(DEF_RE);
    if (m) {
      let i = ls + m[0].length - 1, d = 0, end = -1;   // (td is latin1: a char per byte)
      for (; i < buf.length && i < ls + 20000; i++) {
        const c = buf[i];
        if (c === 92) { i++; continue; }                                         // \x
        if (c === 37) { while (i < buf.length && buf[i] !== 10) i++; continue; }   // % comment
        if (c === 123) d++;
        else if (c === 125 && --d === 0) { end = i; break; }
      }
      if (end < 0) return null;
      const le = lineAround(buf, end)[1];
      // (after it on its last line: nothing, or a comment)
      if (!/^[ \t]*(%[^\n]*)?\r?\n?$/.test(td.decode(buf.subarray(end + 1, le)))) return null;
      return a >= ls && a < le ? [ls, le] : null;
    }
    if (ls === 0) return null;
    ls = lineAround(buf, ls - 1)[0];
  }
  return null;
}
const BD = new WeakMap();   // a text's \begin{document} (byte offset; -1: none)
function beginDoc(buf) {
  let b = BD.get(buf);
  if (b === undefined) { b = td.decode(buf).search(/^[^%\n]*\\begin\{document\}/m); BD.set(buf, b); }
  return b;
}
function specFrom(m) {
  if (noSpec || m.verify || m.refresh || m.file !== mainPath) return null;
  const cur = files[mainPath];
  // (only an edit in the preamble: this costs tens of ms on a long text)
  const bd0 = beginDoc(cur);
  if (m.at !== undefined && (m.at < 0 || bd0 < 0 || m.at > bd0)) return null;
  const cands = snaps.filter((S) => S.pages === 0 && !S.spec && S.ver[mainPath]);
  for (const S of specKeep) if (!cands.includes(S)) cands.push(S);
  cands.sort((a, b) => readPos(b, mainPath) - readPos(a, mainPath));
  for (const S of cands) {
    const base = S.ver[mainPath], pos = readPos(S, mainPath);
    const a = prefix(base, cur);
    if (a >= base.length) continue;
    const db = defBlock(base, a), dc = defBlock(cur, a);
    if (!db || !dc) continue;
    const [ls, le] = db, [ls2, le2] = dc;
    if (ls !== ls2 || base.length - le !== cur.length - le2) continue;
    let ok = true;
    for (let i = 1; i <= base.length - le; i++) if (base[base.length - i] !== cur[cur.length - i]) { ok = false; break; }
    if (!ok) continue;
    const bd = beginDoc(base);
    if (pos < le || bd < 0 || pos > bd) continue;
    // its other inputs as they are now
    if (!S.reads.every(([p, q]) => p === mainPath || !S.ver[p] || (files[p] && (files[p] === S.ver[p] || prefix(S.ver[p], files[p]) >= q)))) continue;
    const line = cur.slice(ls2, le2), v = new Uint8Array(base.length + line.length);
    v.set(base.subarray(0, pos)); v.set(line, pos); v.set(base.subarray(pos), pos + line.length);
    return {S, vtext: v};
  }
  return null;
}

function startPending() {
  const m = pendingEdit; pendingEdit = null;
  if (!m) return;
  wt('pending', {run: m.run});
  // a title edit: speculation first (see specFrom); the real run after it
  const tq = performance.now();
  const spec = specFrom(m);
  PROF.spec = Math.round(performance.now() - tq);
  // (checkpoints of the preamble of real runs are kept for the next title keystroke, valid or not)
  for (const S of snaps) if (S.pages === 0 && !S.spec && !specKeep.includes(S)) specKeep.push(S);
  specKeep.sort((a, b) => (b.seq || 0) - (a.seq || 0));
  specKeep.length = Math.min(specKeep.length, 6);
  if (m.specHashes) { lastSpecRun = m.run; specHashesOf = m.specHashes; }
  if (spec) {
    wt('spec', {run: m.run});
    startRun(m.run, spec.S, 0, null, false, {[mainPath]: spec.vtext}, Object.assign({}, m, {verify: true}));
    return;
  }
  // drop the checkpoints no longer valid for the text; resume from the latest valid one
  const t0 = performance.now();
  snaps = snaps.filter(valid);
  PROF.select = Math.round(performance.now() - t0);
  const from = latest(m.file);
  // now and then: forget the stored chunks no snapshot uses any more -- when idle, not on an edit's
  // way (it took 14-24 ms: jit/THREADS.md §6.2)
  if (++prunes % 16 === 0 && !pruneT) pruneT = setTimeout(function pruneIdle() {
    if (run || pendingEdit) { pruneT = setTimeout(pruneIdle, 250); return; }
    pruneT = null;
    const live = new Set();
    for (const S of snaps) for (const c of S.chunks) live.add(c);
    for (const [h, c] of BYHASH) if (!live.has(c)) BYHASH.delete(h);
  }, 250);
  // (an edit before the first checkpoint: the preamble's first lines, or a checkpoint's inputs all
  // changed: TeX from scratch)
  if (!from) { wt('scratch', {run: m.run}); startRun(m.run, null, m.refresh || 0); return; }
  if (m.refresh) post({type: 'status', text: 'cross-references…'});
  const verify = !!m.verify;
  // on the way: a checkpoint at the start of the edited paragraph (unless the run starts there)
  const hint = m.file && m.para > readPos(from, m.file) ? {rel: m.rel, off: m.para} : null;
  startRun(m.run, from, m.refresh || 0, hint, false, null, null, m.file && m.at >= 0 && !m.refresh && !verify ? {rel: m.rel, at: m.at} : null);
  if (verify && run) run.isVerify = true;
}

// how far a checkpoint had read file p; the valid one furthest on (pages, then p's position)
function readPos(S, p) { let x = 0; for (const [q, pos] of S.reads) if (q === p && pos > x) x = pos; return x; }
function latest(p) {
  let best = null, bk = -1;
  for (const S of snaps) {
    const k = S.pages * 1e10 + (p ? readPos(S, p) : 0) + S.seq * 1e-6;
    if (k > bk) { bk = k; best = S; }
  }
  return best;
}

// the cursor is in the paragraph at byte `off` of `path`: run on to its start and checkpoint there
// (then a keystroke in it resumes from there, not from the page before); stops at that checkpoint
function prepare(m) {
  if (pendingEdit || !M) return;
  const p = norm(docDir + '/' + m.path), rel = m.path.replace(/^\.\//, '');
  if (!files[p]) return;
  const off = paraHint(files[p], paraStart(files[p], m.offset));
  // the checkpoint an edit at `off` would resume from
  const ok = snaps.filter((S) => valid(S) && readPos(S, p) <= off);
  let from = null, bk = -1;
  for (const S of ok) { const k = S.pages * 1e10 + readPos(S, p) + S.seq * 1e-6; if (k > bk) { bk = k; from = S; } }
  if (!from || off - readPos(from, p) < 200) return;   // (there already, or close)
  if (run) {
    // a run typesetting the pages after an edit (it may take seconds in a long or two-column
    // document): it takes the checkpoint as it passes the paragraph; if it is past it already, it
    // starts again from before the paragraph (its pages up to where it was come out the same)
    const R = run;
    if (!R.paused || R.prepareOnly || R.spec || R.verifyNext || R.id <= 0 || R.first === null) return;
    const live = readsNow().find(([q]) => q === p);
    let pos = live ? live[1] : 0;
    if (!live) for (const S of snaps) if (S.seq > R.seq0) pos = Math.max(pos, readPos(S, p));
    if (pos < off) {
      M.stringToUTF8(rel, M._gtx_hint_buf(), 1024); M._gtx_set_hint(off);
      wt('prepare-on', {run: R.id, at: pos, off});
      if (R.holdT) { clearTimeout(R.holdT); R.holdT = null; goOn(R); }
      return;
    }
    wt('prepare-again', {run: R.id, at: pos, off});
    if (R.holdT) { clearTimeout(R.holdT); R.holdT = null; }
    run = null; R.resolve();
    startRun(R.id, from, R.refresh, {rel, off});
    return;
  }
  startRun(-1, from, 0, {rel, off}, true);
}

// ---- BibTeX (jit/build-wasm.sh bibtex): its own small module, a fresh one per run ----
let lastBib = null;
function fnv(str, h = 2166136261) {
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}
function auxText(name, depth = 0) {
  let t = '';
  try { t = M.FS.readFile(docDir + '/' + name, {encoding: 'utf8'}); } catch (e) { return ''; }
  let out = '';
  for (const line of t.split('\n')) {
    if (/^\\(citation|bibdata|bibstyle)\{/.test(line)) out += line + '\n';
    const m = line.match(/^\\@input\{(.+)\}/);
    if (m && depth < 4) out += auxText(m[1], depth + 1);
  }
  return out;
}
function bibFiles(aux) {
  const data = [...aux.matchAll(/^\\bibdata\{([^}]*)\}/gm)].flatMap((m) => m[1].split(',')).map((s) => s.trim()).filter(Boolean);
  const style = (aux.match(/^\\bibstyle\{([^}]*)\}/m) || [])[1];
  return {bibs: data.map((b) => b.endsWith('.bib') ? b : b + '.bib'), bst: style ? (style.endsWith('.bst') ? style : style + '.bst') : null};
}
function fileText(rel) {
  const p = norm(docDir + '/' + rel);
  if (files[p]) return files[p];
  try { return M.FS.readFile(p); } catch (e) { return null; }
}
// what BibTeX's result depends on; first=true: only note it (the server ran BibTeX for the
// files it gave us). With no .bbl at all (a project kept in the browser, which no server ran
// BibTeX for, or one just made from a template): BibTeX all the same, once for these inputs (not
// again after every run when it makes none, a style missing say).
let bibNone = null;
function bibNeeded(first) {
  const aux = auxText(job + '.aux');
  if (!/\\bibdata\{/.test(aux)) return false;
  const {bibs, bst} = bibFiles(aux);
  let key = fnv(aux);
  for (const b of bibs.concat(bst ? [bst] : [])) { const d = fileText(b); key = fnv(b + ':' + (d ? d.length + ':' + fnv(td.decode(d)) : '-'), key); }
  const changed = lastBib !== null && key !== lastBib;
  lastBib = key;
  const none = !fileText(job + '.bbl') && bibNone !== key;
  if (none) bibNone = key;
  // (carried over, lastBib: the citations' state the .bbl is of; BibTeX again if they changed since)
  return (first && !GEN ? false : changed) || none;
}
let BibMod = null;
async function bibtex() {
  try {
    if (!BibMod) BibMod = (await importEngine('bibtex.mjs')).default;
    const aux = auxText(job + '.aux');
    const {bibs, bst} = bibFiles(aux);
    const cnf = M.FS.readFile(man.texmf.TEXMFCNF + '/texmf.cnf');
    const mkB = () => BibMod({thisProgram: '/bin/bibtex', print: () => {}, printErr: () => {}, locateFile: (f) => wasmUrl(f),
      preRun: [(m) => {
        Object.assign(m.ENV, {BIBINPUTS: '.', BSTINPUTS: '.', TEXMFCNF: '/cnf'});
        m.FS.mkdirTree('/bin'); m.FS.writeFile('/bin/bibtex', '');
        m.FS.mkdirTree('/cnf'); m.FS.writeFile('/cnf/texmf.cnf', cnf);
      }]});
    // (its module from the copy on R2, else from this server)
    const viaC = !!cdnBase();
    let B;
    try { B = await mkB(); } catch (e) { if (!viaC) throw e; cdnOff = true; B = await mkB(); }
    B.FS.mkdirTree('/doc'); B.FS.chdir('/doc');
    for (const f of M.FS.readdir(docDir)) if (f.endsWith('.aux')) B.FS.writeFile('/doc/' + f, M.FS.readFile(docDir + '/' + f));
    for (const name of bibs.concat(bst ? [bst] : [])) {
      let d = fileText(name);
      if (!d) {   // a style or database of the TeX tree: ours, or the server's
        const p = await find(name.endsWith('.bst') ? 'bst' : 'bib', name);
        if (p) { try { d = M.FS.readFile(p); } catch (e) { d = null; } }
      }
      if (d) { B.FS.mkdirTree('/doc/' + name.slice(0, name.lastIndexOf('/') + 1)); B.FS.writeFile('/doc/' + name, d); }
    }
    try { B.callMain([job]); } catch (e) { /* exit */ }
    let bbl;
    try { bbl = B.FS.readFile('/doc/' + job + '.bbl'); } catch (e) { return false; }
    const p = docDir + '/' + job + '.bbl';
    if (files[p] && bytesEq(files[p], bbl)) return false;
    const isNew = !files[p];
    files[p] = bbl.slice();
    if (isNew) dropForNew();
    M.FS.writeFile(p, files[p]);
    post({type: 'status', text: 'bibliography…'});
    return true;
  } catch (e) {
    post({type: 'error', error: 'bibtex: ' + (e && e.message || e)});
    return false;
  }
}

// ---- checkpoints kept between visits (IndexedDB) ----
// Each chunk is stored once, in packs (records of ~4 MB, key "<doc key>#<generation>#<n>": its chunks'
// hashes, lengths and bytes); the document's record holds the checkpoints (their chunk hashes, reads,
// files) and the generation of packs they are in. Storing goes a pack at a time, with the worker free
// in between, and stops when an edit comes (it goes on later): one 80 MB record, as before, held the
// worker ~0.5 s, and a keystroke after a pause waited for it. Packs no longer used are let go by
// writing a new generation (when they are mostly unused) and deleting the old one.
const DB_NAME = 'gtx-tex', STORE = 'snaps', PACKS = 'packs';
const PACK_BYTES = 256 << 10;   // (a pack's put holds the worker ~27 ms per MB: small ones keep it free)
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB_NAME, 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(PACKS)) db.createObjectStore(PACKS);
    };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    r.onblocked = () => rej(new Error('IndexedDB upgrade blocked (another tab)'));
  });
}
const idbDone = (tx) => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error); });
function docKey() {
  let h = 2166136261;
  for (const t of man.tree) h = fnv(t[0] + ':' + t[1], h);
  return [repoName, man.main, (man.engine || {})['pdftex-gtx.wasm'] || '', h.toString(16), CANON].join('|');
}
const verKeys = new WeakMap();
function verKey(d) {
  let k = verKeys.get(d);
  if (!k) { let h = 2166136261; for (let i = 0; i < d.length; i++) { h ^= d[i]; h = Math.imul(h, 16777619) >>> 0; } k = d.length + ':' + h.toString(16); verKeys.set(d, k); }
  return k;
}
// a chunk's key: its hash (a whole chunk) or hash:length
const ckey = (h, len) => (len === CH ? h : h.toString(16) + ':' + len);
const lastLen = (S) => (S.chunks.length ? S.chunks[S.chunks.length - 1].length : CH);
const K = {gen: Date.now(), packN: 0, stored: new Set(), bytes: 0, ref: 0, obj: new WeakSet(), metas: new Set(), vers: new Set()};   // the packs of this generation (a new one unless kept ones are loaded)
const packRange = (gen) => IDBKeyRange.bound(docKey() + '#' + gen + '#', docKey() + '#' + gen + '#\uffff');
// (a turn of the event loop, without setTimeout's clamp: messages, an edit, come in)
const yieldCh = new MessageChannel(), yieldQ = [];
yieldCh.port1.onmessage = () => { const f = yieldQ.shift(); if (f) f(); };
const yieldNow = () => new Promise((r) => { yieldQ.push(r); yieldCh.port2.postMessage(0); });
let persistT = null, persisting = false, persistedSig = '';
function schedulePersist(ms) { clearTimeout(persistT); persistT = setTimeout(persist, ms); }
async function persist() {
  if (typeof indexedDB === 'undefined' || !snaps.length || persisting) return;
  const stop = () => !!(run || pendingEdit);
  if (stop()) { schedulePersist(3000); return; }
  const list = snaps.slice(), sig = list.map((S) => S.seq).join(',');
  if (sig === persistedSig) return;
  persisting = true;
  const t0 = performance.now();
  let db = null, sync = 0, npack = 0, nbytes = 0, gc = false;
  const ph = {open: 0, scan: 0, pack: 0, rec: 0};   // (the longest stretch of each part, ms)
  const tOpen = performance.now();
  try {
    db = await idb();
    ph.open = performance.now() - tOpen;
    // the chunks not stored yet (and all the checkpoints use: when the packs hold far more, a new
    // generation), a slice at a time
    // (all of them, to know how much is used, only when the packs may hold far more than that)
    const full = K.bytes > 2 * K.ref + (64 << 20);
    let ts = performance.now(), ref = 0, it = 0;
    const seen = new Set(), need = [];
    for (const S of list) {
      if (!full && S.keptGen === K.gen) continue;
      for (let i = 0; i < S.chunks.length; i++) {
        const c = S.chunks[i];
        if (seen.has(c)) continue;
        seen.add(c); ref += c.length;
        if (!K.obj.has(c)) need.push([S.hashes[i], c]);
        if (++it % 2048 === 0) { sync = Math.max(sync, performance.now() - ts); ph.scan = Math.max(ph.scan, performance.now() - ts); await yieldNow(); if (stop()) throw 'stop'; ts = performance.now(); }
      }
    }
    sync = Math.max(sync, performance.now() - ts); ph.scan = Math.max(ph.scan, performance.now() - ts);
    if (full) K.ref = ref;
    if (full && K.bytes > 2 * ref + (64 << 20)) {   // mostly unused: all again, into a new generation
      K.gen = Date.now(); K.packN = 0; K.stored = new Set(); K.bytes = 0; K.obj = new WeakSet(); K.metas = new Set(); K.vers = new Set(); gc = true;
      need.length = 0;
      for (const c of seen) need.push([null, c]);
      // (hashes again: the chunk objects' own, from any checkpoint that has them)
      const hashOf = new Map();
      for (const S of list) for (let i = 0; i < S.chunks.length; i++) if (!hashOf.has(S.chunks[i])) hashOf.set(S.chunks[i], S.hashes[i]);
      for (const x of need) x[0] = hashOf.get(x[1]);
    }
    // (equal content, another object: stored already)
    const todo = need.filter(([h, c]) => { const k = ckey(h, c.length); if (K.stored.has(k)) { K.obj.add(c); return false; } return true; });
    for (let k = 0; k < todo.length;) {
      if (stop()) throw 'stop';
      ts = performance.now();
      let bytes = 0, j = k;
      while (j < todo.length && (j === k || bytes + todo[j][1].length <= PACK_BYTES)) bytes += todo[j++][1].length;
      const n = j - k, blob = new Uint8Array(bytes), hashes = new BigUint64Array(n), lens = new Uint32Array(n);
      for (let q = k, o = 0; q < j; q++) { const [h, c] = todo[q]; blob.set(c, o); o += c.length; hashes[q - k] = h; lens[q - k] = c.length; }
      const tb = performance.now();
      const tx = db.transaction(PACKS, 'readwrite');
      tx.objectStore(PACKS).put({n: K.packN, hashes, lens, blob}, docKey() + '#' + K.gen + '#' + K.packN);
      K.packN++;
      ph.build = Math.max(ph.build || 0, tb - ts); ph.put = Math.max(ph.put || 0, performance.now() - tb);
      if (performance.now() - ts > 16) ph.slow = (ph.slow || 0) + 1;
      sync = Math.max(sync, performance.now() - ts); ph.pack = Math.max(ph.pack, performance.now() - ts);
      await idbDone(tx);
      for (let q = k; q < j; q++) { const [h, c] = todo[q]; K.stored.add(ckey(h, c.length)); K.obj.add(c); }
      K.bytes += bytes; nbytes += bytes; npack++;
      k = j;
    }
    if (stop()) throw 'stop';
    // each checkpoint (its chunk hashes, reads, files) and each file version once, as entries of
    // this generation; then the record: which checkpoints, in which generation
    const vers = new Map();
    for (const S of list) for (const d of Object.values(S.ver)) vers.set(verKey(d), d);
    const items = [];
    for (const S of list) if (!K.metas.has(S.seq)) items.push(['m' + S.seq, () => {
      const ver = {};
      for (const [p, d] of Object.entries(S.ver)) ver[p] = verKey(d);
      return {meta: {hashes: S.hashes, n: S.chunks.length, last: lastLen(S), size: S.size, reads: S.reads, ver, pages: S.pages, seq: S.seq, outs: S.outs,
                     streams: S.streams.map((st) => st && {path: st.path, flags: st.flags, position: st.position}), rearm: !!S.rearm, day: S.day}};
    }, () => K.metas.add(S.seq)]);
    for (const [k, d] of vers) if (!K.vers.has(k)) items.push(['v' + k, () => ({ver: d}), () => K.vers.add(k)]);
    for (let k = 0; k < items.length;) {
      if (stop()) throw 'stop';
      ts = performance.now();
      const tx = db.transaction(PACKS, 'readwrite'), done = [];
      for (let bytes = 0; k < items.length && bytes < PACK_BYTES; k++) {
        const [key, val, ok] = items[k], v = val();
        bytes += v.meta ? v.meta.hashes.byteLength + 4096 : v.ver.length;
        tx.objectStore(PACKS).put(v, docKey() + '#' + K.gen + '#' + key); done.push(ok);
      }
      sync = Math.max(sync, performance.now() - ts); ph.rec = Math.max(ph.rec, performance.now() - ts);
      await idbDone(tx);
      for (const ok of done) ok();
    }
    if (stop()) throw 'stop';
    ts = performance.now();
    const tx = db.transaction([STORE, PACKS], 'readwrite');
    tx.objectStore(STORE).put({v: 4, t: Date.now(), gen: K.gen, seqs: list.map((S) => S.seq)}, docKey());
    // (the packs of other generations: an earlier one, or of a storing that did not finish)
    const dk = docKey() + '#', g = dk + K.gen + '#';
    tx.objectStore(PACKS).delete(IDBKeyRange.bound(dk, g, false, true));
    tx.objectStore(PACKS).delete(IDBKeyRange.bound(g + '\uffff', dk + '\uffff', true, false));
    // (and the records and packs of this document with another engine or tree: never used again)
    const key = docKey(), pre = key.split('|').slice(0, 2).join('|') + '|';
    tx.objectStore(STORE).delete(IDBKeyRange.bound(pre, key, false, true));
    tx.objectStore(STORE).delete(IDBKeyRange.bound(key, pre + '\uffff', true, false));
    tx.objectStore(PACKS).delete(IDBKeyRange.bound(pre, dk, false, true));
    tx.objectStore(PACKS).delete(IDBKeyRange.bound(dk + '\uffff', pre + '\uffff', true, false));
    sync = Math.max(sync, performance.now() - ts); ph.rec = Math.max(ph.rec, performance.now() - ts);
    await idbDone(tx);
    persistedSig = sig;
    for (const S of list) S.keptGen = K.gen;
    post({type: 'kept', checkpoints: list.length, mb: Math.round(K.bytes / 1e6), new_mb: Math.round(nbytes / 1e6), packs: npack, gc,
          ms: Math.round(performance.now() - t0), sync_ms: Math.round(sync), ph: Object.entries(ph).map(([k, v]) => k + ' ' + Math.round(v)).join(', ')});
  } catch (e) {
    if (e === 'stop') { schedulePersist(3000); post({type: 'kept', stopped: true, new_mb: Math.round(nbytes / 1e6), sync_ms: Math.round(sync)}); }
    else post({type: 'kept', error: String(e && e.message || e)});
  } finally {
    persisting = false;
    if (db) db.close();
    busy('persist', sync);
  }
}
async function readKeptRec() {
  if (typeof indexedDB === 'undefined') return null;
  try {
    const db = await idb();
    const tx = db.transaction([STORE, PACKS]);
    const rec = await new Promise((res, rej) => { const r = tx.objectStore(STORE).get(docKey()); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    let packs = [];
    if (rec && rec.v === 4) packs = await new Promise((res, rej) => { const r = tx.objectStore(PACKS).getAll(packRange(rec.gen)); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    db.close();
    return rec ? {rec, packs} : null;
  } catch (e) {
    post({type: 'kept', error: 'load: ' + String(e && e.message || e)});
    return null;
  }
}
async function loadKept(prefetched) {
  if (typeof indexedDB === 'undefined') return false;
  try {
    const got = prefetched !== undefined ? prefetched : await readKeptRec();
    if (!got || got.rec.v !== 4) return false;
    const {rec, packs} = got;
    const byKey = new Map();
    let bytes = 0, packN = 0;
    const metas = new Map(), vers = new Map();
    for (const P of packs) {
      if (P.meta) { metas.set(P.meta.seq, P.meta); continue; }
      if (P.ver) { vers.set(verKey(P.ver), P.ver); continue; }
      for (let i = 0, o = 0; i < P.lens.length; i++) { const len = P.lens[i]; byKey.set(ckey(P.hashes[i], len), P.blob.subarray(o, o + len)); o += len; }
      bytes += P.blob.length; packN = Math.max(packN, P.n + 1);
    }
    const std = M.FS.streams.slice(0, 3);
    const list = [];
    for (const seq of rec.seqs) {
      const m = metas.get(seq);
      if (!m) continue;
      const chunks = new Array(m.n);
      let ok = true;
      for (let i = 0; i < m.n && ok; i++) { chunks[i] = byKey.get(ckey(m.hashes[i], i === m.n - 1 ? m.last : CH)); if (!chunks[i]) ok = false; }
      if (!ok) continue;
      const S = {chunks, hashes: m.hashes, size: m.size, reads: m.reads,
                 pages: m.pages, seq: m.seq, outs: m.outs, ver: {}, rearm: !!m.rearm, day: m.day};
      for (const [p, k] of Object.entries(m.ver)) S.ver[p] = vers.get(k);
      if (Object.values(S.ver).some((d) => !d)) continue;
      if (!valid(S)) continue;
      // the file streams, opened again in this module (restore() installs them)
      S.streams = std.map(cloneStream);
      m.streams.forEach((st, fd) => {
        if (!st || fd < 3) return;
        try {
          const f = M.FS.open(st.path, st.flags & ~(512 | 128));   // (not O_TRUNC, O_EXCL)
          M.FS.streams[f.fd] = null;
          f.fd = fd; f.position = st.position;
          S.streams[fd] = f;
        } catch (e) { /* (a file gone: this state is not used) */ S.bad = true; }
      });
      if (!S.bad) list.push(S);
    }
    // (what is stored: the next storing adds only what is new)
    K.gen = rec.gen; K.packN = packN; K.bytes = bytes; K.stored = new Set(byKey.keys()); K.obj = new WeakSet(byKey.values());
    K.metas = new Set(metas.keys()); K.vers = new Set(vers.keys());
    if (!list.length) return false;
    snaps = list;
    snapSeq = Math.max(...list.map((S) => S.seq));
    for (const S of snaps) for (let i = 0; i < S.chunks.length; i++) if (S.chunks[i].length === CH) BYHASH.set(S.hashes[i], S.chunks[i]);
    persistedSig = snaps.map((S) => S.seq).join(',');
    return true;
  } catch (e) {
    post({type: 'kept', error: 'load: ' + String(e && e.message || e)});
    return false;
  }
}

// The server's state of this document's preamble (jit/precheck.mjs; app.py precheck_find): a
// checkpoint as a kept one is, but made in Node with this engine. Taken only if the document files
// the preamble read are the same here (the editor's text too): their SHA-256. null if not.
// File (unpacked by the browser as it downloads: Content-Encoding gzip): <u32 n> <n bytes JSON
// {meta, files}> <meta.n chunk hashes, u64 LE> <the chunks of the hashes other than 0>.
async function loadPre(buf) {
  if (!buf || !crypto.subtle) return null;
  try {
    const n = new DataView(buf).getUint32(0, true);
    const {meta, files: made} = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, n)));
    if (meta.v !== 3 || meta.main !== man.main) return null;
    const hex = (ab) => Array.from(new Uint8Array(ab), (b) => b.toString(16).padStart(2, '0')).join('');
    for (const r of meta.docReads) {
      const d = files[norm(docDir + '/' + r.rel)];
      if (!d || (r.main && d.length < r.pos)) return null;
      if (hex(await crypto.subtle.digest('SHA-256', r.main ? d.subarray(0, r.pos) : d)) !== r.sha) return null;
    }
    const hashes = new BigUint64Array(buf.slice(4 + n, 4 + n + 8 * meta.n));   // (a copy: aligned)
    const body = new Uint8Array(buf, 4 + n + 8 * meta.n);
    const chunks = new Array(meta.n), zero = new Uint8Array(CH);
    let k = 0;
    for (let i = 0; i < meta.n; i++) {
      const h = hashes[i];
      // (hash 0: memory whose content does not matter there -- any block will do)
      if (h === 0n) chunks[i] = zero; else { chunks[i] = body.subarray(k * CH, (k + 1) * CH); k++; }
    }
    if (k * CH !== body.length) return null;
    const S = {chunks, hashes, size: meta.size, pages: 0, seq: snapSeq + 1, outs: {}, ver: {}, rearm: true,
               reads: meta.reads.map(([name, pos]) => [name.startsWith('/') ? norm(name) : norm(docDir + '/' + name), pos])};
    for (const r of meta.docReads) S.ver[norm(docDir + '/' + r.rel)] = files[norm(docDir + '/' + r.rel)];
    // what TeX had made in its directory (the .log so far; generated inputs go with the state)
    for (const [f, b64] of Object.entries(made)) {
      const d = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      if (GENERATED.test(f)) S.outs[f] = d; else M.FS.writeFile(docDir + '/' + f, d);
    }
    // its file streams, opened again here (restore() installs them)
    S.streams = M.FS.streams.slice(0, 3).map(cloneStream);
    for (let fd = 3; fd < meta.streams.length; fd++) {
      const st = meta.streams[fd];
      if (!st) continue;
      const f = M.FS.open(st.path, st.flags & ~(512 | 128));
      M.FS.streams[f.fd] = null;
      f.fd = fd; f.position = st.position;
      S.streams[fd] = f;
    }
    if (!valid(S)) return null;
    for (let i = 0; i < S.chunks.length; i++) if (S.hashes[i] !== 0n) BYHASH.set(S.hashes[i], S.chunks[i]);
    return S;
  } catch (e) {
    post({type: 'kept', error: 'pre: ' + String(e && e.message || e)});
    return null;
  }
}

function bytesEq(a, b) {
  if (a.length !== b.length) return false;
  return prefix(a, b) === a.length;
}
