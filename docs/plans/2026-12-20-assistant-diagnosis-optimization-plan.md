# 网优助手·智能诊断优化计划

## 一、背景（为什么做）

专家建议（`网优助手优化.docx`）要求诊断从"单指标阈值命中"升级为"工参 + 告警 + 邻区 + KPI 联合收敛的证据链"，并针对电信联通共建共享场景给出可执行的输出规范。基站参数（重选、切换、互操作）尚未被诊断采用，本期一并纳入证据链。

**现状（一手代码，`backend/app/services/assistant/diagnosis/`）**：`collector` 采集 → `rule_engine` 逐条规则卡做单指标阈值判定 → `report_schema` 固定槽位 → `narrative`（LLM 仅写结论与建议，过引用/数字守卫）。告警、邻区、工参、参数只展示不参与推理；根因是规则卡里的静态列表；建议是带硬数值的静态文本（如"下倾角上抬 1~2°"），不随告警/工参/参数状态变化。

**生产样本暴露的问题**（`assistant_reports` 最新一条，NR 小区）：LLM 结论写出"该指标 hit=true 且判定条件为<"这类内部字段，建议是"将成功率提升至 99.5% 以上"这类目标而非动作，且无置信度、无共享影响、无验证窗口。

**生产库只读抽查（`data/data.db`，河源电信组）得到的约束**：

| 事实 | 数据 | 对方案的影响 |
| --- | --- | --- |
| 电信/联通小区在同一数据组 | `first_group`：电信中兴 57140、联通爱立信 10429、联通华为 8276；`operator_name` 电信/联通 | 归一化必须在本组内完成，不能跨组取数 |
| NR 共享小区按 PLMN 存多行 | 460-01 与 460-11 各 16582 行，`is_shared='是'`；同名小区 4 行 | 现有 `get_cell_workparams` 用 `q.first()` 任取一行，丢失共享属性 |
| 邻区表有跨运营商邻区 | 源/目标 MNC 互异约 9.5 万条（01→11：42422，11→01：53007） | 可识别"共享边界小区" |
| 邻区表带逐邻区参数 | `extra_json` 含"小区个体偏移"（CIO）、"重选时相邻小区对服务小区偏差"、"支持切换"、"支持X2口切换" | 邻区级切换/重选偏置可直接作为证据 |
| KPI 无 PLMN 维度 | 指标行 `mcc/mnc` 抽样全为空；仅忙时粒度、7 天窗口 | 分 PLMN 口径不可得，只能给合并结论；需声明观察窗口限制 |
| 告警有分类字段 | `fault_l1/fault_l2`（动环/传输/设备/人工操作…），约 28% 为空需按名称兜底 | 可做告警分类与"告警优先"门控 |
| 工参字段缺失 | TAC 缺 10319/90026，频点缺 8106，PCI 缺 1774 | 可信度打分有真实输入 |
| 功率与天线通道字段未入库 | 12-20 新导入的河源电联工参已含 4G 小区参考信号功率、实际传输功率、最大传输功率、基站发射天线端口数，以及 5G 的 AAU 信道数、最大配置功率、实际配置功率、参考功率；`Sector` 表 27 列未保留 | 需补列映射后重新导入，才能计算功率余量 |
| NR 带宽未映射 | 5G 表头为"下行bandwidth标识"，现有映射只认"小区下行系统频域带宽"，16229 个 NR 小区带宽全部为空 | 补映射后随重新导入填充 |
| 坐标为 0 的小区 | 新工参中 18 个扇区经纬度为 0，入库是 0 而不是空 | 可信度检查需把 0 坐标视为缺失 |
| 下倾角/PLMN 列表/场景名称未入库 | 源文件有 `Mechanical_Downtilt`、`PLMNlist`、`scene` 等列，`Sector` 表未保留 | 相关检查标为数据缺口 |
| 基站参数只有样例 | 4 个 RANCM 包、428 个键、37 个小区（LTE 5 个、NR 32 个），河源电信约 2.8 万小区 | 参数证据只对已导入小区生效，其余列为数据缺口 |


**目标**：诊断报告新增"根因评估"槽位，按专家六项建议输出：工参可信度、共享属性、证据链（含基站参数与邻区级偏置）、根因假设（带置信度）、按小区场景给出的个性化参数建议（共享影响 + 反向监控 + 验证窗口 + 回退条件）、数据缺口。

## 二、方案结论

保持现有确定性流水线与守卫不变（符合 `docs/plans/2026-12-01-assistant-agent-spec.md`：LLM 只写结论段），在规则评估之后**插入五段纯函数计算**，产出新槽位 `assessment`；建议块由场景模板确定性生成，LLM 只负责改写结论段。

```
service.build_report
  collector.collect → rule_engine.evaluate        （现有，不改）
  cell_profile.build      工参归一 + 可信度 + 共享属性 + 场景画像 + 功率余量（新增，专家一、二、四）
  evidence.collect        告警 / 邻区 / 邻区级偏置 / 规划 → 统一证据  （新增，专家三 第一步）
  param_evidence.collect  基站参数合并 + 同组一致性 + 内部矛盾 → 参数证据（新增）
  hypotheses.converge     证据组合 → 根因假设 + 门控                （新增，专家三 第二~四步）
  advice.attach           场景模板 × 症状 → 个性化建议块              （新增，专家五、六）
  report_schema.build     新增 assessment 槽位                      （扩展）
  narrative.compose       结论段基于假设改写，守卫扩展               （扩展）
```

