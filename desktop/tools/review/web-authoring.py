"""Replay native test-paper gestures in the web editor, with all network requests intercepted."""
import argparse
import json
import os
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlparse, parse_qs

from playwright.sync_api import sync_playwright

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("app", type=Path, help="GOATeX web app directory containing preview.js")
parser.add_argument("site", type=Path, help="Checkout containing editor/glyphs.py")
parser.add_argument("bin", type=Path, help="Native GOATeX runtime folder")
parser.add_argument("--out", type=Path, default=Path("build/review/web-authoring"))
parser.add_argument("--channel", default="chrome")
args = parser.parse_args()
stage = args.out.resolve()
state = stage / "state"
state.mkdir(parents=True, exist_ok=True)
binary = args.bin.resolve()
runtime = binary / "runtime"
static = args.app.resolve()
sys.path.insert(0, str(args.site.resolve() / "editor"))
os.environ["GTX_GLYPH_CACHE"] = str(stage / "web-font-cache")
import glyphs


def prepare(files):
    for name,value in files.items():
        (stage/name).write_bytes(value.encode())
    env = dict(os.environ,GTX_DL='1',GTX_SERVE=str(state),GOATEX_TEXMF=str(runtime/'texmf'),
               TEXMFCNF=str(runtime),TEXFORMATS=str(runtime))
    for _ in range(2):
        subprocess.run([str(binary / ('goatex-engine.exe' if os.name == 'nt' else 'goatex-engine')),'-progname=pdflatex','-fmt=pdflatex','-no-shell-escape',
                        '-interaction=batchmode','-halt-on-error','-output-directory='+str(state),'main.tex'],
                       env=env,cwd=stage,check=True,stdout=subprocess.DEVNULL)
    entries = [line.split(' ',1) for line in (state/'pages').read_text().splitlines()]
    dls = {h:(state/'dl'/(h+'.gdl')).read_text().replace('\t',' ') for h,b in entries}
    fonts, tfms = {}, {}
    for dl in dls.values():
        for line in dl.splitlines():
            if line.startswith('F '):
                _, idx, size, tfm, ps, pfb, enc,*_ = line.split()
                if pfb != '-' and pfb not in fonts:
                    fonts[pfb] = glyphs._build(pfb,None if enc=='-' else enc)
                tf = next((runtime/'texmf/fonts/tfm').rglob(tfm+'.tfm'),None)
                if tf and tfm not in tfms: tfms[tfm]=glyphs.tfm_parse(tf)
    return entries,dls,fonts,tfms

def route_local(route,files,fixture):
    entries,dls,fonts,tfms = fixture
    u=urlparse(route.request.url)
    q={k:v[0] for k,v in parse_qs(u.query).items()}
    if u.hostname != '127.0.0.1': return route.abort()
    if u.path == '/': return route.fulfill(path=static/'index.html',content_type='text/html')
    if u.path.startswith('/static/') and (static/Path(u.path).name).is_file():
        return route.fulfill(path=static/Path(u.path).name)
    answers={'/api/me':{'logged_in':True,'login':'review'},
             '/api/open':{'title':'Offline comparison','full_name':'local/paper','files':list(files),
                          'branch':'main','mains':['main.tex']},
             '/api/git/status':{'changes':[],'commits':[],'branch':'main'},
             '/api/file':{'content':files.get(q.get('path')),'hash':'test'},
             '/api/file/version':{'content':files.get(q.get('path')),'hash':'test'},
             '/api/doc/open':{'view':0,'pages':len(entries),'hashes':list(dls)},
             '/api/doc/font':fonts.get(q.get('pfb')), '/api/doc/tfm':tfms.get(q.get('name')),
             '/api/doc/views':{'views':[],'pages':len(entries)},'/api/doc/hyph':None}
    if u.path in answers: return route.fulfill(body=json.dumps(answers[u.path]),content_type='application/json')
    if u.path=='/api/doc/dl': return route.fulfill(body=dls[q['h']],content_type='text/plain')
    return route.fulfill(status=404,body='')

project = Path(__file__).with_name("authoring")
files = {name: (project / name).read_text(encoding="utf-8") for name in ("main.tex", "field-notes.tex")}
report = []

