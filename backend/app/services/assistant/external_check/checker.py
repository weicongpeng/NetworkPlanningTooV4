"""外部数据一致性核查引擎：外部小区表 vs 本地全量工参（单向）。

流程：逐外部行构造主键 → 查工参索引 → 命中则逐字段归一化比对；
- 任一字段不等 → mismatch（记外部值/工参值/字段名）
- 工参侧字段空 → skipped_field「工参未提供」（不判不一致）
- 外部小区不在工参 → not_in_workparams「确认是否冗余数据」

同一外部小区可能出现在多个基站的外部表里（多行），按主键去重后核查一次，
配置本身不同的重复行分别核查（外部表之间不一致也是问题，如实报告）。
"""
import re
from typing import Any, Dict, List, Optional, Tuple

from app.models.database import StationExternalRow, Workbook
from app.services.data_group import group_sql_filter

from ..active_datasets import active_workbook_ids
from ..identity import cell_key, workparams_index
from . import rules


def _session_factory():
    """运行时取当前 SessionLocal（测试会 monkeypatch 引擎到 tmp 库）。"""
    from app.core import database as _db
    return _db.SessionLocal

_MAX_DETAIL = 500  # 明细上限（报告展示用，汇总计数不受限）

# 带宽枚举原文：10(50RB)[3] / 10(50RB) / 3(15RB)[1] → 取括号前数值（MHz）
_BW_ENUM_RE = re.compile(r"^\s*([0-9]+(?:\.[0-9]+)?)\s*\(")


def _norm_number(v: Any) -> Optional[str]:
    """数值归一化：909.0/909/' 909 ' → '909'；空/非法 → None。"""
    if v is None:
        return None
    s = str(v).strip()
    if not s or s.lower() in ("nan", "none", "nat", ""):
        return None
    try:
        f = float(s)
    except (TypeError, ValueError):
        return None
    if f != f:  # NaN
        return None
    return str(int(f)) if f == int(f) else str(f)


def _norm_mcc(v: Any) -> Optional[str]:
    s = str(v or "").strip()
    return s if s.isdigit() else None


def _norm_mnc(v: Any) -> Optional[str]:
    """MNC 保留前导零原文（01）；纯数字去空白。工参侧可能存 '1'，比对时再等价。"""
    s = str(v or "").strip()
    return s if s.isdigit() else None


def _mnc_equal(a: Optional[str], b: Optional[str]) -> bool:
    """MNC 前导零等价：'01' == '1'（工参历史数据可能丢前导零）。"""
    if a is None or b is None:
        return a == b
    if a == b:
        return True
    return a.isdigit() and b.isdigit() and int(a) == int(b)


def _norm_plmn(v: Any) -> Optional[str]:
    """PLMN 归一化为 MCC-MNC（MNC 去前导零后统一两位原文保留）：
    460-01 / 46001 / 460-1 → ('460','01'或'1')。返回 (mcc, mnc) 便于等价比较。
    """
    mcc, mnc = cell_key.parse_plmn(v)
    if not mcc:
        return None
    return (mcc, mnc)


def _norm_bandwidth(v: Any) -> Optional[str]:
    """带宽归一化：枚举 10(50RB)[3] → '10'；纯数值 10/10.0 → '10'。"""
    if v is None:
        return None
    s = str(v).strip()
    if not s or s.lower() in ("nan", "none"):
        return None
    m = _BW_ENUM_RE.match(s)
    if m:
        return _norm_number(m.group(1))
    return _norm_number(s)


NORMALIZERS = {
    "number": _norm_number,
    "mcc": _norm_mcc,
    "mnc": _norm_mnc,
    "plmn": _norm_plmn,
    "bandwidth": _norm_bandwidth,
}


