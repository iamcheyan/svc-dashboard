"""Private, on-demand local model inventory for the enrolled fleet."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess
import threading
import time

from . import console_devices, console_remote, local_model_probe

_PROVIDERS = {'openai': (8002, '/v1'), 'ollama': (11434, '')}
_STATES = {'ready', 'not_listening', 'auth', 'unavailable'}
_lock = threading.Lock()
_cache = (0, None)


def _read_local(script):
    raw = subprocess.run(['/usr/bin/python3', '-'], input=script, text=True,
                         capture_output=True, check=True, timeout=8).stdout
    return json.loads(raw)


def _service(kind, data):
    port, suffix = _PROVIDERS[kind]
    base = f'http://127.0.0.1:{port}'
    data = data if isinstance(data, dict) else {}
    rows = data.get('models')
    state = data.get('status')
    if not isinstance(state, str) or state not in _STATES or not isinstance(rows, list):
        state = 'unavailable'
    models = []
    if state == 'ready':
        seen = set()
        for row in rows[:64]:
            if not isinstance(row, dict) or not local_model_probe.valid_name(row.get('name')) or row['name'] in seen:
                continue
            seen.add(row['name'])
            models.append({'name': row['name'], 'context': local_model_probe.context_size(row.get('context')),
                           **{key: row[key] for key in ('vision', 'loaded') if type(row.get(key)) is bool}})
    return {'kind': kind, 'status': state, 'api': base + suffix, 'web': base if kind == 'openai' else None, 'models': models}


def _device(device, script):
    row = {'name': device['name'], 'os': device['os'], 'status': 'unsupported', 'services': []}
    if not device['online']:
        return dict(row, status='offline')
    mac = device.get('macReadOnly') is True
    remote = device.get('manageable') is True and device.get('id') == console_remote.NODE
    try:
        if device.get('local'):
            data = _read_local(script)
        elif mac or remote:
            data = console_remote._read_script(script, mac=mac)
        else:
            return row
    except (OSError, ValueError, RecursionError, subprocess.SubprocessError):
        return dict(row, status='unavailable')
    if not isinstance(data, dict):
        return dict(row, status='unavailable')
    services = [_service(kind, data.get(kind)) for kind in _PROVIDERS]
    states = {s['status'] for s in services}
    status = ('ready' if 'ready' in states else 'empty' if states == {'not_listening'}
              else 'auth' if 'auth' in states else 'unavailable')
    return dict(row, status=status, services=services)


def inventory():
    global _cache
    with _lock:
        if _cache[1] is not None and time.monotonic() - _cache[0] < 20:
            return 200, _cache[1]
        status, data = console_devices.inventory()
        if status != 200:
            return status, data
        script = Path(local_model_probe.__file__).read_text(encoding='utf-8')
        with ThreadPoolExecutor(max_workers=3) as pool:
            devices = list(pool.map(lambda device: _device(device, script), data['devices']))
        payload = {'ok': True, 'sampledAt': int(time.time()), 'devices': devices}
        _cache = (time.monotonic(), payload)
        return 200, payload
