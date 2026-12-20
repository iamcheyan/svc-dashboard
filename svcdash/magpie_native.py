"""Read-only transport for the vendored Magpie web view.

The read bridge cannot mutate. Routing group writes use a separate authenticated
endpoint. session-titles is upstream's POST-shaped batch read.
"""
from functools import lru_cache
import json
import re
import time
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request
from . import magpie

READS={
    'state','settings','providers','groups','caller-keys','model-loads','upstream','drift',
    'usage','usage/requests','usage/requests.csv','archive/file','sessions/markdown','usage/quotas','usage/quotas/history',
    'gateway/trace','gateway/history','gateway/route','gateway/call',
    'agents/cli','agents/install','plugins/agents','plugins/builtin',
    'plugin-panels','plugin-pages','plugins/updates','update','whatsnew',
    'context','context/session','context/text','context/reply','tune','model-price','sessions','sessions/active','sessions/recent',
    'sessions/stats','sessions/overview','sessions/progress','sessions/one','sessions/transcript',
    'usage/heatmap','usage/traffic','usage/requests/content','usage/deleted/into','speeds',
}
BATCH_READS={'gateway/session-titles'}
STUBS={'plugin-panels':{'panels':[]},'plugin-pages':{'pages':[]},
       'plugins/updates':{'updates':[]},'update':{},'whatsnew':{}}


def _read_one(path, query='', source='pve'):
    endpoint, sep, embedded_query = path.partition('?')
    if sep:
        query = '&'.join(part for part in (embedded_query, query) if part)
        path = endpoint
    if path in STUBS:return 200,'application/json',json.dumps(STUBS[path]).encode()
    if path not in READS and path not in BATCH_READS and not re.fullmatch(r'(?:icons/[a-f0-9]+\.(?:png|svg|webp)|gateway/held/[A-Za-z0-9_-]+)',path):
        return 403,'application/json',b'{"error":"Read-only Magpie view"}'
    if len(query)>65536:return 400,'application/json',b'{"error":"Query too large"}'
    body=None
    qs=urllib.parse.parse_qs(query)
    if path in BATCH_READS:
        try:
            incoming=json.loads(qs.get('payload',['{}'])[0])
            body={k:incoming[k] for k in ('ids','routeIds','sessions','groups','day') if k in incoming}
            if any(isinstance(v,list) and len(v)>500 for v in body.values()):raise ValueError()
            body=json.dumps(body).encode()
        except (ValueError,TypeError):return 400,'application/json',b'{"error":"Invalid title query"}'
        qs.pop('payload',None); query=urllib.parse.urlencode(qs,doseq=True)
    if source == 'grok-bot':
        from . import magpie_peer
        return magpie_peer.read(path, query, body, 22 if path == 'gateway/trace' else 12)
    headers={'Cookie':f'magpie_web_{magpie.MAGPIE_PORT}={magpie._discover_magpie_key()}', 'Accept':'application/json'}
    if body is not None:headers['Content-Type']='application/json'
    url=magpie.MAGPIE_URL+'/api/'+path+('?' + query if query else '')
    try:
        with urllib.request.urlopen(urllib.request.Request(url,data=body,headers=headers),timeout=60 if path in {'context','tune','sessions','sessions/stats','sessions/overview'} else 30) as response:
            return 200,response.headers.get('Content-Type','application/json'),response.read(32*1024*1024)
    except urllib.error.HTTPError as error:return error.code,'application/json',json.dumps({'error':f'Magpie HTTP {error.code}'}).encode()
    except (OSError,ValueError):return 502,'application/json',b'{"error":"Magpie temporarily unavailable"}'


def read(path, query=''):
    if len(query) > 65536:
        return 400, 'application/json', b'{"error":"Query too large"}'
    qs = urllib.parse.parse_qs(query, keep_blank_values=True)
    sources = qs.pop('source', ['pve'])
    if len(sources) != 1 or sources[0] not in ('pve', 'grok-bot', 'all'):
        return 400, 'application/json', b'{"error":"Invalid Magpie source"}'
    source = sources[0]
    if source not in ('pve', 'grok-bot', 'all'):
        return 400, 'application/json', b'{"error":"Invalid Magpie source"}'
    if path in ('usage/summary', 'usage/quotas/summary', 'usage/view'):
        if path == 'usage/summary':
            return _usage_summary(source)
        if path == 'usage/quotas/summary':
            return _quota_summary(source)
        period = (qs.get('period') or ['today'])[0]
        return _usage_view(period, source)
    if source == 'all' and path == 'providers':
        return _providers_all()
    if source == 'all':
        return 400, 'application/json', b'{"error":"This view requires a machine source"}'
    if path not in READS and path not in BATCH_READS and path not in STUBS and not re.fullmatch(r'(?:icons/[a-f0-9]+\.(?:png|svg|webp)|gateway/held/[A-Za-z0-9_-]+)',path):
        return 403, 'application/json', b'{"error":"Read-only Magpie view"}'
    return _read_one(path, urllib.parse.urlencode(qs, doseq=True), source)


