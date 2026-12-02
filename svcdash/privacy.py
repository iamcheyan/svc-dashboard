#!/usr/bin/env python3
"""敏感信息脱敏与安全扫描引擎 (Privacy & Secret Protection Engine).
提供全面的 API 密钥、个人身份路径、内网与 Tailscale IP、终端对话输出的深度脱敏与审计。
"""
import re, os, hashlib

# 常见 API 密钥与凭证正则特征库
SECRET_PATTERNS = [
    ("OpenAI API Key", re.compile(r'\b(sk-(?!ant-)proj-[A-Za-z0-9_-]{20,}|sk-(?!ant-)[A-Za-z0-9_-]{32,})\b')),
    ("Anthropic API Key", re.compile(r'\b(sk-ant-[A-Za-z0-9_-]{20,})\b')),
    ("GitHub Token", re.compile(r'\b(ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{22,}|gh[osr]_[A-Za-z0-9]{30,}|ghu_[A-Za-z0-9]{30,})\b')),
    ("Google API Key", re.compile(r'\b(AIza[0-9A-Za-z-_]{35})\b')),
    ("AWS Access Key", re.compile(r'\b(?:AKIA|ASIA)[0-9A-Z]{16}\b')),
    ("VolcEngine Access Key ID", re.compile(r'\bAKLT[A-Z0-9]{20,64}\b')),
    ("Tencent Secret ID", re.compile(r'\bAKID[a-fA-F0-9]{32}\b')),
    ("Alibaba Access Key ID", re.compile(r'\bLTAI[A-Za-z0-9]{12,40}\b')),
    ("GitLab Token", re.compile(r'\bgl(?:pat|rt|cbt)-[A-Za-z0-9_-]{20,}\b')),
    ("Slack Token", re.compile(r'\bxox[baprs]-[A-Za-z0-9-]{20,}\b')),
    ("Stripe Secret Key", re.compile(r'\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b')),
    ("SendGrid API Key", re.compile(r'\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{30,}\b')),
    ("Mailgun API Key", re.compile(r'\bkey-[a-fA-F0-9]{32}\b')),
    ("OpenRouter API Key", re.compile(r'\bsk-or-v1-[a-f0-9]{64}\b')),
    ("Google OAuth Client Secret", re.compile(r'\bGOCSPX-[A-Za-z0-9_-]{20,}\b')),
    ("Telegram Bot Token", re.compile(r'\b\d{8,12}:[A-Za-z0-9_-]{30,}\b')),
    ("npm Access Token", re.compile(r'\bnpm_[A-Za-z0-9]{30,}\b')),
    ("PyPI API Token", re.compile(r'\bpypi-[A-Za-z0-9_-]{50,}\b')),
    ("Docker Hub Token", re.compile(r'\bdckr_pat_[A-Za-z0-9_-]{20,}\b')),
    ("HuggingFace Token", re.compile(r'\b(hf_[A-Za-z0-9]{30,})\b')),
    ("Private Key", re.compile(r'-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|$)')),
    ("JWT / Bearer Token", re.compile(r'\b(?:Bearer\s+|ey)[A-Za-z0-9_-]{25,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b')),
    ("Generic Secret Arg", re.compile(r'(?i)((?<![A-Za-z0-9_"\'])--?(?:api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|(?:refresh|id|session)[_-]?token|token|password|passwd|authorization|auth[_-]?header|credential|cookie|webhook|connection[_-]?string|account[_-]?key)[=\s]+)(["\']?)([^"\'\s]{8,})\2')),
    ("Generic Secret Key-Val", re.compile(r'(?i)("(?:api[_-]?key|secret|token|password|passwd)"\s*:\s*")([^"\\]{6,})(")')),
    ("Secret Assignment", re.compile(r'''(?i)(["']?(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|secret[_-]?access[_-]?key|secret(?:[_-]?key)?|client[_-]?secret|(?:refresh|id|session)[_-]?token|token|password|passwd|authorization|auth[_-]?header|credentials?|cookie|webhook|connection[_-]?string|account[_-]?key|secretid|private[_-]?key)["']?\s*[:=]\s*)(["']?)([^"'\s,;}\]]{8,})(\2)''')),
]

