"""Project masking summaries and recent safe metadata into a closed schema.

Recent rows come from the existing sanitized gateway trace, not the masking
records or detail APIs. Only fixed labels, minute buckets and counts are kept.
"""
from datetime import date, datetime
import json
import re
import time
import urllib.request

from svcdash.magpie import MAGPIE_PORT, MAGPIE_URL, _discover_magpie_key

PERIODS = (7, 30)
AGENTS = frozenset({
    'pi', 'omp', 'openai', 'claude', 'codex', 'opencode', 'gemini', 'hermes',
    'mister-morph', 'python-urllib', 'cindy', 'other',
})
PROVIDERS = frozenset({
    'codex', 'coding-tu-zi', 'opencode-go', 'opencode-zen', 'deepseek', 'openrouter',
    'kiro', 'grok', 'workbuddy-ai', 'workbuddy', 'antigravity', 'anthropic', 'openai',
    'gemini', 'qoder', 'zcode', 'other',
})
CATEGORIES = ('secret', 'personal', 'other')
METHODS = ('rule', 'model')
SECRET_KINDS = frozenset({'API_KEY', 'PRIVATE_KEY', 'TOKEN', 'PASSWORD', 'SECRET'})
PERSONAL_KINDS = frozenset({'EMAIL', 'PHONE', 'IP', 'ADDRESS', 'NAME', 'PERSON'})
MAX_ROWS = 64
MAX_DAYS = 31
MAX_RECENT = 40
RECENT_KINDS = frozenset(kind.lower() for kind in SECRET_KINDS | PERSONAL_KINDS) | {'other'}
_RECENT_KEYS = frozenset({'minute', 'agent', 'provider', 'count', 'kinds'})
_TRACE_TIME = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})')
_DAY = re.compile(r'\d{4}-\d{2}-\d{2}')
_TOP_KEYS = frozenset({'masked', 'distinct', 'requests', 'days', 'agents', 'providers', 'categories', 'methods', 'checked'})
_ROW_KEYS = frozenset({'day', 'count', 'requests'})
_ITEM_KEYS = frozenset({'id', 'count'})
_METHOD_KEYS = frozenset({'id', 'count'})
_CHECK_KEYS = frozenset({'id', 'looked', 'masked'})


def _count(value):
    """A real non-negative integer, never a bool or a filled-in guess."""
    return value if type(value) is int and 0 <= value <= 10**12 else None


