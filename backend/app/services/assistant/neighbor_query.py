"""网管邻区关系查询（只读，组隔离）。

诊断邻区槽位与对话工具共用：优先按源小区名精确匹配 station_neighbor_rows，
名字未命中时按工参主键（LTE enb+cell / NR mcc+mnc+gnb+cell）回退。
返回真实网管邻区对（关系类型/目标主键/外部标记），无数据时由调用方回退地理最近邻。
"""
import json
from typing import Any, Dict, List, Optional

from app.models.database import Sector, Site, StationNeighborRow
from app.services.data_group import group_sql_filter

from .active_datasets import active_workbook_ids
from .identity import cell_key

_MAX_ROWS = 100


def _freq_text(value: Any) -> Optional[str]:
    """工参频点是数值列，去掉 float 的尾随 .0 后按原文展示。"""
    if value is None:
        return None
    text = str(value).strip()
    return text[:-2] if text.endswith(".0") else text


def _full_params_by_cell_name(db, cell_names: set, user=None) -> Dict[str, Dict[str, str]]:
    """从活动全量工参按小区名取厂家（第一分组）与频点（4G 下行载频 / 5G SSB 频点）。

    导入链路把两种制式的频点都落在 ``Sector.frequency``（见 data_service.py 的
    `_frequency` 赋值），外键 ``ssb_frequency`` 仅作存量数据兜底。
    """
    if not cell_names:
        return {}
    full_ids = active_workbook_ids(db, "full_params", user)
    if not full_ids:
        return {}
    q = db.query(Sector).filter(
        Sector.workbook_id.in_(full_ids), Sector.name.in_(cell_names))
    group_filter = group_sql_filter(Sector.city, Sector.operator, user)
    if group_filter is not None:
        q = q.filter(group_filter)
    attrs: Dict[str, Dict[str, str]] = {}
    for sec in q.order_by(Sector.id.desc()).all():
        entry = attrs.setdefault(sec.name, {})
        if not entry.get("vendor") and sec.first_group:
            entry["vendor"] = str(sec.first_group)
        if not entry.get("frequency"):
            frequency = _freq_text(sec.frequency) or _freq_text(sec.ssb_frequency)
            if frequency:
                entry["frequency"] = frequency
    return attrs


def _fill_vendors_with_db(db, rows: List[Dict[str, Any]], user=None) -> None:
    """按当前全量工参回填邻区行缺失的厂家与源/目标频点。"""
    names = {name for row in rows for name in (
        row.get("source_cell_name"), row.get("target_cell_name") or row.get("cell_name"))
        if name}
    if not names:
        return
    attrs = _full_params_by_cell_name(db, names, user)
    for row in rows:
        source = attrs.get(row.get("source_cell_name")) or {}
        if not row.get("source_vendor"):
            row["source_vendor"] = source.get("vendor")
        if not row.get("source_frequency"):
            row["source_frequency"] = source.get("frequency")
        target = row.get("target_cell_name") or row.get("cell_name")
        target_attrs = attrs.get(target) or {}
        if not row.get("target_vendor"):
            row["target_vendor"] = target_attrs.get("vendor")
        if not row.get("target_frequency"):
            row["target_frequency"] = target_attrs.get("frequency")


def fill_report_vendors(report: Dict[str, Any], user=None) -> None:
    """历史报告的邻区厂家/频点快照可能为空，读取时按当前工参回填。"""
    relations = (report or {}).get("planning") or {}
    relations = relations.get("neighbor_relations") or {}
    rows = relations.get("rows") or []
    if not rows:
        return
    with _session_factory()() as db:
        _fill_vendors_with_db(db, rows, user)


def _session_factory():
    """运行时取当前 SessionLocal（测试会 monkeypatch 引擎到 tmp 库）。"""
    from app.core import database as _db
    return _db.SessionLocal


def _source_keys(db, cell_name: str, user=None) -> Dict[str, Any]:
    """小区名 → 工参主键（用于邻区表按 ID 回退匹配）。"""
    q = db.query(Sector, Site).join(Site, Site.id == Sector.site_id_fk).filter(
        Sector.name == cell_name)
    f = group_sql_filter(Sector.city, Sector.operator, user)
    if f is not None:
        q = q.filter(f)
    row = q.first()
    if row is None:
        return {}
    sec, site = row
    cell_id = str(sec.sector_id or "").rsplit("_", 1)[-1]
    if site.network_type == "NR":
        return {"network_type": "NR", "mcc": sec.mcc or site.mcc,
                "mnc": sec.mnc or site.mnc,
                "gnb_id": cell_key.norm_id(site.site_id),
                "cell_id": cell_key.norm_id(cell_id)}
    return {"network_type": "LTE", "enb_id": cell_key.norm_id(site.site_id),
            "cell_id": cell_key.norm_id(cell_id)}


def _leading_number(value: Any) -> Optional[float]:
    """网管枚举原文 "0[15]" 取方括号前的数值；无法解析返回 None。"""
    text = str(value or "").split("[")[0].strip()
    try:
        number = float(text)
    except ValueError:
        return None
    return number if number == number else None


