"""Compare isolated Windows comment workflows with web revision d7eda60.

The web module runs unmodified under Node with an in-memory file API. All
native input goes through the real app on a disposable Windows desktop.
Comments show over the document, as on the web since 0ec738d: a highlight
and a marker per thread, and a card that opens on hover or on a click.
"""
import argparse
import hashlib
import importlib
import json
from pathlib import Path
import subprocess
import time
import traceback
from unittest.mock import patch
import zlib

from windows_gui import C, W, Process, Startup, click, dimensions, grab, k, u, until, windows

gui = importlib.import_module("windows-editing")
REV = "d7eda602a661303a6ce447dce541976c536cafaa"
FILE = ".goatex/comments.json"
QUOTE = "target phrase"
NOTE = "Tighten this wording before submission."
REPLY = "Good catch, will revise."
DELETE_REPLY = "×"   # the reply's delete button
# Keep the web test's L6 target. A non-BMP character in a TeX comment makes
# UTF-8 bytes, Unicode scalars and the browser's UTF-16 offsets all different.
SOURCE = r"""\documentclass{article}
\usepackage{graphicx} % Café 🐐
\begin{document}
Introductory paragraph before anything else.

Second paragraph contains target phrase alpha beta gamma for review.

\newpage
Third paragraph wraps up the section cleanly.
\end{document}
"""

WEB = r"""
const args = JSON.parse(require("fs").readFileSync(0, "utf8"));
let stored = args.initial;
const from = args.text.indexOf(args.quote), to = from + args.quote.length;
const env = {
  document: {getElementById:()=>null, querySelector:()=>null, querySelectorAll:()=>[], addEventListener(){},
             documentElement:{addEventListener(){}}},
  localStorage: {getItem:(k)=>k==="gtxCmtHide"?null:"Alice", setItem(){}, removeItem(){}},
  clearTimeout, setTimeout, URLSearchParams, requestAnimationFrame:()=>0,
  S: {repo:"local:review", file:"main.tex", view:{requestMeasure(){}, state:{
    doc:args.text, selection:{main:{from,to,head:to}}
  }}},
  api: async (_,body) => {
    if (body) {
      if (body.path!==".goatex/comments.json") throw Error("Unexpected path");
      stored = body.content;
    }
    return {ok:!!stored, d:{hash:"fixture",content:stored}};
  }
};
const comments = require("vm").runInNewContext(args.js + "\n;Comments", env);
(async()=>{
  await comments.load(env.S.repo);
  if (!args.initial) {
    comments.startNew();
    const root = comments.createRoot(args.note);
    comments.addReply(root.id,args.reply);
    await comments.flush();
    process.stdout.write(stored);
  } else {
    await comments.flush();
    process.stdout.write(JSON.stringify(comments.getState().data));
  }
})().catch(err=>{console.error(err); process.exitCode=1;});
"""


def browser_fixture(web, initial=None, text=SOURCE):
    raw = json.dumps(dict(js=web, text=text, initial=initial, quote=QUOTE, note=NOTE, reply=REPLY))
    p = subprocess.run(["node", "-e", WEB], input=raw.encode(), check=True, stdout=subprocess.PIPE, timeout=15)
    return p.stdout.decode()


def labels(ed):
    return [(h, cls.lower(), text.replace("&", "")) for h, cls, text in windows(parent=ed.frame)
            if u.IsWindowVisible(h)]


def button(ed, name):
    return next((h for h, _, title in labels(ed) if title == name), None)


def press(ed, name):
    click(until(lambda: button(ed, name)))


def card(ed):
    return next((h for h, _, t in windows(parent=ed.frame) if t == "Comment card" and u.IsWindowVisible(h)), None)


def in_card(ed, name):
    c = card(ed)
    return next((h for h, _, t in windows(parent=c) if t.replace("&", "") == name and u.IsWindowVisible(h)), None) if c else None


def press_in_card(ed, name):
    click(until(lambda: in_card(ed, name)))


def sidebar(ed, count):
    """The Comments button with its count of open threads, comments shown."""
    badge = "Comments" if count == 0 else f"Comments ({count})"
    until(lambda: button(ed, badge))


def card_edits(ed):
    c = until(lambda: card(ed))
    return sorted([h for h, cls, _ in windows(parent=c) if cls.lower() == "edit" and u.IsWindowVisible(h)],
                  key=lambda h: dimensions(h)[1])


