const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');const assert=require('node:assert/strict');
const host=process.env.GOATEX_URL||'http://localhost:8000';
const {createHash}=require('node:crypto');
const wraps=[
  '\\documentclass{article}','\\pagestyle{empty}','\\hyphenation{elec-tro-mag-net-ism}','\\begin{document}',
  '\\parindent=0pt\\hsize=55pt\\pretolerance=-1\\tolerance=10000',
  'Start electromagnetic ideas.\\par',
  'Alpha electro\\-magnetism ends.\\par',
  'Bravo electro\\discretionary{-}{}{}magnetism done.\\par',
  'Chair electro\\discretionary{X}{Y}{Z}magnetism calm.\\par',
  'On \\hbox{un\\discretionary{X}{Y}{Z}broken} next.\\par',
  'Final ordinary words wrap here.','\\end{document}'].join('\n');
const solitary=['\\documentclass{article}','\\pagestyle{empty}','\\begin{document}',
  '\\noindent un\\discretionary{X}{Y}{Z}broken.','\\end{document}'].join('\n');
const cols=['\\documentclass[twocolumn]{article}','\\pagestyle{empty}','\\begin{document}',
  '\\ttfamily\\raggedright\\parindent=0pt','Labcdefghijk\\par','Lm\\par','Lopqrstuvwxy\\par',
  '\\newpage','Rabcdefghijk\\par','Rm\\par','Ropqrstuvwxy\\par',
  '\\newpage','Sabcdefghijk\\par','Sm\\par','Sopqrstuvwxy\\par',
  '\\newpage','Tabcdefghijk\\par','Tm\\par','Topqrstuvwxy\\par','\\end{document}'].join('\n');
async function openBrowserPage(browser,mode,source){
  const page=await browser.newPage({permissions:['clipboard-read','clipboard-write'],viewport:{width:1100,height:800},reducedMotion:'reduce'});const script=page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/preview.js'));
  await page.goto(host);page.previewHash=createHash('sha256').update(await (await script).body()).digest('hex');
  await page.evaluate(async src=>{const id=await LP.create('Wrap and columns',[{path:'main.tex',data:new TextEncoder().encode(src)}]);go('local:'+id,'main.tex');},source);
  await page.waitForFunction(()=>LT.ready&&LT.coldDone&&(!LT.fetchedN||LT.restarts>=4)&&PV.srct[1]?.text===docText()&&/ready|complete/.test(document.querySelector('#pstat').textContent),null,{timeout:120000});
  if(mode==='Split')await page.locator('#vsplit').click();
  return page;
}
async function glyphs(page){
  return page.evaluate(async()=>{const out=[];
    for(let n=1;n<=PV.pages;n++){
      const p=await getPage(PV.hashes[n]),k=pageScale(n),sp=srcPg(p);
      for(const op of p.ops.filter(g=>g.t==='g')){
        const gi=glyphInfo(p.fonts[op.f],op.c);if(!gi||gi.space)continue;
        out.push({p:n,o:srcOff(sp,op),ch:gi.text,x:op.X*k,b:op.Y*k,end:(op.X+op.sc*gi.a)*k,y:(op.Y+op.sc*(gi.top+gi.bottom)/2)*k});
      }
    }return out;});
}
function linesOf(gs){const out=[];for(const g of gs){
  const row=out.at(-1);
  if(!row||row.p!==g.p||Math.abs(row.b-g.b)>.3||g.x<row.gs.at(-1).x-2){out.push({p:g.p,b:g.b,gs:[g]});}else row.gs.push(g);
}return out.map(r=>({...r,text:r.gs.map(g=>g.ch).join('')}));}

