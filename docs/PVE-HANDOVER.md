# SVC dashboard：PVE 工作接管记录

核对日期：2026-12-20（PVE 工作树和 Debian 退役备份只读核验；未部署或改动 Debian）。

## 已确认的工作副本

- PVE 工作目录：`/home/tetsuya/development/svc-dashboard`。
- 当前分支：`fix/static-activity-freshness`，HEAD `ef5e424`（`Fix PVE Magpie console link`），与其配置的 `origin/fix/static-activity-freshness` 一致；当前提交相对 origin 无 ahead/behind。
- PVE 工作树无已跟踪修改或未跟踪文件；有被 `.gitignore` 忽略的 Python `__pycache__/*.pyc`，不可复制/提交。
- 项目是纯 Python 标准库后端 + 静态 HTML/CSS/JS；入口 `dashboard.py`，后端 `svcdash/`，前端 `static/`，测试在 `tests/`。主开发/隐私/部署约束见根目录 `AGENTS.md`，功能说明和命令见 `README.md`。
- `python3 dashboard.py --selftest`：16 项中 14 项通过、2 项失败/错误。`test_completed` 因本机缺少 `/home/tetsuya/.omp/logs/goal-completed.log` 报 `FileNotFoundError`；`test_no_hardcoded_cjk_ui` 在 `static/app.js:280` 报“未知”“不明”。其余测试与 live dry-run 完成，未修改代码或伪造数据。
- `python3 -m unittest tests.test_public_shell`：2 项通过。这不是浏览器验收，也不抵消 selftest 的两项失败/错误。

## Debian 对照、归档与分叉

### 当前状态和旧会话

- 旧会话最新记录称 `55ce479` 已推送 `main`，Pages 构建/隐私审计通过；浏览器自动化因跳转后过早读取未通过，所以不能声称完成真实浏览器验收。
- 本轮只执行 `git fetch origin main` 更新 PVE 的本地远程跟踪引用，没有推送或部署。PVE 当前 `origin/main` 为 `55ce479`。语言修复本身已在 PVE：`scripts/build_public_shell.py` 预置 `<html class="is-readonly">`，PVE `tests/test_public_shell.py` 也有对应测试。PVE 整体并非 main 的快进副本。
- Debian 活动路径 `/home/tetsuya/development/svc-dashboard` 已不存在；但在退役备份找到了项目归档，故“活动工作树不存在，完整归档可读”，不是“项目源码无备份”。
- Debian 系统级 unit `/etc/systemd/system/svc-dashboard.service` 当前 `inactive`、`disabled`，ExecStart 指向缺失的活动路径。Debian 用户级仪表盘、静态快照发布定时器及已退役的本机 GitHub 活动采集单元均未运行；其中旧活动采集单元已屏蔽，静态快照发布定时器已停用。未启动、重启、修改、启用或禁用任何服务。

### Debian 退役备份（原件保持未修改）

