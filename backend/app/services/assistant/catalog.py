"""数据目录（catalog）

"智能搜索"的召回层：把**真实存在**的指标、字段、时间覆盖、粒度一次性告诉模型，
让它按目录选字段，而不是猜列名。目录同样受数据组隔离约束——组外数据不出现。

catalog 里同时给出 QueryPlan 的字段白名单，模型据此生成计划，编译器再按同一份白名单校验。
"""
import json
import threading
from typing import Any, Dict, List, Optional, Set, Tuple

from sqlalchemy import func

from app.core.database import SessionLocal
from app.models.database import (
    Sector, Site, StationMetricRow, StationParamRow, Workbook,
)
from app.services.data_group import group_sql_filter, user_group

from .alarm_query import alarm_coverage
from .ingest_service import METRIC_TYPE, PARAM_TYPE
from .semantic import field_catalog, metric_registry

_MAX_METRIC_NAMES = 60
_MAX_PARAM_KEYS = 40

# catalog 缓存：按 (组, 数据集指纹) 缓存。指纹 = 可见数据集 id+created_at 集合，
# 入库/删除会改变数据集集合 → 指纹变 → 缓存失效。避免每轮对话对千万行指标表
# 做 COUNT(DISTINCT)/DISTINCT 全表扫（"构造 SQL 慢"的根因）。
_CACHE_LOCK = threading.Lock()
_CATALOG_CACHE: Dict[Tuple, Dict[str, Any]] = {}
_SCOPE_CACHE: Dict[Tuple, Dict[str, Any]] = {}


def _group(model, user):
    return group_sql_filter(model.city, model.operator, user)


def _group_key(user) -> Tuple:
    g = user_group(user) if user is not None else None
    return g if g else ("__none__",)


def _dataset_fingerprint(user) -> Tuple:
    """可见助手数据集的轻量指纹（只读 workbooks 元数据表，不扫行表）。"""
    with SessionLocal() as db:
        q = db.query(Workbook.id, Workbook.created_at, Workbook.file_type).filter(
            Workbook.file_type.in_((METRIC_TYPE, PARAM_TYPE, "station_alarms",
                                    "station_neighbors")),
            Workbook.deleted_at.is_(None))
        f = _group(Workbook, user)
        if f is not None:
            q = q.filter(f)
        rows = sorted((r[0], str(r[1]), r[2]) for r in q.all())
    return tuple(rows)


def invalidate_cache() -> None:
    """入库/删除后主动失效（也可由指纹变化自动失效）。"""
    with _CACHE_LOCK:
        _CATALOG_CACHE.clear()
        _SCOPE_CACHE.clear()


def _visible_metric_workbooks(db, user=None):
    q = db.query(Workbook).filter(Workbook.file_type == METRIC_TYPE, Workbook.deleted_at.is_(None))
    f = _group(Workbook, user)
    if f is not None:
        q = q.filter(f)
    return q.all()


def fields_by_metric_id(user=None) -> Dict[str, List[str]]:
    """从可见数据集的真实表头反推 metric_id -> 列名列表（覆盖历史无 metric_id 的行）。"""
    out: Dict[str, List[str]] = {}
    with SessionLocal() as db:
        for wb in _visible_metric_workbooks(db, user):
            try:
                fields = json.loads(wb.metadata_json or "{}").get("fields") or []
            except Exception:
                continue
            for field in fields:
                mid = metric_registry.resolve_column(field)
                if mid:
                    out.setdefault(mid, []).append(field)
    return {mid: sorted(set(names)) for mid, names in out.items()}


def available_metric_ids(user=None) -> Set[str]:
    """数据里可用的 metric_id：入库元数据 metricIds + 真实表头解析 + 行上已盖章 ID。

    优先读元数据（不扫行表）；存量数据集元数据缺 metricIds 时，按 workbook 限定
    查行表 metric_id（有 idx_metric_rows_group_metric 索引， distinct 走索引快），
    避免对千万行做无 workbook 限定的全表 DISTINCT。
    """
    ids: Set[str] = set(fields_by_metric_id(user))
    with SessionLocal() as db:
        for wb in _visible_metric_workbooks(db, user):
            try:
                meta = json.loads(wb.metadata_json or "{}")
            except Exception:  # noqa: BLE001
                meta = {}
            mids = meta.get("metricIds")
            if mids:
                ids.update(m for m in mids if m)
            else:
                # 存量无元数据：按 workbook 限定取已盖章 ID（索引扫描）
                for (mid,) in db.query(StationMetricRow.metric_id).filter(
                        StationMetricRow.workbook_id == wb.id,
                        StationMetricRow.metric_id.isnot(None)).distinct().all():
                    if mid:
                        ids.add(mid)
    return ids


def column_names_for_metric(metric_id: str, user=None) -> List[str]:
    """某口径在可见数据集里的真实列名（编译期回退用）。"""
    return fields_by_metric_id(user).get(metric_id, [])


