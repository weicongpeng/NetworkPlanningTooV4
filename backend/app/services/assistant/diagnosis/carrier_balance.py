"""高负荷诊断：同站异频/异制式载波负荷对比与均衡方向。

先用工参找同站小区，再按 cell_name 匹配各自制式的忙时 PRB；
同制式看异频载波，异制式看同站 4G/5G 小区（site_id 可能不同，用站名或坐标判同站）。
只有工参与指标都匹配到对端时才给出方向，避免"无第二载波"式泛泛建议。
"""
from typing import Any, Dict, List, Optional, Tuple

from app.algorithms.distance_calculator import DistanceCalculator

from .. import query_service

_HIGH_LOAD_RULES = {"lte_high_load", "nr_high_load"}
_PRB_METRICS = {"LTE": "lte_dl_prb", "NR": "nr_dl_prb"}
_CROSS_RAT = {"LTE": ("NR", "nr_dl_prb"), "NR": ("LTE", "lte_dl_prb")}
_RAT_LABELS = {"LTE": "4G", "NR": "5G"}
_FREQ_TOLERANCE_MHZ = 0.5
_IMBALANCE_PERCENT = 20.0
_PEER_RADIUS_KM = 0.5
_CO_SITE_M = 100.0


def is_high_load(rule_id: Optional[str]) -> bool:
    return rule_id in _HIGH_LOAD_RULES


def _peer_carriers(workparams: Dict[str, Any], nearby: Dict[str, Any]) -> List[Tuple[str, Any]]:
    """同制式同站异频载波：(小区名, 频点)。"""
    if workparams.get("frequency") is None:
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


def _is_co_site(sector: Dict[str, Any], workparams: Dict[str, Any]) -> bool:
    """4G/5G 同站判定：站名一致，或坐标在 100m 共站容差内（site_id 常跨制式不同）。"""
    site_name = workparams.get("site_name")
    if site_name and sector.get("site_name") == site_name:
        return True
    lon, lat = workparams.get("longitude"), workparams.get("latitude")
    s_lon, s_lat = sector.get("longitude"), sector.get("latitude")
    if None in (lon, lat, s_lon, s_lat):
        return False
    return DistanceCalculator.calculate_distance(lon, lat, s_lon, s_lat) * 1000 <= _CO_SITE_M


def _cross_rat_peers(workparams: Dict[str, Any], nearby: Dict[str, Any],
                     other_rat: str) -> List[Dict[str, Any]]:
    """同站异制式小区：频点只作展示，不参与筛选（4G/5G 频点口径不同）。"""
    peers: List[Dict[str, Any]] = []
    for sector in nearby.get("sectors") or []:
        if sector.get("is_target") or not sector.get("cell_name"):
            continue
        if str(sector.get("network_type") or "").upper() != other_rat:
            continue
        if not _is_co_site(sector, workparams):
            continue
        peers.append({"cell_name": sector["cell_name"], "frequency": sector.get("frequency"),
                      "network_type": other_rat})
    return peers