证据编号体系：`F#` 规则命中、`K#` KPI 证据（现有）；新增 `W#` 工参检查、`A#` 告警、`N#` 邻区（含邻区级偏置）、`P#` 规划核查、`R#` 基站参数、`H#` 根因假设。

### 新槽位 `assessment` 结构

```text
assessment
  confidence: high | medium | low        工参可信度（任一 error 级检查 → low；仅 warn → medium）
  workparam_checks: [{id, level, check, message}]          仅列未通过项
  scene: {cover_type: macro | indoor, avg_site_spacing_m, spacing_band: dense | urban | suburban | rural,
          bandwidth, tx_channels, power_headroom, power_headroom_available}
  sharing: {mode: shared_carrier | independent | unknown, mode_label,
            operators, plmns, is_boundary, cross_operator_neighbors,
            co_site_operators, kpi_by_plmn: false}
  evidence: [{id, kind: alarm|neighbor|planning|param, category, label, count, value, detail}]
  alarms_first: bool                      窗口内有影响业务的告警
  hypotheses: [{id, scene, direction, confidence, evidence: [...],
                pending_verification: bool,
                actions: [{type, text, priority, requires_joint_review,
                           param: {name, current, direction, max_step},
                           monitoring: [...], verification_window, rollback}]}]
  data_gaps: [{code, message}]
```

### 各模块职责

**`cell_profile.py`（工参归一 + 可信度 + 共享属性 + 场景画像）**

- 取本组同名全部工参行（含多 PLMN 行），归一为一条主数据：运营商归属、厂家分组、PLMN 列表、是否共享、带宽、覆盖类型、坐标、方位角、挂高、PCI、TAC、频点、功率与天线通道字段。
- 检查项（未通过才输出）：同名多行字段冲突（PCI/TAC/频点/方位角/坐标/功率）；坐标缺失；PCI/TAC/频点缺失；方位角缺失或越界；共享标识缺失；运营商归属缺失；方位角与最近异站小区方向偏差过大（复用 `angle_within`、`DistanceCalculator.calculate_bearing`）；工参导入时间晚于指标周期。
- 共享属性：`is_shared='是'` 或 PLMN ≥ 2 → 共享载波；否则独立载波；标识缺失 → 未知。网管邻区中源/目标 MNC 互异 → 跨运营商边界小区。100m 内存在其他运营商小区 → 共站（是否共天馈数据不可得，标"待现场核实"）。
- 场景画像：覆盖类型取 `cell_cover_type`（1 宏站、4 室分）；平均站间距 = 本小区到最近 4 个其他物理点（100m 内合并）的距离均值，口径与 TAC 插花核查一致；按站间距分为密集、城区、郊县、农村四档（分档阈值放在场景模板里，草稿可调）。
- 功率余量：4G = 小区最大传输功率 − 小区实际传输功率，单位 dBm；5G = 小区最大配置功率 − 小区实际配置功率，工参单位是 0.1 dBm，入库保留原值，计算与展示时除以 10 换算为 dBm。调整参考信号功率时实际功率同步变化，余量即功率可上调空间。
- 4G 发射天线端口数在工参中是枚举（0、1、2 对应 1、2、4 口），入库保留原值，展示时换算为端口数。
- 坐标检查：经纬度为 0 视同缺失（新工参有 18 个此类扇区），不参与距离与方向计算。

**`evidence.py`（告警、邻区、规划信号）**

- 告警分类：退服/关断、传输、电源、时钟、天馈、人工操作；先看 `fault_l1/fault_l2`，为空按告警名关键词兜底；区分小区级与站点级，站点级告警落在含共享小区的站点时标注"影响电信联通双方"。
- 邻区信号（仅网管邻区）：未配置邻区、仅单向、跨运营商邻区、外部小区占比；邻区 PCI 冲突/混淆复用 `planning.pci.neighbor_assoc`。
- 邻区级偏置：读取邻区行 `extra_json` 的小区个体偏移（CIO）、重选偏差、是否支持切换，列出非零偏置与不允许切换的邻区。
- 邻区退服：新增 `alarm_query.query_cells_service_alarms`（一次查询，按 `idx_alarm_rows_cell` 索引）统计窗口内邻区的影响业务告警，支撑"邻区退服造成假弱覆盖/假掉线"。
- 规划信号：复用现有 PCI 冲突与 TAC 插花结果。

**`param_evidence.py` + `knowledge/builtin/param_registry.json`（基站参数证据）**

