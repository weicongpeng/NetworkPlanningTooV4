"""固定槽位报告：工具供数、槽内不做自由发挥。

槽位：identity / params / alarms / kpi / neighbors / findings / narrative / similar_cases。
数据源缺失时给显式占位文案，不留空白、不造数。
"""
from typing import Any, Dict, List, Optional

from ..semantic import metric_registry

_NO_DATA = "未导入数据（请在【数据管理】导入对应文件）"
_PARAM_CHECKS = {"功率": (0.0, 60.0)}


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
        "trend": (src.get("trend") or {}).get("rows") or [],
        "charts": src.get("charts") or [],
        "recipes": src.get("recipes") or [],
        "notes": src.get("notes") or [],
    }


def _neighbors(collected: Dict[str, Any]) -> Dict[str, Any]:
    src = collected.get("neighbors") or {}
    if not src.get("found"):
        return {"found": False, "message": src.get("message") or _NO_DATA, "rows": []}
    rows = [{"cell_name": n.get("cell_name"), "distance_km": n.get("distance_km"),
             "network_type": n.get("network_type"), "pci": n.get("pci")}
            for n in (src.get("sites") or [])[:20]]
    return {"found": True, "radius_km": src.get("radius_km"),
            "rows": rows, "note": "地理最近邻（同站/距离），非网管邻区关系；邻区关系数据集尚未导入"}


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
        lines.append("## 一、小区标识与基础工参")
        for key in ("cell_name", "network_type", "site_name", "pci", "tac", "frequency",
                    "azimuth", "height", "longitude", "latitude"):
            if identity.get(key) is not None:
                lines.append(f"- {key}: {identity[key]}")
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
    for row in (report.get("kpi") or {}).get("rows") or []:
        lines.append(f"- {row['name']}: {row['value']}{row['unit']}"
                     f"（组内基线 {row.get('baseline')}）")
    lines.append("")
    lines.append("## 五、综合诊断结论与建议")
    narrative = report.get("narrative") or {}
    lines.append(narrative.get("conclusion") or "（结论段不可用）")
    for item in narrative.get("suggestions") or []:
        lines.append(f"- {item.get('text')} {item.get('evidence') or ''}")
    lines.append("")
    lines.append("> 本报告阈值均为草稿，待省公司口径复核。")
    return "\n".join(lines)
