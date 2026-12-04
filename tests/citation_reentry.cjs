// Real page edits with an uncited BibTeX entry and an optional live OpenAlex check.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const source=String.raw`\documentclass{article}
\usepackage{natbib}
\begin{document}
A finding \citep[see][p.~9]{first}.
\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}`;
const bib=String.raw`@article{first,author={River, Alex},title={The first paper},journal={Science},year={2020}}
@article{second,author={Dale, Kim},title={Telescope measurements},journal={Science},year={2021}}
@article{third,author={Vale, Sam},title={Other results},journal={Science},year={2022}}`;
async function main() {
  const b=await chromium.launch();
  try {
    const page=await b.newPage({viewport:{width:1100,height:950}});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    await page.evaluate(async ({source,bib})=>{
      const files=[['main.tex',source],['refs.bib',bib]].map(([path,s])=>({path,data:new TextEncoder().encode(s)}));
      const id=await LP.create('Reopen citations',files);go('local:'+id,'main.tex');
    },{source,bib});
    await page.waitForFunction(()=>LT.ready && PV.hashes[1] && pageNow(PV.hashes[1]),null,{timeout:120000});
    const editor=page.getByRole('textbox',{name:'LaTeX source'}), filter=page.getByRole('searchbox',{name:'Find a reference'});
    async function reopen() {
      const pt=await page.evaluate(()=>{
        const pg=pageNow(PV.hashes[1]), sp=srcPg(pg), at=docText().indexOf('\\citep');
        const op=pg.ops.find(g=>g.t==='g' && srcOff(sp,g)===at), fd=pg.fonts[op.f], gi=glyphInfo(fd,op.c);
        const scale=pageScale(1), r=pgEl(1).getBoundingClientRect();
        return [r.left+(op.X+op.sc*gi.a/2)*scale,r.top+(op.Y+op.sc*(gi.top+gi.bottom)/2)*scale];
      });
      await page.mouse.click(...pt);await page.waitForFunction(()=>PV.fb?.view);
      await page.keyboard.press('Enter');await editor.waitFor();
      await page.evaluate(()=>paintCaret());
      assert.equal(await page.locator('.pg .caret:visible').count(),0);
      assert(await editor.evaluate(el=>document.activeElement===el));
    }
    await reopen();await editor.press('Escape');
    await page.waitForFunction(()=>document.querySelector('.pg .caret')?.getClientRects().length);
    await reopen();
    await filter.fill('telescope');
    const project=page.getByRole('button',{name:/second.*Telescope/i});
    await project.click();
    assert.equal(await editor.inputValue(),'\\citep[see][p.~9]{first,second}');
    assert.equal(await page.locator('.pg .caret:visible').count(),0);
    await editor.fill('\\citep[see][p.~9]{first,second,thi}');
    await page.getByRole('button',{name:/third.*Other/i}).click();
    assert.equal(await editor.inputValue(),'\\citep[see][p.~9]{first,second,third}');
    await editor.press('Enter');
    const expected=source.replace('{first}.','{first,second,third}.');
    assert.equal(await page.evaluate(()=>docText()),expected);
    console.log('PASS reopen, one caret, uncited title search, partial key replacement and preserved notes');
    if (!process.env.SKIP_ONLINE) {
      // Reopen with TeX's final glyph positions after the first edit.
      await page.waitForFunction(s=>PV.srct[1]?.text===s && !pageNow(PV.hashes[1])?.pred,expected,{timeout:60000});
      await reopen(); await filter.fill('attention is all');
      const paper=page.getByRole('button',{name:/Attention Is All You Need/i}).first();
      await paper.waitFor({timeout:20000}); await paper.click();
      const dlg=page.getByRole('dialog'), record=dlg.locator('[name=record]');
      await page.waitForFunction(()=>/attention is all you need/i.test(document.querySelector('[name=record]').value));
      const key=/^@\w+\{([^,]+)/.exec(await record.inputValue())[1];
      await dlg.getByRole('button',{name:'Add reference',exact:true}).click();
      await dlg.waitFor({state:'hidden'});
      assert.equal(await page.evaluate(()=>docText()),expected.replace('first,second,third','first,second,third,'+key));
      const saved=await page.evaluate(async()=>new TextDecoder().decode(await LP.readFile(S.repo.slice(6),'refs.bib')));
      assert(saved.includes('{'+key+','));
      await page.getByRole('button',{name:'Add reference',exact:true}).click();
      const query=dlg.locator('[name=query]');
      await page.route('https://api.openalex.org/autocomplete/**',route=>route.abort());
      await query.fill('attention is all');
      await dlg.getByRole('button',{name:/Attention Is All You Need/i}).first().waitFor({timeout:1000});
      console.log('PASS live OpenAlex suggestion, import into the existing citation, repeat from cache');
    }
    assert.deepEqual(errors,[]);
  } finally {await b.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
