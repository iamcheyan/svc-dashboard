# AGENTS.md — svc-dashboard 移动运维中枢（智能体必读）

> 读者假设：你从未见过这个项目。本文告诉你：架构、怎么跑、全部 API、踩过的坑、
> 部署与重启。事实来自实际代码与 git 历史（2026-08-15 核对）。

## 一、这是什么

手机+tailscale 的随身运维中枢：服务列表、系统负载、goal 看板、模型检测、agent 日志、
服务管理、健康检查、垃圾清理与网络巡检。

- **包架构**：薄入口 `dashboard.py`（9 行）+ 后端包 `svcdash/`（13 个领域模块）+
  静态前端 `static/{index.html, app.css, app.js}`。前端 JS/CSS 是**真文件**（不再内嵌
  Python 字符串），浏览器可缓存；运行时值经内联 `window.__BOOT__` 注入。
- **纯 Python 标准库**，零第三方依赖——`python3 dashboard.py` 直接跑。
- 已部署为 **root 级 systemd 服务**（监听 80 特权端口）。

```
dashboard.py          薄入口（参数解析 + 启动）
svcdash/              后端：config/i18n/icons/procscan/sysinfo/tasks/manage/
                      agents/runtimes/goals/repos/tools/render/handler/selftest/main
static/               前端：index.html(壳+占位) app.css app.js
```

## 二、页面结构（五页签，移动优先）

五页：概览 / 活动 / Tmux / Agent / 服务（i18n 三语 zh/en/ja，按 Accept-Language 自动切换，
`?lang=` 可强制）。

- **概览**：状态大字卡、关键资源、四大中枢直达入口、额度进度、仓库轨迹与最近活动。
- **活动**：聚合提交、远程同步与 Goal 生命周期事件流，支持项目快速过滤与纯净极简流模式。
- **Tmux**：Tmux 活跃会话与终端实时预览、Goal 任务卡片，带「⚡ 唤醒推进」（调用 Hermes 自动推断处理并恢复堵塞任务）与「▶ 恢复运行」。
- **Agent**：Agent 运行时状态、模型检测（1-token 探活）、环境与工具中枢。
- **服务**：监听端口表与分类（用户/Web/Docker/系统/All/Tailscale/看门狗/管理）；移动端导航放最后；内嵌 Tailscale 网络拓扑卡片（连接机器、Serve 代理服务、Ping 延迟测速与网络体检 Netcheck）。
- 桌面端用顶部分类条 `[data-cat]`（概览/活动/Tmux/Agent/服务），移动端用底部页签 `[data-p=0..4]`；支持跟手弹性左右滑动切卡，且横向滑动仅在页首或无内部横滚干扰时生效。

## 三、API 端点表（svcdash/handler.py 路由，均已实现）

