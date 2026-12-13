"""
The command matrix — the six buttons, made real.

Each one mutates a small persistent state file and/or changes how the next run
behaves. Profile, goal and personality are injected into the system prompt on
every run, so they genuinely persist and shape the assistant.

  /new          start a fresh thread
  /profile X    remember a fact about the user, forever
  /goal X       set the standing objective
  /personality X  overlay a tone on the persona
  /kanban [X]   show the work queue, or add to it
  /background X run a mission asynchronously and report when it lands
"""
import json
import os
import pathlib
import re
import threading
import time
import uuid

ROOT = pathlib.Path(__file__).resolve().parent
STATE_FILE = pathlib.Path(os.environ.get("JARVIS_STATE", ROOT / "state.json"))

_LOCK = threading.RLock()
_DEFAULT = {"profile": [], "goal": "", "personality": "", "tasks": []}
STATUSES = ("todo", "doing", "done")


def _norm_task(t):
    """Older /kanban entries only had text+done — give every task the board fields."""
    t.setdefault("id", uuid.uuid4().hex[:10])
    t.setdefault("notes", "")
    t.setdefault("status", "done" if t.get("done") else "todo")
    t.setdefault("log", [])
    t.setdefault("at", time.time())
    t["done"] = t["status"] == "done"
    return t


# ─────────────────────────── state ───────────────────────────
def load():
    with _LOCK:
        try:
            d = json.loads(STATE_FILE.read_text(encoding="utf-8"))
            d = {**_DEFAULT, **d}
        except (OSError, json.JSONDecodeError):
            d = json.loads(json.dumps(_DEFAULT))
        d["tasks"] = [_norm_task(t) for t in d.get("tasks", [])]
        return d


def save(d):
    """Atomic write: a crash mid-save can never leave a half-written state.json."""
    with _LOCK:
        tmp = STATE_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(d, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, STATE_FILE)


# ─────────────────────────── task board ───────────────────────────
def tasks():
    return load()["tasks"]


def task_add(text, notes="", status="todo"):
    text = (text or "").strip()
    if not text:
        raise ValueError("task needs a title")
    with _LOCK:
        d = load()
        t = _norm_task({"text": text[:300], "notes": (notes or "")[:4000],
                        "status": status if status in STATUSES else "todo"})
        d["tasks"].append(t)
        save(d)
        return t


def task_update(tid, **fields):
    with _LOCK:
        d = load()
        for t in d["tasks"]:
            if t["id"] == tid:
                if "text" in fields and str(fields["text"]).strip():
                    t["text"] = str(fields["text"]).strip()[:300]
                if "notes" in fields:
                    t["notes"] = str(fields["notes"])[:4000]
                if fields.get("status") in STATUSES:
                    t["status"] = fields["status"]
                    t["done"] = t["status"] == "done"
                save(d)
                return t
    return None


def task_move(tid, status, before=None):
    """Change column and position (insert before task id `before`, else at end)."""
    with _LOCK:
        d = load()
        t = next((x for x in d["tasks"] if x["id"] == tid), None)
        if not t or status not in STATUSES:
            return None
        d["tasks"].remove(t)
        t["status"] = status
        t["done"] = status == "done"
        idx = next((i for i, x in enumerate(d["tasks"]) if x["id"] == before), len(d["tasks"]))
        d["tasks"].insert(idx, t)
        save(d)
        return t


def task_delete(tid):
    with _LOCK:
        d = load()
        n = len(d["tasks"])
        d["tasks"] = [t for t in d["tasks"] if t["id"] != tid]
        save(d)
        return len(d["tasks"]) < n


def task_log(tid, who, text):
    """Append a line to a card's thread (you → jarvis), saved immediately."""
    text = (text or "").strip()
    if not tid or not text:
        return
    with _LOCK:
        d = load()
        for t in d["tasks"]:
            if t["id"] == tid:
                t["log"].append({"who": who, "text": text[:6000], "at": time.time()})
                t["log"] = t["log"][-50:]
                save(d)
                return


def context_block():
    """What gets appended to the persona on every run."""
    d = load()
    out = []
    if d["profile"]:
        out.append("## What you know about the user\n"
                   + "\n".join(f"- {x}" for x in d["profile"][-40:]))
    if d["goal"]:
        out.append(f"## Their standing objective\n{d['goal']}\n"
                   "Keep it in mind; mention it only when it's actually relevant.")
    if d["personality"]:
        out.append(f"## Tone overlay\n{d['personality']}\n"
                   "This adjusts your delivery. The brevity rules still apply.")
    open_tasks = [t for t in d["tasks"] if t["status"] != "done"]
    if open_tasks:
        out.append("## Their task board (open items)\n"
                   + "\n".join(f"- [{t['status']}] {t['text']}" for t in open_tasks[:20]))
    return "\n\n".join(out)


# ─────────────────────────── background jobs ───────────────────────────
JOBS = {}          # id -> {status, mission, result, started, finished}
_JOB_LOCK = threading.Lock()