def _workparam_value(info: Dict[str, Any], key: str, norm: str) -> Any:
    """从工参 info 取比对值（plmn 由 mcc/mnc 合成）。"""
    if key == "plmn":
        mcc, mnc = info.get("mcc"), info.get("mnc")
        if mcc and mnc:
            return f"{mcc}-{mnc}"
        return None
    return info.get(key)


def _values_equal(norm: str, ext_norm: Any, wp_norm: Any) -> bool:
    if norm == "mnc":
        return _mnc_equal(ext_norm, wp_norm)
    if norm == "plmn":
        if ext_norm is None or wp_norm is None:
            return ext_norm == wp_norm
        return ext_norm[0] == wp_norm[0] and _mnc_equal(ext_norm[1], wp_norm[1])
    return ext_norm == wp_norm


def _external_key(row: StationExternalRow) -> Tuple[str, tuple]:
    if row.network_type == "NR":
        return ("NR", (row.mcc, row.mnc, row.gnb_id, row.cell_id))
    return ("LTE", (row.enb_id, row.cell_id))


def _resolve_rule(row: StationExternalRow) -> Tuple[str, str, List]:
    """按 sheet + 字段特征选规则（ExternalEutranCellFDD 在 4G/5G 包含义不同）。"""
    sheet = row.relation_sheet or ""
    if sheet == "ExternalEutranCellFDD":
        # 5G→4G 外部表有 plmn 原文（460-01）且 mcc/mnc 由 plmn 解析而来；
        # 4G→4G 外部表 mcc/mnc 是独立列。用入库来源 workbook 名区分最稳。
        wb_name = getattr(row, "_wb_name", "") or ""
        if "cfgCellRelation_NR" in wb_name or "5G" in wb_name:
            return rules.SHEET_RULES["ExternalEutranCellFDD"]  # 5G→4G
        return ("4G到4G外部数据", "LTE", rules.LTE_EXTERNAL_FIELDS)
    return rules.rule_for(sheet)


def compare_external_row(row: StationExternalRow, info: Dict[str, Any],
                         field_rules: List) -> Tuple[List[Dict[str, Any]], List[str]]:
    """单外部行 vs 工参 info 逐字段归一化比对，返回 (mismatches, skipped_labels)。
    外部值空→跳过该字段；工参值空→skipped「工参未提供」；不等→mismatch。
    供 run_check 与邻区核查任务共用，保证两入口同口径。
    """
    mismatches: List[Dict[str, Any]] = []
    skipped: List[str] = []
    for ext_attr, wp_key, label, norm_name in field_rules:
        norm_fn = NORMALIZERS[norm_name]
        ext_raw = getattr(row, ext_attr, None)
        wp_raw = _workparam_value(info, wp_key, norm_name)
        ext_norm = norm_fn(ext_raw)
        wp_norm = norm_fn(wp_raw)
        if ext_norm is None:
            continue  # 外部表该字段空：无比对依据，跳过
        if wp_norm is None:
            skipped.append(label)
            continue
        if not _values_equal(norm_name, ext_norm, wp_norm):
            mismatches.append({
                "field": label,
                "external": str(ext_raw),
                "workparams": str(wp_raw),
            })
    return mismatches, skipped