- 注册表只登记诊断需要的参数（见 3.2 节，约 40 个键），以基于覆盖的切换与互操作配置为准；其余近 390 个键（对象标识、LDN、高速用户、语音/视频/数据质量迁移、拥塞控制迁移等）不参与判定。每条含：分组、列名匹配规则（精确名或"前缀 + 网管对象白名单"）、单位、诊断用途、对应的 KPI 症状。
- 合并：同一小区的全部参数行按 PLMN 分支与目标频点关系合并；多值单元格按 `|` 拆分，取值一致记单值，不一致标记"多实例取值不一致"。
- 判定两类（不设静态基线表）：同组不一致（与同制式、同覆盖类型、同站间距档小区的众数比较，样本不足 30 时不判）；内部矛盾（如高负荷但负荷均衡开关关闭、配置了异频频点优先级但频间测量关闭、EPS 回落开关关闭、弱覆盖但功率余量为 0 仍在压缩功率）。
- 输出 `R#` 证据，其中带当前值；未导入参数的小区输出数据缺口"未导入基站参数"。

**`hypotheses.py`（根因收敛与门控）**

- 规则命中先归入场景：弱覆盖、重叠覆盖/切换、干扰、容量/负荷、接入、掉线、可用率、互操作。
- 按专家"证据组合表"判定方向，只用可得证据：
- 窗口内有影响业务告警 → 首条假设"设备/传输/电源告警根因"，其余假设的参数、功率、天馈类动作被抑制，替换为"先处理告警并复测"。
- 弱覆盖：工参方位角矛盾 → 真弱覆盖/工参错误/天馈；邻区退服 → 假弱覆盖；否则弱覆盖待核实。
- 切换类：PCI 冲突/混淆 → PCI 规划；漏配/单向/CIO 非零 → 邻区问题；切换参数与同场景不一致或测量关闭 → 切换参数不当；重叠覆盖命中 → 重叠覆盖。
- 互操作类（NR→LTE 成功率低、4G→5G 迁移）：EPS 回落开关/门限、A1/A2、B1/B2 矛盾或不一致 → 互操作参数问题；目标 LTE 频点未配邻区 → 邻区缺失。
- 干扰类：模 3/模 30 冲突 → 同频干扰/PCI 规划；天馈告警 → 互调/驻波；否则外部干扰或设备通道，参数调整不作首选。
- 容量类：共享载波 → 共享容量（合并口径）；有同站异频载波 → 复用现有双载波均衡结论；否则容量受限建议扩容，不用切换参数硬均衡。
- 门控：工参可信度低 → 全部假设标 `pending_verification`，硬调整动作替换为"先核实工参"；共享载波或共站 → 调整类动作标 `requires_joint_review`；共享载波且无分 PLMN KPI → 感知类指标（接入/掉线/速率）置信度降一级并记数据缺口。

**`advice.py` + `knowledge/builtin/advice_scenes.json`（场景模板与个性化参数建议）**

- 两部分内容：一是专家场景 A~D 及互操作场景的动作优先级、动作文本、反向监控指标、验证窗口、回退条件；二是"场景 × 症状 → 参数建议"表。
- 参数建议的生成方式：取本小区场景画像（覆盖类型、站间距档、共享属性、功率余量）、当前参数值和 KPI 症状，匹配模板后输出"当前值、调整方向、单次步长上限、验证窗口、回退条件"。只给方向与最小风险动作，不输出"最优值"。
- 首批覆盖的症状：乒乓/过早切换、过晚切换/掉线、NR→LTE 回落失败、4G→5G 迁移不畅、弱覆盖且有功率余量、弱覆盖且无功率余量、重叠覆盖。
- JSON 放知识库目录，与规则卡同机制可被 `<DATA_DIR>/assistant_knowledge/` 覆盖；`loader` 增加加载分支（文件名 `advice_*.json`，类别 `advice`，不进入规则引擎）。建议表初始为草稿状态。

**报告与结论**

- `narrative.suggestions` 改为建议块展开（文本 + 证据引用），确定性生成；LLM 只输出 `conclusion`，提示词禁止出现 `hit=true` 等内部字段。
- 守卫扩展：可引用编号加入 `W/A/N/P/R/H`，允许出现的数字加入证据计数与参数当前值。
- `to_markdown`、`chat_service._diagnose` 摘要、前端导出同步输出新槽位。

## 三、基站参数：诊断需要哪些、现状如何

### 3.1 已导入参数的实际形态

- 4 个数据集（河源电信，RANCM AggregatedView，2026-11-30 导出）：5G到4G连接态互操作、5G到4G系统间连接态互操作、4G到5G系统间连接态互操作、4G系统内切换参数。
- 一行对应"小区 × PLMN 分支 × 网管对象 × 目标频点关系"，同一小区有 13~24 行；共享 NR 小区在 460-11 与 460-01 两个分支下各有一套。
- 取值有两种：物理值（如 B1 门限 -110 dBm、时间差 160 ms、迟滞 0 dB）和枚举码（如开关 1/0、执行方式 0）；部分单元格含两个实例，形如 `255|\n255`、`-115|\n-117`。
- 现有代码问题：`query_service.get_cell_params` 只取最新一行，一个小区 13~24 行参数在报告里只显示一行，切换与互操作门限大量丢失。采用参数前必须改为合并展示。

### 3.2 诊断必需参数（首期，约 40 个键，以基于覆盖的切换与互操作为准）