# 统一脱敏掩码。需求 #138: 命中的敏感内容一律替换成 ******,
# 宁可误杀也不要泄漏; 静态页/活动流/接口的全部对外输出都用它。
MASK = "******"

# 邮箱与电话号码: 公开活动流里的提交信息可能夹带, 统一掩码。
EMAIL_RE = re.compile(r'\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b')
PHONE_RE = re.compile(r'(?<![\d.])(?:\+\d{1,3}[ -]?)?0\d{2,3}[ -]\d{3,4}[ -]\d{4}(?![\d.])')

# 私有 IP 地址特征
PRIVATE_IP_RE = re.compile(r'\b(192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b')
TAILSCALE_IP_RE = re.compile(r'\b(100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})\b')

# 个人家目录路径特征会被归一化为 ~
HOME_DIR_RE = re.compile(r"(?i)/(?:home|users)/[^/\s`'\"\\]+")
WINDOWS_HOME_RE = re.compile(r"(?i)[A-Z]:(?:\\)+Users(?:\\)+[^\\\s`'\"<>]+")
HOME_REL_RE = re.compile(r'~(?:/[^\s/]+)+')

# 静态公网版的第二层隐私边界：凭据/IP 脱敏并不等于对话内容安全。
# 这些字段通常包含用户原话、内部项目上下文、命令或可复现操作。
PUBLIC_CONTENT_KEYS = frozenset({
    "title", "objective", "transcript", "text", "subject",
    "command", "cmd", "cmdline", "resume_cmd", "attach_cmd",
    "label", "repo", "branch",
})
PUBLIC_PATH_KEYS = frozenset({"cwd", "workdir", "path"})


def _public_session_id(value):
    """为公网视图生成稳定但不可读的会话标识。"""
    digest = hashlib.sha256(str(value).encode("utf-8", "replace")).hexdigest()[:8]
    return f"session-{digest}"


def sanitize_public_payload(data, lang="zh"):
    """清除静态公网版中的对话/日志/命令语义，同时保留结构和统计字段。"""
    if isinstance(data, dict):
        clean = {}
        for key, value in data.items():
            key_lower = str(key).lower()
            if key_lower in PUBLIC_CONTENT_KEYS:
                clean[key] = red("content", lang)
            elif key_lower in PUBLIC_PATH_KEYS:
                clean[key] = red("path", lang)
            elif key_lower in ("session", "session_name", "tmux") and value:
                clean[key] = _public_session_id(value)
            else:
                clean[key] = sanitize_public_payload(value, lang)
        return clean
    if isinstance(data, list):
        return [sanitize_public_payload(item, lang) for item in data]
    if isinstance(data, str):
        # 兜底处理未被字段名识别的 home 路径和 URL。
        value = HOME_REL_RE.sub(red("path", lang), data)
        value = re.sub(r'https?://[^\s<>"\']+', red("link", lang), value)
        return sanitize_text(value, mask_ips=True, mask_paths=True)
    return data


def _secret_assignment_is_credential(value, quote="", filename=""):
    """Ignore code references; accept quoted values or unquoted config/random values."""
    value = str(value)
    if quote:
        return True
    if value.lower() in {"true", "false", "null", "none", "undefined", "n/a"}:
        return False
    if re.fullmatch(r"[A-Za-z_$][A-Za-z0-9_.$]*", value):
        if "." in value or value.isupper():
            return False
    config_suffixes = (".env", ".yaml", ".yml", ".json", ".toml", ".ini", ".conf", ".properties")
    if filename.lower().endswith(config_suffixes):
        return True
    if len(value) < 20 or len(set(value)) < 8:
        return False
    counts = [value.count(char) / len(value) for char in set(value)]
    entropy = -sum(p * __import__("math").log2(p) for p in counts)
    return entropy >= 3.0


