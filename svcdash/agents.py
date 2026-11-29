import glob, json, os, re, secrets, subprocess, threading, time
from datetime import datetime
from svcdash.i18n import t, DEFAULT_LANG
from svcdash.config import SERVICE_HOME

SERVICE_USER = os.environ.get("SVC_USER") or SERVICE_HOME.name
# ---------------- OMP Goal 状态 ----------------
# 只读扫描 OMP 的 session JSONL 与 tmux pane，不执行任何控制命令。
OMP_SESSION_ROOT = str(SERVICE_HOME / ".omp/agent/sessions")
_omp_cache = {"t": 0.0, "data": None}

def _omp_tail(path, limit=512 * 1024):
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - limit))
            raw = f.read().decode("utf-8", "replace")
        return raw.splitlines()[1:] if size > limit else raw.splitlines()
    except OSError:
        return []

def _omp_tmux_panes():
    panes = []
    try:
        fmt = "#{session_name}|#{window_index}.#{pane_index}|#{pane_current_command}|#{pane_title}|#{pane_current_path}"
        cmd = ["tmux", "list-panes", "-a", "-F", fmt]
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=2).stdout
        if not out.strip() and os.geteuid() == 0:
            out = subprocess.run(["sudo", "-u", SERVICE_USER] + cmd,
                                 capture_output=True, text=True, timeout=2).stdout
        for line in out.splitlines():
            p = line.split("|", 4)
            if len(p) == 5 and (p[2] == "bun" or "omp" in p[3].lower()):
                panes.append({"tmux": f"{p[0]}:{p[1]}", "title": p[3], "cwd": p[4]})
    except (OSError, subprocess.SubprocessError):
        pass
    return panes

def scan_omp():
    now = time.time()
    if _omp_cache["data"] is not None and now - _omp_cache["t"] < 8:
        return _omp_cache["data"]
    panes = _omp_tmux_panes()
    # 只扫 <OMP_SESSION_ROOT>/<workdir>/*.jsonl 一层 —— recursive glob 会把
    # 会话子目录里的附件(如 zdocs goal 的 Maps.jsonl/ProtoS2C.jsonl 等
    # agent 产物)也当 session 读,徒增 IO 且永远解析不出 goal。
    # 会话文件名形如 2026-08-13T22-47-04-284Z_<uuid>.jsonl,据此过滤。
    session_files = []
    for root, dirs, files in os.walk(OMP_SESSION_ROOT):
        if os.path.dirname(root) == OMP_SESSION_ROOT:
            dirs[:] = []  # 不深入会话子目录
        for fn in files:
            if fn.endswith(".jsonl") and re.search(r"_[0-9a-f-]{36}\.jsonl$", fn):
                session_files.append(os.path.join(root, fn))
    results = []
    for path in session_files:
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        goal, last_ts, last_tool = None, mtime, ""
        for raw in _omp_tail(path):
            try:
                event = json.loads(raw)
            except (ValueError, TypeError):
                continue
            if not isinstance(event, dict):
                continue
            ts = event.get("timestamp")
            if ts:
                try:
                    last_ts = max(last_ts, datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp())
                except (ValueError, TypeError, AttributeError):
                    pass
            data = event.get("data")
            if not isinstance(data, dict):
                data = {}
            if event.get("type") == "mode_change" and isinstance(data.get("goal"), dict):
                goal = data["goal"]
            if event.get("type") == "custom" and data.get("toolName"):
                last_tool = str(data["toolName"])
        if not goal:
            continue
        session_id = os.path.basename(path).rsplit("_", 1)[-1][:-6]
        status = str(goal.get("status") or "active").lower()
        if status in ("completed", "complete", "done"):
            health = "completed"
        elif status == "blocked":
            health = "blocked"
        elif now - last_ts > 900:
            health = "idle"
        else:
            health = "running"
        objective = " ".join(str(goal.get("objective") or "").split())
        if len(objective) > 180:
            objective = objective[:180] + "…"
        parent = os.path.basename(os.path.dirname(path))
        folded = re.sub(r"[^a-z0-9]", "", parent.lower())
        matches = [x for x in panes if parent and parent in x["cwd"]]
        if not matches and folded:
            matches = [x for x in panes if folded in re.sub(r"[^a-z0-9]", "", x["cwd"].lower())]
        results.append({
            "id": session_id, "cwd": matches[0]["cwd"] if matches else parent,
            "tmux": matches[0]["tmux"] if matches else "—",
            "pane_title": matches[0]["title"] if matches else "—",
            "goal": objective, "status": status, "health": health,
            "last_activity": datetime.fromtimestamp(last_ts).isoformat(timespec="seconds"),
            "idle_seconds": max(0, int(now - last_ts)), "tool": last_tool or "—",
        })
    results.sort(key=lambda x: (x["health"] not in ("running", "blocked"), x["idle_seconds"]))
    _omp_cache.update({"t": now, "data": results})
    return results


