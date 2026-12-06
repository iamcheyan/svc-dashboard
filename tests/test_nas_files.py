import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from svcdash import nas_files


class NasFilesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        (self.root / 'folder').mkdir()
        (self.root / 'a.txt').write_text('abc', encoding='utf-8')
        self.mount = patch.object(nas_files, 'ROOT', self.root)
        self.mount.start()
        self.ismount = patch.object(nas_files.os.path, 'ismount', return_value=True)
        self.ismount.start()

    def tearDown(self):
        self.ismount.stop()
        self.mount.stop()
        self.tmp.cleanup()

    def test_listing_reports_entries_and_disk(self):
        status, payload = nas_files.listing('')
        self.assertEqual(status, 200)
        self.assertEqual([row['name'] for row in payload['entries']], ['folder', 'a.txt'])
        self.assertGreater(payload['disk']['total'], 0)
        self.assertEqual(payload['path'], '')

    def test_path_escape_and_symlink_are_rejected(self):
        self.assertNotEqual(nas_files.listing('../')[0], 200)
        (self.root / 'link').symlink_to(self.root / 'a.txt')
        self.assertNotEqual(nas_files.download('link')[0], 200)

    def test_actions_and_upload_are_confined(self):
        self.assertEqual(nas_files.action({'action': 'mkdir', 'path': '', 'name': 'new'})[0], 200)
        self.assertEqual(nas_files.action({'action': 'rename', 'path': 'new', 'name': 'renamed'})[0], 200)
        self.assertEqual(nas_files.upload('', 'upload.txt', io.BytesIO(b'hello'), 5)[0], 200)
        self.assertEqual((self.root / 'upload.txt').read_bytes(), b'hello')
        self.assertEqual(nas_files.action({'action': 'trash', 'path': 'upload.txt'})[0], 400)
        self.assertEqual(nas_files.action({'action': 'trash', 'path': 'upload.txt', 'confirm': True})[0], 200)
        self.assertFalse((self.root / 'upload.txt').exists())
        self.assertTrue(any((self.root / nas_files.TRASH_NAME).iterdir()))

    def test_trash_listing_and_empty_require_confirmation(self):
        self.assertEqual(nas_files.action({'action': 'trash', 'path': 'a.txt', 'confirm': True})[0], 200)
        status, payload = nas_files.trash_listing('')
        self.assertEqual(status, 200)
        self.assertEqual(len(payload['entries']), 1)
        trash_name = payload['entries'][0]['name']
        self.assertEqual(nas_files.download(trash_name)[0], 404)
        self.assertEqual(nas_files.download(trash_name, trash=True)[0], 200)
        self.assertEqual(nas_files.action({'action': 'empty_trash'})[0], 400)
        status, payload = nas_files.action({'action': 'empty_trash', 'confirm': True})
        self.assertIn(status, (200, 202))
        if status == 202:
            self.assertEqual(payload['state'], 'running')
            for _ in range(50):
                cleanup = nas_files.cleanup_status()[1]['cleanup']
                if cleanup and cleanup['state'] != 'running':
                    break
                import time
                time.sleep(0.01)
            self.assertEqual(cleanup['state'], 'done')
            self.assertEqual(cleanup['removed'], 1)
        else:
            self.assertEqual(payload['removed'], 1)
        self.assertEqual(nas_files.trash_listing('')[1]['entries'], [])

    def test_trash_paths_cannot_be_used_as_normal_paths(self):
        self.assertNotEqual(nas_files.listing(nas_files.TRASH_NAME)[0], 200)
        self.assertNotEqual(nas_files.upload(nas_files.TRASH_NAME, 'x.txt', io.BytesIO(b'x'), 1)[0], 200)
        self.assertNotEqual(nas_files.action({'action': 'mkdir', 'path': nas_files.TRASH_NAME, 'name': 'x'})[0], 200)

    def test_incomplete_upload_is_removed(self):
        status, payload = nas_files.upload('', 'partial.txt', io.BytesIO(b'abc'), 5)
        self.assertEqual(status, 503)
        self.assertEqual(payload['code'], 'upload_failed')
        self.assertFalse((self.root / 'partial.txt').exists())

    def test_hidden_entries_are_not_returned(self):
        (self.root / '.secret').write_text('hidden', encoding='utf-8')
        (self.root / nas_files.TRASH_NAME).mkdir()
        _status, payload = nas_files.listing('')
        self.assertNotIn('.secret', {row['name'] for row in payload['entries']})
        self.assertNotIn(nas_files.TRASH_NAME, {row['name'] for row in payload['entries']})
