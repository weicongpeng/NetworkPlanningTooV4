"""小区画像：工参归一、可信度、共享属性、场景画像与功率余量。

诊断下结论前的三个前提都由这里回答：这个小区是谁（共享小区按 PLMN 存多行，归一成一条）、
工参可不可信（缺失与矛盾逐项检查）、处在什么场景（覆盖类型、站间距、功率余量）。
数字全部来自全量工参与网管邻区关系；拿不到的只记数据缺口，不补全、不猜测。
"""
import json
import logging
import math
from typing import Any, Dict, List, Optional, Tuple

from app.algorithms.distance_calculator import DistanceCalculator, Point
from app.algorithms.pci_check_candidates import angle_within
from app.models.database import Sector, Site, Workbook
from app.services.data_group import group_sql_filter

from ..active_datasets import active_workbook_ids

logger = logging.getLogger(__name__)

# 站间距分档（米，上限）：室分不参与分档；超过上一档上限进入下一档，末档不设上限
SPACING_BANDS = (("dense", 300.0), ("urban", 600.0), ("suburban", 1200.0), ("rural", None))
SPACING_BAND_LABELS = {"indoor": "室分", "dense": "密集站间距", "urban": "城区站间距",
                       "suburban": "郊县站间距", "rural": "农村站间距"}
_CO_SITE_M = 100.0          # 与 TAC 插花核查同口径：100m 内视为同一物理点
_NEAREST_POINTS = 4         # 平均站间距取最近 4 个其他物理点
_NEARBY_RADIUS_KM = 3.0
_BEARING_CHECK_M = 300.0    # 方位角核对只看 300m 内最近的异站小区
_BEARING_MAX_DEG = 90.0
# 同名多条工参记录之间必须一致的规划字段（PLMN 身份字段除外）
_CONSISTENT_FIELDS = (("pci", "PCI"), ("tac", "TAC"), ("frequency", "频点"),
                      ("azimuth", "方位角"), ("rs_power", "参考信号功率"),
                      ("max_tx_power", "最大传输功率"), ("actual_tx_power", "实际传输功率"))
_POWER_FIELDS = ("rs_power", "max_tx_power", "actual_tx_power")
_VIEW_FIELDS = ("operators", "vendors", "plmns", "is_shared", "cover_type", "site_ids",
                "site_names", "longitude", "latitude", "azimuth", "height", "pci", "tac",
                "frequency", "bandwidth", "tx_antenna_ports", "aau_channels", "rows")
_MODE_LABELS = {"shared_carrier": "共享载波", "independent": "独立载波", "unknown": "共享属性未知"}


def _session_factory():
    """运行时取当前 SessionLocal（测试会替换引擎，不能在导入期固化）。"""
    from app.core import database as _db
    return _db.SessionLocal


def _valid_coord(lon: Any, lat: Any) -> bool:
    """经纬度有效：工参里未填坐标的行落库是 0，视同缺失。"""
    try:
        lon_f, lat_f = float(lon), float(lat)
    except (TypeError, ValueError):
        return False
    return not (lon_f == 0 and lat_f == 0) and -180 <= lon_f <= 180 and -90 <= lat_f <= 90


def _first(values) -> Any:
    for value in values:
        if value is not None and (not isinstance(value, str) or value.strip()):
            return value
    return None


def _plmn(sec: Sector, site: Optional[Site]) -> Optional[str]:
    mcc = sec.mcc or (site.mcc if site else None)
    mnc = sec.mnc or (site.mnc if site else None)
    if not mcc or not mnc:
        return None
    return f"{str(mcc).strip()}-{str(mnc).strip().zfill(2)}"


