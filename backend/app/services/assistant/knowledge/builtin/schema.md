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

## 诊断关注的基站参数（`param_registry.json`）

```json
{"params": [{
  "id": "eps_fb_b1", "group": "nr_to_lte", "network": "NR",
  "keys": ["B1事件邻区判决的RSRP绝对门限"], "unit": "dBm",
  "label": "EPS 回落 B1 门限", "symptom": "过高则回落失败，过低则过早回落"
}]}
```

只登记诊断需要的参数（以基于覆盖的切换与互操作为准）。`keys` 为导入列名，以 `*` 结尾表示前缀匹配；`group` 取 `lte_intra` / `nr_to_lte` / `lte_to_nr`。同 `id` 的条目可在用户目录的 `param_registry.json` 覆盖。

## 场景模板（`advice_scenes.json`）

`scenes` 按根因场景（`alarm`、`weak_coverage`、`overlap_handover`、`interop`、`interference`、`capacity`、`access`、`drop`、`availability`、`pci`、`tac`）给出动作清单，每个动作含 `type`、`when`（触发条件，如 `power_headroom`、`neighbor_issue`）、`text`、`monitoring`（反向监控指标）。`param_advice` 按"症状 × 制式"给出参数调整方向与单步上限。`verification_window` 与 `rollback` 为全局默认值。用户目录的同名文件按 `scene` / `symptom` 覆盖，全部为草稿状态。
