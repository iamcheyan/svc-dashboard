import unittest

from svcdash.privacy import sanitize_text, scan_for_secrets


class PublicPrivacyTest(unittest.TestCase):
    def test_project_scoped_key_is_detected_and_removed(self):
        # Synthetic representative format; never use a real credential in the test.
        key = '-'.join(('sk', 'proj', 'Ab9_' * 6))
        self.assertTrue(scan_for_secrets(key))
        self.assertNotIn(key, sanitize_text(key))

    def test_legacy_key_is_detected_and_removed(self):
        key = 'sk' + '-' + 'XYz12345' * 5
        self.assertTrue(scan_for_secrets(key))
        self.assertNotIn(key, sanitize_text(key))
