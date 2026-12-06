// pdfworker.js -- the document's PDF, made in the browser (a module Web Worker, started only when the
// user asks for the PDF: nothing here is loaded before).
//
// The editor's own TeX (texworker.js) writes no PDF: its pages are display lists, its engine is built
// without PDF output (GTX_DISCARD_PDF) and it has stand-ins of the PDF figures. This worker runs the
// same pdfTeX built with PDF output (jit/build-wasm.sh gtxpdf: pdftex-pdf.mjs/.wasm) once over the
// document as the editor has it now -- the files texworker.js typesets, its .aux/.bbl/... included --,
// with what only PDF output reads: the fonts' Type 1 programs (the manifest's `pdf` list), the real
// PDF figures. When the run changes the cross-reference files it read, it runs again (at most 3 runs).
//
// Kept for later (also without the server): the engine (the service worker's cache), the font files
// (Cache Storage, by hash, as the TeX tree's), the figures (the service worker keeps /api/doc/raw).
//
// Message in:  {type: 'pdf', repo, main, man, docDir, files: [[abs path, bytes]...], missing: [type|name...],
//               found: [[abs path, bytes]...] (tree files texworker.js got from find)}
// Messages out: {type: 'status', text}, {type: 'done', pdf: ArrayBuffer, pages, ms, runs, T},
//               {type: 'error', error, log}
const TREE_CACHE = 'gtx-tex-v1';
const GEN_IN = /\.(aux|toc|lof|lot|out|nav|snm)$/;   // (what a run writes and the next reads; not .bbl: BibTeX's)
const post = (m, tr) => self.postMessage(m, tr || []);
const status = (text) => post({type: 'status', text});
const td = new TextDecoder('latin1');

let man = null, repoName = '', mainName = '', docDir = '/doc';
// (man.cdn: the engine from the copy on Cloudflare R2 -- r2mirror.py, texworker.js --, else from this server)
let cdnOff = false;
const cdnBase = () => (!cdnOff && man && man.cdn && man.cdn.base) || '';
const wasmUrl = (name) => (cdnBase() && man.engine && man.engine[name] ? cdnBase() + '/e/' + man.engine[name] + '/' + name
  : '/wasm/' + name + (man.engine && man.engine[name] ? '?v=' + man.engine[name] : ''));
// (the URL tried decides the retry: another download may have set cdnOff meanwhile)
const importEngine = (name) => { const u = wasmUrl(name); return import(u).catch((e) => { if (u[0] === '/') throw e; cdnOff = true; return import(wasmUrl(name)); }); };
let local = false;   // (a project kept in the browser: the server has only the TeX tree; its figures are here, real)
const q = (o) => new URLSearchParams(Object.assign(local ? {local: 1} : {repo: repoName, main: mainName}, o));

self.onmessage = async (e) => {
  const m = e.data;
  if (m.type !== 'pdf') return;
  try {
    await makePdf(m);
  } catch (err) {
    post({type: 'error', error: String(err && err.message || err), log: lastLog});
  }
};

function norm(p) {   // (an absolute path without . and .. segments)
  const out = [];
  for (const seg of p.split('/')) {
    if (seg === '..') { if (out.length > 1) out.pop(); } else if (seg !== '.' && !(seg === '' && out.length)) out.push(seg);
  }
  return out.join('/') || '/';
}
function fnv(str, h = 2166136261) {
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}

