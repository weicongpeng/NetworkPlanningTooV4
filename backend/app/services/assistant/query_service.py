"""网优助手查询工具（只读）

所有数值都由这里用 SQL 计算后返回，LLM 只负责组织语言，不产出数字。

- data_overview:   已导入数据集概览 + 数据目录（字段/口径/时间覆盖）
- catalog:         数据目录（模型据此生成查询计划）
- search_cells:    小区检索（exact > prefix > contains 分层，按组隔离）
- get_cell_params: 某小区无线参数（键值）
- get_cell_workparams: 某小区全量工参（坐标/PCI/TAC/频点/方位角）
- analyze:         QueryPlan 驱动的聚合分析（跨表、TopN、趋势、对比）→ 行 + 图 + 取数配方
- find_nearby_sites: 周边小区（bbox 预过滤 + haversine）
- query_cell_alarms: 某小区时间窗内告警（小区级精确 + 站点级经工参网元关联）
"""
import json
import math
from typing import Any, Dict, List, Optional, Tuple

from sqlalchemy import func

from app.core.database import SessionLocal
from app.models.database import (
    Sector, Site, StationMetricRow, StationParamRow, Workbook,
)
from app.services.data_group import group_sql_filter

from . import catalog, chart_spec, compiler, executor, provenance
from .alarm_query import alarm_coverage, query_cell_alarms  # noqa: F401  对话工具统一从本模块分发
from .ingest_service import list_datasets
from .query_plan import MAX_METRICS_CHAT, PlanError, validate_plan
from .semantic import metric_registry

_MAX_ROWS = 200
_MAX_ROWS_FOR_MODEL = 30


# ---------------------------------------------------------------- 数据概览/目录

def data_overview(user=None) -> Dict[str, Any]:
    """汇总模型可读的全部数据：数据集 + 全量工参 + 数据目录。"""
    with SessionLocal() as db:
        q = db.query(Workbook).filter(Workbook.file_type == "full_params", Workbook.deleted_at.is_(None))
        f = group_sql_filter(Workbook.city, Workbook.operator, user)
        if f is not None:
            q = q.filter(f)
        full_wbs = q.all()
        full_params = [{
            "name": w.name, "id": w.id,
            "network_types": w.network_types,
            "site_count": db.query(Site).filter(Site.workbook_id == w.id).count(),
            "sector_count": db.query(Sector).filter(Sector.workbook_id == w.id).count(),
        } for w in full_wbs]
    cat = catalog.build_catalog(user)
    return {
        "assistant_datasets": list_datasets(user),
        "full_params": full_params,
        "catalog_summary": catalog.render_prompt(cat),
        "hint": ("全量工参与数据集均按（地市+运营商）组隔离；指标聚合/趋势/排名/TopN/跨表对比"
                 "统一用 analyze（传 QueryPlan），不要再按小区逐个猜列名。"),
    }


def get_catalog(user=None) -> Dict[str, Any]:
    cat = catalog.build_catalog(user)
    return {**cat, "rendered": catalog.render_prompt(cat)}


# ---------------------------------------------------------------- 小区检索

def _cell_candidates(db, keyword: str, user=None, limit: int = 10) -> List[str]:
    """候选小区名：先查全量工参扇区（有 idx_sectors_name 索引）。

    工参已覆盖全部小区，精确/前缀命中即返回，不再对千万行指标/参数大表做
    LIKE '%kw%' 全表扫（无法走索引，是检索慢的根因）。仅当工参完全无命中时，
    才回退扫参数/指标表（此时结果集小，且按组+limit 限定）。
    """
    names: List[str] = []
    sector_filter = group_sql_filter(Sector.city, Sector.operator, user)
    sector_q = db.query(Sector.name).filter(Sector.name.like(f"%{keyword}%"))
    if sector_filter is not None:
        sector_q = sector_q.filter(sector_filter)
    sector_names = sorted({n for (n,) in sector_q.distinct().limit(limit).all() if n})
    if sector_names:
        # 工参有命中（含精确/前缀/包含）：直接返回，不扫大表
        return sector_names
    for model in (StationParamRow, StationMetricRow):
        col = model.cell_name
        q = db.query(col).filter(col.like(f"%{keyword}%"))
        f = group_sql_filter(model.city, model.operator, user)
        if f is not None:
            q = q.filter(f)
        for (name,) in q.distinct().limit(limit).all():
            if name and name not in names:
                names.append(str(name))
    return names


