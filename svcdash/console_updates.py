"""Private console updater. Only fixed, independently verified release routes are allowed."""

import contextlib
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import signal
import stat
import subprocess
import sys
import tempfile
import time
from svcdash.config import SERVICE_HOME

_ACCOUNT = os.environ.get("SVC_USER") or SERVICE_HOME.name
_GIT = "/usr/bin/git"
_DPKG_QUERY = "/usr/bin/dpkg-query"
_CURL = "/usr/bin/curl"
_CINDY_BASE = "https://hotfix.cindy.app/cindy/"
_HERMES_REMOTE = "https://github.com/NousResearch/hermes-agent"
_HERMES_API = "https://api.github.com/repos/NousResearch/hermes-agent"
_GIT_USER, _GIT_HOST = "git", "github.com"
_ORIGINS = {base + tail for base in (
    _HERMES_REMOTE, f"{_GIT_USER}@{_GIT_HOST}:NousResearch/hermes-agent",
    f"ssh://{_GIT_USER}@{_GIT_HOST}/NousResearch/hermes-agent",
) for tail in ("", ".git")}
_SOURCES = {"cindy": "cindy-manifest", "hermes": "hermes-stable"}
_UNITS = {
    "cindy": ("cindy-desktop.service", "cindy-host.service", "cindy-lan-proxy.service"),
    "hermes": ("hermes-gateway.service", "hermes-serve.service"),
}
_TRIPLE = r"(?:0|[1-9][0-9]{0,2})\.(?:0|[1-9][0-9]{0,5})\.(?:0|[1-9][0-9]{0,5})"
_DEB_VERSION = r"[0-9][0-9A-Za-z.+:~-]{0,95}"
_SHA = r"[0-9a-f]{40}"
_MAX_DEB = 512 * 1024 * 1024
_CHECK_TTL = 10 * 60
_STATE_DIR = Path("/var/lib/svc-dashboard-updates")
_ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C.UTF-8"}
_GIT_ENV = {"GIT_OPTIONAL_LOCKS": "0", "GIT_NO_LAZY_FETCH": "1", "GIT_NO_REPLACE_OBJECTS": "1",
            "GIT_TERMINAL_PROMPT": "0", "GIT_PAGER": "cat"}


class Blocked(Exception):
    def __init__(self, code, reason):
        super().__init__(reason)
        self.code = code


@dataclass(frozen=True)
class Offer:
    installed: str | None = None
    available: str | None = None
    identity: tuple = ()
    reason: str | None = None
    reasonCode: str | None = None

    def blocked(self, code, reason):
        return replace(self, reason=reason, reasonCode=code)


def _run(argv, *, env=None, cwd="/", timeout=8, quiet=False):
    """Do not log argv/errors. Kill the command group (not just its wrapper) on timeout."""
    with subprocess.Popen(
        argv, cwd=cwd, env={**_ENV, **(env or {})}, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL if quiet else subprocess.PIPE, stderr=subprocess.DEVNULL,
        start_new_session=True, text=True, encoding="utf-8", errors="replace",
    ) as proc:
        try:
            out, _ = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
            proc.wait(timeout=5)
            raise Blocked("timeout", "An update command timed out.") from None
        return proc.returncode, out or ""


def _account():
    try:
        user = pwd.getpwnam(_ACCOUNT)
    except KeyError:
        raise Blocked("user_unavailable", "The required service account is unavailable.") from None
    if user.pw_uid == 0 or os.geteuid() not in (0, user.pw_uid):
        raise Blocked("user_unavailable", "The required unprivileged service account cannot be used.")
    return user


def _root():
    return Path(_account().pw_dir) / ".hermes/hermes-agent"


def _as_user(argv, *, env=None, **kwargs):
    user = _account()
    runtime = f"/run/user/{user.pw_uid}"
    account_env = {
        "HOME": user.pw_dir, "USER": user.pw_name, "LOGNAME": user.pw_name,
        "PATH": f"{user.pw_dir}/.local/bin:{_ENV['PATH']}",
        "XDG_RUNTIME_DIR": runtime, "DBUS_SESSION_BUS_ADDRESS": f"unix:path={runtime}/bus",
        **(env or {}),
    }
    if os.geteuid() == 0:
        argv = ["/usr/sbin/runuser", "-u", _ACCOUNT, "--", "/usr/bin/env", "-i",
                "LC_ALL=C.UTF-8", *(f"{k}={v}" for k, v in account_env.items()), *argv]
        return _run(argv, **kwargs)
    return _run(argv, env=account_env, **kwargs)


