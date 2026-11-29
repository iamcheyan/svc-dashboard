"""Bounded read-only Linux collectors; also run via the enrolled SSH transport."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from svcdash.config import SERVICE_HOME

SERVICE_USER = os.environ.get('SVC_USER') or SERVICE_HOME.name


def query(args):
    try:
        proc = subprocess.run(args, capture_output=True, text=True, errors='replace', timeout=2.5,
                              env={**os.environ, 'LC_ALL': 'C', 'SYSTEMD_COLORS': '0'})
        return proc.stdout if proc.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def systemd(view):
    task = view == 'cron'
    args = ['list-timers'] if task else ['list-units', '--type=service']
    rows, sources = [], {}
    for scope in ('system', 'user'):
        cmd = ['systemctl']
        if scope == 'user':
            cmd += [f'--machine={SERVICE_USER}@.host'] if os.geteuid() == 0 else []
            cmd += ['--user']
        text = query(cmd + args + ['--all', '--no-pager', '--output=json'])
        try:
            records = json.loads(text or 'null')
        except ValueError:
            records = None
        sources[scope] = isinstance(records, list)
        for row in (records or [])[:350] if sources[scope] else []:
            if not isinstance(row, dict) or not isinstance(row.get('unit'), str):
                continue
            if task:
                def stamp(key):
                    value = row.get(key)
                    return value / 1_000_000 if type(value) is int and 0 < value < 253402300799000000 else None
                rows.append(dict(name=row['unit'], scope=scope, kind='timer', detail=row.get('activates'),
                                 next=stamp('next'), last=stamp('last')))
            else:
                rows.append(dict(name=row['unit'], scope=scope, state=row.get('active'),
                                 detail=row.get('description'), sub=row.get('sub')))
    if task:
        cron = shutil.which('crontab')
        cmd = [cron, '-l'] if cron else None
        if cmd and os.geteuid() == 0:
            cmd += ['-u', SERVICE_USER]
        sources['userCron'] = False
        inputs = []
        if cmd:
            text = query(cmd)
            sources['userCron'] = text is not None
            if text is not None:
                inputs.append(('user', 'crontab', text))
        for path in [Path('/etc/crontab'), *sorted(Path('/etc/cron.d').glob('*'))[:80]]:
            if path.name != 'crontab' and not re.fullmatch(r'[A-Za-z0-9_-]+', path.name):
                continue
            try:
                if path.is_file():
                    with path.open(errors='replace') as f:
                        inputs.append(('system', path.name, f.read(65536)))
            except OSError:
                continue
        for scope, name, text in inputs:
            for line in text.splitlines()[:250]:
                parts = line.strip().split()
                if not parts or parts[0].startswith('#') or '=' in parts[0]:
                    continue
                n = 1 if parts[0] in ('@reboot','@yearly','@annually','@monthly','@weekly','@daily','@midnight','@hourly') else 5
                if len(parts) <= n + (scope == 'system') or (n == 5 and not re.fullmatch(r'[0-9*][0-9*/,-]*', parts[0])):
                    continue
                # Show schedule and source, not command arguments or environment secrets.
                if len(rows) < 750:
                    rows.append(dict(name=name, scope=scope, kind='cron', detail=' '.join(parts[:n])))
    rows.sort(key=lambda row: (row.get('state') != 'failed', row.get('next') is None, row.get('next') or 0, row['name']))
    return {'ok': True, 'items': rows, 'sources': sources} if any(sources.values()) or rows else {'ok': False, 'code': 'subview_unavailable'}


def network():
    text = query(['ip', '-j', 'address', 'show'])
    if text is None:
        return {'ok': False, 'code': 'subview_unavailable'}
    interfaces = json.loads(text)
    return {'ok': True, 'items': [dict(name=i['ifname'], state=i.get('operstate'),
             addresses=[f"{a['local']}/{a['prefixlen']}" for a in i.get('addr_info', []) if 'local' in a and 'prefixlen' in a])
             for i in interfaces[:100] if i.get('ifname')]}


def collect(view):
    if view in ('manage', 'cron'):
        return systemd(view)
    if view == 'network':
        try:
            return network()
        except (ValueError, TypeError, KeyError):
            return {'ok': False, 'code': 'subview_unavailable'}
    return {'ok': False, 'code': 'invalid_view'}


if __name__ == '__main__':
    print(json.dumps(collect(sys.argv[1])))