def mask_secret(text: str, source_code: bool = False) -> str:
    """对字符串执行全局 API 密钥与凭证脱敏。"""
    if not isinstance(text, str):
        return text

    out = text
    # 1. 明确匹配已知 API 密钥
    for name, pat in SECRET_PATTERNS:
        if source_code and name == "Generic Secret Arg":
            continue
        if name == "Generic Secret Arg":
            def replace_arg(match):
                if not _secret_assignment_is_credential(match.group(3), match.group(2)):
                    return match.group(0)
                return match.group(1) + match.group(2) + MASK + match.group(2)
            out = pat.sub(replace_arg, out)
        elif name == "Generic Secret Key-Val":
            out = pat.sub(r'\1' + MASK + r'\3', out)
        elif name == "Secret Assignment":
            def replace_assignment(match):
                # Executable expressions are code, not credential values.
                if source_code and not match.group(2):
                    return match.group(0)
                if not _secret_assignment_is_credential(match.group(3), match.group(2)):
                    return match.group(0)
                return match.group(1) + match.group(2) + MASK + match.group(2)
            out = pat.sub(replace_assignment, out)
        else:
            out = pat.sub(MASK, out)

    return out


def sanitize_text(text: str, mask_ips: bool = True, mask_paths: bool = True, source_code: bool = False) -> str:
    """深度脱敏单个字符串（包含密钥、IP、私有家目录）。"""
    if not isinstance(text, str):
        return text

    if source_code:
        # Quote object property names without changing executable expressions.
        # Publication scanners can mistake masked source-code examples for credentials.
        text = re.sub(r'([,{]\s*)(secret|password|passwd|clientSecret|apiKey|accessToken|authToken)(?=\s*:\s*[A-Za-z_$])',
                      lambda m: m.group(1) + '"' + m.group(2) + '"', text)
    out = mask_secret(text, source_code=source_code)
    # 邮箱与电话一律打码（宁可误杀）。公开页不需要展示任何联系方式。
    out = EMAIL_RE.sub(MASK, out)
    out = PHONE_RE.sub(MASK, out)

    if mask_paths:
        out = HOME_DIR_RE.sub("~", out)
        out = WINDOWS_HOME_RE.sub("~", out)

    if mask_ips:
        out = PRIVATE_IP_RE.sub("192.168.*.*", out)
        out = TAILSCALE_IP_RE.sub("100.*.*.*", out)

    return out


_SENSITIVE_KEY_NAMES = frozenset({
    "apikey", "xapikey", "accesskey", "accesskeyid", "accesstoken", "secret",
    "secretkey", "secretaccesskey", "clientsecret", "token", "refreshtoken",
    "idtoken", "sessiontoken", "password", "passwd", "auth", "authheader", "authorization",
    "credential", "credentials", "cookie", "webhook", "privatekey",
    "connectionstring", "accountkey", "secretid",
})


def deep_sanitize(data, mask_ips: bool = True, mask_paths: bool = True):
    """递归脱敏数据结构（dict / list / str）。"""
    if isinstance(data, dict):
        new_d = {}
        for k, v in data.items():
            # 特殊敏感字段直接置空或脱敏
            key_norm = re.sub(r"[^a-z0-9]", "", str(k).lower())
            if key_norm in ("haskey", "keypresent"):
                new_d[k] = False
            elif key_norm in _SENSITIVE_KEY_NAMES:
                new_d[k] = MASK
            else:
                new_d[k] = deep_sanitize(v, mask_ips=mask_ips, mask_paths=mask_paths)
        return new_d
    elif isinstance(data, list):
        return [deep_sanitize(item, mask_ips=mask_ips, mask_paths=mask_paths) for item in data]
    elif isinstance(data, str):
        return sanitize_text(data, mask_ips=mask_ips, mask_paths=mask_paths)
    return data