# ---------------- Codex Agent 状态 ----------------
# 进程 + shell_snapshot 会话标识,只读。
CODEX_SNAPSHOT_DIR = str(SERVICE_HOME / ".codex/shell_snapshots")
CODEX_SESSION_ROOT = str(SERVICE_HOME / ".codex/sessions")
_codex_cache = {"t": 0.0, "data": None}


def _codex_session_path(session_id):
    """Find a Codex rollout without exposing the rollout path to the client."""
    if not session_id or not re.fullmatch(r"[0-9a-f-]{36}", session_id):
        return None
    matches = glob.glob(os.path.join(CODEX_SESSION_ROOT, "**", f"*-{session_id}.jsonl"), recursive=True)
    return max(matches, key=os.path.getmtime) if matches else None


def _codex_event_summary(path):
    """Return a privacy-preserving summary of the latest Codex event."""
    latest, lifecycle = None, None
    for raw in _omp_tail(path, 256 * 1024):
        try:
            event = json.loads(raw)
        except (ValueError, TypeError):
            continue
        if not isinstance(event, dict):
            continue
        payload = event.get("payload")
        if not isinstance(payload, dict):
            payload = {}
        etype = event.get("type", "")
        ptype = payload.get("type", "")
        if etype == "event_msg":
            if ptype in ("task_started", "turn_started"):
                lifecycle = "running"
                latest = "task started"
            elif ptype in ("task_complete", "turn_complete", "turn_aborted"):
                lifecycle = "completed" if ptype != "turn_aborted" else "idle"
                latest = ptype.replace("_", " ")
        elif etype == "response_item":
            if ptype == "custom_tool_call":
                latest = f"tool: {payload.get('name') or payload.get('call_id') or '—'}"
            elif ptype == "custom_tool_call_output":
                latest = "tool finished"
            elif ptype == "message" and payload.get("role") == "assistant":
                latest = "assistant response"
            elif ptype == "message" and payload.get("role") == "user":
                latest = "user request"
    return latest or "session activity", lifecycle


def scan_codex():
    now = time.time()
    if _codex_cache["data"] is not None and now - _codex_cache["t"] < 8:
        return _codex_cache["data"]
    agents = []
    process_pids = []
    try:
        out = subprocess.run(["ps", "-eo", "pid,etime,args"], capture_output=True, text=True, timeout=3).stdout
    except Exception:
        return agents
    for line in out.splitlines()[1:]:
        parts = line.split(None, 2)
        if len(parts) < 3:
            continue
        pid, etime, args = parts
        # 只认 native codex 执行体,排除 node wrapper 和 fnm 的壳
        if "codex-linux-x64" not in args:
            continue
        cwd = "—"
        try:
            cwd = os.readlink(f"/proc/{pid}/cwd")
        except OSError:
            pass
        process_pids.append(pid)

    # session_index 是轻量索引，rollout JSONL 提供精确的最近事件。
    index = {}
    try:
        with open(SERVICE_HOME / ".codex/session_index.jsonl", encoding="utf-8") as f:
            for raw in f:
                try:
                    row = json.loads(raw)
                    sid = row.get("id") or row.get("session_id")
                    if sid:
                        index[sid] = row
                except (ValueError, TypeError):
                    continue
    except OSError:
        pass
    for sid, row in index.items():
        path = _codex_session_path(sid)
        if not path:
            continue
        try:
            mtime = os.path.getmtime(path)
        except OSError:
            continue
        last_event, lifecycle = _codex_event_summary(path)
        idle = max(0, int(now - mtime))
        # Codex 没有稳定地把 session id 放进进程命令行；最近更新的 rollout
        # 且存在 native Codex 进程时视为当前活动 session。
        active = bool(process_pids) and idle <= 900
        health = "running" if active else (lifecycle or ("idle" if idle > 900 else "completed"))
        if health not in ("running", "idle", "completed"):
            health = "idle"
        title = str(row.get("thread_name") or "Codex session").strip()
        cwd = "—"
        # session_meta 的 cwd 只读一次，不读取对话正文。
        try:
            with open(path, encoding="utf-8") as f:
                first = json.loads(f.readline())
                cwd = ((first.get("payload") or {}).get("cwd") or "—")
        except (OSError, ValueError, TypeError):
            pass
        agents.append({"agent": "codex", "pid": process_pids[0] if active else "—",
                       "cwd": cwd, "health": health, "session_id": sid,
                       "title": title[:180], "last_event": last_event,
                       "last_activity": datetime.fromtimestamp(mtime).isoformat(timespec="seconds"),
                       "idle_seconds": idle})
    agents.sort(key=lambda x: (x["health"] != "running", x["idle_seconds"]))
    _codex_cache.update({"t": now, "data": agents})
    return agents


