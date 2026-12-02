"""Build the public push timeline from GitHub repository Activity, not Atom."""
from datetime import datetime
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request

from svcdash.privacy import sanitize_text

WINDOW = 7 * 86400
MAX_EVENTS = 100
AUTOMATED_REFS = {'refs/heads/gh-pages', 'refs/heads/github-data'}
IMAGE_EXT_RE = re.compile(r'\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)$', re.I)
MAX_IMAGE_FILES = 12
MAX_DETAIL_REQUESTS = 25
COMMIT_SHA_RE = re.compile(r'[0-9a-f]{40}')


def image_files(rows, parent=None):
    images = []
    if not isinstance(rows, list):
        return images
    for row in rows:
        path = row.get('filename') if isinstance(row, dict) else None
        if (not isinstance(path, str) or len(path) > 1024 or not IMAGE_EXT_RE.search(path)
                or any(part in {'', '.', '..'} for part in path.split('/'))
                or any(ord(c) < 32 or ord(c) == 127 for c in path)
                or sanitize_text(path) != path or re.search(r'(?i)\b(?:[a-z0-9-]+\.){2,}ts\.net\b', path)):
            continue
        image = {'path': path}
        if row.get('status') == 'removed':
            if not isinstance(parent, str) or not COMMIT_SHA_RE.fullmatch(parent):
                continue
            image['ref'] = parent
        images.append(image)
        if len(images) == MAX_IMAGE_FILES:
            break
    return images


def github_get(path, **params):
    url = 'https://api.github.com' + path + '?' + urllib.parse.urlencode(params)
    headers = {'Accept': 'application/vnd.github+json', 'User-Agent': 'svc-dashboard-snapshot'}
    auth = os.environ.get('GH_TOKEN')
    if auth:
        headers['Authorization'] = 'Bearer ' + auth
    try:
        response = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=12)
    except urllib.error.HTTPError as exc:
        # The Actions installation token may not have access to other repos.
        if not auth or exc.code not in (403, 404) or exc.headers.get('X-RateLimit-Remaining') == '0':
            raise
        del headers['Authorization']
        response = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=12)
    with response:
        return json.load(response), 'rel="next"' in response.headers.get('Link', '')


def timestamp(value):
    try:
        return datetime.fromisoformat(value).timestamp()
    except (ValueError, TypeError):
        return 0


def collect(owner, *, get=github_get, now=None, previous_events=()):
    if not re.fullmatch(r'[A-Za-z0-9-]+', owner):
        raise ValueError('Invalid GitHub login')
    now = time.time() if now is None else now
    cutoff = now - WINDOW
    events = {}
    repos_path = "/" + "/".join(("users", owner, "repos"))
    for page in range(1, 11):
        repos, more = get(repos_path, type='owner', sort='pushed', direction='desc',
                          per_page=100, page=page)
        if not isinstance(repos, list):
            raise ValueError('Invalid repository response')
        for repo in repos:
            if timestamp(repo.get('pushed_at')) < cutoff or repo.get('private') is not False:
                continue
            name = repo.get('name', '')
            full_name = f'{owner}/{name}'
            if (repo.get('visibility', 'public') != 'public' or repo.get('full_name') != full_name
                    or not re.fullmatch(r'[A-Za-z0-9_.-]+', name) or name in {'.', '..'}):
                continue
            path = '/repos/' + full_name
            for activity_page in range(1, 11):
                rows, next_page = get(path + '/activity', time_period='week', per_page=100, page=activity_page)
                if not isinstance(rows, list):
                    raise ValueError('Invalid repository activity response')
                for row in rows:
                    ref, sha = row.get('ref') or '', row.get('after') or ''
                    ts = timestamp(row.get('timestamp'))
                    if (row.get('activity_type') not in {'push', 'force_push', 'branch_creation'}
                            or (row.get('actor') or {}).get('login') != owner
                            or ref in AUTOMATED_REFS or not ref.startswith('refs/heads/')
                            or ts < cutoff or not re.fullmatch(r'[0-9a-f]{40}', sha)
                            or sha == '0' * 40):
                        continue
                    branch = ref.removeprefix('refs/heads/')
                    key = (full_name, ref, sha)
                    if key in events and events[key]['ts'] >= ts:
                        continue
                    events[key] = {'ts': ts, 'gid': sha[:7], 'sha': sha, 'short_sha': sha[:7],
                                   'name': name, 'repo': name, 'branch': sanitize_text(branch),
                                   'author': owner, 'kind': 'commit', 'src': 'github', 'origin': 'github',
                                   'url': f'https://github.com/{full_name}/commit/{sha}', 'files': []}
                if not next_page:
                    break
        if not more or not repos or timestamp(repos[-1].get('pushed_at')) < cutoff:
            break

    recent = sorted(events.values(), key=lambda e: (-e['ts'], e['url'], e['branch']))[:MAX_EVENTS]
    # Reuse immutable details only for commits still in the freshly collected
    # public feed. Older snapshots without image metadata are backfilled in batches.
    details = {row['url']: (row['subject'], row['image_files']) for row in previous_events
               if isinstance(row, dict) and isinstance(row.get('url'), str)
               and isinstance(row.get('subject'), str) and isinstance(row.get('image_files'), list)}
    attempted = set()
    for event in recent:
        url = event['url']
        if url not in details and url not in attempted and len(attempted) < MAX_DETAIL_REQUESTS:
            attempted.add(url)
            full_name, sha = url.removeprefix('https://github.com/').split('/commit/')
            try:
                commit, _ = get(f'/repos/{full_name}/commits/{sha}')
                lines = ((commit.get('commit') or {}).get('message') or '').splitlines()
                subject = sanitize_text(lines[0])[:240] if lines else ''
                parents = commit.get('parents') or []
                parent = parents[0].get('sha') if parents else None
                rows = commit.get('files')
                if isinstance(rows, list):
                    details[url] = (subject, image_files(rows, parent))
            except (OSError, ValueError, AttributeError, TypeError):
                # A force-push may reference an object GitHub no longer serves.
                pass
        subject, images = details.get(url, ('', None))
        subject = subject or f"Push · {event['branch']}"
        event.update(subject=subject, text=subject)
        if images is not None:
            event['image_files'] = images
    return {'ok': True, 'updated_at': now, 'events': recent}
