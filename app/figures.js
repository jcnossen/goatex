// An image paste belongs to the project and selection where the paste event occurred.
const FigurePaste = (() => {
  const pending = new Set(), limit = 10 * 1024 * 1024;
  function mapped(update) {
    for (const target of pending) if (target.view === update.view) {
      const {from, to} = target;
      target.from = update.changes.mapPos(from, 1);
      target.to = from === to ? target.from : Math.max(target.from, update.changes.mapPos(to, -1));
    }
  }
  async function prepare(blob) {
    if (blob.size > limit) throw Error('Pasted images can be up to 10 MiB.');
    const raster = /^(image\/(?:png|jpeg|gif|webp|bmp))$/i.test(blob.type);
    if (!raster) throw Error('Paste a PNG, JPEG, GIF, WebP or BMP image.');
    if (!/^image\/(?:png|jpeg)$/i.test(blob.type)) {
      const image = await createImageBitmap(blob);
      try {
        const canvas = document.createElement('canvas');
        canvas.width = image.width; canvas.height = image.height;
        canvas.getContext('2d').drawImage(image, 0, 0);
        blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
      } finally { image.close(); }
      if (!blob || blob.size > limit) throw Error('The converted PNG must fit within 10 MiB.');
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const png = [137,80,78,71,13,10,26,10].every((v,i) => bytes[i] === v);
    const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
    if (!png && !jpeg) throw Error('The clipboard image could not be read.');
    return {bytes, ext: png ? 'png' : 'jpg'};
  }
  function packageChange(text, target) {
    const source = text.replace(/(?:\\[%\\]|%[^\n]*)/g, m => m[0] === '%' ? ' '.repeat(m.length) : m);
    const begin = /\\begin\s*\{document\}/.exec(source);
    if (!begin) throw Error('Open the main LaTeX document before pasting a figure.');
    const end = /\\end\s*\{document\}/.exec(source);
    if (target && (target.from < begin.index + begin[0].length || (end && target.to > end.index)))
      throw Error('Place the cursor in the document body to paste a figure.');
    const packages = source.slice(0,begin.index).matchAll(/\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\]\s*)?\{([^}]+)\}/g);
    for (const match of packages) if (match[1].split(',').some(p => p.trim() === 'graphicx')) return null;
    return {from:begin.index, insert:'\\usepackage{graphicx}\n'};
  }
  async function save(repo, main, bytes, ext) {
    if (LP.is(repo)) {
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const digest = Array.from(hash, b => b.toString(16).padStart(2,'0')).join('');
      const name = 'figures/pasted-' + digest + '.' + ext;
      const path = main.slice(0,main.lastIndexOf('/') + 1) + name, id = LP.idOf(repo);
      if (!await LP.write(id, [[path,bytes]], [path,null]) && !lpSame(await LP.readFile(id,path), bytes))
        throw Error('An existing file has the same image name.');
      return name;
    }
    const res = await fetch('/api/figure?' + new URLSearchParams({repo, main}), {
      method:'POST', headers:{'Content-Type':ext === 'png' ? 'image/png' : 'image/jpeg'}, body:bytes
    });
    if (!res.ok) throw Error((await res.json().catch(() => null))?.error || 'Could not upload the image (' + res.status + ').');
    return (await res.json()).name;
  }
  async function insert(blob, pages) {
    const repo = S.repo, file = S.file, main = S.doc, view = S.view;
    if (pages && (!PV.caret || generatedFeedback())) return;
    if (!view || !main || !/\.tex$/i.test(file)) throw Error('Paste the image in a LaTeX document.');
    const range = pages ? selRange() || [PV.caret.offset,PV.caret.offset] : [view.state.selection.main.from,view.state.selection.main.to];
    const target = {view,from:range[0],to:range[1]};
    function current() {
      if (repo !== S.repo || file !== S.file || main !== S.doc || view !== S.view) throw Error('The open document changed during the paste.');
    }
    pending.add(target);
    try {
      const root = main === file ? null : await api('/api/file?' + new URLSearchParams({repo,path:main}));
      if (root && !root.ok) throw Error('Could not read the main document.');
      function setup() {
        current();
        const text = root ? root.d.content : view.state.doc.toString();
        return packageChange(text,root ? null : target);
      }
      setup();
      const {bytes,ext} = await prepare(await blob);
      current();
      const name = await save(repo,main,bytes,ext), path = main.slice(0,main.lastIndexOf('/') + 1) + name;
      let pkg = setup(), rootText;
      if (pkg && root) {
        rootText = root.d.content.slice(0,pkg.from) + pkg.insert + root.d.content.slice(pkg.from);
        const r = await api('/api/file',{repo,path:main,base:root.d.hash,content:rootText});
        if (!r.ok) throw Error('Could not add graphicx to the main document. Try pasting again.');
        current(); pkg = null;
      }
      if (!S.info.files.includes(path)) {
        S.info.files.push(path); S.info.files.sort(); $('.side').innerHTML = sideHtml(file); bindSide();
      }
      if (LT.ready) {
        const inputs = [[name,bytes]];
        if (rootText) {
          const rel = LT.rel(main);
          inputs.push([rel,new TextEncoder().encode(rootText)]);
          delete LT.workerVer[rel]; delete LT.texSent[rel];
        }
        LT.w.postMessage({type:'projectFiles',inputs});
      }
      const label = 'fig:pasted-' + crypto.randomUUID().slice(0,12);
      const figure = '\n\n\\begin{figure}[htbp]\n\\centering\n\\includegraphics[width=0.8\\linewidth]{' + name +
        '}\n\\caption{Caption}\n\\label{' + label + '}\n\\end{figure}\n\n';
      const {from,to} = target, changes = [...(pkg ? [pkg] : []), {from,to,insert:figure}];
      const at = from + figure.length + (pkg?.insert.length || 0);
      const selection = view.state.selection.main;
      const follows = selection.from === from && selection.to === to;
      pending.delete(target);
      view.dispatch({changes, ...(follows ? {selection:{anchor:at}} : {}), userEvent:'input.paste'});
      if (LT.unsaved?.repo === repo && LT.unsaved.path === file) {
        LT.flushBackup();
        LT.save();
      }
      if (pages && follows && document.activeElement?.id === 'pkb') setCaret(at, PV.caret.p);
      if (LT.w && !LT.ready) LT.start(main,true);
    } finally { pending.delete(target); }
  }
  const report = err => { const el = $('#estat'); if (el) el.textContent = err.message || 'Image paste failed.'; };
  function handle(event, pages) {
    const data = event.clipboardData;
    let image = Array.from(data?.files || []).find(file => file.type.startsWith('image/')) ||
      Array.from(data?.items || []).find(i => i.kind === 'file' && i.type.startsWith('image/'))?.getAsFile();
    if (!image && data && !data.getData('text/plain').trim() && data.types.includes('text/html')) {
      const template = document.createElement('template');
      template.innerHTML = data.getData('text/html');
      const imgs = template.content.querySelectorAll('img');
      const src = imgs.length === 1 && !template.content.textContent.trim() && imgs[0].getAttribute('src');
      if (src && /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i.test(src)) image = fetch(src).then(r => r.blob());
    }
    if (!image) return false;
    event.preventDefault();
    insert(image,pages).catch(report);
    return true;
  }
  return {handle, mapped, insert, report};
})();

