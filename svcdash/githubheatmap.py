"""Cached GitHub contribution calendar; credentials stay in the local collector."""
import json
import os
from pathlib import Path
import subprocess
import time
from datetime import datetime, timedelta, timezone
from svcdash.config import SERVICE_HOME, github_repository

GITHUB_OWNER, _ = github_repository()
PATH=Path(os.environ.get('SVC_GITHUB_CACHE', SERVICE_HOME / '.cache/svc-dashboard/github-contributions.json'))
FIELDS='totalContributions weeks { contributionDays { date contributionCount contributionLevel weekday } }'


def _query(now):
    """Fetch yearly calendars and quarter-sized repo contributions in one request."""
    years = list(range(now.year - 2, now.year + 1))
    calendars = ' '.join(
        f'y{year}: contributionsCollection(from:"{year}-01-01T00:00:00Z", to:"{year}-12-31T23:59:59Z") {{ contributionCalendar {{ {FIELDS} }} }}'
        for year in years
    )
    repo_fields = (
        'commitContributionsByRepository(maxRepositories:100) {'
        ' repository { nameWithOwner isPrivate }'
        ' contributions(first:100) { nodes { occurredAt commitCount } pageInfo { hasNextPage } }'
        ' }'
    )
    commit_ranges = []
    for year in years:
        for quarter, month in enumerate((1, 4, 7, 10), 1):
            start = datetime(year, month, 1, tzinfo=timezone.utc)
            end_year, end_month = (year + 1, 1) if month == 10 else (year, month + 3)
            end = datetime(end_year, end_month, 1, tzinfo=timezone.utc) - timedelta(seconds=1)
            start_text = start.strftime('%Y-%m-%dT%H:%M:%SZ')
            end_text = end.strftime('%Y-%m-%dT%H:%M:%SZ')
            commit_ranges.append(
                f'c{year}q{quarter}: contributionsCollection(from:"{start_text}", to:"{end_text}") {{ {repo_fields} }}'
            )
    return (
        f'query {{ user(login:"{GITHUB_OWNER}") {{'
        f' contributionsCollection {{ contributionCalendar {{ {FIELDS} }} }} {calendars} {" ".join(commit_ranges)}'
        ' } }'
    )


def _project_commits(user, years):
    """Aggregate public commit counts by UTC day and repository."""
    totals = {}
    for year in years:
        for quarter in range(1, 5):
            repositories = user[f'c{year}q{quarter}']['commitContributionsByRepository']
            for item in repositories:
                repository = item.get('repository') or {}
                if repository.get('isPrivate') is not False:
                    continue
                name = repository.get('nameWithOwner')
                contributions = item.get('contributions') or {}
                if contributions.get('pageInfo', {}).get('hasNextPage'):
                    raise ValueError('Too many daily contributions for one repository quarter')
                for contribution in contributions.get('nodes') or []:
                    occurred_at = contribution.get('occurredAt') or ''
                    date = occurred_at[:10]
                    try:
                        commits = int(contribution.get('commitCount') or 0)
                    except (TypeError, ValueError):
                        continue
                    if name and date.startswith(f'{year}-') and commits > 0:
                        key = (date, name)
                        totals[key] = totals.get(key, 0) + commits
    return [
        {'date': date, 'repo': repo, 'commits': commits}
        for (date, repo), commits in sorted(totals.items())
    ]


def _read_local_snapshot():
    try:data=json.loads(PATH.read_text())
    except (OSError,ValueError):return {'ok':False,'weeks':[]}
    data['stale']=time.time()-data.get('updated_at',0)>900
    return data


def read_snapshot():
    from .github_snapshots import read_snapshot as read_github_snapshot
    remote = read_github_snapshot()
    if remote.get('ok') is not True or 'githubContributions' not in remote:
        return _read_local_snapshot()
    local = _read_local_snapshot()
    remote_calendar = remote['githubContributions']
    # Never combine a newer project's counts with an older contribution calendar.
    data = dict(local if local.get('ok') and local.get('updated_at', 0) > remote_calendar.get('updated_at', 0)
                else remote_calendar)
    activity = remote.get('activity') or {}
    activity_events = []
    for event in (activity.get('events') or [])[:100]:
        if not isinstance(event, dict):
            continue
        repo = event.get('repo') or event.get('name')
        try:
            ts = int(event.get('ts') or 0)
        except (TypeError, ValueError):
            continue
        if not repo or ts <= 0:
            continue
        activity_events.append({
            'ts': ts,
            'repo': str(repo),
            'subject': str(event.get('subject') or '')[:180],
        })
    data['activityEvents'] = activity_events
    data['activityUpdatedAt'] = activity.get('updated_at') or 0
    if local.get('ok') and (
        'projectCommits' not in data or local.get('updated_at', 0) > data.get('updated_at', 0)
    ):
        data['projectCommits'] = local.get('projectCommits') or []
    else:
        data.setdefault('projectCommits', [])
    years = dict(local.get('years') or {}) if local.get('ok') else {}
    years.update(data.get('years') or {})
    # The rolling calendar covers every day of the current year. Use the more
    # recent snapshot to keep this year's count fresh even with an older cache.
    year = str(datetime.now(timezone.utc).year)
    if data.get('updated_at', 0) >= local.get('updated_at', 0):
        weeks = [{'contributionDays': [d for d in w.get('contributionDays', [])
                                      if d.get('date', '').startswith(year + '-')]} for w in data.get('weeks', [])]
        weeks = [w for w in weeks if w['contributionDays']]
        if weeks and weeks[0]['contributionDays'][0]['date'] == year + '-01-01':
            years[year] = {'weeks': weeks, 'totalContributions': sum(
                d.get('contributionCount', 0) for w in weeks for d in w['contributionDays'])}
    if years:
        data['years'] = years
    data['stale']=time.time()-data.get('updated_at',0)>900
    return data


def collect(force=False):
    previous=_read_local_snapshot()
    if not force and previous.get('ok') and time.time()-previous.get('updated_at',0)<60:return previous
    try:
        now=datetime.now(timezone.utc)
        raw=subprocess.check_output(['gh','api','graphql','-f','query='+_query(now)],timeout=45,stderr=subprocess.PIPE)
        response=json.loads(raw)
        if response.get('errors'):raise ValueError('GitHub query failed')
        user=response['data']['user']
        calendar=user['contributionsCollection']['contributionCalendar']
        if not calendar.get('weeks'):raise ValueError('Empty calendar')
        year_numbers = range(now.year - 2, now.year + 1)
        years = {str(y): user[f'y{y}']['contributionCalendar'] for y in year_numbers}
        if any(not cal.get('weeks') for cal in years.values()):
            raise ValueError('Empty annual calendar')
        project_commits = _project_commits(user, year_numbers)
        data = {
            'ok': True, 'login': GITHUB_OWNER, 'updated_at': time.time(),
            **calendar, 'years': years, 'projectCommits': project_commits,
        }
    except Exception:return dict(previous,stale=True)
    PATH.parent.mkdir(parents=True,exist_ok=True)
    tmp=PATH.with_suffix('.tmp-'+str(os.getpid()))
    tmp.write_text(json.dumps(data));tmp.replace(PATH)
    return data
