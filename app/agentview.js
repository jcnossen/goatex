// Claude (the connector, /mcp) asks to see a page: this tab draws it, from the pages it has (TeX runs
// in the browser), and sends the PNG back through the server, which draws nothing. Only a tab with the
// project's document open answers; the server gives each request to one tab.
(function () {
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  async function loop() {
    for (;;) {
      if (typeof S === 'undefined' || typeof PV === 'undefined' || !S.repo || !S.doc || !PV.pages) {
        await sleep(3000); continue;
      }
      // (the tab's project and document when asking: it answers only while it still shows them)
      const repo = S.repo, doc = S.doc, t0 = performance.now();
      let r = null;
      try { r = await api('/api/agent/draws', {repo, wait: 1}); } catch (e) { r = null; }
      if (!r || !r.ok) { await sleep(r && r.status === 401 ? 60000 : 5000); continue; }
      if (r.d && r.d.id) await answer(r.d, repo, doc);
      else if (performance.now() - t0 < 1000) await sleep(2000);   // (an answer at once: never a busy loop)
    }
  }

  async function answer(q, repo, doc) {
    const reply = (b) => api('/api/agent/draw', Object.assign({id: q.id, pages: PV.pages, doc}, b)).catch(() => null);
    const same = () => S.repo === repo && S.doc === doc && PV.of === repo + ':' + doc;
    try {
      if (!same()) return reply({error: 'The editor tab switched to another document meanwhile: try again.'});
      if (q.file && q.file !== doc) return reply({error: `The editor shows ${doc}, not ${q.file}.`});
      if (q.kind === 'figure') {
        const out = await answerFigure(q);
        if (!same()) return reply({error: 'The editor tab switched to another document meanwhile: try again.'});
        return reply(out);
      }
      // (TeX may still be on its way to that page: a few seconds for it)
      for (let i = 0; i < 12 && !(PV.pages >= q.page && PV.hashes[q.page]); i++) await sleep(250);
      if (!(q.page >= 1 && q.page <= PV.pages && PV.hashes[q.page])) return reply({error: `The document has ${PV.pages} pages.`});
      const pg = await getPage(PV.hashes[q.page]);
      if (!pg) return reply({error: 'The page is not ready yet: try again in a moment.'});
      const out = await pagePng(pg, q.width || 1100);
      if (!same()) return reply({error: 'The editor tab switched to another document meanwhile: try again.'});
      return reply(out);
    } catch (e) {
      return reply({error: 'Drawing the page failed: ' + ((e && e.message) || e)});
    }
  }

  function normImgPath(p) {
    return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.(png|jpe?g|pdf|eps|svg|webp|gif)$/i, '').toLowerCase();
  }

  function opBBox(op) {
    const x0 = op.h, y0 = op.v - op.ht, x1 = op.h + op.w, y1 = op.v;
    if (!op.m) return {x0, y0, x1, y1};
    const m = op.m;
    const pts = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
    return {
      x0: Math.min(...pts.map(p => p[0])), y0: Math.min(...pts.map(p => p[1])),
      x1: Math.max(...pts.map(p => p[0])), y1: Math.max(...pts.map(p => p[1])),
    };
  }

  function unionBox(a, b) {
    if (!a) return b ? Object.assign({}, b) : null;
    if (!b) return a;
    return {x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1)};
  }

  function pageLines(pg) {
    const ws = typeof pageWords === 'function' ? pageWords(pg) : [];
    const byLine = new Map();
    for (const w of ws) {
      let L = byLine.get(w.line);
      if (!L) { L = {line: w.line, x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1, words: []}; byLine.set(w.line, L); }
      else { L.x0 = Math.min(L.x0, w.x0); L.y0 = Math.min(L.y0, w.y0); L.x1 = Math.max(L.x1, w.x1); L.y1 = Math.max(L.y1, w.y1); }
      L.words.push(w.text || '');
    }
    return [...byLine.values()].map(L => Object.assign(L, {text: L.words.join(' ').trim()})).sort((a, b) => a.y0 - b.y0);
  }

  function includeCaptionLines(pg, box, captionHint) {
    const lines = pageLines(pg);
    if (!lines.length || !box) return box;
    const pt = 65536;
    const capRe = /^(?:Figure|Fig\.?)\s*\d+/i;
    const hint = (captionHint || '').replace(/\\[A-Za-z@]+\*?\{?|\}/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 40);
    // Look for a caption starting just below (or just above) the figure box
    let startIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const L = lines[i];
      const below = L.y0 >= box.y1 - 8 * pt && L.y0 <= box.y1 + 90 * pt;
      const above = L.y1 <= box.y0 + 8 * pt && L.y1 >= box.y0 - 45 * pt;
      if (!below && !above) continue;
      if (capRe.test(L.text) || (hint && hint.length >= 8 && L.text.toLowerCase().includes(hint.slice(0, 20)))) {
        startIdx = i; break;
      }
    }
    if (startIdx < 0) return box;
    let out = unionBox(box, lines[startIdx]);
    let prev = lines[startIdx];
    for (let j = startIdx + 1; j < lines.length; j++) {
      const L = lines[j];
      const lh = Math.max(10 * pt, prev.y1 - prev.y0);
      if (L.y0 - prev.y1 > lh * 1.45) break;
      out = unionBox(out, L);
      prev = L;
    }
    return out;
  }

  async function findFigureOnPages(q) {
    for (let i = 0; i < 12 && !PV.pages; i++) await sleep(250);
    if (!PV.pages) return null;
    const fig = q.figure || {};
    const wantPaths = (fig.image_paths && fig.image_paths.length ? fig.image_paths : (fig.path ? [fig.path] : (q.path ? [q.path] : []))).map(normImgPath).filter(Boolean);
    const wantIndex = Number(fig.figure_index || q.figure_index || 0);
    const wantPage = Number(q.page || 0);
    const captionHint = String(fig.caption || '');
    const capKey = captionHint.replace(/\\[A-Za-z@]+\*?\{?|\}/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase().slice(0, 32);

    const pagesToCheck = wantPage >= 1 && wantPage <= PV.pages ? [wantPage] : Array.from({length: PV.pages}, (_, i) => i + 1);
    const allImageClusters = [];

    for (const p of pagesToCheck) {
      for (let i = 0; i < 8 && !PV.hashes[p]; i++) await sleep(200);
      if (!PV.hashes[p]) continue;
      const pg = await getPage(PV.hashes[p]);
      if (!pg) continue;
      const imgOps = pg.ops.filter(op => op.t === 'i');
      // 1. Match by image path(s)
      if (wantPaths.length) {
        const hits = imgOps.filter(op => {
          const np = normImgPath(op.path);
          return wantPaths.some(wp => np === wp || np.endsWith('/' + wp) || wp.endsWith('/' + np));
        });
        if (hits.length) {
          let box = null;
          for (const h of hits) box = unionBox(box, opBBox(h));
          box = includeCaptionLines(pg, box, captionHint);
          return {p, pg, box};
        }
      }
      // 2. Match by caption text on page (covers TikZ / vector figures without external images too)
      if (capKey.length >= 6) {
        const lines = pageLines(pg);
        const ci = lines.findIndex(L => L.text.toLowerCase().includes(capKey.slice(0, Math.min(24, capKey.length))));
        if (ci >= 0) {
          let box = {x0: lines[ci].x0, y0: lines[ci].y0, x1: lines[ci].x1, y1: lines[ci].y1};
          // Include continuation lines of caption
          let prev = lines[ci];
          for (let j = ci + 1; j < lines.length; j++) {
            const lh = Math.max(10 * 65536, prev.y1 - prev.y0);
            if (lines[j].y0 - prev.y1 > lh * 1.45) break;
            box = unionBox(box, lines[j]); prev = lines[j];
          }
          // Include nearby images or rules immediately above the caption
          const aboveLimit = Math.max(0, box.y0 - 450 * 65536);
          for (const op of pg.ops) {
            if (op.t === 'i' || op.t === 'r') {
              const ob = opBBox(op);
              if (ob.y1 <= box.y0 + 12 * 65536 && ob.y0 >= aboveLimit) box = unionBox(box, ob);
            }
          }
          return {p, pg, box};
        }
      }
      // 3. Collect image ops for figure_index fallback
      for (const op of imgOps) {
        allImageClusters.push({p, pg, box: includeCaptionLines(pg, opBBox(op), captionHint)});
      }
    }
    if (wantIndex >= 1 && wantIndex <= allImageClusters.length) {
      return allImageClusters[wantIndex - 1];
    }
    if (wantPage >= 1 && allImageClusters.length) {
      return allImageClusters[0];
    }
    return null;
  }

  async function answerFigure(q) {
    const hit = await findFigureOnPages(q);
    if (!hit) return {error: 'Figure not found on the rendered pages.'};
    const pt = 65536, pad = 14 * pt;
    const crop = {
      x0: Math.max(0, hit.box.x0 - pad),
      y0: Math.max(0, hit.box.y0 - pad),
      x1: Math.min(hit.pg.w, hit.box.x1 + pad),
      y1: Math.min(hit.pg.h, hit.box.y1 + pad),
    };
    const out = await pagePng(hit.pg, q.width || 1100, crop);
    if (out.error) return out;
    return Object.assign(out, {
      page: hit.p,
      bbox: {
        x0: +(crop.x0 / pt).toFixed(1), y0: +(crop.y0 / pt).toFixed(1),
        x1: +(crop.x1 / pt).toFixed(1), y1: +(crop.y1 / pt).toFixed(1),
      },
    });
  }

  // page pg (or crop rect {x0, y0, x1, y1} in sp) as a PNG W pixels wide (base64): its glyphs, rules
  // and figures, as drawPage draws them (here without the glyph atlas: one page or figure, any size)
  async function pagePng(pg, W, crop) {
    W = Math.max(300, Math.min(2000, W | 0));
    const x0 = crop ? crop.x0 : 0, y0 = crop ? crop.y0 : 0;
    const cw = Math.max(1, crop ? (crop.x1 - crop.x0) : pg.w);
    const ch = Math.max(1, crop ? (crop.y1 - crop.y0) : pg.h);
    const s = W / cw, H = Math.max(1, Math.round(ch * s));
    // (its figures loaded first; getPage has its fonts)
    const imgs = pg.ops.filter(op => op.t === 'i').map(op => image(op));
    await Promise.all(imgs.map(img => img.complete ? null : new Promise(r => {
      img.addEventListener('load', r, {once: true}); img.addEventListener('error', r, {once: true}); setTimeout(r, 8000);
    })));
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    let col = null, missing = 0;
    const base = (m) => m
      ? ctx.setTransform(s * m[0], s * m[1], s * m[2], s * m[3], (m[4] - x0) * s, (m[5] - y0) * s)
      : ctx.setTransform(s, 0, 0, s, -x0 * s, -y0 * s);
    const paint = (c) => { if (c !== col) { col = c; ctx.fillStyle = c || '#000'; } };
    for (const op of pg.ops) {
      if (op.t === 'g') {
        const fd = pg.fonts[op.f]; if (!fd || !fd.font) continue;
        const path = path2d(fd, op.c); if (!path) continue;
        paint(op.col);
        const k = fd.size * fd.font.m;
        if (op.m) { base(op.m); ctx.transform(k * fd.xs, 0, k * fd.slant, -k, op.h, op.v); }
        else ctx.setTransform(s * k * fd.xs, 0, s * k * fd.slant, -s * k, (op.h - x0) * s, (op.v - y0) * s);
        ctx.fill(path);
      } else if (op.t === 'r') {
        paint(op.col); base(op.m);
        ctx.fillRect(op.h, op.v - op.ht, Math.max(op.w, 0.6 / s), Math.max(op.ht, 0.6 / s));
      } else if (op.t === 'i') {
        base(op.m);
        const img = image(op);
        if (img && img.complete && img.naturalWidth) ctx.drawImage(img, op.h, op.v - op.ht, op.w, op.ht);
        else { missing++; ctx.fillStyle = '#f2f2f2'; ctx.fillRect(op.h, op.v - op.ht, op.w, op.ht); col = null; }   // (as drawPage)
      }
    }
    const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
    if (!blob) return {error: `The page is too large to draw ${W} px wide: ask for a smaller width.`};
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return {png: btoa(bin), missing};
  }

  window.GTXAgent = {pagePng, answerFigure};
  loop();
})();
