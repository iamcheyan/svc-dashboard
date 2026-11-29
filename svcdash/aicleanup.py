# aicleanup.py — 一键智能清理: spawn omp agent 按描述词分析并清理本机资源
#
# 设计 (用户拍板): 不写死清理规则, 每次点击都调一个 omp agent, 给它一段固定
# 描述词, 让它像人工一样先调查再动手 (识别孤儿渲染进程/遗留浏览器/陈旧缓存/
# 高 CPU 自旋), 护住 goal 任务与基础服务。
#
# API:
#   aicleanup_start()  -> (ok, msg)  幂等: 已在跑则拒绝
#   aicleanup_status() -> {status, started, pid, elapsed_s, log_tail}
#
# 实现: ThreadingHTTPServer 是多线程的, 直接 threading.Thread + subprocess
# 跑 `omp -p --no-session`, 输出落 /tmp/svcdash-aiclean.log, 状态存模块级。

import os
import subprocess
import threading
from svcdash.i18n import t, DEFAULT_LANG
from svcdash.config import SERVICE_HOME
import time

SERVICE_USER = os.environ.get("SVC_USER") or SERVICE_HOME.name
_OMP = str(SERVICE_HOME / ".bun/bin/omp")
_LOG = "/tmp/svcdash-aiclean.log"
_LOCK = threading.Lock()
_STATE = {"status": "idle", "started": 0.0, "pid": None}
MAX_RUN_S = 900  # 15 分钟兜底, 防止 agent 永挂

# 描述词: 每次点击原样发给 agent。保护集 + 授权集 + 汇报要求。
PROMPT = """你是本机(NAS 服务器, Debian 13)的清理管家, 由 svc-dashboard 一键清理按钮调起。
任务: 把被无关进程/服务/临时文件占用的 CPU、内存、磁盘清出来, 给正在跑的 goal 任务让路。

【绝对保护 — 碰了就是事故】
- Docker 全部容器与 docker daemon (Immich 是生产数据)
- systemd 基础服务: tailscaled, xrdp, ssh*, smbd, earlyoom, low-memory-monitor
- goal 任务: tmux 会话 e5-data / e6-fix 里的 omp 进程, goal_watchdog cron, tmux 会话 zircon
  注意: 保护的是这些会话的 omp 主进程与会话本身; 会话已完成/转录闲置超 1 小时的,
  其下挂的浏览器 daemon/renderer(chrome 等)属残存资源, 可按孤儿回收(不碰 omp 本身)
- svc-dashboard 自己 (dashboard.py / :80)
- /data 下 Immich 相关挂载 (immich/Photos) 与 ~/immich/postgres
- 不重启机器, 不停基础服务, 不删 docker volume

2. 区分: goal 任务的子进程(mapviewer/webclient 等被 goal 正在用的调试服务保留) vs 孤儿(如 mapviewer 预热 worker: 主进程已死或 CPU 满载但服务已重启)
   浏览器归属判定: chrome 进程沿 ppid 向上找到根 omp; 该 omp 所属会话的 jsonl mtime 距今超 1h(会话闲置/已完成) → 其浏览器属残存, 可收; 1h 内活跃 → 正在工作, 保留
3. ~/.cache 下的 magiclab-chrome-* / *-chrome-profile 一次性浏览器 profile
4. /tmp 与 NAS 中 mapviewer 缓存目录的陈旧文件(注意版本 hash 子目录, 只删非活跃代且 mtime 超 12h)
5. 大文件: du 扫 /tmp ~/.cache, 超 100M 的临时产物列入候选

【动手规则】
- 杀进程: 只杀第 2 类孤儿; kill 前在输出里写明 pid/cmdline/理由; kill 后复查
- 删文件: 只删第 3/4 类; 单个 >1G 的目录删除前先 du 确认内容与预期一致
- 每一步动作后立即报告释放了多少 (对比 free -h / df -h)
- 拿不准归属的进程/文件: 跳过并在报告里说明, 不猜

【输出格式】最终回复必须是:
## 清理报告
- 已停止: <pid/进程名, 理由, 释放内存>
- 已删除: <路径, 大小>
- 跳过(拿不准): <项, 原因>
- 资源对比: 清理前/后 free 与 df 摘要
"""


def _rotate_log_if_big():
    """清理工具不能自己造垃圾: 日志 >5MB 轮转(留 .1 一代), 防月级数百 MB。"""
    try:
        if os.path.getsize(_LOG) > 5 * 1024 * 1024:
            os.replace(_LOG, _LOG + ".1")
    except OSError:
        pass


def _work():
    os.makedirs(os.path.dirname(_LOG), exist_ok=True)
    _rotate_log_if_big()
    with open(_LOG, "ab") as f:
        f.write(f"\n===== aiclean start {time.strftime('%F %T')} =====\n".encode())
        f.flush()
        try:
            p = subprocess.Popen(
                [_OMP, "-p", "--no-session", "--auto-approve", PROMPT],
                stdout=f, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                cwd=str(SERVICE_HOME), start_new_session=True,
                env={**os.environ, "HOME": str(SERVICE_HOME),
                     "PATH": str(SERVICE_HOME / ".bun/bin") + ":" + os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin")})
            with _LOCK:
                _STATE["pid"] = p.pid
            rc = p.wait(timeout=MAX_RUN_S)
        except subprocess.TimeoutExpired:
            # start_new_session 下 p.kill() 只杀 leader, bun/node 子树会活着继续烧:
            # killpg 整组杀 + wait 回收, 防"清理器自己变孤儿制造机"
            try:
                os.killpg(p.pid, 9)
            except (ProcessLookupError, PermissionError):
                pass
            try:
                p.wait(timeout=10)
            except subprocess.TimeoutExpired:
                pass
            f.write("[aiclean] timeout, killed process group\n".encode())
            rc = -9
        except Exception as e:
            f.write(f"[aiclean] spawn failed: {e}\n".encode())
            rc = -1
        f.write(f"[aiclean] done rc={rc} {time.strftime('%F %T')}\n".encode())
    with _LOCK:
        _STATE.update(status="idle" if rc == 0 else "error", pid=None)


def aicleanup_start(lang=DEFAULT_LANG):
    with _LOCK:
        if _STATE["status"] == "running":
            return False, t(lang, "mm_clean_busy", t=time.strftime('%H:%M:%S', time.localtime(_STATE['started'])))
        _STATE.update(status="running", started=time.time(), pid=None)
    threading.Thread(target=_work, daemon=True).start()
    return True, t(lang, "mm_clean_started")


def aicleanup_status():
    with _LOCK:
        st = dict(_STATE)
    if st["status"] == "running":
        st["elapsed_s"] = int(time.time() - st["started"])
    try:
        with open(_LOG, "rb") as f:
            f.seek(max(0, os.fstat(f.fileno()).st_size - 8192))
            st["log_tail"] = f.read().decode("utf-8", "replace")
    except OSError:
        st["log_tail"] = ""
    return st
