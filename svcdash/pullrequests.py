"""Authored upstream PR snapshots. GitHub credentials stay in the user collector."""
import json
import os
from pathlib import Path
import subprocess
import time
from svcdash.config import SERVICE_HOME

PATH = Path(os.environ.get('SVC_PR_CACHE', SERVICE_HOME / '.cache/svc-dashboard/pullrequests.json'))
QUERY = '''query($q:String!,$cursor:String){search(query:$q,type:ISSUE,first:20,after:$cursor){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{number title url state isDraft updatedAt createdAt mergedAt reviewDecision mergeable additions deletions comments{totalCount} repository{nameWithOwner isPrivate owner{login}} commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}'''


def classify(pr):
    if pr.get('state') == 'MERGED': return 'merged'
    if pr.get('state') == 'CLOSED': return 'closed'
    if pr.get('isDraft'): return 'draft'
    if pr.get('reviewDecision') == 'CHANGES_REQUESTED' or pr.get('ci') in ('FAILURE', 'ERROR') or pr.get('mergeable') == 'CONFLICTING': return 'action'
    if pr.get('reviewDecision') == 'APPROVED' and pr.get('ci') not in ('PENDING', 'EXPECTED') and pr.get('mergeable') == 'MERGEABLE': return 'ready'
    return 'review'


def _snapshot(data, public):
    if not isinstance(data, dict) or data.get('ok') is not True:
        return {'ok': False, 'items': [], 'error': 'unavailable'}
    timestamp, items = data.get('updated_at'), data.get('items')
    if not isinstance(timestamp, (int, float)) or not isinstance(items, list):
        return {'ok': False, 'items': [], 'error': 'unavailable'}
    return dict(data, items=[p for p in items if isinstance(p, dict) and
                            (not public or p.get('private') is False)],
                stale=bool(data.get('stale') or time.time() - timestamp > 900))


def _read_local_snapshot(public=False):
    try:
        data = json.loads(PATH.read_text())
    except (OSError, ValueError):
        return {'ok': False, 'items': [], 'error': 'unavailable'}
    return _snapshot(data, public)


def read_snapshot(public=True):
    local = _read_local_snapshot(public=public)
    if local.get('ok') and not local['stale']:
        return local
    from .github_snapshots import read_snapshot as read_github_snapshot
    remote = read_github_snapshot()
    data = _snapshot(remote.get('pullrequests'), public) if remote.get('ok') else {}
    if data.get('ok') and data['updated_at'] > local.get('updated_at', 0):
        return data
    return local


def collect(force=False):
    previous = _read_local_snapshot()
    if not force and previous.get('ok') and time.time() - previous.get('updated_at', 0) < 300:
        return previous
    def gh(args):
        return json.loads(subprocess.check_output(['gh', *args], timeout=60, stderr=subprocess.PIPE))
    try:
        login = os.environ.get('SVC_GITHUB_LOGIN') or gh(['api', 'user'])['login']
        items, cursor = [], None
        while True:
            args = ['api', 'graphql', '-f', 'query='+QUERY, '-f', f'q=is:pr is:public author:{login} -user:{login} sort:updated-desc']
            if cursor: args += ['-f', 'cursor='+cursor]
            response = gh(args)
            if response.get('errors'): raise ValueError('GitHub query failed')
            result = response['data']['search']
            for p in result['nodes']:
                repo = p.pop('repository')
                if repo.get('isPrivate') is not False:
                    continue
                commits = p.pop('commits')['nodes']
                rollup = commits[-1]['commit'].get('statusCheckRollup') if commits else None
                p.update(repo=repo['nameWithOwner'], private=repo['isPrivate'], ci=(rollup or {}).get('state'), comments=p['comments']['totalCount'])
                p['category'] = classify(p)
                items.append(p)
            if not result['pageInfo']['hasNextPage'] or len(items) >= 1000: break
            cursor = result['pageInfo']['endCursor']
        data = {'ok': True, 'login': login, 'updated_at': time.time(), 'items': items, 'truncated': result['pageInfo']['hasNextPage']}
    except Exception:
        try:
            query = f'is:pr author:{login} is:public sort:updated-desc'
            response = json.loads(subprocess.check_output(
                ['gh', 'api', '--method', 'GET', 'search/issues', '-f', f'q={query}', '-f', 'per_page=100'],
                timeout=60, stderr=subprocess.PIPE))
            rows = response.get('items') if isinstance(response, dict) else None
            if not isinstance(rows, list):
                raise ValueError('invalid REST pull request search response')
            items = []
            for row in rows:
                repo_url = str(row.get('repository_url') or '')
                repo = repo_url.rsplit('/repos/', 1)[-1] if '/repos/' in repo_url else ''
                owner = row.get('user', {}).get('login')
                if not repo or owner != login or row.get('pull_request') is None:
                    continue
                state = str(row.get('state', '')).upper()
                item = {
                    'number': row.get('number'), 'title': row.get('title', ''), 'url': row.get('html_url', ''),
                    'state': state, 'isDraft': bool(row.get('draft')), 'updatedAt': row.get('updated_at'),
                    'createdAt': row.get('created_at'), 'mergedAt': None,
                    'reviewDecision': None, 'mergeable': None, 'ci': None,
                    'repo': repo, 'private': False,
                    'comments': row.get('comments', 0), 'additions': None,
                    'deletions': None,
                }
                item['category'] = classify(item)
                items.append(item)
            data = {'ok': True, 'login': login, 'updated_at': time.time(), 'items': items, 'truncated': len(rows) >= 100}
        except Exception:
            data = dict(previous, stale=True, error='sync_failed')
            # Keep the last successful timestamp and data; never replace failures with zero.
    PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = PATH.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, ensure_ascii=False))
    tmp.replace(PATH)
    return data
