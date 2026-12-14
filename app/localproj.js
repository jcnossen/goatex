// localproj.js -- projects kept in the browser only: no sign-in, nothing stored on the server.
//
// A project's files live in IndexedDB ('gtx-local': a record per project, a record per file, its bytes
// as they came: text and figures alike). TeX runs in the browser (texworker.js) on those files; the
// server gives only TeX Live (the engine, the TeX tree's files, fonts: app.py, local_manifest). The
// editor treats such a project as a repository named "local:<id>" (#repo=local:<id>&file=main.tex):
// the requests it would make of the server for one (open, read and save a file, open the document)
// are answered here (LP.api, called by index.html's api()); git, the server's TeX and agents do not
// apply.
//
// Start page (index.html showRepos -> LP.homeHtml/bindHome): "New paper" (from a small built-in
// template), "Import repository" (GitHub/GitLab: signed in), and a drop area for files, folders or an
// archive (.zip, .tar, .tar.gz: unpacked here). A project downloads as a .zip, its PDF is made in the
// browser (pdfworker.js). Each project's size is kept (project.files: path -> bytes), so storage
// used is known per project.
const LP = {
  cur: null,   // the open project: {id, rec, files: Map(path -> Uint8Array)}
  is(repo) { return typeof repo === 'string' && repo.startsWith('local:'); },
  idOf(repo) { return repo.slice(6); },
};
const LP_TE = new TextEncoder(), LP_TD = new TextDecoder();
// TextDecoder strips the UTF-8 BOM from imported sources. Restore it on save.
function lpTextBytes(text, previous) {
  const hasBOM = previous?.[0] === 0xef && previous[1] === 0xbb && previous[2] === 0xbf;
  return LP_TE.encode(hasBOM ? '\uFEFF' + text : text);
}

// ---------- storage (IndexedDB) ----------
LP.db = function () {
  if (LP._db) return LP._db;
  return LP._db = new Promise((res, rej) => {
    const r = indexedDB.open('gtx-local', 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', {keyPath: 'id'});
      if (!db.objectStoreNames.contains('files')) db.createObjectStore('files');   // key [id, path] -> Uint8Array
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => { LP._db = null; rej(r.error); };
  });
};
const lpReq = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const lpDone = (tx) => new Promise((res, rej) => { tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('aborted')); });
const lpRange = (id) => IDBKeyRange.bound([id, ''], [id, '￿']);
LP.size = (rec) => Object.values(rec.files || {}).reduce((a, b) => a + b, 0);

LP.list = async function () {
  const db = await LP.db();
  const all = await lpReq(db.transaction('projects').objectStore('projects').getAll());
  return all.sort((a, b) => b.modified - a.modified);
};
LP.get = async function (id) {
  const db = await LP.db();
  return lpReq(db.transaction('projects').objectStore('projects').get(id));
};
// a new project from [{path, data: Uint8Array}]; its id
LP.create = async function (name, files) {
  const db = await LP.db();
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const rec = {id, name: name || 'Untitled', created: Date.now(), modified: Date.now(), files: {}, tree: [], missing: []};
  const tx = db.transaction(['projects', 'files'], 'readwrite');
  for (const f of files) { tx.objectStore('files').put(f.data, [id, f.path]); rec.files[f.path] = f.data.length; }
  tx.objectStore('projects').put(rec);
  await lpDone(tx);
  return id;
};
LP.readAll = async function (id) {
  const db = await LP.db();
  const st = db.transaction('files').objectStore('files');
  const [keys, vals] = await Promise.all([lpReq(st.getAllKeys(lpRange(id))), lpReq(st.getAll(lpRange(id)))]);
  return new Map(keys.map((k, i) => [k[1], vals[i]]));
};
// one file's bytes as stored now (not LP.cur's copy: another tab may have written it since)
LP.readFile = async function (id, path) {
  const db = await LP.db();
  return lpReq(db.transaction('files').objectStore('files').get([id, path]));
};
// (the project is not there: deleted, here or in another tab)
const lpGone = () => Object.assign(new Error('This project is no longer in this browser (it was deleted).'), {gone: true});
const lpSame = (a, b) => { if (!a || !b) return !a && !b; if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
// write files (path -> Uint8Array; null: delete) into project id
// (expect: [path, the bytes it had when read]: false, nothing written, when it has other bytes now)
LP.write = async function (id, changes, expect, checks = []) {
  const db = await LP.db();
  const tx = db.transaction(['projects', 'files'], 'readwrite');
  const rec = await lpReq(tx.objectStore('projects').get(id));
  if (!rec) throw lpGone();
  for (const [path, bytes] of expect ? [expect, ...checks] : checks) {
    if (!lpSame(await lpReq(tx.objectStore('files').get([id, path])), bytes)) { tx.abort(); return false; }
  }
  for (const [path, data] of changes) {
    if (data === null) { tx.objectStore('files').delete([id, path]); delete rec.files[path]; }
    else { tx.objectStore('files').put(data, [id, path]); rec.files[path] = data.length; }
  }
  rec.modified = Date.now();
  tx.objectStore('projects').put(rec);
  await lpDone(tx);
  // (the open project's copy only once stored: a write that failed, e.g. storage full, changes nothing)
  if (LP.cur && LP.cur.id === id) {
    for (const [path, data] of changes) { if (data === null) LP.cur.files.delete(path); else LP.cur.files.set(path, data); }
    LP.cur.rec = rec;
  }
  return rec;
};
LP.update = async function (id, fn) {
  const db = await LP.db();
  const tx = db.transaction('projects', 'readwrite');
  const rec = await lpReq(tx.objectStore('projects').get(id));
  if (!rec) return null;
  fn(rec);
  tx.objectStore('projects').put(rec);
  await lpDone(tx);
  if (LP.cur && LP.cur.id === id) LP.cur.rec = rec;
  return rec;
};
LP.remove = async function (id) {
  const db = await LP.db();
  const tx = db.transaction(['projects', 'files'], 'readwrite');
  tx.objectStore('projects').delete(id);
  tx.objectStore('files').delete(lpRange(id));
  await lpDone(tx);
  if (LP.cur && LP.cur.id === id) LP.cur = null;
  // (its text not saved yet, and the copies kept of it: nothing to save them to now)
  const repo = 'local:' + id;
  if (typeof LT !== 'undefined' && LT.unsaved && LT.unsaved.repo === repo) { clearTimeout(LT.saveT); LT.unsaved = null; LT.backupDirty = false; }
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k && ['gtxUnsaved:', 'gtxUnsavedBase:', 'gtxConflict:'].some((p) => k.startsWith(p + repo + ':'))) localStorage.removeItem(k);
    }
  } catch (e) { /* */ }
  // (and TeX's checkpoints of it, texworker.js: keys "<repo>|..." in its own database)
  try {
    const r = indexedDB.open('gtx-tex');
    const tdb = await lpReq(r);
    const names = ['snaps', 'packs'].filter((n) => tdb.objectStoreNames.contains(n));
    if (names.length) {
      const t2 = tdb.transaction(names, 'readwrite');
      for (const n of names) t2.objectStore(n).delete(IDBKeyRange.bound('local:' + id + '|', 'local:' + id + '|￿'));
      await lpDone(t2);
    }
    tdb.close();
  } catch (e) { /* (none kept) */ }
};

