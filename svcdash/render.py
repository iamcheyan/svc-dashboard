import json, os, re, socket, threading, time
from html import escape
from urllib.parse import quote
from svcdash.i18n import t, L10N, DEFAULT_LANG, _apply_t
from svcdash.icons import ICONS, icon, _ICO_PAT
from svcdash.sysinfo import sys_info, fmt_bytes, fmt_uptime
from svcdash.tools import tools_conf
from svcdash.goals import (scan_goals, merge_events, parse_watchdog_events,
                           parse_completed_goals, TOOL_LINKS, fmt_ago)
from svcdash.agents import scan_tmux
from svcdash.repos import parse_repo_commits
from svcdash.procscan import gather
from svcdash.manage import MANAGE_UNITS
from svcdash.config import AUTO_REFRESH_SEC, github_repository

_STATIC_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static")
_icon_files_cache = {"t": 0.0, "files": None}


def icon_files():
    """static/icons 下的文件名清单(30s 缓存), 注入 BOOT.iconFiles 供前端判断图标文件是否存在。"""
    now = time.time()
    if _icon_files_cache["files"] is not None and now - _icon_files_cache["t"] < 30:
        return _icon_files_cache["files"]
    try:
        files = sorted(os.listdir(os.path.join(_STATIC_DIR, "icons")))
    except OSError:
        files = []
    _icon_files_cache["t"] = now
    _icon_files_cache["files"] = files
    return files
# 事件类型 -> (图标, 语义色 class, i18n key)。前端 EV_META 与此同构。
KIND_META = {
    "complete": ("ok", "t-green", "evk_complete"),
    "recover": ("up", "t-green", "evk_recover"),
    "restart": ("retry", "t-red", "evk_restart"),
    "nudge": ("bell", "t-warn", "evk_nudge"),
    "pause": ("pause", "t-warn", "evk_pause"),
    "reclaim": ("trash", "t-green", "evk_reclaim"),
    "cleanup": ("trash", "t-green", "evk_cleanup"),
    "commit": ("branch", "t-green", "evk_commit"),
}
def render_sysbar(s, lang=DEFAULT_LANG):
    """系统信息卡片条(打开页面时渲染一次,手动刷新才更新)。"""
    loadavg = " / ".join(f"{x:.2f}" for x in s["loadavg"]) if s.get("loadavg") else "—"
    cpu = f'{s["cpu_usage"]}% · {s["cpu_count"]} {t(lang, "unit_core")}'
    mem = s.get("mem") or {}
    mem_txt = f'{fmt_bytes(mem.get("used"))} / {fmt_bytes(mem.get("total"))} ({mem.get("percent", 0)}%)'
    disk = s.get("disk") or {}
    disk_txt = f'{fmt_bytes(disk.get("used"))} / {fmt_bytes(disk.get("total"))} ({disk.get("percent", 0)}%)'
    # P1-2: 指标值状态色(>90 红 / ≥75 黄, 与 renderHealth 阈值同风格); load/up 非百分比不上色
    def _zone(pct):
        try:
            pct = float(pct)
        except (TypeError, ValueError):
            return ""
        return " bad" if pct > 90 else " warn" if pct >= 75 else ""

    cards = [
        ("load", t(lang, "sys_load"), loadavg, ""),
        ("cpu", "CPU", cpu, _zone(s.get("cpu_usage"))),
        ("mem", t(lang, "sys_mem"), mem_txt, _zone(mem.get("percent", 0))),
        ("disk", t(lang, "sys_disk"), disk_txt, _zone(disk.get("percent", 0))),
        ("up", t(lang, "sys_up"), fmt_uptime(s.get("uptime"), lang), ""),
    ]
    # data-k: 手机端双击手势定位(负载卡双击→Goal页, 磁盘卡双击→展开top进程)
    k_ico = {"load": "load", "cpu": "cpu", "mem": "mem", "disk": "disk", "up": "clock"}
    return '<div class="sysbar" id="sysbar">' + "".join(
        f'<div class="stat" data-k="{k}"><div class="label">'
        f'<span class="lb-ico">{icon(k_ico.get(k, "dot"), 13)}</span>{lbl}</div>'
        f'<div class="value{cls}">{val}</div></div>' for k, lbl, val, cls in cards) + "</div>"
