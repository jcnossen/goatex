"""Exercise Open repository, edits, commit and sync on a private Windows desktop.

All clients inherit a file-only Git transport policy, disposable config and
identity. The only remotes are bare repositories in the test's own directory.
"""
import argparse
from contextlib import contextmanager
import hashlib
import importlib
import json
import os
from pathlib import Path
import subprocess
import traceback
from unittest.mock import patch

from windows_gui import C, W, click, dimensions, grab, u, until, windows

gui = importlib.import_module("windows-editing")
u.IsWindowEnabled.argtypes = [W.HWND]
u.IsWindowEnabled.restype = W.BOOL
BRANCH = "review"
LATEST = gui.document("A quiet river.")


def git(folder, *args):
    command = ["git", "-C", str(folder), *args]
    proc = subprocess.run(command, capture_output=True, timeout=30)
    if proc.returncode:
        raise AssertionError(f"Git {args[0]} failed: {proc.stderr.decode(errors='replace')}")
    return proc.stdout.decode().strip()


def write_commit(folder, contents, subject):
    (folder / "main.tex").write_bytes(contents.encode())
    git(folder, "add", "main.tex")
    git(folder, "commit", "-qm", subject)
    return git(folder, "rev-parse", "HEAD")


@contextmanager
def isolated_git():
    with gui.temporary_folder() as path:
        root = Path(path).resolve()
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        env.update(GIT_CONFIG_GLOBAL=str(root / "empty.gitconfig"), GIT_CONFIG_NOSYSTEM="1",
                   GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="file",
                   GIT_AUTHOR_NAME="Paper reviewer", GIT_COMMITTER_NAME="Paper reviewer",
                   GIT_AUTHOR_EMAIL="tester@example.invalid", GIT_COMMITTER_EMAIL="tester@example.invalid")
        with patch.dict(os.environ, env, clear=True):
            remote, peer, parent = root / "Local origin" / "paper.git", root / "peer", root / "My papers"
            remote.mkdir(parents=True)
            peer.mkdir()
            parent.mkdir()
            git(remote, "init", "-q", "--bare", "-b", BRANCH)
            git(peer, "init", "-q", "-b", BRANCH)
            git(peer, "remote", "add", "origin", remote.as_uri())
            write_commit(peer, gui.document("First draft."), "First draft")
            write_commit(peer, LATEST, "New field observations")
            git(peer, "push", "-qu", "origin", BRANCH)
            yield remote, peer, parent


def visible(parent):
    return [(h, cls.lower(), text.replace("&", "")) for h, cls, text in windows(parent=parent)
            if u.IsWindowVisible(h)]


def control(parent, label):
    return next((h for h, _, title in visible(parent) if title == label), None)


def press(parent, title):
    # Post both mouse events. A synchronous click can block at ShowModal().
    h = until(lambda: control(parent, title))
    until(lambda: u.IsWindowEnabled(h))
    for msg, state in [(0x201, 1), (0x202, 0)]:
        assert u.PostMessageW(h, msg, state, 5 << 16 | 5)


def replace(ed, field, value):
    click(field)
    assert gui.focus(ed.tid) == field
    gui.key(ed.tid, 36)
    gui.key(ed.tid, 35, gui.SHIFT)
    gui.type_text(ed.tid, value)
    assert gui.caption(field) == value, gui.caption(field)


def open_dialog(ed, parent, url):
    press(ed.frame, "Open repository")
    dialog = until(lambda: next((h for h, _, t in windows(desk=gui.desktop)
                                 if t == "Open repository" and u.IsWindowVisible(h)), None))
    fields = sorted((h for h, cls, _ in visible(dialog) if cls == "edit"), key=lambda h: dimensions(h)[1])
    assert len(fields) == 3, visible(dialog)
    assert any(t in ("Browse...", "Browse…") for _, _, t in visible(dialog)), "Malformed Browse label"
    address, location, name = fields
    replace(ed, address, url)
    # The native folder picker would supply this same absolute path, which
    # may contain characters not representable on the installed keyboard.
    buf = C.create_unicode_buffer(str(parent))
    assert u.SendMessageW(location, 0x000C, 0, C.addressof(buf))
    assert Path(gui.caption(location)) == parent
    return dialog, address, name


def check_error(dialog, name, keywords):
    def message():
        assert u.IsWindowVisible(dialog), f"{name} unexpectedly dismissed the dialog"
        return next((s for _, cls, s in visible(dialog) if cls == "static"
                     and any(k in s.lower() for k in keywords)), None)
    text = until(message)
    grab(dialog, gui.output / f"{name}.png")
    return text


