"""历史告警文件解析（中兴网管「历史告警数据」导出）

告警文件没有「小区名」列：小区身份只在 告警对象类型 == CELL 的行上，取 告警对象名称；
站点/BBU/单板级告警靠 网元ID 在查询期与全量工参站点关联。本模块只做列映射与行构造，
落库由 ingest_service 统一完成。
"""
import json
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd

# 逻辑字段 → 可接受的表头（先精确匹配，再按「包含」匹配；大小写与空格不敏感）
ALARM_COLUMNS: Dict[str, List[str]] = {
    "object_type": ["告警对象类型"],
    "object_name": ["告警对象名称"],
    "ne_id": ["网元ID"],
    "ne_name": ["网元"],
    "resource_type": ["资源类型"],
    "alarm_name": ["告警码名称", "告警标题"],
    "alarm_code": ["告警码"],
    "severity": ["告警级别"],
    "occur_time": ["发生时间"],
    "clear_time": ["清除时间"],
    "fault_l1": ["故障一级分类"],
    "fault_l2": ["故障二级分类"],
    "root_cause": ["根因分析结果"],
    "site_name": ["站点名称(局向)", "站点名称（局向）"],
    "location": ["定位信息"],
    "dn": ["DN"],
}
ALARM_REQUIRED: Tuple[str, ...] = (
    "object_type", "object_name", "ne_id", "occur_time", "severity", "alarm_name",
)
# 进 extra_json 的原文列（报告按需取用，不单独建列）
_EXTRA_KEYS: Tuple[str, ...] = ("root_cause", "site_name", "location", "dn", "resource_type")

SEVERITY_LEVELS: Dict[str, int] = {"严重": 1, "主要": 2, "次要": 3, "警告": 4}
_CELL_OBJECT_TYPE = "CELL"


def _norm(name: Any) -> str:
    return str(name or "").strip().lower().replace(" ", "")


def _text(value: Any) -> Optional[str]:
    """NaN/None/空串 → None；其余转去空白字符串。"""
    if value is None:
        return None
    if isinstance(value, float) and value != value:
        return None
    s = str(value).strip()
    return s if s and s.lower() != "nan" else None


def _norm_id(value: Any) -> Optional[str]:
    """标识列（网元ID/告警码）：数值单元格被读成 '7906307.0' 时还原为 '7906307'，与工参侧字符串一致。"""
    s = _text(value)
    if s and s.endswith(".0") and s[:-2].isdigit():
        return s[:-2]
    return s


def map_alarm_columns(columns: List[str]) -> Tuple[Dict[str, Optional[str]], List[str]]:
    """把真实表头映射到逻辑字段。返回 (映射, 缺失的必填字段)。"""
    lowered = {c: _norm(c) for c in columns}
    mapping: Dict[str, Optional[str]] = {}
    for field, candidates in ALARM_COLUMNS.items():
        hit = next((c for c in columns if lowered[c] in {_norm(k) for k in candidates}), None)
        if hit is None:
            hit = next((c for c in columns if any(_norm(k) in lowered[c] for k in candidates)), None)
        mapping[field] = hit
    missing = [f for f in ALARM_REQUIRED if not mapping.get(f)]
    return mapping, missing


def network_type_of(resource_type: Any) -> Optional[str]:
    """资源类型 → 制式：NR / LTE / NBIOT；平台与 BBU 公共告警为空。"""
    s = str(resource_type or "").upper()
    if not s:
        return None
    if "NB-IOT" in s or "NBIOT" in s:
        return "NBIOT"
    if "LTE" in s:
        return "LTE"
    if s == "NR" or " NR" in s or s.startswith("NR"):
        return "NR"
    return None


