"""Fixed, read-only machine card collectors with a narrow public schema."""
import fcntl
import ipaddress
import json
import math
import os
import re
import selectors
import shlex
import signal
import socket
import subprocess
import time

from svcdash import sysinfo

# No caller-controlled destination or command. Tailscale verifies the host key
# against its coordination server; never weaken its SSH options.
_REMOTE_HOST = 'grok-bot'
_REMOTE_TIMEOUT = 8
_REMOTE_CHART_LIMIT = 32
_REMOTE_HISTORY_LIMIT = 1440  # 30 days at 30-minute cadence
_LOCAL_HISTORY_LIMIT = 1440
_LOCAL_HISTORY_PATH = os.path.expanduser('~/.local/state/svc-dashboard/pve-chart-history.json')
_REMOTE_HISTORY_PATH = os.path.expanduser('~/.local/state/svc-dashboard/grok-bot-history.json')
_REMOTE_CACHE_TTL = 1800
_REMOTE_CACHE_PATH = os.environ.get('SVC_DASHBOARD_MACHINE_CACHE',
                                   os.path.expanduser('~/.local/state/svc-dashboard/grok-bot.json'))
# grok-bot's direct AWS IP echo matched AWS's published EC2 us-east-2
# prefix (2026-12-20). The guest cannot read the underlying instance metadata.
_REGION = {'pve': 'Japan · Tokyo', 'grok-bot': 'US · Ohio (AWS)'}
_COUNTRY = {'pve': 'JP', 'grok-bot': 'US'}
_REMOTE_SCRIPT = r'''import json, os, shutil, socket, time

def read(path):
    with open(path) as f: return f.read()
def ticks():
    v = [int(x) for x in read('/proc/stat').splitlines()[0].split()[1:]]
    return sum(v), v[3] + v[4]
a, b = ticks(); time.sleep(0.3); c, d = ticks()
mem = {p[0].rstrip(':'): int(p[1])*1024 for line in read('/proc/meminfo').splitlines() if len(p := line.split()) >= 2 and p[0] in ('MemTotal:', 'MemAvailable:', 'SwapTotal:', 'SwapFree:')}
disk = shutil.disk_usage('/')
model = next((line.split(':', 1)[1].strip() for line in read('/proc/cpuinfo').splitlines() if line.startswith('model name') and ':' in line), None)
def local_ip(target):
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(target)
        value = sock.getsockname()[0]
        sock.close()
        return value if not value.startswith('127.') else None
    except OSError:
        return None
lan_ip = local_ip(('8.8.8.8', 80))
tailscale_ip = local_ip(('100.100.100.100', 53))
print(json.dumps({'cpu_model': model, 'cpu_count': os.cpu_count(), 'lan_ip': lan_ip, 'tailscale_ip': tailscale_ip, 'cpu_usage': round(100*(1-(d-b)/(c-a)), 1) if c>a else None, 'loadavg': list(os.getloadavg()), 'mem': {'total': mem['MemTotal'], 'used': mem['MemTotal']-mem['MemAvailable'], 'available': mem['MemAvailable'], 'percent': round(100*(mem['MemTotal']-mem['MemAvailable'])/mem['MemTotal'], 1), 'swap_total': mem['SwapTotal'], 'swap_used': mem['SwapTotal']-mem['SwapFree'], 'swap_percent': round(100*(mem['SwapTotal']-mem['SwapFree'])/mem['SwapTotal'], 1) if mem['SwapTotal'] else 0}, 'disk': {'total': disk.total, 'used': disk.used, 'free': disk.free, 'percent': round(100*disk.used/disk.total, 1)}, 'uptime': float(read('/proc/uptime').split()[0]), 'sampled_at': time.time()}))'''