- `/home/tetsuya/.local/state/svc-dashboard-retired-20261219-221331/svc-dashboard.tar.gz`：390,017,782 bytes；SHA-256 `9b5f5559a8782d869bdddbbc4ed56f3c65e64725eb4d3356da501121627652aa`。归档包括完整 `svc-dashboard/`、`.git`、源码和辅助文件。
- 同目录 `all-local-branches.bundle`：176,448,650 bytes；SHA-256 `c6e9fd3f478da0089dbff431bdc448a19a2422a3b4acd5c4cd347f73da13cf24`。列有 `fix/static-activity-freshness`、`main`、`origin/main`、多个本地 Cindy 分支、两条会话 savepoint、stash 以及旧 worktree refs。
- 2026-12-20 已将上述两份备份完整复制到 PVE 的 `/home/tetsuya/.local/state/svc-dashboard/debian-handoff-20261220/`，逐份 SHA-256 与 Debian 原件匹配，目录权限 0700、文件权限 0600；未覆盖任何现有文件。Debian 的 `goal-completed.log` 也复制到同目录并校验 SHA-256 `cbbb6a2e105e1f5c5823a26d470bf6362133e8f19f32bb918fb9726a53440996`。旧日志作为 Debian 历史单独保存，未放到 PVE 实时任务日志路径，避免误认旧任务为 PVE 任务。
- 为审计归档内容，在 Debian 临时隔离目录解包后只运行 Git 状态/差异/refs 检查，随后删除本轮创建的临时目录；备份原件未改动。归档活动 HEAD 是 `75c6743`，分支 `fix/static-activity-freshness`；tracked 工作树干净，未发现非忽略未跟踪文件。忽略的缓存/截图类文件仍在归档里。
- PVE 历史包含相同 `75c6743` 基线，并在其上有三项提交：`e60ecc3`、`fc01752`、`ef5e424`。因此 PVE 当前工作不是从 Debian 消失的未知版本，它的这个功能分支基线与退役归档一致。
- 归档还保存本地 `main` tip `1d9d8ee`（2026-12-02）；相对归档 `origin/main`（`55ce479`）差异统计约 39 个文件。该 main 与 PVE `fix/static-activity-freshness` 不是可互换的单一工作线，不能直接切换或覆盖。PVE 对当前 `origin/main` 同样分叉；两侧独有提交必须逐项审阅。
- Stash `40acfe2`（`Retire local GitHub activity collector`）只涉及 README 与一个脚本。目标会话 Cindy savepoint `1d81a26` 的父子树没有文件差异，不能恢复额外源码。退役归档时活动工作树无未提交 tracked 内容；旧对话中“未提交 Dock/语言/网关”不代表 2026-12-19 仍处于未提交状态。
- 已检查 Debian `/home/tetsuya` 的 Git roots/名称、`development` 与 `.worktrees`（限定深度）、`development/old-worktree`（不存在）、`/mnt`、`/media`、`/srv`、`/opt`、`/var/backups`、`~/.local/share` 相关命名、缓存与挂载点。除退役归档外没有找到活动源码树或另一份明确的 SVC 命名备份；`/var/backups` 仅见系统包管理备份。发现 `/data/NAS` CIFS 挂载，但宽范围递归搜索超时后停止，NAS 内容未穷尽。
- Debian `.omp/svc-dashboard`、`.config/svc-dashboard`、`.local/state/svc-dashboard`、`.cache/svc-dashboard` 及 `development/.cache/svc-dashboard` 只检查了目录元信息，没有读取/搬运其中运行数据或凭据。
- 旧 Debian 会话历史已通过 `cindy_helper.get_chat_history` 读取相关语言修复及最新报告；这不表示旧会话消息迁移到新的 PVE 会话。

## PVE 测试工具

- Node.js 24（含 npm/npx）和 ImageMagick 7（`convert`、`identify`、`magick`、`import`）已安装到 PVE 用户目录；入口为 `~/.local/bin/`，真实文件在 `~/.local/opt/`。前端浏览器套件可用 `CHROME=/usr/bin/chromium node --test tests/*.test.mjs`。这些是用户级安装，不由系统 APT 自动升级。
- 前端测试也可直接复用 TP 的 Node.js 22（已实测 v22.23.3），无需改全局 `PATH` 或覆盖任何安装：`CHROME=/usr/bin/chromium "$HOME/.local/opt/tp-test-runtime/bin/node" --test tests/*.test.mjs`。实测 21/22 通过；余下一项在 `tests/public_github_freshness.test.mjs:297` 等待页面状态超时，既有基线和 Node 24 同样复现。Python 162 项和离线自检 16 项均通过。
- PVE 私有桌面预览用 `scrot`，当前路由不会调用 ImageMagick。模糊、去元数据的辅助函数及其回归测试仍使用 `convert`/`identify`；用户级版本已通过 JPEG 转换、缩放和去元数据验证。核心服务和快照不依赖 Node 或 ImageMagick，无需管理员操作。

## 安全后续

1. 保留 PVE 工作树和 Debian 备份原件。任何恢复先在独立副本审阅，不要把归档覆盖到 PVE 工作目录。
2. 如需整合，先逐提交审阅 archived `main`、stash、其他 Cindy 分支与 PVE 的变更；不要 reset/合并/推送来“对齐”分支，除非另有明确决定。
3. NAS 广域搜索因超时未完成；若还需找其他副本，用有界目录清单或备份索引检查，不递归扫全盘。
4. 核实部署源、timer/oneshot 和要保留的数据；生产迁移、启动/重启、停用/清理都需另行明确授权。本轮没有部署或恢复。
5. PVE 可继续独立开发；历史会话未迁移。Debian 源码归档、refs bundle 及一份旧任务完成日志已校验复制到 PVE，原件仍在 Debian。

本记录不含凭据。已找到可读的完整项目备份并确认其工作树状态；但归档中不同分支/备份的改动尚未恢复到 PVE，当前未做合并或部署。
