# 公网 SVC：GitHub Actions 公开快照与 Tailscale 私有实时版

这份文档描述当前架构。它替代了早期“本机采集后推送 machine.json / magpie.json”的设计草案。

## 当前边界

- `gh-pages` 只包含三语 HTML 壳、CSS、JS、图标和展示资源。
- `github-data/github-snapshots.json` 只由 GitHub Actions 生成，内容是公开 GitHub 提交、PR、贡献日历和公开活动。
- 本机不运行静态发布 timer、service 或看门狗，不把系统资源、额度、tmux、终端、路径、PVE 或 Magpie 数据推送到 GitHub。
- 本机系统资源和应用用量只通过现有 Tailscale 私有实时版查看；80 端口 `svc-dashboard.service` 的启停方式、轮询和资源限制不由本架构改变。
- GitHub Pages 页面不请求本机 `/api/`，也不保留旧的 `machine.json` / `magpie.json` 地址。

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
```

Pages workflow 只在页面资源或构建相关源码变化时运行，不使用本机数据。GitHub snapshot workflow 按 `7,22,37,52 * * * *` 运行，也可手动 dispatch；GitHub 托管调度可能晚于 cron。`repository_dispatch` 只能触发重新采集，不能把外部 payload 直接写进公开文件。

## 隐私与安全

1. Actions 采集公开 GitHub API 数据，不扫描本机仓库、家目录、终端或本机日志。
2. 公开快照生成前做结构验证和凭据扫描；活动、PR、贡献日历失败时独立保留上一份经过验证的区块。
3. Pages 构建使用 `scripts/build_public_shell.py`，BOOT 只含语言、图标和 `github-snapshots.json` 地址，并标记 `publicOnly: true`。
4. 静态资源通过 `scripts/verify_static_masking.py --shell DIR` 扫描密钥、邮箱、内网/Tailscale IP、家目录和私有域名。
5. 公开页面使用 HTTPS 地址；不要把 token、Cookie、Authorization header 或私有快照写入仓库。
6. 旧 `github-data` 历史中的机器/Magpie 快照已按授权重写清除；当前可达历史只包含公开 GitHub 快照。未来如果再发现公开敏感数据，仍需先备份、审计并明确授权后再重写历史。

## 页面新鲜度

- 页面首次打开会读取公开 GitHub 快照。
- 首页、活动页和 PR 页共用一个刷新调度器：可见页面约每 120 秒检查一次，切回前台和手动刷新会立即检查。
- 页面先检查 `github-data` 分支 SHA，SHA 不变时不重复下载 JSON；SHA 变化时读取不可变提交地址，并保留最近一次有效数据。
- GitHub API、PR 或贡献日历的单独失败不会清空其他区块；页面显示区块更新时间和延迟状态。
- 公开快照不承诺系统资源或额度的新鲜度，因为这些数据不在公网发布链中。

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

## 不要恢复的旧路径

以下本机路径已经停用并从仓库移除，不应重新安装：

- `scripts/publish_static_snapshot.sh`
- `systemd/svc-dashboard-static-publish.service`
- `systemd/svc-dashboard-static-publish.timer`
- `svcdash/export.py` 的本机静态快照采集入口
- `push-activity.yml` 直接写入事件 payload 的旧路径