| 分组 | 参数键（导入列名） | 诊断用途 |
| --- | --- | --- |
| LTE 系统内切换 | `A3事件偏移`、`判决迟滞范围`、`事件发生到上报的时间差`、`事件触发量` | 同频切换触发点；偏移小、迟滞小、时间短 → 乒乓；反之 → 过晚切换、掉线 |
| LTE 系统内切换 | `A4事件RSRP门限`、`A5事件RSRP门限1`、`A5事件RSRP门限2`、`频间频率偏移值` | 异频切换触发，与异频点负荷联判 |
| LTE 系统内切换 | `事件判决的RSRP门限`、`判决迟滞范围(MeasThreshN…)`、`事件触发量(MeasThreshN…)` | A1/A2 测量启停门限 |
| LTE 系统内切换 | `基于覆盖的同频切换测量配置`、`基于覆盖的异频切换测量配置`、`打开频间测量的测量配置`、`关闭频间/系统间测量的测量配置`、`重定向测量配置`、`盲重定向A2下发策略` | 测量是否下发（关闭则切换无法触发） |
| LTE 系统内切换 | `负荷均衡算法开关`、`Intra-LTE负荷均衡异频频点优先级` | 高负荷时负荷均衡是否可用 |
| 5G→4G 互操作 | `EPS回落开关`、`EPS回落执行方式`、`B1事件邻区判决的RSRP绝对门限`、`事件测量判决迟滞(EPSFallbackRptCfg.hysteresis)`、`事件发生到上报的时间差(EPSFallbackRptCfg.timeToTrigger)` | EPS 回落是否启用及触发点 |
| 5G→4G 互操作 | `A1事件判决的RSRP绝对门限(InterFRATHoA1A2.rsrpThresholdA1)`、`A2事件判决的RSRP绝对门限(InterFRATHoA1A2.rsrpThresholdA2)`、`A1事件判决迟滞范围(InterFRATHoA1A2.hysteresisA1)`、`A2事件判决迟滞范围(InterFRATHoA1A2.hysteresisA2)`、`异频异系统A2下发策略` | 异系统测量启动点 |
| 5G→4G 互操作 | `B2事件服务小区判决的RSRP绝对门限`、`B1/B2事件邻区判决的RSRP绝对门限`、`基于覆盖移动性联合判决LTE异系统邻区RSRP门限` | 基于覆盖的 NR→LTE 切换 |
| 5G→4G 互操作 | `A2事件判决的RSRP绝对门限(NRBlindRd.rsrpThreshold)`、`基于覆盖的LTE频点盲重定向优先级` | 盲重定向 |
| 5G→4G 互操作 | `中心载频`、`基于覆盖的LTE频点切换优先级`、`重定向频点优先级`、`频率偏移` | 回落目标 LTE 频点是否与覆盖、邻区配置匹配（按频点关系行） |
| 4G→5G 互操作 | `SA用户定向迁移开关`、`SA用户定向迁移执行方式`、`SA用户测量参数独立配置开关` | 4G→5G 迁移是否启用 |
| 4G→5G 互操作 | `NR测量邻区RSRP绝对门限`、`RSRP测量时EUTRAN系统服务小区判决的绝对门限`、`系统间测量事件标识`、`判决迟滞范围(5GCovHo.NrRatMeasCfgLTE.hysteresis)` | 4G→5G 触发门限 |
| 4G→5G 互操作 | `SA用户打开NR异系统A2功能切换测量配置`、`SA用户关闭NR异系统A1功能切换测量配置`、`NR系统间频率偏移值`、`NRSSB载频` | 测量启停与目标 NR 频点 |
| 4G→5G 互操作 | `EPSFallback结束快速返回开关`、`EPSFallback结束快速返回执行方式` | 语音结束后快速返回 NR |
| 邻区关系级（邻区数据集） | `小区个体偏移`、`重选时相邻小区对服务小区偏差`、`支持切换`、`支持X2口切换`、`邻接小区的状态指示`、`负荷同频测量偏移量`、`是否ANR配置` | 切换失败集中某邻区时查偏置与是否允许切换；重选偏差影响驻留 |


不纳入首期：对象标识、LDN、用户标识等身份列；高速用户、语音/视频/数据质量迁移、拥塞控制迁移、EN-DC（NSA）相关参数。

### 3.3 功率、带宽与天线通道（取自全量工参，需先入库）

列名取自 12-20 导入的 `ProjectParameter_河源电联20261214233237.xlsx`（文件保留在 `data/8fdd8585-…/original.xlsx`）。

| 制式 | 工参列（中文表头 / 英文别名） | 单位 | 入库列 | 用途 |
| --- | --- | --- | --- | --- |
| 4G | 小区参考信号功率 / `RS Power (dBm)` | dBm | `rs_power` | 覆盖与功率调整的基准 |
| 4G | 小区最大传输功率 / `Cell max transmit power` | dBm | `max_tx_power` | 功率余量 = 最大值 − 实际值 |
| 4G | 小区实际传输功率 / `Cell Transmit Power` | dBm | `actual_tx_power` | 判断弱覆盖时是否有上调空间、重叠覆盖时是否功率偏高 |
| 4G | 基站发射天线端口数 / `eNB Antenna Tx Port.` | 枚举 0/1/2 = 1/2/4 口 | `tx_antenna_ports` | 天线配置画像 |
| 5G | 小区参考功率 / `powerPerRERef` | 0.1 dBm | `rs_power` | 同 4G，展示时换算为 dBm |
| 5G | 小区最大配置功率 / `configuredMaxTxPower` | 0.1 dBm | `max_tx_power` | 功率余量 = 最大值 − 实际值 |
| 5G | 小区实际配置功率 / `maximumTransmissionPower` | 0.1 dBm | `actual_tx_power` | 同上 |
| 5G | AAU信道数 / `aauChannel` | 个 | `aau_channels` | 天线配置画像 |
| 5G | 下行bandwidth标识 / `bandwidth DL` | 标识值 | `dl_bandwidth`（已有列，补映射） | 与同组同场景小区的切换门限、负荷联判 |


