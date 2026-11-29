# svc-dashboard 公网快照拆分 Goal（完成记录）

> 当前架构与后续维护规则以 `docs/public-snapshot-split.md` 为准。

## 最终边界

- `gh-pages` 只由 GitHub Actions 构建公开 HTML/CSS/JS 壳。
- `github-data/github-snapshots.json` 只由 GitHub-hosted Actions 采集公开 GitHub 活动、PR 和贡献日历。
- 本机不运行 SVC 静态发布 timer、service、看门狗或快照导出模块。
- 本机 CPU、内存、磁盘、额度、tmux、终端、PVE 和 Magpie 状态只在 Tailscale 私有实时版查看，不推送到 GitHub。
- 静态页面不访问本机 `/api/`，不包含机器快照 URL，不发布本机资源数据。
- 旧 `github-data` 历史已按授权重写；可达历史中不再包含 `machine.json` / `magpie.json`。

## 已完成的实现

1. **GitHub Actions 公开链路**
   - Pages workflow 在页面代码变化时构建 data-free shell。
   - GitHub snapshot workflow 按 15 分钟计划运行，并支持手动 dispatch。
   - `repository_dispatch` 只作为重新采集信号，不直接信任外部 payload。
   - Activity、PR、贡献日历独立校验；PR GraphQL 失败时使用公开 REST Search fallback。

2. **公网隐私边界**
   - BOOT 标记为 `publicOnly`，只包含模板资源和 `github-snapshots.json` 地址。
   - Pages 壳不含机器数据、额度、终端、路径、私有域名、内网 IP 或本机 API。
   - 历史敏感机器快照已从 `github-data` 可达历史中移除。

3. **本机资源边界**
   - 已删除本机快照发布脚本、导出模块和 systemd 单元。
   - 已清理用户级安装单元与旧快照缓存。
   - `svc-dashboard.service` 保持原配置和运行状态，未因本任务重启。

## 验收命令

```bash
node --test tests/public_github_freshness.test.mjs
python3 -B -m unittest discover -s tests
python3 scripts/build_public_shell.py /var/tmp/svc-public-shell
python3 scripts/verify_static_masking.py --shell /var/tmp/svc-public-shell
python3 scripts/verify_static_masking.py --self-test
```

## 未闭合外部配置

GitHub API 的 Pages `https_enforced` 仍为 `false`。当前配置的自定义域 HTTPS 证书和 HTTPS 访问正常，但 HTTP 请求仍返回 200 而不是跳转。要启用强制 HTTPS，需要 GitHub Pages 自定义域证书完成验证，或具备 DNS/Cloudflare 区域管理权限；这不是本机代码或 SVC 服务问题。
