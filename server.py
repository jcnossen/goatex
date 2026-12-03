#!/usr/bin/env python3
"""GOATeX on your own computer: the editor, with your projects kept in your browser.

    python3 server.py [--port 8080] [--tex https://goatex.app] [--open]

Then open http://localhost:8080. Needs only Python 3.8+ (no packages).

TeX runs in your browser (pdfTeX compiled to WebAssembly). Your projects stay in the browser
(IndexedDB) and are never sent anywhere; download them as .zip or PDF from the editor.

What the browser's TeX needs besides your files is TeX Live itself: the engine, the TeX tree's
files (packages, fonts, the format), font outlines and metrics, hyphenation patterns. This server
gets those from a GOATeX server (--tex, by default https://goatex.app, which serves them without
an account) and passes them on; the browser keeps them, so after a first visit it also works
offline. Nothing of your projects goes to that server: only the names of the TeX files and fonts
your documents ask for, and their packages' options.
"""
import argparse
import http.server
import json
import mimetypes
import os
import socketserver
import sys
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

# (the platform's table may lack these or have them wrong: module workers need a JavaScript type)
for _t, _e in (('text/javascript', '.js'), ('text/javascript', '.mjs'), ('application/wasm', '.wasm'),
               ('image/svg+xml', '.svg'), ('application/manifest+json', '.webmanifest'), ('text/css', '.css')):
    mimetypes.add_type(_t, _e)

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.join(HERE, 'app')          # the editor (index.html, scripts, icons)

# What is passed on to the TeX server: TeX Live's files and the engine, nothing of a project's.
PROXY = {
    '/api/tex/manifest': {'local': '1'},  # (with local=1: the TeX tree, no document)
    '/api/tex/pack': {'local': '1'},
    '/api/tex/find': {'local': '1'},
    '/api/tex/deps': {'local': '1'},  # (a preamble's class and packages: their names and options)
    '/api/tex/file': None,
    '/api/doc/font': None,
    '/api/doc/tfm': None,
    '/api/doc/vf': None,
    '/api/doc/hyph': None,
}
PASS_HEADERS = ('Content-Type', 'Content-Encoding', 'Cache-Control', 'Vary', 'ETag', 'Last-Modified')

PRIVACY = """<!doctype html><meta charset="utf-8"><title>Privacy · GOATeX</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<body style="font:15px/1.6 system-ui,sans-serif;max-width:680px;margin:40px auto;padding:0 20px">
<h1>Privacy</h1>
<p>This is GOATeX running on your own computer. Your projects are kept in your browser only and are
never sent to any server. Remove them from the start page, or by clearing this site's data.</p>
<p>The TeX files and fonts your documents use are fetched from <a href="{tex}">{tex}</a> (only
their names, and the packages' options, are sent) and kept by your browser. No accounts, cookies or tracking.</p>
<p><a href="/">Back</a></p></body>"""


class Handler(http.server.BaseHTTPRequestHandler):
    server_version = 'GOATeX'
    tex = 'https://goatex.app'

    def log_message(self, fmt, *args):   # (quiet: errors only)
        pass

    def send(self, code, body, ctype='text/plain; charset=utf-8', headers=None):
        if isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        u = urllib.parse.urlsplit(self.path)
        path = u.path
        try:
            if path in ('/', '/index.html'):
                return self.file(os.path.join(APP, 'index.html'), 'no-cache')
            if path == '/sw.js':
                return self.file(os.path.join(APP, 'sw.js'), 'no-cache')
            if path.startswith('/static/'):
                rel = os.path.normpath(urllib.parse.unquote(path[len('/static/'):]))
                if rel.startswith(('..', os.sep, '/')) or os.path.isabs(rel):
                    return self.send(404, 'not found')
                return self.file(os.path.join(APP, rel), 'no-cache')
            if path == '/privacy':
                return self.send(200, PRIVACY.replace('{tex}', self.tex), 'text/html; charset=utf-8')
            if path == '/api/me':   # (no accounts here: projects are kept in the browser)
                return self.send(200, json.dumps({'logged_in': False, 'oauth_configured': False,
                                                  'tex_local': True, 'standalone': True}),
                                 'application/json', {'Cache-Control': 'no-cache'})
            if path.startswith('/wasm/') or path in PROXY:
                return self.proxy(path, u.query)
            if path.startswith('/api/'):
                return self.send(401, json.dumps({'error': 'not available here: projects are kept in the browser'}),
                                 'application/json')
            return self.send(404, 'not found')
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_POST(self):
        n = int(self.headers.get('Content-Length') or 0)
        if n:
            self.rfile.read(n)
        self.send(401, json.dumps({'error': 'not available here: projects are kept in the browser'}),
                  'application/json')

    def file(self, p, cache):
        if not os.path.isfile(p):
            return self.send(404, 'not found')
        ctype = mimetypes.guess_type(p)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype in ('application/javascript', 'application/json'):
            ctype += '; charset=utf-8'
        with open(p, 'rb') as f:
            self.send(200, f.read(), ctype, {'Cache-Control': cache})

    def proxy(self, path, query):
        q = urllib.parse.parse_qsl(query, keep_blank_values=True)
        must = PROXY.get(path)
        if must and any(dict(q).get(k) != v for k, v in must.items()):
            return self.send(404, 'only TeX Live files are fetched here')
        url = self.tex + urllib.parse.quote(path) + ('?' + urllib.parse.urlencode(q) if q else '')
        req = urllib.request.Request(url, headers={
            'Accept-Encoding': 'gzip' if 'gzip' in (self.headers.get('Accept-Encoding') or '') else 'identity',
            'User-Agent': 'GOATeX-standalone'})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                body, code, h = r.read(), r.status, r.headers
        except urllib.error.HTTPError as e:
            body, code, h = e.read(), e.code, e.headers
        except (urllib.error.URLError, OSError) as e:
            return self.send(502, f'TeX server {self.tex} not reachable: {e}')
        self.send_response(code)
        for k in PASS_HEADERS:
            if h.get(k):
                self.send_header(k, h[k])
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    ap = argparse.ArgumentParser(description='GOATeX, the LaTeX editor, on your own computer.')
    ap.add_argument('--port', type=int, default=8080)
    ap.add_argument('--host', default='127.0.0.1', help='address to listen on (default: this computer only)')
    ap.add_argument('--tex', default='https://goatex.app', help='GOATeX server to fetch TeX Live from')
    ap.add_argument('--open', action='store_true', help='open the editor in your browser')
    a = ap.parse_args()
    Handler.tex = a.tex.rstrip('/')
    if not os.path.isfile(os.path.join(APP, 'index.html')):
        sys.exit(f'no editor in {APP}')
    srv = Server((a.host, a.port), Handler)
    url = f'http://{"localhost" if a.host in ("127.0.0.1", "0.0.0.0") else a.host}:{a.port}/'
    print(f'GOATeX: {url}  (TeX Live from {Handler.tex}; Ctrl+C to stop)', flush=True)
    if a.open:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
