# svc-dashboard

本机监听服务一览表 —— 在浏览器里列出服务器当前后台运行的对外 TCP 服务，并展示系统负载/CPU/内存/磁盘状态、OMP/Codex agent 任务、goal 进度、定时任务、服务管理、健康检查与垃圾清理。

纯 Python 标准库实现，零第三方依赖。访问 `http://<服务器>/` 即可使用（默认监听 80 端口）。

## 项目结构

单文件已拆为 **薄入口 + 后端包 + 静态前端**（保持纯标准库零依赖，`python3 dashboard.py` 直接跑）：

```
dashboard.py          薄入口：参数解析 + 启动（9 行）
svcdash/              后端包（按领域拆分）
  config.py           端口/刷新间隔/版本常量
  i18n.py             三语字典 + t() / detect_lang()
  icons.py            内联 SVG 图标表（前后端共享同一份 path）
  procscan.py          /proc 扫描：监听 socket、PID、cgroup 分类、docker、gather()
  sysinfo.py           负载/CPU/内存/磁盘/top 进程/负载水位
  tasks.py             cron + systemd timer 枚举
  manage.py            systemd 单元 + 手动进程服务启停
  agents.py            OMP / Codex / tmux 状态 + agent 日志
  goals.py             goal_watchdog 解析、上下文体积、事件时间线
  repos.py             agent 改动过的 git 仓库统计
  tools.py             健康检查 / 垃圾清理 / 网络速测 / 用户服务
  runtimes.py          Agent 运行时注册表: 装卸/进程/任务/额度(agent-quota.sh)
  render.py            壳渲染 + 片段渲染（静态模板 + BOOT 注入）
  handler.py           HTTP 路由（HTTP/1.1 + gzip + ETag）
  selftest.py          离线自检（单测 + 真实数据源 dry-run）
  main.py              ThreadingHTTPServer 启动
static/
  index.html           页面壳（占位符 + BOOT 注入点，~17KB）
  app.css              样式（浏览器可缓存）
  app.js               前端逻辑（从 window.__BOOT__ 取运行时值，浏览器可缓存）
```

## 功能（四页签，移动优先）

- **概览**：服务器状态、关键资源、常用服务、Goal 摘要、少量最近活动；空告警/空 Goal/空事件区块默认隐藏
- **服务**：紧凑展示服务名、端口、状态、CPU/内存/运行时长；命令、工作目录、PID 等放入详情
- **Goal**：运行中、异常、最近完成的 Goal 与详情
- **管理**：模型、Agent、日志、定时任务、网络/健康检查、垃圾清理、工具直达与偏好设置

手机端使用大标题、分组卡片、分段标签和带安全区留白的浮动底栏。切换主标签时保留各自的滚动位置，再点当前标签回到顶部；支持深色模式及减少动态效果。公网和私有实时版均提供概览、活动、Agent、用量与扩展页签，公网使用脱敏快照。桌面端仍使用顶部分类条。

### 资源与虚拟机监控

首页右栏显示 CPU、内存、磁盘利用率与采样时间。虚拟机详情通过 Proxmox RRD 显示 1 小时、24 小时和 7 天的 CPU、内存、网络收发、磁盘读写历史；缺失读数不补零。单图可在详情面板内放大，悬停、轻触或用方向键查看采样值。在线版按需读取 `/api/vms/history`；静态版只提供导出时已采集的区间，不请求在线 API，也不含 VM 的 IP、PVE 节点名和控制台链接。

首页侧栏的「额度概览」展示 coding-tu-zi、ChatGPT、Antigravity、DeepSeek 与 Grok：有余额的显示余额，订阅显示各周期剩余百分比、进度条与重置时间；不显示账号邮箱和任何可编辑操作。数据来自 Magpie 的只读额度接口（`/api/magpie/home-quotas`），不主动触发厂商查询；Antigravity 由本机 `agy -p /usage` 按需读取，缓存 10 分钟，不设后台轮询，静态快照只复用最近一次成功读数。公网静态快照携带同一组只读数字，不含账号邮箱。

服务 → Tailscale 中的节点测速由用户触发。结果显示往返时延、直连或中继、测量时间；刷新节点列表不会清掉本次页面会话里的测量值。静态版不触发测速。

