"""基站参数/指标/告警文件解析入库

设计：
- 参数文件（无时间列）→ station_param_rows 宽表：非维度列全部进 params_json
- 指标文件（有时间列）→ station_metric_rows 长表：melt 成 小区×时间×指标
- 告警文件（网管历史告警导出）→ station_alarm_rows：列映射见 alarm_ingest
- 维度列（小区名/基站ID/小区ID/制式/时间）按关键词自动识别，识别失败显式报错
- 单文件 zip（网管导出包）直接内存解包读取，不落盘
"""
import io
import json
import logging
import math
import queue
import shutil
import threading
import time
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, BinaryIO, Dict, List, Optional, Tuple

import pandas as pd
from sqlalchemy import delete, or_, select

from app.core.config import settings
from app.core.database import SessionLocal
from app.models.database import Sector, Site, StationAlarmRow, StationParamRow, StationMetricRow, Workbook
from .alarm_ingest import ALARM_COLUMNS, build_alarm_rows, map_alarm_columns
from .semantic import metric_registry, profile

# 时间窗替换/告警去重时 IN 子句的批大小（SQLite 变量上限 999，留余量）
_IN_BATCH = 400

logger = logging.getLogger(__name__)

# 已删数据集的遗留行清理：单文件可达数百万行，一次性 DELETE 会把请求拖到
# 超时并长时间占库，改为常驻线程按小批删除 + 限速。
_ROW_CLEANUP_BATCH = 20000
_ROW_CLEANUP_QUEUE: "queue.Queue[str]" = queue.Queue()
_ROW_CLEANUP_STARTED = False
_ROW_CLEANUP_GUARD = threading.Lock()

PARAM_TYPE = "station_params"
METRIC_TYPE = "station_metrics"
ALARM_TYPE = "station_alarms"
DATASET_TYPES = (PARAM_TYPE, METRIC_TYPE, ALARM_TYPE)
_BATCH = 5000
_TABLE_SUFFIXES = (".xlsx", ".xls", ".csv", ".txt")

# 维度列识别关键词（小写包含匹配）
_CELL_NAME_KEYS = ["小区名", "小区名称", "sector name", "cell name", "小区中文名", "小区"]
_SITE_ID_KEYS = ["基站id", "基站编号", "基站标识", "site id", "siteid", "enodeb", "gnodeb", "nodeb", "基站"]
_CELL_ID_KEYS = ["小区id", "小区编号", "小区标识", "cell id", "cellid", "local cell", "本地小区"]
_NETWORK_KEYS = ["网络制式", "网络类型", "制式", "network type", "网别", "网络"]
_TIME_KEYS = ["统计时间", "开始时间", "采集时间", "时间", "日期", "粒度", "time", "date", "时段"]
# 指标列判定关键词（数值列名命中任一即视为指标）
_METRIC_KEYS = ["率", "次数", "数量", "总量", "流量", "时延", "时长", "负荷", "用户数",
                "prb", "吞吐", "速率", "掉线", "接通", "切换", "覆盖", "电平", "质量",
                "rsrp", "sinr", "rrc", "erab", "掉话", "拥塞", "利用率", "话务量"]


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _norm_col(name: Any) -> str:
    return str(name).strip().replace("\n", "").replace("\r", "")


def _match_col(columns: List[str], keywords: List[str]) -> Optional[str]:
    """返回第一个命中关键词的列名（精确优先，包含次之）"""
    lower = {c: c.lower() for c in columns}
    for kw in keywords:
        for c, lc in lower.items():
            if lc == kw:
                return c
    for kw in keywords:
        for c, lc in lower.items():
            if kw in lc:
                return c
    return None


def _norm_network(v: Any) -> Optional[str]:
    s = str(v).upper()
    if "5G" in s or "NR" in s:
        return "NR"
    if "4G" in s or "LTE" in s or "FDD" in s or "TDD" in s:
        return "LTE"
    return None


