"""Private console adapter for Ollama inventory and opt-in model unloading."""

import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

_DEFAULT_URL = "http://127.0.0.1:11434"
_TIMEOUT = 3
_MAX_BYTES = 1024 * 1024
_MAX_MODELS = 512  # Per upstream list; reject rather than silently truncate.
_MAX_NAME = 512
_EXPIRY = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _UpstreamError(Exception):
    pass


def _error(status, code):
    return status, {"ok": False, "code": code}


def _base_url():
    url = os.environ.get("SVC_CONSOLE_OLLAMA_URL", _DEFAULT_URL).strip()
    if any(ord(c) <= 32 or ord(c) >= 127 for c in url) or any(c in url for c in "?#\\"):
        raise ValueError("Invalid Ollama URL")
    parts = urllib.parse.urlsplit(url)
    if (parts.scheme not in ("http", "https") or not parts.hostname
            or parts.username is not None or parts.port == 0):
        raise ValueError("Invalid Ollama URL")
    return url.rstrip("/")


def _can_unload():
    return os.environ.get("SVC_CONSOLE_OLLAMA_UNLOAD") == "1"


def _request(base, path, payload=None):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect())
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    headers = {"Accept": "application/json"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    try:
        request = urllib.request.Request(base + path, data=data, headers=headers)
        with opener.open(request, timeout=_TIMEOUT) as response:
            if response.status != 200:
                raise _UpstreamError
            raw = response.read(_MAX_BYTES + 1)
        if len(raw) > _MAX_BYTES:
            raise _UpstreamError
        result = json.loads(raw)
        if not isinstance(result, dict) or "error" in result:
            raise _UpstreamError
        return result
    except urllib.error.HTTPError as exc:
        exc.close()
        raise _UpstreamError from exc
    except (OSError, http.client.HTTPException, ValueError, RecursionError) as exc:
        raise _UpstreamError from exc


def _valid_name(name):
    return (isinstance(name, str) and 0 < len(name) <= _MAX_NAME
            and name.isprintable() and not any(c.isspace() for c in name))


def _models(base, path):
    rows = _request(base, path).get("models")
    if not isinstance(rows, list) or len(rows) > _MAX_MODELS:
        raise _UpstreamError
    models = {}
    for row in rows:
        if not isinstance(row, dict):
            raise _UpstreamError
        name = row.get("name") or row.get("model")
        if not _valid_name(name):
            raise _UpstreamError
        models[name] = row
    return models


def _bytes(value):
    # Keep byte counts exact for clients using JavaScript numbers.
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def inventory():
    try:
        base = _base_url()
    except ValueError:
        return _error(503, "ollama_bad_config")
    try:
        installed = _models(base, "/api/tags")
        loaded = _models(base, "/api/ps")
    except _UpstreamError:
        return _error(502, "ollama_unavailable")
    models = []
    for name in sorted(installed.keys() | loaded.keys()):
        running = loaded.get(name, {})
        size = _bytes(installed.get(name, {}).get("size"))
        expiry = running.get("expires_at")
        models.append({
            "name": name,
            "loaded": name in loaded,
            "size": size if size is not None else _bytes(running.get("size")),
            "vram": _bytes(running.get("size_vram")) if name in loaded else 0,
            "expiresAt": expiry if isinstance(expiry, str) and _EXPIRY.fullmatch(expiry) else None,
        })
    return 200, {"ok": True, "models": models, "canUnload": _can_unload()}


def unload(body):
    if not _can_unload():
        return _error(403, "ollama_unload_disabled")
    if not isinstance(body, dict) or body.keys() != {"model", "confirm"} or body["confirm"] is not True:
        return _error(400, "invalid_request")
    model = body["model"]
    if not _valid_name(model):
        return _error(400, "invalid_request")
    try:
        base = _base_url()
    except ValueError:
        return _error(503, "ollama_bad_config")
    try:
        # /api/ps reports residency, not whether inference is currently active.
        if model not in _models(base, "/api/ps"):
            return _error(409, "model_not_loaded")
        result = _request(base, "/api/generate", {"model": model, "keep_alive": 0, "stream": False})
        if result.get("done") is not True:
            raise _UpstreamError
    except _UpstreamError:
        return _error(502, "ollama_unavailable")
    try:
        still_loaded = model in _models(base, "/api/ps")
    except _UpstreamError:
        return _error(502, "ollama_unload_unverified")
    return (202 if still_loaded else 200), {
        "ok": True, "model": model, "status": "scheduled" if still_loaded else "unloaded",
    }
