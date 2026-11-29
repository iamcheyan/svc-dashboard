"""Fixed, read-only tool inventory, runnable on supported hosts without dependencies."""
import json
import os
import platform
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys

HOME = Path.home()
MAC = sys.platform == 'darwin'


def output(*args):
    try:
        return subprocess.check_output(args, text=True, errors='replace', timeout=1.5,
                                       stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.SubprocessError):
        return ''


def version(text):
    match = re.search(r'(?<![\w.])v?(\d+\.\d+[\w.+-]*)', text)
    return match.group(1) if match else None


def package(name):
    state = output('dpkg-query', '-W', '-f=${Status} ${Version}', name) if shutil.which('dpkg-query') else ''
    return state[len('install ok installed '):] if state.startswith('install ok installed ') else ''


def main():
    os.environ['PATH'] = ':'.join(map(str, [HOME / '.local/bin', '/run/current-system/sw/bin', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']))
    runtime = f'/run/user/{os.getuid()}'
    if not MAC and os.path.isdir(runtime):
        os.environ.setdefault('XDG_RUNTIME_DIR', runtime)
    procs = output('ps', '-axo', 'comm=').splitlines()
    names = {Path(p.strip()).name.lower() for p in procs}
    rows = []
    units = {'cindy': ('cindy-desktop', 'cindy-host'), 'magpie': ('magpie',),
             'hermes': ('hermes-gateway', 'hermes-serve'), 'orca': ('orca-desktop',), 'svc': ('svc-dashboard',)}
    unit_names = [n + '.service' for nameset in units.values() for n in nameset]
    unit_states = {}
    if not MAC and shutil.which('systemctl'):
        for scope in ((), ('--user',)):
            info = output('systemctl', *scope, 'list-units', '--all', '--no-legend', '--plain', *unit_names)
            for line in info.splitlines():
                parts = line.lstrip('● ').split()
                if len(parts) >= 3 and parts[1] == 'loaded':
                    unit_states.setdefault(parts[0], set()).add(parts[2])
            installed = output('systemctl', *scope, 'list-unit-files', '--no-legend', '--plain', *unit_names)
            for line in installed.splitlines():
                name = line.split()[0] if line.split() else ''
                if name in unit_names:
                    unit_states.setdefault(name, {'inactive'})
    for tool in ('cindy', 'magpie', 'hermes', 'orca', 'svc', 'tmux', 'kitty'):
        app = {'cindy':'Cindy', 'magpie':'Magpie', 'orca':'Orca', 'kitty':'kitty'}.get(tool)
        bundle = next((d / (app + '.app') for d in (Path('/Applications'), HOME / 'Applications')
                       if app and (d / (app + '.app') / 'Contents' / 'MacOS').is_dir()), None) if MAC else None
        binary = shutil.which(tool)
        v = None
        if tool == 'orca' and Path('/opt/Orca/resources/app.asar').exists():
            v = version(package('orca-ide'))
        elif tool == 'orca' and not MAC and binary and not re.search(r'/nix/store/[^/]+-orca-\d', os.path.realpath(binary)):
            binary = None  # Debian's orca package is the screen reader, not the IDE.
        if bundle:
            try:
                with (bundle / 'Contents/Info.plist').open('rb') as f:
                    v = version(str(plistlib.load(f).get('CFBundleShortVersionString', '')))
            except (OSError, ValueError, plistlib.InvalidFileException):
                pass
        if not v and binary:
            if tool in ('tmux', 'kitty', 'magpie'):
                v = version(output(binary, '-V' if tool == 'tmux' else '--version'))
            elif tool == 'hermes':
                root = next((p for p in (HOME / '.hermes/hermes-agent', HOME / '.local/share/hermes-agent') if (p / '.git').exists()), None)
                if root:
                    v = version(output('git', '-C', str(root), 'describe', '--tags', '--match', 'v[0-9]*'))
            else:
                path = os.path.realpath(binary)
                nix = re.match(r'^/nix/store/[^-]+-(?:cindy|orca)-(\d+\.\d+[\w.+]*)(?:[-/]|$)', path)
                v = nix.group(1) if nix else version(package(tool))
                if tool == 'cindy' and not MAC and not v:
                    for pid in output('pgrep', '-x', 'Cindy').splitlines():
                        try:
                            executable = os.readlink(f'/proc/{int(pid)}/exe')
                        except (OSError, ValueError):
                            continue
                        match = re.search(r'/(?:releases/|[^/]+-cindy-)(\d+\.\d+\.\d+)', executable)
                        if match:
                            v = match.group(1)
                            break
        services = [{'name': n, 'state': 'running' if 'active' in states else 'failed' if 'failed' in states else 'stopped'}
                    for n in units.get(tool, ()) if (states := unit_states.get(n + '.service'))]
        states = set().union(*(unit_states.get(n+'.service', set()) for n in units.get(tool, ())))
        running = ('active' in states or tool in names or (tool == 'tmux' and 'tmux: server' in names)
                   or (tool == 'orca' and 'orca-ide' in names))
        if tool == 'svc':
            running = running or len(sys.argv) > 1
            installed = bool(states or running)
            if len(sys.argv) > 1:
                v = version(sys.argv[1])
        else:
            installed = bool(binary or bundle or states or v or running)
        if installed:
            rows.append({'tool': tool, 'version': v, 'state': 'running' if running else 'failed' if 'failed' in states else 'stopped', 'services': services})
    print(json.dumps({'tools': rows,
                      'osVersion': platform.mac_ver()[0] if MAC else platform.release(),
                      'clientVersion': version(output('tailscale', 'version').split('\n', 1)[0])}))


if __name__ == '__main__':
    main()
