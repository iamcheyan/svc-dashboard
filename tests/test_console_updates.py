import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from svcdash import console_updates as updates


class ConsoleUpdateTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        self.enterContext(patch.object(updates, '_state_dir', return_value=self.directory))
        self.offer = updates.Offer('0.1.136', '0.1.148', ('approved.deb', 'a' * 64, 42))
        self.confirm = {'confirm': True, 'version': self.offer.available}

    def test_status_shows_installed_before_check_and_refreshes_offer(self):
        with patch.object(updates, '_installed', return_value=self.offer.installed), \
             patch.object(updates, '_probe', return_value=self.offer) as probe:
            http, payload = updates.status('cindy')
        self.assertEqual(http, 200)
        self.assertEqual(payload['installed'], self.offer.installed)
        self.assertEqual(payload['available'], self.offer.available)
        probe.assert_called_once_with('cindy')

    def test_confirmation_must_be_boolean_and_offer_must_be_checked(self):
        with patch.object(updates, '_probe') as probe:
            self.assertEqual(updates.start('cindy', {**self.confirm, 'confirm': 1})[0], 400)
            self.assertEqual(updates.start('cindy', self.confirm)[1]['code'], 'check_required')
        probe.assert_not_called()

    def test_checks_and_starts_compete_for_one_lock_across_components(self):
        with updates._lock(self.directory) as fd:
            self.assertIsNotNone(fd)
            self.assertEqual(updates.check('hermes')[1]['code'], 'busy')
            self.assertEqual(updates.start('cindy', self.confirm)[1]['code'], 'busy')

    def test_start_rejects_same_version_if_artifact_digest_changes(self):
        changed = updates.Offer(self.offer.installed, self.offer.available, ('approved.deb', 'b' * 64, 42))
        with patch.object(updates, '_probe', side_effect=[self.offer, changed]), patch.object(updates.subprocess, 'Popen') as spawn:
            self.assertTrue(updates.check('cindy')[1]['canUpdate'])
            self.assertEqual(updates.start('cindy', self.confirm)[1]['code'], 'offer_changed')
        spawn.assert_not_called()

    def test_start_rejects_client_supplied_different_version(self):
        with patch.object(updates, '_probe', return_value=self.offer) as probe:
            updates.check('cindy')
            self.assertEqual(updates.start('cindy', {**self.confirm, 'version': '0.1.149'})[1]['code'], 'check_required')
        probe.assert_called_once()

    def test_abandoned_worker_is_persisted_as_interrupted(self):
        updates._save(self.directory, 'cindy', {'job': updates._job('running', started='abc')})
        with patch.object(updates, '_installed', return_value='0.1.136'):
            self.assertEqual(updates.status('cindy')[1]['job']['state'], 'failed')
        persisted = updates._load(self.directory, 'cindy')['job']
        self.assertEqual((persisted['code'], persisted['startedAt']), ('interrupted', 'abc'))
        self.assertIsNotNone(persisted['finishedAt'])


class UpdateGuardTest(unittest.TestCase):
    def test_only_exact_cindy_upgrade_allowed(self):
        valid = 'Inst cindy [0.1.136] (0.1.148 local-deb [amd64])\nConf cindy (0.1.148 local-deb [amd64])\n'
        self.assertTrue(updates._safe_apt_plan(valid, '0.1.136', '0.1.148'))
        for extra in ('Remv unrelated [1.0]', 'Purg unrelated [1.0]', 'Conf unrelated (2.0 local-deb [amd64])'):
            self.assertFalse(updates._safe_apt_plan(valid + extra, '0.1.136', '0.1.148'))
        self.assertFalse(updates._safe_apt_plan(valid, '0.1.136', '0.1.149'))

    def test_cindy_manifest_rejects_an_alternate_download_path(self):
        app = {'version': '0.1.148', 'installer': {'file': 'app/linux-x64/../cindy-0.1.148-amd64.deb', 'sha256': 'a' * 64, 'size': 42}}
        with patch.object(updates, '_document', return_value={'app': app}), self.assertRaises(updates.Blocked) as raised:
            updates._cindy_offer(updates.Offer(installed='0.1.136'))
        self.assertEqual(raised.exception.code, 'invalid_release')

    def test_mismatched_cindy_artifact_never_reaches_package_commands(self):
        with tempfile.TemporaryDirectory() as directory:
            offer = updates.Offer('0.1.136', '0.1.148', ('approved.deb', hashlib.sha256(b'yes').hexdigest(), 3))
            def download(url, limit, *, output, timeout):
                output.write_bytes(b'bad')
            with (patch.object(updates, '_STATE_DIR', Path(directory)), patch.object(updates.os, 'geteuid', return_value=0),
                  patch.object(updates, '_curl', side_effect=download), patch.object(updates, '_run') as command,
                  self.assertRaises(updates.Blocked) as raised):
                updates._apply_cindy(offer)
            self.assertEqual(raised.exception.code, 'invalid_artifact')
            command.assert_not_called()

    def test_dirty_hermes_still_reports_available_tag_without_fetch_or_update(self):
        oid = 'a' * 40
        with (patch.object(updates, '_trusted_tree'), patch.object(updates, '_hermes_head', return_value='b' * 40),
              patch.object(updates, '_document', return_value={'tag_name': 'v0.23.5', 'draft': False, 'prerelease': False}),
              patch.object(updates, '_run', return_value=(0, f'{oid}\trefs/tags/v0.23.5\n')) as network,
              patch.object(updates, '_git', return_value=(0, '?? .web_dist-build/\n')) as git):
            offer = updates._hermes_offer(updates.Offer(installed='v0.23.4'))
        self.assertEqual((offer.available, offer.reasonCode), ('v0.23.5', 'dirty_tree'))
        self.assertIn('ls-remote', network.call_args.args[0])
        self.assertIn('status', git.call_args.args)
