#!/usr/bin/env python3
"""svcdash HTTP 处理器: HTTP/1.1 keep-alive + gzip + 静态 ETag/304 + 壳 ETag。
路由与旧版逐端点对齐(golden diff 校验)。"""
import gzip, hashlib, ipaddress, json, os, re, subprocess, time
from http.server import BaseHTTPRequestHandler
from urllib.parse import parse_qs, urlparse

from svcdash import procscan, sysinfo, tasks, manage, agents, goals, repos, tools, render, svcctl, runtimes, taskhub
from svcdash.i18n import t, detect_lang
from svcdash.config import SERVER_VER, SERVICE_HOME
from svcdash import auth

SERVICE_USER = os.environ.get("SVC_USER") or SERVICE_HOME.name
_STATIC_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static")
_STATIC_CACHE = {}   # relpath -> (raw_bytes, gz_bytes, etag)

_PROTECTED_GET = ("/api/pullrequests/nudge", "/api/tmux/capture", "/api/goaldetail", "/api/system-log",
                  "/api/agentctl", "/api/agentdetail", "/api/aicleanup", "/api/th/log", "/api/th/run",                   "/api/console/devices", "/api/console/home-desktop", "/api/console/services", "/api/console/subview", "/api/console/desktop", "/api/console/metrics", "/api/console/ollama", "/api/console/updates",
                  "/api/extensions/local-models", "/api/nas/files", "/api/nas/trash", "/api/nas/trash/status", "/api/nas/download", "/api/workbench", "/api/workbench/dispatch", "/api/workbench/logs")
_AUTH_POST = ("/api/auth/login", "/api/auth/logout")


def _ipv4_network(octets, prefix):
    return ipaddress.ip_network(".".join(map(str, octets)) + f"/{prefix}")


def _cookie_value(header):
    values = []
    for item in header.split(";"):
        key, sep, value = item.strip().partition("=")
        if sep and key == "__Host-svc_session":
            values.append(value)
    if len(values) == 1 and re.fullmatch(r"[A-Za-z0-9_-]{43}", values[0]):
        return values[0]
    return ""

def _load_static(relpath):
    """读静态文件并预压缩; mtime 变化自动重载(开发免重启); 返回 (raw, gz, etag) 或 None(不存在/越界)。"""
    safe = os.path.normpath(relpath)
    if safe.startswith("..") or os.path.isabs(safe) or ".." in safe.split(os.sep):
        return None
    full = os.path.join(_STATIC_DIR, safe)
    try:
        mtime = os.stat(full).st_mtime
    except OSError:
        return None
    if os.path.realpath(full) != full:   # 防符号链接越界
        return None
    ent = _STATIC_CACHE.get(relpath)
    if ent and ent[3] == mtime:
        return ent
    with open(full, "rb") as f:
        raw = f.read()
    gz = gzip.compress(raw, 6)
    etag = '"' + hashlib.sha1(raw).hexdigest()[:16] + '"'
    ent = (raw, gz, etag, mtime)
    _STATIC_CACHE[relpath] = ent
    return ent


def _stamp_asset_versions(body):
    """把壳里 app.js/app.css 的 ?v= 替换为文件内容 sha1 前 8 位(与 ETag 同源)。
    静态资源 immutable 缓存因此只在内容真变时换 URL —— 手动维护 v= 的失步缺口根治。"""
    for name in ("app.js", "app.css", "magpie-view.js", "console.js"):
        ent = _load_static(name)
        if ent:
            h = ent[2].strip('"')[:8]
            body = re.sub(rf"({re.escape(name)}\?v=)[0-9a-zA-Z]*", rf"\g<1>{h}", body)
    return body

