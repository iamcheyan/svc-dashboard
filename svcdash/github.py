"""Read public push activity published by GitHub Actions."""
import json
import threading
import urllib.error
import urllib.request
import time

_repo_cache = (0.0, None)
_repo_lock = threading.Lock()

from svcdash.github_snapshots import read_snapshot
from svcdash.config import github_repository


def github_repositories(force=False):
    global _repo_cache
    now = time.time()
    if not force and _repo_cache[1] is not None and now - _repo_cache[0] < 300:
        return _repo_cache[1]
    owner, _ = github_repository()
    api_path = "/" + "/".join(("users", owner, "repos"))
    url = "https://api.github.com" + api_path + "?type=owner&sort=pushed&direction=desc&per_page=100"
    req = urllib.request.Request(url, headers={'User-Agent':'svc-dashboard/1.0','Accept':'application/vnd.github+json'})
    try:
        with urllib.request.urlopen(req, timeout=8) as response:
            rows = json.loads(response.read())
        if not isinstance(rows, list): raise ValueError
        result = {'ok': True, 'updated_at': now, 'repositories': [
            {'name': r.get('name'), 'full_name': r.get('full_name'), 'private': r.get('private') is True,
             'pushed_at': r.get('pushed_at'), 'html_url': r.get('html_url'), 'description': r.get('description') or '',
             'language': r.get('language'), 'stargazers_count': r.get('stargazers_count',0)}
            for r in rows if r.get('private') is False and isinstance(r.get('name'), str) and isinstance(r.get('pushed_at'), str)]}
        _repo_cache = (now, result)
        return result
    except (OSError, urllib.error.URLError, ValueError, TypeError):
        return _repo_cache[1] or {'ok': False, 'repositories': [], 'stale': True}


def github_events(total=60):
    """Read the public snapshot only; never collect activity on this host."""
    activity = read_snapshot().get('activity')
    if not isinstance(activity, dict) or activity.get('ok') is not True:
        return []
    events = activity.get('events')
    if not isinstance(events, list):
        return []
    return [dict(event, time=time.strftime('%Y-%m-%d %H:%M:%S', time.localtime(event['ts'])))
            for event in events[:total]]