# ---------------- TMUX 状态 ----------------
# 全量会话/窗格:会话、窗格、命令、标题、cwd、尺寸、活动状态。
_tmux_cache = {"t": 0.0, "data": None}
_tmux_full_cache = {"t": 0.0, "data": None}
_tmux_lock = threading.Lock()
_tmux_full_lock = threading.Lock()


def _tmux_exec(args, timeout=5):
    """以服务用户跑 tmux 命令(若当前为 root 则通过 sudo -n 降权)。
    返回 (ok: bool, output/err: str)。"""
    cmd = (["sudo", "-n", "-u", SERVICE_USER, "tmux"] if os.geteuid() == 0 else ["tmux"]) + args
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        out = (p.stdout or "").strip()
        err = (p.stderr or "").strip()
        return p.returncode == 0, out if p.returncode == 0 else (err or out)
    except Exception as e:
        return False, str(e)


def _tmux_run(args, timeout=3):
    """以服务用户身份跑 tmux 子命令，返回 stdout 文本。"""
    cmd = (["sudo", "-n", "-u", SERVICE_USER, "tmux"] if os.geteuid() == 0 else ["tmux"]) + args
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout or ""
    except (OSError, subprocess.SubprocessError):
        return ""



def scan_tmux():
    now = time.time()
    if _tmux_cache["data"] is not None and now - _tmux_cache["t"] < 5:
        return _tmux_cache["data"]
    with _tmux_lock:
        now = time.time()
        if _tmux_cache["data"] is not None and now - _tmux_cache["t"] < 5:
            return _tmux_cache["data"]
        return _scan_tmux_do()


def _scan_tmux_do():
    now = time.time()
    panes = []
    act_map = {}
    try:
        w_raw = _tmux_run(["list-windows", "-a", "-F", "#{session_name}|#{window_index}|#{window_activity}"])
        for line in w_raw.splitlines():
            parts = line.split("|")
            if len(parts) >= 3 and parts[2].isdigit():
                act_map[(parts[0], parts[1])] = int(parts[2])
    except Exception:
        pass

    fmt = ("#{session_name}|#{window_index}.#{pane_index}|#{pane_current_command}|"
           "#{pane_title}|#{pane_current_path}|#{pane_width}x#{pane_height}|#{pane_active}|"
           "#{pane_pid}|#{window_index}")
    out = _tmux_run(["list-panes", "-a", "-F", fmt])
    for line in out.splitlines():
        p = line.split("|", 8)
        if len(p) != 9:
            continue
        session, winpane, cmdline, title, path, size, active, pid, win_idx = p
        act_ts = act_map.get((session, win_idx), 0)
        panes.append({
            "session": session, "pane": winpane, "command": cmdline or "—",
            "title": title or "—", "cwd": path or "—", "size": size or "—",
            "active": active == "1", "pid": pid or "—",
            "activity": act_ts,
            "idle_seconds": max(0, int(now - act_ts)) if act_ts else None,
        })
    panes.sort(key=lambda x: (not x["active"], -(x.get("activity") or 0), x["session"], x["pane"]))
    _tmux_cache.update({"t": now, "data": panes})
    return panes


