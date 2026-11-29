#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${SVC_DASHBOARD_DIR:-$(dirname -- "$SCRIPT_DIR")}"
STATE_DIR="${SVC_DASHBOARD_STATIC_STATE:-${XDG_CACHE_HOME:-$HOME/.cache}/svc-dashboard-static}"
LOCK_FILE="${XDG_RUNTIME_DIR:-/tmp}/svc-dashboard-static-publish.lock"
export SVC_DASHBOARD_STATIC_STATE="$STATE_DIR"

preview=
if [[ $# == 2 && $1 == --dry-run && -n $2 ]]; then
  preview=$2
elif (( $# != 0 )); then
  echo "Usage: $0 [--dry-run NEW_OUTPUT_DIR]" >&2
  exit 2
fi

mkdir -p "$STATE_DIR"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo '[machine-publish] another run is already active; skip'
  exit 0
fi

WORK_DIR=$(mktemp -d "${TMPDIR:-/tmp}/svc-machine-publish.XXXXXX")
trap 'rm -rf -- "$WORK_DIR"' EXIT
OUT="$WORK_DIR/output"
mkdir -- "$OUT"
echo '[machine-publish] collecting and sanitizing snapshot'
python3 -B - "$REPO_DIR" "$OUT" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from svcdash.export import export_machine_snapshot
export_machine_snapshot(sys.argv[2])
PY

files=(machine.json)
[[ ! -f "$OUT/magpie.json" ]] || files+=(magpie.json)
python3 - "$REPO_DIR" "$OUT" "${files[@]}" <<'PY'
import json, re, sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from svcdash.privacy import scan_for_secrets
root = Path(sys.argv[2])
paths = []
for name in sys.argv[3:]:
    path = root / name
    text = path.read_text(encoding='utf-8')
    text = re.sub(r'(?i)/(?:data/)?NAS(?:/[^\s<>"\']*)?', '[NAS path hidden]', text)
    text = re.sub(r'[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}', '[email hidden]', text, flags=re.I)
    text = re.sub(r'(?<![\d.])(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.(?:\d{1,3}\.)\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3})(?![\d.])', '127.0.0.1', text)
    try:
        json.loads(text)
    except (ValueError, TypeError):
        raise SystemExit('[machine-publish] privacy replacement invalidated JSON')
    path.write_text(text, encoding='utf-8')
    paths.append(path)
def scan(path):
    return bool(scan_for_secrets(Path(path).read_text(encoding='utf-8')))
with ProcessPoolExecutor(max_workers=min(2, len(paths))) as pool:
    if any(pool.map(scan, paths)):
        raise SystemExit('[machine-publish] secret scan blocked publication')
PY
# Hash the exact files staged below (no temporary paths in the digest).
HASH=$(cd "$OUT" && sha256sum "${files[@]}" | sha256sum | awk '{print $1}')
if [[ -n "$preview" ]]; then
  mkdir -- "$preview"
  for file in "${files[@]}"; do cp -- "$OUT/$file" "$preview/$file"; done
  printf '[machine-publish] dry run; no Git push: %s\n' "${files[*]}"
  exit 0
fi
LAST_HASH_FILE="$STATE_DIR/last-machine.sha256"
if [[ -s "$LAST_HASH_FILE" && $(<"$LAST_HASH_FILE") == "$HASH" ]]; then
  echo '[machine-publish] snapshot unchanged; no push'
  exit 0
fi

REMOTE_URL=$(git -C "$REPO_DIR" remote get-url origin)
BRANCH="$WORK_DIR/data"
git clone -q --depth 1 --single-branch --branch github-data -- "$REMOTE_URL" "$BRANCH"
git -C "$BRANCH" config user.name 'svc-dashboard static publisher'
git -C "$BRANCH" config user.email 'svc-dashboard@example.com'
for file in "${files[@]}"; do
  # Do not follow symlinks from the checked out data branch.
  [[ ! -L "$BRANCH/$file" && ! -d "$BRANCH/$file" ]] || exit 1
  cp -- "$OUT/$file" "$BRANCH/$file"
done

git -C "$BRANCH" add -- "${files[@]}"
verify_commit() {
  local name file
  for name in $(git -C "$BRANCH" diff --name-only HEAD^ HEAD); do
    case "$name" in
      machine.json|magpie.json) ;;
      *) return 1 ;;
    esac
  done
  for file in "${files[@]}"; do
    git -C "$BRANCH" show "HEAD:$file" | cmp -s -- "$OUT/$file" - || return 1
  done
}
if ! git -C "$BRANCH" diff --cached --quiet; then
  git -C "$BRANCH" commit -q -m 'Update machine snapshot'
  verify_commit
  for attempt in 1 2 3; do
    if GIT_PRIVACY_PUBLIC_IDENTIFIER_FILES=github-snapshots.json \
      git -C "$BRANCH" push -q origin HEAD:refs/heads/github-data; then break; fi
    if (( attempt == 3 )); then exit 1; fi
    git -C "$BRANCH" pull -q --rebase origin github-data
    if [[ $(git -C "$BRANCH" rev-parse HEAD) == $(git -C "$BRANCH" rev-parse origin/github-data) ]]; then
      # The rebase dropped our commit only if the remote already has our bytes.
      for file in "${files[@]}"; do cmp -s -- "$OUT/$file" "$BRANCH/$file" || exit 1; done
      break
    fi
    verify_commit
  done
fi
printf '%s\n' "$HASH" > "$LAST_HASH_FILE.tmp"
mv -- "$LAST_HASH_FILE.tmp" "$LAST_HASH_FILE"
echo '[machine-publish] github-data up to date'
