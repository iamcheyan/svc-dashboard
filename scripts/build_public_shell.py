#!/usr/bin/env python3
"""Build the data-free GitHub Pages shell into an output directory."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from svcdash.config import DEFAULT_LANG, STATIC_DIR, github_repository
from svcdash.privacy import sanitize_text
from svcdash.i18n import L10N, LANG_KEYS
from svcdash.icons import ICONS
from svcdash.privacy import redact_marker_re, scan_for_secrets
from svcdash.render import _render_shell_core, icon_files


def build(output_dir, cname=None):
    owner, repository = github_repository()
    github_base = f"https://raw.githubusercontent.com/{owner}/{repository}/github-data/"
    cname = cname or os.environ.get("SVC_PUBLIC_DOMAIN") or f"svc.{owner}.com"
    output = Path(output_dir)
    output.mkdir(parents=True, exist_ok=True)
    static_output = output / "static"
    shutil.copytree(STATIC_DIR, static_output, dirs_exist_ok=True)
    for path in static_output.rglob("*"):
        if path.is_file() and path.suffix.lower() in {".js", ".css", ".html", ".json", ".svg"}:
            try:
                source = path.read_text(encoding="utf-8")
            except (OSError, UnicodeError):
                continue
            source = sanitize_text(source, mask_ips=True, mask_paths=True, source_code=True)
            source = re.sub(r'(?i)\b(?:[a-z0-9-]+\.){2,}ts\.net\b', 'private-host.invalid', source)
            path.write_text(source, encoding="utf-8")

    assets = b"".join((static_output / name).read_bytes() for name in ("app.css", "app.js", "magpie-view.js"))
    version = hashlib.sha256(assets).hexdigest()[:12]
    for lang in LANG_KEYS:
        html = _render_shell_core("127.0.0.1", [], time.time(), lang, None, public_only=True)
        html = re.sub(r'<html lang="([^"]+)"', r'<html lang="\1" class="is-readonly"', html, count=1)
        html = re.sub(r'(app\.css\?v=)[^"\']+', r'\g<1>' + version, html)
        html = re.sub(r'(app\.js\?v=)[^"\']+', r'\g<1>' + version, html)
        html = re.sub(r'(magpie-view\.js\?v=)[^"\']+', r'\g<1>' + version, html)
        boot = {
            "static": True,
            "readonly": True,
            "publicOnly": False,
            "auto": 0,
            "lang": lang,
            "t": L10N.get(lang, L10N[DEFAULT_LANG]),
            "icons": ICONS,
            "iconFiles": icon_files(),
            "redactRe": redact_marker_re(lang),
            "githubSnapshotUrl": github_base + "github-snapshots.json",
            "machineSnapshotUrl": github_base + "machine.json",
            "magpieSnapshotUrl": github_base + "magpie.json",
            "remotePreviewUrl": github_base + "tailremote-preview.jpg",
        }
        boot_json = json.dumps(boot, ensure_ascii=False).replace("</", "<\\/")
        if "{{BOOT_JSON}}" not in html:
            raise RuntimeError(f"missing BOOT placeholder in {lang} shell")
        html = html.replace("{{BOOT_JSON}}", boot_json, 1)
        html = sanitize_text(html, mask_ips=True, mask_paths=True)
        if scan_for_secrets(html):
            raise RuntimeError(f"public shell privacy scan failed for {lang}")
        name = "index.html" if lang == DEFAULT_LANG else f"index-{lang}.html"
        (output / name).write_text(html, encoding="utf-8")

    (output / ".nojekyll").write_text("", encoding="utf-8")
    (output / "CNAME").write_text(cname.strip() + "\n", encoding="utf-8")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: build_public_shell.py OUTPUT_DIR")
    build(sys.argv[1])