def _usage_summary(source):
    from concurrent.futures import ThreadPoolExecutor
    from . import home_magpie

    def load(machine):
        status, _, raw = _read_one('usage', 'period=today', machine)
        try:
            return home_magpie.project(json.loads(raw)) if status == 200 else None
        except (ValueError, TypeError):
            return None

    names = ('pve', 'grok-bot') if source == 'all' else (source,)
    with ThreadPoolExecutor(max_workers=len(names)) as pool:
        data = dict(zip(names, pool.map(load, names)))
    from . import magpie_peer
    peer_info = magpie_peer.peer_status() if 'grok-bot' in names else None
    rows = {name: row for name, row in data.items() if row is not None}
    same_day = bool(rows) and len({row['since'] for row in rows.values()}) == 1
    output = {'sources': list(rows), 'unavailable': [name for name in names if name not in rows],
              'bySource': rows, 'differentDays': bool(rows) and not same_day}
    if peer_info is not None:
        output['grokSleeping'] = bool(peer_info.get('sleeping'))
        output['grokLastSeen'] = peer_info.get('lastSeenAt')
    if rows:
        output.update(ok=True, sampled_at=int(time.time()), since=min(row['since'] for row in rows.values()),
                      **{key: sum(row[key] for row in rows.values()) for key in home_magpie.FIELDS})
    return 200, 'application/json', json.dumps(output).encode()


_USAGE_SUM_FIELDS = ('calls', 'errors', 'canceled', 'input', 'output', 'cache_read',
                     'cache_write', 'reasoning', 'cost', 'unpriced', 'timed',
                     'ttft_ms', 'decode_ms', 'decode_out', 'decode_n')


def _merge_usage_rows(items, key_fn):
    merged = {}
    for row in items:
        if not isinstance(row, dict):
            continue
        k = key_fn(row)
        if k not in merged:
            merged[k] = dict(row)
            continue
        target = merged[k]
        for field in _USAGE_SUM_FIELDS:
            if isinstance(row.get(field), (int, float)):
                target[field] = (target.get(field) or 0) + row[field]
    return list(merged.values())


def _usage_view(period, source):
    from concurrent.futures import ThreadPoolExecutor

    if period not in ('today', '7d', '30d', 'all'):
        return 400, 'application/json', b'{"ok":false,"error":"Invalid period"}'
    names = ('pve', 'grok-bot') if source == 'all' else (source,)

    def load_usage(machine):
        u_status, _, u_raw = _read_one('usage', f'period={period}', machine)
        if u_status == 200:
            try:
                parsed = json.loads(u_raw)
                if isinstance(parsed, dict):
                    return parsed
            except (ValueError, TypeError):
                pass
        return None

    def load_quotas(machine):
        q_status, _, q_raw = _read_one('usage/quotas', '', machine)
        if q_status == 200:
            try:
                parsed_q = json.loads(q_raw)
                if isinstance(parsed_q, list):
                    return [dict(q, machineSource=machine) for q in parsed_q if isinstance(q, dict)]
            except (ValueError, TypeError):
                pass
        return []

    with ThreadPoolExecutor(max_workers=len(names) * 2) as pool:
        usage_futs = {m: pool.submit(load_usage, m) for m in names}
        quota_futs = {m: pool.submit(load_quotas, m) for m in names}
        loaded = [(m, usage_futs[m].result(), quota_futs[m].result()) for m in names]

    from . import magpie_peer
    peer_info = magpie_peer.peer_status() if 'grok-bot' in names else None
    available = [(m, u, q) for m, u, q in loaded if u is not None]
    unavailable = [m for m, u, _ in loaded if u is None]
    all_quotas = [item for _, _, q in loaded for item in q]
    now = int(time.time())
    grok_meta = {'grokSleeping': bool(peer_info.get('sleeping')), 'grokLastSeen': peer_info.get('lastSeenAt')} if peer_info else {}

    if not available:
        return 200, 'application/json', json.dumps({
            'ok': False, 'period': period, 'sources': [], 'unavailable': unavailable,
            'fetched_at': now, 'calls': 0, 'cost': 0, 'input': 0, 'output': 0,
            'cache_read': 0, 'reasoning': 0, 'agents': [], 'models': [],
            'series': [], 'accounts': [], 'quotas': all_quotas, **grok_meta,
        }).encode()

    if len(available) == 1:
        machine, usage, quotas = available[0]
        result = dict(usage)
        result.update({
            'ok': True, 'period': period, 'sources': [machine], 'unavailable': unavailable,
            'fetched_at': now, 'quotas': quotas if source != 'all' else all_quotas, **grok_meta,
        })
        return 200, 'application/json', json.dumps(result).encode()

    first_usage = available[0][1]
    combined = {
        'ok': True,
        'period': period,
        'since': first_usage.get('since'),
        'bucket': first_usage.get('bucket'),
        'sources': [m for m, _, _ in available],
        'unavailable': unavailable,
        'differentDays': len({u.get('since') for _, u, _ in available if u.get('since')}) > 1,
        'fetched_at': now,
        **grok_meta,
    }
    for field in _USAGE_SUM_FIELDS:
        combined[field] = sum((u.get(field) or 0) for _, u, _ in available if isinstance(u.get(field), (int, float)))

    series_items = [row for _, u, _ in available for row in (u.get('series') or []) if isinstance(row, dict)]
    merged_series = _merge_usage_rows(series_items, lambda r: r.get('time') or r.get('label') or '')
    merged_series.sort(key=lambda r: str(r.get('time') or r.get('label') or ''))
    combined['series'] = merged_series

    agent_items = [row for _, u, _ in available for row in (u.get('agents') or []) if isinstance(row, dict)]
    combined['agents'] = _merge_usage_rows(agent_items, lambda r: r.get('id') or r.get('name') or '')

    model_items = [row for _, u, _ in available for row in (u.get('models') or []) if isinstance(row, dict)]
    combined['models'] = _merge_usage_rows(model_items, lambda r: (r.get('provider') or '', r.get('id') or r.get('name') or ''))

    account_items = [dict(row, machineSource=m) for m, u, _ in available for row in (u.get('accounts') or []) if isinstance(row, dict)]
    combined['accounts'] = account_items
    combined['quotas'] = all_quotas
    return 200, 'application/json', json.dumps(combined).encode()


