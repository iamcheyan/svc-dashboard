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

export TMPDIR="${TMPDIR:-$STATE_DIR}"
# Reuse only a cache younger than 20 minutes; each publication otherwise
# samples Magpie again (about 40 s, 145 MB) in parallel with system scans.
export SVC_MACHINE_REUSE_MAGPIE=1
WORK_DIR=$(mktemp -d "$TMPDIR/svc-machine-publish.XXXXXX")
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
[[ ! -f "$OUT/tailremote-preview.jpg" ]] || files+=(tailremote-preview.jpg)
[[ ! -f "$OUT/magpie.json" ]] || files+=(magpie.json)
python3 - "$REPO_DIR" "$OUT" "${files[@]}" <<'PY'
import json, os, re, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from svcdash.privacy import EMAIL_RE, scan_for_secrets
root = Path(sys.argv[2])
user = os.environ.get('USER')
identity = re.compile(r'\b' + re.escape(user) + r'\b', re.I) if user else None
nas_path = re.compile(r'''(?i)/(?:data/)?NAS(?:/[^\s<>"']*)?''')
private_host = re.compile(r'(?i)\b(?:[a-z0-9-]+\.){2,}ts\.net\b')
private_ip = re.compile(r'(?<![\d.])(?:10\.(?:\d{1,3}\.){2}\d{1,3}|192\.168\.(?:\d{1,3}\.)\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3})(?![\d.])')

private_fields = {'hostname', 'path', 'cwd', 'workdir', 'url', 'baseurl', 'endpoint', 'endpointhint', 'proxy'}

def redact(value):
    if isinstance(value, dict):
        return {redact(key): ('[内容已脱敏]' if key.lower() in private_fields and isinstance(item, str)
                             and item and not item.startswith('[') else redact(item))
                for key, item in value.items()}
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, str):
        value = EMAIL_RE.sub('[email hidden]', value)
        value = nas_path.sub('[NAS path hidden]', value)
        value = private_ip.sub('[IP hidden]', value)
        value = private_host.sub('[host hidden]', value)
        return identity.sub('[user hidden]', value) if identity else value
    return value

for name in sys.argv[3:]:
    path = root / name
    if name == 'tailremote-preview.jpg':
        image = path.read_bytes()
        if len(image) > 512000 or not image.startswith(b'\xff\xd8') or not image.endswith(b'\xff\xd9'):
            raise SystemExit('[machine-publish] invalid TailRemote preview; refusing publication')
        continue
    with path.open(encoding='utf-8') as source:
        text = json.dumps(redact(json.load(source)), ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    if scan_for_secrets(text):
        raise SystemExit(f'[machine-publish] secret scan blocked {name}')
    if name == 'machine.json':
        # The public MCP/Skill catalog is closed-schema too: display names,
        # short descriptions and counts only.
        from svcdash.extension_snapshot import valid_snapshot as valid_extensions
        catalog = json.loads(text).get('extensionCatalog')
        if catalog is not None and not valid_extensions(catalog):
            raise SystemExit('[machine-publish] extension catalog failed the closed-schema gate')
    if name == 'magpie.json':
        # Masking publishes aggregates only. Refuse the whole file unless every
        # masking key, identifier and value passes the closed-schema gate.
        from svcdash.masking_snapshot import valid_snapshot
        document = json.loads(text)
        published = (document.get('snapshot') or {}).get('masking')
        if published is not None and not valid_snapshot(published):
            raise SystemExit('[machine-publish] masking snapshot failed the closed-schema gate')
    path.write_text(text, encoding='utf-8')
PY
# Hash the exact files staged below (no temporary paths in the digest).
HASH=$(cd "$OUT" && sha256sum "${files[@]}" | sha256sum | awk '{print $1}')
if [[ -n "$preview" ]]; then
  mkdir -- "$preview"
  for file in "${files[@]}"; do cp -- "$OUT/$file" "$preview/$file"; done
  printf '[machine-publish] dry run; no Git push: %s\n' "${files[*]}"
  exit 0
fi
request_github_activity() {
  # A successful machine export can be unchanged while hosted GitHub activity
  # is delayed. Check the public clock independently in either case.
  (timeout 24 python3 -B "$REPO_DIR/scripts/request_stale_github_activity.py" "$STATE_DIR" \
    || echo '[machine-publish] GitHub activity request unavailable')
}
LAST_HASH_FILE="$STATE_DIR/last-machine.sha256"
if [[ -s "$LAST_HASH_FILE" && $(<"$LAST_HASH_FILE") == "$HASH" ]]; then
  echo '[machine-publish] snapshot unchanged; no push'
  request_github_activity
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
      machine.json|magpie.json|tailremote-preview.jpg) ;;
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
request_github_activity
