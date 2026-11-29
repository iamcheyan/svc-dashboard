import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / 'scripts/publish_static_snapshot.sh'


class PublisherTest(unittest.TestCase):
    def test_legacy_publisher_requires_explicit_local_diagnostic(self):
        result = subprocess.run(['bash', str(SCRIPT)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn('network publication disabled', result.stderr)

    def test_local_diagnostic_is_private_and_never_runs_git(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            python = root / 'python3'
            python.write_text("#!/bin/bash\nprintf '%s\\n' '{\"ok\":true}' > \"$4/machine.json\"\n")
            git = root / 'git'
            git.write_text('#!/bin/bash\ntouch "$GIT_MARKER"\nexit 99\n')
            for executable in (python, git):
                executable.chmod(0o700)
            dest = root / 'diagnostic'
            marker = root / 'git-ran'
            args = ['bash', str(SCRIPT), '--dry-run', str(dest)]
            env = dict(os.environ, PATH=f'{root}:{os.environ["PATH"]}', GIT_MARKER=str(marker))
            result = subprocess.run(args, env=env, capture_output=True, text=True, check=True)
            self.assertIn('local diagnostic only', result.stdout)
            self.assertTrue((dest / 'machine.json').is_file())
            self.assertEqual(dest.stat().st_mode & 0o777, 0o700)
            self.assertFalse(marker.exists())
            self.assertNotEqual(subprocess.run(args, env=env, capture_output=True).returncode, 0)
