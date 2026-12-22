"""Grok Bot Standard Webhook wake trigger with SSRF guards and local 0600 config."""
import base64
import fcntl
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from . import config, magpie_peer

_CONFIG_PATH = os.environ.get(
    'SVC_DASHBOARD_GROK_WAKE_CONFIG',
    str(config.SERVICE_HOME / '.local/state/svc-dashboard/grok-wake.json'),
)
_LOCK = threading.Lock()
_LAST_WAKE_MONO = 0.0
_LAST_WAKE_WALL = 0
_WAKE_COOLDOWN = 15.0
_TIMER_UNIT = 'svc-dashboard-grok-wake.timer'
_PROBE_HOST = 'grok-bot'
_PROBE_TIMEOUT_SEC = 3
_PONG_LATENCY_RE = re.compile(r'in\s+([0-9]+(?:\.[0-9]+)?)\s*(ms|s)\b', re.IGNORECASE)
_CGNAT = ipaddress.ip_network('100.64.0.0/10')


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _is_public_ip(raw_ip):
    try:
        ip = ipaddress.ip_address(raw_ip)
    except ValueError:
        return False
    if ip.version == 4 and ip in _CGNAT:
        return False
    return bool(ip.is_global and not ip.is_private and not ip.is_loopback and
                not ip.is_link_local and not ip.is_multicast and not ip.is_reserved)


def validate_webhook_url(url, *, resolve_dns=False):
    if not isinstance(url, str):
        return None, 'invalid_url'
    url = url.strip()
    if not url or len(url) > 2048:
        return None, 'invalid_url'
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
        return None, 'https_required'
    host = parsed.hostname.lower().rstrip('.')
    if host in ('localhost', 'ip6-localhost') or host.endswith(('.local', '.internal', '.localhost', '.ts.net')):
        return None, 'private_host_blocked'
    try:
        ipaddress.ip_address(host)
        if not _is_public_ip(host):
            return None, 'private_host_blocked'
    except ValueError:
        if '.' not in host:
            return None, 'invalid_url'
    if resolve_dns:
        try:
            infos = socket.getaddrinfo(host, parsed.port or 443, type=socket.SOCK_STREAM)
        except OSError:
            return None, 'dns_failed'
        addrs = {info[4][0] for info in infos if info and info[4]}
        if not addrs or not all(_is_public_ip(addr) for addr in addrs):
            return None, 'private_host_blocked'
    return url, None


def _load_config():
    env_url = (os.environ.get('SVC_GROK_WAKE_URL') or '').strip()
    env_secret = (os.environ.get('SVC_GROK_WAKE_SECRET') or '').strip()
    if env_url:
        valid, err = validate_webhook_url(env_url)
        if not err:
            disabled = (os.environ.get('SVC_GROK_WAKE_DISABLED') or '').strip() == '1'
            return {'url': valid, 'secret': env_secret, 'enabled': not disabled}
    try:
        with open(_CONFIG_PATH, encoding='utf-8') as f:
            raw = f.read(16384)
        data = json.loads(raw)
        if not isinstance(data, dict):
            return None
        valid, err = validate_webhook_url(data.get('url'))
        if err:
            return None
        secret = data.get('secret')
        return {'url': valid, 'secret': secret.strip() if isinstance(secret, str) else '',
                'enabled': data.get('enabled') is not False}
    except (OSError, ValueError, TypeError):
        return None


def is_configured():
    return _load_config() is not None


def webhook_enabled():
    """SVC switch: False stops every webhook path (timer, snapshot, manual)."""
    cfg = _load_config()
    return bool(cfg and cfg.get('enabled') is not False)


def _normalize_secret(raw):
    if not isinstance(raw, str):
        return ''
    s = raw.strip()
    if s.lower().startswith('authorization:'):
        s = s.split(':', 1)[1].strip()
    if s.lower().startswith('bearer '):
        s = s[7:].strip()
    return s