入库一律保留工参原值，单位换算只在诊断计算与展示时进行。这些列目前未写入 `Sector` 表，本期按第四节阶段 1 入库。

### 3.4 参数是否合理的判定方式

不设固定的参数基线表。判定依据是本小区的场景与指标情况：

- 证据层面：参数与同场景小区（同制式、同覆盖类型、同站间距档）的多数取值是否一致；参数之间是否自相矛盾。
- 建议层面：按"场景画像 × KPI 症状"从模板取调整方向与单步上限。例如站间距密集且重叠覆盖偏高的小区，切换类参数向抑制过早切换的方向小步调整；站间距大且弱覆盖掉线高的小区方向相反；弱覆盖且功率余量大于 0 的小区可在余量内小幅上调参考信号功率，余量为 0 则转向天馈与补点。
- 所有场景建议表初始为草稿，报告继续提示"阈值与建议待确认"。

### 3.5 尚未导入或待补的内容

1. 小区级空闲态重选参数：LTE 与 NR 的重选优先级、最低接收电平、重选迟滞、异频/异系统重选门限、重选时间。
2. NR 系统内切换参数：A1/A2/A3 偏移、迟滞、时间差、波束相关。
3. 工参中已有、尚未入库的列：PLMN 列表（"PLMN列表"）、场景名称（"场景名称"）、无线场景（"无线场景"，0~5 对应市区/县城/乡镇/农村/高速/高铁）、机械与电子下倾角。这些列就在 12-20 导入的工参里，后续需要时按同样的方式补映射即可；其中"无线场景"和"场景名称"可直接作为场景画像的输入。
4. 覆盖面：现有 37 个小区均为样例，需对目标区域全量小区导出基站参数。

以上按你的安排后续补上；补齐前在报告中列为数据缺口，相关检查给出"待核实"。

## 四、实施步骤

每阶段结束都跑 `cd backend && .venv/bin/python -m pytest tests/test_assistant_diagnosis.py tests/test_assistant_assessment.py -q`，保持全绿。生产后端直接加载工作区代码，新增模块先落盘但不接线，接线改动一次完成，避免出现可导入但行为不完整的中间态。

**阶段 0　基线**

1. `diagnosis/service.py`：`build_report` 增加 `persist: bool = True`；`scripts/assistant/eval_diagnosis.py` 增加 `--no-persist`，使评测不写入生产 `assistant_reports`。
2. 选 7 个真实小区（共享 NR、电信 LTE、联通 LTE、窗口内有退服告警、跨运营商边界、PCI/TAC 冲突、已导入参数的 NR 样例），执行 `--no-llm --no-persist` 输出基线到 `/tmp/diagnosis_baseline.md`。

**阶段 1　工参功率字段入库、归一化、可信度、共享属性、场景画像**

1. `backend/app/models/database.py`：`Sector` 增加 5 个可空列 `tx_antenna_ports`、`aau_channels`、`rs_power`、`max_tx_power`、`actual_tx_power`（按 3.3 节对应关系，原值入库）。
2. `backend/app/core/database.py`：启动迁移按现有写法补 `ALTER TABLE sectors ADD COLUMN`（缺列才加）。
3. `backend/app/services/data_service.py` 的工参列映射 `required_columns`：LTE 增加上述 4 列，NR 增加 4 列，并为 NR 的 `dl_bandwidth` 增加"下行bandwidth标识"（英文别名 `bandwidth DL`）；中文名与英文别名同时登记，兼容列名被改写的情况。扇区落库字典增加对应键。不改小区录入、编辑与 Excel 写回界面。
4. 映射时注意两处：4G 发射天线端口数是枚举值，原样入库；NR"小区实际配置功率"的英文别名与 4G"最大传输功率"的英文参数名相同，只按中文表头区分，不以英文名作为唯一依据。
5. 存量数据需重新导入全量工参后才会填充（12-20 导入的这份重新导入一次即可）；未填充时报告提示"功率字段未入库，请重新导入工参"。
6. 新建 `backend/app/services/assistant/diagnosis/cell_profile.py`；`service.build_report` 抽出 `_assess()` 承接新增调用（原函数已 51 行）；`report_schema.build` 接受 `assessment`。
7. 测试：新增列映射与迁移用例，并回归 `tests/test_cell_duplicates.py`、`tests/test_cell_query_update.py`；新建 `backend/tests/test_assistant_assessment.py` 覆盖双 PLMN 行归一、同名行字段冲突降级、共享标识缺失、跨运营商边界、共站识别、站间距分档、功率余量计算与 5G 单位换算、端口枚举换算、0 坐标判缺失、组隔离。