def _rank_names(candidates: List[str], keyword: str) -> List[str]:
    """分层：完全相等 > 前缀 > 包含。避免 "AAU3" 命中一堆远房小区时随机取第一个。"""
    key = keyword.strip().lower()

    def score(name: str) -> Tuple[int, int, str]:
        low = name.lower()
        if low == key:
            return (0, len(name), name)
        if low.startswith(key):
            return (1, len(name), name)
        return (2, len(name), name)

    return sorted(set(candidates), key=score)


def _resolve_cell_name(db, name: str, user=None) -> Tuple[Optional[str], List[str]]:
    """把用户给的小区名解析成唯一名字；解析不唯一返回 (None, 候选)。"""
    key = (name or "").strip()
    if not key:
        return (None, [])
    candidates = _cell_candidates(db, key, user)
    ranked = _rank_names(candidates, key)
    if not ranked:
        return (None, [])
    if ranked[0].lower() == key.lower():
        return (ranked[0], [])
    prefix_hits = [c for c in ranked if c.lower().startswith(key.lower())]
    if len(prefix_hits) == 1:
        return (prefix_hits[0], [])
    contains_hits = [c for c in ranked if key.lower() in c.lower()]
    if len(contains_hits) == 1:
        return (contains_hits[0], [])
    return (None, (prefix_hits or contains_hits or ranked)[:10])


def search_cells(keyword: str, user=None, network_type: str = "",
                 limit: int = 30) -> Dict[str, Any]:
    """按名称片段检索小区，返回候选（按精确度排序）。"""
    if not keyword:
        return {"cells": [], "count": 0}
    with SessionLocal() as db:
        names = _rank_names(_cell_candidates(db, keyword, user, limit=limit * 3), keyword)
    if network_type:
        with SessionLocal() as db:
            q = db.query(Sector.name).filter(
                Sector.name.in_(names[:200]),
                Sector.network_type == network_type.upper())
            f = group_sql_filter(Sector.city, Sector.operator, user)
            if f is not None:
                q = q.filter(f)
            kept = {r[0] for r in q.all()}
        names = [n for n in names if n in kept]
    return {"keyword": keyword, "cells": names[:limit], "count": len(names[:limit])}


def param_dataset_summary(user=None) -> Dict[str, Any]:
    """本组基站参数数据集的覆盖情况（只读数据集元数据），用于说明"参数中查不到某小区"的原因。"""
    with SessionLocal() as db:
        q = db.query(Workbook.name).filter(
            Workbook.file_type == "station_params", Workbook.deleted_at.is_(None))
        f = group_sql_filter(Workbook.city, Workbook.operator, user)
        if f is not None:
            q = q.filter(f)
        names = [row[0] for row in q.all()]
        cells = db.query(func.count(StationParamRow.cell_name.distinct())).select_from(StationParamRow)
        f = group_sql_filter(StationParamRow.city, StationParamRow.operator, user)
        if f is not None:
            cells = cells.filter(f)
        cell_count = cells.scalar() or 0
    return {"datasets": len(names), "cells": cell_count, "names": names}


def merge_param_rows(rows: List[Any]) -> Dict[str, str]:
    """同一小区的多行参数（PLMN 分支 × 网管对象 × 目标频点）合并成键值对。

    各行取值一致记单值；不一致时用 " | " 连接全部不同取值，保留"按分支/频点不同"这一事实。
    单元格本身含多个实例（形如 "-95|\n-109"）时先按竖线拆开，结果按数值排序，保证同一小区每次一致。
    """
    order: List[str] = []
    values: Dict[str, set] = {}
    for row in rows:
        try:
            params = json.loads(row.params_json or "{}")
        except (TypeError, ValueError):
            continue
        for key, value in params.items():
            parts = [part.strip() for part in str(value).split("|") if part.strip()]
            if not parts:
                continue
            if key not in values:
                values[key] = set()
                order.append(key)
            values[key].update(parts)

    def _sorted(parts: set) -> List[str]:
        def sort_key(part: str):
            try:
                return (0, float(part))
            except ValueError:
                return (1, part)
        return sorted(parts, key=sort_key)

    return {key: " | ".join(_sorted(values[key])) for key in order}


