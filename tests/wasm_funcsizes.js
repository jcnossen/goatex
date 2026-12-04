// Print the largest function bodies in a .wasm file (bytes), with names from
// the "name" section when present.  usage: node wasm_funcsizes.js file.wasm [n]
const fs = require('fs');
const b = fs.readFileSync(process.argv[2]);
const top = +(process.argv[3] || 8);
let p = 8;
function leb() { let r = 0, s = 0, x; do { x = b[p++]; r |= (x & 127) << s; s += 7; } while (x & 128); return r >>> 0; }
let nimports = 0, bodies = [], names = {};
while (p < b.length) {
  const id = b[p++], size = leb(), end = p + size;
  if (id === 2) {                       // imports: count function imports
    let n = leb();
    for (let i = 0; i < n; i++) {
      p += leb(); p += leb();            // module, field
      const kind = b[p++];
      if (kind === 0) { leb(); nimports++; }
      else if (kind === 1) { p++; const f = b[p++]; leb(); if (f & 1) leb(); }
      else if (kind === 2) { const f = b[p++]; leb(); if (f & 1) leb(); }
      else if (kind === 3) { p += 2; }
      else if (kind === 4) { p++; leb(); }
    }
  } else if (id === 10) {               // code
    let n = leb();
    for (let i = 0; i < n; i++) { const s = leb(); bodies.push([nimports + i, s]); p += s; }
  } else if (id === 0) {                // custom: look for "name"
    const nl = leb(); const nm = b.slice(p, p + nl).toString(); p += nl;
    if (nm === 'name') {
      while (p < end) {
        const sub = b[p++], ss = leb(), se = p + ss;
        if (sub === 1) { let n = leb(); for (let i = 0; i < n; i++) { const idx = leb(); const l = leb(); names[idx] = b.slice(p, p + l).toString(); p += l; } }
        p = se;
      }
    }
  }
  p = end;
}
bodies.sort((x, y) => y[1] - x[1]);
const total = bodies.reduce((a, x) => a + x[1], 0);
console.log(`${bodies.length} functions, ${total} code bytes`);
for (const [i, s] of bodies.slice(0, top)) console.log(`${s}\t${names[i] || 'func' + i}`);