def canvas_pixels(ed, name):
    path = gui.output / f"{gui.case}-{name}.png"
    grab(ed.frame, path)
    png = path.read_bytes()
    pos = png.index(b"IDAT")
    data = zlib.decompress(png[pos+4:pos+4+int.from_bytes(png[pos-4:pos], "big")])
    fx, fy, width, _ = dimensions(ed.frame)
    x, y, w, h = dimensions(ed.canvas)
    def pixel(px, py):
        start = (py + y - fy) * (3 * width + 1) + 1 + (px + x - fx) * 3
        return tuple(data[start:start + 3])
    return w, h, pixel


def find_pin(ed):
    """The thread's marker beside its line: the speech bubble drawn in it."""
    w, h, pixel = canvas_pixels(ed, "pin")
    open_card = card(ed)
    cx, cy, cw, ch = dimensions(open_card) if open_card else (0, 0, 0, 0)
    x0, y0, _, _ = dimensions(ed.canvas)
    def inside(px, py):
        return cx <= px + x0 < cx + cw and cy <= py + y0 < cy + ch
    bubble = [(px, py) for py in range(20, h - 10) for px in range(20, w - 10)
              if (lambda p: abs(p[0] - 138) < 14 and abs(p[1] - 92) < 14 and p[2] < 20)(pixel(px, py))
              and not inside(px, py)]
    assert bubble, "No comment marker on the page"
    xs, ys = zip(*bubble)
    return (min(xs) + max(xs)) // 2, (min(ys) + max(ys)) // 2


def open_thread(ed):
    """A click on the marker: its card stays open."""
    if not in_card(ed, "Reply"):
        x, y = find_pin(ed)
        click(ed.canvas, x, y)
    until(lambda: in_card(ed, "Reply"))


def check_anchor(root, source, status="open", quote=QUOTE):
    start = source.index(quote)
    end = start + len(quote)
    line = source[:start].count("\n") + 1
    col = len(source[:start].rsplit("\n", 1)[-1])
    offset = len(source[:start].encode("utf-16-le")) // 2
    expected = {"file": "main.tex", "user": "Alice", "text": NOTE, "status": status,
                "quote": quote, "from": offset, "to": offset + len(quote), "parent_id": None,
                "start_line": line, "end_line": line, "start_col": col, "end_col": col + len(quote),
                "prefix": source[start-32:start], "suffix": source[end:end+32]}
    assert root["id"] and root["created_at"] and root["updated_at"]
    for name, value in expected.items():
        assert root[name] == value, f"{name}: expected {value!r}, found {root[name]!r}"


def thread(ed, source=SOURCE, status="open", reply=True, root_id=None, quote=QUOTE):
    path = ed.folder / FILE
    wanted = 2 if reply else 1
    before = source[:source.index(quote)]
    expected_start = len(before.encode("utf-16-le")) // 2
    def settled():
        if (ed.folder / "main.tex").read_bytes() != source.encode():
            return None
        data = json.loads(path.read_text(encoding="utf8"))
        items = data["comments"]
        if len(items) != wanted:
            return None
        root = next(c for c in items if not c.get("parent_id"))
        if root["status"] != status or root["start_line"] != before.count("\n") + 1:
            return None
        # The LaTeX file and its comment sidecar are two atomic replacements.
        # Wait for both, including when undo restores a same-line offset.
        if root["from"] != expected_start or root["quote"] != quote:
            return None
        return data, root
    data, root = until(settled)
    assert data["version"] == 1
    assert not root_id or root["id"] == root_id
    check_anchor(root, source, status, quote)
    if reply:
        child = next(c for c in data["comments"] if c.get("parent_id") == root["id"])
        assert child["id"] and child["id"] != root["id"]
        assert child["text"] == REPLY and child["user"] == "Alice", child
    return root["id"]


def select_quote(ed):
    ed.click_text("targetphrase")
    for _ in QUOTE:
        gui.key(ed.tid, 39, gui.SHIFT)


