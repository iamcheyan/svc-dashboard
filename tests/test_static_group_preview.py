import json
import unittest
from unittest.mock import patch

from svcdash import magpie_native as native


class StaticGroupPreviewTest(unittest.TestCase):
    def test_projects_only_preview_fields(self):
        result = native.project_group_preview({'groups': [
            {'name': 'Production', 'members': ['vendor/model', 'vendor/backup'],
             'off': ['vendor/backup'], 'weights': {'vendor/model': 3}, 'routing': 'weight',
             'ready': True, 'note': 'private settings', 'keys': ['private settings'],
             'rules': [{'use': 'vendor/model', 'tokens': 1500, 'images': True,
                        'intent': 'private settings', 'folders': ['/private/settings']}]},
            {'name': 'private settings', 'hidden': True},
        ]})
        self.assertNotIn('private settings', json.dumps(result))
        row, = result
        self.assertEqual(row['routing'], 'weight')
        self.assertEqual(row['members'], [{'name': 'vendor/model', 'weight': 3, 'off': False},
                                          {'name': 'vendor/backup', 'off': True}])
        self.assertEqual(row['rules'], [{'targets': ['vendor/model'], 'tokens': 1500,
                                        'images': True, 'privateConditions': True}])

    def test_groups_can_be_previewed_when_traces_are_unavailable(self):
        with patch.object(native, '_json', side_effect=lambda path: {'groups': [{'name': 'Fallback'}]} if path == 'groups' else None), \
             patch.object(native.magpie, 'read_public_cache', return_value=None):
            self.assertEqual(native.public_group_preview({})[0]['name'], 'Fallback')

    def test_successful_empty_catalog_does_not_restore_old_groups(self):
        with patch.object(native, '_json', return_value={'groups': []}), \
             patch.object(native.magpie, 'read_public_cache', return_value={'groups': {'groups': [{'name': 'Old'}]}}):
            self.assertEqual(native.public_group_preview({}), [])
