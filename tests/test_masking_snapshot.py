import json
import unittest
from unittest.mock import patch

from svcdash import masking_snapshot as masking


class MaskingSnapshotTest(unittest.TestCase):
    def source(self):
        return {
            'n': 18, 'distinct': 4, 'requests': 5,
            'days': [{'day': '2026-11-30', 'n': 18, 'requests': 5, 'distinct': 4}],
            'agents': [{'name': 'pi', 'n': 9}, {'name': 'private-agent@example.org', 'n': 9}],
            'providers': [{'name': 'codex', 'n': 15}, {'name': 'private proxy', 'n': 3}],
            'kinds': [{'name': 'PASSWORD', 'n': 12}, {'name': 'EMAIL', 'n': 2}, {'name': 'custom private rule', 'n': 4}],
            'by': {'known': 2, 'model': 1, 'rule': 1},
            'checked': [{'name': 'pi', 'looked': 6, 'masked': 5}],
            'values': [{'head': 'original-prefix', 'p': 'private-placeholder', 'len': 37}],
            'records': [{'request': 'secret narrative', 'id': 'private-request-id'}],
        }

    def test_projection_publishes_only_closed_schema_with_real_counts(self):
        result = masking.project_summary(self.source(), 7)
        self.assertEqual(result, {
            'masked': 18, 'distinct': 4, 'requests': 5,
            'days': [{'day': '2026-11-30', 'count': 18, 'requests': 5}],
            'agents': [{'id': 'other', 'count': 9}, {'id': 'pi', 'count': 9}],
            'providers': [{'id': 'codex', 'count': 15}, {'id': 'other', 'count': 3}],
            'categories': [{'id': 'secret', 'count': 12}, {'id': 'personal', 'count': 2}, {'id': 'other', 'count': 4}],
            'methods': [{'id': 'rule', 'count': 1}, {'id': 'model', 'count': 1}],
            'checked': [{'id': 'pi', 'looked': 6, 'masked': 5}],
        })
        self.assertNotIn('private', json.dumps(result))
        self.assertTrue(masking.valid_snapshot({'sampledAt': 1796033821, 'periods': {'7': result}}))

    def test_gate_rejects_added_fields_unknown_names_invalid_numbers_and_dates(self):
        for mutate in (
            lambda s: s.update(values=['original-prefix']),
            lambda s: s['agents'][0].update(id='unknown agent'),
            lambda s: s['days'][0].update(day='2026-11-31'),
            lambda s: s['providers'][0].update(count=True),
            lambda s: s['days'][0].update(requestId='sensitive-id'),
        ):
            summary = masking.project_summary(self.source(), 7)
            mutate(summary)
            self.assertFalse(masking.valid_snapshot({'sampledAt': 1796033821, 'periods': {'7': summary}}))

    def test_collector_uses_summary_only_and_omits_unavailable_period(self):
        with patch.object(masking, '_read_summary', side_effect=[self.source(), None]) as read:
            snapshot = masking.collect()
        self.assertEqual([call.args for call in read.call_args_list], [(7,), (30,)])
        self.assertEqual(list(snapshot['periods']), ['7'])
        self.assertTrue(masking.valid_snapshot(snapshot))

    def test_recent_uses_only_completed_masked_trace_metadata(self):
        source = {'time': '2026-11-30T23:38:42+09:00', 'done': True,
                  'agent': 'pi', 'provider': 'opencode-go', 'model': 'private model alias',
                  'id': 'private-request-id', 'body': 'private narrative',
                  'masked': {'n': 4, 'distinct': 2, 'key': 'private-lookup-key',
                             'kinds': {'API_KEY': 1, 'EMAIL': 1}}}
        rows = masking.project_recent([source, dict(source, done=False),
                                      dict(source, time='broken'),
                                      dict(source, masked={'n': 0, 'warned': 4}),
                                      dict(source, agent='private account', provider='private relay',
                                           time='2026-11-30T23:39:12+09:00',
                                           masked={'n': 3, 'kinds': {'private rule name': 1}})])
        self.assertEqual(rows, [
            {'minute': 1796049540, 'agent': 'other', 'provider': 'other', 'count': 3, 'kinds': ['other']},
            {'minute': 1796049480, 'agent': 'pi', 'provider': 'opencode-go', 'count': 4, 'kinds': ['api_key', 'email']},
        ])
        aggregate = {'sampledAt': 1796050000, 'periods': {}, 'recent': rows}
        self.assertTrue(masking.valid_snapshot(aggregate))
        for field, value in [('snips', 'private text'), ('minute', 1796049541), ('count', True),
                             ('kinds', ['custom private rule']), ('provider', 'private relay')]:
            with self.subTest(field=field):
                leaked = dict(aggregate, recent=[dict(rows[0], **{field: value})])
                self.assertFalse(masking.valid_snapshot(leaked))
        self.assertFalse(masking.valid_snapshot(dict(aggregate, recent=list(reversed(rows)))))
        self.assertEqual(len(masking.project_recent([source] * 100)), masking.MAX_RECENT)

    def test_missing_counts_are_not_reported_as_zero(self):
        self.assertIsNone(masking.project_summary({'n': 0, 'days': []}, 7))
        self.assertIsNone(masking.project_summary(dict(self.source(), days=[{'day': 'odd', 'n': 0}]), 7))
        self.assertIsNotNone(masking.project_summary({'n': 0, 'requests': 0, 'distinct': 0}, 7))