def _metric_scope(user) -> Dict[str, Any]:
    """指标数据覆盖范围：优先读入库时写好的 Workbook.metadata_json（避免千万行全表扫）。

    元数据缺失的存量数据集回退到行表聚合（仅此类数据集才扫，且按 workbook 限定）。
    """
    total = cells = 0
    starts: List[str] = []
    ends: List[str] = []
    grans: Set[str] = set()
    names: Set[str] = set()
    with SessionLocal() as db:
        for wb in _visible_metric_workbooks(db, user):
            try:
                meta = json.loads(wb.metadata_json or "{}")
            except Exception:  # noqa: BLE001
                meta = {}
            # rowCount/timeRange/granularity/fields 入库时已写好；缺失才按 workbook 限定补算。
            # cellCount 存量多为 None：用列画像里小区名列的 distinct（采样值，O(1) 读元数据），
            # 避免对千万行做 COUNT(DISTINCT cell_name)（冷构建 40s+ 的根因）。
            if meta.get("rowCount") is not None:
                total += int(meta.get("rowCount") or 0)
            elif db.query(StationMetricRow.id).filter(
                    StationMetricRow.workbook_id == wb.id).first() is not None:
                # 仅当确有行时才 COUNT（空壳数据集 first() 走索引 O(1)，避免无谓聚合）
                total += int(db.query(func.count(StationMetricRow.id)).filter(
                    StationMetricRow.workbook_id == wb.id).scalar() or 0)
            cc = meta.get("cellCount")
            if cc is None:
                # 列画像采样 distinct（小区名列，O(1) 读元数据）。存量无画像时不做
                # 千万行 COUNT(DISTINCT)（冷构建 40s+ 根因），cell_count 留待回填脚本补全。
                cc = _cell_count_from_profile(meta)
            cells += int(cc or 0)
            tr = meta.get("timeRange") or []
            if len(tr) == 2 and tr[0]:
                starts.append(str(tr[0]))
                ends.append(str(tr[1]))
            if meta.get("granularity"):
                grans.add(meta["granularity"])
            # 存量缺 timeRange/granularity 元数据：不做行表聚合（冷构建慢点），
            # 由回填脚本补全；目录覆盖范围以已有元数据为准。
            fields = meta.get("fields")
            if fields:
                names.update(fields)
            # 存量无 fields 元数据：不做千万行 DISTINCT metric_name（无 workbook 前缀索引，
            # 冷构建 76s+ 根因）。列名清单留待回填脚本补全；口径解析由 fields_by_metric_id 兜底。
    return {
        "row_count": total,
        "cell_count": cells,
        "time_range": [min(starts) if starts else None, max(ends) if ends else None],
        "granularities": sorted(grans),
        "column_names": sorted(names)[:_MAX_METRIC_NAMES],
    }


def _cell_count_from_profile(meta: Dict[str, Any]) -> Optional[int]:
    """从列画像取小区名列的采样 distinct（O(1) 读元数据，不扫行表）。"""
    cols = meta.get("columns") or {}
    for name, spec in cols.items():
        if not isinstance(spec, dict):
            continue
        if spec.get("role") == "dimension" and any(
                k in name for k in ("小区名", "小区名称", "CELL NAME", "DU物理小区名称")):
            d = spec.get("distinct")
            if d is not None:
                return int(d)
    return None


def _sector_scope(user) -> Dict[str, Any]:
    with SessionLocal() as db:
        f = _group(Sector, user)
        q = db.query(func.count(Sector.id))
        if f is not None:
            q = q.filter(f)
        total = q.scalar() or 0

        # 制式在 sites 表上（sectors 无该列）
        sf = group_sql_filter(Site.city, Site.operator, user)
        nq = db.query(Site.network_type)
        if sf is not None:
            nq = nq.filter(sf)
        nets = sorted({r[0] for r in nq.distinct().all() if r[0]})

        freq_q = db.query(func.min(Sector.frequency), func.max(Sector.frequency))
        tac_q = db.query(func.count(func.distinct(Sector.tac)))
        if f is not None:
            freq_q = freq_q.filter(f)
            tac_q = tac_q.filter(f)
        fmin, fmax = freq_q.one()
        tac_count = tac_q.scalar() or 0

    return {
        "cell_count": int(total),
        "network_types": nets,
        "frequency_range": [fmin, fmax],
        "tac_count": int(tac_count),
    }