def _guess_granularity(time_values: pd.Series, fname: str) -> str:
    """按文件名/时间值特征推断粒度：busy_hour/month/hour/day"""
    hint = f"{fname} {time_values.name}".lower()
    if "忙时" in hint or "busy" in hint:
        return "busy_hour"
    sample = str(time_values.dropna().iloc[0]) if len(time_values.dropna()) else ""
    s = sample.strip()
    # YYYY-MM（月份）
    if len(s) <= 7 and pd.to_datetime(s, format="%Y-%m", errors="coerce") is not pd.NaT:
        try:
            datetime.strptime(s[:7], "%Y-%m")
            return "month"
        except ValueError:
            pass
    ts = pd.to_datetime(s, errors="coerce")
    if pd.isna(ts):
        return "day"
    if ts.hour != 0 or ts.minute != 0:
        return "hour"
    return "day"


def _clean(v: Any) -> Any:
    """NaN/inf → None；数字转原生类型；其余转 str"""
    if v is None:
        return None
    if isinstance(v, float) and (math.isnan(v) or math.isinf(v)):
        return None
    if isinstance(v, (int, float)):
        return v
    s = str(v).strip()
    return s if s and s.lower() != "nan" else None


def _open_data_file(path: Path) -> Tuple[BinaryIO, str]:
    """打开数据文件，返回 (文件对象, 后缀)。单文件 zip（网管导出包）在内存解包。"""
    suffix = path.suffix.lower()
    if suffix != ".zip":
        return open(path, "rb"), suffix
    with zipfile.ZipFile(path) as archive:
        members = [m for m in archive.infolist() if not m.is_dir()]
    if len(members) != 1:
        raise ValueError(f"zip 包内须只包含一个数据文件（当前 {len(members)} 个）")
    inner_suffix = Path(members[0].filename).suffix.lower()
    if inner_suffix not in _TABLE_SUFFIXES:
        raise ValueError(f"zip 包内文件格式不支持：{inner_suffix}（仅支持 {'/'.join(_TABLE_SUFFIXES)}）")
    with zipfile.ZipFile(path) as archive:
        return io.BytesIO(archive.read(members[0])), inner_suffix


def _read_table(path: Path) -> pd.DataFrame:
    """读 Excel/CSV 为 DataFrame（Excel 取第一个 sheet）。"""
    handle, suffix = _open_data_file(path)
    try:
        if suffix == ".csv" or suffix == ".txt":
            return pd.read_csv(handle, dtype=str, keep_default_na=False, encoding="utf-8-sig",
                               on_bad_lines="skip")
        if suffix in (".xlsx", ".xls"):
            try:
                return pd.read_excel(handle, sheet_name=0, dtype=str, engine="calamine")
            except Exception:
                handle.seek(0)
                return pd.read_excel(handle, sheet_name=0, dtype=str)
    finally:
        handle.close()
    raise ValueError(f"不支持的文件格式：{suffix}（仅支持 .xlsx/.xls/.csv/.txt）")


def _classify_columns(df: pd.DataFrame) -> Dict[str, Optional[str]]:
    cols = [_norm_col(c) for c in df.columns]
    mapping = {
        "cell_name": _match_col(cols, _CELL_NAME_KEYS),
        "site_id": _match_col(cols, _SITE_ID_KEYS),
        "cell_id": _match_col(cols, _CELL_ID_KEYS),
        "network": _match_col(cols, _NETWORK_KEYS),
        "time": _match_col(cols, _TIME_KEYS),
    }
    if not mapping["cell_name"]:
        raise ValueError("未识别到「小区名」列，请确认表头含“小区名/小区名称/CELL NAME”等列")
    return mapping


def _is_metric_col(col: str, series: pd.Series) -> bool:
    lc = col.lower()
    if any(k in lc for k in _METRIC_KEYS):
        return True
    # 数值占比 > 80% 也视为指标
    numeric = pd.to_numeric(series, errors="coerce")
    return numeric.notna().mean() > 0.8


def _register_sync_entry(wb_id: str, wb_type: str, original_name: str,
                         meta: Dict[str, Any], saved: Path, size: Optional[int],
                         user_id: Optional[int], city: Optional[str],
                         operator: Optional[str], created: str) -> None:
    """登记到统一索引：桌面共享同步的清单/指纹/打包只认 data_service.index。"""
    from app.services.data_service import data_service

    data_service.index[wb_id] = {
        "id": wb_id,
        "name": original_name,
        "type": "excel",
        "fileType": wb_type,
        "size": size or 0,
        "uploadDate": created,
        "status": "ready",
        "originalPath": str(saved),
        "metadata": meta,
        "user_id": user_id,
        "city": city,
        "operator": operator,
    }
    data_service._save_index()
    data_service._bump_revision(wb_id)


