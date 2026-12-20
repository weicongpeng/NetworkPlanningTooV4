"""固定槽位报告：工具供数、槽内不做自由发挥。

槽位：identity / params / alarms / kpi / neighbors / findings / narrative / similar_cases。
数据源缺失时给显式占位文案，不留空白、不造数。
"""
from typing import Any, Dict, List, Optional

from ..semantic import metric_registry
from . import assessment_view

_NO_DATA = "未导入数据（请在【数据管理】导入对应文件）"
_PARAM_CHECKS = {"功率": (0.0, 60.0)}
_GRANULARITY_LABELS = {"busy_hour": "忙时", "hour": "小时", "day": "全天", "month": "月"}

# 关键参数场景匹配目录：按整名子串匹配（含英文后缀），首个命中归类，避免重复计数。
_PARAM_GROUPS = [
    {"key": "nr_to_lte", "label": "5G到4G切换门限", "networks": ("NR",),
     "keywords": ("EPS回落", "LTE频点", "LTE异系统", "EUTRAN", "B1", "B2", "盲重定向",
                  "重定向频点优先级", "异频异系统A2", "语音起呼阶段LTE", "高速LTE频点",
                  "InterFRAT", "InterRat", "NRBlindRd", "LTEFreq", "EPSFallback",
                  "基于覆盖的LTE")},
    {"key": "lte_to_nr", "label": "4G到5G重定向/重选门限", "networks": ("LTE",),
     "keywords": ("NR", "5G", "SA用户", "EPSFallback", "重定向", "重选", "系统间测量", "EN-DC")},
    {"key": "lte_freq_event", "label": "4G同频/异频事件和切换门限", "networks": ("LTE",),
     "keywords": ("同频切换", "异频切换", "同频测量", "异频测量", "A3事件", "A4事件", "A5事件",
                  "事件判决的RSRP门限", "判决迟滞范围", "频间频率偏移值", "事件标识",
                  "系统内测量事件ID", "系统内RSRP判决迟滞范围", "事件触发量",
                  "测量配置索引组ID", "基于覆盖的异频")},
    {"key": "nr_freq_event", "label": "5G同频/异频事件和切换门限", "networks": ("NR",),
     "keywords": ("A1事件", "A2事件", "A3事件", "频率偏移", "测量带宽", "波束",
                  "事件测量判决迟滞", "事件发生到上报的时间差", "测量报告间隔")},
]
_NO_PARAMS_MATCHED = "未匹配到相关参数"
_NO_NMS_NEIGHBORS = "未导入网管邻区关系数据（请在【数据管理】导入邻区文件）"

# 计数类单位：不附加单位后缀，直接呈现数值
_COUNT_UNITS = {"count", "个", "条", "次"}


def _fmt_kpi_value(row: Dict[str, Any]) -> str:
    """KPI 数值展示：百分比加 %、计数去单位，统一保留 2 位小数。"""
    try:
        text = f"{float(row.get('value')):.2f}"
    except (TypeError, ValueError):
        return str(row.get("value", ""))
    unit = str(row.get("unit") or "").strip().lower()
    if unit in ("percent", "%"):
        return f"{text}%"
    if unit in _COUNT_UNITS or not unit:
        return text
    return f"{text}{row.get('unit', '')}"


def _fmt_evidence_value(row: Dict[str, Any]) -> str:
    """规则证据：百分比 2 位小数，0/100 保留整数，与报告页展示一致。"""
    unit = str(row.get("unit") or "").strip().lower()
    if unit in ("percent", "%"):
        try:
            value = float(row.get("value"))
        except (TypeError, ValueError):
            return str(row.get("value", ""))
        if value in (0, 100):
            return f"{int(value)}%"
        return f"{value:.2f}%"
    return _fmt_kpi_value(row)


def _identity(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("identity") or {}
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA}
    keys = ("cell_name", "cell_id", "network_type", "site_name", "site_id", "longitude",
            "latitude", "azimuth", "height", "pci", "tac", "frequency")
    return {"found": True, **{k: src.get(k) for k in keys}}


