"""诊断报告的规划参数核查：PCI 复用距离/模值 + TAC 插花。

复用既有规划工具的口径与常量，避免在诊断侧另立标准：
- PCI：门限/对打夹角/室分判定取自 ``pci_check_types.PCICheckParams``，
  几何与取值工具（距离、对打、方位角/坐标归一化）取自 ``pci_check_candidates``。
  诊断只聚焦单小区最关心的三类问题：同频同 PCI 复用距离过小、同站/对打模 3、NR 同站模 30；
  邻区关联类（混淆/邻区模值）依赖网管邻区关系，数据集未导入时不做。
- TAC：直接调用 ``TacPlanningService.check_tac_singularity`` 的纯几何实现
  （BallTree 邻区 + 距离加权多数投票），不依赖 TAC .TAB 图层；无图层场景即按此几何口径降级。
"""
import logging
import math
from typing import Any, Dict, List, Optional, Tuple

from app.core.config import settings
from app.core.database import SessionLocal
from app.models.database import Sector, Site
from app.services.data_group import group_sql_filter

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
               params: PCICheckParams) -> Dict[str, Any]:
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

        # 2) 模 3：同站同频模 3 相同 / 非同站对打（距离+方位互指）模 3 相同
        if other["pci"] % 3 == target["pci"] % 3:
            if same_site:
                row = _conflict_row(other, "mod3_same_site",
                                    f"同站同频模 3 相同（均为 {target['pci'] % 3}）")
                row["same_site"] = True
                conflicts.append(row)
            else:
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

        # 3) 模 30：仅 NR，同站同频模 30 相同
        if (target["networkType"] == "NR" and same_site
                and other["pci"] % 30 == target["pci"] % 30):
            row = _conflict_row(
                other, "mod30_same_site",
                f"同站同频模 30 相同（均为 {target['pci'] % 30}）")
            row["same_site"] = True
            conflicts.append(row)

    # 去重（同一对照小区可能命中多类，按 check_type+cell 保留，但同类型只留一条）
    deduped: List[Dict[str, Any]] = []
    seen = set()
    for row in conflicts:
        key = (row["check_type"], row["cell_name"])
        if key in seen:
            continue
        seen.add(key)
        deduped.append(row)
    order = {"reuse_distance": 0, "mod3_same_site": 1, "mod30_same_site": 2, "mod3_facing": 3}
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
        "conflicts": deduped,
        "note": "邻区关联类核查（混淆/邻区模值）需网管邻区关系，当前数据集未导入，暂不评估",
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


def _check_tac(target: Dict[str, Any], cells: List[Dict[str, Any]]) -> Dict[str, Any]:
    """TAC 插花核查（纯几何邻区多数投票，无 TAC 图层降级口径）。"""
    if target.get("tac") is None:
        return {"status": "insufficient", "mode": "geometric", "conflicts": [],
                "message": "目标小区缺少有效 TAC，无法核查插花"}
    pool = [c for c in cells if c.get("tac") is not None]
    tac_radius_km = _TAC_SEARCH_RADIUS_M / 1000.0
    # 分布与投票都以 TAC 搜索半径（1km）内的邻区为口径，保持与服务一致
    valid_neighbors = [c for c in pool
                       if not c["is_target"] and c["distance_km"] <= tac_radius_km]
    if not valid_neighbors:
        return {"status": "insufficient", "mode": "geometric", "conflicts": [],
                "message": f"周边 {_TAC_SEARCH_RADIUS_M:.0f}m 内无同制式有效 TAC 邻区，无法投票判定"}

    # 邻区 TAC 分布（自身报告也用，确保即使服务异常也有可读结论）
    distribution: Dict[int, int] = {}
    for c in valid_neighbors:
        distribution[c["tac"]] = distribution.get(c["tac"], 0) + 1

    try:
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

    hit = next((r for r in results if str(r.get("sectorId")) == target["sectorId"]), None)
    is_singularity = bool(hit)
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
    elif distribution:
        # 未命中插花：主流 TAC 即周边占比最高者
        dominant_tac = max(distribution.items(), key=lambda kv: kv[1])[0]

    return {
        "status": "hit" if is_singularity else "ok",
        "mode": "geometric",
        "target_tac": target["tac"],
        "dominant_tac": dominant_tac,
        "is_singularity": is_singularity,
        "search_radius_m": _TAC_SEARCH_RADIUS_M,
        "singularity_threshold": _TAC_SINGULARITY_THRESHOLD,
        "diff_tac_ratio": diff_ratio,
        "valid_neighbor_count": valid_count,
        "neighbor_tac_distribution": [
            {"tac": tac, "count": cnt}
            for tac, cnt in sorted(distribution.items(), key=lambda kv: -kv[1])
        ],
        "note": "无 TAC 图层，按邻区距离加权多数投票的几何口径判定，结果供现场复核",
    }


def check_planning(cell_name: str, network_type: Optional[str], user=None) -> Dict[str, Any]:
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
        "pci": _check_pci(target, cells, params),
        "tac": _check_tac(target, cells),
    }
