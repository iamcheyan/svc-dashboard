"""Private, path-confined NAS file inventory and reversible file actions."""
from datetime import datetime, timezone
import mimetypes
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import threading
import time

ROOT = Path(os.environ.get("SVC_NAS_ROOT", "/data/NAS")).resolve()
TRASH_NAME = "._svc_trash"
MAX_ENTRIES = 1000
_lock = threading.RLock()
_cleanup_state = {"state": "idle", "jobId": None, "total": 0, "removed": 0, "failed": 0, "error": None}


def _cleanup_payload():
    with _lock:
        if _cleanup_state["state"] == "idle":
            return None
        return dict(_cleanup_state)


def _run_trash_cleanup(job_id, children):
    removed = failed = 0
    error = None
    for child in children:
        try:
            if child.is_symlink() or not child.is_dir():
                child.unlink()
            else:
                shutil.rmtree(child)
            removed += 1
        except FileNotFoundError:
            removed += 1
        except Exception as exc:
            failed += 1
            error = type(exc).__name__
        with _lock:
            if _cleanup_state.get("jobId") == job_id:
                _cleanup_state.update(removed=removed, failed=failed, error=error)
    with _lock:
        if _cleanup_state.get("jobId") == job_id:
            _cleanup_state.update(state="failed" if failed else "done", error=error)


def _mounted_root():
    if not ROOT.is_dir() or not os.path.ismount(ROOT):
        raise OSError("NAS mount is unavailable")
    return ROOT


def _parts(value):
    if not isinstance(value, str) or len(value) > 2048 or "\\" in value or "\x00" in value:
        raise ValueError("invalid path")
    path = PurePosixPath(value)
    parts = tuple(part for part in path.parts if part not in ("", "/"))
    if any(part in (".", "..") or len(part) > 255 or "/" in part for part in parts):
        raise ValueError("invalid path")
    return parts


def _target(value="", *, allow_root=True):
    root = _mounted_root()
    parts = _parts(value)
    if not allow_root and not parts:
        raise ValueError("root operation is not allowed")
    current = root
    for part in parts:
        current = current / part
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise ValueError("symbolic links are not supported")
    resolved = current.resolve(strict=True)
    if not resolved.is_relative_to(root):
        raise ValueError("path outside NAS root")
    return resolved


def _public_entry(path):
    info = path.stat(follow_symlinks=False)
    is_dir = stat.S_ISDIR(info.st_mode)
    return {
        "name": path.name,
        "kind": "directory" if is_dir else "file",
        "size": None if is_dir else info.st_size,
        "modified": int(info.st_mtime),
        "mime": None if is_dir else (mimetypes.guess_type(path.name)[0] or "application/octet-stream"),
    }


def _trash_dir(*, create=False):
    root = _mounted_root()
    trash = root / TRASH_NAME
    if os.path.lexists(trash):
        info = trash.lstat()
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
            raise OSError("trash is unavailable")
        return trash
    if not create:
        return None
    trash.mkdir(mode=0o700)
    return trash


def _trash_target(relative=""):
    trash = _trash_dir()
    if trash is None:
        return None
    parts = _parts(relative)
    current = trash
    for part in parts:
        current = current / part
        info = current.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise ValueError("symbolic links are not supported")
    resolved = current.resolve(strict=True)
    if not resolved.is_relative_to(trash):
        raise ValueError("path outside trash")
    return resolved


def _disk_payload():
    disk = shutil.disk_usage(ROOT)
    return {"total": disk.total, "used": disk.used, "free": disk.free,
            "percent": round(disk.used * 100 / disk.total, 1) if disk.total else 0}


def listing(relative=""):
    try:
        if TRASH_NAME in _parts(relative):
            raise ValueError("trash is a separate view")
        current = _target(relative)
        if not current.is_dir():
            return 400, {"ok": False, "code": "not_directory"}
        disk = _disk_payload()
        with os.scandir(current) as iterator:
            entries = []
            for item in iterator:
                if item.name.startswith(".") or item.name == TRASH_NAME:
                    continue
                if len(entries) >= MAX_ENTRIES:
                    break
                try:
                    if item.is_symlink():
                        continue
                    entries.append(_public_entry(Path(item.path)))
                except OSError:
                    continue
        entries.sort(key=lambda row: (row["kind"] != "directory", row["name"].casefold()))
        return 200, {
            "ok": True,
            "root": str(ROOT),
            "path": "/".join(_parts(relative)),
            "entries": entries,
            "truncated": len(entries) >= MAX_ENTRIES,
            "disk": disk,
            "sampledAt": int(time.time()),
        }
    except FileNotFoundError:
        return 404, {"ok": False, "code": "not_found"}
    except (OSError, ValueError):
        return 503, {"ok": False, "code": "nas_unavailable"}


def trash_listing(relative=""):
    try:
        current = _trash_target(relative)
        if current is None:
            return 200, {"ok": True, "path": "/".join(_parts(relative)), "entries": [],
                         "disk": _disk_payload(), "sampledAt": int(time.time())}
        if not current.is_dir():
            return 400, {"ok": False, "code": "not_directory"}
        entries = []
        with os.scandir(current) as iterator:
            for item in iterator:
                if len(entries) >= MAX_ENTRIES:
                    break
                try:
                    if item.is_symlink():
                        continue
                    entries.append(_public_entry(Path(item.path)))
                except OSError:
                    continue
        entries.sort(key=lambda row: (row["kind"] != "directory", row["name"].casefold()))
        return 200, {"ok": True, "path": "/".join(_parts(relative)), "entries": entries,
                     "disk": _disk_payload(), "sampledAt": int(time.time())}
    except FileNotFoundError:
        return 404, {"ok": False, "code": "not_found"}
    except (OSError, ValueError):
        return 503, {"ok": False, "code": "nas_unavailable"}


