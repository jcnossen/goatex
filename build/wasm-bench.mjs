// Benchmark of the editor's pdfTeX (wasm, build/build-wasm.sh gtx) in Node, run as the editor's worker
// runs it (app/texworker.js): a cold run that pauses at every checkpoint (after each page,
// and at hint lines in the preamble and front matter) for a memory snapshot (4 KB chunks hashed in
// wasm), then resumed runs: from the checkpoint after page k, to the next page (restore + TeX).
// The files are those of a native pdflatex -recorder run (<doc>/rec.fls), in memory.
//
// Usage: node build/wasm-bench.mjs <doc dir> [main.tex]
// Env: GTX_WASM (the build's dir), N (cold runs, default 3), RESUME (resumed runs per checkpoint
//      sample, default 3), NOSNAP=1 (cold runs without snapshots), OUT=<file> (the outputs as JSON:
//      page display-list hashes, sha256 of .log/.aux, for comparing builds), PROF=1 (one cold run only),
//      DUMP=<dir> (the pages' display lists and the .log, as files), RPROF=<file> (a V8 CPU profile of
//      the resumed runs only: build/cpuprof-top.mjs), FSTRACE=1 (file system calls of the resumed runs),
//      SHOWOUT=<regexp> (the module's output lines that match).
import fs from 'fs';
import { homedir } from 'node:os';
import crypto from 'crypto';
const W = process.env.GTX_WASM || homedir() + '/.cache/goatex/wasm/gtx';
const {default: createTeX} = await import(W + '/pdftex-gtx.mjs');
const J = process.env.GTX_JIT || homedir() + '/.cache/goatex/native';
const env = {};
for (const line of fs.readFileSync(J + '/env.sh', 'utf8').split('\n')) {
  const m = line.match(/^export (.*)$/); if (!m) continue;
  for (const [, k, v] of m[1].matchAll(/(\w+)=(\S+)/g)) env[k] = v.replace(/\$(\w+)/g, (_, x) => env[x] || '');
}
const DOC = process.argv[2].replace(/\/$/, '');
const MAIN = process.argv[3] || 'main.tex';
const JOB = MAIN.replace(/\.tex$/, '');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 16);
// (a fixed date: the .log and \today do not depend on when the run is)
const FIXED = {SOURCE_DATE_EPOCH: '1764547200', FORCE_SOURCE_DATE: '1'};
// (GTX_MAP_EAGER=1: the font map read in full, as before the lazy map)
if (process.env.GTX_MAP_EAGER) FIXED.GTX_MAP_EAGER = process.env.GTX_MAP_EAGER;
// (FONTMEM=<words>: font_mem_size as the editor's worker sets it, 3000000)
if (process.env.FONTMEM) FIXED.font_mem_size = process.env.FONTMEM;
// (GTX_SRCPOS=0: the glyphs' source positions off, engine/c/gtxsrcpos.h)
if (process.env.GTX_SRCPOS) FIXED.GTX_SRCPOS = process.env.GTX_SRCPOS;

