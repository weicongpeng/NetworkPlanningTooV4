"""诊断采集：一次解析小区，然后取工参/参数/告警/邻区/关键 KPI（趋势 + 组内基线）。

所有数字都来自既有只读工具；每个槽位独立容错，失败时留 note 而不是伪造数据。
关键 KPI 按制式从口径注册表选 6 个（掉线/接入/切换/上行干扰/覆盖/容量），
用 metric_id 作为行标签，规则引擎与报告槽位都按这个稳定键取值。
"""
from typing import Any, Dict, List, Optional

from .. import catalog, query_service
from ..semantic import metric_registry

_PRIORITY_CATEGORIES = ("drop", "access", "handover", "uplink", "coverage", "capacity")
_MAX_METRICS = 6
_MAX_ALARMS = 50


def key_metrics(network_type: Optional[str], available: set) -> List[str]:
    """每类取一个口径：优先比率（分子分母可精确汇总），其次区间均值。"""
    out: List[str] = []
    for category in _PRIORITY_CATEGORIES:
        defs = [d for d in metric_registry.describe(network_type=network_type, category=category)
                if d["metric_id"] in available and d["aggregation"] in ("ratio", "avg")]
        defs.sort(key=lambda d: (d["aggregation"] != "ratio", d["metric_id"]))
        if defs:
            out.append(defs[0]["metric_id"])
    return out[:_MAX_METRICS]


def _plan(metrics: List[str], *, cell: Optional[str] = None, network_type: Optional[str] = None,
          dimensions: Optional[List[Dict[str, Any]]] = None,
          start: Optional[str] = None, end: Optional[str] = None) -> Dict[str, Any]:
    filters: List[Dict[str, Any]] = []
    if cell:
        filters.append({"field": "cell_name", "op": "=", "value": cell})
    if network_type:
        filters.append({"field": "network_type", "op": "=", "value": network_type})
    plan: Dict[str, Any] = {
        "dataset": "metrics",
        "metrics": [{"metric": mid, "label": mid} for mid in metrics],
        "filters": filters,
        "time_range": {"start": start, "end": end},
        "chart": "line" if dimensions else "table",
    }
    if dimensions:
        plan["dimensions"] = dimensions
    return plan


def _kpi_block(cell: str, network_type: Optional[str], metrics: List[str],
               user=None, start: Optional[str] = None,
               end: Optional[str] = None) -> Dict[str, Any]:
    """三次聚合：本小区窗口值、按日趋势、同组同制式基线。"""
    block: Dict[str, Any] = {"metrics": metrics, "summary": {}, "trend": {},
                             "baseline": {}, "charts": [], "recipes": [], "notes": []}
    if not metrics:
        block["notes"].append("没有可用的关键指标口径")
        return block
    jobs = (
        ("summary", _plan(metrics, cell=cell, start=start, end=end)),
        ("trend", _plan(metrics, cell=cell, start=start, end=end,
                        dimensions=[{"field": "metric_time", "bucket": "day"}])),
        ("baseline", _plan(metrics, network_type=network_type, start=start, end=end)),
    )
    for name, plan in jobs:
        try:
            result = query_service.analyze(plan, user=user)
        except Exception as exc:  # 单路失败只影响该块
            block["notes"].append(f"{name} 取数失败：{exc}")
            continue
        if not result.get("ok"):
            block["notes"].append(f"{name}：{result.get('error') or result.get('note')}")
            continue
        block[name] = {
            "columns": result.get("columns") or [],
            "rows": result.get("rows") or [],
            "row_count": result.get("row_count", 0),
            "note": result.get("note"),
        }
        if result.get("recipe"):
            block["recipes"].append(result["recipe"])
        for chart in (result.get("artifacts") or {}).get("charts") or []:
            block["charts"].append({"slot": name, **chart})
    return block


def collect(resolved: str, network_type: Optional[str], user=None,
            start: Optional[str] = None, end: Optional[str] = None) -> Dict[str, Any]:
    """采集各槽位，返回带 notes 的原始集合；不解析小区名（由 service 统一解析一次）。"""
    notes: List[str] = []
    available = catalog.available_metric_ids(user)

    def _safe(name, fn):
        try:
            return fn()
        except Exception as exc:
            notes.append(f"{name} 采集失败：{exc}")
            return {"found": False, "message": str(exc)}

    identity = _safe("工参", lambda: query_service.get_cell_workparams(resolved, user=user))
    params = _safe("无线参数", lambda: query_service.get_cell_params(resolved, user=user))
    alarms = _safe("告警", lambda: query_service.query_cell_alarms(
        resolved, user=user, start=start, end=end, limit=_MAX_ALARMS))
    neighbors = _safe("周边站点", lambda: query_service.find_nearby_sites(
        resolved, radius_km=1.0, user=user))
    if isinstance(neighbors, dict) and neighbors.get("chart"):
        neighbors.pop("chart")  # 位置散点由报告图表统一渲染，采集层不留旧结构

    metrics = key_metrics(network_type, available)
    kpi = _safe("KPI", lambda: _kpi_block(resolved, network_type, metrics, user, start, end))
    if isinstance(kpi, dict) and kpi.get("notes"):
        notes.extend(kpi["notes"])
    return {
        "cell_name": resolved, "network_type": network_type,
        "identity": identity, "params": params, "alarms": alarms,
        "neighbors": neighbors, "kpi": kpi, "notes": notes,
        "window": {"start": start, "end": end},
    }
