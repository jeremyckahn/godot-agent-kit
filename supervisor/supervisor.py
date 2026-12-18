#!/usr/bin/env python3
"""Supervisor — a resident localhost process-control daemon (godot-agent-kit).

Owns one long-running child process (typically a Godot game) and exposes
start/stop/restart/status/logs over tiny HTTP, so a control pane (or an AI
agent with shell access) can drive the process DIRECTLY — no chat round-trip,
no dependence on any one agent session.

Usage:
    python3 supervisor.py [config.json]     # default: supervisor.json beside this file

Config (JSON):
    {
      "name": "my-game",                          # label for logs
      "command": ["/path/to/binary", "--args"],   # the child process
      "cwd": "/path/to/project",                  # optional
      "port": 18766,                              # supervisor port (127.0.0.1 only)
      "log_file": "~/.hermes/my-game.log",        # child stdout/stderr (appended; ~ expanded)
      "token_file": ".supervisor-token",          # default: beside this config; created 0600
      "health_port": 18765,                       # optional: refuse start if this port is busy
      "env_set": {"DISPLAY": ":0"},               # optional env overrides for the child
      "env_unset": ["WAYLAND_DISPLAY"],           # optional: removed from the child env
      "kill_grace_s": 3                           # SIGTERM grace before SIGKILL
    }

Endpoints (every request needs header `X-Supervisor-Token: *** from token_file —
stops drive-by web pages from reaching the control port):
    GET  /status      -> {ok, running, pid, uptime_s}
    POST /start       -> launch (idempotent; refuses if health_port busy)
    POST /stop        -> SIGTERM, then SIGKILL after kill_grace_s
    POST /restart     -> stop + start
    GET  /logs?n=60   -> last n lines of log_file
    GET  /health      -> {ok: "supervisor", pid}   (also token-gated)

Godot note: setting env_unset ["WAYLAND_DISPLAY", "XDG_SESSION_TYPE"] + env_set
{"DISPLAY": ":0"} prevents Godot's silent fallback onto the live Wayland session
when its X display is unreachable — a real bug this daemon was built around.
"""
import base64
import glob
import hmac
import json
import os
import secrets
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

DEFAULT_CONFIG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "supervisor.json")


def load_config(path: str) -> dict:
    with open(path) as f:
        cfg = json.load(f)
    for key in ("name", "command"):
        if key not in cfg:
            raise SystemExit("config missing required key: %r" % key)
    if not isinstance(cfg["command"], list) or not all(isinstance(x, str) for x in cfg["command"]):
        raise SystemExit("config 'command' must be a list of strings")
    cfg.setdefault("port", 18766)
    cfg.setdefault("kill_grace_s", 3)
    cfg.setdefault("log_file", os.path.expanduser("~/.hermes/%s.log" % cfg["name"]))
    cfg["log_file"] = os.path.expanduser(cfg["log_file"])
    tf = cfg.setdefault("token_file", None)
    cfg["token_file"] = tf if tf else os.path.join(os.path.dirname(os.path.abspath(path)), ".supervisor-token")
    cfg["_config_path"] = os.path.abspath(path)
    # project root for the auto-binding marker (.godot-agent-kit.json):
    # default is the config's grandparent dir (supervisor/… and tools/… layouts)
    cfg.setdefault("project_root", os.path.dirname(os.path.dirname(cfg["_config_path"])))
    return cfg


