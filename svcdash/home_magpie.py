"""Today-only Magpie KPI projection; also run on grok-bot over Tailscale SSH."""
import datetime as dt
import json
import os
import re
import subprocess
import urllib.request
from pathlib import Path

COUNTERS = ('calls', 'errors', 'input', 'output', 'reasoning', 'cache_read', 'timed', 'ttft_ms', 'unpriced')
FIELDS = (*COUNTERS, 'cost')


def project(data):
    if not isinstance(data, dict) or data.get('period') != 'today':
        return None
    try:
        since = dt.datetime.fromisoformat(data['since'])
        if since.utcoffset() is None or since.time() != dt.time.min:
            return None
        result = {'since': int(since.timestamp())}
        for name in FIELDS:
            value = data[name]
            if type(value) not in (int, float) or not 0 <= value <= 2**52 or (name in COUNTERS and type(value) is not int):
                return None
            result[name] = value
        return result
    except (KeyError, TypeError, ValueError, OverflowError):
        return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def read_local(key):
    headers = {'Accept': 'application/json'}
    if key:
        headers['Cookie'] = 'magpie_web_3426=' + key
    request = urllib.request.Request('http://127.0.0.1:3426/api/usage?period=today', headers=headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    with opener.open(request, timeout=4) as response:
        raw = response.read(8 * 1024 * 1024 + 1)
    return project(json.loads(raw)) if len(raw) <= 8 * 1024 * 1024 else None


def _remote_key():
    # Keep the existing credential on its own machine and out of SSH output.
    if os.environ.get('MAGPIE_WEB_KEY'):
        return os.environ['MAGPIE_WEB_KEY']
    pids = subprocess.run(['pgrep', '-x', 'magpie'], capture_output=True, text=True, timeout=1).stdout.split()
    for pid in pids:
        if not pid.isdecimal():
            continue
        try:
            for item in Path(f'/proc/{pid}/environ').read_bytes().split(b'\0'):
                if item.startswith(b'MAGPIE_WEB_KEY='):
                    return item.split(b'=', 1)[1].decode()
        except OSError:
            pass
    # `magpie daemon web` writes its generated sign-in URL to this local log.
    with (Path.home() / '.local/state/magpie-web/web.log').open('rb') as log:
        log.seek(max(0, os.fstat(log.fileno()).st_size - 65536))
        matches = re.findall(rb'magpie web on http://127\.0\.0\.1:3426/\?k=([A-Za-z0-9._~%-]{1,512})(?=\s|$)', log.read(65536))
    return matches[-1].decode('ascii') if matches else ''


def _read_remote():
    import shlex
    script = Path(__file__).read_text(encoding='utf-8')
    output = subprocess.run(['tailscale', 'ssh', 'box@grok-bot', 'python3 -c ' + shlex.quote(script)],
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                            check=True, timeout=8).stdout
    if len(output) > 4096:
        return None
    value = json.loads(output)
    if not isinstance(value, dict) or type(value.get('since')) is not int:
        return None
    since = dt.datetime.fromtimestamp(value['since']).astimezone()
    return project(dict(value, period='today', since=since.isoformat()))


def collect():
    from svcdash.magpie import _discover_magpie_key
    now = dt.datetime.now().astimezone()
    midnight = int(now.replace(hour=0, minute=0, second=0, microsecond=0).timestamp())
    sources = []
    for machine, load in (('pve', lambda: read_local(_discover_magpie_key())), ('grok-bot', _read_remote)):
        try:
            row = load()
        except (OSError, subprocess.SubprocessError, ValueError, OverflowError):
            continue
        if row and row.get('since') == midnight:
            sources.append((machine, row))
    return {'ok': bool(sources), 'since': midnight, 'sampled_at': int(now.timestamp()),
            'sources': [machine for machine, _ in sources],
            **{name: sum(row[name] for _, row in sources) for name in FIELDS}}


if __name__ == '__main__':
    try:
        print(json.dumps(read_local(_remote_key()), allow_nan=False))
    except Exception:
        print('null')
