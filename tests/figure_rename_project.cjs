// Rename through the visible dialog, then undo and redo across the active paper's linked TeX files.
const assert=require('node:assert/strict');
const {waitForBrowserCheck}=require('./browser_check.cjs');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const url=process.env.GOATEX_URL||'http://localhost:8000';
const oldKey='fig:panel',newKey='fig:coast',control='fig:panel-wide';
function fixture(inChapter,key){
  const fig=(caption,label)=>'\\begin{figure}[h]\\centering Sample.\\caption{'+caption+'}\\label{'+label+'}\\end{figure}';
  const ref=k=>'\\ref{'+k+'}';
  const mark=word=>word+'Target['+ref(key)+']Control['+ref(control)+'].';
  const target=fig('Target coast',key);
  return {
    'main.tex':['\\documentclass{article}','\\begin{document}',mark('Main'),fig('Control wide',control),
      ...(inChapter?[]:[target]),'\\input{parts/section}','\\input{parts/windows}','\\input{shared}','\\end{document}'].join('\n'),
    'parts/section.tex':[mark('Child'),...(inChapter?[target]:[]),'\\input{parts/inner}'].join('\n'),
    'parts/windows.tex':'\uFEFF% Windows chapter\r\n% Keep CRLF and the BOM\r\n'+mark('Windows')+'\r\n',
    'parts/inner.tex':mark('Nested')+'\n% \\ref{fig:panel} sample comment.',
    'shared.tex':'Shared method.',
    'scratch.tex':'Scratch \\ref{fig:panel}; this note is not included.',
    'other.tex':'\\documentclass{article}\n\\begin{document}Separate \\ref{fig:panel}. '+fig('Unrelated','fig:panel')+'\\input{shared}\\end{document}',
  };
}
async function numbers(page){
  await page.waitForFunction(()=>{
    const glyphs=PV.hashes.slice(1).map(h=>pageNow(h)).filter(Boolean)
      .flatMap(pg=>pg.ops.filter(op=>op.t==='g').map(op=>glyphInfo(pg.fonts[op.f],op.c)?.text||'')).join('');
    return ['Main','Child','Nested','Windows'].every(prefix=>glyphs.includes(prefix+'Target[2]Control[1]'));
  },null,{timeout:90000});
}
async function disk(page,id,files){
  await waitForBrowserCheck(page,async({id,files})=>{
    const encoder=new TextEncoder();
    for(const [path,source] of Object.entries(files)){
      const actual=await LP.readFile(id,path),expected=encoder.encode(source);
      if(!actual || actual.length!==expected.length || !expected.every((byte,i)=>byte===actual[i]))return false;
    }
    return true;
  },{id,files},{timeout:20000});
}
async function focusMainText(page){
  const xy=await page.evaluate(()=>{
    const pg=pageNow(PV.hashes[1]),op=pg.ops.find(g=>g.t==='g'&&srcOff(srcPg(pg),g)===docText().indexOf('MainTarget'));
    const r=pgEl(1).getBoundingClientRect(),k=pageScale(1),gl=glyphInfo(pg.fonts[op.f],op.c);
    return {x:r.left+(op.X+op.sc*gl.a/2)*k,y:r.top+(op.Y+op.sc*(gl.top+gl.bottom)/2)*k};
  });await page.mouse.click(xy.x,xy.y);
}
async function check(browser,inChapter){
  const context=await browser.newContext({viewport:{width:1080,height:800}}),page=await context.newPage();
  const before=fixture(inChapter,oldKey),after=fixture(inChapter,newKey),mode=inChapter?'Split':'Document';
  const active=inChapter?'parts/section.tex':'main.tex';
  try{
    await page.goto(url);
    const id=await page.evaluate(async files=>{
      const id=await LP.create('Linked figure rename',Object.entries(files).map(([path,s])=>({path,data:new TextEncoder().encode(s)})));
      go('local:'+id,'main.tex');return id;
    },before);
    await page.waitForFunction(()=>LT.ready&&LT.coldDone&&pageNow(PV.hashes[1]),null,{timeout:120000});
    await numbers(page);
    if(inChapter){
      await page.locator('#vsplit').click();await page.locator('.side [data-f="parts/section.tex"]').click();
      await page.waitForFunction(()=>S.file==='parts/section.tex'&&docText().startsWith('ChildTarget'));
      await page.locator('.cm-line').filter({hasText:'ChildTarget'}).click();
    }else{
      await focusMainText(page);
    }
    await page.getByRole('button',{name:'Edit figure',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'Edit figure'}),select=dialog.getByRole('combobox');
    if(!inChapter){const opt=select.locator('option').filter({hasText:'Target coast'});await select.selectOption(await opt.getAttribute('value'));}
    const field=dialog.getByLabel('Label',{exact:true});assert.equal(await field.inputValue(),oldKey);
    await field.fill(control);await dialog.getByRole('button',{name:'Save',exact:true}).click();
    await page.waitForFunction(()=>/already/i.test(document.querySelector('#figdialog [role=status]').textContent));
    assert(await dialog.isVisible());assert.equal(await page.evaluate(()=>docText()),before[active]);await disk(page,id,before);
    await field.fill(newKey);
    await dialog.getByRole('button',{name:'Save',exact:true}).click();await dialog.waitFor({state:'hidden',timeout:15000});
    for(const [step,action,wanted] of [['Rename',null,after],['Undo','Control+z',before],['Redo','Control+Shift+z',after]]){
      if(action)await page.keyboard.press(action);
      await page.waitForFunction(({active,wanted})=>S.file===active&&docText()===wanted[active],{active,wanted},{timeout:10000});
      await disk(page,id,wanted);await numbers(page);console.log('PASS',mode,step,'all linked source and numbers; unlinked files intact');
    }
    if(!inChapter){
      const otherTab=await context.newPage();await otherTab.goto(page.url());
      await otherTab.waitForFunction(()=>S.doc==='main.tex'&&LT.ready);
      await otherTab.locator('#vsplit').click();await otherTab.locator('.side [data-f="parts/inner.tex"]').click();
      await otherTab.waitForFunction(()=>S.file==='parts/inner.tex'&&docText().startsWith('NestedTarget'));
      await otherTab.locator('.cm-line').filter({hasText:'NestedTarget'}).click();await otherTab.keyboard.press('Control+End');
      await otherTab.keyboard.press('Enter');await otherTab.keyboard.insertText('External edit.');
      after['parts/inner.tex']+='\nExternal edit.';
      assert.equal(await otherTab.evaluate(()=>docText()),after['parts/inner.tex']);
      await disk(otherTab,id,after);await disk(page,id,after);await otherTab.close();await page.bringToFront();
      await focusMainText(page);
      await page.keyboard.press('Control+z');
      await page.waitForFunction(()=>/changed|conflict/i.test(document.querySelector('#estat').textContent),null,{timeout:10000});
      await disk(page,id,after);assert.equal(await page.evaluate(()=>docText()),after[active]);
      console.log('PASS concurrent external linked-file edit survives conflicting undo; no partial write');
    }
    await page.reload();await page.waitForFunction(()=>LT.ready&&LT.coldDone&&PV.hashes[1],null,{timeout:120000});
    await page.waitForFunction(active=>S.file===active && S.doc==='main.tex',active);
    await disk(page,id,after);await numbers(page);console.log('PASS',mode,'reload after redo');
    if(inChapter){
      const second=await context.newPage();await second.goto(page.url());
      await second.waitForFunction(()=>S.doc==='main.tex'&&LT.ready);
      await second.locator('.side [data-f="other.tex"]').click();await second.waitForFunction(()=>S.doc==='other.tex'&&LT.ready);
      for(const tab of [second,page])await tab.locator('.side [data-f="shared.tex"]').click();
      await Promise.all([second.reload(),page.reload()]);
      for(const [tab,doc] of [[second,'other.tex'],[page,'main.tex']]){
        await tab.waitForFunction(doc=>S.file==='shared.tex'&&S.doc===doc&&LT.ready,doc,{timeout:120000});
        assert.equal(await tab.evaluate(()=>docText()),'Shared method.');
      }
      console.log('PASS two tabs reload the same shared chapter under their independently selected main papers');
    }
  }catch(e){console.error('failure state',await page.evaluate(()=>({url:location.href,file:S.file,doc:S.doc,status:document.querySelector('#pstat')?.textContent,files:S.info?.files,pages:PV.hashes,ready:LT.ready,cold:LT.coldDone,words:PV.hashes.slice(1).map(h=>pageNow(h)).filter(Boolean).flatMap(pg=>pg.ops.filter(op=>op.t==='g').map(op=>glyphInfo(pg.fonts[op.f],op.c)?.text||'')).join('')})));throw e;}finally{await context.close();}
}
(async()=>{const browser=await chromium.launch(),failed=[];try{
  for(const scope of [false,true]){try{await check(browser,scope);}catch(e){failed.push(scope?'Split':'Document');console.error(e);}}
}finally{await browser.close();}if(failed.length)throw Error('Failed: '+failed.join(', '));})().catch(e=>{console.error(e);process.exitCode=1;});