def _git(*args):
    return _as_user([_GIT, "-C", str(_root()), *args], env=_GIT_ENV)


def _git_value(*args):
    rc, value = _git(*args)
    if rc:
        raise Blocked("git_unverified", "Could not verify the Hermes Git checkout.")
    return value.strip()


def _curl(url, limit, *, output=None, timeout=8):
    # -q as the first argument disables curlrc; deliberately do not follow redirects.
    cmd = [_CURL, "-q", "--silent", "--fail", "--proto", "=https", "--max-time", str(timeout),
           "--max-filesize", str(limit), "--write-out", "\n%{http_code}"]
    if output is not None:
        cmd.extend(("--output", str(output)))
    rc, text = _run([*cmd, "--", url], timeout=timeout + 2)
    data, _, status = text.rpartition("\n")
    if rc or status != "200" or len(data) > limit:
        raise Blocked("source_unavailable", "The official release source could not be verified.")
    return data


def _document(url):
    try:
        data = json.loads(_curl(url, 256 * 1024))
    except ValueError:
        data = None
    if not isinstance(data, dict):
        raise Blocked("invalid_release", "The official release metadata is invalid.")
    return data


def _cindy_installed():
    rc, text = _run([_DPKG_QUERY, "-W", "-f=${db:Status-Abbrev}\t${Version}\t${Architecture}", "cindy"])
    if rc:
        return None, None, None
    cols = text.split("\t")
    if len(cols) != 3 or not re.fullmatch(_DEB_VERSION, cols[1]):
        return None, None, None
    return tuple(cols)


def _installed(component):
    if component == "cindy":
        return _cindy_installed()[1]
    # Do not invoke the launcher for discovery: it can perform startup repair.
    tag = _git_value("describe", "--tags", "--first-parent", "--abbrev=0", "--match", "v[0-9]*", "HEAD")
    return tag if re.fullmatch("v" + _TRIPLE, tag) else None


def _units_active(component):
    active = {}
    for unit in _UNITS[component]:
        rc, value = _as_user(["/usr/bin/systemctl", "--user", "show", "--property=LoadState,ActiveState,MainPID", unit])
        props = dict(line.split("=", 1) for line in value.splitlines() if "=" in line)
        if rc or props.get("LoadState") != "loaded" or props.get("ActiveState") not in ("active", "inactive"):
            raise Blocked("service_unverified", f"Could not verify the state of {unit}.")
        if props["ActiveState"] == "active":
            pid = props.get("MainPID", "")
            if not pid.isdecimal() or int(pid) <= 0:
                raise Blocked("service_unverified", f"Could not verify the process for {unit}.")
            active[unit] = pid
    if _UNITS[component][0] not in active:
        raise Blocked("service_unverified", f"{_UNITS[component][0]} is not active.")
    return active


def _cindy_offer(offer):
    app = _document(_CINDY_BASE + "manifest-linux-x64.json").get("app")
    if not isinstance(app, dict) or not isinstance(app.get("installer"), dict):
        raise Blocked("invalid_release", "The Cindy manifest does not identify a Linux installer.")
    version, artifact = app.get("version"), app["installer"]
    path, digest, size = (artifact.get(k) for k in ("file", "sha256", "size"))
    if (not isinstance(version, str) or not re.fullmatch(_TRIPLE, version)
            or path != f"app/linux-x64/cindy-{version}-amd64.deb"
            or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", digest)
            or type(size) is not int or not 0 < size <= _MAX_DEB):
        raise Blocked("invalid_release", "The Cindy installer path, size, or digest is invalid.")
    offer = replace(offer, available=version, identity=(path, digest.lower(), size))
    flags, installed, arch = _cindy_installed()
    if flags != "ii " or arch != "amd64" or installed != offer.installed:
        return offer.blocked("package_unverified", "Cindy is not a normally installed, unheld amd64 dpkg package.")
    if _run(["/usr/bin/dpkg", "--compare-versions", version, "gt", installed])[0] != 0:
        return offer.blocked("up_to_date", "No newer stable Cindy release is available.")
    if os.geteuid() != 0:
        return offer.blocked("not_privileged", "Cindy requires the system dashboard to install packages.")
    return offer


