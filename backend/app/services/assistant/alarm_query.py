"""告警查询（只读）

某小区的告警分两级：
- cell 级：station_alarm_rows.cell_name == 小区精确名（网管导出的「告警对象名称」即小区名）；
- site 级：电源/传输/时钟等站点、BBU、单板告警没有小区名，经全量工参 Sector → Site 取站点，
  用站点标识匹配告警网元ID（LTE 告警网元ID 对应 sites.managed_element_id，NR 对应 sites.site_id，两列都试）。
时间窗按"告警与窗口有重叠"判定：窗口内发生，或窗口前发生但窗口内才清除。
"""
import json
from datetime import datetime
from typing import Any, Dict, List, Optional

from sqlalchemy import func

from app.core.database import SessionLocal
from app.models.database import Sector, Site, StationAlarmRow, Workbook
from app.services.data_group import group_sql_filter

from .alarm_ingest import severity_label
from .ingest_service import ALARM_TYPE

_MAX_ROWS = 200
_MAX_ROOT_CAUSE_CHARS = 240
# 命中即视为影响业务（退服/关断/断链类）
_SERVICE_ALARM_KEYWORDS = ("退服", "退出服务", "关断", "断链", "中断", "不可用", "掉电", "断电")
_ALARM_TABLE_COLUMNS = ["scope", "alarm_name", "severity_label", "occur_time", "clear_time",
                        "duration_min", "object_type", "object_name", "ne_name",
                        "fault_l1", "fault_l2", "network_type"]


def _parse_day(value: Any, end_of_day: bool = False) -> Optional[datetime]:
    """'YYYY-MM-DD' → datetime；空或非法返回 None。"""
    if not value:
        return None
    try:
        day = datetime.strptime(str(value).strip()[:10], "%Y-%m-%d")
    except ValueError:
        return None
    return day.replace(hour=23, minute=59, second=59) if end_of_day else day


def alarm_coverage(db, user=None) -> Optional[Dict[str, Any]]:
    """告警数据集覆盖范围（只读 Workbook 元数据，不扫行表）。无告警数据返回 None。"""
    q = db.query(Workbook).filter(Workbook.file_type == ALARM_TYPE, Workbook.deleted_at.is_(None))
    f = group_sql_filter(Workbook.city, Workbook.operator, user)
    if f is not None:
        q = q.filter(f)
    workbooks = q.all()
    if not workbooks:
        return None
    rows = cells = 0
    starts: List[str] = []
    ends: List[str] = []
    for wb in workbooks:
        try:
            meta = json.loads(wb.metadata_json or "{}")
        except Exception:
            continue
        rows += int(meta.get("rowCount") or 0)
        cells += int(meta.get("cellCount") or 0)
        time_range = meta.get("timeRange") or []
        if len(time_range) == 2 and time_range[0] and time_range[1]:
            starts.append(str(time_range[0]))
            ends.append(str(time_range[1]))
    return {"datasets": len(workbooks), "row_count": rows, "cell_count": cells,
            "time_range": [min(starts)[:10], max(ends)[:10]] if starts else None,
            "names": [wb.name for wb in workbooks]}


def _site_ne_ids(db, cell_name: str, user=None) -> List[str]:
    """小区所属站点可用于匹配告警网元ID 的标识集合。"""
    q = db.query(Sector).filter(Sector.name == cell_name)
    f = group_sql_filter(Sector.city, Sector.operator, user)
    if f is not None:
        q = q.filter(f)
    sec = q.first()
    if not sec or not sec.site_id_fk:
        return []
    site = db.query(Site).filter_by(id=sec.site_id_fk).first()
    if not site:
        return []
    return sorted({str(v) for v in (site.site_id, site.managed_element_id) if v})


def _window_filters(filters: List[Any], start: Optional[str], end: Optional[str]) -> Optional[Dict[str, str]]:
    begin, finish = _parse_day(start), _parse_day(end, end_of_day=True)
    if finish:
        filters.append(StationAlarmRow.occur_time <= finish)
    if begin:
        filters.append((StationAlarmRow.clear_time.is_(None))
                       | (StationAlarmRow.clear_time >= begin))
    return {"start": start, "end": end} if (start or end) else None


def _coverage_note(window: Optional[Dict[str, str]], coverage: Dict[str, Any]) -> Optional[str]:
    span = coverage.get("time_range")
    if not span:
        return None
    note = f"告警数据覆盖 {span[0]} ~ {span[1]}"
    if window and ((window.get("start") and window["start"] < span[0])
                   or (window.get("end") and window["end"] > span[1])):
        note += f"，所问时间窗 {window.get('start') or '…'} ~ {window.get('end') or '…'} 未被完全覆盖"
    return note


