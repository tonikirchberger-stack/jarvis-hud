"""
JARVIS Live — a HUD that drives Claude Code (Path A).

    python3 server.py

No API key needed for the brain: it runs your own `claude` CLI, so it uses your
Claude Code subscription and every MCP connector / skill you've configured. The
ElevenLabs key (in .env) is only for voice, and only ever lives server-side.
"""
import json
import mimetypes
import os
import pathlib
import sys
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT = pathlib.Path(__file__).resolve().parent
UI = ROOT / "ui"

# load .env before importing anything that reads os.environ
_env = ROOT / ".env"
if _env.exists():
    for line in _env.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            k, _, v = line.partition("=")
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))

import commands         # noqa: E402
import runtime          # noqa: E402
import voice            # noqa: E402

PORT = int(os.environ.get("JARVIS_PORT", "8730"))

# The Jarvis persona, appended to every run. Without it, the model answers as a
# coding agent and narrates its own tooling — which is not what you want spoken
# out loud. Edit persona.md to change how it talks.
_PERSONA_FILE = ROOT / "persona.md"


def persona():
    try:
        base = _PERSONA_FILE.read_text(encoding="utf-8").strip()
        base = base.replace("{TOOLS}", str(ROOT / "tools"))
    except OSError:
        base = ""
    extra = commands.context_block()      # profile / goal / personality / queue
    return "\n\n".join(x for x in (base, extra) if x)
