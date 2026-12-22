"""RANCM 真实导出读取器：多 sheet xlsx/xlsm/csv → 规整 DataFrame。

中兴 RANCM 导出（AggregatedView 参数包 / business 邻区包）是多 sheet 工作簿，
且带多行表头（参数包 6 行、邻区包 5 行），与平台自有导出的单行表头不同。
本模块负责：
  1. zip 内存解包（复用 ingest_service._open_data_files 的防护）；
  2. 跳过 result.xlsx（操作结果日志）与辅助 sheet（Index/Topology/HideEnum/TemplateInfo/Sheet1）；
  3. 自动探测中文列名行与数据起始行（按锚点列评分，非固定行号）；
  4. 列名清洗（去 \\xa0/零宽字符）+ 中文重名列按英文字段名消歧；
  5. 按 sheet 名分类（param/neighbor/external/metric/alarm/unknown）。

产出 RancmSheet：{source, sheet_name, kind, columns(中文消歧), columns_en, df}。
df 的列即中文列名（消歧后），数据行已去掉表头。
"""
import io
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO, Dict, List, Optional, Tuple

import pandas as pd

# 辅助 sheet（无业务数据）与结果日志文件
_SKIP_SHEETS = {"sheet1", "index", "topology", "hideenum", "templateinfo", "指标(计数器)"}
_RESULT_FILE_RE = re.compile(r"^result\.(xlsx|xls|xlsm|csv)$", re.IGNORECASE)

# sheet 名 → 数据类别
_NEIGHBOR_SHEETS = {"nrcellrelation", "eutrancellrelation",
                    "eutranrelationfddlte", "eutranrelation"}
_EXTERNAL_SHEETS = {"externaleutrancellfddlte", "externaleutrancellfdd",
                    "externalnrcellcu", "externaleutrancelltdd"}

# 中文列名行锚点（命中越多越可能是表头行）
_CN_ANCHORS = ("网元id", "网元类型", "小区标识", "ldn", "源小区标识", "目标小区标识",
               "源基站标识", "目标基站标识", "操作指示", "网元名称", "子网id",
               "源公共陆地移动网络标识号", "目标公共陆地移动网络标识号",
               "源enbcucpfunction标识", "目标enbcucpfunction标识",
               "邻接小区所在的enodeb标识", "源小区所在的enodeb标识")
# 英文字段行锚点
_EN_ANCHORS = ("managedelement", "modind", "nenam", "ne_name", "celllocalid",
               "sourceplmn", "sourcegnbid", "targetplmn", "enbid", "cellid",
               "managedelementtype", "subnetwork")
# 非数据行特征（类型约束/必填标记/描述）
_TYPE_RE = re.compile(r"^(string|long|double|enum|int|boolean|float|stringarray)", re.IGNORECASE)
_MARKER_VALUES = {"m", "r", "primary key", "a,d,m", "a: 增加,d: 删除,m: 修改,p: 通过,无操作符: 数据不处理"}

_INVISIBLE_RE = re.compile(r"[\s\xa0\u3000\u200b-\u200f\ufeff]")


@dataclass
class RancmSheet:
    source: str               # 来源文件名
    sheet_name: str           # 原始 sheet 名
    kind: str                 # param/neighbor/external/metric/alarm/unknown
    columns: List[str]        # 中文列名（消歧后，df 的列）
    columns_en: List[str]     # 英文字段名（与 columns 对齐，可能为空）
    df: pd.DataFrame = field(repr=False)
    header_row: int = 0       # 中文列名行号（0 基）
    data_start: int = 0       # 数据起始行号（0 基）


def clean_col(name: Any) -> str:
    """列名清洗：去不可见字符（\\xa0/零宽/全角空格）与首尾空白。"""
    return _INVISIBLE_RE.sub("", str(name or "")).strip()


