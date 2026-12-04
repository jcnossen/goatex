// An online import uses a readable key, and existing opaque keys can still be found.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
(async()=>{
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage();
    await page.route('https://api.openalex.org/autocomplete/**',r=>r.fulfill({json:{results:[{short_id:'W125',display_name:'Test paper',hint:'2021'}]}}));
    await page.route('https://api.openalex.org/works/W125',r=>r.fulfill({json:{display_name:'Test paper',publication_year:2021,
      authorships:[{author:{display_name:'Eva García'}}],doi:'https://doi.org/10.1234/fixture'}}));
    await page.goto(process.env.GOATEX_URL || 'http://localhost:8000');
    await page.evaluate(async ()=>{
      const docs=[['main.tex','\\documentclass{article}\n\\begin{document}\nHello.\\bibliographystyle{plain}\\bibliography{refs}\n\\end{document}'],
        ['refs.bib','@article{w999,\n  title={Legacy}, author={Jane Smith}, year={2020}\n}\n@article{garcia2021,\n title={Another work},author={Eva Garcia},year={2021}\n}\n']];
      const id=await LP.create('Key test',docs.map(([path,text])=>({path,data:new TextEncoder().encode(text)})));
      go('local:'+id,'main.tex');
    });
    await page.waitForFunction(()=>LT.ready && PV.hashes[1],null,{timeout:120000});
    const dialog=page.getByRole('dialog');
    async function add() {
      await page.getByRole('button',{name:'Add reference',exact:true}).click();
      await dialog.locator('[name=query]').fill('test paper');
      await dialog.getByRole('button',{name:/Test paper/}).click();
      await page.waitForFunction(()=>document.querySelector('[name=record]').value.startsWith('@misc{garcia2021,'));
      await dialog.getByRole('button',{name:'Add reference',exact:true}).click();
      await dialog.waitFor({state:'hidden'});
    }
    await add(); await add();
    const records=await page.evaluate(async()=>{
      const entries=await References.projectEntries();
      return {legacy:entries.filter(e=>References.matches(e,'smith2020')).map(e=>e.key),keys:entries.map(e=>e.key),body:docText()};
    });
    assert.deepEqual(records.legacy,['w999']);
    assert.equal(records.keys.filter(k=>k==='garcia2021a').length,1);
    assert(records.body.includes('{garcia2021a}'));
    console.log('PASS readable import key, same-author/year suffix, repeat DOI, legacy key search');
  } finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
