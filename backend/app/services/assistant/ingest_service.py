"""基站参数/指标/告警/邻区关系文件解析入库

设计：
- 参数文件（无时间列）→ station_param_rows 宽表：非维度列全部进 params_json
- 指标文件（有时间列）→ station_metric_rows 长表：melt 成 小区×时间×指标
- 告警文件（网管历史告警导出）→ station_alarm_rows：列映射见 alarm_ingest
- 邻区文件（源→目标邻区对）→ station_neighbor_rows：列映射见 neighbor_ingest
- 维度列（小区名/基站ID/小区ID/制式/时间）按关键词自动识别，识别失败显式报错
- zip 内表格在内存解包读取（基站参数/邻区关系支持多文件），不落盘
"""
import io
import json
import logging
import math
import queue
import re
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
from app.models.database import (Sector, Site, StationAlarmRow, StationExternalRow,
                                 StationNeighborRow, StationParamRow, StationMetricRow, Workbook)
from .alarm_ingest import ALARM_COLUMNS, build_alarm_rows, map_alarm_columns
from .identity import cell_key, neighbor_key_resolver, param_key_resolver, workparams_index
from .neighbor_ingest import NEIGHBOR_COLUMNS, build_neighbor_rows, map_neighbor_columns
from . import rancm_reader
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
# 助手数据集解析串行锁：一次上传多份文件时，complete 端点会为每份文件各起一个
# 后台解析线程；指标会摘/建全表索引，邻区/参数/告警也会批量写同一 SQLite 库，
# 并发会互相踩踏写窗口并报 database is locked。NPT_WORKERS=1 单进程，
# 进程内锁即可覆盖所有后台解析线程；锁在 ingest_file 入口统一获取。
_DATASET_INGEST_LOCK = threading.Lock()

PARAM_TYPE = "station_params"
METRIC_TYPE = "station_metrics"
ALARM_TYPE = "station_alarms"
NEIGHBOR_TYPE = "station_neighbors"
DATASET_TYPES = (PARAM_TYPE, METRIC_TYPE, ALARM_TYPE, NEIGHBOR_TYPE)
_BATCH = 5000
_TABLE_SUFFIXES = (".xlsx", ".xls", ".xlsm", ".csv", ".txt")
# 邻区包只认三种固定前缀；同组按前缀各保留最新一份
_NEIGHBOR_FAMILY_PREFIXES = (
    ("4G邻区关系ITBBU", "LTE"),
    ("4G邻区关系SDR", "LTE"),
    ("5G邻区关系", "NR"),
)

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


# zip 内多文件导入的硬上限：防误传整包 / 压缩炸弹
_MAX_ZIP_MEMBERS = 200
_MAX_UNCOMPRESSED_BYTES = 512 * 1024 * 1024


def _is_data_member(member: zipfile.ZipInfo) -> bool:
    """过滤目录与系统临时文件（__MACOSX / .DS_Store / ~$xxx）。"""
    if member.is_dir():
        return False
    parts = Path(member.filename).parts
    if any(part.startswith(".") or part.upper() == "__MACOSX" for part in parts):
        return False
    return not Path(member.filename).name.startswith("~$")


def _open_data_files(path: Path, allow_multiple: bool) -> List[Tuple[BinaryIO, str, str]]:
    """打开数据文件，返回 [(文件对象, 后缀, 来源名)]。zip 内表格全部内存解包。"""
    suffix = path.suffix.lower()
    if suffix != ".zip":
        return [(open(path, "rb"), suffix, path.name)]
    with zipfile.ZipFile(path) as archive:
        members = [m for m in archive.infolist() if _is_data_member(m)]
        if not members:
            raise ValueError("zip 包内没有可导入的数据文件")
        if len(members) > 1 and not allow_multiple:
            raise ValueError(
                f"zip 包内须只包含一个数据文件（当前 {len(members)} 个）；"
                "仅基站参数/邻区关系支持多文件")
        if len(members) > _MAX_ZIP_MEMBERS:
            raise ValueError(f"zip 包内数据文件过多（当前 {len(members)} 个，上限 {_MAX_ZIP_MEMBERS}）")
        total = sum(m.file_size for m in members)
        if total > _MAX_UNCOMPRESSED_BYTES:
            raise ValueError(
                f"zip 包解压后体积过大（{total // 1024 // 1024}MB，上限 "
                f"{_MAX_UNCOMPRESSED_BYTES // 1024 // 1024}MB）")
        files: List[Tuple[BinaryIO, str, str]] = []
        for member in members:
            inner_suffix = Path(member.filename).suffix.lower()
            if inner_suffix not in _TABLE_SUFFIXES:
                raise ValueError(
                    f"zip 包内文件格式不支持：{inner_suffix}（仅支持 {'/'.join(_TABLE_SUFFIXES)}）")
            files.append((io.BytesIO(archive.read(member)), inner_suffix,
                          Path(member.filename).name))
        return files


def _read_tables(path: Path, allow_multiple: bool, allow_skip: bool = False
                 ) -> Tuple[List[Tuple[pd.DataFrame, str]], List[Dict[str, str]]]:
    """读取全部数据文件为 DataFrame（Excel 取第一个 sheet）。

    allow_skip=True 时读不出来的文件记入 skipped 继续读下一份（基站参数批量导入）。
    """
    tables: List[Tuple[pd.DataFrame, str]] = []
    skipped: List[Dict[str, str]] = []
    for handle, suffix, source in _open_data_files(path, allow_multiple):
        try:
            if suffix in (".csv", ".txt"):
                df = pd.read_csv(handle, dtype=str, keep_default_na=False,
                                 encoding="utf-8-sig", on_bad_lines="skip")
            elif suffix in (".xlsx", ".xls", ".xlsm"):
                try:
                    df = pd.read_excel(handle, sheet_name=0, dtype=str, engine="calamine")
                except Exception:
                    handle.seek(0)
                    df = pd.read_excel(handle, sheet_name=0, dtype=str)
            else:
                raise ValueError(f"不支持的文件格式：{suffix}（仅支持 {'/'.join(_TABLE_SUFFIXES)}）")
        except Exception as e:
            if allow_skip:
                skipped.append({"name": source, "reason": str(e)})
                continue
            raise ValueError(f"{source}: {e}") from e
        finally:
            handle.close()
        tables.append((df, source))
    return tables, skipped


def _classify_columns(df: pd.DataFrame) -> Dict[str, Optional[str]]:
    cols = [_norm_col(c) for c in df.columns]
    mapping = {
        "cell_name": _match_col(cols, _CELL_NAME_KEYS),
        "site_id": _match_col(cols, _SITE_ID_KEYS),
        "cell_id": _match_col(cols, _CELL_ID_KEYS),
        "network": _match_col(cols, _NETWORK_KEYS),
        "time": _match_col(cols, _TIME_KEYS),
    }
    # RANCM 指标表小区名列：4G「E-UTRAN FDD小区名称」、5G「DU物理小区名称」
    # （表头含 \xa0 不可见字符，_norm_col 已去换行，这里再归一空白）。
    if not mapping["cell_name"]:
        for c in cols:
            cc = re.sub(r"[\s\xa0\u200b-\u200f\ufeff]", "", c)
            if cc in ("E-UTRANFDD小区名称", "DU物理小区名称"):
                mapping["cell_name"] = c
                break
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


def _prepare_tables(path: Path, data_type: Optional[str]
                    ) -> Tuple[str, List[Tuple[pd.DataFrame, Optional[Dict[str, Optional[str]]], str]],
                               List[Dict[str, str]]]:
    """读取并校验全部数据文件（旧单表格式兼容路径）。

    RANCM 多 sheet 真实导出由 _prepare_rancm 处理；此路径服务简单 CSV/单表 Excel
    与平台自有导出（13 列邻区、小区名+时间指标）。
    """
    allow_skip = data_type == PARAM_TYPE
    allow_multiple = data_type in (PARAM_TYPE, NEIGHBOR_TYPE)
    wb_type: Optional[str] = None
    prepared: List[Tuple[pd.DataFrame, Optional[Dict[str, Optional[str]]], str]] = []
    skipped: List[Dict[str, str]] = []
    frames, read_skipped = _read_tables(path, allow_multiple, allow_skip)
    skipped.extend(read_skipped)
    for df, source in frames:
        df.columns = [_norm_col(c) for c in df.columns]
        if df.empty:
            continue
        try:
            if data_type in (ALARM_TYPE, NEIGHBOR_TYPE):
                frame_type = data_type
                col = None
            else:
                col = _classify_columns(df)
                frame_type = data_type if data_type in (PARAM_TYPE, METRIC_TYPE) else (
                    METRIC_TYPE if col["time"] else PARAM_TYPE)
        except ValueError as e:
            if allow_skip:
                skipped.append({"name": source, "reason": str(e)})
                continue
            raise ValueError(f"{source}: {e}") from e
        if wb_type is None:
            wb_type = frame_type
        prepared.append((df, col, source))
    # 全部跳过时由 ingest_file 收口：不留空数据集、也不报错
    return wb_type or PARAM_TYPE, prepared, skipped


