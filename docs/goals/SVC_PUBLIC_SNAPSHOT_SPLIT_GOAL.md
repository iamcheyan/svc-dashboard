# svc-dashboard 公网快照拆分 Goal（当前收敛状态）

> 当前规格以 `docs/public-snapshot-split.md` 为准。本文件保留历史验收背景，并记录已收敛的最终边界。

## 目标与当前状态

公网 `https://svc.${GITHUB_REPOSITORY_OWNER}.com` 现在采用两条公开处理线：

- `gh-pages`：只放由 GitHub Actions 构建的公开只读模板壳和静态资源。
- `github-data/github-snapshots.json`：只由 GitHub-hosted Actions 从公开 GitHub API 采集和发布。
- 本机不发布 `machine.json` / `magpie.json`，不运行 SVC 静态快照 timer、service 或看门狗；系统资源、应用用量和额度只在 Tailscale 私有实时版查看。

公开页面不请求本机 `/api/`，不包含机器快照地址。GitHub 数据刷新由 Actions 和公开页前台调度器负责。

当前未闭合风险：旧 `github-data` 历史中仍有早期机器/Magpie 快照 blob；清除需要明确授权后重写公开分支历史。GitHub API 的 `https_enforced` 仍为 false，虽然自定义域 HTTPS 实际可访问，但 HTTP 不会自动跳转。

## 当前背景

- 仓库：`$HOME/development/svc-dashboard`，Python 标准库后端 + 无构建前端。
- 生产实时页：root systemd `svc-dashboard.service`（80 端口）。**本次不改它的启停、轮询和资源限制。**
- 本机发布：用户级 `svc-dashboard-static-publish.timer` → `scripts/publish_static_snapshot.sh`，当前每次约 50–71 秒 CPU、峰值 291MB–2.1GB 内存，常 force-push `gh-pages`。
- 仓库内有大量未提交改动，属于用户资产；禁止 reset、clean、stash、覆盖或回滚。

## 必须完成

1. **壳与数据分离**
   - 新增 `.github/workflows/pages.yml`：`workflow_dispatch` + `push` 到 `main`（路径限 `static/**`、`svcdash/render.py`、`svcdash/i18n.py`、`svcdash/icons.py`、`svcdash/export.py`、`svcdash/privacy.py`、该 workflow 自身），不加 schedule。
   - 生成 `index.html` / `index-en.html` / `index-ja.html`，复制 `static/`、`.nojekyll`、`CNAME=svc.${GITHUB_REPOSITORY_OWNER}.com`；BOOT 只保留壳字段（`static`、`readonly`、`auto`、`lang`、`t`、`icons`、`iconFiles`、`redactRe`、三个 snapshot URL）。
   - 壳里不得出现 `apiData`、`sysData`、`pullrequests`、`githubContributions`、`runtimesData`、`magpieUsage`。删除 `githubActivityUpdatedAt` 及其前端比较。
   - 资源版本号继续按文件内容 sha256 前 12 位 cache-bust。

2. **本机只写两个 JSON**
   - 新增 `svcdash/export.py: export_machine_snapshot(dest_dir)`：采集一次原始数据，按 `zh/en/ja` 各自脱敏，输出 `machine.json`（`ok/generated_at/pages`，曲线 `chartData` 放顶层）与 `magpie.json`（`ok/generated_at/snapshot`）。
   - `machine.json` 只含规格表列出的键；`goalsData.events` 去掉 `kind=="commit"`；不含 `pullrequests`、`githubContributions`、`chezmoiIssues`、`thTasks`、`activity`。
   - 曲线：读旧 `~/.cache/svc-dashboard-static/chart.json`，本次最多补 1 个点（无前值时最多再等 1 秒），去重留 48 点；禁止再睡 48 秒。
   - 额度刷新最多等 20 秒，超时用 `~/.cache/svc-dashboard/agent-quota-cache.json`；不得恢复 110 秒空等。
   - Magpie/PVE 失败沿用上一份成功字段并标 `stale: true`；系统与服务都采不到则不推送。

3. **改写发布脚本**
   - `scripts/publish_static_snapshot.sh` 只做：flock → 生成两个 JSON → 秘密扫描（替换后仍能 `json.loads`）→ 内容 hash 相同则跳过 → 临时 clone 只提交 `machine.json`、`magpie.json` 到 `github-data`（提交说明 `Update machine snapshot`）→ 冲突时 `pull --rebase` 重试最多 3 次。
   - 禁止：`git push -f`、push `gh-pages`、`git init` 整站、复制 `static/`、`node --check`、调用 `export_static` / `gather_static_payload` / `deploy_gh_pages`。

