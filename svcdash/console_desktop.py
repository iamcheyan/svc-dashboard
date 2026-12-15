"""Private preview of the enrolled Debian VM's existing local desktop."""
import os
import socket
import subprocess
import threading
import time
from urllib.parse import urlencode
from .config import SERVICE_HOME

SERVICE_USER = os.environ.get('SVC_USER') or SERVICE_HOME.name
_lock = threading.Lock()
_cached = (0, None)


def preview():
    global _cached
    if socket.gethostname().split('.')[0] != 'debian' or not _lock.acquire(blocking=False):
        return None
    try:
        now = time.monotonic()
        if now - _cached[0] < 5:
            return _cached[1]
        try:
            # Fixed loopback service for the existing :10 desktop, never a client-supplied target.
            with socket.create_connection(('127.0.0.1', 5900), timeout=1) as vnc:
                greeting = vnc.makefile('rb').readline(12)
                if not greeting.startswith(b'RFB '):
                    raise ValueError('Not a VNC listener')
            argv = ['/usr/bin/env', 'DISPLAY=:10', f'XAUTHORITY={SERVICE_HOME / ".Xauthority"}',
                    '/usr/bin/import', '-window', 'root', '-resize', '800x450>', '-quality', '72', 'jpeg:-']
            if os.geteuid() == 0:
                argv = ['/usr/sbin/runuser', '-u', SERVICE_USER, '--', *argv]
            result = subprocess.run(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.DEVNULL, timeout=4, check=True).stdout
            image = result if result.startswith(b'\xff\xd8') and len(result) <= 512000 else None
        except (OSError, ValueError, subprocess.SubprocessError):
            image = None
        _cached = (now, image)
        return image
    finally:
        _lock.release()


def blurred_preview():
    """Discard desktop detail server-side before returning any preview bytes."""
    image = preview()
    if not image:
        return None
    try:
        result = subprocess.run(['/usr/bin/convert', 'jpeg:-', '-auto-orient', '-strip',
                                 '-resize', '16x9!', '-filter', 'point', '-resize', '640x360!',
                                 '-blur', '0x12', '-quality', '65', 'jpeg:-'],
                                input=image, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=4, check=True).stdout
        return result if result.startswith(b'\xff\xd8') and len(result) <= 512000 else None
    except (OSError, subprocess.SubprocessError):
        return None


def novnc_url():
    from .pve import PVE_URL, PVE_NODE
    return PVE_URL + '/?' + urlencode({'console': 'kvm', 'novnc': 1, 'vmid': 103, 'node': PVE_NODE, 'resize': 'scale'})