**阶段 2　证据信号（告警、邻区、基站参数）**

1. `alarm_query.py` 增加 `query_cells_service_alarms`。
2. `query_service.get_cell_params` 改为返回按 PLMN 分支与目标频点分组的全部参数行；`report_schema` 的参数分组以 `param_registry.json` 为准，替换现有关键词分组。
3. 新建 `knowledge/builtin/param_registry.json`、`diagnosis/param_evidence.py`、`diagnosis/evidence.py`，接入 `_assess()`。
4. 测试：告警分类（含 `fault_l1` 为空时按名称兜底）、窗口外告警不计、站点级告警标注影响双方、未配/单向/跨运营商邻区、非零 CIO；参数多行合并（双 PLMN、多频点）、多值单元格拆分、同组不一致与内部矛盾判定、未导入参数的数据缺口、组隔离。

**阶段 3　根因假设、场景模板与个性化建议**

1. 新建 `knowledge/builtin/advice_scenes.json`（场景动作模板、站间距分档阈值、场景 × 症状参数建议表）；`knowledge/loader.py` 增加加载函数。
2. 新建 `diagnosis/hypotheses.py`、`diagnosis/advice.py`，接入 `_assess()`。
3. `report_schema.to_markdown` 在"综合诊断结论"前增加"根因评估"段；`narrative.py` 提示词、守卫、模板兜底改为基于假设；`chat_service._diagnose` 摘要加入置信度与假设。
4. 测试：专家 7 组证据组合逐条断言方向；告警优先抑制参数动作；低可信度只给待核实动作；共享载波带联合会签标识；切换参数不一致触发"切换参数不当"分支并给出带当前值与步长的建议；功率余量为 0 时不出现上调功率动作；LLM 引用不存在的 `A9` 被拒；旧报告（无 `assessment`）仍可读取与导出 Markdown。现有诊断测试中依赖旧建议文本的断言随行为同步修改。

**阶段 4　前端呈现**

1. `frontend/src/renderer/services/api.ts`：增加 `AssistantAssessment` 类型与 `DiagnosisReport.assessment`（可选，兼容旧报告）。
2. 新建 `frontend/src/renderer/pages/assistant/AssessmentSection.tsx`：置信度、场景画像与共享属性标签、工参未通过检查、根因假设卡片（方向、置信度、证据编号、建议块及参数当前值/方向/步长、会签/反向监控/验证窗口/回退）、数据缺口。只使用主题语义色 token，不用 `dark:` 前缀。
3. `pages/assistant/ReportCard.tsx` 挂载新区块；该文件已 520 行，同时把分享/导出工具栏原样抽到 `ReportActions.tsx`，使文件回到 500 行以内，行为不变。
4. `pages/assistant/ReportExport.ts` 的 `buildExportContent` 增加"根因评估""数据缺口"两张表与建议段落；`ImReportCard` 复用 `ReportCard`，无需改动。
5. `locales/zh.json`、`locales/en.json` 的 `assistant` 节点成对新增文案 key。
6. 新增 `pages/assistant/__tests__/AssessmentSection.test.tsx`。

**阶段 5　文档与验收**

1. 更新 `docs/plans/2026-12-01-assistant-agent-spec.md` 第 5 节槽位清单、`knowledge/builtin/schema.md` 模板格式；`CLAUDE.md` 与 `CODEBUDDY.md` 网优助手条目各补一句；本计划存入 `docs/plans/2026-12-20-assistant-diagnosis-optimization-plan.md`。
2. 按第五节执行验收。

## 五、验证

**自动化**

```
cd backend && .venv/bin/python -m pytest tests/test_assistant_diagnosis.py tests/test_assistant_assessment.py tests/test_assistant_rule_admin.py tests/test_assistant_knowledge.py -q
cd backend && .venv/bin/python -m pytest tests/test_cell_duplicates.py tests/test_cell_query_update.py -q
cd backend && .venv/bin/python -m pytest tests/ -q
cd frontend && npx vitest run src/renderer/pages/assistant && npx tsc --noEmit
```

**真实数据回放（只读评测，不落库）**

```
cd backend && .venv/bin/python scripts/assistant/eval_diagnosis.py --cells /tmp/diagnosis_cells.txt --no-llm --no-persist --out /tmp/diagnosis_after.md
```

验收标准（逐条可核对）：

