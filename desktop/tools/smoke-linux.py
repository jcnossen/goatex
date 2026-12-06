"""Exercise the real GUI in a private X display: xvfb-run -a python3 tools/smoke-linux.py dist/linux"""
import ctypes as C
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

app = Path(sys.argv[1]).resolve() / "goatex-desktop"


def until(check):
    end = time.monotonic() + 30
    while time.monotonic() < end:
        value = check()
        if value:
            return value
        time.sleep(0.04)
    raise RuntimeError("Timed out waiting for " + check.__name__)


def xdo(*args):
    return subprocess.check_output(["xdotool", *map(str, args)], text=True).strip()


def ink(window, x, y):
    """Count dark glyph pixels near the mapped word on the actual X11 surface."""
    xlib = C.CDLL("libX11.so.6")
    xlib.XOpenDisplay.argtypes = [C.c_char_p]
    xlib.XOpenDisplay.restype = C.c_void_p
    xlib.XGetImage.argtypes = [C.c_void_p,C.c_ulong,C.c_int,C.c_int,C.c_uint,C.c_uint,C.c_ulong,C.c_int]
    xlib.XGetImage.restype = C.c_void_p
    xlib.XGetPixel.argtypes = [C.c_void_p,C.c_int,C.c_int]
    xlib.XGetPixel.restype = C.c_ulong
    xlib.XDestroyImage.argtypes = [C.c_void_p]
    xlib.XCloseDisplay.argtypes = [C.c_void_p]
    display = xlib.XOpenDisplay(os.environ["DISPLAY"].encode())
    assert display
    image = xlib.XGetImage(display,int(window),x-2,y-13,42,19,0xffffffff,2)
    assert image
    try:
        return sum((xlib.XGetPixel(image,col,row) & 0xffffff) < 0x777777
                   for row in range(19) for col in range(42))
    finally:
        xlib.XDestroyImage(image)
        xlib.XCloseDisplay(display)


with tempfile.TemporaryDirectory() as test:
    tmp = Path(test)
    paper = tmp / "paper"
    subprocess.run([sys.executable,str(Path(__file__).with_name("review-fixture.py")),str(paper)],check=True)
    env={**os.environ,"GOATEX_REVIEW":"1","TMPDIR":test,"GDK_BACKEND":"x11"}
    p=subprocess.Popen([app,"--split",paper],env=env)
    try:
        def manifest():
            return next((f for f in tmp.glob("goatex-*/state/pages") if len(f.read_text().splitlines())==2),None)
        m=until(manifest)
        win=xdo("search","--name","GOATeX.*paper").splitlines()[-1]
        xdo("windowsize",win,1440,900);xdo("windowfocus",win)
        time.sleep(1)
        # Activate the included TeX source in the left file list.
        xdo("mousemove","--window",win,40,183,"click",1)
        time.sleep(.35)
        old=m.read_text().splitlines()
        gdl=(m.parent/"dl"/(old[0].split()[0]+".gdl")).read_text().splitlines()
        offsets={int(s.split(":")[0]):int(s.split(":")[1]) for s in old[0].split()[1:]}
        ids={int(s.split()[1]) for s in gdl if s.startswith("N ") and s.endswith("notes.tex")}
        src=(paper/"notes.tex").read_bytes()
        width=int(gdl[0].split()[1]);fid=-1
        for line in gdl:
            v=line.split()
            if v[:1]==["s"]:fid=int(v[1])
            if v[:1]==["c"] and len(v)==5:
                offsets[fid]+=int(v[4].split(":")[0])
                if fid in ids and offsets[fid]==src.index(b"brown"):
                    gx,gy=int(v[2]),int(v[3]);break
        else: raise RuntimeError("Included file lacks a source-mapped glyph")
        # wxGTK allocates a narrow splitter sash before the page.
        left=700+5;scale=(1170-left-44)/width
        x=round(left+22+gx*scale+1);y=round(71+20+gy*scale-2)
        assert ink(win,x,y)>10, "No typeset ink near the source-mapped word"
        xdo("mousemove","--window",win,x,y,"click",1);xdo("type","Q")
        until(lambda:b"Q" in (paper/"notes.tex").read_bytes() and m.exists() and len(m.read_text().splitlines())==2 and m.read_text().splitlines()[0]!=old[0])
        assert m.read_text().splitlines()[1]==old[1]
        changed=(paper/"notes.tex").read_bytes()
        assert b"Qbrown" in changed
        time.sleep(.25)
        xdo("mousemove","--window",win,x,y,"click","--repeat",2,"--delay",75,1)
        xdo("type","silver")
        expected=changed.replace(b"Qbrown",b"silver",1)
        until(lambda:(paper/"notes.tex").read_bytes()==expected and m.exists() and len(m.read_text().splitlines())==2)
        assert m.read_text().splitlines()[1]==old[1]
        print("PASS Linux page click, OS double-click word replacement, included-file save and stable second page.")
    finally:
        p.terminate();p.wait(timeout=10)
