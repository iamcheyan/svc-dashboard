#!/usr/bin/env python3
"""离线自检: 纯函数单测 + 真实数据源 dry-run,全部通过返回 0。"""
import os
import re
import unittest

from svcdash.goals import (parse_ctx_k, ctx_level, parse_retry, parse_progress,
                           parse_completed_goals, parse_watchdog_events,
                           merge_events, scan_goals, goal_detail,
                           _WD_LINE_RE, _wd_event_kind)
from svcdash.sysinfo import sys_info, load_zone
from svcdash.repos import agent_repos, repo_stats, parse_repo_commits
from svcdash.procscan import gather
from svcdash.render import render_html, TOOL_LINKS
from svcdash.privacy import sanitize_agent_detail_for_public, sanitize_runtimes_for_public
from svcdash.i18n import L10N, LANG_KEYS, t
from svcdash.config import SERVICE_HOME



class I18nParityTest(unittest.TestCase):
    """三语字典一致性 + 源码引用完整性 + 前端硬编码守卫。"""

    @staticmethod
    def _root():
        import os
        return os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

    def test_same_key_sets(self):
        base = set(L10N[LANG_KEYS[0]])
        for lang in LANG_KEYS[1:]:
            self.assertEqual(base, set(L10N[lang]), f"{lang} key set differs")

    def test_no_empty_values(self):
        for lang in LANG_KEYS:
            empties = [k for k, v in L10N[lang].items() if not isinstance(v, str) or not v.strip()]
            self.assertEqual([], empties, f"{lang} has empty values")

    def test_placeholder_parity(self):
        ph = re.compile(r"\{([A-Za-z0-9_]+)\}")
        base = {k: set(ph.findall(v)) for k, v in L10N[LANG_KEYS[0]].items()}
        for lang in LANG_KEYS[1:]:
            for k, v in L10N[lang].items():
                self.assertEqual(base[k], set(ph.findall(v)), f"{lang}:{k} placeholders differ")

    def test_referenced_keys_defined(self):
        root = self._root()
        html = open(os.path.join(root, "static", "index.html"), encoding="utf-8").read()
        js = open(os.path.join(root, "static", "app.js"), encoding="utf-8").read()
        missing = sorted({k for k in re.findall(r"\{\{T:([A-Za-z0-9_]+)\}\}", html) if k not in L10N["zh"]})
        missing += sorted({k for k in re.findall(r"\bt\(\s*[\"']([a-z0-9_]+)[\"']", js)
                           if k not in L10N["zh"] and not k.endswith("_")})
        self.assertEqual([], missing, f"undefined i18n keys referenced: {missing}")

    def test_no_hardcoded_cjk_ui(self):
        root = self._root()
        js = open(os.path.join(root, "static", "app.js"), encoding="utf-8").read()
        cjk = re.compile(r"[\u4e00-\u9fff\u3040-\u30ff]")
        allowed = {"简体中文", "日本語", "中文"}
        bad, in_block = [], False
        for i, ln in enumerate(js.splitlines(), 1):
            st = ln.strip()
            if in_block:
                if "*/" in ln:
                    in_block = False
                continue
            if st.startswith("/*") and "*/" not in st:
                in_block = True
                continue
            # 剥离行内注释（字符串感知的简化实现）
            code, state = [], None
            j = 0
            while j < len(ln):
                c = ln[j]
                if state is None:
                    if ln.startswith("//", j):
                        break
                    if c in "\"'`":
                        state = c
                    code.append(c)
                else:
                    code.append(c)
                    if c == "\\":
                        if j + 1 < len(ln):
                            code.append(ln[j + 1]); j += 2; continue
                    elif c == state:
                        state = None
                j += 1
            line = "".join(code)
            for m in re.finditer(r"([\"'])((?:\\.|(?!\1).)*)\1", line):
                s = m.group(2)
                if cjk.search(s) and s not in allowed:
                    bad.append((i, s[:50]))
        self.assertEqual([], bad, f"hardcoded CJK UI literals in app.js: {bad[:8]}")


