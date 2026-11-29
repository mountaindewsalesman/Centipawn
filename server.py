#!/usr/bin/env python3
"""Tiny local web server for Chess Analyzer. Serves this folder on http://localhost:8765 and opens the browser.
No dependencies beyond Python 3. Everything (including Stockfish) runs locally in your browser.

It also:
  * keeps a copy of your library on disk in ~/.chess-analyzer (so it survives browser data clearing, switching
    browsers, or replacing this folder),
  * makes sure only one copy runs: starting it again replaces the old one instead of moving to another port
    (browsers keep a separate library per port),
  * briefly re-opens ports used by older copies (8766+) so the app can recover libraries stranded there.
"""
import http.server
import json
import os
import re
import shutil
import signal
import socket
import socketserver
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
import functools
print = functools.partial(print, flush=True)  # noqa: A001 — show messages immediately in the launcher window

ROOT = os.path.dirname(os.path.abspath(__file__))
PORT = int(os.environ.get("PORT", "8765"))
EXTRA_PORTS = range(PORT + 1, PORT + 11)  # where older copies may have run
DATA = os.environ.get("CHESS_ANALYZER_DATA") or os.path.join(os.path.expanduser("~"), ".chess-analyzer")
GAMES_DIR = os.path.join(DATA, "games")
KV_DIR = os.path.join(DATA, "kv")
APP_ID = "chess-analyzer"
recovery_ports = []
servers = []


def safe_name(s):
    """file name for a game id / key"""
    return re.sub(r"[^A-Za-z0-9._-]", lambda m: "~%02x" % ord(m.group(0)) if ord(m.group(0)) < 256 else "_", s)[:180]