def _serialize(row: StationAlarmRow) -> Dict[str, Any]:
    try:
        extra = json.loads(row.extra_json or "{}")
    except Exception:
        extra = {}
    name = row.alarm_name or ""
    out: Dict[str, Any] = {
        "scope": "cell" if row.cell_name else "site",
        "alarm_name": name, "alarm_code": row.alarm_code,
        "severity": row.severity, "severity_label": severity_label(row.severity),
        "occur_time": row.occur_time.isoformat(timespec="seconds") if row.occur_time else None,
        "clear_time": row.clear_time.isoformat(timespec="seconds") if row.clear_time else None,
        "duration_min": row.duration_min,
        "object_type": row.object_type, "object_name": row.object_name,
        "ne_id": row.ne_id, "ne_name": row.ne_name, "network_type": row.network_type,
        "fault_l1": row.fault_l1, "fault_l2": row.fault_l2,
        "affects_service": affects_service(name),
    }
    if extra.get("root_cause"):
        out["root_cause"] = str(extra["root_cause"])[:_MAX_ROOT_CAUSE_CHARS]
    if extra.get("site_name"):
        out["site_name"] = extra["site_name"]
    if extra.get("location"):
        out["location"] = extra["location"]
    return out


def affects_service(name: Any) -> bool:
    """退服/关断/断链类告警视为影响业务。"""
    text = str(name or "")
    return any(keyword in text for keyword in _SERVICE_ALARM_KEYWORDS)


def query_cells_service_alarms(cell_names: List[str], user=None, start: Optional[str] = None,
                               end: Optional[str] = None) -> Dict[str, int]:
    """一批小区在时间窗内的影响业务告警数 {小区名: 条数}；用于"邻区退服造成假弱覆盖"核查。

    只走 (city, operator, cell_name, occur_time) 索引；窗口口径与单小区告警查询一致。
    """
    names = sorted({str(name) for name in cell_names if name})
    if not names:
        return {}
    out: Dict[str, int] = {}
    with SessionLocal() as db:
        for offset in range(0, len(names), 400):  # 分批，避开 SQLite 绑定变量上限
            filters: List[Any] = [StationAlarmRow.cell_name.in_(names[offset:offset + 400])]
            f = group_sql_filter(StationAlarmRow.city, StationAlarmRow.operator, user)
            if f is not None:
                filters.append(f)
            _window_filters(filters, start, end)
            rows = db.query(StationAlarmRow.cell_name, StationAlarmRow.alarm_name,
                            func.count(StationAlarmRow.id)).filter(*filters)\
                .group_by(StationAlarmRow.cell_name, StationAlarmRow.alarm_name).all()
            for cell_name, alarm_name, count in rows:
                if affects_service(alarm_name):
                    out[cell_name] = out.get(cell_name, 0) + count
    return out


def query_cell_alarms(cell_name: str, user=None, start: Optional[str] = None,
                      end: Optional[str] = None, severity: Optional[int] = None,
                      limit: int = _MAX_ROWS) -> Dict[str, Any]:
    """某小区时间窗内告警：cell 级按名称精确匹配；site 级经全量工参站点→网元ID 关联。"""
    from .query_service import _resolve_cell_name  # 延迟导入避免循环

    with SessionLocal() as db:
        coverage = alarm_coverage(db, user)
        if coverage is None:
            return {"cell_name": cell_name, "found": True, "available": False,
                    "message": "尚未导入告警数据，请在【数据管理 → 告警文件】导入网管历史告警导出"}
        resolved, candidates = _resolve_cell_name(db, cell_name, user)
        if not resolved:
            return {"cell_name": cell_name, "found": False, "candidates": candidates,
                    "message": (f"未唯一确定「{cell_name}」，请用候选中的精确名称重问"
                                if candidates else f"未找到名称含「{cell_name}」的小区")}

        filters: List[Any] = []
        f = group_sql_filter(StationAlarmRow.city, StationAlarmRow.operator, user)
        if f is not None:
            filters.append(f)
        if severity:
            filters.append(StationAlarmRow.severity == int(severity))
        window = _window_filters(filters, start, end)
        order = (StationAlarmRow.severity, StationAlarmRow.occur_time.desc())

        cq = db.query(StationAlarmRow).filter(StationAlarmRow.cell_name == resolved, *filters)
        cell_total = cq.count()
        cell_rows = cq.order_by(*order).limit(limit).all()

        ne_ids = _site_ne_ids(db, resolved, user)
        site_rows = []
        if ne_ids:
            sq = db.query(StationAlarmRow).filter(
                StationAlarmRow.ne_id.in_(ne_ids), StationAlarmRow.cell_name.is_(None), *filters)
            site_rows = sq.order_by(*order).limit(limit).all()

    cell_out = [_serialize(r) for r in cell_rows]
    site_out = [_serialize(r) for r in site_rows]
    by_name: Dict[str, int] = {}
    for r in cell_out + site_out:
        key = f"{r['scope']}:{r['alarm_name']}"
        by_name[key] = by_name.get(key, 0) + 1
    table_rows = [{k: v for k, v in r.items() if k != "root_cause"} for r in cell_out + site_out]

    site_block: Dict[str, Any] = {"count": len(site_out), "ne_ids": ne_ids, "alarms": site_out}
    if not ne_ids:
        site_block["message"] = "全量工参中未找到该小区的站点，无法关联站点级告警"
    return {
        "cell_name": resolved, "found": True, "available": True,
        "window": window, "coverage": coverage, "note": _coverage_note(window, coverage),
        "cell_alarms": {"count": cell_total, "alarms": cell_out},
        "site_alarms": site_block,
        "by_name": dict(sorted(by_name.items(), key=lambda kv: kv[1], reverse=True)[:8]),
        "artifacts": {"table": {"columns": _ALARM_TABLE_COLUMNS, "rows": table_rows}},
    }