def _quota_summary(source):
    from concurrent.futures import ThreadPoolExecutor
    from .home_quotas import project

    names = ('pve', 'grok-bot') if source == 'all' else (source,)

    def load(machine):
        status, _, raw = _read_one('usage/quotas', '', machine)
        try:
            value = json.loads(raw) if status == 200 else None
            return project(value) if isinstance(value, list) else None
        except (ValueError, TypeError):
            return None

    with ThreadPoolExecutor(max_workers=len(names)) as pool:
        data = dict(zip(names, pool.map(load, names)))
    rows = {machine: value for machine, value in data.items() if value is not None}
    output = {'sources': list(rows), 'unavailable': [machine for machine in names if machine not in rows],
              'quotas': [{**quota, 'machineSource': machine}
                         for machine, values in rows.items() for quota in values if isinstance(quota, dict)]}
    return 200, 'application/json', json.dumps(output).encode()


def _providers_all():
    from concurrent.futures import ThreadPoolExecutor

    def load(machine):
        status, _, raw = _read_one('providers', '', machine)
        try:
            data = json.loads(raw) if status == 200 else None
            return machine, data if isinstance(data, dict) else None
        except (ValueError, TypeError):
            return machine, None

    with ThreadPoolExecutor(max_workers=2) as pool:
        rows = dict(pool.map(load, ('pve', 'grok-bot')))
    available = [machine for machine, data in rows.items() if data is not None]
    providers = [{**item, 'machineSource': machine}
                 for machine in available for item in rows[machine].get('providers') or []
                 if isinstance(item, dict)]
    return 200, 'application/json', json.dumps({
        'ok': bool(available), 'providers': providers, 'sources': available,
        'unavailable': [machine for machine in rows if rows[machine] is None],
        'presets': {}, 'readOnly': True,
    }).encode()


GROUP_ACTIONS = frozenset({'save', 'switch', 'delete', 'copy', 'arrange', 'pick',
                           'skip', 'defaults', 'found', 'template', 'show', 'share', 'import'})



class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def group_write(action, payload, source='pve'):
    """Forward only native group operations; caller enforces dashboard auth."""
    if source not in ('pve',):
        return 403, {'error': 'Read-only Magpie source'}
    if action not in GROUP_ACTIONS or not isinstance(payload, dict):
        return 404, {'error': 'Unknown routing group operation'}
    return _write('groups/' + action, payload)


def provider_switch(body):
    identity, enabled = body.get('id'), body.get('enabled')
    if not isinstance(identity, str) or not identity.strip() or len(identity) > 256 or type(enabled) is not bool:
        return 400, {'ok': False, 'code': 'invalid_provider_switch'}
    status, result = _write('provider/on' if enabled else 'provider/off', {'id': identity})
    if status >= 400:
        return status, {'ok': False, 'code': 'provider_switch_failed'}
    magpie.invalidate_providers_cache()
    providers = result.get('providers') if isinstance(result, dict) else None
    if isinstance(providers, list) and any(isinstance(p, dict) and p.get('id') == identity and bool(p.get('off')) != enabled for p in providers):
        return 200, {'ok': True, 'enabled': enabled}
    return 502, {'ok': False, 'code': 'provider_switch_unverified'}