// Keep source offsets so editing the metadata leaves the image and layout intact.
function figureFields(text) {
  const figures = [], literals = formulaIndex(text).literals;
  const tokens = /\\(begin|end)\s*\{([^{}\n]+)\}|\\(caption|label)(?![A-Za-z@])|\\[a-zA-Z@]+|\\[\s\S]|[{}]/g;
  let figure, depth = 0;
  for (let m; (m = tokens.exec(text));) {
    const literal = rangeAtOffset(literals, m.index);
    if (literal) { tokens.lastIndex = literal.e + 1; continue; }
    if (m[1] === 'begin') {
      if (!figure && /^figure\*?$/.test(m[2])) {
        figure = {start:m.index, env:m[2], nested:[], complex:false};
        depth = 0;
      } else if (figure) figure.nested.push(m[2]);
    } else if (m[1] === 'end' && figure) {
      if (figure.nested.length) {
        if (figure.nested.pop() !== m[2]) figure.complex = true;
      } else if (m[2] === figure.env) {
        if (depth !== 0) figure.complex = true;
        figure.end = m.index;
        figures.push(figure);
        figure = null;
      }
    } else if (figure && m[3] && figure.nested.length) {
      // A subfigure owns its metadata. Other nested captions can number the parent.
      if (!figure.nested.includes('subfigure')) figure.complex = true;
    } else if (figure && !figure.nested.length) {
      if (m[0] === '{') depth++;
      if (m[0] === '}') depth--;
      if (!m[3]) continue;
      const name = m[3];
      const arg = /^\s*(?:\[[^\]\n]*\]\s*)?\{/.exec(text.slice(tokens.lastIndex));
      if (depth !== 0 || !arg || figure[name]) { figure.complex = true; continue; }
      const from = tokens.lastIndex + arg[0].length;
      const to = closeOf(text, from - 1);
      if (to < from) { figure.complex = true; continue; }
      const value = text.slice(from, to);
      if (/\\(?:end\s*\{figure\*?\}|label\s*\{)|(^|[^\\])%/.test(value)) figure.complex = true;
      figure[name] = {start:m.index, from, to, value};
      tokens.lastIndex = to + 1;
    }
  }
  return figures;
}

function figureKeyCount(text, key) {
  const literals = formulaIndex(text).literals;
  let count = 0;
  for (const m of text.matchAll(/\\label\s*\{([^{}]*)\}/g)) {
    if (m[1].trim() === key && !escaped(text, m.index) && !rangeAtOffset(literals, m.index)) count++;
  }
  return count;
}

// Collect literal cross-reference arguments. Examples in comments, \verb, and
// verbatim environments are source text the author may want to keep unchanged.
function renamedFigureRefs(text, oldKey, newKey) {
  const changes = [], literals = formulaIndex(text).literals;
  const refs = /\\(ref|eqref|pageref|autoref|nameref|hyperref|[cC](?:page)?ref(?:range)?|string|detokenize|nolinkurl|url)(?![a-zA-Z@])\*?/g;
  for (let m; (m = refs.exec(text));) {
    const literal = rangeAtOffset(literals, m.index);
    if (literal) { refs.lastIndex = literal.e + 1; continue; }
    if (escaped(text, m.index)) continue;
    if (m[1] === 'string') {
      const token = /^\s*(?:\\[A-Za-z@]+|\\[\s\S]|[^\s])/.exec(text.slice(refs.lastIndex));
      if (token) refs.lastIndex += token[0].length;
      continue;
    }
    if (/^(?:detokenize|nolinkurl|url)$/.test(m[1])) {
      const opening = /^\s*\{/.exec(text.slice(refs.lastIndex));
      if (opening) {
        const end = closeOf(text, refs.lastIndex + opening[0].length - 1);
        if (end >= 0) refs.lastIndex = end + 1;
      }
      continue;
    }
    if (m[1] === 'hyperref') {
      const arg = /^\s*\[([^\][\\%]*)\]/.exec(text.slice(refs.lastIndex));
      if (arg && arg[1].trim() === oldKey) {
        const from = refs.lastIndex + arg[0].indexOf('[') + 1 + arg[1].indexOf(oldKey);
        changes.push({from, to:from + oldKey.length, insert:newKey});
      }
      continue;
    }
    const multi = /^[cC]/.test(m[1]);
    let at = refs.lastIndex;
    for (let n = 0; n < (m[1].endsWith('range') ? 2 : 1); n++) {
      while (at < text.length && /\s/.test(text[at])) at++;
      if (text[at] !== '{') break;
      const end = closeOf(text, at);
      if (end < 0) break;
      const contents = text.slice(at + 1, end);
      if (/[\\{}%]/.test(contents)) break;
      for (const part of contents.matchAll(multi ? /[^,]+/g : /.+/gs)) {
        if (part[0].trim() !== oldKey) continue;
        const from = at + 1 + part.index + part[0].indexOf(oldKey);
        changes.push({from, to:from + oldKey.length, insert:newKey});
      }
      at = end + 1;
    }
  }
  return changes;
}

// CodeMirror history belongs to the open file. Keep its linked-file snapshots with
// that view so undo and redo use the same version-checked project write as Save.
const figureEdits = new WeakMap();
let figureSaving = false;

async function saveFigureSources(view, files) {
  const repo = S.repo, active = S.file, progress = $('#figprogress');
  if (figureSaving) throw Error('A figure edit is already being saved.');
  figureSaving = true;
  progress.showModal();
  try {
    while (LT.saving || S.sending) await new Promise(resolve => setTimeout(resolve, 30));
    if (LT.unsaved?.repo === repo && LT.unsaved.path === active) await LT.save();
    if (S.view !== view) throw Error('The active document changed.');
    const activeChange = files.find(item => item.path === active);
    if (!activeChange || view.state.doc.toString() !== activeChange.before) throw Error('The source changed. Reopen Edit figure.');
    // The active file may have unsaved typing. Its stored version is the save base.
    const expected = LT.base[repo + ':' + active];
    if (!expected) throw Error('The current file is still opening. Try the rename again.');
    const writes = files.map(item => ({
      path:item.path, base:item.path === active ? expected : item.base, content:item.after
    }));
    const response = await api('/api/file/batch', {repo, files:writes});
    if (!response.ok) throw Error(response.d?.error || 'Could not save the linked figure references.');
    for (const item of files) {
      const hash = response.d.hashes[item.path], slot = repo + ':' + item.path;
      LT.base[slot] = hash;
      LT.baseText[slot] = item.after;
      item.saved = hash;
      if (typeof caches !== 'undefined') caches.open('gtx-app-v1').then(cache =>
        cache.put('/api/file?' + new URLSearchParams({repo,path:item.path}),
          new Response(JSON.stringify({content:item.after, hash}), {headers:{'Content-Type':'application/json'}}))).catch(() => {});
    }
    if (S.view !== view) return false;
    if (LT.unsaved?.repo === repo && LT.unsaved.path === active) LT.dropUnsaved(LT.unsaved);
    if (LT.ready && LT.w) {
      const inputs = [];
      for (const item of files) if (item.path !== active) {
        const path = LT.rel(item.path);
        inputs.push([path,new TextEncoder().encode(item.after)]);
        delete LT.workerVer[path]; delete LT.texSent[path];
      }
      LT.w.postMessage({type:'projectFiles',inputs});
    } else if (LT.w) {
      // A starting worker may already have read the former chapter sources.
      const warming = LT.w;
      setTimeout(() => { if (S.view === view && LT.w === warming && S.doc) LT.start(S.doc, true); }, 0);
    }
    return true;
  } finally { progress.close(); figureSaving = false; }
}

function dispatchFigureHistory(transactions, view) {
  const history = figureEdits.get(view);
  const tr = transactions[0];
  const undo = tr?.isUserEvent('undo');
  if (!history || transactions.length !== 1 || !(undo || tr.isUserEvent('redo'))) {
    view.update(transactions); return;
  }
  const record = history.findLast(item => item.applied === undo && tr.startState.doc.eq(undo ? item.after : item.before) &&
    tr.newDoc.eq(undo ? item.before : item.after));
  if (!record) { view.update(transactions); return; }
  const files = record.files.map(item => ({path:item.path, base:item.saved,
    before:undo ? item.after : item.before, after:undo ? item.before : item.after}));
  saveFigureSources(view, files).then(current => {
    record.applied = !undo;
    files.forEach((item, i) => { record.files[i].saved = item.saved; });
    if (!current) return;
    if (view.state === tr.startState) view.update(transactions);
    else if (view.state.doc.eq(tr.startState.doc)) {
      // Focus and selection effects can occur while awaiting the save. Retain the
      // history transaction's own effects so the inverse remains available.
      view.update([view.state.update({changes:tr.changes, selection:tr.newSelection,
        annotations:tr.annotations, effects:tr.effects, filter:false})]);
    }
    if (mode() === 'doc' && PV.caret?.file === S.file) setCaret(view.state.selection.main.head, PV.caret.p);
  }).catch(err => { if ($('#estat')) $('#estat').textContent = err.message; });
}

function editFigure() {
  const view = S.view, file = S.file, repo = S.repo, doc = view.state.doc;
  const text = doc.toString(), figures = figureFields(text);
  const dialog = $('#figdialog'), form = dialog.querySelector('form');
  const session = dialog.figureSession = Symbol();
  const {figure:select, caption, label, cancel} = form.elements;
  const save = form.querySelector('[type=submit]'), status = form.querySelector('[role=status]');
  const caret = view.state.selection.main.head;
  select.replaceChildren(...figures.map((f, i) => new Option((i + 1) + '. ' +
    (f.caption?.value || f.label?.value || 'Untitled figure'), i)));
  select.parentElement.hidden = figures.length < 2;
  if (figures.length) select.selectedIndex = Math.max(0, figures.findLastIndex(f => f.start <= caret));
  function display() {
    const f = figures[select.selectedIndex];
    caption.value = f?.caption?.value || '';
    label.value = f?.label?.value || '';
    caption.disabled = label.disabled = save.disabled = !f || f.complex;
    status.textContent = !f ? 'This file has no figures.' : f.complex ?
      'Edit this figure’s nested or nonstandard caption and label in the Split source pane.' : '';
  }
  select.disabled = false;
  select.onchange = display;
  cancel.onclick = () => dialog.close();
  form.onsubmit = async event => {
    event.preventDefault();
    if (save.disabled) return;
    if (S.view !== view || S.repo !== repo || S.file !== file || view.state.doc !== doc) {
      status.textContent = 'The source changed. Reopen Edit figure to use the latest version.';
      return;
    }
    const f = figures[select.selectedIndex], key = label.value.trim(), value = caption.value;
    if (!key || /[\s\\{}%#,]/.test(key)) {
      status.textContent = 'Use a label without spaces, backslashes, braces, %, # or commas.';
      label.focus(); return;
    }
    if (key !== f.label?.value && f.label && figureKeyCount(text, f.label.value) !== 1) {
      status.textContent = 'This label has multiple definitions. Resolve them in Split before renaming.'; label.focus(); return;
    }
    if (key !== f.label?.value && figureKeyCount(text, key)) {
      status.textContent = 'This label already exists in this file.'; label.focus(); return;
    }
    if (closeOf('{' + value + '}', 0) !== value.length + 1 ||
        [...value.matchAll(/%/g)].some(m => !escaped(value, m.index))) {
      status.textContent = 'Balance the caption braces and escape a literal percent sign as \\%.';
      caption.focus(); return;
    }
    const changes = [];
    let append = '';
    for (const [name, content] of [['caption', value], ['label', key]]) {
      const field = f[name];
      if (!field) {
        if (name === 'caption' && f.label) {
          changes.push({from:f.label.start, insert:'\\caption{' + content + '}\n'});
        } else append += '\\' + name + '{' + content + '}\n';
      } else if (field.value !== content) changes.push({from:field.from, to:field.to, insert:content});
    }
    if (append) changes.push({from:f.end, insert:'\n' + append});
    if (changes.length) {
      // Scan the edited caption too. Compose both steps into a single undoable edit.
      let edit = view.state.changes(changes.sort((a,b) => a.from - b.from));
      if (f.label?.value && f.label.value !== key) {
        const updated = edit.apply(doc);
        const refs = renamedFigureRefs(updated.toString(), f.label.value, key);
        edit = edit.compose(CM.EditorState.create({doc:updated}).changes(refs));
      }
      const files = [];
      if (f.label?.value && f.label.value !== key && S.info.files.length > 1) {
        save.disabled = caption.disabled = label.disabled = select.disabled = true;
        try {
          await includedLabels((path, source, base) => {
            if (figureKeyCount(source, key) || figureKeyCount(source, f.label.value))
              throw Error('A linked file already defines one of these labels: ' + path);
            const refs = renamedFigureRefs(source, f.label.value, key);
            if (refs.length) {
              // These offsets refer to the raw file. CodeMirror normalizes CRLF in
              // an open editor, which would shift offsets in a closed Windows file.
              let at = 0;
              const parts = [];
              for (const ref of refs) {
                parts.push(source.slice(at, ref.from), ref.insert);
                at = ref.to;
              }
              files.push({path, base, before:source, after:parts.join('') + source.slice(at)});
            }
          });
          if (!dialog.open || dialog.figureSession !== session) return;
          if (S.view !== view || view.state.doc !== doc) throw Error('The active source changed. Reopen Edit figure.');
          if (files.length) {
            const after = edit.apply(doc);
            files.push({path:file, before:text, after:after.toString()});
            if (!await saveFigureSources(view, files)) return;
            let history = figureEdits.get(view);
            if (!history) figureEdits.set(view, history = []);
            history.push({before:doc, after, files, applied:true});
          }
        } catch (err) { if (dialog.figureSession === session) status.textContent = err.message; return; }
        finally { if (dialog.figureSession === session) save.disabled = caption.disabled = label.disabled = select.disabled = false; }
      }
      view.dispatch({changes:edit, userEvent:'figure.edit'});
    }
    dialog.close();
    if (mode() === 'doc' && PV.caret?.file === file) setCaret(view.state.selection.main.head, PV.caret.p);
    else if (mode() === 'split') view.focus();
  };
  display();
  dialog.showModal();
  (caption.disabled ? (figures.length > 1 ? select : cancel) : caption).focus();
}