def replace_quote(ed, fixture):
    root_id = json.loads(fixture)["comments"][0]["id"]
    sidebar(ed, 1)
    thread(ed, root_id=root_id)
    select_quote(ed)
    # One printable keystroke must be one replacement, even though Scintilla
    # sends separate notifications for deletion and insertion.
    gui.type_text(ed.tid, "X")
    thread(ed, SOURCE.replace(QUOTE, "X"), root_id=root_id, quote="X")
    (gui.output / "replaced.json").write_bytes((ed.folder / FILE).read_bytes())
    grab(ed.frame, gui.output / "replaced.png")
    gui.key(ed.tid, ord("Z"), gui.CONTROL)
    thread(ed, root_id=root_id)
    (gui.output / "restored.json").write_bytes((ed.folder / FILE).read_bytes())
    grab(ed.frame, gui.output / "restored.png")
    return {"result": "PASS", "thread": root_id, "replacement": "X", "undo": QUOTE}


def create(ed, mode):
    if mode == "document":
        press(ed, "Document")
    select_quote(ed)
    if mode == "document":
        gui.key(ed.tid, ord("M"), gui.CONTROL | gui.ALT)
    else:
        # The page menu's Add comment, while comments are shown.
        glyphs = ed.glyphs()
        _, x, y = glyphs["".join(g[0] for g in glyphs).index("targetphrase") + 2]
        before = {h for h, cls, _ in windows(desk=gui.desktop) if cls == "#32768"}
        pos = y << 16 | x
        assert u.PostMessageW(ed.canvas, 0x204, 2, pos) and u.PostMessageW(ed.canvas, 0x205, 0, pos)
        menu = until(lambda: next((h for h, cls, _ in windows(desk=gui.desktop)
                                   if cls == "#32768" and u.IsWindowVisible(h) and h not in before), None))
        assert u.PostMessageW(menu, 0x102, ord("a"), 1)
    until(lambda: in_card(ed, "Cancel"))
    author, composer = card_edits(ed)
    assert gui.focus(ed.tid) == composer
    click(author)
    gui.key(ed.tid, 36)
    gui.key(ed.tid, 35, gui.SHIFT)
    gui.type_text(ed.tid, "Alice")
    click(composer)
    gui.type_text(ed.tid, NOTE)
    grab(ed.frame, gui.output / f"{gui.case}-composer.png")
    if mode == "document":
        gui.key(ed.tid, 13, gui.CONTROL)
    else:
        press_in_card(ed, "Comment")
    root_id = thread(ed, reply=False)
    sidebar(ed, 1)
    # Posted: folded to its marker.
    until(lambda: not card(ed))
    open_thread(ed)
    reply = card_edits(ed)[-1]
    click(reply)
    gui.type_text(ed.tid, REPLY)
    assert gui.caption(reply) == REPLY, gui.caption(reply)
    if mode == "document":
        gui.key(ed.tid, 13)
    else:
        press_in_card(ed, "Reply")
    thread(ed, root_id=root_id)
    until(lambda: in_card(ed, DELETE_REPLY))
    # A posted reply leaves the field empty for the next one.
    until(lambda: (edits := card_edits(ed)) and gui.caption(edits[-1]) == "")
    grab(ed.frame, gui.output / f"{gui.case}-thread.png")
    return root_id


def reanchor(ed, root_id):
    press(ed, "Document")
    ed.click_text("Introductory")
    gui.type_text(ed.tid, "New ")
    changed = SOURCE.replace("Introductory", "New Introductory")
    thread(ed, changed, root_id=root_id)
    gui.key(ed.tid, ord("Z"), gui.CONTROL)
    thread(ed, root_id=root_id)
    press(ed, "Split")
    source = until(lambda: button(ed, "stcwindow"))
    click(source, 70, 12)
    gui.key(ed.tid, 36, gui.CONTROL)
    for _ in range(3):
        gui.key(ed.tid, 40)
    gui.key(ed.tid, 36)
    for _ in range(3):
        gui.key(ed.tid, 13)
    changed = SOURCE.replace("Introductory", "\n\n\nIntroductory")
    thread(ed, changed, root_id=root_id)
    open_thread(ed)
    until(lambda: in_card(ed, "main.tex:L9"))
    grab(ed.frame, gui.output / f"{gui.case}-shifted.png")
    # Scintilla can group adjacent newline insertions as one undo action.
    for _ in range(3):
        gui.key(ed.tid, ord("Z"), gui.CONTROL)
        time.sleep(.25)
        if (ed.folder / "main.tex").read_bytes() == SOURCE.encode():
            break
    thread(ed, root_id=root_id)
    open_thread(ed)
    until(lambda: in_card(ed, "main.tex:L6"))


