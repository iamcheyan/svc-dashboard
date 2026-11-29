# 公网站数据拆分：模板 / GitHub JSON / 本机 JSON

给实现者。本文是要做的全部范围。不要顺手改 80 端口常驻服务，不要加新的 systemd 单元，不要把本机采集改回扫 `git log`。

用户要的结果：

- 外网打开 `https://svc.${GITHUB_REPOSITORY_OWNER}.com` 时，公开仓库的提交、PR、合并、贡献日历跟着 GitHub Actions 更新，不依赖本机有没有推过网站。
- 额度、Token 余额、系统折线、端口、tmux、虚拟机这些本机状态外网仍然能看，但一天几次即可。
- 本机不再每 15 分钟重建并 force-push 整站 `gh-pages`。本机只把脱敏后的小 JSON 推到 `github-data`。
- 页面模板（HTML / CSS / JS / 图标 / Magpie 展示资源）随代码变更由 Actions 发布到 `gh-pages`。

## 现在为什么慢

有两条发布线，绑在了一起。

| 产物 | 谁写 | 内容 |
|---|---|---|
| `github-data` 分支的 `github-snapshots.json` | `.github/workflows/github-snapshots.yml` | 公开推送、PR、贡献日历、chezmoi issues 占位 |
| `gh-pages` 整站 | 用户级 `svc-dashboard-static-publish.timer` → `scripts/publish_static_snapshot.sh` | 把本机状态烤进 `index.html` 的 `window.__BOOT__`，再 force-push |

公网页面几乎不读 JSON。`svcdash/export.py` 的 `gather_static_payload()` 把服务、系统、曲线、额度、PR、贡献日历全部写进 HTML。因此：

- 活动页提交已经会再拉 `github-snapshots.json`（`static/app.js` 的 `fetchStaticGoalsData`，约 120 秒）。
- PR 和贡献日历不会。静态页用 `BOOT.pullrequests`、`BOOT.githubContributions`（`refreshHomePr`、`loadPullRequests`、`refreshGithubHeatmap`）。Actions 更新了 JSON，外网 PR 列表要等本机下一次整站推送。
- 本机 timer 的 `OnCalendar` 是 `*-*-* 06..23:00/15:00`。每次运行复制 `static/`、脱敏全部 JS、`node --check`、采 48 个 1 秒曲线点（`_static_chart_history` 里 `time.sleep(1)`）、`refresh_quota()` 后最多再等 110 秒、Magpie 与 PVE 全部 `force=True`，然后 `git init` 整站并 `git push -f origin gh-pages`。

2026-11-29 下午约 5 小时成功发布 26 次。每次大约 50–71 秒 CPU，内存峰值 291MB 到 2.1GB。用户级 service 没有 `MemoryMax`。几乎每次 hash 都变，因为烤进 HTML 的时间戳和采样在变。

`github-snapshots.yml` 的 schedule 在 `8a296f6` 里是 `17 * * * *`（每小时第 17 分）。外网 GitHub 数据的新鲜度最多就是这个周期，而且 PR 还被本机整站再挡一层。

80 端口的 `svc-dashboard.service` 是另一回事：内网实时页和启停操作。这次不要改它的启停方式、轮询间隔和 `MemoryMax`。

## 目标结构

```text
main
  模板源码
        │  push 到 main，且动到页面资源时
        ▼
gh-pages          只有壳：index*.html + static/**
                  BOOT 里没有本机数据，也没有 PR / 贡献日历
                  由 Actions 发布，本机禁止再 push

github-data
  github-snapshots.json    Actions 独占。提交 / PR / 合并 / 贡献日历
  machine.json             本机独占。系统、额度摘要、服务、tmux、任务计时器、虚拟机
  magpie.json              本机独占。用量页的 Magpie 原生快照
```

三个文件不要互相覆盖。禁止 force-push 任一条数据分支。`github-data` 上一次提交只允许改自己的文件。

外网页面：

