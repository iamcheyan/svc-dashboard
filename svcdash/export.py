#!/usr/bin/env python3
"""静态仪表盘导出与 GitHub Pages 部署模块。
导出经脱敏、无服务依赖的只读静态面板，可发布至 GitHub Pages 或静态 CDN。
"""
import gzip, hashlib, json, os, re, shutil, subprocess, sys, tempfile, threading, time
from svcdash import procscan, sysinfo, goals, repos, tasks, agents
from svcdash.config import STATIC_DIR, DEFAULT_LANG, github_repository
from svcdash.i18n import L10N, LANG_KEYS
from svcdash.icons import ICONS
from svcdash.render import _render_shell_core, _svc_rows, icon_files
from svcdash.tools import tools_conf
from svcdash.pullrequests import read_snapshot as read_pr_snapshot
from svcdash.githubheatmap import read_snapshot as read_heatmap_snapshot
from svcdash.github_snapshots import PUBLIC_URL as GITHUB_SNAPSHOT_URL, read_snapshot as read_github_snapshot
from svcdash.chezissues import read_snapshot as read_chez_snapshot
from svcdash.extensions import public_inventory
from svcdash.pve import sanitize_pve_vms_for_public, sanitize_pve_vm_detail_for_public
from svcdash import pve

from svcdash.privacy import (  # noqa: F401
    sanitize_services_for_public,
    sanitize_tmux_for_public,
    sanitize_tools_conf_for_public,
    sanitize_public_payload,
    deep_sanitize,
    scan_for_secrets,
    mask_secret,
    sanitize_text,
    redact_marker_re,
    sanitize_runtimes_for_public,
    red,
)


# Size budgets for public snapshot exports
_MAGPIE_JSON_LIMIT = 8 * 1024 * 1024  # 8 MB max for magpie.json
_MACHINE_JSON_LIMIT = 1.5 * 1024 * 1024  # 1.5 MB max for machine.json (after compression)
_snapshot_started_at = 0.0


def _snapshot_progress(stage):
    if os.environ.get("SVC_SNAPSHOT_TIMING") == "1" and _snapshot_started_at:
        print(f"[snapshot-timing] {stage}: {time.monotonic() - _snapshot_started_at:.1f}s", file=sys.stderr, flush=True)
    print(f"[machine-publish] {stage}")


def _start_bounded_call(function, *args, **kwargs):
    """Start a daemon collector so independent local sources can overlap."""
    done = threading.Event()
    result = []
    def invoke():
        try:
            result.append((True, function(*args, **kwargs)))
        except BaseException as exc:
            result.append((False, exc))
        finally:
            done.set()
    threading.Thread(target=invoke, name="svc-snapshot-collector", daemon=True).start()
    return done, result


def _wait_bounded_call(job, timeout):
    done, result = job
    if not done.wait(max(0, timeout)):
        raise TimeoutError("snapshot source exceeded its collection budget")
    ok, value = result[0]
    if not ok:
        raise value
    return value


def _bounded_call(function, timeout, *args, **kwargs):
    return _wait_bounded_call(_start_bounded_call(function, *args, **kwargs), timeout)


def _collect_runtime_snapshot():
    from svcdash.runtimes import scan_runtimes, inspect_agent_detail, refresh_quota, quota_snapshot
    refresh_quota()
    deadline = time.monotonic() + 20
    while quota_snapshot().get("running") and time.monotonic() < deadline:
        time.sleep(0.25)
    return scan_runtimes(), inspect_agent_detail


def _start_native_magpie_process():
    fd, path = tempfile.mkstemp(prefix="svc-magpie-snapshot-", suffix=".json")
    os.close(fd)
    os.unlink(path)
    code = "import json,sys; from svcdash.magpie_native import public_snapshot; value=public_snapshot(); open(sys.argv[1],'w',encoding='utf-8').write(json.dumps(value,ensure_ascii=False,separators=(',',':')))"
    process = subprocess.Popen([sys.executable, "-c", code, path], cwd=os.path.dirname(os.path.dirname(__file__)),
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                               close_fds=True)
    return process, path


def _wait_native_magpie_process(job, timeout):
    process, path = job
    try:
        try:
            status = process.wait(timeout=max(0, timeout))
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
            raise TimeoutError("Magpie snapshot exceeded its collection budget")
        if status != 0:
            raise RuntimeError("Magpie snapshot collector failed")
        with open(path, encoding="utf-8") as fp:
            value = json.load(fp)
        if not isinstance(value, dict):
            raise ValueError("Magpie snapshot is invalid")
        return value
    finally:
        try:
            os.unlink(path)
        except OSError:
            pass


