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

function editFigure() {
  const view = S.view, file = S.file, repo = S.repo, doc = view.state.doc;
  const text = doc.toString(), figures = figureFields(text);
  const dialog = $('#figdialog'), form = dialog.querySelector('form');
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
  select.onchange = display;
  cancel.onclick = () => dialog.close();
  form.onsubmit = event => {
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
    if (key !== f.label?.value && docLabels(text, '').some(item => item.key === key)) {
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
    if (changes.length) view.dispatch({changes:changes.sort((a,b) => a.from - b.from), userEvent:'input.figure'});
    dialog.close();
    if (mode() === 'doc' && PV.caret?.file === file) setCaret(view.state.selection.main.head, PV.caret.p);
    else if (mode() === 'split') view.focus();
  };
  display();
  dialog.showModal();
  (caption.disabled ? (figures.length > 1 ? select : cancel) : caption).focus();
}
