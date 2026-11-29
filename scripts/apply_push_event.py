#!/usr/bin/env python3
"""Insert one pushed commit into the public activity snapshot.

Triggered by repository_dispatch from source repositories, so a push becomes
visible within a minute without polling GitHub or running anything locally.
"""
import argparse
import json
import os
import re
import sys
import time
from datetime import datetime

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from svcdash.privacy import sanitize_text
from svcdash.config import github_repository

IGNORED = {'gh-pages', 'github-data'}
MAX_EVENTS = 100


def _get(payload, key, pattern, limit=300):
    value = payload.get(key)
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ValueError(key)
    return value[:limit]


def build(payload, now=None):
    now = time.time() if now is None else now
    repo = _get(payload, 'repo', r'[A-Za-z0-9_.-]{1,100}')
    sha = _get(payload, 'sha', r'[0-9a-f]{40}')
    branch = _get(payload, 'branch', r'[^\s]{1,200}')
    actor = payload.get('actor') or ''
    owner = os.environ.get('SVC_GITHUB_LOGIN') or os.environ.get('GITHUB_REPOSITORY_OWNER') or github_repository()[0]
    if not re.fullmatch(r'[A-Za-z0-9-]+', owner):
        raise ValueError('Invalid GitHub owner')
    if branch in IGNORED or (actor and actor != owner):
        return None
    raw_ts = payload.get('ts')
    try:
        ts = float(raw_ts)
    except (TypeError, ValueError):
        try:
            ts = datetime.fromisoformat(str(raw_ts).replace('Z', '+00:00')).timestamp()
        except (TypeError, ValueError):
            ts = now
    if not (1 < ts < now + 3600):
        ts = now
    message = sanitize_text(str(payload.get('message') or '').splitlines()[0])[:240]
    return {
        'ts': ts, 'time': datetime.fromtimestamp(ts).strftime('%Y-%m-%d %H:%M:%S'),
        'gid': sha[:7], 'sha': sha, 'short_sha': sha[:7], 'name': repo, 'repo': repo,
        'branch': sanitize_text(branch), 'author': actor or owner, 'kind': 'commit',
        'src': 'github', 'origin': 'github',
        'url': f'https://github.com/{owner}/{repo}/commit/{sha}',
        'subject': message, 'text': message, 'files': [],
    }


def apply(snapshot, event, now=None):
    now = time.time() if now is None else now
    activity = snapshot.setdefault('activity', {'ok': True, 'events': []})
    events = [row for row in (activity.get('events') or [])
              if isinstance(row, dict) and not (row.get('repo') == event['repo'] and row.get('sha') == event['sha'])]
    events.append(event)
    events.sort(key=lambda row: -float(row.get('ts') or 0))
    activity.update({'ok': True, 'updated_at': now, 'events': events[:MAX_EVENTS]})
    snapshot['updated_at'] = now
    return snapshot


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--snapshot', required=True)
    parser.add_argument('--payload', default=os.environ.get('PAYLOAD', ''))
    args = parser.parse_args()
    payload = json.loads(args.payload or '{}')
    event = build(payload)
    if event is None:
        print('ignored')
        return 0
    with open(args.snapshot, encoding='utf-8') as fp:
        snapshot = json.load(fp)
    apply(snapshot, event)
    temporary = args.snapshot + '.tmp'
    with open(temporary, 'w', encoding='utf-8') as fp:
        json.dump(snapshot, fp, ensure_ascii=False, separators=(',', ':'))
    os.replace(temporary, args.snapshot)
    print('applied', event['repo'], event['gid'])
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