# RANCM 真实导出按 sheet 类别路由到对应数据集类型
_RANCM_KIND_TO_TYPE = {"param": PARAM_TYPE, "neighbor": NEIGHBOR_TYPE,
                       "external": NEIGHBOR_TYPE}


def _is_rancm_package(path: Path, data_type: Optional[str]) -> bool:
    """判断是否 RANCM 多 sheet 真实导出（参数/邻区包）。

    指标/告警是单行表头单表，走旧路径。参数/邻区 zip 内须含已知 RANCM 业务 sheet
    （ITRAN_*/连接态/*Relation/External*）才走 RANCM 路径；平台自有导出的简单
    xlsm（13 列邻区、小区名+功率参数）仍走旧路径，保持兼容。
    """
    if data_type not in (PARAM_TYPE, NEIGHBOR_TYPE):
        return False
    if path.suffix.lower() != ".zip":
        return False
    try:
        with zipfile.ZipFile(path) as archive:
            for m in archive.infolist():
                if m.is_dir() or not _is_data_member(m):
                    continue
                name = Path(m.filename).name.lower()
                if name.startswith("result."):
                    continue
                if Path(m.filename).suffix.lower() not in (".xlsx", ".xlsm"):
                    continue
                try:
                    xls = pd.ExcelFile(io.BytesIO(archive.read(m)), engine="calamine")
                except Exception:  # noqa: BLE001
                    continue
                for sn in xls.sheet_names:
                    if rancm_reader.classify_sheet(sn) in ("param", "neighbor", "external"):
                        return True
                    # SDR 导出 sheet 名不含已知关键词：按表头锚点兜底识别参数表
                    raw = xls.parse(sn, header=None, nrows=10)
                    if raw.empty:
                        continue
                    _, _, cn, en = rancm_reader.detect_header(raw)
                    cols = rancm_reader._dedupe_columns(cn, en)
                    if rancm_reader.classify_param_columns(cols):
                        return True
    except zipfile.BadZipFile:
        return False
    return False


def _neighbor_prefix_from_filename(name: str) -> Optional[str]:
    """按三个固定前缀判定邻区包分组（4G-ITBBU / 4G-SDR / 5G）。"""
    stem = Path(name or "").stem
    for prefix, _family in _NEIGHBOR_FAMILY_PREFIXES:
        if stem.startswith(prefix):
            return prefix
    return None


def _neighbor_family_from_filename(name: str) -> Optional[str]:
    stem = Path(name or "").stem
    for prefix, family in _NEIGHBOR_FAMILY_PREFIXES:
        if stem.startswith(prefix):
            return family
    return None


def _legacy_neighbor_prefix(name: str) -> Optional[str]:
    """存量数据集没有前缀元数据时兜底：5G邻区关系可沿用，4G旧名独立分组。"""
    prefix = _neighbor_prefix_from_filename(name)
    if prefix:
        return prefix
    text = str(name or "")
    if text.startswith("5G") or "5G邻区" in text:
        return "legacy:5G邻区关系"
    if text.startswith("4G") or "4G邻区" in text:
        return "legacy:4G邻区关系"
    return None


def _legacy_neighbor_family(name: str) -> Optional[str]:
    prefix = _legacy_neighbor_prefix(name)
    if prefix is None:
        return None
    for known, family in _NEIGHBOR_FAMILY_PREFIXES:
        if prefix == known:
            return family
    return "LTE" if "4G" in prefix else "NR"


def _validate_neighbor_family(sources: List[str], original_name: str) -> Tuple[str, str]:
    """按外层上传文件名判定（制式, 固定前缀）；传入列表保留 raw 文件名回退。"""
    names = [Path(source).name for source in sources]
    # 分块上传的单文件在磁盘上叫 raw.xlsx/raw.zip，真实名称在 original_name
    if len(names) == 1 and Path(names[0]).stem.lower() == "raw":
        names = [Path(original_name).name]
    families = []
    for name in names:
        family = _neighbor_family_from_filename(name)
        if family is None:
            raise ValueError(
                "邻区文件命名不符合要求：须以“4G邻区关系ITBBU”“4G邻区关系SDR”或"
                "“5G邻区关系”开头"
            )
        families.append(family)
    unique = set(families)
    if len(unique) > 1:
        raise ValueError("同一次邻区导入只能包含一种制式，不得混合4G邻区关系与5G邻区关系文件")
    prefix = _neighbor_prefix_from_filename(names[0]) or "default"
    return families[0], prefix


def _prepare_rancm(path: Path, data_type: str
                   ) -> Tuple[str, List[rancm_reader.RancmSheet], List[Dict[str, str]]]:
    """读取 RANCM 包，按 sheet 类别筛选出与 data_type 匹配的业务 sheet。

    参数包取 param sheet；邻区包取 neighbor + external sheet。
    返回 (wb_type, sheets, skipped)。
    """
    skipped: List[Dict[str, str]] = []
    try:
        sheets = rancm_reader.read_rancm_package(
            path, _open_data_files(path, allow_multiple=True))
    except ValueError as e:
        raise ValueError(str(e)) from e
    want = {"param"} if data_type == PARAM_TYPE else {"neighbor", "external"}
    selected = [s for s in sheets if s.kind in want]
    for s in sheets:
        if s.kind not in want and s.kind != "unknown":
            skipped.append({"name": f"{s.source}:{s.sheet_name}",
                            "reason": f"sheet 类别 {s.kind} 与导入类型 {data_type} 不符"})
    if not selected:
        raise ValueError("RANCM 包内未找到可导入的业务工作表"
                         "（参数包须含 ITRAN_*/连接态 sheet，邻区包须含 *Relation/External* sheet）")
    return data_type, selected, skipped


_SUM_META_KEYS = ("rowCount", "skippedRows", "dedupedRows", "replacedRows",
                  "cellCount", "sourceCellCount", "targetCellCount")


def _merge_meta(metas: List[Dict[str, Any]]) -> Dict[str, Any]:
    """合并 zip 内多份文件的解析统计，供数据集列表展示。"""
    if len(metas) == 1:
        return metas[0]
    merged: Dict[str, Any] = {}
    for meta in metas:
        for key, value in meta.items():
            if value is None:
                continue
            if key == "fields":
                merged[key] = list(dict.fromkeys(merged.get(key, []) + list(value)))
            elif key in _SUM_META_KEYS:
                merged[key] = merged.get(key, 0) + int(value or 0)
            elif key == "timeRange":
                cur = merged.get(key)
                if not cur or not cur[0]:
                    merged[key] = list(value)
                elif value[0]:
                    merged[key] = [min(cur[0], value[0]), max(cur[1], value[1])]
            elif key == "columns":
                cur = merged.setdefault(key, {})
                for col_name, detail in value.items():
                    if col_name in cur and isinstance(cur[col_name], dict):
                        cur[col_name]["distinct"] = max(
                            cur[col_name].get("distinct", 0), detail.get("distinct", 0))
                    else:
                        cur[col_name] = detail
            elif isinstance(value, dict):
                target = merged.setdefault(key, {})
                for sub_key, sub_value in value.items():
                    if isinstance(sub_value, (int, float)) and not isinstance(sub_value, bool):
                        target[sub_key] = target.get(sub_key, 0) + sub_value
                    else:
                        target[sub_key] = sub_value
            elif key not in merged:
                merged[key] = value
    return merged


