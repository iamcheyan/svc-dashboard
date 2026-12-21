import json
import os
from pathlib import Path
import re
import tempfile
import unittest

from scripts.build_public_shell import build
from unittest.mock import patch


class PublicShellTest(unittest.TestCase):
    def test_public_shell_marks_readonly_before_language_redirect_script(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
                'GITHUB_REPOSITORY': 'example-owner/svc-dashboard',
                'SVC_PUBLIC_DOMAIN': 'svc.example.invalid'}):
            build(tmp)
            for html in Path(tmp).glob('index*.html'):
                text = html.read_text(encoding='utf-8')
                marker = text.index('<html lang=')
                redirect = text.index('document.documentElement.classList.contains("is-readonly")')
                self.assertIn('class="is-readonly"', text[marker:text.index('>', marker)])
                self.assertLess(marker, redirect)

    def test_shell_boot_has_only_static_template_and_snapshot_locations(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
                'GITHUB_REPOSITORY': 'example-owner/svc-dashboard',
                'SVC_PUBLIC_DOMAIN': 'svc.example.invalid'}):
            build(tmp)
            allowed = {'static', 'readonly', 'publicOnly', 'auto', 'lang', 't', 'icons', 'iconFiles', 'redactRe',
                       'githubSnapshotUrl', 'machineSnapshotUrl', 'magpieSnapshotUrl', 'remotePreviewUrl'}
            forbidden = {'apiData', 'sysData', 'pullrequests', 'githubContributions', 'runtimesData', 'magpieUsage'}
            for html in Path(tmp).glob('index*.html'):
                text = html.read_text(encoding='utf-8')
                match = re.search(r'window\.__BOOT__=(.*?);</script>', text)
                self.assertIsNotNone(match)
                self.assertRegex(text, r'<html lang="(?:zh|en|ja)" class="is-readonly">')
                boot = json.loads(match.group(1))
                self.assertEqual(set(boot), allowed)
                self.assertTrue(boot['static'] and boot['readonly'] and not boot['publicOnly'] and boot['auto'] == 0)
                self.assertTrue(boot['machineSnapshotUrl'].endswith('/machine.json'))
                self.assertTrue(boot['magpieSnapshotUrl'].endswith('/magpie.json'))
                self.assertTrue(boot['remotePreviewUrl'].endswith('/tailremote-preview.jpg'))
                self.assertNotIn('id="hp-remote-open"', text)
                self.assertFalse(set(boot) & forbidden)
                self.assertEqual(boot['lang'], 'zh' if html.name == 'index.html' else html.stem[-2:])
                self.assertNotIn('Mikata', text)
                self.assertIn(boot['t']['brand_name'], text)
                self.assertNotIn('magpie-chip', text)
                self.assertIn('<code id="magpie-codex-url"><span class="magpie-connection-prefix">https://</span><span class="magpie-connection-host">••••••</span><span class="magpie-connection-suffix">:8443/v1</span></code>', text)
                self.assertIn('<code id="magpie-claude-url"><span class="magpie-connection-prefix">https://</span><span class="magpie-connection-host">••••••</span><span class="magpie-connection-suffix">:8443</span></code>', text)
                self.assertIn('id="magpie-codex-copy" type="button" data-copy=""', text)
                self.assertIn('id="magpie-claude-copy" type="button" data-copy=""', text)
                self.assertIn(f'aria-label="{boot["t"]["mp_connection_copy_codex"]}"', text)
                self.assertIn(f'aria-label="{boot["t"]["mp_connection_copy_claude"]}"', text)
                self.assertRegex(text, r'id="magpie-codex-copy"[^>]* hidden')
                self.assertRegex(text, r'id="magpie-claude-copy"[^>]* hidden')
            app = (Path(tmp) / 'static/app.js').read_text()
            self.assertNotIn('debian.tailb4776a.ts.net', app)
            self.assertIn('private-host.invalid', app)
            app = (Path(tmp) / 'static/app.js').read_text()
            self.assertNotRegex(app, r'\b(?:[a-z0-9-]+\.){2,}ts\.net\b')
            snapshot = (Path(tmp) / 'static/magpie-native/snapshot.js').read_text()
            self.assertEqual(snapshot.strip(), 'window.SVC_MAGPIE_SNAPSHOT = null;')
            self.assertTrue((Path(tmp) / '.nojekyll').is_file())
            self.assertEqual((Path(tmp) / 'CNAME').read_text(), 'svc.example.invalid\n')