def start_background(mission, runner):
    """runner(message) -> yields runtime events. Runs detached; result stored."""
    jid = uuid.uuid4().hex[:8]
    with _JOB_LOCK:
        JOBS[jid] = {"id": jid, "status": "running", "mission": mission,
                     "result": "", "started": time.time(), "finished": None}

    def _work():
        text = ""
        try:
            for ev in runner(mission):
                if ev.get("t") == "delta":
                    text += ev["text"]
                elif ev.get("t") == "error":
                    text = text or ("failed: " + str(ev.get("message", ""))[:200])
        except Exception as e:                       # noqa: BLE001
            text = f"failed: {e}"[:200]
        with _JOB_LOCK:
            JOBS[jid].update(status="done", result=text.strip(), finished=time.time())

    threading.Thread(target=_work, daemon=True).start()
    return jid


def jobs_snapshot():
    with _JOB_LOCK:
        return [dict(j) for j in JOBS.values()]


def take_finished():
    """Return finished jobs once, then forget them (so the UI reports each once)."""
    with _JOB_LOCK:
        done = [dict(j) for j in JOBS.values() if j["status"] == "done"]
        for j in done:
            JOBS.pop(j["id"], None)
        return done


# ─────────────────────────── dispatch ───────────────────────────
_CMD = re.compile(
    r"^\s*/(new|profile|goal|personality|kanban|background|tools|commands)\b\s*(.*)$",
    re.I | re.S)

COMMAND_LIST = (
    "/new — fresh thread. "
    "/profile — remember a fact about you. "
    "/goal — set your standing objective. "
    "/personality — change my tone. "
    "/kanban — your work queue. "
    "/background — run a mission while you carry on. "
    "/tools — what I'm connected to.")


def handle(message, runner=None):
    """Returns None if this isn't a command.

    Otherwise a dict:
      fresh   — reset the claude session
      message — what to actually send to claude (None = don't call claude)
      reply   — a direct answer, when no model call is needed
      note    — a line for the action log
    """
    m = _CMD.match(message or "")
    if not m:
        return None
    cmd, arg = m.group(1).lower(), m.group(2).strip()
    d = load()

    if cmd == "new":
        return dict(fresh=True,
                    message=arg or "Start fresh. Greet me in one short line.",
                    note="thread reset")

    if cmd == "profile":
        if not arg:
            facts = d["profile"]
            return dict(message=None,
                        reply=("I know " + str(len(facts)) + " things about you."
                               if facts else "I don't know anything about you yet."),
                        note="profile read")
        d["profile"].append(arg)
        save(d)
        return dict(message=f'The user just told you this about themselves: "{arg}". '
                            "You've saved it permanently. Acknowledge in one short line.",
                    note=f"profile += {arg[:50]}")

    if cmd == "goal":
        if not arg:
            return dict(message=None,
                        reply=d["goal"] or "No standing objective set.",
                        note="goal read")
        d["goal"] = arg
        save(d)
        return dict(message=f'The user set their standing objective: "{arg}". '
                            "Acknowledge in one short line.",
                    note=f"goal set: {arg[:50]}")

    if cmd == "personality":
        if not arg:
            return dict(message=None,
                        reply=d["personality"] or "Running default persona.",
                        note="persona read")
        d["personality"] = arg
        save(d)
        return dict(message=f'The user just changed your tone to: "{arg}". '
                            "Reply in one short line, already in that new tone.",
                    note=f"persona: {arg[:50]}")

    if cmd == "kanban":
        if arg:
            task_add(arg)
            return dict(message=f'Added to the user\'s work queue: "{arg}". '
                                "Confirm in one short line.",
                        note=f"task += {arg[:50]}")
        open_t = [t["text"] for t in d["tasks"] if t["status"] != "done"]
        if not open_t:
            return dict(message=None, reply="Your queue is empty.", note="queue read")
        return dict(message="Read the user their work queue, briefly, in your own "
                            "voice. Do not add commentary:\n"
                            + "\n".join(f"- {t}" for t in open_t),
                    note=f"queue read ({len(open_t)})")

    if cmd == "commands":
        return dict(message=None, reply=COMMAND_LIST, note="commands listed")

    if cmd == "tools":
        return dict(message="List what tools and connectors you currently have, "
                            "grouped simply. Two short sentences maximum — this is "
                            "spoken aloud, so no lists or markdown.",
                    note="tool status")

    if cmd == "background":
        if not arg:
            return dict(message=None, reply="Give me a mission.", note="background: empty")
        if runner is None:
            return dict(message=None, reply="Background missions aren't available.",
                        note="background unavailable")
        jid = start_background(arg, runner)
        return dict(message=None,
                    reply="Läuft im Hintergrund. Ich melde mich, wenn es fertig ist.",
                    note=f"mission {jid} started: {arg[:50]}")

    return None