def _param_groups(rows: List[Dict[str, Any]], network_type: Optional[str]) -> List[Dict[str, Any]]:
    """按场景目录归类已配参数；同一参数只归入首个命中的类别。"""
    network = (network_type or "").upper()
    assigned, groups = set(), []
    for spec in _PARAM_GROUPS:
        if network and network not in spec["networks"]:
            continue
        matched = [row for row in rows if row["name"] not in assigned
                   and any(word.lower() in row["name"].lower() for word in spec["keywords"])]
        assigned.update(row["name"] for row in matched)
        groups.append({
            "key": spec["key"], "label": spec["label"],
            "total_count": len(matched), "rows": matched[:20],
            "message": None if matched else _NO_PARAMS_MATCHED,
        })
    return groups


def _params(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("params") or {}
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA,
                "rows": [], "anomalies": [], "groups": []}
    rows, anomalies = [], []
    for name, value in sorted((src.get("params") or {}).items()):
        row = {"name": name, "value": value, "anomaly": None}
        for keyword, (low, high) in _PARAM_CHECKS.items():
            if keyword not in name:
                continue
            try:
                number = float(value)
            except (TypeError, ValueError):
                continue
            if not low <= number <= high:
                row["anomaly"] = f"超出草稿参考范围 {low}~{high}"
                anomalies.append({"name": name, "value": number, "reason": row["anomaly"]})
        rows.append(row)
    return {"found": True, "source_file": src.get("source_file"), "rows": rows,
            "anomalies": anomalies, "note": "参数合法范围为草稿，待工程师复核",
            "groups": _param_groups(rows, collected.get("network_type"))}