def run_check(user=None, workbook_id: Optional[str] = None,
              limit_detail: int = _MAX_DETAIL) -> Dict[str, Any]:
    """执行外部数据一致性核查（组隔离）。返回结构化报告。

    报告: {available, summary{total, consistent, mismatch, not_in_workparams,
           skipped_fields}, by_rule{...}, details[...], notes[...]}
    """
    with _session_factory()() as db:
        active_ids = active_workbook_ids(db, "station_neighbors", user)
        q = db.query(StationExternalRow).filter(
            StationExternalRow.workbook_id.in_(active_ids))
        f = group_sql_filter(StationExternalRow.city, StationExternalRow.operator, user)
        if f is not None:
            q = q.filter(f)
        if workbook_id:
            if workbook_id not in active_ids:
                return {"available": False, "message": "外部小区数据集已失效或不存在"}
            q = q.filter(StationExternalRow.workbook_id == workbook_id)
        rows = q.order_by(StationExternalRow.id.desc()).all()
        if not rows:
            return {"available": False,
                    "message": "尚未导入外部小区数据（随邻区关系包导入）"}
        # workbook 名（区分 ExternalEutranCellFDD 的 4G/5G 来源）
        wb_ids = {r.workbook_id for r in rows}
        wb_names = {w.id: w.name for w in db.query(Workbook).filter(
            Workbook.id.in_(wb_ids), Workbook.deleted_at.is_(None)).all()}
        city = getattr(user, "city", None)
        operator = getattr(user, "operator", None)

    index = workparams_index.WorkparamsIndex(city, operator)

    summary = {"total": 0, "consistent": 0, "mismatch": 0,
               "not_in_workparams": 0, "skipped_fields": 0}
    by_rule: Dict[str, Dict[str, int]] = {}
    details: List[Dict[str, Any]] = []
    notes: List[str] = []
    seen_keys: set = set()

    for row in rows:
        row._wb_name = wb_names.get(row.workbook_id, "")
        rule_name, net, field_rules = _resolve_rule(row)
        if not field_rules:
            continue
        key = _external_key(row)
        # 同一外部小区同一配置只核查一次（多基站外部表重复收录）
        dedup_key = (key, tuple(str(getattr(row, fr[0], None)) for fr in field_rules))
        if dedup_key in seen_keys:
            continue
        seen_keys.add(dedup_key)

        stat = by_rule.setdefault(rule_name, {
            "total": 0, "consistent": 0, "mismatch": 0,
            "not_in_workparams": 0, "skipped_fields": 0})
        summary["total"] += 1
        stat["total"] += 1

        info = (index.resolve_nr(*key[1]) if net == "NR"
                else index.resolve_lte(*key[1]))
        if info is None:
            summary["not_in_workparams"] += 1
            stat["not_in_workparams"] += 1
            if len(details) < limit_detail:
                details.append({
                    "rule": rule_name, "status": "not_in_workparams",
                    "key": _key_str(key), "cell_name": row.cell_name,
                    "note": "确认是否冗余数据",
                    "source_file": row._wb_name,
                })
            continue

        mismatches, skipped = compare_external_row(row, info, field_rules)
        if skipped:
            summary["skipped_fields"] += len(skipped)
            stat["skipped_fields"] += len(skipped)
        if mismatches:
            summary["mismatch"] += 1
            stat["mismatch"] += 1
            if len(details) < limit_detail:
                details.append({
                    "rule": rule_name, "status": "mismatch",
                    "key": _key_str(key), "cell_name": info.get("cell_name") or row.cell_name,
                    "mismatches": mismatches,
                    "skipped_fields": skipped,
                    "source_file": row._wb_name,
                })
        else:
            summary["consistent"] += 1
            stat["consistent"] += 1
            if skipped and len(details) < limit_detail:
                details.append({
                    "rule": rule_name, "status": "consistent_with_skips",
                    "key": _key_str(key), "cell_name": info.get("cell_name") or row.cell_name,
                    "skipped_fields": skipped,
                    "note": "工参未提供：" + "、".join(skipped),
                    "source_file": row._wb_name,
                })

    if summary["skipped_fields"]:
        notes.append("部分工参字段为空（上行载频/带宽/SSB），对应比对项标「工参未提供」，"
                     "补全工参列值并重新导入后可完整核查")
    if len(details) >= limit_detail:
        notes.append(f"明细仅展示前 {limit_detail} 条，汇总计数为全量")
    return {"available": True, "summary": summary, "by_rule": by_rule,
            "details": details, "notes": notes}


def _key_str(key: Tuple[str, tuple]) -> str:
    net, parts = key
    return f"{net}:" + "_".join(str(p or "") for p in parts)