| 端点 | 方法 | 说明 |
|---|---|---|
| `/` | GET | HTML 壳（lite 骨架 + BOOT 注入，gzip + ETag） |
| `/static/*` | GET | CSS/JS（ETag + immutable 缓存，304） |
| `/api` | GET | 服务列表 JSON（ip/port/pids/cmdline/cwd/type/unit） |
| `/api/sys` | GET | 负载/CPU/内存/磁盘/开机时长 + 水位 + top 进程 |
| `/api/sys/chart` | GET | 轻量实时趋势采样（load/CPU/内存/Swap；前端图表可见时每秒请求） |
| `/api/tailscale` | GET | Tailscale 节点状态、Serve 代理、已连机器与外网检测 |
| `POST /api/tailscale/ping` | POST | `{peer}` Tailscale 节点 ping 延迟测速 |
| `POST /api/tailscale/netcheck` | POST | 触发 Tailscale 完整网络体检（DERP 延迟/UDP 连通） |
| `POST /api/tmux/wake` | POST | `{session,pane}` 一键唤醒推进 Tmux 任务（智能调用 Hermes 探查处理阻塞） |
| `/api/fragment?p=goals\|events\|toolchips` | GET | 渲染好的 HTML 片段（5s 缓存，首屏异步填充） |
| `/api/goals?limit=` | GET | goal 状态聚合 + 已完成台账 + 事件时间线 |
| `/api/goaldetail?gid=&session=` | GET | 单 goal 详情 |
| `/api/repos?refresh=` | GET | agent 改动过的 git 仓库统计（600s 缓存） |
| `/api/tasks?lang=` | GET | systemd timer + cron 定时任务列表 |
| `/api/models` | GET | 模型清单+测试结果(密钥只判存在, 值不外传) |
| `POST /api/models` | POST | `{provider,model}` 模型测试(chat 1-token; evomap 禁 chat 仅探活) |
| `/api/runtimes` | GET | Agent 运行时总览(12 agent 注册表: 安装/版本/进程/任务/额度) |
| `GET /api/agentctl` | GET | 装卸动作状态+历史 |
| `POST /api/runtimes` | POST | `{"agent":id,"action":"install\|uninstall\|quota"}` 装卸(runuser 降权跑 ~/dotfiles/agent wrapper)/刷额度 |
| `/api/omp` | GET | agent 聚合（OMP 会话 + Codex 进程） |
| `/api/tmux` | GET | tmux 窗格列表 |
| `/api/trajectory?repo=NAME` | GET | 单仓库轨迹（14 天双行色块 + 500 条事件流；`repos.py:_traj_data`，OMP 会话全信号：工具/失败/压缩/指令/声明/退出/子代理/重规划/模型） |
| `/api/manage?unit=` | GET | 受管单元状态 |
| `POST /api/manage` | POST | `{"unit":id,"action":"start\|stop\|restart\|pause\|resume"}`（免密 sudo） |
| `GET /api/svcctl` | GET | 通用暂停台账 + 历史（`~/.omp/svc-dashboard/{paused.json,actions.log}`） |
| `POST /api/svcctl` | POST | `{"port":N,"action":"pause"\|"resume"}`——任意监听服务冻结/解冻（docker→`docker pause`；其余→SIGSTOP/SIGCONT）；守卫拒绝自身/22/受保护进程；`/api` 条目新增 `res{cpu,mem_mb,up_sec}`/`manageable`/`svcctl_paused` |
| `/api/health` | GET | 健康快检（系统/磁盘趋势/温度/进程/端口/看门狗） |
| `/api/nettest` | GET | 外网延迟 + tailscale ping |
| `/api/toolports` | GET | 工具 chips 端口存活 |
| `/api/uservice` | GET | 用户级 systemd 服务列表 |
| `POST /api/uservice` | POST | 用户级服务重启（I-KNOW 护栏） |
| `POST /api/cleanup` | POST | 垃圾清理扫描/执行（dry_run 默认 true） |

## 四、⚠️ 踩过的坑（改前端必读）

1. ~~**模板字符串 str.replace 改 JS 极易整页崩**~~（commit 85102dc→0b87bee 事故）：
   **已通过 2026-08-15 重构根治**——前端 JS 抽到 `static/app.js` 真文件，不再内嵌
   Python 字符串、不再 str.replace 注入。但历史教训仍适用：**删/改任何 DOM 结构前，
   先 grep 它在 app.js 里的所有引用**；JS 侧取元素一律判空（`el && ...` / `?.`）。
1b. **const 声明顺序 = 求值期地雷（f8df6ef 实战）**：app.js 模块求值期立即执行的 IIFE，
   用到的 `const` 必须声明在它**之前**。TDZ ReferenceError 会**杀死整个主脚本**：
   catbar 不构建、`#cat=` 路由失效、`load()`/`hydrateFragments()` 全不跑（服务表 0 行、
   Goal 卡永久"加载中"）。次生假象：`autoSec before initialization` 刷屏。排查法：
   CDP `Runtime.exceptionThrown` 抓**第一个**异常，别被次生症状带偏。
2. **改前端必须无头浏览器双视口复验**：桌面 1440x900 + 移动 390x844
   （`Emulation.setDeviceMetricsOverride`）逐页导航 + **console pageerror 收集为空**才算过
   ——curl 200 ≠ 界面对。回归验证时用新旧服务同协议对比（见本仓 2026-08-15 重构验证）。
