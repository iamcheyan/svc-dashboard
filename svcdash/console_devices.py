"""Tailscale device identity for the private console; never substitute local targets."""
import ipaddress
import json
import platform
import re
import threading
import time
from .tailscale import _tailscale_cmd

_lock = threading.Lock()
_cache = (0, None)
MAC_NODE = 'nWE6SoLC9M11CNTRL'
MAC_DNS = 'macbook-m1-max.tailb4776a.ts.net'


def _addresses(row):
    addresses = []
    for value in row.get('TailscaleIPs') or []:
        try:
            addr = ipaddress.ip_address(value)
        except (ValueError, TypeError):
            continue
        if str(addr) not in addresses:
            addresses.append(str(addr))
    return addresses


def inventory():
    global _cache
    with _lock:
        now = time.monotonic()
        if _cache[1] is not None and now - _cache[0] < 5:
            return 200, _cache[1]
        rc, output, _ = _tailscale_cmd(['status', '--json'], timeout=6)
        try:
            data = json.loads(output) if rc == 0 else None
            if not isinstance(data, dict) or not data.get('Self', {}).get('ID'):
                raise ValueError
            rows = [(data['Self'], True)] + [(p, False) for p in (data.get('Peer') or {}).values()]
            devices = {}
            for row, local in rows:
                # Funnel ingress relays are infrastructure, not enrolled user devices.
                if not local and row.get('HostName') == 'funnel-ingress-node' and not row.get('DNSName') and not row.get('OS'):
                    continue
                identity = row.get('ID')
                if not isinstance(identity, str) or not identity:
                    continue
                dns = (row.get('DNSName') or '').rstrip('.')
                name = row.get('HostName')
                if not name or name.lower() in ('localhost', 'localhost.localdomain'):
                    name = dns.split('.')[0] or identity
                version = re.match(r'^\d+\.\d+\.\d+', data.get('Version') or '') if local else None
                devices[identity] = {'id': identity, 'name': name, 'dns': dns,
                                     'addresses': _addresses(row), 'clientVersion': version.group() if version else None,
                                     'osVersion': platform.release() if local else None, 'ssh': bool(row.get('sshHostKeys')),
                                     'os': row.get('OS') or '', 'online': bool(row.get('Online')),
                                     'local': local, 'lastSeen': row.get('LastSeen'),
                                     'macReadOnly': not local and identity == MAC_NODE and dns == MAC_DNS and row.get('OS') == 'macOS',
                                     'manageable': local or (identity == 'ni4KV7s8JY11CNTRL' and (row.get('DNSName') or '').rstrip('.') == 'hx90.tailb4776a.ts.net')}
            result = {'ok': True, 'devices': sorted(devices.values(), key=lambda d: (not d['online'], not d['local'], d['name'])),
                      'updated': time.time()}
        except (ValueError, TypeError, AttributeError):
            return 503, {'ok': False, 'code': 'devices_unavailable'}
        _cache = (now, result)
        return 200, result


def require_local(identity, *, read_only=False):
    status, data = inventory()
    if status != 200:
        return status, data
    if not isinstance(identity, str) or not identity:
        return 400, {'ok': False, 'code': 'device_required'}
    device = next((d for d in data['devices'] if d['id'] == identity), None)
    if not device:
        return 404, {'ok': False, 'code': 'unknown_device'}
    if not device['online']:
        return 409, {'ok': False, 'code': 'device_offline'}
    if not device['local']:
        if read_only and (device['manageable'] or device.get('macReadOnly')):
            return None
        return 409, {'ok': False, 'code': 'device_not_connected'}
    return None
