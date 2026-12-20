"""Fixed peer transport with persistent disk cache and fast cooldown for remote Magpie."""
import fcntl
import inspect
import json
import os
import shlex
import subprocess
import threading
import time
import urllib.parse
from threading import BoundedSemaphore

from . import config, home_magpie

_slots = BoundedSemaphore(4)
_LIMIT = 32 * 1024 * 1024
_FAILED = (502, 'application/json', b'{"error":"Remote Magpie unavailable"}')

_CACHE_LOCK = threading.Lock()
_CACHE = {}        # key -> (fresh_until, stale_until, (status, content_type, data), cached_at)
_INFLIGHT = {}     # key -> (Event, [result])
_PEER_DOWN_UNTIL = 0.0
_LAST_SEEN_AT = 0.0
_DISK_LOADED = False
_CACHE_MAX = 256
_STALE_WINDOW = 7 * 86400.0   # keep last verified remote snapshot across sleeps (7 days)
_COOLDOWN_SECONDS = 20.0
_MAX_SSH_TIMEOUT = 7.0
_DISK_ENTRY_MAX_BYTES = 1024 * 1024   # cap per-entry persisted size (1 MB)
_DISK_MAX_ENTRIES = 48

_DISK_CACHE_PATH = os.environ.get(
    'SVC_DASHBOARD_GROK_MAGPIE_CACHE',
    str(config.SERVICE_HOME / '.local/state/svc-dashboard/grok-magpie-cache.json'),
)

_PERSISTABLE_PATHS = frozenset({
    'state', 'settings', 'providers', 'groups', 'caller-keys', 'model-loads',
    'speeds', 'usage', 'usage/quotas', 'usage/quotas/history',
    'usage/heatmap', 'usage/traffic', 'usage/requests',
    'gateway/trace', 'gateway/history', 'sessions', 'sessions/active',
    'sessions/recent', 'sessions/stats', 'sessions/overview',
})


def _ttl_for(path):
    if path.startswith('icons/'):
        return 3600.0
    if path in ('gateway/trace', 'gateway/history', 'gateway/route', 'gateway/call'):
        return 5.0
    if path in ('state', 'settings', 'providers', 'groups', 'caller-keys',
                'model-loads', 'upstream', 'drift', 'speeds', 'model-price'):
        return 30.0
    if path.startswith(('usage', 'sessions', 'context')) or path == 'gateway/session-titles':
        return 30.0
    return 15.0


def _normalize_query(path, query):
    # Never hold an SSH slot hostage for 20s on a Magpie trace long-poll.
    if path == 'gateway/trace' and query:
        qs = urllib.parse.parse_qs(query, keep_blank_values=True)
        if 'wait' in qs:
            qs.pop('wait', None)
            return urllib.parse.urlencode(qs, doseq=True)
    return query


def _disk_key(path, query):
    return f'{path}?{query}' if query else path


def _load_disk_cache_locked():
    global _DISK_LOADED, _LAST_SEEN_AT
    if _DISK_LOADED:
        return
    _DISK_LOADED = True
    try:
        with open(_DISK_CACHE_PATH, encoding='utf-8') as f:
            raw = f.read(16 * 1024 * 1024 + 1)
        if len(raw) > 16 * 1024 * 1024:
            return
        payload = json.loads(raw)
    except (OSError, ValueError, TypeError):
        return
    if not isinstance(payload, dict):
        return
    entries = payload.get('entries')
    if not isinstance(entries, dict):
        return
    now_wall = time.time()
    now_mono = time.monotonic()
    last_seen = payload.get('last_seen_at')
    if isinstance(last_seen, (int, float)) and last_seen > _LAST_SEEN_AT:
        _LAST_SEEN_AT = float(last_seen)
    for dkey, item in entries.items():
        if not isinstance(dkey, str) or not isinstance(item, dict):
            continue
        cached_at = item.get('cached_at')
        ctype = item.get('content_type')
        body_text = item.get('body')
        if (not isinstance(cached_at, (int, float)) or not isinstance(ctype, str) or
                not isinstance(body_text, str)):
            continue
        age = max(0.0, now_wall - cached_at)
        if age > _STALE_WINDOW:
            continue
        path, _, query = dkey.partition('?')
        if path not in _PERSISTABLE_PATHS:
            continue
        key = (path, query, None)
        if key not in _CACHE:
            data = body_text.encode('utf-8')
            # Loaded from disk: mark fresh_until = 0 so first live call refreshes when peer is up,
            # while stale_until stays valid so sleeping peer is served instantaneously!
            _CACHE[key] = (0.0, now_mono + (_STALE_WINDOW - age), (200, ctype, data), float(cached_at))