def write_marker(cfg: dict) -> str:
    """Self-register the project for auto-binding panes: write
    .godot-agent-kit.json to the project root. The kit registry daemon
    (registry/registry.py) serves it to panes on /lookup?cwd=<session>.
    No secret in the marker — only a token_file reference the registry
    resolves (and only if it lives inside the project dir)."""
    root = cfg["project_root"]
    tf = cfg["token_file"]
    try:  # store relative to the project root when possible
        rel = os.path.relpath(tf, root)
        token_file = rel if not rel.startswith("..") else tf
    except ValueError:
        token_file = tf
    marker = {
        "name": cfg["name"],
        "project_path": root,
        "bridge_port": cfg.get("health_port"),
        "supervisor_port": int(cfg.get("port", 18766)),
        "token_file": token_file,
        "updated": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    path = os.path.join(root, ".godot-agent-kit.json")
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(marker, f, indent=2)
        f.write("\n")
    os.replace(tmp, path)
    return path


CENTRAL_REGISTRY = os.path.expanduser("~/.hermes/godot-agent-kit-registry.json")


def register_central(cfg: dict) -> None:
    """Also add this project to the CENTRAL registry file the registry daemon
    serves on GET /projects — panes enumerate registered projects that way
    (the session-workspace cwd signal panes receive is the primary view's and
    can lag tile switches, so the pane offers a manual picker from this list).
    Best-effort: a missing/unwritable central file never blocks the daemon."""
    entry = {
        "name": cfg["name"],
        "project_path": cfg["project_root"],
        "bridge_port": cfg.get("health_port"),
        "supervisor_port": int(cfg.get("port", 18766)),
        "token_file": os.path.abspath(cfg["token_file"]),
        "updated": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
    }
    entries = {}
    try:
        with open(CENTRAL_REGISTRY) as f:
            entries = json.load(f)
            if not isinstance(entries, dict):
                entries = {}
    except (OSError, ValueError):
        entries = {}
    entries[cfg["project_root"]] = entry
    tmp = CENTRAL_REGISTRY + ".tmp"
    with open(tmp, "w") as f:
        json.dump(entries, f, indent=2)
        f.write("\n")
    os.replace(tmp, CENTRAL_REGISTRY)


def get_token(token_file: str) -> str:
    if os.path.exists(token_file):
        try:
            with open(token_file) as f:
                t = f.read().strip()
            if t:
                return t
        except OSError:
            pass
    t = secrets.token_hex(16)
    d = os.path.dirname(token_file)
    if d:
        os.makedirs(d, exist_ok=True)
    with open(token_file, "w") as f:
        f.write(t)
    os.chmod(token_file, 0o600)
    return t


def port_busy(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def find_xwayland_auth() -> str:
    """mutter's XWayland cookie path, or "" if none found."""
    cands = sorted(glob.glob("/run/user/%d/.mutter-Xwaylandauth.*" % os.getuid()))
    return cands[0] if cands else ""


class Supervisor:
    def __init__(self, cfg: dict):
        self.cfg = cfg
        self.token = get_token(cfg["token_file"])
        self.lock = threading.Lock()
        self.proc = None
        self.started_at = 0.0

    def child_env(self) -> dict:
        env = dict(os.environ)
        for k in self.cfg.get("env_unset", []):
            env.pop(k, None)
        for k, v in (self.cfg.get("env_set") or {}).items():
            env[k] = v
        # X11 auth: a DISPLAY with no XAUTHORITY means "Authorization
        # required" for the child (Godot then silently falls back onto the
        # live Wayland session). Daemons launched from a desktop session
        # inherit XAUTHORITY; agent-launched ones (sandboxed kernels) don't —
        # discover mutter's XWayland cookie so DISPLAY=:0 keeps working.
        if env.get("DISPLAY") and not env.get("XAUTHORITY"):
            auth = find_xwayland_auth()
            if auth:
                env["XAUTHORITY"] = auth
        return env

    def start(self) -> dict:
        with self.lock:
            if self.proc is not None and self.proc.poll() is None:
                return {"ok": True, "running": True, "pid": self.proc.pid, "note": "already running"}
            hp = self.cfg.get("health_port")
            if hp and port_busy(int(hp)):
                return {"ok": False, "error": "health port %s busy — stray instance?" % hp}
            os.makedirs(os.path.dirname(self.cfg["log_file"]) or ".", exist_ok=True)
            with open(self.cfg["log_file"], "a", buffering=1) as logf:
                logf.write("\n=== supervisor[%s] start %s ===\n" % (self.cfg["name"], time.strftime("%Y-%m-%d %H:%M:%S")))
                self.proc = subprocess.Popen(
                    self.cfg["command"],
                    stdout=logf, stderr=subprocess.STDOUT,
                    env=self.child_env(),
                    cwd=self.cfg.get("cwd") or None,
                    start_new_session=True)
            self.started_at = time.time()
            return {"ok": True, "running": True, "pid": self.proc.pid}

    def stop(self) -> dict:
        with self.lock:
            if self.proc is None or self.proc.poll() is not None:
                self.proc = None
                return {"ok": True, "running": False, "note": "not running"}
            p = self.proc
            p.terminate()
            deadline = time.time() + float(self.cfg["kill_grace_s"])
            while time.time() < deadline:
                if p.poll() is not None:
                    break
                time.sleep(0.1)
            if p.poll() is None:
                p.kill()
                time.sleep(0.5)
            self.proc = None
            return {"ok": True, "running": False}

    def status(self) -> dict:
        with self.lock:
            running = self.proc is not None and self.proc.poll() is None
            return {"ok": True, "running": running,
                    "name": self.cfg.get("name", ""),
                    "pid": self.proc.pid if running else None,
                    "uptime_s": int(time.time() - self.started_at) if running else 0}

    def logs(self, n: int) -> dict:
        try:
            with open(self.cfg["log_file"], errors="replace") as f:
                lines = f.read().splitlines()
        except FileNotFoundError:
            lines = []
        return {"ok": True, "lines": lines[-n:]}


SUP = None  # set in main()


class Handler(BaseHTTPRequestHandler):
    def _send(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _auth(self) -> bool:
        return hmac.compare_digest(self.headers.get("X-Supervisor-Token", ""), SUP.token)

    def log_message(self, *args):  # keep the daemon quiet
        pass

    def do_OPTIONS(self):
        self.send_response(200)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "X-Supervisor-Token, Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if not self._auth():
            return self._send({"ok": False, "error": "bad token"}, 401)
        path = self.path.split("?")[0]
        if path == "/status":
            return self._send(SUP.status())
        if path == "/logs":
            n = 60
            if "?" in self.path:
                for part in self.path.split("?")[1].split("&"):
                    if part.startswith("n="):
                        try:
                            n = max(1, min(500, int(part[2:])))
                        except ValueError:
                            pass
            return self._send(SUP.logs(n))
        if path == "/health":
            return self._send({"ok": "supervisor", "pid": os.getpid()})
        return self._send({"ok": False, "error": "no such endpoint: " + path}, 404)

    def do_POST(self):
        if not self._auth():
            return self._send({"ok": False, "error": "bad token"}, 401)
        path = self.path.split("?")[0]
        if path == "/start":
            return self._send(SUP.start())
        if path == "/stop":
            return self._send(SUP.stop())
        if path == "/restart":
            r = SUP.stop()
            time.sleep(0.5)
            s = SUP.start()
            return self._send({"ok": bool(s.get("ok")), "stop": r, "start": s})
        return self._send({"ok": False, "error": "no such endpoint: " + path}, 404)


def main():
    global SUP
    cfg_path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_CONFIG
    cfg = load_config(cfg_path)
    SUP = Supervisor(cfg)
    try:
        path = write_marker(cfg)
        print("supervisor[%s] registered project marker: %s" % (cfg["name"], path), flush=True)
    except OSError as e:
        print("supervisor[%s] WARNING: marker write failed: %s" % (cfg["name"], e), flush=True)
    try:
        register_central(cfg)
    except OSError as e:
        print("supervisor[%s] WARNING: central registry write failed: %s" % (cfg["name"], e), flush=True)
    srv = ThreadingHTTPServer(("127.0.0.1", int(cfg["port"])), Handler)
    print("supervisor[%s] listening on http://127.0.0.1:%s (token: %s)"
          % (cfg["name"], cfg["port"], cfg["token_file"]), flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()