- 打开就拉 `github-snapshots.json`。活动、PR、首页 PR、贡献日历、贡献仓库排名都用这一份。活动或 PR 或首页可见时每 120 秒重拉。
- 打开时拉一次 `machine.json`。用户按刷新再拉。不要为它做定时轮询。
- 只有进入用量页的 Magpie 原生视图时才拉 `magpie.json`。首页额度只用 `machine.json` 里的摘要。
- 两个数据文件任一失败，另一边照常渲染。GitHub 文件失败时保留上次成功的结果；没有上次结果才显示现有的空状态文案。

## 文件归属

`machine.json` 和 `magpie.json` 的正文继续走现有脱敏函数，不要新写一套打码规则。采集一次原始数据，再按 `zh` / `en` / `ja` 各脱敏一次。占位符来自 `svcdash/privacy.py` 的 `red(kind, lang)`，三种语言字符串不同，所以 JSON 里按语言分份，页面只取 `BOOT.lang` 对应的那份。

### 留在 HTML 壳里的 BOOT

只放模板自己的东西，随 `gh-pages` 发布，不随本机数据变：

- `static: true`，`readonly: true`，`auto: 0`
- `lang`，`t`，`icons`，`iconFiles`，`redactRe`
- `githubSnapshotUrl`：`https://raw.githubusercontent.com/<owner>/<repository>/github-data/github-snapshots.json`
- `machineSnapshotUrl`：同分支的 `machine.json`
- `magpieSnapshotUrl`：同分支的 `magpie.json`

不要再写 `githubActivityUpdatedAt`。`fetchStaticGoalsData` 里 `data.updated_at < BOOT.githubActivityUpdatedAt` 会把比「上次烤制」更旧的快照丢掉；壳里不再烤 GitHub 数据之后，这条比较会把合法快照拒绝掉。删掉这一个比较，保留「比当前已显示的 `publicActivity.updated_at` 更新才替换」。

### `github-snapshots.json`（已有，Actions 继续写）

现有键保持不变：`ok`，`updated_at`，`activity`，`githubContributions`，`pullrequests`，`chezmoiIssues`。

构建脚本仍是 `scripts/build_github_snapshot.py`。它必须继续只在 `GITHUB_ACTIONS=true` 且 `RUNNER_ENVIRONMENT=github-hosted` 时运行。不要在本机 timer 里调用它，也不要恢复任何本机 GitHub 采集服务。

`chezmoiIssues` 现在是私有仓库占位（`private_repository_unavailable`）。公网任务列表继续读这个键。不要为了让任务页有内容去采私有 issue 正文。

schedule 改为每 15 分钟：`7,22,37,52 * * * *`。不要用 `*/5`。页面会直接读这个文件，15 分钟就是外网 PR 和提交的延迟上限。workflow 的 `push.paths` 过滤保持原样。

推送前 `git pull --rebase`，失败则重试最多 3 次。只 `git add github-snapshots.json`。工作区里已有的 `machine.json` / `magpie.json` 必须留在检出里，不能被提交删掉，也不能因为 rebase 冲突被重置掉。内容无变化则不提交。

### `machine.json`（本机新写）

```json
{
  "ok": true,
  "generated_at": 0,
  "pages": {
    "zh": {},
    "en": {},
    "ja": {}
  }
}
```

`generated_at` 是 Unix 秒。每个 `pages.<lang>` 只放下面这些键，形状与今天烤进 BOOT 的对应对象相同，这样前端搬字段而不是重写渲染：

