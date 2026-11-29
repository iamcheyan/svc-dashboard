"""Read Antigravity allowance from its own CLI, on demand only.

Magpie stopped reading antigravity quotas upstream to reduce Google account
risk. This asks the user's `agy` CLI for its `/usage` output instead, at most
once per cache window, and never on a timer.
"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time
from svcdash.config import SERVICE_HOME

HOME = os.environ.get('SVC_HOME', str(SERVICE_HOME))
CACHE_PATH = Path(HOME) / '.cache' / 'svc-dashboard' / 'antigravity-quota.json'
CACHE_SEC = 600
FAIL_SEC = 120
_lock = threading.Lock()
_memory = {'at': 0.0, 'data': None}
AGY = Path(HOME) / '.antigravity' / 'bin' / 'agy'
LABELS = {
    ('Gemini Models', 'Five Hour Limit Remaining'): 'Gemini 5h',
    ('Gemini Models', 'Weekly Limit Remaining'): 'Gemini Weekly',
    ('Claude and GPT models', 'Five Hour Limit Remaining'): 'Claude / GPT 5h',
    ('Claude and GPT models', 'Weekly Limit Remaining'): 'Claude / GPT Weekly',
}
ORDER = ['Gemini 5h', 'Gemini Weekly', 'Claude / GPT 5h', 'Claude / GPT Weekly']
_LINE = re.compile(r'^([^\t]+)\t([^\t]+)\t(\d{1,3})%\t(\S+)$')
_FOREVER = datetime(1970, 1, 2, tzinfo=timezone.utc)


def parse(output):
    """Parse `agy -p /usage` tab-separated output into display windows."""
    rows = {}
    for line in (output or '').splitlines():
        match = _LINE.match(line.strip())
        if not match:
            continue
        group, bucket, percent, reset = match.groups()
        name = LABELS.get((group.strip(), bucket.strip()))
        if not name:
            continue
        rows[name] = {'name': name, 'remaining': max(0, min(100, int(percent)))}
        try:
            when = datetime.fromisoformat(reset.replace('Z', '+00:00'))
        except ValueError:
            continue
        if when > _FOREVER:
            rows[name]['resetsAt'] = when.astimezone(timezone.utc).isoformat()
    windows = sorted(rows.values(), key=lambda row: ORDER.index(row['name']))
    if not windows:
        raise ValueError('Unrecognised agy usage output')
    return {'ok': True, 'provider': 'antigravity', 'name': 'Antigravity',
            'windows': windows, 'readAt': datetime.now(timezone.utc).isoformat()}


def _run():
    command = [str(AGY), '-p', '/usage']
    if os.geteuid() != os.stat(HOME).st_uid:
        command = ['/usr/sbin/runuser', '-u', SERVICE_HOME.name, '--', *command]
    result = subprocess.run(command, capture_output=True, text=True, timeout=30,
                            cwd='/tmp', env={**os.environ, 'HOME': HOME})
    if result.returncode != 0:
        raise OSError('agy usage failed')
    return parse(result.stdout)


def _save(data):
    try:
        CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        temporary = CACHE_PATH.with_suffix('.tmp')
        temporary.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
        os.chmod(temporary, 0o644)
        try:  # keep the cache in the user's own tree, even when the service is root
            owner = os.stat(HOME)
            os.chown(temporary, owner.st_uid, owner.st_gid)
        except OSError:
            pass
        temporary.replace(CACHE_PATH)
    except OSError:
        pass


def read(force=False):
    """Live reading with a ten-minute cache; failures back off for two minutes."""
    now = time.time()
    with _lock:
        if not force and _memory['data'] is not None and now - _memory['at'] < CACHE_SEC:
            return _memory['data']
        if not force and _memory['data'] is None and now - _memory['at'] < FAIL_SEC:
            return {'ok': False}
        try:
            data = _run()
        except (OSError, ValueError, subprocess.SubprocessError):
            _memory.update({'at': now, 'data': None})
            return {'ok': False}
        _memory.update({'at': now, 'data': data})
        _save({**data, 'cachedAt': now})
        return data


def cached():
    """Last successful reading on disk, for the offline snapshot; never runs agy."""
    try:
        data = json.loads(CACHE_PATH.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return {'ok': False}
    if not isinstance(data, dict) or not isinstance(data.get('windows'), list):
        return {'ok': False}
    return data