def write_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, path)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".json": "application/json",
        ".svg": "image/svg+xml",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    # Fallback for public game APIs when the browser's direct request is blocked.
    PROXY_HOSTS = {"api.chess.com", "lichess.org"}

    # ------------------------------------------------------------------ routing
    def do_GET(self):
        p = urllib.parse.urlsplit(self.path).path
        if self.path.startswith("/proxy?"):
            return self.proxy()
        if p == "/__ca/ping":
            return self.json({"app": APP_ID, "pid": os.getpid(), "root": ROOT, "data": DATA, "recovery": recovery_ports})
        if p == "/__ca/store/all":
            return self.store_all()
        if p.startswith("/__ca/store/kv/"):
            return self.file_get(os.path.join(KV_DIR, safe_name(urllib.parse.unquote(p[len("/__ca/store/kv/"):])) + ".json"))
        return super().do_GET()

    def do_PUT(self):
        p = urllib.parse.urlsplit(self.path).path
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if not self.local_origin():
            return self.send_error(403)
        if p.startswith("/__ca/store/game/"):
            gid = urllib.parse.unquote(p[len("/__ca/store/game/"):])
            write_atomic(os.path.join(GAMES_DIR, safe_name(gid) + ".json"), body)
            return self.json({"ok": True})
        if p.startswith("/__ca/store/kv/"):
            key = urllib.parse.unquote(p[len("/__ca/store/kv/"):])
            write_atomic(os.path.join(KV_DIR, safe_name(key) + ".json"), body)
            return self.json({"ok": True})
        self.send_error(404)

    def do_DELETE(self):
        p = urllib.parse.urlsplit(self.path).path
        if not self.local_origin():
            return self.send_error(403)
        if p.startswith("/__ca/store/game/"):
            gid = urllib.parse.unquote(p[len("/__ca/store/game/"):])
            try:
                os.remove(os.path.join(GAMES_DIR, safe_name(gid) + ".json"))
            except FileNotFoundError:
                pass
            return self.json({"ok": True})
        self.send_error(404)

    def do_POST(self):
        p = urllib.parse.urlsplit(self.path).path
        if p == "/__ca/shutdown" and self.local_origin():
            self.json({"ok": True})
            print("\nThis copy was replaced by a newer launch of Chess Analyzer — you can close this window.")
            threading.Thread(target=shutdown_all, daemon=True).start()
            return
        self.send_error(404)

    # ------------------------------------------------------------------ helpers
    def local_origin(self):
        o = self.headers.get("Origin")
        return o is None or re.match(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$", o) is not None

    def json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def file_get(self, path):
        try:
            with open(path, "rb") as f:
                body = f.read()
        except FileNotFoundError:
            return self.json(None, 404)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def store_all(self):
        """every saved game + key/value, as one JSON document"""
        games, kv = [], {}
        if os.path.isdir(GAMES_DIR):
            for name in os.listdir(GAMES_DIR):
                if name.endswith(".json"):
                    try:
                        with open(os.path.join(GAMES_DIR, name), "rb") as f:
                            games.append(json.loads(f.read()))
                    except Exception:
                        pass
        if os.path.isdir(KV_DIR):
            for name in os.listdir(KV_DIR):
                if name.endswith(".json"):
                    try:
                        with open(os.path.join(KV_DIR, name), "rb") as f:
                            kv[name[:-5]] = json.loads(f.read())
                    except Exception:
                        pass
        self.json({"games": games, "kv": kv})

    def proxy(self):
        qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
        url = (qs.get("url") or [""])[0]
        parts = urllib.parse.urlsplit(url)
        if parts.scheme != "https" or parts.hostname not in self.PROXY_HOSTS:
            self.send_error(403, "host not allowed")
            return
        req = urllib.request.Request(url, headers={
            # forward the browser's own user agent; some sites reject unknown clients
            "User-Agent": self.headers.get("User-Agent") or "Mozilla/5.0 ChessAnalyzer/1.0",
            "Accept": self.headers.get("Accept", "*/*"),
        })
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                body, status, ctype = r.read(), r.status, r.headers.get("Content-Type", "application/json")
        except urllib.error.HTTPError as e:
            body, status, ctype = e.read(), e.code, e.headers.get("Content-Type", "text/plain")
        except Exception as e:  # network errors
            body, status, ctype = str(e).encode(), 502, "text/plain"
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def end_headers(self):
        # always serve fresh app code after an update
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # keep the terminal quiet


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


def shutdown_all():
    time.sleep(0.2)
    for s in servers:
        threading.Thread(target=s.shutdown, daemon=True).start()


# ---------------------------------------------------------------------- other copies

def port_in_use(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


def is_chess_analyzer(port):
    """'new' = a copy with /__ca/ping, 'old' = an older copy of this app, None = something else"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/__ca/ping", timeout=1.5) as r:
            if json.loads(r.read()).get("app") == APP_ID:
                return "new"
    except Exception:
        pass
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/index.html", timeout=1.5) as r:
            if b"Chess Analyzer" in r.read(4000):
                return "old"
    except Exception:
        pass
    return None


def pids_on_port(port):
    try:
        if sys.platform == "win32":
            out = subprocess.run(["netstat", "-ano", "-p", "TCP"], capture_output=True, text=True).stdout
            return {int(l.split()[-1]) for l in out.splitlines() if f":{port} " in l and "LISTENING" in l}
        out = subprocess.run(["lsof", "-ti", f"tcp:{port}", "-sTCP:LISTEN"], capture_output=True, text=True).stdout
        return {int(x) for x in out.split()}
    except Exception:
        return set()


def stop_copy(port):
    """stop an older copy of this app listening on `port`"""
    kind = is_chess_analyzer(port)
    if kind is None:
        return False
    if kind == "new":
        try:
            urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{port}/__ca/shutdown", method="POST"), timeout=2)
        except Exception:
            pass
    else:
        for pid in pids_on_port(port):
            if pid != os.getpid():
                try:
                    os.kill(pid, signal.SIGTERM)
                except Exception:
                    pass
    for _ in range(30):
        if not port_in_use(port):
            return True
        time.sleep(0.1)
    return not port_in_use(port)


def serve(port):
    httpd = Server(("127.0.0.1", port), Handler)
    servers.append(httpd)
    return httpd


def main():
    os.makedirs(GAMES_DIR, exist_ok=True)
    os.makedirs(KV_DIR, exist_ok=True)
    # 1. replace an older copy on the main port instead of moving to another port
    if port_in_use(PORT) and not stop_copy(PORT):
        print(f"Port {PORT} is used by another program. Close it and start Chess Analyzer again.")
        print("(Your library is tied to this port, so the app won't silently move to a different one.)")
        input("Press Enter to close.")
        sys.exit(1)
    main_server = serve(PORT)

    # 2. stop older copies on the next ports and re-serve those ports for a few minutes so the app can
    #    pull their libraries over (browsers keep a separate library per port)
    for p in EXTRA_PORTS:
        if port_in_use(p):
            if not stop_copy(p):
                continue
        try:
            s = serve(p)
            recovery_ports.append(p)
            threading.Thread(target=s.serve_forever, daemon=True).start()
        except OSError:
            pass

    def close_recovery():
        time.sleep(300)
        for s in servers[1:]:
            s.shutdown()
        recovery_ports.clear()
    threading.Thread(target=close_recovery, daemon=True).start()

    url = f"http://localhost:{PORT}/"
    print(f"Chess Analyzer is running at {url}")
    print(f"Your library is also saved in {DATA}")
    print("Keep this window open while you use it. Press Ctrl+C to stop.")
    if "--no-browser" not in sys.argv:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        main_server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")


if __name__ == "__main__":
    main()
