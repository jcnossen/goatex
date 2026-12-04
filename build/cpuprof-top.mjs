// Self and total time per function of a V8 .cpuprofile (node --cpu-prof, or wasm-bench RPROF=):
// node build/cpuprof-top.mjs <file.cpuprofile> [n]
import fs from 'fs';
const P = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const N = +(process.argv[3] || 40);
const byId = new Map(P.nodes.map(n => [n.id, n]));
const self = new Map(), parent = new Map();
for (const n of P.nodes) for (const c of n.children || []) parent.set(c, n.id);
const dt = P.timeDeltas, cnt = new Map();
for (let i = 0; i < P.samples.length; i++) cnt.set(P.samples[i], (cnt.get(P.samples[i]) || 0) + (dt[i + 1] ?? dt[i] ?? 0));
let total = 0;
const tot = new Map();
for (const [id, t] of cnt) {
  total += t;
  const n = byId.get(id), name = n.callFrame.functionName || '(anon)';
  self.set(name, (self.get(name) || 0) + t);
  const seen = new Set();
  for (let x = id; x !== undefined; x = parent.get(x)) {
    const nm = byId.get(x).callFrame.functionName || '(anon)';
    if (seen.has(nm)) continue; seen.add(nm);
    tot.set(nm, (tot.get(nm) || 0) + t);
  }
}
console.log('total ms', (total / 1000).toFixed(1));
for (const [nm, t] of [...self].sort((a, b) => b[1] - a[1]).slice(0, N))
  console.log((t / 1000).toFixed(1).padStart(9), (100 * t / total).toFixed(1).padStart(5) + '%', ((tot.get(nm) || 0) / 1000).toFixed(1).padStart(9), nm);
// (CALLERS=<name>: the call paths into that function, by time)
if (process.env.CALLERS) {
  const paths = new Map();
  for (const [id, t] of cnt) {
    const chain = [];
    for (let x = id; x !== undefined; x = parent.get(x)) chain.push(byId.get(x).callFrame.functionName || '(anon)');
    const i = chain.indexOf(process.env.CALLERS); if (i < 0) continue;
    const key = chain.slice(i, i + +(process.env.DEPTH || 8)).join(' < ');
    paths.set(key, (paths.get(key) || 0) + t);
  }
  for (const [k, t] of [...paths].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log((t / 1000).toFixed(1).padStart(8), k);
}
// (UNDER=<name>: self time of the functions called (at any depth) under that function)
if (process.env.UNDER) {
  const leaf = new Map();
  for (const [id, t] of cnt) {
    let inside = false;
    for (let x = id; x !== undefined; x = parent.get(x)) if ((byId.get(x).callFrame.functionName || '') === process.env.UNDER) { inside = true; break; }
    if (!inside) continue;
    const nm = byId.get(id).callFrame.functionName || '(anon)';
    leaf.set(nm, (leaf.get(nm) || 0) + t);
  }
  for (const [k, t] of [...leaf].sort((a, b) => b[1] - a[1]).slice(0, 20)) console.log((t / 1000).toFixed(1).padStart(8), k);
}
// (ROOTS=<name>: time in that function by its nearest caller that is not itself, and that one's caller)
if (process.env.ROOTS) {
  const m = new Map();
  for (const [id, t] of cnt) {
    const chain = [];
    for (let x = id; x !== undefined; x = parent.get(x)) chain.push(byId.get(x).callFrame.functionName || '(anon)');
    const i = chain.indexOf(process.env.ROOTS); if (i < 0) continue;
    let j = i; while (j < chain.length && chain[j] === process.env.ROOTS) j++;
    const key = chain.slice(j, j + 3).join(' < ');
    m.set(key, (m.get(key) || 0) + t);
  }
  for (const [k, t] of [...m].sort((a, b) => b[1] - a[1]).slice(0, 10)) console.log((t / 1000).toFixed(1).padStart(8), k);
}