BADGE = {
    "docker": "badge-docker",
    "systemd": "badge-systemd",
    "direct": "badge-direct",
}
def _tmux_summary_html(lang=DEFAULT_LANG):
    """Public-to-the-live-dashboard counts only; pane output requires login."""
    panes = scan_tmux()
    sessions = {p.get("session") for p in panes if p.get("session")}
    return (f'<div class="tmux-goals-meta">'
            f'{t(lang, "tmux_total_sessions")}: {len(sessions)} · {t(lang, "tmux_total_panes")}: {len(panes)}</div>')


def render_goal_cards(cards, lang=DEFAULT_LANG):
    """Goal 进度卡片 + 全量 tmux session 概要 + 已完成折叠区。"""
    # light -> (icon 名, 语义色 class, 状态文案 i18n key); SVG 图标颜色走 CSS 变量
    light = {"active": ("dot", "t-green", "g_active"), "paused": ("pause", "t-warn", "g_paused"),
             "retry": ("retry", "t-orange", "g_retry"), "done": ("ok", "t-green", "g_done"),
             "lost": ("warn", "t-red", "g_lost")}
    out = []
    for c in cards:
        ico_name, ico_cls, key = light.get(c["light"], ("warn", "t-red", "g_lost"))
        glight = f'<span class="glight {ico_cls}">{icon(ico_name, 13)}</span>'
        # 手机端: 状态灯+名称+最近活动 常显;上下文/API重试/进度 收进 .gextra(点标题展开)
        extra, idle_row = [], ""
        if c["ctx_raw"]:
            cls = {"warn": "gtx warn", "stop": "gtx stop"}.get(c["ctx_level"], "gtx")
            note = {"warn": t(lang, "g_ctx_high"), "stop": t(lang, "g_ctx_stop")}.get(c["ctx_level"], "")
            extra.append(f'<div class="grow"><span>{t(lang, "g_ctx")}</span>'
                         f'<span class="{cls}">{c["ctx_raw"]}{" · " + note if note else ""}</span></div>')
        else:
            extra.append(f'<div class="grow"><span>{t(lang, "g_ctx")}</span>'
                         f'<span class="gtx">—</span></div>')
        if c["retry"]:
            extra.append(f'<div class="grow"><span>API</span>'
                         f'<span class="gretry">{t(lang, "g_retrying", n=c["retry"])}</span></div>')
        else:
            extra.append(f'<div class="grow"><span>API</span><span class="gtx">—</span></div>')
        if c["idle_sec"] is not None:
            ago = fmt_ago(c["idle_sec"], lang)
            stall = f' · {t(lang, "g_stalled")}' if c["stalled"] else ""
            idle_row = (f'<div class="grow"><span>{t(lang, "g_last")}</span>'
                        f'<span class="{"gstalled" if c["stalled"] else "gidle"}">{ago}{stall}</span></div>')
        else:
            idle_row = (f'<div class="grow"><span>{t(lang, "g_last")}</span>'
                        f'<span class="gidle">—</span></div>')
        if c["progress"]:
            prog = "<br>".join(escape(x) for x in c["progress"])
            extra.append(f'<div class="gprog">{prog}</div>')
        more = (f'<span class="gmore" title="{t(lang, "g_detail")}">{icon("chev", 12)}</span>') if extra else ""
        detail = (f'<span class="g-detail-btn" role="button" tabindex="0" '
                  f'data-gid="{escape(c["gid"], quote=True)}" '
                  f'data-session="{escape(c["session"], quote=True)}">'
                  f'{icon("doc", 12)} {t(lang, "g_view_detail")}</span>')
        head = (f'<div class="ghead">{glight}'
                f'<span class="gname">{escape(c["name"])}</span>'
                f'<span class="gstate">{t(lang, key)}</span>{more}{detail}</div>')
        if c["label"] and c["label"] != c["name"]:
            head += f'<div class="gsub">{escape(c["label"][:60])}</div>'
        elif c["objective"]:
            head += f'<div class="gsub">{escape(c["objective"])}</div>'
        inner = head + idle_row
        if extra:
            inner += f'<div class="gextra">{"".join(extra)}</div>'
        # 恒定行集: footer 无条件渲染(缺 resume 显 —, 底边 margin-top:auto 对齐);
        # paused/lost 卡额外给"标记忽略"处置(前端接 ignoredSet, key 与 goalAlerts 一致)
        foot = ['<div class="gfoot">']
        if c["resume_cmd"]:
            foot.append(f'<button class="g-resume-btn" type="button" '
                        f'data-resume-cmd="{escape(c["resume_cmd"], quote=True)}">'
                        f'{icon("play", 12)} {t(lang, "g_resume_run")}</button>')
            foot.append(f'<span class="gcopy" role="button" tabindex="0" '
                        f'data-cmd="{escape(c["resume_cmd"], quote=True)}">{icon("copy", 13)} {t(lang, "g_copy")}</span>')
        else:
            foot.append('<span class="gfoot-none">—</span>')
        if c["light"] in ("paused", "lost"):
            ign_key = f'{c["light"]}|{c["gid"] or c["session"] or c["name"]}'
            foot.append(f'<span class="g-ignore-btn" role="button" tabindex="0" '
                        f'data-ign-key="{escape(ign_key, quote=True)}">{t(lang, "g_ignore")}</span>')
        foot.append("</div>")
        inner += "".join(foot)
        # 复制 resume 命令 = 卡片内显式 .gcopy 按钮(无滑扫手势)
        out.append(f'<div class="gcard" data-light="{c["light"]}">{inner}</div>')
    body = "".join(out) if out else (
        f'<div class="empty-state"><span class="es-ico">{icon("gauge", 44)}</span>'
        f'<span class="es-title">{escape(t(lang, "g_none"))}</span>'
        f'<span class="es-sub">{t(lang, "es_sub")}</span></div>')
    completed = parse_completed_goals()
    fold = ""
    if completed:
        items = "".join(
            f'<div class="gdone-row"><span class="evt-ts">{escape(c["time"][5:16])}</span>'
            f'<span class="gdone-name">{escape(c["label"] or c["gid"][:8])}</span>'
            f'<span class="gsub">{escape(c["transcript"][:44])}</span></div>'
            for c in completed)
        fold = (f'<details class="gdone"><summary><span class="t-green">{icon("ok", 13)}</span> '
                f'{t(lang, "g_done_fold", n=len(completed))}</summary>'
                f'{items}</details>')
    hidden = " hidden" if not out and not completed else ""
    return (f'<div class="gpanel" id="goals"{hidden}><h2 class="title-with-icon">{icon("target")} {t(lang, "g_panel")} '
            f'<span class="ghint">{t(lang, "g_hint")}</span></h2>'
            f'<div class="gcards">{body}</div>{fold}'
            f'<h3 class="tmux-goals-title title-with-icon">{icon("term", 15)} tmux</h3>{_tmux_summary_html(lang)}</div>')