def _valid_day(value):
    if not isinstance(value, str) or not _DAY.fullmatch(value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _known(name, vocabulary):
    folded = re.sub(r'[^a-z0-9-]+', '-', str(name or '').strip().lower()).strip('-')
    return folded if folded in vocabulary else 'other'


def _items(rows, id_key, vocabulary):
    totals = {}
    for row in rows if isinstance(rows, list) else []:
        count = _count(row.get('n')) if isinstance(row, dict) else None
        if not count:
            continue
        key = _known(row.get(id_key), vocabulary)
        totals[key] = totals.get(key, 0) + count
    return [{'id': key, 'count': count} for key, count in
            sorted(totals.items(), key=lambda item: (-item[1], item[0]))[:MAX_ROWS]]


def _categories(kinds):
    totals = {name: 0 for name in CATEGORIES}
    for row in kinds if isinstance(kinds, list) else []:
        if not isinstance(row, dict):
            continue
        count = _count(row.get('n'))
        name = str(row.get('name') or '').upper()
        if not count:
            continue
        group = 'secret' if name in SECRET_KINDS else 'personal' if name in PERSONAL_KINDS else 'other'
        totals[group] += count
    return [{'id': name, 'count': totals[name]} for name in CATEGORIES if totals[name]]

def project_summary(summary, days):
    """Fold one Magpie masking summary into the published aggregate shape."""
    if not isinstance(summary, dict):
        return None
    masked, distinct, requests = (_count(summary.get(key)) for key in ('n', 'distinct', 'requests'))
    if masked is None or distinct is None or requests is None:
        return None
    rows = []
    for row in summary.get('days') if isinstance(summary.get('days'), list) else []:
        if not isinstance(row, dict) or not _valid_day(row.get('day')):
            continue
        count = _count(row.get('n'))
        if count is None:
            continue
        entry = {'day': row['day'], 'count': count}
        seen = _count(row.get('requests'))
        if seen is not None:
            entry['requests'] = seen
        rows.append(entry)
    rows.sort(key=lambda row: row['day'], reverse=True)
    by = summary.get('by') if isinstance(summary.get('by'), dict) else {}
    methods = [{'id': key, 'count': by[key]} for key in METHODS
               if _count(by.get(key)) is not None and by[key] > 0]
    checked = []
    for row in summary.get('checked') if isinstance(summary.get('checked'), list) else []:
        if not isinstance(row, dict):
            continue
        looked, found = _count(row.get('looked')), _count(row.get('masked'))
        if looked is None or found is None or found > looked:
            continue
        checked.append({'id': _known(row.get('name'), AGENTS), 'looked': looked, 'masked': found})
    if not rows and (masked or requests):
        return None
    result = {
        'masked': masked, 'distinct': distinct, 'requests': requests,
        'days': rows[:MAX_DAYS],
        'agents': _items(summary.get('agents'), 'name', AGENTS),
        'providers': _items(summary.get('providers'), 'name', PROVIDERS),
        'categories': _categories(summary.get('kinds')),
    }
    if methods:
        result['methods'] = methods
    if checked:
        result['checked'] = checked[:MAX_ROWS]
    return result


def _valid_minute(value):
    return type(value) is int and 946684800 <= value < 4102444800 and value % 60 == 0


def project_recent(routes):
    """Keep only completed trace rows with a recorded positive masking count."""
    rows = []
    for route in routes if isinstance(routes, list) else []:
        if not isinstance(route, dict) or route.get('done') is not True:
            continue
        masked = route.get('masked')
        count = _count(masked.get('n')) if isinstance(masked, dict) else None
        when = route.get('time')
        if not count or not isinstance(when, str) or not _TRACE_TIME.fullmatch(when):
            continue
        try:
            minute = int(datetime.fromisoformat(when.replace('Z', '+00:00')).timestamp()) // 60 * 60
        except (ValueError, OverflowError, OSError):
            continue
        if not _valid_minute(minute):
            continue
        # Magpie's per-kind trace counts are not occurrence counts. Only show
        # the reported kinds, plus the separate true total from masked.n.
        kinds = masked.get('kinds')
        labels = {kind.lower() if kind in SECRET_KINDS or kind in PERSONAL_KINDS else 'other'
                  for kind, n in kinds.items() if _count(n)} if isinstance(kinds, dict) else set()
        rows.append({'minute': minute, 'agent': _known(route.get('agent'), AGENTS),
                     'provider': _known(route.get('provider'), PROVIDERS), 'count': count,
                     'kinds': sorted(labels or {'other'})})
    return sorted(rows, key=lambda row: row['minute'], reverse=True)[:MAX_RECENT]


def _valid_recent(rows):
    if not isinstance(rows, list) or len(rows) > MAX_RECENT:
        return False
    previous = float('inf')
    for row in rows:
        if not _exact_keys(row, _RECENT_KEYS):
            return False
        minute, agent, provider, kinds = (row[key] for key in ('minute', 'agent', 'provider', 'kinds'))
        if (not _valid_minute(minute) or minute > previous
                or not isinstance(agent, str) or agent not in AGENTS
                or not isinstance(provider, str) or provider not in PROVIDERS
                or not _count(row['count']) or not isinstance(kinds, list) or not kinds
                or len(kinds) > len(RECENT_KINDS)
                or any(not isinstance(kind, str) or kind not in RECENT_KINDS for kind in kinds)
                or kinds != sorted(set(kinds))):
            return False
        previous = minute
    return True


def _read_summary(days):
    key = _discover_magpie_key()
    if not key:
        return None
    request = urllib.request.Request(
        f'{MAGPIE_URL}/api/masking/summary?days={days}',
        headers={'Cookie': f'magpie_web_{MAGPIE_PORT}={key}', 'Accept': 'application/json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            if response.status != 200:
                return None
            return json.loads(response.read(4 * 1024 * 1024))
    except (OSError, ValueError, TypeError):
        return None


def collect():
    """Build the snapshot; a period the local source cannot answer is omitted."""
    periods = {}
    for days in PERIODS:
        summary = project_summary(_read_summary(days), days)
        if summary is not None:
            periods[str(days)] = summary
    return {'sampledAt': int(time.time()), 'periods': periods}


def _exact_keys(value, expected):
    return isinstance(value, dict) and set(value) == expected


def _valid_rows(rows, expected, check):
    if not isinstance(rows, list) or len(rows) > MAX_ROWS:
        return False
    for row in rows:
        if not _exact_keys(row, expected) or not check(row):
            return False
    return True


def _row_ok(row):
    if not _valid_day(row.get('day')) or _count(row.get('count')) is None:
        return False
    return 'requests' not in row or _count(row.get('requests')) is not None


def _item_ok(row, vocabulary):
    return row.get('id') in vocabulary and _count(row.get('count')) not in (None, 0)


def valid_snapshot(value):
    """Final fail-closed check: only these keys, identifiers and numbers."""
    if not isinstance(value, dict) or set(value) - {'sampledAt', 'periods', 'recent'}:
        return False
    if 'recent' in value and not _valid_recent(value['recent']):
        return False
    sampled = value.get('sampledAt')
    if _count(sampled) in (None, 0) or not isinstance(value.get('periods'), dict):
        return False
    periods = value['periods']
    if set(periods) - {str(days) for days in PERIODS}:
        return False
    for period in periods.values():
        days = period.get('days')
        if not _exact_keys(period, set(period)) or set(period) - _TOP_KEYS or not isinstance(days, list):
            return False
        for key in ('masked', 'distinct', 'requests'):
            if _count(period.get(key)) is None:
                return False
        for row in days:
            if not _exact_keys(row, set(row)) or set(row) - _ROW_KEYS or not _row_ok(row):
                return False
        for row in period.get('agents', []):
            if not _exact_keys(row, _ITEM_KEYS) or not _item_ok(row, AGENTS):
                return False
        for row in period.get('providers', []):
            if not _exact_keys(row, _ITEM_KEYS) or not _item_ok(row, PROVIDERS):
                return False
        for row in period.get('categories', []):
            if not _exact_keys(row, _ITEM_KEYS) or row.get('id') not in CATEGORIES or _count(row.get('count')) in (None, 0):
                return False
        for row in period.get('methods', []):
            if not _exact_keys(row, _METHOD_KEYS) or row.get('id') not in METHODS or _count(row.get('count')) in (None, 0):
                return False
        for row in period.get('checked', []):
            if (not _exact_keys(row, _CHECK_KEYS) or row.get('id') not in AGENTS
                    or _count(row.get('looked')) in (None, 0)
                    or _count(row.get('masked')) is None or row['masked'] > row['looked']):
                return False
    return True
