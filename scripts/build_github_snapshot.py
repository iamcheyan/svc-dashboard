#!/usr/bin/env python3
"""Build the public GitHub-only snapshot used by svc-dashboard."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
import pathlib
import re
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from scripts.collect_public_activity import collect as collect_activity
from svcdash.config import github_repository
from svcdash.privacy import sanitize_text, scan_for_secrets

SECTION_ARRAYS = {'activity': ('events',), 'pullrequests': ('items',),
                  'githubContributions': ('weeks', 'projectCommits')}
SCHEMA = 1  # Marks a snapshot produced by this publisher, not the legacy dispatch writer.


def public_label(text):
    text = sanitize_text(text)
    return re.sub(r'(?i)\b(?:[a-z0-9-]+\.){2,}ts\.net\b', '[private host]', text)


def build_snapshot(collectors, previous, *, now=None):
    def collect(fetch):
        try:
            return fetch()
        except Exception:
            return None

    def valid(key, value):
        return (isinstance(value, dict) and value.get('ok') is True
                and type(value.get('updated_at')) in (int, float)
                and math.isfinite(value['updated_at']) and value['updated_at'] > 0
                and all(isinstance(value.get(field), list) for field in SECTION_ARRAYS[key]))

    with ThreadPoolExecutor(max_workers=len(SECTION_ARRAYS)) as pool:
        jobs = {key: pool.submit(collect, collectors[key]) for key in SECTION_ARRAYS if key in collectors}
        candidates = {key: job.result() for key, job in jobs.items()}
    now = time.time() if now is None else now
    sections = {}
    for key, fields in SECTION_ARRAYS.items():
        candidate = candidates.get(key)
        old = previous.get(key) if previous.get('schema') == SCHEMA else None
        if valid(key, candidate) and not candidate.get('stale') and (
                not valid(key, old) or candidate['updated_at'] >= old['updated_at']):
            sections[key] = candidate
        elif valid(key, old):
            sections[key] = dict(old, stale=True)
        else:
            sections[key] = {'ok': False, 'error': 'unavailable', **{field: [] for field in fields}}
    if not any(section['ok'] for section in sections.values()):
        raise RuntimeError('No verified GitHub sections available; publication skipped')
    return {'ok': True, 'schema': SCHEMA, 'updated_at': now, **sections,
            'chezmoiIssues': {'ok': False, 'updated_at': now, 'items': [],
                              'error': 'private_repository_unavailable'}}


def main():
    if os.environ.get('GITHUB_ACTIONS') != 'true' or os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted':
        raise SystemExit('GitHub snapshots must be built by GitHub-hosted Actions.')

    owner, _ = github_repository()
    from svcdash.githubheatmap import collect as collect_heatmap
    from svcdash.pullrequests import collect as collect_prs, _snapshot as filter_prs

    def public_prs():
        data = filter_prs(collect_prs(force=True), public=True)
        for row in data['items']:
            row['title'] = public_label(row.get('title', ''))
        # A failed fresh collector must remain visibly stale; the builder keeps
        # the previous verified section rather than publishing a new timestamp.
        return data

    previous = {}
    baseline = os.environ.get('SVC_GITHUB_SNAPSHOT_BASELINE')
    if baseline:
        try:
            value = json.loads(pathlib.Path(baseline).read_text(encoding='utf-8'))
            if isinstance(value, dict):
                previous = value
        except (FileNotFoundError, ValueError):
            pass
    def public_activity():
        prior = previous.get('activity') if previous.get('schema') == SCHEMA else None
        rows = prior.get('events') if isinstance(prior, dict) and prior.get('ok') is True else None
        data = collect_activity(owner, previous_events=rows if isinstance(rows, list) else ())
        for row in data['events']:
            for key in ('branch', 'subject', 'text'):
                row[key] = public_label(row.get(key, ''))
        return data

    payload = build_snapshot({
        'activity': public_activity,
        'githubContributions': lambda: collect_heatmap(force=True),
        'pullrequests': public_prs,
    }, previous)
    encoded = json.dumps(payload, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    if scan_for_secrets(encoded):
        raise SystemExit('Public GitHub snapshot blocked by credential scan')
    output = pathlib.Path(os.environ.get("SVC_GITHUB_SNAPSHOT_OUTPUT", "github-snapshots.json"))
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".tmp")
    temporary.write_text(encoded, encoding='utf-8')
    temporary.replace(output)
    for key in SECTION_ARRAYS:
        section = payload[key]
        print(f"{key}: ok={section['ok']} stale={bool(section.get('stale'))} last_success={section.get('updated_at', 0)}")


if __name__ == "__main__":
    main()
