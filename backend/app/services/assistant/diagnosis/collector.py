"""诊断采集：一次解析小区，然后取工参/参数/告警/邻区/关键 KPI（趋势 + 组内基线）。

所有数字都来自既有只读工具；每个槽位独立容错，失败时留 note 而不是伪造数据。
关键 KPI 按制式从口径注册表选 6 个（掉线/接入/切换/上行干扰/覆盖/容量），5G 另补 VONR→VOLTE 切换成功率，
用 metric_id 作为行标签，规则引擎与报告槽位都按这个稳定键取值。
"""
from typing import Any, Dict, List, Optional

from .. import catalog, executor, query_service
from ..knowledge import loader
from ..query_plan import MAX_METRICS_DIAGNOSIS
from ..semantic import metric_registry

_PRIORITY_CATEGORIES = ("drop", "access", "handover", "uplink", "coverage", "capacity")
_MAX_METRICS = 6
_MAX_ALARMS = 50
# 规则卡未显式标粒度时的默认选择：忙时口径与阈值标定一致，优先于全天
_GRAN_FALLBACK = "busy_hour"
_GRAN_PRIORITY = ("busy_hour", "hour", "day", "month")


def _preferred_granularity(network_type: Optional[str]) -> Optional[str]:
    """从规则卡条件提取诊断粒度（阈值按哪个粒度标定，KPI 就取哪个粒度）。"""
    declared: List[str] = []
    for card in loader.rules(network_type):
        for cond in card.get("conditions") or []:
            gran = cond.get("granularity")
            if gran and gran not in declared:
                declared.append(gran)
    for gran in _GRAN_PRIORITY:
        if gran in declared:
            return gran
    return declared[0] if declared else _GRAN_FALLBACK


def rule_condition_metrics(network_type: Optional[str], available: set) -> List[str]:
    """规则卡条件引用的全部指标（去重、仅保留当前数据集可解析的）。"""
    out: List[str] = []
    for card in loader.rules(network_type):
        for cond in card.get("conditions") or []:
            mid = cond.get("metric_id")
            if mid and mid in available and mid not in out:
                out.append(mid)
    return out


def key_metrics(network_type: Optional[str], available: set) -> List[str]:
    """每类取一个口径：优先比率（分子分母可精确汇总），其次区间均值。"""
    out: List[str] = []
    for category in _PRIORITY_CATEGORIES:
        defs = [d for d in metric_registry.describe(network_type=network_type, category=category)
                if d["metric_id"] in available and d["aggregation"] in ("ratio", "avg")]
        defs.sort(key=lambda d: (d["aggregation"] != "ratio", d["metric_id"]))
        if defs:
            out.append(defs[0]["metric_id"])
    out = out[:_MAX_METRICS]
    # VONR→VOLTE 是 5G 语音专有口径，不占通用 6 类名额，单独补入诊断 KPI。
    if (network_type or "").upper() == "NR" and "nr_vonr_rate" in available:
        if "nr_vonr_rate" not in out:
            out.append("nr_vonr_rate")
    return out


