"""Read-only workbench document loader.

The producer (another agent, TaskHub, or a scheduled job) owns the JSON file;
SVC only validates a small safe subset and renders it.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

from . import grok_wake

_PROBE_CACHE = {"ts": 0.0, "data": None}
_PROBE_TTL = 8.0

STATE_DIR = Path(os.environ.get("SVC_STATE_DIR", Path.home() / ".local/state/svc-dashboard"))
DISPATCH_STATE_DIR = Path(os.environ.get("TASK_DISPATCHER_STATE_DIR", Path.home() / ".local/state/task-dispatcher"))
# The producer agent writes the document in its project workspace. Keep this as the
# default source so SVC follows the producer rather than a copied snapshot.
WORKBENCH_PATH = Path(os.environ.get(
    "SVC_WORKBENCH_PATH",
    "/home/tetsuya/development/mir2ei-test-reports/project-progress.json",
))
PLANS_DIR = Path(os.environ.get(
    "SVC_WORKBENCH_PLANS_DIR",
    str(WORKBENCH_PATH.parent / "plans/zircon"),
))
_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
_TASK_ID = re.compile(r"^[A-Za-z0-9_.-]{1,96}$")
_COLORS = {"orange", "blue", "green", "violet", "red"}
_STATUSES = {"planned", "active", "in_progress", "blocked", "done"}
_MAX_TEXT = 500
_SECRET_RE = re.compile(r"(?i)(bearer\s+|token[=:\s]+|whsec_)[A-Za-z0-9._~-]{12,}")


def _text(value, *, maximum=_MAX_TEXT, required=False):
    if not isinstance(value, str):
        return None
    value = value.strip()
    if required and not value:
        return None
    return value[:maximum] if value else ("" if not required else None)


def _id(value):
    return value if isinstance(value, str) and _ID.fullmatch(value) else None


def _progress(value):
    return value if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= 100 else None


def _item(raw):
    if not isinstance(raw, dict):
        return None
    ident, title, progress = _id(raw.get("id")), _text(raw.get("title"), maximum=240, required=True), _progress(raw.get("progress"))
    if not ident or not title or progress is None:
        return None
    out = {"id": ident, "title": title, "progress": progress}
    summary = _text(raw.get("summary"))
    if summary:
        out["summary"] = summary
    if raw.get("status") in _STATUSES:
        out["status"] = "active" if raw["status"] == "in_progress" else raw["status"]
    return out


def _phase(raw):
    if not isinstance(raw, dict):
        return None
    ident, title = _id(raw.get("id")), _text(raw.get("title"), maximum=160, required=True)
    items = raw.get("items")
    if not ident or not title or not isinstance(items, list) or not 1 <= len(items) <= 200:
        return None
    parsed = [_item(item) for item in items]
    if any(item is None for item in parsed):
        return None
    out = {"id": ident, "title": title, "items": parsed}
    summary = _text(raw.get("summary"))
    if summary:
        out["summary"] = summary
    return out


def _project(raw):
    if not isinstance(raw, dict):
        return None
    ident, title = _id(raw.get("id")), _text(raw.get("title"), maximum=160, required=True)
    phases = raw.get("phases")
    if not ident or not title or not isinstance(phases, list) or not 1 <= len(phases) <= 100:
        return None
    parsed = [_phase(phase) for phase in phases]
    if any(phase is None for phase in parsed):
        return None
    out = {"id": ident, "title": title, "phases": parsed}
    summary = _text(raw.get("summary"))
    if summary:
        out["summary"] = summary
    if raw.get("color") in _COLORS:
        out["color"] = raw["color"]
    return out


def validate(raw):
    """Return a normalized document or None. Never expose arbitrary producer fields."""
    if not isinstance(raw, dict) or raw.get("version") != 1:
        return None
    ident, title = _id(raw.get("id")), _text(raw.get("title"), maximum=160, required=True)
    projects = raw.get("projects")
    if not ident or not title or not isinstance(projects, list) or not 1 <= len(projects) <= 50:
        return None
    parsed = [_project(project) for project in projects]
    if any(project is None for project in parsed):
        return None
    out = {"version": 1, "id": ident, "title": title, "projects": parsed}
    summary = _text(raw.get("summary"))
    if summary:
        out["summary"] = summary
    stamp = raw.get("updatedAt")
    if isinstance(stamp, str):
        try:
            datetime.fromisoformat(stamp.replace("Z", "+00:00"))
            out["updatedAt"] = stamp[:40]
        except ValueError:
            pass
    return out


def _catalog(lang):
    """Optional display copy, separate from broker-owned progress and executable plans."""
    if lang not in ('en', 'ja'):
        return {}
    try:
        path = WORKBENCH_PATH.with_name('project-progress.i18n.json')
        data = json.loads(path.read_text(encoding='utf-8'))
        if isinstance(data, dict) and data.get('version') == 1:
            return data
    except (OSError, ValueError, RecursionError):
        pass
    return {}


def _translated(catalog, row, key, lang):
    entries = catalog.get('entries')
    entry = entries.get(row['id']) if isinstance(entries, dict) else None
    field = entry.get(key) if isinstance(entry, dict) else None
    if isinstance(field, dict) and field.get('zh') == row.get(key):
        return _text(field.get(lang), maximum=500)
    return None


def _translate_document(row, catalog, lang):
    for key in ('title', 'summary'):
        if key in row:
            row[key] = _translated(catalog, row, key, lang) or row[key]
    for key in ('projects', 'phases', 'items'):
        for child in row.get(key, []):
            _translate_document(child, catalog, lang)


def read(lang='zh'):
    try:
        with WORKBENCH_PATH.open("r", encoding="utf-8") as handle:
            raw = json.load(handle)
    except (OSError, ValueError, TypeError):
        return {"ok": True, "source": "empty", "document": None}
    document = validate(raw)
    if document and lang in ('en', 'ja'):
        _translate_document(document, _catalog(lang), lang)
    return {"ok": True, "source": "file" if document else "empty", "document": document}


def _broker_env():
    env = {}
    env_file = DISPATCH_STATE_DIR / "broker.env"
    try:
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    except OSError:
        pass
    return env


def _broker_client_cfg():
    env = _broker_env()
    listen = os.environ.get("TASK_DISPATCHER_LISTEN") or env.get("TASK_DISPATCHER_LISTEN") or "127.0.0.1"
    port = os.environ.get("TASK_DISPATCHER_PORT") or env.get("TASK_DISPATCHER_PORT") or "18958"
    token_path = Path(
        os.environ.get("TASK_DISPATCHER_SUBMIT_TOKEN_FILE")
        or env.get("TASK_DISPATCHER_SUBMIT_TOKEN_FILE")
        or str(DISPATCH_STATE_DIR / "submit.token")
    )
    ssh_target = os.environ.get("TASK_DISPATCHER_DISPATCH_SSH") or env.get("TASK_DISPATCHER_DISPATCH_SSH") or "box@grok-bot"
    remote_dir = os.environ.get("TASK_DISPATCHER_REMOTE_DIR") or env.get("TASK_DISPATCHER_REMOTE_DIR") or "~/.local/state/task-dispatcher"
    try:
        contents = token_path.read_text(encoding="utf-8")
    except OSError:
        contents = ""
    return {
        "base": f"http://{listen}:{port}",
        "token": contents.strip(),
        "ssh_target": ssh_target,
        "remote_dir": remote_dir,
    }


def _broker_request(method, path, body=None, timeout=5.0):
    cfg = _broker_client_cfg()
    if not cfg["token"]:
        return 503, {"ok": False, "error": "submit token not configured"}
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    headers = {"Authorization": "Bearer " + cfg["token"]}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(cfg["base"] + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        try:
            err = json.loads(exc.read().decode("utf-8"))
        except Exception:
            err = {"error": f"HTTP {exc.code}"}
        return exc.code, err
    except (OSError, ValueError, urllib.error.URLError):
        return 503, {"ok": False, "error": "broker unreachable"}


def _list_plans():
    out = []
    if not PLANS_DIR.is_dir():
        return out
    for p in sorted(PLANS_DIR.glob("*-plan.json")):
        try:
            data = json.loads(p.read_text(encoding="utf-8"))
            if isinstance(data, dict) and data.get("version") == 1 and isinstance(data.get("tasks"), list):
                out.append({"name": p.name, "count": len(data["tasks"])})
        except (OSError, ValueError, TypeError):
            continue
    return out


def _load_plan_tasks(plan_name, lang='zh'):
    if not plan_name or not re.fullmatch(r"[A-Za-z0-9_.-]{1,120}\.json", plan_name):
        return []
    plan_path = (PLANS_DIR / plan_name).resolve()
    if not plan_path.is_relative_to(PLANS_DIR.resolve()) or not plan_path.is_file():
        return []
    try:
        data = json.loads(plan_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("tasks"), list):
            return []
        catalog = _catalog(lang)
        out = []
        for t in data["tasks"]:
            if not isinstance(t, dict) or not t.get("id"):
                continue
            out.append({
                "id": str(t["id"]),
                "progress_item": str(t.get("progress_item") or ""),
                "title": str(t.get("title") or t["id"]),
                "prompt": str(t.get("prompt") or "")[:8000],
            })
            row = out[-1]
            title = _translated(catalog, row, 'title', lang)
            if not title:
                continue
            row['displayTitle'] = title
            # Never show a stale translation after the producer changes instructions.
            entry = catalog['entries'][row['id']]
            templates = catalog.get('instructions')
            template = _text(templates.get(lang), maximum=8000) if isinstance(templates, dict) else None
            if template and entry.get('promptSha256') == hashlib.sha256(row['prompt'].encode()).hexdigest():
                row['displayPrompt'] = (template.replace('{title}', title)
                                        .replace('{report}', _text(entry.get('report')) or '')
                                        .replace('{card}', _text(entry.get('card')) or ''))
        return out
    except (OSError, ValueError, TypeError):
        return []


def _grok_host_status(force=False):
    now = time.monotonic()
    if not force and _PROBE_CACHE["data"] is not None and (now - _PROBE_CACHE["ts"]) < _PROBE_TTL:
        return _PROBE_CACHE["data"]
    probe = grok_wake.probe_peer()
    data = {
        "awake": probe.get("awake"),
        "latencyMs": probe.get("latencyMs"),
        "checkedAt": probe.get("checkedAt"),
    }
    _PROBE_CACHE["ts"] = now
    _PROBE_CACHE["data"] = data
    return data


def _localize_queue_titles(tasks, lang):
    catalog = _catalog(lang)
    aliases = catalog.get('queuedTitles')
    rows = []
    for task in tasks:
        title = task.get('title')
        ident = task.get('id')
        translated = _translated(catalog, task, 'title', lang) if isinstance(ident, str) else None
        if not translated and isinstance(aliases, dict) and isinstance(ident, str):
            alias = aliases.get(ident)
            if isinstance(alias, dict) and alias.get('zh') == title:
                translated = _text(alias.get(lang))
        rows.append({**task, 'displayTitle': translated} if translated else task)
    return rows


def dispatch_status(plan_name=None, lang='zh'):
    """Return live broker queue, worker status, Grok Bot host liveness, Pi Agent state, and plan tasks."""
    plans = _list_plans()
    selected_plan = plan_name if any(p["name"] == plan_name for p in plans) else (
        "full-game-acceptance-plan.json" if any(p["name"] == "full-game-acceptance-plan.json" for p in plans)
        else (plans[0]["name"] if plans else "")
    )
    plan_tasks = _load_plan_tasks(selected_plan, lang) if selected_plan else []
    grok_host = _grok_host_status()
    code_w, worker_data = _broker_request("GET", "/v1/worker")
    if code_w != 200:
        return {
            "ok": True,
            "serviceOnline": False,
            "error": worker_data.get("error", "broker unreachable"),
            "grokHost": grok_host,
            "piAgent": {"running": False, "taskId": None, "taskTitle": "", "startedAt": None},
            "worker": None,
            "pending": 0,
            "running": 0,
            "activeTask": None,
            "tasks": [],
            "plans": plans,
            "selectedPlan": selected_plan,
            "planTasks": plan_tasks,
        }
    code_t, tasks_data = _broker_request("GET", "/v1/tasks?limit=500")
    tasks = _localize_queue_titles(tasks_data.get("tasks", []), lang) if code_t == 200 else []
    workers = worker_data.get("workers", [])
    active_task = next((t for t in tasks if t.get("status") == "running"), None)
    pi_agent = {
        "running": bool(active_task or worker_data.get("running", 0) > 0),
        "taskId": active_task.get("id") if active_task else None,
        "taskTitle": (active_task.get("displayTitle") or active_task.get("title", "")) if active_task else "",
        "startedAt": active_task.get("started_at") if active_task else None,
    }
    return {
        "ok": True,
        "serviceOnline": True,
        "grokHost": grok_host,
        "piAgent": pi_agent,
        "worker": workers[0] if workers else None,
        "pending": worker_data.get("pending", 0),
        "running": worker_data.get("running", 0),
        "activeTask": active_task,
        "tasks": tasks,
        "plans": plans,
        "selectedPlan": selected_plan,
        "planTasks": plan_tasks,
    }


def _safe_public_artifact(value):
    if not isinstance(value, str):
        return None
    s = value.strip()
    if not s or s.startswith("/") or ".." in s or len(s) > 180:
        return None
    return s


def public_snapshot():
    """Sanitized read-only workbench snapshot for public static pages (no prompts, no local paths, no tokens)."""
    doc_res = read()
    disp = dispatch_status()
    safe_tasks = []
    for t in disp.get("tasks") or []:
        if not isinstance(t, dict) or not t.get("id"):
            continue
        arts = [a for a in (_safe_public_artifact(x) for x in (t.get("artifacts") or [])) if a]
        safe_tasks.append({
            "id": str(t["id"])[:96],
            "progress_item": str(t.get("progress_item") or "")[:96],
            "title": _redact(str(t.get("title") or t["id"]))[:160],
            "status": str(t.get("status") or "pending"),
            "verdict": t.get("verdict"),
            "summary": _redact(str(t.get("summary") or ""))[:220],
            "artifacts": arts[:6],
        })
    safe_plan_tasks = [
        {
            "id": str(pt["id"])[:96],
            "progress_item": str(pt.get("progress_item") or "")[:96],
            "title": _redact(str(pt.get("title") or pt["id"]))[:160],
        }
        for pt in (disp.get("planTasks") or [])
        if isinstance(pt, dict) and pt.get("id")
    ]
    # Static pages share one snapshot. Only include translated public fields, never prompts.
    document = doc_res.get('document')
    def add_labels(row, catalog, lang):
        for key in ('title', 'summary'):
            if key in row:
                value = _translated(catalog, row, key, lang)
                if value:
                    row.setdefault('labels', {}).setdefault(lang, {})[key] = _redact(value)
        for key in ('projects', 'phases', 'items'):
            for child in row.get(key, []):
                add_labels(child, catalog, lang)

    for lang in ('en', 'ja'):
        catalog = _catalog(lang)
        if document:
            add_labels(document, catalog, lang)
        for row in safe_plan_tasks:
            add_labels(row, catalog, lang)
    active = disp.get("activeTask")
    safe_active = (
        {"id": str(active["id"])[:96], "title": _redact(str(active.get("title") or ""))[:160]}
        if isinstance(active, dict) and active.get("id")
        else None
    )
    pi = disp.get("piAgent") or {}
    gh = disp.get("grokHost") or {}
    return {
        "document": doc_res.get("document"),
        "dispatch": {
            "serviceOnline": bool(disp.get("serviceOnline")),
            "grokHost": {"awake": gh.get("awake"), "latencyMs": gh.get("latencyMs")},
            "piAgent": {
                "running": bool(pi.get("running")),
                "taskId": str(pi["taskId"])[:96] if pi.get("taskId") else None,
                "taskTitle": _redact(str(pi.get("taskTitle") or ""))[:160],
                "startedAt": pi.get("startedAt"),
            },
            "pending": int(disp.get("pending") or 0),
            "running": int(disp.get("running") or 0),
            "activeTask": safe_active,
            "tasks": safe_tasks,
            "planTasks": safe_plan_tasks,
        },
    }


def _redact(text):
    return _SECRET_RE.sub("[redacted]", text or "")


def dispatch_logs(lines=80):
    """Fetch recent grok-bot worker.log (via Tailscale SSH) and pve broker journal."""
    lines = max(10, min(int(lines or 80), 200))
    cfg = _broker_client_cfg()
    remote_log = ""
    remote_ok = False
    try:
        proc = subprocess.run(
            ["tailscale", "ssh", cfg["ssh_target"], f"tail -n {lines} {cfg['remote_dir']}/worker.log 2>/dev/null || echo '(no worker.log yet)'"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=6,
        )
        if proc.returncode == 0:
            remote_log = _redact(proc.stdout)
            remote_ok = True
        else:
            remote_log = _redact(proc.stderr or "grok-bot offline or unreachable")
    except (subprocess.TimeoutExpired, OSError):
        remote_log = "grok-bot offline (tailscale ssh timeout)"

    broker_log = ""
    try:
        bproc = subprocess.run(
            ["journalctl", "--user", "-u", "task-dispatcher-broker.service", "-n", "25", "--no-pager", "-o", "short-iso"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=4,
        )
        if bproc.returncode == 0:
            broker_log = _redact(bproc.stdout)
    except (subprocess.TimeoutExpired, OSError):
        pass

    return {
        "ok": True,
        "remoteOk": remote_ok,
        "remoteLog": remote_log[-12000:],
        "brokerLog": broker_log[-6000:],
    }


def action(body):
    """Handle workbench playback & task management actions via the local broker."""
    if not isinstance(body, dict):
        return 400, {"ok": False, "error": "bad request"}
    act = body.get("action")
    if act == "wake":
        _PROBE_CACHE["ts"] = 0.0
        code, res = grok_wake.trigger(reason="workbench", message="workbench | manual wake")
        return code, res
    if act == "play":
        plan_name = body.get("plan")
        if not isinstance(plan_name, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,120}\.json", plan_name):
            return 400, {"ok": False, "error": "invalid plan name"}
        plan_path = (PLANS_DIR / plan_name).resolve()
        if not plan_path.is_relative_to(PLANS_DIR.resolve()) or not plan_path.is_file():
            return 404, {"ok": False, "error": "plan not found"}
        try:
            plan = json.loads(plan_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return 400, {"ok": False, "error": "invalid plan json"}
        code, res = _broker_request("POST", "/v1/plans", plan, timeout=10.0)
        if code in (200, 201):
            # If everything in the plan already existed and one is blocked/failed, retry the first failed one.
            if not res.get("submitted"):
                first_failed = next((s["id"] for s in res.get("skipped", []) if s.get("status") == "failed"), None)
                if first_failed:
                    rc, rres = _broker_request("POST", f"/v1/tasks/{first_failed}/retry")
                    return rc, {"ok": rc == 200, "retried": first_failed, **rres}
            return 200, {"ok": True, **res}
        return code, {"ok": False, **res}

    if act == "run_one":
        plan_name = body.get("plan")
        tid = body.get("id")
        if not isinstance(plan_name, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,120}\.json", plan_name):
            return 400, {"ok": False, "error": "invalid plan name"}
        if not isinstance(tid, str) or not _TASK_ID.fullmatch(tid):
            return 400, {"ok": False, "error": "invalid task id"}
        plan_path = (PLANS_DIR / plan_name).resolve()
        if not plan_path.is_relative_to(PLANS_DIR.resolve()) or not plan_path.is_file():
            return 404, {"ok": False, "error": "plan not found"}
        try:
            plan = json.loads(plan_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return 400, {"ok": False, "error": "invalid plan json"}
        raw = next((t for t in plan.get("tasks", []) if isinstance(t, dict) and t.get("id") == tid), None)
        if not raw:
            return 404, {"ok": False, "error": "task not in plan"}
        defaults = {k: plan[k] for k in ("type", "workdir", "tools", "lease_seconds", "max_attempts", "require_verdict", "progress_file") if k in plan}
        defaults.setdefault("type", "prompt")
        spec = {**defaults, **raw}
        spec.pop("depends_on", None)
        code, res = _broker_request("POST", "/v1/tasks", spec)
        if code == 400 and "duplicate" in str(res.get("error", "")).lower():
            rc, rres = _broker_request("POST", f"/v1/tasks/{tid}/retry")
            return rc, {"ok": rc == 200, "retried": tid, **rres}
        return code, {"ok": code == 201, **res}

    if act in ("retry", "cancel"):
        tid = body.get("id")
        if not isinstance(tid, str) or not _TASK_ID.fullmatch(tid):
            return 400, {"ok": False, "error": "invalid task id"}
        code, res = _broker_request("POST", f"/v1/tasks/{tid}/{act}")
        return code, {"ok": code == 200, **res}

    if act == "submit":
        spec = {
            "type": body.get("type", "prompt"),
            "title": (body.get("title") or "").strip()[:120],
            "prompt": (body.get("prompt") or "").strip(),
            "workdir": (body.get("workdir") or "mir2ei-test-reports").strip(),
            "tools": body.get("tools") if isinstance(body.get("tools"), list) and body.get("tools") else ["read", "bash", "edit", "write"],
            "lease_seconds": int(body.get("lease_seconds") or 2400),
            "max_attempts": 1,
            "require_verdict": bool(body.get("require_verdict", True)),
        }
        if body.get("progress_item"):
            spec["progress_item"] = body["progress_item"]
            spec["progress_file"] = str(WORKBENCH_PATH)
        code, res = _broker_request("POST", "/v1/tasks", spec)
        return code, {"ok": code == 201, **res}

    return 400, {"ok": False, "error": "unknown action"}
