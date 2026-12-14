"""诊断报告 PCI 邻区关联核查：直接使用网管邻区关系，不做预规划补邻区。"""
from typing import Any, Dict, List, Optional, Tuple

_FREQ_TOLERANCE_MHZ = 0.5


def _number(value: Any) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number else None


def _target_key(row: Dict[str, Any]) -> Tuple[Any, ...]:
    """同一目标小区的多条重复邻区行只计一次。"""
    return (
        row.get("target_enb_id"), row.get("target_gnb_id"),
        row.get("target_mcc"), row.get("target_mnc"),
        row.get("target_cell_id"), row.get("target_cell_name"),
    )


def _conflict_row(check_type: str, reason: str, row: Dict[str, Any],
                  distance_m: float) -> Dict[str, Any]:
    return {
        "check_type": check_type,
        "reason": reason,
        "cell_name": row.get("target_cell_name") or row.get("target_cell_id") or "未知邻区",
        "network_type": None,
        "site_name": row.get("source_cell_name"),
        "pci": int(row["target_pci"]),
        "frequency": row["target_frequency"],
        "azimuth": None,
        "distance_m": distance_m,
        "same_site": False,
    }


def check(neighbors: Dict[str, Any]) -> Dict[str, Any]:
    """同频邻区 PCI 相同=冲突；源小区的两个目标小区 PCI 相同=混淆。"""
    source = neighbors or {}
    rows = source.get("neighbors") or []
    if source.get("source") not in (None, "nms") or not source.get("available") or not rows:
        return {"status": "insufficient", "conflicts": [], "checked_neighbors": 0,
                "message": "未导入网管邻区关系数据（请在【数据管理】导入邻区文件）"}

    usable: List[Dict[str, Any]] = []
    skipped = 0
    for row in rows:
        source_freq, target_freq = _number(row.get("source_frequency")), _number(row.get("target_frequency"))
        source_pci, target_pci = _number(row.get("source_pci")), _number(row.get("target_pci"))
        if (source_freq is None or target_freq is None or source_pci is None
                or target_pci is None
                or abs(source_freq - target_freq) > _FREQ_TOLERANCE_MHZ):
            skipped += 1
            continue
        distance = _number(row.get("distance_km"))
        usable.append({**row, "source_frequency": source_freq, "target_frequency": target_freq,
                       "source_pci": source_pci, "target_pci": target_pci,
                       "distance_m": (distance or 0.0) * 1000.0})

    if not usable:
        return {"status": "insufficient", "conflicts": [], "checked_neighbors": 0,
                "skipped_neighbors": skipped,
                "message": "网管邻区缺少源/目标频点或 PCI，无法做同频冲突/混淆核查"}

    conflicts: List[Dict[str, Any]] = []
    targets_by_pci: Dict[float, List[Dict[str, Any]]] = {}
    seen_targets: set = set()
    for row in usable:
        key = (row["source_pci"], row["target_pci"], _target_key(row))
        if row["source_pci"] == row["target_pci"] and key not in seen_targets:
            seen_targets.add(key)
            conflicts.append(_conflict_row(
                "collision", f"同频邻区 PCI 相同（均为 {int(row['target_pci'])}）",
                row, row["distance_m"]))
        target_key = _target_key(row)
        group = targets_by_pci.setdefault(row["target_pci"], [])
        if not any(_target_key(existing) == target_key for existing in group):
            group.append(row)

    for pci_value, targets in sorted(targets_by_pci.items()):
        if len(targets) < 2:
            continue
        first, second = targets[0], targets[1]
        names = " / ".join(str(t.get("target_cell_name") or t.get("target_cell_id") or "?")
                           for t in targets[:3])
        conflicts.append(_conflict_row(
            "confusion", f"源小区的两个同频邻区 PCI 相同（均为 {int(pci_value)}）：{names}",
            first, first["distance_m"]))

    return {
        "status": "hit" if conflicts else "ok",
        "checked_neighbors": len(usable),
        "skipped_neighbors": skipped,
        "conflicts": conflicts,
        "note": "基于网管邻区关系的同频核查（源/目标频点差 ≤ 0.5MHz）",
    }
