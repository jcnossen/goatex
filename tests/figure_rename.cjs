// Rename a figure only after its references have compiled, then reopen the saved project.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const url=process.env.GOATEX_URL||'http://localhost:8000';
const oldKey='fig:panel', newKey='fig:coast', neighbor='fig:panel-wide';
function fixture(key,revised=false){
  const title=revised?'Revised shoreline detail':'Shoreline detail';
  return [
    '\\documentclass{article}','\\begin{document}',
    'Before: target~\\ref{'+key+'}, neighbor~\\ref{'+neighbor+'}.',
    '\\begin{figure}[h]\\centering Wide panel.\\caption{Wide control, compare~\\ref{'+key+'}}\\label{'+neighbor+'}\\end{figure}',
    'Between: target~\\ref{'+key+'}.',
    '\\begin{figure}[h]\\centering Shoreline.\\caption{'+title+', see~\\ref{'+key+'}}\\label{'+key+'}\\end{figure}',
    'After: neighbor~\\ref{'+neighbor+'}, target~\\ref{'+key+'}, page~\\pageref{'+key+'}.',
    '% Comment preserving old notation: \\ref{fig:panel}.',
    'Literal key: fig:panel. Literal source: \\verb|\\ref{fig:panel}|.',
    '\\begin{verbatim}','\\ref{fig:panel} is an example.','\\end{verbatim}',
    '\\end{document}'
  ].join('\n');
}
async function rendered(page,text,expect){
  const beforeComment=text.slice(0,text.indexOf('% Comment'));
  const offsets=[...beforeComment.matchAll(/\\(?:page)?ref\{[^}]+\}/g)].map(m=>m.index);
  await page.waitForFunction(({text,offsets,expect})=>{
    if(docText()!==text)return false;
    const pages=PV.hashes.slice(1).map((h,i)=>PV.srct[i+1]?.text===text ? pageNow(h) : null).filter(Boolean);
    const at=new Map(offsets.map(o=>[o,'']));
    for(const pg of pages){
      const sp=srcPg(pg);
      if(!sp)continue;
      for(const op of pg.ops){
        if(op.t!=='g')continue;
        const o=srcOff(sp,op);
        if(at.has(o))at.set(o,at.get(o)+String.fromCharCode(op.c));
      }
    }
    return offsets.every((o,i)=>at.get(o)===expect[i]);
  },{text,offsets,expect},{timeout:90000});
}
async function run(browser,mode){
  const page=await browser.newPage({viewport:{width:1080,height:760}});
  const before=fixture(oldKey),after=fixture(newKey,true),numbers=['2','1','2','2','2','1','2','1'];
  try{
    await page.goto(url);
    const id=await page.evaluate(async src=>{
      const id=await LP.create('Rename an already-referenced figure',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');return id;
    },before);
    await page.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.hashes[1],null,{timeout:120000});
    if(mode==='Split')await page.locator('#vsplit').click();
    await rendered(page,before,numbers);
    await page.getByRole('button',{name:'Edit figure',exact:true}).click();
    const dialog=page.getByRole('dialog'),select=dialog.getByRole('combobox');
    const target=select.locator('option').filter({hasText:'Shoreline detail'});
    await select.selectOption(await target.getAttribute('value'));
    const field=dialog.getByLabel('Label',{exact:true});
    assert.equal(await field.inputValue(),oldKey);
    const caption=dialog.getByLabel('Caption',{exact:true});
    assert.equal(await caption.inputValue(),'Shoreline detail, see~\\ref{'+oldKey+'}');
    await caption.fill('Revised shoreline detail, see~\\ref{'+oldKey+'}');
    await field.fill(newKey);await dialog.getByRole('button',{name:'Save',exact:true}).click();
    await dialog.waitFor({state:'hidden',timeout:12000});
    const actual=await page.evaluate(()=>docText());
    assert.equal(actual,after,mode+' updates all exact reference arguments and preserves the longer key, comments and literal text.');
    await rendered(page,after,numbers);
    await page.waitForFunction(()=>!LT.unsaved&&!LT.saving);
    assert.equal(await page.evaluate(async id=>new TextDecoder().decode(await LP.readFile(id,'main.tex')),id),after);
    await page.reload();await page.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.hashes[1],null,{timeout:120000});
    assert.equal(await page.evaluate(()=>docText()),after);
    await rendered(page,after,numbers);
    console.log('PASS',mode,'five target references render 2, both neighbor references and the page reference render 1, exact-key rename, persistence and rendered references after reload');
  }finally{await page.close();}
}
(async()=>{
  const browser=await chromium.launch(),failed=[];
  try{for(const mode of ['Document','Split']){
    try{await run(browser,mode);}catch(e){console.error(mode,e);failed.push(mode);}
  }}finally{await browser.close();}
  if(failed.length)throw Error('Failed workflows: '+failed.join(', '));
})().catch(e=>{console.error(e);process.exitCode=1;});