// ---------- the editor's requests for a local project (index.html api()) ----------
LP.handles = function (url, body) {
  if (body && typeof body === 'object' && LP.is(body.repo)) return true;
  const i = url.indexOf('?');
  return i >= 0 && LP.is(new URLSearchParams(url.slice(i + 1)).get('repo'));
};
LP.mains = function (files) {
  const out = [];
  for (const [p, d] of files) if (/\.tex$/i.test(p) && d.length < (8 << 20) && /^[ \t]*\\documentclass/m.test(LP_TD.decode(d.subarray(0, 1 << 16)))) out.push(p);
  // (main.tex first, then the shallowest)
  return out.sort((a, b) => (/(^|\/)main\.tex$/i.test(b) - /(^|\/)main\.tex$/i.test(a)) || (a.split('/').length - b.split('/').length) || a.localeCompare(b));
};
LP.api = async function (url, body) {
  const ok = (d) => ({ok: true, status: 200, d});
  const no = (status, error) => ({ok: false, status, d: {error}});
  const path = url.split('?')[0], qs = new URLSearchParams(url.includes('?') ? url.slice(url.indexOf('?') + 1) : '');
  const repo = (body && body.repo) || qs.get('repo'), id = LP.idOf(repo);
  try {
    if (path === '/api/open') {
      const rec = await LP.get(id);
      if (!rec) return {ok: false, status: 404, d: {gone: true, error: 'This project is not in this browser (projects made without signing in are kept only in the browser that made them).'}};
      const files = await LP.readAll(id);
      LP.cur = {id, rec, files};
      const names = [...files.keys()].sort();
      return ok({full_name: repo, title: rec.name, mains: LP.mains(files), files: names, branch: 'in this browser', host: 'this browser', local: true});
    }
    if (!LP.cur || LP.cur.id !== id) { const r = await LP.api('/api/open', {repo}); if (!r.ok) return r; }
    if (path === '/api/file' && !body) {
      // (as stored now: another tab may have saved it since this one opened the project)
      const p = qs.get('path'), d = (await LP.readFile(id, p)) || LP.cur.files.get(p);
      if (!d) return no(404, 'no such file');
      if (LP.cur && LP.cur.id === id) LP.cur.files.set(p, d);
      const content = LP_TD.decode(d);
      return ok({content, hash: await sha1hex(content)});
    }
    if (path === '/api/file/batch' && body) {
      const checks = [], changes = [], hashes = {};
      for (const {path, base, content} of body.files) {
        const bytes = await LP.readFile(id, path);
        const current = bytes && LP_TD.decode(bytes);
        if (!bytes || (current !== content && await sha1hex(current) !== base))
          return no(409, path + ' changed. Reopen Edit figure to retry.');
        checks.push([path, bytes]); changes.push([path, lpTextBytes(content, bytes)]);
        hashes[path] = await sha1hex(content);
      }
      if (!await LP.write(id, changes, null, checks)) return no(409, 'A linked file changed. Reopen Edit figure to retry.');
      return ok({hashes});
    }
    if (path === '/api/file' && body) {
      // (as the server's save_text: refused with the stored text when it is no longer the one the edits
      // started from -- another tab saved it meanwhile --, unless force: the editor merges, LT.conflict)
      // (the hash: sha1 of the text's UTF-8, as /api/file gives it here and app.py text_hash)
      for (let k = 0; ; k++) {
        const was = await LP.readFile(id, body.path);
        if (body.base && !body.force && was) {
          const cur = LP_TD.decode(was);
          if (cur !== body.content) {
            const hash = await sha1hex(cur);
            if (hash !== body.base) return {ok: false, status: 409, d: {error: 'changed elsewhere', conflict: true, content: cur, hash}};
          }
        }
        // (written only if it still has those bytes: a save from another tab in between is checked again)
        if (await LP.write(id, [[body.path, lpTextBytes(body.content, was)]], [body.path, was])) break;
        if (k >= 5) return no(503, 'the file kept changing (another tab?)');
      }
      return ok({hash: await sha1hex(body.content)});
    }
    if (path === '/api/doc/open') return ok({view: 0, hashes: [], pages: 0, local: true});
    if (path === '/api/doc/cursor') return ok({});
    if (path === '/api/doc/views') {   // (nothing comes from the server: index.html's long poll waits)
      await new Promise((r) => setTimeout(r, 30000));
      return ok({views: [], pages: 0});
    }
  } catch (e) {
    if (e && e.gone) return {ok: false, status: 404, d: {gone: true, error: e.message}};
    if (e && e.name === 'QuotaExceededError') return no(507, 'this browser\'s storage for this site is full (on the start page: download projects as .zip, delete some)');
    return no(500, String(e && e.message || e));
  }
  return no(404, 'not available for a project kept in this browser');
};