point = """({token, text, file, delta, fraction=.5}) => {
    let start = text.indexOf(token) + delta;
    for (let p = 1; p <= PV.pages; p++) {
        let pg = pageNow(PV.hashes[p]), st = PV.srct[p];
        if (!pg || !st) continue;
        const op = pg.ops.find(op => {
            if (op.t !== 'g') return false;
            const at = srcAt(pg, op, st.b);
            return at && [file, file.replace(/\\.tex$/, '')].includes(at.file.replace(/^\\.\\//, '')) && at.off === start;
        });
        if (!op) continue;
        const el = pgEl(p), k = pageScale(p), gi = glyphInfo(pg.fonts[op.f], op.c);
        const x = (op.X + gi.a * op.sc * fraction) * k;
        const y = (op.Y + (gi.top + gi.bottom) * op.sc / 2) * k;
        const pane = el.closest('#pages') || el.parentElement;
        if (el.getBoundingClientRect().top + y > innerHeight - 40)
            el.scrollIntoView({block:'end'});
        const r = el.getBoundingClientRect();
        return {x:r.left + x, y:r.top + y};
    }
    return null;
}"""
with sync_playwright() as pw:
    fixture = prepare(files)
    browser = pw.chromium.launch(channel=args.channel,headless=True,args=['--disable-background-networking'])
    context = browser.new_context(viewport={"width":1500,"height":1350},service_workers='block')
    context.route('**/*',lambda route:route_local(route,files,fixture))
    for token, new in [("camera","telescope"), ("clear","cloudless"), ("companion","satellite"),
                       ("observations","measurements"), ("Twelve","Fourteen"), ("target","object"),
                       ("Northern","Southern"), ("Stone","Reed"), ("clouds","meteors"),
                       ("x_i^2","y_j^3"), (r"F=\frac{a}{b}+c.",r"G=\frac{p}{q}+d."),
                       (r"\cite{north}",r"\cite{south}"), ("Nine","Nifty"),
                       ("Each","Every"), ("three comparison","four calibration"), ("ridge.","ridge!")]:
        file = "field-notes.tex" if token in ("clouds","ridge.") else "main.tex"
        page = context.new_page()
        page.on('pageerror', lambda e: print('page error', str(e)[:220],flush=True))
        page.add_init_script("localStorage.setItem('gtxMode','document');localStorage.setItem('gtxTex','server');")
        page.goto('http://127.0.0.1:8137/?tex=server#repo=local%2Fpaper&file=main.tex')
        page.wait_for_function("() => PV.hashes[1] && pageNow(PV.hashes[1]) && S.view && pgEl(1)")
        if file != 'main.tex':
            page.locator('.side [data-f="field-notes.tex"]').click()
            page.wait_for_function("() => S.file==='field-notes.tex' && docText().includes('clouds')")
        page.evaluate("""bases=>{PV.srct=[null,...bases.map(b=>({text:docText(),path:S.file,b}))]}""",
                      [b for _,b in fixture[0]])
        boxed = token.startswith(('x_i','F=',r'\cite'))
        data = dict(token=token, text=files[file], file=file, delta=0 if boxed else 1)
        loc = page.wait_for_function(point,arg=data,timeout=20000).json_value()
        if token in ('Nine','Each','three comparison','ridge.'):
            start=page.wait_for_function(point,arg=dict(data,delta=0,fraction=.04)).json_value()
            end=page.wait_for_function(point,arg=dict(data,delta=len(token)-1,fraction=.96)).json_value()
            expected_selection=token
            typed=new
            if token=='three comparison':
                page.mouse.move(end['x'],end['y'])
                page.mouse.down()
                page.mouse.move(start['x'],start['y'],steps=12)
                page.mouse.up()
            elif token=='Each':
                page.mouse.click(start['x'],start['y'])
                for _ in token: page.keyboard.press('Shift+ArrowRight')
            else:
                # Both tokens end a line. Test the same margin click as on Windows.
                page.mouse.click(end['x']+14,end['y'])
                expected_selection,typed=('ne','fty') if token=='Nine' else ('.','!')
                for _ in expected_selection: page.keyboard.press('Shift+ArrowLeft')
            selected=page.evaluate("() => {let r=selRange(); return r && docText().slice(...r)}")
            print('Selected',token,repr(selected),flush=True)
            assert selected==expected_selection,(token,selected)
            if token=='three comparison':
                # The foreground reviewer delivered the replacement as one text input.
                # A separately keyed space before an existing space is a TeX tie.
                page.keyboard.insert_text(typed)
            else:
                page.keyboard.type(typed)
            actual=page.evaluate('() => docText()')
            expected=files[file].replace(token,new,1)
            if expected!=actual:
                print('Source difference',[(a,b) for a,b in zip(expected.splitlines(),actual.splitlines()) if a!=b],flush=True)
            assert expected==actual
            report.append([token,selected,new])
            print('PASS selection',token,new,flush=True)
            page.close()
            continue
        if boxed:
            page.mouse.move(loc['x'],loc['y'])
            page.mouse.click(loc['x'],loc['y'])
            page.keyboard.press('Enter')
        else:
            page.mouse.dblclick(loc["x"],loc["y"])
        if boxed:
            editor = page.locator('.fbox.editing textarea')
            page.wait_for_timeout(350)
            if not editor.count():
                print('Box diagnostic',token,loc,page.evaluate("""() => [PV.fb?.box?.outerHTML?.slice(0,360),PV.caret?.offset,selRange(),document.activeElement?.outerHTML?.slice(0,90)]"""),flush=True)
                page.screenshot(path=str(stage/'web-box-diagnostic.png'))
            original = editor.input_value(timeout=2500).strip()
            assert original == token,(original,token)
            editor.press('Control+a')
            page.keyboard.type(new)
            editor.press('Enter')
            actual=page.evaluate('() => docText()')
            assert new in actual and token not in actual,(file,token,actual)
            report.append([token,original,new])
            print('PASS boxed',token,new,flush=True)
            page.close()
            continue
        selected = page.evaluate("() => {let r=selRange(); return r && docText().slice(...r)}")
        if selected != token:
            print("SELECTION",token,repr(selected),loc,flush=True)
            report.append([token, selected, False])
            continue
        page.keyboard.type(new)
        expected = files[file].replace(token,new,1)
        page.wait_for_function("text => docText()===text",arg=expected)
        report.append([token,selected,new])
        print("PASS",token,new,flush=True)
        page.close()
    print(json.dumps(report),flush=True)
    (stage / 'results.json').write_text(json.dumps(report, indent=2))
    assert len(report) == 16 and all(row[-1] for row in report), report