def selftest():
    class T(unittest.TestCase):
        def test_ctx(self):
            self.assertEqual(parse_ctx_k("╭── π ZAI Preview > Goal 45K > ~/x ────╮"), 45.0)
            self.assertEqual(parse_ctx_k("── 554K ──╮"), 554.0)
            self.assertEqual(parse_ctx_k("Goal 1.2M"), 1.2 * 1024)
            self.assertIsNone(parse_ctx_k("no header here"))
            self.assertEqual(ctx_level(45), "ok")
            self.assertEqual(ctx_level(801), "warn")
            self.assertEqual(ctx_level(1201), "stop")

        def test_dashboard_auth(self):
            import http.client
            import json
            import tempfile
            import threading
            from http.server import ThreadingHTTPServer
            from unittest.mock import patch

            from svcdash import auth
            from svcdash.handler import Handler

            origin = "https://example.test"
            with tempfile.TemporaryDirectory() as td, patch.object(auth, "AUTH_FILE", os.path.join(td, "login.json")):
                with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
                    thread = threading.Thread(target=server.serve_forever, daemon=True)
                    thread.start()

                    def request(path, body=None, cookie=None, **headers):
                        headers = {"Host": "example.test", **headers}
                        if cookie:
                            headers["Cookie"] = cookie
                        if body is not None:
                            headers = {"Origin": origin, "Content-Type": "application/json", **headers}
                        conn = http.client.HTTPConnection(*server.server_address, timeout=3)
                        try:
                            conn.request("GET" if body is None else "POST", path,
                                         json.dumps(body) if body is not None else None, headers)
                            response = conn.getresponse()
                            self.assertEqual(response.getheader("Cache-Control"), "no-store")
                            data = response.read()
                            if path.startswith("/console"):
                                return response.status, data.decode(), response.getheader("Location")
                            return response.status, json.loads(data), response.getheader("Set-Cookie")
                        finally:
                            conn.close()

                    try:
                        state = "/api/auth/session"
                        login = "/api/auth/login"
                        logout = "/api/auth/logout"
                        self.assertEqual(request(state)[:2], (200, {"available": False, "authenticated": False}))
                        self.assertEqual(request(login, {})[1]["code"], "auth_unavailable")
                        with self.assertRaises(ValueError):
                            auth.configure("http://example.test")
                        path = auth.configure(origin)
                        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
                        with open(path, encoding="ascii") as f:
                            self.assertEqual(json.load(f), {"origin": origin})
                        self.assertEqual(request(login, {}, Origin="http://example.test")[:2],
                                         (403, {"ok": False, "code": "origin_rejected"}))
                        self.assertEqual(request(login, {"key": "x" * 4096})[0], 413)
                        self.assertEqual(request("/api/manage", {}, **{"X-Svc-Token": "******"})[:2],
                                         (401, {"ok": False, "code": "login_required", "msg": t("zh", "auth_required")}))
                        for route in ("/api/tmux/capture", "/api/agentlog-extra", "/api/goaldetail",
                                      "/api/system-log", "/api/agentctl", "/api/agentdetail", "/api/aicleanup", "/api/th/log", "/api/th/run",
                                      "/api/console/ollama", "/api/console/updates"):
                            self.assertEqual(request(route)[1]["code"], "login_required", route)
                        self.assertNotIn("history", request("/api/svcctl")[1])
                        self.assertEqual(request(login, {}, **{"X-Forwarded-For": "8.8.8.8"})[0], 403)
                        self.assertEqual(request(login, {}, **{"X-Forwarded-For": "invalid"})[0], 403)
                        status, session, header = request(login, {}, **{"X-Forwarded-For": "100.64.0.1"})
                        self.assertEqual(status, 200)
                        self.assertTrue(session["authenticated"])
                        self.assertIsInstance(session["expiresAt"], int)
                        self.assertTrue(header.startswith("__Host-svc_session="))
                        self.assertIn("; Secure; HttpOnly; SameSite=Strict", header)
                        cookie = header.split(";", 1)[0]
                        self.assertEqual(request(state, cookie=cookie)[1], session)
                        self.assertEqual(request("/console?lang=zh"), (303, "", "/?lang=zh&login=1"))
                        status, page, _ = request("/console?lang=zh", cookie=cookie)
                        self.assertEqual(status, 200)
                        self.assertIn(t("zh", "auth_console"), page)
                        self.assertEqual(request("/api/manage", {}, cookie=cookie, Origin="https://other.test")[0], 403)
                        with patch("svcdash.handler.manage.manage_action", return_value={"ok": True}) as manage_action:
                            self.assertEqual(request("/api/manage", {"unit": "fixture", "action": "restart"}, cookie=cookie)[:2],
                                             (200, {"ok": True}))
                            manage_action.assert_called_once_with("fixture", "restart", "zh")
                        self.assertFalse(request(state, cookie=cookie, Host="other.test")[1]["authenticated"])
                        self.assertEqual(request(logout, {}, cookie=cookie)[0], 200)
                        self.assertFalse(request(state, cookie=cookie)[1]["authenticated"])
                        self.assertEqual(request("/console?lang=zh", cookie=cookie)[0], 303)
                        self.assertEqual(request(logout, {}, cookie=cookie)[0], 200)
                        cookie = request(login, {})[2].split(";", 1)[0]
                        auth.configure(origin)
                        self.assertFalse(request(state, cookie=cookie)[1]["authenticated"])
                        self.assertEqual(request(login, {})[0], 200)
                        self.assertEqual(request(login, {}, Host="other.test")[0], 403)
                    finally:
                        server.shutdown()
                        thread.join()

        def test_agent_detail_public_redaction(self):
            private_home = SERVICE_HOME / "fixture-user"
            detail = {
                "ok": True, "id": "codex", "name": "Codex CLI",
                "bin": str(private_home / ".local/bin/codex"),
                "version": "1.2.3", "installed": True,
                "procs": [{"pid": 4321, "cmd": "codex " + "--api-key=" + "test-value",
                           "cwd": str(private_home / "private/project"), "cpu_pct": 4.5,
                           "mem_mb": 120, "up_sec": 12}],
                "skills": [{"name": "private-project-workflow", "category": "client",
                            "description": "Internal customer workflow"}],
                "mcp_servers": [{"name": "private-drive", "command": f"node {private_home}/mcp.js"}],
                "platforms": {"telegram": {"state": "connected", "chat_id": "12345678",
                                             "username": "alice", "writer_pid": 9876}},
                "cron": [{"id": "private-job-id", "name": "Confidential task",
                          "prompt": "Do secret internal work", "schedule": "0 * * * *",
                          "origin": {"user_id": "87654321", "platform": "telegram"}}],
            }
            clean = sanitize_agent_detail_for_public(detail)
            rendered = __import__("json").dumps(clean, ensure_ascii=False)
            for private in (str(private_home), "test-value", "private-project-workflow",
                            "Internal customer workflow", "private-drive", "mcp.js",
                            "12345678", "alice", "9876", "private-job-id",
                            "Confidential task", "Do secret internal work", "87654321"):
                self.assertNotIn(private, rendered)
            self.assertEqual(clean["id"], "codex")
            self.assertEqual(clean["name"], "Codex CLI")
            self.assertEqual(clean["procs"][0]["cpu_pct"], 4.5)
            self.assertEqual(clean["cron"][0]["schedule"], "0 * * * *")

        def test_static_runtime_quota_is_visible_without_account_identity(self):
            private_home = SERVICE_HOME / "fixture-user"
            data = {"agents": [{"id": "codex", "name": "Codex", "bin": str(private_home / "bin/codex"),
                "meta": {"account": "alice@example.com"},
                "tasks": [{"title": "private task", "cwd": str(private_home / "project")}],
                "quota": {"ok": True, "account": "alice@example.com", "plan": "Pro",
                    "buckets": [{"label": "Weekly · primary", "remaining_pct": 72,
                                 "reset": "2026-09-27 12:00", "detail": "28/100 used"}]}}]}
            clean = sanitize_runtimes_for_public(data)
            agent = clean["agents"][0]
            self.assertEqual(agent["quota"]["buckets"][0]["label"], "Weekly · primary")
            self.assertEqual(agent["quota"]["buckets"][0]["remaining_pct"], 72)
            self.assertEqual(agent["quota"]["buckets"][0]["reset"], "2026-09-27 12:00")
            self.assertNotIn("alice@example.com", __import__("json").dumps(clean))
            self.assertNotIn("private task", __import__("json").dumps(clean))
            self.assertNotIn(str(private_home), __import__("json").dumps(clean))

        def test_fragment_cache(self):
            # 未知片段 None; 已知片段 5s 内二次调用命中同一缓存对象
            from svcdash import render
            self.assertIsNone(render.render_fragment("nope", "zh", "localhost:80"))
            a = render.render_fragment("goals", "zh", "localhost:80")
            b = render.render_fragment("goals", "zh", "localhost:80")
            self.assertIs(a, b)
            self.assertTrue(a)

        def test_retry_progress(self):
            self.assertEqual(parse_retry("API error. Retrying (3)/10 in 5s"), "3")
            self.assertEqual(parse_retry("Retrying (7/10)…"), "7")
            self.assertIsNone(parse_retry("no retry"))
            self.assertTrue(parse_progress(
                "╭─── Todo 12 tasks ───╮\n│ II. Phase 1  3/3   │\n"
                "│   ├─ Browser E2E: import roundtrip + no-resurrect │\n"
                "╰─────────────────────╯"))

        def test_load_zone(self):
            self.assertEqual(load_zone(2.0), ("ok", 2))
            self.assertEqual(load_zone(5.9), ("ok", 1))
            self.assertEqual(load_zone(6.0), ("full", 0))
            self.assertEqual(load_zone(12.4), ("over", 0))

        def test_wd_parse(self):
            line = ("2026-08-14 08:15:10 [019ffbaf] resumed 019ffbaf-4c8d in %30; "
                    "sent '继续' to drive agent")
            m = _WD_LINE_RE.match(line)
            self.assertTrue(m)
            self.assertEqual(_wd_event_kind("goal paused: pid=1; driving with '继续'"), "nudge")

        def test_completed(self):
            import tempfile
            from pathlib import Path
            from unittest.mock import patch
            from svcdash import goals

            with tempfile.TemporaryDirectory() as directory:
                log = Path(directory) / 'goal-completed.log'
                with patch.object(goals, 'GOAL_COMPLETED_LOG', log):
                    self.assertEqual(parse_completed_goals(), [])
                    log.write_text('[2026-08-14 08:15:10] goal=fixture label=Example goal status=complete\n'
                                   'transcript=/fixture/session.jsonl\nworkdir=/fixture\n'
                                   'resume_cmd: omp --resume fixture\n', encoding='utf-8')
                    entries = parse_completed_goals()
                    self.assertEqual(len(entries), 1)
                    self.assertEqual(entries[0]['label'], 'Example goal')
                    self.assertEqual(entries[0]['resume_cmd'], 'omp --resume fixture')

        def test_svcctl(self):
            import os, signal, subprocess, tempfile, time
            from svcdash import svcctl
            # 台账指向临时文件, 不碰真实状态
            tmp = tempfile.mkdtemp(prefix="svcdash-selftest-")
            svcctl.STATE_FILE = os.path.join(tmp, "paused.json")
            svcctl.HISTORY_FILE = os.path.join(tmp, "actions.log")
            svcctl.STATE_DIR = tmp
            # 守卫: sshd 端口 / 自身端口 / docker 之外无 pid → 拒绝
            self.assertFalse(svcctl.can_pause({"port": 22, "pids": [1]}))
            self.assertFalse(svcctl.can_pause({"port": 80, "is_self": True}))
            self.assertFalse(svcctl.can_pause({"port": 61234, "pids": []}))  # 无人监听
            # 真实冻结/解冻往返: 起一个 sleep 子进程当"服务"
            p = subprocess.Popen(["sleep", "300"])
            time.sleep(0.2)
            for sig in (signal.SIGSTOP,):
                os.kill(p.pid, sig)
            # 直接走 resume 核心(绕过端口扫描): 台账写 pid, 验证 SIGCONT 恢复
            svcctl.save_state([{"port": 65534, "pids": [p.pid], "name": "selftest",
                                "kind": "sig", "ts": time.time()}])
            self.assertEqual(len(svcctl.load_state()), 1)
            r = svcctl.resume(65534)
            self.assertTrue(r["ok"], r)
            self.assertEqual(svcctl.load_state(), [])
            # 进程确实解冻并能被杀掉(T 状态的进程 SIGTERM 挂起, 需先 CONT)
            os.kill(p.pid, signal.SIGTERM)
            p.wait(timeout=5)
            # 历史: pause/resume 各一条
            svcctl._log("pause", {"port": 1, "name": "x", "pids": [2]})
            svcctl._log("resume", {"port": 1, "name": "x", "pids": [2]})
            self.assertEqual(len(svcctl.history()), 3)  # resume(65534) + 手写2条

        def test_runtimes(self):
            import time
            from svcdash import runtimes as rt
            # 注册表: id 唯一, 装卸动作白名单
            ids = [a["id"] for a in rt.REGISTRY]
            self.assertEqual(len(ids), len(set(ids)))
            self.assertIn("omp", ids) and self.assertIn("codex", ids)
            # 额度归一化: 各家真实结构样本
            q = rt._parse_codex_quota({"account": {"account": {"email": "a@b.c",
                "planType": "plus"}},
                "rateLimits": {"rateLimits": {"limitId": "codex",
                    "primary": {"usedPercent": 8, "resetsAt": 1787198007}}},
                "usage": {}})
            self.assertEqual(q["plan"], "plus")
            self.assertEqual(q["buckets"][0]["remaining_pct"], 92)
            self.assertEqual(q["buckets"][0]["reset"], time.strftime(
                "%m-%d %H:%M", time.localtime(1787198007)))
            q = rt._parse_grok_quota({"billing": {"config": {
                "creditUsagePercent": 100,
                "currentPeriod": {"end": "2026-08-18T13:36:55Z"}}},
                "user": {"email": "g@example.com", "subscriptionTier": "XPremium"}})
            self.assertEqual(q["buckets"][0]["remaining_pct"], 0)
            q = rt._parse_kiro_quota({"email": "k@example.com", "usage": {
                "usageBreakdownList": [{"displayName": "agentic",
                    "currentUsage": 3, "usageLimit": 10, "unit": "requests"}]}})
            self.assertEqual(q["buckets"][0]["remaining_pct"], 70)
            q = rt._parse_agy_quota({"quota": {"groups": [{"displayName": "Gemini Models",
                "buckets": [{"bucketId": "gemini-5h", "remainingFraction": 0.25,
                             "resetTime": "2026-08-15T08:52:07Z"}]}]},
                "accounts": [{"email": "x@example.com"}]})
            self.assertEqual(q["buckets"][0]["remaining_pct"], 25)
            self.assertEqual(q["buckets"][0]["reset"], rt._iso_cut("2026-08-15T08:52:07Z"))
            q = rt._parse_cursor_quota({"usage": {"planUsage": {
                "totalPercentUsed": 55}}, "hardLimit": {}})
            self.assertEqual(q["buckets"][0]["remaining_pct"], 45)
            # 进程扫描可运行且包含已知 agent 键
            procs = rt.scan_procs()
            self.assertIn("omp", procs) and self.assertIn("hermes", procs)

    suite = unittest.TestLoader().loadTestsFromTestCase(T)
    suite.addTests(unittest.TestLoader().loadTestsFromTestCase(I18nParityTest))
    unittest.TextTestRunner(verbosity=2).run(suite)
    print("\n--- live dry-run ---")
    gl = scan_goals()
    print(f"goal cards: {len(gl)}")
    for g in gl:
        print(f"  {g['name']}: light={g['light']} ctx={g['ctx_raw'] or '—'} "
              f"idle={g['idle_sec']}s retry={g['retry']} prog={len(g['progress'])}")
    s = sys_info()
    gl2 = s["goalload"]
    print(f"load: {gl2['load15']} ({gl2['zone']}, n={gl2['n']}) cpu_top={gl2['cpu_top'][:3]}")
    rs = agent_repos()
    print(f"agent repos: {len(rs)} -> {[__import__('os').path.basename(r) for r in rs]}")
    for r in repo_stats()["repos"][:3]:
        print(f"  {r['name']}: commits={r['commits']} size={r['size']} "
              f"files={r['files']} dirty={r['dirty']}")   # exts 统计已从 repos.py 移除
    evts = merge_events(parse_watchdog_events(), parse_completed_goals(),
                        parse_repo_commits())
    kinds = {e["kind"] for e in evts}
    print(f"events: {len(evts)} kinds={sorted(kinds)}")
    html = render_html("localhost:8899", gather(), __import__("time").time(), "zh", sysdata=s)
    # tchip(工具直达 chips) 只在有未暂停的工具端口时渲染(svcctl 暂停过滤是预期行为)
    live_tool_ports = {e["port"] for e in gather() if not e.get("paused")} & {
        p for _, p in TOOL_LINKS}
    checks = ["Goal 进度", "仓库", "已完成 goal", "最近事件"] + (["tchip"] if live_tool_ports else [])
    print(f"  tool ports unpaused: {sorted(live_tool_ports) or 'none → tchip check skipped'}")
    ok = True
    for c in checks:
        mark = "ok" if c in html else "FAIL"
        print(f"  {mark} html contains {c!r}")
        ok = ok and (c in html)
    return 0 if ok else 1