def render_toolchips(entries, host_header, lang=DEFAULT_LANG):
    """快捷工具入口 chips: 端口存活才显示,点击直达。"""
    ports = {e["port"] for e in entries if not e.get("paused")}   # 暂停/冻结的服务不出现在快捷入口
    hostname = (host_header or "").split(":")[0] or socket.gethostname()
    chips = "".join(
        f'<a class="chip tchip" href="http://{escape(hostname)}:{port}/" target="_blank" rel="noopener">'
        f'{name} :{port} {icon("ext", 11)}</a>'
        for name, port in TOOL_LINKS if port in ports)
    hidden = " hidden" if not chips else ""
    return f'<div class="filters toolchips" id="toolchips"{hidden}>{chips}</div>'
def render_events(events, lang=DEFAULT_LANG):
    """最近事件: watchdog 动作 + 完成台账,合并时间倒序。"""
    rows = []
    today = time.strftime("%Y-%m-%d")
    for e in events:
        try:
            ts_str = e["time"]
            show = ts_str[11:16] if ts_str[:10] == today else ts_str[5:16]
        except Exception:
            show = "—"
        ico_name, ico_cls, key = KIND_META.get(e["kind"], ("", "", "ev_other"))
        ico_html = (f'<span class="evt-ico {ico_cls}">{icon(ico_name, 13)}</span>'
                    if ico_name else "")
        label = t(lang, key)
        rows.append(f'<div class="evt-row"><span class="evt-ts">{escape(show)}</span>'
                    f'<span class="evt-name">[{escape(e["name"])}]</span>'
                    f'{ico_html}'
                    f'<span class="evt-txt">{escape(label)} {escape(e["text"][:110])}</span></div>')
    body = "".join(rows) if rows else f'<div class="gempty">{t(lang, "ev_none")}</div>'
    hidden = " hidden" if not rows else ""
    return (f'<div class="gpanel" id="events"{hidden}><h2 class="title-with-icon">{icon("activity")} {t(lang, "ev_title")} '
            f'<span class="ghint">{t(lang, "ev_hint")}</span></h2>{body}</div>')