def _alarms(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("alarms") or {}
    if not src.get("available"):
        return {"available": False, "message": src.get("message") or _NO_DATA,
                "cell_alarms": [], "site_alarms": []}
    columns = ("alarm_name", "severity_label", "occur_time", "clear_time", "duration_min",
               "object_name", "fault_l1", "fault_l2", "affects_service", "root_cause")

    def _rows(alarms: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        return [{k: a.get(k) for k in columns} for a in alarms]

    return {
        "available": True,
        "coverage": src.get("coverage"), "note": src.get("note"),
        "cell_alarms": _rows((src.get("cell_alarms") or {}).get("alarms") or []),
        "site_alarms": _rows((src.get("site_alarms") or {}).get("alarms") or []),
        "site_ne_ids": (src.get("site_alarms") or {}).get("ne_ids") or [],
    }


def _busy_interval(hour_text: Any) -> Optional[str]:
    """由数据自带的「YYYY-MM-DD HH:00」小时桶得出时段，避免编造固定忙时。"""
    text = str(hour_text or "")
    if len(text) < 16 or text[13:16] != ":00":
        return None
    try:
        start = int(text[11:13])
    except ValueError:
        return None
    if not 0 <= start <= 23:
        return None
    end = (start + 1) % 24
    return f"{start:02d}:00-{end:02d}:00"


def _kpi(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("kpi") or {}
    rows = []
    summary = (src.get("summary") or {}).get("rows") or []
    baseline = ((src.get("baseline") or {}).get("rows") or [{}])[0]
    for metric_id in src.get("metrics") or []:
        definition = metric_registry.get(metric_id) or {}
        value = summary[0].get(metric_id) if summary else None
        if value is None:
            continue
        rows.append({
            "metric_id": metric_id, "name": definition.get("name") or metric_id,
            "value": value, "unit": definition.get("unit") or "",
            "direction": definition.get("direction") or "none",
            "baseline": baseline.get(metric_id),
            "aggregation": definition.get("aggregation") or "avg",
            "value_scale": definition.get("value_scale"),
            "source": definition.get("source") or "",
        })
    trend = (src.get("trend") or {}).get("rows") or []
    if src.get("granularity") == "busy_hour":
        # 小时来自单独的轻量查询，不污染趋势图的单维度时间序列
        hour_by_day = {}
        for hour_row in (src.get("hours") or {}).get("rows") or []:
            hour_text = hour_row.get("时间(小时)")
            if hour_text:
                hour_by_day[str(hour_text)[:10]] = hour_text
        for row in trend:
            hour_text = hour_by_day.get(str(row.get("时间(日)")))
            if not hour_text:
                continue
            row["时间(小时)"] = hour_text
            interval = _busy_interval(hour_text)
            if interval:
                row["忙时时段"] = interval
    return {
        "rows": rows,
        # 与规则阈值同口径的采集粒度（None 表示源数据缺该粒度，已降级全粒度）
        "granularity": src.get("granularity"),
        "granularity_label": _GRANULARITY_LABELS.get(src.get("granularity"), "全粒度"),
        "trend": trend,
        "charts": src.get("charts") or [],
        "recipes": src.get("recipes") or [],
        "notes": src.get("notes") or [],
    }


def _neighbors(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("neighbors") or {}
    # 真实网管邻区（source=nms）：源→目标邻区对，含关系类型与外部标记
    if src.get("source") == "nms":
        if not src.get("available"):
            return {"found": False, "message": src.get("message") or _NO_DATA, "rows": []}
        raw = src.get("neighbors") or []
        rows = [{"source_key": _neighbor_source_key(n),
                 "source_cell_name": n.get("source_cell_name"),
                 "cell_name": n.get("target_cell_name"),
                 "target_key": _neighbor_key(n),
                 "relation_type": n.get("relation_type"),
                 "source_vendor": n.get("source_vendor"),
                 "target_vendor": n.get("target_vendor"),
                 "source_frequency": n.get("source_frequency"),
                 "target_frequency": n.get("target_frequency"),
                 "is_external": n.get("is_external")}
                for n in raw]
        is_nr_source = any(str(n.get("relation_type") or "").startswith("NR-")
                           or n.get("source_gnb_id") for n in raw)
        nr_lte_count = sum(
            1 for n in raw
            if n.get("relation_type") == "NR-LTE"
            or (n.get("relation_sheet") == "EutranCellRelation" and n.get("source_gnb_id")))
        note = src.get("note") or "网管邻区关系（源→目标）"
        return {"found": bool(rows), "source": "nms",
                "count": src.get("count"), "reverse_count": src.get("reverse_count"),
                "external_count": src.get("external_count"),
                "is_nr_source": is_nr_source, "nr_lte_count": nr_lte_count,
                "rows": rows, "note": note,
                "message": None if rows else src.get("note")}
    # 地理最近邻回退（未导入邻区数据）
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA, "rows": []}
    rows = [{"cell_name": n.get("cell_name"), "distance_km": n.get("distance_km"),
             "network_type": n.get("network_type"), "pci": n.get("pci")}
            for n in (src.get("sites") or [])[:20]]
    return {"found": True, "source": "geo", "radius_km": src.get("radius_km"),
            "rows": rows, "note": "地理最近邻（同站/距离），非网管邻区关系；邻区关系数据集尚未导入"}


def _neighbor_source_key(n: Dict[str, Any]) -> Optional[str]:
    """邻区源小区主键：NR=PLMN_基站标识_小区标识，LTE=基站标识_小区标识。"""
    site = n.get("source_site_id") or n.get("source_enb_id") or n.get("source_gnb_id")
    cell = n.get("source_cell_id")
    if site is None and cell is None:
        return None
    if n.get("source_gnb_id") or n.get("source_mcc") or n.get("source_mnc"):
        return f"{n.get('source_mcc') or ''}-{n.get('source_mnc') or ''}_{site or ''}_{cell or ''}"
    return f"{site or ''}_{cell or ''}"


def _neighbor_key(n: Dict[str, Any]) -> str:
    """邻区目标主键展示：NR=mcc-mnc_gnb_cell，LTE=enb_cell。"""
    if n.get("target_gnb_id"):
        return f"{n.get('target_mcc') or ''}-{n.get('target_mnc') or ''}_{n['target_gnb_id']}_{n.get('target_cell_id') or ''}"
    return f"{n.get('target_enb_id') or ''}_{n.get('target_cell_id') or ''}"


# 规划核查类别 → 中文短名（与 PCI 核查领域 CHECK_TYPE_NAMES 对齐，取报告所需子集）
_PLAN_CHECK_LABELS = {
    "reuse_distance": "PCI复用距离过小",
    "collision": "PCI冲突",
    "confusion": "PCI混淆",
    "mod3_same_site": "同站模3冲突",
    "mod3_facing": "对打模3冲突",
    "mod30_same_site": "同站模30冲突",
}


def _neighbor_relations(neighbors: Dict[str, Any]) -> Dict[str, Any]:
    """已配邻区关系列表：仅网管邻区，地理邻近回退不算已配。"""
    if (neighbors or {}).get("source") == "nms" and neighbors.get("found"):
        return dict(neighbors)
    return {"found": False, "message": _NO_NMS_NEIGHBORS, "rows": []}


def _planning(collected: Dict[str, Any], neighbors: Dict[str, Any]) -> Dict[str, Any]:
    """规划参数核查槽位：PCI 复用距离/模值 + TAC 插花 + 已配邻区关系。"""
    src = collected.get("planning") or {}
    neighbor_relations = _neighbor_relations(neighbors)
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA,
                "pci": {"status": "insufficient", "conflicts": []},
                "tac": {"status": "insufficient", "mode": "geometric", "conflicts": []},
                "neighbor_relations": neighbor_relations}
    pci = src.get("pci") or {}
    tac = src.get("tac") or {}
    for row in pci.get("conflicts") or []:
        row["check_label"] = _PLAN_CHECK_LABELS.get(row.get("check_type"),
                                                    row.get("check_type"))
    return {
        "found": True,
        "search_radius_km": src.get("search_radius_km"),
        "nearby_count": src.get("nearby_count"),
        "pci": pci,
        "tac": tac,
        "neighbor_relations": neighbor_relations,
    }


def build(collected: Dict[str, Any], findings: List[Dict[str, Any]],
          narrative: Optional[Dict[str, Any]] = None,
          similar_cases: Optional[List[Dict[str, Any]]] = None,
          model: Optional[str] = None,
          assessment: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """组装完整报告 dict。report_id / created_at 由 service 落库时补写。"""
    window = collected.get("window") or {}
    neighbors = _neighbors(collected)
    return {
        "cell_name": collected.get("cell_name"),
        "network_type": collected.get("network_type"),
        "window": window,
        "identity": _identity(collected),
        "params": _params(collected),
        "alarms": _alarms(collected),
        "kpi": _kpi(collected),
        "neighbors": neighbors,
        "planning": _planning(collected, neighbors),
        "findings": findings,
        "narrative": narrative or {},
        "assessment": assessment or {},
        "similar_cases": similar_cases or [],
        "meta": {
            "model": model,
            "notes": collected.get("notes") or [],
            "threshold_status": "draft",
            "generated_by": "assistant-diagnosis",
        },
    }


def to_markdown(report: Dict[str, Any]) -> str:
    """报告 Markdown（导出与人工核对共用同一份内容）。"""
    lines = [f"# 小区诊断报告：{report.get('cell_name')}", ""]
    window = report.get("window") or {}
    lines.append(f"时间窗：{window.get('start') or '起'} ~ {window.get('end') or '今'}")
    lines.append("")
    identity = report.get("identity") or {}
    if identity.get("found"):
        lines.append("## 一、基础工参")
        lines.append("| 字段 | 值 |")
        lines.append("|---|---|")
        for key in ("cell_name", "cell_id", "network_type", "site_name", "site_id",
                    "pci", "tac", "frequency", "azimuth", "height", "longitude", "latitude"):
            if identity.get(key) is not None:
                lines.append(f"| {key} | {identity[key]} |")
        lines.append("")
    params = report.get("params") or {}
    lines.append("## 二、关键参数配置")

    def _param_line(row: Dict[str, Any]) -> str:
        suffix = f"（{row['anomaly']}）" if row.get("anomaly") else ""
        return f"- {row['name']}: {row['value']}{suffix}"

    if params.get("found"):
        for row in params.get("rows") or []:
            lines.append(_param_line(row))
        for group in params.get("groups") or []:
            lines.append(f"### {group.get('label')}（匹配 {group.get('total_count', 0)} 项）")
            if group.get("message"):
                lines.append(f"- {group['message']}")
                continue
            for row in group.get("rows") or []:
                lines.append(_param_line(row))
    else:
        lines.append(params.get("message") or _NO_DATA)
    lines.append("")
    alarms = report.get("alarms") or {}
    lines.append("## 三、近期告警")
    if alarms.get("available"):
        for scope, title in (("cell_alarms", "小区级"), ("site_alarms", "所属站点级")):
            lines.append(f"### {title}")
            for row in alarms.get(scope) or []:
                lines.append(f"- {row.get('occur_time')} {row.get('alarm_name')} "
                             f"{row.get('severity_label')} 持续 {row.get('duration_min')} 分钟"
                             + ("（影响业务）" if row.get("affects_service") else ""))
    else:
        lines.append(alarms.get("message") or _NO_DATA)
    lines.append("")
    lines.append("## 四、关键性能指标")
    kpi = report.get("kpi") or {}
    if kpi.get("granularity_label"):
        lines.append(f"指标口径：{kpi['granularity_label']}（与规则阈值同口径）")
    for note in kpi.get("notes") or []:
        lines.append(f"> {note}")
    for row in kpi.get("rows") or []:
        lines.append(f"- {row['name']}: {_fmt_kpi_value(row)}")
    lines.append("")
    lines.append("## 五、规划参数核查")
    planning = report.get("planning") or {}
    if planning.get("found"):
        pci = planning.get("pci") or {}
        lines.append(f"### PCI 核查（{pci.get('status_label') or pci.get('status')}）")
        if pci.get("nearest_same_pci_distance_m") is not None:
            lines.append(
                f"- 最近同频同 PCI 小区：{pci.get('nearest_same_pci_cell')}"
                f"（{pci['nearest_same_pci_distance_m']:.0f}m，"
                f"门限 {pci.get('reuse_gate_m'):.0f}m）")
        if pci.get("conflicts"):
            for c in pci["conflicts"]:
                lines.append(f"- [{c.get('check_label')}] {c.get('cell_name')}：{c.get('reason')}")
        else:
            lines.append("- 未发现复用距离/模值/邻区冲突或混淆")
        if pci.get("note"):
            lines.append(f"> {pci['note']}")
        tac = planning.get("tac") or {}
        lines.append(f"### TAC 插花核查（{tac.get('status')}，图层+几何口径）")
        if tac.get("status") == "insufficient":
            lines.append(f"- {tac.get('message')}")
        else:
            verdict = "存在插花" if tac.get("is_singularity") else "未见插花"
            layer = ("未落入图层 TAC" if tac.get("layer_status") == "unmatched"
                     else f"图层 TAC={tac.get('layer_tac')}")
            lines.append(
                f"- {layer}；本小区 TAC={tac.get('target_tac')}，"
                f"周边主流 TAC={tac.get('dominant_tac')}"
                f"，有效邻区 {tac.get('valid_neighbor_count')} 个，结论：{verdict}")
        if tac.get("note"):
            lines.append(f"> {tac['note']}")
    else:
        lines.append(planning.get("message") or _NO_DATA)
    relations = planning.get("neighbor_relations") or {}
    lines.append("### 已配邻区关系列表")
    if relations.get("found"):
        lines.append(f"- 邻区总数 {relations.get('count', 0)}")
        for neighbor in relations.get("rows") or []:
            lines.append(f"- {neighbor.get('source_key') or '—'} / "
                         f"{neighbor.get('source_cell_name') or '—'} → "
                         f"{neighbor.get('cell_name')}（{neighbor.get('target_key')}，"
                         f"{neighbor.get('relation_type') or '—'}）")
    else:
        lines.append(f"- {relations.get('message') or _NO_NMS_NEIGHBORS}")
    lines.append("")
    lines.append("## 六、规则命中")
    findings = report.get("findings") or []
    if not findings:
        lines.append("未命中任何规则")
    for finding in findings:
        status = finding.get("status_label") or finding.get("status") or ""
        lines.append(f"### [{finding.get('id')}] {finding.get('scene')} · {status}")
        for evidence in finding.get("evidence") or []:
            try:
                actual = float(evidence.get("value"))
                limit = float(evidence.get("threshold"))
                symbol = "<" if actual < limit else ">" if actual > limit else "="
            except (TypeError, ValueError):
                symbol = evidence.get("op") or ""
            lines.append(
                f"- {evidence.get('id')} {evidence.get('label') or ''}："
                f"{_fmt_evidence_value(evidence)} {symbol} {evidence.get('threshold')}")
        if finding.get("status") != "ok":
            for suggestion in finding.get("suggestions") or []:
                lines.append(f"- 建议：{suggestion}")
    lines.append("")
    lines += assessment_view.to_markdown_lines(report.get("assessment") or {})
    lines.append("## 八、综合诊断结论与建议")
    narrative = report.get("narrative") or {}
    lines.append(narrative.get("conclusion") or "（结论段不可用）")
    for item in narrative.get("suggestions") or []:
        lines.append(f"- {item.get('text')} {item.get('evidence') or ''}")
    lines.append("")
    lines.append("> 本报告阈值均为草稿，待省公司口径复核。")
    return "\n".join(lines)