def _write(path, payload):
    try:
        body = json.dumps(payload, allow_nan=False).encode()
        url = magpie.MAGPIE_URL + '/api/' + path
        req = urllib.request.Request(url, data=body, headers={
            'Cookie': f'magpie_web_{magpie.MAGPIE_PORT}={magpie._discover_magpie_key()}',
            'Content-Type': 'application/json', 'Accept': 'application/json'}, method='POST')
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
        try:
            response = opener.open(req, timeout=15)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            code = response.code
            if not (200 <= code < 300 or 400 <= code < 500):
                return 502, {'error': 'Magpie group operation unavailable; refresh before retrying'}
            result = json.loads(response.read(8 * 1024 * 1024))
            return code, result
    except (OSError, ValueError, TypeError, RecursionError):
        return 502, {'error': 'Could not verify Magpie operation; refresh before retrying'}


def _json(path):
    name,_,query=path.partition('?')
    status,_,raw=read(name,query)
    if status!=200:return None
    try:return json.loads(raw)
    except (ValueError,TypeError):return None


def _json_many(paths, workers=8, deadline=None):
    """Fetch independent read-only endpoints concurrently within a deadline.

    Slow Magpie endpoints must not stretch the whole snapshot: whatever has not
    answered by `deadline` seconds is dropped and its caller falls back to the
    previous snapshot section.
    """
    from concurrent.futures import ThreadPoolExecutor, wait
    paths = list(dict.fromkeys(paths))
    result = {}
    started_at = time.monotonic()
    pool = ThreadPoolExecutor(max_workers=min(workers, max(1, len(paths))))
    try:
        futures = {pool.submit(_json, path): (path, started_at) for path in paths}
        done, pending = wait(futures, timeout=None if deadline is None else max(0.0, deadline))
        for future in done:
            path, started = futures[future]
            try:
                result[path] = future.result()
                if __import__('os').environ.get('SVC_SNAPSHOT_TIMING')=='1':
                    print(f'[magpie-endpoint] {path}: {time.monotonic()-started:.1f}s',file=__import__('sys').stderr,flush=True)
            except Exception:
                result[path] = None
        if pending and __import__('os').environ.get('SVC_SNAPSHOT_TIMING')=='1':
            print(f'[magpie-timing] {len(pending)} endpoint(s) dropped at {deadline}s deadline',file=__import__('sys').stderr,flush=True)
    finally:
        # Do not block the snapshot on the slow calls we just gave up on.
        pool.shutdown(wait=False, cancel_futures=True)
    return result


# Bound the fan-out: heavy session endpoints once pushed the whole snapshot past its budget.
ENDPOINT_DEADLINE_SECONDS = 45

_NATIVE_ICONS = Path(__file__).resolve().parents[1] / 'static' / 'magpie-native' / 'icons'


def _home_icon(name):
    if not isinstance(name, str):
        return None
    if re.fullmatch(r'file:[a-f0-9]+\.(?:png|svg|webp)', name):
        return '/api/magpie/native/icons/' + name[5:]
    if name == 'generic' or not re.fullmatch(r'[a-zA-Z0-9_-]{1,80}', name):
        return None
    for ext in ('png', 'svg'):
        filename = f'{name}.{ext}'
        if (_NATIVE_ICONS / filename).is_file():
            return '/static/magpie-native/icons/' + filename
    return None


@lru_cache(maxsize=4)
def _home_agent_icons(_minute, source='pve'):
    state = _json('state?source=' + urllib.parse.quote(source))
    if not isinstance(state, dict):
        return {}
    agents = state.get('clients')
    if not isinstance(agents, list):
        agents = state.get('agents')
    return {a['id']: _home_icon(a.get('icon')) for a in (agents or [])
            if isinstance(a, dict) and isinstance(a.get('id'), str)}


def _home_route_member(route, attempt):
    if not attempt or not isinstance(attempt.get('id'), str):
        return {}
    members = [m for m in (route.get('order') or []) if isinstance(m, dict) and m.get('id') == attempt['id']]
    # Same precedence as Magpie's tried(): seat, then ID and model, then ID.
    same_model = [m for m in members if (m.get('model') or '') == (attempt.get('model') or '')]
    same_seat = [m for m in same_model if (m.get('fixed') or '') == (attempt.get('fixed') or '')]
    return next(iter(same_seat or same_model or members), {})


