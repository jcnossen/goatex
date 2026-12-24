// Offline pixel check of the web preview. Run with @napi-rs/canvas on NODE_PATH.
const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const {createCanvas, Path2D} = require('@napi-rs/canvas');
const html = fs.readFileSync('app/index.html','utf8');
const preview = fs.readFileSync('app/preview.js','utf8');
const storage = new Map(), attrs = new Set(), listeners = {};
const root = {dataset:{}, hasAttribute:k=>attrs.has(k), toggleAttribute:(k,on)=>on?attrs.add(k):attrs.delete(k)};
const button = {setAttribute(){}};
const sheet = createCanvas(200, 200), figure = createCanvas(10,10);
const fig = figure.getContext('2d');
fig.fillStyle = '#d95e22'; fig.fillRect(0,0,10,10);
const el = {clientWidth:200,clientHeight:200,querySelector:()=>sheet,getBoundingClientRect:()=>({top:0,bottom:200})};
const mq = () => ({matches:false,addEventListener(){}});
const env = vm.createContext({
  window:{matchMedia:mq}, matchMedia:mq, performance, Event, Path2D,
  localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v),removeItem:k=>storage.delete(k)},
  navigator:{platform:'Win32'}, $:()=>el, el, figure,
  document:{documentElement:root, getElementById:()=>button,createElement:()=>createCanvas(1,1),
    addEventListener:(k,fn)=>listeners[k]=fn,dispatchEvent:e=>listeners[e.type]?.(e)}
});
const run = code => vm.runInContext(code,env);
const init = html.slice(html.indexOf('// the colour scheme --'),html.indexOf('</script>',html.indexOf('// the colour scheme --')));
run(init);
run(html.slice(html.indexOf('const THEME_ICONS'),html.indexOf('// CodeMirror\'s syntax colours')));
run(preview);
run(`
  drawMarks = () => {};
  image = () => Object.assign(figure, {complete:true,naturalWidth:10});
  PV.pages=1; PV.pgEls=[null,el]; PV.hashes[1]='test';
  DL.test={w:200,h:200,fonts:{1:{key:'test',size:1,xs:1,slant:0,
    font:{g:{65:[12,'M0 0 L0 10 L10 10 L10 0 Z']},m:1,p2:{}}}},ops:[
    {t:'g',f:1,c:65,h:10,v:20,col:'#000'},
    {t:'r',h:30,v:20,w:10,ht:10,col:'rgb(0,0,255)'},
    {t:'i',h:50,v:20,w:10,ht:10}
  ]};
`);
const pixel = (x,y) => [...sheet.getContext('2d').getImageData(x,y,1,1).data].slice(0,3);
function check(night) {
  assert.deepEqual(pixel(1,1),night?[32,35,42]:[255,255,255]);
  assert.deepEqual(pixel(15,15),night?[230,232,237]:[0,0,0]);
  assert.deepEqual(pixel(35,15),night?[122,122,250]:[0,0,255]);
  assert.deepEqual(pixel(55,15),[217,94,34]);
}
(async () => {
  await run('drawPage(1,true)');
  check(false);
  button.onclick(); button.onclick(); check(false);
  const distant = {width:200};
  let removed = false;
  env.far = {
    getBoundingClientRect:()=>({top:2000,bottom:2200}),
    querySelector:k=>k==='canvas'?distant:{remove:()=>{removed=true;}}
  };
  run("PV.pages=2; PV.pgEls[2]=far; PV.hashes[2]=PV.drawn[2]='test'");
  button.onclick(); check(true);
  assert.equal(distant.width,0);
  assert.equal(run('PV.drawn[2]'),null);
  assert.equal(removed,true);
  const second = createCanvas(200, 200);
  env.far = {...el, querySelector:()=>second};
  await run('PV.pgEls[2]=far; drawPage(2)');
  assert.deepEqual([...second.getContext('2d').getImageData(1,1,1,1).data],[32,35,42,255]);
  assert.equal(storage.get('gtxTheme'),'night');
  attrs.clear(); run(init); check(true);
  await run('drawPage(1,true,{x0:0,y0:0,x1:100,y1:30})');
  check(true);
  button.onclick(); check(false);
  assert.equal(run("DL.test.ops[0].col"),'#000');
  console.log('PASS light, dark, night, offscreen pages, reload, partial paint, text, rules and unchanged image');
})().catch(err=>{console.error(err);process.exitCode=1;});