def _trusted_tree():
    if _git_value("rev-parse", "--show-toplevel") != str(_root()):
        raise Blocked("git_unverified", "Hermes is not the expected Git checkout.")
    for args in (("config", "--get-all", "remote.origin.url"), ("remote", "get-url", "--all", "origin")):
        if _git_value(*args) not in _ORIGINS:
            raise Blocked("untrusted_origin", "The Hermes origin is not the official GitHub repository.")
    if _git_value("remote") != "origin":
        raise Blocked("untrusted_origin", "The Hermes checkout has additional Git remotes.")


def _hermes_head():
    head = _git_value("rev-parse", "--verify", "HEAD^{commit}")
    if not re.fullmatch(_SHA, head):
        raise Blocked("git_unverified", "Could not verify the Hermes checkout commit.")
    return head


def _hermes_clean():
    rc, dirty = _git("-c", "core.fsmonitor=false", "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none")
    if rc:
        raise Blocked("git_unverified", "Could not verify that the Hermes working tree is clean.")
    if dirty:
        raise Blocked("dirty_tree", "Hermes has tracked or untracked local changes; update blocked.")
    rc, index = _git("ls-files", "-v")
    if rc or any(line and (line[0] == "S" or line[0].islower()) for line in index.splitlines()):
        raise Blocked("git_unverified", "The Hermes Git index cannot prove a clean working tree.")


def _hermes_offer(offer):
    _trusted_tree()
    release = _document(_HERMES_API + "/releases/latest")
    tag = release.get("tag_name")
    if (release.get("draft") is not False or release.get("prerelease") is not False
            or not isinstance(tag, str) or not re.fullmatch("v" + _TRIPLE, tag)):
        raise Blocked("invalid_release", "No published stable Hermes release could be verified.")
    ref = f"refs/tags/{tag}"
    rc, rows = _run([_GIT, "-c", "http.followRedirects=false", "ls-remote", "--exit-code",
                     _HERMES_REMOTE + ".git", ref, ref + "^{}"],
                    env={**_GIT_ENV, "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"})
    refs = dict((name, oid) for oid, name in (line.split("\t", 1) for line in rows.splitlines() if "\t" in line))
    commit = refs.get(ref + "^{}", refs.get(ref))
    if rc or not commit or not re.fullmatch(_SHA, commit):
        raise Blocked("invalid_release", "The published Hermes release tag could not be verified.")
    head = _hermes_head()
    offer = replace(offer, available=tag, identity=(commit, head))
    try:
        if not offer.installed:
            raise Blocked("version_unverified", "Could not verify the installed Hermes release.")
        if tuple(map(int, tag[1:].split("."))) <= tuple(map(int, offer.installed[1:].split("."))):
            return offer.blocked("up_to_date", "No newer stable Hermes release is available.")
        _hermes_clean()
    except Blocked as exc:
        return offer.blocked(exc.code, str(exc))
    try:
        # No fetch in a check: compare only against the official GitHub repository.
        compared = _document(_HERMES_API + f"/compare/{head}...{commit}?per_page=1")
        if compared.get("status") != "ahead" or compared.get("behind_by") != 0:
            raise Blocked("not_fast_forward", "The Hermes release is not a verified fast-forward from this checkout.")
        rc, local_tag = _git("rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}")
        if rc not in (0, 1) or (rc == 0 and local_tag.strip() != commit):
            raise Blocked("tag_conflict", "The local Hermes release tag conflicts with the published release.")
    except Blocked as exc:
        return offer.blocked(exc.code, str(exc))
    return offer


def _probe(component):
    offer = Offer()
    try:
        offer = replace(offer, installed=_installed(component))
        offer = {"cindy": _cindy_offer, "hermes": _hermes_offer}[component](offer)
        if offer.reason is None:
            _units_active(component)
    except Blocked as exc:
        return offer.blocked(exc.code, str(exc))
    except (OSError, subprocess.SubprocessError):
        return offer.blocked("route_unverified", "The installed version or update route could not be verified.")
    return offer