- 共享 NR 小区：`sharing.mode=shared_carrier`，PLMN 列表含 460-01 与 460-11，`kpi_by_plmn=false`，容量类建议带联合会签标识，数据缺口含"缺分 PLMN KPI"。
- 跨运营商边界小区：`is_boundary=true` 且计数与邻区表一致。
- 窗口内有退服/传输告警的小区：首条假设为告警根因，`alarms_first=true`，无功率/切换参数类调整动作。
- 已导入参数的样例小区（如 `GO_N78_河源龙川_龙川县政府AAU2`）：参数槽位显示两个 PLMN 分支、各目标频点的合并结果；EPS 回落与 A1/A2 参数出现在 `R#` 证据中并带当前值。
- 场景画像：站间距分档与手工按最近 4 个物理点计算的结果一致；功率余量等于最大值减实际值，5G 以换算后的 dBm 展示（工参值 400 显示为 40.0 dBm）；4G 发射天线端口数枚举 2 显示为 4 口；NR 带宽标识在重新导入后不再为空；经纬度为 0 的 18 个扇区被判为坐标缺失；未重新导入工参的小区提示"功率字段未入库"。
- 同名工参行字段冲突的小区：`confidence=low`，所有假设 `pending_verification=true`。
- 工参导入时间晚于指标周期的小区（当前河源组即如此：工参 12-18 导入，指标 12-11~12-16）：检查项给出提示。
- 结论段不出现 `hit=true` 等内部字段，引用编号全部存在。
- 跨组用例：另一组的工参、告警、邻区、参数 0 命中。

**由你执行**

```
cd frontend && npm run build:vite
systemctl restart npt-backend
```

重启后重新导入一次全量工参（填充功率字段），再在网页端对上述小区各出一份报告，核对"根因评估"区块、参数分组展示、导出 Word/PDF 与分享链接。

## 六、复用清单

- `app.algorithms.pci_check_candidates`：`coerce_*`、`angle_within`、`is_facing`、`meters`
- `app.algorithms.distance_calculator.DistanceCalculator.calculate_bearing`
- `assistant/query_service.py`：`_resolve_cell_name`、`find_nearby_sectors_map`、`analyze`、`get_cell_params`
- `assistant/alarm_query.py`：`_SERVICE_ALARM_KEYWORDS`、`_window_filters`、`_serialize`
- `assistant/neighbor_query.py`：邻区行（含 `reverse_count`、`is_external`、源/目标 MCC/MNC）与延迟取 `SessionLocal` 的写法
- `assistant/diagnosis/planning.py`、`pci_neighbors.check`：PCI/TAC 核查结果
- `tac_planning_service` 的站间距口径（100m 合并物理点、最近 4 点均值）
- `assistant/diagnosis/carrier_balance.py`：双载波均衡结论
- `app.core.database` 启动迁移的缺列补列写法；`data_service` 工参列映射 `required_columns`
- `assistant/active_datasets.active_workbook_ids`、`catalog._visible_metric_workbooks`：工参版本与指标周期
- `assistant/knowledge/loader.py`：知识文件加载、覆盖合并与缓存

## 七、范围边界与风险

**本期不做**（均有明确原因）：下倾角、场景名称、PLMN 列表入库；共享模式专用门限配置；分 PLMN KPI 采集；乒乓切换率、邻区级切换统计、变更记录影响分析（数据不存在，列入数据缺口）；批量多小区诊断。

**风险与应对**

- 工参入库链路改动：只增加可空列与列映射，不改既有字段、去重和写回逻辑；以现有工参相关测试回归。存量数据需重新导入才填充。
- 诊断耗时：每次新增约 4 次轻量查询（同名工参行、周边站点、邻区告警、同组参数众数），均走现有索引或小表，预计增量 1 秒内；阶段 5 回放时记录耗时对比。
- 场景建议表缺少省公司口径：初始为草稿，报告中提示待确认；你方评审后放入数据目录覆盖即可，无需改代码。
- 规则卡内置建议仍含硬数值：保留为知识文本（`findings` 不变），综合建议以结构化建议块为准。
- 功率单位不一致：4G 为 dBm、5G 为 0.1 dBm。入库保留原值，所有比较统一在换算为 dBm 之后进行，并在报告中标明单位。

## 八、已确认的口径与需要你提供的事项

**已确认**

- 测量配置范围：以基于覆盖的切换与互操作配置为准（3.2 节清单）。
- 参数判定依据：不设固定基线表，按小区场景（站间距、覆盖类型）与指标情况给个性化参数建议。
- 功率与带宽：取全量工参的功率、天线通道、带宽列，功率余量 = 最大值 − 实际值；4G 功率单位为 dBm，5G 功率单位为 0.1 dBm；其余参数后续补上。
- 提交分支：代码提交到 `feat/windows-desktop`，按阶段原子提交并遵循 Conventional Commits；未经你要求不推送远端。

**需要你提供或确认**

1. 场景建议表评审：我按站间距四档 × 覆盖类型 × 症状起草参数调整方向与单步上限（草稿），需要你方工程师评审；评审结果放入 `<DATA_DIR>/assistant_knowledge/` 即可生效。
2. 后续补充的参数包：小区级重选、NR 系统内切换、PLMN 列表；以及目标区域全量小区的基站参数导出。
3. 发布顺序：入库改动上线后，请把 12-20 导入的这份工参重新导入一次，功率字段与 NR 带宽才会填充。

**此前未收到选择、按推荐项编写的两项**

- 共享模式门限：本期只打共享标签并声明"合并口径"，不新增门限配置；原因是没有分 PLMN KPI，无法标定共享载波专用阈值。
- 分 PLMN 指标：按合并口径给出结论，并在数据缺口中提示双方联合观察分 PLMN 指标。

## 九、说明