def ingest_file(file_path: str, original_name: str, user_id: int,
                city: Optional[str] = None, operator: Optional[str] = None,
                data_type: Optional[str] = None, *,
                workbook_id: Optional[str] = None,
                notify_sync: bool = True) -> Dict[str, Any]:
    """解析并入库。返回 workbook 摘要 dict。失败抛 ValueError（含中文原因）

    city/operator: 数据所属组（地市+运营商）归属快照，取自上传者。
    data_type: 数据集类型；参数/指标不传时按有无时间列推断，告警必须显式指定。
    workbook_id: 同步解包时沿用服务器 data_id；notify_sync: 解包侧不重复记账。
    """
    path = Path(file_path)
    df = _read_table(path)
    df.columns = [_norm_col(c) for c in df.columns]
    if df.empty:
        raise ValueError("文件内容为空")

    if data_type == ALARM_TYPE:
        wb_type = ALARM_TYPE
    else:
        col = _classify_columns(df)
        wb_type = data_type if data_type in (PARAM_TYPE, METRIC_TYPE) else (
            METRIC_TYPE if col["time"] else PARAM_TYPE)

    wb_id = workbook_id or str(uuid.uuid4())
    created = _now()
    saved = settings.UPLOAD_DIR / f"{wb_id}{path.suffix.lower()}"
    if path.resolve() != saved.resolve():
        shutil.move(str(path), str(saved))

    wb = Workbook(
        id=wb_id, user_id=user_id, city=city, operator=operator,
        name=original_name, file_type=wb_type,
        status="processing", size=saved.stat().st_size if saved.is_file() else None,
        original_path=str(saved), created_at=created,
    )
    # 先提交 Workbook，行数据外键才合法
    with SessionLocal() as db:
        db.add(wb)
        db.commit()

    try:
        if wb_type == ALARM_TYPE:
            meta = _ingest_alarms(df, wb_id, user_id, created, city, operator)
        else:
            dim_cols = [v for v in col.values() if v]
            if wb_type == PARAM_TYPE:
                fields, count = _ingest_params(df, col, wb_id, user_id, created, city, operator)
                meta = {"fields": fields, "rowCount": count,
                        "columns": profile.profile_columns(df, fields, dim_cols)}
            else:
                fields, count, gran, tmin, tmax, replaced = _ingest_metrics(
                    df, col, wb_id, user_id, created, original_name, city, operator)
                meta = {"fields": fields, "rowCount": count, "granularity": gran,
                        "timeRange": [tmin, tmax],
                        # 时间窗增量替换的旧行数：0=纯追加，>0=重传窗口已去重
                        "replacedRows": replaced,
                        "metricIds": sorted({mid for mid in
                                             (metric_registry.resolve_column(c) for c in fields) if mid}),
                        "columns": profile.profile_columns(df, fields, dim_cols)}
    except Exception:
        # 解析失败：清理半成品 Workbook，避免孤儿元数据
        delete_dataset(wb_id, notify_sync=False)
        raise

    with SessionLocal() as db:
        obj = db.query(Workbook).filter_by(id=wb_id).first()
        obj.metadata_json = json.dumps(meta, ensure_ascii=False)
        obj.status = "ready"
        db.commit()
        summary = _wb_summary(obj)

    if notify_sync:
        _register_sync_entry(wb_id, wb_type, original_name, meta, saved,
                             summary.get("size"), user_id, city, operator, created)
        _prune_old_datasets(wb_id, wb_type)
    return summary


def _network_set(workbook_id: str) -> frozenset:
    """数据集的制式集合（用于判断两个指标文件是否同类）。"""
    with SessionLocal() as db:
        rows = db.query(StationMetricRow.network_type).filter(
            StationMetricRow.workbook_id == workbook_id).distinct().all()
    return frozenset(r[0] for r in rows if r[0])


def _dataset_granularity(workbook_id: str) -> Optional[str]:
    with SessionLocal() as db:
        wb = db.query(Workbook).filter(Workbook.id == workbook_id).first()
        if wb is None:
            return None
        return (json.loads(wb.metadata_json or "{}")).get("granularity")


