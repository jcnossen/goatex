// Real pointer and keyboard gestures on a typeset paper and the unmodified Science example.
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const url=process.env.GOATEX_URL||'http://localhost:8000';
const source=String.raw`\documentclass{article}
\usepackage{amsmath,graphicx}
\begin{document}
Startpoint.

\begin{abstract}Abstractbody.\end{abstract}
\section{Heading}\label{sec:target}
Textlead \cite{atlas}; Section~\ref{sec:target}; Equation~\eqref{eq:target}.
Inline $a+\sim b$ afterword.

\begin{equation}u+7=v\label{eq:target}\end{equation}
Before \textbf{\emph{Nestedword}} after. Punctuation, afterword.
The cost is 10\% today. Note\footnote{Footbody detail.} here.
\begin{itemize}\item Listword after.\end{itemize}
\begin{tabular}{cc}Leftcell & Rightcell\\\end{tabular}

Upper line.

Image \includegraphics[width=28pt]{pixel.png} next.

Lower line.
\begin{thebibliography}{9}\bibitem{atlas} Atlasentry.\end{thebibliography}
Endpoint.
\end{document}`;
const cases=[
  {id:'citation',source:'\\cite{atlas}',atom:'\\cite{atlas}'},
  {id:'reference',source:'\\ref{sec:target}',atom:'\\ref{sec:target}'},
  {id:'eqref',source:'\\eqref{eq:target}',atom:'\\eqref{eq:target}'},
  {id:'inline math',source:'\\sim',math:'$a+\\sim b$'},
  {id:'display math',source:'u+7=v',index:2,math:'\\begin{equation}u+7=v\\label{eq:target}\\end{equation}'},
  {id:'nested text',word:'Nestedword'},
  {id:'punctuation',source:'Punctuation,',index:11},
  {id:'escaped percent',source:'\\%',token:'\\%'},
  {id:'footnote text',word:'Footbody'},
  {id:'generated heading',word:'Abstract',protected:true},
  {id:'list item',word:'Listword'},
  {id:'table cell',word:'Rightcell'},
  {id:'graphic',image:true,atom:'\\includegraphics[width=28pt]{pixel.png}'},
  {id:'Science printed command',word:'includegraphics',science:true,atom:'\\string\\includegraphics'}
];
const keys=['Control+ArrowLeft','Control+ArrowRight','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Delete','Backspace','Backslash'];
async function create(page,science){
  await page.goto(url);
  const created=await page.evaluate(async({science,source})=>{
    const f=science?LP_TEMPLATES.science.files:{'main.tex':source};
    const files=Object.entries(f).map(([path,t])=>({path,data:new TextEncoder().encode(t)}));
    if(!science){
      const canvas=document.createElement('canvas');canvas.width=12;canvas.height=6;
      const ctx=canvas.getContext('2d');ctx.fillStyle='#336699';ctx.fillRect(0,0,12,6);
      const blob=await new Promise(r=>canvas.toBlob(r));
      files.push({path:'pixel.png',data:new Uint8Array(await blob.arrayBuffer())});
    }
    const id=await LP.create('Keyboard elements',files);go('local:'+id,'main.tex');return {id,text:f['main.tex']};
  },{science,source});
  await page.waitForFunction(()=>LT.ready&&LT.coldDone&&pageNow(PV.hashes[1])&&PV.srct[1]?.text===docText(),null,{timeout:120000});
  return created;
}
async function findPoint(page,spec){
  return page.evaluate(async c=>{
    for(let n=1;n<=PV.pages;n++){
      const pg=await getPage(PV.hashes[n]);
      if(!pg||pg.pred||PV.srct[n]?.text!==docText())continue;
      let box;
      if(c.image){
        const op=pg.imgs[0];if(op)box=[op.h,op.v-op.ht,op.h+op.w,op.v];
      }else if(c.word){
        const w=pageWords(pg).find(w=>w.t===c.word||c.science&&w.t.includes(c.word));
        if(w)box=[w.x0,w.y0,w.x1,w.y1];
      }else{
        const at=docText().indexOf(c.source)+(c.index||0),sp=srcPg(pg);
        const ops=pg.ops.filter(g=>g.t==='g'&&srcOff(sp,g)===at),op=ops[Math.floor(ops.length/2)];
        if(op){const g=glyphInfo(pg.fonts[op.f],op.c);box=[op.X,op.Y+op.sc*g.top,op.X+op.sc*g.a,op.Y+op.sc*g.bottom];}
      }
      if(!box)continue;
      const k=pageScale(n),view=document.querySelector('#pages'),el=pgEl(n);
      const xy=()=>{const r=el.getBoundingClientRect();return {x:r.left+(box[0]+box[2])/2*k,y:r.top+(box[1]+box[3])/2*k};};
      const r=view.getBoundingClientRect();view.scrollTop+=xy().y-r.top-r.height/2;
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const pos=xy(),r2=el.getBoundingClientRect();return {...pos,n,box,k,left:r2.left+box[0]*k,right:r2.left+box[2]*k,top:r2.top+Math.min(box[1],box[3])*k,bottom:r2.top+Math.max(box[1],box[3])*k};
    }
    throw Error('Missing rendered target '+c.id);
  },spec);
}
async function point(page,spec){
  const limit=Date.now()+15000;
  for(;;){
    try{return await findPoint(page,spec);}catch(e){
      if(!e.message.includes('Missing rendered target')||Date.now()>limit)throw e;
      await page.waitForTimeout(100);
    }
  }
}
async function state(page){
  return page.evaluate(()=>{
    const cd=PV.cd, el=cd&&pgEl(cd.p), rect=el?.getBoundingClientRect(), scale=el&&pageScale(cd.p);
    const pane=document.querySelector('#pages')?.getBoundingClientRect();
    const hilites=el ? [...el.querySelectorAll('.fhl')].filter(e=>e.getClientRects().length).map(e=>{
      const {left,right,top,bottom}=e.getBoundingClientRect();
      return {left,right,top,bottom};
    }) : [];
    return {
      scale,hilites,paneL:pane?.left,paneR:pane?.right,paneT:pane?.top,paneB:pane?.bottom,
      cx:rect&&rect.left+cd.x*scale,cy:rect&&rect.top+cd.v*scale,
      width:rect?.width,height:rect?.height,ox:rect?.left,oy:rect?.top,
      o:PV.caret?.offset,p:cd?.p,x:cd?.x,v:cd?.v,gen:PV.caret?.generated?.label,
      focus:document.activeElement?.id||document.activeElement?.tagName,
      sel:selRange(),peek:PV.fb?.view?.textContent
    };
  });
}
async function click(page,spec){
  if(await page.evaluate(()=>!!PV.fb||!!PV.cb))await page.keyboard.press('Escape');
  const pos=await point(page,spec);
  if(spec.image){
    await page.waitForFunction(({x,y})=>{const c=document.elementFromPoint(x,y);if(!(c instanceof HTMLCanvasElement))return false;
      const r=c.getBoundingClientRect(),ctx=c.getContext('2d');
      const p=ctx.getImageData(Math.floor((x-r.left)*c.width/r.width),Math.floor((y-r.top)*c.height/r.height),1,1).data;
      return p[0]===51&&p[1]===102&&p[2]===153;
    },pos,{timeout:4000});
  }
  await page.mouse.click(pos.x,pos.y);await page.mouse.move(10,10);
  await settle(page);
  // Opening the source preview can scroll the page. Compare the outline to the same ink
  // in the current viewport, rather than to the screen position from before the click.
  const ink=await page.evaluate(({n,box})=>{
    const r=pgEl(n).getBoundingClientRect(),k=pageScale(n);
    return {n,x:r.left+(box[0]+box[2])/2*k,y:r.top+(box[1]+box[3])/2*k,
      top:r.top+Math.min(box[1],box[3])*k,bottom:r.top+Math.max(box[1],box[3])*k};
  },pos);
  return {pos:ink,caret:await state(page)};
}
const filter=new RegExp(process.env.GESTURE_FILTER||'.');
const modes=(process.env.GESTURE_MODES||'Document,Split').split(',');
async function settle(page){
  await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  await page.waitForFunction(()=>!PV.glide,null,{timeout:3000});
}
const brief=c=>[c.p,c.o,Math.round(c.x/256),Math.round(c.v/256),c.gen||'',c.sel?.join('-')||'',c.peek||''].join('/');
function interior(text,offset){
  for(const re of [/\\[A-Za-z@]+\*?/g,/\\(?:begin|end|label|ref|eqref|cite|bibitem)\{[^{}]*\}/g,/\\includegraphics(?:\[[^\]]*\])?\{[^{}]*\}/g]){
    for(const m of text.matchAll(re))if(m.index<offset&&offset<m.index+m[0].length)return m[0];
  }
}
function checkCaret(c,text,key){
  assert(Number.isInteger(c.o)&&Number.isFinite(c.cx)&&Number.isFinite(c.cy),'lost page caret '+key+' '+JSON.stringify(c));
  assert.equal(c.focus,'pkb','page retains keyboard focus');
  assert(c.cx>=c.ox-2&&c.cx<=c.ox+c.width+2&&c.cy>=c.oy-2&&c.cy<=c.oy+c.height+2,'caret outside rendered page');
  assert(c.cx>=c.paneL-2&&c.cx<=c.paneR+2&&c.cy>=c.paneT-2&&c.cy<=c.paneB+2,'caret outside visible pane '+JSON.stringify([c.cx,c.cy,c.paneL,c.paneR,c.paneT,c.paneB]));
  assert(c.o>=text.indexOf('\\begin{document}')&&c.o<=text.lastIndexOf('\\end{document}')+14,'entered preamble or past document end');
  if(key.startsWith('Control+'))assert(!interior(text,c.o),'entered hidden command at '+c.o+' in '+interior(text,c.o));
}
function span(text,spec){const t=spec.atom||spec.math;if(!t)return null;const a=text.indexOf(t);assert(a>=0,'missing fixture source');return [a,a+t.length];}
function hitCheck(spec,pos,c,text){
  checkCaret(c,text,'click');assert.equal(c.p,pos.n);
  if(spec.protected)assert(c.gen,'generated item accepts a navigation caret');
  if(spec.atom){
    assert.deepEqual(c.sel,span(text,spec),'click selects exactly '+spec.atom);
    assert(c.hilites.some(r=>pos.x>=r.left-3&&pos.x<=r.right+3&&pos.y>=r.top-3&&pos.y<=r.bottom+3),'source selection outline misses actual ink: '+JSON.stringify([pos.x,pos.y,c.hilites]));
  }
  if(spec.word&&!spec.science&&!spec.protected){
    const from=text.indexOf(spec.word);assert(c.o>=from&&c.o<=from+spec.word.length,'clicked appearance must match source word');
  }
  if(spec.math){const [from,to]=span(text,spec);assert(c.o>=from&&c.o<=to,'clicked math resolves to its own source');}
  // A field may place the caret on its outer edge. It still belongs to the clicked visual line.
  assert(c.cy>=pos.top-4&&c.cy<=pos.bottom+5,'caret baseline misses the clicked glyph/image by '+(c.cy-pos.y)+' px');
}
async function atDocumentEdge(page,c,key){
  return page.evaluate(async({c,back})=>{
    if(c.sel)return false;
    for(let p=back?1:PV.pages;p>=1&&p<=PV.pages;p+=back?1:-1){
      const pg=await getPage(PV.hashes[p]), stops=pg&&visualStops(pg);
      if(!stops?.length)continue;
      const edge=back?stops[0]:stops.at(-1),k=pageScale(p);
      if(c.p!==p||Math.abs(c.v-edge.v)*k>1)return false;
      if(edge.generated)return c.gen===edge.generated.label&&c.x>=edge.generated.x0-1&&c.x<=edge.generated.x1+1;
      return !c.gen&&c.o===edge.o&&Math.abs(c.x-edge.x)*k<=1;
    }
    return false;
  },{c,back:/Arrow(Up|Left)$/.test(key)});
}
async function move(page,spec,key,text,first){
  const states=[first];let current=first;
  for(let n=0;n<3;n++){
    await page.keyboard.press(key);await settle(page);let next=await state(page);
    if(!next.p){
      await page.waitForFunction(()=>PV.cd?.p && PV.caret,null,{timeout:2000}).catch(async e=>{const progress=await page.evaluate(()=>({status:document.querySelector('#pstat')?.textContent,caret:PV.caret,hashes:PV.hashes,run:LT.seq,completed:LT.lastPageRun}));throw Error(key+' lost caret after '+brief(current)+' '+JSON.stringify(progress));});
      next=await state(page);
    }
    checkCaret(next,text,key);
    assert.equal(await page.evaluate(()=>docText()),text,'navigation changed source');
    const changed=brief(current)!==brief(next);
    if(!changed){
      if(await atDocumentEdge(page,current,key))break;
      assert.fail(key+' held at '+brief(next));
    }
    const moved=next.p!==current.p||Math.abs(next.x-current.x)*next.scale>.25||Math.abs(next.v-current.v)*next.scale>.25;
    const visibleState=c=>[c.sel?.join('-')||'',c.peek||'',c.gen||''].join('/');
    assert(moved||visibleState(next)!==visibleState(current),'invisible jump '+brief(current)+' -> '+brief(next));
    assert(!states.some(c=>brief(c)===brief(next)),'cycle: '+states.map(brief).join(' -> ')+' -> '+brief(next));
    if(n===0&&/Arrow(Up|Down)$/.test(key)&&!await atDocumentEdge(page,next,key)){
      const down=key==='ArrowDown';assert(down ? (next.p>first.p||next.p===first.p&&next.v>first.v+65536) :
        (next.p<first.p||next.p===first.p&&next.v<first.v-65536),'vertical key moved to the wrong visual row');
    }
    if(spec.atom&&!key.startsWith('Control')&&/Arrow(Left|Right)$/.test(key)){
      const [a,b]=span(text,spec);assert(!(a<next.o&&next.o<b),'arrow stopped inside atomic command');
    }
    states.push(next);current=next;
  }
}
function removedRange(before,after){
  let a=0;while(a<after.length&&after[a]===before[a])a++;
  const n=before.length-after.length;assert(n>0&&before.slice(0,a)+before.slice(a+n)===after,'expected deletion only');return [a,a+n];
}
async function stored(page,id,text){
  const deadline=Date.now()+15000;
  for(;;){
    const good=await page.evaluate(async({id,text})=>{const a=await LP.readFile(id,'main.tex'),b=new TextEncoder().encode(text);return a&&a.length===b.length&&a.every((v,i)=>v===b[i]);},{id,text});
    if(good)return;
    if(Date.now()>deadline)assert.fail('Edited source was not persisted');
    await page.waitForTimeout(80);
  }
}
async function mutate(page,spec,key,text,id,c){
  const cmd=page.getByRole('textbox',{name:'A LaTeX command'});
  await page.keyboard.press(key);await settle(page);
  if(spec.protected){
    assert.equal(await page.evaluate(()=>docText()),text);
    const note=page.locator('#pvnote');assert(await note.isVisible(),'generated edit presents an explanation');assert.match(await note.innerText(),/abstract/i);return;
  }
  if(key==='Backslash'){
    await cmd.waitFor({timeout:1500});assert.equal(await page.evaluate(()=>docText()),text,'uncommitted backslash keeps source');
    await page.keyboard.press('Escape');assert.equal(await page.evaluate(()=>docText()),text);
    assert.equal((await state(page)).focus,'pkb');
    if(!spec.atom)return;
    await click(page,spec);await page.keyboard.press('Backslash');await cmd.fill('\\LaTeX');await cmd.press('Enter');
    const updated=await page.evaluate(()=>docText()),[a,b]=span(text,spec);
    assert(updated.startsWith(text.slice(0,a))&&updated.endsWith(text.slice(b)),'command replacement changed neighboring source');
    assert.equal(updated.slice(a,updated.length-(text.length-b)),'\\LaTeX{}','replace selected command exactly once');await stored(page,id,updated);return;
  }
  const after=await page.evaluate(()=>docText());
  if(spec.atom){const [a,b]=span(text,spec);assert.equal(after,text.slice(0,a)+text.slice(b),'Delete/Backspace preserves surrounding markup');}
  else if(spec.math){
    const [a,b]=span(text,spec),[x,y]=removedRange(text,after);assert(x>=a&&y<=b,'deletion escaped the formula');
    if(x!==a||y!==b){assert(after.includes(spec.math[0]==='$'?'$':'\\end{equation}'));assert(after.includes('\\label{eq:target}'));}
  }else if(spec.token){
    const at=text.indexOf(spec.token),[x,y]=removedRange(text,after);assert(x===at&&y===at+spec.token.length || (y===x+1&&(y<=at||x>=at+spec.token.length)),'escaped percent split into invalid TeX');
  }else{
    const index=key==='Backspace'?c.o-1:c.o;assert.equal(after,text.slice(0,index)+text.slice(index+1),'delete the immediate visible character');
  }
  await stored(page,id,after);
}
async function mathTour(page,spec,text,id){
  const [a,b]=span(text,spec);
  await click(page,spec);
  for(let n=0;n<2&&(await state(page)).o!==b;n++){await page.keyboard.press('ArrowRight');await settle(page);}
  assert.equal((await state(page)).o,b,'clicked math exits at the right boundary within two directional transitions');
  for(const [key,selected,destination] of [['ArrowLeft',true,a],['ArrowLeft',false,a],['ArrowRight',true,b],['ArrowRight',false,b]]){
    await page.keyboard.press(key);await settle(page);const c=await state(page);
    if(selected){assert.deepEqual(c.sel,[a,b],'first arrow selects the entire formula');assert(c.peek,'selected formula exposes its source');}
    else{assert.equal(c.sel,null);assert.equal(c.o,destination,'second arrow reaches the exterior');}
  }
  await page.keyboard.press('ArrowLeft');await settle(page);await page.keyboard.press('Enter');
  const raw=page.getByRole('textbox',{name:'LaTeX source'});await raw.waitFor({timeout:2000});
  const v=await raw.inputValue();await raw.press('Home');await raw.press('ArrowRight');assert.equal(await raw.evaluate(el=>el.selectionStart),1);
  assert.equal(await raw.inputValue(),v);await raw.press('Escape');assert.equal(await page.evaluate(()=>docText()),text);
  for(const key of ['Delete','Backspace','Backslash']){
    // Start from a real click, go to the right exterior, then focus the whole equation from prose.
    await click(page,spec);
    for(let n=0;n<3;n++){
      const c=await state(page);
      if(c.o===b&&!c.sel)break;
      await page.keyboard.press('ArrowRight');await settle(page);
    }
    await page.keyboard.press('ArrowLeft');await settle(page);assert.deepEqual((await state(page)).sel,[a,b]);
    await page.keyboard.press(key);
    if(key==='Backslash'){
      await page.getByRole('textbox',{name:'A LaTeX command'}).waitFor({timeout:2000});
      await page.keyboard.press('Escape');assert.equal(await page.evaluate(()=>docText()),text);
    }else{
      const changed=text.slice(0,a)+text.slice(b);
      assert.equal(await page.evaluate(()=>docText()),changed,'whole equation selection is deleted intact');
      await stored(page,id,changed);await page.keyboard.press('Control+z');
      await page.waitForFunction(t=>docText()===t,text);await stored(page,id,text);
    }
  }
}
async function run(browser,science,mode,failures,hashes){
  const targets=cases.filter(c=>!!c.science===science);
  if(!targets.some(c=>[...keys,...(c.math?['atomic traversal']:[])].some(k=>filter.test(mode+' / '+c.id+' / '+k))))return;
  const page=await browser.newPage({viewport:{width:1080,height:800}});
  const errors=[],scripts=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(new URL(r.url()).pathname==='/static/preview.js')scripts.push(r.body().then(data=>createHash('sha256').update(data).digest('hex')));});
  try{
    const {id,text}=await create(page,science);
    if(mode==='Split'){await page.locator('#vsplit').click();await settle(page);}
    let passed=0,total=0;
    for(const spec of targets){
      const tour=mode+' / '+spec.id+' / atomic traversal';
      if(spec.math&&filter.test(tour)){
        total++;
        try{await mathTour(page,spec,text,id);passed++;}
        catch(e){failures.push(tour+': '+e.message);console.error('FAIL',tour,e.message.split('\n')[0]);}
      }
      for(const key of keys){
        const name=mode+' / '+spec.id+' / '+key;if(!filter.test(name))continue;total++;
        try{
          const {pos,caret}=await click(page,spec);hitCheck(spec,pos,caret,text);
          if(key.includes('Arrow'))await move(page,spec,key,text,caret);
          else await mutate(page,spec,key,text,id,caret);
          passed++;
        }catch(e){failures.push(name+': '+e.message.split('\n').slice(0,3).join(' '));console.error('FAIL',name,e.message.split('\n').slice(0,3).join(' '));}
        finally{
          if(await page.locator('.cbox input,.fbox.editing textarea').count())await page.keyboard.press('Escape');
          if(await page.evaluate(()=>docText())!==text){
            await page.keyboard.press('Control+z');
            await page.waitForFunction(t=>docText()===t,text,{timeout:5000});
            await stored(page,id,text);
          }
        }
      }
    }
    await page.reload();await page.waitForFunction(t=>LT.ready&&LT.coldDone&&docText()===t&&pageNow(PV.hashes[1]),text,{timeout:120000});
    const loaded=await Promise.all(scripts);assert(loaded.length>0,'browser fetched preview.js');for(const h of loaded)hashes.add(h);
    assert.deepEqual(errors,[]);console.log(mode,science?'Science':'manuscript',passed+'/'+total,'gestures; restored bytes and reload passed');
  }finally{await page.close();}
}
(async()=>{
  const browser=await chromium.launch(),failures=[],hashes=new Set();
  try{for(const sci of [false,true])for(const mode of modes)await run(browser,sci,mode,failures,hashes);}
  finally{await browser.close();}
  console.log('Served preview.js',...hashes);assert.equal(hashes.size,1,'expected the same candidate in all workflows');
  if(failures.length)throw Error(failures.length+' failed gestures');
})().catch(err=>{console.error(err);process.exitCode=1;});
