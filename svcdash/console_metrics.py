"""Read-only Linux resource snapshot, also executable on the enrolled remote."""
import json
import os
import platform
import shutil
import time
from pathlib import Path


def _cpu_ticks():
    values = list(map(int, Path('/proc/stat').read_text().splitlines()[0].split()[1:9]))
    return sum(values), values[3] + values[4]


def snapshot():
    before, idle_before = _cpu_ticks()
    time.sleep(0.25)
    after, idle_after = _cpu_ticks()
    elapsed = after - before
    cpu = round(100 * max(0, min(1, 1 - (idle_after - idle_before) / elapsed)), 1) if elapsed > 0 else None
    mem = {}
    for line in Path('/proc/meminfo').read_text().splitlines():
        key, value = line.split(':', 1)
        if key in ('MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree'):
            mem[key] = int(value.split()[0]) * 1024
    disk = shutil.disk_usage('/')
    return {'ok': True, 'sampledAt': time.time(), 'kernel': platform.release(),
            'cpu': {'percent': cpu, 'threads': os.cpu_count(), 'load': os.getloadavg()[0]},
            'memory': {'total': mem['MemTotal'], 'available': mem['MemAvailable']},
            'swap': {'total': mem['SwapTotal'], 'available': mem['SwapFree']},
            'disk': {'total': disk.total, 'available': disk.free, 'used': disk.used}}


if __name__ == '__main__':
    print(json.dumps(snapshot()))
