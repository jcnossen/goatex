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

  // page pg as a PNG W pixels wide (base64): its glyphs, rules and figures, as drawPage draws them (here
  // without the glyph atlas: one page, any size)
  async function pagePng(pg, W) {
    W = Math.max(400, Math.min(2000, W | 0));
    const s = W / pg.w, H = Math.round(pg.h * s);
    // (its figures loaded first; getPage has its fonts)
    const imgs = pg.ops.filter(op => op.t === 'i').map(op => image(op));
    await Promise.all(imgs.map(img => img.complete ? null : new Promise(r => {
      img.addEventListener('load', r, {once: true}); img.addEventListener('error', r, {once: true}); setTimeout(r, 8000);
    })));
    const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    let col = null, missing = 0;
    const base = (m) => m ? ctx.setTransform(s * m[0], s * m[1], s * m[2], s * m[3], s * m[4], s * m[5]) : ctx.setTransform(s, 0, 0, s, 0, 0);
    const paint = (c) => { if (c !== col) { col = c; ctx.fillStyle = c || '#000'; } };
    for (const op of pg.ops) {
      if (op.t === 'g') {
        const fd = pg.fonts[op.f]; if (!fd || !fd.font) continue;
        const path = path2d(fd, op.c); if (!path) continue;
        paint(op.col);
        const k = fd.size * fd.font.m;
        if (op.m) { base(op.m); ctx.transform(k * fd.xs, 0, k * fd.slant, -k, op.h, op.v); }
        else ctx.setTransform(s * k * fd.xs, 0, s * k * fd.slant, -s * k, op.h * s, op.v * s);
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

  window.GTXAgent = {pagePng};
  loop();
})();
