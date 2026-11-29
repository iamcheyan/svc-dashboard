"""Read-only macOS snapshot, run on the enrolled device over SSH."""
import json
import os
import re
import subprocess
import time


def run(*args):
    return subprocess.check_output(args, text=True, timeout=4, env={**os.environ, 'LC_ALL': 'C'})


def snapshot():
    cpu = run('/usr/bin/top', '-l', '2', '-s', '1', '-n', '0')
    idle = float(re.findall(r'CPU usage:.*?([\d.]+)% idle', cpu)[-1])
    total = int(run('/usr/sbin/sysctl', '-n', 'hw.memsize'))
    vm = run('/usr/bin/vm_stat')
    page_size = int(re.search(r'page size of (\d+) bytes', vm)[1])
    pages = dict(re.findall(r'^Pages ([a-z ]+):\s*(\d+)\.', vm, re.M))
    # Reclaimable page estimate; do not add purgeable pages again.
    available = sum(int(pages[key]) for key in ('free', 'inactive', 'speculative')) * page_size
    disk = os.statvfs('/System/Volumes/Data')
    size = disk.f_blocks * disk.f_frsize
    free = disk.f_bavail * disk.f_frsize
    swap = run('/usr/sbin/sysctl', '-n', 'vm.swapusage')
    def swap_bytes(key):
        value, unit = re.search(rf'\b{key}\s*=\s*([\d.]+)([KMGTP])', swap).groups()
        return int(float(value) * 1024 ** ('KMGTP'.index(unit) + 1))
    return {'ok': True, 'kernel': run('/usr/bin/sw_vers', '-productVersion').strip(),
            'sampledAt': time.time(),
            'cpu': {'percent': round(max(0, min(100, 100 - idle)), 1), 'threads': os.cpu_count(), 'load': os.getloadavg()[0]},
            'memory': {'total': total, 'available': min(total, available)},
            'disk': {'total': size, 'available': free, 'used': max(0, size - free), 'label': 'APFS · Data'},
            'swap': {'total': swap_bytes('total'), 'available': swap_bytes('free')}}


if __name__ == '__main__':
    print(json.dumps(snapshot()))
