import os
import re
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SERVICE_HOME = Path(os.environ.get("SVC_HOME") or Path(__file__).resolve().parents[3])
DEVELOPMENT_DIR = Path(os.environ.get("SVC_DEVELOPMENT_DIR") or SERVICE_HOME / "development")


def github_repository():
    """Resolve owner/repository from Actions or this checkout's remote."""
    value = os.environ.get("GITHUB_REPOSITORY") or os.environ.get("SVC_GITHUB_REPOSITORY") or ""
    if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", value):
        result = subprocess.run(["git", "-c", f"safe.directory={REPO_ROOT}", "-C", str(REPO_ROOT), "remote", "get-url", "origin"],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        remote = result.stdout.strip() if result.returncode == 0 else ""
        match = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?$", remote, re.I)
        value = match.group(1) if match else "example-owner/svc-dashboard"
    owner, repository = value.removesuffix(".git").split("/", 1)
    return owner, repository


DEFAULT_PORT = 80
AUTO_REFRESH_SEC = 10
LISTEN_HOST = "0.0.0.0"
SERVER_VER = "1.0"
DEFAULT_LANG = "zh"
STATIC_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "static")
