"""Fixed, read-only collectors for the enrolled Mac."""
import json
import os
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import urllib.request
from datetime import datetime
from xml.parsers.expat import ExpatError


def run(*args, timeout=4):
    return subprocess.run(args, capture_output=True, text=True, errors='replace',
                          check=True, timeout=timeout).stdout


def services():
    rows, pid, name = [], None, ''
    for line in run('/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn').splitlines():
        field, value = line[:1], line[1:]
        if field == 'p':
            pid, name = value, ''
        elif field == 'c':
            name = value
        elif field == 'n':
            address, _, port = value.rpartition(':')
            if port.isdecimal():
                rows.append({'port': int(port), 'address': address,
                             'process': f'{name} · PID {pid}' if name else ''})
    return {'services': sorted(rows, key=lambda row: row['port'])[:350]}


def manage():
    rows = []
    for line in run('/bin/launchctl', 'list').splitlines()[1:]:
        fields = line.split(None, 2)
        if len(fields) == 3:
            pid, status, name = fields
            rows.append({'name': name, 'scope': 'user', 'state': 'running' if pid != '-' else 'idle' if status == '0' else 'exited',
                         'detail': f'PID {pid}' if pid != '-' else f'Exit {status}'})
    return {'items': sorted(rows, key=lambda row: (row['state'] != 'running', row['name']))[:650]}


def network():
    rows = []
    for line in run('/sbin/ifconfig', '-a').splitlines():
        fields = line.split()
        if not fields:
            continue
        if not line[0].isspace() and ':' in fields[0]:
            rows.append({'name': fields[0].rstrip(':'), 'addresses': []})
        elif rows and fields[0] in ('inet', 'inet6', 'status:') and len(fields) > 1:
            if fields[0] == 'status:':
                rows[-1]['state'] = fields[1]
            else:
                rows[-1]['addresses'].append(fields[1])
    return {'items': rows[:100]}


def cron():
    rows = []
    fields = ('Year', 'Month', 'Day', 'Weekday', 'Hour', 'Minute')
    for root, scope in ((Path.home() / 'Library/LaunchAgents', 'user'),
                        (Path('/Library/LaunchAgents'), 'user'), (Path('/Library/LaunchDaemons'), 'system'),
                        (Path('/System/Library/LaunchAgents'), 'system'), (Path('/System/Library/LaunchDaemons'), 'system')):
        for path in sorted(root.glob('*.plist'))[:1000]:
            try:
                if path.stat().st_size > 262144:
                    continue
                with path.open('rb') as file:
                    job = plistlib.load(file)
                cal = job.get('StartCalendarInterval', [])
                cal = [cal] if isinstance(cal, dict) else cal
                settings = [' '.join(f'{k}={v[k]}' for k in fields if type(v.get(k)) is int)
                            for v in cal[:10] if isinstance(v, dict)]
                if type(job.get('StartInterval')) is int:
                    settings.append(f"StartInterval: {job['StartInterval']} s")
                if settings:
                    rows.append(dict(name=job.get('Label') or path.stem, scope=scope,
                                     kind='launchd', detail=' · '.join(settings)))
            except (OSError, ValueError, TypeError, AttributeError, plistlib.InvalidFileException, ExpatError):
                continue
    try:
        for line in run('/usr/bin/crontab', '-l').splitlines()[:200]:
            words = line.split()
            if len(words) >= 2 and re.fullmatch(r'@(reboot|hourly|daily|weekly|monthly|annually|yearly|midnight)', words[0]):
                rows.append(dict(name='crontab', scope='user', kind='cron', detail=words[0]))
            elif len(words) >= 6 and re.fullmatch(r'[0-9*/,-]+', words[0]):
                rows.append(dict(name='crontab', scope='user', kind='cron', detail=' '.join(words[:5])))
    except subprocess.CalledProcessError as error:
        if 'no crontab' not in error.stderr.lower():
            raise
    return {'items': sorted(rows, key=lambda row: str(row['name']))[:400]}


def logs():
    # Limit collection to launchd; do not request private unified-log fields.
    text = run('/usr/bin/log', 'show', '--last', '5m', '--style', 'ndjson',
               '--predicate', 'process == "launchd"', timeout=6)
    rows = []
    for line in text.splitlines():
        try:
            r = json.loads(line)
            if not r.get('eventMessage'):
                continue
            ts = datetime.fromisoformat(r['timestamp']).timestamp()
            rows.append({'unit': 'launchd', 'ts': ts, 'message': r['eventMessage'][:1000]})
        except (ValueError, KeyError, TypeError):
            continue
    return {'entries': rows[-60:][::-1]}


def ollama():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    def models(name):
        with opener.open('http://127.0.0.1:11434/api/' + name, timeout=2) as r:
            return json.load(r)['models']
    tags, loaded = models('tags'), {m['name']: m for m in models('ps')}
    return {'canUnload': False, 'models': [dict(name=m['name'], size=m.get('size'), loaded=m['name'] in loaded,
             vram=loaded.get(m['name'], {}).get('size_vram'), expiresAt=loaded.get(m['name'], {}).get('expires_at')) for m in tags]}


def component(name):
    if name == 'cindy':
        installed = None
        for root in (Path('/Applications'), Path.home() / 'Applications'):
            path = root / 'Cindy.app/Contents/Info.plist'
            if path.is_file():
                with path.open('rb') as file:
                    data = plistlib.load(file)
                installed = data.get('CFBundleShortVersionString') or data.get('CFBundleVersion')
                break
    else:
        binary = Path.home() / '.local/bin/hermes'
        installed = None
        if os.access(binary, os.X_OK):
            version = re.search(r'(?im)^Hermes(?: Agent)?\s+v?([\d]+\.[\d]+\.[\d]+[^\s]*)', run(str(binary), '--version'))
            installed = version[1] if version else 'Installed'
    return {'installed': installed, 'available': None, 'source': 'macOS', 'canUpdate': False,
            'job': None, 'reasonCode': 'mac_readonly' if installed else 'component_absent',
            'reason': 'Read-only inventory' if installed else 'Component not installed'}


if __name__ == '__main__':
    view = sys.argv[1]
    reads = {'services': services, 'manage': manage, 'network': network, 'cron': cron, 'logs': logs, 'ollama': ollama,
             'cindy': lambda: component('cindy'), 'hermes': lambda: component('hermes')}
    try:
        print(json.dumps({'ok': True, **reads[view]() }))
    except (OSError, ValueError, AttributeError, KeyError, TypeError, subprocess.SubprocessError):
        print(json.dumps({'ok': False, 'code': {'ollama':'ollama_unavailable', 'logs':'logs_unavailable'}.get(view, 'subview_unavailable')}))