def _ingest_tables(prepared, wb_type: str, wb_id: str, user_id: int,
                   created: str, city: Optional[str], operator: Optional[str],
                   original_name: str,
                   skipped: Optional[List[Dict[str, str]]] = None) -> Dict[str, Any]:
    """逐份入库；基站参数中无法识别的表跳过，其余类型失败仍显式报错。"""
    skipped = skipped if skipped is not None else []
    metas: List[Dict[str, Any]] = []
    for df, col, source in prepared:
        try:
            if wb_type == ALARM_TYPE:
                metas.append(_ingest_alarms(df, wb_id, user_id, created, city, operator))
            elif wb_type == NEIGHBOR_TYPE:
                metas.append(_ingest_neighbors(df, wb_id, user_id, created, city, operator))
            elif wb_type == PARAM_TYPE:
                fields, count = _ingest_params(df, col, wb_id, user_id, created, city, operator)
                metas.append({"fields": fields, "rowCount": count,
                              "columns": profile.profile_columns(
                                  df, fields, [v for v in (col or {}).values() if v])})
            else:
                fields, count, gran, tmin, tmax, replaced = _ingest_metrics(
                    df, col, wb_id, user_id, created, original_name, city, operator)
                # cellCount：入库时算好写元数据，供 catalog 直接读（不再全表 COUNT(DISTINCT)）
                cell_count = int(df[col["cell_name"]].map(_clean).dropna().nunique()) \
                    if col.get("cell_name") else 0
                metas.append({"fields": fields, "rowCount": count, "granularity": gran,
                              "cellCount": cell_count,
                              "timeRange": [tmin, tmax], "replacedRows": replaced,
                              "metricIds": sorted({mid for mid in
                                  (metric_registry.resolve_column(c) for c in fields) if mid}),
                              "columns": profile.profile_columns(
                                  df, fields, [v for v in (col or {}).values() if v])})
        except ValueError as e:
            if wb_type == PARAM_TYPE:
                skipped.append({"name": source, "reason": str(e)})
                continue
            raise ValueError(f"{source}: {e}") from e
    meta = _merge_meta(metas) if metas else {"fields": [], "rowCount": 0}
    if skipped:
        meta["skippedFiles"] = skipped
    return meta


def _find_reingest_metric(name: str, city: Optional[str],
                          operator: Optional[str]) -> Optional[Dict[str, Any]]:
    """同组同名指标文件重传：已有可用数据集则返回其摘要，免解析入库。"""
    with SessionLocal() as db:
        q = db.query(Workbook).filter(
            Workbook.name == name,
            Workbook.file_type == METRIC_TYPE,
            Workbook.deleted_at.is_(None),
            Workbook.status == "ready",
        )
        # 组隔离：与上传者归属严格一致，避免跨组命中同名文件
        q = q.filter(Workbook.city == city) if city is not None else q.filter(
            Workbook.city.is_(None))
        q = q.filter(Workbook.operator == operator) if operator is not None else q.filter(
            Workbook.operator.is_(None))
        wb = q.order_by(Workbook.created_at.desc()).first()
        if wb is None:
            return None
        try:
            row_count = json.loads(wb.metadata_json or "{}").get("rowCount") or 0
        except Exception:  # noqa: BLE001
            return None
        if not row_count:
            return None
        summary = _wb_summary(wb)
    summary["unchanged"] = True
    return summary


def ingest_file(*args, **kwargs) -> Dict[str, Any]:
    """所有助手数据集解析的唯一入口：进程内串行，避免并发写 SQLite 相互抢锁。"""
    with _DATASET_INGEST_LOCK:
        return _ingest_file_locked(*args, **kwargs)


def _ingest_file_locked(file_path: str, original_name: str, user_id: int,
                        city: Optional[str] = None, operator: Optional[str] = None,
                        data_type: Optional[str] = None, *,
                        workbook_id: Optional[str] = None,
                        notify_sync: bool = True) -> Dict[str, Any]:
    """解析并入库。返回 workbook 摘要 dict。失败抛 ValueError（含中文原因）

    city/operator: 数据所属组（地市+运营商）归属快照，取自上传者。
    data_type: 数据集类型；参数/指标不传时按有无时间列推断，告警必须显式指定。
        zip 内多份表格仅对基站参数/邻区关系生效，其余类型仍要求单文件。
    workbook_id: 同步解包时沿用服务器 data_id；notify_sync: 解包侧不重复记账。
    """
    # 同名指标文件重传免解析：跳过"删 200 万行 + 插 200 万行"。
    # 仅拦用户上传；桌面同步解包沿用原 data_id（workbook_id 非空）必须照常重建。
    if workbook_id is None and notify_sync and data_type == METRIC_TYPE:
        reused = _find_reingest_metric(original_name, city, operator)
        if reused is not None:
            logger.info("同名指标数据集免重导: %s (%s)", original_name, reused["id"])
            return reused

    path = Path(file_path)
    is_rancm = _is_rancm_package(path, data_type)
    rancm_sheets: List[rancm_reader.RancmSheet] = []
    neighbor_family: Optional[str] = None
    neighbor_prefix: Optional[str] = None
    if is_rancm:
        wb_type, rancm_sheets, skipped = _prepare_rancm(path, data_type)
        prepared = []
        if wb_type == NEIGHBOR_TYPE:
            # 前缀契约只约束用户上传的外层文件名；zip 内成员名不参与判定
            neighbor_family, neighbor_prefix = _validate_neighbor_family(
                [original_name], original_name)
    else:
        wb_type, prepared, skipped = _prepare_tables(path, data_type)
        if wb_type == NEIGHBOR_TYPE:
            neighbor_family = _neighbor_family_from_filename(original_name)
            neighbor_prefix = _neighbor_prefix_from_filename(original_name)
    if not prepared and not rancm_sheets:
        # 基站参数整包都识别不了：不留空数据集、不报错，由前端按成功处理
        path.unlink(missing_ok=True)
        return {"id": "", "name": original_name, "fileType": wb_type,
                "status": "ready", "rowCount": 0, "skippedFiles": skipped, "noData": True}

    wb_id = workbook_id or str(uuid.uuid4())
    created = _now()
    saved = settings.UPLOAD_DIR / f"{wb_id}{path.suffix.lower()}"
    if path.resolve() != saved.resolve():
        shutil.move(str(path), str(saved))

    # 先提交 Workbook，行数据外键才合法
    _register_workbook(wb_id, user_id, city, operator, original_name, wb_type,
                       saved, created)

    try:
        if is_rancm:
            meta = _ingest_rancm(rancm_sheets, wb_type, wb_id, user_id, created,
                                 city, operator, skipped)
        else:
            meta = _ingest_tables(prepared, wb_type, wb_id, user_id, created,
                                  city, operator, original_name, skipped)
    except Exception:
        # 解析失败：清理半成品 Workbook，避免孤儿元数据
        delete_dataset(wb_id, notify_sync=False)
        raise

    if wb_type == NEIGHBOR_TYPE and neighbor_family:
        meta["neighborFamily"] = neighbor_family
        meta["neighborPrefix"] = neighbor_prefix or "default"

    with SessionLocal() as db:
        obj = db.query(Workbook).filter_by(id=wb_id).first()
        obj.metadata_json = json.dumps(meta, ensure_ascii=False)
        obj.status = "ready"
        db.commit()
        summary = _wb_summary(obj)

    # 数据集集合变化 → 失效目录缓存（下一轮对话重建，避免读到旧覆盖范围）
    from . import catalog
    catalog.invalidate_cache()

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


def _dataset_neighbor_meta(workbook_id: str) -> Tuple[Optional[str], Optional[str]]:
    """读取邻区数据集 (制式, 固定前缀)；存量数据按名称兜底。"""
    with SessionLocal() as db:
        wb = db.query(Workbook).filter(Workbook.id == workbook_id).first()
        if wb is None:
            return None, None
        try:
            meta = json.loads(wb.metadata_json or "{}")
        except Exception:  # noqa: BLE001
            meta = {}
        family = meta.get("neighborFamily") or _legacy_neighbor_family(wb.name)
        prefix = meta.get("neighborPrefix") or _legacy_neighbor_prefix(wb.name)
        return family, prefix


def _dataset_granularity(workbook_id: str) -> Optional[str]:
    with SessionLocal() as db:
        wb = db.query(Workbook).filter(Workbook.id == workbook_id).first()
        if wb is None:
            return None
        return (json.loads(wb.metadata_json or "{}")).get("granularity")


def _prune_old_neighbor_datasets(workbook_id: str) -> None:
    """邻区包按固定前缀分别保留最新一份：只退役同组同前缀的旧包。"""
    family, prefix = _dataset_neighbor_meta(workbook_id)
    if family is None or prefix is None:
        return
    with SessionLocal() as db:
        cur = db.query(Workbook).filter(Workbook.id == workbook_id).first()
        if cur is None:
            return
        q = db.query(Workbook.id).filter(
            Workbook.file_type == NEIGHBOR_TYPE,
            Workbook.deleted_at.is_(None),
            Workbook.id != workbook_id,
        )
        if cur.city is not None:
            q = q.filter(Workbook.city == cur.city)
        if cur.operator is not None:
            q = q.filter(Workbook.operator == cur.operator)
        olds = [row[0] for row in q.order_by(Workbook.created_at.desc()).all()]
    for old_id in olds:
        old_family, old_prefix = _dataset_neighbor_meta(old_id)
        if old_family != family or old_prefix != prefix:
            continue
        try:
            if _retire_dataset(old_id):
                logger.info("自动退役旧邻区数据集: %s (%s/%s)", old_id, family, prefix)
        except Exception:  # noqa: BLE001
            logger.warning("自动退役旧邻区数据集失败: %s", old_id, exc_info=True)