def _local_git_identity_markers():
    markers = [os.environ.get("USER", ""), os.path.basename(os.path.expanduser("~")),
               "svc-dashboard static publisher"]
    markers.extend(value for value in os.environ.get("GIT_PRIVACY_DENYLIST", "").splitlines() if value)
    for scope in ("--global", "--local"):
        for key in ("user.name", "user.email"):
            result = subprocess.run(["git", "config", scope, "--get", key],
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
            if result.returncode == 0:
                markers.append(result.stdout.strip())
    return tuple(dict.fromkeys(value for value in markers if len(value) >= 3))


def _mask_local_identities(value, identities, lang):
    if isinstance(value, dict):
        return {key: _mask_local_identities(item, identities, lang) for key, item in value.items()}
    if isinstance(value, list):
        return [_mask_local_identities(item, identities, lang) for item in value]
    if isinstance(value, str) and any(identity.casefold() in value.casefold() for identity in identities):
        return red("content", lang)
    return value


def _magpie_summary_from_native(snapshot):
    usage = snapshot.get("usage") or {}
    trace = snapshot.get("trace") or {}
    groups = snapshot.get("groups") or {}
    def period_data(period):
        value = usage.get(period) or usage.get("last:24h")
        if not isinstance(value, dict):
            return {"ok": False}
        return dict(value, ok=value.get("ok", True))
    return {
        "usage": {period: period_data(period) for period in ("today", "7d", "30d", "all")},

        "routing": {"ok": True, "routes": trace.get("routes", []), "totals": trace.get("totals", {}),
                    "groups": groups.get("groups", []), "pools": groups.get("pools", []),
                    "fetched_at": trace.get("time")},
        "providers": snapshot.get("providers") or {"ok": False, "providers": [], "presets": {}},
    }


def _collect_pve_snapshot(now):
    raw_vms = pve.get_pve_vms(force=True)
    clean_vms = {lg: sanitize_pve_vms_for_public(raw_vms, lg) for lg in LANG_KEYS}
    clean_details = {}
    for vm in (raw_vms.get("vms") or []):
        vmid = str(vm.get("vmid"))
        detail = pve.get_pve_vm_detail(vmid, force=True)
        hour = {"ok": bool(detail.get("ok")), "period": "hour", "rrd": detail.get("rrd", []), "updated": detail.get("updated", now)}
        if detail.get("stale"):
            hour["stale"] = True
        history = {}
        for entry in (hour, pve.get_pve_vm_history(vmid, "day", force=True),
                      pve.get_pve_vm_history(vmid, "week", force=True)):
            if entry.get("ok") and any(
                any(value is not None for key, value in point.items() if key != "time")
                for point in entry.get("rrd", [])
            ):
                history[entry["period"]] = entry
        for lang in LANG_KEYS:
            public_detail = sanitize_pve_vm_detail_for_public(detail, lang)
            public_detail["history"] = history
            clean_details.setdefault(lang, {})[vmid] = public_detail
    return clean_vms, clean_details


def _machine_chart_history(limit=48):
    """Append one new sample to cached chart; dedupe, sort, keep last 48 points."""
    state_dir = os.environ.get(
        "SVC_DASHBOARD_STATIC_STATE",
        os.path.expanduser("~/.cache/svc-dashboard-static"),
    )
    state_path = os.path.join(state_dir, "chart.json")
    history = []
    try:
        with open(state_path, encoding="utf-8") as fp:
            history = json.load(fp)
        if not isinstance(history, list):
            history = []
    except (OSError, ValueError):
        pass

    # The first CPU delta may be unavailable; wait once and retry.
    for attempt in range(2):
        try:
            sample = sysinfo.sys_chart_info()
        except Exception:
            sample = None
        if sample and sample.get("cpu_usage") is not None:
            mem = sample.get("mem") or {}
            history.append({
                "t": int(time.time() * 1000), "load": (sample.get("loadavg") or [None])[0],
                "cpu": sample["cpu_usage"], "mem": mem.get("percent"),
                "swap": mem.get("swap_percent"),
            })
            break
        if attempt == 0:
            time.sleep(1)

    # Dedupe by time, sort, keep last N
    seen = {}
    for row in history:
        t = row.get("t")
        if t is not None:
            seen[t] = row
    history = sorted(seen.values(), key=lambda r: r.get("t", 0))
    history = history[-limit:]

    # Write back
    try:
        os.makedirs(state_dir, exist_ok=True)
        tmp = state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(history, fp, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, state_path)
    except OSError:
        pass
    return history


def _static_chart_history(sysdata, limit=48):
    """为只读快照采集并缓存真实的 1 秒趋势点，供静态页回放。"""
    history = []
    attempts = 0
    while len(history) < limit and attempts < limit + 3:
        try:
            sample = sysinfo.sys_chart_info()
        except Exception:
            break
        attempts += 1
        if sample.get("cpu_usage") is not None:
            mem = sample.get("mem") or {}
            history.append({
                "t": int(time.time() * 1000),
                "load": (sample.get("loadavg") or [None])[0],
                "cpu": sample["cpu_usage"],
                "mem": mem.get("percent"),
                "swap": mem.get("swap_percent"),
            })
        if len(history) < limit:
            time.sleep(1)

    if not history and sysdata.get("cpu_usage") is not None:
        mem = sysdata.get("mem") or {}
        history.append({
            "t": int(time.time() * 1000),
            "load": (sysdata.get("loadavg") or [None])[0],
            "cpu": sysdata["cpu_usage"],
            "mem": mem.get("percent"),
            "swap": mem.get("swap_percent"),
        })

    state_dir = os.environ.get(
        "SVC_DASHBOARD_STATIC_STATE",
        os.path.expanduser("~/.cache/svc-dashboard-static"),
    )
    state_path = os.path.join(state_dir, "chart.json")
    try:
        os.makedirs(state_dir, exist_ok=True)
        tmp = state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(history, fp, ensure_ascii=False)
        os.replace(tmp, state_path)
    except OSError:
        pass
    return history


def _read_previous_json(dest_dir, filename):
    """Read the last sanitized snapshot from the destination directory."""
    try:
        with open(os.path.join(dest_dir, filename), encoding="utf-8") as fp:
            value = json.load(fp)
        return value if isinstance(value, dict) and value.get("ok") else None
    except (OSError, ValueError, TypeError):
        return None


def _read_previous_json(dest_dir, filename, previous_data_dir=None):
    """Read sanitized prior data from a seeded directory or persistent state cache."""
    candidates = []
    if previous_data_dir:
        candidates.append(os.path.join(previous_data_dir, filename))
    candidates.append(os.path.join(dest_dir, filename))
    state_dir = os.environ.get(
        "SVC_DASHBOARD_STATIC_STATE",
        os.path.expanduser("~/.cache/svc-dashboard-static"),
    )
    candidates.append(os.path.join(state_dir, filename))
    for path in candidates:
        try:
            with open(path, encoding="utf-8") as fp:
                value = json.load(fp)
            if isinstance(value, dict) and value.get("ok"):
                return value
        except (OSError, ValueError, TypeError):
            continue
    return None


def export_machine_snapshot(dest_dir, previous_data_dir=None):
    """Collect sanitized machine data, optionally seeded with previous JSON.

    By default the previous sanitized snapshot is loaded from
    SVC_DASHBOARD_STATIC_STATE.
    """
    global _snapshot_started_at
    now = time.time()
    collection_started = _snapshot_started_at = time.monotonic()
    runtime_job = _start_bounded_call(_collect_runtime_snapshot)
    pve_job = _start_bounded_call(_collect_pve_snapshot, now)
    try:
        sysdata = sysinfo.sys_info()
    except Exception:
        sysdata = None
    try:
        raw_services = procscan.gather(DEFAULT_LANG)
    except Exception:
        raw_services = None
    if sysdata is None and raw_services is None:
        raise RuntimeError("system and services collection both failed; cannot export")
    try:
        native_magpie_job = _start_native_magpie_process()
    except Exception:
        native_magpie_job = None
    _snapshot_progress("system and service collection")
    if sysdata is None:
        sysdata = {"cpu_usage": None}
    chart_data = _machine_chart_history()
    try:
        g_list = goals.scan_goals()
        g_completed = goals.parse_completed_goals(limit=60)
        g_wd = goals.parse_watchdog_events(limit=80)
    except Exception:
        g_list, g_completed, g_wd = [], [], []
    _snapshot_progress("chart and goal collection")
    try:
        events = goals.merge_events(g_wd, g_completed, None, limit=100)
        events = [e for e in events if e.get("kind") != "commit"]
    except Exception:
        events = []
    try:
        repos_data = repos.repo_stats(cached_only=True)
    except Exception:
        repos_data = {"repos": []}
    try:
        tasks_data = tasks.scan_tasks(DEFAULT_LANG)
    except Exception:
        tasks_data = []
    try:
        raw_tmux = agents.scan_tmux_full()
    except Exception:
        raw_tmux = {}
    try:
        _rt_raw, inspect_agent_detail = _wait_bounded_call(runtime_job, max(0, 8 - (time.monotonic() - collection_started)))
        _snapshot_progress("runtime collection")
    except Exception:
        _rt_raw, inspect_agent_detail = {}, None
    try:
        clean_agent_details = {}
        if _rt_raw.get("agents") and inspect_agent_detail:
            for a in _rt_raw["agents"]:
                aid = a.get("id")
                if aid:
                    for page_lang in LANG_KEYS:
                        clean_agent_details.setdefault(page_lang, {})[aid] = inspect_agent_detail(
                            aid, for_public=True, lang=page_lang)
    except Exception:
        clean_agent_details = {}
    try:
        raw_tl = tools_conf()
        clean_tl = {lg: sanitize_tools_conf_for_public(raw_tl, lg) for lg in LANG_KEYS}
    except Exception:
        clean_tl = {lg: {} for lg in LANG_KEYS}
    try:
        clean_vms, clean_vms_detail = _wait_bounded_call(pve_job, max(0, 6 - (time.monotonic() - collection_started)))
        _snapshot_progress("PVE collection")
    except Exception:
        clean_vms = {lg: {"ok": False, "vms": []} for lg in LANG_KEYS}
        clean_vms_detail = {lg: {} for lg in LANG_KEYS}
    magpie_ok = False
    native_magpie = None
    try:
        if native_magpie_job is None:
            raise RuntimeError("Magpie snapshot collector unavailable")
        native_magpie = _wait_native_magpie_process(native_magpie_job, max(0, 35 - (time.monotonic() - collection_started)))
        magpie_ok = isinstance(native_magpie, dict)
        _snapshot_progress("Magpie native snapshot")
    except Exception:
        try:
            from svcdash.magpie import read_public_cache
            native_magpie = read_public_cache("native") or {"trace": {"routes": []}, "groups": {"groups": []}, "usage": {}, "homeQuotas": []}
        except Exception:
            native_magpie = {"trace": {"routes": []}, "groups": {"groups": []}, "usage": {}, "homeQuotas": []}
        if isinstance(native_magpie, dict):
            native_magpie["stale"] = True
    try:
        from svcdash.magpie_native import public_home_quotas
        _snapshot_progress("home quota projection")
        home_quotas = (native_magpie or {}).get("homeQuotas")
        if home_quotas is None:
            home_quotas = public_home_quotas()
    except Exception:
        _snapshot_progress("home quota fallback")
        group_preview = []
        home_quotas = []
    try:
        extensions_inv = public_inventory()[1]
    except (OSError, ValueError):
        extensions_inv = {"ok": False}
    raw_magpie_summary = _magpie_summary_from_native(native_magpie) if magpie_ok else None
    _snapshot_progress("machine data assembly")
    try:
        from svcdash.magpie_native import public_group_preview
        group_preview = public_group_preview(native_magpie or {})
    except Exception:
        group_preview = []
    # Reuse the exporter’s previous sanitized fields when upstream refresh fails.
    previous_machine = _read_previous_json(dest_dir, "machine.json", previous_data_dir)
    previous_magpie = _read_previous_json(dest_dir, "magpie.json", previous_data_dir)
    if not magpie_ok and previous_magpie:
        native_magpie = previous_magpie.get("snapshot") or native_magpie
        if isinstance(native_magpie, dict):
            native_magpie["stale"] = True
            home_quotas = native_magpie.get("homeQuotas", home_quotas)
            group_preview = native_magpie.get("groupPreview", group_preview)
    machine_pages = {}
    repo_identity_markers = _local_git_identity_markers()
    for lang in LANG_KEYS:
        old_page = ((previous_machine or {}).get("pages") or {}).get(lang) or {}
        if raw_services is None:
            clean_services = old_page.get("apiData", {}).get("services", [])
            api_data = dict(old_page["apiData"], stale=True) if old_page.get("apiData") else {"ok": False, "updated": now, "services": []}
        else:
            clean_services = sanitize_services_for_public(raw_services, lang)
            api_data = {"updated": now, "services": clean_services}
        if sysdata.get("cpu_usage") is None and old_page.get("sysData"):
            clean_sysdata = dict(old_page["sysData"], stale=True)
        else:
            clean_sysdata = deep_sanitize(sysdata, mask_ips=True, mask_paths=True)
        clean_tmux = sanitize_tmux_for_public(raw_tmux or {}, lang)
        clean_runtimes = (sanitize_runtimes_for_public(_rt_raw, lang)) if _rt_raw else {}
        public_goals = sanitize_public_payload(
            {"goals": g_list, "completed": g_completed, "events": events},
            lang
        )
        try:
            from svcdash.magpie import (
                sanitize_magpie_usage_for_public, sanitize_magpie_routing_for_public,
                sanitize_magpie_providers_for_public,
            )
            if raw_magpie_summary is None:
                raise RuntimeError("Magpie summary unavailable")
            raw_usage = raw_magpie_summary["usage"]
            clean_periods = {period: {lg: sanitize_magpie_usage_for_public(data, lg) for lg in LANG_KEYS}
                             for period, data in raw_usage.items()}
            clean_usage = clean_periods["today"]
            clean_routing = {lg: sanitize_magpie_routing_for_public(raw_magpie_summary["routing"], lg) for lg in LANG_KEYS}
            for routing in clean_routing.values():
                if isinstance(routing.get("routes"), list) and len(routing["routes"]) > 100:
                    routing["routes"] = sorted(routing["routes"], key=lambda row: row.get("seq", 0), reverse=True)[:100]
            clean_providers = {lg: sanitize_magpie_providers_for_public(raw_magpie_summary["providers"], lg) for lg in LANG_KEYS}
        except Exception:
            clean_periods = clean_usage = clean_routing = clean_providers = {}
        if not magpie_ok:
            group_preview = old_page.get("magpieGroupPreview", group_preview)
            home_quotas = old_page.get("homeQuotas", home_quotas)
        if raw_magpie_summary is None:
            periods_page = old_page.get("magpieUsagePeriods", {})
            periods_page = {key: (dict(value, stale=True) if isinstance(value, dict) else value)
                            for key, value in periods_page.items()}
            usage_page = dict(old_page.get("magpieUsage", {}), stale=True) if isinstance(old_page.get("magpieUsage"), dict) else {"ok": False}
            routing_page = dict(old_page.get("magpieRouting", {}), stale=True) if isinstance(old_page.get("magpieRouting"), dict) else {"ok": False}
            providers_page = dict(old_page.get("magpieProviders", {}), stale=True) if isinstance(old_page.get("magpieProviders"), dict) else {"ok": False}
        else:
            periods_page = {period: data.get(lang, {}) for period, data in clean_periods.items()}
            usage_page = clean_usage.get(lang, {}) if isinstance(clean_usage, dict) else {}
            routing_page = clean_routing.get(lang, {}) if isinstance(clean_routing, dict) else {}
            providers_page = clean_providers.get(lang, {}) if isinstance(clean_providers, dict) else {}
        page_vms = clean_vms.get(lang, {})
        page_vms_detail = clean_vms_detail.get(lang, {})
        if page_vms.get("ok") is False and old_page.get("vmsData"):
            page_vms = dict(old_page["vmsData"], stale=True)
            page_vms_detail = old_page.get("vmsDetail", {})
        machine_pages[lang] = {
            "apiData": api_data,
            "sysData": clean_sysdata,
            "goalsData": public_goals,
            "reposData": _mask_local_identities(
                deep_sanitize(repos_data, mask_ips=True, mask_paths=True),
                repo_identity_markers, lang),
            "tasksData": sanitize_public_payload({"tasks": tasks_data}, lang),
            "tmuxData": sanitize_public_payload(clean_tmux, lang),
            "runtimesData": clean_runtimes,
            "agentDetails": clean_agent_details.get(lang, {}),
            "tl": clean_tl.get(lang, {}),
            "vmsData": page_vms,
            "vmsDetail": page_vms_detail,
            "extensionsData": extensions_inv,
            "homeQuotas": home_quotas,
            "magpieUsagePeriods": periods_page,
            "magpieUsage": usage_page,
            "magpieRouting": routing_page,
            "magpieProviders": providers_page,
            "magpieGroupPreview": group_preview,
            "magpieNativeHasRouting": bool((native_magpie or {}).get("trace", {}).get("routes")),
            "magpieNativeHasUsage": any(
                (usage or {}).get("calls") or (usage or {}).get("agents") or (usage or {}).get("models")
                for usage in (native_magpie or {}).get("usage", {}).values()
            ),
        }
    machine_json = {
        "ok": True,
        "generated_at": int(now),
        "pages": machine_pages,
        "chartData": chart_data,
    }
    machine_text = json.dumps(machine_json, ensure_ascii=False, separators=(",", ":"))
    # Mask personal identifiers that the privacy hook would flag
    user = os.environ.get("USER", "")
    if user:
        machine_text = re.sub(r'\b' + re.escape(user) + r'\b', "[user hidden]", machine_text, flags=re.I)
    machine_text = re.sub(r'''(?i)/(?:data/)?NAS(?:/[^\s<>"']*)?''', "[NAS path hidden]", machine_text)
    try:
        json.loads(machine_text)
    except ValueError as exc:
        raise RuntimeError("privacy sanitization made machine.json invalid") from exc
    machine_bytes = machine_text.encode("utf-8")
    if len(gzip.compress(machine_bytes)) >= _MACHINE_JSON_LIMIT:
        raise RuntimeError("machine.json exceeds 1.5 MB compressed size budget")
    os.makedirs(dest_dir, exist_ok=True)
    machine_path = os.path.join(dest_dir, "machine.json")
    tmp = machine_path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fp:
        fp.write(machine_text)
    os.replace(tmp, machine_path)
    _snapshot_progress("machine JSON privacy and write")
    state_dir = os.environ.get(
        "SVC_DASHBOARD_STATIC_STATE",
        os.path.expanduser("~/.cache/svc-dashboard-static"),
    )
    try:
        os.makedirs(state_dir, exist_ok=True)
        cache_tmp = os.path.join(state_dir, "machine.json.tmp")
        with open(cache_tmp, "wb") as fp:
            fp.write(machine_bytes)
        os.replace(cache_tmp, os.path.join(state_dir, "machine.json"))
    except OSError:
        pass
    if magpie_ok and native_magpie:
        magpie_json = {"ok": True, "generated_at": int(now), "snapshot": native_magpie}
        try:
            magpie_text = json.dumps(magpie_json, ensure_ascii=False, separators=(",", ":"))
            user = os.environ.get("USER", "")
            if user:
                magpie_text = re.sub(r'\b' + re.escape(user) + r'\b', "[user hidden]", magpie_text, flags=re.I)
            magpie_text = re.sub(r'''(?i)/(?:data/)?NAS(?:/[^\s<>"']*)?''', "[NAS path hidden]", magpie_text)
            try:
                json.loads(magpie_text)
            except ValueError:
                return
            if len(magpie_text.encode("utf-8")) >= _MAGPIE_JSON_LIMIT:
                for ledger in native_magpie.get("ledgers", {}).values():
                    if isinstance(ledger, dict) and isinstance(ledger.get("rows"), list):
                        rows = ledger["rows"]
                        rows.sort(key=lambda row: row.get("time", 0), reverse=True)
                        ledger["rows"] = rows[:100]
                for keep in (50, 20, 10, 5, 1, 0):
                    for ledger in native_magpie.get("ledgers", {}).values():
                        if isinstance(ledger, dict) and isinstance(ledger.get("rows"), list):
                            ledger["rows"] = ledger["rows"][:keep]
                    magpie_json["snapshot"] = native_magpie
                    magpie_text = json.dumps(magpie_json, ensure_ascii=False, separators=(",", ":"))
                    if len(magpie_text.encode("utf-8")) < _MAGPIE_JSON_LIMIT:
                        break
                if len(magpie_text.encode("utf-8")) >= _MAGPIE_JSON_LIMIT:
                    return
            magpie_path = os.path.join(dest_dir, "magpie.json")
            tmp = magpie_path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as fp:
                fp.write(magpie_text)
            os.replace(tmp, magpie_path)
            try:
                cache_tmp = os.path.join(state_dir, "magpie.json.tmp")
                with open(cache_tmp, "w", encoding="utf-8") as fp:
                    fp.write(magpie_text)
                os.replace(cache_tmp, os.path.join(state_dir, "magpie.json"))
            except OSError:
                pass
            _snapshot_progress("magpie JSON privacy and write")
        except Exception:
            pass
    _snapshot_progress("export complete")


def _collect_static_snapshot(lang=DEFAULT_LANG):
    now = time.time()
    raw_services = {lg: procscan.gather(lg) for lg in LANG_KEYS}
    # 脱敏占位符随语言变化: 三语页面共用同一采集快照, 因此按语言各脱敏一份。
    clean_services = {lg: sanitize_services_for_public(raw_services[lg], lg) for lg in LANG_KEYS}
    sysdata = deep_sanitize(sysinfo.sys_info(), mask_ips=True, mask_paths=True)
    chart_data = _static_chart_history(sysdata)

    g_list = goals.scan_goals()
    g_completed = goals.parse_completed_goals(limit=60)
    g_wd = goals.parse_watchdog_events(limit=80)
    commits = repos.parse_repo_commits(total=100)
    activity = read_github_snapshot().get('activity') or {}
    events = goals.merge_events(g_wd, g_completed, commits, limit=100)
    goals_data = deep_sanitize({
        "updated": now,
        "goals": g_list,
        "completed": g_completed,
        "events": events
    }, mask_ips=True, mask_paths=True)

    repos_data = deep_sanitize(repos.repo_stats(), mask_ips=True, mask_paths=True)

    # Tmux 会话全量拓扑脱敏：彻底抹除实际终端输出预览与私有路径
    raw_tmux = agents.scan_tmux_full()
    clean_tmux = {lg: sanitize_tmux_for_public(raw_tmux, lg) for lg in LANG_KEYS}

    # Agent 智能体状态脱敏与详情收集
    clean_agent_details = {}
    try:
        from svcdash.runtimes import (scan_runtimes, REGISTRY, inspect_agent_detail,
                                      refresh_quota, quota_snapshot)
        from svcdash.privacy import sanitize_runtimes_for_public
        # 发布器是独立进程，没有在线 dashboard 的内存缓存；主动采集一次，
        # 否则静态页即使保留 quota 字段也会一直没有额度水位。
        refresh_quota()
        quota_deadline = time.monotonic() + 110
        while quota_snapshot().get("running") and time.monotonic() < quota_deadline:
            time.sleep(0.25)
        _rt_raw = scan_runtimes()
        clean_runtimes = {lg: sanitize_runtimes_for_public(_rt_raw, lg) for lg in LANG_KEYS}
        # 脱敏占位符是语言相关的: 三个语言页面共用同一快照, 因此每个 agent
        # 需要按三种语言各脱敏一份, 供对应语言页面取用。
        for a in REGISTRY:
            aid = a["id"]
            for page_lang in LANG_KEYS:
                clean_agent_details.setdefault(page_lang, {})[aid] = inspect_agent_detail(
                    aid, for_public=True, lang=page_lang)
    except Exception:
        clean_runtimes = {}
        clean_agent_details = {}

    clean_tl = {lg: sanitize_tools_conf_for_public(tools_conf(), lg) for lg in LANG_KEYS}

    # Magpie 网关数据收集 (用量/路由/供应商)
    clean_magpie_periods = {}
    clean_magpie_usage = {}
    clean_magpie_routing = {}
    clean_magpie_providers = {}
    try:
        from svcdash.magpie import (
            get_magpie_usage, sanitize_magpie_usage_for_public,
            get_magpie_routing, sanitize_magpie_routing_for_public,
            get_magpie_providers, sanitize_magpie_providers_for_public
        )
        for period in ("today", "7d", "30d", "all"):
            raw = get_magpie_usage(period, force=True)
            clean_magpie_periods[period] = {lg: sanitize_magpie_usage_for_public(raw, lg) for lg in LANG_KEYS}
        raw_mp = get_magpie_usage("today")
        clean_magpie_usage = {lg: sanitize_magpie_usage_for_public(raw_mp, lg) for lg in LANG_KEYS}
        raw_routing = get_magpie_routing(force=True)
        clean_magpie_routing = {lg: sanitize_magpie_routing_for_public(raw_routing, lg) for lg in LANG_KEYS}
        raw_providers = get_magpie_providers(force=True)
        clean_magpie_providers = {lg: sanitize_magpie_providers_for_public(raw_providers, lg) for lg in LANG_KEYS}
    except Exception as e:
        print(f"[!] 采集 Magpie 数据异常: {e}")
        clean_magpie_usage = {lg: {} for lg in LANG_KEYS}
        clean_magpie_routing = {lg: {} for lg in LANG_KEYS}
        clean_magpie_providers = {lg: {} for lg in LANG_KEYS}

    # PVE 虚拟机数据与详情收集 (Windows11 / DEBIAN 等)
    clean_vms = {}
    clean_vms_detail = {}
    try:
        from svcdash.pve import (
            get_pve_vms, sanitize_pve_vms_for_public,
            get_pve_vm_detail, get_pve_vm_history, sanitize_pve_vm_detail_for_public,
        )
        raw_vms = get_pve_vms(force=True)
        clean_vms = {lg: sanitize_pve_vms_for_public(raw_vms, lg) for lg in LANG_KEYS}
        for v in (raw_vms.get("vms") or []):
            vid = str(v.get("vmid"))
            dt = get_pve_vm_detail(vid, force=True)
            hour = {"ok": dt["ok"], "period": "hour", "rrd": dt.get("rrd", []), "updated": dt["updated"]}
            if dt.get("stale"):
                hour["stale"] = True
            history = {}
            for entry in (hour, get_pve_vm_history(vid, "day", force=True),
                          get_pve_vm_history(vid, "week", force=True)):
                if entry["ok"] and any(
                    any(value is not None for key, value in point.items() if key != "time")
                    for point in entry["rrd"]
                ):
                    history[entry["period"]] = entry
            for lg in LANG_KEYS:
                public_detail = sanitize_pve_vm_detail_for_public(dt, lg)
                public_detail["history"] = history
                clean_vms_detail.setdefault(lg, {})[vid] = public_detail
    except Exception as e:
        print(f"[!] 采集 PVE 虚拟机数据异常: {e}")
        clean_vms = {lg: {"ok": False, "vms": []} for lg in LANG_KEYS}
        clean_vms_detail = {lg: {} for lg in LANG_KEYS}

    from .magpie_native import public_group_preview, public_snapshot
    try:
        native_magpie = public_snapshot()
    except Exception:
        native_magpie = {"trace":{"mine":True,"seq":0,"routes":[],"totals":{}},"usage":{}}
    group_preview = public_group_preview(native_magpie)

    from .extension_library import public_catalog
    try:
        extension_catalog = public_catalog()
    except (OSError, ValueError):
        extension_catalog = {'ok': False}

    from .extensions import public_inventory
    try:
        _, extensions = public_inventory()
    except (OSError, ValueError):
        extensions = {'ok': False}

    return {
        "extensions": extensions,
        "extension_catalog": extension_catalog,
        "native_magpie": native_magpie,
        "group_preview": group_preview,
        "now": now, "clean_services": clean_services, "sysdata": sysdata,
        "chart_data": chart_data, "goals_data": goals_data,
        "github_activity_updated_at": activity.get('updated_at', 0),
        "repos_data": repos_data, "clean_tmux": clean_tmux,
        "clean_runtimes": clean_runtimes, "clean_agent_details": clean_agent_details,
        "clean_tl": clean_tl, "clean_magpie_usage": clean_magpie_usage,
        "clean_magpie_periods": clean_magpie_periods,
        "clean_magpie_routing": clean_magpie_routing,
        "clean_magpie_providers": clean_magpie_providers,
        "clean_vms": clean_vms,
        "clean_vms_detail": clean_vms_detail,
    }


def _collect_public_tasks():
    """静态快照里的任务列表：只保留 issue 标题与摘要。

    正文、分支、机器、执行日志、编号都不采集——公开页面上出现的就是全部内容，
    不做"发布后模糊"（CSS blur 在开发者工具里一键就能去掉，不能当隐私边界）。
    带 private / secret / no-publish 标签的 issue 直接跳过。
    """
    try:
        d = read_chez_snapshot(public=True)
        if d.get("ok") is False:
            return {"items": [], "error": d.get("msg") or "chezmoi snapshot unavailable"}
        items = []
        for it in (d.get("items") or []):
            labels = [str(l).lower() for l in (it.get("labels") or [])]
            if any(l in {"private", "secret", "no-publish"} for l in labels):
                continue
            title = (it.get("title") or "").strip()
            if not title:
                continue
            items.append({"title": title, "excerpt": (it.get("excerpt") or "").strip()})
        return {"items": items[:40], "count": len(items)}
    except Exception as exc:
        return {"items": [], "error": str(exc)[:120]}


def _public_tasks_payload(lang=DEFAULT_LANG):
    data = _collect_public_tasks()
    items = []
    for it in data.get("items") or []:
        items.append({
            "title": sanitize_text(str(it.get("title") or ""))[:160],
            "excerpt": sanitize_text(str(it.get("excerpt") or ""))[:220],
        })
    return {"items": items, "count": len(items), "error": data.get("error") or ""}


def gather_static_payload(lang=DEFAULT_LANG, snapshot=None):
    """收集并脱敏全量监控与活动数据，生成独立静态 HTML 内容。
    对命令、内部私有 IP、家目录路径、Tmux 终端屏幕输出进行全方位隐私保护脱敏。
    """
    snapshot = snapshot or _collect_static_snapshot(lang)
    now = snapshot["now"]
    clean_services = (snapshot["clean_services"] or {}).get(lang, [])
    sysdata = snapshot["sysdata"]
    chart_data = snapshot["chart_data"]
    goals_data = snapshot["goals_data"]
    repos_data = snapshot["repos_data"]
    clean_tmux = (snapshot["clean_tmux"] or {}).get(lang, {})
    clean_runtimes = (snapshot["clean_runtimes"] or {}).get(lang, {})
    clean_tl = (snapshot["clean_tl"] or {}).get(lang, {})
    tasks_data = deep_sanitize({"tasks": tasks.scan_tasks(lang)}, mask_ips=True, mask_paths=True)

    # 生成预渲染骨架与完整 DOM (传空 entries 触发 lite 模式，避免服务端把内部数据硬编码到 HTML)
    body = _render_shell_core("127.0.0.1", [], now, lang, sysdata)
    # 不让静态站点把服务表留成空骨架。这里使用已经脱敏的快照生成首屏
    # HTML；前端仍会用同一份 BOOT 数据增量刷新，但即使 JS 被拦截/延迟，
    # 访客也能看到可用内容。
    body = re.sub(
        r'(<table id="svc">.*?<tbody>).*?(</tbody>)',
        lambda m: m.group(1) + _svc_rows(clean_services, lang, "127.0.0.1", readonly=True) + m.group(2),
        body,
        count=1,
        flags=re.DOTALL,
    )
    body = sanitize_text(body, mask_ips=True, mask_paths=True)

    # 路径相对化以支持无论是域名根路径还是 /repo-name/ 子路径访问
    body = body.replace('href="/static/', 'href="./static/')
    body = body.replace('src="/static/', 'src="./static/')

    # 标记只读 class
    body = body.replace('<html lang="', '<html class="is-readonly" lang="', 1)
    if '<body class="' in body:
        body = body.replace('<body class="', '<body class="is-readonly ', 1)
    else:
        body = body.replace('<body', '<body class="is-readonly"', 1)

    # 公开仓库活动是用户明确要查看的公开信号：保留提交评论、文件路径和
    # 仓库轨迹；Goal/Agent/Tmux/任务等仍走严格内容脱敏。
    public_goals = sanitize_public_payload(goals_data, lang)
    public_goals["events"] = [
        deep_sanitize(event, mask_ips=True, mask_paths=True)
        if event.get("kind") == "commit"
        else sanitize_public_payload(event, lang)
        for event in goals_data.get("events", [])
    ]

    boot = {
        "static": True,
        "readonly": True,
        "magpieNativeVersion": snapshot.get("native_version", ""),
        "magpieGroupPreview": snapshot.get("group_preview", []),
        "homeQuotas": (snapshot.get("native_magpie") or {}).get("homeQuotas", []),
        "magpieNativeHasRouting": bool((snapshot.get("native_magpie") or {}).get("trace", {}).get("routes") or (snapshot.get("native_magpie") or {}).get("groups", {}).get("groups")),
        "magpieNativeHasUsage": any(
            (usage or {}).get("calls") or (usage or {}).get("agents") or (usage or {}).get("models")
            for usage in (snapshot.get("native_magpie") or {}).get("usage", {}).values()
        ),
        "auto": 0,
        "lang": lang,
        "tsMode": False,
        "t": L10N.get(lang, L10N.get(DEFAULT_LANG, {})),
        "icons": ICONS,
        "iconFiles": icon_files(),
        "redactRe": redact_marker_re(lang),
        "tl": clean_tl,
        "apiData": {"updated": now, "services": clean_services},
        "sysData": sysdata,
        "chartData": chart_data,
        "goalsData": public_goals,
        "githubSnapshotUrl": GITHUB_SNAPSHOT_URL,
        "githubActivityUpdatedAt": snapshot.get('github_activity_updated_at', 0),
        "reposData": deep_sanitize(repos_data, mask_ips=True, mask_paths=True),
        "tasksData": sanitize_public_payload(tasks_data, lang),
        # 任务标题/摘要按字段单独脱敏：只清洗密钥、家目录、内网 IP，
        # 不套用通用 red("content")——那会把标题整条替换成"[内容已脱敏]"，
        # 列表就没法看了。正文/分支/日志在采集阶段就没有进入快照。
        "thTasks": _public_tasks_payload(lang),
        "tmuxData": sanitize_public_payload(clean_tmux, lang),
        # clean_runtimes 已由 sanitize_runtimes_for_public 处理；不要再次套用
        # 通用内容规则，否则 quota.bucket.label 会被误判为私密文本。
        "runtimesData": clean_runtimes,
        "agentDetails": (snapshot.get("clean_agent_details") or {}).get(lang, {}),
        "chezmoiIssues": read_chez_snapshot(public=True),
        "pullrequests": read_pr_snapshot(public=True),
        "extensionsData": snapshot.get("extensions", {"ok": False}),
        "extensionCatalog": snapshot.get("extension_catalog", {"ok": False}),
        "githubContributions": read_heatmap_snapshot(),
        "magpieUsagePeriods": {period: data.get(lang, {}) for period, data in (snapshot.get("clean_magpie_periods") or {}).items()},
        "magpieUsage": (snapshot.get("clean_magpie_usage") or {}).get(lang, {}),
        "magpieRouting": (snapshot.get("clean_magpie_routing") or {}).get(lang, {}),
        "magpieProviders": (snapshot.get("clean_magpie_providers") or {}).get(lang, {}),
        "vmsData": (snapshot.get("clean_vms") or {}).get(lang, {}),
        "vmsDetail": (snapshot.get("clean_vms_detail") or {}).get(lang, {}),
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()),
    }

    boot_json = json.dumps(boot, ensure_ascii=False)
    # 对完整 JSON 串进行最后的凭据检测与强制消除
    secrets_in_json = scan_for_secrets(boot_json)
    if secrets_in_json:
        print(f"[!] 警告：在导出数据中检测到敏感模式，已自动消除: {secrets_in_json}")
        boot_json = mask_secret(boot_json)

    html = body.replace("{{BOOT_JSON}}", boot_json, 1)

    # 最终全篇安全审计与脱敏
    html = sanitize_text(html, mask_ips=True, mask_paths=True)
    secrets_in_html = scan_for_secrets(html)
    if secrets_in_html:
        html = mask_secret(html)

    return html