### 扩展目录

「扩展」包含「节点 / MCP / Skills」，默认打开节点。MCP 和 Skills 在 Tailscale 内的 SVC 在线版登录后，从 Magpie Library 只读加载，支持搜索和手动刷新。目录包含 Magpie 管理的条目和从 Agent 发现的条目，不提供配置写入、命令、凭据或源文件路径。公网静态快照不嵌入目录数据。

### GitHub 推送活动

[GitHub Actions](.github/workflows/github-snapshots.yml) 按 15 分钟计划通过公开仓库的 Activity API 更新 `github-data` 分支的 `github-snapshots.json`，也可手动运行。GitHub 托管调度可能延迟，这不是 15 分钟更新保证。活动记录展示最近 7 天至多 100 条本人在名下公开仓库的分支推送及新建分支记录，每条链接到该次推送的末端提交；排除 `gh-pages`、`github-data` 和其他账号（含机器人）的推送。私有仓库不采集。

提交中的图片用图标标记。点击图标可在活动页预览，点击图片可跳到该版本的 GitHub 文件页，弹窗也可打开提交和仓库。Actions 每次最多读取 25 个尚未检查的提交详情，分批补齐历史记录。每条最多展示 12 张图片，范围以 GitHub 返回的首批变更文件为准。

GitHub Actions 负责生成和发布完整活动快照，保留脱敏的提交说明与图片信息。托管调度延迟时，公网概览和活动记录页会在浏览器中匿名直读 GitHub，补入至多四个近期公开仓库的推送。每个打开的标签页最多每 15 分钟尝试一次（最多五个额外请求），后台不轮询；浏览器仅显示仓库、时间和提交链接，不复制原始分支名、提交说明或文件名。完整快照到达后以快照明细为准；接口失败或限流时继续显示已有数据。Debian 不做 GitHub 活动采集，也不扫描本地 git log。

### 公网静态快照拆分

公网 `https://svc.${GITHUB_REPOSITORY_OWNER}.com` 的 `gh-pages` 由 `.github/workflows/pages.yml` 构建三语 HTML 壳与静态资源；页面读取 GitHub Actions 生成的 `github-snapshots.json`，以及本机定时生成的脱敏 `machine.json` / `magpie.json`。页面不请求本机 API。

机器快照展示 CPU、内存、磁盘、服务、Agent、模型用量、额度和路由状态，经过字段级脱敏、秘密扫描和静态页马赛克处理：账号只保留脱敏标识，Token 只显示掩码/状态，命令、路径、终端正文和私密对话不发布。用量页的「脱敏」发布汇总计数及最近采样中最多 40 条只读请求摘要，仅含分钟级时间、固定来源和类别及脱敏次数，不含模型别名、原值、占位符、请求正文或详情入口。快照由本机受限 oneshot 每 30 分钟推送到 `github-data`，不运行常驻看门狗，也不改写 `gh-pages`。

### GitHub 贡献热力图

热力图使用 `githubheatmap.py` 的 GraphQL 快照。除每日 GitHub 贡献总数外，快照还按日记录公开仓库的提交数，覆盖最近三年；提交明细按季度查询，避免单仓库记录超过100条分页上限；GitHub 每次查询最多返回100个仓库。私有仓库只计入 GitHub 总贡献数，不发布仓库名或提交数。绿点和浮层主数字均为 GitHub 贡献数，不等于所有分支的提交数；公开仓库提交数单独列出。每个日期浮层保留当天的完整统计，按提交数最多显示 10 个项目，视口不足时再减少并标明省略数量，不使用内层滚动。浮层跟随日期点定位，日期点离开视口时关闭；最近七天还能关联公开推送快照里的提交说明。悬停交互使用一个共享浮层和事件代理，不为每个日期点绑定监听器，也不发起访客 API 请求。静态导出携带同一份快照数据，交互不依赖在线 API。

## Agent 操作轨迹（设计笔记，复习用）

