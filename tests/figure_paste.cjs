// Real system-clipboard paste in a headless browser, followed by TeX and IndexedDB readback.
const assert = require('node:assert/strict');
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url = process.env.GOATEX_URL || 'http://localhost:8000';
const timeout = 90000;
async function check(browser, pages) {
  const page = await browser.newPage({permissions:['clipboard-read','clipboard-write']});
  page.on('pageerror', e => console.error('page',e.message));
  page.on('console', m => {if (m.type()==='warning') console.log(m.text().slice(0,200));});
  try {
    await page.goto(url);
    const bodyFile = 'paper/parts/body.tex';
    const files = {'paper/main.tex':'\\documentclass{article}\n\\begin{document}\nBefore. Tailword.\n\\end{document}'};
    if (!pages) {
      files[bodyFile]='Before. Tailword.';
      files['paper/main.tex']=files['paper/main.tex'].replace(files[bodyFile],'\\input{parts/body}');
    }
    await page.evaluate(async files => {
      const id = await LP.create('Paste figure',Object.entries(files).map(([path,text])=>({path,data:new TextEncoder().encode(text)})));
      go('local:'+id,'paper/main.tex');
    },files);
    await page.waitForFunction(()=>LT.ready && PV.hashes[1],null,{timeout});
    if (!pages) {
      await page.locator('#vsplit').click();
      await page.evaluate(file=>go(S.repo,file),bodyFile);
      await page.waitForFunction(file=>S.file===file && docText()==='Before. Tailword.' && LT.ready,bodyFile,{timeout});
    }
    await page.evaluate(async pages => {
      await getPage(PV.hashes[1]);
      const offset=docText().indexOf(' Tailword.');
      if (pages) setCaret(offset,1);
      else { S.view.dispatch({selection:{anchor:offset}}); S.view.focus(); }
      const c=document.createElement('canvas'); c.width=4;c.height=3;
      c.getContext('2d').fillRect(0,0,4,3);
      const blob=await new Promise(r=>c.toBlob(r));
      await navigator.clipboard.write([new ClipboardItem({'image/png':blob})]);
    },pages);
    await page.keyboard.press('Control+v');
    await page.waitForFunction(()=>docText().includes('\\end{figure}'),null,{timeout:12000});
    const result = await page.evaluate(async () => {
      const text=docText(), name=/\\includegraphics\[[^\]]+\]\{([^}]+)\}/.exec(text)[1];
      const data=await LP.readFile(LP.idOf(S.repo),'paper/'+name);
      const img=await createImageBitmap(new Blob([data],{type:'image/png'}));
      const root=new TextDecoder().decode(await LP.readFile(LP.idOf(S.repo),'paper/main.tex'));
      return {text,name,root,dimensions:[img.width,img.height],listed:S.info.files.includes('paper/'+name)};
    });
    assert.deepEqual(result.dimensions,[4,3]); assert(result.listed);
    assert(result.text.includes('Before.\n\n\\begin{figure}') && result.text.includes('\\end{figure}\n\n Tailword.'));
    assert((pages ? result.text : result.root).includes('\\usepackage{graphicx}\n\\begin{document}'));
    await page.waitForFunction(()=>PV.hashes.slice(1).some(h=>pageNow(h)?.imgs.length),null,{timeout});
    await page.waitForFunction(()=>!LT.unsaved && !LT.saving);
    assert.equal(await page.evaluate(async()=>new TextDecoder().decode(await LP.readFile(LP.idOf(S.repo),S.file))),result.text);
    if (!pages) await page.evaluate(()=>go(S.repo,'paper/main.tex'));
    await page.waitForFunction(()=>S.file==='paper/main.tex',null,{timeout});
    await page.reload();
    await page.waitForFunction(()=>LT.ready && PV.hashes.slice(1).some(h=>pageNow(h)?.imgs.length),null,{timeout});
    if (pages) assert.equal(await page.evaluate(()=>docText()),result.text);
    else assert.equal(await page.evaluate(async f=>new TextDecoder().decode(await LP.readFile(LP.idOf(S.repo),f)),bodyFile),result.text);
    console.log('PASS',pages?'Document':'Split','clipboard image, saved figure, decoded image after reload');
  } finally {await page.close();}
}
(async()=>{const browser=await chromium.launch();
  try {for(const pages of [true,false]) await check(browser,pages);}
  finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