| 键 | 来源 | 备注 |
|---|---|---|
| `apiData` | `procscan.gather` + `sanitize_services_for_public` | 原始扫描只做一次，三种语言只重复脱敏 |
| `sysData` | `sysinfo.sys_info` + `deep_sanitize` | |
| `chartData` | 见下方曲线 | 三种语言共用同一数组，可以放在顶层 `chartData`，不要复制三份 |
| `goalsData` | `goals.scan_goals`、`parse_completed_goals`、`parse_watchdog_events` | `events` 里去掉 `kind == "commit"`。提交只来自 GitHub JSON |
| `reposData` | `repos.repo_stats` + `deep_sanitize` | 本机仓库统计，允许慢 |
| `tasksData` | `tasks.scan_tasks` + `deep_sanitize` | systemd timer / cron，不是 GitHub issue |
| `tmuxData` | `agents.scan_tmux_full` + `sanitize_tmux_for_public` | 终端正文必须仍是 `red("term", lang)` |
| `runtimesData` | `scan_runtimes` + `sanitize_runtimes_for_public` | 保留额度百分比、重置时间、用量；账号标识继续打掉 |
| `agentDetails` | `inspect_agent_detail(..., for_public=True)` | 沿用现有公网视图 |
| `tl` | `sanitize_tools_conf_for_public` | 主机继续是占位，不写真实 IP |
| `extensionsData` | `extensions.public_inventory` | |
| `vmsData` / `vmsDetail` | 现有 PVE 采集 + 现有公网脱敏 | PVE 失败则该键 `ok: false`，不要让整份文件失败 |
| `magpieUsage` / `magpieUsagePeriods` / `magpieRouting` / `magpieProviders` | 现有 `svcdash/magpie.py` 读取与 `sanitize_magpie_*_for_public` | 首页和用量摘要用 |
| `homeQuotas` | `magpie_native.public_home_quotas` 的结果；若只能从 `public_snapshot()` 拿到，就只把 `homeQuotas` 和 `group_preview` 摘进来 | 首页今日用量不要等 `magpie.json` |
| `magpieGroupPreview` | `public_group_preview` | |
| `magpieNativeHasRouting` / `magpieNativeHasUsage` | 与现在 `gather_static_payload` 相同的布尔值 | 前端 `ensureNativeMagpie` 已在用 |

不要把 `pullrequests`、`githubContributions`、`chezmoiIssues`、`thTasks`、`activity` 放进这个文件。

额度刷新：可以调用 `refresh_quota()`，但最多再等 20 秒。超时就用 `quota_snapshot()` 的磁盘缓存（`~/.cache/svc-dashboard/agent-quota-cache.json`）。不要保留现在的 110 秒空等。

曲线：不要在一次发布里睡满 48 秒。读 `~/.cache/svc-dashboard-static/chart.json` 的旧点，本次只追加当前 `sysinfo.sys_chart_info()` 的 1 个点（CPU 还没有前值时最多再等 1 秒补第二点），按 `t` 去重，只留最后 48 个，写回缓存并放进 JSON。静态页现有的回放逻辑继续播这串点。点少的时候就少播，不要为了凑 48 点阻塞。

Magpie 或 PVE 调用失败时用上一份成功字段，并在该对象上加 `stale: true`。上一份也没有则给现有渲染能识别的空对象（`ok: false`）。整份 `machine.json` 仍然 `ok: true`，只要系统和服务这两块采到了。两块都失败则不要推送，保留分支上的旧文件。

### `magpie.json`（本机新写，懒加载）

```json
{
  "ok": true,
  "generated_at": 0,
  "snapshot": {}
}
```

`snapshot` 就是现在写进 `static/magpie-native/snapshot.js` 的那个对象（`magpie_native.public_snapshot()`）。页面拿到后赋给 `window.SVC_MAGPIE_SNAPSHOT`。仓库里的 `static/magpie-native/snapshot.js` 保持 `window.SVC_MAGPIE_SNAPSHOT = null`，不要在发布时改这个文件，也不要把它复制进一份新的网站树。

`public_snapshot()` 失败时不推 `magpie.json`，分支上留着上一份。`machine.json` 仍然可以推。

体积预算：`machine.json` 压完后小于 1.5MB，`magpie.json` 小于 8MB。超出就先减少 `public_snapshot()` 里请求明细的行数，沿用「只留最近采样」这条已有规则，不要再加字段。

## 本机发布脚本

改 `scripts/publish_static_snapshot.sh`，不要另写一个 timer。

脚本只做：

