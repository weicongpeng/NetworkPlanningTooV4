"""数据集行快照（指标 / 参数 / 告警），供桌面共享同步使用。

查询和删除始终走主库；独立库 ``data/rows/{workbook_id}.db`` 仅在同步打包时
按需从主库现取生成，作为包内 ``rows.db`` 快照，让接收端直接装载而非重解析源文件。
不再随入库双写——存量独立库只保留删除兼容（remove 仍可 O(1) 清理）。
"""
import hashlib
import logging
import os
import shutil
import sqlite3
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional

from sqlalchemy import create_engine, event, text
from sqlalchemy.orm import sessionmaker

from app.core.config import settings
from app.models.database import (StationAlarmRow, StationExternalRow, StationMetricRow,
                                 StationNeighborRow, StationParamRow)

logger = logging.getLogger(__name__)

_LOCK = threading.Lock()
_ENGINES: Dict[str, Any] = {}
_MODELS = (StationMetricRow, StationParamRow, StationAlarmRow,
           StationNeighborRow, StationExternalRow)

# 独立库只建查询必需的索引，避免删除时维护过多索引
_INDEXES = {
    "station_metric_rows": (
        "CREATE INDEX IF NOT EXISTS ix_metric_workbook ON station_metric_rows(workbook_id)",
        "CREATE INDEX IF NOT EXISTS ix_metric_cell ON station_metric_rows(cell_name)",
        "CREATE INDEX IF NOT EXISTS ix_metric_time ON station_metric_rows(metric_time)",
        "CREATE INDEX IF NOT EXISTS ix_metric_name ON station_metric_rows(metric_name)",
    ),
    "station_param_rows": (
        "CREATE INDEX IF NOT EXISTS ix_param_workbook ON station_param_rows(workbook_id)",
        "CREATE INDEX IF NOT EXISTS ix_param_cell ON station_param_rows(cell_name)",
    ),
    "station_alarm_rows": (
        "CREATE INDEX IF NOT EXISTS ix_alarm_workbook ON station_alarm_rows(workbook_id)",
        "CREATE INDEX IF NOT EXISTS ix_alarm_cell ON station_alarm_rows(cell_name)",
        "CREATE INDEX IF NOT EXISTS ix_alarm_time ON station_alarm_rows(occur_time)",
    ),
    "station_neighbor_rows": (
        "CREATE INDEX IF NOT EXISTS ix_neighbor_workbook ON station_neighbor_rows(workbook_id)",
        "CREATE INDEX IF NOT EXISTS ix_neighbor_src_lte "
        "ON station_neighbor_rows(source_enb_id, source_cell_id)",
        "CREATE INDEX IF NOT EXISTS ix_neighbor_src_nr "
        "ON station_neighbor_rows(source_mcc, source_mnc, source_gnb_id, source_cell_id)",
    ),
    "station_external_rows": (
        "CREATE INDEX IF NOT EXISTS ix_external_workbook ON station_external_rows(workbook_id)",
        "CREATE INDEX IF NOT EXISTS ix_external_lte ON station_external_rows(enb_id, cell_id)",
        "CREATE INDEX IF NOT EXISTS ix_external_nr "
        "ON station_external_rows(mcc, mnc, gnb_id, cell_id)",
    ),
}


def rows_dir() -> Path:
    d = Path(settings.DATA_DIR) / "rows"
    d.mkdir(parents=True, exist_ok=True)
    return d


def rows_db_path(workbook_id: str) -> Path:
    return rows_dir() / f"{workbook_id}.db"


def has_rows_db(workbook_id: str) -> bool:
    return rows_db_path(workbook_id).exists()


ROWS_MEMBER = "rows.db"
ROWS_SCHEMA_VERSION = 1


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with Path(path).open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def export_snapshot(workbook_id: str, dest: Path) -> bool:
    """把独立库一致性备份到 dest。无独立库返回 False（调用方回退源文件解析）。"""
    src = rows_db_path(workbook_id)
    if not src.is_file():
        return False
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    source = sqlite3.connect(f"file:{src.as_posix()}?mode=ro", uri=True)
    target = sqlite3.connect(str(dest))
    try:
        source.backup(target)
    finally:
        target.close()
        source.close()
    return True


def snapshot_from_main(workbook_id: str, dest: Path, *, max_bytes: Optional[int] = None) -> bool:
    """从主库按 workbook_id 流式导出临时行快照（SQLite ATTACH + INSERT...SELECT）。

    替代过去的「入库双写到独立库」：导入只写主库，打包时才按需导出，避免每个
    数据集常驻一份大库（实测 data/rows 累计 7GB，其中多数超同步快照阈值根本用不上）。
    拷贝全程在 SQLite 内完成，Python 侧不持有行对象；写入过程中目标库超过
    max_bytes（若给定）立即中止并清理产物。快照表结构与 ROWS_SCHEMA_VERSION=1 一致，
    可直接走接收端 install_snapshot 快路径。
    """
    from app.core import database as db_module

    main_path = Path(db_module.engine.url.database)
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.unlink(missing_ok=True)
    con = sqlite3.connect(f"file:{main_path.as_posix()}?mode=ro", uri=True, timeout=60)
    wrote = False
    over_limit = False
    try:
        con.execute("ATTACH DATABASE ? AS snap", (str(dest),))
        for model in _MODELS:
            if _copy_table_rows(con, model, workbook_id):
                wrote = True
            if max_bytes is not None and dest.exists() and dest.stat().st_size > max_bytes:
                over_limit = True
                break
        if over_limit:
            con.rollback()
        else:
            con.commit()
    finally:
        try:
            con.execute("DETACH DATABASE snap")
        except sqlite3.Error:
            pass
        con.close()
    if over_limit or not wrote:
        dest.unlink(missing_ok=True)
        return False
    return True