_frag_cache = {}                 # (frag, lang) -> (ts, html); 只在锁内读写
PAGE_CACHE_SEC = 5               # fragment 缓存 TTL(原字面量抽常量; 重构时漏定义致 NameError)
_frag_locks = {}                 # (frag, lang) -> per-key Lock: 渲染不占全局锁
_frag_lock = threading.Lock()    # 仅保护上面两个 dict 本身

_SHELL_TPL = None
_SHELL_TPL_MTIME = None
_SHELL_TPL_LOCK = threading.Lock()
_SHELL_LITE = {}   # (lang, dynamic_auth) -> lite 壳(含 {{BOOT_JSON}} 占位)

def _shell_tpl():
    global _SHELL_TPL, _SHELL_TPL_MTIME
    path = os.path.join(_STATIC_DIR, "index.html")
    try:
        mtime = os.stat(path).st_mtime_ns
    except OSError:
        mtime = None
    if _SHELL_TPL is None or (mtime is not None and mtime != _SHELL_TPL_MTIME):
        with _SHELL_TPL_LOCK:
            if _SHELL_TPL is None or (mtime is not None and mtime != _SHELL_TPL_MTIME):
                with open(path, encoding="utf-8") as f:
                    _SHELL_TPL = f.read()
                _SHELL_TPL_MTIME = mtime
                _SHELL_LITE.clear()
    return _SHELL_TPL

def _lite_sysbar(lang):
    return '<div class="sysbar" id="sysbar">' + "".join(
        f'<div class="stat" data-k="{k}"><div class="label">{t(lang, key)}</div><div class="value">—</div></div>'
        for k, key in (("load", "sys_load"), ("cpu", "sys_cpu"), ("mem", "sys_mem"),
                       ("disk", "sys_disk"), ("up", "sys_up"))) + '</div>'

_LITE_TMUX = (
    '<div class="gpanel" id="tmux-panel">'
    '<div class="page-head tmux-header">'
    '<div class="page-head-main"><h2 class="title-with-icon">{{ICO:ok:16}} {{T:tmux_page_title}}</h2>'
    '<span class="page-hint">{{T:tmux_page_hint}}</span></div>'
    '<div class="page-head-actions tmux-header-actions">'
    '<button class="btn-ts-action" id="btn-th-refresh-all" type="button" title="刷新">'
    '{{ICO:refresh:13}} <span>刷新</span>'
    '</button>'
    '</div>'
    '</div>'
    '<nav class="page-subnav" id="tmux-subnav" aria-label="子视图">'
    '<button class="page-subnav-btn active" data-ttab="tasks" type="button">{{ICO:bot:13}} {{T:ci_tab}} <span id="n-ttab-tasks" class="th-tab-badge"></span></button>'
    '<button class="page-subnav-btn" data-ttab="sessions" type="button">{{ICO:term:13}} {{T:tmux_tab_sessions}} <span id="n-ttab-sessions" class="th-tab-badge"></span></button>'
    '</nav>'
    '<div id="tmux-view-tasks" class="tmux-view-tab"><div class="th-split">'
    '<div class="th-col-list"><div id="th-tasks" class="th-pane"></div></div>'
    '<div class="th-col-detail"><div id="th-detail" class="th-pane"></div></div>'
    '</div></div>'
    '<div id="tmux-view-sessions" class="tmux-view-tab" hidden>'
    '<div class="tmux-summary-stats" id="tmux-stats"></div>'
    '<div class="filters tmux-filters" id="tmux-filters">'
    '<span class="chip active" data-tf="all" role="button" tabindex="0">{{T:act_all}} <span id="n-tf-all"></span></span>'
    '<span class="chip" data-tf="agent" role="button" tabindex="0">{{ICO:bot:13}} {{T:tmux_filter_agent}} <span id="n-tf-agent"></span></span>'
    '<span class="chip" data-tf="resumable" role="button" tabindex="0">{{ICO:target:13}} {{T:tmux_filter_resumable}} <span id="n-tf-resumable"></span></span>'
    '<span class="chip" data-tf="standalone" role="button" tabindex="0">{{ICO:cpu:13}} {{T:tmux_filter_standalone}} <span id="n-tf-standalone"></span></span>'
    '<span class="chip" data-tf="attached" role="button" tabindex="0">{{T:tmux_filter_attached}} <span id="n-tf-attached"></span></span>'
    '<span class="chip" data-tf="detached" role="button" tabindex="0">{{T:tmux_filter_detached}} <span id="n-tf-detached"></span></span>'
    '</div>'
    '<div id="tmux-body"><div class="gempty">{{T:a_loading}}</div></div>'
    '</div>'
    '</div>'
)
_LITE_GOALS = _LITE_TMUX
_LITE_EVENTS = ('<div class="gpanel" id="events"><h2 class="title-with-icon">{{ICO:activity:16}} {{T:ev_title}} <span class="ghint">{{T:ev_hint}}</span></h2>'
                '<div class="gempty">{{T:a_loading}}</div></div>')