class Handler(BaseHTTPRequestHandler):
    server_version = f"svc-dashboard/{SERVER_VER}"
    protocol_version = "HTTP/1.1"

    def _host(self):
        return self.headers.get("Host") or f"localhost:{self.server.server_address[1]}"

    def _client_ip(self):
        # 仅信任来自 Tailscale 直连 peer 的 XFF; LAN 客户端可伪造 XFF 但不能改变模式/将来鉴权。
        peer = self.client_address[0] if self.client_address else ""
        if self.headers.get("X-Forwarded-For"):
            try:
                if ipaddress.ip_address(peer) in ipaddress.ip_network("100.64.0.0/10"):
                    return self.headers["X-Forwarded-For"].split(",")[0].strip()
            except ValueError:
                pass
        return peer

    def _is_tailscale_client(self):
        try:
            return ipaddress.ip_address(self._client_ip()) in ipaddress.ip_network("100.64.0.0/10")
        except ValueError:
            return False

    def _gz_ok(self):
        ae = self.headers.get("Accept-Encoding", "")
        return "gzip" in ae.lower()

    def _finish(self, code, content_type, body, cache=None, etag=None, extra=None):
        """统一响应: 自动 gzip(Accept-Encoding), Content-Length, ETag/304。"""
        inm = self.headers.get("If-None-Match")
        if etag and inm and etag in inm:
            self.send_response(304)
            self.send_header("ETag", etag)
            if cache:
                self.send_header("Cache-Control", cache)
            for key, value in extra or ():
                self.send_header(key, value)
            self.end_headers()
            return
        raw = body if isinstance(body, (bytes, bytearray)) else body.encode("utf-8")
        headers = [("Content-Type", content_type)]
        if cache:
            headers.append(("Cache-Control", cache))
        if etag:
            headers.append(("ETag", etag))
        if self._gz_ok() and len(raw) > 512:
            payload = gzip.compress(raw, 6)
            headers.append(("Content-Encoding", "gzip"))
            headers.append(("Vary", "Accept-Encoding"))
        else:
            payload = raw
        headers.append(("Content-Length", str(len(payload))))
        if extra:
            headers += extra
        try:
            self.send_response(code)
            for k, v in headers:
                self.send_header(k, v)
            self.end_headers()
            if payload:
                self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _send_json(self, code, obj, extra=None):
        try:
            payload = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        except Exception:
            payload = b'{"ok":false,"msg":"encode error"}'
            code = 500
        self._finish(code, "application/json; charset=utf-8", payload,
                     cache="no-store", extra=extra)

    def _send_html(self, body_str, etag=None):
        self._finish(200, "text/html; charset=utf-8", body_str,
                     cache="no-cache" if etag else "no-store", etag=etag,
                     extra=[("Content-Security-Policy", "frame-ancestors 'none'")])

    def _send_static(self, relpath):
        cache_policy = "no-cache" if relpath.startswith("magpie-native/") else "public, max-age=31536000, immutable"
        ent = _load_static(relpath)
        if not ent:
            self.send_error(404)
            return
        raw, gz, etag, _mtime = ent
        inm = self.headers.get("If-None-Match")
        if inm and etag in inm:
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache_policy)
            self.end_headers()
            return
        if self._gz_ok():
            payload, enc = gz, "gzip"
        else:
            payload, enc = raw, None
        ctype = "text/html; charset=utf-8" if relpath.endswith(".html") else "text/css; charset=utf-8" if relpath.endswith(".css") else (
                "application/javascript; charset=utf-8" if relpath.endswith(".js") else (
                "image/svg+xml" if relpath.endswith(".svg") else (
                "image/webp" if relpath.endswith(".webp") else (
                "image/png" if relpath.endswith(".png") else "application/octet-stream"))))
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", cache_policy)
        self.send_header("ETag", etag)
        if enc:
            self.send_header("Content-Encoding", enc)
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        path = urlparse(self.path).path
        try:
            self._handle_get(path)
        except Exception as e:
            self._send_json(500, {"ok": False, "msg": f"server error: {e}"})

    def _handle_get(self, path):
        private_ok = self._private_peer()
        expires = int(time.time()) + auth.TTL if private_ok else None
        if path == "/api/auth/session":
            self._send_json(200, self._session_state(private_ok, expires))
            return
        if path == "/console":
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            if not private_ok:
                self._send_json(403, {"ok": False, "code": "origin_rejected"})
                return
            self._send_html(_stamp_asset_versions(render.render_console(lang, expires)))
            return
        if (path in _PROTECTED_GET or path.startswith("/api/agentlog")) and not private_ok:
            self._send_json(403, {"ok": False, "code": "origin_rejected"})
            return
        if path in ("/api/console/subview", "/api/console/services", "/api/console/metrics", "/api/console/ollama", "/api/console/updates"):
            from . import console_devices
            identity = (parse_qs(urlparse(self.path).query).get("device") or [None])[0]
            rejected = console_devices.require_local(identity, read_only=True)
            if rejected:
                self._send_json(*rejected)
                return
        if path in ("/", "/index.html"):
            lang = detect_lang(self.headers.get("Accept-Language", ""),
                               urlparse(self.path).query)
            ts_mode = self._is_tailscale_client()
            body = render.render_html(self._host(), [], time.time(), lang,
                                       sysdata={}, ts_mode=ts_mode)
            body = _stamp_asset_versions(body)   # ?v= 注入静态内容哈希, 根治手动维护失步
            etag = '"' + hashlib.sha1(
                (lang + "\x00" + str(ts_mode) + "\x00" + body).encode()).hexdigest()[:16] + '"'
            self._send_html(body, etag=etag)
        elif path.startswith("/static/"):
            self._send_static(path[len("/static/"):])
        elif path == "/api":
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            self._send_json(200, {"updated": time.time(), "services": procscan.gather(lang)})
        elif path == "/api/machines":
            from svcdash import grok_wake, machine_services, machines
            qs = parse_qs(urlparse(self.path).query)
            want_refresh = ((qs.get("refresh") or [""])[0] == "1" and private_ok)
            data = machines.collect(refresh_remote=want_refresh)
            data['serviceLinks'] = machine_services.links()
            data['grokWake'] = grok_wake.status()
            self._send_json(200, data)
        elif path == "/api/workbench":
            from svcdash import workbench
            lang = detect_lang(self.headers.get('Accept-Language', ''), urlparse(self.path).query)
            self._send_json(200, workbench.read(lang))
        elif path == "/api/workbench/dispatch":
            from svcdash import workbench
            qs = parse_qs(urlparse(self.path).query)
            plan = (qs.get("plan") or [""])[0] or None
            lang = detect_lang(self.headers.get('Accept-Language', ''), urlparse(self.path).query)
            self._send_json(200, workbench.dispatch_status(plan, lang))
        elif path == "/api/workbench/logs":
            from svcdash import workbench
            qs = parse_qs(urlparse(self.path).query)
            lines = (qs.get("lines") or ["80"])[0]
            self._send_json(200, workbench.dispatch_logs(lines))
        elif path == "/api/sys/chart":
            self._send_json(200, sysinfo.sys_chart_info())
        elif path == "/api/fragment":
            lang = detect_lang(self.headers.get("Accept-Language", ""),
                               urlparse(self.path).query)
            qs = parse_qs(urlparse(self.path).query)
            frag = (qs.get("p") or [""])[0]
            html = render.render_fragment(frag, lang, self._host(), self._is_tailscale_client())
            if html is None:
                self._send_json(404, {"ok": False, "msg": "unknown fragment"})
            else:
                self._send_html(html)
        elif path == "/api/goaldetail":
            qs = parse_qs(urlparse(self.path).query)
            gid = (qs.get("gid") or [""])[0]
            session = (qs.get("session") or [""])[0]
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            if not gid and not session:
                self._send_json(400, {"ok": False, "msg": t(lang, "mm_gid_required")})
            else:
                self._send_json(200, goals.goal_detail(gid, session, lang))
        elif path == "/api/github/repositories":
            from svcdash.github import github_repositories
            self._send_json(200, github_repositories(force=parse_qs(urlparse(self.path).query).get('refresh') == ['1']))
        elif path == "/api/goals":
            qs = parse_qs(urlparse(self.path).query)
            try:
                lim = max(1, min(200, int((qs.get("limit") or ["24"])[0])))
            except ValueError:
                lim = 24
            self._send_json(200, {"updated": time.time(), "goals": goals.scan_goals(),
                                  "completed": goals.parse_completed_goals(limit=lim),
                                  "events": goals.merge_events(
                                      goals.parse_watchdog_events(limit=min(lim, 80)),
                                      goals.parse_completed_goals(limit=lim),
                                      repos.parse_repo_commits(), limit=lim)})
        elif path == "/api/repos":
            qs = parse_qs(urlparse(self.path).query)
            refresh = (qs.get("refresh") or ["0"])[0] in ("1", "true")
            self._send_json(200, repos.repo_stats(refresh=refresh))
        elif path == "/api/th/health":
            self._send_json(200, taskhub.health())
        elif path == "/api/th/hosts":
            self._send_json(200, taskhub.hosts())
        elif path == "/api/th/issues":
            qs = parse_qs(urlparse(self.path).query)
            mode = (qs.get("mode") or ["open"])[0]
            q = (qs.get("q") or [""])[0]
            self._send_json(200, taskhub.issues(mode=mode, q=q))
        elif path == "/api/th/task":
            try:
                num = int((parse_qs(urlparse(self.path).query).get("number") or [""])[0])
            except ValueError:
                num = 0
            self._send_json(200, taskhub.task(num) if num else {"ok": False, "msg": "missing number"})
        elif path == "/api/th/runs":
            qs = parse_qs(urlparse(self.path).query)
            try:
                lim = max(1, min(200, int((qs.get("limit") or ["40"])[0])))
            except ValueError:
                lim = 40
            self._send_json(200, taskhub.runs(limit=lim))
        elif path == "/api/th/run":
            rid = (parse_qs(urlparse(self.path).query).get("id") or [""])[0]
            self._send_json(200, taskhub.run_detail(rid) if rid else {"ok": False, "msg": "missing id"})
        elif path == "/api/th/log":
            qs = parse_qs(urlparse(self.path).query)
            rid = (qs.get("id") or [""])[0]
            try:
                lines = max(20, min(2000, int((qs.get("lines") or ["300"])[0])))
            except ValueError:
                lines = 300
            self._send_json(200, taskhub.run_log(rid, lines) if rid else {"ok": False, "msg": "missing id"})
        elif path == "/api/tasks":
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            self._send_json(200, {"tasks": tasks.scan_tasks(lang)})
        elif path == "/api/omp":
            self._send_json(200, {"updated": time.time(), "omp": agents.scan_omp(),
                                  "codex": agents.scan_codex()})
        elif path == "/api/tmux":
            data = agents.scan_tmux_full()
            if not expires:
                data = {"updated": data.get("updated"), "summary": data.get("summary", {}),
                        "sessions": [], "panes": []}
            self._send_json(200, data)
        elif path == "/api/tmux/capture":
            qs = parse_qs(urlparse(self.path).query)
            target = (qs.get("target") or [""])[0]
            lines = (qs.get("lines") or ["300"])[0]
            ansi = (qs.get("ansi") or ["1"])[0] in ("1", "true")
            res = agents.capture_tmux_pane(target, lines=lines, ansi=ansi)
            self._send_json(200 if res.get("ok") else 400, res)
        elif path == "/api/manage":
            qs = parse_qs(urlparse(self.path).query)
            uid = (qs.get("unit") or [""])[0]
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            if not uid:
                self._send_json(200, {"units": [
                    {"id": u["id"], "label": manage.unit_label(u, lang), "desc": manage.unit_desc(u, lang)}
                    for u in manage.MANAGE_UNITS]})
            else:
                self._send_json(200, manage.manage_status(uid, lang))
        elif path == "/api/svcctl":
            if expires:
                self._send_json(200, svcctl.status())
            else:
                ports = [{"port": record["port"]} for record in svcctl.load_state()
                         if isinstance(record, dict) and type(record.get("port")) is int]
                self._send_json(200, {"ok": True, "paused": ports})
        elif path == "/api/trajectory":
            qs = parse_qs(urlparse(self.path).query)
            repo = (qs.get("repo") or [""])[0]
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            self._send_json(200, repos.repo_trajectory(repo, lang))
        elif path == "/api/commitdiff":
            qs = parse_qs(urlparse(self.path).query)
            repo = (qs.get("repo") or [""])[0]
            sha = (qs.get("sha") or [""])[0]
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            self._send_json(200, repos.repo_commit_diff(repo, sha, lang=lang))
        elif path.startswith("/api/agentlog"):
            qs = parse_qs(urlparse(self.path).query)
            sid = (qs.get("sid") or [""])[0]
            cwd = (qs.get("cwd") or [""])[0]
            tmx = (qs.get("tmux") or [""])[0]
            if not tmx and cwd:
                tmx = agents._tmux_by_cwd(cwd)
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            self._send_json(200, {"events": agents.scan_agent_log(sid, lang) if sid else [],
                                  "capture": agents._tmux_capture(tmx)})
        elif path == "/api/health":
            self._send_json(200, tools.health_check())
        elif path == "/api/nettest":
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            self._send_json(200, tools.net_test(lang))
        elif path == "/api/agentdetail":
            qs = parse_qs(urlparse(self.path).query)
            agent_id = (qs.get("agent") or [""])[0]
            lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
            if not agent_id:
                self._send_json(400, {"ok": False, "msg": "agent required"})
            else:
                # 实时在线版是私有运维界面，保留本机完整详情；公开静态导出
                # 在 export.py 中单独使用 for_public=True 做严格脱敏。
                self._send_json(200, runtimes.inspect_agent_detail(agent_id, for_public=False, lang=lang))
        elif path == "/api/runtimes":
            # 额度后台刷新(过期 5 分钟且无任务在跑时触发), 本响应返回缓存快照
            if not runtimes.quota_snapshot()["running"]:
                runtimes.refresh_quota()
            data = runtimes.scan_runtimes()
            self._send_json(200, data if expires else {k: v for k, v in data.items() if k != "ctl"})
        elif path == "/api/agentctl":
            self._send_json(200, runtimes.agentctl_status())
        elif path == '/api/extensions':
            from .extensions import public_inventory
            self._send_json(*public_inventory(include_addresses=bool(expires)), extra=[('Vary', 'Cookie')])
        elif path == '/api/extensions/local-models':
            from .local_models import inventory
            self._send_json(*inventory(), extra=[('Vary', 'Cookie')])
        elif path == '/api/nas/files':
            from . import nas_files
            relative = (parse_qs(urlparse(self.path).query).get('path') or [''])[0]
            self._send_json(*nas_files.listing(relative), extra=[('Vary', 'Cookie')])
        elif path == '/api/nas/trash':
            from . import nas_files
            relative = (parse_qs(urlparse(self.path).query).get('path') or [''])[0]
            self._send_json(*nas_files.trash_listing(relative), extra=[('Vary', 'Cookie')])
        elif path == '/api/nas/trash/status':
            from . import nas_files
            self._send_json(*nas_files.cleanup_status(), extra=[('Vary', 'Cookie')])
        elif path == '/api/nas/download':
            from . import nas_files
            query = parse_qs(urlparse(self.path).query)
            relative = (query.get('path') or [''])[0]
            status, file_path = nas_files.download(relative, trash=(query.get('trash') or [''])[0] == '1')
            if not file_path:
                self._send_json(status, {'ok': False, 'code': 'download_unavailable'})
                return
            size = file_path.stat().st_size
            name = file_path.name
            from urllib.parse import quote
            self.send_response(200)
            self.send_header('Content-Type', __import__('mimetypes').guess_type(name)[0] or 'application/octet-stream')
            self.send_header('Content-Length', str(size))
            self.send_header('Content-Disposition', "attachment; filename*=UTF-8''" + quote(name, safe=''))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.end_headers()
            try:
                with file_path.open('rb') as source:
                    while chunk := source.read(1024 * 1024):
                        self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError):
                pass
        elif path == '/api/extensions/library':
            from .extension_library import read
            self._send_json(*read(), extra=[('Vary', 'Cookie')])
        elif path == "/api/console/devices":
            from . import console_devices
            status, payload = console_devices.inventory()
            self._send_json(status, payload)
        elif path == "/api/console/home-desktop":
            from . import console_desktop, console_devices
            status, inventory = console_devices.inventory()
            local = next((d for d in inventory.get('devices', []) if d.get('local')), {}) if status == 200 else {}
            dns = local.get('dns', '')
            if not re.fullmatch(r'[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*\.ts\.net', dns):
                self._send_json(503, {'ok': False, 'code': 'desktop_unavailable'})
                return
            image = console_desktop.preview()
            if image is None:
                self._send_json(503, {'ok': False, 'code': 'desktop_unavailable'})
                return
            self._finish(200, 'image/jpeg', image, cache='no-store', extra=[
                ('X-Tailremote-URL', 'https://' + dns + ':7443/'), ('X-Content-Type-Options', 'nosniff')])
        elif path == "/api/console/desktop":
            from . import console_desktop, console_devices
            identity = (parse_qs(urlparse(self.path).query).get('device') or [None])[0]
            rejected = console_devices.require_local(identity)
            if rejected:
                self._send_json(*rejected)
                return
            image = console_desktop.preview()
            if image is None:
                self._send_json(503, {'ok': False, 'code': 'desktop_unavailable'})
                return
            self._finish(200, 'image/jpeg', image, cache='no-store', extra=[
                ('X-Console-noVNC', console_desktop.novnc_url()), ('X-Content-Type-Options', 'nosniff')])
        elif path == "/api/console/subview":
            from . import console_remote, systemlog
            view = (parse_qs(urlparse(self.path).query).get('view') or [''])[0]
            if identity == console_devices.MAC_NODE and view in ('logs', 'manage', 'network', 'cron'):
                self._send_json(*console_remote.mac_view(view))
            elif view == 'logs':
                if identity == console_remote.NODE:
                    self._send_json(*console_remote.logs())
                else:
                    payload = systemlog.read(lines=60)
                    self._send_json(200, payload) if payload.get('ok') else self._send_json(503, {'ok': False, 'code': 'logs_unavailable'})
            elif view in ('manage', 'network', 'cron'):
                from . import console_inspect
                if identity == console_remote.NODE:
                    status, payload = console_remote.inspect(view)
                else:
                    payload = console_inspect.collect(view)
                    status = 200 if payload.get('ok') else 503
                self._send_json(status, payload)
            else:
                self._send_json(400, {'ok': False, 'code': 'invalid_view'})
        elif path == "/api/console/services":
            from . import console_remote, console_devices
            identity = (parse_qs(urlparse(self.path).query).get('device') or [None])[0]
            rejected = console_devices.require_local(identity, read_only=True)
            if rejected:
                self._send_json(*rejected)
                return
            if identity == console_devices.MAC_NODE:
                self._send_json(*console_remote.mac_view('services'))
                return
            self._send_json(*(console_remote.services() if identity == console_remote.NODE else (200, {'ok': True, 'services': procscan.gather(detect_lang(self.headers.get('Accept-Language',''), urlparse(self.path).query))})))
        elif path == "/api/console/metrics":
            from . import console_metrics, console_remote
            if identity == console_devices.MAC_NODE:
                self._send_json(*console_remote.metrics(mac=True))
            elif identity == console_remote.NODE:
                self._send_json(*console_remote.metrics())
            else:
                try:
                    payload = console_metrics.snapshot()
                except (OSError, ValueError, KeyError, IndexError):
                    self._send_json(503, {"ok": False, "code": "metrics_unavailable"})
                else:
                    self._send_json(200, payload)
        elif path == "/api/console/ollama":
            from . import console_ollama, console_remote
            identity = (parse_qs(urlparse(self.path).query).get("device") or [None])[0]
            if identity == console_devices.MAC_NODE:
                self._send_json(*console_remote.mac_view('ollama'))
                return
            status, payload = console_remote.read("ollama") if identity == console_remote.NODE else console_ollama.inventory()
            self._send_json(status, payload)
        elif path == "/api/console/updates":
            from . import console_updates
            component = (parse_qs(urlparse(self.path).query).get("component") or [""])[0]
            from . import console_remote
            identity = (parse_qs(urlparse(self.path).query).get("device") or [None])[0]
            if identity == console_devices.MAC_NODE:
                self._send_json(*console_remote.mac_view(component) if component in ('cindy', 'hermes') else (400, {'ok': False, 'code': 'invalid_view'}))
                return
            status, payload = (console_remote.read(component) if identity == console_remote.NODE and component in ("cindy", "hermes")
                               else console_updates.status(component))
            self._send_json(status, payload)
        elif path == "/api/models":
            self._send_json(200, runtimes.scan_models())
        elif path == "/api/toolports":
            self._send_json(200, tools.tool_ports_alive())
        elif path == "/api/aicleanup":
            from . import aicleanup
            self._send_json(200, aicleanup.aicleanup_status())
        elif path == "/api/uservice":
            self._send_json(200, {"ok": True, "units": tools.user_services()})
        elif path == "/api/tailscale":
            from . import tailscale
            self._send_json(200, tailscale.get_tailscale_status())
        elif path == "/api/chezmoi/issues":
            from .chezissues import read_snapshot
            self._send_json(200, read_snapshot())
        elif path == "/api/github/contributions":
            from .githubheatmap import read_snapshot
            self._send_json(200, read_snapshot())
        elif path == "/api/system-log":
            from . import systemlog
            qs = parse_qs(urlparse(self.path).query)
            try:
                lines = int((qs.get("lines") or ["200"])[0])
            except ValueError:
                lines = 200
            raw_priority = (qs.get("priority") or [""])[0]
            self._send_json(200, systemlog.read(lines, raw_priority if raw_priority != "" else None))
        elif path == "/api/pullrequests/nudge":
            from .pr_nudge import status
            self._send_json(200, status())
        elif path == "/api/pullrequests":
            from .pullrequests import read_snapshot
            self._send_json(200, read_snapshot())
        elif path == '/api/magpie/update':
            from .magpie_update import status
            self._send_json(200, status())
        elif path == '/api/magpie/home-quotas':
            from .home_quotas import read
            code, payload = read()
            self._send_json(code, payload)
        elif path == '/api/magpie/home-routes':
            from .magpie_native import home_routes
            qs = parse_qs(urlparse(self.path).query, keep_blank_values=True)
            source_values = qs.get('source', ['pve'])
            source = source_values[0] if len(source_values) == 1 else None
            self._send_json(*(home_routes(source) if source else (400, {'ok': False})))
        elif path.startswith("/api/magpie/native/"):
            from . import magpie_native
            status, ctype, payload = magpie_native.read(path[len("/api/magpie/native/"):], urlparse(self.path).query)
            self._finish(status, ctype, payload, cache="no-store")
        elif path == "/api/magpie/usage":
            from . import magpie
            qs = parse_qs(urlparse(self.path).query)
            period = (qs.get("period") or ["today"])[0]
            self._send_json(200, magpie.get_magpie_usage(period, force=parse_qs(urlparse(self.path).query).get("refresh") == ["1"]))
        elif path == "/api/magpie/quotas":
            from . import magpie
            self._send_json(200, magpie.get_magpie_quotas(force=parse_qs(urlparse(self.path).query).get("refresh") == ["1"]))
        elif path == "/api/magpie/routing":
            from . import magpie
            self._send_json(200, magpie.get_magpie_routing(force=parse_qs(urlparse(self.path).query).get("refresh") == ["1"]))
        elif path == "/api/magpie/providers":
            from . import magpie
            self._send_json(200, magpie.get_magpie_providers(force=parse_qs(urlparse(self.path).query).get("refresh") == ["1"]))
        elif path == "/api/vms":
            from . import pve
            self._send_json(200, pve.get_pve_vms())
        elif path == "/api/vms/detail":
            from . import pve
            qs = parse_qs(urlparse(self.path).query)
            vmid = (qs.get("vmid") or ["103"])[0]
            self._send_json(200, pve.get_pve_vm_detail(vmid))
        elif path == "/api/vms/history":
            from . import pve
            qs = parse_qs(urlparse(self.path).query, keep_blank_values=True)
            vmid = qs.get("vmid", [""])[0]
            period = qs.get("period", [""])[0]
            valid_vmid, valid_period = pve._vm_history_params(vmid, period)
            status = 400 if valid_vmid is None or valid_period is None else 200
            self._send_json(status, pve.get_pve_vm_history(vmid, period))
        else:
            self.send_error(404)


    def _loopback_peer(self):
        return ipaddress.ip_address(self.client_address[0]).is_loopback

    def _login_origin(self):
        if not self._loopback_peer():
            return None
        origin = auth.origin()
        forwarded = self.headers.get_all("X-Forwarded-For") or []
        if forwarded:
            try:
                if len(forwarded) != 1:
                    return None
                address = ipaddress.ip_address(forwarded[0].split(",")[0].strip())
                allowed = (ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128"),
                           _ipv4_network((10, 0, 0, 0), 8), _ipv4_network((172, 16, 0, 0), 12),
                           _ipv4_network((192, 168, 0, 0), 16), ipaddress.ip_network("100.64.0.0/10"),
                           ipaddress.ip_network("fd7a:115c:a1e0::/48"))
                if not any(address in network for network in allowed):
                    return None
            except ValueError:
                return None
        if origin and self.headers.get_all("Host") == [urlparse(origin).netloc]:
            return origin
        return None

    def _private_peer(self):
        """Allow direct private dashboard access from loopback, LAN, or Tailscale peers."""
        try:
            client = getattr(self, "client_address", None)
            if not client:
                return False
            peer = ipaddress.ip_address(client[0])
            forwarded = self.headers.get_all("X-Forwarded-For") or [] if hasattr(self, "headers") and self.headers else []
            if peer.is_loopback and forwarded:
                if len(forwarded) != 1:
                    return False
                peer = ipaddress.ip_address(forwarded[0].split(",")[0].strip())
            allowed = (ipaddress.ip_network("127.0.0.0/8"), ipaddress.ip_network("::1/128"),
                       ipaddress.ip_network("10.0.0.0/8"), ipaddress.ip_network("172.16.0.0/12"),
                       ipaddress.ip_network("192.168.0.0/16"), ipaddress.ip_network("100.64.0.0/10"),
                       ipaddress.ip_network("fd7a:115c:a1e0::/48"))
            return any(peer in network for network in allowed)
        except (ValueError, IndexError, TypeError):
            return False

    def _same_origin_private(self):
        """Verify private peer + same-origin Origin header (CSRF protection without login)."""
        if not self._private_peer():
            return None
        origins = self.headers.get_all("Origin") or []
        hosts = self.headers.get_all("Host") or []
        if len(origins) != 1 or len(hosts) != 1:
            return None
        parsed = urlparse(origins[0])
        if (parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.netloc != hosts[0]
                or parsed.path or parsed.params or parsed.query or parsed.fragment
                or parsed.username or parsed.password):
            return None
        return origins[0]

    def _private_magpie_update_origin(self):
        return self._same_origin_private()

    def _session_cookie(self):
        cookies = self.headers.get_all("Cookie") or []
        return _cookie_value(cookies[0]) if len(cookies) == 1 else ""

    @staticmethod
    def _session_state(available, expires=None):
        state = {"authenticated": expires is not None, "available": available}
        if expires is not None:
            state["expiresAt"] = expires
        return state

    @staticmethod
    def _set_session_cookie(value="", max_age=0):
        return [("Set-Cookie", f"__Host-svc_session={value}; Path=/; Max-Age={max_age}; Secure; HttpOnly; SameSite=Strict")]

    def _login_required(self):
        lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
        extra = [("Connection", "close")] if self.close_connection else None
        self._send_json(401, {"ok": False, "code": "login_required", "msg": t(lang, "auth_required")}, extra=extra)

    def _reject_post(self, status, code):
        # Do not interpret an unread body as the next HTTP request.
        self.close_connection = True
        self._send_json(status, {"ok": False, "code": code}, extra=[("Connection", "close")])

    def do_POST(self):
        path = urlparse(self.path).path
        is_auth = path in _AUTH_POST
        from .magpie_native import GROUP_ACTIONS
        group_action = path.removeprefix('/api/magpie/groups/') if path.startswith('/api/magpie/groups/') else ''
        if not is_auth and group_action not in GROUP_ACTIONS and path not in ("/api/manage", "/api/cleanup", "/api/aicleanup", "/api/uservice", "/api/svcctl", "/api/runtimes", "/api/models", "/api/goalresume", "/api/tmux/wake", "/api/tmux/new", "/api/tmux/kill", "/api/tmux/send", "/api/tailscale/ping", "/api/tailscale/netcheck", "/api/tasks/run",
                "/api/th/dispatch", "/api/th/state", "/api/th/cancel", "/api/th/resume", "/api/th/new", "/api/nas/files/action", "/api/workbench/action",
                "/api/console/ollama/unload", "/api/console/updates/check", "/api/console/updates/start", "/api/console/maintenance", "/api/pullrequests/nudge", "/api/magpie/providers/switch", "/api/magpie/update",
                "/api/machines/grok-wake", "/api/machines/grok-wake/config", "/api/machines/grok-wake/timer"):
            self.close_connection = True
            self.send_error(404)
            return
        origin = self._same_origin_private()
        if not origin:
            self._reject_post(403, "origin_rejected")
            return
        types = self.headers.get_all("Content-Type") or []
        if len(types) != 1 or types[0].split(";", 1)[0].strip().lower() != "application/json":
            self._reject_post(415, "unsupported_media_type")
            return
        lengths = self.headers.get_all("Content-Length") or []
        if (self.headers.get_all("Transfer-Encoding") or len(lengths) != 1 or
                not re.fullmatch(r"[0-9]{1,10}", lengths[0])):
            self._reject_post(400, "bad_request")
            return
        length = int(lengths[0])
        if length > (4096 if is_auth else 1 << 20):
            self._reject_post(413, "body_too_large")
            return
        try:
            raw = self.rfile.read(length)
            if len(raw) != length:
                raise ValueError
            body = json.loads(raw.decode("utf-8") or "{}")
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, OSError, RecursionError):
            self._reject_post(400, "bad_request")
            return
        if is_auth:
            self._send_json(200, self._session_state(True, int(time.time()) + auth.TTL))
            return
        lang = detect_lang(self.headers.get("Accept-Language", ""), urlparse(self.path).query)
        if path == "/api/workbench/action":
            from . import workbench
            self._send_json(*workbench.action(body))
            return
        if path == "/api/nas/files/action":
            from . import nas_files
            self._send_json(*nas_files.action(body))
            return
        if path == '/api/machines/grok-wake':
            from . import grok_wake
            self._send_json(*grok_wake.trigger(reason='dashboard'))
            return
        if path == '/api/machines/grok-wake/timer':
            from . import grok_wake
            self._send_json(*grok_wake.set_timer(body))
            return
        if path == '/api/machines/grok-wake/config':
            from . import grok_wake
            self._send_json(*grok_wake.save_config(body))
            return
        if path == '/api/magpie/update':
            from .magpie_update import start
            self._send_json(*start(body))
            return
        if path == '/api/magpie/providers/switch':
            from .magpie_native import provider_switch
            sources = parse_qs(urlparse(self.path).query, keep_blank_values=True).get('source', ['pve'])
            if len(sources) != 1 or sources[0] != 'pve':
                self._send_json(403, {'ok': False, 'code': 'read_only_source'})
            else:
                self._send_json(*provider_switch(body))
            return
        if group_action in GROUP_ACTIONS:
            from .magpie_native import group_write
            sources = parse_qs(urlparse(self.path).query, keep_blank_values=True).get('source', ['pve'])
            source = sources[0] if len(sources) == 1 else None
            self._send_json(*group_write(group_action, body, source))
            return
        if path == "/api/pullrequests/nudge":
            from .pr_nudge import start
            self._send_json(*start(lang, notify=body.get('notify') is True))
            return
        if path == "/api/console/maintenance":
            from . import console_devices, console_maintenance
            rejected = console_devices.require_local(body.get("device"))
            self._send_json(*(rejected or console_maintenance.run(body, lang)))
            return
        if path in ("/api/console/ollama/unload", "/api/console/updates/check", "/api/console/updates/start"):
            from . import console_devices
            body = dict(body)
            rejected = console_devices.require_local(body.pop("device", None))
            if rejected:
                self._send_json(*rejected)
                return
        if path == "/api/console/ollama/unload":
            from . import console_ollama
            status, payload = console_ollama.unload(body)
            self._send_json(status, payload)
            return
        if path in ("/api/console/updates/check", "/api/console/updates/start"):
            from . import console_updates
            component = body.get("component")
            if not isinstance(component, str):
                self._send_json(400, {"ok": False, "code": "invalid_component"})
                return
            status, payload = (console_updates.check(component) if path.endswith("/check")
                               else console_updates.start(component, body))
            self._send_json(status, payload)
            return
        if path == "/api/th/new":
            title = str(body.get("title") or "").strip()
            if not title:
                self._send_json(400, {"ok": False, "msg": "missing title"})
                return
            res = taskhub.create(title, str(body.get("body") or ""),
                                 str(body.get("agent") or "hermes"), str(body.get("host") or ""),
                                 target_repo=(str(body.get("target_repo") or "").strip() or None))
            self.log_message("th_new issue=%s agent=%s host=%s repo=%s", res.get("number"), body.get("agent"), body.get("host"), body.get("target_repo"))
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/api/th/dispatch":
            num = body.get("number")
            if not num:
                self._send_json(400, {"ok": False, "msg": "missing number"})
                return
            res = taskhub.dispatch(num, agent=(body.get("agent") or "hermes"), host=(body.get("host") or None),
                                   target_repo=(str(body.get("target_repo") or "").strip() or None))
            self.log_message("th_dispatch issue=%s agent=%s host=%s repo=%s", num, body.get("agent"), body.get("host"), body.get("target_repo"))
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/api/th/state":
            num, state = body.get("number"), body.get("state")
            if not num or state not in ("open", "closed"):
                self._send_json(400, {"ok": False, "msg": "bad state"})
                return
            res = taskhub.set_state(num, state)
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/api/th/cancel":
            rid = str(body.get("id") or "")
            res = taskhub.cancel(rid) if rid else {"ok": False, "msg": "missing id"}
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/api/th/resume":
            rid, text = str(body.get("id") or ""), str(body.get("text") or "")
            res = taskhub.resume(rid, text) if rid and text else {"ok": False, "msg": "missing id/text"}
            self._send_json(200 if res.get("ok") else 400, res)
            return
        if path == "/api/manage":
            unit = str(body.get("unit") or "")
            action = str(body.get("action") or "")
            self.log_message("manage %s %s", unit, action)
            try:
                self._send_json(200, manage.manage_action(unit, action, lang))
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/cleanup":
            dry = body.get("dry_run", True) is not False
            action = str(body.get("action") or "")
            items = [str(x) for x in (body.get("items") or [])][:16] if isinstance(body.get("items"), list) else []
            self.log_message("cleanup action=%s dry_run=%s items=%s", action, dry, items)
            try:
                if action == "docker_prune":
                    self._send_json(200, tools.docker_prune(lang))
                elif dry:
                    self._send_json(200, tools.cleanup_scan(lang))
                else:
                    self._send_json(200, tools.cleanup_run(items, lang))
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/aicleanup":
            from . import aicleanup
            try:
                ok, msg = aicleanup.aicleanup_start(lang)
                self._send_json(200, {"ok": ok, "msg": msg})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/uservice":
            unit = str(body.get("unit") or "")
            action = str(body.get("action") or "")
            self.log_message("uservice %s %s", unit, action)
            try:
                self._send_json(200, tools.user_service_action(unit, action, lang))
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/svcctl":
            port = body.get("port")
            action = str(body.get("action") or "")
            self.log_message("svcctl %s %s", action, port)
            try:
                self._send_json(200, svcctl.svcctl_action(port, action, lang))
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/models":
            provider = str(body.get("provider") or "")
            model = str(body.get("model") or "")
            self.log_message("modeltest %s %s", provider, model)
            try:
                ok, msg = runtimes.model_test_start(provider, model, lang)
                self._send_json(200, {"ok": ok, "msg": msg})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/runtimes":
            agent = str(body.get("agent") or "")
            action = str(body.get("action") or "")
            self.log_message("agentctl %s %s", agent, action)
            try:
                ok, msg = runtimes.agentctl_start(agent, action, lang)
                self._send_json(200, {"ok": ok, "msg": msg})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/goalresume":
            resume_cmd = str(body.get("resume_cmd") or "")
            hint_session = str(body.get("session") or "")
            self.log_message("goalresume cmd=%s", resume_cmd[:60])
            try:
                ok, msg = goals.goal_resume(resume_cmd, hint_session, lang)
                self._send_json(200, {"ok": ok, "msg": msg})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/tmux/wake":
            session = str(body.get("session") or "")
            pane = str(body.get("pane") or "")
            self.log_message("tmux_wake session=%s pane=%s", session, pane)
            try:
                ok, msg = agents.tmux_wake_session(session, pane, lang)
                self._send_json(200, {"ok": ok, "msg": msg})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/tailscale/ping":
            from . import tailscale
            peer = str(body.get("peer") or "")
            self.log_message("tailscale_ping peer=%s", peer)
            try:
                res = tailscale.ping_peer(peer)
                self._send_json(200, res)
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/tailscale/netcheck":
            from . import tailscale
            self.log_message("tailscale_netcheck")
            try:
                res = tailscale.run_netcheck()
                self._send_json(200, res)
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/tasks/run":
            name = str(body.get("name") or "").strip()
            kind = str(body.get("kind") or "timer")
            scope = str(body.get("scope") or "system")
            self.log_message("tasks_run name=%s kind=%s scope=%s", name, kind, scope)
            if not name or re.search(r"[^a-zA-Z0-9_\-\.@]", name):
                self._send_json(400, {"ok": False, "msg": "invalid task name"})
                return
            try:
                if kind == "timer":
                    svc_unit = name if name.endswith(".service") else f"{name}.service"
                    if scope == "user":
                        cmd = ["systemctl", f"--machine={SERVICE_USER}@.host", "--user", "start", svc_unit]
                    else:
                        cmd = ["sudo", "-n", "systemctl", "start", svc_unit]
                    p = subprocess.run(cmd, capture_output=True, text=True, timeout=8)
                    if p.returncode == 0:
                        self._send_json(200, {"ok": True, "msg": t(lang, "mm_task_triggered", name=name)})
                    else:
                        err = p.stderr.strip() or f"code {p.returncode}"
                        self._send_json(200, {"ok": False, "msg": t(lang, "mm_task_trigger_fail", e=err[:120])})
                else:
                    self._send_json(200, {"ok": True, "msg": t(lang, "mm_task_cron_ok", name=name)})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/tmux/new":
            agent_type = str(body.get("agent") or "bash").strip()
            cwd = str(body.get("cwd") or "").strip()
            name = str(body.get("name") or "").strip()
            prompt = str(body.get("prompt") or "").strip()
            self.log_message("tmux_new agent=%s name=%s cwd=%s", agent_type, name, cwd)
            try:
                ok, res = agents.tmux_new_session(agent_type, cwd, name, prompt, lang)
                if ok:
                    self._send_json(200, {"ok": True, "session": res["session"], "target": res["target"]})
                else:
                    self._send_json(400, {"ok": False, "msg": str(res)})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/tmux/kill":
            session = str(body.get("session") or "").strip()
            self.log_message("tmux_kill session=%s", session)
            try:
                ok, msg = agents.tmux_kill_session(session, lang)
                self._send_json(200 if ok else 400, {"ok": ok, "msg": msg})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})
        elif path == "/api/tmux/send":
            target = str(body.get("target") or body.get("session") or "").strip()
            text = str(body.get("text") or "")
            enter = bool(body.get("enter", True))
            key = str(body.get("key") or "").strip()
            self.log_message("tmux_send target=%s key=%s text_len=%d", target, key, len(text))
            try:
                ok, msg = agents.tmux_send_input(target, text, enter, key, lang)
                self._send_json(200 if ok else 400, {"ok": ok, "msg": msg})
            except Exception as e:
                self._send_json(500, {"ok": False, "msg": f"server error: {e}"})

    def do_PUT(self):
        if urlparse(self.path).path != "/api/nas/upload":
            self.close_connection = True
            self.send_error(404)
            return
        origin = self._same_origin_private()
        if not origin:
            self._reject_post(403, "origin_rejected")
            return
        types = self.headers.get_all("Content-Type") or []
        lengths = self.headers.get_all("Content-Length") or []
        if (len(types) != 1 or types[0].split(";", 1)[0].strip().lower() != "application/octet-stream" or
                self.headers.get_all("Transfer-Encoding") or len(lengths) != 1 or
                not re.fullmatch(r"[0-9]{1,10}", lengths[0])):
            self._reject_post(400, "bad_request")
            return
        length = int(lengths[0])
        if length > 5 * 1024**3:
            self._reject_post(413, "body_too_large")
            return
        qs = parse_qs(urlparse(self.path).query, keep_blank_values=True)
        relative = (qs.get("path") or [""])[0]
        name = (qs.get("name") or [""])[0]
        from . import nas_files
        status, payload = nas_files.upload(relative, name, self.rfile, length)
        self._send_json(status, payload)

    def log_request(self, code="-", size="-"):
        path = getattr(self, "path", "").split("?", 1)[0]
        if path.startswith("/api/auth/"):
            path = "/api/auth/*"
        self.log_message("%s %s %s", self.command, path, code)

    def log_message(self, fmt, *args):
        sys_write = __import__("sys").stderr.write
        sys_write("[%s] %s\n" % (time.strftime("%H:%M:%S"), fmt % args))