def _copy_table_rows(con: sqlite3.Connection, model, workbook_id: str) -> bool:
    """在 ATTACH 连接上把主库该表的工作簿行流式拷入 snap，返回是否写入行。"""
    table = model.__tablename__
    cols = [c.name for c in model.__table__.columns if c.name != "id"]
    col_sql = ", ".join(f'"{c}"' for c in cols)
    con.execute(_ddl(model, schema="snap"))
    con.execute(
        f'INSERT INTO snap."{table}" ({col_sql}) '
        f'SELECT {col_sql} FROM main."{table}" WHERE workbook_id = ?',
        (workbook_id,),
    )
    return int(con.execute("SELECT changes()").fetchone()[0]) > 0


def snapshot_info(path: Path) -> Dict[str, Any]:
    """读取快照内各助手行表的行数。"""
    tables: Dict[str, int] = {}
    con = sqlite3.connect(f"file:{Path(path).as_posix()}?mode=ro", uri=True)
    try:
        names = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'station\\_%' ESCAPE '\\'"
        ).fetchall()]
        for name in names:
            tables[name] = int(con.execute(f'SELECT COUNT(*) FROM "{name}"').fetchone()[0])
    finally:
        con.close()
    return {"tables": tables, "total_rows": sum(tables.values())}


def install_snapshot(workbook_id: str, src: Path) -> None:
    """用包内快照原子替换本机独立库（先关缓存 engine）。"""
    remove(workbook_id)
    dst = rows_db_path(workbook_id)
    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_name(dst.name + ".new")
    shutil.copy2(src, tmp)
    os.replace(tmp, dst)


def list_dataset_ids() -> List[str]:
    """列出已有独立库的数据集 id（供第 2 期查询路由使用）。"""
    return sorted(p.stem for p in rows_dir().glob("*.db"))


def _engine(workbook_id: str):
    path = rows_db_path(workbook_id)
    with _LOCK:
        eng = _ENGINES.get(workbook_id)
        if eng is None:
            eng = create_engine(
                f"sqlite:///{path.as_posix()}",
                connect_args={"check_same_thread": False, "timeout": 30},
                pool_pre_ping=True,
            )

            # 独立库默认 journal=delete + synchronous=FULL：每批 commit 都 fsync，
            # 百万行双写时是主要耗时之一。与主库同口径开 WAL + NORMAL。
            @event.listens_for(eng, "connect")
            def _set_pragma(dbapi_conn, _record):
                cur = dbapi_conn.cursor()
                cur.execute("PRAGMA journal_mode=WAL")
                cur.execute("PRAGMA synchronous=NORMAL")
                cur.close()

            _ENGINES[workbook_id] = eng
        return eng


def _ddl(model, schema: Optional[str] = None) -> str:
    """按模型列定义生成建表 SQL；独立库没有 workbooks 表，所以不带外键。"""
    target = f"{schema}.{model.__tablename__}" if schema else model.__tablename__
    parts = []
    for col in model.__table__.columns:
        if col.primary_key:
            parts.append(f"{col.name} INTEGER PRIMARY KEY")
        else:
            parts.append(f"{col.name} {col.type}")
    return f"CREATE TABLE IF NOT EXISTS {target} ({', '.join(parts)})"


def _ensure_schema(conn, model) -> None:
    conn.execute(text(_ddl(model)))
    # 第 1 期独立库只做副本/删除依据，查询仍走主库，因此**不建索引**：
    # 索引会显著拖慢百万行插入。等查询真正切过来之前再建（_INDEXES 保留备用）。


def insert_rows(workbook_id: str, model, rows: List[Dict[str, Any]]) -> None:
    """把一批行写入独立库；表与索引按需创建，幂等。"""
    if not rows:
        return
    eng = _engine(workbook_id)
    table = model.__table__
    with eng.begin() as conn:
        _ensure_schema(conn, model)
        conn.execute(table.insert(), rows)


def session(workbook_id: str):
    """返回独立库的 Session（调用方负责 close）。"""
    return sessionmaker(bind=_engine(workbook_id))()


def remove(workbook_id: str) -> bool:
    """删除独立库文件（关闭缓存的 engine），返回是否真的删掉了文件。"""
    with _LOCK:
        eng = _ENGINES.pop(workbook_id, None)
    if eng is not None:
        try:
            eng.dispose()
        except Exception:  # noqa: BLE001
            pass
    path = rows_db_path(workbook_id)
    try:
        path.unlink()
        return True
    except FileNotFoundError:
        return False
    except OSError as exc:  # noqa: BLE001
        logger.warning("独立库删除失败 %s: %s", workbook_id, exc)
        return False
