# 网优助手智能体规范（2026-12-01）

本文件是 `docs/plans/2026-10-30-assistant-analytics-spec.md` 的增量规范：保留其"数字可核对、口径可追溯、越权不可能"内核，**supersede 第 8 节"不做文档 RAG / 不做 AI 洞察"**。实现位于 `backend/app/services/assistant/`，违反以下约束视为缺陷。

## 1. 总体边界

- 查询链保留 QueryPlan 编译（模型不写 SQL），诊断链是确定性流水线；不引 LangGraph / Dify / LangChain。
- LLM 只在两处介入：function calling 选工具、诊断结论段生成；结论段必须过服务端守卫。
- 所有数据集（含告警/邻区/报告/日志）带 `city/operator` 组快照，查询强制组过滤，管理员不例外。
- 不建 embedding 向量库：知识库是百级文档、问句多为精确术语，字符 n-gram TF-IDF + 术语加权即可。

## 2. 指标口径字典（`semantic/builtin_metrics_{common,lte,nr}.json`）

- 内置三份：通用 7 条（兼容既有问法）+ LTE/NR 专属；`data/metric_registry.json` 覆盖优先。
- 每条必有 `metric_id/name/aliases/unit/aggregation/direction/category/network_types/source`。
- 比率类必须有 `numerator/denominator` 且指向真实计数列；缺分子分母时显式降级并在 `degraded` 注明。
- 源文件百分比列存 **0~1**（生产实测：PRB 0.7 表示 70%）：非比率百分比口径标 `value_scale: "0~1"`，编译器展示层 ×100；比率类按分子分母另算 ×100。
- 别名按长度倒序匹配，同长度多命中的候选由 `resolve_column_candidates()` 暴露；`tests/fixtures/assistant_real_columns.json` 固化生产真实表头（LTE 75 / NR 82 个数值列），验收要求 100% 唯一解析。
- 历史行 `metric_id` 为空时，编译器用 `catalog.fields_by_metric_id()` 从数据集表头解析真实列名做 `metric_name IN (...)` 回退；可选回填脚本 `scripts/assistant/backfill_metric_ids.py`（默认 dry-run）。

## 3. 告警/邻区数据集

- 告警表 `station_alarm_rows`：小区级取 `告警对象类型=CELL` 的 `告警对象名称`（生产 100% 命中工参）；站点级经网元 ID 关联全量工参（LTE `sites.managed_element_id`，NR `sites.site_id`）。`query_cell_alarms` 返回 `cell`/`site` 两组并标注覆盖范围。
- 上传支持单文件 zip（ZTE `fm-history-*.zip`），内存解包；无告警对象名称的 EM 平台告警跳过并记录 `skippedRows`。
- 邻区关系数据集待真实导出样例定稿；在此之前「邻区」槽位用同站/地理最近邻，并显式标注"非网管邻区关系"。

## 4. 知识库（`knowledge/`）

- 四类：指标口径（注册表动态生成，不单独维护）、参数与告警（Markdown + frontmatter）、优化策略（`rules_*.json` 规则卡）、历史案例（报告表按规则重合度召回）。
- 内置在 `knowledge/builtin/`，用户覆盖在 `<DATA_DIR>/assistant_knowledge/`，同 id 整条覆盖、mtime 变化重载。
- 规则卡字段：`rule_id/scene/network_types/status/conditions[{metric_id,agg,granularity,op,threshold}]/logic/severity/root_causes/suggestions/references/text`；草稿阈值必须标注 `status: draft`，报告结论段提示复核。
- 检索：字符 1~2 gram TF-IDF + 标题/标签精确术语加权，Top-5；`lookup_knowledge` 工具只回传精简片段。

## 5. 诊断流水线（`diagnosis/`）

固定顺序：解析一次小区 → `collector` 采集工参/参数/告警/邻区/关键 KPI（窗口值、按日趋势、组内同制式基线，六个指标/次）→ `rule_engine` 条件求值（hit/ok/insufficient）→ `report_schema` 固定槽位 → `narrative` 生成结论 → 落 `assistant_reports`。

槽位：`identity / params / alarms / kpi / neighbors / findings / narrative / similar_cases`；缺数据源的槽位显示"未导入数据"，不留空白。

2026-12-20 起规则评估之后增加根因评估（`cell_profile` → `evidence` → `param_evidence` → `hypotheses` → `advice`），产出 `assessment` 槽位：工参可信度、共享属性、场景画像、功率余量、带编号的证据（W 工参、G 告警、N 邻区、P 规划、R 基站参数）、根因假设 H# 与建议块。告警用 G 而不用 A，避免与 A1~A5 事件名混淆。建议块由 `knowledge/builtin/advice_scenes.json` 的场景模板确定性生成，模型不参与；门控：窗口内有影响业务的告警时不给参数/天馈调整，工参可信度低时只给待核实，共享载波或共站的调整需联合评估。场景模板与参数清单（`param_registry.json`）初始为草稿，可被 `<DATA_DIR>/assistant_knowledge/` 同名文件覆盖。

结论守卫：模型只输出 `{conclusion, suggestions[{text,evidence}]}`；引用编号必须存在、正文数字必须来自证据（日期先剔除），失败回灌一次，再失败用规则卡模板兜底。任何情况下报告都可用且无编造数字。

## 6. API

`POST /assistant/diagnose`、`GET /assistant/reports`、`GET /assistant/reports/{id}`、`GET /assistant/reports/{id}/markdown`；全部 `require_assistant` + 组过滤。上传 `data_type` 增加 `station_alarms`（`.zip` 直读）。

## 7. 验收

```bash
cd backend && .venv/bin/python -m pytest tests/test_assistant_*.py -q
.venv/bin/python scripts/assistant/verify_registry_against_dataset.py --limit 20000
.venv/bin/python scripts/assistant/eval_llm.py            # 目标 ≥ 90%
.venv/bin/python scripts/assistant/eval_diagnosis.py --cells <小区清单>
cd frontend && npm run build:vite
```

外部标准：生产真实表头 100% 唯一解析；源数据"分子/分母×100 ≈ 率列"逐组一致（量纲 0~1）；报告槽位数字 == 工具返回；结论引用/数字守卫通过；跨组 0 命中。

## 8. 已知边界

- 告警导出 5 万行上限，报告严格按时间窗过滤并标注数据覆盖范围。
- 约 1% 告警小区名不在工参/指标表（新建/拆站），只返回小区级告警。
- 邻区关系数据集未导入前，邻区槽位是地理最近邻而非网管邻区。
- 草稿阈值必须经省公司口径复核后覆盖；`draft` 状态会一直提示。