_REMOTE_CHART_SCRIPT = r'''import json, os, sys, time
limit = max(1, min(64, int(sys.argv[1]) if len(sys.argv) > 1 else 32))
def read(path):
    with open(path) as f: return f.read()
def ticks():
    v = [int(x) for x in read('/proc/stat').splitlines()[0].split()[1:]]
    return sum(v), v[3] + v[4]
a, b = ticks()
out = []
for _ in range(limit):
    time.sleep(1)
    c, d = ticks()
    cpu = round(100 * (1 - (d - b) / (c - a)), 1) if c > a else None
    a, b = c, d
    mem = {p[0].rstrip(':'): int(p[1]) for line in read('/proc/meminfo').splitlines()
           if len(p := line.split()) >= 2 and p[0] in ('MemTotal:', 'MemAvailable:', 'SwapTotal:', 'SwapFree:')}
    mt = mem.get('MemTotal') or 0
    st = mem.get('SwapTotal') or 0
    out.append({
        't': int(time.time() * 1000),
        'load': round(os.getloadavg()[0], 2),
        'cpu': cpu,
        'mem': round(100 * (mt - mem.get('MemAvailable', mt)) / mt, 1) if mt else None,
        'swap': round(100 * (st - mem.get('SwapFree', st)) / st, 1) if st else 0.0,
    })
print(json.dumps(out, separators=(',', ':')))'''


def _number(value, maximum=None):
    if type(value) not in (int, float) or value < 0:
        return None
    if maximum is not None and value > maximum:
        return None
    try:
        return value if math.isfinite(value) else None
    except OverflowError:
        return None


def _model(value):
    # CPU names are untrusted remote text: admit only recognizable hardware
    # model formats, not arbitrary strings, paths, addresses or account names.
    if not isinstance(value, str) or len(value) > 100:
        return None
    value = ' '.join(value.split())
    patterns = (r'(?:[0-9]{1,2}(?:st|nd|rd|th) Gen )?Intel\(R\) Core\(TM\) i[3579]-[0-9]{3,6}[A-Z][0-9A-Z]{0,3}(?: CPU)?(?: @ [0-9.]+GHz)?',
                r'Intel\(R\) Xeon\(R\) Processor',
                r'Intel\(R\) Xeon\(R\) (?:CPU )?[EWDL]-?[0-9]{3,6}[A-Z]{0,3}(?: v[0-9])?(?: @ [0-9.]+GHz)?',
                r'AMD (?:Ryzen [3579]|EPYC) [0-9]{3,6}[A-Z]{0,3}(?: [0-9]+-Core Processor)?')
    return value if any(re.fullmatch(p, value) for p in patterns) else None


def _local_model():
    try:
        with open('/proc/cpuinfo', encoding='utf-8') as f:
            for line in f:
                if line.startswith('model name') and ':' in line:
                    return line.split(':', 1)[1].strip()
    except OSError:
        pass
    return None


