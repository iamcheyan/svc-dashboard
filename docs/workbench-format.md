# 工作台数据协议

工作台采用 **只读渲染** 模式：智能体负责产生和更新 JSON，SVC 只负责读取、校验、汇总进度和显示。

## 数据位置

私有 SVC 默认直接读取另一个 Agent 写入的文件：

```text
/home/tetsuya/development/mir2ei-test-reports/project-progress.json
```

也可以通过私有接口读取：

```text
GET /api/workbench
```

文件不存在或格式不合法时，页面显示空状态，不会生成或显示内置 mock 项目；合法文件会显示 `source: "file"`。

## 层级
- 项目和阶段的进度由 SVC 根据下级 `items[].progress` 算术平均计算，不由智能体重复填写。
- `status` 只用于语义标记；显示进度仍以 `progress` 为准。
- SVC 不提供勾选、编辑、删除或派发操作。
- `updatedAt` 使用 ISO 8601 时间，例如 `2026-12-21T12:30:00+09:00`。

## 示例

```json
{
  "version": 1,
  "id": "svc-roadmap",
  "title": "SVC 运维中枢",
  "summary": "移动运维中枢的建设进度",
  "updatedAt": "2026-12-21T12:30:00+09:00",
  "projects": [
    {
      "id": "dashboard",
      "title": "仪表盘体验",
      "summary": "首页、工作台与移动端体验",
      "color": "orange",
      "phases": [
        {
          "id": "visual",
          "title": "视觉与布局",
          "summary": "统一页面的层级和间距",
          "items": [
            {"id": "workbench", "title": "重做工作台界面", "progress": 70, "status": "active"},
            {"id": "mobile", "title": "复验手机端布局", "progress": 35, "status": "planned"}
          ]
        }
      ]
    }
  ]
}
```

完整字段约束见同目录的 `workbench-format.json`。智能体只需要生成这个格式；后续可以替换文件内容，SVC 不需要改页面代码。
