#!/usr/bin/env python3
"""Build the public GitHub-only snapshot used by svc-dashboard."""
import json
import os
import pathlib
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from scripts.collect_public_activity import collect as collect_activity
from svcdash.config import github_repository


def main():
    if os.environ.get('GITHUB_ACTIONS') != 'true' or os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted':
        raise SystemExit('GitHub snapshots must be built by GitHub-hosted Actions.')

    owner, _ = github_repository()
    activity = collect_activity(os.environ.get('SVC_GITHUB_LOGIN', owner))
    from svcdash.githubheatmap import collect as collect_heatmap, _read_local_snapshot as read_heatmap
    from svcdash.pullrequests import collect as collect_prs, _read_local_snapshot as read_prs

    collect_heatmap()
    collect_prs()

    payload = {
        "ok": True,
        "updated_at": time.time(),
        "activity": activity,
        "githubContributions": read_heatmap(),
        "pullrequests": read_prs(public=True),
        "chezmoiIssues": {"ok": False, "repo": f"{owner}/chezmoi",
                           "updated_at": time.time(), "items": [],
                           "error": "private_repository_unavailable"},
    }
    output = pathlib.Path(os.environ.get("SVC_GITHUB_SNAPSHOT_OUTPUT", "github-snapshots.json"))
    output.parent.mkdir(parents=True, exist_ok=True)
    temporary = output.with_suffix(output.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    temporary.replace(output)
    print(f"snapshot={output} pushes={len(activity['events'])} prs={len(payload['pullrequests'].get('items', []))}")


if __name__ == "__main__":
    main()