# one continuing Claude Code conversation until the user hits /new
SESSION = {"id": None}


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        if os.environ.get("JARVIS_VERBOSE"):
            sys.stderr.write("  " + (fmt % args) + "\n")

    # ── helpers ──────────────────────────────────────────────
    def _local(self):
        """True when the request comes from this HUD's own page.

        Without this, any website open in the browser could POST to
        localhost and run the assistant — with permission prompts off.
        """
        ok = {f"localhost:{PORT}", f"127.0.0.1:{PORT}"}
        origin = self.headers.get("Origin")
        if self.headers.get("Host") not in ok:
            return False
        return origin is None or urlparse(origin).netloc in ok

    def _json(self, body, code=200):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _bytes(self, data, ctype, code=200):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _read(self):
        n = int(self.headers.get("Content-Length", 0))
        return self.rfile.read(n) if n else b""

    # ── GET ──────────────────────────────────────────────────
    def do_GET(self):
        p = urlparse(self.path).path
        if not self._local():
            print(f"  [blocked] GET {p} host={self.headers.get('Host')} origin={self.headers.get('Origin')}", flush=True)
            return self._json({"error": "forbidden"}, 403)
        if p == "/api/voices":
            return self._json({"voices": voice.voices()})
        if p == "/api/status":
            return self._json(dict(
                runtime=runtime.runtime_kind(),
                permission=runtime.PERMISSION,
                workdir=runtime.WORKDIR,
                model=runtime.MODEL or "(claude default)",
                stt="elevenlabs" if voice.available() else "none",
                tts="elevenlabs" if voice.available() else "none",
                lang=os.environ.get("JARVIS_LANG", "de-DE"),
                wake=os.environ.get("JARVIS_WAKE", "jarvis").strip().lower(),
                followup=float(os.environ.get("JARVIS_FOLLOWUP", "8") or 0),
                session=SESSION["id"]))
        if p == "/api/tasks":
            return self._json({"tasks": commands.tasks()})
        if p == "/api/jobs":
            # finished background missions, reported once each
            return self._json(dict(done=commands.take_finished(),
                                   running=[j for j in commands.jobs_snapshot()
                                            if j["status"] == "running"]))

        rel = "index.html" if p == "/" else p.lstrip("/")
        f = (UI / rel).resolve()
        if not str(f).startswith(str(UI.resolve())) or not f.is_file():
            return self._bytes(b"not found", "text/plain", 404)
        ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
        return self._bytes(f.read_bytes(), ctype)

    # ── POST ─────────────────────────────────────────────────
    def do_POST(self):
        p = urlparse(self.path).path
        if not self._local():
            print(f"  [blocked] {p} host={self.headers.get('Host')} origin={self.headers.get('Origin')}", flush=True)
            return self._json({"error": "forbidden"}, 403)
        raw = self._read()

        if p == "/api/speak":
            try:
                text = (json.loads(raw or b"{}").get("text") or "").strip()
                return self._bytes(voice.speak(text), "audio/mpeg")
            except Exception as e:                        # noqa: BLE001
                print(f"  [speak] FAILED: {str(e)[:200]}", flush=True)
                return self._json({"error": str(e)[:200]}, 503)

        if p == "/api/listen":
            try:
                mime = self.headers.get("Content-Type", "audio/webm")
                if os.environ.get("JARVIS_DEBUG") == "1":
                    # keep the last clip so "nothing transcribed" can be checked by ear
                    with open("/tmp/jarvis-last-audio", "wb") as f:
                        f.write(raw)
                text = voice.transcribe(raw, mime)
                print(f"  [listen] {len(raw)//1024}KB {mime} -> {text[:80]!r}", flush=True)
                return self._json({"text": text})
            except Exception as e:                        # noqa: BLE001
                print(f"  [listen] FAILED {len(raw)//1024}KB {mime}: {str(e)[:200]}", flush=True)
                return self._json({"error": str(e)[:300], "text": ""}, 503)

        if p == "/api/new":
            SESSION["id"] = None
            return self._json({"ok": True})

        if p == "/api/run":
            return self._stream_run(raw)

        if p == "/api/tasks":
            try:
                b = json.loads(raw or b"{}")
                op = b.get("op")
                if op == "add":
                    t = commands.task_add(b.get("text"), b.get("notes", ""), b.get("status", "todo"))
                elif op == "update":
                    t = commands.task_update(b.get("id"), **{k: b[k] for k in ("text", "notes", "status") if k in b})
                elif op == "move":
                    t = commands.task_move(b.get("id"), b.get("status"), b.get("before"))
                elif op == "delete":
                    t = commands.task_delete(b.get("id"))
                else:
                    return self._json({"error": "unknown op"}, 400)
                if t is None or t is False:
                    return self._json({"error": "no such task"}, 404)
                return self._json({"ok": True, "task": t, "tasks": commands.tasks()})
            except (ValueError, json.JSONDecodeError) as e:
                return self._json({"error": str(e)[:200]}, 400)

        return self._json({"error": "no such endpoint"}, 404)

    # ── the run: NDJSON stream of events ─────────────────────
    def _stream_run(self, raw):
        try:
            payload = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return self._json({"error": "bad json"}, 400)
        message = (payload.get("message") or "").strip()
        extra = (payload.get("system") or "").strip()
        system = "\n\n".join(x for x in (persona(), extra) if x) or None
        fresh = bool(payload.get("fresh"))
        task_id = payload.get("task_id") or None
        shown = (payload.get("shown") or message).strip()
        if not message:
            return self._json({"error": "empty message"}, 400)
        print(f"  [run] {message[:80]!r}", flush=True)
        if task_id:
            commands.task_log(task_id, "you", shown)
        if fresh:
            SESSION["id"] = None

        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()

        gone = {"v": False}

        def emit(ev):
            # if the browser left, keep the run going (and the card's reply saving)
            if gone["v"]:
                return
            try:
                self.wfile.write((json.dumps(ev) + "\n").encode())
                self.wfile.flush()
            except OSError:
                gone["v"] = True

        # ── the command matrix: /new /profile /goal /personality /kanban /background
        cmd = commands.handle(
            message,
            runner=lambda m: runtime.run(m, None, persona()))
        if cmd:
            if cmd.get("note"):
                emit(dict(t="note", message=cmd["note"]))
            if cmd.get("fresh"):
                SESSION["id"] = None
            if cmd.get("message") is None:
                # answered locally — no model call needed
                emit(dict(t="delta", text=cmd.get("reply", "Done.")))
                emit(dict(t="complete", ms=0))
                return
            message = cmd["message"]
            system = "\n\n".join(x for x in (persona(), extra) if x) or None

        # A card's reply is saved server-side, so it lands even if the tab closes mid-run.
        reply = []
        try:
            for ev in runtime.run(message, SESSION["id"], system):
                if gone["v"] and not task_id:
                    print("  [run] cancelled (client left / interrupted)", flush=True)
                    break                      # closing the generator stops claude
                if task_id:
                    if ev.get("t") == "delta":
                        reply.append(ev["text"])
                    elif ev.get("t") == "complete":
                        commands.task_log(task_id, "jarvis", "".join(reply))
                    elif ev.get("t") == "error":
                        commands.task_log(task_id, "error", str(ev.get("message", "run failed")))
                sid = ev.get("session_id")
                # Only remember a session that actually COMPLETED. Storing it from
                # `status` (which fires at init) means one broken run poisons every
                # run after it with --resume <half-born session>.
                if ev.get("t") == "complete" and runtime.valid_session(sid):
                    SESSION["id"] = sid
                if ev.get("t") == "error":
                    SESSION["id"] = None       # drop a bad/stale session so the next run is fresh
                emit(ev)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass                                          # client navigated away
        except Exception as e:                            # noqa: BLE001
            try:
                emit(dict(t="error", message=str(e)[:300]))
            except OSError:
                pass


def main():
    kind = runtime.runtime_kind()
    brain = ("Claude Code (your subscription — connectors & skills live)"
             if kind == "claude" else "OFFLINE — claude CLI not found; runs will report an error")
    vo = (f"ElevenLabs · {voice.voice_id()[:8]}…" if voice.available()
          else "none (add ELEVENLABS_API_KEY for voice)")
    perm = runtime.PERMISSION
    perm_note = ("  can run tools without asking — set JARVIS_PERMISSION=default to require approval"
                 if perm == "bypass" else "")

    print(f"""
  JARVIS · Live HUD
  ──────────────────────────────────────────────
  brain        {brain}
  workdir      {runtime.WORKDIR}
  permission   {perm}{perm_note}
  voice        {vo}
  open         http://localhost:{PORT}
""", flush=True)

    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    if os.environ.get("JARVIS_OPEN", "1") != "0":
        webbrowser.open(f"http://localhost:{PORT}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n  down.")
        srv.shutdown()


if __name__ == "__main__":
    main()