def export_static(output_dir, lang=DEFAULT_LANG, cname=None):
    """将只读看板导出到指定目录。"""
    os.makedirs(output_dir, exist_ok=True)
    out_static = os.path.join(output_dir, "static")
    os.makedirs(out_static, exist_ok=True)

    # 复制静态资源 (app.css, app.js, icons/)
    # 需求 #138：app.js/app.css 是原样拷到公开站的，而 app.js 里可能硬编码
    # 内网 IP / Tailscale IP / 真实邮箱。只清洗 HTML 是不够的，这里对拷过去的
    # 文本资源也做一次脱敏，避免源码里的私有信息随 GitHub Pages 发布。
    for fn in ("app.css", "app.js", "magpie-view.js"):
        src = os.path.join(STATIC_DIR, fn)
        if not os.path.isfile(src):
            continue
        dst = os.path.join(out_static, fn)
        shutil.copy2(src, dst)
        try:
            text = open(dst, "r", encoding="utf-8").read()
        except (OSError, UnicodeDecodeError):
            continue
        masked = sanitize_text(text, mask_ips=True, mask_paths=True, source_code=True)
        if masked != text:
            with open(dst, "w", encoding="utf-8") as fp:
                fp.write(masked)
    icons_src = os.path.join(STATIC_DIR, "icons")
    if os.path.isdir(icons_src):
        shutil.copytree(icons_src, os.path.join(out_static, "icons"), dirs_exist_ok=True)

    # Vendor assets contain no runtime data. The snapshot transport is written
    # before upstream code starts, so the public component never calls a live API.
    native_source = os.path.join(STATIC_DIR, "magpie-native")
    native_output = os.path.join(out_static, "magpie-native")
    if os.path.isdir(native_source):
        shutil.copytree(native_source, native_output, dirs_exist_ok=True)
        for root, _dirs, files in os.walk(native_output):
            for name in files:
                if name.endswith((".js", ".css", ".html", ".json", ".svg")):
                    path = os.path.join(root, name)
                    text = open(path, encoding="utf-8").read()
                    with open(path, "w", encoding="utf-8") as fp:
                        fp.write(sanitize_text(text, mask_ips=True, mask_paths=True, source_code=True))

    # 各语言页面共用同一份采集快照，避免语言版本之间数据不一致或重复采样。
    snapshot = _collect_static_snapshot(DEFAULT_LANG)
    if os.path.isdir(native_output):
        payload = json.dumps(snapshot.get("native_magpie", {}), ensure_ascii=False).replace("</", "<\\/")
        snapshot_path = os.path.join(native_output, "snapshot.js")
        with open(snapshot_path, "w", encoding="utf-8") as fp:
            fp.write("window.SVC_MAGPIE_SNAPSHOT = " + payload + ";\n")
        index_path = os.path.join(native_output, "index.html")
        html = open(index_path, encoding="utf-8").read()
        for asset in ("snapshot.js", "readonly.js", "readonly.css"):
            digest = hashlib.sha256(open(os.path.join(native_output, asset), "rb").read()).hexdigest()[:12]
            html = re.sub(re.escape(asset) + r"\?v=[0-9a-f]+", asset + "?v=" + digest, html)
        with open(index_path, "w", encoding="utf-8") as fp: fp.write(html)
        snapshot["native_version"] = hashlib.sha256(html.encode()).hexdigest()[:12]

    # GitHub Pages/CDN 会长时间缓存静态资源；固定版本号会让旧 JS 继续运行，
    # 即使 index.html 已经更新。用本次实际资源内容生成 cache-busting 版本。
    asset_bytes = b"".join(
        open(os.path.join(out_static, fn), "rb").read()
        for fn in ("app.css", "app.js", "magpie-view.js")
        if os.path.isfile(os.path.join(out_static, fn))
    )
    asset_version = hashlib.sha256(asset_bytes).hexdigest()[:12]
    for page_lang in LANG_KEYS:
        html = gather_static_payload(lang=page_lang, snapshot=snapshot)
        html = re.sub(r'(app\.css\?v=)[^"\']+', r'\g<1>' + asset_version, html)
        html = re.sub(r'(app\.js\?v=)[^"\']+', r'\g<1>' + asset_version, html)
        html = re.sub(r'(magpie-view\.js\?v=)[^"\']+', r'\g<1>' + asset_version, html)
        filename = "index.html" if page_lang == DEFAULT_LANG else f"index-{page_lang}.html"
        with open(os.path.join(output_dir, filename), "w", encoding="utf-8") as f:
            f.write(html)

    # 创建 .nojekyll 防止 GitHub Pages 忽略特定文件夹
    with open(os.path.join(output_dir, ".nojekyll"), "w", encoding="utf-8") as f:
        f.write("")

    # 写入自定义域名 CNAME
    if cname:
        with open(os.path.join(output_dir, "CNAME"), "w", encoding="utf-8") as f:
            f.write(cname.strip() + "\n")

    return True