3. 高频移动端坑：固定底部导航必须给滚动容器 `padding-bottom: calc(导航高+24px+safe-area)`
   （实测导航高 ~115-120px）；横向 chips 最后项被截断→容器横向滚动+渐隐；
   页面内容与页签名错位=页签映射 bug。
4. 改完必须真重启服务验证（见 §五），别信"改了就生效"。
5. **flex/grid 轨道被 nowrap 长文撑宽**（2026-09-26 首页磁贴右圆角被裁）：
   栅格/flex 子项里出现 `white-space:nowrap` 的长文本（如提交信息）时，该子项的
   min-content 会把整条轨道撑宽，移动端超出视口被 `#pages{overflow:hidden}` 裁掉右侧
   圆角。修法是给栅格/flex 子项（`.hp-portal-card`）加 `min-width:0`，让轨道回到
   容器宽、内部 ellipsis 正常截断。凡"某卡右侧被裁/圆角消失"先怀疑此坑。

## 五、部署与重启（root 级 systemd + cgroup 限制）

```bash
# unit 文件: /etc/systemd/system/svc-dashboard.service（仓库内模板 svc-dashboard.service 同内容）
# 限制: MemoryMax=512M(额度刷新 spawn node, 128M 会 OOM) / CPUQuota=40% / TasksMax=64（实测空闲 ~17MB、0% CPU）

sudo systemctl restart svc-dashboard      # 重启
systemctl status svc-dashboard            # 看状态
journalctl -u svc-dashboard -f            # 看日志
curl -s http://127.0.0.1/api/sys | head -c 200   # 验证
python3 dashboard.py --selftest          # 离线自检（单测 + 真实数据源 dry-run）
```

命令行参数：`--port N`（默认 80）`--host IP`（默认 0.0.0.0，tailscale 手机可达必须
0.0.0.0）`--scan`（一次性扫描打印 JSON）`--selftest`（自检）。

HTTP 层：HTTP/1.1 keep-alive + gzip + 静态 ETag/304（svcdash/handler.py）。

## 六、活动流与 GitHub 快照

GitHub 活动、公开 PR 与贡献日历由 `github-snapshots.yml` 在 GitHub 托管 runner 上采集并发布至 `github-data`。活动 API 只读公开快照，不扫描本地仓库或读取本地 `git log`。私有 chezmoi Issues 不参与更新。

如果云端快照延迟，检查 Actions 运行与数据分支，必要时手动运行工作流。不要创建或恢复本机的 GitHub 采集服务、timer 或 cron。整站运维快照发布是独立任务。
### 隐私打码（#138）

- `scripts/check_secrets.py --staged --fix`：pre-commit 时把命中的密钥/内网 IP/Tailscale IP/邮箱/电话就地改成 `******` 并重新 `git add`，不再阻断提交。
- `--commit-msg <file>`：commit message 同样就地打码。
- `--push`：推送无法安全改写历史，命中即阻断（fail closed）。
- GitHub Pages 构建时由 `scripts/build_public_shell.py` 复制并脱敏 `app.js`/`app.css` 等静态资源，源码里不许再硬编码内网 IP 或真实邮箱。
- 验证：`python3 scripts/verify_static_masking.py`（真实导出 + 逐文件扫描）与
  `--self-test`（注入用例）。



用户手机经 Tailscale（CGNAT 段 `100.64/10`，本机 TS IP=`<TS-IP>`）访问时，
页面里的服务链接主机要自动从 `<LAN-IP>` 切到 TS IP：

- 服务端（svcdash/handler.py `_is_tailscale_client`）：`_client_ip()` 落在
  `100.64/10` 网段 → BOOT 里 `tsMode=true`。
- 前端（static/app.js）：主机地址取自 `BOOT.tl.hosts`（`tailscale` / `lan`），源码不硬编码 IP；`linkHost(h)` 在 tsMode 下把 LAN 主机换成 TS 主机。
- 新增带链接的前端功能时**必须走 `linkHost()`**，否则手机端点不通。

## 七、goal_watchdog 集成

- Goal 页数据来自 `/api/goals`，底层读 `~/.omp/agent/sessions/*.jsonl` 与
  `~/.omp/logs/goal-watchdog.log`。