def _card(host, data):
    data = data if isinstance(data, dict) else {}
    mem = data.get('mem') if isinstance(data.get('mem'), dict) else {}
    disk = data.get('disk') if isinstance(data.get('disk'), dict) else {}
    memory_total = _number(mem.get('total'), 2**60) or None
    disk_total = _number(disk.get('total'), 2**60) or None
    cores = data.get('cpu_count')
    cores = cores if type(cores) is int and 0 < cores <= 65536 else None
    sampled = _number(data.get('sampled_at'), 4102444800)
    loadavg = data.get('loadavg')
    loadavg = [round(x, 2) for x in loadavg[:3]] if isinstance(loadavg, list) and len(loadavg) >= 3 and all(_number(x, 1e7) is not None for x in loadavg[:3]) else None
    def amount(source, key):
        return _number(source.get(key), 2**60)
    def address(value):
        try:
            parsed = ipaddress.ip_address(value)
            return str(parsed) if parsed.version == 4 and not parsed.is_loopback else None
        except (ValueError, TypeError):
            return None
    state = 'offline' if data.get('_offline') else 'unknown' if data.get('_unknown') or not data else 'online'
    return {'id': host, 'status': state,
            'region': _REGION.get(host, 'Region unknown'),
            'country_code': _COUNTRY.get(host),
            'lan_ip': address(data.get('lan_ip')), 'tailscale_ip': address(data.get('tailscale_ip')),
            'cpu_model': _model(data.get('cpu_model')), 'cpu_cores': cores,
            'cpu_percent': _number(data.get('cpu_usage'), 100), 'loadavg': loadavg,
            'memory_total': memory_total, 'memory_used': amount(mem, 'used'),
            'memory_available': amount(mem, 'available'), 'memory_percent': _number(mem.get('percent'), 100) if memory_total else None,
            'swap_total': amount(mem, 'swap_total'), 'swap_used': amount(mem, 'swap_used'),
            'swap_percent': _number(mem.get('swap_percent'), 100),
            'disk_total': disk_total, 'disk_used': amount(disk, 'used'),
            'disk_free': amount(disk, 'free'), 'disk_percent': _number(disk.get('percent'), 100) if disk_total else None,
            'uptime_seconds': _number(data.get('uptime'), 2**40),
            'sampled_at': int(sampled // 300 * 300) if sampled else None}


def _remote():
    """Bound execution time and output size; all errors become unknown."""
    proc = None
    try:
        proc = subprocess.Popen(['tailscale', 'ssh', 'box@grok-bot',
                                 'python3 -c ' + shlex.quote(_REMOTE_SCRIPT)],
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, start_new_session=True)
        deadline = time.monotonic() + _REMOTE_TIMEOUT
        chunks = bytearray()
        with selectors.DefaultSelector() as sel:
            sel.register(proc.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not sel.select(remaining):
                    return None
                part = os.read(proc.stdout.fileno(), 16385 - len(chunks))
                if not part:
                    break
                chunks.extend(part)
                if len(chunks) > 16384:
                    return None
        if proc.wait(timeout=max(0.001, deadline - time.monotonic())) != 0:
            return None
        value = json.loads(chunks)
        # Require actual measurements; malformed or empty output is not online.
        if not isinstance(value, dict) or not _number(value.get('sampled_at'), 4102444800):
            return None
        card = _card('grok-bot', value)
        required = ('cpu_cores', 'cpu_percent', 'memory_total', 'memory_percent',
                    'disk_total', 'disk_percent', 'uptime_seconds', 'sampled_at')
        if any(card[key] is None for key in required):
            return None
        return value
    except (OSError, ValueError, subprocess.SubprocessError):
        return None
    finally:
        if proc is not None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            proc.wait()
            if proc.stdout:
                proc.stdout.close()


def _read_cached_remote(*, allow_stale=False):
    try:
        age = time.time() - os.path.getmtime(_REMOTE_CACHE_PATH)
        if age > _REMOTE_CACHE_TTL and not allow_stale:
            return None
        with open(_REMOTE_CACHE_PATH, encoding='utf-8') as f:
            value = json.load(f)
        return value if isinstance(value, dict) else None
    except (OSError, ValueError):
        return None


def _write_cached_remote(value):
    try:
        directory = os.path.dirname(_REMOTE_CACHE_PATH)
        os.makedirs(directory, mode=0o700, exist_ok=True)
        temporary = _REMOTE_CACHE_PATH + '.tmp'
        with open(temporary, 'w', encoding='utf-8') as f:
            json.dump(value, f, ensure_ascii=False, separators=(',', ':'))
        os.chmod(temporary, 0o600)
        os.replace(temporary, _REMOTE_CACHE_PATH)
    except OSError:
        pass


def _history_points(value):
    """Rebuild the public allowlist even when the state file is untrusted."""
    if not isinstance(value, list):
        return []
    points = {}
    now = int(time.time() * 1000)
    for item in value[-_REMOTE_HISTORY_LIMIT * 2:]:
        if not isinstance(item, dict):
            continue
        t, load, cpu = item.get('t'), item.get('load'), item.get('cpu')
        mem, swap = item.get('mem'), item.get('swap')
        if (type(t) is not int or t <= 0 or t > now + 60000 or
                _number(load, 1e7) is None or _number(cpu, 100) is None):
            continue
        point = {'t': t, 'load': load, 'cpu': cpu}
        if _number(mem, 100) is not None: point['mem'] = mem
        if _number(swap, 100) is not None: point['swap'] = swap
        points[t // 1800000] = point
    return [points[k] for k in sorted(points)][-_REMOTE_HISTORY_LIMIT:]


def _remote_chart_path():
    return os.path.join(os.path.dirname(_REMOTE_HISTORY_PATH), 'grok-bot-chart.json')


def _remote_chart_points(value, limit=_REMOTE_CHART_LIMIT):
    """Validate 1-second remote burst points using the same allowlist as PVE chartData."""
    if not isinstance(value, list):
        return []
    points = []
    now = int(time.time() * 1000)
    for item in value[-limit * 2:]:
        if not isinstance(item, dict):
            continue
        t = item.get('t')
        values = {key: _number(item.get(key), 1e7 if key == 'load' else 100) for key in ('load', 'cpu', 'mem', 'swap')}
        if type(t) is not int or t <= 0 or t > now + 60000 or any(v is None for v in values.values()):
            continue
        points.append({'t': t, **values})
    points.sort(key=lambda p: p['t'])
    return points[-limit:]


def read_remote_chart():
    try:
        with open(_remote_chart_path(), encoding='utf-8') as f:
            raw = f.read(64 * 1024 + 1)
        if len(raw) > 64 * 1024:
            return []
        return _remote_chart_points(json.loads(raw))
    except (OSError, ValueError):
        return []


def collect_remote_chart(limit=_REMOTE_CHART_LIMIT):
    """Record a 1-second burst on grok-bot matching PVE's 32-point chartData."""
    limit = max(1, min(64, int(limit)))
    previous = read_remote_chart()
    proc = None
    try:
        proc = subprocess.Popen(
            ['tailscale', 'ssh', 'box@grok-bot',
             f'python3 -c {shlex.quote(_REMOTE_CHART_SCRIPT)} {limit}'],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, start_new_session=True,
        )
        deadline = time.monotonic() + limit + 12
        chunks = bytearray()
        with selectors.DefaultSelector() as sel:
            sel.register(proc.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not sel.select(remaining):
                    return previous
                part = os.read(proc.stdout.fileno(), 32769 - len(chunks))
                if not part:
                    break
                chunks.extend(part)
                if len(chunks) > 32768:
                    return previous
        if proc.wait(timeout=max(0.001, deadline - time.monotonic())) != 0:
            return previous
        points = _remote_chart_points(json.loads(chunks), limit=limit)
    except (OSError, ValueError, subprocess.SubprocessError):
        return previous
    finally:
        if proc is not None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                pass
            proc.wait()
            if proc.stdout:
                proc.stdout.close()
    if len(points) < 8 and len(previous) > len(points):
        return previous
    if not points:
        return previous
    path = _remote_chart_path()
    try:
        os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
        with open(path + '.lock', 'a', encoding='utf-8') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            tmp = path + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                os.chmod(tmp, 0o600)
                json.dump(points, f, separators=(',', ':'), allow_nan=False)
            os.replace(tmp, path)
    except OSError:
        pass
    return points


def _read_history():
    try:
        with open(_REMOTE_HISTORY_PATH, encoding='utf-8') as f:
            raw = f.read(256 * 1024 + 1)
        if len(raw) > 256 * 1024:
            return []
        return _history_points(json.loads(raw))
    except (OSError, ValueError):
        return []


def _record_history(remote):
    card = _card('grok-bot', remote)
    sampled = _number(remote.get('sampled_at'), 4102444800) if isinstance(remote, dict) else None
    if card['cpu_percent'] is None or not card['loadavg'] or not sampled:
        return
    point = {'t': int(sampled * 1000), 'load': card['loadavg'][0], 'cpu': card['cpu_percent'],
             'mem': card['memory_percent'], 'swap': card['swap_percent']}
    directory = os.path.dirname(_REMOTE_HISTORY_PATH)
    try:
        os.makedirs(directory, mode=0o700, exist_ok=True)
        with open(_REMOTE_HISTORY_PATH + '.lock', 'a', encoding='utf-8') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            history = _history_points(_read_history() + [point])
            tmp = _REMOTE_HISTORY_PATH + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                os.chmod(tmp, 0o600)
                json.dump(history, f, separators=(',', ':'), allow_nan=False)
            os.replace(tmp, _REMOTE_HISTORY_PATH)
    except OSError:
        pass


def _record_local_history(data):
    if not isinstance(data, dict):
        return
    mem = data.get('mem') if isinstance(data.get('mem'), dict) else {}
    loadavg = data.get('loadavg')
    sampled = _number(data.get('sampled_at'), 4102444800)
    cpu, load = _number(data.get('cpu_usage'), 100), _number(loadavg[0], 1e7) if isinstance(loadavg, list) and loadavg else None
    memory, swap = _number(mem.get('percent'), 100), _number(mem.get('swap_percent'), 100)
    if not sampled or cpu is None or load is None or memory is None or swap is None:
        return
    point = {'t': int(sampled * 1000), 'cpu': cpu, 'load': load, 'mem': memory, 'swap': swap}
    directory = os.path.dirname(_LOCAL_HISTORY_PATH)
    try:
        os.makedirs(directory, mode=0o700, exist_ok=True)
        with open(_LOCAL_HISTORY_PATH + '.lock', 'a', encoding='utf-8') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            history = _local_history_points(_read_local_history() + [point])
            tmp = _LOCAL_HISTORY_PATH + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                os.chmod(tmp, 0o600)
                json.dump(history, f, separators=(',', ':'), allow_nan=False)
            os.replace(tmp, _LOCAL_HISTORY_PATH)
    except OSError:
        pass


def _local_history_points(value):
    if not isinstance(value, list):
        return []
    points = {}
    now = int(time.time() * 1000)
    for item in value[-_LOCAL_HISTORY_LIMIT * 2:]:
        if not isinstance(item, dict):
            continue
        t = item.get('t')
        values = {key: _number(item.get(key), 1e7 if key == 'load' else 100) for key in ('cpu', 'load', 'mem', 'swap')}
        if type(t) is not int or t <= 0 or t > now + 60000 or any(v is None for v in values.values()):
            continue
        points[t // 1800000] = {'t': t, **values}
    return [points[k] for k in sorted(points)][-_LOCAL_HISTORY_LIMIT:]


def _read_local_history():
    try:
        with open(_LOCAL_HISTORY_PATH, encoding='utf-8') as f:
            raw = f.read(256 * 1024 + 1)
        if len(raw) > 256 * 1024:
            return []
        return _local_history_points(json.loads(raw))
    except (OSError, ValueError):
        return []


def _local_addresses():
    result = {}
    for key, target in (('lan_ip', ('8.8.8.8', 80)), ('tailscale_ip', ('100.100.100.100', 53))):
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
                sock.connect(target)
                value = sock.getsockname()[0]
            result[key] = value if not value.startswith('127.') else None
        except OSError:
            result[key] = None
    return result


def from_system(data, remote=None):
    if isinstance(data, dict) and data:
        data = dict(data, cpu_model=_local_model(), **_local_addresses())
    return {'machines': [_card('pve', data), _card('grok-bot', remote)]}


def public_data(data):
    """Mask addresses while retaining region labels in public snapshots."""
    result = {'machines': []}
    for machine in (data or {}).get('machines', []):
        if not isinstance(machine, dict):
            continue
        item = dict(machine)
        for key in ('lan_ip', 'tailscale_ip'):
            value = item.get(key)
            try:
                address = ipaddress.ip_address(value)
                item[key] = ('100.*.*.*' if address in ipaddress.ip_network('100.64.0.0/10')
                             else '192.168.*.*' if address.is_private else '***')
            except (ValueError, TypeError):
                item[key] = '***' if value else None
        result['machines'].append(item)
    return result


def collect(sysdata=None, *, system_supplied=False, refresh_remote=False):
    if not system_supplied:
        try:
            sysdata = sysinfo.sys_info()
        except Exception:
            sysdata = None
    remote = _read_cached_remote()
    if refresh_remote:
        _record_local_history(sysdata)
        fresh = _remote()
        if fresh is not None:
            _write_cached_remote(fresh)
            _record_history(fresh)
            remote = fresh
        else:
            if remote is None:
                remote = _read_cached_remote(allow_stale=True)
            if remote is not None:
                remote = dict(remote, _offline=True)
    elif remote is None:
        remote = _read_cached_remote(allow_stale=True)
        if remote is not None:
            remote = dict(remote, _unknown=True)
    result = from_system(sysdata, remote)
    burst = read_remote_chart()
    result['grokChartData'] = burst if len(burst) >= 8 else _read_history()
    result['pveChartData'] = _read_local_history()
    return result