// a tree file by path and hash: Cache Storage first (immutable for its hash), else the server
async function getTree([p, h]) {
  const url = '/api/tex/file?' + new URLSearchParams({p, h});
  const cache = await caches.open(TREE_CACHE);
  let r = await cache.match(url);
  if (!r) {
    r = await fetch(url);
    if (!r.ok) throw new Error(`${p}: ${r.status}`);
    await cache.put(url, r.clone());
  }
  return new Uint8Array(await r.arrayBuffer());
}
// the TeX tree's files: the pack texworker.js fetched (cached by the digest of the files' hashes),
// else one by one; the manifest's 'apart' files (the format, the font map) on their own, as
// texworker.js gets them
async function treeFiles() {
  const apart = new Set(man.apart || []);
  const packed = man.tree.filter((t) => !apart.has(t[0]));
  const soloP = Promise.all(man.tree.filter((t) => apart.has(t[0])).map(async (t) => [t[0], await getTree(t)]));
  let h = 2166136261;
  for (const t of packed) h = fnv(t[0] + ':' + t[1], h);
  const url = '/api/tex/pack?' + q(Object.assign({v: h.toString(16)}, apart.size ? {apart: 1} : {}));
  const packP = (async () => {
    try {
      const cache = await caches.open(TREE_CACHE);
      let r = await cache.match(url);
      if (!r) { r = await fetch(url); if (!r.ok) throw new Error('pack ' + r.status); await cache.put(url, r.clone()); }
      const buf = new Uint8Array(await r.arrayBuffer()), out = [];
      let i = 0;
      while (i < buf.length) {
        let j = i; while (buf[j] !== 10) j++;
        const [p, n] = td.decode(buf.subarray(i, j)).split('\t');
        out.push([p, buf.subarray(j + 1, j + 1 + +n)]);
        i = j + 1 + +n;
      }
      if (out.length === packed.length) return out;
    } catch (e) { /* (the files one by one, as kept) */ }
    return Promise.all(packed.map(async (t) => [t[0], await getTree(t)]));
  })();
  const [a, b] = await Promise.all([packP, soloP]);
  return a.concat(b);
}