// what texworker.js gets: the files relative to the main file's directory, and what it learned before
LP.workerFiles = async function (repo, main) {
  const id = LP.idOf(repo);
  if (!LP.cur || LP.cur.id !== id) await LP.api('/api/open', {repo});
  const dir = main.split('/').slice(0, -1);
  const rel = (p) => {
    const to = p.split('/');
    let k = 0;
    while (k < dir.length && k < to.length - 1 && dir[k] === to[k]) k++;
    return '../'.repeat(dir.length - k) + to.slice(k).join('/');
  };
  const files = [...LP.cur.files].map(([p, d]) => [rel(p), d]);
  // (the files TeX probed for in vain: for the TeX tree they were looked up in (missingVer: texworker.js
  // treeVer), and not for long: a file new in TeX Live is looked up again)
  const rec = LP.cur.rec, fresh = Array.isArray(rec.missing) && rec.missingVer && Date.now() - (rec.missingAt || 0) < LP_MISSING_DAYS * 864e5;
  return {files, tree: rec.tree || [], missing: fresh ? rec.missing : [], missingVer: fresh ? rec.missingVer : null};
};
const LP_MISSING_DAYS = 14;
// the TeX tree's files TeX needed beyond the base set (and those it probed for in vain): next time
// they are there from the start
LP.noteTree = function (repo, m) {
  (LP.noted = LP.noted || []).push([LP.idOf(repo), m]);
  clearTimeout(LP.noteT);
  LP.noteT = setTimeout(() => LP.flushTree(), 1500);
};
// (done once a flush still storing is done too: TeX started again after one -- localtex.js refetch --
// has what that one stores)
LP.flushTree = function () {
  clearTimeout(LP.noteT);
  const all = LP.noted || []; LP.noted = [];
  const ids = [...new Set(all.map((x) => x[0]))];
  return LP.flushing = Promise.all([LP.flushing].concat(ids.map((id) => {
    const ms = all.filter((x) => x[0] === id).map((x) => x[1]);
    return LP.update(id, (rec) => {
      rec.tree = rec.tree || [];
      for (const x of ms) {
        // (a file of a TeX Live updated since: the entry with its new hash in place of the old one)
        if (x.type === 'fetched' && x.tree) rec.tree = rec.tree.filter((t) => t[0] !== x.tree[0]).concat([x.tree]);
        // (one the server no longer has with that hash: dropped; TeX fetches it again if it needs it)
        if (x.type === 'stale' && x.tree) rec.tree = rec.tree.filter((t) => !(t[0] === x.tree[0] && t[1] === x.tree[1]));
        if (x.type === 'missed' && x.ver) {
          // (the list holds for one TeX tree, and for LP_MISSING_DAYS: else started again)
          if (!Array.isArray(rec.missing) || rec.missingVer !== x.ver || !(Date.now() - (rec.missingAt || 0) < LP_MISSING_DAYS * 864e5)) {
            rec.missing = []; rec.missingVer = x.ver; rec.missingAt = Date.now();
          }
          if (!rec.missing.includes(x.key)) rec.missing.push(x.key);
        }
      }
      if (!Array.isArray(rec.missing)) rec.missing = [];
      if (rec.missing.length > 2000) rec.missing = rec.missing.slice(-2000);
    }).catch(() => {});
  })));
};

