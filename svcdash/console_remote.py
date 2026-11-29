"""Explicitly enrolled SSH read transport; no arbitrary target or shell input."""
import json
import os
import subprocess
from pathlib import Path
from svcdash.config import SERVICE_HOME

SERVICE_USER = os.environ.get('SVC_USER') or SERVICE_HOME.name
NODE = 'ni4KV7s8JY11CNTRL'
DNS = 'hx90.tailb4776a.ts.net'
_SCRIPT = '''import json,os,shutil,subprocess,urllib.request
result={"platform":"nixos","components":{}}
for name in ("cindy","hermes"):
 path=shutil.which(name)
 if not path and name=="hermes":
  candidate=os.path.expanduser("~/.local/bin/hermes")
  path=candidate if os.path.isfile(candidate) else None
 version=None
 if path and name=="cindy":
  resolved=os.path.realpath(path)
  version="NixOS managed"
 result["components"][name]={"installed":bool(path),"version":version}
try:
 opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
 with opener.open("http://127.0.0.1:11434/api/tags",timeout=2) as r: tags=json.load(r)
 with opener.open("http://127.0.0.1:11434/api/ps",timeout=2) as r: resident=json.load(r)
 loaded={m.get("name"):m for m in resident.get("models",[])}
 result["ollama"]={"ok":True,"canUnload":False,"models":[{"name":m.get("name"),"size":m.get("size"),"loaded":m.get("name") in loaded,"vram":loaded.get(m.get("name"),{}).get("size_vram"),"expiresAt":loaded.get(m.get("name"),{}).get("expires_at")} for m in tags.get("models",[])]}
except Exception: result["ollama"]={"ok":False,"code":"ollama_unavailable"}
print(json.dumps(result))
'''


def _read_script(script, args=(), *, mac=False):
    host, python = ('macbook-m1-max', '/opt/homebrew/bin/python3') if mac else ('hx90', '/run/current-system/sw/bin/python3')
    argv = ['/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
            '-o', 'ConnectTimeout=4', '-o', 'ForwardAgent=no', host, python, '-']
    if os.geteuid() == 0:
        argv = ['/usr/sbin/runuser', '-u', SERVICE_USER, '--', *argv]
    proc = subprocess.run(argv + list(args), input=script, capture_output=True, text=True, timeout=9)
    if proc.returncode or len(proc.stdout) > 1024 * 1024:
        raise ValueError
    data = json.loads(proc.stdout)
    if not isinstance(data, dict):
        raise ValueError
    return data


_SERVICES_SCRIPT = '''import json,os,subprocess
try:
 out=subprocess.check_output(['ss','-H','-ltnp'],text=True,stderr=subprocess.DEVNULL,timeout=5)
except Exception: out=''
rows=[]
for line in out.splitlines():
 parts=line.split(); local=parts[3] if len(parts)>3 else ''
 port=local.rsplit(':',1)[-1]
 if not port.isdigit(): continue
 process=parts[-1] if parts and 'users:' in parts[-1] else ''
 rows.append({'port':int(port),'address':local.rsplit(':',1)[0],'process':process[:160],'kind':'listening'})
print(json.dumps({'ok':True,'services':rows}))
'''


def mac_view(view):
    if view not in ('services', 'manage', 'network', 'cron', 'logs', 'ollama', 'cindy', 'hermes'):
        return 400, {'ok': False, 'code': 'invalid_view'}
    try:
        data = _read_script(Path(__file__).with_name('console_mac.py').read_text(), (view,), mac=True)
        return (200 if data.get('ok') is True else 503), data
    except (OSError, ValueError, subprocess.SubprocessError):
        return 503, {'ok': False, 'code': 'device_unreachable'}


def inspect(view):
    if view not in ('manage', 'network', 'cron'):
        return 400, {'ok': False, 'code': 'invalid_view'}
    try:
        data = _read_script(Path(__file__).with_name('console_inspect.py').read_text(), (view,))
        return (200 if data.get('ok') else 503), data
    except (OSError, ValueError, subprocess.SubprocessError):
        return 503, {'ok': False, 'code': 'device_unreachable'}


def logs():
    try:
        data = _read_script(Path(__file__).with_name('systemlog.py').read_text())
        if data.get('ok') is True:
            return 200, data
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return 503, {'ok': False, 'code': 'logs_unavailable'}


def services():
    try:
        return 200, _read_script(_SERVICES_SCRIPT)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 503, {'ok': False, 'code': 'device_unreachable'}


def metrics(*, mac=False):
    try:
        filename = 'console_mac_metrics.py' if mac else 'console_metrics.py'
        return 200, _read_script(Path(__file__).with_name(filename).read_text(), mac=mac)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 503, {'ok': False, 'code': 'device_unreachable'}


def read(component):
    try:
        data = _read_script(_SCRIPT)
        if component == 'ollama':
            payload = data['ollama']
            return (200 if payload.get('ok') else 503), payload
        installed = data['components'][component]
        return 200, {'ok': True, 'installed': installed['version'] if installed['installed'] else None,
                     'available': None, 'source': 'NixOS', 'canUpdate': False, 'job': None,
                     'reasonCode': 'nixos_managed' if installed['installed'] else 'component_absent',
                     'reason': 'Managed by the device NixOS configuration; do not use Debian package updates.' if installed['installed'] else 'Component not installed on this device.'}
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        return 503, {'ok': False, 'code': 'device_unreachable'}