def _load_cell_rows(cell_name: str, user) -> List[Tuple[Sector, Optional[Site]]]:
    """本组内同名的全部工参行：共享 NR 小区按 PLMN 多行，重复导入也会多行。"""
    with _session_factory()() as db:
        q = db.query(Sector, Site).outerjoin(Site, Site.id == Sector.site_id_fk)\
            .filter(Sector.name == cell_name)
        f = group_sql_filter(Sector.city, Sector.operator, user)
        if f is not None:
            q = q.filter(f)
        return [(sec, site) for sec, site in q.all()]


def _shared_flag(secs: List[Sector]) -> Optional[bool]:
    flags = {str(sec.is_shared).strip() for sec in secs if sec.is_shared}
    if "是" in flags:
        return True
    return False if flags else None


def _normalize(rows: List[Tuple[Sector, Optional[Site]]]) -> Dict[str, Any]:
    """多条工参行归一成一条主数据：身份类字段合并成集合，规划字段取首个非空值。"""
    secs = [sec for sec, _ in rows]
    coords = [(sec.longitude, sec.latitude) for sec in secs if _valid_coord(sec.longitude, sec.latitude)]
    indoor = False
    try:
        indoor = any(int(float(sec.cell_cover_type or 1)) == 4 for sec in secs)
    except (TypeError, ValueError):
        indoor = False
    return {
        "operators": sorted({str(sec.operator_name).strip() for sec in secs if sec.operator_name}),
        "vendors": sorted({str(sec.first_group).strip() for sec in secs if sec.first_group}),
        "plmns": sorted({plmn for plmn in (_plmn(sec, site) for sec, site in rows) if plmn}),
        "is_shared": _shared_flag(secs),
        "cover_type": "indoor" if indoor else "macro",
        "site_ids": sorted({str(site.site_id) for _, site in rows if site and site.site_id}),
        "site_names": sorted({str(site.name) for _, site in rows if site and site.name}),
        "network_type": next((site.network_type for _, site in rows if site and site.network_type), None),
        "longitude": coords[0][0] if coords else None,
        "latitude": coords[0][1] if coords else None,
        "azimuth": _first(sec.azimuth for sec in secs),
        "height": _first(sec.height for sec in secs),
        "pci": _first(sec.pci for sec in secs),
        "tac": _first(sec.tac for sec in secs),
        "frequency": _first(sec.frequency for sec in secs),
        "bandwidth": _first(sec.dl_bandwidth for sec in secs),
        "tx_antenna_ports": _first(sec.tx_antenna_ports for sec in secs),
        "aau_channels": _first(sec.aau_channels for sec in secs),
        "rs_power": _first(sec.rs_power for sec in secs),
        "max_tx_power": _first(sec.max_tx_power for sec in secs),
        "actual_tx_power": _first(sec.actual_tx_power for sec in secs),
        "rows": len(rows),
    }


def _conflicts(rows: List[Tuple[Sector, Optional[Site]]]) -> List[str]:
    """同名多条记录在规划字段上取值不一致的字段名（坐标按约 10m 容差）。"""
    secs = [sec for sec, _ in rows]
    names = [label for field, label in _CONSISTENT_FIELDS
             if len({round(float(v), 4) for sec in secs
                     for v in (getattr(sec, field),) if v is not None}) > 1]
    lons = {round(float(sec.longitude), 4) for sec in secs if _valid_coord(sec.longitude, sec.latitude)}
    lats = {round(float(sec.latitude), 4) for sec in secs if _valid_coord(sec.longitude, sec.latitude)}
    return names + (["坐标"] if len(lons) > 1 or len(lats) > 1 else [])


def _bearing_note(record: Dict[str, Any], item: Dict[str, Any]) -> Optional[str]:
    if record["cover_type"] == "indoor" or record["azimuth"] is None:
        return None
    bearing = DistanceCalculator.calculate_bearing(
        Point(record["longitude"], record["latitude"]), Point(item["longitude"], item["latitude"]))
    azimuth = float(record["azimuth"])
    if angle_within(azimuth, bearing, _BEARING_MAX_DEG):
        return None
    return (f"方位角 {azimuth:.0f}° 与最近的异站小区 {item['name']}"
            f"（{item['distance_m']:.0f}m，方向 {bearing:.0f}°）"
            f"偏差超过 {_BEARING_MAX_DEG:.0f}°，疑似方位角与规划不一致")


