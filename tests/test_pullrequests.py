import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from svcdash import pullrequests as pr


class PullRequestsTest(unittest.TestCase):
    def test_classification(self):
        for fields, expected in [
            ({'state':'MERGED','ci':'FAILURE'},'merged'),
            ({'state':'CLOSED'},'closed'),
            ({'isDraft':True,'ci':'FAILURE'},'draft'),
            ({'reviewDecision':'CHANGES_REQUESTED'},'action'),
            ({'ci':'FAILURE'},'action'),
            ({'mergeable':'CONFLICTING'},'action'),
            ({'reviewDecision':'APPROVED','mergeable':'MERGEABLE','ci':'SUCCESS'},'ready'),
            ({'reviewDecision':'APPROVED','mergeable':'UNKNOWN'},'review'),
            ({'reviewDecision':'APPROVED','mergeable':'MERGEABLE','ci':'PENDING'},'review'),
        ]:
            with self.subTest(fields=fields): self.assertEqual(pr.classify(fields),expected)

    def test_failure_preserves_snapshot_and_public_excludes_private(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(pr,'PATH',Path(tmp)/'prs.json'):
            pr.PATH.write_text(json.dumps({'ok':True,'updated_at':1,'items':[{'private':True},{'private':False},{}]}))
            with patch.object(pr.subprocess,'check_output',side_effect=TimeoutError):
                result=pr.collect(True)
            self.assertEqual(len(result['items']),3)
            self.assertEqual(result['updated_at'],1)
            self.assertTrue(result['stale'])
            with patch('svcdash.github_snapshots.read_snapshot', return_value={
                'ok': True, 'pullrequests': {'ok': False, 'error': 'sync_failed'},
            }):
                public = pr.read_snapshot()
            self.assertTrue(public['ok'])
            self.assertTrue(public['stale'])
            self.assertEqual(public['items'], [{'private': False}])

    def test_rest_fallback_keeps_public_pull_requests_when_graphql_fails(self):
        rows = [{
            'number': 7, 'title': 'Public fix', 'html_url': 'https://github.com/example-owner/demo/pull/7',
            'state': 'open', 'draft': False, 'created_at': '2026-11-29T00:00:00Z',
            'updated_at': '2026-11-29T01:00:00Z', 'closed_at': None, 'merged_at': None,
            'user': {'login': 'example-owner'}, 'repository': {'full_name': 'example-owner/demo', 'private': False},
            'base': {'repo': {'full_name': 'example-owner/demo', 'private': False}},
            'pull_request': {'url': 'https://api.github.com/repos/example-owner/demo/pulls/7'},
            'repository_url': 'https://api.github.com/repos/example-owner/demo',
            'comments': 2, 'additions': 3, 'deletions': 1,
        }]
        calls = []
        def fake(args, **kwargs):
            calls.append(args)
            if args[1:3] == ['api', 'user']:
                return b'{"login":"example-owner"}'
            if 'graphql' in args:
                raise RuntimeError('graphql unavailable')
            return json.dumps({'items': rows}).encode()
        with tempfile.TemporaryDirectory() as tmp, patch.object(pr, 'PATH', Path(tmp) / 'prs.json'), \
                patch.object(pr.subprocess, 'check_output', side_effect=fake):
            result = pr.collect(True)
        self.assertTrue(result['ok'])
        self.assertEqual(result['items'][0]['repo'], 'example-owner/demo')
        self.assertFalse(result.get('stale', False))
        self.assertTrue(any('search/issues' in args for args in calls))

    def test_public_remote_fallback_requires_explicit_visibility(self):
        with patch.object(pr, '_read_local_snapshot', return_value={'ok': False}), patch(
            'svcdash.github_snapshots.read_snapshot', return_value={'ok': True, 'pullrequests': {
                'ok': True, 'updated_at': 1, 'items': [{'private': False}, {'private': True}, {}],
            }},
        ):
            self.assertEqual(pr.read_snapshot()['items'], [{'private': False}])


if __name__=='__main__': unittest.main()