1. `flock`，锁被占用就退出 0。
2. 调一个新的 Python 入口采集并脱敏，写出两个 JSON 到临时目录。建议放在 `svcdash/export.py` 的新函数 `export_machine_snapshot(dest_dir)`，把现在 `_collect_static_snapshot()` 里本机采集和脱敏收进去。`export_static()` / `deploy_gh_pages()` 不再被这个 timer 调用。
3. 对两个 JSON 跑现有秘密扫描（`scan_for_secrets`，以及脚本里已有的邮箱、内网 IP、NAS 路径替换）。扫描或替换之后 JSON 必须仍能 `json.loads`。命中无法安全替换的秘密则退出非 0，不推送。
4. 与 `~/.cache/svc-dashboard-static/last-machine.sha256` 比较两个文件的内容 hash。相同则打印跳过并退出 0。不要再对整站做 hash。
5. 在临时 clone 里只提交 `machine.json` 和 `magpie.json` 到 `origin/github-data`。提交说明固定为 `Update machine snapshot`。身份沿用现在的 bot 名即可。
6. 推送被拒绝时 `pull --rebase` 再推，最多 3 次。rebase 时不要改 `github-snapshots.json`。
7. 成功后才写入 hash 文件。

禁止出现在这个脚本里：

- `git push -f`，以及对 `gh-pages` 的任何 push
- `git init` 一份完整站点
- 复制 `static/`、对 JS 跑 `node --check`
- 调用 `export_static`、`gather_static_payload`、`deploy_gh_pages`

`systemd/svc-dashboard-static-publish.service` 增加：

```ini
MemoryMax=256M
CPUQuota=25%
TimeoutStartSec=180
```

`systemd/svc-dashboard-static-publish.timer` 改为每天三次：

```ini
OnCalendar=*-*-* 08,14,20:00:00
RandomizedDelaySec=5min
Persistent=false
```

改完仓库文件后，同步到已经安装的用户单元并重载：

```bash
cp systemd/svc-dashboard-static-publish.service ~/.config/systemd/user/
cp systemd/svc-dashboard-static-publish.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user restart svc-dashboard-static-publish.timer
```

在切到新脚本之前，先 `systemctl --user stop svc-dashboard-static-publish.timer`，避免旧脚本在改到一半时再 force-push 一次 `gh-pages`。新脚本确认不会碰 `gh-pages` 之后再启动 timer。不要 `disable` 之后忘了装回去。

用户级 service 现在没有内存上限，这是 2.1GB 峰值的原因。新限制写进仓库单元，不只写进本机 drop-in。

## 模板如何上 gh-pages

新增 `.github/workflows/pages.yml`。

触发：

- `workflow_dispatch`
- `push` 到 `main`，路径限于 `static/**`、`svcdash/render.py`、`svcdash/i18n.py`、`svcdash/icons.py`、`svcdash/export.py`、`svcdash/privacy.py`、以及这个 workflow 自己

不要加 schedule。模板没有数据变化，不需要定时构建。GitHub Pages 每小时大约 10 次构建的额度留给真正的代码推送。

job：

1. checkout `main`。
2. 生成网站目录：三个语言的 `index.html` / `index-en.html` / `index-ja.html`，复制 `static/`（含 `magpie-native`），写 `.nojekyll` 和 `CNAME`（内容 `svc.${GITHUB_REPOSITORY_OWNER}.com`，可用仓库里已有的默认域名，不要从本机环境读）。
3. HTML 里的 BOOT 只有「留在 HTML 壳里的 BOOT」那一节的键。确认生成结果里没有 `apiData`、`sysData`、`pullrequests`、`githubContributions`、`runtimesData`、`magpieUsage`。
4. 对生成的 JS 跑 `node --check`。这一步在 Actions 上做，不在本机 timer 做。
5. 跑 `python3 scripts/verify_static_masking.py` 能覆盖的静态脱敏检查。壳里不该出现内网 IP、Tailscale IP、真实邮箱。源码本来就不应有这些；检查失败就不要推。
6. 把该目录推到 `gh-pages`。使用检出后提交变更的方式，不要 `git push -f` 一个新建的空历史，除非首次迁移时分支历史必须替换——迁移只允许做一次，并且目录里必须已经有 `CNAME` 和 `.nojekyll`。之后的运行只提交壳文件的变化。