def sanitize_runtimes_for_public(data, lang="zh"):
    """静态 Agent 总览保留可公开的额度水位，其他内容仍按通用规则脱敏。

    额度名称/百分比/重置时间/用量是用户明确需要的状态；账号邮箱不导出。
    """
    clean = sanitize_public_payload(data, lang)

    def quota_view(quota):
        out = {}
        for key in ("ok", "plan"):
            if key in quota:
                out[key] = quota[key] if not isinstance(quota[key], str) else sanitize_text(
                    quota[key], mask_ips=True, mask_paths=True)
        if "detail" in quota:
            out["detail"] = sanitize_text(str(quota.get("detail") or ""),
                                          mask_ips=True, mask_paths=True)
        out["buckets"] = []
        for bucket in quota.get("buckets") or []:
            if not isinstance(bucket, dict):
                continue
            item = {}
            for key in ("label", "reset", "detail"):
                if key in bucket:
                    item[key] = sanitize_text(str(bucket.get(key) or ""),
                                              mask_ips=True, mask_paths=True)
            if "remaining_pct" in bucket:
                item["remaining_pct"] = bucket["remaining_pct"]
            out["buckets"].append(item)
        return out

    def restore_quota(original, target):
        if isinstance(original, dict) and isinstance(target, dict):
            if "buckets" in original and "ok" in original and isinstance(original.get("buckets"), list):
                return quota_view(original)
            return {key: restore_quota(value, target.get(key)) for key, value in original.items()
                    if key in target}
        if isinstance(original, list) and isinstance(target, list):
            return [restore_quota(value, target[i]) for i, value in enumerate(original)
                    if i < len(target)]
        return target

    clean = restore_quota(data, clean)

    def hide_account_identity(value):
        if isinstance(value, dict):
            for key, item in list(value.items()):
                if str(key).lower() in {"account", "email", "email_address", "username"} and item:
                    value[key] = red("account", lang)
                else:
                    hide_account_identity(item)
        elif isinstance(value, list):
            for item in value:
                hide_account_identity(item)

    hide_account_identity(clean)
    return clean


def sanitize_tmux_for_public(tmux_data: dict, lang: str = "zh") -> dict:
    """对 Tmux 会话数据进行公网安全脱敏。
    核心安全红线：彻底清除/屏蔽实际终端输出 (preview)，防止命令回显与对话敏感信息泄露！
    """
    if not isinstance(tmux_data, dict):
        return {}

    clean = deep_sanitize(tmux_data, mask_ips=True, mask_paths=True)

    # 彻底清洗 sessions 内的 panes
    sessions = clean.get("sessions") or []
    for s in sessions:
        # 会话名称脱敏
        if s.get("name"):
            s["name"] = _public_session_id(s["name"])
        for w in s.get("windows") or []:
            # 窗口名脱敏: tmux 默认窗口名常为 OS 用户名或长命令, 公网不暴露
            if w.get("name"):
                w["name"] = red("content", lang)
            for p in w.get("panes") or []:
                # 终端输出: 公网只读模式下完全屏蔽终端捕获文本
                p["preview"] = [" " + red("term", lang) + " "]
                if p.get("cwd"):
                    p["cwd"] = HOME_DIR_RE.sub("~", p["cwd"])
                if p.get("command"):
                    p["command"] = sanitize_text(p["command"])

    # 扁平 panes 列表 (tmuxData.panes): 与 sessions 内结构一致, 同样彻底屏蔽
    for p in clean.get("panes") or []:
        if isinstance(p, dict):
            p["preview"] = [" " + red("term", lang) + " "]
            if p.get("cwd"):
                p["cwd"] = HOME_DIR_RE.sub("~", p["cwd"])
            if p.get("command"):
                p["command"] = sanitize_text(p["command"])

    # 清洗 watchdog 关联的 resume 命令与目标
    for s in sessions:
        if s.get("goal"):
            g = s["goal"]
            if g.get("resume_cmd"):
                g["resume_cmd"] = "omp --resume [ID] (公网已脱敏)"
            if g.get("workdir"):
                g["workdir"] = HOME_DIR_RE.sub("~", g["workdir"])
            if g.get("objective"):
                g["objective"] = sanitize_text(g["objective"])

    return clean


