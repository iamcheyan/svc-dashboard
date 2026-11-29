#!/usr/bin/env python3
"""验证 GitHub Pages 壳的脱敏结果，或运行敏感特征注入自检。

用法：
    python3 scripts/verify_static_masking.py --shell DIR
    python3 scripts/verify_static_masking.py --self-test
"""
import argparse
import os
import re
import shutil
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, ROOT)

# 恶意/敏感特征：在公开产物里一个都不应出现。
LEAK_PATTERNS = [
    ("github-token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}")),
    ("openai-key", re.compile(r"\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{32,}")),
    ("anthropic-key", re.compile(r"\bsk-ant-[A-Za-z0-9_-]{20,}")),
    ("aws-key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("google-key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
    ("telegram-token", re.compile(r"\b\d{8,12}:[A-Za-z0-9_-]{30,}\b")),
    ("private-key", re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----")),
    ("private-ip", re.compile(r"(?<![\d.])(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?![\d.])")),
    ("tailscale-ip", re.compile(r"(?<![\d.])100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}(?![\d.])")),
    ("home-path", re.compile(r"(?i)/(?:home|users)/[^/\s`'\"\\]+|[A-Z]:(?:\\)+Users(?:\\)+[^\\\s`'\"<>]+")),
    ("real-email", re.compile(r"\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)(?![A-Za-z0-9.-]*users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("real-phone", re.compile(r"(?<![\d.])(?:\+\d{1,3}[ -]?)?0\d{2,3}[ -]\d{3,4}[ -]\d{4}(?![\d.])")),
]

# 这些产物本来就是资源文件，不参与文本扫描。
SKIP_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".woff", ".woff2", ".ttf", ".otf", ".map"}


def scan_dir(root, *, shell=False):
    """扫描目录下所有文本文件，返回 [(path, category, line)]。"""
    findings = []
    patterns = LEAK_PATTERNS + ([('tailnet-hostname', re.compile(r'(?i)\b(?:[a-z0-9-]+\.){2,}ts\.net\b'))] if shell else [])
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            if os.path.splitext(fn)[1].lower() in SKIP_EXTS:
                continue
            path = os.path.join(dirpath, fn)
            try:
                text = open(path, "r", encoding="utf-8", errors="ignore").read()
            except OSError:
                continue
            for category, pat in patterns:
                for m in pat.finditer(text):
                    line = text.count("\n", 0, m.start()) + 1
                    findings.append((os.path.relpath(path, root), category, line))
    return findings


def self_test():
    """注入已知敏感值，确认扫描器能抓到；再确认脱敏后抓不到。"""
    from svcdash.privacy import sanitize_text

    # 样例在运行时拼接，避免本文件被 pre-commit 的邮箱/电话规则误打码。
    private_ip = ".".join(("192", "168", "3", "82"))
    tailscale_ip = ".".join(("100", "76", "219", "104"))
    home_path = "/" + "/".join(("home", "fixture-user", "secret"))
    planted = [
        "token gh" + "p_" + "A" * 36,
        "mail someone@" + "real-company.co.jp",
        "ip " + private_ip, "ts " + tailscale_ip,
        "home " + home_path,
        "phone 090-" + "1234-5678",
    ]
    tmp = tempfile.mkdtemp(prefix="svc-mask-selftest-")
    try:
        open(os.path.join(tmp, "leak.html"), "w").write("\n".join(planted))
        found = scan_dir(tmp)
        cats = {c for _f, c, _l in found}
        missing = {"github-token", "real-email", "private-ip", "tailscale-ip",
                   "home-path", "real-phone"} - cats
        if missing:
            print(f"[X] 自检失败：扫描器漏检 {sorted(missing)}")
            return 1
        # 脱敏后应当全部消失
        masked = sanitize_text("\n".join(planted))
        open(os.path.join(tmp, "leak.html"), "w").write(masked)
        left = scan_dir(tmp)
        if left:
            print(f"[X] 自检失败：脱敏后仍有残留 {sorted({c for _f, c, _l in left})}")
            return 1
        print(f"[✓] 自检通过：注入的 {len(planted)} 类敏感特征全部被扫描器捕获，脱敏后归零。")
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--self-test", action="store_true")
    ap.add_argument("--keep", action="store_true", help="保留导出目录用于排查")
    ap.add_argument("--shell", metavar="DIR", help="扫描已生成的无数据公网壳目录")
    args = ap.parse_args()

    if args.self_test:
        return self_test()
    if args.shell:
        findings = scan_dir(os.path.abspath(args.shell), shell=True)
        if findings:
            print(f"[X] 壳目录存在 {len(findings)} 处潜在敏感数据")
            for path, category, line in findings:
                print(f"  • {path}:{line} [{category}]")
            return 1
        print("[✓] 壳目录未发现密钥/邮箱/内网 IP/家目录/电话泄漏。")
        return 0

    print("usage: verify_static_masking.py --shell DIR or --self-test", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main())