def validation(ed, remote, peer, parent):
    original = (ed.folder / "main.tex").read_bytes()
    dialog, address, name = open_dialog(ed, parent, "invalid URL")
    replace(ed, name, "invalid")
    press(dialog, "Clone and open")
    invalid = check_error(dialog, "invalid-address", ["use an https", "invalid url"])
    assert not list(parent.iterdir())
    replace(ed, address, remote.as_uri())
    existing = parent / "existing"
    existing.mkdir()
    keep = existing / "work.tex"
    keep.write_bytes(b"Uncommitted local work.\n")
    for folder in [existing, parent / "empty"]:
        folder.mkdir(exist_ok=True)
        if folder != existing:
            replace(ed, name, "../outside")
            press(dialog, "Clone and open")
            check_error(dialog, "invalid-folder", ["single new folder", "without a path"])
            assert not (parent.parent / "outside").exists()
        replace(ed, name, folder.name)
        press(dialog, "Clone and open")
        check_error(dialog, "protected-" + folder.name, ["already exists", "already used"])
        assert not (folder / ".git").exists()
        assert keep.read_bytes() == b"Uncommitted local work.\n"
    assert not list((parent / "empty").iterdir())
    assert list(existing.iterdir()) == [keep]
    press(dialog, "Cancel")
    until(lambda: not u.IsWindowVisible(dialog))
    assert (ed.folder / "main.tex").read_bytes() == original
    return {"rejected": invalid, "preserved": ["occupied folder", "empty folder", "original project"]}


def missing(ed, remote, peer, parent):
    original = (ed.folder / "main.tex").read_bytes()
    dialog, _, name = open_dialog(ed, parent, remote.with_name("absent.git").as_uri())
    assert gui.caption(name) == "absent"
    press(dialog, "Clone and open")
    error = check_error(dialog, "missing-remote", ["unavailable", "not found", "failed", "could not", "cannot"])
    assert not list(parent.iterdir()), "Failed clone left files in the destination"
    press(dialog, "Cancel")
    until(lambda: not u.IsWindowVisible(dialog))
    assert (ed.folder / "main.tex").read_bytes() == original
    return {"rejected": error}


def installed(ed, folder, ink):
    # Opening or pulling creates a new engine mirror. A stale manifest alone
    # cannot prove the new project was installed and rendered in the window.
    old = ed.state
    until(lambda: gui.caption(ed.frame).endswith(" - " + folder.name))
    def manifest():
        if not control(ed.frame, "2 pages") or not control(ed.frame, "COMMITS"):
            return None
        return next((p for p in old.parents[2].glob("goatex-*/state/pages") if p != old
                     and len(p.read_text().splitlines()) == 2), None)
    state = until(manifest)
    result = gui.Editor(ed.frame, ed.tid, folder, state)
    until(lambda: ink in "".join(g[0] for g in result.glyphs()))
    until(lambda: any(t.startswith(BRANCH + " ") for _, _, t in visible(ed.frame)))
    for label in ("Push", "Pull"):
        assert u.IsWindowEnabled(control(ed.frame, label)), f"{label} unavailable"
    return result


def clone(ed, remote, parent):
    dialog, _, name = open_dialog(ed, parent, remote.as_uri())
    assert gui.caption(name) == "paper", f"Unexpected suggested name {gui.caption(name)!r}"
    replace(ed, name, "Project copy")
    grab(dialog, gui.output / "open-repository.png")
    destination = parent / "Project copy"
    press(dialog, "Clone and open")
    until(lambda: not u.IsWindowVisible(dialog))
    opened = installed(ed, destination, "Aquietriver.")
    assert git(destination, "rev-parse", "HEAD") == git(remote, "rev-parse", "HEAD")
    assert git(destination, "rev-list", "--count", "HEAD") == "2"
    assert git(destination, "rev-parse", "--abbrev-ref", "@{upstream}") == "origin/" + BRANCH
    assert git(destination, "remote", "get-url", "origin") == remote.as_uri()
    assert (destination / "main.tex").read_bytes() == LATEST.encode()
    assert not git(destination, "status", "--porcelain")
    grab(ed.frame, gui.output / "cloned.png")
    return opened


def edit_page(ed):
    before = ed.pages()
    ed.click_text("quiet", 2, twice=True)
    gui.type_text(ed.tid, "calm")
    changed = LATEST.replace("quiet", "calm")
    ed.saved(ed.folder / "main.tex", changed, before, "Acalmriver.")
    return changed


def commit(ed):
    initial = git(ed.folder, "rev-parse", "HEAD")
    changed = edit_page(ed)
    x, _, width, _ = dimensions(ed.frame)
    field = next(h for h, cls, _ in visible(ed.frame) if cls == "edit"
                 and dimensions(h)[0] > x + width * .75 and dimensions(h)[2] > 90)
    click(field)
    assert gui.focus(ed.tid) == field
    subject = "Record calm water"
    gui.type_text(ed.tid, subject)
    assert gui.caption(field) == subject
    press(ed.frame, "Commit")
    until(lambda: control(ed.frame, "Committed locally. Push to publish."))
    assert git(ed.folder, "log", "-1", "--format=%s") == subject
    assert git(ed.folder, "rev-parse", "HEAD^") == initial
    assert git(ed.folder, "show", "HEAD:main.tex") == changed.strip()
    assert not git(ed.folder, "status", "--porcelain")
    return git(ed.folder, "rev-parse", "HEAD"), changed