- watchdog 本体在 `~/development/Mir3-Research/scripts/goal_watchdog.sh`（crontab 每 5 分钟）：
  **GOALS 数组** 5 字段 `goal_id|jsonl路径|tmux会话名|workdir|标签`；每 goal 独立
  kill-switch `~/.omp/mir3-goal-watchdog.<前8位>.off`，全局 off 文件停用一切；
  goal 终态自动 kill+回收 tmux 并记 `~/.omp/logs/goal-completed.log`（含 resume_cmd
  可复活）——**会话自动消失是正常回收不是故障**。
- 手动停 goal：kill omp 进程 + touch off 文件 + 删 GOALS 行，三步缺一不可。

## 八、静态公网看板自动发布

公网地址：`https://svc.${GITHUB_REPOSITORY_OWNER}.com`。静态版读取 GitHub Actions 的公开活动快照和本机脱敏快照；浏览器不访问本机 dashboard API。

- `gh-pages` 仅保存三语 HTML 壳与 `static/**`，由 `.github/workflows/pages.yml` 在相关模板代码变更时构建并提交，不设本机定时发布。
- `github-data/github-snapshots.json` 由托管 GitHub Actions 每 15 分钟采集公开提交、PR、合并与贡献日历。
- 本机通过受限 oneshot timer 每 30 分钟生成脱敏 `machine.json` / `magpie.json`，展示聚合后的系统资源、服务、Agent、模型用量、额度和路由状态；不运行常驻看门狗或后台发布进程。
- 静态壳不含机器数据、额度、终端正文、家目录路径、内网地址或私有域名；公开数据失败时只保留已成功的 GitHub 公共区块。

### 发布逻辑

```text
main 的模板源码 → GitHub Actions → gh-pages（只含 HTML/CSS/JS/资源）
公开 GitHub 信号 → GitHub Actions → github-data/github-snapshots.json
本机状态 → export_machine_snapshot() → 脱敏 JSON → github-data/machine.json + magpie.json
```

- Pages workflow 只在页面模板资源变更或手动 dispatch 时运行；提交时用普通 Git 更新 `gh-pages`，不 force-push。
- `github-snapshots.yml` 每 15 分钟运行一次（GitHub 托管调度可能延迟），推送前最多尝试三次 `git pull --rebase`，只暂存 `github-snapshots.json`。
- `repository_dispatch` 只作为可信 Actions 的重新采集信号；不直接发布外部 payload 中的仓库、作者、正文或提交信息。
- `svc-dashboard-static-publish.service` 是受限 oneshot（MemoryMax=512M、CPUQuota=25%、TimeoutStartSec=300）；timer 每 30 分钟触发（最多 2 分钟随机延迟），不能改成常驻服务或高频看门狗。
- 公开仓库的提交评论、文件变更路径和仓库轨迹按用户要求保留；Goal/Agent 对话、Tmux 标题/路径/终端输出仍脱敏。
- 静态任务页（公开）：只发布 issue 标题 + 摘要，且按字段脱敏（`sanitize_text`：密钥/家目录/内网 IP）；
  不采集正文、分支、机器、条目编号与执行日志。页面不渲染任何操作按钮，右侧详情用马赛克占位条，
  不做"发布后 CSS 模糊"——模糊在开发者工具里可一键去掉，不能当隐私边界。带 `private` / `secret` /
  `no-publish` 标签的 issue 直接跳过。列表与详情都不发起任何 API 请求（静态版无 `/api/th/*`）。
