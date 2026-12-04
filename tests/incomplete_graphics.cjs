// An incomplete image command must not remove already rendered pages.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const png='iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAEElEQVR4nGP4z8AAQQxwFgBB0gX7h/C5SAAAAABJRU5ErkJggg==';
async function run(browser,mode) {
  const page=await browser.newPage();
  try {
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    // Split also exercises a valid page shipped before TeX encounters the open brace on page two.
    const extra=mode==='split'?'Firstpage.\\newpage\n':'';
    const src='\\documentclass{article}\n\\usepackage{graphicx}\n\\begin{document}\n'+extra+'Before. Tailword.\n\\end{document}';
    await page.evaluate(async ({src,png})=>{
      const id=await LP.create('Image command',[
        {path:'main.tex',data:new TextEncoder().encode(src)},
        {path:'pixel.png',data:Uint8Array.from(atob(png),c=>c.charCodeAt(0))}]);
      go('local:'+id,'main.tex');
    },{src,png});
    const pages=mode==='split'?2:1, offset=src.indexOf('Before.')+6;
    await page.waitForFunction(n=>LT.ready && PV.pages===n && !!PV.hashes[n],pages,{timeout:120000});
    await page.evaluate(async n=>{await getPage(PV.hashes[n]);},pages);
    await page.evaluate(()=>{LT.w.addEventListener('message',e=>{
      if(e.data.type==='done') window.graphicsDone={text:LT.texts[e.data.run],status:e.data.status,hashes:e.data.hashes.length};
    });});
    if (mode==='split') {
      await page.locator('#vsplit').click();
      await page.evaluate(o=>{S.view.dispatch({selection:{anchor:o}});S.view.focus();},offset);
      await page.keyboard.insertText('\\includegraphics');
      await page.keyboard.insertText('{');
      // CodeMirror supplies a closing brace. Remove it to leave the same unfinished command.
      if (await page.evaluate(()=>docText().includes('\\includegraphics{}'))) await page.keyboard.press('Delete');
    } else {
      await page.evaluate(o=>setCaret(o,1),offset);
      await page.waitForFunction(()=>PV.cd && document.activeElement?.id==='pkb');
      await page.keyboard.insertText('\\');
      const picker=page.getByRole('textbox',{name:'A LaTeX command'});
      await picker.fill('\\includegraphics');
      await picker.press('End');
      await page.keyboard.insertText('{');
    }
    const partial=src.slice(0,offset)+'\\includegraphics{'+src.slice(offset);
    await page.waitForFunction(s=>docText()===s,partial);
    await page.waitForFunction(s=>window.graphicsDone?.text===s && window.graphicsDone.status!==0,partial,{timeout:45000});
    console.log(mode,'partial compile',await page.evaluate(()=>window.graphicsDone.hashes),'shipped pages');
    await page.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    const remaining=await page.evaluate(()=>({pages:PV.pages,canvases:document.querySelectorAll('.pg canvas').length,
      words:pageWords(pageNow(PV.hashes[PV.pages]) || {ops:[],fonts:[]}).map(w=>w.t)}));
    assert.equal(remaining.pages,pages,mode+' page count after {');
    assert(remaining.canvases>=pages && remaining.words.includes('Tailword'),mode+' retained rendered content');
    await page.keyboard.insertText('pixel.png}');
    const complete=partial.replace('\\includegraphics{','\\includegraphics{pixel.png}');
    await page.waitForFunction(({complete,pages})=>docText()===complete && PV.pages===pages &&
      (pageNow(PV.hashes[pages])?.imgs.length || 0)>0 && document.querySelector('#pstat').textContent.includes('complete'),
      {complete,pages},{timeout:45000});
    if (mode==='split') {
      await page.evaluate(()=>S.view.focus());await page.keyboard.press('Control+a');await page.keyboard.insertText(src.replace(extra,''));
      await page.waitForFunction(()=>PV.pages===1 && document.querySelectorAll('.pg').length===1);
    }
    console.log('PASS',mode,'keeps rendered pages while a filename is incomplete and displays the completed image');
  } finally {await page.close();}
}
(async()=>{const browser=await chromium.launch();
  try {for(const mode of ['document','split'])await run(browser,mode);}
  finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