def snapshot(ed, action):
    w, h, pixel = canvas_pixels(ed, action)
    highlight = marker = 0
    for py in range(20, h - 10):
        for px in range(20, w - 10):
            r, g, b = pixel(px, py)
            if abs(r - 138) < 14 and abs(g - 92) < 14 and b < 20:
                marker += 1
            elif r > b + 20 and g > b + 10:
                highlight += 1
    return {"highlight": highlight, "marker": marker}


def hover(ed):
    """The mouse over the commented text: the card at once; it folds a moment after the mouse leaves."""
    glyphs = ed.glyphs()
    _, x, y = glyphs["".join(g[0] for g in glyphs).index("targetphrase") + 3]
    assert u.PostMessageW(ed.canvas, 0x200, 0, y << 16 | x)
    until(lambda: in_card(ed, "Reply"))
    grab(ed.frame, gui.output / f"{gui.case}-hover.png")
    # The pointer is not really there: Windows reports it left, and the card folds.
    until(lambda: not card(ed))


def resolve(ed, root_id):
    ed.click_text("Introductory")
    until(lambda: not card(ed))
    hover(ed)
    open_thread(ed)
    until(lambda: in_card(ed, "main.tex:L6"))
    highlighted = snapshot(ed, "open")
    pin = find_pin(ed)
    press_in_card(ed, "Resolve")
    thread(ed, status="resolved", root_id=root_id)
    sidebar(ed, 0)
    until(lambda: not card(ed))
    clear = snapshot(ed, "resolved")
    assert highlighted["highlight"] > clear["highlight"] + 10, f"Open {highlighted}, resolved {clear}"
    assert highlighted["marker"] > 20 and clear["marker"] < 5, f"Open {highlighted}, resolved {clear}"
    # The resolved thread keeps a faint marker in the same place: a click opens it, to reopen.
    click(ed.canvas, *pin)
    press_in_card(ed, "Reopen")
    thread(ed, root_id=root_id)
    sidebar(ed, 1)
    until(lambda: in_card(ed, "Resolve"))
    # The Comments button hides them all, and shows them again.
    press(ed, "Comments (1)")
    until(lambda: not card(ed))
    hidden = snapshot(ed, "hidden")
    assert hidden["marker"] < 5 and hidden["highlight"] + 10 < highlighted["highlight"], hidden
    press(ed, "Comments (1)")
    open_thread(ed)
    until(lambda: in_card(ed, "main.tex:L6"))
    return {"open_pixels": highlighted, "resolved_pixels": clear}


def check_jump(ed):
    # The card's location selects the commented text (in the source, in Split): a key replaces
    # exactly the quote, and undo brings it back.
    open_thread(ed)
    press_in_card(ed, "main.tex:L6")
    stc = until(lambda: button(ed, "stcwindow"))
    until(lambda: gui.focus(ed.tid) == stc)
    grab(ed.frame, gui.output / f"{gui.case}-jump.png")
    path = ed.folder / "main.tex"
    gui.type_text(ed.tid, "Q")
    until(lambda: path.read_bytes() == SOURCE.replace(QUOTE, "Q").encode())
    gui.key(ed.tid, ord("Z"), gui.CONTROL)
    until(lambda: path.read_bytes() == SOURCE.encode())