def _safe_apt_plan(text, installed, version):
    # In C locale apt's simulation uses Inst/Conf/Remv/Purg for dpkg actions.
    # Require exactly one upgrade and one configure of this package and version.
    actions = [line for line in text.splitlines() if re.match(r"^(Inst|Conf|Remv|Purg)\b", line)]
    package = r"cindy(?::amd64)?"
    version = re.escape(version)
    return (len(actions) == 2 and bool(re.fullmatch(
        rf"Inst {package} \[{re.escape(installed)}\] \({version} [^\n]+\)", actions[0]))
        and bool(re.fullmatch(rf"Conf {package} \({version} [^\n]+\)", actions[1])))


def _apply_cindy(offer):
    if os.geteuid() != 0:
        raise Blocked("not_privileged", "Cindy requires the system dashboard to install packages.")
    path, digest, size = offer.identity
    with tempfile.TemporaryDirectory(prefix="cindy-", dir=_STATE_DIR) as tmp:
        deb = Path(tmp) / "cindy.deb"
        try:
            _curl(_CINDY_BASE + path, size, output=deb, timeout=180)
        except Blocked:
            raise Blocked("download_failed", "Could not download the approved Cindy installer.") from None
        with deb.open("rb") as stream:
            if deb.stat().st_size != size or hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                raise Blocked("invalid_artifact", "The downloaded Cindy installer did not match its size and SHA-256.")
        rc, metadata = _run(["/usr/bin/dpkg-deb", "--show", "--showformat=${Package}\t${Version}\t${Architecture}", str(deb)])
        if rc or metadata.split("\t") != ["cindy", offer.available, "amd64"]:
            raise Blocked("invalid_artifact", "The installer does not contain the approved Cindy package, version and architecture.")
        # Recheck the installed package after the potentially long download. Use APT
        # only to prove there are no dependencies or removals to apply. dpkg gets
        # exactly this verified file, never a second unconstrained APT solve.
        if _cindy_installed() != ("ii ", offer.installed, "amd64"):
            raise Blocked("offer_changed", "The Cindy installation changed; check for updates again.")
        rc, plan = _run(["/usr/bin/apt-get", "--simulate", "--no-remove", "--no-install-recommends",
                         "install", str(deb)], timeout=25)
        if rc or not _safe_apt_plan(plan, offer.installed, offer.available):
            raise Blocked("unsafe_package_plan", "APT could not prove a Cindy-only upgrade without removals or dependency changes.")
        active = _units_active("cindy")
        if _run(["/usr/bin/dpkg", "--no-force-downgrade", "--no-force-hold", "--install", str(deb)],
                env={"DEBIAN_FRONTEND": "noninteractive"}, timeout=300, quiet=True)[0]:
            raise Blocked("install_failed", "The Cindy package upgrade failed; inspect dpkg locally before retrying.")
        if _cindy_installed() != ("ii ", offer.available, "amd64"):
            raise Blocked("version_mismatch", "Cindy did not report the approved installed version after the upgrade.")
        # try-restart does not start units an operator stopped in the meantime.
        if _as_user(["/usr/bin/systemctl", "--user", "try-restart", *active], timeout=60, quiet=True)[0]:
            raise Blocked("service_unverified", "Cindy was upgraded but its active services could not be restarted.")
        _verify_services("cindy", active)


def _verify_services(component, previous):
    current = _units_active(component)
    for unit, pid in previous.items():
        if unit not in current or current[unit] == pid:
            raise Blocked("service_unverified", f"Could not verify {unit} restarted on the updated version.")