**灵感来源**：[icesixgod/codex-trajectory](https://github.com/icesixgod/codex-trajectory)（95★，MIT）——
把本地 Codex 任务日志（JSONL）投影成"**事件账本 + 交互时间轴**"的只读查看器：轮次、
近似模型步骤、推理摘要、工具调用耗时、子代理、上下文压缩、token 用量、失败，每类
事件一种颜色块按时间排布；默认隐私模式只给"事件名+时间+状态+有界摘要"，不看对话
全文。核心价值一句话：**不看过程全文，一眼看清一个 agent 任务"做了什么、卡在哪、
花了多久"**。

**映射到本面板**（数据源全是现有日志，零新增采集）：

| 事件账本（JSONL 投影） | ① git log（每仓库 400 条）② `goal-watchdog.log`（gid→workdir→仓库根映射）+ `goal-completed.log` ③ **OMP 会话 JSONL 全信号**（`~/.omp/agent/sessions/*/*.jsonl`，172 个/~500MB：工具调用含意图、工具失败含退出码与耗时、上下文压缩含 tokensBefore、用户轮次、助手声明、子代理 init、会话退出、goal 完成 含 token 用量与时长、重规划、模型切换；`session.cwd` 定位仓库） |
| 检查器（点块看详情） | 点仓库卡 → 全屏轨迹详情页（大号双行色块条 + 图例 + **类别筛选 chips** + 500 条事件流） |

**颜色语义**——每列上下双行：上行=里程碑，下行=活动健康：

| 行 | 色 | 含义 | 事件来源 |
|---|---|---|---|
| 上 | 🟩 深绿 `tr-done` | goal 完成（台账与 OMP goal-completed 30min 窗去重） | 双源 |
| 上 | 🔵 蓝 `tr-commit` | 有提交 | git log |
| 上 | 🟠 琥珀 `tr-warn` | watchdog 干预（nudge/pause/restart） | watchdog 日志 |
| 上 | 🟢 浅绿 `tr-good` | 恢复 | recovered / resumed |
| 下 | 🟣 紫 `tr-agent` | 工具调用活动 | OMP `tool_execution_start` |
| 下 | 🔴 红 `tr-error` | **失败高发日**（≥10 次且 ≥8% 工具调用失败） | OMP toolResult `isError:true` |
| — | ⬜ 灰 `tr-idle` | 当日无活动 | — |

悬停色块显示当日 13 类计数（提交/干预/恢复/完成/工具/失败/指令/声明/压缩/退出/
子代理/重规划/模型）。事件流类别筛选：点 chip 只看该类，再点取消。

实现细节：watchdog/完成台账解析按 60s 共享快照（`_traj_wd_cache`）；**OMP 会话日志
按 (path, mtime, size) 文件级增量缓存**（500MB 冷启动解析一次 ~14s / 峰值 RSS 29MB，
之后只重读在写的活跃会话；行级子串预筛跳过 80%+ 无关行，by_root 存引用、dict 投影
推迟到请求期避免 86k 事件常驻内存）；轨迹数据 60s 缓存。
前端坑两次：① 色块颜色规则必须 ≥ 容器元素选择器优先级（`.rp-traj .tr-day i.tr-xxx`
0,3,0），否则灰底压色；② 内条 `flex:1 1 0` 在 auto 高 column 容器里被 Chrome 解析
为 0 高，必须 `flex:none` + 显式 height。

- **HTTP/1.1 keep-alive**：旧版 HTTP/1.0 每请求新建 TCP 连接，现复用连接
- **gzip**：HTML/JSON/CSS/JS 全压缩（移动端首屏 ~400KB → ~33KB）
- **静态资产缓存**：CSS/JS 带 ETag + `Cache-Control: immutable`，304 命中免重传；部署变更靠内容哈希 `?v=` 自动失效
- **壳渲染缓存**：HTML 壳按语言永久缓存（旧版每 5s 重渲染 ~400KB 字符串）
- **按需加载**：无人访问时进程完全静默，无后台线程；重面板走 `/api/fragment` 异步填充

## JSON API

| 端点 | 方法 | 说明 |
|---|---|---|
| `/api` | GET | 服务列表 JSON（ip/port/pids/cmdline/cwd/type/unit） |
| `/api/sys` | GET | 负载/CPU/内存/磁盘/开机时长 + 负载水位 + top 进程 |
| `/api/goals?limit=` | GET | goal 状态聚合 + 已完成台账 + 事件时间线 |
| `/api/goaldetail?gid=&session=` | GET | 单个 goal 详情（状态/tmux 画面/活动） |
| `/api/repos?refresh=` | GET | agent 改动过的 git 仓库统计 |
| `/api/trajectory?repo=NAME` | GET | 单仓库 Agent 操作轨迹（14 天双行色块 + 500 条事件流） |
| `/api/tasks?lang=` | GET | systemd timer + cron 定时任务列表 |
| `/api/models` | GET | 模型 provider/模型清单(opencode.json + ~/.env 密钥状态) + 最近测试结果 |
| `POST /api/models` | POST | `{"provider":id,"model":mid}` 测试一个模型(chat 类 1-token 实测; evomap 预充值仅 GET /models 探活) |
| `/api/runtimes` | GET | Agent 运行时总览（安装/版本/进程/统一 activity 任务/额度快照；触发额度后台刷新）|
| `GET /api/agentctl` | GET | 安装/卸载动作状态 + 历史 |
| `POST /api/runtimes` | POST | `{"agent":id,"action":"install\|uninstall\|quota"}` 一键装卸/刷新额度（白名单 wrapper，台账 `~/.omp/svc-dashboard/agentctl.json`）|
| `/api/omp` | GET | agent 聚合（OMP 会话 + Codex 进程及 `~/.codex/sessions` rollout 会话） |
| `/api/tmux` | GET | tmux 窗格列表 |
| `/api/agentlog?sid=&cwd=&tmux=` | GET | OMP/Codex 会话最近事件时间线 + 终端画面 |
| `/api/fragment?p=goals\|events\|toolchips` | GET | 渲染好的 HTML 片段（首屏异步填充） |
| `/api/manage?unit=` | GET | 受管单元状态 |
| `POST /api/manage` | POST | `{"unit":id,"action":"start\|stop\|restart\|pause\|resume"}`（免密 sudo） |
| `GET /api/svcctl` | GET | 服务暂停台账 + 暂停/恢复历史 |
| `POST /api/svcctl` | POST | `{"port":N,"action":"pause"\|"resume"}` 任意服务冻结/解冻（容器→docker pause，其余→SIGSTOP；台账持久化，守卫拒绝 dashboard 自身/SSH/受保护进程） |
| `/api/health` | GET | 一次性健康快检（系统/磁盘趋势/温度/进程/端口/看门狗） |
| `/api/nettest` | GET | 外网延迟 + tailscale 对端 ping |
| `/api/toolports` | GET | 工具直达 chips 端口存活 |
| `/api/uservice` | GET | 用户级 systemd 服务列表 |
| `POST /api/uservice` | POST | 用户级服务重启（前端 I-KNOW 护栏） |
| `POST /api/cleanup` | POST | 垃圾清理扫描/执行（`dry_run` 默认 true） |

### 动态站点管理登录

动态页面点击右上角「登录」即可免密创建管理会话并进入后台。用 `sudo python3 dashboard.py --set-login-origin https://你的仪表盘域名` 配置唯一管理地址；该配置不含密码。HTTPS 反向代理须从 loopback 连接后端并保留请求的 Host 和 Origin。请只在本机或私人 Tailscale 网络内提供此地址，不要将其暴露公网：能访问该私有入口的人即可创建管理会话。

全部管理 POST 均要求该 HTTPS 站点的有效会话；不再接受旧管理令牌，也不根据内网或 Tailscale 来源自动授权。系统日志、终端及运维记录等敏感读接口也检查会话。会话有效期 8 小时，退出、重配管理地址或后端重启使其失效。登录后先显示 Tailscale 设备列表（排除 Funnel 中转节点），点击设备再查看 Ollama、Cindy、Hermes；所有管理请求必须携带设备 ID，不得把远端请求回落到本机。当前只接入本机管理，其他设备明确显示未接入或离线，需另行部署可信管理通道。后台不复用前台管理页。登录不会自动重放操作。静态导出不包含登录或控制台界面及 `console.js`；右上角改为链接到配置的 GitHub 仓库入口。

Ollama 使用服务端 `SVC_CONSOLE_OLLAMA_URL`（默认 `http://127.0.0.1:11434`），连接不可用时如实显示。只有管理员确认服务归属并设置 `SVC_CONSOLE_OLLAMA_UNLOAD=1` 才开放卸载驻留模型；不删除模型，不把驻留视为推理空闲。Cindy 使用官方稳定版 Linux 清单，校验安装包大小、SHA-256、包名、版本、架构及仅升级 Cindy 的软件包计划。Hermes 使用安装用户的官方稳定通道更新器并执行备份，本地工作区不干净时拒绝更新。更新需要检查后确认，任务在后台运行，可刷新查看结果；成功必须通过版本与服务检查。

## 多语言 (i18n)

界面支持 **中文 / English / 日本語** 三语，按浏览器 `Accept-Language` 自动切换：

- `Accept-Language: ja` → 日语；`en*` → 英语；`zh*` 或无语言头 → 中文（默认）
- 可用 `?lang=en|ja|zh` 查询参数强制覆盖

## 工作原理

非 root 用户无法读取其他用户/root 进程的 `/proc/<pid>/fd`（内核权限限制），因此程序采用两层信息收集：

1. 扫描 `/proc/net/tcp` 与 `/proc/net/tcp6` 找出所有 LISTEN socket，通过 inode 反查进程；
2. 用户访问页面时同步执行一次 `sudo -n ss -H -tlnp` 补齐 root/其他用户服务的 PID、名称、cgroup（失败时降级，页面照常显示）。**无后台线程、无定时刷新** —— 完全按需加载。

## 快速开始

```bash
# 1. 克隆
git clone https://github.com/<owner>/svc-dashboard.git
cd svc-dashboard

# 2. 直接运行（前台，Ctrl+C 退出）
python3 dashboard.py

# 3. 浏览器打开
# http://127.0.0.1/
```

命令行参数：

| 参数 | 说明 | 默认 |
|---|---|---|
| `--port <N>` | 监听端口 | `80` |
| `--host <IP>` | 监听地址 | `0.0.0.0` |
| `--scan` | 一次性扫描服务列表并打印 JSON 后退出 | — |
| `--selftest` | 离线自检（单测 + 真实数据源 dry-run） | — |

## 部署为服务

80 是特权端口，需 root 运行。项目内置单元模板 `svc-dashboard.service`：

```bash
# 系统级服务（监听 80，需 root；本机实际部署方式）
sudo cp svc-dashboard.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now svc-dashboard
sudo systemctl restart svc-dashboard      # 改代码后重启

# 或用户级服务（无需 root，改端口避免 80 冲突）
mkdir -p ~/.config/systemd/user
cp svc-dashboard.service ~/.config/systemd/user/
# 编辑 ExecStart 追加 --port 8080
systemctl --user daemon-reload
systemctl --user enable --now svc-dashboard
loginctl enable-linger $USER               # 登出后仍运行
```

验证：

```bash
systemctl is-active svc-dashboard           # active
curl -s http://127.0.0.1/api/sys | head -c 200
python3 dashboard.py --selftest            # 自检
journalctl -u svc-dashboard -f             # 日志
```

资源限制（unit 文件内置）：`MemoryMax=512M`（额度刷新要 spawn node/codex 子进程，原 128M 会 OOM） / `CPUQuota=40%` / `TasksMax=64`（实测空闲 ~17MB、0% CPU）。

## Tailscale 源切换

用户手机经 Tailscale（CGNAT 段 `******/10`）访问时，页面里的服务链接主机会自动从内网 IP 切到 Tailscale IP（服务端检测客户端来源网段，前端 `linkHost()` 切换）。

## 注意事项

- **权限**：需免密 sudo（`sudo -n`）才能完整显示 root/其他用户服务的 PID 与命令；无 sudo 时这些服务的 PID 栏为空，其余功能不受影响
- **端口冲突**：80 被占用时改 `--port 8080`，或编辑单元文件 `ExecStart` 追加 `--port` 后 `daemon-reload && restart`
- **安全**：文件浏览已移除；垃圾清理 dry_run 默认 true，用户媒体/System.db/git 历史/.env 永不触碰

## 许可证

MIT