- 静态服务页不提供详情弹窗；启动命令显示为 `[命令已隐藏]`，防止公开命令参数和工作目录。
- 静态 Agent 页的模型“测试”不执行真实请求，显示为静态快照提示；真实模型测试只能在需要登录/令牌的私有 dashboard 上执行。
- Agent 详情的公网版本只保留版本、模型、资源占用、连接和调度状态；进程命令、路径、技能、任务正文、账号标识和终端内容均字段级脱敏并在静态页打码。
- 静态 Agent 总览保留 API 额度名称、水位百分比、重置时间与用量，隐藏额度账号标识；发布器独立刷新额度后再生成快照，避免因进程内缓存隔离导致静态页额度为空。
- 活动页事件分两类处理：`kind=commit` 的 Git 提交事件属于公开仓库信号，保留提交说明、文件路径、作者和 Diff 入口；Goal/watchdog 的 `complete`、`cleanup`、`recover`、`nudge` 等事件只保留 Goal ID、事件类型和时间，正文统一显示 `[内容已脱敏]`。
- 因此活动页出现“部分正常、部分 `[内容已脱敏]`”是预期行为，不是导出失败：前者是公开 Git 活动，后者是 Agent/Goal 内部日志。
- 自动发布器产生的 `svc-dashboard` / `Update sanitized static snapshot ...` 维护提交只保留最新一条作为运行状态，其余历史在首页和活动页折叠；活动页可展开全部自动发布历史。匹配仅针对提交说明以 `Update sanitized static snapshot` 开头的自动构建提交，其他 `svc-dashboard` Git 提交照常显示。
- 公网静态页显示只读状态，以及最近一次采样的系统负荷、CPU、内存、磁盘和额度。实时数据在 Tailscale 私有版查看。
- 界面语言支持中文、英文、日文：在线版默认遵从浏览器 `Accept-Language`，也可用 `?lang=zh|en|ja` 指定；顶部语言菜单可以选择“自动”或固定语言，选择保存在浏览器 `localStorage` 的 `svc-lang`。静态版同时发布 `index.html`、`index-en.html`、`index-ja.html`，首次打开按浏览器语言自动跳到对应版本；菜单选择在三个静态文件之间切换，并保留当前页面锚点。切回“自动”会重新使用系统/浏览器语言。
- 公网概览与活动记录使用 GitHub Actions 生成的脱敏提交快照，显示提交说明与链接。失败时保留上一份已验证数据，不调用本机 API 或在浏览器合成推送占位。
- Pages 从提交到公网可见仍可能有构建或缓存延迟；静态版适合查看最近状态，不适合实时控制。

### GitHub Actions 与私有实时版

GitHub Actions 负责公开 GitHub 活动和静态模板。系统资源、应用用量和额度由本机 oneshot 生成脱敏快照。

用户服务要在没有登录 SSH 时继续运行，可启用 linger（需要管理员权限）：

```bash
loginctl enable-linger "$USER"
```

本机发布器只更新 `github-data` 的 `machine.json` 和 `magpie.json`。公开 GitHub 活动延迟时检查 GitHub Actions。

## TaskHub 集成（活动页 → 任务 / 日志）

「活动」页顶部多了三个子 tab：**记录 / 任务 / 日志**。任务不是另一套系统：它是本机
TaskHub 引擎（`taskhub.service`，只监听 `127.0.0.1:8096`）的能力，经 svc-dashboard 后端
转发后在仪表盘里呈现，界面完全沿用仪表盘样式。

- 后端：`svcdash/taskhub.py` 只做 HTTP 转发与整形（`/api/th/health|hosts|issues|runs|run|log`，
  POST `/api/th/dispatch|state|cancel|resume`），所有失败降级为 `{ok:false,msg}`，不影响仪表盘其它页。
- 前端：`static/app.js` 里的 `TH`/`thRender*` 一组函数；任务卡片显示标题 + 三行摘要 +
  `#编号 · 时间` + 状态/机器 chip，右侧「派发 / 恢复 / 日志」。
- 派发是**弹窗**（`.th-dispatch-modal`，挂 `body`，手机为底部滑层），不再内联插在列表顶部；
  只列**非 hidden** 的 agent（pi / Hermes 分配 / omp）和**在线**机器，选择项是自绘单选（`.th-opt`）。
  上一次选中的执行者/机器存 `localStorage["svc-th-dispatch"]`，下次打开直接复用（值失效才回落引擎默认）。
- 代码仓库不需要选：引擎按 Issue 正文/标签判断，判断不出直接拒绝（不会把 agent 丢进 dotfiles）。
- 任务数据仍由引擎持有（`~/.local/state/taskhub/taskhub.db`）；svc-dashboard 不写任务库。
- 修改后验证：`curl -s localhost/api/th/health`，再在浏览器打开 `/#cat=activity` → 任务，
  确认列表、任务详情、派发弹窗三处都可用（手机 390 宽无横向溢出、弹窗为底部滑层）。

