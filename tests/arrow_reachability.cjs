// Explore the full graph of pointer/arrow-reachable states in each rendered pane.
// Each tested transition is a real Playwright key press from a replayed user gesture.
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const url=process.env.GOATEX_URL||'http://localhost:8000';
const sparse=[
  '\\documentclass{article}','\\pagestyle{empty}','\\begin{document}',
  '\\null\\newpage','\\noindent ABCD\\par',
  '\\noindent E $a+b$ F\\par','\\noindent \\textbf{GH}\\par',
  '\\newpage','\\null\\newpage','\\null\\newpage','\\null\\newpage','\\null\\newpage',
  '\\section{S}\\label{sec:s}','\\noindent I~\\ref{sec:s} J\\par',
  '\\noindent WXYZ.\\par','\\newpage','\\null','\\end{document}'
].join('\n');
const mixed=[
  '\\documentclass{article}','\\pagestyle{empty}','\\begin{document}',
  '\\noindent ABCD\\par','\\section{S}\\label{p}','\\noindent L $x+y$ R.',
  '\\[u=v\\]','\\noindent GH \\cite{k} J \\ref{p} K.','\\begin{thebibliography}{1}',
  '\\bibitem{k} Z.','\\end{thebibliography}','\\noindent WXYZ.','\\end{document}'
].join('\n');
const allKeys=['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Control+ArrowLeft','Control+ArrowRight','Control+ArrowUp','Control+ArrowDown'];
const backward=key=>/Arrow(?:Left|Up)$/.test(key);
async function settled(page){
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
}
async function state(page){
  return page.evaluate(()=>{
    const c=PV.cd,caret=PV.caret;
    if(!c||!caret)throw Error('Missing rendered caret, active element: '+document.activeElement?.id);
    const scale=pageScale(c.p);
    return {p:c.p,o:caret.offset,x:c.x*scale,y:c.v*scale,gen:caret.generated?.label||'',
      sel:selRange(),peek:PV.fb?.view?.textContent||'',focus:document.activeElement?.id};
  });
}
function sameInk(a,b){return a.p===b.p&&Math.abs(a.x-b.x)<=.25&&Math.abs(a.y-b.y)<=.25;}
function changed(a,b){
  return !sameInk(a,b)||a.sel?.join(',')!==b.sel?.join(',')||a.peek!==b.peek;
}
function identity(s){return [s.p,s.o,Math.round(s.x*4),Math.round(s.y*4),s.gen,s.sel?.join(':'),s.peek].join('/');}
async function gather(page,source){
  return page.evaluate(async src=>{
    const anchors=[],blank=[],populated=[],edges={};
    for(let n=1;n<=PV.pages;n++){
      const pg=await getPage(PV.hashes[n]),k=pageScale(n);
      const glyphs=pg.ops.filter(op=>op.t==='g');
      if(!glyphs.length){blank.push(n);continue;}
      populated.push(n);
      // Include near and far sides of every actual glyph, including generated marks.
      // This also seeds positions reachable by clicking inside an equation.
      for(const op of glyphs){
        const g=glyphInfo(pg.fonts[op.f],op.c);if(!g||g.a<=0||g.space)continue;
        const x=op.X,y=op.Y+(g.top+g.bottom)*op.sc/2;
        for(const fraction of [.17,.83])anchors.push({p:n,x:(x+op.sc*g.a*fraction)*k,y:y*k});
      }
      for(const [name,word] of [['first','ABCD'],['last','WXYZ']]){
        const w=pageWords(pg).find(w=>w.t===word);
        if(name==='first'&&w)edges.first={p:n,x:w.x0*k,y:w.v*k,o:src.indexOf(word)};
        if(name==='last'){
          const period=src.indexOf('WXYZ.')+4, op=glyphs.find(g=>srcOff(srcPg(pg),g)===period);
          if(op){const g=glyphInfo(pg.fonts[op.f],op.c);edges.last={p:n,x:(op.X+op.sc*g.a)*k,y:op.Y*k,o:period+1};}
        }
      }
    }
    return {anchors,blank,populated,edges};
  },source);
}
async function click(page,anchor){
  if(await page.evaluate(()=>!!PV.fb||!!PV.cb))await page.keyboard.press('Escape');
  const pos=await page.evaluate(async({p,x,y})=>{
    const el=pgEl(p),view=document.querySelector('#pages');
    const vp=view.getBoundingClientRect();
    view.scrollTop+=el.getBoundingClientRect().top+y-vp.top-vp.height/2;
    await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const rect=el.getBoundingClientRect();return {x:rect.left+x,y:rect.top+y};
  },anchor);
  await page.mouse.click(pos.x,pos.y);await page.mouse.move(5,5);await settled(page);
}
async function restore(page,path){
  await click(page,page.neutralAnchor);
  await click(page,path.anchor);
  for(const key of path.keys){await page.keyboard.press(key);await settled(page);}
}
async function audit(browser,mode,kind){
  const source=kind==='mixed'?mixed:sparse, keys=allKeys;
  const page=await browser.newPage({viewport:{width:1100,height:800},reducedMotion:'reduce'});
  const faults=[],samples=[],states=new Map(),edgesTested=new Set(),graph=new Map();let total=0;
  try{
    const response=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/preview.js'));
    await page.goto(url);
    const sha=createHash('sha256').update(await (await response).body()).digest('hex');
    console.log(mode,kind,'preview',sha);
    await page.evaluate(async src=>{
      const id=await LP.create('Exhaustive arrow audit',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');
    },source);
    await page.waitForFunction(p=>{
      const pg=pageNow(PV.hashes[p]);
      return LT.ready&&LT.coldDone&&(!LT.fetchedN||LT.restarts>=4)&&pg&&srcPg(pg)&&PV.srct[p]?.text===docText()&&(p===1||PV.srct[7]?.text===docText())&&(p!==1||pageWords(pg).some(w=>w.t==='WXYZ')&&!pageWords(pg).some(w=>w.t.includes('?')))&&/ready|complete/.test(document.querySelector('#pstat').textContent);
    },kind==='mixed'?1:2,{timeout:120000});
    if(mode==='Split'){await page.locator('#vsplit').click();await settled(page);}
    const {anchors,blank,populated,edges}=await gather(page,source);
    assert.deepEqual(populated,kind==='mixed'?[1]:[2,7]);assert.deepEqual(blank,kind==='mixed'?[]:[1,3,4,5,6,8]);
    assert(edges.first&&edges.last);
    function edge(s,key){const e=backward(key)?edges.first:edges.last;return !s.sel&&s.o===e.o&&sameInk(s,e);}
    function record(s,path){
      const id=identity(s);
      if(!states.has(id))states.set(id,{s,path});
      return id;
    }
    function fail(msg){faults.push(msg);if(samples.length<14){samples.push(msg);console.log('FAIL',mode,msg);}}
    page.neutralAnchor=anchors[0];
    for(const anchor of anchors){await click(page,page.neutralAnchor);await click(page,anchor);record(await state(page),{anchor,keys:[]});}
    const tours={};
    if(kind==='mixed'){
      for(const [key,outward] of [['ArrowRight','ArrowLeft'],['ArrowLeft','ArrowRight']]){
        const start=[...states.values()].find(({s})=>edge(s,outward));
        assert(start,'pointer can reach the starting exterior for '+key);
        await restore(page,start.path);
        const path={anchor:start.path.anchor,keys:[...start.path.keys]},seen=new Set(),sequence=[];
        let current=await state(page);
        while(!seen.has(identity(current))){
          seen.add(identity(current));sequence.push(current);
          record(current,{anchor:path.anchor,keys:[...path.keys]});
          if(edge(current,key))break;
          await page.keyboard.press(key);await settled(page);path.keys.push(key);
          const next=await state(page);
          if(!changed(current,next)){fail(key+' continuous tour held at '+identity(current));break;}
          current=next;assert(sequence.length<400,'unbounded horizontal traversal');
        }
        if(!edge(current,key))fail(key+' continuous tour missed far edge from '+identity(current));
        console.log(mode,kind,key,'continuous tour',sequence.length+' states');tours[key]=sequence;
      }
    }
    for(const [id,{s,path}] of states){
      assert(states.size<400,'unbounded caret states');
      const transitions={};graph.set(id,transitions);
      for(const key of keys){
        await restore(page,path);
        const initial=await state(page);
        assert.equal(identity(initial),id,'gesture replay should reproduce its visible starting state: '+JSON.stringify(path));
        await page.keyboard.press(key);await settled(page);const result=await state(page);total++;
        assert.equal(result.focus,'pkb');assert.equal(await page.evaluate(()=>docText()),source);
        const isEdge=edge(s,key),delta=changed(s,result);
        if(isEdge)edgesTested.add(key);
        if(!delta&&!isEdge)fail(key+' held at '+id);
        if(isEdge&&delta)fail(key+' moved past true '+(backward(key)?'start':'end')+' from '+id+' to '+identity(result));
        transitions[key]=record(result,{anchor:path.anchor,keys:[...path.keys,key]});
      }
    }
    if(kind==='mixed'){
      for(const token of ['$x+y$','\\[u=v\\]']){
        const a=source.indexOf(token),b=a+token.length;
        for(const [key,sequence] of Object.entries(tours)){
          const forward=key==='ArrowRight',i=sequence.findIndex(s=>s.sel?.[0]===a&&s.sel[1]===b);
          if(i<1||!sequence[i].peek||sequence[i+1]?.sel||sequence[i+1]?.o!==(forward?b:a))
            fail(key+' must box '+token+' then collapse to the far exterior in one further press');
        }
      }
      for(const token of ['\\cite{k}','\\ref{p}']){
        const a=source.indexOf(token),b=a+token.length;
        for(const sequence of Object.values(tours)){
          for(const o of [a,b])assert(sequence.some(s=>s.o===o&&s.peek===token),'missing field boundary '+token+' @ '+o);
        }
      }
      for(const gen of ['section number','bibliography heading','bibliography label']){
        assert(Object.values(tours).every(sequence=>sequence.some(s=>s.gen===gen)),'missing generated caret '+gen);
      }
    }
    for(const word of ['ABCD','GH','WXYZ.']){
      const off=source.indexOf(word);
      for(let i=0;i<=word.length;i++)assert([...states.values()].some(({s})=>s.o===off+i&&!s.sel),'missing glyph boundary '+word+'+'+i);
    }
    assert.equal(edgesTested.size,keys.length,'tested both outward directions at each true boundary');
    for(const key of keys){
      for(const [start,{s}] of states){
        let at=start;const seen=new Set();
        while(!seen.has(at)&&!edge(states.get(at).s,key)){seen.add(at);at=graph.get(at)[key];}
        if(!edge(states.get(at).s,key)&&graph.get(at)[key]!==at){fail(key+' repeats a cycle from '+identity(s)+' at '+at);break;}
      }
    }
    console.log(mode,kind,states.size+' reachable states, '+total+' actual arrow transitions, '+faults.length+' defects; pages '+populated.join(','));
    if(faults.length)throw Error(mode+' has '+faults.length+' arrow defects');
  }finally{await page.close();}
}
// The last editable period and the generated numeral below it are separate targets.
async function numberedEnd(browser,mode){
  const page=await browser.newPage({viewport:{width:1100,height:800},reducedMotion:'reduce'});
  const src=['\\documentclass{article}','\\begin{document}','\\noindent ABCD\\par',
    '\\noindent EFGH\\par','\\noindent WXYZ.','\\end{document}'].join('\n');
  try{
    await page.goto(url);
    await page.evaluate(async src=>{
      const id=await LP.create('Numbered document edge',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');
    },src);
    await page.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.pages===1&&PV.srct[1]?.text===docText()&&/ready|complete/.test(document.querySelector('#pstat').textContent),null,{timeout:120000});
    if(mode==='Split'){await page.locator('#vsplit').click();await settled(page);}
    const ink=await page.evaluate(async src=>{
      const p=1,pg=await getPage(PV.hashes[p]),k=pageScale(p),sp=srcPg(pg),ws=pageWords(pg);
      const points={};for(const token of ['BC','FG','YZ','.']){
        const op=pg.ops.find(g=>g.t==='g'&&srcOff(sp,g)===src.indexOf(token));
        if(!op)throw Error('Missing ink for '+token);
        const g=glyphInfo(pg.fonts[op.f],op.c);points[token]={p,x:(op.X+op.sc*g.a*.45)*k,y:(op.Y+op.sc*(g.top+g.bottom)/2)*k};
      }
      const foot=ws.at(-1);if(foot.t!=='1')throw Error('Expected printed page number');
      points.footer={p,x:(foot.x0+foot.x1)/2*k,y:(foot.y0+foot.y1)/2*k};
      return points;
    },src);
    for(const key of ['ArrowRight','ArrowDown','Control+ArrowRight','Control+ArrowDown']){
      await click(page,ink['.']);let last=await state(page);
      for(let n=0;n<5&&last.gen!=='page number';n++){
        await page.keyboard.press(key);await settled(page);const next=await state(page);
        assert(changed(last,next),key+' held before the numbered footer at '+identity(last));last=next;
      }
      assert.equal(last.gen,'page number',key+' must reach final printed page number');
      await page.keyboard.press(key);await settled(page);assert.equal(identity(await state(page)),identity(last),key+' crosses numbered document edge');
    }
    for(const key of ['ArrowLeft','ArrowUp','Control+ArrowLeft','Control+ArrowUp']){
      await click(page,ink.footer);const f=await state(page);assert.equal(f.gen,'page number');
      await page.keyboard.press(key);await settled(page);assert(changed(f,await state(page)),key+' trapped on final generated page number');
    }
    for(const [key,allowed] of [['Control+ArrowUp',['ABCD','EFGH']],['Control+ArrowDown',['WXYZ.']]]){
      await click(page,ink.FG);const before=await state(page);
      await page.keyboard.press(key);await settled(page);const after=await state(page);
      assert(changed(before,after)&&allowed.some(w=>src.indexOf(w)===after.o),
        key+' from middle of second paragraph went to '+identity(after)+'; expected start of '+allowed.join(' or '));
    }
    assert.equal(await page.evaluate(()=>docText()),src);
    console.log(mode,'numbered footer, terminal period, and paragraph jumps passed');
  }finally{await page.close();}
}

(async()=>{const browser=await chromium.launch(),fail=[];try{
  for(const mode of (process.env.ARROW_MODES||'Document,Split').split(','))try{for(const kind of (process.env.ARROW_FIXTURES||'sparse,mixed').split(',')){
    if(kind==='sparse')await numberedEnd(browser,mode);
    await audit(browser,mode,kind);
  }}catch(e){fail.push(e.message);console.error(mode,e);}
}finally{await browser.close();}if(fail.length)process.exitCode=1;})();