def classify_sheet(sheet_name: str) -> str:
    low = sheet_name.strip().lower()
    if low in _NEIGHBOR_SHEETS:
        return "neighbor"
    if low in _EXTERNAL_SHEETS:
        return "external"
    # SDR 导出的参数 sheet 名与 ITBBU 不同（如 *FDDLTE / *Reselection），
    # 同属 RANCM 参数表；空闲态/互操作配置也必须按参数入库，否则会静默丢数据。
    param_hints = ("itran_", "interwork", "fddlte", "tddlte", "eutran", "nrcellcu",
                   "nrcelldu", "reselection")
    if (any(hint in low for hint in param_hints)
            or "连接态" in sheet_name or "空闲态" in sheet_name or "互操作" in sheet_name):
        return "param"
    return "unknown"


# RANCM 参数表列锚点：SDR 导出的 sheet 名可能完全不含已知关键词，
# 只能按表头识别（LDN 常带对象名后缀，如 LDN(EUtranReselectionFDDLTE.ldn)）。
_PARAM_COLUMN_ANCHORS = ("网元id", "网元类型", "ldn", "小区标识", "操作指示", "子网id", "网元名称")


def classify_param_columns(columns: List[str]) -> bool:
    """表头命中至少两个 RANCM 参数锚点即视为参数表。"""
    lowered = [str(column).lower() for column in columns]
    return sum(1 for anchor in _PARAM_COLUMN_ANCHORS
               if any(anchor in column for column in lowered)) >= 2


def _is_data_member_name(name: str) -> bool:
    return not _RESULT_FILE_RE.match(Path(name).name)


def _score_cn_row(values: List[str]) -> int:
    low = {clean_col(v).lower() for v in values}
    return sum(1 for a in _CN_ANCHORS if a in low)


def _score_en_row(values: List[str]) -> int:
    low = {clean_col(v).lower() for v in values}
    return sum(1 for a in _EN_ANCHORS if a in low)


def _is_type_or_marker_row(values: List[str]) -> bool:
    """类型约束行 / 必填标记行（用于跳过表头与数据之间的非数据行）。"""
    non_empty = [str(v).strip() for v in values
                 if str(v).strip() and str(v).lower() != "nan"]
    if not non_empty:
        return True
    type_hits = sum(1 for v in non_empty if _TYPE_RE.match(v))
    marker_hits = sum(1 for v in non_empty if v.lower() in _MARKER_VALUES)
    # 标记行常只有少数非空单元格（如邻区包 row4 仅 6 个 Primary Key/R），
    # 用绝对数量兜底：≥3 个标记单元格即判定，避免被大量空列稀释比例。
    return (type_hits >= len(non_empty) * 0.3
            or marker_hits >= len(non_empty) * 0.3
            or marker_hits >= 3)


def _is_description_row(values: List[str], columns_cn: List[str]) -> bool:
    """描述行：参数包 row4 复用列名但夹带长描述。

    特征：≥2 个锚点命中，且存在与中文列名行同位置但值不同的长文本单元格。
    """
    if _score_cn_row(values) < 2:
        return False
    cn_clean = [clean_col(v) for v in values]
    diff_long = 0
    for i, v in enumerate(cn_clean):
        if i < len(columns_cn) and v != columns_cn[i] and len(v) > 12:
            diff_long += 1
    return diff_long >= 1


def detect_header(raw: pd.DataFrame) -> Tuple[int, int, List[str], List[str]]:
    """探测中文列名行、数据起始行、中文列名、英文字段名。

    返回 (header_row, data_start, columns_cn, columns_en)。
    单行表头（指标/告警/平台导出）：header_row=0, data_start=1。
    多行表头：取锚点评分最高且非类型/标记行的行作为中文列名行，
    数据起始行 = 其后第一个"非表头特征"行（跳过类型/描述/标记行）。
    """
    n = min(len(raw), 10)
    # 候选中文列名行：锚点评分最高、且非类型/标记行。
    # 描述行可能复用列名（评分相同），取最先出现者（真正的列名行在描述行之前）。
    best_row, best_score = -1, 0
    for i in range(n):
        values = [str(v) for v in raw.iloc[i].tolist()]
        if _is_type_or_marker_row(values):
            continue
        score = _score_cn_row(values)
        if score > best_score:
            best_row, best_score = i, score

    if best_row < 0:
        # 无中文锚点（纯英文/单行表头）：第 0 行即表头
        cols = [clean_col(v) for v in raw.iloc[0].tolist()]
        return 0, 1, cols, []

    columns_cn = [clean_col(v) for v in raw.iloc[best_row].tolist()]
    # 英文字段行：中文行之前评分最高的英文行（参数包 row1）；邻区包英文在 row0
    en_row, en_score = -1, 0
    for i in range(best_row):
        values = [str(v) for v in raw.iloc[i].tolist()]
        s = _score_en_row(values)
        if s > en_score:
            en_row, en_score = i, s
    columns_en = ([clean_col(v) for v in raw.iloc[en_row].tolist()]
                  if en_row >= 0 else [""] * len(columns_cn))

    # 数据起始行：中文行之后，连续跳过类型约束/必填标记/描述行，直到首个真实数据行
    data_start = best_row + 1
    for i in range(best_row + 1, min(len(raw), best_row + 8)):
        values = [str(v) for v in raw.iloc[i].tolist()]
        if _is_type_or_marker_row(values) or _is_description_row(values, columns_cn):
            data_start = i + 1
            continue
        data_start = i
        break
    return best_row, data_start, columns_cn, columns_en


