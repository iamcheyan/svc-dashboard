from datetime import datetime, timezone
import unittest
from unittest.mock import patch
import os
import subprocess
import sys
from pathlib import Path

from scripts import collect_public_activity as activity
from svcdash import github


STAMP = '2026-11-27T02:23:49Z'
NOW = datetime.fromisoformat(STAMP).timestamp()


def repo(name, **kw):
    return {'name': name, 'full_name': 'example-owner/' + name, 'private': False,
            'pushed_at': STAMP, **kw}


def push(sha, ref='refs/heads/main', actor='example-owner', **kw):
    return {'activity_type': 'push', 'ref': ref, 'timestamp': STAMP,
            'actor': {'login': actor}, 'after': sha, **kw}


class PublicActivityTest(unittest.TestCase):
    def test_snapshot_builder_rejects_non_hosted_execution(self):
        script = Path(__file__).resolve().parents[1] / 'scripts' / 'build_github_snapshot.py'
        for actions, runner in [('false', ''), ('true', 'self-hosted')]:
            with self.subTest(runner=runner):
                result = subprocess.run([sys.executable, str(script)], capture_output=True,
                                        text=True, timeout=3,
                                        env=dict(os.environ, GITHUB_ACTIONS=actions,
                                                 RUNNER_ENVIRONMENT=runner))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('GitHub-hosted Actions', result.stderr)

    def test_uses_public_repo_activity_and_omits_publisher_refs_and_bots(self):
        sha = '6cd26a1' + 'a' * 33
        blocked = [dict(repo('hidden'), private=True), repo('another', visibility='internal'),
                   dict(repo('elsewhere'), full_name='another/elsewhere')]
        branch = 'refs/heads/feature/trn'
        requests = []

        def get(path, **params):
            requests.append((path, params))
            if path == '/users/' + 'example-owner' + '/repos':
                return [repo('termtuck'), *blocked], False
            if path == '/repos/example-owner/termtuck/activity':
                if params['page'] == 1:
                    return [push('a' * 40, 'refs/heads/gh-pages'),
                            push('b' * 40, 'refs/heads/github-data')], True
                return [push(sha, branch), push(sha, branch),
                        push('c' * 40, actor='github-actions[bot]'),
                        push('d' * 40, actor='other')], False
            if path == '/repos/example-owner/termtuck/commits/' + sha:
                return {'commit': {'message': 'Fix terminal paste\n\nDo not copy the body'},
                        'files': [{'filename': 'docs/shot.png', 'status': 'added'},
                                  {'filename': 'README.md', 'status': 'modified'}]}, False
            self.fail('Unexpected API request: ' + path)

        data = activity.collect('example-owner', get=get, now=NOW)
        self.assertEqual(len(requests), 4)
        self.assertEqual(len(data['events']), 1)
        event = data['events'][0]
        self.assertEqual((event['branch'], event['gid'], event['subject'], event['ts']),
                         ('feature/trn', '6cd26a1', 'Fix terminal paste', NOW))
        self.assertEqual(event['url'], f'https://github.com/example-owner/termtuck/commit/{sha}')
        self.assertEqual(event['files'], [])
        self.assertEqual(event['image_files'], [{'path': 'docs/shot.png'}])

    def test_image_list_is_bounded_and_ignores_other_files(self):
        sha = '7' * 40
        files = [{'filename': 'src/main.py'}, {'filename': '../outside.png'},
                 {'filename': 'img/person' + chr(64) + 'example.org.png'},
                 {'filename': 'img/removed.png', 'status': 'removed'}]
        files.extend({'filename': f'img/{i}.png'} for i in range(20))

        def get(path, **params):
            if path.endswith('/repos'):
                return [repo('shots')], False
            if path.endswith('/activity'):
                return [push(sha)], False
            if path.endswith('/commits/' + sha):
                return {'commit': {'message': 'Add screenshots'}, 'files': files,
                        'parents': [{'sha': 'b' * 40}]}, False
            self.fail(path)

        events = activity.collect('example-owner', get=get, now=NOW)['events']
        listed = events[0]['image_files']
        self.assertEqual(listed, [{'path': 'img/removed.png', 'ref': 'b' * 40}] +
                         [{'path': f'img/{i}.png'} for i in range(activity.MAX_IMAGE_FILES - 1)])

        def no_commit_request(path, **params):
            self.assertNotIn('/commits/', path)
            return get(path, **params)

        reused = activity.collect('example-owner', get=no_commit_request, now=NOW, previous_events=events)
        self.assertEqual(reused['events'], events)

    def test_valid_empty_snapshot_stays_empty(self):
        with patch.object(github, 'read_snapshot', return_value={
            'ok': True, 'activity': {'ok': True, 'events': []},
        }):
            self.assertEqual(github.github_events(), [])

    def test_snapshot_failure_does_not_collect_from_another_source(self):
        with patch.object(github, 'read_snapshot', return_value={'ok': False}):
            self.assertEqual(github.github_events(), [])

    def test_backend_formats_push_timestamp_in_server_timezone(self):
        with patch.object(github, 'read_snapshot', return_value={
            'ok': True, 'activity': {'ok': True, 'events': [{'ts': NOW}]},
        }):
            row, = github.github_events()
        want = datetime.fromtimestamp(NOW, timezone.utc).astimezone().strftime('%Y-%m-%d %H:%M:%S')
        self.assertEqual(row['time'], want)
