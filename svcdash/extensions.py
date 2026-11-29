"""Read-only tool inventory and its limited public projection."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
from pathlib import Path
import subprocess
import threading
import time

from . import config, console_devices

SERVICE_USER = os.environ.get('SVC_USER') or config.SERVICE_HOME.name

_REMOTE = {
    'hx90.tailb4776a.ts.net': ('hx90', '/run/current-system/sw/bin/python3'),
    'macbook-m1-max.tailb4776a.ts.net': ('macbook-m1-max', '/opt/homebrew/bin/python3'),
}
_PUBLIC_TOOLS = frozenset({'cindy', 'magpie', 'hermes', 'orca', 'svc', 'tmux', 'kitty'})
_PUBLIC_STATES = frozenset({'running', 'stopped', 'failed'})
_PUBLIC_SERVICES = frozenset({'cindy-desktop', 'cindy-host', 'magpie', 'hermes-gateway',
                              'hermes-serve', 'orca-desktop', 'svc-dashboard'})
_PUBLIC_NAMES = frozenset({'debian', 'hx90', 'macbook-m1-max', 'iphone-15'})
_lock = threading.Lock()
_cache = (0, None)


def _probe(device, script):
    node = {k: device[k] for k in ('id', 'name', 'os', 'online')}
    node.update(tools=[], status='offline' if not device['online'] else 'unsupported',
                addresses=device.get('addresses') or [], osVersion=device.get('osVersion'),
                clientVersion=device.get('clientVersion'))
    if not device['online']:
        return node
    if device['local']:
        argv = ['/usr/bin/python3', '-', config.SERVER_VER]
        if os.path.isdir('/run/user/1000'):
            argv = ['/usr/bin/env', 'XDG_RUNTIME_DIR=/run/user/1000', *argv]
    elif device['dns'] in _REMOTE:
        host, python = _REMOTE[device['dns']]
        argv = ['/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                '-o', 'ForwardAgent=no', '-o', 'ConnectTimeout=4', host, python, '-']
    else:
        return node
    if os.geteuid() == 0:
        argv = ['/usr/sbin/runuser', '-u', SERVICE_USER, '--', *argv]
    try:
        raw = subprocess.run(argv, input=script, capture_output=True, text=True, timeout=12, check=True).stdout
        result = json.loads(raw)
        if not isinstance(result, dict) or not isinstance(result.get('tools'), list):
            raise ValueError('invalid probe')
        node.update(tools=result['tools'], status='ok',
                    osVersion=result.get('osVersion') or node['osVersion'],
                    clientVersion=result.get('clientVersion') or node['clientVersion'])
    except (OSError, ValueError, subprocess.SubprocessError):
        node['status'] = 'unavailable'
    return node


def inventory():
    global _cache
    with _lock:
        if _cache[1] is not None and time.monotonic() - _cache[0] < 25:
            return 200, _cache[1]
        code, data = console_devices.inventory()
        if code != 200:
            return code, data
        script = Path(__file__).with_name('extension_probe.py').read_text(encoding='utf-8')
        with ThreadPoolExecutor(max_workers=3) as pool:
            nodes = list(pool.map(lambda device: _probe(device, script), data['devices']))
        result = {'ok': True, 'nodes': nodes, 'sampledAt': time.time()}
        _cache = (time.monotonic(), result)
        return 200, result


def _release(value):
    match = re.match(r'^\d{1,8}(?:\.\d{1,8}){1,4}[a-z]?(?=\b|[+-]|$)', value, re.ASCII) if isinstance(value, str) else None
    return match.group() if match else None


def public_inventory(*, include_addresses=False):
    code, data = inventory()
    if code != 200:
        return code, {'ok': False}
    nodes = []
    for index, node in enumerate(data['nodes'], 1):
        tools = []
        for tool in node['tools']:
            if tool.get('tool') not in _PUBLIC_TOOLS or tool.get('state') not in _PUBLIC_STATES:
                continue
            version = tool.get('version')
            services = [{'name': unit['name'], 'state': unit['state']}
                        for unit in tool.get('services', []) if unit.get('name') in _PUBLIC_SERVICES
                        and unit.get('state') in _PUBLIC_STATES]
            # Keep the numeric release only; local build labels may contain private details.
            tools.append({'tool': tool['tool'], 'state': tool['state'],
                          'version': _release(version), 'services': services})
        nodes.append({'name': node['name'] if node['name'] in _PUBLIC_NAMES else f'Node {index}',
                      'os': node['os'] if node['os'] in ('linux', 'macOS', 'iOS', 'windows', 'android') else '',
                      'online': bool(node['online']), 'status': node['status'], 'tools': tools,
                      'osVersion': _release(node.get('osVersion')), 'clientVersion': _release(node.get('clientVersion')),
                      'addressesMasked': bool(node['addresses']) and not include_addresses,
                      **({'addresses': node['addresses']} if include_addresses else {})})
    return 200, {'ok': True, 'nodes': nodes, 'sampledAt': data['sampledAt']}