async function settle(page){await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));}
async function click(page,g,frac=.2){
  const pos=await page.evaluate(async({g,f})=>{
    const el=pgEl(g.p),pane=document.querySelector('#pages'),view=pane.getBoundingClientRect();
    pane.scrollTop+=el.getBoundingClientRect().top+g.y-view.top-view.height/2;
    await new Promise(r=>requestAnimationFrame(r));
    const r=el.getBoundingClientRect();return {x:r.left+g.x+(g.end-g.x)*f,y:r.top+g.y};
  },{g,f:frac});await page.mouse.click(pos.x,pos.y);await page.mouse.move(5,5);await settle(page);
}
async function read(page,rows){
  const cur=await page.evaluate(()=>{const c=PV.cd;return {p:c.p,o:PV.caret.offset,x:c.x*pageScale(c.p),b:c.v*pageScale(c.p),focus:document.activeElement?.id};});
  const candidates=rows.map((r,i)=>({r,i})).filter(({r})=>r.p===cur.p&&Math.abs(cur.b-r.b)<.5);
  candidates.sort((a,b)=>{function dist(r){return Math.max(r.gs[0].x-cur.x,0,cur.x-r.gs.at(-1).end);}return dist(a.r)-dist(b.r);});
  return {...cur,i:candidates[0]?.i??-1};
}
async function press(page,key,rows){await page.keyboard.press(key);await settle(page);return read(page,rows);}
const repr=s=>[s.i,s.o,s.x.toFixed(1),s.b.toFixed(1)].join('/');
async function tour(page,rows,dir,report){
  const right=dir>0,key=right?'ArrowRight':'ArrowLeft';
  const start=right?rows[0].gs[0]:rows.at(-1).gs.at(-1),end=right?rows.at(-1).gs.at(-1):rows[0].gs[0];
  // A period may be under two CSS pixels in Split. Click beyond its advance so the
  // browser's integer mouse coordinate is unambiguously at the outer edge.
  await click(page,start,right ? 0.1 : 1+1.5/(start.end-start.x));let c=await read(page,rows),last=null;
  if(c.o!==start.o+(right?0:1))report(key+' first pointer missed true exterior '+repr(c)+'; expected '+(start.o+(right?0:1)));
  const seen=new Set(),steps=[];
  for(let n=0;n<500;n++){
    steps.push(c);
    if(c.focus!=='pkb'){report(key+' lost keyboard focus');break;}
    if(c.i<0){report(key+' landed outside a printed baseline '+repr(c));break;}
    if(last&&last.i===c.i&&Math.abs(c.x-last.x)<.25&&last.o!==c.o)report(key+' changed only the source offset '+repr(last)+' -> '+repr(c));
    if(last && ((c.i-last.i)*dir<0 || (last.i===c.i&&(c.x-last.x)*dir<-.3)))report(key+' moved against reading order '+repr(last)+' -> '+repr(c));
    if(last && (right ? c.o<last.o : c.o>last.o))report(key+' reversed source '+repr(last)+' -> '+repr(c));
    if(c.o===end.o+(right?1:0)&&c.i===(right?rows.length-1:0)){
      const again=await press(page,key,rows);if(repr(again)!==repr(c))report(key+' moved past the exterior '+repr(c)+' -> '+repr(again));break;
    }
    if(seen.has(repr(c))){report(key+' revisited before exhaustion '+repr(c));break;}
    seen.add(repr(c));last=c;c=await press(page,key,rows);
  }
  if(steps.at(-1).o!==end.o+(right?1:0))report(key+' did not reach exterior');
  return steps;
}
async function check(browser,mode,kind){
  const src={cols,wraps,solitary}[kind],page=await openBrowserPage(browser,mode,src);
  const errors=[],report=msg=>{errors.push(msg);if(errors.length<=20)console.log(mode,kind,'FAIL',msg);};
  try{
    console.log(mode,kind,'served preview',page.previewHash);
    const rows=linesOf(await glyphs(page)),tours={};
    if(kind==='solitary'){
      assert.deepEqual(rows.map(r=>r.text),['unZbroken.']);
      for(const g of [rows[0].gs[0],rows[0].gs.at(-2)]){
        await click(page,g,.14);
        const live=await page.evaluate(()=>!!PV.caret&&!!PV.cd);
        if(!live)report('no caret on printed '+g.ch+' at '+g.o+' in a document containing only unZbroken.');
      }
      if(errors.length)return errors;
    }
    for(const dir of [1,-1]){const steps=await tour(page,rows,dir,report);tours[dir]=steps;
      console.log(mode,kind,dir,'steps',steps.length);
      // Check the source character against a real edge of its own painted glyph, on its own row.
      // At a soft wrap the same offset can belong to either row, so one edge of each letter is sufficient.
      rows.forEach((r,i)=>{
        const positions=steps.filter(s=>s.i===i),missing=r.gs.filter(g=>{
          if(g.o<0||src[g.o]!==g.ch||!/[A-Za-z]/.test(g.ch))return false;
          return !positions.some(s=>(s.o===g.o&&Math.abs(s.x-g.x)<1.2)||(s.o===g.o+1&&Math.abs(s.x-g.end)<1.2));
        });
        if(missing.length)report((dir>0?'Right':'Left')+' skips '+missing.map(g=>g.ch).join('')+' at '+missing[0].o+' on printed row '+i+' '+r.text);
      });
    }
    if(kind==='wraps'||kind==='solitary'){
      for(const row of rows.filter(r=>/electroX|Ymagnetism|unZbroken/.test(r.text))){
        for(let i=1;i<row.gs.length;i++){
          const left=row.gs[i-1],right=row.gs[i];
          if(left.o+1===right.o||Math.abs(left.end-right.x)>1)continue;
          for(const [g,f,offset] of [[left,.79,left.o+1],[right,.21,right.o]]){
            await click(page,g,f);const c=await read(page,rows);
            if(c.i!==rows.indexOf(row)||c.o!==offset)
              report('click '+(f>.5?'end of ':'start of ')+g.ch+' in '+row.text+' chose '+repr(c)+'; expected source '+offset);
          }
        }
      }
    }
    if(kind==='wraps'){
      assert(rows.some(r=>r.gs.some(g=>g.ch==='-'&&g.o===-1)),'fixture has a genuine automatic line-end hyphen');
      for(const token of ['electro-','electroX','Ymagnetism','unZbroken'])assert(rows.some(r=>r.text.includes(token)),'fixture has '+token);
      for(let i=0;i<rows.length;i++){
        const row=rows[i],g=row.gs[Math.min(2,row.gs.length-1)];
        for(const [key,d] of [['ArrowDown',1],['ArrowUp',-1]]){
          const next=rows[i+d];if(!next)continue;
          await click(page,g,.14);const c=await read(page,rows);
          if(c.i!==i){report('pointer missed '+row.text+' for '+key+' at '+repr(c));continue;}
          const result=await press(page,key,rows);
          if(result.i!==i+d){report(key+' skips a wrapped row '+repr(c)+' -> '+repr(result)+' wanted '+next.text);continue;}
          const wanted=Math.min(...next.gs.flatMap(g=>[Math.abs(g.x-c.x),Math.abs(g.end-c.x)]));
          if(Math.abs(result.x-c.x)>wanted+1.5)report(key+' loses preferred x from '+row.text+' to '+next.text+' '+repr(c)+' -> '+repr(result));
        }
      }
      // Exercise pointer placement independently of both keyboard tours, including the continuation.
      for(const r of rows.filter(r=>['tromagnetic','electro-','electroX','Ymagnetism','unZbroken'].includes(r.text))){
        const g=r.gs.find((g,i)=>i>2&&/[a-z]/.test(g.ch)&&src[g.o]===g.ch);
        if(!g)continue;
        await click(page,g,.14);const c=await read(page,rows);
        if(c.o!==g.o||c.i!==rows.indexOf(r)){
          report('pointer on printed '+g.ch+' at '+g.o+' in '+r.text+' lands at '+repr(c));continue;
        }
        await page.keyboard.press('q');
        assert.equal(await page.evaluate(()=>docText()),src.slice(0,g.o)+'q'+src.slice(g.o),'insert edits the printed character at '+g.o);
        await page.keyboard.press('Control+z');
        assert.equal(await page.evaluate(()=>docText()),src,'undo restores exact discretionary markup');
        await page.waitForFunction(()=>PV.srct[1]?.text===docText()&&LT.lastPageRun>=LT.seq,null,{timeout:15000});

      }
    }
    if(kind==='cols'){
      assert.equal(rows.length,12,'three independent rows in each of four columns');
      assert.deepEqual([...new Set(rows.map(r=>r.p))],[1,2]);
      const cases=rows.flatMap((r,a)=>r.gs.length>7?[-1,1].filter(dir=>rows[a+dir]).map(dir=>[a,dir]):[]);
      for(const [a,dir] of cases){
        const index=7,g=rows[a].gs[index];await click(page,g);const before=await read(page,rows);
        const k=dir>0?'ArrowDown':'ArrowUp',first=await press(page,k,rows);
        const n1=a+dir;
        if(first.i!==n1)report(k+' wrong logical row '+repr(before)+' -> '+repr(first)+' wanted row '+n1);
        const aligned=rows[n1].gs.length>index?rows[n1].gs[index].o:rows[n1].gs.at(-1).o+1;
        if(first.o!==aligned)report(k+' loses column-relative x: '+repr(before)+' -> '+repr(first)+' expected '+aligned);
        if(rows[n1].gs.length===2){const second=await press(page,k,rows),n2=n1+dir,wanted=rows[n2].gs[index].o;
          if(second.i!==n2||second.o!==wanted)report(k+' did not restore preferred x across short row: '+repr(before)+' -> '+repr(first)+' -> '+repr(second)+' wanted '+wanted);
        }
      }
    }
    assert.equal(await page.evaluate(()=>docText()),src);console.log(mode,kind,errors.length+' defects');return errors;
  }finally{await page.close();}
}