_PERSIST_THREAD = None


def _persist_disk_snapshot(path, snapshot_entries, last_seen_at):
    try:
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        with open(path + '.lock', 'a', encoding='utf-8') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            tmp = path + '.tmp'
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, 'w', encoding='utf-8') as f:
                json.dump({'last_seen_at': int(last_seen_at), 'entries': snapshot_entries},
                          f, ensure_ascii=False, separators=(',', ':'))
            if os.geteuid() == 0:
                try:
                    st_home = config.SERVICE_HOME.stat()
                    os.chown(tmp, st_home.st_uid, st_home.st_gid)
                except OSError:
                    pass
            os.replace(tmp, path)
    except OSError:
        pass


def flush_disk_cache(timeout=2.0):
    th = _PERSIST_THREAD
    if th is not None and th.is_alive():
        th.join(timeout=timeout)


def _schedule_disk_persist_locked():
    """Collect a compact serializable copy of persistable entries and write off-lock."""
    global _PERSIST_THREAD
    items = []
    for (path, query, body), (_, _, resp, cached_at) in _CACHE.items():
        if body is not None or path not in _PERSISTABLE_PATHS:
            continue
        status, ctype, data = resp
        if status != 200 or len(data) > _DISK_ENTRY_MAX_BYTES:
            continue
        if 'json' not in ctype.lower():
            continue
        items.append((cached_at, _disk_key(path, query), ctype, data))
    items.sort(key=lambda row: row[0], reverse=True)
    snapshot = {}
    for cached_at, dkey, ctype, data in items[:_DISK_MAX_ENTRIES]:
        try:
            text = data.decode('utf-8')
        except UnicodeDecodeError:
            continue
        snapshot[dkey] = {'cached_at': int(cached_at), 'content_type': ctype, 'body': text}
    last_seen = _LAST_SEEN_AT
    dest_path = _DISK_CACHE_PATH
    th = threading.Thread(target=_persist_disk_snapshot, args=(dest_path, snapshot, last_seen), daemon=True)
    _PERSIST_THREAD = th
    th.start()


def clear_cooldown():
    """Allow an immediate live probe after a wake trigger."""
    global _PEER_DOWN_UNTIL
    with _CACHE_LOCK:
        _PEER_DOWN_UNTIL = 0.0
        # Expire fresh TTLs so the next read actively probes grok-bot while keeping stale fallbacks
        for key, (_, stale_until, resp, cached_at) in list(_CACHE.items()):
            _CACHE[key] = (0.0, stale_until, resp, cached_at)


def peer_status():
    """Return non-sensitive reachability and persistent cache metadata for grok-bot."""
    now = time.monotonic()
    with _CACHE_LOCK:
        _load_disk_cache_locked()
        cooling = _PEER_DOWN_UNTIL > now
        cooldown_left = max(0, int(round(_PEER_DOWN_UNTIL - now))) if cooling else 0
        last_seen = int(_LAST_SEEN_AT) if _LAST_SEEN_AT > 0 else None
        has_cache = any(resp[0] == 200 for _, (_, _, resp, _) in _CACHE.items())
    return {
        'online': not cooling and last_seen is not None,
        'sleeping': cooling,
        'cooldownRemaining': cooldown_left,
        'lastSeenAt': last_seen,
        'hasCache': has_cache,
    }


def cached_at_for(path, query=''):
    query = _normalize_query(path, query)
    with _CACHE_LOCK:
        _load_disk_cache_locked()
        entry = _CACHE.get((path, query, None))
        return int(entry[3]) if entry else None


