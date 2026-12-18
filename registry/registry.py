#!/usr/bin/env python3
"""Kit registry — fixed-port localhost lookup: session workspace -> project binding.

Panes (Electron renderer) can't read files, so each project's supervisor
self-registers by writing ``.godot-agent-kit.json`` to the project root at
daemon start (name, bridge_port, supervisor_port, token_file). This tiny
service serves those markers over HTTP so the auto-binding pane can find
whichever project the focused session lives in:

    GET /health                -> {ok: "registry", pid}
    GET /lookup?cwd=<abs path> -> 200 {found: true, name, project_path,
                                        bridge_port, supervisor_port,
                                        supervisor_token}
                                  200 {found: false}

Security: /lookup resolves the supervisor token from the marker's token_file,
so responses are origin-gated — a request carrying an http(s) Origin whose
host is not loopback gets 403 with no CORS headers (a drive-by web page must
not be able to mint tokens). Absent / ``null`` / ``file://`` origins — the
Electron renderer and curl — are allowed. The token_file must resolve INSIDE
the marker's project directory or the token is withheld. Binds 127.0.0.1 only.

Usage: python3 registry.py [port]    # default 18780; run it once per boot
"""
import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MARKER = ".godot-agent-kit.json"
CENTRAL = os.path.expanduser("~/.hermes/godot-agent-kit-registry.json")
DEFAULT_PORT = 18780
LOOPBACK_HOSTS = ("localhost", "127.0.0.1", "[::1]")


def _host_of(origin: str) -> str:
    rest = origin.split("://", 1)[1]
    hostport = rest.split("/", 1)[0]
    if hostport.startswith("["):
        return hostport.split("]", 1)[0] + "]"
    return hostport.rsplit(":", 1)[0] if ":" in hostport else hostport


def _origin_allowed(origin: str) -> bool:
    if not origin or origin == "null":
        return True  # curl, Electron file:// renderer
    if origin.startswith("file://"):
        return True
    if "://" not in origin:
        return False
    return _host_of(origin) in LOOPBACK_HOSTS


class Handler(BaseHTTPRequestHandler):
    def _send(self, obj, code=200, cors=True):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        if cors:
            self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):  # keep the daemon quiet
        pass

    def do_GET(self):
        u = urllib.parse.urlparse(self.path)
        if u.path == "/health":
            return self._send({"ok": "registry", "pid": os.getpid()})
        if u.path == "/projects":
            # All registered kit projects (supervisors write the central file
            # at daemon start). Token included, so origin-gated like /lookup —
            # panes offer a manual binding picker from this list.
            if not _origin_allowed(self.headers.get("Origin", "")):
                return self._send({"ok": False, "error": "origin not allowed"}, 403, cors=False)
            try:
                with open(CENTRAL) as f:
                    entries = json.load(f)
                if not isinstance(entries, dict):
                    entries = {}
            except (OSError, ValueError):
                entries = {}
            projects = []
            for root in sorted(entries):
                e = entries[root] or {}
                token = None
                tf = e.get("token_file")
                if tf and os.path.isfile(tf):
                    try:
                        with open(tf) as f:
                            token = f.read().strip() or None
                    except OSError:
                        token = None
                projects.append({
                    "name": e.get("name") or os.path.basename(root.rstrip("/")),
                    "project_path": e.get("project_path") or root,
                    "bridge_port": e.get("bridge_port"),
                    "supervisor_port": e.get("supervisor_port"),
                    "supervisor_token": token,
                })
            return self._send({"projects": projects})
        if u.path != "/lookup":
            return self._send({"ok": False, "error": "no such endpoint: " + u.path}, 404)
        if not _origin_allowed(self.headers.get("Origin", "")):
            return self._send({"ok": False, "error": "origin not allowed"}, 403, cors=False)
        q = urllib.parse.parse_qs(u.query)
        cwd = (q.get("cwd") or [""])[0]
        if not cwd.startswith("/"):
            return self._send({"found": False, "error": "cwd must be an absolute path"}, 400)
        try:
            with open(os.path.join(cwd, MARKER)) as f:
                m = json.load(f)
        except (OSError, ValueError):
            return self._send({"found": False})
        token = None
        tf = m.get("token_file")
        if tf:
            tf_path = tf if os.path.isabs(tf) else os.path.join(cwd, tf)
            # guard: the token file must live inside the project directory
            # (a hostile marker must not point the registry at /etc/shadow)
            try:
                real_root = os.path.realpath(cwd)
                real_tf = os.path.realpath(tf_path)
                if real_tf.startswith(real_root + os.sep):
                    with open(real_tf) as f:
                        token = f.read().strip() or None
            except OSError:
                token = None
        return self._send({
            "found": True,
            "name": m.get("name") or os.path.basename(cwd.rstrip("/")),
            "project_path": m.get("project_path") or cwd,
            "bridge_port": m.get("bridge_port"),
            "supervisor_port": m.get("supervisor_port"),
            "supervisor_token": token,
        })


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_PORT
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print("kit-registry listening on http://127.0.0.1:%d (markers: %s)" % (port, MARKER), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()