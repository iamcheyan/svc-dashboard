import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location('apply_push_event', pathlib.Path(__file__).resolve().parents[1] / 'scripts' / 'apply_push_event.py')
apply_push_event = importlib.util.module_from_spec(spec)
spec.loader.exec_module(apply_push_event)

from svcdash.config import github_repository
OWNER = github_repository()[0]

def payload(**kw):
    return {'repo': 'rime', 'sha': 'b' * 40, 'branch': 'main', 'actor': OWNER,
            'ts': 1000, 'message': 'fix: example\n\nbody', **kw}


class PushEventTest(unittest.TestCase):
    def test_upserts_one_commit_and_trims(self):
        snapshot = {'activity': {'events': [{'repo': 'rime', 'sha': 'b' * 40, 'ts': 1},
                                            {'repo': 'x', 'sha': 'c' * 40, 'ts': 2}]}}
        event = apply_push_event.build(payload(), now=2000)
        apply_push_event.apply(snapshot, event, now=2000)
        rows = snapshot['activity']['events']
        self.assertEqual([row['repo'] for row in rows], ['rime', 'x'])
        self.assertEqual(rows[0]['subject'], 'fix: example')
        self.assertTrue(snapshot['activity']['updated_at'])

    def test_publisher_branches_and_other_actors_are_ignored(self):
        self.assertIsNone(apply_push_event.build(payload(branch='gh-pages'), now=2000))
        self.assertIsNone(apply_push_event.build(payload(actor='github-actions[bot]'), now=2000))

    def test_invalid_repository_or_sha_is_rejected(self):
        for bad in (payload(repo='../etc'), payload(sha='nothex'), payload(branch='has space')):
            with self.assertRaises(ValueError):
                apply_push_event.build(bad, now=2000)
