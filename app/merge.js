// merge.js -- three-way merge of texts (word level), for edits made here while the server's copy
// changed elsewhere: merge3(base, mine, theirs) -> merged text, or null when the two sets of
// changes touch (then the person chooses).
(function () {
  const tokens = (s) => s.match(/\S+\s*|\s+/g) || [];

  // Myers' diff of token arrays: hunks {a0, a1, b0, b1} (a[a0:a1] -> b[b0:b1]); null if too different
  function diff(a, b, maxD = 3000) {
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let e = 0;
    while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
    const A = a.slice(s, a.length - e), B = b.slice(s, b.length - e);
    const n = A.length, m = B.length, off = n + m + 1;
    const trace = [];
    let v = new Int32Array(2 * off + 2), found = -1;
    for (let d = 0; d <= Math.min(maxD, n + m); d++) {
      trace.push(v.slice(off - d - 1, off + d + 2));
      for (let k = -d; k <= d; k += 2) {
        let x = (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) ? v[off + k + 1] : v[off + k - 1] + 1;
        let y = x - k;
        while (x < n && y < m && A[x] === B[y]) { x++; y++; }
        v[off + k] = x;
        if (x >= n && y >= m) { found = d; break; }
      }
      if (found >= 0) break;
    }
    if (found < 0) return null;
    // back through the trace: the edit script as (x, y) steps
    const ops = [];   // [kind, x, y]: 'd' deletes A[x], 'i' inserts B[y]
    let x = n, y = m;
    for (let d = found; d > 0; d--) {
      const vv = trace[d], at = (k) => vv[k + d + 1];
      const k = x - y;
      const prevK = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
      const px = at(prevK), py = px - prevK;
      while (x > px && y > py && x - 1 >= 0 && y - 1 >= 0 && A[x - 1] === B[y - 1] && x - y === k) { x--; y--; }
      if (prevK === k + 1) ops.push(['i', px, py]); else ops.push(['d', px, py]);
      x = px; y = py;
    }
    ops.reverse();
    // group adjacent steps into hunks (in a's and b's coordinates)
    const hunks = [];
    for (const [kind, ox, oy] of ops) {
      const a0 = ox + s, b0 = oy + s;
      const last = hunks[hunks.length - 1];
      const h = kind === 'd' ? {a0, a1: a0 + 1, b0, b1: b0} : {a0, a1: a0, b0, b1: b0 + 1};
      if (last && last.a1 === h.a0 && last.b1 === h.b0) { last.a1 = h.a1; last.b1 = h.b1; } else hunks.push(h);
    }
    return hunks;
  }

  function merge3(base, mine, theirs) {
    if (mine === theirs) return mine;
    if (base === mine) return theirs;
    if (base === theirs) return mine;
    const B = tokens(base), M = tokens(mine), T = tokens(theirs);
    const hm = diff(B, M), ht = diff(B, T);
    if (!hm || !ht) return null;
    // changes that touch (overlap, or meet without an unchanged token between): not merged
    for (const x of hm) for (const y of ht) if (x.a0 <= y.a1 && y.a0 <= x.a1) return null;
    const all = hm.map((h) => [h, M]).concat(ht.map((h) => [h, T])).sort((p, q) => p[0].a0 - q[0].a0);
    let out = '', i = 0;
    for (const [h, src] of all) { out += B.slice(i, h.a0).join('') + src.slice(h.b0, h.b1).join(''); i = h.a1; }
    return out + B.slice(i).join('');
  }
  self.merge3 = merge3;
})();
