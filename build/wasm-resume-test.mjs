// Test of pdfTeX (wasm, build/build-wasm.sh gtx) with memory-snapshot checkpoints, in Node.
// A cold run of <doc>/main.tex snapshots memory at every checkpoint (after each page, and at hint
// lines in the preamble and front matter); then for each given word, the text is edited after it
// and TeX resumes from the latest checkpoint still valid for the edit; the pages must be identical
// to a cold run of the edited text. The files are those of a native pdflatex -recorder run
// (<doc>/rec.fls), in memory, as in the browser.
// Usage: node build/wasm-resume-test.mjs <doc dir> <word> ...   (env GTX_WASM: the build's gtx dir)
const W = process.env.GTX_WASM || homedir() + '/.cache/goatex/wasm/gtx';
const {default: createTeX} = await import(W + '/pdftex-gtx.mjs');
import fs from 'fs';
import { homedir } from 'node:os';
const J = process.env.GTX_JIT || homedir() + '/.cache/goatex/native';
const env = {};
for (const line of fs.readFileSync(J + '/env.sh', 'utf8').split('\n')) {
  const m = line.match(/^export (.*)$/); if (!m) continue;
  for (const [, k, v] of m[1].matchAll(/(\w+)=(\S+)/g)) env[k] = v.replace(/\$(\w+)/g, (_, x) => env[x] || '');
}
const DOC = process.argv[2];