def _svc_rows(entries, lang, host_header, readonly=False):
    rows = []
    for e in entries:
        ip, port = e["ip"], e["port"]
        is_loopback = ip.startswith("127.") or ip == "::1" or ip.startswith("::ffff:127.")
        badge_cls = BADGE.get(e["type"], "badge-direct")
        badge_text = t(lang, "badge_docker") if e["type"] == "docker" else t(lang, "badge_direct")
        detail = ""
        if e.get("is_self"):
            badge_text, badge_cls = t(lang, "badge_self"), "badge-self"
        elif e.get("paused"):
            badge_text, badge_cls = t(lang, "badge_paused"), "badge-paused"
        elif e.get("docker_proxy"):
            badge_text = t(lang, "badge_proxy")
        elif e["type"] == "docker" and e.get("container_id"):
            detail = f'<span class="detail" title="{t(lang, "detail_cid")}">{escape(e["container_id"])}</span>'
        elif e["type"] == "systemd" and e.get("unit"):
            detail = f'<span class="detail" title="{t(lang, "detail_unit")}">{escape(e["unit"])}</span>'
        cmd = escape(e["cmdline"] or "—")
        cwd = escape(e["cwd"] or "—")
        pids = ", ".join(str(p) for p in e.get("pids") or ["?"])
        hostname = host_header.split(":")[0]
        if is_loopback:
            link = f"http://127.0.0.1:{port}/"
            loop = f'<span class="local">{t(lang, "loopback")}</span>'
        else:
            link = f"http://{hostname}:{port}/"
            loop = ""
        man = next((u for u in MANAGE_UNITS
                    if u["kind"] == "proc" and u["port"] == port), None)
        ctl_btn = ""
        if man:
            ctl_btn = (f'<span class="cmd-ctl"><span class="ctl-btn" data-ctl="{man["id"]}" data-port="{port}" '
                       f'role="button" tabindex="0" aria-disabled="true">…</span></span>')
        import json as _json
        det = _json.dumps({"name": e["name"], "port": port, "ip": ip,
                           "cmd": e["cmdline"] or "", "cwd": e["cwd"] or "",
                           "pids": e.get("pids") or []}, ensure_ascii=False)
        det_enc = escape(quote(det, safe=""), quote=True)
        detail_btn = "" if readonly else (
            f'<span class="svc-detail" role="button" tabindex="0" data-detail="{det_enc}" '
            f'title="{t(lang, "svc_detail")}">{t(lang, "svc_detail")}</span>')
        cmd_cell = f'<div class="cmd-cell"><span class="cmd-text">{cmd}</span>{detail_btn}{ctl_btn}</div>'
        cwd_cell = f'<div class="cmd-cell"><span class="cmd-text">{cwd}</span>{detail_btn}</div>'
        rows.append(
            f'<tr>'
            f'<td class="name"><span class="svc">{escape(e["name"])}</span>'
            f'<span class="badge {badge_cls}">{badge_text}</span>{detail}</td>'
            f'<td class="port" data-label="{t(lang, "th_port")}"><a href="{link}" target="_blank" rel="noopener">{port}</a></td>'
            f'<td class="addr" data-label="{t(lang, "th_addr")}">{escape(ip)} {loop}</td>'
            f'<td class="pid" data-label="PID">{pids}</td>'
            f'<td class="cmd" data-label="{t(lang, "th_cmd")}">{cmd_cell}</td>'
            f'<td class="cwd" data-label="{t(lang, "th_cwd")}">{cwd_cell}</td>'
            f'</tr>')
    return "\n".join(rows)