## 页面外壳规范（所有页面统一）

功能越来越多，页面不再各写一套头/筛选/卡片，统一成四段式；改样式只动 `static/app.css`
末尾的「统一页面外壳」块，不要在页面内部临时发明新控件。

1. **页头 `.page-head`**：`h2`（17px/700）+ `.page-hint`（11.5px 灰，最多两行）+ 可选
   `.page-head-actions` 按钮组。不要再把说明塞进 `h2` 里的 `ghint` 硬拼一行。
2. **分段子标签 `.page-subnav` + `.page-subnav-btn`**：一个页面 2–5 个，灰色底槽 + 轻量
   选中块（`--bg-elev` + 1px 边框，不用纯白块压过内容）。窄屏等分、可横向滚动。
3. **工具行 `.filters` / `.page-tools`**：筛选 chip 与搜索框同高（窄屏 26px / 桌面 28px），
   与列表间距 12px。
4. **卡片 `.act-card|.ts-card|.th-card|.mcard|.gcard`**：统一 `--card-radius` + 1px 边框 +
   `--bg-panel`，内边距 12/14。
5. 移动端：`--page-pad-x: 13px`，页面底部留 `72px + safe-area`，固定导航不再压住最后一张卡。

已落地：**活动（单页时间线）**、**任务（任务 / Tmux / 日志 三个子页）**、服务（服务 / 定时任务）、
Agent（4 个运行时子页）、网络页头。新增页面照此四段式接，别再写 `.xxx-header` 私有样式。

任务页在 `#tmux-panel`（render.py 的 `_LITE_TMUX`），划分为两个子页：**智能体任务 (Tasks) / Tmux 终端 (Sessions)**。
- 顶部导航 `.page-subnav` 自由切换任务流与系统 Tmux 总览，右上角常驻「下发新任务」与刷新主操作。
- 任务列表支持「活跃任务 / 运行中 / 待派发 / 已完成 / 全部」Chips 过滤，卡片高度瘦身，单行截断摘要。
- 任务详情包含 5 阶段流水线 Stepper、智能体实时状态横幅、内联人机指令回复卡片（无需 prompt 弹窗）。
- 控制台双模：直连 Tmux 窗格捕获真彩色 ANSI 输出与快捷控制（滚屏开关/Ctrl+C/回车/唤醒/复制），支持切换结构化事件时间线与 Issue 原文。
- Tmux 总览恢复完整的会话列表、窗格信息、进程命令与实时微型终端。

列表按状态分组：**正在跑**（进度条 + 最近事件 + 回话/停止）、**待派发**（一行 + 派发）、
**已完成**（默认折叠）。点卡片进详情，详情页头结构固定为：状态徽标 + `#编号` + GitHub 箭头一行，
标题单独一行，最后一行左「仓库 · 机器 · 分支」右操作区。正文按区块卡片排列：进度（阶段条 +
一句话结论）、会话终端、执行时间线（stage 事件默认折叠，可"展开其余 N 条"）、Issue 正文、
历史执行（点任一条看原始输出）。

`TH` 状态对象必须声明在脚本靠前处（`let autoLocked` 之后），否则 `setCat()` 初始化阶段会踩 TDZ。

## 任务页样式约定

任务页的视觉规则集中在 `static/app.css` 末尾的 `#tmux-panel { --th-* }` 区块，用 token 统一间距
（4/8/12/16/20）与字号（10.5/11/12.5/13.5/14）。新增元素必须复用这些 token，不要再散落 prop 值。

- 左列表每行固定结构：状态小灯+文字 → `#编号 · 机器 · 阶段` → 时间 → 标题 → 最多两行摘要。
  行高目标 ≤100px；超过说明塞了多余的一行 meta。列表**没有搜索框**（用户明确不要），只有右上角
  一个「刷新」按钮 `.th-toolbar`。
- 桌面（≥701px）左列表与右详情**各自独立滚动**：`.th-split` 高度由 `thFitSplit()` 写入
  `--th-split-h`（视口高度 − 面板顶部，并对整页残留溢出再修正一次），两列 `overflow-y:auto` +
  `overscroll-behavior:contain`，页面本身不再滚动。手机仍是单栏整页滚动。
