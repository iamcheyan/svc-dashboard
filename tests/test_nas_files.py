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