def scan_tmux_full():
    """获取完整的 tmux 会话、窗口与窗格拓扑，包含活跃窗格最新画面与智能体联动信息。"""
    now = time.time()
    if _tmux_full_cache["data"] is not None and now - _tmux_full_cache["t"] < 4:
        return _tmux_full_cache["data"]
    with _tmux_full_lock:
        now = time.time()
        if _tmux_full_cache["data"] is not None and now - _tmux_full_cache["t"] < 4:
            return _tmux_full_cache["data"]
        return _scan_tmux_full_do()


def _scan_tmux_full_do():
    now = time.time()
    s_raw = _tmux_run(["list-sessions", "-F", "#{session_name}|#{session_windows}|#{session_created}|#{session_attached}|#{session_activity}"])
    w_raw = _tmux_run(["list-windows", "-a", "-F", "#{session_name}|#{window_index}|#{window_name}|#{window_active}|#{window_flags}|#{window_panes}"])
    p_raw = _tmux_run(["list-panes", "-a", "-F", "#{session_name}|#{window_index}|#{pane_index}|#{pane_title}|#{pane_current_command}|#{pane_current_path}|#{pane_pid}|#{pane_active}|#{pane_width}x#{pane_height}"])

    # 预加载 watchdog goals 供关联
    wd_goals = {}
    try:
        from svcdash.goals import watchdog_goals, _goal_jsonl_info
        wd = watchdog_goals()
        for gid, g in wd.items():
            sess = g.get("session")
            if sess:
                jpath = g.get("jsonl")
                st, obj = _goal_jsonl_info(jpath) if jpath and os.path.exists(jpath) else (None, "")
                wd_goals[sess] = {
                    "gid": gid,
                    "label": g.get("label") or "",
                    "workdir": g.get("workdir") or "",
                    "status": st or "active",
                    "objective": obj or "",
                    "resume_cmd": f"{SERVICE_HOME / '.bun/bin/omp'} --resume {gid} --auto-approve"
                }
    except Exception:
        pass

    # 组织 panes: key=(session, win_idx)
    panes_map = {}
    all_panes = []
    for ln in p_raw.splitlines():
        parts = ln.split("|", 8)
        if len(parts) == 9:
            s, w, p_idx, title, cmd, cwd, pid, act, sz = parts
            pane_obj = {
                "session": s, "window": int(w) if w.isdigit() else w,
                "pane": f"{w}.{p_idx}",
                "index": int(p_idx) if p_idx.isdigit() else p_idx,
                "title": title or "—",
                "command": cmd or "—",
                "cwd": cwd or "—",
                "pid": pid or "—",
                "active": act == "1",
                "size": sz or "—",
                "preview": []
            }
            panes_map.setdefault((s, w), []).append(pane_obj)
            all_panes.append(pane_obj)

    # 组织 windows: key=session
    wins_map = {}
    for ln in w_raw.splitlines():
        parts = ln.split("|", 5)
        if len(parts) == 6:
            s, w_idx, w_name, w_act, w_flags, w_panes = parts
            w_panes_list = panes_map.get((s, w_idx), [])
            # 抓取活跃 pane 的输出预览
            active_p = next((p for p in w_panes_list if p["active"]), w_panes_list[0] if w_panes_list else None)
            if active_p:
                ref = f"{s}:{w_idx}.{active_p['index']}"
                cap = _tmux_run(["capture-pane", "-p", "-t", ref, "-S", "-30"])
                if cap:
                    active_p["preview"] = [line for line in cap.splitlines() if line.strip()][-12:]

            wins_map.setdefault(s, []).append({
                "index": int(w_idx) if w_idx.isdigit() else w_idx,
                "name": w_name or "—",
                "active": w_act == "1",
                "flags": w_flags or "",
                "panes_count": len(w_panes_list),
                "panes": w_panes_list
            })

    # 组织 sessions
    sessions = []
    attached_count = 0
    agents_count = 0
    panes_total = len(all_panes)

    for ln in s_raw.splitlines():
        parts = ln.split("|", 4)
        if len(parts) == 5:
            s_name, s_wins, s_created, s_attached, s_act = parts
            is_att = s_attached == "1"
            if is_att:
                attached_count += 1
            w_list = wins_map.get(s_name, [])
            w_list.sort(key=lambda x: x["index"])

            created_ts = int(s_created) if s_created.isdigit() else 0
            act_ts = int(s_act) if s_act.isdigit() else 0

            # 主命令与工作目录推断
            main_cmd = "—"
            main_cwd = "—"
            repo_name = ""
            for w in w_list:
                for p in w["panes"]:
                    if p["active"] or main_cmd == "—":
                        main_cmd = p["command"]
                        main_cwd = p["cwd"]
                        if main_cwd and main_cwd != "—":
                            repo_name = os.path.basename(main_cwd.rstrip("/"))

            # 判断是否智能体
            is_agent = (
                s_name in wd_goals or
                s_name.startswith(("npc-", "agent-", "omp-", "codex-")) or
                any(p["command"] in ("omp", "codex", "agy", "bun", "node") for w in w_list for p in w["panes"])
            )
            if is_agent:
                agents_count += 1

            sessions.append({
                "name": s_name,
                "windows_count": len(w_list),
                "windows": w_list,
                "attached": is_att,
                "created": created_ts,
                "created_str": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(created_ts)) if created_ts else "—",
                "created_ago": max(0, int(now - created_ts)) if created_ts else 0,
                "activity": act_ts,
                "activity_ago": max(0, int(now - act_ts)) if act_ts else 0,
                "main_command": main_cmd,
                "main_cwd": main_cwd,
                "repo": repo_name,
                "is_agent": is_agent,
                "goal": wd_goals.get(s_name),
                "attach_cmd": f"tmux a -t {s_name}"
            })

    sessions.sort(key=lambda x: (not x["attached"], not x["is_agent"], -x["activity"]))

    res = {
        "updated": now,
        "summary": {
            "total": len(sessions),
            "attached": attached_count,
            "detached": len(sessions) - attached_count,
            "agents": agents_count,
            "panes_total": panes_total
        },
        "sessions": sessions,
        "panes": all_panes
    }
    _tmux_full_cache.update({"t": now, "data": res})
    return res


