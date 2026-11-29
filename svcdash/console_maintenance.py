"""Local, fixed-scope maintenance. Pi can explain metrics, never execute actions."""
import json
import os
from pathlib import Path
import subprocess
import threading
import time

from . import console_metrics
from .config import SERVICE_HOME

SERVICE_USER = os.environ.get('SVC_USER') or SERVICE_HOME.name
_PI = str(SERVICE_HOME / '.local/bin/pi')
_APT = '/usr/bin/apt-get'
_CACHE = Path('/var/cache/apt/archives')
_lock = threading.Lock()
_last_advice = 0.0
_LANG = {'zh': 'Simplified Chinese', 'en': 'English', 'ja': 'Japanese'}


def _cache_size():
    return sum(p.lstat().st_size for p in _CACHE.glob('*.deb') if p.is_file() and not p.is_symlink())


def run(body, lang):
    global _last_advice
    action = body.get('action')
    if action not in ('memory', 'disk', 'apt_clean'):
        return 400, {'ok': False, 'code': 'invalid_maintenance'}
    if action == 'apt_clean' and body.get('confirm') is not True:
        return 400, {'ok': False, 'code': 'maintenance_confirmation'}
    if not _lock.acquire(blocking=False):
        return 409, {'ok': False, 'code': 'maintenance_busy'}
    try:
        if action == 'apt_clean':
            before = _cache_size()
            if before:
                subprocess.run([_APT, '-o', 'Dir::Cache::archives=/var/cache/apt/archives/', 'clean'],
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=15, check=True)
            return 200, {'ok': True, 'removedBytes': max(0, before - _cache_size())}
        data = console_metrics.snapshot()
        facts = {key: data[key] for key in (('memory', 'swap') if action == 'memory' else ('disk',))}
        if action == 'disk':
            facts['aptCacheBytes'] = _cache_size() if os.access(_APT, os.X_OK) else 0
        summary = {'ok': True, 'facts': facts, 'advice': None}
        # Global rate limit across sessions; still return real measurements if Pi is busy or down.
        now = time.monotonic()
        if _last_advice and now - _last_advice < 10:
            return 200, dict(summary, adviceCode='maintenance_busy')
        _last_advice = now
        prompt = (f"In {_LANG.get(lang, 'English')}, give at most three short plain-text sentences about Debian {action} maintenance. "
                  "Use only these aggregate measurements (bytes). Do not invent processes or paths, give shell commands, "
                  "or claim any action was taken. Linux reclaims page cache itself; suggest only reversible steps. "
                  "If appropriate, mention that an explicitly confirmed APT cache cleanup does not remove installed packages. "
                  + json.dumps(facts, separators=(',', ':')))
        try:
            argv = [_PI, '--no-tools', '--no-mcp', '--no-extensions', '--no-skills',
                    '--no-prompt-templates', '--no-themes', '--no-session', '-p', prompt]
            if os.geteuid() == 0:
                argv = ['/usr/sbin/runuser', '-u', SERVICE_USER, '--', *argv]
            proc = subprocess.run(argv, cwd='/', env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8'},
                                  stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  text=True, errors='replace', timeout=40, check=True)
            summary['advice'] = proc.stdout.strip()[:1600] or None
        except (OSError, subprocess.SubprocessError):
            pass
        if not summary['advice']:
            summary['adviceCode'] = 'maintenance_pi_unavailable'
        return 200, summary
    except (OSError, ValueError, KeyError, IndexError, subprocess.SubprocessError):
        return 503, {'ok': False, 'code': 'maintenance_failed'}
    finally:
        _lock.release()