def _plan(metrics: List[str], *, cell: Optional[str] = None, network_type: Optional[str] = None,
          dimensions: Optional[List[Dict[str, Any]]] = None,
          start: Optional[str] = None, end: Optional[str] = None,
          granularity: Optional[str] = None) -> Dict[str, Any]:
    filters: List[Dict[str, Any]] = []
    if cell:
        filters.append({"field": "cell_name", "op": "=", "value": cell})
    if network_type:
        filters.append({"field": "network_type", "op": "=", "value": network_type})
    if granularity:
        # 与规则阈值同口径（忙时/全天），同时让覆盖索引沿 granularity→metric_time 收敛
        filters.append({"field": "granularity", "op": "=", "value": granularity})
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
               end: Optional[str] = None,
               granularity: Optional[str] = None) -> Dict[str, Any]:
    """三次聚合：本小区窗口值、按日趋势、同组同制式基线。

    未显式指定粒度时取规则卡阈值口径（忙时）；该粒度无数据时降级全粒度并留痕，
    避免把全天/忙时混算后再与忙时阈值比较。
    """
    block: Dict[str, Any] = {"metrics": metrics, "summary": {}, "trend": {},
                             "baseline": {}, "charts": [], "recipes": [], "notes": []}
    if not metrics:
        block["notes"].append("没有可用的关键指标口径")
        return block

    gran = granularity or _preferred_granularity(network_type)

    def _jobs(g: Optional[str]):
        jobs = [
            ("summary", _plan(metrics, cell=cell, start=start, end=end, granularity=g)),
            ("trend", _plan(metrics, cell=cell, start=start, end=end, granularity=g,
                            dimensions=[{"field": "metric_time", "bucket": "day"}])),
            ("baseline", _plan(metrics, network_type=network_type,
                               start=start, end=end, granularity=g)),
        ]
        if g == "busy_hour":
            # 小时只用于表头展示真实忙时段，单独轻量取数；不能混进趋势维度，
            # 否则 chart_spec 会按小时拆成单点 series，折线图变成几个孤立散点。
            jobs.append(("hours", _plan(
                metrics[:1], cell=cell, start=start, end=end, granularity=g,
                dimensions=[{"field": "metric_time", "bucket": "hour"}])))
        return tuple(jobs)

    jobs = _jobs(gran)
    for name, plan in jobs:
        try:
            result = query_service.analyze(
                plan, user=user, timeout=executor.DIAGNOSIS_TIMEOUT_SECONDS,
                max_metrics=MAX_METRICS_DIAGNOSIS)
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
        if name != "hours":
            for chart in (result.get("artifacts") or {}).get("charts") or []:
                block["charts"].append({"slot": name, **chart})

    # 降级：目标粒度下本小区无任何行（如未传忙时工作簿），退回全粒度重跑
    if gran and not (block.get("summary") or {}).get("rows"):
        block["notes"].append(
            f"本小区缺少 {gran} 粒度指标，KPI 降级为全粒度聚合（与规则阈值口径可能不一致）")
        block.update({"summary": {}, "trend": {}, "baseline": {}, "hours": {},
                      "charts": [], "recipes": []})
        block.setdefault("notes", [])
        for name, plan in _jobs(None):
            try:
                result = query_service.analyze(
                plan, user=user, timeout=executor.DIAGNOSIS_TIMEOUT_SECONDS,
                max_metrics=MAX_METRICS_DIAGNOSIS)
            except Exception as exc:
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
        block["granularity"] = None
    else:
        block["granularity"] = gran
    return block


def _check_planning(resolved: str, network_type: Optional[str], user=None,
                    neighbors: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """按需导入规划核查：它连带 pandas/numpy/shapely，不能压在进程启动链上。"""
    from . import planning as planning_service

    return planning_service.check_planning(resolved, network_type, user, neighbors)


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
    # 邻区槽位：优先真实网管邻区关系；未导入邻区数据时回退地理最近邻并显式标注
    from .. import neighbor_query
    neighbors = _safe("邻区关系", lambda: neighbor_query.query_cell_neighbors(
        resolved, user=user, limit=None))
    if isinstance(neighbors, dict) and not neighbors.get("available"):
        neighbors = _safe("周边站点", lambda: query_service.find_nearby_sites(
            resolved, radius_km=1.0, user=user))
        if isinstance(neighbors, dict):
            neighbors["source"] = "geo"
            if neighbors.get("chart"):
                neighbors.pop("chart")  # 位置散点由报告图表统一渲染，采集层不留旧结构
    elif isinstance(neighbors, dict):
        neighbors["source"] = "nms"

    # 头条 KPI（6 类各一个）在前，补齐规则卡条件引用的其余指标，
    # 否则规则引擎取不到条件值会把本可评估的规则误判为"数据不足"
    metrics = key_metrics(network_type, available)
    for mid in rule_condition_metrics(network_type, available):
        if mid not in metrics:
            metrics.append(mid)
    kpi = _safe("KPI", lambda: _kpi_block(resolved, network_type, metrics, user, start, end))
    if isinstance(kpi, dict) and kpi.get("notes"):
        notes.extend(kpi["notes"])
    # 规划参数核查（PCI 复用距离/模值、TAC 插花）：内部已全容错，返回结构化子块
    planning = _safe("规划核查",
                     lambda: _check_planning(resolved, network_type, user, neighbors))
    return {
        "cell_name": resolved, "network_type": network_type,
        "identity": identity, "params": params, "alarms": alarms,
        "neighbors": neighbors, "kpi": kpi, "planning": planning, "notes": notes,
        "window": {"start": start, "end": end},
    }
