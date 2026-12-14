"""高负荷诊断：同站双载波负荷对比与均衡方向。

先用工参找同站异频小区，再按 cell_name 匹配这些小区的忙时 PRB；
只有工参与指标都匹配到第二载波时才给出方向，避免"无第二载波"式泛泛建议。
"""
from typing import Any, Dict, List, Optional, Tuple

from .. import query_service

_HIGH_LOAD_RULES = {"lte_high_load", "nr_high_load"}
_PRB_METRICS = {"LTE": "lte_dl_prb", "NR": "nr_dl_prb"}
_FREQ_TOLERANCE_MHZ = 0.5
_IMBALANCE_PERCENT = 20.0
_PEER_RADIUS_KM = 0.5


def is_high_load(rule_id: Optional[str]) -> bool:
    return rule_id in _HIGH_LOAD_RULES


def _peer_carriers(cell_name: str, user=None) -> List[Tuple[str, Any]]:
    """工参中的同站异频载波：(小区名, 频点)。"""
    workparams = query_service.get_cell_workparams(cell_name, user)
    if not workparams.get("found") or workparams.get("frequency") is None:
        return []
    nearby = query_service.find_nearby_sectors_map(
        cell_name, radius_km=_PEER_RADIUS_KM, user=user)
    if not nearby.get("found"):
        return []
    target_site = workparams.get("site_id")
    target_frequency = float(workparams["frequency"])
    peers: List[Tuple[str, Any]] = []
    for sector in nearby.get("sectors") or []:
        if sector.get("is_target") or not sector.get("cell_name"):
            continue
        if target_site and sector.get("site_code") != target_site:
            continue
        frequency = sector.get("frequency")
        if frequency is None:
            continue
        if abs(float(frequency) - target_frequency) <= _FREQ_TOLERANCE_MHZ:
            continue
        peers.append((sector["cell_name"], frequency))
    return peers


def build_carrier_advice(cell_name: str, network_type: Optional[str], user=None,
                         start: Optional[str] = None, end: Optional[str] = None,
                         granularity: str = "busy_hour") -> Optional[str]:
    """返回基于双载波负荷对比的均衡方向；缺少第二载波或其指标时返回 None。"""
    metric = _PRB_METRICS.get(network_type or "")
    if not metric:
        return None
    peers = _peer_carriers(cell_name, user)
    if not peers:
        return None

    names = [cell_name, *(name for name, _ in peers)]
    plan = {
        "dataset": "metrics",
        "metrics": [{"metric": metric, "label": metric}],
        "dimensions": [{"field": "cell_name"}],
        "filters": [
            {"field": "cell_name", "op": "in", "value": names},
            {"field": "granularity", "op": "=", "value": granularity},
        ],
        "time_range": {"start": start, "end": end},
        "chart": "table",
    }
    try:
        result = query_service.analyze(plan, user=user)
    except Exception:
        return None
    rows: List[Dict[str, Any]] = result.get("rows") or []

    def prb_of(name: str) -> Optional[float]:
        for row in rows:
            if str(row.get("cell_name")) == name:
                try:
                    return float(row.get(metric))
                except (TypeError, ValueError):
                    return None
        return None

    target = prb_of(cell_name)
    if target is None:
        return None
    for peer_name, peer_frequency in peers:
        value = prb_of(peer_name)
        if value is None:
            continue  # 工参有第二载波但未匹配到指标，不能凭空对比
        gap = target - value
        comparison = (
            f"工参显示同站第二载波 {peer_name}（{peer_frequency}MHz）并已匹配忙时指标："
            f"本小区与对端下行 PRB 分别为 {target:.1f}% / {value:.1f}%，相差 {gap:.1f} 个百分点；"
        )
        if gap >= _IMBALANCE_PERCENT:
            direction = (
                "双载波负荷不均衡，建议将高负荷载波的部分用户迁移至低负荷载波，"
                "调整负荷均衡参数（负载均衡开关、负荷门限、用户迁移偏置/门限），"
                "核对异频切换参数（A3/A5 门限、TTT、异频重选优先级）"
            )
        else:
            direction = (
                "双载波负荷基本均衡，建议维持现有负荷均衡与异频切换参数，"
                "优先评估小区整体容量而非单载波扩容"
            )
        if network_type == "NR":
            direction += "，并检查 SSB 波束参数（波束扫描周期、波束失败恢复门限）"
        return comparison + direction + "。"
    return None