async function discretionaryEdits(browser,mode){
  const page=await openBrowserPage(browser,mode,wraps),failures=[];
  try{
    console.log(mode,'discretionary edits',page.previewHash);
    const rows=linesOf(await glyphs(page));
    const pre=rows.find(r=>r.text==='electroX').gs,post=rows.find(r=>r.text==='Ymagnetism').gs;
    const flat=rows.find(r=>r.text==='unZbroken').gs;
    const o=pre.at(-2),X=pre.at(-1),Y=post[0],m=post[1],n=flat[1],Z=flat[2],b=flat[3];
    assert.deepEqual([o,X,Y,m,n,Z,b].map(g=>g.ch),['o','X','Y','m','n','Z','b']);
    const cases=[
      {at:o,end:true,action:'Delete',remove:[X]},
      {at:X,end:true,action:'Delete',remove:[Y]},
      {at:Y,end:true,action:'Delete',remove:[m]},
      {at:X,action:'Backspace',remove:[o]},
      {at:Y,action:'Backspace',remove:[X]},
      {at:m,action:'Backspace',remove:[Y]},
      {at:n,end:true,action:'Delete',remove:[Z]},
      {at:Z,end:true,action:'Delete',remove:[b]},
      {at:Z,action:'Backspace',remove:[n]},
      {at:b,action:'Backspace',remove:[Z]}
    ];
    // Exercise both anchor directions; the replacement belongs at the first displayed letter.
    for(const [visible,region] of [[[X,Y],'broken'],[[o,X,Y,m],'both sides'],[[n,Z,b],'unbroken']]){
      for(const reverse of [false,true])for(const action of ['q','Delete','Control+x']){
        cases.push({at:reverse?visible.at(-1):visible[0],end:reverse,reverse,
          region,select:visible,action,remove:visible});
      }
    }
    for(const c of cases){
      const name=(c.region?c.region+' '+(c.reverse?'backward ':'forward '):'')+
        c.action+' from '+(c.end?'after ':'before ')+c.at.ch+' at '+c.at.o;
      const points=new Set(c.remove.map(g=>g.o));
      const first=Math.min(...points),expected=[...wraps].map((ch,i)=>points.has(i)?(c.action==='q'&&i===first?'q':''):ch).join('');
      let copiedError='';
      try{
        await click(page,c.at,c.end ? .79 : .21);
        const initial=await read(page,rows);
        assert.equal(initial.o,c.at.o+(c.end?1:0),'pointer start');
        if(c.select){
          // An arrow can traverse the soft line break between X and Y without selecting a letter.
          const far=c.reverse?c.select[0]:c.select.at(-1),x=c.reverse?far.x:far.end;
          let reached=false,last=initial;
          for(let i=0;i<c.select.length+2;i++){
            const next=await press(page,c.reverse?'Shift+ArrowLeft':'Shift+ArrowRight',rows);
            assert(next.i!==last.i||Math.abs(last.x-next.x)>.25,'selection stalled at '+repr(last));
            if(next.p===far.p&&Math.abs(next.b-far.b)<.3&&Math.abs(next.x-x)<.4){reached=true;break;}
            last=next;
          }
          assert(reached,'selection did not reach the far glyph edge');
          const paint=await page.evaluate(()=>[...document.querySelectorAll('.pg .sel div')].map(e=>{
            const r=e.getBoundingClientRect(),p=e.closest('.pg'),pr=p.getBoundingClientRect();
            return {p:+p.dataset.p,x:r.left-pr.left,y:r.top-pr.top,w:r.width,h:r.height};
          }));
          for(const g of c.select){
            const x=(g.x+g.end)/2;
            assert(paint.some(r=>r.p===g.p&&x>=r.x-.3&&x<=r.x+r.w+.3&&g.y>=r.y-1&&g.y<=r.y+r.h+1),'selected ink misses '+g.ch+' at '+g.o);
          }
          await page.evaluate(()=>navigator.clipboard.writeText('original clipboard'));
          await page.keyboard.press('Control+c');
          const copied=await page.evaluate(()=>navigator.clipboard.readText());
          if(copied!==c.select.map(g=>g.ch).join(''))copiedError='copied '+JSON.stringify(copied);
          if(c.action==='Control+x')await page.evaluate(()=>navigator.clipboard.writeText('cut sentinel'));
        }
        await page.keyboard.press(c.action);
        const actual=await page.evaluate(()=>docText());
        if(actual!==expected){
          const sample=source=>source.split('\n').filter(l=>l.startsWith('Chair ')||l.startsWith('On ')).join(' ');
          throw Error('expected '+sample(expected)+'; got '+sample(actual));
        }
        if(c.action==='Control+x'){
          assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),c.select.map(g=>g.ch).join(''),'cut clipboard');
          assert.equal(await page.evaluate(()=>PV.caret.offset),first,'caret after cut');
          await page.keyboard.press('v');
          const continued=expected.slice(0,first)+'v'+expected.slice(first);
          assert.equal(await page.evaluate(()=>docText()),continued,'typed character after cut belongs at first selected source position');
          await page.keyboard.press('Control+z');
          assert.equal(await page.evaluate(()=>docText()),expected,'undo typing leaves the cut intact');
        }
        if(copiedError)throw Error(copiedError);
      }catch(e){failures.push(name+' '+e.message);console.log(mode,'FAIL',name,e.message);}
      finally{
        if(await page.evaluate(()=>docText())!==wraps){
          await page.keyboard.press('Control+z');
          assert.equal(await page.evaluate(()=>docText()),wraps,'one undo restores every branch and brace for '+name);
          await page.waitForFunction(()=>PV.srct[1]?.text===docText()&&LT.lastPageRun>=LT.seq,null,{timeout:15000});
        }
      }
    }
    console.log(mode,'discretionary edits',cases.length-failures.length+'/'+cases.length);
    return failures;
  }finally{await page.close();}
}

(async()=>{
  const browser=await chromium.launch(),failures=[];
  try{
    for(const mode of (process.env.WRAP_MODES||'Document,Split').split(',')){
      if(!process.env.WRAP_EDITS_ONLY)for(const kind of ['cols','wraps','solitary'])failures.push(...await check(browser,mode,kind));
      failures.push(...await discretionaryEdits(browser,mode));
    }
    if(failures.length)process.exitCode=1;
  }finally{await browser.close();}
})();
