"""Private preview of the local desktop, including the PVE X11 session."""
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


def image_tool(name):
    """Use the system package, or this unprivileged account's local install."""
    if name not in ('convert', 'identify'):
        raise ValueError('unsupported image tool')
    system = f'/usr/bin/{name}'
    if os.geteuid() != 0 and not os.access(system, os.X_OK):
        return str(SERVICE_HOME / '.local/bin' / name)
    return system


def preview():
    global _cached
    host = socket.gethostname().split('.')[0]
    if host not in ('debian', 'pve') or not _lock.acquire(blocking=False):
        return None
    try:
        now = time.monotonic()
        if now - _cached[0] < 5:
            return _cached[1]
        try:
            if host == 'pve':
                # Same fixed X11 session as the PVE TailRemote service.
                argv = ['/usr/bin/env', 'DISPLAY=:10', f'XAUTHORITY={SERVICE_HOME / ".Xauthority"}',
                        '/usr/bin/scrot', '--format', 'jpg', '-q', '60', '-o', '/dev/stdout']
            else:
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
        result = subprocess.run([image_tool('convert'), 'jpeg:-', '-auto-orient', '-strip',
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