def _atomic_write(path, obj):
    """0600 atomic replace; raises OSError on failure."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    with open(path + '.lock', 'a', encoding='utf-8') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        tmp = path + '.tmp'
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
        if os.geteuid() == 0:
            try:
                st_home = config.SERVICE_HOME.stat()
                os.chown(tmp, st_home.st_uid, st_home.st_gid)
            except OSError:
                pass
        os.replace(tmp, path)


def save_config(body):
    if not isinstance(body, dict):
        return 400, {'ok': False, 'code': 'bad_request'}
    if body.get('clear') is True:
        try:
            os.unlink(_CONFIG_PATH)
        except FileNotFoundError:
            pass
        except OSError:
            return 500, {'ok': False, 'code': 'save_failed'}
        return 200, {'ok': True, 'configured': False, 'status': status()}
    # Switch-only update: {"enabled": bool} keeps url/secret untouched.
    if 'url' not in body and type(body.get('enabled')) is bool:
        try:
            with open(_CONFIG_PATH, encoding='utf-8') as f:
                current = json.loads(f.read(16384))
        except (OSError, ValueError, TypeError):
            current = None
        if not isinstance(current, dict) or validate_webhook_url(current.get('url'))[1]:
            return 400, {'ok': False, 'code': 'not_configured'}
        current['enabled'] = body['enabled']
        try:
            _atomic_write(_CONFIG_PATH, current)
        except OSError:
            return 500, {'ok': False, 'code': 'save_failed'}
        return 200, {'ok': True, 'configured': True,
                     'hasSecret': bool(current.get('secret')), 'status': status()}
    url, err = validate_webhook_url(body.get('url'))
    if err:
        return 400, {'ok': False, 'code': err}
    cred = body.get('secret')
    if cred is None:
        cred = ''
    if not isinstance(cred, str) or len(cred) > 512:
        return 400, {'ok': False, 'code': 'invalid_secret'}
    cred = _normalize_secret(cred)
    # Keep existing secret if caller updates URL with empty secret unless explicitly cleared
    if not cred and body.get('keepSecret') is True:
        existing = _load_config()
        if existing:
            cred = _normalize_secret(existing.get('secret', ''))
    # Keep the webhook switch state across URL/secret edits unless explicitly provided.
    enabled = body.get('enabled')
    if type(enabled) is not bool:
        try:
            with open(_CONFIG_PATH, encoding='utf-8') as f:
                prev = json.loads(f.read(16384))
            enabled = prev.get('enabled') is not False if isinstance(prev, dict) else True
        except (OSError, ValueError, TypeError):
            enabled = True
    try:
        _atomic_write(_CONFIG_PATH, {'url': url, 'secret': cred, 'enabled': enabled})
    except OSError:
        return 500, {'ok': False, 'code': 'save_failed'}
    return 200, {'ok': True, 'configured': True, 'hasSecret': bool(cred), 'status': status()}


def sign_standard_webhook(secret, webhook_id, timestamp, payload_text):
    """Sign payload per Standard Webhooks spec (v1,base64(HMAC-SHA256))."""
    if secret.startswith('whsec_'):
        try:
            key = base64.b64decode(secret[6:])
        except ValueError:
            key = secret.encode('utf-8')
    else:
        key = secret.encode('utf-8')
    signed = f'{webhook_id}.{timestamp}.{payload_text}'.encode('utf-8')
    digest = hmac.new(key, signed, hashlib.sha256).digest()
    return 'v1,' + base64.b64encode(digest).decode('ascii')


def probe_peer(timeout_sec=_PROBE_TIMEOUT_SEC):
    """Fast, zero-quota reachability probe via Tailscale ping.

    Returns dict: {'awake': True|False|None, 'latencyMs': int|None, 'checkedAt': int}.
    awake=True  -> grok-bot replied pong (online, no wake needed).
    awake=False -> timed out / unreachable (sleeping, safe to wake).
    awake=None  -> local tailscale CLI/daemon unavailable (do not blindly wake).
    """
    checked_at = int(time.time())
    timeout_sec = max(1, int(timeout_sec))
    try:
        proc = subprocess.run(
            ['tailscale', 'ping', '--c', '1', '--timeout', f'{timeout_sec}s',
             '--until-direct=false', _PROBE_HOST],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            timeout=timeout_sec + 2.5,
            text=True,
        )
    except FileNotFoundError:
        return {'awake': None, 'latencyMs': None, 'checkedAt': checked_at, 'error': 'tailscale_missing'}
    except subprocess.TimeoutExpired:
        return {'awake': False, 'latencyMs': None, 'checkedAt': checked_at}
    except OSError:
        return {'awake': None, 'latencyMs': None, 'checkedAt': checked_at, 'error': 'tailscale_error'}

    out = proc.stdout or ''
    lower = out.lower()
    if 'failed to connect to local tailscaled' in lower or 'tailscaled' in lower and 'not running' in lower:
        return {'awake': None, 'latencyMs': None, 'checkedAt': checked_at, 'error': 'tailscaled_unavailable'}
    if proc.returncode == 0 and 'pong from' in lower:
        latency_ms = None
        m = _PONG_LATENCY_RE.search(out)
        if m:
            val = float(m.group(1))
            unit = m.group(2).lower()
            latency_ms = int(round(val * 1000.0 if unit == 's' else val))
        return {'awake': True, 'latencyMs': latency_ms, 'checkedAt': checked_at}
    return {'awake': False, 'latencyMs': None, 'checkedAt': checked_at}


def timer_status():
    """Return the actual user timer state; never infer success from a command alone."""
    try:
        enabled = subprocess.run(['systemctl', '--user', 'is-enabled', _TIMER_UNIT],
                                 capture_output=True, text=True, timeout=5)
        active = subprocess.run(['systemctl', '--user', 'is-active', _TIMER_UNIT],
                                capture_output=True, text=True, timeout=5)
        e, a = enabled.stdout.strip(), active.stdout.strip()
        if e not in ('enabled', 'disabled') or a not in ('active', 'inactive', 'failed'):
            return {'available': False}
        return {'available': True, 'enabled': e == 'enabled', 'active': a == 'active'}
    except (OSError, subprocess.TimeoutExpired):
        return {'available': False}


def set_timer(body):
    if not isinstance(body, dict) or type(body.get('enabled')) is not bool:
        return 400, {'ok': False, 'code': 'bad_request'}
    desired = body['enabled']
    try:
        action = 'enable' if desired else 'disable'
        result = subprocess.run(['systemctl', '--user', action, '--now', _TIMER_UNIT],
                                capture_output=True, text=True, timeout=15)
        state = timer_status()
        if result.returncode or not state.get('available') or state.get('enabled') != desired or state.get('active') != desired:
            return 503, {'ok': False, 'code': 'timer_update_failed', 'timer': state}
        return 200, {'ok': True, 'timer': state}
    except (OSError, subprocess.TimeoutExpired):
        return 503, {'ok': False, 'code': 'timer_update_failed', 'timer': timer_status()}


def status():
    cfg = _load_config()
    now_mono = time.monotonic()
    with _LOCK:
        rem = max(0, int(round(_WAKE_COOLDOWN - (now_mono - _LAST_WAKE_MONO)))) if _LAST_WAKE_MONO else 0
        last_wake = _LAST_WAKE_WALL or None
    return {
        'configured': cfg is not None,
        'hasSecret': bool(cfg and cfg.get('secret')),
        'webhookEnabled': (cfg.get('enabled') is not False) if cfg else None,
        'lastWakeAt': last_wake,
        'cooldownRemaining': rem,
        'peer': magpie_peer.peer_status(),
        'timer': timer_status(),
    }


_MESSAGE_MAX = 200
_CONTROL_RE = re.compile(r'[\x00-\x1f\x7f\u2028\u2029]+')


def clean_message(message):
    """Short one-line task intro for the wake payload (plain text, capped)."""
    if not isinstance(message, str):
        return None
    text = _CONTROL_RE.sub(' ', message)
    text = ' '.join(text.split())[:_MESSAGE_MAX].strip()
    return text or None


def trigger(*, reason='manual', force=False, message=None):
    global _LAST_WAKE_MONO, _LAST_WAKE_WALL
    cfg = _load_config()
    if not cfg:
        return 400, {'ok': False, 'code': 'not_configured'}
    if cfg.get('enabled') is False:
        return 403, {'ok': False, 'code': 'disabled', 'status': status()}
    if not force:
        probe = probe_peer()
        if probe.get('awake') is True:
            magpie_peer.clear_cooldown()
            return 200, {
                'ok': True,
                'alreadyOnline': True,
                'woke': False,
                'latencyMs': probe.get('latencyMs'),
                'status': status(),
            }
        if probe.get('awake') is None:
            return 503, {
                'ok': False,
                'code': 'probe_unavailable',
                'status': status(),
            }
    url, err = validate_webhook_url(cfg['url'], resolve_dns=True)
    if err:
        return 400, {'ok': False, 'code': err}
    now_mono = time.monotonic()
    with _LOCK:
        if _LAST_WAKE_MONO and (now_mono - _LAST_WAKE_MONO) < _WAKE_COOLDOWN:
            rem = max(1, int(round(_WAKE_COOLDOWN - (now_mono - _LAST_WAKE_MONO))))
            return 429, {'ok': False, 'code': 'cooldown', 'retryAfter': rem}
        _LAST_WAKE_MONO = now_mono
    webhook_id = 'msg_' + secrets.token_hex(12)
    ts = str(int(time.time()))
    body_obj = {
        'event': 'svc_dashboard.wake',
        'source': 'pve',
        'reason': str(reason)[:32],
        'timestamp': int(ts),
    }
    intro = clean_message(message) or clean_message(f'wake | {reason}') or 'wake'
    body_obj['message'] = intro
    payload_text = json.dumps(body_obj, separators=(',', ':'), ensure_ascii=False)
    headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': 'svc-dashboard-wake/1.0',
    }
    cred = _normalize_secret(cfg.get('secret') or '')
    if cred.startswith('whsec_'):
        headers['webhook-id'] = webhook_id
        headers['webhook-timestamp'] = ts
        headers['webhook-signature'] = sign_standard_webhook(cred, webhook_id, ts, payload_text)
    elif cred:
        # Bearer token (e.g. Cursor / Grok Bot Automations `crsr_...`) or shared secret
        headers['Authorization'] = f'Bearer {cred}'
        parsed_host = (urllib.parse.urlsplit(url).hostname or '').lower()
        if not parsed_host.endswith('.cursor.sh'):
            headers['webhook-id'] = webhook_id
            headers['webhook-timestamp'] = ts
            headers['webhook-signature'] = sign_standard_webhook(cred, webhook_id, ts, payload_text)
    else:
        headers['webhook-id'] = webhook_id
        headers['webhook-timestamp'] = ts
    req = urllib.request.Request(url, data=payload_text.encode('utf-8'), headers=headers, method='POST')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    try:
        with opener.open(req, timeout=10) as resp:
            http_status = resp.status
            resp.read(4096)
    except urllib.error.HTTPError as exc:
        return 502, {'ok': False, 'code': 'webhook_http_error', 'httpStatus': exc.code}
    except (OSError, ValueError):
        return 502, {'ok': False, 'code': 'webhook_unreachable'}
    if not (200 <= http_status < 300):
        return 502, {'ok': False, 'code': 'webhook_http_error', 'httpStatus': http_status}
    with _LOCK:
        _LAST_WAKE_WALL = int(time.time())
    magpie_peer.clear_cooldown()
    return 200, {
        'ok': True,
        'alreadyOnline': False,
        'woke': True,
        'httpStatus': http_status,
        'wokeAt': _LAST_WAKE_WALL,
        'status': status(),
    }


def check_and_wake_cli(message=None):
    """Hourly scheduled task: check grok-bot via Tailscale ping; wake only if sleeping."""
    if not is_configured():
        print('[grok-wake] webhook not configured; skipping', flush=True)
        return 0
    if not webhook_enabled():
        print('[grok-wake] webhook disabled by SVC switch; skipping', flush=True)
        return 0
    code, res = trigger(reason='hourly-timer', message=message)
    if code == 200 and res.get('alreadyOnline'):
        ms = res.get('latencyMs')
        suffix = f' ({ms}ms)' if ms is not None else ''
        print(f'[grok-wake] grok-bot is online{suffix}; no wake needed', flush=True)
        return 0
    if code == 200 and res.get('woke'):
        print(f'[grok-wake] grok-bot was sleeping; wake sent (HTTP {res.get("httpStatus")}), waiting...', flush=True)
        awake_probe = None
        for _ in range(6):
            time.sleep(5)
            probe = probe_peer()
            if probe.get('awake') is True:
                awake_probe = probe
                break
        if awake_probe is not None:
            ms = awake_probe.get('latencyMs')
            suffix = f' ({ms}ms)' if ms is not None else ''
            print(f'[grok-wake] grok-bot came online{suffix}; refreshing cache', flush=True)
            try:
                from . import machines
                machines.collect(refresh_remote=True)
                magpie_peer.read('usage', 'period=today', None, 5.0)
                magpie_peer.read('usage/quotas', '', None, 5.0)
                magpie_peer.flush_disk_cache()
            except Exception as exc:
                print(f'[grok-wake] cache refresh warning: {exc}', flush=True)
            return 0
        print('[grok-wake] wake sent but grok-bot still booting after 30s', flush=True)
        return 0
    if code == 429:
        print(f'[grok-wake] wake in cooldown ({res.get("retryAfter")}s)', flush=True)
        return 0
    print(f'[grok-wake] check/wake failed: HTTP {code} {res.get("code")}', flush=True)
    return 1


if __name__ == '__main__':
    if '--check-and-wake' in sys.argv[1:]:
        _args = sys.argv[1:]
        _msg = _args[_args.index('--message') + 1] if '--message' in _args and _args.index('--message') + 1 < len(_args) else None
        raise SystemExit(check_and_wake_cli(message=_msg))
    print(json.dumps(probe_peer(), ensure_ascii=False))