def get_cell_params(cell_name: str, user=None) -> Dict[str, Any]:
    """取某小区全部基站参数行并合并（同一小区按 PLMN 分支与目标频点存多行）。"""
    with SessionLocal() as db:
        if db.query(StationParamRow.id).first() is None:
            summary = param_dataset_summary(user)
            if summary["datasets"]:
                message = (f"「{cell_name}」未包含在已导入的基站参数数据集中：共 {summary['datasets']} 个包、"
                           f"只覆盖 {summary['cells']} 个小区；请在【网优助手 → 数据集】导入该小区的 RANCM 参数包")
            else:
                message = "尚未导入任何基站参数数据"
            return {"cell_name": cell_name, "found": False, "message": message}
        resolved, candidates = _resolve_cell_name(db, cell_name, user)
        if not resolved:
            return {"cell_name": cell_name, "found": False, "candidates": candidates,
                    "message": (f"未唯一确定「{cell_name}」，请用候选中的精确名称重问"
                                if candidates else f"未找到名称含「{cell_name}」的参数记录")}
        q = db.query(StationParamRow).filter(StationParamRow.cell_name == resolved)
        f = group_sql_filter(StationParamRow.city, StationParamRow.operator, user)
        if f is not None:
            q = q.filter(f)
        rows = q.order_by(StationParamRow.created_at.desc(), StationParamRow.id.desc()).all()
        if not rows:
            summary = param_dataset_summary(user)
            if summary["datasets"]:
                message = (f"「{resolved}」未包含在已导入的基站参数数据集中：共 {summary['datasets']} 个包、"
                           f"只覆盖 {summary['cells']} 个小区；请在【网优助手 → 数据集】导入该小区的 RANCM 参数包")
            else:
                message = f"「{resolved}」在参数数据集中不存在：尚未导入任何基站参数数据"
            return {"cell_name": resolved, "found": False, "message": message}
        wb = db.query(Workbook).filter_by(id=rows[0].workbook_id).first()
        plmns = sorted({f"{row.mcc}-{str(row.mnc).zfill(2)}" for row in rows if row.mcc and row.mnc})
    params = merge_param_rows(rows)
    return {
        "cell_name": rows[0].cell_name, "found": True,
        "network_type": rows[0].network_type,
        "source_file": wb.name if wb else None,
        "params": params, "param_count": len(params),
        "param_rows": len(rows), "plmns": plmns,
    }


def get_cell_workparams(cell_name: str, user=None) -> Dict[str, Any]:
    """从全量工参取小区规划数据：经纬度/方位角/PCI/TAC/频点/制式。"""
    with SessionLocal() as db:
        resolved, candidates = _resolve_cell_name(db, cell_name, user)
        if not resolved:
            return {"cell_name": cell_name, "found": False, "candidates": candidates,
                    "message": (f"未唯一确定「{cell_name}」，请用候选中的精确名称重问"
                                if candidates else f"全量工参中未找到「{cell_name}」")}
        q = db.query(Sector).filter(Sector.name == resolved)
        f = group_sql_filter(Sector.city, Sector.operator, user)
        if f is not None:
            q = q.filter(f)
        sec = q.first()
        if not sec:
            return {"cell_name": resolved, "found": False,
                    "message": f"「{resolved}」在全量工参中不存在"}
        site = db.query(Site).filter_by(id=sec.site_id_fk).first() if sec.site_id_fk else None
        return {
            "cell_name": sec.name, "found": True,
            "cell_id": sec.sector_id,
            # 制式在 sites 表上，sectors 无该列
            "network_type": site.network_type if site else None,
            "longitude": sec.longitude, "latitude": sec.latitude,
            "azimuth": sec.azimuth, "height": sec.height,
            "pci": sec.pci, "tac": sec.tac, "frequency": sec.frequency,
            "site_id": site.site_id if site else None,
            "site_name": site.name if site else None,
        }


# ---------------------------------------------------------------- 分析

