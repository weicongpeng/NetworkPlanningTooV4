"""诊断报告的规划参数核查：PCI 复用距离/模值 + TAC 插花。

复用既有规划工具的口径与常量，避免在诊断侧另立标准：
- PCI：门限/对打夹角/室分判定取自 ``pci_check_types.PCICheckParams``，
  几何与取值工具（距离、对打、方位角/坐标归一化）取自 ``pci_check_candidates``。
  诊断只聚焦单小区最关心的三类问题：同频同 PCI 复用距离过小、同站/对打模 3、NR 同站模 30；
  邻区关联类复用真实现网邻区关系，只核查同频冲突/混淆。
- TAC：复用 TAC 核查服务的图层点面匹配确认目标是否落入本组 TAC，
  再调用 ``check_tac_singularity`` 做邻区距离加权投票；未落入图层也纳入插花核查。
"""
import logging
import math
from typing import Any, Dict, List, Optional, Tuple

from app.core.config import settings
from app.core.database import SessionLocal
from app.models.database import Sector, Site
from app.services.data_group import group_sql_filter, user_group

from app.algorithms.pci_check_candidates import (
    coerce_azimuth,
    coerce_coord,
    coerce_float,
    coerce_int,
    is_facing,
    meters,
)
from app.algorithms.pci_check_types import PCICheckParams
from app.services.tac_planning_service import TACPlanningService

from .. import planning_config
from . import pci_neighbors

logger = logging.getLogger(__name__)

# 周边扇区检索半径兜底：即使把门限调到很小，也至少按 2km 入池，保证模值/对打核查有对照。
_BASE_SEARCH_RADIUS_KM = PCICheckParams(network_type="LTE").max_reuse_distance_km


def _search_radius_km() -> float:
    """检索半径随可配置宏站复用门限动态扩大，确保门限内对照小区全部入池。"""
    gate_km = planning_config.macro_reuse_distance_m() / 1000.0
    return max(_BASE_SEARCH_RADIUS_KM, gate_km)


# TAC 插花固定邻区搜索半径（米）；显式给定时服务不再依赖全站平均站间距
_TAC_SEARCH_RADIUS_M = 1000.0
_TAC_SINGULARITY_THRESHOLD = 0.5
_FREQ_TOLERANCE_MHZ = 0.5  # 同频判定容差（频点保留小数）
_MOD_SAME_SITE_DISTANCE_M = 100.0  # 同站同频同模判定的最大物理间距


def _is_indoor(sector: Sector) -> bool:
    """覆盖类型 4 为室分（与 PCI/邻区规划口径一致）。"""
    try:
        return int(float(sector.cell_cover_type or 1)) == 4
    except (TypeError, ValueError):
        return False