壳页面的资源版本号继续按文件内容做 cache-bust（现在 `export_static` 里对 `app.css` / `app.js` / `magpie-view.js` 的 sha256 前 12 位）。

## 前端要改的读取点

`static/app.js` 在 `BOOT.static` 时今天直接读 BOOT。改成读上面两个 JSON 填进同一批变量，渲染函数尽量不动。

新增一个加载器，活动页现有的 SHA 绕过方式要复用，不要每个调用各写一遍：

1. `GET https://api.github.com/repos/<owner>/<repository>/git/ref/heads/github-data`，`cache: 'no-store'`。
2. 用返回的 commit sha 把 raw URL 里的 `/github-data/` 换成 `/<sha>/`，避开 raw 的缓存。
3. 再拉对应 JSON，`cache: 'no-cache'`。

GitHub 加载器返回整份 `github-snapshots.json`，内存缓存 60 秒，进行中的请求合并成一个。下面几处改读它，不再读 BOOT 上的烤制副本：

- `fetchStaticGoalsData`：只用其中的 `activity`。与 `machine.json` 的 `goalsData.events`（已无 commit）按现在的方式合并、按时间排序。
- `refreshHomePr` 和 `loadPullRequests`：用 `pullrequests`。
- `refreshGithubHeatmap`：用 `githubContributions`。
- 任务页 `BOOT.chezmoiIssues`：用 `chezmoiIssues`。

这些字段的校验保持现有严格程度（PR 的公开过滤、提交 URL 必须是 `https://github.com/.../commit/<40 hex>`）。校验失败则丢弃这一次，保留上次成功的数据。不要因为 activity 校验失败就把同一份 JSON 里的 PR 也丢弃：按键校验。

`machine.json` 加载后，按 `BOOT.lang` 取 `pages`，赋给现在这些 BOOT 读取点所用的数据。静态分支要改的位置：

- `load` 里的 `BOOT.apiData` / `BOOT.sysData` / `BOOT.vmsData`
- `BOOT.goalsData`（`fetchStaticGoalsData` 的本地事件那一半）
- `BOOT.reposData`
- `BOOT.tasksData`，以及约 8056 行的静态任务读取
- `BOOT.tmuxData`（约 892、3687、8536 行）
- `BOOT.runtimesData`、`BOOT.agentDetails`
- `BOOT.magpieUsage`、`BOOT.magpieUsagePeriods`、`BOOT.magpieRouting`、`BOOT.magpieProviders`、`BOOT.homeQuotas`、`BOOT.magpieGroupPreview`、`BOOT.magpieNativeHasRouting`、`BOOT.magpieNativeHasUsage`
- `BOOT.chartData`
- `BOOT.extensionsData`
- `BOOT.vmsDetail`

加载完成前，这些区域保持现在的加载中骨架。不要用空数组冒充「机器上没有服务」。`generated_at` 写到页面已有的更新时间位置；超过 24 小时在该时间旁显示现有的陈旧提示文案（PR 行已有 `pr_stale` 这一类，系统块没有的话就加一条短的 i18n，三种语言都加）。

用量页打开 Magpie 原生视图时拉 `magpie.json`，成功后设置 `window.SVC_MAGPIE_SNAPSHOT` 再走现有 `ensureNativeMagpie`。失败就保持现在的「静态快照不可用」行为，不要请求 `/api/magpie/native/*`。静态页禁止出现任何本机 dashboard API 请求。

首页固定读 `machine.json` 的 `homeQuotas`，不要读用量页当前选中的周期。这是现有约定，保留。

## 上线顺序

顺序错了，公网会在一段时间内既没有旧的烤制数据，也还没有新 JSON。

