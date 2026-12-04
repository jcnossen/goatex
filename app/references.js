// Reference import for local and hosted projects. Project writes use the editor's versioned file API.
const References = (() => {
  const validKey = /^[a-z0-9][a-z0-9_.:+/-]*$/i;
  function bibFields(text) {
    // Read literal field values for identifying DOIs and rendering inline bibliographies.
    // The .bib file always receives the original record, including macros and formatting.
    const fields = {};
    let i = text.indexOf(',') + 1;
    while (i > 0 && i < text.length) {
      const field = /^\s*,?\s*([\w-]+)\s*=\s*/.exec(text.slice(i));
      if (!field) break;
      i += field[0].length;
      const start = i, open = text[i];
      if (open === '{' || open === '"') {
        let depth = 0;
        for (i++; i < text.length; i++) {
          const ch = text[i];
          if (ch === '\\') { i++; continue; }
          if (!depth && ch === (open === '{' ? '}' : '"')) break;
          if (ch === '{') depth++;
          if (ch === '}') depth--;
        }
        fields[field[1].toLowerCase()] = text.slice(start + 1, i++);
      } else {
        const bare = /^[^\s,})]+/.exec(text.slice(i));
        if (!bare) break;
        fields[field[1].toLowerCase()] = bare[0]; i += bare[0].length;
      }
    }
    return fields;
  }
  function parse(raw) {
    const text = raw.trim();
    const head = /^@([a-z]+)\s*([{(])\s*([^,\s]+)\s*,/i.exec(text);
    if (!head || !validKey.test(head[3]) || /^(comment|string|preamble)$/i.test(head[1])) throw Error('Enter one BibTeX entry with a citation key.');
    let depth = 0, quote = false, end = -1;
    for (let i = head[0].length; i < text.length; i++) {
      const c = text[i];
      if (c === '\\') { i++; continue; }
      if (!depth && c === '"') quote = !quote;
      if (!depth && !quote && c === (head[2] === '{' ? '}' : ')')) { end = i; break; }
      if (c === '{') depth++;
      if (c === '}' && --depth < 0) break;
    }
    if (end !== text.length-1 || !/\w+\s*=/.test(text.slice(head[0].length,end))) throw Error('Check the BibTeX fields and closing bracket. Add one entry at a time.');
    const fields = bibFields(text);
    const formatted = fields.title && [fields.author, fields.title, fields.journal || fields.publisher, fields.year].filter(Boolean).join('. ') + '.';
    return {text, key:head[3], doi:fields.doi?.trim().toLowerCase(), formatted};
  }
  function literal(s) {
    return s.trim().replace(/[\\~^%&#_${}]/g,c=>({'\\':'\\textbackslash{}','~':'\\textasciitilde{}','^':'\\textasciicircum{}'})[c] || '\\'+c);
  }
  function folded(s) {
    return String(s || '').normalize('NFKD').replace(/\p{M}/gu,'').toLowerCase();
  }
  function authorYear(fields) {
    const first = (fields.author || fields.editor || '').split(/\s+and\s+/i)[0].trim();
    const parts = first.split(/\s+/);
    let start = parts.length - 1;
    while (start > 0 && /^\p{Ll}/u.test(parts[start-1])) start--;
    const family = first.includes(',') ? first.split(',')[0] : parts.slice(start).join(' ');
    const slug = s => folded(s).replace(/[^a-z0-9]/g,'');
    const stem = slug(family) || slug((fields.title || '').split(/\s+/)[0]) || 'ref';
    return stem + (String(fields.year || fields.date || '').match(/\d{4}/)?.[0] || 'nd');
  }
  function matches(entry, query) {
    const text = folded([entry.key,entry.alias,entry.what].filter(Boolean).join(' '));
    return folded(query).trim().split(/\s+/).every(word => text.includes(word));
  }
  function withKey(text,key) {
    return text.replace(/^(@\w+\s*[{(]\s*)[^,\s]+/i, (_,head) => head+key);
  }
  function uniqueKey(ref, keys) {
    const used = new Set(keys.map(k => k.toLowerCase()));
    const base = ref.key;
    if (!used.has(base.toLowerCase())) return;
    if (!ref.auto) throw Error('The key '+base+' is already used. Choose a different citation key.');
    for (let i=1; ; i++) {
      let n=i, suffix='';
      while (n) {n--; suffix=String.fromCharCode(97+n%26)+suffix; n=Math.floor(n/26);}
      if (!used.has((base+suffix).toLowerCase())) {
        ref.key=base+suffix; ref.text=withKey(ref.text,ref.key); return;
      }
    }
  }
  function manual(f) {
    const title=f.title.value.trim(), author=f.author.value.trim(), year=f.year.value.trim(), source=f.source.value.trim();
    if (!title) throw Error('Enter a title.');
    const key=f.key.value.trim() || authorYear({author,title,year});
    if (!validKey.test(key)) throw Error('Use a citation key such as smith2024.');
    const fields=[['title',title],['author',author],['year',year],['howpublished',source]];
    return {key,auto:!f.key.value.trim(),text:`@misc{${key},\n`+fields.filter(([,v])=>v).map(([k,v])=>`  ${k} = {${literal(v)}}`).join(',\n')+'\n}',
      formatted:[author,title,source,year].filter(Boolean).map(literal).join('. ')+'.'};
  }
  function visible(text) {
    return text.replace(/(?:\\[\s\S]|%[^\n]*)/g,m=>m[0]==='%'?' '.repeat(m.length):m);
  }
  function bibPath(main,name) {
    const parts=main.split('/').slice(0,-1);
    if (!name || /[\\{}:#%\0]/.test(name) || name.startsWith('/')) throw Error('Set a project-relative bibliography path in the LaTeX source.');
    for (const part of name.split('/')) {
      if (!part || part==='.') continue;
      if (part==='..') { if (!parts.length) throw Error('This bibliography is outside the project.'); parts.pop(); }
      else parts.push(part);
    }
    return parts.join('/')+(/\.bib$/i.test(name)?'':'.bib');
  }
  async function read(repo,path,allowMissing) {
    const r=await api('/api/file?'+new URLSearchParams({repo,path}));
    if (allowMissing && r.status===404) return {content:'',hash:await sha1hex('')};
    if (!r.ok) throw Error(`Could not read ${path}.`);
    return r.d;
  }
  async function write(repo,path,file,content) {
    if (content===file.content) return;
    if (localStorage.getItem('gtxUnsaved:'+repo+':'+path)!==null || (LT.unsaved?.repo===repo && LT.unsaved.path===path)) throw Error(`Save pending edits in ${path} first.`);
    const r=await api('/api/file',{repo,path,base:file.hash,content});
    if (!r.ok) throw Error(r.status===409?`${path} changed. Try again to use the latest version.`:`Could not save ${path}.`);
  }
  function append(text,ref) {
    const headers = [...text.matchAll(/^[ \t]*@\w+\s*[{(]\s*([^,\s]+)\s*,/gmi)];
    for (const [i, header] of headers.entries()) {
      const key = header[1], record = text.slice(header.index, headers[i + 1]?.index ?? text.length).trim();
      const sameDoi = ref.doi && bibFields(record).doi?.trim().toLowerCase() === ref.doi;
      if ((sameDoi || record === ref.text || (ref.auto && withKey(record,ref.key) === ref.text)) && validKey.test(key)) {
        ref.key = key; // Reuse the key already used by this project.
        return text;
      }
    }
    uniqueKey(ref, headers.map(h=>h[1]));
    return text+(text && !text.endsWith('\n')?'\n':'')+(text.trim()?'\n':'')+ref.text+'\n';
  }
  // Bibliographies linked by the active document, including papers that have not been cited yet.
  async function projectEntries() {
    const repo=S.repo, main=docs().includes(S.file)?S.file:S.doc, file=S.file;
    if (!main) return [];
    const active=docText(), root=main===file?active:(await read(repo,main)).content;
    const entries=docCites(visible(root),''), paths=new Set();
    for (const m of visible(root).matchAll(/\\(bibliography|addbibresource)\s*(?:\[[^\]]*\]\s*)?\{([^{}]*)\}/g)) {
      for (const n of m[1]==='bibliography'?m[2].split(','):[m[2]]) paths.add(bibPath(main,n.trim()));
    }
    await Promise.all([...paths].map(async path=>{
      const content=(await read(repo,path,true)).content, re=/^[ \t]*@(\w+)\s*[{(]\s*([^,\s]+)\s*,/gmi;
      const headers=[...content.matchAll(re)];
      for (const [i,m] of headers.entries()) {
        if (!validKey.test(m[2]) || /^(comment|string|preamble)$/i.test(m[1])) continue;
        const fields=bibFields(content.slice(m.index,headers[i+1]?.index ?? content.length));
        entries.push({key:m[2],alias:authorYear(fields),what:[fields.title,fields.author,fields.year].filter(Boolean).join(' · ').replace(/[{}]/g,'')});
      }
    }));
    return entries;
  }

  // Cache public autocomplete responses in this tab. Existing suggestions filter locally
  // on every keystroke while a quiet period coalesces requests for the latest prefix.
  const queries=new Map();
  let pausedUntil=0;
  function typeahead(input, show) {
    let timer, request;
    const normalize=s=>s.trim().replace(/\s+/g,' ').toLowerCase();
    function cancel() { clearTimeout(timer); request?.abort(); }
    function update() {
      cancel();
      const q=normalize(input.value);
      if (q.length<3 || q.length>200 || /^(?:https?:|doi:|10\.\d)/i.test(q)) {show([],'');return;}
      if (queries.has(q)) {show(queries.get(q),'');return;}
      const matches=new Map(), words=q.split(' ');
      for (const papers of queries.values()) for (const p of papers) {
        if (words.every(w=>(p.title+' '+p.detail).toLowerCase().includes(w))) matches.set(p.id,p);
      }
      const cached=[...matches.values()].slice(0,8);
      show(cached,'');
      timer=setTimeout(async()=>{
        if (Date.now()<pausedUntil) {show(cached,'Paper suggestions are rate-limited. Try again shortly.');return;}
        const active=request=new AbortController();
        try {
          const resp=await fetch('https://api.openalex.org/autocomplete/works?'+new URLSearchParams({q}),{signal:active.signal,credentials:'omit',referrerPolicy:'no-referrer'});
          if (resp.status===429) {
            pausedUntil=Date.now()+1000*(Number(resp.headers.get('Retry-After')) || 30);
            throw Error('Paper suggestions are rate-limited. Try again shortly.');
          }
          if (!resp.ok) throw Error('Paper suggestions are unavailable.');
          const data=await resp.json();
          const papers=(data.results||[]).map(r=>({id:String(r.short_id || r.id).split('/').pop(),
            title:r.display_name || '',detail:r.hint || ''})).filter(p=>/^W\d+$/.test(p.id) && p.title).slice(0,8);
          if (active.signal.aborted) return;
          queries.set(q,papers);
          if (queries.size>128) queries.delete(queries.keys().next().value);
          show(papers,papers.length?'':'No matching papers.');
        } catch(e) {if (!active.signal.aborted) show(cached,e.message || 'Paper suggestions are unavailable.');}
      },250);
    }
    input.addEventListener('input',update);
    return {update,cancel,dispose(){cancel();input.removeEventListener('input',update);}};
  }
  function paperButton(p,choose) {
    const b=document.createElement('button'), title=document.createElement('strong'), detail=document.createElement('small');
    b.type='button'; title.textContent=p.title; detail.textContent=p.detail;
    b.append(title,detail); b.onclick=()=>choose(p); return b;
  }
  async function openAlexRecord(p,signal) {
    const r=await fetch('https://api.openalex.org/works/'+p.id,{signal,credentials:'omit',referrerPolicy:'no-referrer'});
    if (!r.ok) throw Error('Could not retrieve this OpenAlex record.');
    const w=await r.json(), authors=(w.authorships||[]).map(a=>a.author?.display_name).filter(Boolean);
    const doi=(w.doi||'').replace(/^https?:\/\/doi\.org\//i,''), journal=w.primary_location?.source?.display_name;
    const fields=[['title',String(w.display_name || p.title).replace(/<\/?(?:i|b|sub|sup)>/gi,'')],['author',authors.map(n=>literal(n)).join(' and ')],['year',w.publication_year],
      ['journal',journal],['doi',doi],['url',w.doi || w.id]];
    const key=authorYear({author:authors[0],year:w.publication_year,title:p.title}), type=w.type==='article' && journal?'article':'misc';
    return '@'+type+'{'+key+',\n'+fields.filter(([,v])=>v).map(([k,v])=>'  '+k+' = {'+(k==='author'?v:literal(String(v)))+'}').join(',\n')+'\n}';
  }
  async function open({citation,paper}={}) {
    const d=$('#refdialog'), f=d.querySelector('form').elements;
    const repo=S.repo, file=S.file, view=S.view;
    if (!view || d.open || !file) return;
    const bibOnly=/\.bib$/i.test(file), main=docs().includes(file)?file:S.doc;
    const doc=view.state.doc, original=doc.toString(), src=visible(original);
    const offset=mode()==='doc'?(PV.caret?.file===file?PV.caret.offset:null):view.state.selection.main.head;
    const begin=/\\begin\s*\{document\}/.exec(src), end=src.search(/\\end\s*\{document\}/);
    const canCite=!bibOnly && Number.isInteger(offset) && (file!==main || (begin && offset>=begin.index+begin[0].length && offset<=end));
    d.querySelector('form').reset();
    const status=d.querySelector('[role=status]'), results=d.querySelector('.refresults');
    d.querySelector('.refplacement').hidden = canCite || bibOnly;
    f.cite.checked=!!canCite; f.cite.parentElement.hidden=!canCite;
    if (citation) {f.cite.checked=true;f.cite.parentElement.hidden=true;d.querySelector('.refplacement').hidden=true;}
    let request,busy=false, suggestedKey=null;
    const suggestions=typeahead(f.query,(papers,statusText)=>{
      request?.abort(); f.search.disabled=false;
      results.replaceChildren(...papers.map(p=>paperButton(p,pickPaper)));
      message(statusText || (papers.length?'Select a paper to review its BibTeX.':''));
    });
    async function pickPaper(p) {
      suggestions.cancel(); request?.abort(); request=new AbortController();
      const signal=request.signal;
      results.replaceChildren(); message('Getting paper details…');
      try {
        const record=await openAlexRecord(p,signal);
        if (!signal.aborted) {showRecord(record);}
      } catch(e) {if (!signal.aborted) message(e.message);}
    }
    const message=s=>{status.textContent=s;};
    function showRecord(raw) {
      const ref=parse(raw); suggestedKey=authorYear(bibFields(ref.text));
      f.method.value='bibtex'; panels(); f.record.value=withKey(ref.text,suggestedKey); f.record.focus();
    }
    function panels() {
      suggestions.cancel(); request?.abort(); f.search.disabled=false;
      for (const el of d.querySelectorAll('[data-ref-mode]')) el.hidden=el.dataset.refMode!==f.method.value;
      f.save.hidden=f.method.value==='search';
      results.replaceChildren(); message('');
    }
    async function lookup(doi) {
      suggestions.cancel(); request?.abort(); request=new AbortController();
      const signal=request.signal;
      f.search.disabled=true; results.replaceChildren(); message(doi?'Getting BibTeX…':'Searching Crossref…');
      try {
        const url=doi?'https://api.crossref.org/works/'+encodeURIComponent(doi)+'/transform/application/x-bibtex'
          :'https://api.crossref.org/works?'+new URLSearchParams({'query.bibliographic':f.query.value.trim(),rows:'6',select:'DOI,title,author,issued,container-title'});
        const response=await fetch(url,{signal,credentials:'omit',referrerPolicy:'no-referrer'});
        if (!response.ok) throw Error(response.status===404?'Crossref has no record for that DOI. Try pasting BibTeX.':'Crossref is unavailable. Try again, paste BibTeX, or enter details.');
        if (doi) {
          const record=await response.text();
          if (!signal.aborted) showRecord(record);
          return;
        }
        const {items}=(await response.json()).message;
        if (signal.aborted) return;
        for (const item of items.filter(i=>i.DOI && i.title?.[0])) {
          const button=document.createElement('button'), title=document.createElement('strong'), detail=document.createElement('small');
          button.type='button'; title.textContent=item.title[0].replace(/<[^>]*>/g,'');
          const authors=(item.author||[]).slice(0,3).map(a=>a.family||a.name).filter(Boolean).join(', ');
          detail.textContent=[authors,item.issued?.['date-parts']?.[0]?.[0],item['container-title']?.[0],item.DOI].filter(Boolean).join(' · ');
          button.append(title,detail); button.onclick=()=>lookup(item.DOI); results.append(button);
        }
        message(results.children.length?'Select a paper to review its BibTeX.':'No matches. Try a DOI, paste BibTeX, or enter details.');
      } catch(e) { if (!signal.aborted) message(e instanceof TypeError?'Could not reach Crossref. Paste BibTeX or enter details instead.':e.message); }
      finally {if (!signal.aborted) f.search.disabled=false;}
    }
    function find() {
      const term=f.query.value.trim();
      if (!term) {f.query.focus();return;}
      const doi=term.replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i,'');
      lookup(/^10\.\d{4,9}\/\S+$/i.test(doi)?doi:null);
    }
    function current() {
      if (!d.open || S.repo!==repo || S.file!==file || S.view!==view || view.state.doc!==doc) throw Error('The document changed. Reopen Add reference to use its current cursor.');
    }
    async function add() {
      if (busy) return;
      if (f.method.value==='search') {find();return;}
      busy=true; f.save.disabled=true;
      try {
        current();
        const ref=f.method.value==='manual'?manual(f):parse(f.record.value);
        if (f.method.value==='bibtex') ref.auto=ref.key===suggestedKey;
        if (bibOnly) {
          const next=append(original,ref);
          if (next!==original) view.dispatch({changes:{from:doc.length,insert:next.slice(original.length)},userEvent:'input'});
        } else {
          const root=file===main?{content:original}:await read(repo,main);
          const tex=visible(root.content), endDoc=/\\end\s*\{document\}/.exec(tex);
          if (!endDoc) throw Error('Open the main LaTeX document to set up its bibliography.');
          const inline=/\\end\s*\{thebibliography\}/.exec(tex);
          const bib=/\\bibliography\s*\{([^}]+)\}/.exec(tex), resource=/\\addbibresource(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}/.exec(tex);
          const cite=!!citation || (f.cite.checked && canCite);
          let block='', pos=(bib||endDoc).index;
          if (inline && !bib && !resource) {
            if (!ref.formatted) throw Error('This document uses an inline bibliography. Choose Enter details to add an item.');
            uniqueKey(ref, [...tex.matchAll(/\\bibitem(?:\[[^\]]*\])?\s*\{([^}]+)\}/g)].map(m=>m[1]));
            pos=inline.index; block+='\\bibitem{'+ref.key+'} '+ref.formatted+'\n';
          } else {
            const name=resource?resource[1]:bib?bib[1].split(',')[0].trim():'references';
            const path=bibPath(main,name), existing=await read(repo,path,true);
            current(); await write(repo,path,existing,append(existing.content,ref));
            if (S.repo===repo && !S.info.files.includes(path)) {S.info.files.push(path); S.info.files.sort(); $('.side').innerHTML=sideHtml(file); bindSide();}
            if (!resource && !bib) {
              let setup=(/\\bibliographystyle\s*\{/.test(tex)?'':'\\bibliographystyle{plain}\n')+'\\bibliography{references}\n';
              if (/\\documentclass(?:\[[^\]]*\])?\s*\{beamer\}/.test(tex)) setup='\\begin{frame}[allowframebreaks]{References}\n'+setup+'\\end{frame}\n';
              block+=setup;
            } else if (resource && !/\\printbibliography\b/.test(tex)) block+='\\printbibliography\n';
          }
          const cmd=(cite?'\\cite{':'\\nocite{')+ref.key+'}';
          if (!cite && !tex.includes(cmd) && !inline) block=cmd+'\n'+block;
          current();
          const changes=[];
          if (block) {
            block='\n'+block;
            if (file===main) changes.push({from:pos,insert:block});
            else await write(repo,main,root,root.content.slice(0,pos)+block+root.content.slice(pos));
          }
          current();
          if (citation) {
            const insert=citation.withKey(ref.key);
            if (insert!==null) changes.unshift({from:citation.from,to:citation.to,insert});
          } else if (cite) changes.unshift({from:offset,insert:cmd});
          changes.sort((a,b)=>a.from-b.from);
          if (changes.length) view.dispatch({changes,userEvent:'input'});
          if (LT.w && S.doc) LT.start(S.doc,true);
        }
        d.close(); $('#estat').textContent='Added reference '+ref.key;
      } catch(e) {message(e.message);}
      finally {busy=false; f.save.disabled=false;}
    }
    f.method.onchange=panels; f.search.onclick=find;
    f.query.onkeydown=e=>{if(e.key==='Enter'){e.preventDefault();find();}};
    d.querySelector('form').onsubmit=e=>{e.preventDefault();add();};
    f.cancel.onclick=()=>{if(!busy)d.close();};
    d.oncancel=e=>{if(busy)e.preventDefault();};
    d.onclose=()=>{suggestions.dispose();request?.abort();};
    panels(); d.showModal(); f.query.focus();
    if (paper) pickPaper(paper);
  }
  return {open,projectEntries,typeahead,paperButton,matches};
})();
