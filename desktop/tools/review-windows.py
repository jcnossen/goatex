"""Windows GUI integration test on a private, non-interactive desktop."""
from pathlib import Path
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

from review.windows_gui import C, W, Startup, Process, click, dimensions, grab, k, u, until, windows

u.GetParent.argtypes=[W.HWND]
u.GetParent.restype=W.HWND

app=Path(sys.argv[1]).resolve()/"goatex-desktop.exe"
out=Path(sys.argv[2] if len(sys.argv)>2 else "build/review").resolve()
out.mkdir(parents=True,exist_ok=True)
os.environ["GOATEX_REVIEW"]="1"
name="GoatexReview"+str(os.getpid())
desk=u.CreateDesktopW(name,None,None,0,0x1ff,None)
assert desk and u.SetThreadDesktop(desk)
with tempfile.TemporaryDirectory() as test:
    tmp=Path(test);paper=tmp/"paper"
    if (out/"paper/.git").is_dir():shutil.copytree(out/"paper",paper)
    else:subprocess.run([sys.executable,str(Path(__file__).with_name("review-fixture.py")),str(paper)],check=True)
    env=os.environ.copy()
    def git(*args):
        return subprocess.check_output(["git","-C",str(paper),*args],env=env,text=True).strip()
    os.environ["TEMP"]=os.environ["TMP"]=test
    si=Startup();si.cb=C.sizeof(si);si.desktop=name
    cmd=C.create_unicode_buffer(subprocess.list2cmdline([str(app),str(paper)]))
    proc=Process()
    assert k.CreateProcessW(str(app),cmd,None,None,False,0,None,None,C.byref(si),C.byref(proc))
    try:
        def manifest():
            return next((m for m in tmp.glob("goatex-*/state/pages") if len(m.read_text().splitlines())==2),None)
        state=until(manifest)
        frame=until(lambda:next((h for h,c,t in windows(desk=desk) if "GOATeX" in t and u.IsWindowVisible(h)
                                  and dimensions(h)[2]>=600 and dimensions(h)[3]>=400),None))
        wr=W.RECT();u.GetWindowRect(frame,C.byref(wr));_,_,cw,ch=dimensions(frame)
        u.SetWindowPos(frame,None,12,12,1440+wr.right-wr.left-cw,900+wr.bottom-wr.top-ch,0x10)
        until(lambda:dimensions(frame)[2:]==(1440,900));time.sleep(1.0)
        def controls():
            fx,fy,_,_=dimensions(frame);items=[]
            for h,c,t in windows(parent=frame):
                if not u.IsWindowVisible(h):continue
                x,y,w,ht=dimensions(h)
                items.append(dict(h=h,c=c,t=t,x=x-fx,y=y-fy,w=w,height=ht))
            return items
        def dump(name):
            grab(frame,out/("windows-"+name+".png"))
            (out/("windows-"+name+".json")).write_text(json.dumps(controls(),indent=2),encoding="utf-8")
        def titled(t):
            return next(z["h"] for z in controls() if z["t"]==t)
        def at(x,y):
            options=[z for z in controls() if z["x"]<=x<z["x"]+z["w"] and z["y"]<=y<z["y"]+z["height"]]
            return min(reversed(options),key=lambda z:z["w"]*z["height"])
        def point(x,y,shift=False):
            z=at(x,y);click(z["h"],x-z["x"],y-z["y"],shift)
        # Verify the icon on the live window and the shell icon embedded in the EXE.
        assert u.SendMessageW(frame,0x007F,0,0) and u.SendMessageW(frame,0x007F,1,0), "Missing window icon"
        extract=C.windll.shell32.ExtractIconExW
        extract.argtypes=[W.LPCWSTR,C.c_int,C.POINTER(W.HICON),C.POINTER(W.HICON),W.UINT]
        assert extract(str(app),-1,None,None,0)>0, "Missing executable icon"
        assert not any(z["t"]=="GOATeX" for z in controls()), "Separate branding header still visible"
        folder=titled("Open folder...")
        assert abs(dimensions(folder)[1]-dimensions(titled("Document"))[1])<4
        u.PostMessageW(folder,0x202,0,(5<<16)|5)
        chooser=until(lambda:next((h for h,c,t in windows(desk=desk) if c=="#32770" and "folder" in t.lower()),None))
        u.PostMessageW(chooser,0x111,2,0)
        until(lambda:not u.IsWindow(chooser))
        click(titled("Split"))
        time.sleep(.2)
        dump("split")
        grab(frame,out/"windows-native-window.png",include_titlebar=True)
        print("Captured live Windows client at",dimensions(frame)[2:],flush=True)
        if "--capture-only" in sys.argv: sys.exit(0)
        pt=git("rev-parse","HEAD"); original=(paper/"notes.tex").read_bytes()
        point(35,183)
        until(lambda:any(z["t"]=="notes.tex" and z["x"]>200 for z in controls()))
        click(titled("Document"));time.sleep(.2);dump("document")
        click(titled("Split"))
        point(54,209)
        until(lambda:any(z["t"]=="references.bib" and z["x"]>200 for z in controls()))
        dump("text")
        point(40,185)
        point(1252,410);time.sleep(.7);dump("commit")
        assert any("Changes since" in z["t"] for z in controls())
        assert git("rev-parse","HEAD")==pt and (paper/"notes.tex").read_bytes()==original
        point(1254,309,True);time.sleep(.4);dump("range")
        assert git("rev-parse","HEAD")==pt
        assert any("Changes in 3 commits" in z["t"] for z in controls()), "Range banner missing"
        click(next(z["h"] for z in controls() if "Changes in 3" in z["t"]))
        click(titled("Changes"));time.sleep(.15);dump("changes-hidden");click(titled("Changes"))
        click(titled("Git"));time.sleep(.2);dump("git-hidden");click(titled("Git"))
        # Type via the native source control and verify disk bytes and reflow.
        src=at(330,167);before=state.read_text()
        u.SendMessageW(src["h"],0x0102,ord("A"),0)
        until(lambda:b"A" in (paper/"notes.tex").read_bytes() and state.exists() and state.read_text()!=before)
        # Select the actual included-file glyph on the page, then type via
        # the native input-method control. The editor and disk must both update.
        time.sleep(1)
        oldpages=state.read_text().splitlines();header=oldpages[0].split()
        lines=(state.parent/"dl"/(header[0]+".gdl")).read_text().splitlines()
        offsets={int(s.split(":")[0]):int(s.split(":")[1]) for s in header[1:]}
        ids={int(s.split()[1]) for s in lines if s.startswith("N ") and s.endswith("notes.tex")}
        target=(paper/"notes.tex").read_bytes().index(b"brown")
        fid=-1;width=int(lines[0].split()[1])
        surfaces=[z for z in controls() if z["c"]=="wxWindowNR" and z["x"]>=690 and z["x"]<760 and z["height"]>500]
        canvas=surfaces[-1];scale=(canvas["w"]-44)/width
        for line in lines:
            v=line.split()
            if v[:1]==["s"]:fid=int(v[1])
            if v[:1]==["c"] and len(v)==5:
                offsets[fid]+=int(v[4].split(":")[0])
                if fid in ids and offsets[fid]==target:
                    click(canvas["h"],22+int(v[2])*scale+1,20+int(v[3])*scale-2)
                    break
        else: raise AssertionError("Clickable word missing")
        field=until(lambda:next((z["h"] for z in controls() if z["c"].lower()=="edit" and dimensions(u.GetParent(z["h"]))[2]<24),None))
        u.SendMessageW(field,0x102,ord("Q"),0)
        until(lambda:b"Qbrown" in (paper/"notes.tex").read_bytes() and state.exists() and state.read_text().splitlines()!=oldpages)
        time.sleep(.8);dump("page-edited")
        assert oldpages[1]==state.read_text().splitlines()[1]
        # Commit through the right rail, then verify the actual Git tree.
        box=next(z["h"] for z in controls() if z["c"].lower()=="edit" and z["w"]>60 and z["x"]>1150)
        click(box)
        for char in "Verify desktop review edits":
            u.SendMessageW(box,0x102,ord(char),0)
        click(titled("Commit"))
        until(lambda:git("log","-1","--format=%s")=="Verify desktop review edits")
        assert not git("status","--porcelain")
        # Confirm a native file dialog is connected to the PDF action.
        u.PostMessageW(titled("PDF"),0x202,0,(5<<16)|5)
        dialog=until(lambda:next((h for h,c,t in windows(desk=desk) if c=="#32770" and "PDF" in t),None))
        editbox=until(lambda:next((h for h,c,t in windows(parent=dialog) if c=="Edit"),None))
        pdf=tmp/"export.pdf";value=C.create_unicode_buffer(str(pdf))
        u.SendMessageW(editbox,0x000c,0,C.addressof(value));u.PostMessageW(dialog,0x111,1,0)
        until(lambda:pdf.exists() and pdf.stat().st_size>1000)
        assert pdf.read_bytes().startswith(b"%PDF-")
        print("PASS files, source-only, split/document, continuous pages, commit range and clear, toggles, source editing, click-to-type, autosave, actual local commit, and native PDF export.",flush=True)
    finally:
        k.TerminateProcess(proc.process,0);k.WaitForSingleObject(W.HANDLE(proc.process),5000)
        k.CloseHandle(proc.thread);k.CloseHandle(proc.process)
