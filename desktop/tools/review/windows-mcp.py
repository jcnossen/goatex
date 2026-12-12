"""Drive the running desktop app through its local MCP server, over HTTP and through the stdio bridge.

Starts goatex-desktop on a private desktop with a disposable copy of the bundled example
paper (a Git repository with a local bare remote), then checks: reading the selection,
replacing it and seeing the page update, Ctrl+Z restoring it, a stale edit refused, the
other tools, refused requests (no token, a wrong token, a foreign Origin or Host), and the
stdio bridge, also with the app closed.

    python tools/review/windows-mcp.py dist/windows-x64 --out build/review/mcp
"""
import argparse
import hashlib
import http.client
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from windows_gui import C, W, Process, Startup, dimensions, grab, k, u, until, windows  # noqa: E402

# Reuse the private-desktop keyboard helpers of the editing review.
_spec = importlib.util.spec_from_file_location("windows_editing", HERE / "windows-editing.py")
keys = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(keys)
CTRL_Z = 0x5A


class Mcp:
    def __init__(self, port, token):
        self.port, self.token, self.next = port, token, 0

    def raw(self, body, headers=None, method="POST", token=True):
        h = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if token:
            h["Authorization"] = "Bearer " + (token if isinstance(token, str) else self.token)
        h.update(headers or {})
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=180)
        try:
            conn.request(method, "/mcp", body=body, headers=h)
            r = conn.getresponse()
            return r.status, r.read().decode("utf8")
        finally:
            conn.close()

    def rpc(self, method, params=None):
        self.next += 1
        status, body = self.raw(json.dumps({"jsonrpc": "2.0", "id": self.next, "method": method, "params": params or {}}))
        assert status == 200, (status, body)
        msg = json.loads(body)
        assert "error" not in msg, msg
        return msg["result"]

    def call(self, name, **args):
        return self.rpc("tools/call", {"name": name, "arguments": args})

    def ok(self, name, **args):
        r = self.call(name, **args)
        assert not r["isError"], (name, r["content"][0].get("text"))
        return r

    def data(self, name, **args):
        return self.ok(name, **args)["structuredContent"]

    def refused(self, name, needle, **args):
        r = self.call(name, **args)
        text = r["content"][0]["text"]
        assert r["isError"], (name, "was not refused", text)
        assert needle in text, (name, text)
        return text


def png_of(result):
    import base64
    image = next(c for c in result["content"] if c["type"] == "image")
    data = base64.b64decode(image["data"])
    assert data.startswith(b"\x89PNG"), "not a PNG"
    return data


def git(folder, *args):
    subprocess.run(["git", "-c", "user.name=Review", "-c", "user.email=review@example.invalid", "-C", str(folder), *args],
                   check=True, capture_output=True)