4. **单元与调度**
   - `systemd/svc-dashboard-static-publish.service` 增加 `MemoryMax=256M`、`CPUQuota=25%`、`TimeoutStartSec=180`。
   - timer 改 `OnCalendar=*-*-* 08,14,20:00:00`、`RandomizedDelaySec=5min`、`Persistent=false`；同步到 `~/.config/systemd/user/` 并 reload。
   - `github-snapshots.yml` cron 改 `7,22,37,52 * * * *`；推送前 `git pull --rebase` 重试 3 次，只 add `github-snapshots.json`，工作区里的 `machine.json`/`magpie.json` 不得丢。

5. **前端改读 JSON**
   - 新增统一的 GitHub data 加载器：先取 `git/ref/heads/github-data` 的 sha，用 `/<sha>/` 替换 raw URL，内存缓存 60 秒并合并并发请求。
   - `fetchStaticGoalsData`、`refreshHomePr`、`loadPullRequests`、`refreshGithubHeatmap`、任务页 `chezmoiIssues` 改读该 JSON，按键独立校验，失败保留上次成功。
   - 新增 machine 加载器：按 `BOOT.lang` 取 `pages`，填 `apiData`、`sysData`、`vmsData/vmsDetail`、`goalsData` 本地事件、`reposData`、`tasksData`、`tmuxData`、`runtimesData`、`agentDetails`、`magpieUsage*`、`homeQuotas`、`magpieGroupPreview`、`magpieNativeHas*`、`chartData`、`extensionsData`。
   - 进入用量页的 Magpie 原生视图时才请求 `magpie.json` 并设置 `window.SVC_MAGPIE_SNAPSHOT`。
   - 静态页禁止任何本机 dashboard `/api/` 请求；`generated_at` 写到更新时间处，超过 24 小时显示陈旧提示（三语 i18n）。

## 上线顺序（不可颠倒）

1. 停用户级 timer（`stop`，不要 `disable` 后忘记装回）。
2. 落地本机脚本与 `export_machine_snapshot`，手动跑一次；确认 `machine.json`、`magpie.json` 可读且 `github-snapshots.json` 仍在。
3. 前端改为读 JSON，合入 `main`（先不让 pages 覆盖 `gh-pages`）。
4. 跑 pages workflow 替换壳，浏览器逐页验收公网。
5. 确认新脚本不碰 `gh-pages` 后再启动每天三次的 timer。
6. 改 `github-snapshots.yml` cron 并手动 dispatch 一次，确认 PR 不依赖本机也变新。

第 4 步后若壳异常，回滚到上一份 `gh-pages` 提交；不要用旧脚本「修复」。

## 验收

- 本机手动跑一次：< 45 秒墙钟、< 256MB 峰值。
- 公网桌面 1440×900 与手机 390×844：首页贡献/PR 与 `github-snapshots.json` 的 `updated_at` 对得上；断开 `machine.json` 时 GitHub 区块仍在；系统/额度/服务时间与 `generated_at` 一致；控制台无 pageerror，网络里没有 `127.0.0.1`、局域网 IP 或 `/api/`。
- 测试覆盖：壳 BOOT 无本机/GitHub 数据键；`machine.json` 无 GitHub 键且事件无 commit；曲线不睡满；推送参数无 `gh-pages`/`--force`；前端单键校验；timer/service 配置值。
- `python3 dashboard.py --selftest`、`python3 scripts/verify_static_masking.py` 通过，改过的 JS 全部 `node --check`。

## 不做

- 不装 self-hosted runner；不把 PVE/Magpie/sudo/家目录凭据交给 Actions。
- 不改 `svc-dashboard.service` 的端口、启停、轮询或资源限制。
- 不新增第二个发布 timer；不把 `magpie.json` 烤回 HTML 或 `snapshot.js`。
- 不恢复本机 GitHub 采集或 `git log` 扫描。
- 文档同步：`AGENTS.md` 第八节与 `README.md` 中「每 15 分钟整站 force-push」的段落要改成新结构；活动页只继续折叠历史 `Update sanitized static snapshot` 提交。