// the module's files are loaded once, kept as buffers
const rec = fs.readFileSync(DOC + '/rec.fls', 'utf8').split('\n').filter(l => l.startsWith('INPUT ')).map(l => l.slice(6));
const FILES = new Map();
const add = (p) => { if (!FILES.has(p) && fs.existsSync(p) && fs.statSync(p).isFile()) FILES.set(p, fs.readFileSync(p)); };
for (const f of new Set(rec)) add(f.startsWith('/') ? f : DOC + '/' + f.replace(/^\.\//, ''));
add(env.TEXMFCNF + '/texmf.cnf');
for (const f of fs.readdirSync(DOC)) if (fs.statSync(DOC + '/' + f).isFile() && !/\.(pdf|log|fls)$/.test(f) && !f.startsWith('rec.')) add(DOC + '/' + f);
// (RAWFMT=1: the format uncompressed -- zlib reads it as it is -- so no inflate at the start)
// (FMT=<file.fmt>: a run from that format instead of pdflatex.fmt, e.g. a document's preamble dumped
// by mylatexformat: jit/prefmt.sh)
const FMTNAME = process.env.FMT ? process.env.FMT.split('/').pop().replace(/\.fmt$/, '') : 'pdflatex';
if (process.env.FMT) FILES.set(J + '/fmt/' + FMTNAME + '.fmt', fs.readFileSync(process.env.FMT));
if (process.env.RAWFMT) for (const [p, d] of FILES) if (p.endsWith('.fmt') && d[0] === 0x1f) FILES.set(p, (await import('zlib')).gunzipSync(d));

async function engine(extra = {}) {
  const out = [];
  const M = await createTeX({thisProgram: '/bin/pdftex', preRun: [(m) => { Object.assign(m.ENV, env, FIXED, {GTX_SERVE: '/gtx', GTX_DL: '1'}, extra); m.FS.mkdirTree('/bin'); m.FS.writeFile('/bin/pdftex', ''); }],
    print: (s) => out.push(s), printErr: (s) => out.push(s)});
  for (const [p, d] of FILES) { M.FS.mkdirTree(p.slice(0, p.lastIndexOf('/')) || '/'); M.FS.writeFile(p, d); }
  // an ls-R per tree that lists just these files (kpathsea's !! paths only look there)
  const trees = [env.TEXMFDIST, env.TEXMFSYSVAR || ''].filter(Boolean);
  const byDir = new Map();
  for (const f of new Set(rec)) {
    const t = trees.find(t => f.startsWith(t + '/')); if (!t) continue;
    const rel = f.slice(t.length + 1), d = rel.lastIndexOf('/');
    const key = t + '|' + (d < 0 ? '' : rel.slice(0, d));
    (byDir.get(key) || byDir.set(key, []).get(key)).push(d < 0 ? rel : rel.slice(d + 1));
  }
  for (const t of trees) {
    let s = '% ls-R -- filename database for kpathsea; do not change this line.\n';
    for (const [key, files] of byDir) { const [tt, dir] = key.split('|'); if (tt !== t) continue; s += '\n./' + dir + ':\n' + files.join('\n') + '\n'; }
    M.FS.mkdirTree(t); M.FS.writeFile(t + '/ls-R', s);
  }
  M.FS.chdir(DOC);
  M.FS.mkdirTree('/gtx/dl');
  try { M.FS.unlink(DOC + '/' + JOB + '.pdf'); } catch (e) { /* */ }
  M.FS.symlink('/dev/null', DOC + '/' + JOB + '.pdf');
  M.out = out;
  DIFF = !!M._gtx_chunk_diff && !process.env.OLDDIFF;
  return M;
}
const hashesNow = (M, n) => Array.from({length: n}, (_, i) => M.UTF8ToString(M._gtx_dl_hash(i + 1)));

// ---- snapshots (as texworker.js) ----
const CH = 1 << 12;
// (gtx_chunk_diff for the snapshot and restore compares, when the build has it; OLDDIFF=1: the JS loops)
let DIFF = false;
const cloneStream = (s) => { if (!s) return s; const c = Object.assign(Object.create(Object.getPrototypeOf(s)), s); c.shared = Object.assign({}, s.shared); return c; };
const used = (M) => Math.min(M.HEAPU8.length, Math.ceil((M._gtx_heap_top() >>> 0) / CH) * CH);
const OUTS = ['aux', 'log', 'out', 'toc'].map(e => JOB + '.' + e);
function makeSnapper(M) {
  const BYHASH = new Map();
  let prevChunks = null, prevHash = null;
  const T = {hash: 0, copy: 0, n: 0};
  return {T, snapshot(pages) {
    const reads = M.UTF8ToString(M._gtx_reads());
    const t0 = performance.now();
    const H = M.HEAPU8, size = used(M), n = Math.ceil(size / CH), chunks = new Array(n);
    let hs, t1;
    const misses = [];
    const miss = (i) => {
      const full = (i + 1) * CH <= H.length, d = full && BYHASH.get(hs[i]);
      if (d) chunks[i] = d;
      else misses.push(i);
    };
    if (DIFF && prevChunks) {
      // (gtx_chunk_diff: hashed and compared with the previous snapshot's in wasm; only the chunks
      // that changed are looked at here. Chunks are whole: memory is a multiple of 64 KB)
      new BigUint64Array(H.buffer, M._gtx_diff_ref() >>> 0, prevHash.length).set(prevHash);
      const dp = (M._gtx_chunk_diff(CH, size, prevHash.length, 1) >>> 0) >>> 2, D = new Uint32Array(H.buffer);
      hs = new BigUint64Array(H.buffer, D[dp + 1], n).slice();
      t1 = performance.now();
      for (let i = 0; i < n && i < prevChunks.length; i++) chunks[i] = prevChunks[i];
      for (let j = 0, k = D[dp]; j < k; j++) { const i = D[dp + 2 + j]; if (i < n) miss(i); }
    } else {
      const hp = M._gtx_chunk_hashes(CH, size) >>> 0;
      hs = new BigUint64Array(M.HEAPU8.buffer, hp, n).slice();
      t1 = performance.now();
      for (let i = 0; i < n; i++) {
        const p = prevChunks && prevChunks[i];
        if (p && prevHash[i] === hs[i] && p.length === Math.min(CH, H.length - i * CH)) chunks[i] = p;
        else miss(i);
      }
    }
    // (the chunks not stored yet, copied as the worker does: 64 to a slab, in index order)
    for (let k = 0; k < misses.length; ) {
      const end = Math.min(misses.length, k + 64);
      let bytes = 0;
      for (let j = k; j < end; j++) bytes += Math.min(CH, H.length - misses[j] * CH);
      const slab = new Uint8Array(bytes);
      for (let o = 0; k < end; k++) {
        const i = misses[k], len = Math.min(CH, H.length - i * CH), v = slab.subarray(o, o + len);
        v.set(H.subarray(i * CH, i * CH + len)); o += len;
        chunks[i] = v; T.copied = (T.copied || 0) + 1;
        if (len === CH) BYHASH.set(hs[i], v);
      }
    }
    // (memory is as just hashed: the engine may take these hashes for what TeX does not write next)
    if (M._gtx_known_snap) M._gtx_known_snap(n);
    prevChunks = chunks; prevHash = hs;
    const t2 = performance.now();
    T.hash += t1 - t0; T.copy += t2 - t1; T.n++;
    return {chunks, hashes: hs, size, reads, pages, streams: M.FS.streams.map(cloneStream),
            outs: Object.fromEntries(OUTS.map(f => { try { return [f, M.FS.readFile(DOC + '/' + f)]; } catch (e) { return [f, null]; } }))};
  }};
}
// known: the hashes of memory as it is now, when known (the worker's memHashes: memory equals the
// snapshot a run stopped at): then no hashing (gtx_chunk_diff mode 0)
function restore(M, S, known = null) {
  const t0 = performance.now();
  const H = M.HEAPU8, top = used(M), sz = Math.max(S.size, top);
  let t1, now, w = 0;
  if (DIFF) {
    const R = new BigUint64Array(H.buffer, M._gtx_diff_ref() >>> 0, S.hashes.length + (known ? known.length : 0));
    R.set(S.hashes); if (known) R.set(known, S.hashes.length);
    const dp = (M._gtx_chunk_diff(CH, known ? known.length : sz, S.hashes.length, known ? 0 : 1) >>> 0) >>> 2, D = new Uint32Array(H.buffer);
    t1 = performance.now();
    now = known || new BigUint64Array(H.buffer, D[dp + 1], Math.ceil(sz / CH));
    // (as the worker: not the chunks whose content does not matter in S -- hash 0)
    w = copyChunks(H, S, D.subarray(dp + 2, dp + 2 + D[dp]));
  } else {
    const hp = M._gtx_chunk_hashes(CH, sz) >>> 0;
    t1 = performance.now();
    now = new BigUint64Array(H.buffer, hp, Math.ceil(sz / CH)).slice();
    for (let i = 0; i < S.chunks.length; i++) if (now[i] !== S.hashes[i]) { H.set(S.chunks[i], i * CH); w++; }
  }
  restore.written = w;
  // (restore.T: time in the hashing, and in the compare + copy loop; nz: chunks with a real hash --
  // counted once, outside the times)
  const t2 = performance.now(), T = restore.T || (restore.T = {hash: 0, loop: 0, n: 0, nz: 0, chunks: 0, nzn: 0, hc: [0, 0, 0], hn: 0});
  T.hash += t1 - t0; T.loop += t2 - t1; T.n++;
  // (the engine's counts of that hashing: chunks read, of them zeros, chunks of known hash)
  if (DIFF && !known && M._gtx_hash_counts) { const c = new Uint32Array(H.buffer, M._gtx_hash_counts() >>> 0, 3); for (let q = 0; q < 3; q++) T.hc[q] += c[q]; T.hn++; }
  if (!known && !T.nzn) { T.nzn = 1; T.chunks = now.length; for (let i = 0; i < now.length; i++) if (now[i] !== 0n) T.nz++; }
  const t3 = performance.now();
  if (top > S.size) H.fill(0, S.size, top);
  // (memory is now the snapshot's, of its hashes: the engine takes them for what TeX does not write next)
  if (DIFF && M._gtx_known_restored) M._gtx_known_restored(S.hashes.length);
  const t4 = performance.now();
  M.FS.streams.length = 0; S.streams.forEach((s, i) => { M.FS.streams[i] = cloneStream(s); });
  for (const [f, c] of Object.entries(S.outs)) { if (c) M.FS.writeFile(DOC + '/' + f, c); else try { M.FS.unlink(DOC + '/' + f); } catch (e) { /* */ } }
  T.files = (T.files || 0) + performance.now() - t4;   // (the files: restore_split.files_ms)
  restore.ms = performance.now() - t0 - (t3 - t2);
}
// S's chunks of the indices idx (ascending) into memory, but those of hash 0 (their content does not
// matter in S): a run of chunks stored one after the other (a snapshot's slab) in one copy. Returns
// the chunks written.
// (OLDJS=1: chunk by chunk, those of hash 0 too: as before 2026-12-02 evening)
const OLDJS = !!process.env.OLDJS;
function copyChunks(H, S, idx) {
  const n = S.chunks.length;
  let w = 0;
  if (OLDJS) { for (const i of idx) if (i < n) { H.set(S.chunks[i], i * CH); w++; } return w; }
  for (let j = 0; j < idx.length; ) {
    const i = idx[j];
    if (i >= n || S.hashes[i] === 0n) { j++; continue; }
    const c = S.chunks[i];
    let k = j + 1, len = c.length;
    while (k < idx.length && idx[k] === i + (k - j) && idx[k] < n && S.hashes[idx[k]] !== 0n) {
      const d = S.chunks[idx[k]];
      if (d.buffer !== c.buffer || d.byteOffset !== c.byteOffset + len) break;
      len += d.length; k++;
    }
    H.set(k === j + 1 ? c : new Uint8Array(c.buffer, c.byteOffset, len), i * CH);
    w += k - j; j = k;
  }
  return w;
}

function hintsOf(buf) {
  const t = buf.toString('latin1');
  const bd = t.search(/^[^%\n]*\\begin\{document\}/m), dc = t.search(/^[^%\n]*\\documentclass/m);
  let offs = [];
  for (const m of t.slice(0, bd).matchAll(/^[ \t]*[^%\s]/gm)) if (m.index > t.indexOf('\n', dc)) offs.push(m.index);
  if (offs.length > 24) offs = Array.from({length: 24}, (_, i) => offs[Math.round(i * (offs.length - 1) / 23)]);
  offs.push(bd);
  for (const m of t.slice(bd, bd + 8000).matchAll(/\n[ \t]*\n(?=[ \t]*[^%\s])/g)) offs.push(bd + m.index + m[0].length);
  return offs;
}
const HINTS = MAIN + ' ' + hintsOf(FILES.get(DOC + '/' + MAIN)).join(' ');

// A run: callMain, then at every checkpoint a pause (throw 'unwind'), the snapshot, and on again
// (_gtx_resume(0)) -- as the worker does it, minus the event loop.
function coldRun(M, snap) {
  const st = {tex: 0, snap: 0, pages: 0, cks: [], done: false, first: null, presnap: 0, precks: 0};
  let t0 = performance.now();
  M.gtxPage = (n) => { st.pages = n; if (st.first === null) st.first = performance.now() - t0; };
  M.gtxDone = () => { st.done = true; };
  let paused = false;
  M.gtxCheckpoint = (pages) => {
    if (!snap) return;
    const t = performance.now();
    st.cks.push(snap.snapshot(pages));
    st.snap += performance.now() - t;
    if (!pages) { st.presnap += performance.now() - t; st.precks++; }   // (before the first page: it waits for them)
    paused = true;
    throw 'unwind';
  };
  M.gtxYield = null;
  const enter = (fn) => {
    const t = performance.now();
    try { fn(); } catch (e) { if (e !== 'unwind' && !(e && e.name === 'ExitStatus')) throw e; }
    st.tex += performance.now() - t;
  };
  t0 = performance.now(); const c0 = process.cpuUsage();
  enter(() => M.callMain(['-fmt=' + FMTNAME, '-progname=pdflatex', '-interaction=batchmode', MAIN]));
  while (paused && !st.done) {
    paused = false;
    M.stackRestore(M._gtx_sp_main() >>> 0);
    enter(() => M._gtx_resume(0));
  }
  st.total = performance.now() - t0;
  { const c = process.cpuUsage(c0); st.cpu = (c.user + c.system) / 1000; }   // (CPU time: less disturbed by other processes)
  st.tex -= st.snap;
  return st;
}
function outputs(M, n) {
  const o = {pages: n, dl: hashesNow(M, n)};
  for (const e of ['log', 'aux']) { try { o[e] = sha(M.FS.readFile(DOC + '/' + JOB + '.' + e)); } catch (err) { o[e] = null; } }
  return o;
}
const med = (a) => { const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
const r0 = (x) => Math.round(x);

const NRUN = process.env.PROF ? 1 : +(process.env.N || 3);
const cold = [];
let ref = null, M = null, last = null;
for (let k = 0; k < NRUN; k++) {
  M = await engine(Object.assign({GTX_HINTS: HINTS}, process.env.GTX_MEMMAP ? {GTX_MEMMAP: '1'} : {}));
  const snap = process.env.NOSNAP ? null : makeSnapper(M);
  const st = coldRun(M, snap);
  if (!st.done) throw new Error('run did not end');
  const o = outputs(M, st.pages);
  if (ref && JSON.stringify(o) !== JSON.stringify(ref)) throw new Error('outputs differ between runs');
  ref = o;
  if (process.env.DUMP && k === 0) {   // DUMP=<dir>: the pages' display lists (p<n>.gdl) and the .log, to diff builds
    fs.mkdirSync(process.env.DUMP, {recursive: true});
    o.dl.forEach((h, i) => fs.writeFileSync(`${process.env.DUMP}/p${i + 1}.gdl`, M.FS.readFile(`/gtx/dl/${h}.gdl`)));
    // (the pages' source bases, gtxdl.c gtx_dl_srcbase: p<n>.srcb, for build/srcpos-check.py)
    if (M._gtx_dl_srcbase) o.dl.forEach((h, i) => fs.writeFileSync(`${process.env.DUMP}/p${i + 1}.srcb`, M.UTF8ToString(M._gtx_dl_srcbase(i + 1))));
    fs.writeFileSync(`${process.env.DUMP}/${JOB}.log`, M.FS.readFile(DOC + '/' + JOB + '.log'));
  }
  cold.push({cpu: st.cpu, total: st.total, tex: st.tex, snap: st.snap, hash: snap ? snap.T.hash : 0, cks: st.cks.length, first: st.first, presnap: st.presnap, precks: st.precks});
  last = {st, snap};
  if (process.env.V && k === 0) { console.log(new TextDecoder().decode(M.FS.readFile(DOC + '/' + JOB + '.log')).split('\n').slice(-12).join('\n')); console.log('heap top MB', (M._gtx_heap_top() >>> 0) / 1e6, 'memory MB', M.HEAPU8.length / 1e6);
    const size = used(M), n = size / CH; let t = performance.now(), z = 0;
    for (let r = 0; r < 10; r++) M._gtx_chunk_hashes(CH, size);
    t = (performance.now() - t) / 10;
    const hs = new BigUint64Array(M.HEAPU8.buffer, M._gtx_chunk_hashes(CH, size) >>> 0, n);
    for (let i = 0; i < n; i++) if (hs[i] === 0n) z++;
    if (process.env.V === '2') console.log(M.out.filter(l => l.startsWith('MAP')).join('\n'));
    if (process.env.V === '2') { let i = 0; const H32 = new Uint32Array(M.HEAPU8.buffer, 0, size / 4); while (i < n) { const zz = hs[i] === 0n; let j = i; while (j < n && (hs[j] === 0n) === zz) j++;
      let zero = 0; if (!zz) for (let k = i; k < j; k++) { let allz = true; for (let q = k * 1024; q < (k + 1) * 1024; q++) if (H32[q]) { allz = false; break; } if (allz) zero++; }
      if ((j - i) * CH > 256 * 1024) console.log(`${zz ? 'skip' : 'hash'} ${(i * CH / 1e6).toFixed(2)}-${(j * CH / 1e6).toFixed(2)} MB  ${((j - i) * CH / 1e6).toFixed(2)} MB` + (zz ? '' : `, ${zero} all-zero blocks`)); i = j; } }
    console.log(`hash: ${n} blocks, ${z} not read; ${t.toFixed(1)} ms, ${((n - z) * CH / t / 1e6).toFixed(2)} GB/s`); }
}
// (SNAPSIZE=1: the bytes of the cold run's checkpoints as a server would ship them: the first page's
// checkpoint alone, and all of them -- equal chunks stored once --, raw and gzipped)
if (process.env.SNAPSIZE && last.st && last.st.cks.length) {
  const zlib = await import('zlib');
  const size = (cks) => {
    const seen = new Set(), parts = [];
    for (const S of cks) for (let i = 0; i < S.chunks.length; i++) { if (S.hashes[i] === 0n) continue; const c = S.chunks[i]; if (seen.has(c)) continue; seen.add(c); parts.push(c); }
    const raw = Buffer.concat(parts.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    return {raw_mb: +(raw.length / 1e6).toFixed(1), gz_mb: +(zlib.gzipSync(raw, {level: 6}).length / 1e6).toFixed(1)};
  };
  const cks = last.st.cks, p1 = cks.find(S => S.pages >= 1), bd = cks.filter(S => S.pages === 0).pop();
  // (SNAPHASHES=<file>: the first page's checkpoint's chunk hashes and gzipped chunk sizes, and the
  // first checkpoint's (the preamble's first hint), to compare documents)
  if (process.env.SNAPHASHES) {
    const dump = (S) => { const o = []; for (let i = 0; i < S.chunks.length; i++) if (S.hashes[i] !== 0n) { const c = S.chunks[i]; o.push([S.hashes[i].toString(16), zlib.gzipSync(Buffer.from(c.buffer, c.byteOffset, c.byteLength)).length]); } return o; };
    fs.writeFileSync(process.env.SNAPHASHES, JSON.stringify({first_page: p1 ? dump(p1) : [], first_ck: dump(cks[0])}));
  }
  console.log('SNAPSIZE', JSON.stringify({before_first_page: bd ? size([bd]) : null, first_page: p1 ? size([p1]) : null, all: size(cks), n: cks.length}));
}
const res = {doc: DOC.split('/').pop(), wasm: W, pages: ref.pages,
  cold_total_ms: r0(med(cold.map(c => c.total))), cold_tex_ms: r0(med(cold.map(c => c.tex))),
  cold_snap_ms: r0(med(cold.map(c => c.snap))), cold_hash_ms: r0(med(cold.map(c => c.hash))),
  cold_first_page_ms: r0(med(cold.map(c => c.first))), cold_presnap_ms: r0(med(cold.map(c => c.presnap))), cold_precks: cold[0].precks,
  cold_all: cold.map(c => r0(c.total)), cold_cpu_ms: r0(med(cold.map(c => c.cpu))), checkpoints: cold[0].cks, copied_chunks: last.snap ? last.snap.T.copied : 0, js_ms: last.snap ? r0(last.snap.T.copy) : 0};
// (the source position table at the end of the cold run, engine/c/gtxsrcpos.h: its slots and entries)
if (M._gtx_sp_stats) { const s = BigInt.asUintN(64, BigInt(M._gtx_sp_stats())); res.srcpos_table = {cap: Number(s >> 32n), n: Number(s & 0xffffffffn), bytes: Number(s >> 32n) * 16}; }

// (gtx_chunk_diff without hashing -- mode 0, two lists of known hashes, as the worker's restore when
// memory's hashes are known --: equal to the JS compare on pairs of checkpoints)
if (DIFF && last.st && last.st.cks.length > 2) {
  const cks = last.st.cks, H = M.HEAPU8;
  let pairs = 0;
  for (const [a, b] of [[0, cks.length - 1], [cks.length - 1, 0], [1, 2], [Math.floor(cks.length / 2), cks.length - 1]]) {
    const ref = cks[a].hashes, known = cks[b].hashes;
    const R = new BigUint64Array(H.buffer, M._gtx_diff_ref() >>> 0, ref.length + known.length);
    R.set(ref); R.set(known, ref.length);
    const dp = (M._gtx_chunk_diff(CH, known.length, ref.length, 0) >>> 0) >>> 2, D = new Uint32Array(H.buffer);
    const got = Array.from(D.subarray(dp + 2, dp + 2 + D[dp])), want = [];
    for (let i = 0; i < Math.max(ref.length, known.length); i++) if (i >= ref.length || i >= known.length || ref[i] !== known[i]) want.push(i);
    if (got.join() !== want.join()) throw new Error(`gtx_chunk_diff mode 0 differs (${a} vs ${b}): ${got.length} vs ${want.length}`);
    pairs++;
  }
  res.diff0_checked = pairs;
}
// resumed runs: from the checkpoint after page k (a sample of pages), to the next page shipped
if (!process.env.NOSNAP && !process.env.PROF && +(process.env.RESUME ?? 3) > 0) {
  const cks = last.st.cks;
  const pageCks = cks.filter((S, i) => S.pages > 0 && (i === 0 || cks[i - 1].pages !== S.pages) && S.pages < ref.pages);
  const pick = [...new Set([0.15, 0.4, 0.65, 0.9].map(f => pageCks[Math.floor(f * (pageCks.length - 1))]).filter(Boolean))];
  const times = [], restores = [], cpus = [];
  let ok = true;
  // (RPROF=<file>: a V8 CPU profile of the resumed runs only, for chrome devtools / speedscope)
  let insp = null;
  if (process.env.RPROF) {
    const {Session} = await import('inspector');
    insp = new Session(); insp.connect();
    const post = (m, p) => new Promise((res, rej) => insp.post(m, p || {}, (e, r) => e ? rej(e) : res(r)));
    insp.p = post;
    await post('Profiler.enable'); await post('Profiler.setSamplingInterval', {interval: 100}); await post('Profiler.start');
  }
  // (FSTRACE=1: the file system calls of the resumed runs, counted by path)
  const fsc = new Map();
  if (process.env.FSTRACE) for (const fn of ['open', 'stat', 'lstat', 'readdir', 'lookupPath', 'createNode', 'destroyNode']) {
    const o = M.FS[fn]; M.FS[fn] = function (p, ...a) { const k = fn + ' ' + (typeof p === 'object' ? (fn === 'createNode' ? p.name + '/' + a[0] : p.name) : p); fsc.set(k, (fsc.get(k) || 0) + 1); return o.call(this, p, ...a); };
  }
  for (let rep = 0; rep < +(process.env.RESUME || 3); rep++) {
    for (const S of pick) {
      let shipped = 0, stop = false, tPage = null;
      const t0 = performance.now(), c0 = process.cpuUsage();
      restore(M, S);
      const tr = performance.now() - t0;
      M.gtxPage = (n) => { shipped = n; if (tPage === null) tPage = performance.now() - t0; };
      M.gtxCheckpoint = () => { if (shipped) { stop = true; throw 'unwind'; } };
      M.gtxDone = () => { stop = true; };
      M.stackRestore(M._gtx_sp_main() >>> 0);
      try { M._gtx_resume(1); } catch (e) { if (e !== 'unwind' && !(e && e.name === 'ExitStatus')) throw e; }
      if (!stop || shipped !== S.pages + 1) throw new Error('resume did not reach the next page');
      if (M.UTF8ToString(M._gtx_dl_hash(shipped)) !== ref.dl[shipped - 1]) ok = false;
      times.push(tPage); restores.push(tr);
      { const c = process.cpuUsage(c0); cpus.push((c.user + c.system) / 1000); }
    }
  }
  if (insp) { const {profile} = await insp.p('Profiler.stop'); fs.writeFileSync(process.env.RPROF, JSON.stringify(profile)); }
  if (process.env.FSTRACE) for (const [k, v] of [...fsc].sort((a, b) => b[1] - a[1])) console.log(v, k);
  res.resume_from_pages = pick.map(S => S.pages);
  res.resume_next_page_ms = r0(med(times));
  res.resume_restore_ms = Math.round(med(restores) * 10) / 10;
  res.resume_mean_ms = r0(times.reduce((a, b) => a + b, 0) / times.length);
  res.resume_cpu_ms = Math.round(cpus.reduce((a, b) => a + b, 0) / cpus.length * 10) / 10;   // (to the run's end at the next page's checkpoint)
  res.resume_identical = ok;
  // (FULL=1: also from every page's checkpoint, after all others, to the end: all pages, .log and
  // .aux must be those of the cold run -- memory then holds a later state wherever a restore
  // leaves it as it is)
  if (process.env.FULL) {
    let bad = 0;
    for (const S of [...pageCks].reverse()) {
      restore(M, S);
      let done = false;
      M.gtxPage = () => {}; M.gtxCheckpoint = () => {}; M.gtxDone = () => { done = true; };
      M.stackRestore(M._gtx_sp_main() >>> 0);
      try { M._gtx_resume(1); } catch (e) { if (e !== 'unwind' && !(e && e.name === 'ExitStatus')) throw e; }
      const o = outputs(M, ref.pages);
      if (!done || JSON.stringify(o) !== JSON.stringify(ref)) { bad++; console.log('full resume from page', S.pages, 'differs'); }
    }
    res.full_resumes = pageCks.length; res.full_resumes_identical = bad === 0;
  }
}
// KEYS=<n> (default 0): keystrokes as the editor's worker runs them. For paragraphs at a few places of
// the main file: a prepare run (from the latest checkpoint before the paragraph, to a checkpoint at
// its start: gtx_set_hint), then <n> "keystrokes" from that checkpoint: restore, hint and para set
// (gtx_set_para), resume with snapshots at checkpoints (as the worker), until the paragraph's lines
// (gtx_js_para) and the page are out. Reports the time to the lines and to the page.
if (+(process.env.KEYS || 0) > 0 && !process.env.NOSNAP && !process.env.PROF) {
  const cks = last.st.cks, snap = last.snap;
  // (KEYFILE=<path relative to the document>: paragraphs of that input, e.g. a section file)
  const KF = process.env.KEYFILE || MAIN;
  const text = FILES.get(DOC + '/' + KF).toString('latin1');
  const bd = KF === MAIN ? text.search(/^[^%\n]*\\begin\{document\}/m) : 0;
  const paras = [];
  for (const m of text.slice(bd).matchAll(/\n[ \t]*\n(?=[A-Za-z])/g)) paras.push(bd + m.index + m[0].length);
  const posIn = (S) => { let p = 0; for (const l of S.reads.split('\n')) { const [n, f] = l.split('\t'); if (f && f.replace(/^\.\//, '').replace(/\.tex$/, '') === KF.replace(/\.tex$/, '')) p = Math.max(p, +n); } return p; };
  const runTo = (onPara, onPage, onCk) => {
    let stop = false, paused = false;
    M.gtxPara = onPara;
    M.gtxPage = (n) => { if (onPage(n)) stop = true; };
    M.gtxCheckpoint = (pages) => { const r = onCk(pages); if (r === 'stop') { stop = true; throw 'unwind'; } if (r === 'pause') { paused = true; throw 'unwind'; } };
    M.gtxDone = () => { stop = true; };
    const go = (seek) => { M.stackRestore(M._gtx_sp_main() >>> 0); try { M._gtx_resume(seek); } catch (e) { if (e !== 'unwind' && !(e && e.name === 'ExitStatus')) throw e; } };
    go(1);
    while (paused && !stop) { paused = false; go(0); }
  };
  const tPara = [], tPage = [], tSnap = [], tRes = [], tPre = [], tW = [], missed = [];
  const picks = [0.2, 0.45, 0.7, 0.9].map(f => paras[Math.floor(f * (paras.length - 1))]).filter(Boolean);
  // (KPROF=<file>: a V8 CPU profile of the keystrokes' runs only, prepare runs excluded)
  let kins = null;
  if (process.env.KPROF) {
    const {Session} = await import('inspector');
    kins = new Session(); kins.connect();
    kins.p = (m, p) => new Promise((res, rej) => kins.post(m, p || {}, (e, r) => e ? rej(e) : res(r)));
    await kins.p('Profiler.enable'); await kins.p('Profiler.setSamplingInterval', {interval: 100});
  }
  for (const off of picks) {
    const from = [...cks].reverse().find(S => S.pages > 0 && posIn(S) <= off);
    if (!from) continue;
    // prepare: to the checkpoint at the paragraph's start
    restore(M, from);
    M.stringToUTF8(KF, M._gtx_hint_buf(), 1024); M._gtx_set_hint(off); M._gtx_set_para(-1);
    let P = null;
    runTo(() => {}, () => false, (pages) => { const S = snap.snapshot(pages); if (posIn(S) >= off) { P = S; return 'stop'; } return 'pause'; });
    if (!P) { missed.push(off); continue; }
    if (kins) await kins.p('Profiler.start');
    // (WMH=1: as the worker, the hashes of memory are known when the last run stopped at a
    // checkpoint -- memory is that snapshot --: the restore then compares hash lists, no hashing)
    let memHashes = null;
    for (let k = 0; k < +process.env.KEYS; k++) {
      const t0 = performance.now();
      let tp = null, tg = null, ts = 0, tsp = 0, p0 = P.pages;
      restore(M, P, process.env.WMH ? memHashes : null);
      const tr = restore.ms;
      memHashes = null;
      tW.push(restore.written);
      // (the hint only when the paragraph starts past the checkpoint's read position: as the worker)
      if (off > posIn(P)) { M.stringToUTF8(KF, M._gtx_hint_buf(), 1024); M._gtx_set_hint(off); }
      M.stringToUTF8(KF, M._gtx_hint_buf(), 1024); M._gtx_set_para(off + 1);
      // (PARADUMP=<file>: the first keystroke's lines of each paragraph, as sent, to <file>.<i>)
      runTo((t) => { if (tp === null) { tp = performance.now() - t0; if (process.env.PARADUMP && k === 0) fs.writeFileSync(process.env.PARADUMP + '.' + picks.indexOf(off), t); } }, (n) => { if (n > p0 && tg === null) { tg = performance.now() - t0; return true; } return false; },
            (pages) => { const t = performance.now(); const S = snap.snapshot(pages); const d = performance.now() - t; ts += d; if (tp === null) tsp += d; if (tg !== null) { memHashes = S.hashes; return 'stop'; } return 'pause'; });
      if (tp === null) missed.push(off);
      tPara.push(tp ?? NaN); tPage.push(tg ?? NaN); tSnap.push(ts); tRes.push(tr); tPre.push(tsp);
    }
    if (kins) { const {profile} = await kins.p('Profiler.stop'); (kins.profs = kins.profs || []).push(profile); }
  }
  // (one profile per paragraph: written as <file>.<i>)
  if (kins) (kins.profs || []).forEach((pr, i) => fs.writeFileSync(process.env.KPROF + '.' + i, JSON.stringify(pr)));
  const mean = (a) => { const b = a.filter(x => !isNaN(x)); return b.length ? Math.round(b.reduce((x, y) => x + y, 0) / b.length * 10) / 10 : null; };
  if (restore.T) { const T = restore.T; res.restore_split = {hash_ms: +(T.hash / T.n).toFixed(2), loop_ms: +(T.loop / T.n).toFixed(2), files_ms: +(T.files / T.n).toFixed(2), chunks: T.chunks, hashed_chunks: T.nz};
    if (T.hn) Object.assign(res.restore_split, {read_chunks: Math.round(T.hc[0] / T.hn), zero_chunks: Math.round(T.hc[1] / T.hn), known_chunks: Math.round(T.hc[2] / T.hn)}); }
  res.keys_restore_chunks = mean(tW); res.keys_restore_ms = mean(tRes); res.keys_presnap_ms = mean(tPre);
  res.keys_para_ms = mean(tPara); res.keys_page_ms = mean(tPage); res.keys_snap_ms = mean(tSnap);
  res.keys_para_med = r0(med(tPara.filter(x => !isNaN(x)))); res.keys_n = tPara.length; res.keys_missed = missed.length;
  // (median and p90 of keystroke -> lines, -> page, and of the restore, 0.1 ms)
  const pct = (a, q) => { const b = a.filter(x => !isNaN(x)).sort((x, y) => x - y); return b.length ? Math.round(b[Math.min(b.length - 1, Math.floor(q * b.length))] * 10) / 10 : null; };
  if (process.env.KEYSALL) res.keys_all = {para: tPara.map(r0), page: tPage.map(r0), restore: tRes.map(r0)};
  res.keys_pct = {para: [pct(tPara, 0.5), pct(tPara, 0.9)], page: [pct(tPage, 0.5), pct(tPage, 0.9)], restore: [pct(tRes, 0.5), pct(tRes, 0.9)], snap: [pct(tSnap, 0.5), pct(tSnap, 0.9)]};
}
// (SHOWOUT=<regexp>: the module's output lines that match, e.g. debugging prints)
if (process.env.SHOWOUT) { const re = new RegExp(process.env.SHOWOUT); for (const l of M.out) if (re.test(l)) console.log(l); }
console.log(JSON.stringify(res));
if (process.env.OUT) fs.writeFileSync(process.env.OUT, JSON.stringify(ref, null, 1));
process.exit(0);
