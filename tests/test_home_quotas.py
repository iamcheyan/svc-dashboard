import json
import unittest
from unittest.mock import patch

from svcdash import home_quotas


def quota(**kw):
    return {'provider': 'codex', 'name': 'ChatGPT', 'user': 'someone@example.com',
            'plan': 'Plus', 'windows': [{'name': '5 hours', 'used': 1, 'resetsAt': '2026-11-29T10:00:00Z'}], **kw}


class HomeQuotaTest(unittest.TestCase):
    def setUp(self):
        patcher = patch.object(home_quotas.antigravity_quota, 'read', return_value={'ok': False})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_keeps_only_requested_providers_and_numeric_allowance(self):
        rows = home_quotas.project([quota(), quota(provider='unrelated', name='Other'),
                                    quota(provider='deepseek', name='DeepSeek', balance='$38.26',
                                          balanceTrend=[{'value': 40}])])
        self.assertEqual([row['provider'] for row in rows], ['codex', 'deepseek'])
        self.assertEqual(rows[0]['plan'], 'Plus')
        self.assertEqual(rows[0]['windows'][0]['name'], '5 hours')
        self.assertEqual(rows[1]['balance'], '$38.26')

    def test_never_leaks_account_or_vendor_configuration(self):
        rows = home_quotas.project([quota(user='private@example.com', key='secret', headers={'x': 'secret'},
                                          windows=[{'name': '5 hours', 'used': 80, 'text': 'private account'}]),
                                    quota(provider='coding-tu-zi', name='coding-tu-zi', balance='117.74')])
        text = json.dumps(rows)
        for private in ('private@example.com', 'private account', 'secret'):
            self.assertNotIn(private, text)
        self.assertEqual(rows[1]['name'], 'ChatGPT')

    def test_antigravity_reading_is_merged_without_magpie(self):
        with patch.object(home_quotas.antigravity_quota, 'read', return_value={'ok': True, 'readAt': '2026-11-29T05:00:00+00:00', 'windows': [
            {'name': 'Gemini Weekly', 'remaining': 65, 'resetsAt': '2026-12-03T07:26:41+00:00'},
            {'name': 'Gemini 5h', 'remaining': 100},
        ]}):
            rows = home_quotas.merge_antigravity(home_quotas.project([quota()]), home_quotas.antigravity_quota.read())
        self.assertEqual([row['provider'] for row in rows], ['codex', 'antigravity'])
        self.assertEqual(rows[1]['windows'][1], {'name': 'Gemini Weekly', 'remaining': 65.0, 'resetsAt': '2026-12-03T07:26:41+00:00'})
        self.assertEqual(rows[1]['icon'], 'antigravity-color')

    def test_read_uses_local_source_without_marking_failures_as_empty(self):
        with patch.object(home_quotas, '_source', return_value={'error': 'unavailable'}):
            code, body = home_quotas.read()
        self.assertEqual(code, 502)
        self.assertFalse(body['ok'])
        with patch.object(home_quotas, '_source', return_value=[quota()]):
            code, body = home_quotas.read()
        self.assertEqual((code, len(body['accounts'])), (200, 1))