def analyze_carrier_load(cell_name: str, network_type: Optional[str], user=None,
                         start: Optional[str] = None, end: Optional[str] = None,
                         granularity: str = "busy_hour") -> Optional[Dict[str, Any]]:
    """同站异频/异制式的忙时 PRB 对比：本小区 vs 每个可均衡目标，返回结构化结果。

    同制式按异频找载波，异制式按同站找 4G/5G 小区；各自用本制式 PRB 指标，
    只有工参与指标都匹配到对端时才给出对比，不推测未导入的数据。
    """
    target_rat = str(network_type or "").upper()
    metric = _PRB_METRICS.get(target_rat)
    if not metric:
        return None
    workparams = query_service.get_cell_workparams(cell_name, user)
    nearby = query_service.find_nearby_sectors_map(
        cell_name, radius_km=_PEER_RADIUS_KM, user=user)
    if not workparams.get("found") or not nearby.get("found"):
        return None
    peers = _peer_carriers(workparams, nearby)
    cross_spec = _CROSS_RAT.get(target_rat)
    cross_peers = _cross_rat_peers(workparams, nearby, cross_spec[0]) if cross_spec else []
    if not peers and not cross_peers:
        return None
    names = [cell_name, *(name for name, _ in peers),
             *(peer["cell_name"] for peer in cross_peers)]
    metrics = [{"metric": metric, "label": metric}]
    if cross_peers:
        metrics.append({"metric": cross_spec[1], "label": cross_spec[1]})
    plan = {
        "dataset": "metrics",
        "metrics": metrics,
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

    def prb_of(name: str, name_of_metric: str) -> Optional[float]:
        for row in rows:
            if str(row.get("cell_name")) == name:
                try:
                    return float(row.get(name_of_metric))
                except (TypeError, ValueError):
                    return None
        return None

    target = prb_of(cell_name, metric)
    if target is None:
        return None
    compared = []
    for peer_name, peer_frequency in peers:
        value = prb_of(peer_name, metric)
        if value is None:
            continue
        compared.append({"cell_name": peer_name, "frequency": peer_frequency,
                         "prb": value, "gap": round(target - value, 1)})
    cross_info = None
    if cross_peers:
        cross_compared = []
        for peer in cross_peers:
            value = prb_of(peer["cell_name"], cross_spec[1])
            if value is None:
                continue
            cross_compared.append({"cell_name": peer["cell_name"],
                                   "frequency": peer["frequency"], "prb": value,
                                   "gap": round(target - value, 1)})
        if cross_compared:
            best_cross = max(cross_compared, key=lambda item: item["gap"])
            cross_info = {
                "rat": cross_spec[0], "label": _RAT_LABELS[cross_spec[0]],
                "target_label": _RAT_LABELS[target_rat], "metric": cross_spec[1],
                "peers": cross_compared, "best_peer": best_cross,
                "has_headroom": best_cross["gap"] >= _IMBALANCE_PERCENT,
                "detail": (f"同站 {_RAT_LABELS[cross_spec[0]]} 小区 "
                           + "、".join(f"{item['cell_name']}（{item['prb']:.1f}%）"
                                       for item in cross_compared)
                           + f"；最大相差 {best_cross['gap']:.1f} 个百分点"
                           + (f"（达到 {_IMBALANCE_PERCENT:.0f} 个百分点的均衡门限）"
                              if best_cross["gap"] >= _IMBALANCE_PERCENT else
                              f"（未达到 {_IMBALANCE_PERCENT:.0f} 个百分点的均衡门限）")),
            }
    if not compared and not cross_info:
        return None
    parts = [f"本小区忙时下行 PRB {target:.1f}%"]
    best = None
    if compared:
        best = max(compared, key=lambda item: item["gap"])
        parts.append("同站异频载波 "
                     + "、".join(f"{item['cell_name']}（{item['frequency']}MHz）{item['prb']:.1f}%"
                                 for item in compared)
                     + f"；最大相差 {best['gap']:.1f} 个百分点"
                     + (f"（达到 {_IMBALANCE_PERCENT:.0f} 个百分点的均衡门限）"
                        if best["gap"] >= _IMBALANCE_PERCENT else
                        f"（未达到 {_IMBALANCE_PERCENT:.0f} 个百分点的均衡门限）"))
    if cross_info:
        parts.append(cross_info["detail"])
    return {"target_prb": target, "peers": compared, "best_peer": best,
            "has_headroom": bool(best and best["gap"] >= _IMBALANCE_PERCENT),
            "target_rat": target_rat, "cross_rat": cross_info,
            "metric": metric, "granularity": granularity, "detail": "；".join(parts)}


def build_carrier_advice(cell_name: str, network_type: Optional[str], user=None,
                         start: Optional[str] = None, end: Optional[str] = None,
                         granularity: str = "busy_hour") -> Optional[str]:
    """返回基于双载波负荷对比的均衡方向；缺少第二载波或其指标时返回 None。"""
    load = analyze_carrier_load(cell_name, network_type, user, start, end, granularity)
    if not load:
        return None
    target, best = load["target_prb"], load["best_peer"]
    cross = load.get("cross_rat") or {}
    if cross.get("has_headroom"):
        peer = cross["best_peer"]
        return (f"工参显示同站 {cross['label']} 小区 {peer['cell_name']} 并已匹配忙时指标："
                f"本小区（{cross['target_label']}）与对端下行 PRB 分别为 "
                f"{target:.1f}% / {peer['prb']:.1f}%，相差 {peer['gap']:.1f} 个百分点；"
                f"建议将话务从同站 {cross['target_label']} 小区均衡到同站 {cross['label']} 小区 "
                f"{peer['cell_name']}，核对系统间重选/切换策略与负荷均衡门限。")
    if cross and not best:
        peer = cross["best_peer"]
        return (f"工参显示同站 {cross['label']} 小区 {peer['cell_name']} 并已匹配忙时指标："
                f"本小区（{cross['target_label']}）与对端下行 PRB 分别为 "
                f"{target:.1f}% / {peer['prb']:.1f}%，相差 {peer['gap']:.1f} 个百分点；"
                "同站异制式负荷基本均衡，建议维持现有负荷均衡与系统间重选/切换参数，优先评估整体容量。")
    peer_name, peer_frequency, value, gap = (
        best["cell_name"], best["frequency"], best["prb"], best["gap"])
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
    if (network_type or "").upper() == "NR":
        direction += "，并检查 SSB 波束参数（波束扫描周期、波束失败恢复门限）"
    return comparison + direction + "。"
