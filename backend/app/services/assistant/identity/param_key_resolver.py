"""基站参数小区主键解析（用户原则 1/2）。

4G：网元类型=SDR → (网元ID, 小区标识)；
    网元类型=ITBBU → (LDN提取基站ID, 小区标识)。
    两者都映射工参 (eNodeB标识, 小区标识)。
5G：(PLMN, 网元ID, 小区标识) → 工参 (MCC, MNC, gNodeB标识, 小区标识)。
    5G 参数表无独立"小区标识"中文列，小区标识取 NRCellCU.moId（LDN 末段）。

输入为已按中文列名取值的 dict（rancm_reader 产出），输出统一主键 + 制式。
"""
from typing import Any, Dict, Optional

from .cell_key import lte_key, norm_id, nr_key, parse_ldn, parse_plmn


def _get(row: Dict[str, Any], *names: str) -> Any:
    """按候选中文列名取第一个非空值。"""
    for name in names:
        v = row.get(name)
        if v is not None and str(v).strip() and str(v).lower() not in ("nan", "none"):
            return v
    return None


def infer_param_network(row: Dict[str, Any], fallback: str) -> str:
    """按表头内容校正制式：有独立「小区标识」列的是 LTE（含 SDR），NR 参数表没有。

    SDR 导出的 sheet 名可能不含 LTE/FDD 等关键词，单靠 sheet 名会误判成 NR，
    导致主键走 PLMN+网元ID+LDN 末段而不是「网元ID+小区标识」。
    """
    if _get(row, "小区标识") is not None:
        return "LTE"
    return fallback


def resolve_param_key(row: Dict[str, Any], network: str) -> Dict[str, Any]:
    """解析一行参数的小区主键。

    返回 {network_type, lte_key|nr_key, enb_id/gnb_id, cell_id, mcc, mnc,
          ne_type, ldn, valid}。network 由调用方按 sheet/制式列判定（LTE/NR）。
    """
    ne_type = str(_get(row, "网元类型") or "").strip().upper()
    ldn = _get(row, "LDN")
    ne_id = _get(row, "网元ID")
    out: Dict[str, Any] = {"network_type": network, "ne_type": ne_type,
                           "ldn": str(ldn) if ldn else None,
                           "enb_id": None, "gnb_id": None, "cell_id": None,
                           "mcc": None, "mnc": None, "valid": False}

    if network == "LTE":
        cell_id = _get(row, "小区标识")
        if ne_type == "ITBBU":
            parsed = parse_ldn(ldn)
            enb_id = parsed["enb_id"] or norm_id(ne_id)
        else:  # SDR 及其他：网元ID 即 eNodeB标识
            enb_id = norm_id(ne_id)
        key = lte_key(enb_id, cell_id)
        out.update(enb_id=key[0] or None, cell_id=key[1] or None,
                   lte_key=key, valid=bool(key[0] and key[1]))
        return out

    # NR：PLMN + 网元ID + 小区标识（NRCellCU.moId / LDN 末段）
    parsed = parse_ldn(ldn)
    plmn_raw = _get(row, "PLMN标识列表", "PLMN") or parsed["plmn"]
    mcc, mnc = parse_plmn(plmn_raw)
    if not mcc:
        mcc, mnc = parsed["mcc"], parsed["mnc"]
    cell_id = _get(row, "小区标识") or parsed["cell_mo_id"]
    gnb_id = norm_id(ne_id) or parsed["gnb_id"]
    key = nr_key(mcc, mnc, gnb_id, cell_id)
    out.update(gnb_id=key[2] or None, cell_id=key[3] or None,
               mcc=key[0] or None, mnc=key[1] or None,
               nr_key=key, valid=bool(key[0] and key[1] and key[2] and key[3]))
    return out