def _prune_old_datasets(workbook_id: str, file_type: str) -> None:
    """导入后自动清理同类旧数据集：同组 + 同粒度 + 同制式，只保留最新 N 份。

    仅对基站指标生效（膨胀主因，且粒度/制式能可靠区分）；参数与告警没有稳定
    的区分维度，自动删除风险太高，仍由用户手动删。
    """
    if file_type != METRIC_TYPE:
        return
    keep = int(getattr(settings, "NPT_DATASET_KEEP_LATEST", 2) or 0)
    if keep <= 0:
        return
    with SessionLocal() as db:
        cur = db.query(Workbook).filter(Workbook.id == workbook_id).first()
        if cur is None:
            return
        city, operator = cur.city, cur.operator
    gran = _dataset_granularity(workbook_id)
    new_networks = _network_set(workbook_id)
    with SessionLocal() as db:
        q = db.query(Workbook).filter(
            Workbook.file_type == file_type,
            Workbook.deleted_at.is_(None),
            Workbook.id != workbook_id,
        )
        if city is not None:
            q = q.filter(Workbook.city == city)
        if operator is not None:
            q = q.filter(Workbook.operator == operator)
        olds = q.order_by(Workbook.created_at.desc()).all()
    kept = 1  # 本次导入的算第一份
    for old in olds:
        if _dataset_granularity(old.id) != gran:
            continue
        if _network_set(old.id) != new_networks:
            continue
        if kept < keep:
            kept += 1
            continue
        try:
            if delete_dataset(old.id, notify_sync=True):
                logger.info("自动清理同类旧指标数据集: %s (%s)", old.id, old.name)
        except Exception:  # noqa: BLE001
            logger.warning("自动清理旧数据集失败: %s", old.id, exc_info=True)


def restore_dataset(workbook_id: str, source_path: Path, entry: Dict[str, Any],
                    user_id: Optional[int], city: Optional[str],
                    operator: Optional[str]) -> Dict[str, Any]:
    """桌面同步解包：按原 data_id 重建助手数据集（不重复登记索引/修订号）。"""
    wb_type = entry.get("fileType")
    if wb_type not in DATASET_TYPES:
        raise ValueError(f"不支持的助手数据集类型：{wb_type}")
    return ingest_file(
        str(source_path), entry.get("name") or workbook_id, user_id, city, operator,
        wb_type, workbook_id=workbook_id, notify_sync=False,
    )


def _cell_network_map(city: Optional[str], operator: Optional[str]) -> Dict[str, str]:
    """全量工参里 小区名 → 制式 的映射（同组优先；同名取第一条）。

    指标文件本身通常不带制式列，入库时据此回填 network_type 快照，
    让同制式基线查询不必关联 sectors。
    """
    with SessionLocal() as db:
        q = db.query(Sector.name, Site.network_type).join(
            Site, Site.id == Sector.site_id_fk).filter(Site.network_type.in_(("LTE", "NR")))
        if city:
            q = q.filter(Sector.city == city)
        if operator:
            q = q.filter(Sector.operator == operator)
        mapping: Dict[str, str] = {}
        for cell_name, network_type in q.all():
            if cell_name and cell_name not in mapping:
                mapping[cell_name] = network_type
        return mapping


def _replace_metric_window(city: Optional[str], operator: Optional[str],
                           granularity: str, cells: List[str],
                           tmin: datetime, tmax: datetime,
                           workbook_id: str, source_name: str) -> int:
    """时间窗增量去重：只替换同一数据集或同名文件内同组同窗口的旧指标。

    网管周文件按固定时间窗导出：重传同名文件即幂等替换，追加新窗口只插不删。
    不能无差别按小区+时间窗删除：同组多份不同名指标文件常有相同小区与时间窗，
    桌面端逐包 pull 时会把其它文件已入库的指标清空。返回删除行数。
    """
    if not cells:
        return 0
    deleted = 0
    with SessionLocal() as db:
        for start in range(0, len(cells), _IN_BATCH):
            q = db.query(StationMetricRow).filter(
                or_(StationMetricRow.workbook_id == workbook_id,
                    StationMetricRow.workbook_id.in_(
                        db.query(Workbook.id).filter(Workbook.name == source_name))),
                StationMetricRow.granularity == granularity,
                StationMetricRow.cell_name.in_(cells[start:start + _IN_BATCH]),
                StationMetricRow.metric_time >= tmin,
                StationMetricRow.metric_time <= tmax,
            )
            if city is not None:
                q = q.filter(StationMetricRow.city == city)
            if operator is not None:
                q = q.filter(StationMetricRow.operator == operator)
            deleted += q.delete(synchronize_session=False)
        db.commit()
    return deleted