- 详情页头 `.th-head`：一行「状态徽标 + #编号 · 仓库 · 机器 + GitHub 箭头」，标题独占一行
  （21px），操作行在标题下方。桌面下页头 sticky 在右列里。操作区**只有一个主操作**
  （`.th-btn-primary`：实心蓝胶囊；运行中不显示派发，waiting_user 时主操作变成回信），
  其余全部是无边框幽灵按钮（`.th-btn`），停止用 `.th-btn-danger`。不要再给次要动作加描边方块。
- 正文是**文档式分节** `.th-sec`（不套卡片边框，靠 18px 留白 + 1px 细线分节）：状态（阶段轨
  `.th-rail`：点 + 连线，stage 未知时整条隐藏）、会话终端、执行时间线、Issue 正文（`.th-prose`
  74ch / 13px / 1.78，跟随右列滚动，不再单独限高）、历史执行（行列表）。
- 手机（≤700px）左右列必须走单栏：`#tmux-panel .th-split { grid-template-columns: minmax(0,1fr) }`
  在文件末尾兜底，否则桌面双栏规则会把详情压成一条缝（表现为整页空白）。
- 终态（cancelled/failed/succeeded）不显示百分比进度条，只留阶段条，避免"半截进度"误导。
- 轮询（会话预览/日志）必须走 `TH.busy` 互斥并只在活跃 run 上开定时器；否则多个 interval
  叠加会把渲染线程和后端一起拖慢。
- 用浏览器验收时注意静态资源缓存：`Page.reload` 要带 `ignoreCache=True`，否则看到的是旧
  app.js（表现为"改了没生效"）。


## 当前 Magpie 与导航集成（2026-11-11）

- 主导航为「概览 / 活动 / Agent / 服务」；任务位于活动的「活动记录 / 我的 PR / 任务」第三项。
  `#cat=tmux` 兼容跳转活动任务。原 `#tmux-panel` 整体移入 `#activity-tasks`，保留其 CSS 作用域。
- 任务展示 `<owner>/chezmoi` 的未关闭/已关闭 Issues 与评论；不再展示 TaskHub 派发操作。
- Agent 的「实时路由」与「Magpie 用量」复用当前运行版本的 Magpie 展示资源，保留拓扑、决策、
  上下文、请求、会话与额度信息。`static/magpie-view.js` 将真实 DOM 挂入开放 ShadowRoot，
  隔离原版样式与全局变量，并映射 SVC 设计 token；没有 iframe，也不创建独立浏览上下文。
- `static/magpie-native/` 是带 MIT LICENSE 的版本化展示资源。升级 Magpie 后显式运行
  `python3 scripts/sync_magpie_native.py` 同步（含按需加载脚本），再完成桌面/手机和静态验收。
  此脚本不保存登录 Cookie、boot 偏好或实时 API 数据。
- 私有实时数据走 `/api/magpie/native/*`，由 `svcdash/magpie_native.py` 限定只读端点。
  唯一 POST 形状的例外是 `gateway/session-titles` 批量读取；CSV/原文下载走 GET。
  编辑、签到、重置卡、积分开关等动作由界面移除且后端拒绝；不要扩大到通用代理。
- 静态导出使用同一真实 DOM 和本地 `snapshot.js`；账号、会话标题/正文、命令和路径脱敏，
  保留指标，分别采集各时间范围。请求明细只保存最近采样；静态版不得访问任何实时 API。
- 清洗可执行资源须用 `sanitize_text(..., source_code=True)`，避免将 `const token = expression`
  一类代码误当凭据。真实快照继续使用严格字段脱敏。导出后逐个 `node --check` 所有 JS，
  并运行 `scripts/verify_static_masking.py`；仅通过隐私正则扫描不足以证明页面能运行。


## 首页用量与 GitHub 贡献（2026-11-11）

- 主导航为「概览 / 活动 / Agent / 用量 / 服务」；移动端索引依次为 0–4。
  `#usage-page` 为独立页面，包含「消费 / 用量」两项；Agent 保留路由、供应商、运行时。
