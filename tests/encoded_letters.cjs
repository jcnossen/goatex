// Check individual source letters even when TeX combines glyphs or prints an accent command.
const assert=require('node:assert/strict');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const url=process.env.GOATEX_URL||'http://localhost:8000';
const cases=[
  {name:'ligature first f',left:'O',letter:'f',right:'fice'},
  {name:'ligature second f',left:'Af',letter:'f',right:'inity'},
  {name:'Unicode accent',left:'Caf',letter:'é',right:'s'},
  {name:'braced accent',left:'Entr',letter:"\\'{e}",right:'es'},
  {name:'unbraced accent',left:'M',letter:'\\"u',right:'ller'},
  {name:'letter command and braces',left:'Stra',letter:'\\ss{}',right:'e'},
  {name:'letter command and delimiter',left:'Gro',letter:'\\ss ',right:'en'},
  {name:'nested accent',left:'For',letter:"\\'{\\^e}",right:'t'}
];
const src=['\\documentclass{article}','\\pagestyle{empty}','\\begin{document}',
  ...cases.map(c=>c.left+c.letter+c.right+'.\\par'),'\\end{document}'].join('\n');
async function position(page,c,o) {
  await page.mouse.move(2,2);
  if(await page.locator('.fbox').count())await page.keyboard.press('Escape');
  const pos=await page.evaluate(async c=>{
    const pg=await getPage(PV.hashes[1]), source=docText(), start=source.indexOf(c.left+c.letter+c.right);
    const op=pg.ops.find(g=>g.t==='g' && srcOff(srcPg(pg),g)===start);
    const word=op && pageWords(pg).find(w=>w.ops.includes(op));
    if(!word) throw Error('missing word for '+c.name+' at '+start+' '+pageWords(pg).map(w=>w.t).join(' '));
    const k=pageScale(1), el=pgEl(1), pane=document.querySelector('#pages');
    pane.scrollTop+=el.getBoundingClientRect().top+(word.y0+word.y1)*k/2-pane.getBoundingClientRect().top-pane.clientHeight/2;
    const rect=el.getBoundingClientRect();
    return [rect.left+(word.x0+.1*(word.nx[1]-word.x0))*k,rect.top+(word.y0+word.y1)*k/2];
  },c);
  await page.mouse.click(...pos);
  const start=src.indexOf(c.left+c.letter+c.right);
  assert.equal(await page.evaluate(()=>PV.caret.offset),start,c.name+' pointer start');
  for(let i=0;i<=c.left.length+1;i++){
    const current=await page.evaluate(()=>PV.caret.offset);
    if(current===o)return;
    assert(current<o,c.name+' skipped requested letter at '+o+' -> '+current);
    await page.keyboard.press('ArrowRight');
  }
  throw Error(c.name+' never reached '+o);
}
async function waitForPaper(page,text,hash) {
  await page.waitForFunction(({text,hash}) => {
    const current=PV.hashes?.[1];
    return LT.coldDone && !PV.glide && pageNow(current) && (!hash || current===hash) &&
      !Object.keys(PV.pred||{}).length && PV.srct?.[1]?.text===text && docText()===text;
  },{text,hash},{timeout:90000});
}

async function run(browser,mode) {
  const page=await browser.newPage();
  try {
    await page.goto(url);
    await page.evaluate(async ({mode,src})=>{
      localStorage.setItem('gtxMode',mode);
      const id=await LP.create('Letter editing',[{path:'main.tex',data:new TextEncoder().encode(src)}]);
      go('local:'+id,'main.tex');
    },{mode,src});
    await waitForPaper(page,src);
    assert.equal(await page.locator('#vsplit').evaluate(el=>el.classList.contains('on')),mode==='split');
    const hash=await page.evaluate(()=>PV.hashes[1]);
    for (const c of cases) {
      const start=src.indexOf(c.left+c.letter+c.right)+c.left.length;
      const end=start+c.letter.length;
      for (const key of ['Delete','Backspace','Shift+ArrowRight','Shift+ArrowLeft']) {
        const backward=key==='Backspace' || key.endsWith('Left');
        await position(page,c,backward ? end : start);
        await page.keyboard.press(key);
        const select=key.startsWith('Shift');
        if (select) {
          assert.deepEqual(await page.evaluate(()=>selRange()),[start,end],c.name+' selection '+key);
          await page.keyboard.type('X');
        }
        const edited=src.slice(0,start)+(select?'X':'')+src.slice(end);
        assert.equal(await page.evaluate(()=>docText()),edited,c.name+' '+key);
        await waitForPaper(page,edited);
        await page.keyboard.press('Control+z');
        await waitForPaper(page,src,hash);
      }
    }
    console.log('PASS',mode,cases.length*4,'letter editing gestures');
  } finally {await page.close();}
}
(async()=>{
  const browser=await chromium.launch();
  try {for(const mode of ['doc','split'])await run(browser,mode);}
  finally {await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1;});
