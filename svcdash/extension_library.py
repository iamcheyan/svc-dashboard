"""Read-only, session-gated catalog projection for the Extensions page."""
import json
import re
import urllib.request

from . import magpie
from .privacy import sanitize_text


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _fetch():
    request = urllib.request.Request(magpie.MAGPIE_URL + '/api/library', headers={
        'Cookie': f'magpie_web_{magpie.MAGPIE_PORT}={magpie._discover_magpie_key()}',
        'Accept': 'application/json',
    })
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    limit = 8 * 1024 * 1024
    with opener.open(request, timeout=8) as response:
        payload = response.read(limit + 1)
    if len(payload) > limit:
        raise ValueError('Library response too large')
    return json.loads(payload)


def _rows(raw, key):
    value = raw.get(key)
    if value is None:
        return ()
    if not isinstance(value, list):
        raise ValueError('Invalid catalog')
    return (item for item in value if isinstance(item, dict))


KNOWN_AGENTS = {'cindy': 'Cindy', 'codebuddy': 'CodeBuddy', 'grok': 'Grok', 'kimi': 'Kimi',
                'kiro-cli': 'Kiro', 'zcode': 'ZCode', 'qoder': 'Qoder', 'trae': 'Trae'}


def _agent_names(raw):
    names = dict(KNOWN_AGENTS)
    for row in raw.get('agents') or []:
        if isinstance(row, dict) and isinstance(row.get('id'), str) and isinstance(row.get('name'), str):
            names[row['id']] = ' '.join(row['name'].split())[:40]
    return names


def _entry(item, managed, kind):
    name = item.get('name')
    if not isinstance(name, str) or not re.fullmatch(r'[\w .@+-]{1,160}', name) or not name.strip():
        return None
    agents = item.get('agents')
    result = {'name': sanitize_text(name.strip()), 'managed': managed,
              'agentCount': len({a for a in agents if isinstance(a, str) and a}) if isinstance(agents, list) else 0}
    if kind == 'mcp':
        transport = item.get('transport')
        result['transport'] = transport if transport in ('stdio', 'http', 'sse') else ''
    else:
        description = item.get('description')
        if isinstance(description, str):
            summary = re.sub(r'https?://[^\s<>]+|(?<![\w/])(?:~?/|[A-Za-z]:[\\/])[^\s<>]+', '…', description)
            result['description'] = ' '.join(sanitize_text(summary).split())[:280]
        result['missing'] = item.get('missing') is True
        agents = item.get('agents')
        result['agents'] = [a for a in agents if isinstance(a, str) and re.fullmatch(r'[a-z0-9-]{1,40}', a)] if isinstance(agents, list) else []
    return result


def project(raw):
    if not isinstance(raw, dict) or not {'servers', 'skills'} <= raw.keys():
        raise ValueError('Invalid Magpie Library response')
    result = {'ok': True}
    for kind, managed_key, found_key in (('mcp', 'servers', 'foundServers'), ('skills', 'skills', 'foundSkills')):
        rows = []
        for managed, key in ((True, managed_key), (False, found_key)):
            for row in _rows(raw, key):
                item = row.get('server') if kind == 'mcp' and not managed else row
                entry = _entry(item, managed, kind) if isinstance(item, dict) else None
                if entry:
                    rows.append(entry)
        result[kind] = sorted(rows, key=lambda row: (not row['managed'], row['name'].casefold()))
    names = _agent_names(raw)
    used = {agent for row in result['skills'] for agent in row.get('agents') or []}
    result['agents'] = [{'id': agent, 'name': names.get(agent, agent)} for agent in sorted(used, key=lambda a: names.get(a, a).casefold())]
    return result


def read():
    try:
        return 200, project(_fetch())
    except (OSError, ValueError, RecursionError):
        return 502, {'ok': False}


def public_catalog():
    """Static snapshot: names only; bodies stay off the published site."""
    code, data = read()
    if code != 200:
        return {'ok': False}
    return {'ok': True,
            'mcp': [{'name': row['name']} for row in data['mcp']],
            'skills': [{'name': row['name'], 'agents': row.get('agents') or []} for row in data['skills']],
            'agents': data.get('agents') or []}