def _load_nearby(record: Dict[str, Any], user) -> List[Dict[str, Any]]:
    """周边同组扇区（含其他运营商），按距离升序；坐标无效的小区不参与。"""
    lon, lat = record["longitude"], record["latitude"]
    if lon is None:
        return []
    lat_delta = _NEARBY_RADIUS_KM / 111.32
    lon_delta = _NEARBY_RADIUS_KM / max(111.32 * math.cos(math.radians(lat)), 1e-6)
    with _session_factory()() as db:
        q = db.query(Sector.name, Sector.longitude, Sector.latitude, Sector.azimuth,
                     Sector.operator_name).filter(
            Sector.latitude.between(lat - lat_delta, lat + lat_delta),
            Sector.longitude.between(lon - lon_delta, lon + lon_delta))
        f = group_sql_filter(Sector.city, Sector.operator, user)
        if f is not None:
            q = q.filter(f)
        rows = q.all()
    out = []
    for name, s_lon, s_lat, azimuth, operator in rows:
        if not _valid_coord(s_lon, s_lat):
            continue
        out.append({"name": name, "longitude": s_lon, "latitude": s_lat, "azimuth": azimuth,
                    "operator": str(operator).strip() if operator else None,
                    "distance_m": round(DistanceCalculator.calculate_distance(lon, lat, s_lon, s_lat) * 1000, 1)})
    out.sort(key=lambda item: item["distance_m"])
    return out


def _spacing(record: Dict[str, Any], nearby: List[Dict[str, Any]]
             ) -> Tuple[Optional[int], List[str], Optional[str]]:
    """平均站间距（最近 4 个其他物理点）、共站的其他运营商、方位角核对提示。"""
    points: List[float] = []
    co_site: set = set()
    note = None
    for item in nearby:
        distance = item["distance_m"]
        if distance <= _CO_SITE_M:
            if item["operator"] and record["operators"] and item["operator"] not in record["operators"]:
                co_site.add(item["operator"])
            continue
        if len(points) < _NEAREST_POINTS:
            points.append(distance)
        if note is None and distance <= _BEARING_CHECK_M:
            note = _bearing_note(record, item)
    return (round(sum(points) / len(points)) if points else None), sorted(co_site), note


def spacing_band(cover_type: str, avg_spacing_m: Optional[int]) -> Optional[str]:
    if cover_type == "indoor":
        return "indoor"
    if avg_spacing_m is None:
        return None
    for band, upper in SPACING_BANDS:
        if upper is None or avg_spacing_m <= upper:
            return band
    return SPACING_BANDS[-1][0]


def _latest_metric_end(db, user) -> Optional[str]:
    """本组指标数据的最晚日期（只读数据集元数据，不扫行表）。"""
    q = db.query(Workbook.metadata_json).filter(
        Workbook.file_type == "station_metrics", Workbook.deleted_at.is_(None))
    f = group_sql_filter(Workbook.city, Workbook.operator, user)
    if f is not None:
        q = q.filter(f)
    ends = []
    for (meta,) in q.all():
        try:
            span = json.loads(meta or "{}").get("timeRange") or []
        except (TypeError, ValueError):
            continue
        if len(span) == 2 and span[1]:
            ends.append(str(span[1])[:10])
    return max(ends) if ends else None


def _version_note(db, user, window_end: Optional[str]) -> Optional[str]:
    """工参导入日晚于指标周期结束日：工参可能与指标期间的实际配置不一致。"""
    full_ids = active_workbook_ids(db, "full_params", user)
    if not full_ids:
        return None
    imported = [str(row[0])[:10] for row in db.query(Workbook.created_at)
                .filter(Workbook.id.in_(full_ids)).all() if row[0]]
    kpi_end = (window_end or "")[:10] or _latest_metric_end(db, user)
    if imported and kpi_end and max(imported) > kpi_end:
        return (f"工参于 {max(imported)} 导入，晚于指标周期结束日 {kpi_end}，"
                "工参可能与指标期间的实际配置不一致")
    return None


