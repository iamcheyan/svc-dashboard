import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from tests.test_masking_snapshot import MaskingSnapshotTest
from svcdash import masking_snapshot

GATE = r'''
import json, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from svcdash.masking_snapshot import valid_snapshot
doc = json.loads(Path(sys.argv[2]).read_text())
if not valid_snapshot((doc.get('snapshot') or {}).get('masking')):
    raise SystemExit('masking snapshot failed the closed-schema gate')
'''


def test_publisher_gate_accepts_aggregate_and_rejects_leak(tmp_path):
    source = MaskingSnapshotTest().source()
    snapshot = {'sampledAt': 1796033821, 'periods': {'7': masking_snapshot.project_summary(source, 7)}}
    assert masking_snapshot.valid_snapshot(snapshot)

    accepted = tmp_path / 'accepted.json'
    accepted.write_text(json.dumps({'ok': True, 'snapshot': {'masking': snapshot}}))
    assert run_gate(accepted) == 0

    leaked = json.loads(json.dumps(snapshot))
    leaked['periods']['7']['values'] = [{'head': 'original-prefix'}]
    rejected = tmp_path / 'rejected.json'
    rejected.write_text(json.dumps({'ok': True, 'snapshot': {'masking': leaked}}))
    result = run_gate(rejected)
    assert result != 0


def run_gate(path):
    return subprocess.run([sys.executable, '-c', GATE, str(ROOT), str(path)], capture_output=True).returncode