def _dedup_alarm_rows(city: Optional[str], operator: Optional[str]) -> int:
    """告警自然键去重：同组内 (小区, 对象, 告警名, 发生时间, 网元) 相同只留最早一条。

    告警导出包跨周期重复导入时防止计数翻倍；删除在组内收口，不碰其他组数据。
    """
    with SessionLocal() as db:
        q = db.query(StationAlarmRow.id)
        if city is not None:
            q = q.filter(StationAlarmRow.city == city)
        if operator is not None:
            q = q.filter(StationAlarmRow.operator == operator)
        ids = [row[0] for row in q.all()]
        if not ids:
            return 0
        duplicates: List[int] = []
        # 自然键解析放到 Python：SQLite 没有 EXISTS 批量去重的简洁写法，
        # 4.9 万行级别的组内扫描成本可忽略。
        with SessionLocal() as db2:
            rows = (db2.query(
                StationAlarmRow.id, StationAlarmRow.cell_name, StationAlarmRow.object_name,
                StationAlarmRow.alarm_name, StationAlarmRow.occur_time, StationAlarmRow.ne_id)
                .filter(StationAlarmRow.id.in_(ids)).all())
        seen = set()
        for row in rows:
            key = (row[1] or "", row[2] or "", row[3], str(row[4]), row[5] or "")
            if key in seen:
                duplicates.append(row[0])
            else:
                seen.add(key)
        for start in range(0, len(duplicates), _IN_BATCH):
            db.query(StationAlarmRow).filter(
                StationAlarmRow.id.in_(duplicates[start:start + _IN_BATCH])
            ).delete(synchronize_session=False)
        db.commit()
        return len(duplicates)


def _ingest_alarms(df: pd.DataFrame, wb_id: str, user_id: int, created: str,
                   city: Optional[str] = None, operator: Optional[str] = None) -> Dict[str, Any]:
    """网管历史告警 → station_alarm_rows；缺必填列显式报错并列出缺失项。"""
    cols, missing = map_alarm_columns(list(df.columns))
    if missing:
        raise ValueError("告警文件缺少必要列：" + "、".join(
            "/".join(ALARM_COLUMNS[f]) for f in missing))
    rows, stats = build_alarm_rows(df, cols, wb_id=wb_id, user_id=user_id, created=created,
                                   city=city, operator=operator)
    if not rows:
        raise ValueError("告警文件没有可解析的记录（告警对象名称与发生时间均须有值）")
    for start in range(0, len(rows), _BATCH):
        _bulk_insert(StationAlarmRow, rows[start:start + _BATCH])
    deduped = _dedup_alarm_rows(city, operator)
    return {"fields": list(df.columns), "dedupedRows": deduped, **stats}


def _ingest_params(df: pd.DataFrame, col: Dict[str, Optional[str]],
                   wb_id: str, user_id: int, created: str,
                   city: Optional[str] = None, operator: Optional[str] = None) -> Tuple[List[str], int]:
    dims = {v for v in col.values() if v}
    param_cols = [c for c in df.columns if c not in dims]
    if not param_cols:
        raise ValueError("参数文件除小区名等维度列外没有参数列")

    rows: List[Dict[str, Any]] = []
    count = 0
    for _, r in df.iterrows():
        cell = _clean(r[col["cell_name"]])
        if not cell:
            continue
        params = {c: _clean(r[c]) for c in param_cols if _clean(r[c]) is not None}
        rows.append({
            "workbook_id": wb_id, "user_id": user_id, "city": city, "operator": operator,
            "cell_name": str(cell),
            "site_id": _clean(r[col["site_id"]]) if col["site_id"] else None,
            "cell_id": _clean(r[col["cell_id"]]) if col["cell_id"] else None,
            "network_type": _norm_network(r[col["network"]]) if col["network"] else None,
            "params_json": json.dumps(params, ensure_ascii=False, default=str),
            "created_at": created,
        })
        count += 1
        if len(rows) >= _BATCH:
            _bulk_insert(StationParamRow, rows)
            rows = []
    if rows:
        _bulk_insert(StationParamRow, rows)
    return param_cols, count