- 调研阶段探索子代理因模型限流不可用，以上事实均来自直接阅读代码与只读查询生产库；基线测试 `tests/test_assistant_diagnosis.py` 当前 33 项全部通过。
- 按你的要求提交到 `feat/windows-desktop`（当前分支，领先远端 11 个提交）；工作区仅有未跟踪的专家文档，不影响本次改动。
## 十、实施记录（2026-12-20）

按本计划在 `feat/windows-desktop` 完成，提交：`052efe5`（只读评测）、`b540335`（功率字段入库）、`389e4e4`（小区画像）、`92efe03`（证据信号）、`ba35183`（根因假设与建议）、`679535f`（前端）、以及后续两处修正。

**与计划的差异**
- 4G"基站发射天线端口数"的实际取值是 `1;0;0;1` 这类端口配置串，不是表头说明的枚举 0/1/2，因此按原文存文本（`tx_antenna_ports VARCHAR(32)`），展示时不做换算。
- 12-20 导入的工参里，5G 的 AAU 信道数、最大配置功率、实际配置功率、参考功率四列只有表头、没有取值；映射已接好，数据填上并重新导入后生效。
- 报告"关键参数"分组保留现有关键词归类，只把取数从"最新一行"改为"同一小区全部参数行合并"（按竖线拆分多实例、去重排序）；注册表 `param_registry.json` 只用于证据提取。
- 场景模板由 `diagnosis/advice.py` 直接加载（内置 + 用户目录同名覆盖），没有改知识库加载器。
- 告警证据编号用 `G#`（不用 `A#`），避免与 A1~A5 事件名混淆。
- 结论守卫只校验模型写的结论段；建议段由建议块确定性生成。
- 参数分组展示、场景模板与参数清单的初始内容均为草稿，需工程师评审。

**验证结果**
- 后端：`tests/test_assistant_diagnosis.py` 33 项、`tests/test_assistant_assessment.py` 33 项、规则与知识库相关测试全部通过；工参入库回归（`test_cell_duplicates.py`、`test_cell_query_update.py`）通过。
- 前端：助手相关 vitest 34 项通过；新增文件无类型错误（仓库原有 230 余处与本次无关的类型错误未处理）。
- 真实数据只读回放（河源电信组，窗口 12-11~12-17，不落库）：6 个小区全部通过（改动前为 2/6）；单个小区约 17 秒，与改动前基本持平。
- 回放中发现的数据事实：联通小区（如 `F河源东源万绿春天1`）没有任何指标数据，诊断只能给出"未命中 + 规划核查"结论；窗口内有退服告警的小区首条假设为告警根因且不含参数调整；共享 NR 小区识别出 460-01、460-11 两个 PLMN 与 14 条跨运营商邻区。

**待用户执行**
- `cd frontend && npm run build:vite`，然后 `systemctl restart npt-backend`。
- 重启后重新导入一次 `ProjectParameter_河源电联20261214233237.xlsx`，4G 功率字段与 5G 带宽才会入库。

**2026-12-20 复盘修正（按现场反馈）**
- 删除"工参版本与指标周期不一致"检查：工参导入时间与指标时间不需要关联。
- 方位角核对只比对异站宏小区：室分小区的方位角没有规划意义，此前会误报。
- 根因假设每条都写明"指标值、门限关系、同组基线"，方向只跟实际命中的证据走；判断时参考本小区全部命中规则（如干扰场景同时看是否命中重叠覆盖）；不再因单个 PCI 冲突给出高置信度，只有窗口内存在小区级影响业务告警时才为高。
- 可用率偏低但未关联到告警时，建议改为核对人工闭塞、传输中断与指标采集是否完整。
- 基站参数查不到某小区时，提示数据集数量与覆盖的小区数（当前 4 个数据集只覆盖 37 个小区），说明是该小区不在已导入的参数包内。

**2026-12-20 第二次复盘（方位角误报）**
- 现场反馈"东源灯塔医共体卫校教学楼_1.8G_0"方位角实际 70°，报告先显示 0°、后又提示与最近邻方向偏差 90°。核查库内两条工参行均为 70°，截图中的 0° 来自旧工参/旧构建；误报来自此检查本身只取一个最近邻比方向（天线本来可能背向邻站），且同名记录旧坐标曾被视为"异站小区"。
- 该检查不可靠，已从诊断移除；"方位角与最近邻方向偏差"不再出现在工参检查项。同名工参记录在方位角等规划字段上的冲突仍会检查，弱覆盖方向的措辞同步改为"工参字段相互矛盾"，不再暗示方位角与邻站方向的关系。

**2026-12-20 第三次复盘（高负荷）**
- 容量假设不再只给一句通用建议：`carrier_balance.analyze_carrier_load` 查询同站异频载波的忙时 PRB，给出本小区与每个第二载波的差值和是否达到 20 个百分点的均衡门限，作为 C1 证据进入根因评估。
- 假设方向写明"同站异频载波 X（频点）忙时 PRB a%，比本小区低 b 个百分点"；有均衡空间时建议分邻区对小步长调整负荷均衡参数，没有空间时建议扩容、新增载波或站间协同，不用切换参数硬均衡。
- 未匹配到同站异频载波或其指标时列出数据缺口，不臆测负荷余量。
