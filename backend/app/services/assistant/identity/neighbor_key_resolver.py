"""邻区关系源/目标小区主键解析（用户原则 3/4），按 sheet 名分派。

sheet → 关系类型与主键列：
  NRCellRelation        5G→5G  源/目标 = (PLMN, 基站标识, 小区标识)
  EutranCellRelation    5G→4G  源 NR = (PLMN, 基站标识, 小区标识)；目标 LTE = (eNodeB标识, 小区标识)
  EUtranRelationFDDLTE  4G→4G(ITBBU) 源 = (源ENBCUCPFunction标识, 源小区标识)；
                        目标 = (目标ENBCUCPFunction标识, 目标小区标识)
  EUtranRelation        4G→4G(SDR)   源 = (源小区所在的eNodeB标识, 小区标识)；
                        目标 = (邻接小区所在的eNodeB标识, 邻接小区标识)

输入为按中文列名取值的 dict（rancm_reader 产出）。
"""
from typing import Any, Dict, Optional, Tuple

from .cell_key import lte_key, norm_id, nr_key, parse_plmn

# sheet 名 → 关系类型标签
RELATION_SHEETS = {
    "NRCellRelation": "NR-NR",
    "EutranCellRelation": "NR-LTE",
    "EUtranRelationFDDLTE": "LTE-LTE",
    "EUtranRelation": "LTE-LTE",
}


def _get(row: Dict[str, Any], *names: str) -> Any:
    for name in names:
        v = row.get(name)
        if v is not None and str(v).strip() and str(v).lower() not in ("nan", "none"):
            return v
    return None


def _nr_side(row: Dict[str, Any], plmn_col: str, gnb_col: str,
             cell_col: str) -> Dict[str, Any]:
    mcc, mnc = parse_plmn(_get(row, plmn_col))
    key = nr_key(mcc, mnc, _get(row, gnb_col), _get(row, cell_col))
    return {"network_type": "NR", "nr_key": key, "mcc": key[0] or None,
            "mnc": key[1] or None, "gnb_id": key[2] or None,
            "enb_id": None, "cell_id": key[3] or None,
            "valid": bool(key[0] and key[1] and key[2] and key[3])}


def _lte_side(row: Dict[str, Any], enb_col: str, cell_col: str,
              mcc_col: Optional[str] = None, mnc_col: Optional[str] = None) -> Dict[str, Any]:
    key = lte_key(_get(row, enb_col), _get(row, cell_col))
    mcc = str(_get(row, mcc_col) or "").strip() if mcc_col else None
    mnc = str(_get(row, mnc_col) or "").strip() if mnc_col else None
    return {"network_type": "LTE", "lte_key": key, "enb_id": key[0] or None,
            "cell_id": key[1] or None, "gnb_id": None,
            "mcc": mcc or None, "mnc": mnc or None,
            "valid": bool(key[0] and key[1])}


def resolve_neighbor_keys(sheet_name: str, row: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """按 sheet 名解析源/目标主键。未知 sheet 返回 None（调用方跳过）。

    返回 {relation_type, source:{...}, target:{...}}。
    """
    relation = RELATION_SHEETS.get(sheet_name)
    if relation is None:
        return None

    if sheet_name == "NRCellRelation":
        source = _nr_side(row, "源公共陆地移动网络标识号", "源基站标识", "源小区标识")
        target = _nr_side(row, "目标公共陆地移动网络标识号", "目标基站标识", "目标小区标识")
    elif sheet_name == "EutranCellRelation":
        source = _nr_side(row, "源公共陆地移动网络标识号", "源基站标识", "源小区标识")
        target = _lte_side(row, "目标eNodeB标识", "目标小区标识")
        # 目标 PLMN 在 targetPlmn（中文"目标公共陆地移动网络标识号"），用于工参 NR→LTE 定位辅助
        tmcc, tmnc = parse_plmn(_get(row, "目标公共陆地移动网络标识号"))
        target["mcc"], target["mnc"] = tmcc or None, tmnc or None
    elif sheet_name == "EUtranRelationFDDLTE":  # ITBBU
        source = _lte_side(row, "源ENBCUCPFunction标识", "源小区标识")
        target = _lte_side(row, "目标ENBCUCPFunction标识", "目标小区标识",
                           "邻接小区所在的移动国家码", "邻接小区所在的移动网络码")
    else:  # EUtranRelation（SDR）
        source = _lte_side(row, "源小区所在的eNodeB标识", "小区标识")
        target = _lte_side(row, "邻接小区所在的eNodeB标识", "邻接小区标识",
                           "邻接小区所在的移动国家码", "邻接小区所在的移动网络码")

    return {"relation_type": relation, "source": source, "target": target}