def _prune_old_datasets(workbook_id: str, file_type: str) -> None:
    """导入后自动清理旧数据集：邻区按固定前缀各留最新；指标按粒度/制式留 N 份。"""
    if file_type == NEIGHBOR_TYPE:
        _prune_old_neighbor_datasets(workbook_id)
        return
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


def _register_workbook(wb_id: str, user_id: int, city: Optional[str], operator: Optional[str],
                       name: str, wb_type: str, saved: Path, created: str, *,
                       metadata: Optional[Dict[str, Any]] = None,
                       status: str = "processing", size: Optional[int] = None) -> None:
    """落 Workbook 元数据；同 id 已存在（同步覆盖）则复位软删标记后更新。"""
    with SessionLocal() as db:
        wb = db.query(Workbook).filter_by(id=wb_id).first()
        if wb is None:
            wb = Workbook(id=wb_id)
            db.add(wb)
        wb.user_id = user_id
        wb.city = city
        wb.operator = operator
        wb.name = name
        wb.file_type = wb_type
        wb.status = status
        wb.size = size if size is not None else (
            saved.stat().st_size if saved.is_file() else None)
        wb.original_path = str(saved)
        wb.created_at = created
        wb.deleted_at = None
        wb.error_message = None
        if metadata is not None:
            wb.metadata_json = json.dumps(metadata, ensure_ascii=False)
        db.commit()


def _drop_same_name_metric_rows(workbook_id: str, source_name: str) -> None:
    """快速路径的同名去重：整包删除其它同名数据集的指标行（对齐 _replace_metric_window）。"""
    with SessionLocal() as db:
        same_name_ids = [r[0] for r in db.query(Workbook.id).filter(
            Workbook.name == source_name, Workbook.id != workbook_id).all()]
    for old_id in same_name_ids:
        while True:
            with SessionLocal() as db:
                ids = db.execute(
                    select(StationMetricRow.id).where(
                        StationMetricRow.workbook_id == old_id).limit(_ROW_CLEANUP_BATCH)
                ).scalars().all()
                if not ids:
                    break
                db.execute(delete(StationMetricRow).where(StationMetricRow.id.in_(ids)))
                db.commit()
            time.sleep(0.05)


def _attach_rows_into_main(main_path: Path, snapshot_path: Path, workbook_id: str,
                           user_id: int, city: Optional[str], operator: Optional[str]) -> None:
    """把行快照批量灌入主库：先清空本 workbook 旧行，再 ATTACH + INSERT...SELECT。

    大表先摘二级索引、灌完重建（与主库 ingest 同口径）；用单条 UPDATE 盖接收方章。
    """
    import sqlite3

    models = (StationMetricRow, StationParamRow, StationAlarmRow,
              StationNeighborRow, StationExternalRow)
    con = sqlite3.connect(str(main_path), timeout=60)
    try:
        con.execute("PRAGMA synchronous=NORMAL")
        con.execute("ATTACH DATABASE ? AS snap", (str(snapshot_path),))
        try:
            for model in models:
                table = model.__tablename__
                if not con.execute(
                    "SELECT 1 FROM snap.sqlite_master WHERE type='table' AND name=?", (table,)
                ).fetchone():
                    continue
                snap_cols = {r[1] for r in con.execute(f'PRAGMA snap.table_info("{table}")')}
                cols = [c.name for c in model.__table__.columns
                        if c.name != "id" and c.name in snap_cols]
                if not cols:
                    continue
                col_sql = ", ".join(f'"{c}"' for c in cols)
                count = int(con.execute(f'SELECT COUNT(*) FROM snap."{table}"').fetchone()[0])
                # 先借 workbook_id 索引删旧行，再摘二级索引灌新行：顺序反了会全表扫描。
                con.execute(f'DELETE FROM main."{table}" WHERE workbook_id=?', (workbook_id,))
                con.commit()
                saved_idx: List[Tuple[str, str]] = []
                if count >= 500000:
                    saved_idx = [(r[0], r[1]) for r in con.execute(
                        "SELECT name, sql FROM sqlite_master WHERE type='index' "
                        "AND tbl_name=? AND sql IS NOT NULL", (table,)).fetchall()]
                    for name, _ in saved_idx:
                        con.execute(f'DROP INDEX "{name}"')
                    con.commit()
                con.execute(
                    f'INSERT INTO main."{table}" ({col_sql}) '
                    f'SELECT {col_sql} FROM snap."{table}"')
                con.commit()
                if saved_idx:
                    for name, sql in saved_idx:
                        con.execute(sql)
                    con.commit()
                if "workbook_id" in cols:
                    assignments = []
                    params: List[Any] = []
                    if "user_id" in cols:
                        assignments.append("user_id=?")
                        params.append(user_id)
                    if "city" in cols:
                        assignments.append("city=?")
                        params.append(city)
                    if "operator" in cols:
                        assignments.append("operator=?")
                        params.append(operator)
                    if assignments:
                        con.execute(
                            f'UPDATE main."{table}" SET {", ".join(assignments)} '
                            f'WHERE workbook_id=?', params + [workbook_id])
                        con.commit()
        finally:
            con.execute("DETACH DATABASE snap")
    finally:
        con.close()


