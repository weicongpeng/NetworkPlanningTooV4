"""
邻区核查领域定义：核查类别、参数与行构造

单独成模块，供核查服务与导出服务共用，避免结果表构造反向依赖算法实现。
"""

from dataclasses import dataclass
from enum import Enum
from typing import Any, Dict, Optional


class CheckType(str, Enum):
    """邻区核查类别（六类邻区规则 + 外部数据一致性）"""

    TOO_FAR = "too_far"
    MISSING = "missing"
    NONE = "none"
    TOO_FEW = "too_few"
    ONE_WAY = "one_way"
    TOO_MANY = "too_many"
    EXTERNAL_MISMATCH = "external_mismatch"


CHECK_TYPE_NAMES = {
    CheckType.TOO_FAR: "过远邻区",
    CheckType.MISSING: "邻区漏配",
    CheckType.NONE: "无邻区",
    CheckType.TOO_FEW: "邻区过少",
    CheckType.ONE_WAY: "单向邻区",
    CheckType.TOO_MANY: "邻区过多",
    CheckType.EXTERNAL_MISMATCH: "外部数据不一致",
}


@dataclass
class NeighborCheckParams:
    """邻区核查参数（距离门限公里，与 PCI 核查参数同风格）"""

    network_type: str
    max_neighbor_distance_km: float = 5.0
    min_neighbor_count: int = 10
    max_neighbor_count: int = 128
    enable_too_far: bool = True
    enable_missing: bool = True
    enable_none: bool = True
    enable_too_few: bool = True
    enable_one_way: bool = True
    enable_too_many: bool = True
    enable_external: bool = True


def display_mnc(value: Any) -> str:
    """5G 结果主键里的 MNC：纯数字补零到两位（1→01），三位 MNC 与非数字保持原值。"""
    mnc = str(value or "").strip()
    return mnc.zfill(2) if mnc.isdigit() else mnc


def cell_columns(cell: Dict, prefix: str) -> Dict[str, Any]:
    """单个小区在结果行里的字段，前缀 a=源小区、b=目标小区"""
    return {
        f"{prefix}SiteId": cell["siteId"],
        f"{prefix}SiteName": cell["siteName"],
        f"{prefix}SectorId": cell["sectorId"],
        f"{prefix}SectorName": cell["sectorName"],
        f"{prefix}Vendor": cell.get("vendor", ""),
        f"{prefix}Pci": cell["pci"],
        f"{prefix}Frequency": cell["frequency"],
        f"{prefix}CoverageType": "室分" if cell.get("isIndoor") else "室外",
        f"{prefix}Longitude": cell["longitude"],
        f"{prefix}Latitude": cell["latitude"],
    }


def _cell_key(cell: Dict, network: Optional[str] = None) -> str:
    """4G只显示基站+小区；5G沿用外部核查口径显示制式+PLMN+基站+小区。"""
    net = network or cell.get("networkType") or ""
    site_cell = f"{cell['siteId']}_{cell['sectorId']}"
    if net == "LTE":
        return site_cell
    mcc = str(cell.get("mcc") or "").strip()
    mnc = display_mnc(cell.get("mnc"))
    return f"{net}:{mcc}_{mnc}_{site_cell}"


def build_cell_row(check_type: CheckType, cell: Dict, *, neighbor_count: int,
                   reason: str) -> Dict[str, Any]:
    """小区粒度行（无邻区/过少/过多）"""
    row: Dict[str, Any] = {
        "checkType": check_type.value,
        "checkTypeName": CHECK_TYPE_NAMES[check_type],
        "networkType": cell["networkType"],
        "aCellKey": _cell_key(cell),
        "neighborCount": neighbor_count,
        "reason": reason,
    }
    row.update(cell_columns(cell, "a"))
    return row


def build_pair_row(check_type: CheckType, source: Dict, target: Dict, *,
                   distance_m: Optional[float], reason: str,
                   relation_type: str = "",
                   source_key: Optional[str] = None,
                   target_key: Optional[str] = None) -> Dict[str, Any]:
    """邻区对粒度行（过远/单向/漏配）"""
    row: Dict[str, Any] = {
        "checkType": check_type.value,
        "checkTypeName": CHECK_TYPE_NAMES[check_type],
        "networkType": source["networkType"],
        "relationType": relation_type,
        "aCellKey": source_key or _cell_key(source),
        "bCellKey": target_key or _cell_key(target),
        "distanceM": distance_m,
        "reason": reason,
    }
    row.update(cell_columns(source, "a"))
    row.update(cell_columns(target, "b"))
    return row


def build_external_row(check_type: CheckType, source: Dict, target: Dict, *, rule: str,
                       cell_key: str, field: str, external: str,
                       workparams: str, source_file: str) -> Dict[str, Any]:
    """外部数据不一致：源基站定义的外部目标小区与工参目标小区的字段级 diff"""
    row: Dict[str, Any] = {
        "checkType": check_type.value,
        "checkTypeName": CHECK_TYPE_NAMES[check_type],
        "networkType": source["networkType"],
        "rule": rule,
        "cellKey": cell_key,
        "field": field,
        "externalValue": external,
        "workparamsValue": workparams,
        "sourceFile": source_file,
        "reason": f"{rule}：{field} 外部值 {external} / 工参值 {workparams}",
    }
    row.update(cell_columns(source, "a"))
    row.update(cell_columns(target, "b"))
    return row