def _ingest_metrics(df: pd.DataFrame, col: Dict[str, Optional[str]],
                    wb_id: str, user_id: int, created: str,
                    fname: str, city: Optional[str] = None,
                    operator: Optional[str] = None) -> Tuple[List[str], int, str, str, str, int]:
    time_col = col["time"]
    times = pd.to_datetime(df[time_col], errors="coerce")
    if times.notna().mean() < 0.5:
        raise ValueError(f"时间列「{time_col}」无法解析为日期时间")
    granularity = _guess_granularity(df[time_col], fname)

    dims = {v for v in col.values() if v}
    metric_cols = [c for c in df.columns if c not in dims and _is_metric_col(c, df[c])]
    if not metric_cols:
        raise ValueError("未识别到任何指标列（数值列），请确认指标文件格式")
    # 口径 ID：有注册表口径的列按口径存储（比率类据此找分子分母），没解析出的留空
    metric_ids = {c: metric_registry.resolve_column(c) for c in metric_cols}

    # 制式快照：指标文件通常无制式列，按全量工参小区名回填（查一次，全流程复用）
    network_map = _cell_network_map(city, operator)

    # 时间窗增量去重：先按 小区集合 × 时间窗 删旧再插新，重传同窗口幂等、追加新窗口只插
    valid_mask = df[col["cell_name"]].notna() & times.notna()
    window_cells = sorted({
        str(v) for v in df.loc[valid_mask, col["cell_name"]].map(_clean).dropna().unique()
    })
    window_times = times[valid_mask]
    replaced = 0
    if window_cells and len(window_times):
        replaced = _replace_metric_window(
            city, operator, granularity, window_cells,
            window_times.min().to_pydatetime(), window_times.max().to_pydatetime(),
            wb_id, fname)

    # 向量化展开（原先逐行 iterrows + 逐单元格 to_numeric，百万行要几十分钟）：
    # 先筛出有效行压成一个 DataFrame，再用 stack 一次性摊成长表。
    valid = df.loc[valid_mask].copy()
    valid["_cell"] = valid[col["cell_name"]].map(_clean)
    valid["_ts"] = pd.to_datetime(valid[time_col], errors="coerce")
    valid = valid[valid["_cell"].notna() & valid["_ts"].notna()]
    if valid.empty:
        return metric_cols, 0, granularity, "", "", replaced

    metric_values = valid[metric_cols].apply(pd.to_numeric, errors="coerce")
    long = metric_values.stack().rename_axis(["row_idx", "metric_name"]).reset_index(
        name="metric_value")
    base = pd.DataFrame({
        "workbook_id": wb_id,
        "user_id": user_id,
        "city": city,
        "operator": operator,
        "cell_name": valid["_cell"].astype(str),
        "site_id": valid[col["site_id"]].map(_clean) if col["site_id"] else None,
        "cell_id": valid[col["cell_id"]].map(_clean) if col["cell_id"] else None,
        "granularity": granularity,
        "metric_time": valid["_ts"].dt.to_pydatetime(),
        "network_type": valid["_cell"].astype(str).map(network_map),
        "created_at": created,
    }, index=valid.index)
    merged = long.merge(base, left_on="row_idx", right_index=True, how="inner")
    merged["metric_id"] = merged["metric_name"].map(metric_ids)
    merged["metric_value"] = merged["metric_value"].astype(float)

    count = len(merged)
    for start in range(0, count, _BATCH):
        chunk = merged.iloc[start:start + _BATCH].astype(object)
        chunk = chunk.where(pd.notna(chunk), None)  # NaN → None，避免写字符串列失败
        _bulk_insert(StationMetricRow, chunk.to_dict("records"))

    valid_times = list(valid["_ts"])

    tmin = min(valid_times).isoformat() if valid_times else ""
    tmax = max(valid_times).isoformat() if valid_times else ""
    return metric_cols, count, granularity, tmin, tmax, replaced


def _bulk_insert(model, rows: List[Dict[str, Any]]) -> None:
    if not rows:
        return
    with SessionLocal() as db:
        db.bulk_insert_mappings(model, rows)
        db.commit()
    # 同批写一份独立库：后续删除可退化为删文件（O(1)），主表行仍保留供当前查询
    workbook_id = rows[0].get("workbook_id")
    if workbook_id:
        try:
            from . import dataset_rows

            dataset_rows.insert_rows(workbook_id, model, rows)
        except Exception:  # noqa: BLE001
            logger.warning("独立库写入失败 %s（忽略）", workbook_id, exc_info=True)


