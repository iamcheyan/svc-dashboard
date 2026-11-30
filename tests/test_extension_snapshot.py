import copy
import unittest
from unittest.mock import patch

from svcdash import extension_snapshot as snapshot

LIBRARY = {'ok': True, 'mcp': [
    {'name': 'github', 'transport': 'http', 'agentCount': 14, 'url': 'private-endpoint'},
    {'name': 'custom-server', 'transport': 'stdio', 'agentCount': 1},
], 'skills': [
    {'name': 'magpie-quota', 'description': 'private description', 'agents': ['pi', 'custom-agent']},
    {'name': 'dogfood', 'agents': ['codex']},
    {'name': 'custom-skill', 'agents': ['pi']},
], 'agents': [{'id': 'pi', 'name': 'private label'}]}
OVERVIEW = {'skills': {'calls': 42, 'top': [
    {'name': 'magpie-quota', 'calls': 30, 'sessions': 7, 'projects': ['private project']},
    {'name': 'custom-skill', 'calls': 9, 'sessions': 2},
    {'name': 'dogfood', 'calls': 3, 'sessions': 1},
]}, 'tools': {'calls': 999}}


class ExtensionSnapshotTest(unittest.TestCase):
    def test_projection_uses_reviewed_labels_and_counts_not_local_prose(self):
        data = snapshot.project(LIBRARY, {'7': OVERVIEW}, sampled=1796033821)
        self.assertTrue(snapshot.valid_snapshot(data))
        self.assertEqual(data['hidden'], {'mcp': 1, 'skills': 1})
        self.assertEqual(data['mcp'], [dict(name='github', description=snapshot.MCP['github'], transport='http', agentCount=14)])
        self.assertEqual(data['agents'], [dict(id='codex', name='Codex'), dict(id='pi', name='Pi')])
        self.assertNotIn('private', str(data))
        self.assertNotIn('custom-', str(data))
        self.assertEqual(data['skillUsage']['7'], {'calls': 42, 'top': [
            {'name': 'magpie-quota', 'calls': 30, 'sessions': 7}, {'name': 'dogfood', 'calls': 3, 'sessions': 1}]})

    def test_gate_rejects_unknown_labels_arbitrary_prose_and_extra_fields(self):
        data = snapshot.project(LIBRARY, {'7': OVERVIEW}, sampled=1796033821)
        for mutate in (
            lambda d: d['skills'][0].update(description='apparently harmless personal note'),
            lambda d: d['mcp'][0].update(command='private command'),
            lambda d: d['skills'][0]['agents'].append('unknown'),
            lambda d: d['skillUsage']['7']['top'][0].update(name='custom-skill'),
            lambda d: d['skillUsage']['7']['top'][0].update(calls=True),
        ):
            bad = copy.deepcopy(data)
            mutate(bad)
            self.assertFalse(snapshot.valid_snapshot(bad))

    def test_read_failure_does_not_fabricate_zero_usage(self):
        with patch.object(snapshot.extension_library, 'read', return_value=(200, LIBRARY)), \
             patch.object(snapshot, '_overview', side_effect=[OVERVIEW, None]) as read:
            data = snapshot.collect()
        self.assertEqual([call.args for call in read.call_args_list], [('7',), ('30',)])
        self.assertEqual(list(data['skillUsage']), ['7'])
        self.assertTrue(snapshot.valid_snapshot(data))