// a figure for the pages (preview.js image): PNG/JPEG from the project's bytes; a PDF/EPS figure
// cannot be drawn in the browser: a labelled frame in its place (the PDF download has the figure)
LP.imgUrl = function (path, page) {
  const main = (S.doc || S.file || '').split('/').slice(0, -1);
  let p = String(path || '').replace(/^\/doc\//, '').replace(/^\.\//, '');
  const segs = [];
  for (const s of main.concat(p.split('/'))) { if (s === '..') segs.pop(); else if (s && s !== '.') segs.push(s); }
  p = segs.join('/');
  const urls = LP.urls = LP.urls || {};
  const key = p + '|' + page;
  if (urls[key]) return urls[key];
  const d = LP.cur && LP.cur.files.get(p);
  if (d && /\.(png|jpe?g|gif|webp)$/i.test(p)) return urls[key] = URL.createObjectURL(new Blob([d], {type: /\.png$/i.test(p) ? 'image/png' : /\.gif$/i.test(p) ? 'image/gif' : /\.webp$/i.test(p) ? 'image/webp' : 'image/jpeg'}));
  const name = esc(p.split('/').pop());
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300" preserveAspectRatio="none">
    <rect x="1" y="1" width="398" height="298" fill="#f4f4f6" stroke="#b8b8c0" stroke-width="2" stroke-dasharray="8 6"/>
    <text x="200" y="150" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#777">${name}</text></svg>`;
  return urls[key] = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
};

// ---------- zip, tar ----------
const LP_CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function lpCrc32(d) { let c = 0xffffffff; for (let i = 0; i < d.length; i++) c = LP_CRC[(c ^ d[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
// (cap: at most that many bytes out, else the error why -- a small archive that unpacks to gigabytes
// would take the tab down)
async function lpPipe(data, stream, cap = Infinity, why = 'too large') {
  const rd = new Blob([data]).stream().pipeThrough(stream).getReader(), parts = [];
  let n = 0;
  for (;;) {
    const {done, value} = await rd.read();
    if (done) break;
    n += value.length;
    if (n > cap) { rd.cancel().catch(() => {}); throw new Error(why); }
    parts.push(value);
  }
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
// what an archive may unpack to: in all, and per file
const LP_MAX_TOTAL = 1 << 30, LP_MAX_FILE = 256 << 20;
// (the bytes one archive unpacked to so far: an error past those limits)
function lpBudget() {
  const all = `it unpacks to more than ${LP_MAX_TOTAL >> 20} MB: too large to keep in the browser`;
  const one = (name) => `${name}: more than ${LP_MAX_FILE >> 20} MB unpacked, too large to keep in the browser`;
  return {
    left: LP_MAX_TOTAL,
    take(n, name) { if (n > LP_MAX_FILE) throw new Error(one(name)); if ((this.left -= n) < 0) throw new Error(all); },
    async pipe(data, stream, name) {
      const cap = Math.min(LP_MAX_FILE, this.left), out = await lpPipe(data, stream, cap, cap === LP_MAX_FILE ? one(name) : all);
      this.take(out.length, name);
      return out;
    },
  };
}
// names in a zip without the UTF-8 flag: code page 437 (the zip standard's), unless they are valid
// UTF-8 (macOS and others write UTF-8 without setting the flag)
const LP_CP437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';
function lpZipName(b, utf8) {
  if (utf8 || b.every((c) => c < 128)) return LP_TD.decode(b);
  try { return new TextDecoder('utf-8', {fatal: true}).decode(b); } catch (e) { /* not UTF-8 */ }
  let s = '';
  for (const c of b) s += c < 128 ? String.fromCharCode(c) : LP_CP437[c - 128];
  return s;
}

// [{path, data}] of a zip file (stored and deflated entries; directories skipped)
LP.unzip = async function (buf, budget = lpBudget()) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const broken = () => new Error('broken zip file');
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65535); i--) if (v.getUint32(i, true) === 0x06054b50) { e = i; break; }
  if (e < 0) throw new Error('not a zip file (no central directory)');
  const n = v.getUint16(e + 10, true);
  let off = v.getUint32(e + 16, true);
  if (off === 0xffffffff || n === 0xffff) throw new Error('zip64 archives are not supported');
  const out = [];
  for (let k = 0; k < n; k++) {
    if (off + 46 > b.length || v.getUint32(off, true) !== 0x02014b50) throw new Error('broken zip central directory');
    const flags = v.getUint16(off + 8, true), method = v.getUint16(off + 10, true);
    const csize = v.getUint32(off + 20, true), usize = v.getUint32(off + 24, true);
    const nl = v.getUint16(off + 28, true), xl = v.getUint16(off + 30, true), cl = v.getUint16(off + 32, true);
    const lho = v.getUint32(off + 42, true);
    if (off + 46 + nl + xl > b.length) throw broken();
    let name = lpZipName(b.subarray(off + 46, off + 46 + nl), flags & 0x800);
    // (Info-ZIP's Unicode Path extra field: the name in UTF-8, whatever the flag says)
    for (let x = off + 46 + nl, xe = x + xl; x + 4 <= xe;) {
      const id = v.getUint16(x, true), sz = v.getUint16(x + 2, true);
      if (id === 0x7075 && sz > 5 && x + 4 + sz <= xe) name = LP_TD.decode(b.subarray(x + 9, x + 4 + sz));
      x += 4 + sz;
    }
    off += 46 + nl + xl + cl;
    if (name.endsWith('/')) continue;
    if (flags & 1) throw new Error(name + ': encrypted zip entries are not supported');
    if (csize === 0xffffffff || usize === 0xffffffff || lho === 0xffffffff) throw new Error('zip64 archives are not supported');
    if (lho + 30 > b.length || v.getUint32(lho, true) !== 0x04034b50) throw broken();
    const ds = lho + 30 + v.getUint16(lho + 26, true) + v.getUint16(lho + 28, true);
    if (ds + csize > b.length) throw new Error(name + ': the zip file is cut short');
    const raw = b.subarray(ds, ds + csize);
    let data;
    if (method === 0) { budget.take(csize, name); data = raw.slice(); }
    else if (method === 8) data = await budget.pipe(raw, new DecompressionStream('deflate-raw'), name);
    else throw new Error(name + ': unsupported compression method ' + method);
    out.push({path: name.replace(/\\/g, '/'), data});
  }
  return out;
};
// a zip (Blob) of [{path, data}]: text deflated, already compressed files stored
LP.zip = async function (files) {
  const parts = [], central = [];
  let off = 0;
  const now = new Date();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  for (const f of files) {
    const name = LP_TE.encode(f.path), crc = lpCrc32(f.data);
    let method = 0, body = f.data;
    if (f.data.length > 64 && !/\.(png|jpe?g|gif|webp|pdf|zip|gz|tgz|xz|bz2|7z)$/i.test(f.path) && typeof CompressionStream !== 'undefined') {
      try { const c = await lpPipe(f.data, new CompressionStream('deflate-raw')); if (c.length < f.data.length) { method = 8; body = c; } } catch (e) { /* stored */ }
    }
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x800, true); h.setUint16(8, method, true);
    h.setUint16(10, time, true); h.setUint16(12, date, true); h.setUint32(14, crc, true);
    h.setUint32(18, body.length, true); h.setUint32(22, f.data.length, true); h.setUint16(26, name.length, true);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x800, true); c.setUint16(10, method, true);
    c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true);
    c.setUint32(20, body.length, true); c.setUint32(24, f.data.length, true); c.setUint16(28, name.length, true); c.setUint32(42, off, true);
    parts.push(h.buffer, name, body);
    central.push(c.buffer, name);
    off += 30 + name.length + body.length;
  }
  const cdSize = central.reduce((a, x) => a + x.byteLength, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, off, true);
  return new Blob(parts.concat(central, [e.buffer]), {type: 'application/zip'});
};
// [{path, data}] of a tar archive (ustar; GNU long names; pax extended headers, as Python's tarfile
// and bsdtar write them: path= and size= of the next entry ('x') or of all after it ('g'))
LP.untar = function (b, budget = lpBudget()) {
  const out = [];
  let i = 0, longName = null, pax = {}, gpax = {};
  const str = (a, z) => { let e = a; while (e < z && b[e]) e++; return LP_TD.decode(b.subarray(a, e)); };
  const broken = (why) => new Error(`broken tar archive (${why}, at byte ${i})`);
  // a number field: octal (NUL or space padded), or GNU's base-256 (first byte 0x80)
  const num = (a, z, what) => {
    if (b[a] === 0x80) { let x = 0; for (let k = a + 1; k < z; k++) x = x * 256 + b[k]; return x; }
    const s = str(a, z).trim();
    if (!/^[0-7]*$/.test(s)) throw broken('its ' + what + ' is not a number');
    return s ? parseInt(s, 8) : 0;
  };
  // pax records: "<length> <key>=<value>\n", the length counting the whole record
  const paxRecords = (d) => {
    const r = {};
    for (let k = 0; k < d.length;) {
      let sp = k; while (sp < d.length && d[sp] !== 32) sp++;
      const len = parseInt(LP_TD.decode(d.subarray(k, sp)), 10);
      if (!(len > sp - k) || k + len > d.length) throw broken('a pax header record');
      const rec = LP_TD.decode(d.subarray(sp + 1, k + len - 1)), eq = rec.indexOf('=');
      if (eq > 0) r[rec.slice(0, eq)] = rec.slice(eq + 1);
      k += len;
    }
    return r;
  };
  while (i + 512 <= b.length) {
    if (b.subarray(i, i + 512).every((c) => c === 0)) break;   // (the end: zero blocks)
    // (the header's checksum: the sum of its bytes, the field itself counted as spaces)
    let sum = 0;
    for (let k = i; k < i + 512; k++) sum += k >= i + 148 && k < i + 156 ? 32 : b[k];
    if (num(i + 148, i + 156, 'checksum') !== sum) throw broken('header checksum');
    let name = str(i, i + 100);
    const type = String.fromCharCode(b[i + 156] || 48);
    const prefix = str(i + 345, i + 500);
    if (prefix && LP_TD.decode(b.subarray(i + 257, i + 262)) === 'ustar') name = prefix + '/' + name;
    const attrs = type === 'x' || type === 'g' ? {} : Object.assign({}, gpax, pax);
    let size = num(i + 124, i + 136, 'size');
    if (attrs.size !== undefined) {
      if (!/^\d+$/.test(attrs.size)) throw broken('a pax size');
      size = +attrs.size;
    }
    if (i + 512 + size > b.length) throw new Error((attrs.path || longName || name) + ': the tar archive is cut short');
    const data = b.subarray(i + 512, i + 512 + size);
    if (type === 'L') longName = str(i + 512, i + 512 + size);
    else if (type === 'x') pax = paxRecords(data);
    else if (type === 'g') gpax = Object.assign(gpax, paxRecords(data));
    else if (type === 'K') { /* (a link's long target: not kept) */ }
    else {
      if (longName) name = longName;
      if (attrs.path !== undefined) name = attrs.path;
      longName = null; pax = {};
      if (type === '0' || type === '\0' || type === '7') { budget.take(size, name); out.push({path: name, data: data.slice()}); }
    }
    i += 512 + Math.ceil(size / 512) * 512;
  }
  // (no end marker, a header cut short, a long name or pax header for an entry that never came)
  if (longName !== null || Object.keys(pax).length || (i + 512 > b.length && b.subarray(i).some((c) => c !== 0))) throw new Error('the tar archive is cut short');
  return out;
};
// the files in what was dropped or picked: an archive is unpacked; a common top folder is dropped
// (out.dups: the paths that came more than once -- the later copy of each kept, as tar does)
LP.unpack = async function (files) {
  let out = [];
  for (const f of files) {
    const d = f.data;
    const isZip = d.length > 4 && d[0] === 0x50 && d[1] === 0x4b && d[2] === 0x03 && d[3] === 0x04;
    const isGz = d.length > 2 && d[0] === 0x1f && d[1] === 0x8b;
    const isTar = (x) => x.length > 262 && LP_TD.decode(x.subarray(257, 262)) === 'ustar';
    if (files.length === 1 && isZip) out = out.concat(await LP.unzip(d));
    else if (files.length === 1 && isGz) {
      const budget = lpBudget();
      const u = await lpPipe(d, new DecompressionStream('gzip'), LP_MAX_TOTAL, `it unpacks to more than ${LP_MAX_TOTAL >> 20} MB: too large to keep in the browser`);
      if (isTar(u)) out = out.concat(LP.untar(u, budget));
      else { const path = f.path.replace(/\.gz$/i, ''); budget.take(u.length, path); out.push({path, data: u}); }   // (arXiv: a lone .tex comes gzipped)
    } else if (files.length === 1 && isTar(d)) out = out.concat(LP.untar(d));
    else out.push(f);
  }
  out = out.map((f) => ({path: f.path.replace(/^\.?\/+/, '').replace(/\/{2,}/g, '/').replace(/(^|\/)\.(?=\/)/g, '').replace(/^\//, ''), data: f.data}))
    .filter((f) => f.path && !f.path.endsWith('/') && !/(^|\/)(__MACOSX|\.git|\.svn|node_modules)\//.test(f.path) && !/(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/.test(f.path) && !f.path.split('/').includes('..'));
  // (the same path twice: the later copy)
  const at = new Map(), dups = new Set();
  out.forEach((f, k) => { if (at.has(f.path)) dups.add(f.path); at.set(f.path, k); });
  if (dups.size) out = out.filter((f, k) => at.get(f.path) === k);
  // all under one folder: that folder is the project
  for (;;) {
    const top = out.length && out[0].path.includes('/') ? out[0].path.split('/')[0] : null;
    if (!top || !out.every((f) => f.path.startsWith(top + '/'))) break;
    out = out.map((f) => ({path: f.path.slice(top.length + 1), data: f.data}));
  }
  out.dups = [...dups];
  return out;
};
// what to say of the paths an archive had twice
LP.dupNote = (files) => files.dups && files.dups.length
  ? `${files.dups.length} file${files.dups.length === 1 ? '' : 's'} came twice; the later copy was kept (${files.dups.slice(0, 3).join(', ')}${files.dups.length > 3 ? ', …' : ''}).` : '';
// [{path, data}] from a drop (folders followed) or a file input
LP.fromDrop = async function (dt) {
  const entries = [...dt.items].map((it) => it.webkitGetAsEntry && it.webkitGetAsEntry()).filter(Boolean);
  if (!entries.length) return LP.fromFiles(dt.files);
  const out = [];
  const fileOf = (en) => new Promise((res, rej) => en.file(res, rej));
  const walk = async (en, pre) => {
    if (en.isFile) { const f = await fileOf(en); out.push({path: pre + en.name, data: new Uint8Array(await f.arrayBuffer())}); return; }
    const rd = en.createReader();
    for (;;) {
      const batch = await new Promise((res, rej) => rd.readEntries(res, rej));
      if (!batch.length) break;
      for (const c of batch) await walk(c, pre + en.name + '/');
    }
  };
  for (const en of entries) await walk(en, '');
  return out;
};
LP.fromFiles = async function (list) {
  return Promise.all([...list].map(async (f) => ({path: f.webkitRelativePath || f.name, data: new Uint8Array(await f.arrayBuffer())})));
};
// a name for a project made of these (an archive's or folder's name)
LP.nameOf = function (raw) {
  if (raw.length === 1) return raw[0].path.split('/').pop().replace(/\.(zip|tar\.gz|tgz|tar|gz)$/i, '');
  const top = raw[0].path.split('/')[0];
  if (raw.every((f) => f.path.startsWith(top + '/'))) return top;
  const m = raw.find((f) => /\.tex$/i.test(f.path));
  return m ? m.path.split('/').pop().replace(/\.tex$/i, '') : 'Uploaded files';
};

// ---------- templates (New paper) ----------
// (LP_TEMPLATES: templates.js)

// ---------- start page ----------
// (the newest GitHub release's installer: README "Install on Windows")
LP.WIN_INSTALLER = 'https://github.com/jcnossen/goatex/releases/latest/download/GOATeX-Setup-x64.exe';
function lpKB(n) { return n < 1024 ? n + ' B' : n < 1 << 20 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
LP.homeHtml = function () {
  const tl = typeof me !== 'undefined' && me && me.tex_local;
  return `<div class="card">
    <div style="display:flex;gap:12px;flex-wrap:wrap">
      <button class="btn primary" id="lpnew" type="button" style="padding:12px 20px;font-size:15px">New paper</button>
      ${typeof me !== 'undefined' && me && me.standalone ? '' : '<a class="btn" href="#import" style="padding:12px 20px;font-size:15px">Import repository</a>'}
      ${typeof me !== 'undefined' && me && me.standalone ? '' : `<a class="btn" id="lpwin" href="${LP.WIN_INSTALLER}" style="padding:12px 20px;font-size:15px"
         title="GOATeX-Setup-x64.exe: the desktop app for 64-bit Windows, with TeX, the template packages and Git">Install Windows desktop version</a>`}
    </div>
    <div id="lpdrop" style="margin-top:18px;border:2px dashed var(--line);border-radius:12px;padding:26px;text-align:center">
      <div style="font-weight:500">Drop files, a folder or a .zip here</div>
      <div class="muted" style="font-size:13px;margin:4px 0 12px">Kept in this browser only: nothing is uploaded to the server. (.tar.gz from arXiv works too.)</div>
      <button class="btn small" id="lppick" type="button">Choose files…</button>
      <button class="btn small" id="lppickdir" type="button">Choose a folder…</button>
      <input type="file" id="lpfiles" multiple hidden><input type="file" id="lpdir" webkitdirectory hidden>
      <div id="lpmsg" class="muted" style="margin-top:10px;font-size:13px"></div>
    </div>
    ${tl ? '' : '<p class="err" style="font-size:13px">This server does not offer TeX in the browser: projects kept in the browser cannot be typeset here.</p>'}
    <h3 style="font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:22px 0 4px">In this browser</h3>
    <ul id="lplist"><li class="muted">Loading…</li></ul>
  </div>`;
};
LP.bindHome = function () {
  $('#lpnew').onclick = () => LP.newDialog();
  $('#lppick').onclick = () => $('#lpfiles').click();
  $('#lppickdir').onclick = () => $('#lpdir').click();
  const take = async (getFiles) => {
    const msg = $('#lpmsg');
    try {
      msg.textContent = 'Reading…';
      const raw = await getFiles();
      if (!raw.length) { msg.textContent = ''; return; }
      const files = await LP.unpack(raw);
      if (!files.length) throw new Error('no files in it');
      const id = await LP.create(LP.nameOf(raw), files);
      const main = LP.mains(new Map(files.map((f) => [f.path, f.data])))[0];
      // (an archive with a path twice: said, before the project opens)
      const dup = LP.dupNote(files);
      if (!dup) { go('local:' + id, main); return; }
      msg.innerHTML = `${esc(dup)} <button class="btn small primary" type="button" id="lpopen">Open the project</button>`;
      $('#lpopen').onclick = () => go('local:' + id, main);
      LP.drawList();
    } catch (e) { msg.innerHTML = `<span class="err">Could not read that: ${esc(e.message || e)}</span>`; }
  };
  $('#lpfiles').onchange = (e) => take(() => LP.fromFiles(e.target.files));
  $('#lpdir').onchange = (e) => take(() => LP.fromFiles(e.target.files));
  const zone = $('#lpdrop');
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.style.borderColor = 'var(--accent)'; });
  zone.addEventListener('dragleave', () => { zone.style.borderColor = ''; });
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.style.borderColor = ''; const dt = e.dataTransfer; take(() => LP.fromDrop(dt)); });
  LP.drawList();
};
LP.drawList = async function (confirmId = null, delWidth = 0) {
  const el = $('#lplist'); if (!el) return;
  let ps = [];
  try { ps = await LP.list(); } catch (e) { el.innerHTML = `<li class="err">This browser does not keep projects (IndexedDB: ${esc(e.message || e)}).</li>`; return; }
  const total = ps.reduce((a, p) => a + LP.size(p), 0);
  el.innerHTML = ps.length ? ps.map((p) => p.id === confirmId
      ? `<li class="item" data-v="${esc(p.id)}" data-confirm="1" style="cursor:default">
      <span class="name">Delete "${esc(p.name)}"?</span>
      <span class="meta muted">Only in this browser</span>
      <button class="btn small" type="button" data-yes="${esc(p.id)}" style="color:var(--err);border-color:var(--err)">Yes</button>
      <button class="btn small" type="button" data-no="${esc(p.id)}" style="${delWidth ? `min-width:${Math.ceil(delWidth)}px;` : ''}justify-content:center">No</button></li>`
      : `<li class="item" tabindex="0" data-v="${esc(p.id)}">
      <span class="name">${esc(p.name)}</span>
      <span class="meta muted">${Object.keys(p.files || {}).length} files · ${lpKB(LP.size(p))} · ${ago(p.modified / 1000)}</span>
      <button class="btn small" type="button" data-zip="${esc(p.id)}" title="Download the project as a .zip">.zip</button>
      <button class="btn small" type="button" data-del="${esc(p.id)}" title="Delete this project from this browser">Delete</button></li>`).join('')
      + `<li class="muted" style="padding:6px 8px;font-size:12.5px">${ps.length} project${ps.length === 1 ? '' : 's'}, ${lpKB(total)} in this browser</li>`
    : '<li class="muted" style="padding:10px 8px">None yet: start a new paper or drop files above.</li>';
  for (const li of el.querySelectorAll('li.item')) {
    if (li.dataset.confirm) {
      li.addEventListener('keydown', (e) => { if (e.key === 'Escape') LP.drawList(); });
      continue;
    }
    li.addEventListener('click', (e) => { if (!e.target.closest('button')) go('local:' + li.dataset.v); });
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target === li) go('local:' + li.dataset.v); });
  }
  for (const b of el.querySelectorAll('[data-zip]')) b.onclick = () => LP.downloadZip(b.dataset.zip);
  for (const b of el.querySelectorAll('[data-del]')) b.onclick = () => {
    LP.drawList(b.dataset.del, b.getBoundingClientRect().width);
  };
  for (const b of el.querySelectorAll('[data-yes]')) b.onclick = async () => {
    await LP.remove(b.dataset.yes); LP.drawList();
  };
  for (const b of el.querySelectorAll('[data-no]')) b.onclick = () => LP.drawList();
  if (confirmId) el.querySelector('[data-no]')?.focus();
};
// ---------- on GitHub: a new repository in the signed-in account (app.py github_new) ----------
// (a server with GitHub sign-in, not the standalone app)
LP.ghOk = () => typeof me !== 'undefined' && !!me && !me.standalone && !!(me.logged_in || me.oauth_configured);
// a repository name from a paper's name: "My paper (v2)" -> "My-paper-v2"
LP.repoName = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9_.-]+/g, '-')
  .replace(/^[-.]+|[-.]+$/g, '').replace(/\.git$/i, '').slice(0, 100) || 'paper';