def build_alarm_rows(df: pd.DataFrame, cols: Dict[str, Optional[str]], *,
                     wb_id: str, user_id: int, created: str,
                     city: Optional[str] = None, operator: Optional[str] = None,
                     ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """把告警表转成 station_alarm_rows 行。返回 (rows, 统计)。

    统计含：row_count / skipped / cell_count / time_range / severity_counts /
    network_counts / top_alarms，写进 Workbook.metadata_json 供目录与数据集列表使用。
    """
    occur = pd.to_datetime(df[cols["occur_time"]], errors="coerce")
    clear = (pd.to_datetime(df[cols["clear_time"]], errors="coerce")
             if cols.get("clear_time") else pd.Series(pd.NaT, index=df.index))
    records = df.to_dict("records")

    rows: List[Dict[str, Any]] = []
    skipped = 0
    cell_names: set = set()
    severity_counts: Dict[str, int] = {}
    network_counts: Dict[str, int] = {}
    alarm_counts: Dict[str, int] = {}

    for i, rec in enumerate(records):
        ts = occur.iloc[i]
        name = _text(rec.get(cols["object_name"]))
        if not name or pd.isna(ts):
            skipped += 1
            continue
        obj_type = (_text(rec.get(cols["object_type"])) or "").upper()
        sev_raw = _text(rec.get(cols["severity"])) or ""
        net = network_type_of(rec.get(cols["resource_type"])) if cols.get("resource_type") else None
        end = clear.iloc[i]
        alarm_name = _text(rec.get(cols["alarm_name"])) or "未命名告警"

        extra = {k: _text(rec.get(cols[k])) for k in _EXTRA_KEYS if cols.get(k)}
        extra = {k: v for k, v in extra.items() if v}
        if sev_raw not in SEVERITY_LEVELS:
            extra["severity_raw"] = sev_raw

        rows.append({
            "workbook_id": wb_id, "user_id": user_id, "city": city, "operator": operator,
            "cell_name": name if obj_type == _CELL_OBJECT_TYPE else None,
            "network_type": net,
            "object_type": obj_type or None,
            "object_name": name,
            "ne_id": _norm_id(rec.get(cols["ne_id"])),
            "ne_name": _text(rec.get(cols["ne_name"])) if cols.get("ne_name") else None,
            "alarm_name": alarm_name,
            "alarm_code": _norm_id(rec.get(cols["alarm_code"])) if cols.get("alarm_code") else None,
            "severity": SEVERITY_LEVELS.get(sev_raw),
            "occur_time": ts.to_pydatetime(),
            "clear_time": end.to_pydatetime() if not pd.isna(end) else None,
            "duration_min": int((end - ts).total_seconds() // 60) if not pd.isna(end) else None,
            "fault_l1": _text(rec.get(cols["fault_l1"])) if cols.get("fault_l1") else None,
            "fault_l2": _text(rec.get(cols["fault_l2"])) if cols.get("fault_l2") else None,
            "extra_json": json.dumps(extra, ensure_ascii=False) if extra else None,
            "created_at": created,
        })
        if obj_type == _CELL_OBJECT_TYPE:
            cell_names.add(name)
        severity_counts[sev_raw or "未知"] = severity_counts.get(sev_raw or "未知", 0) + 1
        network_counts[net or "其他"] = network_counts.get(net or "其他", 0) + 1
        alarm_counts[alarm_name] = alarm_counts.get(alarm_name, 0) + 1

    valid = occur.dropna()
    stats = {
        "rowCount": len(rows),
        "skippedRows": skipped,
        "cellCount": len(cell_names),
        "timeRange": [valid.min().isoformat(), valid.max().isoformat()] if len(valid) else ["", ""],
        "severityCounts": severity_counts,
        "networkCounts": network_counts,
        "topAlarms": dict(sorted(alarm_counts.items(), key=lambda kv: kv[1], reverse=True)[:10]),
    }
    return rows, stats


def severity_label(level: Optional[int]) -> str:
    """级别数字 → 中文标签（与导出文件口径一致）。"""
    if level is None:
        return "未知"
    return {v: k for k, v in SEVERITY_LEVELS.items()}.get(int(level), "未知")