def _checks(record: Dict[str, Any], conflicts: List[str], bearing_note: Optional[str],
            version_note: Optional[str]) -> List[Dict[str, str]]:
    """未通过的工参检查项；error 级会把工参可信度降为低。"""
    checks: List[Dict[str, str]] = []

    def add(level: str, check: str, message: str) -> None:
        checks.append({"id": f"W{len(checks) + 1}", "level": level,
                       "check": check, "message": message})

    if record["longitude"] is None:
        add("error", "坐标缺失", "工参经纬度缺失或为 0，无法做距离、方向与覆盖核查")
    if conflicts:
        add("error", "同名工参记录冲突",
            f"同一小区的多条工参记录在 {'、'.join(conflicts)} 上取值不一致，需先核实以哪条为准")
    azimuth = record["azimuth"]
    if azimuth is None or not 0 <= float(azimuth) <= 360:
        add("error", "方位角缺失或越界", "工参方位角缺失或不在 0~360 度，无法核对覆盖方向")
    if record["is_shared"] is None:
        add("error", "共享标识缺失", "工参未填写是否共享，无法判定是否为共享载波")
    for field, label in (("pci", "PCI"), ("tac", "TAC"), ("frequency", "频点")):
        if record[field] is None:
            add("warn", f"{label} 缺失", f"工参{label}缺失，相关核查只能给出待核实结论")
    if not record["operators"]:
        add("warn", "运营商归属缺失", "工参未填写运营商，无法判断共站与共享影响范围")
    if bearing_note:
        add("warn", "方位角与最近邻方向偏差过大", bearing_note)
    if version_note:
        add("warn", "工参版本与指标周期不一致", version_note)
    return checks


def _mnc(value: Any) -> str:
    text = str(value or "").strip()
    return str(int(text)) if text.isdigit() else text


def _cross_operator_neighbors(neighbors: Optional[Dict[str, Any]]) -> int:
    """网管邻区里源、目标分属不同运营商的条数（01 与 1 视为同一 MNC）。"""
    count = 0
    for row in (neighbors or {}).get("neighbors") or []:
        source, target = _mnc(row.get("source_mnc")), _mnc(row.get("target_mnc"))
        if source and target and source != target:
            count += 1
    return count