def _apply_hermes(offer):
    commit, previous = offer.identity
    active = _units_active("hermes")
    _trusted_tree()
    _hermes_clean()
    if _hermes_head() != previous:
        raise Blocked("offer_changed", "The Hermes checkout changed; check for updates again.")
    user = _account()
    launcher = Path(user.pw_dir) / ".local/bin/hermes"
    backups = _root().parent / "backups"
    previous_archives = {p.name for p in backups.glob("*.zip")}
    # The CLI resolves the moving channel again, after its backup. Only report
    # success if it lands on the exact tag and commit the operator checked.
    rc, _ = _as_user([str(launcher), "update", "--yes", "--backup", "--channel", "stable"],
                     env={**_GIT_ENV, "HERMES_HOME": str(_root().parent),
                          "GIT_SSH_COMMAND": "/usr/bin/ssh -o BatchMode=yes -o StrictHostKeyChecking=yes"},
                     cwd=_root(), timeout=1800, quiet=True)
    head, installed = _hermes_head(), _installed("hermes")
    if head != previous and (head != commit or installed != offer.available):
        raise Blocked("version_changed", "Hermes did not land on the checked release; the stable channel may have moved.")
    if rc:
        raise Blocked("updater_failed", "The Hermes updater did not complete. Inspect Hermes locally before retrying.")
    if head != commit or installed != offer.available:
        raise Blocked("version_mismatch", "Hermes did not install the checked release.")
    if not any(p.name not in previous_archives and p.is_file() and p.stat().st_size > 0 for p in backups.glob("*.zip")):
        raise Blocked("backup_unverified", "Hermes was updated but the native backup could not be verified.")
    _verify_services("hermes", active)


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _state_dir():
    directory = _STATE_DIR if os.geteuid() == 0 else Path.home() / ".local/state/svc-dashboard-updates"
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise OSError("insecure update state directory")
    return directory


