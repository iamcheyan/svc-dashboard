# 公网 SVC 的页面壳与快照发布

## 当前边界

- `gh-pages` 只包含三语 HTML 壳、CSS、JS、图标和展示资源。
- `github-data/github-snapshots.json` 只由 GitHub Actions 生成，内容是公开 GitHub 提交、PR、贡献日历和公开活动。
- 本机只运行受限 oneshot 快照任务，每 30 分钟生成脱敏 `machine.json` / `magpie.json`；不运行常驻看门狗或后台发布进程。
- 快照公开显示聚合系统资源、服务、Agent、模型用量、额度和路由状态；账号、Token、命令、路径、终端和私密正文做字段级脱敏/掩码。80 端口 `svc-dashboard.service` 的启停方式、轮询和资源限制不由本架构改变。
- GitHub Pages 通过 HTTPS 读取三个独立的 JSON 快照。Tailscale 私有版的首页系统指标、趋势、额度和用量也读取同一公开快照。实时路由、服务操作和终端继续通过私有 API 提供。

## 发布链

```text
main 的模板源码
      │ push / workflow_dispatch
      ▼
GitHub Actions: pages.yml
      ▼
gh-pages: HTML/CSS/JS 壳

公开 GitHub API
      │ GitHub-hosted Actions
      ▼
github-data/github-snapshots.json

本机系统和 Magpie
      │ 受限 systemd oneshot
      ▼
github-data/machine.json + magpie.json
```

Pages workflow 只在页面资源或构建相关源码变化时运行，不使用本机数据。GitHub snapshot workflow 按 `7,22,37,52 * * * *` 运行，也可手动 dispatch；GitHub 托管调度可能晚于或漏掉 cron。本机每 30 分钟的 oneshot 在成功发布机器 JSON 后，只读 GitHub 上的活动快照时间；若超过 45 分钟且最近 30 分钟未请求过，则向现有 GitHub 托管 workflow 发送一次重新采集信号，最长等待 24 秒。它不读取提交正文或采集 GitHub 活动，故障时也不阻断机器快照。`repository_dispatch` 只能触发重新采集，不能把外部 payload 直接写进公开文件。

## 隐私与安全

1. Actions 采集公开 GitHub API 数据，不扫描本机仓库、家目录、终端或本机日志。
2. 公开快照生成前做结构验证和凭据扫描；活动、PR、贡献日历失败时独立保留上一份经过验证的区块。
3. Pages 构建使用 `scripts/build_public_shell.py`。BOOT 只包含页面配置和三个快照的地址。
4. 静态资源通过 `scripts/verify_static_masking.py --shell DIR` 扫描密钥、邮箱、内网/Tailscale IP、家目录和私有域名。
5. 公开页面使用 HTTPS 地址；不要把 token、Cookie、Authorization header 或私有快照写入仓库。
6. 本机在推送前对两个 JSON 做字段脱敏和凭据扫描。GitHub 上的快照可以直接下载，因此网页马赛克只是对已脱敏字段的显示效果。

## 页面新鲜度

- 页面首次打开会读取公开 GitHub 快照。
- 首页、活动页和 PR 页共用一个刷新调度器：可见页面约每 120 秒检查一次，切回前台和手动刷新会立即检查。
- 页面先检查 `github-data` 分支 SHA，SHA 不变时不重复下载 JSON；SHA 变化时读取不可变提交地址，并保留最近一次有效数据。
- GitHub API、PR 或贡献日历的单独失败不会清空其他区块；页面显示区块更新时间和延迟状态。
- 本机快照每 30 分钟更新，最多有 2 分钟随机延迟。任务限制为 25% CPU、512 MiB 内存和 180 秒运行时间。

## 相关检查

```bash
# 壳构建与隐私扫描
python3 scripts/build_public_shell.py /var/tmp/svc-public-shell
python3 scripts/verify_static_masking.py --shell /var/tmp/svc-public-shell

# 公开页面浏览器新鲜度回归
node --test tests/public_github_freshness.test.mjs

# 全部 Python 回归
python3 -B -m unittest discover -s tests

# 查看 Actions 与公开分支
 gh run list --workflow github-snapshots.yml
 git ls-remote origin refs/heads/gh-pages refs/heads/github-data
```

## 本机试跑

`scripts/publish_static_snapshot.sh --dry-run NEW_OUTPUT_DIR` 在本机生成并扫描两个 JSON，供部署前检查。`NEW_OUTPUT_DIR` 使用尚未创建的目录。