// its fields: the name (as github.com/<login>/<name>) and Private / Public
LP.ghFieldsHtml = function (name) {
  if (!me.logged_in) return `<p class="muted" style="margin:6px 0">Sign in with GitHub first, then come back here.</p>
    <p style="margin:6px 0"><a class="btn primary" href="/auth/github?next=${encodeURIComponent(location.pathname + location.hash)}">Sign in with GitHub</a></p>`;
  return `<div class="row" style="margin:6px 0;align-items:center;gap:0;flex-wrap:nowrap">
      <span class="muted" style="white-space:nowrap">github.com/${esc(me.login)}/</span>
      <input id="lprepo" value="${esc(LP.repoName(name))}" aria-label="Repository name" spellcheck="false" maxlength="100" style="flex:1;min-width:0"></div>
    <div style="display:flex;gap:16px;margin:4px 0">
      <label style="cursor:pointer"><input type="radio" name="lpvis" value="1" checked> Private <span class="muted" style="font-size:13px">· only you, and whom you invite</span></label>
      <label style="cursor:pointer"><input type="radio" name="lpvis" value="0"> Public</label></div>
    <div id="lpghmsg" class="muted" style="font-size:13px;min-height:1.2em"></div>`;
};
// make it, with these files [{path, data}]; {full_name, mains} -- or throws what went wrong
LP.toGitHub = async function (name, isPrivate, files) {
  const fd = new FormData();
  fd.append('name', name);
  fd.append('private', isPrivate ? '1' : '0');
  fd.append('paths', JSON.stringify(files.map((f) => f.path)));
  for (const f of files) fd.append('f', new Blob([f.data]), 'file');
  let r;
  try { r = await fetch('/api/github/new', {method: 'POST', headers: {'X-GTX': '1'}, body: fd}); }
  catch (e) { throw new Error('The server cannot be reached.'); }
  let d = null; try { d = await r.json(); } catch (e) { /* */ }
  if (!r.ok) throw Object.assign(new Error((d && d.error) || `The server said ${r.status}.`), {full: d && d.full_name});
  return d;
};
// the fields' "Create" (box: the dialog): the repository made, then opened
LP.ghCreate = async function (box, getFiles, file) {
  const msg = box.querySelector('#lpghmsg'), inp = box.querySelector('#lprepo');
  const name = inp.value.trim();
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(name) || name === '.' || name === '..' || /\.git$/i.test(name)) {
    msg.innerHTML = '<span class="err">Use letters, digits, "-", "_" and "." only.</span>'; inp.focus(); return;
  }
  const btns = [...box.querySelectorAll('button')];
  btns.forEach((b) => { b.disabled = true; });
  msg.textContent = `Making github.com/${me.login}/${name}…`;
  try {
    const files = await getFiles();
    const d = await LP.toGitHub(name, box.querySelector('input[name=lpvis]:checked').value === '1', files);
    repos = null;   // (index.html's list of the account's repositories: it has a new one)
    box.remove();
    go(d.full_name, file && d.mains && (d.mains.includes(file) || !/\.tex$/i.test(file)) ? file : (d.mains && d.mains[0]) || file);
  } catch (e) {
    msg.innerHTML = `<span class="err">${esc(e.message || e)}</span>${e.full ? ` <a href="https://github.com/${esc(e.full)}" target="_blank" rel="noopener">Open it on GitHub</a>` : ''}`;
    btns.forEach((b) => { b.disabled = false; });
  }
};
// a project kept in this browser, put on GitHub (the editor's "Put on GitHub" button)
LP.ghDialog = function (id) {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:1000;display:flex;align-items:center;justify-content:center';
  box.innerHTML = `<div class="card" style="max-width:520px;width:92vw">
    <h3 style="margin-top:0">Put on GitHub</h3>
    <p class="muted" style="margin:0 0 8px;font-size:14px">A new repository with this project's files, in your GitHub account. You then edit it
      there, with its history; the copy in this browser stays as it is.</p>
    ${LP.ghFieldsHtml(S.info && S.info.title || (LP.cur && LP.cur.rec && LP.cur.rec.name))}
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px">
      <button class="btn" type="button" id="lpcancel">Cancel</button>${me.logged_in ? '<button class="btn primary" type="button" id="lpmake">Create repository</button>' : ''}</div></div>`;
  document.body.appendChild(box);
  const close = () => box.remove();
  box.querySelector('#lpcancel').onclick = close;
  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  box.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  if (!me.logged_in) return;
  const file = S.file;
  const make = () => LP.ghCreate(box, async () => {
    // (the text being typed, saved first)
    if (LT.unsaved && LT.unsaved.repo === 'local:' + id) { clearTimeout(LT.saveT); await LT.save(); }
    const files = await LP.readAll(id);
    return [...files].sort((a, b) => a[0].localeCompare(b[0])).map(([path, data]) => ({path, data}));
  }, file);
  box.querySelector('#lpmake').onclick = make;
  box.querySelector('#lprepo').addEventListener('keydown', (e) => { if (e.key === 'Enter') make(); });
  box.querySelector('#lprepo').select();
};