def _leading_text(value: Any) -> str:
    return str(value or "").split("[")[0].strip()


def relation_offsets(cell_name: str, user=None, limit: int = 300) -> List[Dict[str, Any]]:
    """本小区各条邻区关系上的逐邻区偏置与许可：小区个体偏移（CIO）、重选偏差、是否支持切换。

    这些字段只在网管邻区导出的原文列里（extra_json），用于"切换失败集中在某个邻区"的核查。
    """
    with _session_factory()() as db:
        active_ids = active_workbook_ids(db, "station_neighbors", user)
        if not active_ids:
            return []
        q = db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id.in_(active_ids),
            StationNeighborRow.source_cell_name == cell_name)
        f = group_sql_filter(StationNeighborRow.city, StationNeighborRow.operator, user)
        if f is not None:
            q = q.filter(f)
        rows = q.order_by(StationNeighborRow.id).limit(limit).all()
    out: List[Dict[str, Any]] = []
    for row in rows:
        try:
            extra = json.loads(row.extra_json or "{}")
        except (TypeError, ValueError):
            extra = {}
        out.append({
            "target_cell_name": row.target_cell_name,
            "cio": _leading_number(extra.get("小区个体偏移")),
            "reselect_offset": _leading_number(extra.get("重选时相邻小区对服务小区偏差")),
            "handover_allowed": _leading_text(extra.get("支持切换")) != "否",
        })
    return out


def query_cell_neighbors(cell_name: str, user=None,
                         limit: Optional[int] = _MAX_ROWS) -> Dict[str, Any]:
    """某小区的网管邻区关系（源=该小区）。无邻区数据返回 available=False。"""
    with _session_factory()() as db:
        f = group_sql_filter(StationNeighborRow.city, StationNeighborRow.operator, user)
        active_ids = active_workbook_ids(db, "station_neighbors", user)
        base = db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id.in_(active_ids))

        def _limited(query):
            return query if limit is None else query.limit(limit)
        if f is not None:
            base = base.filter(f)
        if base.first() is None:
            return {"cell_name": cell_name, "available": False,
                    "message": "尚未导入邻区关系数据（请在【数据管理】导入网管邻区导出）"}

        source_q = base.filter(StationNeighborRow.source_cell_name == cell_name)
        rows = _limited(source_q).all()
        total = source_q.count()
        matched_by = "cell_name"
        if not rows:
            keys = _source_keys(db, cell_name, user)
            if keys.get("network_type") == "LTE" and keys.get("enb_id"):
                key_q = base.filter(
                    StationNeighborRow.source_enb_id == keys["enb_id"],
                    StationNeighborRow.source_cell_id == keys["cell_id"],
                )
                rows, total = _limited(key_q).all(), key_q.count()
                matched_by = "lte_key"
            elif keys.get("network_type") == "NR" and keys.get("gnb_id"):
                key_q = base.filter(
                    StationNeighborRow.source_gnb_id == keys["gnb_id"],
                    StationNeighborRow.source_cell_id == keys["cell_id"],
                )
                rows, total = _limited(key_q).all(), key_q.count()
                matched_by = "nr_key"
        out: List[Dict[str, Any]] = []
        relation_counts: Dict[str, int] = {}
        external_count = 0
        for r in rows:
            rel = r.relation_type or "未知"
            relation_counts[rel] = relation_counts.get(rel, 0) + 1
            if r.is_external:
                external_count += 1
            out.append({
                "relation_type": rel,
                "source_site_id": r.source_site_id or r.source_enb_id or r.source_gnb_id,
                "source_enb_id": r.source_enb_id,
                "source_gnb_id": r.source_gnb_id,
                "source_cell_id": r.source_cell_id,
                "source_mcc": r.source_mcc,
                "source_mnc": r.source_mnc,
                "source_cell_name": r.source_cell_name,
                "source_frequency": r.source_frequency,
                "source_pci": r.source_pci,
                "target_cell_name": r.target_cell_name,
                "target_enb_id": r.target_enb_id,
                "target_gnb_id": r.target_gnb_id,
                "target_cell_id": r.target_cell_id,
                "target_mcc": r.target_mcc,
                "target_mnc": r.target_mnc,
                "target_frequency": r.target_frequency,
                "target_pci": r.target_pci,
                "is_external": bool(r.is_external),
                "relation_sheet": r.relation_sheet,
            })
        _fill_vendors_with_db(db, out, user)
        # 反向邻区数（该小区作为目标被配置的次数）：单向配置核查用
        reverse_q = base.filter(StationNeighborRow.target_cell_name == cell_name)
        reverse_count = reverse_q.count()

    return {
        "cell_name": cell_name, "available": True, "found": bool(out),
        "matched_by": matched_by,
        "count": total, "neighbors": out,
        "relation_counts": relation_counts,
        "external_count": external_count,
        "reverse_count": reverse_count,
        "note": ("网管邻区关系（源→目标）；is_external=true 的目标小区不在本地工参，"
                 "可能是跨地市/跨厂商外部小区" if out else
                 "邻区数据已导入，但该小区没有作为源的邻区配置（请核对是否漏配）"),
    }