class Bridge:
    """goatex-desktop --mcp, as Claude desktop starts it."""
    def __init__(self, exe, env):
        self.p = subprocess.Popen([str(exe), "--mcp"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                  stderr=subprocess.PIPE, env=env)
        self.next = 0

    def ask(self, method, params=None, timeout=60):
        self.next += 1
        self.p.stdin.write((json.dumps({"jsonrpc": "2.0", "id": self.next, "method": method, "params": params or {}}) + "\n").encode())
        self.p.stdin.flush()
        line = [None]
        t = threading.Thread(target=lambda: line.__setitem__(0, self.p.stdout.readline()), daemon=True)
        t.start()
        t.join(timeout)
        assert line[0], "the bridge did not answer"
        msg = json.loads(line[0])
        assert msg["id"] == self.next, msg
        return msg

    def notify(self, method):
        self.p.stdin.write((json.dumps({"jsonrpc": "2.0", "method": method}) + "\n").encode())
        self.p.stdin.flush()

    def close(self):
        self.p.stdin.close()
        try:
            self.p.wait(10)
        except subprocess.TimeoutExpired:
            self.p.kill()
        err = self.p.stderr.read().decode(errors="replace")
        return self.p.returncode, err


def run(exe, out):
    results = []

    def check(name, f):
        try:
            f()
            results.append((name, None))
            print("PASS", name, flush=True)
        except Exception as e:  # noqa: BLE001
            results.append((name, e))
            print("FAIL", name, repr(e), flush=True)

    work = Path(tempfile.mkdtemp(prefix="goatex-mcp-"))
    folder = work / "paper"
    shutil.copytree(exe.parent / "examples" / "paper" if (exe.parent / "examples" / "paper").exists()
                    else HERE.parent.parent / "examples" / "paper", folder)
    remote = work / "remote.git"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(remote)], check=True, capture_output=True)
    for args in (["init", "-q", "-b", "main"], ["config", "core.autocrlf", "false"], ["config", "user.name", "Review"],
                 ["config", "user.email", "review@example.invalid"], ["add", "."], ["commit", "-qm", "Start"],
                 ["remote", "add", "origin", str(remote)], ["push", "-q", "-u", "origin", "main"]):
        git(folder, *args)
    config = work / "mcp.json"
    env = dict(os.environ, TEMP=str(work), TMP=str(work), GOATEX_REVIEW="1", GOATEX_MCP_CONFIG=str(config))

    desktop_name = "GoatexMcp" + str(os.getpid())
    desktop = u.CreateDesktopW(desktop_name, None, None, 0, 0x1FF, None)
    assert desktop and u.SetThreadDesktop(desktop)
    keys.desktop = desktop
    si = Startup()
    si.cb = C.sizeof(si)
    si.desktop = desktop_name
    proc = Process()
    command = C.create_unicode_buffer(subprocess.list2cmdline([str(exe), str(folder)]))
    saved = dict(os.environ)
    os.environ.update(env)   # (inherited by the app)
    try:
        assert k.CreateProcessW(str(exe), command, None, None, False, 0, None, None, C.byref(si), C.byref(proc))
    finally:
        os.environ.clear()
        os.environ.update(saved)
    frame = None
    try:
        frame = until(lambda: next((h for h, _, t in windows(desk=desktop) if "GOATeX" in t and u.IsWindowVisible(h)
                                    and dimensions(h)[2] >= 600), None))
        u.SetForegroundWindow(frame)
        settings = until(lambda: (lambda s: s if s.get("enabled") and s.get("port") else None)(
            json.loads(config.read_text()) if config.exists() else {}))
        assert len(settings["token"]) == 64
        m = Mcp(settings["port"], settings["token"])
        keys.queue_markers[proc.tid] = next(h for h, cls, _ in windows(parent=frame) if cls.lower() == "edit")

        def initialize():
            r = m.rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "review", "version": "1"}})
            assert r["protocolVersion"] == "2025-06-18" and r["serverInfo"]["name"] == "goatex-desktop"
            status, _ = m.raw(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized"}))
            assert status == 202
            names = {t["name"] for t in m.rpc("tools/list")["tools"]}
            want = {"get_selection", "replace_selection", "insert_at_caret", "select", "build_status", "list_files", "read_file",
                    "edit_file", "write_file", "search", "page_image", "list_comments", "add_comment", "resolve_comment",
                    "git_status", "commit", "push", "pull"}
            assert want <= names, want - names
            # The server is up before the window opens its project.
            until(lambda: not m.call("list_files")["isError"])
            st = m.data("build_status", wait=True)
            assert st["state"] == "up to date" and st["pages"] == 2, st
        check("initialize, tools/list and the first typeset", initialize)

        original = (folder / "main.tex").read_text()
        state = {}

        def read_selection():
            shown = m.data("select", path="main.tex", text="edit its source")
            assert shown["page"] == 1 and shown["selected"] == "edit its source", shown
            sel = m.data("get_selection")
            assert sel["file"] == "main.tex" and sel["view"] == "Document" and sel["made_on"] == "page", sel
            assert sel["selection"]["text"] == "edit its source" and not sel["selection"]["empty"], sel
            column = original.splitlines()[3].index("edit its source")
            assert sel["selection"]["start"] == {"line": 4, "column": column}, sel["selection"]
            assert sel["caret"] == {"line": 4, "column": column + 15}, sel["caret"]
            assert sel["paragraph"]["text"] == "Click a word on this page to edit its source.", sel["paragraph"]
            assert sel["version"] == hashlib.sha1(original.encode()).hexdigest()
            assert sel["page"] == 1
            state["version"] = sel["version"]
        check("read the selection made by select", read_selection)

        def replace_and_undo():
            before = png_of(m.ok("page_image", page=1, wait=True))
            (out / "page-before.png").write_bytes(before)
            r = m.data("replace_selection", text="change its \\LaTeX{} source", selected_text="edit its source",
                       base_version=state["version"])
            sel = m.data("get_selection")
            assert sel["selection"]["text"] == "change its \\LaTeX{} source", sel
            assert r["version"] == sel["version"]
            assert "change its \\LaTeX{} source" in m.ok("read_file", path="main.tex")["content"][1]["text"]
            assert m.data("build_status", wait=True)["state"] == "up to date"
            after = png_of(m.ok("page_image", page=1))
            (out / "page-after.png").write_bytes(after)
            assert after != before, "the page did not change"
            until(lambda: "change its \\LaTeX{} source" in (folder / "main.tex").read_text())
            keys.key(proc.tid, CTRL_Z, keys.CONTROL)
            text = until(lambda: (lambda t: t if "edit its source" in t else None)(m.ok("read_file", path="main.tex")["content"][1]["text"]))
            assert text == original, "one Ctrl+Z did not restore the text"
            assert m.data("build_status", wait=True)["state"] == "up to date"
            undone = png_of(m.ok("page_image", page=1))
            (out / "page-undone.png").write_bytes(undone)
            assert undone != after, "the page did not change back"
            until(lambda: (folder / "main.tex").read_text() == original)
        check("replace the selection, the page updates, Ctrl+Z undoes it", replace_and_undo)

        def stale_edit():
            m.ok("select", path="main.tex", text="Click a word")
            v = m.data("get_selection")["version"]
            keys.type_text(proc.tid, "Tap")   # (the user types over the selection meanwhile)
            until(lambda: "Tap on this page" in m.ok("read_file", path="main.tex")["content"][1]["text"])
            m.refused("edit_file", "changed meanwhile", path="main.tex", old_text="second page", new_text="last page", base_version=v)
            m.refused("write_file", "changed meanwhile", path="main.tex", content="x", base_version=v)
            m.refused("replace_selection", "changed meanwhile", text="y", base_version=v)
            m.refused("insert_at_caret", "changed meanwhile", text="y", base_version=v)
            m.ok("select", text="Tap")
            m.refused("replace_selection", "selection changed", text="y", selected_text="Click a word")
            assert "Tap on this page" in m.ok("read_file", path="main.tex")["content"][1]["text"]
            for _ in range(4):   # (the typing may have been grouped in more than one undo step)
                keys.key(proc.tid, CTRL_Z, keys.CONTROL)
                time.sleep(.3)
                if m.ok("read_file", path="main.tex")["content"][1]["text"] == original:
                    break
            assert m.ok("read_file", path="main.tex")["content"][1]["text"] == original
        check("a stale edit is refused", stale_edit)

        def other_tools():
            files = m.data("list_files")
            assert set(files["files"]) >= {"main.tex", "notes.tex"} and files["mains"] == ["main.tex"], files
            assert "notes.tex:1: The quick brown fox" in m.ok("search", pattern="qu[a-z]ck")["content"][0]["text"]
            text = m.ok("edit_file", path="notes.tex", old_text="brown fox", new_text="red fox")["content"][0]["text"]
            assert "replaced 1" in text, text
            assert m.data("get_selection")["file"] == "notes.tex"
            st = m.data("build_status", wait=True)
            assert st["state"] == "up to date" and st["error_count"] == 0, st
            m.refused("edit_file", "does not occur", path="notes.tex", old_text="brown fox", new_text="x")
            m.refused("read_file", "outside the project", path="../mcp.json")
            m.ok("select", path="main.tex", line=8)
            m.data("insert_at_caret", text="Inserted here. ")
            assert "Inserted here. The second page" in m.ok("read_file", path="main.tex")["content"][1]["text"]
            m.ok("write_file", path="extra.tex", content="% a new file\n")
            assert (folder / "extra.tex").read_text() == "% a new file\n"
            # An error the agent can read and fix.
            m.ok("edit_file", path="main.tex", old_text="Inserted here.", new_text="\\undefinedmacro")
            st = m.data("build_status", wait=True)
            assert st["state"] == "failed" and st["errors"][0]["message"] == "Undefined control sequence." and st["errors"][0]["line"] == 8, st
            m.ok("edit_file", path="main.tex", old_text="\\undefinedmacro ", new_text="")
            assert m.data("build_status", wait=True)["state"] == "up to date"
            m.ok("select", text="second page")
            c = m.data("add_comment", text="Is this the right word?")
            listed = m.data("list_comments")["comments"]
            assert any(t["id"] == c["id"] and t["quote"] == "second page" and t["start_line"] == 8 for t in listed), listed
            m.data("resolve_comment", comment_id=c["id"])
            assert not any(t["id"] == c["id"] for t in m.data("list_comments")["comments"])
            g = m.data("git_status")
            assert g["branch"] == "main" and any(x["path"] == "notes.tex" for x in g["changes"]), g
            m.data("commit", message="Edits by an agent")
            m.data("push")
            log = subprocess.run(["git", "-C", str(remote), "log", "-1", "--format=%s"], capture_output=True, text=True).stdout.strip()
            assert log == "Edits by an agent", log
        check("files, search, edits elsewhere, errors, comments, commit and push", other_tools)

        def refused_requests():
            body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
            assert m.raw(body, token=False)[0] == 401
            assert m.raw(body, token="0" * 64)[0] == 401
            assert m.raw(body, headers={"Origin": "https://example.com"})[0] == 403
            assert m.raw(body, headers={"Origin": "null"})[0] == 403
            assert m.raw(body, headers={"Host": "attacker.example:%d" % m.port})[0] == 421
            assert m.raw(body, headers={"Origin": "http://localhost:6274"})[0] == 200
            assert m.raw(None, method="GET")[0] == 405
            # Only the loopback interface listens.
            import socket
            others = {a[4][0] for a in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)
                      if not a[4][0].startswith("127.")}
            for a in others:
                s = socket.socket()
                s.settimeout(1)
                assert s.connect_ex((a, m.port)) != 0, a
                s.close()
        check("requests without the token, or from a foreign Origin or Host, are refused", refused_requests)

        def bridge():
            b = Bridge(exe, env)
            try:
                r = b.ask("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "bridge", "version": "1"}})
                assert r["result"]["serverInfo"]["name"] == "goatex-desktop", r
                b.notify("notifications/initialized")
                m.ok("select", path="main.tex", text="second page")
                sel = b.ask("tools/call", {"name": "get_selection", "arguments": {}})["result"]["structuredContent"]
                assert sel["selection"]["text"] == "second page", sel
                r = b.ask("tools/call", {"name": "replace_selection", "arguments": {"text": "final page", "selected_text": "second page"}})
                assert not r["result"]["isError"], r
                assert "final page" in m.ok("read_file", path="main.tex")["content"][1]["text"]
                img = b.ask("tools/call", {"name": "page_image", "arguments": {"page": 2, "wait": True}})["result"]
                assert png_of(img)
            finally:
                code, err = b.close()
            assert code == 0, (code, err)
        check("the stdio bridge", bridge)
        grab(frame, out / "app.png")
    finally:
        if proc.process:
            k.TerminateProcess(proc.process, 0)
            k.WaitForSingleObject(W.HANDLE(proc.process), 5000)
            k.CloseHandle(proc.thread)
            k.CloseHandle(proc.process)

    def bridge_without_app():
        b = Bridge(exe, env)
        try:
            r = b.ask("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}})
            assert "not running" in r["error"]["message"], r
        finally:
            code, err = b.close()
        assert code == 0 and "not running" in err, (code, err)
    check("the bridge explains that the app is not running", bridge_without_app)

    shutil.rmtree(work, ignore_errors=True)
    failed = [n for n, e in results if e]
    print(f"{len(results) - len(failed)}/{len(results)} checks passed", flush=True)
    return int(bool(failed))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("bin", type=Path)
    parser.add_argument("--out", type=Path, default=Path("build/review/mcp"))
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    return run((args.bin / "goatex-desktop.exe").resolve(), args.out.resolve())


if __name__ == "__main__":
    raise SystemExit(main())
