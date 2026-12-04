import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/publish_static_snapshot.sh'


class PublisherTest(unittest.TestCase):
    def test_only_owned_files_are_staged_and_rebased_without_force(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            python = root / 'python3'
            python.write_text('''#!/bin/bash
if [[ "$1" == -B ]]; then
  printf '%s\\n' '{"ok":true}' > "$4/machine.json"
  if [[ "$INCLUDE_MAGPIE" == 1 ]]; then cp "$4/machine.json" "$4/magpie.json"; fi
fi
''')
            git = root / 'git'
            git.write_text('''#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
[[ $1 != -C ]] || shift 2
case "$1" in
  remote) echo remote ;;
  clone) mkdir "${@: -1}"; echo untouched > "${@: -1}/github-snapshots.json" ;;
  diff) if [[ $2 == --cached ]]; then exit 1; else echo machine.json; fi ;;
  show) printf '%s\\n' '{"ok":true}' ;;
  push) [[ $(grep -c ' push ' "$CALLS") -gt 1 ]] ;;
  rev-parse) printf '%s\\n' "$2" ;;
esac
''')
            for file in (git, python):
                file.chmod(0o700)
            calls = root / 'calls'
            env = dict(os.environ, PATH=f'{root}:{os.environ["PATH"]}', XDG_RUNTIME_DIR=tmp,
                       SVC_DASHBOARD_STATIC_STATE=str(root / 'state'), CALLS=str(calls))
            for include in ('0', '1'):
                calls.write_text('')
                result = subprocess.run(['bash', str(SCRIPT)], capture_output=True, text=True,
                                        env=dict(env, INCLUDE_MAGPIE=include))
                self.assertEqual(result.returncode, 0, result.stderr)
                lines = calls.read_text().splitlines()
                stages = [line.split(' add -- ')[1] for line in lines if ' add -- ' in line]
                self.assertEqual(stages, ['machine.json' + (' magpie.json' if include == '1' else '')])
                pushes = [line.split(' push ')[1] for line in lines if ' push ' in line]
                self.assertEqual(pushes, ['-q origin HEAD:refs/heads/github-data'] * 2)
                self.assertTrue(any(line.endswith('pull -q --rebase origin github-data') for line in lines))
                self.assertNotIn('gh-pages', calls.read_text())

    def test_delayed_github_activity_dispatch_is_bounded_and_fail_open(self):
        """The existing publisher may request a hosted recollection, never write GitHub events locally."""
        text = SCRIPT.read_text()
        self.assertIn('github-snapshots.json', text)
        helper = (ROOT / 'scripts/request_stale_github_activity.py').read_text()
        self.assertIn('workflow run', helper.replace("', '", ' '))
        self.assertIn('github-snapshots.yml', helper)
        self.assertIn('request_stale_github_activity.py', text)
        self.assertIn('timeout 24', text)
        self.assertIn('||', text[text.index('request_stale_github_activity.py'):])

    def test_units(self):
        service = (ROOT / 'systemd/svc-dashboard-static-publish.service').read_text().splitlines()
        timer = (ROOT / 'systemd/svc-dashboard-static-publish.timer').read_text().splitlines()
        for setting in ('MemoryMax=512M', 'CPUQuota=25%', 'TimeoutStartSec=300'):
            self.assertIn(setting, service)
        for setting in ('OnCalendar=*-*-* *:00,30:00', 'RandomizedDelaySec=2min', 'Persistent=false'):
            self.assertIn(setting, timer)