def _sharing(record: Dict[str, Any], neighbors: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    plmns = record["plmns"]
    if record["is_shared"] is True or len(plmns) >= 2:
        mode = "shared_carrier"
    elif record["is_shared"] is False:
        mode = "independent"
    else:
        mode = "unknown"
    cross = _cross_operator_neighbors(neighbors)
    return {"mode": mode, "mode_label": _MODE_LABELS[mode], "operators": record["operators"],
            "plmns": plmns, "is_boundary": cross > 0, "cross_operator_neighbors": cross,
            "co_site_operators": [], "kpi_by_plmn": False}


def _power(record: Dict[str, Any], network_type: Optional[str]) -> Dict[str, Any]:
    """功率统一换算为 dBm：4G 工参单位是 dBm，5G 是 0.1dBm；余量 = 最大 − 实际。"""
    network = (network_type or record.get("network_type") or "").upper()
    scale = 0.1 if network == "NR" else 1.0

    def dbm(field: str) -> Optional[float]:
        value = record.get(field)
        return None if value is None else round(float(value) * scale, 1)

    max_tx, actual = dbm("max_tx_power"), dbm("actual_tx_power")
    available = max_tx is not None and actual is not None
    return {"unit": "dBm", "rs_power": dbm("rs_power"), "max_tx_power": max_tx,
            "actual_tx_power": actual,
            "headroom": round(max_tx - actual, 1) if available else None,
            "headroom_available": available,
            "tx_antenna_ports": record.get("tx_antenna_ports"),
            "aau_channels": record.get("aau_channels")}


def _scene(record: Dict[str, Any], spacing_m: Optional[int]) -> Dict[str, Any]:
    band = spacing_band(record["cover_type"], spacing_m)
    indoor = record["cover_type"] == "indoor"
    return {"cover_type": record["cover_type"],
            "cover_type_label": SPACING_BAND_LABELS["indoor"] if indoor else "宏站",
            "avg_site_spacing_m": spacing_m, "spacing_band": band,
            "spacing_band_label": SPACING_BAND_LABELS.get(band),
            "bandwidth": record["bandwidth"]}


def _gaps(record: Dict[str, Any], sharing: Dict[str, Any],
          power: Dict[str, Any]) -> List[Dict[str, str]]:
    gaps: List[Dict[str, str]] = []
    if all(record[field] is None for field in _POWER_FIELDS):
        gaps.append({"code": "power_fields",
                     "message": "工参未入库功率字段（需重新导入含功率列的工参），无法评估功率余量"})
    if sharing["mode"] == "shared_carrier":
        gaps.append({"code": "kpi_by_plmn",
                     "message": "缺分 PLMN 的 KPI，共享载波只能按双方合并口径判断"})
    if sharing["co_site_operators"]:
        gaps.append({"code": "co_antenna",
                     "message": "缺共天馈标识，共站小区是否共用天馈需现场核实"})
    gaps.append({"code": "downtilt",
                 "message": "下倾角未入库，无法校验下倾角与站间距的匹配性"})
    return gaps


def _missing(message: str) -> Dict[str, Any]:
    """工参缺失或画像失败：可信度按低处理，后续结论一律待核实。"""
    return {"found": False, "confidence": "low", "confidence_label": "低",
            "message": message, "workparam_checks": [], "profile": {}, "scene": {},
            "sharing": _sharing({"is_shared": None, "plmns": [], "operators": []}, None),
            "power": _power({}, None),
            "data_gaps": [{"code": "workparams", "message": message}]}


_CONFIDENCE_LABELS = {"high": "高", "medium": "中", "low": "低"}


def _confidence(checks: List[Dict[str, str]]) -> str:
    levels = {check["level"] for check in checks}
    if "error" in levels:
        return "low"
    return "medium" if "warn" in levels else "high"


def build(cell_name: str, network_type: Optional[str] = None, user=None,
          neighbors: Optional[Dict[str, Any]] = None,
          window_end: Optional[str] = None) -> Dict[str, Any]:
    """生成小区画像；任何失败都降级为"低可信度 + 原因"，不让整份诊断失败。"""
    try:
        rows = _load_cell_rows(cell_name, user)
        if not rows:
            return _missing(f"全量工参中未找到「{cell_name}」")
        record = _normalize(rows)
        spacing_m, co_site, bearing_note = _spacing(record, _load_nearby(record, user))
        with _session_factory()() as db:
            version_note = _version_note(db, user, window_end)
        checks = _checks(record, _conflicts(rows), bearing_note, version_note)
    except Exception as exc:
        logger.warning("小区画像生成失败：%s", exc, exc_info=True)
        return _missing(f"小区画像生成失败：{exc}")
    sharing = _sharing(record, neighbors)
    sharing["co_site_operators"] = co_site
    power = _power(record, network_type)
    confidence = _confidence(checks)
    return {
        "found": True, "confidence": confidence, "confidence_label": _CONFIDENCE_LABELS[confidence],
        "workparam_checks": checks, "profile": {field: record[field] for field in _VIEW_FIELDS},
        "sharing": sharing, "scene": _scene(record, spacing_m), "power": power,
        "data_gaps": _gaps(record, sharing, power),
    }
