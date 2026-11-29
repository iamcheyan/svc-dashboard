"""A small, read-only allowance summary for four chosen providers."""
from datetime import datetime
import re

from . import antigravity_quota, magpie
from .privacy import sanitize_text

PROVIDERS = ('coding-tu-zi', 'codex', 'antigravity', 'deepseek', 'grok')
MAX_WINDOWS = 4
ICONS = {'coding-tu-zi': 'claude-color', 'codex': 'codex-color', 'antigravity': 'antigravity-color',
         'deepseek': 'deepseek-color', 'grok': 'grok'}
_MONEY = re.compile(r'^[¥$€£]?\s?\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?\s?(?:USD|JPY|CNY|EUR|GBP|credits?)?$', re.I)
_PERCENT = re.compile(r'^(\d{1,3}(?:\.\d)?)\s?%$')


def _source():
    return magpie.get_magpie_quotas(force=False)


def _number(value):
    return value if type(value) in (int, float) and 0 <= value <= 1e12 else None


def _when(value):
    if not isinstance(value, str):
        return ''
    try:
        datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return ''
    return value


def _text(value, limit):
    if not isinstance(value, str):
        return ''
    value = ' '.join(value.split())
    return sanitize_text(value, mask_ips=True, mask_paths=True)[:limit] if value else ''


def _antigravity(data):
    if not data.get('ok') or not isinstance(data.get('windows'), list):
        return None
    windows = []
    for window in data['windows'][:MAX_WINDOWS]:
        if not isinstance(window, dict) or not isinstance(window.get('name'), str):
            continue
        remaining = _number(window.get('remaining'))
        if remaining is None or remaining > 100:
            continue
        entry = {'name': window['name'][:40], 'remaining': round(remaining, 1)}
        reset = _when(window.get('resetsAt'))
        if reset:
            entry['resetsAt'] = reset
        windows.append(entry)
    if not windows:
        return None
    order = {name: i for i, name in enumerate(antigravity_quota.ORDER)}
    windows.sort(key=lambda window: order.get(window['name'], 99))
    row = {'provider': 'antigravity', 'name': 'Antigravity', 'icon': ICONS['antigravity'], 'windows': windows}
    read_at = _when(data.get('readAt'))
    if read_at:
        row['readAt'] = read_at
    return row


def project(source):
    if not isinstance(source, list):
        raise ValueError('Invalid allowance response')
    rows = {}
    for item in source:
        if not isinstance(item, dict) or item.get('provider') not in PROVIDERS or item.get('error'):
            continue
        provider = item['provider']
        if provider in rows:
            continue  # The first account magpie lists is the one it would serve.
        name = _text(item.get('name'), 80) or provider
        row = {'provider': provider, 'name': name, 'icon': ICONS[provider]}
        plan = _text(item.get('plan'), 40)
        if plan:
            row['plan'] = plan
        balance = item.get('balance')
        if isinstance(balance, (int, float)) and _number(balance) is not None:
            row['balance'] = str(balance)
        elif isinstance(balance, str) and len(balance) <= 40 and _MONEY.fullmatch(balance.strip()):
            row['balance'] = balance.strip()
        windows = []
        for window in item.get('windows') or []:
            if not isinstance(window, dict) or len(windows) >= MAX_WINDOWS:
                break
            used = _number(window.get('used'))
            if used is None or used > 100:
                continue
            entry = {'name': _text(window.get('name'), 40) or '—', 'remaining': round(100 - used, 1)}
            reset = _when(window.get('resetsAt'))
            if reset:
                entry['resetsAt'] = reset
            display = window.get('display')
            if isinstance(display, str) and display.strip() == 'Unknown':
                continue  # the vendor has no reading: leave the window out rather than say Unknown
            if isinstance(display, str) and len(display) <= 24 and _PERCENT.fullmatch(display.strip()):
                entry['display'] = display.strip()
            windows.append(entry)
        row['windows'] = windows
        resets = item.get('resets')
        if isinstance(resets, dict):
            count = resets.get('count')
            if type(count) is int and 0 < count <= 1000:
                expiry_values = []
                for card in resets.get('each') or []:
                    if isinstance(card, dict):
                        expiry = _when(card.get('until'))
                        if expiry:
                            expiry_values.append(expiry)
                if not expiry_values and _when(resets.get('until')):
                    expiry_values.append(_when(resets.get('until')))
                reset_summary = {'count': count}
                if expiry_values:
                    reset_summary['nextExpiry'] = min(expiry_values, key=lambda value: datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp())
                row['resets'] = reset_summary
        read_at = _when(item.get('readAt'))
        if read_at:
            row['readAt'] = read_at
        rows[provider] = row
    order = {provider: i for i, provider in enumerate(PROVIDERS)}
    return sorted(rows.values(), key=lambda row: order[row['provider']])


def merge_antigravity(rows, data):
    """Add the CLI's own allowance reading; it is not part of Magpie's list."""
    entry = _antigravity(data)
    if entry:
        rows = [row for row in rows if row.get('provider') != 'antigravity']
        order = {provider: i for i, provider in enumerate(PROVIDERS)}
        rows.append(entry)
        rows.sort(key=lambda row: order.get(row['provider'], 99))
    return rows


def read():
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=2) as pool:
        source = pool.submit(_source)
        agy = pool.submit(antigravity_quota.read)
        try:
            accounts = project(source.result())
        except (OSError, ValueError, TypeError, RecursionError):
            accounts = []
        try:
            accounts = merge_antigravity(accounts, agy.result())
        except (OSError, ValueError, TypeError, RecursionError):
            pass
    if not accounts:
        return 502, {'ok': False}
    return 200, {'ok': True, 'accounts': accounts}


def project_static(source):
    """Snapshot projection: reuse the last CLI reading, never call agy."""
    return merge_antigravity(project(source), antigravity_quota.cached())