def sanitize_services_for_public(services: list, lang: str = "zh") -> list:
    """对服务列表进行公网安全脱敏。"""
    out = []
    for s in services or []:
        svc = dict(s)
        # 公网服务页只展示服务/端口/资源，不把可复制的启动命令和工作目录带出去。
        svc["cmdline"] = red("cmd", lang)
        svc["cwd"] = red("path_hidden", lang) if svc.get("cwd") else None
        # 对 IP 进行脱敏: 私有 IP 和 Tailscale IP 脱敏为 127.0.0.1 或 0.0.0.0
        ip = svc.get("ip") or ""
        if PRIVATE_IP_RE.search(ip) or TAILSCALE_IP_RE.search(ip):
            svc["ip"] = "127.0.0.1"
        # 锁定只读与安全
        svc["manageable"] = False
        svc["actions"] = []
        svc["svcctl_paused"] = False
        out.append(svc)
    return out


def sanitize_tools_conf_for_public(tools_conf_data: dict, lang: str = "zh") -> dict:
    """对工具配置进行公网脱敏，抹除局域网 IP 与 Tailscale 真实地址。"""
    if not isinstance(tools_conf_data, dict):
        return {}
    conf = dict(tools_conf_data)
    # 抹除真实主机 IP 与 SSH 用户名
    conf["hosts"] = {
        "tailscale": "100.*.*.*",
        "lan": "192.168.*.*",
        "ssh_user": "user"
    }
    return conf