def round_trip(ed, remote, peer, parent):
    current = clone(ed, remote, parent)
    initial = git(remote, "rev-parse", "HEAD")
    pushed, text = commit(current)
    assert git(remote, "rev-parse", "HEAD") == initial, "Commit silently pushed the change"
    press(ed.frame, "Push")
    until(lambda: control(ed.frame, "Pushed."))
    assert git(remote, "rev-parse", "HEAD") == pushed
    assert git(remote, "show", "HEAD:main.tex") == text.strip()
    grab(ed.frame, gui.output / "pushed.png")
    git(peer, "pull", "-q", "--ff-only")
    upstream = text.replace("calm", "silver")
    pulled = write_commit(peer, upstream, "Report silver water")
    git(peer, "push", "-q")
    press(ed.frame, "Pull")
    installed(current, current.folder, "Asilverriver.")
    assert git(current.folder, "rev-parse", "HEAD") == pulled == git(remote, "rev-parse", "HEAD")
    assert (current.folder / "main.tex").read_bytes() == upstream.encode()
    assert not git(current.folder, "status", "--porcelain")
    grab(ed.frame, gui.output / "pulled.png")
    return {"cloned": initial, "pushed": pushed, "pulled": pulled}


def denied(ed, remote, peer, parent):
    current = clone(ed, remote, parent)
    local, text = commit(current)
    upstream = write_commit(peer, LATEST.replace("quiet", "deep"), "Competing observation")
    git(peer, "push", "-q")
    messages = {}
    for action in ["Push", "Pull"]:
        previous = {h: t for h, _, t in visible(ed.frame)}
        press(ed.frame, action)
        def refused():
            return next((t for h, _, t in visible(ed.frame) if previous.get(h) != t and
                         any(s in t.lower() for s in ("rejected", "failed", "fast-forward", "diverg",
                                                      "cannot", "could not", "fatal", "denied"))), None)
        messages[action] = until(refused)
        assert git(current.folder, "rev-parse", "HEAD") == local
        assert git(remote, "rev-parse", "HEAD") == upstream != local
        assert (current.folder / "main.tex").read_bytes() == text.encode()
        assert not git(current.folder, "status", "--porcelain")
        assert "Acalmriver." in "".join(g[0] for g in current.glyphs())
        grab(ed.frame, gui.output / f"refused-{action.lower()}.png")
    return {"local": local, "upstream": upstream, "errors": messages}


def dirty_pull(ed, remote, peer, parent):
    current = clone(ed, remote, parent)
    initial = git(current.folder, "rev-parse", "HEAD")
    text = edit_page(current)
    upstream = write_commit(peer, LATEST.replace("quiet", "deep"), "Incoming changes")
    git(peer, "push", "-q")
    press(ed.frame, "Pull")
    refusal = until(lambda: next((t for _, _, t in visible(ed.frame)
                                  if "local changes" in t.replace("\n", " ").lower()), None))
    assert git(current.folder, "rev-parse", "HEAD") == initial
    assert git(remote, "rev-parse", "HEAD") == upstream
    assert git(current.folder, "status", "--porcelain") == "M main.tex"
    assert not git(current.folder, "stash", "list")
    assert (current.folder / "main.tex").read_bytes() == text.encode()
    assert "Acalmriver." in "".join(g[0] for g in current.glyphs())
    grab(ed.frame, gui.output / "dirty-pull.png")
    return {"local": initial, "upstream": upstream, "error": refusal}


def main():
    cases = {test.__name__: test for test in [validation, missing, round_trip, denied, dirty_pull]}
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/remote"))
    parser.add_argument("--case", choices=cases, action="append")
    args = parser.parse_args()
    gui.initialize(args.bin, args.out)
    binary = hashlib.sha256(gui.exe.read_bytes()).hexdigest()
    results = {}
    for case in args.case or cases:
        gui.case = case
        assert hashlib.sha256(gui.exe.read_bytes()).hexdigest() == binary, "Executable changed during review"
        try:
            with isolated_git() as fixture, gui.opened("Original project.") as ed:
                try:
                    details = cases[case](ed, *fixture)
                except Exception:
                    for h, _, title in windows(desk=gui.desktop):
                        if u.IsWindowVisible(h) and (h == ed.frame or "repository" in title.lower()):
                            print(title, [t for _, _, t in visible(h) if t], flush=True)
                            if h != ed.frame:
                                grab(h, gui.output / f"{case}-dialog-failed.png")
                    raise
            results[case] = {"result": "PASS", **details}
        except Exception as exc:
            traceback.print_exc()
            results[case] = {"result": "FAIL", "reason": repr(exc)}
        print(case, results[case], flush=True)
        (gui.output / "results.json").write_text(json.dumps({"sha256": binary, "cases": results}, indent=2))
    return int(any(r["result"] != "PASS" for r in results.values()))


if __name__ == "__main__":
    raise SystemExit(main())
