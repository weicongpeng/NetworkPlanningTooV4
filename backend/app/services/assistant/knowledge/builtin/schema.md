---
id: knowledge-schema
title: 知识库文档格式
category: spec
tags: 知识库, 规则卡, 覆盖, frontmatter
status: stable
---

# 知识库文档格式

内置文档在 `backend/app/services/assistant/knowledge/builtin/`；用户覆盖放在 `<DATA_DIR>/assistant_knowledge/`，**同 id 整条覆盖**，不需要改代码。

## Markdown（参数 / 告警 / 规范摘录）

文件开头用 `---` 包裹元数据：

```
---
id: params-lte-key
title: LTE 关键参数清单
category: params
tags: 功率, 倾角, 切换门限
network_types: LTE
status: draft
---
正文……
```

- `category`：`params` / `alarm` / `spec`；
- `network_types`：逗号分隔，`LTE` / `NR`，留空表示通用；
- `status`：`draft`（待复核）或 `stable`。

## JSON 规则卡（`rules_*.json`）

```json
{"rules": [{
  "rule_id": "lte_drop_high", "scene": "LTE 掉话偏高",
  "network_types": ["LTE"], "status": "draft",
  "conditions": [{"metric_id": "lte_erab_drop_rate", "agg": "ratio",
                  "granularity": "busy_hour", "op": ">", "threshold": 1.0}],
  "logic": "any", "severity": "high",
  "root_causes": ["…"], "suggestions": ["…"], "references": ["…"],
  "text": "用于检索的自然语言说明"
}]}
```

`metric_id` 必须存在于指标口径注册表；阈值由工程师在覆盖文件中复核（`draft` 会在报告里提示"阈值待确认"）。
