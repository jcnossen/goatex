// Real keyboard, pointer wheel and focus behavior in a narrow dark Split pane.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const url=process.env.GOATEX_URL || 'http://localhost:8080';
const source=String.raw`\documentclass{article}
\usepackage{natbib}
\begin{document}
A finding \citep[see][p.~9]{first}.

Write here.
\bibliographystyle{plainnat}
\bibliography{refs}
\end{document}`;
const texCitation='\\citep[see][p.~9]';
const bibEntry=(key,title,author,year)=>'@article{'+key+', title={'+title+'}, author={'+author+'}, year={'+year+'}, journal={Sky}}';
const bib=[bibEntry('first','First paper','River, Alex',2020),bibEntry('w987654','Telescope measurements','Dale, Kim',2021),
  ...Array.from({length:85},(_,i)=>bibEntry('library'+String(i).padStart(3,'0'),'Library observation '+i,'Smith, Sam',2022))].join('\n');

async function main(){
  const browser=await chromium.launch();
  try{
    const page=await browser.newPage({viewport:{width:920,height:530},colorScheme:'dark',reducedMotion:'reduce'});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    // Keep online choices deterministic. The live provider is covered in citation_reentry.
    await page.route('https://api.openalex.org/autocomplete/works?**',route=>{
      const q=new URL(route.request().url()).searchParams.get('q')?.toLowerCase() || '';
      const result=q.includes('nebula')?[{short_id:'W9876543210',display_name:'Nebula observations',hint:'Mira North · 2024'}]:[];
      return route.fulfill({json:{results:result}});
    });
    await page.route('https://api.openalex.org/works/W9876543210',route=>route.fulfill({json:{
      id:'https://openalex.org/W9876543210',display_name:'Nebula observations',publication_year:2024,type:'article',
      authorships:[{author:{display_name:'Mira North'}}],primary_location:{source:{display_name:'Sky'}}}}));
    await page.goto(url);
    const id=await page.evaluate(async({source,bib})=>{
      const enc=new TextEncoder(),files=[['main.tex',source],['refs.bib',bib]].map(([path,text])=>({path,data:enc.encode(text)}));
      const id=await LP.create('Citation keyboard',files);go('local:'+id,'main.tex');return id;
    },{source,bib});
    await page.waitForFunction(()=>LT.ready && LT.coldDone && pageNow(PV.hashes[1]),null,{timeout:120000});
    await page.locator('#vsplit').click();
    const cmd=page.getByRole('textbox',{name:'A LaTeX command'}), ta=page.getByRole('textbox',{name:'LaTeX source'});
    const filter=page.getByRole('searchbox',{name:'Find a reference'}), scroll=page.locator('.citescroll');
    const text=()=>page.evaluate(()=>docText());
    async function openNew(){
      await page.evaluate(()=>setCaret(docText().indexOf('Write')+5,1));
      await page.waitForFunction(()=>PV.cd && document.activeElement?.id==='pkb');
      await page.keyboard.insertText('\\');
      await cmd.fill('\\cite{first, ');
      await scroll.waitFor();
    }
    async function reopen(){
      await page.evaluate(()=>setCaret(docText().indexOf('\\citep'),1));
      await page.waitForFunction(()=>PV.fb?.view);
      await page.keyboard.press('Enter');await ta.waitFor();
    }
    async function focused(id){
      await page.waitForFunction(id=>document.activeElement?.dataset.id===id,id);
      const visible=await page.evaluate(()=>{
        const f=document.activeElement.getBoundingClientRect(), l=document.querySelector('.citescroll').getBoundingClientRect();
        const p=document.querySelector('#pages').getBoundingClientRect();
        return f.top>=Math.max(p.top,l.top)-1 && f.bottom<=Math.min(p.bottom,l.bottom)+1 &&
          f.left>=p.left-1 && f.right<=p.right+1;
      });
      assert(visible,'keyboard selection stays inside the visible results and editor pane');
    }
    await openNew();
    await page.waitForFunction(()=>document.querySelectorAll('.citeresults [data-id^="local:"]').length===86);
    assert.equal(await page.locator('[data-id="local:first"]').count(),0);
    const metrics=await page.evaluate(()=>{
      const box=document.querySelector('.citationbox').getBoundingClientRect(), pane=document.querySelector('#pages').getBoundingClientRect();
      const p=document.querySelector('.citeresults button'),list=document.querySelector('.citescroll');
      return {color:getComputedStyle(p).color,height:list.clientHeight,total:list.scrollHeight,paneW:pane.width,
        left:box.left-pane.left,right:pane.right-box.right,top:box.top-pane.top,bottom:pane.bottom-box.bottom};
    });
    assert.equal(metrics.color,'rgb(0, 0, 0)');
    assert(metrics.height>=48 && metrics.total>metrics.height*4 && metrics.paneW<500 && metrics.left>=-1 &&
      metrics.right>=-1 && metrics.top>=-1 && metrics.bottom>=-1,JSON.stringify(metrics));
    const at=await scroll.boundingBox();
    await page.mouse.move(at.x+at.width/2,at.y+at.height/2);
    const pageScroll=await page.locator('#pages').evaluate(el=>el.scrollTop);
    await page.mouse.wheel(0,8000);
    await page.waitForFunction(()=>{const l=document.querySelector('.citescroll');return l.scrollTop+l.clientHeight>=l.scrollHeight-2;});
    await page.mouse.wheel(0,2000);await page.waitForTimeout(100);
    assert(Math.abs(await page.locator('#pages').evaluate(el=>el.scrollTop)-pageScroll)<2,'wheel stays in list at its boundary');
    await cmd.press('ArrowDown');await focused('local:w987654');
    await page.keyboard.press('ArrowDown');await focused('local:library000');
    await page.keyboard.press('PageDown');assert((await page.evaluate(()=>document.activeElement.dataset.id))!=='local:library000');
    await page.keyboard.press('End');await focused('local:library084');
    await page.keyboard.press('Home');await focused('local:w987654');
    await page.keyboard.press('End');await page.keyboard.press('Enter');
    const newExpected=source.replace('Write here.','Write~\\cite{first, library084} here.');
    assert.equal(await text(),newExpected);
    console.log('PASS new multi-key citation, black text, 86 choices, narrow viewport, real wheel, keyboard traversal and selection');

    await reopen();
    assert.equal(await ta.evaluate(e=>e.selectionStart), (await ta.inputValue()).length-1,'reopen inside closing brace');
    await ta.fill(texCitation+'{first, Dale20');
    await page.waitForFunction(()=>document.querySelector('.citeresults [data-id="local:w987654"]'));
    await ta.press('ArrowDown');await focused('local:w987654');await page.keyboard.press('Enter');
    assert.equal(await ta.inputValue(),texCitation+'{first, w987654}');
    await ta.fill(texCitation+'{first, library08, w987654}');
    await ta.evaluate(el=>{const c=el.value.indexOf('library08')+9;el.setSelectionRange(c,c);});
    await page.keyboard.insertText('3');
    await filter.fill('library084');
    await filter.press('ArrowDown');await focused('local:library084');await page.keyboard.press('Enter');
    assert.equal(await ta.inputValue(),texCitation+'{first, library084, w987654}');
    await ta.press('Enter');
    const changed=newExpected.replace(texCitation+'{first}',texCitation+'{first, library084, w987654}');
    assert.equal(await text(),changed);
    console.log('PASS reopened raw source, missing brace, author/year alias, middle-key selection and preserved notes');

    await openNew(); await filter.fill('nebula');
    await page.waitForSelector('[data-id="online:W9876543210"]');
    await filter.press('ArrowDown');await focused('online:W9876543210');
    await page.keyboard.press('Escape');
    await page.waitForFunction(()=>!PV.cb && document.activeElement?.id==='pkb');
    assert.equal(await text(),changed);
    await openNew();await cmd.fill('\\cite{first, nebula');
    await page.waitForSelector('[data-id="online:W9876543210"]');await cmd.press('ArrowDown');await focused('online:W9876543210');
    await page.keyboard.press('Enter');
    const dlg=page.getByRole('dialog'),record=dlg.locator('[name=record]');
    await page.waitForFunction(()=>/Nebula observations/.test(document.querySelector('[name=record]').value));
    const key=/^@\w+\{([^,]+)/.exec(await record.inputValue())[1];
    await dlg.getByRole('button',{name:'Add reference',exact:true}).click();
    await dlg.waitFor({state:'hidden'});
    assert.equal(await text(),changed.replace('Write','Write~\\cite{first, '+key+'}'));
    assert((await page.evaluate(async id=>new TextDecoder().decode(await LP.readFile(id,'refs.bib')),id)).includes('{'+key+','));
    console.log('PASS Escape, typed online completion, reviewed record and stored BibTeX');
    assert.deepEqual(errors,[]);
  }finally{await browser.close();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