def deploy_gh_pages(cname=None, lang=DEFAULT_LANG):
    """将脱敏静态看板发布到 GitHub Pages (gh-pages 分支)。"""
    # 检查 git remote
    try:
        remote_url = subprocess.check_output(
            ["git", "remote", "get-url", "origin"],
            stderr=subprocess.DEVNULL, text=True
        ).strip()
    except Exception:
        print("[!] 无法获取 git 远程 origin 地址，请确认在 git 仓库内。")
        return 1

    print(f"[*] 正在收集监控快照并构建静态站点 (脱敏 + 只读)...")
    with tempfile.TemporaryDirectory(prefix="svc_gh_pages_") as tmpdir:
        export_static(tmpdir, lang=lang, cname=cname)

        # 发布前安全门禁审计
        exported_html_path = os.path.join(tmpdir, "index.html")
        with open(exported_html_path, "r", encoding="utf-8") as fp:
            findings = scan_for_secrets(fp.read())
        if findings:
            print(f"\033[31m[X] 安全门禁拦截：在生成的静态站点中发现疑似凭证，已阻止推送到公网！\033[0m")
            for name, snip in findings:
                print(f"  • {name}: {snip}")
            return 1
        print("[\033[32m✓\033[0m] 静态站点安全审计通过：未包含任何明文 API 密钥或内网 IP。")

        print(f"[*] 准备提交至远程 gh-pages 分支...")
        env = dict(os.environ)
        cmds = [
            ["git", "init"],
            ["git", "checkout", "-b", "gh-pages"],
            ["git", "config", "user.name", "svc-dashboard publisher"],
            ["git", "config", "user.email", "svc-dashboard@example.com"],
            ["git", "add", "."],
            ["git", "commit", "-m", f"Deploy static snapshot at {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime())} [skip ci]"],
            ["git", "remote", "add", "origin", remote_url],
            ["git", "push", "-f", "origin", "gh-pages"]
        ]

        for cmd in cmds:
            res = subprocess.run(cmd, cwd=tmpdir, capture_output=True, text=True, env=env)
            if res.returncode != 0 and "push" in cmd:
                print(f"[!] Git push 失败:\n{res.stderr}")
                return 1

        print("[✓] 成功推送到 origin/gh-pages 分支！")

    # 检查并配置 GitHub Pages 设置 (通过 gh CLI)
    try:
        repo_slug = "/".join(github_repository())
        m = re.search(r"[:/]([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?$", remote_url)
        if m:
            repo_slug = m.group(1)

        print(f"[*] 正在检查并配置 GitHub Pages ({repo_slug})...")
        p_check = subprocess.run(["gh", "api", f"repos/{repo_slug}/pages"],
                                 capture_output=True, text=True)
        if p_check.returncode != 0:
            print("[*] 正在为仓库启用 GitHub Pages (分支: gh-pages, 路径: /)...")
            p_init = subprocess.run(
                ["gh", "api", "-X", "POST", f"repos/{repo_slug}/pages",
                 "-f", "source[branch]=gh-pages", "-f", "source[path]=/"],
                capture_output=True, text=True
            )
            if p_init.returncode == 0:
                print("[✓] GitHub Pages 服务已成功开启！")
            else:
                print(f"[!] GitHub Pages 启用响应: {p_init.stderr.strip() or p_init.stdout.strip()}")
        else:
            print("[✓] GitHub Pages 处于启用状态。")

        if cname:
            print(f"[*] 正在配置自定义域名: {cname}...")
            p_cname = subprocess.run(
                ["gh", "api", "-X", "PUT", f"repos/{repo_slug}/pages",
                 "-f", f"cname={cname.strip()}"],
                capture_output=True, text=True
            )
            if p_cname.returncode == 0:
                print(f"[✓] 自定义域名 {cname} 已成功绑定至 GitHub Pages！")
            else:
                print(f"[!] CNAME 配置返回: {p_cname.stderr.strip() or p_cname.stdout.strip()}")
    except Exception as e:
        print(f"[!] 自动化配置 Pages 遇到小提示: {e}")

    owner, repository = github_repository()
    default_url = f"https://{cname}" if cname else f"https://{owner}.github.io/{repository}/"
    print(f"\n==========================================")
    print(f" 部署完成！访问地址: {default_url}")
    print(f"==========================================")
    return 0