1. 停掉用户级 timer。
2. 落地新的本机脚本和 `export_machine_snapshot`。手动跑一次。确认 `https://raw.githubusercontent.com/<owner>/<repository>/github-data/machine.json` 和 `magpie.json` 可读，且 `github-snapshots.json` 还在。
3. 前端改为优先读 JSON。这一步可以先合进 `main`，但先不要让 pages workflow 覆盖 `gh-pages`。此时公网仍是旧整站，行为不变。
4. 跑 pages workflow，用壳替换 `gh-pages`。立刻用浏览器打开公网首页、活动（记录和 PR）、用量、服务。GitHub 区块有数，本机区块来自第 2 步的 JSON。
5. 确认本机脚本的下一次运行不会 push `gh-pages` 之后，再启动每天三次的 timer。
6. 改 `github-snapshots.yml` 的 cron 并手动 `workflow_dispatch` 一次，确认 PR 列表在不跑本机脚本的情况下变新。

第 4 步之后如果壳有问题，用上一份 `gh-pages` 提交恢复。不要用旧的 `publish_static_snapshot.sh` 去「修」，它会把整站 force-push 又装回来。

## 文档要一起改

`AGENTS.md` 第八节和 `README.md` 里关于「每 15 分钟本机导出并 force-push gh-pages」的段落改成上面的结构。活动页「自动发布提交折叠」只继续匹配历史里的 `Update sanitized static snapshot`。新的 `Update machine snapshot` 在 `github-data` 上，公开活动采集已经忽略 `github-data` 和 `gh-pages`，保持这个忽略列表。

## 测试

至少覆盖：

- 壳 HTML 的 BOOT 不含 `apiData`、`sysData`、`pullrequests`、`githubContributions`、`runtimesData`。
- `machine.json` 不含上述 GitHub 键；`goalsData.events` 没有 `kind == "commit"`；服务的 `cmdline` 是占位符；tmux `preview` 不是真实终端输出；工具主机不是真实 IP。
- 曲线函数在一次调用里睡眠不超过 1 秒，并且会保留缓存里的旧点。
- 本机脚本的推送参数里没有 `gh-pages`，也没有 `--force` / `-f`。用假的 git 命令断言即可，不要在测试里真的推。
- 前端加载器：一份 JSON 里 activity 不合法时，PR 和贡献日历仍然采用各自合法的键。
- `systemd/svc-dashboard-static-publish.timer` 的 `OnCalendar` 是每天 `08,14,20`，service 含 `MemoryMax=256M`。
- `python3 dashboard.py --selftest` 和 `python3 scripts/verify_static_masking.py` 通过。改过的 JS 全部 `node --check`。

## 验收

在本机手动跑一次新脚本，记录墙钟时间和 `systemd-run` 或 service 日志里的内存峰值。目标是一次运行小于 45 秒墙钟、小于 256MB。若 Magpie 本机接口本身超过这个时间，把超时打在 Magpie 采集上并回退到缓存，不要把整个脚本的超时放宽回 110 秒。

浏览器看公网，桌面 1440×900 和手机 390×844 都要看：

- 首页贡献日历和 PR 来自 `github-snapshots.json`（把该文件的 `updated_at` 和页面上的时间对上）。
- 断开 `machine.json` 的请求时，贡献和 PR 仍在，系统区块是失败或陈旧，而不是整页空白。
- 系统折线、额度、服务列表的时间和 `machine.json` 的 `generated_at` 一致。
- 打开用量里的 Magpie 原生视图才会请求 `magpie.json`。
- 控制台没有 pageerror。静态页的网络请求里没有 `http://127.0.0.1/`、局域网 IP 或本机 dashboard 的 `/api/`。

内网 80 端口服务这次不改，所以不用为它做行为回归。公网确认之后再把 timer 打开。

## 不要做

- 不要在这台机器上装 GitHub self-hosted runner。
- 不要把 PVE、Magpie、sudo 或家目录凭据写进 Actions secrets 来让托管 runner 反连本机。
- 不要删 `svc-dashboard.service`，不要改成 socket 激活，不要改桌面 10 秒刷新。
- 不要新增第二个发布 timer。
- 不要为了省事把 `magpie.json` 再烤回 `index.html` 或 `snapshot.js`。那会把整站发布做回来。
