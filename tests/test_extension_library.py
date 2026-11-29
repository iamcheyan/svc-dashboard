import json
import unittest
from unittest.mock import patch

from svcdash import extension_library, handler, magpie_native


class ExtensionLibraryTest(unittest.TestCase):
    def test_only_catalog_fields_leave_the_bridge(self):
        raw = {
            'servers': [{'name': 'tool', 'transport': 'stdio', 'agents': ['pi'],
                         'command': 'not-for-display', 'args': ['not-for-display'],
                         'env': {'PRIVATE': 'not-for-display'}, 'signIn': {'x': 'not-for-display'}}],
            'foundServers': [{'server': {'name': 'discovered', 'transport': 'http',
                                         'url': 'https://not-for-display/'}}],
            'skills': [{'name': 'search', 'description': 'Search notes', 'agents': ['pi'],
                        'source': '/private/not-for-display'}],
            'foundSkills': [{'name': 'lint', 'description': 'Check style', 'link': '/private/not-for-display'}],
            'instructions': 'not-for-display',
        }
        result = extension_library.project(raw)
        self.assertNotIn('not-for-display', json.dumps(result))
        self.assertEqual({r['name'] for r in result['mcp']}, {'tool', 'discovered'})
        self.assertEqual({r['name'] for r in result['skills']}, {'search', 'lint'})
        self.assertEqual(result['skills'][0]['description'], 'Search notes')

    def test_unavailable_source_does_not_look_like_an_empty_catalog(self):
        with patch.object(extension_library, '_fetch', return_value={'error': 'unavailable'}):
            self.assertEqual(extension_library.read(), (502, {'ok': False}))

    def test_library_is_viewable_without_a_session(self):
        self.assertNotIn('/api/extensions/library', handler._PROTECTED_GET)
        self.assertEqual(magpie_native.read('library')[0], 403)

    def test_public_catalog_publishes_names_only(self):
        raw = {'servers': [{'name': 'tool', 'transport': 'stdio', 'agents': ['pi'], 'command': 'private-command'}],
               'skills': [{'name': 'search', 'description': 'private description', 'agents': ['pi']}]}
        with patch.object(extension_library, '_fetch', return_value=raw):
            self.assertEqual(extension_library.public_catalog(),
                             {'ok': True, 'mcp': [{'name': 'tool'}],
                              'skills': [{'name': 'search', 'agents': ['pi']}],
                              'agents': [{'id': 'pi', 'name': 'pi'}]})