def sanitize_agent_detail_for_public(detail: dict, lang: str = "zh") -> dict:
    """对 Agent 详细信息进行公网安全脱敏。
    保护:
    - 个人记忆/人设完全脱敏（公网视图只保留条数与脱敏占位）
    - 二进制路径、进程命令与 PID、MCP 命令等运行环境细节隐藏
    - 平台状态与账号脱敏（隐藏 Telegram chat_id、user_id、真实邮箱与凭据）
    - 技能描述、定时任务名称/提示词等私有内容脱敏
    - 抹除内网与 Tailscale IP、密钥
    """
    if not isinstance(detail, dict):
        return {}

    clean = deep_sanitize(detail, mask_ips=True, mask_paths=True)

    # 二次遍历详情对象：deep_sanitize 负责已知 token/IP/路径特征，
    # 这里按字段语义隐藏可识别机器、账号或可复现操作的信息。
    private_keys = {
        "pid", "writer_pid", "writer_start_time", "chat_id", "user_id",
        "email", "email_address", "username", "user_name", "phone", "account",
        "account_id", "account_name", "chat_name", "display_name", "first_name",
        "last_name", "authorization", "cookie", "client_secret",
        "auth", "api_key", "access_key", "refresh_token",
    }
    command_keys = {"cmd", "cmdline", "command", "resume_cmd", "attach_cmd"}
    path_keys = {"bin", "cwd", "workdir", "path", "working_directory"}

    def scrub(value):
        if isinstance(value, dict):
            result = {}
            for key, item in value.items():
                key_norm = str(key).lower().replace("-", "_")
                if (key_norm in private_keys or key_norm == "id" or "auth" in key_norm
                        or key_norm.endswith("_id")
                        or key_norm.endswith("_path")
                        or any(part in key_norm for part in ("token", "password", "secret", "private_key"))):
                    result[key] = red("hidden", lang)
                elif key_norm in command_keys or "command" in key_norm or key_norm.startswith("cmd_"):
                    result[key] = red("cmd", lang)
                elif key_norm in path_keys or key_norm.endswith("_path"):
                    result[key] = red("path_hidden", lang) if item else ""
                else:
                    result[key] = scrub(item)
            return result
        if isinstance(value, list):
            return [scrub(item) for item in value]
        if isinstance(value, str):
            return sanitize_public_payload(value, lang)
        return value

    # 顶层 Agent id/name 是 UI 必需的产品标签，不是机器或账户标识。
    top_id, top_name = clean.get("id"), clean.get("name")
    clean = scrub(clean)
    if top_id is not None:
        clean["id"] = top_id
    if top_name is not None:
        clean["name"] = top_name
    if detail.get("bin"):
        clean["bin"] = red("path_hidden", lang)

    # 私人技能名/描述、MCP 服务名/命令和定时任务标题可能包含项目或用户信息；
    # 保留数量、状态与调度数据，避免详情页完全失去运行概况。
    if isinstance(clean.get("skills"), list):
        for i, skill in enumerate(clean["skills"], 1):
            if isinstance(skill, dict):
                skill["name"] = f"Skill {i}"
                skill["category"] = "custom"
                if skill.get("description"):
                    skill["description"] = red("skill", lang)
    if isinstance(clean.get("mcp_servers"), list):
        for i, server in enumerate(clean["mcp_servers"], 1):
            if isinstance(server, dict):
                server["name"] = f"MCP Server {i}"
                if server.get("command"):
                    server["command"] = red("cmd", lang)

    if isinstance(clean.get("cron"), list):
        for i, job in enumerate(clean["cron"], 1):
            if isinstance(job, dict):
                job["id"] = f"job-{i}"
                job["name"] = f"Scheduled task {i}"

    # 记忆与人设安全处理
    if "memories" in clean and isinstance(clean["memories"], dict):
        mems = clean["memories"]
        for key in list(mems.keys()):
            if isinstance(mems[key], dict):
                # 隐藏私有记忆原文，仅保留条目数与脱敏提示
                count = mems[key].get("count", 0)
                mems[key] = {
                    "count": count,
                    "preview": red("memory", lang, n=count),
                    "topics": [red("setting", lang)] if count > 0 else []
                }

    # 定时任务处理 (如 Hermes cron)
    if "cron" in clean and isinstance(clean["cron"], list):
        for job in clean["cron"]:
            if isinstance(job, dict):
                if job.get("prompt"):
                    job["prompt"] = red("prompt", lang)
                if "origin" in job and isinstance(job["origin"], dict):
                    orig = job["origin"]
                    if "chat_id" in orig: orig["chat_id"] = "******"
                    if "user_id" in orig: orig["user_id"] = "******"
                    if "chat_name" in orig: orig["chat_name"] = "User"

    # Gateway 与通讯平台
    if "gateway" in clean and isinstance(clean["gateway"], dict):
        gw = clean["gateway"]
        if "platforms" in gw and isinstance(gw["platforms"], dict):
            for p_name, p_data in gw["platforms"].items():
                if isinstance(p_data, dict):
                    # 隐藏内部 PID / writer 信息
                    p_data.pop("writer_pid", None)
                    p_data.pop("writer_start_time", None)

    return clean


def scan_for_secrets(content: str) -> list:
    """Scan high-confidence credential formats and secret-named assignments.

    Findings contain only a detector name and a fixed redaction marker; never
    return part of the credential to logs or callers.
    """
    found = []
    if not isinstance(content, str):
        return found

    placeholders = ("redacted", "example", "dummy", "sample", "placeholder",
                    "your_token", "your-key", "changeme", "change-me", "xxxx")
    for name, pat in SECRET_PATTERNS:
        for match in pat.finditer(content):
            value = match.group(3) if name in ("Secret Assignment", "Generic Secret Arg") else match.group(0)
            if name in ("Secret Assignment", "Generic Secret Arg") and not _secret_assignment_is_credential(value, match.group(2)):
                continue
            low = value.lower()
            if any(marker in low for marker in placeholders):
                continue
            if name == "Secret Assignment" and not re.search(r"[A-Za-z0-9+/=_-]{8,}", value):
                continue
            found.append((name, "[REDACTED]"))
    return found


# Cheap prefilter for scrub_secrets: running every credential regex over every
# display string cost ~20 CPU-seconds per snapshot under the publisher's 25%
# quota, which pushed the Magpie stage past its budget.
_SCRUB_HINT = re.compile(r'''(?ix)(?:sk-|sk_|ghp_|github_pat_|gh[osr]_|aiza|akia|asia|aklt|akid|ltai|glpat-|xox[baprs]-|SG\.|GOCSPX-|npm_|pypi-|dckr_pat_|hf_|-----BEGIN|eyJ|bearer|api[_-]?key|secret|token|password|passwd|webhook|credential|private[_-]?key|cookie|authorization)''')


