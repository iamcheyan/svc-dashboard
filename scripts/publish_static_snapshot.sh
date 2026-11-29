#!/usr/bin/env bash
# Compatibility entry point for local, offline diagnostics only.
set -Eeuo pipefail
umask 077

if [[ $# != 2 || $1 != --dry-run || -z $2 ]]; then
  echo '[machine-publish] network publication disabled; use --dry-run NEW_OUTPUT_DIR for a private local diagnostic' >&2
  exit 2
fi

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${SVC_DASHBOARD_DIR:-$(dirname -- "$SCRIPT_DIR")}"
export SVC_DASHBOARD_STATIC_STATE="${SVC_DASHBOARD_STATIC_STATE:-${XDG_CACHE_HOME:-$HOME/.cache}/svc-dashboard-static}"
mkdir -m 700 -- "$2"
python3 -B - "$REPO_DIR" "$2" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from svcdash.export import export_machine_snapshot
export_machine_snapshot(sys.argv[2])
PY
printf '[machine-publish] local diagnostic only; do not publish these files\n'
