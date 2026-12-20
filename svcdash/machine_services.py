"""Private, operator-configured links to Tailscale Serve frontends and Tailscale Admin Console."""
import ipaddress
import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from urllib.parse import urlsplit


_CONFIG = Path.home() / '.config/svc-dashboard/machine-services.json'
_MACHINES = ('pve', 'grok-bot')
_SERVICES = ('magpie', 'tailremote', 'tailscale', 'tailscale-second')
_SECOND_SOCKET = '/run/tailscale-second/tailscaled.sock'
_CGNAT = ipaddress.ip_network('100.64.0.0/10')

_TS_LOCK = threading.Lock()
_TS_CACHE = {'at': 0.0, 'data': {}}
_TS_TTL = 60.0


def _serve_url(machine, value):
    if not isinstance(value, str) or len(value) > 160 or not value.isascii():
        return None
    # Root dashboard URLs only: no credentials, parameters, redirects, or LAN fallback.
    pattern = rf'https://{machine}\.tail[a-z0-9-]+\.ts\.net(?::[0-9]{{1,5}})?/?'
    if not re.fullmatch(pattern, value):
        return None
    try:
        if urlsplit(value).port == 0:
            return None
    except ValueError:
        return None
    return value.rstrip('/') + '/'


def _tailscale_admin_url(value):
    if not isinstance(value, str) or len(value) > 160 or not value.isascii():
        return None
    parts = urlsplit(value)
    if (parts.scheme != 'https' or parts.netloc != 'login.tailscale.com' or
            parts.query or parts.fragment or parts.username or parts.password):
        return None
    path = parts.path.rstrip('/')
    if path == '/admin/machines':
        return 'https://login.tailscale.com/admin/machines'
    if path.startswith('/admin/machines/'):
        raw_ip = path[len('/admin/machines/'):]
        try:
            addr = ipaddress.ip_address(raw_ip)
            if addr.version == 4 and addr in _CGNAT:
                return f'https://login.tailscale.com/admin/machines/{addr}'
        except ValueError:
            return None
    return None


def _service_url(machine, service, value):
    if service in ('tailscale', 'tailscale-second'):
        return _tailscale_admin_url(value) or _serve_url(machine, value)
    return _serve_url(machine, value)


def _first_cgnat_ipv4(ips):
    if not isinstance(ips, list):
        return None
    for raw in ips:
        if not isinstance(raw, str):
            continue
        try:
            addr = ipaddress.ip_address(raw)
            if addr.version == 4 and addr in _CGNAT:
                return str(addr)
        except ValueError:
            continue
    return None


def _read_tailscale_status(socket_path=None):
    cmd = ['tailscale']
    if socket_path:
        cmd.extend(['--socket', socket_path])
    cmd.extend(['status', '--json'])
    try:
        proc = subprocess.run(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=3.0,
            text=True,
        )
        if proc.returncode != 0 or not proc.stdout:
            return None
        data = json.loads(proc.stdout)
        return data if isinstance(data, dict) else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def _node_entry(service_id, node):
    if not isinstance(node, dict):
        return None
    ip = _first_cgnat_ipv4(node.get('TailscaleIPs'))
    if not ip:
        return None
    dns = str(node.get('DNSName') or '').strip().rstrip('.')
    host = str(node.get('HostName') or '').strip()
    if not host and dns:
        host = dns.split('.', 1)[0]
    label = f'Tailscale · {host}' if host else 'Tailscale'
    detail = f'{dns} · {ip}' if dns else ip
    return {
        'id': service_id,
        'url': f'https://login.tailscale.com/admin/machines/{ip}',
        'name': label[:64],
        'detail': detail[:96],
    }


def _discover_tailscale_links():
    now = time.monotonic()
    with _TS_LOCK:
        if now - _TS_CACHE['at'] < _TS_TTL and _TS_CACHE['at'] > 0:
            return {k: [dict(item) for item in v] for k, v in _TS_CACHE['data'].items()}

    discovered = {}
    primary = _read_tailscale_status()
    if primary:
        pve_primary = _node_entry('tailscale', primary.get('Self'))
        if pve_primary:
            discovered.setdefault('pve', []).append(pve_primary)
        peers = primary.get('Peer')
        if isinstance(peers, dict):
            for peer in peers.values():
                if not isinstance(peer, dict):
                    continue
                host = str(peer.get('HostName') or '').strip().lower()
                dns = str(peer.get('DNSName') or '').strip().lower()
                if host == 'grok-bot' or dns.startswith('grok-bot.'):
                    grok_entry = _node_entry('tailscale', peer)
                    if grok_entry:
                        discovered.setdefault('grok-bot', []).append(grok_entry)
                    break

    if os.path.exists(_SECOND_SOCKET):
        secondary = _read_tailscale_status(_SECOND_SOCKET)
        if secondary:
            pve_second = _node_entry('tailscale-second', secondary.get('Self'))
            if pve_second:
                discovered.setdefault('pve', []).append(pve_second)

    with _TS_LOCK:
        _TS_CACHE['at'] = now
        _TS_CACHE['data'] = discovered
    return {k: [dict(item) for item in v] for k, v in discovered.items()}


def links():
    try:
        with _CONFIG.open(encoding='utf-8') as config:
            raw = config.read(8193)
        data = json.loads(raw) if len(raw) <= 8192 else None
    except (OSError, ValueError):
        data = None
    if not isinstance(data, dict):
        data = {}

    ts_links = _discover_tailscale_links()
    result = {}
    for machine in _MACHINES:
        configured = data.get(machine) if isinstance(data.get(machine), dict) else {}
        entries = []
        seen_ids = set()
        for service in _SERVICES:
            url = _service_url(machine, service, configured.get(service))
            if url:
                entries.append({'id': service, 'url': url})
                seen_ids.add(service)
        for item in ts_links.get(machine, []):
            if item['id'] not in seen_ids:
                entries.append(item)
                seen_ids.add(item['id'])
        if entries:
            result[machine] = entries
    return result