def home_routes(source='pve'):
    """Compact, source-aware live view; never return raw traces or account data."""
    if source not in ('pve', 'grok-bot', 'all'):
        return 400, {'ok': False}
    if source == 'all':
        from concurrent.futures import ThreadPoolExecutor
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(home_routes, ('pve', 'grok-bot')))
        available = [body for code, body in results if code == 200 and body.get('ok')]
        unavailable = [name for name, (code, body) in zip(('pve', 'grok-bot'), results)
                       if code != 200 or not body.get('ok')]
        rows = [dict(row, machineSource=name) for name, (code, body) in zip(('pve', 'grok-bot'), results)
                if code == 200 and body.get('ok') for row in body.get('rows', [])]
        rows.sort(key=lambda row: (row.get('state') not in ('active', 'routing'), row.get('machineSource') != 'pve'))
        return 200, {'ok': bool(available), 'rows': rows[:3],
                     'activeCount': sum(body.get('activeCount', 0) for body in available),
                     'sources': [name for name, (code, body) in zip(('pve', 'grok-bot'), results) if code == 200 and body.get('ok')],
                     'unavailable': unavailable}
    trace = _json('gateway/trace?after=0&source=' + urllib.parse.quote(source))
    if not isinstance(trace, dict) or not isinstance(trace.get('routes'), list):
        return 502, {'ok': False}

    def label(value):
        return value.strip()[:120] if isinstance(value, str) else ''

    rows = []
    routes = [r for r in trace['routes'] if isinstance(r, dict) and isinstance(r.get('done'), bool)]
    routes.sort(key=lambda r: (r['done'], -(r.get('id') if type(r.get('id')) is int else 0)))
    active_count = sum(not r['done'] for r in routes)
    icons = _home_agent_icons(int(time.monotonic() // 60), source) if routes else {}
    for route in routes[:3]:
        group = route.get('group')
        group = group if isinstance(group, dict) else {}
        tries = [item for item in (route.get('tries') or []) if isinstance(item, dict)]
        if route['done']:
            attempt = next((a for a in tries if a.get('done') is True and
                            type(a.get('status')) is int and a['status'] < 400 and not a.get('fail')), {})
        else:
            attempt = next((a for a in reversed(tries) if a.get('done') is False), {})
        member = _home_route_member(route, attempt)
        model = (label(route.get('served')) if route['done'] else
                 label(attempt.get('served')) or label(attempt.get('model')))
        agent = label(route.get('agent'))
        group_ref = label(group.get('ref')) or label(route.get('model'))
        rows.append({'agent': agent, 'agentIcon': icons.get(agent),
                     'providerIcon': _home_icon(member.get('icon') or member.get('preset')) if model else None,
                     'group': group_ref, 'model': model,
                     'state': ('recent' if model else 'no_model') if route['done'] else ('active' if model else 'routing')})
    return 200, {'ok': True, 'rows': rows, 'activeCount': active_count}


def public_home_quotas():
    """Selected allowances for the read-only snapshot, without account identity."""
    from .home_quotas import project_static
    try:
        return project_static(_json('usage/quotas'))
    except (OSError, ValueError, TypeError, RecursionError):
        return []


def project_group_preview(payload):
    """Project routing configuration to public display fields only."""
    from math import isfinite
    from .privacy import sanitize_text

    def label(value, *, member=False):
        if not isinstance(value, str):
            return ''
        value = value.strip()
        pattern = r'[\w.+:-]+(?:/[\w.+:-]+)+' if member else r'[\w .+()/-]+'
        if len(value) > 240 or not re.fullmatch(pattern, value) or value.startswith('/') or '://' in value:
            return ''
        cleaned = sanitize_text(value, mask_ips=True, mask_paths=True)
        return value if cleaned == value else ''

    def items(value):
        return value if isinstance(value, list) else []

    output = []
    for group in items(payload.get('groups') if isinstance(payload, dict) else None):
        if not isinstance(group, dict) or group.get('hidden'):
            continue
        name = label(group.get('name')) or label(group.get('id')) or '—'
        mode = group.get('routing')
        if mode not in ('order', 'drain', 'rotate', 'usage', 'pace', 'free', 'fast', 'cheap', 'expiring', 'weight', 'manual'):
            mode = ''
        weights = group.get('weights')
        weights = weights if isinstance(weights, dict) else {}
        off = items(group.get('off'))
        choices = {}
        members = []
        for member in items(group.get('members')):
            if not isinstance(member, str):
                continue
            display = label(member, member=True) or '—'
            choices[member] = display
            row = {'name': display, 'off': member in off}
            weight = weights.get(member)
            if type(weight) in (int, float) and 0 <= weight <= 1e9 and isfinite(weight):
                row['weight'] = weight
            if member in (group.get('picked'), group.get('pick')):
                row['selected'] = True
            members.append(row)
        rules = []
        for rule in items(group.get('rules')):
            if not isinstance(rule, dict):
                continue
            targets = [choices.get(target, '—') for target in [rule.get('use'), *items(rule.get('more'))]
                       if isinstance(target, str) and target]
            row = {'targets': targets}
            tokens = rule.get('tokens')
            if type(tokens) is int and 0 < tokens <= 1e9:
                row['tokens'] = tokens
            for key in ('images', 'compact', 'pause'):
                if rule.get(key) is True:
                    row[key] = True
            for key in ('effort', 'useEffort'):
                if rule.get(key) in ('on', 'low', 'medium', 'high', 'xhigh', 'max'):
                    row[key] = rule[key]
            if any(rule.get(key) for key in ('intent', 'folders', 'exceptFolders', 'where', 'time', 'agents')):
                row['privateConditions'] = True
            rules.append(row)
        output.append({'name': name, 'routing': mode, 'members': members, 'rules': rules,
                       'ready': group.get('ready') if type(group.get('ready')) is bool else None,
                       'disabled': group.get('disabled') is True})
    return output


def public_group_preview(native_snapshot):
    """Read groups independently if the native snapshot has no group inventory."""
    candidates = [native_snapshot.get('groups')]
    if not any(isinstance(row, dict) and isinstance(row.get('groups'), list) for row in candidates):
        candidates.append(_json('groups'))
    for row in candidates:
        if isinstance(row, dict) and isinstance(row.get('groups'), list):
            return project_group_preview(row)
    return project_group_preview((magpie.read_public_cache('native') or {}).get('groups'))


def snapshot_is_publishable(data):
    """A cache is only reusable when it still carries real usage and routing.

    A collector that answered almost nothing used to be cached anyway; the
    publisher then reused it for 20 hours and the public page showed empty
    allowance and trend panels.
    """
    if not isinstance(data, dict):
        return False
    usage = data.get('usage')
    if not isinstance(usage, dict):
        return False
    has_calls = any(
        isinstance(row, dict) and (
            (type(row.get('calls')) is int and row['calls'] > 0)
            or bool(row.get('agents')) or bool(row.get('models')))
        for row in usage.values())
    routes = (data.get('trace') or {}).get('routes') if isinstance(data.get('trace'), dict) else None
    return has_calls and isinstance(routes, list) and len(routes) > 0


def public_snapshot():
    """Public display data: retain metrics; never publish requests or conversations."""
    started=time.monotonic()
    def timing(label):
        if __import__('os').environ.get('SVC_SNAPSHOT_TIMING')=='1':
            print(f'[magpie-timing] {label}: {time.monotonic()-started:.1f}s',file=__import__('sys').stderr,flush=True)
    import hashlib
    from .privacy import sanitize_text
    marker='[内容已脱敏]'
    previous=magpie.read_public_cache('native')
    private_fields={'title','transcript','prompts','messages','message','prompt','prompttext',
                    'firsttext','inputtext','outputtext','requesttext','responsetext',
                    'body','text','content','summary','excerpt','reply','conversation',
                    'command','cmd','description','intent','error','systemprompt',
                    'headers','requestheaders','responseheaders','cookie','authorization',
                    'url','baseurl','endpoint','proxy','accountname','accountemail',
                    'callerkeyname','clientname','username','email','hostname','path','cwd',
                    'apikey','accesstoken','refreshtoken','sessiontoken','token','password','privatekey'}
    @lru_cache(maxsize=1024)
    def private_field(key):
        return re.sub(r'[^a-z0-9]', '', key.lower()) in private_fields

    def remove_private(value):
        if isinstance(value,dict):
            return {key:(marker if private_field(str(key)) and not isinstance(item,(int,float,bool))
                         else remove_private(item)) for key,item in value.items()}
        if isinstance(value,list):return [remove_private(item) for item in value]
        return value
    def opaque(value):return 'item-'+hashlib.sha256(str(value).encode()).hexdigest()[:12]
    sensitive={'sessionTitle','conversationTitle','folder','cwd','path','body','text','content','messages','systemPrompt','promptText','description','error','intent','author','username','email','user','who','resume','command','cmd','firstPrompt','promptText'}
    def clean(value,key=''):
        if isinstance(value,dict):
            return {opaque(k) if ('@' in str(k) or str(k).startswith(('/','~/'))) else k:clean(v,k) for k,v in value.items() if k.lower() not in {'apikey','authorization','password','headers','secret','access_token','refresh_token'}}
        if isinstance(value,list):return [clean(v,key) for v in value]
        if isinstance(value,str):
            if key=='cwd':return 'project-'+opaque(value)
            if key=='keys' and ':' in value:
                agent,ident=value.split(':',1)
                return agent+':'+opaque(ident)
            if key in sensitive:return marker
            if key in {'session','conv','callerKeyId','account','id','key','fingerprint'}:return opaque(value)
            return sanitize_text(value,mask_ips=True,mask_paths=True)
        return value
    def route(route):
        value=clean(route)
        # A route's prompt/first-text fields can contain conversation content.
        for field in ('prompt','firstText','titleLink','folder','flow'):
            value.pop(field,None)
        return value
    trace=_json('gateway/trace?after=0')
    timing('gateway trace')
    if trace is None:
        if previous:
            sanitized=remove_private(previous)
            if sanitized != previous and snapshot_is_publishable(sanitized):
                magpie.write_public_cache('native',sanitized)
            return dict(sanitized, stale=True)
        routing=magpie.read_public_cache('routing') or {}
        usages={period:magpie.read_public_cache('usage-'+period) or {}
                for period in ('today','7d','30d','all')}
        return {'stale':True,'trace':{'mine':True,'seq':routing.get('seq',0),'routes':routing.get('routes',[]),
                         'totals':routing.get('totals',{})},'days':routing.get('days',[]),
                'groups':{field:routing.get(field,[]) for field in ('groups','pools','models','deciders')},
                'providers':magpie.read_public_cache('providers') or {'providers':[]},
                'usage':usages,'ledgers':{},'state':{'agents':[],'clients':[],'settings':{}},
                'settings':{},'quotas':[],'ranges':{}}
    # Project only fixed trace metadata before generic sanitization erases
    # category keys such as SECRET and PASSWORD. Never read masking records.
    from .masking_snapshot import project_recent
    masking_recent = project_recent(trace['routes']) if isinstance(trace.get('routes'), list) else None
    trace['routes']=[route(r) for r in trace.get('routes') or []]
    snapshot_paths=['gateway/history','groups','state','providers','usage/quotas','usage/quotas/history?days=45',
                    'sessions?limit=200','usage/traffic','usage/heatmap?period=30d']
    snapshot_paths += ['usage?period='+period for period in ('today','last:24h','7d','30d','all')]
    snapshot_paths += ['usage/requests?period='+period+'&limit=5' for period in ('today','last:24h','7d','30d','all')]
    snapshot_paths += [f'{endpoint}?days={days}' for endpoint in ('context','tune') for days in (1,7)]
    snapshot_paths += [f'{endpoint}?days={days}' for endpoint in ('sessions/stats','sessions/overview') for days in (0,1,7,30,90)]
    snapshot_rows=_json_many(snapshot_paths, deadline=ENDPOINT_DEADLINE_SECONDS)
    timing('parallel endpoint collection')
    def read_or_saved(path,fallback):
        value=snapshot_rows.get(path)
        return fallback if value is None else value
    history=read_or_saved('gateway/history',{'days':(previous or {}).get('days',[])})
    data={'trace':trace,'days':clean(history.get('days',[]))}
    groups=read_or_saved('groups',(previous or {}).get('groups') or {'groups':[],'pools':[],'models':[],'deciders':[]})
    data['groups']=clean(groups)
    # Model and group ids are public model references, not account identities.
    for field in ('groups','models','deciders'):
        for raw,masked in zip(groups.get(field) or [],data['groups'].get(field) or []):
            if 'id' in raw:masked['id']=sanitize_text(str(raw['id']))
    state=read_or_saved('state',(previous or {}).get('state') or {})
    clients=[{k:a[k] for k in ('id','name','icon','installed') if k in a} | {'fields':[]} for a in state.get('clients') or state.get('agents') or []]
    settings={k:state.get('settings',{}).get(k) for k in ('theme','lang','currency','textSize','builtins','quotaLeft') if k in state.get('settings',{})}
    data['settings']=settings
    data['state']={'agents':clients,'clients':clients,'profiles':[],'catalog':'','settings':settings,'fx':state.get('fx',{}),'served':[]}
    provs=read_or_saved('providers',(previous or {}).get('providers') or {'providers':[]})
    public_providers=[]
    for p in provs.get('providers') or []:
        public={k:(clean(p[k],k) if k in {'models','routing','affinity'} else p[k])
                for k in ('id','name','icon','preset','off','unlisted','ready','exposed','models','routing','affinity') if k in p}
        public['account']={'user':marker,'plan':(p.get('account') or {}).get('plan','')} if p.get('account') else None
        public['key']={'masked':'••••••','set':bool((p.get('key') or {}).get('set'))}
        public['agents']=[];public['keyList']=[]
        public_providers.append(public)
    data['providers']={'providers':public_providers,'presets':provs.get('presets',{}),'gateway':clean(provs.get('gateway',{}))}
    raw_quotas=snapshot_rows.get('usage/quotas')
    data['quotas']=clean(raw_quotas if raw_quotas is not None else (previous or {}).get('quotas') or [])
    if raw_quotas is not None:
        from .home_quotas import project_static
        try:
            data['homeQuotas']=project_static(raw_quotas)
        except (OSError, ValueError, TypeError, RecursionError):
            data['homeQuotas']=public_home_quotas()
    else:
        data['homeQuotas']=public_home_quotas()
    data['quotasHistory']=clean(read_or_saved('usage/quotas/history?days=45',(previous or {}).get('quotasHistory') or {}))
    data['usage']={}
    data['ledgers']={}
    for period in ('today','last:24h','7d','30d','all'):
        usage=snapshot_rows.get('usage?period='+period)
        if usage is None:
            usage=(previous or {}).get('usage',{}).get(period) or magpie.read_public_cache('usage-'+period) or {}
        usage=magpie.sanitize_magpie_usage_for_public(usage)
        for k in ('callerKeys','providerKeys','sessions'):
            if k in usage:
                usage[k]=clean(usage[k])
                for item in usage[k]:
                    if isinstance(item,dict):item['name']=marker
        data['usage'][period]=clean(usage)
        ledger=clean(read_or_saved('usage/requests?period='+period+'&limit=5',(previous or {}).get('ledgers',{}).get(period) or {'rows':[],'total':0}))
        if isinstance(ledger.get('rows'), list):
            ledger['rows']=sorted(ledger['rows'],key=lambda row:row.get('time',0) if isinstance(row,dict) else 0,reverse=True)[:5]
        for row in ledger.get('rows') or []:
            for key in ('sessionTitle','folder','account','callerKeyName','clientName'):
                if key in row:row[key]=marker
        data['ledgers'][period]=ledger
    # Context/session aggregate views retain numbers, titles and paths are removed.
    for key,path in [('context','context?days=7'),('tune','tune?days=7'),('sessions','sessions?limit=200'),('sessionStats','sessions/stats?days=7'),('sessionOverview','sessions/overview'),('traffic','usage/traffic'),('heatmap','usage/heatmap?period=30d')]:
        data[key]=clean(read_or_saved(path,(previous or {}).get(key) or {}))
    # Keep recent session summaries only; raw histories otherwise dominate the public JSON.
    session_rows=(data.get('sessions') or {}).get('sessions')
    if isinstance(session_rows,list) and len(session_rows)>500:
        session_rows.sort(key=lambda row:row.get('last',0) if isinstance(row,dict) else 0,reverse=True)
        data['sessions']['sessions']=session_rows[:500]
    # Capture each advertised range; offline tabs must not silently reuse 7-day numbers.
    ranges={}
    for endpoint in ('context','tune'):
        for days in (1,7,30):ranges[f'{endpoint}?days={days}']=(endpoint,days)
    for endpoint in ('sessions/stats','sessions/overview'):
        for days in (0,1,7,30,90):ranges[f'{endpoint}?days={days}']=(endpoint,days)
    captured=[snapshot_rows.get(path) for path in ranges]
    data['ranges']={key:clean(value if value is not None else
        (dict((previous or {}).get('ranges',{}).get(key) or {},stale=True)
         if (previous or {}).get('ranges',{}).get(key) else {'ok':False,'stale':True}))
        for key,value in zip(ranges,captured)}
    def remove_titles(value):
        if isinstance(value,dict):
            for k,v in value.items():
                if k in {'title','name'} and isinstance(v,str):value[k]=marker
                else:remove_titles(v)
        elif isinstance(value,list):
            for v in value:remove_titles(v)
    for key in ('context','tune','sessions','sessionStats','sessionOverview','ranges'):remove_titles(data[key])
    def final_clean(value):
        if isinstance(value,dict):
            return {opaque(k) if sanitize_text(str(k))!=str(k) else k:final_clean(v) for k,v in value.items()}
        if isinstance(value,list):return [final_clean(v) for v in value]
        return sanitize_text(value,mask_ips=True,mask_paths=True) if isinstance(value,str) else value
    result=final_clean(remove_private(data))
    # `masked.kinds` names categories with credential-looking keys (API_KEY,
    # TOKEN, PASSWORD). Once deep_sanitize masks their counts the object reads
    # like `"API_KEY": "******"`, which the public secret scan must reject.
    # Publish only the numeric counts; the category breakdown is not public.
    def strip_masked_kinds(value):
        if isinstance(value, dict):
            masked = value.get('masked')
            if isinstance(masked, dict):
                value['masked'] = {k: masked[k] for k in ('n', 'distinct')
                                   if type(masked.get(k)) is int}
            for item in value.values():
                strip_masked_kinds(item)
        elif isinstance(value, list):
            for item in value:
                strip_masked_kinds(item)
    strip_masked_kinds(result)
    # Routes keep many upstream fields; a value that looks like a credential must
    # never reach the public export, so scrub those strings at the source.
    from .privacy import scrub_secrets
    result = scrub_secrets(result)
    timing('sanitization complete')
    if snapshot_is_publishable(result):
        magpie.write_public_cache('native',result)
    timing('snapshot cache write')
    if masking_recent is not None:
        result['maskingRecent'] = masking_recent  # consumed by the exporter, not cached here
    return result