def analyze(plan_dict: Dict[str, Any], user=None,
            timeout: float = executor.DEFAULT_TIMEOUT_SECONDS,
            max_metrics: int = MAX_METRICS_CHAT) -> Dict[str, Any]:
    """按 QueryPlan 做聚合分析，返回可核对的数字 + 图表 + 取数配方。"""
    try:
        plan = validate_plan(plan_dict, max_metrics=max_metrics)
        available = catalog.available_metric_ids(user)
        compiled = compiler.compile_plan(plan, user, available)
        result = executor.execute(compiled.sql, compiled.params, timeout=timeout)
    except PlanError as exc:
        return {"ok": False, "error": str(exc),
                "hint": "字段/图型/聚合方式须按数据目录（catalog）给出的名称填写"}
    except executor.QueryTimeout as exc:
        return {"ok": False, "error": str(exc),
                "hint": "请缩小时间范围、减少分组维度或提高 limit"}
    except FileNotFoundError as exc:
        return {"ok": False, "error": str(exc)}

    prov = provenance.build(plan, compiled, row_count=result["row_count"],
                            elapsed_ms=result["elapsed_ms"])
    note = "；".join(compiled.degraded)

    dim_labels = _unique_labels([d["label"] for d in compiled.dimension_meta])
    metric_labels = _unique_labels([m["metric"] for m in compiled.metric_meta],
                                   reserved=dim_labels)
    rows = _rename_rows(result["rows"], dim_labels, metric_labels)
    units = [m.get("unit", "") for m in compiled.metric_meta]
    is_time_dim = any(d.get("field") == "metric_time" for d in compiled.dimension_meta)
    # 图表展示名用注册表中文名（tooltip/图例与界面语言一致），行键仍是 metric_id
    display_names = [(metric_registry.get(m.get("metric_id")) or {}).get("name")
                     or m.get("metric") for m in compiled.metric_meta]
    charts = chart_spec.build_charts(rows, dim_labels, metric_labels, units,
                                     is_time_dim=is_time_dim,
                                     requested=plan.chart, note=note,
                                     display_names=display_names)
    truncated = len(rows) > _MAX_ROWS_FOR_MODEL
    columns = dim_labels + metric_labels

    # 空结果 ≠ 0：必须区分"没有数据"与"指标值就是 0"，否则模型会把空结果说成 0
    if not rows:
        return {"ok": True, "row_count": 0, "columns": columns, "rows": [],
                "truncated": False, "recipe": provenance.describe(prov),
                "note": "未匹配到任何数据（不是 0 值），请确认指标名、过滤条件与时间范围",
                "artifacts": {"charts": [], "table": {"columns": columns, "rows": []},
                              "provenance": prov}}
    if metric_labels and all(all(row.get(m) is None for m in metric_labels) for row in rows):
        return {"ok": False, "error": "没有匹配到任何指标数据",
                "hint": "指标名可能不在口径注册表里，先用 catalog 查看真实指标列名与时间范围"}

    return {
        "ok": True,
        "row_count": result["row_count"],
        "elapsed_ms": result["elapsed_ms"],
        "columns": columns,
        "rows": rows[:_MAX_ROWS_FOR_MODEL],
        "truncated": truncated,
        "recipe": provenance.describe(prov),
        "note": note or None,
        "artifacts": {
            "charts": charts,
            "table": {"columns": columns, "rows": rows[:_MAX_ROWS]},
            "provenance": prov,
        },
    }


def _unique_labels(labels: List[str], reserved: Optional[List[str]] = None) -> List[str]:
    """同一查询里出现重复展示名时加序号，保证结果行可按名取值。"""
    seen = list(reserved or [])
    out: List[str] = []
    for label in labels:
        name = label
        i = 2
        while name in seen:
            name = f"{label} ({i})"
            i += 1
        seen.append(name)
        out.append(name)
    return out


def _rename_rows(rows: List[Dict[str, Any]], dim_labels: List[str],
                 metric_labels: List[str]) -> List[Dict[str, Any]]:
    """把 SQL 别名 d0../m0.. 换成可读列名（模型与前端都按展示名取值）。"""
    keys = [f"d{i}" for i in range(len(dim_labels))]
    keys += [f"m{j}" for j in range(len(metric_labels))]
    labels = list(dim_labels) + list(metric_labels)
    return [{label: row.get(key) for label, key in zip(labels, keys)} for row in rows]


# ---------------------------------------------------------------- 周边