- 「消费」页的「消费趋势」是随「今日 / 近7天 / 近30天 / 全部」切换的成本折线图（`renderUsageTrend`），
  悬停/触摸显示参考线、数据点与费用/请求/Token/失败详情，键盘左右键可逐点浏览；
  数据来自 `/api/magpie/usage` 的 `series[].cost`；不再渲染「提供商额度与账号池」，额度详情统一在「用量」的原生 Magpie 视图查看。
- 首页顶部 `#hp-usage` 复用同一 `magpieKpisHtml()`，固定读取 `period=today`；更多进入 `#cat=usage`。
  不得随用量页所选周期变化，不得在请求失败时伪造零用量。
- `svcdash/githubheatmap.py` 在 GitHub Actions 中通过 GraphQL 采集贡献日历；HTTP `/api/github/contributions` 从公开快照读取。
  静态导出写入 `BOOT.githubContributions`，不访问在线 dashboard API。
- 点击运行时子页必须始终渲染缓存数据；不能只在 `!rtCache` 时渲染，否则首页预热缓存会造成永久加载中。

- 当前首页顺序（以用户最新要求为准）：今日用量 → GitHub 贡献 → 系统状态/趋势图。今日用量只保留外层面板，五项统计不画内层边框或背景。
- 运行时采集由 `_scan_lock` 合并并发请求；缓存时间从采集完成时起算，前端也复用正在进行的读取，避免慢采集刚完成就过期重扫。

## 机器卡片的服务入口

私有首页的机器卡片可切换到「服务入口」。`/api/machines` 从运行账号的 `~/.config/svc-dashboard/machine-services.json` 读取链接；每台机器以 `pve` 或 `grok-bot` 为键，内层键为 `magpie`、`tailremote`。只接受指向对应机器的 HTTPS Tailscale Serve 根地址（禁止参数、凭据和 LAN 回退）。新增或改端口前，先用 `tailscale serve status` 核对已有路由是 tailnet-only。此配置不进 Git；公开快照不读取它，静态页也不渲染按钮。

## 用量 → 脱敏（2026-11-30）

`static/index.html` 的 `#masking-view` 是用量下的脱敏页签（`data-utab="masking"`）。
只读、无二级页：没有可点开的请求、设置、规则或原值入口，列表行不可点击。

数据链路（单向、只出汇总和受限请求元数据）：

1. `svcdash/masking_snapshot.py` 读 Magpie 本地 `/api/masking/summary`，只保留
   `masked/distinct/requests`、按日聚合、智能体/提供商/类别/方法计数与 `checked`。
   名称折叠进闭集（未知一律 `other`），其它字段全部丢弃；`values`、`records`、
   占位符、原值、账号与请求正文一律不读不存。
2. `svcdash/export.py` 把结果放到 `magpie.json` 的 `snapshot.masking`，并在写盘前用
   `valid_snapshot()` 复核一次；不写入未通过校验的数据。最近请求只复用本次已脱敏的网关快照，
   最多 40 条已完成且触发脱敏的请求，只保留分钟级时间、固定 Agent／提供商／类别和总次数。
   不调用 Magpie 的请求记录或详情接口，不发布模型别名、请求 ID、原值、值前缀或正文。
   路由上的 `masked` 只保留数字 `n/distinct`；类别明细 `kinds` 的键名（API_KEY 等）
   在 deep_sanitize 后会变成 `"API_KEY": "******"`，会被公开密钥扫描当成凭证，故不发布。
3. `scripts/publish_static_snapshot.sh` 在推送前对 `magpie.json` 再做同一套闭集校验，
   命中未知键、未知 id、非法日期或非整数计数即阻断整个发布。
4. 前端只渲染枚举标签、数字与合法日期，不拼接快照里的任意字符串；本机与公网读同一份
   公开 JSON，不请求 `/api/masking/*`。

`magpie.json` 的体积控制优先丢弃 `snapshot.masking`，不改动既有的 ledger 裁剪逻辑。
验证：`python3 -m unittest tests.test_masking_snapshot tests.test_masking_publish_gate`，
静态壳复验见 `/var/tmp/svc-masking-shell-verify.mjs`（桌面/手机、无横向溢出、无二级入口、
不请求 `/api/masking`）。
