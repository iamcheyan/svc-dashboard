"""Small, explicitly authorized bridge to Magpie's official updater.

Status only reads local cached updater state; it never checks the release feed.
The explicit authenticated write starts the official install with its default safe restart.
"""
import json
import re
import threading
import time
import urllib.error
import urllib.request

from . import magpie
from .magpie_native import _NoRedirect

_STATES = frozenset({'checking', 'latest', 'downloading', 'ready', 'available', 'found', 'installing', 'source', 'error'})
_TTL = 5
_lock = threading.Lock()
_cached = None
_cached_at = 0.0
_starting = False


def project(value):
    """Closed public schema: no upstream notes, URLs, errors or paths."""
    value = value if isinstance(value, dict) else {}
    def version(key):
        item = value.get(key)
        return item if isinstance(item, str) and re.fullmatch(r'v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[a-zA-Z0-9.-]{1,40})?', item) else ''
    state = value.get('state')
    state = state if isinstance(state, str) and state in _STATES else 'unavailable'
    current, latest = version('current'), version('latest')
    result = {'available': bool(current and latest and current != latest and state in
                                 {'available', 'found', 'downloading', 'ready', 'installing', 'error'}),
              'current': current, 'latest': latest, 'state': state}
    if value.get('waiting') is True:
        result['waiting'] = True
    busy = value.get('busy')
    if isinstance(busy, dict):
        counts = {key: busy[key] for key in ('requests', 'tools')
                  if type(busy.get(key)) is int and 0 <= busy[key] <= 1000000}
        if counts:
            result['busy'] = counts
    done, total = value.get('done'), value.get('total')
    if state == 'downloading' and type(done) is int and type(total) is int and 0 <= done <= total <= 2**53 - 1 and total:
        result['progress'] = {'done': done, 'total': total}
    # Re-projecting the already safe schema is useful at the export boundary.
    progress = value.get('progress')
    if state == 'downloading' and isinstance(progress, dict) and 'progress' not in result:
        done, total = progress.get('done'), progress.get('total')
        if type(done) is int and type(total) is int and 0 <= done <= total <= 2**53 - 1 and total:
            result['progress'] = {'done': done, 'total': total}
    return result


def _request(method, path):
    if (method, path) not in {('GET', 'update'), ('POST', 'update/install')}:
        raise ValueError('Unknown update operation')
    req = urllib.request.Request(magpie.MAGPIE_URL + '/api/' + path,
        data=b'{}' if method == 'POST' else None, method=method, headers={
            'Cookie': f'magpie_web_{magpie.MAGPIE_PORT}={magpie._discover_magpie_key()}',
            'Content-Type': 'application/json', 'Accept': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    with opener.open(req, timeout=3 if method == 'GET' else 15) as response:
        if response.status == 204:
            return {'state': 'checking'}
        data = response.read(65537)
        if len(data) > 65536:
            raise ValueError('Oversized update status')
        value = json.loads(data)
        if not isinstance(value, dict):
            raise ValueError('Invalid update status')
        return value


def status():
    global _cached, _cached_at
    with _lock:
        if _starting:
            return project(dict(_cached or {}, state='installing'))
        if _cached is not None and time.monotonic() - _cached_at < _TTL:
            return project(_cached)
        try:
            _cached = project(_request('GET', 'update'))
        except (OSError, ValueError, TypeError, RecursionError):
            _cached = project(None)
        _cached_at = time.monotonic()
        return project(_cached)


def _install():
    global _cached, _cached_at, _starting
    try:
        value = project(_request('POST', 'update/install'))
    except (OSError, ValueError, TypeError, RecursionError):
        value = None
    with _lock:
        _cached, _cached_at, _starting = value, 0.0, False


def start(body):
    """Called only after SVC session and same-origin checks. Never auto-retry."""
    global _starting
    if not isinstance(body, dict) or body:
        return 400, {'ok': False, 'code': 'invalid_update_request'}
    current = status()
    with _lock:
        if _starting or current.get('waiting') or current['state'] in {'checking', 'downloading', 'installing'}:
            return 409, {'ok': False, 'code': 'update_busy'}
        if not current['available']:
            return 409, {'ok': False, 'code': 'update_not_available'}
        _starting = True
        try:
            threading.Thread(target=_install, name='magpie-official-update', daemon=True).start()
        except RuntimeError:
            _starting = False
            return 503, {'ok': False, 'code': 'update_unavailable'}
    return 202, dict(current, state='installing')