# ---------------- Agent 日志 / 实时画面 ----------------
# 点击 agent 标题展开:OMP jsonl 事件时间线 + tmux 窗格 capture-pane。
def _event_text(event, lang=DEFAULT_LANG):
    """把一条 omp session 事件压成可读摘要行,返回 (kind, text)。

    注意: 局部变量禁止命名 t —— 它会遮蔽 i18n 函数 t(lang,key),
    曾导致 /api/agentlog 对 session_exit/compaction 事件 500。
    """
    etype = event.get("type", "")
    ts = event.get("timestamp", "")
    try:
        ts = datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().strftime("%H:%M:%S")
    except (ValueError, AttributeError):
        ts = ""
    data = event.get("data") or {}
    msg = event.get("message") or {}
    role = msg.get("role", "")
    if etype == "message" and role == "assistant":
        parts = []
        content = msg.get("content") or []
        if isinstance(content, str):
            parts.append(content)
        else:
            for c in content:
                if isinstance(c, dict) and c.get("type") == "text":
                    parts.append(c.get("text", ""))
        text = " ".join(str(p) for p in parts if p)
        return ("assistant", f"[{ts}] {text[:160]}")
    if etype == "message" and role == "user":
        text = msg.get("content", "")
        if isinstance(text, list):
            text = " ".join(c.get("text", "") for c in text if isinstance(c, dict) and c.get("type") == "text")
        return ("user", f"[{ts}] → {str(text)[:100]}")
    if etype == "message" and role == "toolResult":
        out = msg.get("output") or msg.get("content") or ""
        if isinstance(out, list):
            out = " ".join(str(c.get("text", "")) for c in out if isinstance(c, dict))
        return ("tool", f"[{ts}] ↩ {str(out)[:90]}")
    if etype == "custom":
        ct = data.get("customType") or event.get("customType") or ""
        if "tool_execution_start" in ct:
            return ("tool", f"[{ts}] tool: {data.get('toolName', '—')}")
        if "tool_execution_end" in ct:
            return ("tool", f"[{ts}] ok: {data.get('toolName', '—')}")
        if "session_exit" in ct:
            return ("exit", f"[{ts}] {t(lang, 'aev_exit', r=data.get('reason', '—'))}")
        if "mode_change" in ct:
            goal = data.get("goal") or {}
            obj = " ".join(str(goal.get("objective") or "").split())
            return ("goal", f"[{ts}] {t(lang, 'aev_goal', o=obj[:120])}")
        return ("evt", f"[{ts}] · {ct}")
    if etype == "compaction":
        return ("goal", f"[{ts}] {t(lang, 'aev_comp', s=str(event.get('summary', ''))[:120])}")
    return ("evt", f"[{ts}] · {etype}") if ts else None