def restore_dataset_from_rows(workbook_id: str, snapshot_path: Path,
                              entry: Dict[str, Any], user_id: int,
                              city: Optional[str], operator: Optional[str]) -> Dict[str, Any]:
    """同步包携带行快照时直接装载，跳过 Excel 解析与双写。

    校验失败抛 ValueError，由 install_package 回退到 restore_dataset 重解析源文件。
    """
    from . import dataset_rows

    schema_version = entry.get("rowsSchemaVersion")
    if schema_version is not None and int(schema_version) != dataset_rows.ROWS_SCHEMA_VERSION:
        raise ValueError(f"不支持的行快照版本：{schema_version}")

    expected_sha = entry.get("rowsSha256")
    expected_rows = entry.get("rowCount")
    if expected_sha and dataset_rows.sha256_file(snapshot_path) != expected_sha:
        raise ValueError("行快照 sha256 校验失败")
    info = dataset_rows.snapshot_info(snapshot_path)
    if expected_rows is not None and int(info["total_rows"]) != int(expected_rows):
        raise ValueError(f"行快照行数不符：{info['total_rows']} != {expected_rows}")

    wb_type = entry.get("fileType")
    if wb_type not in DATASET_TYPES:
        raise ValueError(f"不支持的助手数据集类型：{wb_type}")

    name = entry.get("name") or workbook_id
    meta = dict(entry.get("metadata") or {})
    created = entry.get("uploadDate") or _now()
    suffix = Path(str(entry.get("originalPath") or "")).suffix or ".xlsx"
    saved = settings.UPLOAD_DIR / f"{workbook_id}{suffix}"

    if wb_type == METRIC_TYPE:
        _drop_same_name_metric_rows(workbook_id, name)

    from app.core import database as db_module

    _attach_rows_into_main(Path(db_module.engine.url.database), snapshot_path,
                           workbook_id, user_id, city, operator)
    dataset_rows.install_snapshot(workbook_id, snapshot_path)
    _register_workbook(workbook_id, user_id, city, operator, name, wb_type, saved,
                       created, metadata=meta, status="ready", size=entry.get("size"))

    from . import catalog

    catalog.invalidate_cache()
    return {"id": workbook_id, "name": name, "fileType": wb_type,
            "status": "ready", "rowCount": info["total_rows"], **meta}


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
    # 先取同名旧数据集 id：重传场景按 workbook_id 索引整包删除（O(索引范围)），
    # 避免逐小区 IN×时间窗 OR 子查询在千万行上反复扫描（曾单批删除持锁数分钟，
    # 期间全库写请求排队、读请求被拖到几十秒）。
    with SessionLocal() as db:
        same_name_ids = [r[0] for r in db.query(Workbook.id).filter(
            Workbook.name == source_name, Workbook.id != workbook_id).all()]
    deleted = 0
    # 整包删除：每批一个短事务，批间让出写窗口给其它请求
    for old_id in same_name_ids:
        while True:
            with SessionLocal() as db:
                ids = db.execute(
                    select(StationMetricRow.id).where(
                        StationMetricRow.workbook_id == old_id)
                    .limit(_ROW_CLEANUP_BATCH)).scalars().all()
                if not ids:
                    break
                deleted += db.execute(
                    delete(StationMetricRow).where(StationMetricRow.id.in_(ids))
                ).rowcount
                db.commit()
            time.sleep(0.05)
    # 同一 workbook 重传（同步解包等场景）：按小区×时间窗精确替换，小批短事务
    with SessionLocal() as db:
        for start in range(0, len(cells), _IN_BATCH):
            q = db.query(StationMetricRow).filter(
                StationMetricRow.workbook_id == workbook_id,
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


def _ingest_neighbors(df: pd.DataFrame, wb_id: str, user_id: int, created: str,
                      city: Optional[str] = None, operator: Optional[str] = None) -> Dict[str, Any]:
    """邻区关系表 → station_neighbor_rows；缺必填列显式报错并列出缺失项。"""
    cols, missing = map_neighbor_columns(list(df.columns))
    if missing:
        raise ValueError("邻区文件缺少必要列：" + "、".join(
            "/".join(NEIGHBOR_COLUMNS[f]) for f in missing))
    rows, stats = build_neighbor_rows(df, cols, wb_id=wb_id, user_id=user_id, created=created,
                                      city=city, operator=operator)
    if not rows:
        raise ValueError("邻区文件没有可解析的记录（源小区名称与目标小区名称均须有值）")
    for start in range(0, len(rows), _BATCH):
        _bulk_insert(StationNeighborRow, rows[start:start + _BATCH])
    return {"fields": list(df.columns), **stats}


def _ingest_params(df: pd.DataFrame, col: Dict[str, Optional[str]],
                   wb_id: str, user_id: int, created: str,
                   city: Optional[str] = None, operator: Optional[str] = None) -> Tuple[List[str], int]:
    dims = {v for v in col.values() if v}
    param_cols = [c for c in df.columns if c not in dims]
    if not param_cols:
        raise ValueError("参数文件除小区名等维度列外没有参数列")

    # 向量化：整表转 records 一次，避免逐行 iterrows（大参数包分钟级→秒级）
    records = df.to_dict("records")
    rows: List[Dict[str, Any]] = []
    count = 0
    for r in records:
        cell = _clean(r.get(col["cell_name"]))
        if not cell:
            continue
        params = {c: _clean(r.get(c)) for c in param_cols if _clean(r.get(c)) is not None}
        rows.append({
            "workbook_id": wb_id, "user_id": user_id, "city": city, "operator": operator,
            "cell_name": str(cell),
            "site_id": _clean(r.get(col["site_id"])) if col["site_id"] else None,
            "cell_id": _clean(r.get(col["cell_id"])) if col["cell_id"] else None,
            "network_type": _norm_network(r.get(col["network"])) if col["network"] else None,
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


# ---------------------------------------------------------------- RANCM 真实导出入库

def _param_network_of_sheet(sheet_name: str) -> str:
    """参数 sheet 制式：ITRAN_LTEFDD_* → LTE；NR-LTE/NRLTE_* → NR。"""
    low = sheet_name.lower()
    if (low.startswith("itran_lte") or "ltefdd" in low or "fddlte" in low
            or "eutran" in low or "tddlte" in low):
        return "LTE"
    return "NR"


def _ingest_rancm_params(sheet: "rancm_reader.RancmSheet", wb_id: str, user_id: int,
                         created: str, city: Optional[str], operator: Optional[str],
                         index: Optional[workparams_index.WorkparamsIndex]) -> Dict[str, Any]:
    """RANCM 参数 sheet → station_param_rows（按主键原则 1/2，向量化）。"""
    network = _param_network_of_sheet(sheet.sheet_name)
    df = sheet.df
    # 维度列（不进 params_json）：身份与操作指示列
    dim_names = {"操作指示", "网元名称", "网元ID", "子网ID", "网元类型", "LDN",
                 "对象标识", "小区标识", "PLMN标识列表", "PLMN"}
    param_cols = [c for c in df.columns if c not in dim_names]
    records = df.to_dict("records")
    rows: List[Dict[str, Any]] = []
    keys: List[Tuple[str, tuple]] = []
    cell_names: set = set()
    for r in records:
        row_network = param_key_resolver.infer_param_network(r, network)
        parsed = param_key_resolver.resolve_param_key(r, row_network)
        if not parsed["valid"]:
            continue
        params = {c: _clean(r.get(c)) for c in param_cols if _clean(r.get(c)) is not None}
        # 小区名：RANCM 参数表无小区名列，命中工参则回填，否则留空（主键已唯一）
        cell_name = None
        if index is not None:
            info = (index.resolve_lte(parsed["enb_id"], parsed["cell_id"])
                    if row_network == "LTE"
                    else index.resolve_nr(parsed["mcc"], parsed["mnc"],
                                          parsed["gnb_id"], parsed["cell_id"]))
            if info:
                cell_name = info.get("cell_name")
        if cell_name:
            cell_names.add(cell_name)
        if row_network == "LTE":
            keys.append(("LTE", (parsed["enb_id"], parsed["cell_id"])))
        else:
            keys.append(("NR", (parsed["mcc"], parsed["mnc"],
                                parsed["gnb_id"], parsed["cell_id"])))
        rows.append({
            "workbook_id": wb_id, "user_id": user_id, "city": city, "operator": operator,
            "cell_name": cell_name, "site_id": parsed["enb_id"] or parsed["gnb_id"],
            "cell_id": parsed["cell_id"], "network_type": row_network,
            "enb_id": parsed["enb_id"], "gnb_id": parsed["gnb_id"],
            "mcc": parsed["mcc"], "mnc": parsed["mnc"],
            "ne_type": parsed["ne_type"], "ldn": parsed["ldn"],
            "params_json": json.dumps(params, ensure_ascii=False, default=str),
            "created_at": created,
        })
        if len(rows) >= _BATCH:
            _bulk_insert(StationParamRow, rows)
            rows = []
    if rows:
        _bulk_insert(StationParamRow, rows)
    stats = index.hit_stats(keys) if index is not None else {"hit": 0, "miss": 0, "total": len(keys)}
    return {"fields": param_cols, "rowCount": len(keys), "cellCount": len(cell_names),
            "network_type": network, "relation_sheet": sheet.sheet_name,
            "keyHit": stats["hit"], "keyMiss": stats["miss"],
            "columns": profile.profile_columns(df, param_cols, list(dim_names & set(df.columns)))}


def _ingest_rancm_neighbors(sheet: "rancm_reader.RancmSheet", wb_id: str, user_id: int,
                            created: str, city: Optional[str], operator: Optional[str],
                            index: Optional[workparams_index.WorkparamsIndex]) -> Dict[str, Any]:
    """RANCM 邻区 sheet → station_neighbor_rows（按主键原则 3/4，向量化）。"""
    df = sheet.df
    records = df.to_dict("records")
    mapped_cols = set()
    rows: List[Dict[str, Any]] = []
    sources: set = set()
    targets: set = set()
    relation_counts: Dict[str, int] = {}
    external_count = 0
    src_keys: List[Tuple[str, tuple]] = []
    for r in records:
        parsed = neighbor_key_resolver.resolve_neighbor_keys(sheet.sheet_name, r)
        if parsed is None:
            continue
        src, tgt = parsed["source"], parsed["target"]
        if not src["valid"] or not tgt["valid"]:
            continue
        rel = parsed["relation_type"]
        # 源/目标小区名：命中工参回填（RANCM 邻区表无小区名列）
        src_name = tgt_name = None
        tgt_external = 0
        if index is not None:
            si = (index.resolve_lte(src["enb_id"], src["cell_id"]) if src["network_type"] == "LTE"
                  else index.resolve_nr(src["mcc"], src["mnc"], src["gnb_id"], src["cell_id"]))
            ti = (index.resolve_lte(tgt["enb_id"], tgt["cell_id"]) if tgt["network_type"] == "LTE"
                  else index.resolve_nr(tgt["mcc"], tgt["mnc"], tgt["gnb_id"], tgt["cell_id"]))
            src_name = si.get("cell_name") if si else None
            tgt_name = ti.get("cell_name") if ti else None
            if ti is None:
                tgt_external = 1
                external_count += 1
        src_key = src.get("lte_key") or src.get("nr_key")
        tgt_key = tgt.get("lte_key") or tgt.get("nr_key")
        sources.add(src_key)
        targets.add(tgt_key)
        src_keys.append((src["network_type"], src_key))
        relation_counts[rel] = relation_counts.get(rel, 0) + 1
        extra = {c: _clean(r.get(c)) for c in df.columns if _clean(r.get(c)) is not None}
        rows.append({
            "workbook_id": wb_id, "user_id": user_id, "city": city, "operator": operator,
            "relation_type": rel, "relation_sheet": sheet.sheet_name,
            "source_site_id": src["enb_id"] or src["gnb_id"], "source_cell_id": src["cell_id"],
            "source_cell_name": src_name,
            "source_enb_id": src["enb_id"], "source_gnb_id": src["gnb_id"],
            "source_mcc": src["mcc"], "source_mnc": src["mnc"],
            "target_site_id": tgt["enb_id"] or tgt["gnb_id"], "target_cell_id": tgt["cell_id"],
            "target_cell_name": tgt_name,
            "target_enb_id": tgt["enb_id"], "target_gnb_id": tgt["gnb_id"],
            "target_mcc": tgt["mcc"], "target_mnc": tgt["mnc"],
            "is_external": tgt_external,
            "extra_json": json.dumps(extra, ensure_ascii=False) if extra else None,
            "created_at": created,
        })
        if len(rows) >= _BATCH:
            _bulk_insert(StationNeighborRow, rows)
            rows = []
    if rows:
        _bulk_insert(StationNeighborRow, rows)
    stats = index.hit_stats(src_keys) if index is not None else {"hit": 0, "miss": 0, "total": len(src_keys)}
    return {"fields": list(df.columns), "rowCount": len(src_keys),
            "sourceCellCount": len(sources), "targetCellCount": len(targets),
            "relationCounts": dict(sorted(relation_counts.items(), key=lambda kv: -kv[1])[:10]),
            "externalCount": external_count, "relation_sheet": sheet.sheet_name,
            "keyHit": stats["hit"], "keyMiss": stats["miss"]}


# 外部小区 sheet → 主键与比对字段列映射（中文列名，实测表头）
_EXTERNAL_COLMAP = {
    "ExternalEUtranCellFDDLTE": {
        "network": "LTE", "enb": "邻接小区所在的eNodeB标识", "cell": "小区标识",
        "source_object": "ENBCUCPFunction对象标识",
        "mcc": "邻接小区所在的移动国家码", "mnc": "邻接小区所在的移动网络码",
        "ul_freq": "上行链路的中心载频", "dl_freq": "下行链路的中心载频",
        "ul_bw": "小区上行系统频域带宽", "dl_bw": "小区下行系统频域带宽",
        "pci": "物理小区识别码", "tac": "跟踪区码", "name": "用户标识"},
    "ExternalEUtranCellFDD": {
        "network": "LTE", "enb": "邻接小区所在的eNodeB标识", "cell": "小区标识",
        "source_object": "ENBCUCPFunction对象标识",
        "mcc": "邻接小区所在的移动国家码", "mnc": "邻接小区所在的移动网络码",
        "ul_freq": "上行链路的中心载频(MHz)", "dl_freq": "下行链路的中心载频(MHz)",
        "ul_bw": "小区上行系统频域带宽(MHz)", "dl_bw": "小区下行系统频域带宽(MHz)",
        "pci": "物理小区识别码", "tac": "跟踪区码", "name": "用户标识"},
    "ExternalNRCellCU": {
        "network": "NR", "gnb": "目标基站标识", "cell": "目标小区标识",
        "source_id": "源基站标识", "source_plmn": "源公共陆地移动网络标识号",
        "plmn": "目标公共陆地移动网络标识号", "ssb_freq": "NRFreq的SSB的频点",
        "pci": "物理小区ID", "tac": "跟踪区域码", "name": "用户标识"},
    "ExternalEutranCellFDD": {
        "network": "LTE", "enb": "eNodeB标识", "cell": "小区标识",
        "source_id": "源基站标识", "source_plmn": "源公共陆地移动网络标识号",
        "plmn": "PLMN", "ul_freq": "上行中心载频", "dl_freq": "下行中心载频",
        "ul_bw": "上行系统带宽", "dl_bw": "下行系统带宽",
        "pci": "物理小区ID", "tac": "跟踪区域码", "name": "用户标识"},
}


def _external_row_key(cmap: Dict[str, str], raw: Dict[str, Any],
                      network: str, sheet_name: str) -> Optional[tuple]:
    """外部小区完整业务键：源PLMN+源基站+目标PLMN+目标基站+目标小区。"""
    def g(key: str) -> Optional[str]:
        col = cmap.get(key)
        return _clean(raw.get(col)) if col else None

    cell_id = cell_key.norm_id(g("cell"))
    enb_id = cell_key.norm_id(g("enb"))
    gnb_id = cell_key.norm_id(g("gnb"))
    if not cell_id or (network == "LTE" and not enb_id) or (network == "NR" and not gnb_id):
        return None
    plmn = g("plmn")
    mcc, mnc = g("mcc"), g("mnc")
    if plmn and not mcc:
        mcc, mnc = cell_key.parse_plmn(plmn)
    source_id = g("source_id")
    source_object = g("source_object")
    source_enb = source_gnb = source_mcc = source_mnc = None
    source_plmn = g("source_plmn")
    if source_plmn:
        source_mcc, source_mnc = cell_key.parse_plmn(source_plmn)
    if source_id:
        source_gnb = cell_key.norm_id(source_id)
    if source_object:
        plmn_part, _, id_part = source_object.partition("_")
        if id_part:
            if "-" in plmn_part:
                source_mcc, source_mnc = cell_key.parse_plmn(plmn_part)
            source_enb = cell_key.norm_id(id_part)
    return (source_mcc, source_mnc, source_enb, source_gnb,
            mcc, mnc, plmn, enb_id, gnb_id, cell_id, network, sheet_name)


def _ingest_rancm_external(sheet: "rancm_reader.RancmSheet", wb_id: str, user_id: int,
                           created: str, city: Optional[str], operator: Optional[str]) -> Dict[str, Any]:
    """RANCM 外部小区 sheet → station_external_rows（本期只存储，核查下一期）。"""
    cmap = _EXTERNAL_COLMAP.get(sheet.sheet_name)
    if cmap is None:
        return {"fields": list(sheet.df.columns), "rowCount": 0,
                "skippedRows": len(sheet.df), "relation_sheet": sheet.sheet_name}
    df = sheet.df
    records = df.to_dict("records")
    # 先找每个业务键最后出现的位置；再按顺序只写最后一条，避免同批重复配置入库。
    latest_index: Dict[tuple, int] = {}
    for index, raw in enumerate(records):
        key = _external_row_key(cmap, raw, cmap["network"], sheet.sheet_name)
        if key is not None:
            latest_index[key] = index
    rows: List[Dict[str, Any]] = []
    skipped = 0
    deduped = 0
    count = 0
    for index, r in enumerate(records):
        key = _external_row_key(cmap, r, cmap["network"], sheet.sheet_name)
        if key is not None and latest_index.get(key) != index:
            deduped += 1
            continue

        def g(key):
            col = cmap.get(key)
            return _clean(r.get(col)) if col else None
        if cmap["network"] == "LTE":
            enb_id, gnb_id = cell_key.norm_id(g("enb")), None
            mcc, mnc = g("mcc"), g("mnc")
            plmn = g("plmn")
            if plmn and not mcc:
                mcc, mnc = cell_key.parse_plmn(plmn)
        else:
            enb_id, gnb_id = None, cell_key.norm_id(g("gnb"))
            plmn = g("plmn")
            mcc, mnc = cell_key.parse_plmn(plmn)

        # 源基站：外部邻区是「源基站定义的目标外部小区」，不是源小区自身
        source_enb_id = source_gnb_id = source_mcc = source_mnc = None
        source_plmn = g("source_plmn")
        if source_plmn:
            source_mcc, source_mnc = cell_key.parse_plmn(source_plmn)
        source_id = g("source_id")
        if source_id:
            source_gnb_id = cell_key.norm_id(source_id)
        source_object = g("source_object")
        if source_object:
            plmn_part, _, id_part = source_object.partition("_")
            if id_part:
                if "-" in plmn_part:
                    source_mcc, source_mnc = cell_key.parse_plmn(plmn_part)
                source_enb_id = cell_key.norm_id(id_part)
        cell_id = cell_key.norm_id(g("cell"))
        if not cell_id or (cmap["network"] == "LTE" and not enb_id) or \
           (cmap["network"] == "NR" and not gnb_id):
            skipped += 1
            continue
        rows.append({
            "workbook_id": wb_id, "user_id": user_id, "city": city, "operator": operator,
            "relation_sheet": sheet.sheet_name, "network_type": cmap["network"],
            "source_enb_id": source_enb_id, "source_gnb_id": source_gnb_id,
            "source_mcc": source_mcc, "source_mnc": source_mnc,
            "enb_id": enb_id or None, "gnb_id": gnb_id or None, "cell_id": cell_id,
            "mcc": mcc or None, "mnc": mnc or None, "plmn": plmn,
            "cell_name": g("name"),
            "ul_freq": g("ul_freq"), "dl_freq": g("dl_freq"),
            "ul_bw": g("ul_bw"), "dl_bw": g("dl_bw"),
            "pci": g("pci"), "tac": g("tac"), "ssb_freq": g("ssb_freq"),
            "created_at": created,
        })
        count += 1
        if len(rows) >= _BATCH:
            _bulk_insert(StationExternalRow, rows)
            rows = []
    if rows:
        _bulk_insert(StationExternalRow, rows)
    return {"fields": list(df.columns), "rowCount": count,
            "skippedRows": skipped, "dedupedRows": deduped,
            "relation_sheet": sheet.sheet_name}


def _ingest_rancm(sheets: List["rancm_reader.RancmSheet"], wb_type: str, wb_id: str,
                  user_id: int, created: str, city: Optional[str], operator: Optional[str],
                  skipped: List[Dict[str, str]]) -> Dict[str, Any]:
    """RANCM 包逐 sheet 入库，合并统计。参数/邻区主键命中工参索引一次构建复用。"""
    index = None
    if wb_type in (PARAM_TYPE, NEIGHBOR_TYPE):
        try:
            index = workparams_index.WorkparamsIndex(city, operator)
        except Exception:  # noqa: BLE001
            logger.warning("工参索引构建失败（主键命中率统计降级）", exc_info=True)
    metas: List[Dict[str, Any]] = []
    for sheet in sheets:
        try:
            if sheet.kind == "param":
                metas.append(_ingest_rancm_params(sheet, wb_id, user_id, created,
                                                  city, operator, index))
            elif sheet.kind == "neighbor":
                metas.append(_ingest_rancm_neighbors(sheet, wb_id, user_id, created,
                                                     city, operator, index))
            elif sheet.kind == "external":
                meta = _ingest_rancm_external(sheet, wb_id, user_id, created, city, operator)
                # rowCount 修正：_ingest_rancm_external 分批后 len(rows) 不准，用统计回填
                metas.append(meta)
        except ValueError as e:
            skipped.append({"name": f"{sheet.source}:{sheet.sheet_name}", "reason": str(e)})
            continue
    meta = _merge_meta(metas) if metas else {"fields": [], "rowCount": 0}
    if skipped:
        meta["skippedFiles"] = skipped
    return meta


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

    # RANCM 指标统一主键：LTE 取 eNodeBId+cellId（纯数字列，eNodeBID 列在 ITBBU
    # 行是 460-11_xxx 复合格式）；NR 取 网元ID(gNodeB)+DU物理小区ID。旧格式无这些列时留空。
    cols_lower = {c.lower(): c for c in valid.columns}
    enb_col = cols_lower.get("enodebid")  # 纯数字 eNodeBId（区别于 eNodeBID 复合列）
    cellid_col = cols_lower.get("cellid")
    du_cell_col = next((c for c in valid.columns if "DU物理小区ID" in c), None)
    ne_id_col = next((c for c in valid.columns if c == "网元ID"), None)
    is_nr = du_cell_col is not None
    if is_nr:
        valid["_gnb"] = valid[ne_id_col].map(cell_key.norm_id) if ne_id_col else None
        valid["_cid"] = valid[du_cell_col].map(cell_key.norm_id)
        valid["_enb"] = None
    else:
        valid["_enb"] = valid[enb_col].map(cell_key.norm_id) if enb_col else None
        valid["_cid"] = valid[cellid_col].map(cell_key.norm_id) if cellid_col else None
        valid["_gnb"] = None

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
        "cell_id": valid["_cid"] if is_nr or cellid_col else (
            valid[col["cell_id"]].map(_clean) if col["cell_id"] else None),
        "enb_id": valid["_enb"],
        "gnb_id": valid["_gnb"],
        "granularity": granularity,
        "metric_time": valid["_ts"].dt.to_pydatetime(),
        "network_type": valid["_cell"].astype(str).map(network_map),
        "created_at": created,
    }, index=valid.index)
    merged = long.merge(base, left_on="row_idx", right_index=True, how="inner")
    merged["metric_id"] = merged["metric_name"].map(metric_ids)
    merged["metric_value"] = merged["metric_value"].astype(float)

    count = len(merged)
    _bulk_insert_metrics_fast(merged, StationMetricRow)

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
    # 独立库不再随入库双写：桌面同步打包时从主库现取行快照（见 dataset_rows.snapshot_from_main）。


# 指标长表批量插入的列序（与 StationMetricRow 模型对齐；id 自增不写）
_METRIC_INSERT_COLS = [
    "workbook_id", "user_id", "city", "operator", "cell_name", "site_id",
    "cell_id", "granularity", "metric_time", "metric_name", "metric_id",
    "metric_value", "network_type", "enb_id", "gnb_id", "mcc", "mnc", "created_at",
]


def _bulk_insert_metrics_fast(merged: pd.DataFrame, model) -> None:
    """指标长表快速入库：原生 executemany + 索引键排序 + 一次性 records 构造。

    实测（611 万行 5G 文件）三个慢点与对策：
    1. 逐批 astype(object)+where+to_dict ≈ 82s → 一次性 to_numpy(object) + 掩码置 None；
    2. SQLAlchemy bulk_insert_mappings 逐行 ORM 开销 → 原生 sqlite3 executemany；
    3. 随机序插入在 8 索引下 B-tree 页分裂严重（≈3000 行/秒）→ 按最大覆盖索引
       (cell_name, granularity, metric_time) 排序后顺序写（≈8000+ 行/秒）。
    只写主库：桌面同步快照改由打包时从主库现取（dataset_rows.snapshot_from_main），
    不再随入库常驻独立库；不缓存全部批次避免内存峰值。
    """
    if merged.empty:
        return
    cols = [c for c in _METRIC_INSERT_COLS if c in merged.columns]
    frame = merged[cols]
    # 索引键排序：与 idx_metric_rows_cell_cov 前缀一致，顺序写减少页分裂
    sort_keys = [c for c in ("cell_name", "granularity", "metric_time") if c in cols]
    if sort_keys:
        frame = frame.sort_values(sort_keys, kind="mergesort")
    arr = frame.to_numpy(dtype=object)
    arr[pd.isna(arr)] = None
    # datetime → ISO 字符串（sqlite3 默认适配器已弃用，显式转换与 ORM 存储口径一致）
    ti = cols.index("metric_time") if "metric_time" in cols else None
    placeholders = ", ".join("?" * len(cols))
    insert_sql = f"INSERT INTO {model.__tablename__} ({', '.join(cols)}) VALUES ({placeholders})"

    # 从当前引擎取库路径（测试会 monkeypatch 引擎到 tmp 库，不能写死生产路径）
    from app.core import database as _db_module
    main_path = Path(_db_module.engine.url.database)
    import sqlite3

    # 大批量（≥50万行）先摘二级索引再灌入、完成后重建：
    # 实测 611 万行带 8 索引直灌 1176s，摘索引灌入 68s + 重建 168s = 236s（5 倍）。
    # WAL 下重建期间读查询仍可用（只是无索引可走），写入互斥由 SQLite 保证。
    drop_indexes = len(arr) >= 500000
    con = sqlite3.connect(str(main_path), timeout=60)
    try:
        con.execute("PRAGMA synchronous=NORMAL")
        saved_idx: List[Tuple[str, str]] = []
        if drop_indexes:
            rows = con.execute(
                "SELECT name, sql FROM sqlite_master WHERE type='index' "
                "AND tbl_name=? AND sql IS NOT NULL", (model.__tablename__,)).fetchall()
            saved_idx = [(r[0], r[1]) for r in rows]
            for name, _ in saved_idx:
                con.execute(f'DROP INDEX "{name}"')
            con.commit()
        try:
            # 逐批构造+写入（不预构造全部批次：611 万行元组会再占 ~2GB 内存，
            # 服务有 MemoryMax=2G 限制，曾触发 swap 抖动拖慢全库）。
            # 不再批间 sleep：ingest_file 统一串行锁保证后台解析不并发写库，
            # sleep 只增加 200 万行级导入的墙钟时间，不再有让出写窗口的必要。
            for start in range(0, len(arr), _BATCH):
                chunk = arr[start:start + _BATCH]
                if ti is not None:
                    batch = []
                    for row in chunk:
                        v = row[ti]
                        if hasattr(v, "strftime"):
                            row = list(row)
                            # 与 SQLAlchemy SQLite DateTime 存储口径完全一致：
                            # "YYYY-MM-DD HH:MM:SS.ffffff"（空格分隔+微秒）。
                            # 格式不一致会让时间窗替换/范围查询的字符串比较漏行。
                            row[ti] = v.strftime("%Y-%m-%d %H:%M:%S.%f")
                        batch.append(tuple(row))
                else:
                    batch = [tuple(row) for row in chunk]
                con.executemany(insert_sql, batch)
                con.commit()
        finally:
            if drop_indexes:
                for name, sql in saved_idx:
                    con.execute(sql)
                    con.commit()
    finally:
        con.close()


def _wb_summary(wb: Workbook) -> Dict[str, Any]:
    meta = json.loads(wb.metadata_json or "{}")
    return {
        "id": wb.id, "name": wb.name, "fileType": wb.file_type,
        "status": wb.status, "size": wb.size,
        "createdAt": wb.created_at,
        # 数据管理页按 DataItem 契约渲染：processing 条目未登记统一索引时
        # 由本摘要补充展示，缺 type/uploadDate 会显示「未知类型 + NaN 日期」
        "type": "excel", "uploadDate": wb.created_at,
        "originalPath": wb.original_path,
        **meta,
    }


def list_datasets(user=None) -> List[Dict[str, Any]]:
    """列出基站参数/指标/告警/邻区数据集（网优助手用），按（地市+运营商）组过滤。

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


def cleanup_workbook_rows(workbook_id: str) -> None:
    """按 workbook 分批清空子表行；行清完再物理删已软删的 workbook。"""
    for model in (StationParamRow, StationMetricRow, StationAlarmRow,
                  StationNeighborRow, StationExternalRow):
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
            time.sleep(0.3)
    with SessionLocal() as db:
        wb = db.query(Workbook).filter(
            Workbook.id == workbook_id,
            Workbook.deleted_at.isnot(None)).first()
        if wb is not None:
            db.delete(wb)
            db.commit()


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
                cleanup_workbook_rows(workbook_id)
                logger.info("dataset row cleanup done: %s", workbook_id)
            except Exception:  # noqa: BLE001
                logger.exception("dataset row cleanup failed: %s", workbook_id)
            finally:
                _ROW_CLEANUP_QUEUE.task_done()

    threading.Thread(target=_run, daemon=True, name="ds-row-cleanup").start()


def _schedule_row_cleanup(workbook_id: str) -> None:
    _ensure_row_cleanup_worker()
    _ROW_CLEANUP_QUEUE.put(workbook_id)


def _retire_dataset(workbook_id: str) -> bool:
    """软退役数据集：列表立即消失，行由后台分批清理，不在请求线程删大表。"""
    from datetime import datetime as _dt

    with SessionLocal() as db:
        wb = db.query(Workbook).filter(
            Workbook.id == workbook_id, Workbook.deleted_at.is_(None)).first()
        if wb is None:
            return False
        city, operator, original_path = wb.city, wb.operator, wb.original_path
        wb.deleted_at = _dt.now().isoformat()
        db.commit()

    try:
        from . import dataset_rows
        dataset_rows.remove(workbook_id)
    except Exception:  # noqa: BLE001
        logger.warning("retired dataset rows db remove failed: %s", workbook_id, exc_info=True)
    if original_path:
        p = Path(original_path)
        if p.exists():
            try:
                p.unlink()
            except OSError:
                logger.warning("retired dataset file remove failed: %s", original_path)

    from app.services.data_service import data_service
    data_service.index.pop(workbook_id, None)
    data_service._save_index()
    data_service._bump_revision(workbook_id, deleted=True, group=(city, operator))

    _schedule_row_cleanup(workbook_id)
    from . import catalog
    catalog.invalidate_cache()
    return True


def delete_dataset(workbook_id: str, user=None, *, notify_sync: bool = True) -> bool:
    """删除助手数据集：先把元数据删掉让列表立即消失，行数据后台分批清理。

    单个指标文件可达数百万行，同步 DELETE 会把请求拖到超时并长时间占住数据库，
    因此行数据交给常驻清理线程按小事务删除（按数据组隔离仍然生效）。
    """
    from app.services.data_group import group_sql_filter

    with SessionLocal() as db:
        q = db.query(Workbook).filter(Workbook.id == workbook_id,
                                      Workbook.deleted_at.is_(None))
        f = group_sql_filter(Workbook.city, Workbook.operator, user)
        if f is not None:
            q = q.filter(f)
        wb = q.first()
        if not wb or wb.file_type not in DATASET_TYPES:
            return False
        city, operator = wb.city, wb.operator
        original_path = wb.original_path
        # 先清子表行再删 workbook：外键约束下直接删父表会 IntegrityError
        # （曾导致删除请求 500/404、前端永远转圈）。大表行删除交给后台线程，
        # 这里仅同步删小表（参数/告警/邻区/外部），指标行由 _schedule_row_cleanup 分批清。
        for model in (StationParamRow, StationAlarmRow, StationNeighborRow,
                      StationExternalRow):
            db.query(model).filter(model.workbook_id == workbook_id).delete(
                synchronize_session=False)
        # 指标行可能数百万：不在请求内同步删（会拖到代理超时），
        # 但外键要求父表删除前子表无引用 → 先打软删标记让列表立即消失，
        # 行清完后再物理删 workbook（与 data_service 软删口径一致）。
        from datetime import datetime as _dt
        has_metrics = db.query(StationMetricRow.id).filter(
            StationMetricRow.workbook_id == workbook_id).first() is not None
        if has_metrics:
            wb.deleted_at = _dt.now().isoformat()
            db.commit()
        else:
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
    from . import catalog
    catalog.invalidate_cache()
    return True


def backfill_external_source_rows() -> int:
    """存量外部小区行回填源基站：重新读取邻区包 External sheet，不重灌整包。"""
    db = SessionLocal()
    try:
        pending = db.query(StationExternalRow).join(
            Workbook, Workbook.id == StationExternalRow.workbook_id
        ).filter(
            Workbook.deleted_at.is_(None),
            StationExternalRow.source_enb_id.is_(None),
            StationExternalRow.source_gnb_id.is_(None),
        ).all()
        if not pending:
            return 0
        by_workbook: Dict[str, List[StationExternalRow]] = {}
        for row in pending:
            by_workbook.setdefault(row.workbook_id, []).append(row)

        updated = 0
        for wb_id, wb_rows in by_workbook.items():
            path = next(
                (p for suffix in (".zip", ".xlsx", ".xls")
                 if (p := settings.UPLOAD_DIR / f"{wb_id}{suffix}").is_file()),
                None,
            )
            if path is None:
                continue
            sources: Dict[Tuple[str, str], Tuple[Optional[str], Optional[str], Optional[str], Optional[str]]] = {}
            for sheet in rancm_reader.read_rancm_package(
                path, _open_data_files(path, allow_multiple=True)
            ):
                cmap = _EXTERNAL_COLMAP.get(sheet.sheet_name)
                if cmap is None:
                    continue
                for raw in sheet.df.to_dict("records"):
                    def g(key: str) -> Optional[str]:
                        col = cmap.get(key)
                        return _clean(raw.get(col)) if col else None

                    target_id = cell_key.norm_id(g("enb") or g("gnb"))
                    cell_id = cell_key.norm_id(g("cell"))
                    if not target_id or not cell_id:
                        continue
                    src_enb = src_gnb = src_mcc = src_mnc = None
                    source_plmn = g("source_plmn")
                    if source_plmn:
                        src_mcc, src_mnc = cell_key.parse_plmn(source_plmn)
                    source_id = g("source_id")
                    if source_id:
                        src_gnb = cell_key.norm_id(source_id)
                    source_object = g("source_object")
                    if source_object:
                        plmn_part, _, id_part = source_object.partition("_")
                        if id_part:
                            if "-" in plmn_part:
                                src_mcc, src_mnc = cell_key.parse_plmn(plmn_part)
                            src_enb = cell_key.norm_id(id_part)
                    sources[(target_id, cell_id)] = (src_enb, src_gnb, src_mcc, src_mnc)

            mappings = []
            for row in wb_rows:
                key = (str(row.enb_id or row.gnb_id or ""), str(row.cell_id or ""))
                values = sources.get(key)
                if not values or not any(values):
                    continue
                mappings.append({
                    "id": row.id,
                    "source_enb_id": values[0],
                    "source_gnb_id": values[1],
                    "source_mcc": values[2],
                    "source_mnc": values[3],
                })
            if mappings:
                db.bulk_update_mappings(StationExternalRow, mappings)
                db.commit()
                updated += len(mappings)
        logger.info("存量外部小区源基站回填 %d 行", updated)
        return updated
    except Exception:
        db.rollback()
        logger.warning("存量外部小区源基站回填失败", exc_info=True)
        return 0
    finally:
        db.close()
