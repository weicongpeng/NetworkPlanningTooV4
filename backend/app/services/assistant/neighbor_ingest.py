"""邻区关系文件解析（表头口径同邻区规划结果导出）

导出表头见 task_manager.export_result 的 NEIGHBOR 分支：
关系类型/源基站ID/源小区ID/源小区名称/源频点/源PCI/
目标基站ID/目标小区ID/目标小区名称/目标频点/目标PCI/邻区距离(km)/方位角差。

本模块只做列映射与行构造，落库由 ingest_service 统一完成。
"""
import json
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd

# 逻辑字段 → 可接受的表头（先精确匹配，再按「包含」匹配；大小写与空格不敏感）
NEIGHBOR_COLUMNS: Dict[str, List[str]] = {
    "relation_type": ["关系类型", "relationType"],
    "source_site_id": ["源基站ID", "sourceSiteId"],
    "source_cell_id": ["源小区ID", "sourceCellId"],
    "source_cell_name": ["源小区名称", "sourceCellName"],
    "source_frequency": ["源频点", "sourceFrequency"],
    "source_pci": ["源PCI", "sourcePci"],
    "target_site_id": ["目标基站ID", "targetSiteId"],
    "target_cell_id": ["目标小区ID", "targetCellId"],
    "target_cell_name": ["目标小区名称", "targetCellName"],
    "target_frequency": ["目标频点", "targetFrequency"],
    "target_pci": ["目标PCI", "targetPci"],
    "distance_km": ["邻区距离(km)", "距离", "distance"],
    "bearing": ["方位角差", "bearing"],
}
NEIGHBOR_REQUIRED: Tuple[str, ...] = ("source_cell_name", "target_cell_name")


def _norm(name: Any) -> str:
    return (str(name or "").strip().lower().replace(" ", "")
            .replace("（", "(").replace("）", ")"))


def _text(value: Any) -> Optional[str]:
    """NaN/None/空串 → None；其余转去空白字符串。"""
    if value is None:
        return None
    if isinstance(value, float) and value != value:
        return None
    s = str(value).strip()
    return s if s and s.lower() != "nan" else None


def _norm_id(value: Any) -> Optional[str]:
    """Excel 把数字单元格读成 '7906307.0' 时还原为 '7906307'，与工参侧字符串一致。"""
    s = _text(value)
    if s and s.endswith(".0") and s[:-2].isdigit():
        return s[:-2]
    return s


def _number(value: Any) -> Optional[float]:
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return None if number != number else number


def map_neighbor_columns(columns: List[str]) -> Tuple[Dict[str, Optional[str]], List[str]]:
    """把真实表头映射到逻辑字段。返回 (映射, 缺失的必填字段)。"""
    lowered = {c: _norm(c) for c in columns}
    mapping: Dict[str, Optional[str]] = {}
    for field, candidates in NEIGHBOR_COLUMNS.items():
        keys = {_norm(k) for k in candidates}
        hit = next((c for c in columns if lowered[c] in keys), None)
        if hit is None:
            hit = next((c for c in columns if any(k in lowered[c] for k in keys)), None)
        mapping[field] = hit
    missing = [f for f in NEIGHBOR_REQUIRED if not mapping.get(f)]
    return mapping, missing


def build_neighbor_rows(df: pd.DataFrame, cols: Dict[str, Optional[str]], *,
                        wb_id: str, user_id: int, created: str,
                        city: Optional[str] = None, operator: Optional[str] = None,
                        ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """把邻区表转成 station_neighbor_rows 行。返回 (rows, 统计)。

    源/目标小区名任一为空的行跳过；未映射的原文列进 extra_json 保真。
    """
    records = df.to_dict("records")
    mapped = {c for c in cols.values() if c}
    extra_cols = [c for c in df.columns if c not in mapped]

    rows: List[Dict[str, Any]] = []
    skipped = 0
    sources: set = set()
    targets: set = set()
    relation_counts: Dict[str, int] = {}

    for rec in records:
        source = _text(rec.get(cols["source_cell_name"]))
        target = _text(rec.get(cols["target_cell_name"]))
        if not source or not target:
            skipped += 1
            continue
        rel = _text(rec.get(cols["relation_type"])) if cols.get("relation_type") else None
        extra = {c: _text(rec.get(c)) for c in extra_cols}
        extra = {k: v for k, v in extra.items() if v is not None}
        source_site = _norm_id(rec.get(cols["source_site_id"])) if cols.get("source_site_id") else None
        target_site = _norm_id(rec.get(cols["target_site_id"])) if cols.get("target_site_id") else None
        rows.append({
            "workbook_id": wb_id, "user_id": user_id, "city": city, "operator": operator,
            "relation_type": rel,
            "source_site_id": source_site,
            "source_cell_id": _norm_id(rec.get(cols["source_cell_id"])) if cols.get("source_cell_id") else None,
            "source_cell_name": source,
            # 平台导出只有 LTE 风格基站ID列，统一主键按 LTE 键落列（与 RANCM 入库同口径），
            # 否则按主键索引的核查/查询全部失配
            "source_enb_id": source_site,
            "target_enb_id": target_site,
            "source_frequency": _text(rec.get(cols["source_frequency"])) if cols.get("source_frequency") else None,
            "source_pci": _text(rec.get(cols["source_pci"])) if cols.get("source_pci") else None,
            "target_site_id": target_site,
            "target_cell_id": _norm_id(rec.get(cols["target_cell_id"])) if cols.get("target_cell_id") else None,
            "target_cell_name": target,
            "target_frequency": _text(rec.get(cols["target_frequency"])) if cols.get("target_frequency") else None,
            "target_pci": _text(rec.get(cols["target_pci"])) if cols.get("target_pci") else None,
            "distance_km": _number(rec.get(cols["distance_km"])) if cols.get("distance_km") else None,
            "bearing": _number(rec.get(cols["bearing"])) if cols.get("bearing") else None,
            "extra_json": json.dumps(extra, ensure_ascii=False) if extra else None,
            "created_at": created,
        })
        sources.add(source)
        targets.add(target)
        key = rel or "未知"
        relation_counts[key] = relation_counts.get(key, 0) + 1

    stats = {
        "rowCount": len(rows),
        "skippedRows": skipped,
        "sourceCellCount": len(sources),
        "targetCellCount": len(targets),
        "relationCounts": dict(sorted(relation_counts.items(), key=lambda kv: kv[1], reverse=True)[:10]),
    }
    return rows, stats
