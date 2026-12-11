"""外部数据一致性核查规则（声明式，用户原则 5/6/7）。

每条规则 = 外部表 sheet → 主键口径 + 比对字段映射。
比对字段: (外部行属性, 工参 info 键, 字段中文名, 归一化器名)。
归一化器在 checker.NORMALIZERS 注册；两侧都过同一归一化器后再比，
格式差异（PLMN 460-01/46001、带宽枚举 10(50RB)[3]、频点 909.0/909）不误报。
"""
from typing import Any, Dict, List, Tuple

# 比对字段四元组: (外部行属性, 工参键, 中文名, 归一化器)
FieldRule = Tuple[str, str, str, str]

# 4G→4G 外部小区（ExternalEUtranCellFDDLTE / ExternalEUtranCellFDD）
# 主键: 邻接小区所在的eNodeB标识 + 小区标识 → 工参 (eNodeB标识, 小区标识)
LTE_EXTERNAL_FIELDS: List[FieldRule] = [
    ("mcc", "mcc", "移动国家码", "mcc"),
    ("mnc", "mnc", "移动网络码", "mnc"),
    ("ul_freq", "ul_frequency", "上行链路的中心载频", "number"),
    ("dl_freq", "frequency", "下行链路的中心载频", "number"),
    ("ul_bw", "ul_bandwidth", "小区上行系统频域带宽", "bandwidth"),
    ("dl_bw", "dl_bandwidth", "小区下行系统频域带宽", "bandwidth"),
    ("pci", "pci", "物理小区识别码", "number"),
    ("tac", "tac", "跟踪区码", "number"),
]

# 5G→5G 外部小区（ExternalNRCellCU）
# 主键: 目标基站标识 + 目标小区标识（PLMN 辅助）→ 工参 (MCC, MNC, gNodeB标识, 小区标识)
NR_EXTERNAL_FIELDS: List[FieldRule] = [
    ("plmn", "plmn", "公共陆地移动网络标识号", "plmn"),
    ("tac", "tac", "跟踪区域码", "number"),
    ("ssb_freq", "ssb_frequency", "NRFreq的SSB的频点", "number"),
    ("pci", "pci", "物理小区ID(nRPCI)", "number"),
]

# 5G→4G 外部小区（ExternalEutranCellFDD，5G 邻区包内）
# 主键: eNodeB标识 + 小区标识 → 工参 (eNodeB标识, 小区标识)；PLMN 合并为 460-01 格式比
NR_TO_LTE_EXTERNAL_FIELDS: List[FieldRule] = [
    ("plmn", "plmn", "PLMN", "plmn"),
    ("pci", "pci", "物理小区ID(pci)", "number"),
    ("tac", "tac", "跟踪区域码", "number"),
    ("ul_freq", "ul_frequency", "上行中心载频", "number"),
    ("dl_freq", "frequency", "下行中心载频", "number"),
    ("ul_bw", "ul_bandwidth", "上行系统带宽", "bandwidth"),
    ("dl_bw", "dl_bandwidth", "下行系统带宽", "bandwidth"),
]

# sheet 名 → (规则名, 外部小区制式, 比对字段)
SHEET_RULES: Dict[str, Tuple[str, str, List[FieldRule]]] = {
    "ExternalEUtranCellFDDLTE": ("4G到4G外部数据", "LTE", LTE_EXTERNAL_FIELDS),
    "ExternalEUtranCellFDD": ("4G到4G外部数据", "LTE", LTE_EXTERNAL_FIELDS),
    "ExternalNRCellCU": ("5G到5G外部数据", "NR", NR_EXTERNAL_FIELDS),
    "ExternalEutranCellFDD": ("5G到4G外部数据", "LTE", NR_TO_LTE_EXTERNAL_FIELDS),
}


def rule_for(sheet_name: str, source_hint: str = "") -> Tuple[str, str, List[FieldRule]]:
    """按 sheet 名取规则。ExternalEutranCellFDD 在 4G/5G 包中含义不同：
    5G 包（cfgCellRelation_NR）内是 5G→4G 外部表（PLMN 列），
    4G 包（cellRelationMng_FDD）内是 4G→4G 外部表（mcc/mnc 分列）。
    用入库时存的字段特征区分：有 plmn 原文而无 mcc/mnc → 5G→4G。
    """
    base = SHEET_RULES.get(sheet_name)
    if base is None:
        return ("未知外部表", "LTE", [])
    return base