def _haversine_km(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def _same_freq(a: Optional[float], b: Optional[float]) -> bool:
    if a is None or b is None:
        return False
    return abs(a - b) <= _FREQ_TOLERANCE_MHZ


def _load_nearby(db, center: Sector, network_type: Optional[str],
                 user, search_radius_km: float) -> List[Dict[str, Any]]:
    """以目标小区为中心、同制式、半径内的扇区（bbox 预过滤 + haversine 精算）。"""
    lat_delta = search_radius_km / 111.32
    lon_delta = search_radius_km / max(
        111.32 * math.cos(math.radians(center.latitude)), 1e-6)
    q = (db.query(Sector, Site.network_type, Site.name.label("site_name"),
                  Site.site_id.label("site_code"))
         .outerjoin(Site, Site.id == Sector.site_id_fk)
         .filter(Sector.longitude.isnot(None), Sector.latitude.isnot(None),
                 Sector.latitude.between(center.latitude - lat_delta,
                                         center.latitude + lat_delta),
                 Sector.longitude.between(center.longitude - lon_delta,
                                          center.longitude + lon_delta)))
    f = group_sql_filter(Sector.city, Sector.operator, user)
    if f is not None:
        q = q.filter(f)
    net = (network_type or "").upper()
    if net:
        q = q.filter(Site.network_type == net)

    # 工参表可能因多工作簿重复导入出现同名同坐标同 PCI 的重复扇区（甚至不同 site 行），
    # 按逻辑小区自然键去重，避免目标把自身重复行误判为 0m 复用/模值冲突。
    target_key = _natural_key(center.name, center.longitude, center.latitude,
                              center.pci, center.azimuth, center.frequency)
    deduped: Dict[tuple, Dict[str, Any]] = {}
    for sec, cell_net, site_name, site_code in q.all():
        lon = coerce_coord(sec.longitude)
        lat = coerce_coord(sec.latitude)
        if lon is None or lat is None:
            continue
        dist_km = _haversine_km(center.longitude, center.latitude, lon, lat)
        if dist_km > search_radius_km:
            continue
        key = _natural_key(sec.name, lon, lat, sec.pci, sec.azimuth, sec.frequency)
        is_target = key == target_key
        existing = deduped.get(key)
        if existing is None:
            deduped[key] = {
                "sectorId": str(sec.id),
                "sectorName": sec.name or "",
                "siteId": str(sec.site_id_fk or ""),
                "siteName": site_name or "",
                "siteCode": site_code,
                "networkType": cell_net,
                "longitude": lon,
                "latitude": lat,
                "azimuth": coerce_azimuth(sec.azimuth),
                "pci": coerce_int(sec.pci),
                "tac": coerce_int(sec.tac),
                "frequency": coerce_float(sec.frequency),
                "isIndoor": _is_indoor(sec),
                "distance_km": round(dist_km, 3),
                "is_target": is_target,
            }
        else:
            # 重复行：任一物理行属于目标逻辑小区即标记；保留最近的一条代表
            existing["is_target"] = existing["is_target"] or is_target
            if dist_km < existing["distance_km"]:
                existing["distance_km"] = round(dist_km, 3)
    cells = list(deduped.values())
    cells.sort(key=lambda c: c["distance_km"])
    return cells


def _natural_key(name, lon, lat, pci, azimuth, frequency) -> tuple:
    """逻辑小区自然键：同名+坐标+PCI+方位角+频点视为同一物理扇区的重复导入。"""
    return (
        (name or "").strip(),
        round(float(lon), 7) if lon is not None else None,
        round(float(lat), 7) if lat is not None else None,
        coerce_int(pci),
        coerce_azimuth(azimuth),
        round(coerce_float(frequency), 3) if coerce_float(frequency) is not None else None,
    )


def _conflict_row(cell: Dict[str, Any], check_type: str, reason: str) -> Dict[str, Any]:
    return {
        "check_type": check_type,
        "reason": reason,
        "cell_name": cell["sectorName"],
        "network_type": cell["networkType"],
        "site_name": cell["siteName"],
        "pci": cell["pci"],
        "frequency": cell["frequency"],
        "azimuth": cell["azimuth"],
        "distance_m": meters(cell["distance_km"]),
        "same_site": False,
    }


def _check_pci(target: Dict[str, Any], cells: List[Dict[str, Any]],
               params: PCICheckParams,
               neighbors: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """单小区 PCI 规划核查（同制式对照池）。"""
    if target.get("pci") is None:
        return {"status": "insufficient", "conflicts": [],
                "message": "目标小区缺少有效 PCI，无法核查复用距离与模值"}
    conflicts: List[Dict[str, Any]] = []
    reuse_gate_km = params.reuse_distance_km(bool(target["isIndoor"]))
    nearest_same_pci: Optional[Tuple[float, Dict[str, Any]]] = None

    others = [c for c in cells if not c["is_target"]]
    for other in others:
        if not _same_freq(target["frequency"], other["frequency"]):
            continue
        same_site = other["siteId"] and other["siteId"] == target["siteId"]

        # 1) 同频同 PCI：记录最近复用距离，并按门限判定复用距离过小/冲突
        if other["pci"] is not None and other["pci"] == target["pci"]:
            if nearest_same_pci is None or other["distance_km"] < nearest_same_pci[0]:
                nearest_same_pci = (other["distance_km"], other)
            if other["distance_km"] <= reuse_gate_km:
                row = _conflict_row(
                    other, "reuse_distance",
                    f"同频同 PCI（{target['pci']}），间距 {meters(other['distance_km']):.0f}m "
                    f"≤ 门限 {meters(reuse_gate_km):.0f}m")
                row["same_site"] = same_site
                conflicts.append(row)

        if other["pci"] is None:
            continue

        # 2) 模 3：4G/5G 同查；同站需在 100m 内，非同站按对打（距离+方位互指）
        if other["pci"] % 3 == target["pci"] % 3:
            if same_site and other["distance_km"] * 1000 <= _MOD_SAME_SITE_DISTANCE_M:
                row = _conflict_row(
                    other, "mod3_same_site",
                    f"同站同频模 3 相同（均为 {target['pci'] % 3}），"
                    f"间距 {meters(other['distance_km']):.0f}m ≤ {_MOD_SAME_SITE_DISTANCE_M:.0f}m")
                row["same_site"] = True
                conflicts.append(row)
            elif not same_site:
                gate = params.facing_gate_deg(
                    bool(target["isIndoor"] or other["isIndoor"]))
                pair_gate = params.pair_distance_km(
                    bool(target["isIndoor"]), bool(other["isIndoor"]))
                if (other["distance_km"] <= pair_gate
                        and is_facing(target, other, gate)):
                    row = _conflict_row(
                        other, "mod3_facing",
                        f"对打小区同频模 3 相同（均为 {target['pci'] % 3}），"
                        f"间距 {meters(other['distance_km']):.0f}m")
                    conflicts.append(row)

        # 3) 模 30：仅 NR，同站同频同模且间距 ≤ 100m
        if (target["networkType"] == "NR" and same_site
                and other["distance_km"] * 1000 <= _MOD_SAME_SITE_DISTANCE_M
                and other["pci"] % 30 == target["pci"] % 30):
            row = _conflict_row(
                other, "mod30_same_site",
                f"同站同频模 30 相同（均为 {target['pci'] % 30}），"
                f"间距 {meters(other['distance_km']):.0f}m ≤ {_MOD_SAME_SITE_DISTANCE_M:.0f}m")
            row["same_site"] = True
            conflicts.append(row)

    neighbor_assoc = pci_neighbors.check(neighbors or {})
    conflicts.extend(neighbor_assoc.get("conflicts") or [])

    # 去重（同一对照小区可能命中多类，按 check_type+cell 保留，但同类型只留一条）
    deduped: List[Dict[str, Any]] = []
    seen = set()
    for row in conflicts:
        key = (row["check_type"], row["cell_name"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(row)
    order = {"reuse_distance": 0, "collision": 1, "confusion": 2,
             "mod3_same_site": 3, "mod30_same_site": 4, "mod3_facing": 5}
    deduped.sort(key=lambda r: (order.get(r["check_type"], 9), r["distance_m"]))

    return {
        "status": "hit" if deduped else "ok",
        "target_pci": target["pci"],
        "target_frequency": target["frequency"],
        "is_indoor": bool(target["isIndoor"]),
        "reuse_gate_m": meters(reuse_gate_km),
        "nearest_same_pci_distance_m": (
            meters(nearest_same_pci[0]) if nearest_same_pci else None),
        "nearest_same_pci_cell": (
            nearest_same_pci[1]["sectorName"] if nearest_same_pci else None),
        "checked_neighbors": len(others),
        "neighbor_assoc": neighbor_assoc,
        "conflicts": deduped,
        "note": "模3 4G/5G 同查、模30 仅 NR；同站同频同模按 100m 门限",
    }


def _to_tac_cell(cell: Dict[str, Any]) -> Dict[str, Any]:
    """转换为 TAC 服务要求的小区 dict（existingTac/tac + 经纬度 + 标识）。"""
    return {
        "sectorId": cell["sectorId"],
        "sectorName": cell["sectorName"],
        "siteId": cell["siteId"],
        "siteName": cell["siteName"],
        "longitude": cell["longitude"],
        "latitude": cell["latitude"],
        "existingTac": cell["tac"],
        "tac": cell["tac"],
    }


def _tac_key(value: Any) -> str:
    """TAC 图层 ID 与本小区 TAC 的归一化比较键（去前导零）。"""
    if value is None:
        return ""
    return str(value).strip().lstrip("0") or "0"


def _check_tac(target: Dict[str, Any], cells: List[Dict[str, Any]],
               user=None, network_type: Optional[str] = None) -> Dict[str, Any]:
    """TAC 插花核查：只有不在归属 TAC 图层时才按邻区多数投票判定。"""
    layer_tac, layer_status = None, "unavailable"
    layer_note = "未取得有效数据组或制式，未加载 TAC 图层"
    service = None
    group, net = user_group(user), (network_type or "").upper()
    if group and net in ("LTE", "NR"):
        try:
            service = TACPlanningService(settings.DATA_DIR)
            zones = service.load_tac_layers(net, city=group[0], operator=group[1])
            if zones:
                layer_tac = service.match_cell_to_tac(target, zones, net)
                layer_status = "unmatched" if layer_tac is None else "matched"
                if layer_tac is None:
                    layer_note = "目标小区未落入本组任一 TAC 图层，按插花核查"
                elif _tac_key(layer_tac) == _tac_key(target.get("tac")):
                    layer_note = f"目标小区落入归属 TAC 图层 {layer_tac}，不做插花判定"
                else:
                    layer_note = (f"目标小区落入图层 TAC {layer_tac}，"
                                  f"与本小区 TAC {target.get('tac')} 不一致，按插花核查")
            else:
                layer_note = "未找到本组 TAC 图层，无法按归属图层口径判定"
        except Exception as exc:
            logger.warning("TAC 图层匹配失败：%s", exc)
            layer_note = f"TAC 图层匹配失败，无法按归属图层口径判定：{exc}"

    base = {
        "mode": "geometric", "target_tac": target.get("tac"),
        "layer_tac": layer_tac, "layer_status": layer_status,
        "search_radius_m": _TAC_SEARCH_RADIUS_M,
        "singularity_threshold": _TAC_SINGULARITY_THRESHOLD,
        "conflicts": [],
    }
    if target.get("tac") is None:
        return {**base, "status": "insufficient",
                "message": "目标小区缺少有效 TAC，无法核查插花", "note": layer_note}
    if layer_status == "unavailable":
        return {**base, "status": "insufficient",
                "message": "TAC 图层不可用，无法按归属图层口径判定插花", "note": layer_note}

    inside_own_layer = (layer_status == "matched"
                        and _tac_key(layer_tac) == _tac_key(target["tac"]))
    pool = [c for c in cells if c.get("tac") is not None]
    tac_radius_km = _TAC_SEARCH_RADIUS_M / 1000.0
    # 分布与投票都以 TAC 搜索半径（1km）内的邻区为口径，保持与服务一致
    valid_neighbors = [c for c in pool
                       if not c["is_target"] and c["distance_km"] <= tac_radius_km]
    distribution: Dict[int, int] = {}
    for c in valid_neighbors:
        distribution[c["tac"]] = distribution.get(c["tac"], 0) + 1
    distribution_rows = [
        {"tac": tac, "count": cnt}
        for tac, cnt in sorted(distribution.items(), key=lambda kv: -kv[1])
    ]
    dominant_from_distribution = max(distribution.items(), key=lambda kv: kv[1])[0] if distribution else None

    if inside_own_layer:
        return {**base,
                "status": "ok", "is_singularity": False,
                "dominant_tac": dominant_from_distribution, "diff_tac_ratio": None,
                "valid_neighbor_count": len(valid_neighbors),
                "neighbor_tac_distribution": distribution_rows,
                "note": layer_note}

    if not valid_neighbors:
        unmatched = layer_status == "unmatched"
        return {**base,
                "status": "hit" if unmatched else "insufficient",
                "is_singularity": unmatched,
                "dominant_tac": None, "diff_tac_ratio": None,
                "valid_neighbor_count": 0, "neighbor_tac_distribution": [],
                "message": None if unmatched else
                f"周边 {_TAC_SEARCH_RADIUS_M:.0f}m 内无同制式有效 TAC 邻区，无法投票判定",
                "note": layer_note}

    try:
        if service is None:
            service = TACPlanningService(settings.DATA_DIR)
        results = service.check_tac_singularity(
            cells=[_to_tac_cell(target)],
            neighbor_pool=[_to_tac_cell(c) for c in pool],
            search_radius=_TAC_SEARCH_RADIUS_M,
            singularity_threshold=_TAC_SINGULARITY_THRESHOLD,
        )
    except Exception as exc:  # sklearn 缺失等：降级为本地简单多数判断
        logger.warning("TAC 插花服务调用失败，降级本地多数判断：%s", exc)
        results = []

    hit = next((r for r in results
                if str(r.get("siteId")) == str(target["siteId"])
                and str(r.get("sectorId")) == str(target["sectorId"])), None)
    is_singularity = bool(hit) or layer_status == "unmatched"
    dominant_tac = None
    diff_ratio: Optional[float] = None
    valid_count = len(valid_neighbors)
    if hit:
        dominant_tac = coerce_int(hit.get("dominantTac"))
        valid_count = hit.get("validNeighborCount") or valid_count
        ratio = hit.get("异TAC占比")
        try:
            # 服务返回的「异TAC占比」是百分比数值（0~100），归一化为 0~1 比例
            diff_ratio = round(float(ratio) / 100.0, 4)
        except (TypeError, ValueError):
            diff_ratio = None
    else:
        dominant_tac = dominant_from_distribution

    return {
        **base,
        "status": "hit" if is_singularity else "ok",
        "dominant_tac": dominant_tac,
        "is_singularity": is_singularity,
        "diff_tac_ratio": diff_ratio,
        "valid_neighbor_count": valid_count,
        "neighbor_tac_distribution": distribution_rows,
        "note": f"{layer_note}；按邻区距离加权多数投票复核",
    }


def check_planning(cell_name: str, network_type: Optional[str], user=None,
                   neighbors: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """诊断规划核查入口：返回 PCI / TAC 两个子块；任何异常都降级为 insufficient，不抛出。"""
    try:
        with SessionLocal() as db:
            q = db.query(Sector).filter(Sector.name == cell_name)
            f = group_sql_filter(Sector.city, Sector.operator, user)
            if f is not None:
                q = q.filter(f)
            center = q.first()
            if center is None:
                return {"found": False,
                        "message": f"全量工参中未找到「{cell_name}」",
                        "pci": {"status": "insufficient", "conflicts": []},
                        "tac": {"status": "insufficient", "mode": "geometric", "conflicts": []}}
            if center.longitude is None or center.latitude is None:
                return {"found": False,
                        "message": f"「{cell_name}」缺少经纬度，无法做空间核查",
                        "pci": {"status": "insufficient", "conflicts": []},
                        "tac": {"status": "insufficient", "mode": "geometric", "conflicts": []}}
            search_radius_km = _search_radius_km()
            cells = _load_nearby(db, center, network_type, user, search_radius_km)
    except Exception as exc:  # 工参库异常不应导致整份诊断失败
        logger.exception("规划核查取数失败")
        return {"found": False, "message": f"规划核查取数失败：{exc}",
                "pci": {"status": "insufficient", "conflicts": []},
                "tac": {"status": "insufficient", "mode": "geometric", "conflicts": []}}

    target = next((c for c in cells if c["is_target"]), None)
    if target is None:
        return {"found": False, "message": "目标小区未进入周边检索池",
                "pci": {"status": "insufficient", "conflicts": []},
                "tac": {"status": "insufficient", "mode": "geometric", "conflicts": []}}

    params = PCICheckParams(network_type=(network_type or "LTE"))
    # 宏站最小复用距离门限以「规则配置」中的用户覆盖为准（室分 0.5km 仍走领域默认）
    params.min_reuse_distance_macro_km = planning_config.macro_reuse_distance_m() / 1000.0
    return {
        "found": True,
        "search_radius_km": search_radius_km,
        "nearby_count": len([c for c in cells if not c["is_target"]]),
        "pci": _check_pci(target, cells, params, neighbors),
        "tac": _check_tac(target, cells, user, network_type),
    }