def scan_agent_log(sid, lang=DEFAULT_LANG):
    """OMP session 事件时间线(尾部最近 ~18 条)。"""
    if not sid:
        return []
    path = None
    for p in glob.glob(os.path.join(OMP_SESSION_ROOT, "**", "*.jsonl"), recursive=True):
        if os.path.basename(p).rsplit("_", 1)[-1][:-6] == sid:
            path = p
            break
    if not path:
        path = _codex_session_path(sid)
    if path and path.startswith(CODEX_SESSION_ROOT + os.sep):
        events = []
        for raw in reversed(_omp_tail(path, 512 * 1024)):
            try:
                event = json.loads(raw)
            except (ValueError, TypeError):
                continue
            payload = event.get("payload") or {}
            etype, ptype = event.get("type", ""), payload.get("type", "")
            ts = event.get("timestamp", "")
            try:
                ts = datetime.fromisoformat(ts.replace("Z", "+00:00")).astimezone().strftime("%H:%M:%S")
            except (ValueError, AttributeError):
                ts = ""
            text = None
            if etype == "event_msg" and ptype in ("task_started", "task_complete", "turn_complete", "turn_aborted"):
                text = ptype.replace("_", " ")
            elif etype == "response_item" and ptype == "custom_tool_call":
                text = f"tool: {payload.get('name') or payload.get('call_id') or '—'}"
            elif etype == "response_item" and ptype == "custom_tool_call_output":
                text = "tool finished"
            elif etype == "response_item" and ptype == "message":
                role = payload.get("role")
                text = {"user": "user request", "assistant": "assistant response"}.get(role)
            if text:
                events.append(("codex", f"[{ts}] {text}"))
            if len(events) >= 24:
                break
        return list(reversed(events))
    if not path:
        return []
    events = []
    for raw in reversed(_omp_tail(path)):
        try:
            event = json.loads(raw)
        except (ValueError, TypeError):
            continue
        row = _event_text(event, lang)
        if row and row[0] != "evt":
            events.append(row)
        if len(events) >= 18:
            break
    return list(reversed(events))