def _haversine_km(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    r = 6371.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = math.radians(lat2 - lat1)
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.atan2(math.sqrt(a), math.sqrt(1 - a))


def find_nearby_sites(site_name: str, radius_km: float = 1.0,
                      network_type: str = "", user=None) -> Dict[str, Any]:
    """以某小区为中心的周边小区清单（bbox 预过滤 + haversine 精算）。"""
    with SessionLocal() as db:
        resolved, candidates = _resolve_cell_name(db, site_name, user)
        if not resolved:
            return {"site_name": site_name, "found": False, "candidates": candidates,
                    "message": (f"未唯一确定「{site_name}」，请用候选中的精确名称重问"
                                if candidates else f"全量工参中未找到「{site_name}」的坐标")}
        cq = db.query(Sector).filter(Sector.name == resolved,
                                     Sector.longitude.isnot(None),
                                     Sector.latitude.isnot(None))
        cf = group_sql_filter(Sector.city, Sector.operator, user)
        if cf is not None:
            cq = cq.filter(cf)
        center = cq.first()
        if not center:
            return {"site_name": resolved, "found": False,
                    "message": f"「{resolved}」没有经纬度，无法做距离查询"}

        lat_delta = radius_km / 111.32
        lon_delta = radius_km / max(111.32 * math.cos(math.radians(center.latitude)), 1e-6)
        # 制式在 sites 表上（sectors 无该列），关联站点取 network_type
        tq = (db.query(Sector, Site.network_type)
              .outerjoin(Site, Site.id == Sector.site_id_fk)
              .filter(
                  Sector.longitude.isnot(None), Sector.latitude.isnot(None),
                  Sector.latitude.between(center.latitude - lat_delta,
                                          center.latitude + lat_delta),
                  Sector.longitude.between(center.longitude - lon_delta,
                                           center.longitude + lon_delta),
              ))
        tf = group_sql_filter(Sector.city, Sector.operator, user)
        if tf is not None:
            tq = tq.filter(tf)
        net = (network_type or "").upper()
        if net:
            tq = tq.filter(Site.network_type == net)
        targets = tq.all()

    out = []
    for t, cell_net in targets:
        dist = _haversine_km(center.longitude, center.latitude, t.longitude, t.latitude)
        if dist <= radius_km:
            out.append({
                "cell_name": t.name, "network_type": cell_net,
                "longitude": t.longitude, "latitude": t.latitude,
                "distance_km": round(dist, 3),
            })
    out.sort(key=lambda x: x["distance_km"])
    return {
        "site_name": center.name, "found": True,
        "center": [center.longitude, center.latitude],
        "radius_km": radius_km, "network_filter": network_type or "全部",
        "count": len(out),
        "chart": {
            "type": "scatter",
            "title": f"{center.name} 周边 {radius_km}km {network_type or ''}小区分布",
            "points": [{"name": o["cell_name"], "net": o["network_type"],
                        "value": [o["longitude"], o["latitude"]],
                        "distance_km": o["distance_km"]} for o in out],
            "center": [center.longitude, center.latitude],
        },
        "sites": out[:_MAX_ROWS],
    }


# 地图渲染的最大扇区数（超过按距离分层抽样，保证大半径仍能看出范围）
_MAX_MAP_SECTORS = 600


def _map_site_key(sector: Dict[str, Any]) -> str:
    """同一基站的扇区归为一组：优先站名，缺失时按坐标归并。"""
    name = sector.get("site_name")
    if name:
        return f"name:{name}"
    lon = round(float(sector.get("longitude") or 0), 5)
    lat = round(float(sector.get("latitude") or 0), 5)
    return f"coord:{lon}:{lat}"


def _sample_map_sectors(sectors: List[Dict[str, Any]], limit: int) -> List[Dict[str, Any]]:
    """按基站整站抽样：近处保留密度，远端均匀抽站，避免同站只剩单个扇区。"""
    if len(sectors) <= limit:
        return sectors
    groups: Dict[str, List[Dict[str, Any]]] = {}
    for sector in sectors:
        groups.setdefault(_map_site_key(sector), []).append(sector)
    group_list = sorted(groups.values(),
                        key=lambda group: min(s["distance_km"] for s in group))
    target_groups = [g for g in group_list if any(s.get("is_target") for s in g)]
    other_groups = [g for g in group_list if not any(s.get("is_target") for s in g)]

    picked = list(target_groups)
    used = sum(len(g) for g in picked)
    near_budget = max(0, limit // 2 - used)
    near_used, rest_start = 0, 0
    for index, group in enumerate(other_groups):
        if near_used >= near_budget:
            rest_start = index
            break
        picked.append(group)
        used += len(group)
        near_used += len(group)
    else:
        rest_start = len(other_groups)

    rest = other_groups[rest_start:]
    budget = max(0, limit - used)
    if rest and budget:
        avg_group_size = max(1, sum(len(g) for g in rest) / len(rest))
        max_groups = min(len(rest), max(1, int(budget // avg_group_size)))
        step = max(1, len(rest) / max_groups)
        for index in range(max_groups):
            group = rest[min(int(index * step), len(rest) - 1)]
            if group in picked:
                continue
            picked.append(group)
            used += len(group)
            if used >= limit:
                break

    return sorted((s for group in picked for s in group),
                  key=lambda s: s["distance_km"])


def find_nearby_sectors_map(cell_name: str, radius_km: float = 1.0,
                            user=None) -> Dict[str, Any]:
    """诊断迷你地图数据：中心小区 + 周边 4G/5G 扇区的完整工参（含 PCI/TAC/频点/方位角）。

    与 find_nearby_sites 的区别：不限制式、带规划核查所需全部字段，并按逻辑小区自然键
    去重（工参表存在多工作簿重复导入）。
    """
    with SessionLocal() as db:
        resolved, candidates = _resolve_cell_name(db, cell_name, user)
        if not resolved:
            return {"cell_name": cell_name, "found": False, "candidates": candidates,
                    "message": (f"未唯一确定「{cell_name}」，请用候选中的精确名称"
                                if candidates else f"全量工参中未找到「{cell_name}」的坐标")}
        cq = db.query(Sector).filter(Sector.name == resolved,
                                     Sector.longitude.isnot(None),
                                     Sector.latitude.isnot(None))
        cf = group_sql_filter(Sector.city, Sector.operator, user)
        if cf is not None:
            cq = cq.filter(cf)
        center = cq.first()
        if not center:
            return {"cell_name": resolved, "found": False,
                    "message": f"「{resolved}」没有经纬度，无法渲染地图"}

        lat_delta = radius_km / 111.32
        lon_delta = radius_km / max(111.32 * math.cos(math.radians(center.latitude)), 1e-6)
        tq = (db.query(Sector, Site.network_type, Site.name.label("site_name"),
                       Site.site_id.label("site_code"))
              .outerjoin(Site, Site.id == Sector.site_id_fk)
              .filter(
                  Sector.longitude.isnot(None), Sector.latitude.isnot(None),
                  Sector.latitude.between(center.latitude - lat_delta,
                                          center.latitude + lat_delta),
                  Sector.longitude.between(center.longitude - lon_delta,
                                           center.longitude + lon_delta)))
        tf = group_sql_filter(Sector.city, Sector.operator, user)
        if tf is not None:
            tq = tq.filter(tf)
        rows = tq.all()

    def _nat(sec):
        return (
            (sec.name or "").strip(),
            round(float(sec.longitude), 7), round(float(sec.latitude), 7),
            _safe_int(sec.pci), _safe_float(sec.azimuth),
            round(_safe_float(sec.frequency), 3) if _safe_float(sec.frequency) is not None else None,
        )

    target_key = _nat(center)
    deduped: Dict[tuple, Dict[str, Any]] = {}
    for sec, net, site_name, site_code in rows:
        dist = _haversine_km(center.longitude, center.latitude, sec.longitude, sec.latitude)
        if dist > radius_km:
            continue
        key = _nat(sec)
        is_target = key == target_key
        if key in deduped:
            deduped[key]["is_target"] = deduped[key]["is_target"] or is_target
            continue
        deduped[key] = {
            "cell_name": sec.name,
            "site_name": site_name,
            "site_code": site_code,
            "network_type": net,
            "longitude": sec.longitude,
            "latitude": sec.latitude,
            "azimuth": _safe_float(sec.azimuth),
            "beamwidth": _safe_float(sec.beamwidth),
            "height": _safe_float(sec.height),
            "pci": _safe_int(sec.pci),
            "tac": _safe_int(sec.tac),
            "frequency": _safe_float(sec.frequency),
            "cell_cover_type": _safe_int(sec.cell_cover_type),
            "distance_km": round(dist, 3),
            "is_target": is_target,
        }

    sectors = sorted(deduped.values(), key=lambda x: x["distance_km"])
    truncated = len(sectors) > _MAX_MAP_SECTORS
    return {
        "cell_name": center.name, "found": True,
        "center": [center.longitude, center.latitude],
        "radius_km": radius_km,
        "count": len(sectors),
        "truncated": truncated,
        "sectors": _sample_map_sectors(sectors, _MAX_MAP_SECTORS),
    }


def _safe_int(value):
    try:
        return int(float(value)) if value is not None else None
    except (TypeError, ValueError):
        return None


def _safe_float(value):
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None