def _wb_summary(wb: Workbook) -> Dict[str, Any]:
    meta = json.loads(wb.metadata_json or "{}")
    return {
        "id": wb.id, "name": wb.name, "fileType": wb.file_type,
        "status": wb.status, "size": wb.size,
        "createdAt": wb.created_at, **meta,
    }


def list_datasets(user=None) -> List[Dict[str, Any]]:
    """列出基站参数/指标/告警数据集（网优助手用），按（地市+运营商）组过滤。

    所有用户（含管理员）仅见同组数据集；组信息缺失用户不可见。
    """
    from app.services.data_group import group_sql_filter
    with SessionLocal() as db:
        q = db.query(Workbook).filter(
            Workbook.file_type.in_(DATASET_TYPES),
            Workbook.deleted_at.is_(None),
        )
        f = group_sql_filter(Workbook.city, Workbook.operator, user)
        if f is not None:
            q = q.filter(f)
        return [_wb_summary(wb) for wb in q.order_by(Workbook.created_at.desc()).all()]


def _ensure_row_cleanup_worker() -> None:
    global _ROW_CLEANUP_STARTED
    with _ROW_CLEANUP_GUARD:
        if _ROW_CLEANUP_STARTED:
            return
        _ROW_CLEANUP_STARTED = True

    def _run() -> None:
        while True:
            workbook_id = _ROW_CLEANUP_QUEUE.get()
            try:
                for model in (StationParamRow, StationMetricRow, StationAlarmRow):
                    while True:
                        db = SessionLocal()
                        try:
                            ids = db.execute(
                                select(model.id).where(model.workbook_id == workbook_id)
                                .limit(_ROW_CLEANUP_BATCH)
                            ).scalars().all()
                            if not ids:
                                break
                            db.execute(delete(model).where(model.id.in_(ids)))
                            db.commit()
                        finally:
                            db.close()  # 每批归还连接，避免清理线程长期占满连接池
                        # 让出 GIL 并给其它请求留出数据库写窗口
                        time.sleep(0.15)
                logger.info("dataset row cleanup done: %s", workbook_id)
            except Exception:  # noqa: BLE001
                logger.exception("dataset row cleanup failed: %s", workbook_id)
            finally:
                _ROW_CLEANUP_QUEUE.task_done()

    threading.Thread(target=_run, daemon=True, name="ds-row-cleanup").start()


def _schedule_row_cleanup(workbook_id: str) -> None:
    _ensure_row_cleanup_worker()
    _ROW_CLEANUP_QUEUE.put(workbook_id)


def delete_dataset(workbook_id: str, user=None, *, notify_sync: bool = True) -> bool:
    """删除助手数据集：先把元数据删掉让列表立即消失，行数据后台分批清理。

    单个指标文件可达数百万行，同步 DELETE 会把请求拖到超时并长时间占住数据库，
    因此行数据交给常驻清理线程按小事务删除（按数据组隔离仍然生效）。
    """
    from app.services.data_group import group_sql_filter

    with SessionLocal() as db:
        q = db.query(Workbook).filter(Workbook.id == workbook_id)
        f = group_sql_filter(Workbook.city, Workbook.operator, user)
        if f is not None:
            q = q.filter(f)
        wb = q.first()
        if not wb or wb.file_type not in DATASET_TYPES:
            return False
        city, operator = wb.city, wb.operator
        original_path = wb.original_path
        db.delete(wb)
        db.commit()

    if original_path:
        p = Path(original_path)
        if p.exists():
            try:
                p.unlink()
            except OSError:
                logger.warning("dataset file remove failed: %s", original_path)

    # 独立库直接删文件，主表行仍由后台分批清理
    try:
        from . import dataset_rows

        if dataset_rows.remove(workbook_id):
            logger.info("dataset rows db removed: %s", workbook_id)
    except Exception:  # noqa: BLE001
        logger.warning("dataset rows db remove failed: %s", workbook_id, exc_info=True)

    if notify_sync:
        from app.services.data_service import data_service

        data_service.index.pop(workbook_id, None)
        data_service._save_index()
        data_service._bump_revision(workbook_id, deleted=True, group=(city, operator))

    _schedule_row_cleanup(workbook_id)
    return True
