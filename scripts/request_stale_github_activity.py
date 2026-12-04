#!/usr/bin/env python3
"""Ask the existing GitHub-hosted workflow to recollect only when its public snapshot is old.

This sends no machine data or GitHub events. It never creates a local collector.
"""
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request

# This file is invoked by absolute path from the systemd publisher; Python
# otherwise puts scripts/ (rather than the repository root) on sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from svcdash.config import github_repository

MAX_AGE = 20 * 60
MIN_RETRY = 30 * 60


def request_if_stale(state_dir, *, now=None, fetch=None, dispatch=None):
    now = time.time() if now is None else now
    owner, repo = github_repository()
    if fetch is None:
        def fetch():
            url = f'https://raw.githubusercontent.com/{owner}/{repo}/github-data/github-snapshots.json'
            with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'svc-dashboard-freshness'}), timeout=8) as response:
                return json.load(response)
    if dispatch is None:
        def dispatch():
            return subprocess.run(['timeout', '12', 'gh', 'workflow', 'run', 'github-snapshots.yml',
                                   '--repo', f'{owner}/{repo}', '--ref', 'main'],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                  timeout=16, check=False).returncode == 0
    marker = Path(state_dir) / 'last-github-activity-request'
    try:
        previous = float(marker.read_text())
        if math.isfinite(previous) and now - previous < MIN_RETRY:
            return 'cooldown'
    except (OSError, ValueError):
        pass
    try:
        snapshot = fetch()
        section = snapshot.get('activity') if isinstance(snapshot, dict) else None
        updated = section.get('updated_at') if isinstance(section, dict) else None
        if not (isinstance(updated, (int, float)) and math.isfinite(updated) and updated > 0 and
                section.get('ok') is True):
            return 'unknown'
        if now - updated <= MAX_AGE:
            return 'fresh'
    except (OSError, ValueError, TypeError, urllib.error.URLError):
        return 'unknown'
    # Write the marker before sending to bound repeated runs even if GitHub is down.
    marker.parent.mkdir(parents=True, exist_ok=True)
    tmp = marker.with_suffix('.tmp')
    tmp.write_text(str(now))
    tmp.replace(marker)
    try:
        return 'requested' if dispatch() else 'failed'
    except (OSError, subprocess.TimeoutExpired):
        return 'failed'


if __name__ == '__main__':
    if len(sys.argv) != 2:
        raise SystemExit('usage: request_stale_github_activity.py STATE_DIR')
    print('[machine-publish] GitHub activity: ' + request_if_stale(sys.argv[1]))