def download(relative, *, trash=False):
    try:
        if not trash and TRASH_NAME in _parts(relative):
            raise ValueError("trash is a separate view")
        path = _trash_target(relative) if trash else _target(relative, allow_root=False)
        if path is None:
            return 404, None
        if not path.is_file():
            return 400, None
        return 200, path
    except FileNotFoundError:
        return 404, None
    except (OSError, ValueError):
        return 400, None


def _safe_name(value):
    if not isinstance(value, str) or not value or value in (".", "..") or len(value) > 255:
        return False
    return not any(ch in value for ch in ("/", "\\", "\x00")) and not value.startswith(".")


def action(body):
    if not isinstance(body, dict):
        return 400, {"ok": False, "code": "bad_request"}
    operation = body.get("action")
    try:
        with _lock:
            result = {"ok": True}
            if operation == "mkdir":
                if TRASH_NAME in _parts(body.get("path", "")):
                    return 400, {"ok": False, "code": "invalid_path"}
                parent = _target(body.get("path", ""))
                name = body.get("name")
                if not parent.is_dir() or not _safe_name(name):
                    return 400, {"ok": False, "code": "invalid_name"}
                target = parent / name
                if os.path.lexists(target):
                    return 409, {"ok": False, "code": "already_exists"}
                target.mkdir()
            elif operation == "rename":
                if TRASH_NAME in _parts(body.get("path", "")):
                    return 400, {"ok": False, "code": "invalid_path"}
                source = _target(body.get("path", ""), allow_root=False)
                name = body.get("name")
                if not _safe_name(name) or source.name == TRASH_NAME:
                    return 400, {"ok": False, "code": "invalid_name"}
                target = source.parent / name
                if os.path.lexists(target):
                    return 409, {"ok": False, "code": "already_exists"}
                source.rename(target)
            elif operation == "empty_trash":
                if body.get("confirm") is not True:
                    return 400, {"ok": False, "code": "confirmation_required"}
                if _cleanup_state["state"] == "running":
                    return 409, {"ok": False, "code": "cleanup_in_progress", "cleanup": _cleanup_payload()}
                trash = _trash_dir()
                children = []
                if trash is not None:
                    with os.scandir(trash) as iterator:
                        children = [Path(item.path) for item in iterator]
                if not children:
                    result["removed"] = 0
                else:
                    job_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
                    _cleanup_state.update(state="running", jobId=job_id, total=len(children), removed=0, failed=0, error=None)
                    threading.Thread(target=_run_trash_cleanup, args=(job_id, children), daemon=True, name="nas-trash-cleanup").start()
                    return 202, {"ok": True, "state": "running", "cleanup": _cleanup_payload()}
            elif operation == "trash":
                source = _target(body.get("path", ""), allow_root=False)
                if source.name == TRASH_NAME or TRASH_NAME in source.relative_to(ROOT).parts:
                    return 400, {"ok": False, "code": "invalid_path"}
                if body.get("confirm") is not True:
                    return 400, {"ok": False, "code": "confirmation_required"}
                trash = _trash_dir(create=True)
                stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
                target = trash / f"{stamp}-{source.name}"
                suffix = 1
                while os.path.lexists(target):
                    target = trash / f"{stamp}-{suffix}-{source.name}"
                    suffix += 1
                source.rename(target)
            else:
                return 400, {"ok": False, "code": "invalid_action"}
        return 200, result
    except FileNotFoundError:
        return 404, {"ok": False, "code": "not_found"}
    except FileExistsError:
        return 409, {"ok": False, "code": "already_exists"}
    except (OSError, ValueError):
        return 503, {"ok": False, "code": "nas_unavailable"}


def cleanup_status():
    return 200, {"ok": True, "cleanup": _cleanup_payload()}


def upload(relative, name, stream, length):
    if type(length) is not int or length < 0 or length > 5 * 1024**3 or not _safe_name(name):
        return 400, {"ok": False, "code": "invalid_upload"}
    target = None
    completed = False
    try:
        if TRASH_NAME in _parts(relative):
            return 400, {"ok": False, "code": "invalid_path"}
        parent = _target(relative)
        if not parent.is_dir():
            return 400, {"ok": False, "code": "not_directory"}
        target = parent / name
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o664)
        written = 0
        with os.fdopen(fd, "wb") as output:
            while written < length:
                chunk = stream.read(min(1024 * 1024, length - written))
                if not chunk:
                    raise OSError("incomplete upload")
                output.write(chunk)
                written += len(chunk)
            output.flush()
            os.fsync(output.fileno())
        completed = True
        return 200, {"ok": True, "size": written}
    except FileExistsError:
        return 409, {"ok": False, "code": "already_exists"}
    except FileNotFoundError:
        return 404, {"ok": False, "code": "not_found"}
    except (OSError, ValueError):
        if target is not None and not completed:
            try:
                target.unlink()
            except OSError:
                pass
        return 503, {"ok": False, "code": "upload_failed"}
