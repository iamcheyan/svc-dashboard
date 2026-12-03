# 本地资源预算（2026-12-01）

目标：能放到 GitHub 上的采集和页面组装都放在 GitHub Actions；这台机器只保留必须碰本机的事。新鲜度不重要，沿用已有缓存可以接受。不要加 self-hosted runner。

## 已经在 GitHub 上的

| 产物 | 谁跑 | 写到哪里 |
|---|---|---|
| 公开提交、PR、贡献日历、chezmoi issue 摘要 | `.github/workflows/github-snapshots.yml`，cron `7,22,37,52 * * * *`，也可手动 dispatch | `github-data` 分支的 `github-snapshots.json` |
| 三语 HTML 壳、CSS、JS | `.github/workflows/pages.yml`，只在模板变更或手动 dispatch 时 | `gh-pages` |

在线看板读这些数据时走 `svcdash/github_snapshots.py`，拉公开 raw URL，内存缓存 60 秒。`chezissues.read_snapshot`、`pullrequests.read_snapshot`、`githubheatmap.read_snapshot` 都先读这份快照。本机的 `collect()` 不再由常驻服务调用。

## 必须留在本机的

GitHub 看不到这些，也不能用 Actions 代替：

- `svc-dashboard.service`（root，80 端口）。手机经 Tailscale 看实时状态，并做服务启停、Tmux、模型探活。空闲时约 15MB、1 个任务。限制仍是 `MemoryMax=512M`、`CPUQuota=40%`、`TasksMax=64`。
- 用户级 `svc-dashboard-static-publish.timer`。每 30 分钟（`RandomizedDelaySec=2min`）跑 oneshot，只推脱敏的 `machine.json` 和 `magpie.json`。单元限制 `MemoryMax=512M`、`CPUQuota=25%`、`TimeoutStartSec=300`。
- Magpie 网关（`magpie.service`，本机 `127.0.0.1`）。用量、额度、路由只能在这台机器上读。
- 监听端口、负载、磁盘、PVE、Tmux、本机定时任务。公开页要这些数，就得在这台机器上采样再脱敏推上去。

`taskhub.service` 当前是停着的，不占资源。不要为了看板再加常驻采集进程、本机 GitHub 轮询或 self-hosted runner。

## 2026-12-01 量到的问题

服务从当天 07:35 起到检查时大约 13 小时：

- 内存当前约 15–20MB，峰值顶到 512MB 上限，另有约 100MB swap。
- CPU 累计约 1 小时 7 分。概览在桌面大约每 10 秒刷新；图表可见时每秒打 `/api/sys/chart`。`/api` 每次调用 `procscan.gather()`，走遍 `/proc/*/fd`。

同日 14:03 和 20:04 的发布日志：

- 从启动到打出 “system and service collection” 大约 99 秒。
- Magpie 全量子进程以 `TimeoutError` 结束，cgroup 内存峰值 512MB，再加大约 50–67MB swap。两次都退回缓存。
- systemd 记的 CPU 大约 21–22 秒，墙钟大约 2 分钟。oneshot 还要为公开趋势图连续睡满约 48 个一秒采样。
- 发布路径里的 `refresh_quota()` 会再拉起 `agent-quota.sh`，和 Magpie 快照重复。

公开 GitHub 数据没有再在这台机器上扫。贵的是本机快照和在线页的 `/proc` 扫描。

## 这次改了什么

1. **端口扫描复用 45 秒**（`svcdash/procscan.py` 的 `gather`）。没人访问时仍然不扫描。缓存过期后的下一次请求才重新读 `/proc`。改动在常驻进程里，已经 `systemctl restart svc-dashboard`，`/api` 和 `/api/sys` 返回 200。
2. **发布只复用 20 分钟内的 Magpie 脱敏缓存**。`scripts/publish_static_snapshot.sh` 导出 `SVC_MACHINE_REUSE_MAGPIE=1`。缓存文件是 `~/.cache/svc-dashboard/magpie-native.json`，必须含 `usage`。2026-12-03 复测：端点并发上限生效后完整采集约 39 秒、峰值 144 MB，在 512 MB 限额下导出整段 47 秒；因此每次 30 分钟发布都会重新采样，用量不再停留在清晨。单测不设这个变量，所以继续测真实采集路径。
3. **发布不再为额度另起进程**。`_collect_runtime_snapshot()` 只读磁盘上已有的额度缓存。在线看板打开运行时页时仍会自己刷新额度。
4. **公开趋势图每次只追加 1 个采样点**，沿用 `SVC_DASHBOARD_STATIC_STATE/chart.json` 里已有的序列，最多保留 48 点。第一次 CPU 读数没有增量时才再睡 1 秒。

`python3 -m unittest tests.test_machine_export` 11 项通过。

## 还要接受的本地成本

- Magpie 采集现在每次发布都做（缓存只复用 20 分钟）。它和系统扫描并行；若采集失败或超预算，仍退回缓存并把快照标为过期，不会阻断发布。
- 系统与端口扫描在发布时仍在本机做。`ss -tlnp` 在这台机器上会挂住，代码里对 `sudo ss` 有 8 秒超时并杀掉进程组，不要把它改回无超时。
- 在线图表每秒一个轻量 `/api/sys/chart`。这个接口只读 `/proc/stat` 和内存，不扫进程表。
- 有人打开私有看板时，服务启停、Tmux、模型测试仍然消耗本机 CPU。这是控制面，不是快照。
