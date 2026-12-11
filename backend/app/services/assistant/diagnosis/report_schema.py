"""固定槽位报告：工具供数、槽内不做自由发挥。

槽位：identity / params / alarms / kpi / neighbors / findings / narrative / similar_cases。
数据源缺失时给显式占位文案，不留空白、不造数。
"""
from typing import Any, Dict, List, Optional

from ..semantic import metric_registry

_NO_DATA = "未导入数据（请在【数据管理】导入对应文件）"
_PARAM_CHECKS = {"功率": (0.0, 60.0)}
_GRANULARITY_LABELS = {"busy_hour": "忙时", "hour": "小时", "day": "全天", "month": "月"}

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


def _identity(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("identity") or {}
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA}
    keys = ("cell_name", "network_type", "site_name", "site_id", "longitude", "latitude",
            "azimuth", "height", "pci", "tac", "frequency")
    return {"found": True, **{k: src.get(k) for k in keys}}


def _params(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("params") or {}
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA, "rows": [], "anomalies": []}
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
            "anomalies": anomalies, "note": "参数合法范围为草稿，待工程师复核"}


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
    return {
        "rows": rows,
        # 与规则阈值同口径的采集粒度（None 表示源数据缺该粒度，已降级全粒度）
        "granularity": src.get("granularity"),
        "granularity_label": _GRANULARITY_LABELS.get(src.get("granularity"), "全粒度"),
        "trend": (src.get("trend") or {}).get("rows") or [],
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
        rows = [{"cell_name": n.get("target_cell_name"),
                 "target_key": _neighbor_key(n),
                 "relation_type": n.get("relation_type"),
                 "is_external": n.get("is_external")}
                for n in (src.get("neighbors") or [])[:20]]
        return {"found": bool(rows), "source": "nms",
                "count": src.get("count"), "reverse_count": src.get("reverse_count"),
                "external_count": src.get("external_count"),
                "rows": rows,
                "note": src.get("note") or "网管邻区关系（源→目标）",
                "message": None if rows else src.get("note")}
    # 地理最近邻回退（未导入邻区数据）
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA, "rows": []}
    rows = [{"cell_name": n.get("cell_name"), "distance_km": n.get("distance_km"),
             "network_type": n.get("network_type"), "pci": n.get("pci")}
            for n in (src.get("sites") or [])[:20]]
    return {"found": True, "source": "geo", "radius_km": src.get("radius_km"),
            "rows": rows, "note": "地理最近邻（同站/距离），非网管邻区关系；邻区关系数据集尚未导入"}


def _neighbor_key(n: Dict[str, Any]) -> str:
    """邻区目标主键展示：NR=mcc-mnc_gnb_cell，LTE=enb_cell。"""
    if n.get("target_gnb_id"):
        return f"{n.get('target_mcc') or ''}-{n.get('target_mnc') or ''}_{n['target_gnb_id']}_{n.get('target_cell_id') or ''}"
    return f"{n.get('target_enb_id') or ''}_{n.get('target_cell_id') or ''}"


# 规划核查类别 → 中文短名（与 PCI 核查领域 CHECK_TYPE_NAMES 对齐，取报告所需子集）
_PLAN_CHECK_LABELS = {
    "reuse_distance": "PCI复用距离过小",
    "mod3_same_site": "同站模3冲突",
    "mod3_facing": "对打模3冲突",
    "mod30_same_site": "同站模30冲突",
}


def _planning(collected: Dict[str, Any]) -> Dict[str, Any]:
    """规划参数核查槽位：PCI 复用距离/模值 + TAC 插花；缺数据时显式 insufficient。"""
    src = collected.get("planning") or {}
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA,
                "pci": {"status": "insufficient", "conflicts": []},
                "tac": {"status": "insufficient", "mode": "geometric", "conflicts": []}}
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
    }


def build(collected: Dict[str, Any], findings: List[Dict[str, Any]],
          narrative: Optional[Dict[str, Any]] = None,
          similar_cases: Optional[List[Dict[str, Any]]] = None,
          model: Optional[str] = None) -> Dict[str, Any]:
    """组装完整报告 dict。report_id / created_at 由 service 落库时补写。"""
    window = collected.get("window") or {}
    return {
        "cell_name": collected.get("cell_name"),
        "network_type": collected.get("network_type"),
        "window": window,
        "identity": _identity(collected),
        "params": _params(collected),
        "alarms": _alarms(collected),
        "kpi": _kpi(collected),
        "neighbors": _neighbors(collected),
        "planning": _planning(collected),
        "findings": findings,
        "narrative": narrative or {},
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
        for key in ("cell_name", "network_type", "site_name", "pci", "tac", "frequency",
                    "azimuth", "height", "longitude", "latitude"):
            if identity.get(key) is not None:
                lines.append(f"| {key} | {identity[key]} |")
        lines.append("")
    params = report.get("params") or {}
    lines.append("## 二、关键参数配置")
    if params.get("found"):
        for row in params.get("rows") or []:
            suffix = f"（{row['anomaly']}）" if row.get("anomaly") else ""
            lines.append(f"- {row['name']}: {row['value']}{suffix}")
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
            lines.append("- 未发现复用距离/模值冲突")
        if pci.get("note"):
            lines.append(f"> {pci['note']}")
        tac = planning.get("tac") or {}
        lines.append(f"### TAC 插花核查（{tac.get('status')}，几何口径）")
        if tac.get("status") == "insufficient":
            lines.append(f"- {tac.get('message')}")
        else:
            verdict = "存在插花" if tac.get("is_singularity") else "未见插花"
            lines.append(
                f"- 本小区 TAC={tac.get('target_tac')}，周边主流 TAC={tac.get('dominant_tac')}"
                f"，有效邻区 {tac.get('valid_neighbor_count')} 个，结论：{verdict}")
        if tac.get("note"):
            lines.append(f"> {tac['note']}")
    else:
        lines.append(planning.get("message") or _NO_DATA)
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
                f"{_fmt_kpi_value(evidence)} {symbol} {evidence.get('threshold')}")
        if finding.get("status") != "ok":
            for suggestion in finding.get("suggestions") or []:
                lines.append(f"- 建议：{suggestion}")
    lines.append("")
    lines.append("## 七、综合诊断结论与建议")
    narrative = report.get("narrative") or {}
    lines.append(narrative.get("conclusion") or "（结论段不可用）")
    for item in narrative.get("suggestions") or []:
        lines.append(f"- {item.get('text')} {item.get('evidence') or ''}")
    lines.append("")
    lines.append("> 本报告阈值均为草稿，待省公司口径复核。")
    return "\n".join(lines)