async function engine(extra = {}) {
  const out = [];
  const M = await createTeX({thisProgram: '/bin/pdftex', preRun: [(m) => { Object.assign(m.ENV, env, {GTX_SERVE: '/gtx', GTX_DL: '1'}, extra); m.FS.mkdirTree('/bin'); m.FS.writeFile('/bin/pdftex', ''); }], print: (s) => { out.push(s); if (process.env.V) console.log('TEX', s); }, printErr: (s) => { out.push(s); if (process.env.V) console.log('TEXERR', s); }});
  // the files the document reads (pdfTeX -recorder), in memory (as the browser will have them)
  const load = (path) => { M.FS.mkdirTree(path.slice(0, path.lastIndexOf('/')) || '/'); M.FS.writeFile(path, fs.readFileSync(path)); };
  const list = fs.readFileSync(DOC + '/rec.fls', 'utf8').split('\n').filter(l => l.startsWith('INPUT ')).map(l => l.slice(6));
  for (const f of new Set(list)) { const p = f.startsWith('/') ? f : DOC + '/' + f.replace(/^\.\//, ''); if (fs.existsSync(p) && fs.statSync(p).isFile()) load(p); }
  load(env.TEXMFCNF + '/texmf.cnf');
  // an ls-R per tree that lists just these files (kpathsea's !! paths only look there)
  const trees = [env.TEXMFDIST, env.TEXMFSYSVAR || ''].filter(Boolean);
  const byDir = new Map();
  for (const f of new Set(list)) {
    const t = trees.find(t => f.startsWith(t + '/')); if (!t) continue;
    const rel = f.slice(t.length + 1), d = rel.lastIndexOf('/');
    const key = t + '|' + (d < 0 ? '' : rel.slice(0, d));
    (byDir.get(key) || byDir.set(key, []).get(key)).push(d < 0 ? rel : rel.slice(d + 1));
  }
  for (const t of trees) {
    let out = '% ls-R -- filename database for kpathsea; do not change this line.\n';
    for (const [key, files] of byDir) { const [tt, dir] = key.split('|'); if (tt !== t) continue; out += '\n./' + dir + ':\n' + files.join('\n') + '\n'; }
    M.FS.mkdirTree(t); M.FS.writeFile(t + '/ls-R', out);
  }
  for (const f of fs.readdirSync(DOC)) if (fs.statSync(DOC + '/' + f).isFile() && !/\.(pdf|log|fls)$/.test(f)) load(DOC + '/' + f);
  M.FS.chdir(DOC);
  M.FS.mkdirTree('/gtx/dl');
  try { M.FS.unlink(DOC + '/main.pdf'); } catch (e) {}
  M.FS.symlink('/dev/null', DOC + '/main.pdf');   // no PDF needed: the editor draws display lists
  M.out = out;
  return M;
}
const hashes = (M, n) => Array.from({length: n}, (_, i) => M.UTF8ToString(M._gtx_dl_hash(i + 1)));
const OUTS = ['main.aux', 'main.log', 'main.out'];

function run(M, onCk) {
  return new Promise((resolve) => {
    M.gtxDone = (c) => { resolve(); };
    M.gtxPage = (n) => { M.pages = n; };
    M.gtxCheckpoint = (pages, wakeUp, getData) => setTimeout(() => onCk(pages, wakeUp, getData), 0);
    try { M.callMain(['-fmt=pdflatex', '-progname=pdflatex', '-interaction=batchmode', 'main.tex']); } catch (e) { if (e.name !== 'ExitStatus') throw e; resolve(); }
  });
}

// a file stream with its own position/flags (FSStream keeps them in a `shared` object)
const cloneStream = (s) => { if (!s) return s; const c = Object.assign(Object.create(Object.getPrototypeOf(s)), s); c.shared = Object.assign({}, s.shared); return c; };
const CH = 1 << 12;   // as texworker.js: 4 KB chunks, stored once per content hash
const BYH = new Map();
let prevChunks = null, uniq = 0;
const eq = (a, b) => { const x = new BigUint64Array(a.buffer, a.byteOffset, a.length >> 3), y = new BigUint64Array(b.buffer, b.byteOffset, b.length >> 3); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false; return true; };
let prevHash = null;
function snapshot(M, data) {
  const H = M.HEAPU8, n = Math.ceil(H.length / CH), chunks = new Array(n);
  const hp = M._gtx_chunk_hashes(CH, H.length) >>> 0;
  const hs = new BigUint64Array(M.HEAPU8.buffer, hp, n).slice();
  for (let i = 0; i < n; i++) {
    const p = prevChunks && prevChunks[i];
    if (p && prevHash[i] === hs[i] && p.length === Math.min(CH, H.length - i * CH)) chunks[i] = p;
    else {
      const full = (i + 1) * CH <= H.length, d = full && BYH.get(hs[i]);
      if (d) chunks[i] = d;
      else { chunks[i] = H.slice(i * CH, Math.min(H.length, (i + 1) * CH)); uniq++; if (full) BYH.set(hs[i], chunks[i]); }
    }
  }
  prevHash = hs;
  prevChunks = chunks;
  return {
    chunks, hashes: hs, size: H.length, data, reads: M.UTF8ToString(M._gtx_reads()).split('\n').filter(Boolean).map(l => { const t = l.indexOf('\t'); return [l.slice(t + 1), +l.slice(0, t)]; }),
    streams: M.FS.streams.map(cloneStream),
    outs: Object.fromEntries(OUTS.map(f => { try { return [f, M.FS.readFile(DOC + '/' + f)]; } catch (e) { return [f, null]; } })),
  };
}
function restore(M, S, setData) {
  if (M.HEAPU8.length < S.size) throw new Error('memory shrank?');
  // only the chunks that differ from memory now (as texworker.js)
  const now = new BigUint64Array(M.HEAPU8.buffer, M._gtx_chunk_hashes(CH, S.size) >>> 0, S.chunks.length).slice();
  S.chunks.forEach((c, i) => { if (now[i] !== S.hashes[i]) M.HEAPU8.set(c, i * CH); });
  M.FS.streams.length = 0; S.streams.forEach((s, i) => { M.FS.streams[i] = cloneStream(s); });
  for (const [f, c] of Object.entries(S.outs)) if (c) M.FS.writeFile(DOC + '/' + f, c);
  setData(S.data);
}


const WORDS = process.argv.slice(3);
const src0 = fs.readFileSync(DOC + '/main.tex');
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
const HINTS = 'main.tex ' + hintsOf(src0).join(' ');
const M = await engine({GTX_HINTS: HINTS});
const snaps = {};
let seq = 0;
let t0 = performance.now();
let ckms = 0;
await run(M, (pages, wakeUp, getData) => { const t = performance.now(); const k = seq++; snaps[k] = {S: snapshot(M, getData()), wakeUp, pages}; ckms += performance.now() - t; wakeUp(0); });
const cold = performance.now() - t0, n0 = M.pages, h0 = hashes(M, n0);
const orig = M.FS.readFile(DOC + '/main.tex');
console.log(`cold run: ${n0} pages in ${Math.round(cold)} ms; ${seq} checkpoints (${seq - n0} hints), ${Math.round(ckms)} ms taking them; memory ${Math.round(snaps[0].S.size / 1e6)} MB, unique chunks ${Math.round(uniq * CH / 1e6)} MB`);
const prefix = (a, b) => { let i = 0; const n = Math.min(a.length, b.length); while (i < n && a[i] === b[i]) i++; return i; };
const abs = (p) => p.startsWith('/') ? p : DOC + '/' + p.replace(/^\.\//, '');
for (const word of WORDS) {
  const src = new TextDecoder().decode(orig);
  const i = src.indexOf(word); if (i < 0) { console.log('no', word); continue; }
  const edited = new TextEncoder().encode(src.slice(0, i + word.length) + 'XYZ' + src.slice(i + word.length));
  // reference: a cold run of the edited text
  const M2 = await engine();
  M2.FS.writeFile(DOC + '/main.tex', edited);
  let t1 = performance.now();
  await run(M2, (p, wakeUp) => wakeUp(0));
  const cold2 = performance.now() - t1, h2 = hashes(M2, M2.pages);
  const first = h2.findIndex((h, k) => h !== h0[k]) + 1;
  // the latest checkpoint whose inputs are unchanged as far as it had read them
  const ok = (S) => S.reads.every(([p, pos]) => abs(p) !== DOC + '/main.tex' || prefix(orig, edited) >= pos);
  const ks = Object.keys(snaps).map(Number).filter(k => ok(snaps[k].S)).sort((a, b) => b - a);
  const k = ks.length ? ks[0] : null;
  if (k === null) { console.log(`${word}: no valid checkpoint (first changed page ${first})`); continue; }
  const ck = snaps[k], kp = ck.pages;
  M.FS.writeFile(DOC + '/main.tex', edited);
  t1 = performance.now();
  let tFirst = null, tEdit = null;
  await new Promise((resolve) => {
    M.gtxDone = () => resolve();
    M.gtxPage = (n) => { M.pages = n; const t = performance.now() - t1; if (tFirst === null) tFirst = t; if (n === first) tEdit = t; };
    M.gtxCheckpoint = (pages, wakeUp) => setTimeout(() => wakeUp(0), 0);
    restore(M, ck.S, (d) => M.setAsyncData(d));
    ck.wakeUp(1);
  });
  const tEnd = performance.now() - t1;
  const h3 = hashes(M, M.pages);
  const same = JSON.stringify(h3) === JSON.stringify(h2);
  console.log(`${word}: edit on page ${first}; resumed from checkpoint ${k} (after page ${kp}): page ${first} in ${Math.round(tEdit)} ms (first page ${Math.round(tFirst)} ms), end ${Math.round(tEnd)} ms vs cold ${Math.round(cold2)} ms; identical: ${same}` + (same ? '' : ' ' + h3.map((h, j) => h === h2[j] ? '.' : 'X').join('')));
  // back to the original for the next edit (the snapshots are of the original's run)
  M.FS.writeFile(DOC + '/main.tex', orig);
}
process.exit(0);