def _tmux_capture(tmux_ref):
    """capture-pane 最近 40 行;tmux_ref 形如 zircon:1.1 或 'zircon:1.1'。"""
    if not tmux_ref or tmux_ref == "—":
        return None
    cmd = ["tmux", "capture-pane", "-t", tmux_ref, "-p", "-e"]
    out = ""
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=3).stdout
        if not out.strip() and os.geteuid() == 0:
            out = subprocess.run(["sudo", "-u", SERVICE_USER] + cmd,
                                 capture_output=True, text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    lines = [ln for ln in out.splitlines() if ln.strip()]
    return lines[-40:] if lines else None


def capture_tmux_pane(target, lines=300, ansi=True):
    """抓取指定 tmux 窗格/会话的终端输出。

    target: 形如 session_name, session:win_idx, session:win_idx.pane_idx
    lines: 抓取行数（默认 300，上限 2000）
    ansi: 是否保留终端 ANSI 颜色转义代码
    """
    if not target or not isinstance(target, str):
        return {"ok": False, "msg": "target required"}

    # 安全清洗 target：只允许字母数字、点、冒号、下划线、减号
    target = target.strip()
    if not re.match(r'^[A-Za-z0-9_.:-]+$', target):
        return {"ok": False, "msg": "invalid target"}

    try:
        lines = max(20, min(2000, int(lines)))
    except (ValueError, TypeError):
        lines = 300

    cmd = ["capture-pane", "-t", target, "-p", "-S", f"-{lines}"]
    if ansi:
        cmd.append("-e")

    raw = _tmux_run(cmd, timeout=3)
    if not raw and os.geteuid() == 0:
        # 降级尝试以服务用户运行 tmux
        try:
            full_cmd = ["sudo", "-n", "-u", SERVICE_USER, "tmux"] + cmd
            raw = subprocess.run(full_cmd, capture_output=True, text=True, timeout=3).stdout
        except (OSError, subprocess.SubprocessError):
            raw = ""

    out_lines = raw.splitlines() if raw else []
    return {
        "ok": True,
        "target": target,
        "lines_requested": lines,
        "total_lines": len(out_lines),
        "raw": raw,
        "updated": time.time()
    }


def _tmux_by_cwd(cwd):
    """按 cwd 在全量 tmux 窗格里找 'session:pane'。"""
    if not cwd:
        return None
    for p in scan_tmux():
        if p["cwd"] and (p["cwd"] == cwd or cwd.startswith(p["cwd"])):
            return f'{p["session"]}:{p["pane"]}'
    return None


def tmux_wake_session(session_name: str, pane: str = "", lang=DEFAULT_LANG) -> tuple:
    """智能唤醒 / 推进指定的 Tmux 会话。
    1. 抓取终端末尾输出。
    2. 快速判断是否有常见确认提示（y/n、回车确认、选项选择）。
    3. 调用 Hermes 对当前终端情境进行深度分析并直接注入操作推进。
    返回 (ok: bool, msg: str)。
    """
    if not session_name or not re.match(r"^[a-zA-Z0-9_.-]+$", session_name):
        return False, "invalid session name"

    target = f"{session_name}:{pane}" if (pane and re.match(r"^[0-9.]+$", str(pane))) else session_name

    # 1. 抓取终端末尾 45 行
    capture = _tmux_run(["capture-pane", "-p", "-t", target, "-S", "-45"], timeout=3)
    tail_text = "\n".join([line for line in capture.splitlines() if line.strip()][-30:])

    # 2. 启发式快速推进 (Instant Nudge)
    lower_tail = tail_text.lower()
    if any(k in lower_tail for k in ["[y/n]", "(y/n)", "[y/n]?", "continue? [y/n]", "allow? [y/n]", "approve?"]):
        _tmux_run(["send-keys", "-t", target, "y", "Enter"])
        return True, t(lang, "mm_wake_y")
    elif any(k in lower_tail for k in ["press enter", "press [enter]", "hit enter", "press return"]):
        _tmux_run(["send-keys", "-t", target, "Enter"])
        return True, t(lang, "mm_wake_enter")

    # 3. 关联 Goal 检查：如果退回到了 shell 且有 resume 命令
    if any(prompt in lower_tail[-100:] for prompt in ["$ ", "# ", "❯ ", "> "]):
        try:
            from svcdash.goals import watchdog_goals
            wd = watchdog_goals()
            g_info = wd.get(session_name)
            if g_info and g_info.get("gid"):
                resume_cmd = f"{SERVICE_HOME / '.bun/bin/omp'} --resume {g_info['gid']} --auto-approve"
                _tmux_run(["send-keys", "-t", target, resume_cmd, "Enter"])
                return True, t(lang, "mm_wake_resume")
        except Exception:
            pass

    # 4. 调用 Hermes 进行智能诊断与操作注入
    hermes_bin = str(SERVICE_HOME / ".local/bin/hermes")
    if os.path.exists(hermes_bin):
        prompt = (
            f"目标 tmux 会话 '{target}' 当前疑似卡住、中断或正在等待人类确认/选择。\n"
            f"以下是该会话当前终端的最后输出：\n"
            f"```\n{tail_text}\n```\n\n"
            f"用户原则：\n"
            f"1. 绝不要让人类做选择！如果有选项（如 1/2/3 或多选），优先选第 1 个默认推进选项；如果有不清楚的问题，不要等待人类，先做能做的事情，将疑问记录到工作日志或文档中。\n"
            f"2. 如果终端在等待授权、批准或确认（如 y/n、approve、permission），发送确认让其继续执行。\n"
            f"3. 检查完后，直接通过 shell 命令 tmux send-keys -t '{target}' <按键或命令> Enter 解除阻塞！\n"
            f"最后只输出一行中文简报，说明你执行了什么操作。"
        )
        try:
            # 以服务用户运行 Hermes
            cmd = ["sudo", "-n", "-u", SERVICE_USER, hermes_bin, "-z", prompt]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=8)
            out_lines = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
            summary_msg = out_lines[-1] if out_lines else (proc.stderr.strip()[:100] or t(lang, "mm_wake_hermes", msg="—"))
            return True, f"Hermes: {summary_msg}"  # Hermes 为专有名词, 前缀保留
        except subprocess.TimeoutExpired:
            _tmux_run(["send-keys", "-t", target, "Enter"])
            return True, t(lang, "mm_wake_enter2")
        except Exception as e:
            pass

    # 5. 兜底推进：发送一个 Enter
    _tmux_run(["send-keys", "-t", target, "Enter"])
    return True, t(lang, "mm_wake_enter3")