def _render_shell_core(host_header, entries, updated_ts, lang, sysdata, *, dynamic_auth=False, public_only=False):
    """渲染壳(lite 或 full), 填充除 {{BOOT_JSON}} 外所有占位; lite 按语言永久缓存。"""
    lite = not entries
    cache_key = (lang, dynamic_auth, public_only)
    if lite:
        _shell_tpl()
        cached = _SHELL_LITE.get(cache_key)
        if cached is not None:
            return cached
    hostname = "GitHub" if public_only else socket.gethostname()
    if lite:
        sysbar = _lite_sysbar(lang)
        table = ""
        toolchips = ""
        goals_panel = _LITE_GOALS
        events_panel = ""
    else:
        if sysdata is None:
            sysdata = sys_info()
        sysbar = render_sysbar(sysdata, lang)
        table = _svc_rows(entries, lang, host_header)
        toolchips = render_toolchips(entries, host_header, lang)
        goals_panel = render_goal_cards(scan_goals(), lang)
        events_panel = ""
    owner, repository = github_repository()
    entry = (
        '<button class="h-login-btn" id="h-login-btn" type="button" aria-label="{{T:btn_login}}">{{ICO:lock:16}}<span>{{T:btn_login}}</span></button>'
        if dynamic_auth else
        f'<a class="h-login-btn h-repo-link" href="https://github.com/{owner}/{repository}" target="_blank" rel="noopener noreferrer" aria-label="GitHub" title="GitHub">{{{{ICO:github:16}}}}<span>GitHub</span></a>'
    )
    owner, repository = github_repository()
    template = (_shell_tpl().replace("{{HEADER_ENTRY}}", entry)
                .replace("{{GITHUB_OWNER_URL}}", f"https://github.com/{owner}")
                .replace("{{GITHUB_REPO_URL}}", f"https://github.com/{owner}/{repository}"))
    body = (template
            .replace("{{LANG}}", lang)
            .replace("{{HOSTNAME}}", escape(hostname))
            .replace("{{SYSBAR}}", sysbar)
            .replace("{{TOOLCHIPS}}", toolchips)
            .replace("{{GOALS_PANEL}}", goals_panel)
            .replace("{{EVENTS_PANEL}}", "")
            .replace("{{UPDATED}}", time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(updated_ts)))
            .replace("{{COUNT}}", str(len(entries)))
            .replace("<!--TABLE-->", table))
    body = _ICO_PAT.sub(lambda m: icon(m.group(1), int(m.group(2) or 16)), body)
    body = _apply_t(body, lang)
    if lite:
        _SHELL_LITE[cache_key] = body
    return body


def render_html(host_header, entries, updated_ts, lang=DEFAULT_LANG, sysdata=None, ts_mode=False):
    body = _render_shell_core(host_header, entries, updated_ts, lang, sysdata, dynamic_auth=True)
    boot = {"auto": AUTO_REFRESH_SEC, "lang": lang, "tsMode": bool(ts_mode),
            "githubRepo": "/".join(github_repository()),
            "t": L10N.get(lang, L10N[DEFAULT_LANG]),
            "icons": ICONS,
            "iconFiles": icon_files(),
            "tl": tools_conf()}
    return body.replace("{{BOOT_JSON}}", json.dumps(boot, ensure_ascii=False), 1)