def restart(ed, root_id):
    # Restart the executable on the same temporary paper to rule out in-memory
    # state. The shared harness owns the old process and its temporary files.
    assert u.PostMessageW(ed.frame, 0x10, 0, 0)
    until(lambda: not u.IsWindowVisible(ed.frame))
    si, proc = Startup(), Process()
    si.cb = C.sizeof(si)
    si.desktop = gui.desktop_name
    cmd = C.create_unicode_buffer(subprocess.list2cmdline([str(gui.exe), str(ed.folder)]))
    assert k.CreateProcessW(str(gui.exe), cmd, None, None, False, 0, None, str(ed.folder),
                            C.byref(si), C.byref(proc))
    try:
        frame = until(lambda: next((h for h, _, t in windows(desk=gui.desktop) if t == "GOATeX - paper"
                                     and u.IsWindowVisible(h) and u.GetWindowThreadProcessId(h, None) == proc.tid), None))
        u.SetForegroundWindow(frame)
        u.SetWindowPos(frame, None, 8, 8, 1456, 940, 0)
        ed.frame, ed.tid = frame, proc.tid
        until(lambda: button(ed, "2 pages"))
        press(ed, "Split")
        time.sleep(.35)
        ed.canvas = gui.Editor(frame, proc.tid, ed.folder, ed.state).canvas
        sidebar(ed, 1)
        thread(ed, root_id=root_id)
        open_thread(ed)
        until(lambda: in_card(ed, DELETE_REPLY))
        check_jump(ed)
        grab(frame, gui.output / f"{gui.case}-reloaded.png")
    except Exception:
        if "frame" in locals() and u.IsWindowVisible(frame):
            grab(frame, gui.output / f"{gui.case}-reload-failed.png")
        raise
    finally:
        k.TerminateProcess(proc.process, 0)
        k.WaitForSingleObject(W.HANDLE(proc.process), 5000)
        k.CloseHandle(proc.thread)
        k.CloseHandle(proc.process)


def workflow(web, mode, fixture):
    files = {FILE: fixture} if mode in ("import", "replacement") else {}
    with patch.object(gui, "document", return_value=SOURCE), gui.opened(extra_files=files) as ed:
        try:
            if mode == "replacement":
                return replace_quote(ed, fixture)
            if mode == "import":
                sidebar(ed, 1)
                root_id = json.loads(fixture)["comments"][0]["id"]
                thread(ed, root_id=root_id)
                hover(ed)
                open_thread(ed)
                until(lambda: in_card(ed, DELETE_REPLY))
                check_jump(ed)
            else:
                root_id = create(ed, mode)
            reanchor(ed, root_id)
            colors = resolve(ed, root_id)
            raw = (ed.folder / FILE).read_text(encoding="utf8")
            (gui.output / f"{mode}-native.json").write_text(raw, encoding="utf8")
            assert json.loads(browser_fixture(web, raw))["comments"] == json.loads(raw)["comments"]
            restart(ed, root_id)
            return {"result": "PASS", "thread": root_id, **colors}
        except Exception:
            if u.IsWindowVisible(ed.frame):
                print([t for _, _, t in labels(ed) if t], flush=True)
                grab(ed.frame, gui.output / f"{mode}-failed.png")
            if (ed.folder / FILE).is_file():
                (gui.output / f"{mode}-failed.json").write_bytes((ed.folder / FILE).read_bytes())
            (gui.output / f"{mode}-failed.tex").write_bytes((ed.folder / "main.tex").read_bytes())
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    web_repo = next((root for root in Path(__file__).resolve().parents
                     if (root / "app/comments.js").is_file()), Path("C:/dev/goatex"))
    parser.add_argument("--web", type=Path, default=web_repo, help="Web repository containing revision d7eda60")
    parser.add_argument("--out", type=Path, default=Path("build/review/comments"))
    modes = ["import", "document", "split", "replacement"]
    parser.add_argument("--case", choices=modes, action="append")
    args = parser.parse_args()
    repo = args.web.resolve().as_posix()
    web = subprocess.check_output(["git", "-c", f"safe.directory={repo}", "-C", repo,
                                   "show", f"{REV}:app/comments.js"]).decode()
    fixture = browser_fixture(web)
    check_anchor(json.loads(fixture)["comments"][0], SOURCE)
    gui.initialize(args.bin, args.out)
    (gui.output / "web-comments.json").write_text(fixture, encoding="utf8")
    sha = hashlib.sha256(gui.exe.read_bytes()).hexdigest()
    results = {}
    for mode in args.case or modes:
        assert hashlib.sha256(gui.exe.read_bytes()).hexdigest() == sha
        gui.case = "comments-" + mode
        try:
            results[mode] = workflow(web, mode, fixture)
        except Exception as exc:
            traceback.print_exc()
            results[mode] = {"result": "FAIL", "reason": repr(exc)}
        print(mode, results[mode], flush=True)
        report = {"sha256": sha, "web_revision": REV, "scenarios": results}
        (gui.output / "results.json").write_text(json.dumps(report, indent=2))
    return int(any(r["result"] != "PASS" for r in results.values()))


if __name__ == "__main__":
    raise SystemExit(main())
