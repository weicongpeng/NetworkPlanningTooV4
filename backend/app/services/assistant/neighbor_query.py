"""网管邻区关系查询（只读，组隔离）。

诊断邻区槽位与对话工具共用：优先按源小区名精确匹配 station_neighbor_rows，
名字未命中时按工参主键（LTE enb+cell / NR mcc+mnc+gnb+cell）回退。
返回真实网管邻区对（关系类型/目标主键/外部标记），无数据时由调用方回退地理最近邻。
"""
from typing import Any, Dict, List, Optional

from app.models.database import Sector, Site, StationNeighborRow, Workbook
from app.services.data_group import group_sql_filter

from .active_datasets import active_workbook_ids
from .identity import cell_key

_MAX_ROWS = 100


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


def query_cell_neighbors(cell_name: str, user=None,
                         limit: int = _MAX_ROWS) -> Dict[str, Any]:
    """某小区的网管邻区关系（源=该小区）。无邻区数据返回 available=False。"""
    with _session_factory()() as db:
        f = group_sql_filter(StationNeighborRow.city, StationNeighborRow.operator, user)
        base = db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id.in_(
                active_workbook_ids(db, "station_neighbors", user)))
        if f is not None:
            base = base.filter(f)
        if base.first() is None:
            return {"cell_name": cell_name, "available": False,
                    "message": "尚未导入邻区关系数据（请在【数据管理】导入网管邻区导出）"}

        rows = base.filter(StationNeighborRow.source_cell_name == cell_name).limit(limit).all()
        matched_by = "cell_name"
        if not rows:
            keys = _source_keys(db, cell_name, user)
            if keys.get("network_type") == "LTE" and keys.get("enb_id"):
                rows = base.filter(
                    StationNeighborRow.source_enb_id == keys["enb_id"],
                    StationNeighborRow.source_cell_id == keys["cell_id"],
                ).limit(limit).all()
                matched_by = "lte_key"
            elif keys.get("network_type") == "NR" and keys.get("gnb_id"):
                rows = base.filter(
                    StationNeighborRow.source_gnb_id == keys["gnb_id"],
                    StationNeighborRow.source_cell_id == keys["cell_id"],
                ).limit(limit).all()
                matched_by = "nr_key"
        total = len(rows)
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
                "target_cell_name": r.target_cell_name,
                "target_enb_id": r.target_enb_id,
                "target_gnb_id": r.target_gnb_id,
                "target_cell_id": r.target_cell_id,
                "target_mcc": r.target_mcc,
                "target_mnc": r.target_mnc,
                "is_external": bool(r.is_external),
                "relation_sheet": r.relation_sheet,
            })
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
