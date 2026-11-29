"""Single-operator login configuration and bounded in-memory sessions."""
import ipaddress
import json
import os
import re
import secrets
import stat
import tempfile
import threading
import time
from urllib.parse import urlsplit

AUTH_FILE = os.environ.get("SVC_DASHBOARD_AUTH_FILE") or (
    "/etc/svc-dashboard/login.json" if os.geteuid() == 0 else
    os.path.expanduser("~/.omp/svc-dashboard/login.json"))
TTL = 8 * 3600
MAX_SESSIONS = 32
_lock = threading.Lock()
_config = None
_stamp = None
_sessions = {}


def _canonical_origin(value):
    if not isinstance(value, str) or not re.fullmatch(r"https?://[a-z0-9.\-:\[\]]+", value):
        raise ValueError("expected a canonical origin with no path, query, or fragment")
    parts = urlsplit(value)
    host, port = parts.hostname, parts.port
    if not host or (port is not None and not 1 <= port <= 65535):
        raise ValueError("invalid login host or port")
    if ":" in host:
        host = f"[{ipaddress.IPv6Address(host).compressed}]"
    elif re.fullmatch(r"[\d.]+", host):
        host = str(ipaddress.IPv4Address(host))
    elif len(host) > 253 or not all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                                     for label in host.split(".")) or host.split(".")[-1].isdigit():
        raise ValueError("invalid login host")
    if parts.scheme == "http" and host not in ("localhost", "127.0.0.1"):
        raise ValueError("HTTPS required except for localhost or 127.0.0.1 development")
    default_port = 443 if parts.scheme == "https" else 80
    authority = host if port in (None, default_port) else f"{host}:{port}"
    if value != f"{parts.scheme}://{authority}":
        raise ValueError("use the canonical origin (omit default ports)")
    return value


def configure(origin):
    """Configure the private login origin and revoke existing sessions."""
    origin = _canonical_origin(origin)
    path = os.path.abspath(AUTH_FILE)
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".login-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="ascii") as f:
            json.dump({"origin": origin}, f)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return path


def _load():
    """Refresh configuration under _lock and revoke sessions on replacement or failure."""
    global _stamp, _config
    try:
        fd = os.open(AUTH_FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, "rb") as f:
            st = os.fstat(f.fileno())
            if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or
                    stat.S_IMODE(st.st_mode) != 0o600 or st.st_size > 4096):
                raise ValueError("unsafe login configuration")
            stamp = (AUTH_FILE, st.st_dev, st.st_ino, st.st_mtime_ns, st.st_ctime_ns, st.st_size)
            if stamp == _stamp:
                return _config
            data = json.loads(f.read(4097).decode("ascii"))
            if not isinstance(data, dict):
                raise ValueError("invalid login configuration")
            config = _canonical_origin(data.get("origin"))
    except (OSError, ValueError, RecursionError):
        stamp, config = None, None
    if stamp != _stamp:
        _sessions.clear()
    _stamp, _config = stamp, config
    return _config


def origin():
    with _lock:
        config = _load()
        return config


def login(expected_origin, old_token):
    """Issue a session only after the HTTP handler verifies the private boundary."""
    with _lock:
        config = _load()
        if not config:
            return 503, "auth_unavailable", None
        if config != expected_origin:
            return 403, "origin_rejected", None
        now = time.monotonic()
        _sessions.pop(old_token, None)
        while _sessions:
            oldest = next(iter(_sessions))
            if len(_sessions) < MAX_SESSIONS and _sessions[oldest][0] > now:
                break
            del _sessions[oldest]
        session_id = secrets.token_urlsafe(32)
        expires = int(time.time()) + TTL
        _sessions[session_id] = (now + TTL, expires)
        return 200, None, (session_id, expires)


def valid(token, expected_origin):
    with _lock:
        config = _load()
        if not config or config != expected_origin:
            return None
        expiry = _sessions.get(token)
        if expiry and expiry[0] > time.monotonic():
            return expiry[1]
        _sessions.pop(token, None)
        return None


def logout(token, expected_origin):
    with _lock:
        config = _load()
        if config and config == expected_origin:
            _sessions.pop(token, None)
            return True
        return False