# Use the same credential discovery as the daily collector. It runs on the peer;
# neither the credential nor stderr crosses into the HTTP response.
_SCRIPT = '''import os, re, json, subprocess, sys, urllib.request, urllib.error
from pathlib import Path
''' + inspect.getsource(home_magpie._NoRedirect) + inspect.getsource(home_magpie._remote_key) + '''
path, query, body, timeout, limit = json.loads(sys.argv[1])
try:
    key = _remote_key()
    headers = {"Accept": "application/json"}
    if key:
        headers["Cookie"] = "magpie_web_3426=" + key
    if body is not None:
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request("http://127.0.0.1:3426/api/" + path + ("?" + query if query else ""),
                                     headers=headers, data=body.encode() if body is not None else None)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    with opener.open(request, timeout=timeout) as response:
        raw = response.read(limit + 1)
        if len(raw) > limit:
            sys.exit(1)
        sys.stdout.buffer.write(json.dumps([response.status, response.headers.get("Content-Type", "application/json")]).encode() + b"\\n" + raw)
except urllib.error.HTTPError as error:
    if 400 <= error.code <= 499:
        sys.stdout.buffer.write(json.dumps([error.code, "application/json"]).encode() + b"\\n" + b'{"error":"Remote Magpie request failed"}')
    else:
        sys.exit(1)
except Exception:
    sys.exit(1)
'''


def _fetch_uncached(path, query, body, timeout):
    bounded = min(float(timeout), 5.0)
    if not _slots.acquire(timeout=bounded):
        return _FAILED
    try:
        args = json.dumps([path, query, body.decode() if body is not None else None, bounded, _LIMIT])
        completed = subprocess.run(['tailscale', 'ssh', 'box@grok-bot',
                                    'python3 -c ' + shlex.quote(_SCRIPT) + ' ' + shlex.quote(args)],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                   timeout=_MAX_SSH_TIMEOUT, check=True)
        header, _, data = completed.stdout.partition(b'\n')
        status, content_type = json.loads(header)
        if len(data) > _LIMIT or not isinstance(content_type, str) or '\r' in content_type or '\n' in content_type:
            return _FAILED
        return status, content_type, data
    except (OSError, subprocess.SubprocessError, ValueError):
        return _FAILED
    finally:
        _slots.release()


def read(path, query, body, timeout):
    global _PEER_DOWN_UNTIL, _LAST_SEEN_AT
    query = _normalize_query(path, query)
    ttl = _ttl_for(path)
    key = (path, query, body)
    now = time.monotonic()
    waiter = None
    stale_fallback = None
    stale_cached_at = 0.0
    with _CACHE_LOCK:
        _load_disk_cache_locked()
        cached = _CACHE.get(key)
        if cached:
            if cached[0] > now:
                return cached[2]
            if cached[1] > now:
                stale_fallback = cached[2]
                stale_cached_at = cached[3]
        if _PEER_DOWN_UNTIL > now:
            return stale_fallback or _FAILED
        existing = _INFLIGHT.get(key)
        if existing is not None:
            waiter = existing
        else:
            ev = threading.Event()
            holder = [stale_fallback or _FAILED]
            _INFLIGHT[key] = (ev, holder)
    if waiter is not None:
        ev, holder = waiter
        ev.wait(timeout=_MAX_SSH_TIMEOUT + 2)
        return holder[0]
    result = _FAILED
    fetched = _FAILED
    try:
        fetched = _fetch_uncached(path, query, body, timeout)
        result = fetched if fetched[0] == 200 or stale_fallback is None else stale_fallback
        return result
    finally:
        with _CACHE_LOCK:
            t_now = time.monotonic()
            wall_now = time.time()
            if fetched[0] == 502:
                _PEER_DOWN_UNTIL = max(_PEER_DOWN_UNTIL, t_now + _COOLDOWN_SECONDS)
            elif fetched[0] == 200:
                _PEER_DOWN_UNTIL = 0.0
                _LAST_SEEN_AT = wall_now
            entry = _INFLIGHT.pop(key, None)
            if entry is not None:
                entry[1][0] = result
                entry[0].set()
            if result[0] == 200 and ttl > 0:
                if len(_CACHE) >= _CACHE_MAX:
                    expired = [k for k, (_, st, _, _) in _CACHE.items() if st <= t_now]
                    for k in expired:
                        _CACHE.pop(k, None)
                    while len(_CACHE) >= _CACHE_MAX:
                        _CACHE.pop(next(iter(_CACHE)), None)
                is_fresh = fetched[0] == 200
                fresh_ttl = ttl if is_fresh else min(ttl, 5.0)
                entry_cached_at = wall_now if is_fresh else stale_cached_at
                _CACHE[key] = (t_now + fresh_ttl, t_now + _STALE_WINDOW, result, entry_cached_at)
                if is_fresh and body is None and path in _PERSISTABLE_PATHS:
                    _schedule_disk_persist_locked()