// a document file as it is on the server (a real PDF figure, not the stand-in texworker.js has):
// the network first, else as kept (the service worker keeps /api/doc/raw)
async function docRaw(rel, h) {
  const r = await fetch('/api/doc/raw?' + q(Object.assign({p: rel}, h ? {h} : {})));
  if (!r.ok) throw new Error(`${rel}: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

// what an earlier PDF of this document learned from the server: the font files it found (not in the
// manifest: fetched again at the start, so a PDF made without the server has them too) and the
// files the server does not have (LaTeX probes for optional .cfg files: not asked again)
const EXTRA_KEY = () => '/__gtx-pdf-extra?' + new URLSearchParams({repo: repoName, main: mainName});
// (for one TeX tree, the engine and its files' hashes: after a TeX Live update all is looked up again)
function extraVer() {
  let h = 2166136261;
  for (const t of man.tree) h = fnv(t[0] + ':' + t[1], h);
  return ((man.engine || {})['pdftex-pdf.wasm'] || '') + ':' + h.toString(16);
}
async function readExtra() {
  try {
    const r = await (await caches.open(TREE_CACHE)).match(EXTRA_KEY()), j = r ? await r.json() : {};
    return j.ver === extraVer() ? {found: j.found || [], missing: j.missing || []} : {found: [], missing: []};
  } catch (e) { return {found: [], missing: []}; }
}
async function keepExtra(x) {
  try { await (await caches.open(TREE_CACHE)).put(EXTRA_KEY(), new Response(JSON.stringify(Object.assign({ver: extraVer()}, x)), {headers: {'Content-Type': 'application/json'}})); } catch (e) { /* */ }
}

let M = null, lastLog = '';
const found = new Map(), missing = new Set(), newFonts = new Set(), extraFound = [];
// A file kpathsea did not find among ours (a font new since the manifest was made): from the
// server, synchronously while TeX waits (as texworker.js find, without PDF stand-ins)
function find(type, name) {
  const key = type + '|' + name;
  if (found.has(key)) return found.get(key);
  if (missing.has(key)) return null;
  if (type === 'vf' && !newFonts.has(name.replace(/([+-]\d+)?(\.vf)?$/, ''))) return null;
  const get = (url, bin) => {
    const x = new XMLHttpRequest();
    x.open('GET', url, false);
    if (bin) x.responseType = 'arraybuffer';
    x.send();
    return x.status === 200 ? (bin ? new Uint8Array(x.response) : x.responseText) : null;
  };
  try {
    const t = get('/api/tex/find?' + q({type, name}));
    if (t === null) return null;
    const j = JSON.parse(t);
    if (j.found === false && !j.retry) { missing.add(key); return null; }   // (only a real "not there" is remembered)
    if (!j.found) return null;
    let path, data;
    if (j.kind === 'tree') {
      path = j.p;
      const url = '/api/tex/file?' + new URLSearchParams({p: j.p, h: j.h});
      data = get(url, true);
      if (!data) return null;
      caches.open(TREE_CACHE).then((c) => c.put(url, new Response(data))).catch(() => {});
      extraFound.push([j.p, j.h]);
    } else {
      data = get('/api/doc/raw?' + q({p: j.p, h: j.h}), true);
      if (!data) return null;
      path = norm(docDir + '/' + j.p);
    }
    M.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')) || '/');
    M.FS.writeFile(path, data);
    found.set(key, path);
    if (type === 'tfm') newFonts.add(name.replace(/([+-]\d+)?(\.tfm)?$/, ''));
    return path;
  } catch (e) { return null; }
}

async function makePdf(m) {
  const t0 = performance.now(), T = {};
  man = m.man; repoName = m.repo; mainName = m.main; docDir = m.docDir || '/doc'; local = !!m.local;
  for (const k of m.missing || []) missing.add(k);   // (what the server did not have for texworker.js: not asked again)
  if (!man.engine || !man.engine['pdftex-pdf.wasm']) throw new Error('this server has no PDF engine (pdftex-pdf.wasm)');
  const job = man.job;
  status('PDF: loading…');
  // the engine (compiled while the files load), the TeX tree, the fonts' programs, the real figures
  const modP = importEngine('pdftex-pdf.mjs');
  const compile = (u) => (WebAssembly.compileStreaming ? WebAssembly.compileStreaming(fetch(u))
    : fetch(u).then((r) => r.arrayBuffer()).then((b) => WebAssembly.compile(b)));
  const wasmU = wasmUrl('pdftex-pdf.wasm');
  const wasmP = compile(wasmU).catch((e) => { if (wasmU[0] === '/') throw e; cdnOff = true; return compile(wasmUrl('pdftex-pdf.wasm')); });
  const extra = await readExtra();
  for (const k of extra.missing) missing.add(k);
  const fontList = (man.pdf || []).concat(extra.found.filter(([p]) => !(man.pdf || []).some((t) => t[0] === p)));
  const fontsP = Promise.all(fontList.map(async (t) => { try { return [t[0], await getTree(t)]; } catch (e) { return null; } }));
  const docH = new Map((man.doc || []).map(([rel, h]) => [norm(docDir + '/' + rel), h]));
  const files = new Map(m.files);
  const jobPdf = norm(docDir + '/' + job + '.pdf');
  const figsP = Promise.all([...files.keys()].filter((p) => !local && /\.pdf$/i.test(p) && p !== jobPdf && p.startsWith(docDir + '/')).map(async (p) => {
    files.set(p, await docRaw(p.slice(docDir.length + 1), docH.get(p)));
  }));
  const [tree, fonts, , mod, wasmMod] = await Promise.all([treeFiles(), fontsP, figsP, modP, wasmP]);
  T.load = Math.round(performance.now() - t0);
  // the format: unpacked here if it came gzipped (TeX reads a raw one as well; app.py sends it with
  // Content-Encoding gzip: then it came unpacked)
  if (typeof DecompressionStream !== 'undefined') {
    await Promise.all(tree.map(async (t) => {
      const d = t[1];
      if (!/\.fmt$/.test(t[0]) || !(d && d[0] === 0x1f && d[1] === 0x8b)) return;
      try { t[1] = new Uint8Array(await new Response(new Blob([d]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()); } catch (e) { /* as it came */ }
    }));
  }
  // (and the tree's files texworker.js fetched as TeX missed them: a package new since the manifest)
  const treeAll = tree.concat(fonts.filter(Boolean), m.found || []);
  if (fonts.some((f) => !f)) post({type: 'status', text: 'PDF: some fonts could not be loaded (offline?)'});

  // a run in a fresh module: the files as they are now (the previous run's outputs adopted)
  // (MKTEX*=0: no attempt to make a missing font, a fork that fails here: see texworker.js)
  // (TeX's date: the local date and time here, as texworker.js gives it, read by TeX as UTC)
  const now = new Date(), epoch = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes()) / 1000);
  const env = Object.assign({}, man.texmf, {SOURCE_DATE_EPOCH: String(epoch), FORCE_SOURCE_DATE: '1', font_mem_size: '3000000', MKTEXTFM: '0', MKTEXPK: '0', MKTEXMF: '0', MKTEXTEX: '0', MKTEXFMT: '0'});
  let pages = 0, runs = 0, pdf = null;
  for (;;) {
    runs++;
    status(runs === 1 ? 'PDF: typesetting…' : `PDF: typesetting again (cross-references, run ${runs})…`);
    const tr = performance.now();
    M = await mod.default({
      thisProgram: '/bin/pdftex',
      locateFile: (f) => wasmUrl(f),
      preRun: [(mm) => { Object.assign(mm.ENV, env); mm.FS.mkdirTree('/bin'); mm.FS.writeFile('/bin/pdftex', ''); }],
      print: () => {}, printErr: () => {},
      instantiateWasm: (imports, ok) => { WebAssembly.instantiate(wasmMod, imports).then((inst) => ok(inst, wasmMod)); return {}; },
    });
    found.clear();
    M.gtxFind = find;
    M.gtxPage = (n) => { pages = n; if (n % 5 === 0) status(`PDF: page ${n}…`); };
    const made = new Set();
    const write = (path, data) => {
      const d = path.slice(0, path.lastIndexOf('/')) || '/';
      if (!made.has(d)) { M.FS.mkdirTree(d); made.add(d); }
      M.FS.writeFile(path, data);
    };
    for (const [p, d] of treeAll) write(p, d);
    for (const [p, d] of files) write(p, d);
    lsR(treeAll.map((t) => t[0]));
    M.FS.mkdirTree(docDir);
    M.FS.chdir(docDir);
    try { M.FS.unlink(jobPdf); } catch (e) { /* none */ }
    try {
      M.callMain(['-fmt=pdflatex', '-progname=pdflatex', '-interaction=batchmode', `-jobname=${job}`, man.main]);
    } catch (e) { if (e !== 'unwind' && !(e && e.name === 'ExitStatus')) throw e; }
    T['run' + runs] = Math.round(performance.now() - tr);
    try { lastLog = M.FS.readFile(docDir + '/' + job + '.log', {encoding: 'utf8'}); } catch (e) { lastLog = ''; }
    try { pdf = M.FS.readFile(jobPdf); } catch (e) { pdf = null; }
    if (!pdf || !pdf.length) throw new Error('pdfTeX wrote no PDF' + firstError(lastLog));
    // cross-references: the run wrote other .aux/.toc/... than it read: once more with those
    let changed = false;
    for (const f of M.FS.readdir(docDir)) {
      if (!GEN_IN.test(f)) continue;
      const p = docDir + '/' + f;
      let c; try { c = M.FS.readFile(p); } catch (e) { continue; }
      const old = files.get(p);
      if (!old || !bytesEq(old, c)) { files.set(p, c.slice()); changed = true; }
    }
    if (!changed || runs >= 3) break;
    M = null;
  }
  if (extraFound.length || missing.size > extra.missing.length)
    await keepExtra({found: extra.found.concat(extraFound.filter(([p]) => !extra.found.some((x) => x[0] === p))), missing: [...missing]});
  const buf = pdf.slice().buffer;
  post({type: 'done', pdf: buf, pages, runs, ms: Math.round(performance.now() - t0), T, warn: firstError(lastLog)}, [buf]);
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

// the log's first error ("! ..." line), for the message
function firstError(log) {
  const m = log && log.match(/^!.*$/m);
  return m ? ': ' + m[0].slice(0, 200) : '';
}

function bytesEq(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
