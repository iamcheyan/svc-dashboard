#!/usr/bin/env python3
"""Generate sanitized machine and Magpie JSON for the public dashboard."""
import gzip
import json
import math
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime

from svcdash import procscan, sysinfo, goals, repos, tasks, agents
from svcdash.config import DEFAULT_LANG
from svcdash.i18n import LANG_KEYS
from svcdash.tools import tools_conf
from svcdash.extensions import public_inventory
from svcdash import extension_snapshot
from svcdash.pve import sanitize_pve_vms_for_public, sanitize_pve_vm_detail_for_public
from svcdash import pve, machines, workbench

from svcdash.privacy import (
    sanitize_services_for_public,
    sanitize_tmux_for_public,
    sanitize_tools_conf_for_public,
    sanitize_public_payload,
    deep_sanitize,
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


def _collect_runtime_snapshot():
    """Read the quota file already on disk. Do not spawn agent-quota during publish."""
    from svcdash.runtimes import scan_runtimes, inspect_agent_detail, quota_snapshot
    quota_snapshot()
    return scan_runtimes(), inspect_agent_detail


# Machine snapshots run every 30 minutes. A fresh walk now takes about 40 s
# and 145 MB; only reuse a cache younger than 20 minutes, so each publication
# samples Magpie again instead of showing an hours-old day.
_MAGPIE_REUSE_SECONDS = 20 * 60


def _reusable_native_magpie():
    from svcdash.magpie import _PUBLIC_CACHE_DIR, read_public_cache
    path = os.path.join(_PUBLIC_CACHE_DIR, "magpie-native.json")
    try:
        if time.time() - os.path.getmtime(path) > _MAGPIE_REUSE_SECONDS:
            return None
    except OSError:
        return None
    from svcdash.magpie_native import snapshot_is_publishable
    data = read_public_cache("native")
    return data if snapshot_is_publishable(data) else None


def _native_magpie_cache_saved_at(snapshot):
    """Return the cache file write time only when it stores this native snapshot."""
    from svcdash.magpie import _PUBLIC_CACHE_DIR, read_public_cache
    from svcdash.magpie_native import snapshot_is_publishable
    cached = read_public_cache("native")
    if not snapshot_is_publishable(cached) or not isinstance(snapshot, dict):
        return None
    candidate = dict(snapshot)
    candidate.pop("maskingRecent", None)  # transient exporter handoff, never stored
    candidate.pop("stale", None)  # exporter annotation, never stored
    if candidate != cached:
        return None
    try:
        saved_at = os.path.getmtime(os.path.join(_PUBLIC_CACHE_DIR, "magpie-native.json"))
    except OSError:
        return None
    if not math.isfinite(saved_at) or saved_at <= 0:
        return None
    return int(saved_at)


def _start_native_magpie_process():
    fd, path = tempfile.mkstemp(prefix="svc-magpie-snapshot-", suffix=".json")
    os.close(fd)
    os.unlink(path)
    code = "import json,sys; from svcdash.magpie_native import public_snapshot; value=public_snapshot(); open(sys.argv[1],'w',encoding='utf-8').write(json.dumps(value,ensure_ascii=False,separators=(',',':')))"
    process = subprocess.Popen([sys.executable, "-c", code, path], cwd=os.path.dirname(os.path.dirname(__file__)),
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=None if os.environ.get("SVC_SNAPSHOT_TIMING") == "1" else subprocess.DEVNULL,
                               close_fds=True)
    return process, path


MAGPIE_BUDGET_SECONDS = 95
MAGPIE_MIN_WAIT_SECONDS = 25


def _magpie_wait_budget(elapsed):
    """Leave the Magpie collector real time even after a slow earlier stage.

    The unit allows 300 s; before this floor a 97 s system collection gave the
    collector a zero wait, so the day's snapshot silently lost magpie.json.
    """
    return max(MAGPIE_MIN_WAIT_SECONDS, MAGPIE_BUDGET_SECONDS - elapsed)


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


_MAGPIE_PERIODS = ("today", "7d", "30d", "all")


def _usage_period_has_data(row, period):
    # Legacy pages could store a last:24h row under a different period.
    return (
        isinstance(row, dict) and row.get("ok", True) is True
        and row.get("period", period) == period
        and ((type(row.get("calls")) is int and row["calls"] > 0)
             or any(isinstance(row.get(key), list) and row[key] for key in ("agents", "models")))
    )


def _summary_has_data(summary):
    """A usable usage period carries calls or rankings, not just ok:true."""
    if not isinstance(summary, dict):
        return False
    return any(_usage_period_has_data(row, period) for period, row in summary.get("usage", {}).items())


def _mask_local_identities(value, identities, lang):
    if isinstance(value, dict):
        return {key: _mask_local_identities(item, identities, lang) for key, item in value.items()}
    if isinstance(value, list):
        return [_mask_local_identities(item, identities, lang) for item in value]
    if isinstance(value, str) and any(identity.casefold() in value.casefold() for identity in identities):
        return red("content", lang)
    return value


def _magpie_summary_from_native(snapshot):
    usage = snapshot.get("usage")
    usage = usage if isinstance(usage, dict) else {}
    trace = snapshot.get("trace")
    trace = trace if isinstance(trace, dict) else {}
    groups = snapshot.get("groups") or {}
    groups = groups if isinstance(groups, dict) else {}
    fetched_at = None
    sampled_at = trace.get("now")
    if isinstance(sampled_at, str):
        try:
            sample_time = datetime.fromisoformat(sampled_at.replace("Z", "+00:00"))
            if sample_time.tzinfo is not None:
                timestamp = int(sample_time.timestamp())
                if timestamp > 0:
                    fetched_at = timestamp
        except (ValueError, OverflowError):
            pass
    routes = trace.get("routes")
    routing = {"ok": False}
    if trace.get("ok", True) is True and isinstance(routes, list) and (routes or fetched_at is not None):
        routing = {"ok": True, "routes": routes, "totals": trace.get("totals", {}),
                   "groups": groups.get("groups", []), "pools": groups.get("pools", []),
                   "fetched_at": fetched_at}
        if snapshot.get("stale") or trace.get("stale"):
            routing["stale"] = True

    def period_data(period):
        value = usage.get(period)
        if not _usage_period_has_data(value, period):
            return {"ok": False}
        result = dict(value, ok=True)
        if snapshot.get("stale"):
            result["stale"] = True
        return result

    return {
        "usage": {period: period_data(period) for period in _MAGPIE_PERIODS},
        "routing": routing,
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


def _machine_chart_history(limit=32):
    """Record a short, real one-second burst during the existing publish job.

    Keep the last complete recording on failure; never join samples separated by
    a half-hour publish interval or fill gaps with invented points.
    """
    state_dir = os.environ.get(
        "SVC_DASHBOARD_STATIC_STATE",
        os.path.expanduser("~/.cache/svc-dashboard-static"),
    )
    state_path = os.path.join(state_dir, "chart.json")
    previous = []
    try:
        with open(state_path, encoding="utf-8") as fp:
            previous = json.load(fp)
        if not isinstance(previous, list):
            previous = []
    except (OSError, ValueError):
        pass

    history = []
    # The first reading establishes the CPU counter baseline. Each subsequent
    # point is a measured delta, not a duplicate or interpolated value.
    try:
        sysinfo.sys_chart_info()
        for _ in range(limit):
            time.sleep(1)
            sample = sysinfo.sys_chart_info()
            if not sample or sample.get("cpu_usage") is None:
                return previous
            mem = sample.get("mem") or {}
            history.append({
                "t": int(time.time() * 1000), "load": (sample.get("loadavg") or [None])[0],
                "cpu": sample["cpu_usage"], "mem": mem.get("percent"),
                "swap": mem.get("swap_percent"),
            })
    except Exception:
        return previous

    try:
        os.makedirs(state_dir, exist_ok=True)
        tmp = state_path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fp:
            json.dump(history, fp, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, state_path)
    except OSError:
        pass
    return history


def _remote_chart_history(limit=32):
    """Record a 1-second burst on grok-bot matching PVE's 32-point window."""
    return machines.collect_remote_chart(limit=limit)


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
    # Start the Magpie collector before the slow system scan: it needs ~50 s of
    # its own, and starting it after a 97 s scan gave it no time at all.
    reused_magpie = _reusable_native_magpie() if os.environ.get("SVC_MACHINE_REUSE_MAGPIE") == "1" else None
    try:
        native_magpie_job = None if reused_magpie else _start_native_magpie_process()
    except Exception:
        native_magpie_job = None
    from svcdash import home_magpie
    home_usage_job = _start_bounded_call(home_magpie.collect)
    masking_job = _start_bounded_call(__import__('svcdash.masking_snapshot', fromlist=['collect']).collect)
    extension_job = _start_bounded_call(extension_snapshot.collect)
    chart_job = _start_bounded_call(_machine_chart_history)
    remote_chart_job = _start_bounded_call(_remote_chart_history)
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
    _snapshot_progress("system and service collection")
    previous_machine = _read_previous_json(dest_dir, "machine.json", previous_data_dir)
    machines_data = machines.collect(sysdata, system_supplied=True, refresh_remote=True)
    from svcdash import grok_wake
    if (grok_wake.is_configured() and grok_wake.webhook_enabled() and
            any(m.get('id') == 'grok-bot' and m.get('status') != 'online'
                for m in machines_data.get('machines', []))):
        _snapshot_progress("waking grok-bot via configured webhook")
        wake_code, wake_res = grok_wake.trigger(reason='snapshot')
        if wake_code == 200:
            if wake_res.get('woke'):
                time.sleep(10)
            machines_data = machines.collect(sysdata, system_supplied=True, refresh_remote=True)
    old_cards = [m for page in ((previous_machine or {}).get("pages") or {}).values()
                 for m in (((page or {}).get("machinesData") or {}).get("machines") or [])
                 if isinstance(m, dict) and m.get("id") == "grok-bot"]
    current_cards = machines_data.get("machines", []) if isinstance(machines_data, dict) else []
    if old_cards:
        current = next((m for m in current_cards if isinstance(m, dict) and m.get("id") == "grok-bot"), None)
        if current and current.get("status") == "unknown":
            machines_data = dict(machines_data)
            machines_data["machines"] = [
                dict(old_cards[0], status="unknown") if m is current else m
                for m in current_cards
            ]
    if sysdata is None:
        sysdata = {"cpu_usage": None}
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
        if reused_magpie is not None:
            native_magpie = reused_magpie
            magpie_ok = True
            _snapshot_progress("Magpie native snapshot reused from cache")
        elif native_magpie_job is None:
            raise RuntimeError("Magpie snapshot collector unavailable")
        else:
            budget = _magpie_wait_budget(time.monotonic() - collection_started)
            native_magpie = _wait_native_magpie_process(native_magpie_job, budget)
            magpie_ok = isinstance(native_magpie, dict)
            _snapshot_progress("Magpie native snapshot")
    except Exception as exc:
        elapsed = time.monotonic() - collection_started
        _snapshot_progress(
            f"Magpie collection failed ({type(exc).__name__}) after {elapsed:.0f}s; using cached fields")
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
        if not home_quotas:
            # An empty list means the reused cache carried no allowances.
            home_quotas = public_home_quotas()
    except Exception:
        _snapshot_progress("home quota fallback")
        group_preview = []
        home_quotas = []
    try:
        inventory_status, extensions_inv = public_inventory()
        if inventory_status != 200 or not isinstance(extensions_inv, dict) or extensions_inv.get("ok") is not True:
            extensions_inv = {"ok": False}
    except (OSError, ValueError):
        extensions_inv = {"ok": False}
    raw_magpie_summary = _magpie_summary_from_native(native_magpie) if magpie_ok else None
    # Keep the existing usage gate for provider details and source-cache metadata.
    page_summary = raw_magpie_summary if _summary_has_data(raw_magpie_summary) else None
    if raw_magpie_summary is not None and page_summary is None:
        _snapshot_progress("Magpie summary has no usage counts; keeping previous usage data")
    _snapshot_progress("machine data assembly")
    try:
        from svcdash.magpie_native import public_group_preview
        group_preview = public_group_preview(native_magpie or {})
    except Exception:
        group_preview = []
    # Reuse the exporter’s previous sanitized fields when upstream refresh fails.
    previous_machine = _read_previous_json(dest_dir, "machine.json", previous_data_dir)
    previous_magpie = _read_previous_json(dest_dir, "magpie.json", previous_data_dir)
    previous_snapshot = (previous_magpie or {}).get("snapshot")
    if not magpie_ok and previous_snapshot and \
            _summary_has_data(_magpie_summary_from_native(previous_snapshot)):
        native_magpie = previous_snapshot or native_magpie
        if isinstance(native_magpie, dict):
            native_magpie["stale"] = True
            home_quotas = native_magpie.get("homeQuotas", home_quotas)
            group_preview = native_magpie.get("groupPreview", group_preview)
    source_cache_saved_at = (
        (previous_magpie or {}).get("source_cache_saved_at")
        if not magpie_ok and native_magpie is previous_snapshot
        else _native_magpie_cache_saved_at(native_magpie)
    )
    from svcdash.magpie import (
        sanitize_magpie_providers_for_public, sanitize_magpie_routing_for_public,
        sanitize_magpie_usage_for_public,
    )
    raw_usage = (raw_magpie_summary or {}).get("usage", {})
    raw_routing = (raw_magpie_summary or {}).get("routing", {})
    native_usage = (native_magpie or {}).get("usage")
    native_trace = (native_magpie or {}).get("trace")
    from .magpie_update import status as magpie_update_status
    update_status = magpie_update_status()
    try:
        home_magpie_today = _wait_bounded_call(home_usage_job, 1)
    except Exception:
        home_magpie_today = {"ok": False}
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
        prior_routing = old_page.get("magpieRouting")
        routing_page = (dict(prior_routing, stale=True)
                        if isinstance(prior_routing, dict) and prior_routing.get("ok") is True
                        else {"ok": False})
        if raw_routing.get("ok"):
            try:
                clean_routing = sanitize_magpie_routing_for_public(raw_routing, lang)
                routes = clean_routing["routes"]
                completed = [row for row in routes if isinstance(row, dict) and row.get("done") is True]
                if completed:
                    clean_routing["routes"] = sorted(completed, key=lambda row: row.get("seq", 0), reverse=True)[:100]
                    routing_page = clean_routing
            except Exception:
                pass
        if not magpie_ok:
            group_preview = old_page.get("magpieGroupPreview", group_preview)
            home_quotas = old_page.get("homeQuotas", home_quotas)
        previous_periods = old_page.get("magpieUsagePeriods")
        previous_periods = previous_periods if isinstance(previous_periods, dict) else {}
        periods_page = {}
        for period in _MAGPIE_PERIODS:
            current = raw_usage.get(period, {})
            if current.get("ok"):
                try:
                    periods_page[period] = sanitize_magpie_usage_for_public(current, lang)
                    continue
                except Exception:
                    pass
            prior = previous_periods.get(period)
            if period == "today" and not _usage_period_has_data(prior, period):
                prior = old_page.get("magpieUsage")
            periods_page[period] = (dict(prior, ok=True, stale=True) if _usage_period_has_data(prior, period)
                                    else {"ok": False})
        usage_page = periods_page["today"]
        prior_providers = old_page.get("magpieProviders")
        providers_page = dict(prior_providers, stale=True) if isinstance(prior_providers, dict) else {"ok": False}
        if page_summary is not None:
            try:
                providers_page = sanitize_magpie_providers_for_public(page_summary["providers"], lang)
            except Exception:
                pass
        extensions_page = extensions_inv
        prior_inventory = old_page.get("extensionsData")
        if not extensions_inv["ok"] and isinstance(prior_inventory, dict) and prior_inventory.get("ok") is True:
            sampled_at = prior_inventory.get("sampledAt")
            if (isinstance(prior_inventory.get("nodes"), list)
                    and type(sampled_at) in (int, float) and 0 < sampled_at < math.inf):
                extensions_page = prior_inventory
        page_vms = clean_vms.get(lang, {})
        page_vms_detail = clean_vms_detail.get(lang, {})
        if page_vms.get("ok") is False and old_page.get("vmsData"):
            page_vms = dict(old_page["vmsData"], stale=True)
            page_vms_detail = old_page.get("vmsDetail", {})
        machine_pages[lang] = {
            "apiData": api_data,
            "sysData": clean_sysdata,
            "machinesData": machines.public_data(machines_data),
            "homeMagpieToday": home_magpie_today,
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
            "extensionsData": extensions_page,
            "homeQuotas": home_quotas,
            "magpieUsagePeriods": periods_page,
            "magpieUsage": usage_page,
            "magpieRouting": routing_page,
            "magpieProviders": providers_page,
            "magpieGroupPreview": group_preview,
            "magpieUpdate": update_status,
            "magpieNativeHasRouting": isinstance(native_trace, dict) and bool(native_trace.get("routes")),
            "magpieNativeHasUsage": isinstance(native_usage, dict) and any(
                _usage_period_has_data(row, period) for period, row in native_usage.items()
            ),
        }
    try:
        chart_data = _wait_bounded_call(chart_job, max(0, 70 - (time.monotonic() - collection_started)))
    except Exception as exc:
        _snapshot_progress(f"chart collection failed ({type(exc).__name__}); using previous recording")
        chart_data = (previous_machine or {}).get("chartData", [])
    previous_chart = (previous_machine or {}).get("chartData") or []
    if len(chart_data or []) < 8 and len(previous_chart) > len(chart_data or []):
        _snapshot_progress("short chart recording; keeping the previous window")
        chart_data = previous_chart
    try:
        grok_chart_data = _wait_bounded_call(remote_chart_job, max(0, 75 - (time.monotonic() - collection_started)))
    except Exception as exc:
        _snapshot_progress(f"remote chart collection failed ({type(exc).__name__}); using previous recording")
        grok_chart_data = (previous_machine or {}).get("grokChartData") or machines_data.get('grokChartData', [])
    previous_grok_chart = (previous_machine or {}).get("grokChartData") or []
    if len(grok_chart_data or []) < 8 and len(previous_grok_chart) > len(grok_chart_data or []):
        grok_chart_data = previous_grok_chart
    if not grok_chart_data:
        grok_chart_data = machines_data.get('grokChartData', [])
    try:
        wb_snapshot = workbench.public_snapshot()
    except Exception:
        wb_snapshot = (previous_machine or {}).get("workbenchSnapshot")
    machine_json = {
        "ok": True,
        "generated_at": int(now),
        "pages": machine_pages,
        "chartData": chart_data,
        "grokChartData": grok_chart_data,
        "pveChartData": machines_data.get('pveChartData', []),
    }
    if isinstance(wb_snapshot, dict) and wb_snapshot.get("document"):
        machine_json["workbenchSnapshot"] = wb_snapshot
    if page_summary is not None and source_cache_saved_at is not None:
        machine_json["source_cache_saved_at"] = source_cache_saved_at
    try:
        catalog = _wait_bounded_call(extension_job, max(0, 85 - (time.monotonic() - collection_started)))
    except Exception:
        catalog = None
    if not extension_snapshot.valid_snapshot(catalog):
        catalog = (previous_machine or {}).get('extensionCatalog')
    if extension_snapshot.valid_snapshot(catalog):
        machine_json['extensionCatalog'] = catalog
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
    try:
        from svcdash.console_desktop import blurred_preview
        preview_bytes = blurred_preview()
        if preview_bytes:
            preview_path = os.path.join(dest_dir, "tailremote-preview.jpg")
            preview_tmp = preview_path + ".tmp"
            with open(preview_tmp, "wb") as fp:
                fp.write(preview_bytes)
            os.replace(preview_tmp, preview_path)
            _snapshot_progress("blurred TailRemote preview captured")
    except Exception:
        _snapshot_progress("TailRemote preview unavailable; previous published preview may be retained")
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
        if source_cache_saved_at is not None:
            magpie_json["source_cache_saved_at"] = source_cache_saved_at
        try:
            from svcdash.masking_snapshot import project_recent, valid_snapshot
            masking = None
            try:
                masking = _wait_bounded_call(masking_job, max(3, 98 - (time.monotonic() - collection_started)))
            except Exception:
                _snapshot_progress("masking summary collection failed; no masking data published")
            # The native collector projects only allowlisted route metadata.
            # Keep the handoff field out of the published snapshot itself.
            recent = native_magpie.pop("maskingRecent", None)
            if recent is None:
                # A reused cache does not carry the handoff field; its trace
                # routes still hold the numeric counts, so rebuild the list.
                trace = native_magpie.get("trace")
                routes = trace.get("routes") if isinstance(trace, dict) else None
                if isinstance(routes, list):
                    recent = project_recent(routes)
            native_magpie.pop("masking", None)
            magpie_json = deep_sanitize(magpie_json)
            native_magpie = magpie_json["snapshot"]
            if valid_snapshot(masking):
                report = dict(masking)
                if recent is not None and not native_magpie.get("stale"):
                    report["recent"] = recent
                if valid_snapshot(report):
                    native_magpie["masking"] = report
                else:
                    _snapshot_progress("masking report failed the closed-schema gate; not published")
            elif masking is not None:
                _snapshot_progress("masking summary failed the closed-schema gate; not published")
            # Defence in depth: the publisher's scan stays fail-closed, so strip
            # any credential-shaped string from the source before serializing.
            from svcdash.privacy import scrub_secrets
            magpie_json = scrub_secrets(magpie_json)
            native_magpie = magpie_json["snapshot"]
            magpie_text = json.dumps(magpie_json, ensure_ascii=False, separators=(",", ":"))
            if len(magpie_text.encode("utf-8")) >= _MAGPIE_JSON_LIMIT:
                for ledger in native_magpie.get("ledgers", {}).values():
                    if isinstance(ledger, dict) and isinstance(ledger.get("rows"), list):
                        rows = ledger["rows"]
                        rows.sort(key=lambda row: row.get("time", 0), reverse=True)
                        ledger["rows"] = rows[:100]
                ledger_rows = {
                    id(ledger): list(ledger["rows"])
                    for ledger in native_magpie.get("ledgers", {}).values()
                    if isinstance(ledger, dict) and isinstance(ledger.get("rows"), list)
                }

                def trim_ledgers(document):
                    text = ""
                    for keep in (50, 20, 10, 5, 1, 0):
                        for ledger in document["snapshot"].get("ledgers", {}).values():
                            if isinstance(ledger, dict) and isinstance(ledger.get("rows"), list):
                                ledger["rows"] = ledger_rows[id(ledger)][:keep]
                        text = json.dumps(document, ensure_ascii=False, separators=(",", ":"))
                        if len(text.encode("utf-8")) < _MAGPIE_JSON_LIMIT:
                            break
                    return text
                magpie_text = trim_ledgers(magpie_json)
                if len(magpie_text.encode("utf-8")) >= _MAGPIE_JSON_LIMIT and 'masking' in magpie_json["snapshot"]:
                    # The newest section gives way first, so existing ledgers keep
                    # the rows they had before aggregates were published.
                    magpie_json["snapshot"].pop('masking', None)
                    native_magpie = magpie_json["snapshot"]
                    magpie_text = trim_ledgers(magpie_json)
                if len(magpie_text.encode("utf-8")) >= _MAGPIE_JSON_LIMIT:
                    _snapshot_progress("Magpie JSON exceeds the publication size budget")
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
        except (OSError, TypeError, ValueError) as exc:
            _snapshot_progress(f"Magpie JSON write failed ({type(exc).__name__})")
    _snapshot_progress("export complete")