def render_console(lang, expires):
    """Independent dynamic-only workspace. No dashboard script or public data export."""
    host = escape(socket.gethostname())
    tabs = (("overview", "tab_home", "gauge"), ("services", "cx_services_title", "server"), ("manage", "cx_manage", "tool"),
            ("network", "cx_network", "network"), ("cron", "cx_cron", "clock"),
            ("logs", "cx_logs", "doc"), ("ollama", "Ollama", "box"),
            ("cindy", "Cindy", "bot"), ("hermes", "Hermes", "bolt"))
    nav = ''.join(f'<button type="button" class="page-subnav-btn" data-panel="{panel}" aria-controls="console-content">'
                  f'{icon(glyph, 16)}<span>{escape(t(lang, label) if label.startswith("cx_") or label == "tab_home" else label)}</span></button>'
                  for panel, label, glyph in tabs)
    translations = {k: v for k, v in L10N.get(lang, L10N[DEFAULT_LANG]).items()
                    if k.startswith("cx_") or k in ("auth_required", "auth_logout", "refresh", "m_cancel", "m_ok", "a_loading")}
    boot = json.dumps({"lang": lang, "expiresAt": expires, "t": translations, "headingIcons": {key: icon(key, 15) for key in ('box', 'server', 'gauge', 'tool', 'network', 'clock', 'doc', 'spark', 'bot', 'bolt', 'activity', 'monitor', 'devices', 'cpu', 'checklist')}}, ensure_ascii=False).replace("<", "\\u003c")
    return _apply_t(f'''<!doctype html>
<html lang="{lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Mikata · {{{{T:auth_console}}}}</title><link rel="stylesheet" href="/static/app.css?v=0"><link rel="stylesheet" href="/static/console.css?v=0">
<script>try{{const theme=localStorage.getItem("svc-theme"); if(theme==="light"||theme==="dark")document.documentElement.dataset.theme=theme;}}catch(_){{}}</script></head>
<body class="console-page"><main class="console-main">
  <div class="console-top"><a class="console-back" href="/?lang={lang}">{icon("back", 14)} {{{{T:aria_back_home}}}}</a><span class="console-host">{host}</span></div>
  <section class="gpanel console-panel" aria-labelledby="console-title">
    <div class="cx-masthead"><h2 id="console-title" class="title-with-icon">{icon('console')} {{{{T:auth_console}}}}</h2>
      <div class="cx-mast-actions"><div class="console-session"><span>{icon("lock", 14)} {{{{T:console_session}}}}</span><span>{{{{T:console_expiry}}}} <time id="console-expiry"></time></span></div><button id="console-logout" class="btn" type="button">{{{{T:auth_logout}}}}</button></div>
    </div>
    <div id="console-device-head"></div>
    <div class="cx-workspace">
      <nav hidden class="console-nav" aria-label="{{{{T:auth_console}}}}">{nav}</nav>
      <div class="cx-workspace-body">
        <div class="cx-overview-grid"><section id="console-overview" class="cx-overview" aria-label="{{{{T:cx_overview}}}}" hidden></section></div>
        <p id="console-status" role="status" hidden></p>
        <section id="console-maintenance" class="cx-overview" aria-live="polite" hidden></section>
        <section id="console-content" aria-busy="true"></section>
      </div>
    </div>
  </section>
</main>
<div class="ui-modal" id="console-confirm" hidden><section class="ui-dialog" role="dialog" aria-modal="true" aria-labelledby="console-confirm-title">
<h2 id="console-confirm-title" class="ui-dialog-title title-with-icon">{icon('check', 15)} {{{{T:cx_confirm}}}}</h2><p id="console-confirm-text"></p>
<div class="ui-dialog-actions"><button class="ui-action" id="console-cancel" type="button">{{{{T:m_cancel}}}}</button><button class="ui-action primary" id="console-apply" type="button">{{{{T:m_ok}}}}</button></div>
</section></div>
<script>window.CONSOLE_BOOT={boot};</script><script src="/static/console.js?v=0" defer></script></body></html>''', lang)


def render_fragment(frag, lang, host_header, ts_mode=False):
    """?p=goals|events|toolchips -> HTML 片段(5s 缓存); 未知返回 None。
    锁策略: 缓存命中只碰全局锁(快); 未命中按 key 取专属锁渲染——重渲染
    (scan_goals/gather 可达秒级)不再阻塞其他 frag/lang 的并发请求。"""
    key = (frag, lang)
    with _frag_lock:
        ent = _frag_cache.get(key)
        klock = _frag_locks.setdefault(key, threading.Lock())
    now = time.time()
    if ent and now - ent[0] < PAGE_CACHE_SEC:
        return ent[1]
    with klock:   # 同 key 并发只渲染一次; 不同 key 完全并行
        with _frag_lock:
            ent = _frag_cache.get(key)
        if ent and time.time() - ent[0] < PAGE_CACHE_SEC:
            return ent[1]
        if frag == "goals":
            html = render_goal_cards(scan_goals(), lang)
        elif frag == "events":
            html = render_events(merge_events(
                parse_watchdog_events(), parse_completed_goals(),
                parse_repo_commits()), lang)
        elif frag == "toolchips":
            html = render_toolchips(gather(lang), host_header, lang)
        else:
            return None
        with _frag_lock:
            _frag_cache[key] = (time.time(), html)
    return html
