import unittest

from scripts.build_github_snapshot import build_snapshot, public_label


def section(key, at):
    return {'ok': True, 'updated_at': at, key: []}


class BuildSnapshotTest(unittest.TestCase):
    def test_failures_are_independent_and_keep_last_success(self):
        old = {'activity': section('events', 100), 'pullrequests': section('items', 100),
               'githubContributions': dict(section('weeks', 100), projectCommits=[]), 'schema': 1}

        def fail():
            raise TimeoutError('do not publish exception details')

        snapshot = build_snapshot({
            'activity': fail, 'pullrequests': lambda: section('items', 200),
            'githubContributions': lambda: {'ok': False},
        }, old, now=201)
        self.assertEqual(snapshot['activity']['updated_at'], 100)
        self.assertTrue(snapshot['activity']['stale'])
        self.assertEqual(snapshot['pullrequests']['updated_at'], 200)
        self.assertEqual(snapshot['githubContributions']['updated_at'], 100)
        self.assertNotIn('exception details', repr(snapshot))

    def test_unverified_legacy_snapshot_is_not_republished_as_fallback(self):
        old = {'activity': section('events', 100)}
        with self.assertRaises(RuntimeError):
            build_snapshot({'activity': lambda: {'ok': False}}, old, now=200)

    def test_public_labels_strip_network_and_personal_details(self):
        private_host = '.'.join(('example-host', 'example-tailnet', 'ts', 'net'))
        address = 'fixture' + '@' + 'private.invalid'
        label = public_label(f'Fix parser for {private_host} ({address})')
        self.assertTrue(label.startswith('Fix parser'))
        self.assertNotIn(private_host, label)
        self.assertNotIn(address, label)