def scrub_secrets(value):
    """Remove credential-shaped strings from public data before it is scanned.

    The gate stays fail-closed: whatever still matches after this is refused.
    Section names and numeric/enumerated fields are untouched.
    """
    if isinstance(value, dict):
        return {key: scrub_secrets(item) for key, item in value.items()}
    if isinstance(value, list):
        return [scrub_secrets(item) for item in value]
    if isinstance(value, str) and value and _SCRUB_HINT.search(value) and scan_for_secrets(value):
        return MASK
    return value

# ---------------- 本地化脱敏占位符 ----------------
# 静态导出按语言生成三语页面; 占位符文案必须跟随页面语言, 否则 en/ja 页面会混入中文。
_RED_L10N = {
    "content": ("[内容已脱敏]", "[content redacted]", "[内容は非公開]"),
    "path": ("[路径已脱敏]", "[path redacted]", "[パスは非公開]"),
    "link": ("[链接已脱敏]", "[link redacted]", "[リンクは非公開]"),
    "account": ("[账号已隐藏]", "[account hidden]", "[アカウント非表示]"),
    "cmd": ("[命令已隐藏]", "[command hidden]", "[コマンド非表示]"),
    "path_hidden": ("[路径已隐藏]", "[path hidden]", "[パス非表示]"),
    "hidden": ("[已隐藏]", "[hidden]", "[非表示]"),
    "skill": ("[技能描述已脱敏]", "[skill description redacted]", "[スキル説明は非公開]"),
    "prompt": ("[公网视图提示词已安全脱敏]", "[prompt redacted for public view]", "[プロンプトは非公開]"),
    "memory": ("[公网视图记忆已脱敏 (共 {n} 条设定)]", "[memory redacted for public view ({n} entries)]", "[記憶は非公開 ({n} 件)]"),
    "setting": ("[设定已脱敏]", "[setting redacted]", "[設定は非公開]"),
    "term": ("[公网静态只读视图：终端屏幕输出已安全屏蔽]", "[Public static read-only view: terminal output hidden]", "[公開静的ビュー：端末出力は非表示]"),
}
_RED_INDEX = {"zh": 0, "en": 1, "ja": 2}


def red(kind, lang="zh", **kw):
    """按语言取脱敏占位符; kind 未知时回退 content。"""
    vals = _RED_L10N.get(kind) or _RED_L10N["content"]
    s = vals[_RED_INDEX.get(lang, 0)]
    return s.format(**kw) if kw else s


def redact_marker_re(lang="zh") -> str:
    """JS 正则 source: 匹配该语言下所有脱敏占位符(含 {n} 参数化模板)。
    注入静态快照 BOOT.redactRe, 前端据此给所有脱敏文本打马赛克。
    末尾两个兜底与语言无关: 任何含脱敏关键词的方括号占位
    (含发布器后处理产生的 [邮箱已隐藏]/[挂载路径已隐藏] 等),
    以及部分打码残留 (xx*** / xx***x), 一律打码。"""
    idx = _RED_INDEX.get(lang, 0)
    parts = []
    for vals in _RED_L10N.values():
        s = re.escape(vals[idx])
        s = s.replace(r"\{n\}", r"\d+")
        parts.append(s)
    parts.append(r"\[[^\[\]\n]{0,60}?(?:已脱敏|已隐藏|已屏蔽|非公開|[Rr]edacted|[Hh]idden)\]")
    parts.append(r"\b[A-Za-z0-9]{1,4}\*\*\*[A-Za-z0-9]{0,3}")
    parts.append(r"\*{3}REDACTED\*{3}")
    # 需求 #138 的统一掩码 ******
    parts.append(r"\*{6}")
    return "|".join(parts)