def tmux_new_session(agent: str = "bash", cwd: str = "", name: str = "", prompt: str = "", lang=DEFAULT_LANG) -> tuple:
    """创建新的 Tmux 会话并启动指定智能体或交互式终端。
    返回 (ok: bool, result: dict or err_msg: str)。"""
    name = (name or "").strip()
    if name:
        if not re.match(r"^[a-zA-Z0-9_.-]+$", name) or len(name) > 40:
            return False, "invalid session name (allowed: a-z, A-Z, 0-9, _, -, .)"
    else:
        name = f"agent-{agent}-{secrets.token_hex(2)}"

    # 检查是否已存在同名 session
    ok, _ = _tmux_exec(["has-session", "-t", name])
    if ok:
        name = f"{name}-{secrets.token_hex(2)}"

    home_dir = str(SERVICE_HOME)
    cwd = (cwd or "").strip()
    if not cwd or cwd == "~":
        cwd = home_dir
    elif cwd.startswith("~/"):
        cwd = os.path.join(home_dir, cwd[2:])
    if not os.path.isdir(cwd):
        cwd = home_dir

    # 创建独立 tmux session
    ok, err = _tmux_exec(["new-session", "-d", "-s", name, "-c", cwd])
    if not ok:
        return False, f"failed to create session: {err}"

    # 构造要执行的智能体命令
    agent = (agent or "bash").lower()
    prompt = (prompt or "").strip()
    cmd = ""
    if agent == "agy":
        cmd = f'agy -i "{prompt}"' if prompt else "agy"
    elif agent == "codex":
        cmd = f'codex "{prompt}"' if prompt else "codex"
    elif agent == "omp":
        cmd = f'omp "{prompt}"' if prompt else "omp"
    elif agent == "opencode":
        cmd = f'opencode run "{prompt}"' if prompt else "opencode"
    elif agent == "bash":
        if prompt:
            cmd = prompt

    if cmd:
        time.sleep(0.15)
        _tmux_exec(["send-keys", "-t", name, cmd, "Enter"])

    _tmux_cache["t"] = 0
    _tmux_full_cache["t"] = 0
    return True, {"session": name, "target": f"{name}:0.0"}


def tmux_kill_session(session_name: str, lang=DEFAULT_LANG) -> tuple:
    """关闭指定的 Tmux 会话。"""
    if not session_name or not re.match(r"^[a-zA-Z0-9_.-]+$", session_name):
        return False, "invalid session name"
    ok, err = _tmux_exec(["kill-session", "-t", session_name])
    _tmux_cache["t"] = 0
    _tmux_full_cache["t"] = 0
    if ok:
        return True, f"session '{session_name}' terminated"
    return False, err or f"failed to terminate session '{session_name}'"


def tmux_send_input(target: str, text: str = "", enter: bool = True, key: str = "", lang=DEFAULT_LANG) -> tuple:
    """向指定的 Tmux 目标 (session 或 session:win.pane) 发送按键或文本输入。"""
    if not target or not re.match(r"^[a-zA-Z0-9_.:-]+$", target):
        return False, "invalid target"

    ALLOWED_KEYS = {
        "C-c", "Enter", "q", "C-d", "C-z", "y", "n", "Escape", "Space", "BSpace",
        "Up", "Down", "Left", "Right"
    }
    if key:
        if key not in ALLOWED_KEYS:
            return False, f"unsupported key: {key}"
        ok, err = _tmux_exec(["send-keys", "-t", target, key])
        _tmux_cache["t"] = 0
        _tmux_full_cache["t"] = 0
        return ok, err or "key sent"

    if text:
        # 使用 -l 进行原生字符写入，避免特殊字符被 tmux 解析
        ok, err = _tmux_exec(["send-keys", "-t", target, "-l", text])
        if enter:
            _tmux_exec(["send-keys", "-t", target, "Enter"])
        _tmux_cache["t"] = 0
        _tmux_full_cache["t"] = 0
        return ok, err or "text sent"

    return False, "no input provided"