LP.newDialog = function () {
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:1000;display:flex;align-items:center;justify-content:center';
  const gh = LP.ghOk();
  box.innerHTML = `<div class="card" style="max-width:520px;width:92vw">
    <h3 style="margin-top:0">New paper</h3>
    <div class="row" style="margin-top:0"><input id="lpname" value="Untitled paper" aria-label="Name"></div>
    ${gh ? `<div style="display:flex;gap:16px;margin:10px 0 2px" role="radiogroup" aria-label="Where to keep it">
      <label style="cursor:pointer"><input type="radio" name="lpwhere" value="browser" checked> In this browser</label>
      <label style="cursor:pointer"><input type="radio" name="lpwhere" value="github"> In a new GitHub repository</label></div>
    <div id="lpgh" hidden>${LP.ghFieldsHtml('Untitled paper')}</div>` : ''}
    <div style="max-height:min(60vh,520px);overflow-y:auto;margin:0 -6px;padding:0 6px">${[['general', 'General'], ['journal', 'Journals']].map(([g, h]) => `
      <h4 style="font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:12px 0 2px">${h}</h4>
      <ul>${Object.entries(LP_TEMPLATES).filter(([, t]) => t.group === g && !t.hidden).map(([k, t]) => `<li class="item" style="display:block" tabindex="0" data-t="${k}">
      <label style="cursor:pointer"><input type="radio" name="lpt" value="${k}" ${k === 'article' ? 'checked' : ''}> <span class="name">${esc(t.label)}</span>
      <span class="muted" style="font-size:13px"> · ${esc(t.note)}</span></label></li>`).join('')}</ul>`).join('')}</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px">
      <button class="btn" type="button" id="lpcancel">Cancel</button><button class="btn primary" type="button" id="lpmake">Create</button></div></div>`;
  document.body.appendChild(box);
  const close = () => box.remove();
  box.querySelector('#lpcancel').onclick = close;
  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  for (const li of box.querySelectorAll('li[data-t]')) li.addEventListener('dblclick', () => box.querySelector('#lpmake').click());
  const tmplFiles = () => {
    const t = box.querySelector('input[name=lpt]:checked').value;
    return Object.entries(LP_TEMPLATES[t].files).map(([path, text]) => ({path, data: LP_TE.encode(text)}));
  };
  const onGH = () => !!box.querySelector('input[name=lpwhere][value=github]:checked');
  const make = box.querySelector('#lpmake');
  if (gh) {
    // (GitHub: the repository's name follows the paper's until it is changed itself)
    const nm = box.querySelector('#lpname'), rp = box.querySelector('#lprepo');
    let own = false;
    if (rp) rp.addEventListener('input', () => { own = true; });
    nm.addEventListener('input', () => { if (rp && !own) rp.value = LP.repoName(nm.value); });
    const where = () => {
      box.querySelector('#lpgh').hidden = !onGH();
      make.textContent = onGH() ? 'Create repository' : 'Create';
      make.disabled = onGH() && !me.logged_in;
    };
    for (const r of box.querySelectorAll('input[name=lpwhere]')) r.addEventListener('change', where);
  }
  make.onclick = async () => {
    if (onGH()) { if (me.logged_in) LP.ghCreate(box, async () => tmplFiles(), 'main.tex'); return; }
    const id = await LP.create(box.querySelector('#lpname').value.trim() || 'Untitled paper', tmplFiles());
    close();
    go('local:' + id, 'main.tex');
  };
  box.querySelector('#lpname').select();
};