def _param_scope(user) -> Dict[str, Any]:
    """参数数据集：从 Workbook.metadata_json 的列画像里取动态参数键。"""
    with SessionLocal() as db:
        q = db.query(Workbook).filter(Workbook.file_type == PARAM_TYPE, Workbook.deleted_at.is_(None))
        f = _group(Workbook, user)
        if f is not None:
            q = q.filter(f)
        workbooks = q.all()
        row_q = db.query(func.count(StationParamRow.id))
        rf = _group(StationParamRow, user)
        if rf is not None:
            row_q = row_q.filter(rf)
        total = row_q.scalar() or 0

    keys: List[str] = []
    for wb in workbooks:
        try:
            meta = json.loads(wb.metadata_json or "{}")
        except Exception:
            continue
        for col, spec in (meta.get("columns") or {}).items():
            if col.startswith("_") or not isinstance(spec, dict):
                continue
            if spec.get("role") == "metric" and col not in keys:
                keys.append(col)
    return {"row_count": int(total), "dataset_count": len(workbooks),
            "param_keys": keys[:_MAX_PARAM_KEYS]}


def _alarm_scope(user) -> Optional[Dict[str, Any]]:
    """告警数据覆盖范围（只读数据集元数据）。无告警数据返回 None。"""
    with SessionLocal() as db:
        return alarm_coverage(db, user)


def build_catalog(user=None) -> Dict[str, Any]:
    """数据目录（按组+数据集指纹缓存）。

    每轮对话都会调用本函数构建 system prompt；缓存命中时直接返回，
    数据集增删（指纹变化）或显式 invalidate_cache 后重建。
    """
    key = (_group_key(user), _dataset_fingerprint(user))
    with _CACHE_LOCK:
        cached = _CATALOG_CACHE.get(key)
    if cached is not None:
        return cached

    metrics = _metric_scope(user)
    ids = available_metric_ids(user)
    metrics["resolved_metric_ids"] = sorted(ids)
    metrics["definitions"] = [d for d in metric_registry.describe()
                              if not ids or d["metric_id"] in ids or d["aggregation"] == "ratio"]
    cat = {
        "metrics": metrics,
        "sectors": _sector_scope(user),
        "params": _param_scope(user),
        "alarms": _alarm_scope(user),
        "fields": {ds: field_catalog.fields_of(ds) for ds in field_catalog.DATASETS},
    }
    with _CACHE_LOCK:
        _CATALOG_CACHE.clear()  # 只保留最新指纹，避免旧组缓存堆积
        _CATALOG_CACHE[key] = cat
    return cat


_CATEGORY_LABELS = {
    "access": "接入", "drop": "掉线", "handover": "切换", "coverage": "覆盖",
    "uplink": "上行干扰", "capacity": "容量", "quality": "质量", "traffic": "流量",
    "voice": "语音", "availability": "可用率", "other": "其他",
}


def render_prompt(cat: Dict[str, Any]) -> str:
    """把目录压成短提示词（按类别计数 + 每类 3 个例子，完整清单按需调 catalog）。"""
    lines: List[str] = []
    sec = cat.get("sectors") or {}
    lines.append(
        f"【全量工参】扇区 {sec.get('cell_count', 0)} 行，制式 {sec.get('network_types') or '无'}，"
        f"TAC 数 {sec.get('tac_count', 0)}，频点范围 {sec.get('frequency_range')}")

    met = cat.get("metrics") or {}
    tr = met.get("time_range") or [None, None]
    lines.append(
        f"【性能指标】{met.get('row_count', 0)} 行，{met.get('cell_count', 0)} 个小区，"
        f"时间 {tr[0] or '无'} ~ {tr[1] or '无'}，粒度 {met.get('granularities') or '无'}")

    defs = met.get("definitions") or []
    if defs:
        by_category: Dict[str, List[str]] = {}
        for item in defs:
            by_category.setdefault(item.get("category") or "other", []).append(item["name"])
        summary = "；".join(
            f"{_CATEGORY_LABELS.get(category, category)} {len(names)} 个：{'、'.join(names[:3])}"
            for category, names in by_category.items())
        lines.append(f"【口径目录】共 {len(defs)} 条，{summary}")
    names = met.get("column_names") or []
    if names:
        lines.append(f"【指标列名】共 {len(names)} 列，示例：{'、'.join(names[:10])}；"
                     "完整清单与口径 ID 用 catalog 工具获取")
    lines.append("【查询约束】聚合/趋势/TopN 必须走 analyze(QueryPlan)；口径冲突时先用 metric_id 消歧")

    par = cat.get("params") or {}
    if par.get("row_count"):
        lines.append(f"【无线参数】{par.get('row_count')} 行，"
                     f"参数项 {par.get('param_keys') or '无'}")

    alm = cat.get("alarms")
    if alm:
        span = alm.get("time_range") or ["无", "无"]
        lines.append(f"【历史告警】{alm.get('datasets')} 个数据集，{alm.get('row_count')} 条，"
                     f"覆盖 {alm.get('cell_count')} 个小区，时间 {span[0]} ~ {span[1]}；"
                     f"告警问题调 query_cell_alarms")

    fields = cat.get("fields") or {}
    for ds in ("metrics", "sectors"):
        names = [f["name"] for f in fields.get(ds) or []]
        if names:
            lines.append(f"【{ds} 可用字段】" + "、".join(names[:30]))
    return "\n".join(lines)
