"""Private, operator-configured links to existing Tailscale Serve frontends."""
import json
import re
from pathlib import Path
from urllib.parse import urlsplit


_CONFIG = Path.home() / '.config/svc-dashboard/machine-services.json'
_MACHINES = ('pve', 'grok-bot')
_SERVICES = ('magpie', 'tailremote')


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


def links():
    try:
        with _CONFIG.open(encoding='utf-8') as config:
            raw = config.read(8193)
        data = json.loads(raw) if len(raw) <= 8192 else None
    except (OSError, ValueError):
        return {}
    if not isinstance(data, dict):
        return {}
    result = {}
    for machine in _MACHINES:
        configured = data.get(machine)
        if not isinstance(configured, dict):
            continue
        entries = [{'id': service, 'url': url} for service in _SERVICES
                   if (url := _serve_url(machine, configured.get(service)))]
        if entries:
            result[machine] = entries
    return result