@contextlib.contextmanager
def _lock(directory):
    fd = os.open(directory / "lock", os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield None
        else:
            yield fd
    finally:
        # Closing (not LOCK_UN) lets the exec'd worker retain the same lock.
        os.close(fd)


def _load(directory, component):
    try:
        return json.loads((directory / f"{component}.json").read_text())
    except FileNotFoundError:
        return {}


def _save(directory, component, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=directory, prefix=".state-", delete=False) as out:
        path = Path(out.name)
        try:
            json.dump(state, out)
            out.flush()
            os.fsync(out.fileno())
            path.replace(directory / f"{component}.json")
        finally:
            path.unlink(missing_ok=True)


def _job(state=None, code=None, started=None, finished=None):
    return {"state": state or "idle", "code": code, "startedAt": started, "finishedAt": finished}


def _recover(directory, component, state):
    if state.get("job", {}).get("state") == "running":
        state["job"] = _job("failed", "interrupted", state["job"]["startedAt"], _now())
        state["checkedAt"] = None
        state["result"] = "The update worker stopped before verification. Inspect the installation before retrying."
        _save(directory, component, state)


def _fresh(state):
    return isinstance(state.get("checkedAt"), (int, float)) and 0 <= time.time() - state["checkedAt"] < _CHECK_TTL


def _payload(component, state, busy=False):
    offer = state.get("offer", {})
    job = state.get("job") or _job()
    reason = ("An update operation is already in progress." if busy else state.get("result") or offer.get("reason"))
    reason_code = ("busy" if busy else job["code"] if state.get("result") else offer.get("reasonCode"))
    if reason is None and not _fresh(state):
        reason = "Check for updates first."
        reason_code = "check_required"
    return {"ok": True, "installed": offer.get("installed"), "available": offer.get("available"),
            "source": _SOURCES[component], "reason": reason, "reasonCode": reason_code, "job": job,
            "canUpdate": not busy and not reason and bool(offer.get("identity")) and _fresh(state)}


def _error(http, code, reason, payload=None):
    return http, {**(payload or {}), "ok": False, "code": code,
                  "reason": reason, "reasonCode": code, "canUpdate": False}


def _request(component, operation, body=None):
    if not isinstance(component, str) or component not in _SOURCES:
        return _error(404, "unknown_component", "Unknown update component.")
    if operation == "start":
        if (not isinstance(body, dict) or body.get("confirm") is not True
                or not isinstance(body.get("version"), str)
                or not re.fullmatch(("v" if component == "hermes" else "") + _TRIPLE, body["version"])):
            return _error(400, "confirmation_required", "Confirm the exact checked version before updating.")
    try:
        directory = _state_dir()
        with _lock(directory) as fd:
            state = _load(directory, component)
            if fd is None:
                payload = _payload(component, state, busy=True)
                if operation == "status":
                    return 200, payload
                return _error(409, "busy", payload["reason"], payload)
            _recover(directory, component, state)
            if operation == "status":
                offer = state.setdefault("offer", {})
                try:
                    current = _installed(component)
                    if offer.get("installed") != current:
                        state["checkedAt"] = None
                    offer["installed"] = current
                except Blocked as exc:
                    state["checkedAt"] = None
                    offer.update(reason=str(exc), reasonCode=exc.code)
                except (OSError, subprocess.SubprocessError):
                    state["checkedAt"] = None
                    offer.update(reason="The installed version could not be verified.", reasonCode="version_unverified")
                # Auto-check in the background when no fresh check exists yet. This
                # lets the user see the update button immediately without a separate
                # manual "check" step, while still re-probing before execution.
                if not _fresh(state) and state.get("job", {}).get("state") != "running":
                    state.update(offer=asdict(_probe(component)), checkedAt=time.time(), result=None)
                    _save(directory, component, state)
                return 200, _payload(component, state)
            if operation == "check":
                state.update(offer=asdict(_probe(component)), checkedAt=time.time(), result=None)
                _save(directory, component, state)
                return 200, _payload(component, state)
            payload = _payload(component, state)
            if not _fresh(state) or body["version"] != payload["available"]:
                return _error(409, "check_required", "Check again and confirm the exact available version.", payload)
            if not payload["canUpdate"]:
                return _error(409, payload["reasonCode"] or "blocked", payload["reason"], payload)
            fresh = asdict(_probe(component))
            fresh["identity"] = list(fresh["identity"])
            if fresh != state["offer"]:
                state.update(offer=fresh, checkedAt=None, result=None)
                _save(directory, component, state)
                return _error(409, "offer_changed", fresh["reason"] or "The release or installation changed; check again.",
                              _payload(component, state))
            state.update(job=_job("running", started=_now()), checkedAt=None)
            _save(directory, component, state)
            try:
                worker = subprocess.Popen([sys.executable, "-m", "svcdash.console_updates", component, str(fd)],
                                          cwd=Path(__file__).resolve().parent.parent, pass_fds=(fd,),
                                          env=_ENV, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                          stderr=subprocess.DEVNULL, start_new_session=True)
            except OSError:
                state.update(job=_job("failed", "worker_failed", state["job"]["startedAt"], _now()),
                             result="Could not launch the update worker.")
                _save(directory, component, state)
                return _error(503, "worker_failed", state["result"], _payload(component, state))
            # Reap on the normal server lifetime; the inherited lock and state do
            # not depend on this thread or on the HTTP client staying connected.
            import threading
            threading.Thread(target=worker.wait, daemon=True).start()
            return 202, _payload(component, state, busy=True)
    except (OSError, ValueError):
        return _error(503, "state_unavailable", "Update state is unavailable.")


def status(component):
    return _request(component, "status")


def check(component):
    return _request(component, "check")


def start(component, body):
    return _request(component, "start", body)


def _worker(component, lockfd):
    directory = _state_dir()
    # This is an internal entry point; never start a job without the inherited lock.
    if not os.path.samestat(os.fstat(lockfd), (directory / "lock").stat()):
        return
    fcntl.flock(lockfd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.set_inheritable(lockfd, False)
    state = _load(directory, component)
    if state.get("job", {}).get("state") != "running":
        return
    approved = Offer(**state["offer"])
    try:
        fresh = _probe(component)
        if fresh.reason or fresh != replace(approved, identity=tuple(approved.identity)):
            raise Blocked(fresh.reasonCode or "offer_changed", fresh.reason or "The release or installation changed; check again.")
        {"cindy": _apply_cindy, "hermes": _apply_hermes}[component](fresh)
        state.update(job=_job("succeeded", "updated", state["job"]["startedAt"], _now()),
                     result="The approved version is installed and the service checks passed.")
        state["offer"]["installed"] = fresh.available
    except Exception as exc:
        code, reason = ((exc.code, str(exc)) if isinstance(exc, Blocked) else
                        ("worker_failed", "The update could not be completed and verified."))
        state.update(job=_job("failed", code, state["job"]["startedAt"], _now()), result=reason)
        try:
            state["offer"]["installed"] = _installed(component)
        except (Blocked, OSError, subprocess.SubprocessError):
            pass
    _save(directory, component, state)


if __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] in _SOURCES:
    _worker(sys.argv[1], int(sys.argv[2]))