// ---------- downloads ----------
LP.save = function (blob, name) {
  const url = URL.createObjectURL(blob), a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
};
LP.downloadZip = async function (id) {
  // (the text being typed, saved first)
  if (LT.unsaved && LT.unsaved.repo === 'local:' + id) { clearTimeout(LT.saveT); await LT.save(); }
  const rec = await LP.get(id), files = await LP.readAll(id);
  const blob = await LP.zip([...files].sort((a, b) => a[0].localeCompare(b[0])).map(([path, data]) => ({path, data})));
  LP.save(blob, (rec.name || 'project').replace(/[\\/:*?"<>|]+/g, '_') + '.zip');
};

// ---------- a local project in the editor (index.html layout): no git panel ----------
// The header's crumb: the project's name (click: rename it). The ribbon: Download .zip (and the PDF
// button, index.html). The file list: Add files / New file / Delete file above the files, and the
// whole list takes dropped files, a folder or an archive.
LP.crumbHtml = function () {
  const rec = LP.cur && LP.cur.rec;
  return `/ <span id="lpname" class="lpname" tabindex="0" role="button" title="Rename this project">${esc(S.info.title || (rec && rec.name) || '')}</span>
    <span class="tag" title="Kept in this browser only${rec ? ' (' + lpKB(LP.size(rec)) + ')' : ''}: download it as a .zip to keep a copy elsewhere">in this browser</span>`;
};
LP.sideHtml = function (file) {
  return `<div class="lptools">
      <button class="btn small" type="button" id="lpadd" title="Add files, or the files of an archive (.zip, .tar.gz), to the project">Add files…</button>
      <button class="btn small" type="button" id="lpnewf" title="Make a new, empty file">New file…</button>
      ${file ? `<button class="btn small" type="button" id="lpdelf" title="Delete ${esc(file)} from the project">Delete file</button>` : ''}</div>
    <input type="file" id="lpaddin" multiple hidden>
    <div id="lpnote" class="gitmsg muted" style="margin:0 8px 4px"></div>`;
};
LP.dropHint = '<div class="lphint muted">Drop files, a folder or a .zip here to add them</div>';
LP.bindSide = function () {
  if (!LP.cur) return;
  const id = LP.cur.id, repo = 'local:' + id;
  const note = (h) => { const n = $('#lpnote'); if (n) n.innerHTML = h; };
  if (LP.flash) { note(LP.flash); LP.flash = null; }   // (what the last change said, before the list was drawn again)
  const reopen = (file) => {   // (the project as it is now: files list, TeX started again)
    S.info = null; S.repo = null; S.doc = null;
    if (file && params().file !== file) go(repo, file); else openRepo(repo, file || undefined);
  };
  const fail = (er) => note(`<span class="err">${esc(er && er.message || er)}</span>`);
  // the project's name in the header: click to rename
  const nm = $('#lpname');
  if (nm) {
    const edit = () => {
      const inp = document.createElement('input');
      inp.value = nm.textContent.trim(); inp.setAttribute('aria-label', 'Project name');
      inp.style.cssText = 'font:inherit;padding:1px 6px;border:1px solid var(--accent);border-radius:6px;background:var(--card);color:var(--fg);width:' + Math.max(12, inp.value.length + 2) + 'ch';
      nm.replaceWith(inp); inp.focus(); inp.select();
      let done = false;
      const end = async (keep) => {
        if (done) return; done = true;
        const v = inp.value.trim();
        if (keep && v && v !== S.info.title) { try { await LP.update(id, (r) => { r.name = v; }); S.info.title = v; } catch (e) { /* (as it was) */ } }
        nm.textContent = S.info.title; inp.replaceWith(nm);
      };
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') end(true); else if (e.key === 'Escape') end(false); });
      inp.addEventListener('blur', () => end(true));
    };
    nm.onclick = edit;
    nm.onkeydown = (e) => { if (e.key === 'Enter') edit(); };
  }
  const gb = $('#lpghb');
  if (gb) gb.onclick = () => LP.ghDialog(id);
  const zb = $('#lpzip');
  if (zb) zb.onclick = () => { zb.disabled = true; LP.downloadZip(id).catch(fail).finally(() => { zb.disabled = false; }); };
  // adding files (picked or dropped): an archive is unpacked; a file of the same path is replaced
  const add = async (raw) => {
    if (!raw.length) return;
    note('Reading…');
    const files = await LP.unpack(raw);
    if (!files.length) throw new Error('no files in it');
    await LP.write(id, files.map((f) => [f.path, f.data]));
    const dup = LP.dupNote(files);
    LP.flash = `<span class="ok">Added ${files.length} file${files.length === 1 ? '' : 's'}.</span>${dup ? ' ' + esc(dup) : ''}`;
    reopen(S.file);
  };
  const ad = $('#lpadd'), adIn = $('#lpaddin');
  if (ad) ad.onclick = () => adIn.click();
  if (adIn) adIn.onchange = (e) => LP.fromFiles(e.target.files).then(add).catch(fail);
  const side = $('.side');
  if (side) {
    let n = 0;   // (dragenter/dragleave come for every element inside the list too)
    const files = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    side.addEventListener('dragenter', (e) => { if (!files(e)) return; e.preventDefault(); n++; side.classList.add('lpover'); });
    side.addEventListener('dragover', (e) => { if (!files(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    side.addEventListener('dragleave', () => { if (n > 0 && --n === 0) side.classList.remove('lpover'); });
    side.addEventListener('drop', (e) => {
      if (!files(e)) return;
      e.preventDefault(); n = 0; side.classList.remove('lpover');
      LP.fromDrop(e.dataTransfer).then(add).catch(fail);
    });
  }
  const nf = $('#lpnewf');
  if (nf) nf.onclick = async () => {
    const name = (prompt('Name of the new file (e.g. refs.bib, sections/intro.tex):') || '').trim().replace(/^\/+/, '');
    if (!name || name.split('/').includes('..')) return;
    if (LP.cur.files.has(name)) { go(repo, name); return; }
    try { await LP.write(id, [[name, new Uint8Array(0)]]); } catch (e) { fail(e); return; }
    reopen(name);
  };
  const df = $('#lpdelf');
  if (df) df.onclick = async () => {
    if (!confirm(`Delete ${S.file} from this project?`)) return;
    if (LT.unsaved && LT.unsaved.repo === repo && LT.unsaved.path === S.file) { clearTimeout(LT.saveT); LT.unsaved = null; LT.backupDirty = false; }
    try { localStorage.removeItem('gtxUnsaved:' + repo + ':' + S.file); localStorage.removeItem('gtxUnsavedBase:' + repo + ':' + S.file); } catch (e) { /* */ }
    try { await LP.write(id, [[S.file, null]]); } catch (e) { fail(e); return; }
    reopen(null);
  };
};