def _dedupe_columns(columns_cn: List[str], columns_en: List[str]) -> List[str]:
    """中文重名列消歧：优先用英文字段名后缀，再退化为序号。"""
    seen: Dict[str, int] = {}
    out: List[str] = []
    for i, cn in enumerate(columns_cn):
        base = cn or (columns_en[i] if i < len(columns_en) else "") or f"col_{i}"
        if base not in seen:
            seen[base] = 0
            out.append(base)
            continue
        seen[base] += 1
        en = columns_en[i] if i < len(columns_en) else ""
        cand = f"{base}({en})" if en else f"{base}.{seen[base]}"
        while cand in seen:
            seen[base] += 1
            cand = f"{base}.{seen[base]}"
        seen[cand] = 0
        out.append(cand)
    return out


def read_workbook(handle: BinaryIO, suffix: str, source: str) -> List[RancmSheet]:
    """读取一个表格文件的全部业务 sheet，返回规整后的 RancmSheet 列表。"""
    sheets: List[RancmSheet] = []
    if suffix in (".csv", ".txt"):
        raw = pd.read_csv(handle, header=None, dtype=str, keep_default_na=False,
                          encoding="utf-8-sig", on_bad_lines="skip")
        hr, ds, cn, en = detect_header(raw)
        cols = _dedupe_columns(cn, en)
        df = raw.iloc[ds:].reset_index(drop=True)
        df.columns = cols[:df.shape[1]]
        sheets.append(RancmSheet(source, Path(source).stem, "unknown",
                                 list(df.columns), en, df, hr, ds))
        return sheets

    xls = pd.ExcelFile(handle, engine="calamine")
    for sheet_name in xls.sheet_names:
        if sheet_name.strip().lower() in _SKIP_SHEETS:
            continue
        raw = xls.parse(sheet_name, header=None)
        if raw.empty:
            continue
        hr, ds, cn, en = detect_header(raw)
        cols = _dedupe_columns(cn, en)
        df = raw.iloc[ds:].reset_index(drop=True)
        if df.empty:
            continue
        df.columns = cols[:df.shape[1]]
        # 去掉全空行
        df = df.dropna(how="all").reset_index(drop=True)
        if df.empty:
            continue
        kind = classify_sheet(sheet_name)
        if kind == "unknown" and classify_param_columns(cols):
            kind = "param"
        sheets.append(RancmSheet(source, sheet_name, kind, list(df.columns), en, df, hr, ds))
    return sheets


def read_rancm_package(path: Path, open_files) -> List[RancmSheet]:
    """读取整个 RANCM 包（zip 或单文件）。

    open_files: 复用 ingest_service._open_data_files(path, allow_multiple=True)，
    返回 [(handle, suffix, source)]。result.xlsx 在此过滤。
    """
    sheets: List[RancmSheet] = []
    for handle, suffix, source in open_files:
        try:
            if not _is_data_member_name(source):
                continue
            sheets.extend(read_workbook(handle, suffix, source))
        finally:
            handle.close()
    return sheets
