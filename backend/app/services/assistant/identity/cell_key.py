"""小区主键纯函数：标识归一化 / LDN 提取 / PLMN 解析 / 主键组装。

无 DB 依赖，可被参数/邻区/指标/告警/外部核查各解析器复用。
归一化口径与 data_service._zte_key_value 一致（123.0 / ' 123 ' → '123'），
但独立实现以避免身份层反向依赖 8000 行的 data_service。
"""
import re
from typing import Any, Dict, Optional, Tuple

# LDN 基站段：ENBCUCPFunction=460-11_936413 / GNBCUCPFunction=460-11_7905611
_LDN_ENB_RE = re.compile(r"ENBCUCPFunction=([0-9]{3}-[0-9]{2,3})_([0-9]+)", re.IGNORECASE)
_LDN_GNB_RE = re.compile(r"GNBCUCPFunction=([0-9]{3}-[0-9]{2,3})_([0-9]+)", re.IGNORECASE)
# LDN 末段小区对象：CUEUtranCellFDDLTE=48 / NRCellCU=3
_LDN_CELL_RE = re.compile(r"(?:CUEUtranCellFDDLTE|NRCellCU)=([0-9]+)", re.IGNORECASE)
# PLMN：460-11 / 460-01 / 46011 / 46001
_PLMN_DASH_RE = re.compile(r"^([0-9]{3})-([0-9]{2,3})$")
_PLMN_PLAIN_RE = re.compile(r"^([0-9]{3})([0-9]{2,3})$")


def norm_id(value: Any) -> str:
    """标识归一化：123.0 / ' 123 ' → '123'；空/NaN → ''。

    与 data_service._zte_key_value 同口径。非数字字符串原样保留（去空白）。
    """
    if value is None:
        return ""
    try:
        import pandas as pd
        if pd.isna(value):
            return ""
    except (TypeError, ValueError, ImportError):
        pass
    text = str(value).strip()
    if not text or text.lower() in ("nan", "none", "nat"):
        return ""
    try:
        return str(int(float(text)))
    except (ValueError, OverflowError):
        return text


def parse_plmn(value: Any) -> Tuple[str, str]:
    """PLMN → (mcc, mnc)，保留 MNC 前导零（460-01 → ('460','01')）。

    支持 '460-11' / '46011' / '460-01'；空或非法 → ('','')。
    纯数字串按 MCC=前3位、MNC=余下（2~3位）拆分，不丢前导零。
    """
    text = str(value or "").strip()
    if not text or text.lower() in ("nan", "none"):
        return ("", "")
    m = _PLMN_DASH_RE.match(text)
    if m:
        return (m.group(1), m.group(2))
    m = _PLMN_PLAIN_RE.match(text)
    if m:
        return (m.group(1), m.group(2))
    return ("", "")


def plmn_str(mcc: str, mnc: str) -> str:
    """(mcc, mnc) → '460-11' 规范格式；任一为空返回 ''。"""
    mcc, mnc = str(mcc or "").strip(), str(mnc or "").strip()
    return f"{mcc}-{mnc}" if mcc and mnc else ""


def parse_ldn(ldn: Any) -> Dict[str, str]:
    """从 LDN 提取基站ID/PLMN/小区对象标识。

    例：
      ENBCUCPFunction=460-11_936413,CULTE=1,CUEUtranCellFDDLTE=48
        → {enb_id:'936413', gnb_id:'', plmn:'460-11', mcc:'460', mnc:'11', cell_mo_id:'48'}
      GNBCUCPFunction=460-11_7905611,NRCellCU=3
        → {enb_id:'', gnb_id:'7905611', plmn:'460-11', mcc:'460', mnc:'11', cell_mo_id:'3'}

    提取不到的字段为空字符串（不抛异常，由调用方决定降级）。
    """
    text = str(ldn or "").strip()
    out = {"enb_id": "", "gnb_id": "", "plmn": "", "mcc": "", "mnc": "", "cell_mo_id": ""}
    if not text:
        return out
    m = _LDN_ENB_RE.search(text)
    if m:
        out["plmn"], out["enb_id"] = m.group(1), norm_id(m.group(2))
    m = _LDN_GNB_RE.search(text)
    if m:
        out["plmn"], out["gnb_id"] = m.group(1), norm_id(m.group(2))
    if out["plmn"]:
        out["mcc"], out["mnc"] = parse_plmn(out["plmn"])
    m = _LDN_CELL_RE.search(text)
    if m:
        out["cell_mo_id"] = norm_id(m.group(1))
    return out


def lte_key(enb_id: Any, cell_id: Any) -> Tuple[str, str]:
    """LTE 主键 = (归一化 eNodeB标识, 归一化 小区标识)。"""
    return (norm_id(enb_id), norm_id(cell_id))


def nr_key(mcc: Any, mnc: Any, gnb_id: Any, cell_id: Any) -> Tuple[str, str, str, str]:
    """NR 主键 = (MCC, MNC, 归一化 gNodeB标识, 归一化 小区标识)。MNC 保留前导零。"""
    return (str(mcc or "").strip(), str(mnc or "").strip(),
            norm_id(gnb_id), norm_id(cell_id))


def is_valid_lte(key: Tuple[str, str]) -> bool:
    return bool(key[0] and key[1])


def is_valid_nr(key: Tuple[str, str, str, str]) -> bool:
    return bool(key[0] and key[1] and key[2] and key[3])
