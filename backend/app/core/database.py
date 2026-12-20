"""
数据库引擎和会话管理
使用 SQLite + SQLAlchemy ORM
"""
from pathlib import Path

from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker, Session, DeclarativeBase
from app.core.config import settings

# SQLite 数据库文件路径（as_posix 避免 Windows 反斜杠路径解析异常）
DATABASE_URL = f"sqlite:///{(settings.DATA_DIR / 'data.db').as_posix()}"
OLD_DATABASE_URL = f"sqlite:///{(settings.DATA_DIR / 'users.db').as_posix()}"

engine = create_engine(
    DATABASE_URL,
    # 批量入库与桌面同步会并发写 SQLite；默认 5 秒锁等待过短，直接报 database is locked
    connect_args={"check_same_thread": False, "timeout": 60},
    # 长轮询与后台清理会让连接占用时间变长，扩大池避免 QueuePool 耗尽（默认 5+10）
    pool_size=10,
    max_overflow=20,
    pool_timeout=60,
    echo=False,
)

SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

# 全量工参扇区表的诊断用功率/天线通道列：与 models.Sector 保持一致，供启动迁移补列
_SECTOR_POWER_COLUMNS = (
    ("tx_antenna_ports", "tx_antenna_ports VARCHAR(32)"),
    ("aau_channels", "aau_channels INTEGER"),
    ("rs_power", "rs_power FLOAT"),
    ("max_tx_power", "max_tx_power FLOAT"),
    ("actual_tx_power", "actual_tx_power FLOAT"),
)


# 启用 SQLite WAL 模式和外键约束
@event.listens_for(engine, "connect")
def _set_sqlite_pragma(dbapi_connection, connection_record):
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA journal_mode=WAL")
    # WAL 下 NORMAL 只把事务写进 WAL、checkpoint 时才 fsync：断电最多丢最后一个
    # checkpoint 之后的事务，不会损坏库；换来百万行批量入库时 commit 不再逐次 fsync。
    cursor.execute("PRAGMA synchronous=NORMAL")
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


class Base(DeclarativeBase):
    pass


def get_db():
    """FastAPI 依赖注入：获取数据库会话"""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


_GROUP_MIGRATION_MARKER = ".group_migration_v1"


def _group_migration_marker_path():
    from app.core.config import settings

    return Path(settings.DATA_DIR) / _GROUP_MIGRATION_MARKER


def _group_migration_done() -> bool:
    try:
        return _group_migration_marker_path().is_file()
    except OSError:
        return False


def _mark_group_migration_done() -> None:
    try:
        path = _group_migration_marker_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("1\n", encoding="utf-8")
    except OSError:
        pass


def _has_grouped_admin() -> bool:
    """是否存在组信息齐全的管理员（组迁移的前提：没有组就无处可归）。"""
    try:
        from app.models.database import User

        db = SessionLocal()
        try:
            return (db.query(User)
                    .filter(User.is_admin == True,  # noqa: E712
                            User.city.isnot(None), User.city != "",
                            User.operator.isnot(None), User.operator != "")
                    .first()) is not None
        finally:
            db.close()
    except Exception:
        return False


def _rebuild_table_nullable(conn, table: str, info, target_col: str, decl: str) -> None:
    """把某列的 NOT NULL 约束放宽为可空（SQLite 标准重建法）。

    info: PRAGMA table_info 行列表。建新表（目标列改可空）→拷数据→删旧表→换名→
    重建索引。在 init_db 的事务连接内执行，调用方负责 commit。
    """
    cols = []
    for r in info:
        name, ctype, notnull, dflt, pk = r[1], r[2], r[3], r[4], r[5]
        if name == target_col:
            cols.append(f"{name} {decl}")
            continue
        piece = f"{name} {ctype}"
        if pk:
            piece += " PRIMARY KEY"
            if ctype.upper() == "INTEGER":
                piece += " AUTOINCREMENT"
        if notnull and not pk:
            piece += " NOT NULL"
        if dflt is not None:
            piece += f" DEFAULT {dflt}"
        cols.append(piece)
    col_names = [r[1] for r in info]
    tmp = f"{table}__rebuild"
    conn.exec_driver_sql(f"DROP TABLE IF EXISTS {tmp}")
    conn.exec_driver_sql(f"CREATE TABLE {tmp} ({', '.join(cols)})")
    conn.exec_driver_sql(
        f"INSERT INTO {tmp} ({', '.join(col_names)}) "
        f"SELECT {', '.join(col_names)} FROM {table}")
    # 保留旧表索引定义，换名后重建
    idx_rows = conn.exec_driver_sql(
        f"PRAGMA index_list({table})").fetchall()
    idx_sqls = []
    for idx in idx_rows:
        idx_name = idx[1]
        if idx_name.startswith("sqlite_autoindex"):
            continue
        row = conn.exec_driver_sql(
            "SELECT sql FROM sqlite_master WHERE type='index' AND name=?",
            (idx_name,)).fetchone()
        if row and row[0]:
            # RENAME TO 会自动把索引定义里的表名改回新表名，这里保持原表名即可
            idx_sqls.append(row[0])
    conn.exec_driver_sql(f"DROP TABLE {table}")
    conn.exec_driver_sql(f"ALTER TABLE {tmp} RENAME TO {table}")
    for sql in idx_sqls:
        # 索引名全局唯一，旧索引随旧表删除后可原名重建
        conn.exec_driver_sql(sql)


def init_db():
    """初始化数据库表结构（含迁移逻辑）"""
    # 迁移 users.db → data.db
    _migrate_users_db()

    from app.models.database import (
        User, UserSession, Workbook, Site, Sector, GeoFile, Layer, UserSettings, TaskResult,
        TaskResultRow, TaskResultSourceGroup, DatasetRevision, SystemSetting,
        ImConversation, ImConversationMember, ImAttachment, ImMessage, ImMessageMention,
        ImMessageHidden, ImGroupMeta, ImUserRemark, StationParamRow, StationMetricRow,
        StationAlarmRow, StationNeighborRow, StationExternalRow,
        AssistantReport, AssistantCallLog,
    )  # noqa: F401
    Base.metadata.create_all(bind=engine)

    # 迁移：为已有数据库添加新列
    with engine.connect() as conn:
        # 检查并添加 User 表新列
        existing_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(users)").fetchall()]
        migrations = [
            ("city", "ALTER TABLE users ADD COLUMN city VARCHAR(100)"),
            ("operator", "ALTER TABLE users ADD COLUMN operator VARCHAR(50)"),
            ("last_login_ip", "ALTER TABLE users ADD COLUMN last_login_ip VARCHAR(45)"),
            ("ip_address", "ALTER TABLE user_sessions ADD COLUMN ip_address VARCHAR(45)"),
            ("user_type", "ALTER TABLE users ADD COLUMN user_type VARCHAR(10) NOT NULL DEFAULT 'pc'"),
            ("can_data_import", "ALTER TABLE users ADD COLUMN can_data_import BOOLEAN NOT NULL DEFAULT 0"),
            ("can_data_delete", "ALTER TABLE users ADD COLUMN can_data_delete BOOLEAN NOT NULL DEFAULT 0"),
            ("can_data_update", "ALTER TABLE users ADD COLUMN can_data_update BOOLEAN NOT NULL DEFAULT 0"),
            ("can_cell_entry", "ALTER TABLE users ADD COLUMN can_cell_entry BOOLEAN NOT NULL DEFAULT 0"),
            ("can_cell_query_update", "ALTER TABLE users ADD COLUMN can_cell_query_update BOOLEAN NOT NULL DEFAULT 0"),
            ("can_assistant", "ALTER TABLE users ADD COLUMN can_assistant BOOLEAN NOT NULL DEFAULT 0"),
            ("avatar", "ALTER TABLE users ADD COLUMN avatar TEXT"),
            ("nickname", "ALTER TABLE users ADD COLUMN nickname VARCHAR(64)"),
            ("im_user_id", "ALTER TABLE users ADD COLUMN im_user_id INTEGER"),
            ("license_expiry_source", "ALTER TABLE users ADD COLUMN license_expiry_source VARCHAR(16)"),
            ("usage_accounted_at", "ALTER TABLE user_sessions ADD COLUMN usage_accounted_at DATETIME"),
        ]
        for col_name, sql in migrations:
            table_name = "user_sessions" if "user_sessions" in sql else "users"
            table_cols = [row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table_name})").fetchall()]
            if col_name not in table_cols:
                conn.exec_driver_sql(sql)

        # 迁移：workbooks 表添加 remark 列
        wb_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(workbooks)").fetchall()]
        if "remark" not in wb_cols:
            conn.exec_driver_sql("ALTER TABLE workbooks ADD COLUMN remark TEXT")
        # 迁移：软删除标记（大表行数据改为后台分批清理）
        if "deleted_at" not in wb_cols:
            conn.exec_driver_sql("ALTER TABLE workbooks ADD COLUMN deleted_at VARCHAR(30)")

        # 迁移：删掉被复合索引前缀覆盖的冗余单列索引（大表删除时少维护一个索引）
        conn.exec_driver_sql("DROP INDEX IF EXISTS ix_station_metric_rows_user_id")

        # 迁移：存量库补建指标表的 workbook_id 索引。模型已声明 index=True，但老库
        # 建表时缺该索引，导致按数据集批量删除时全表扫描 1792 万行、单次耗时 66 秒。
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS ix_station_metric_rows_workbook_id "
            "ON station_metric_rows(workbook_id)"
        )

        # 迁移：geo_files 表添加导入提醒列（NULL=存量未检查，回填后写 JSON 数组）
        gf_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(geo_files)").fetchall()]
        if gf_cols and "import_warnings" not in gf_cols:
            conn.exec_driver_sql("ALTER TABLE geo_files ADD COLUMN import_warnings TEXT")

        # 迁移：全量工参扇区表补诊断用功率/天线通道列（存量行留空，重新导入工参后填充）
        sector_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sectors)").fetchall()]
        for _col, _ddl in _SECTOR_POWER_COLUMNS:
            if sector_cols and _col not in sector_cols:
                conn.exec_driver_sql(f"ALTER TABLE sectors ADD COLUMN {_ddl}")

        # 迁移：桌面版授权记录添加数据组归属列（共享模式下按组共享服务器端数据）
        dl_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(desktop_licenses)").fetchall()]
        if dl_cols:
            if "city" not in dl_cols:
                conn.exec_driver_sql("ALTER TABLE desktop_licenses ADD COLUMN city VARCHAR(100)")
            if "operator" not in dl_cols:
                conn.exec_driver_sql("ALTER TABLE desktop_licenses ADD COLUMN operator VARCHAR(50)")
            # 桌面端与网页端共用账号：授权记录绑定账号与运行模式
            if "mode" not in dl_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE desktop_licenses ADD COLUMN mode VARCHAR(16) NOT NULL DEFAULT 'standalone'"
                )
            if "username" not in dl_cols:
                conn.exec_driver_sql("ALTER TABLE desktop_licenses ADD COLUMN username VARCHAR(100)")
            if "user_id" not in dl_cols:
                conn.exec_driver_sql("ALTER TABLE desktop_licenses ADD COLUMN user_id INTEGER")
            if "login_count" not in dl_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE desktop_licenses ADD COLUMN login_count INTEGER NOT NULL DEFAULT 0"
                )
            if "last_login_at" not in dl_cols:
                conn.exec_driver_sql("ALTER TABLE desktop_licenses ADD COLUMN last_login_at VARCHAR(30)")
            if "idle_logout_days" not in dl_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE desktop_licenses ADD COLUMN idle_logout_days INTEGER NOT NULL DEFAULT 2"
                )
            # 凭证轮换号：旧库里的已签发许可一律视为第 1 版；
            # 管理员禁用/解绑/重发激活码后递增，旧许可文件随即失效。
            if "credential_version" not in dl_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE desktop_licenses ADD COLUMN credential_version INTEGER NOT NULL DEFAULT 1"
                )

        # 迁移：桌面共享模式数据集修订号表（早期版本可能缺组归属列）
        dr_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(dataset_revisions)").fetchall()]
        if dr_cols:
            if "city" not in dr_cols:
                conn.exec_driver_sql("ALTER TABLE dataset_revisions ADD COLUMN city VARCHAR(100)")
            if "operator" not in dr_cols:
                conn.exec_driver_sql("ALTER TABLE dataset_revisions ADD COLUMN operator VARCHAR(50)")

        # 迁移：桌面版新增一个「影子用户」标记列，用于区分服务器为桌面端创建的
        # 不可登录账号（桌面端以签名授权为身份，没有真实账号）
        if "is_desktop_shadow" not in existing_cols:
            conn.exec_driver_sql("ALTER TABLE users ADD COLUMN is_desktop_shadow BOOLEAN NOT NULL DEFAULT 0")

        # 迁移：桌面版登录时选择的运行模式（shared / standalone，网页端为 NULL）
        if "desktop_run_mode" not in existing_cols:
            conn.exec_driver_sql("ALTER TABLE users ADD COLUMN desktop_run_mode VARCHAR(16)")

        # 迁移：task_results 表添加 is_applied 列
        tr_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(task_results)").fetchall()]
        if "is_applied" not in tr_cols:
            conn.exec_driver_sql("ALTER TABLE task_results ADD COLUMN is_applied INTEGER DEFAULT 0")
        # 迁移：桌面端任务历史同步的来源标记（local / shared）
        if tr_cols and "origin" not in tr_cols:
            conn.exec_driver_sql(
                "ALTER TABLE task_results ADD COLUMN origin VARCHAR(10) NOT NULL DEFAULT 'local'"
            )
        # 迁移：任务小数量（同组任务历史「小区数量」列，镜像行无本机结果时靠它显示）
        if tr_cols and "cell_count" not in tr_cols:
            conn.exec_driver_sql("ALTER TABLE task_results ADD COLUMN cell_count INTEGER")
        # 迁移：历史列表轻量元数据（摘要/规划值映射），避免列表解析整份 result_json
        if tr_cols and "summary_json" not in tr_cols:
            conn.exec_driver_sql("ALTER TABLE task_results ADD COLUMN summary_json TEXT")
        if tr_cols and "applied_values_json" not in tr_cols:
            conn.exec_driver_sql("ALTER TABLE task_results ADD COLUMN applied_values_json TEXT")
        if tr_cols and "rows_ready" not in tr_cols:
            conn.exec_driver_sql("ALTER TABLE task_results ADD COLUMN rows_ready INTEGER NOT NULL DEFAULT 0")

        # 迁移：小区选择表格新增「区县」（全量工参第二分组）
        sec_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(sectors)").fetchall()]
        if sec_cols and "second_group" not in sec_cols:
            conn.exec_driver_sql("ALTER TABLE sectors ADD COLUMN second_group VARCHAR(100)")
        if sec_cols and "operator_name" not in sec_cols:
            conn.exec_driver_sql("ALTER TABLE sectors ADD COLUMN operator_name VARCHAR(50)")

        # 迁移：外部小区表新增源基站列（外部邻区是「源基站 → 目标外部小区」定义）
        ext_cols = [row[1] for row in conn.exec_driver_sql(
            "PRAGMA table_info(station_external_rows)").fetchall()]
        if ext_cols:
            for col_name, col_type in (
                ("source_enb_id", "VARCHAR(100)"), ("source_gnb_id", "VARCHAR(100)"),
                ("source_mcc", "VARCHAR(10)"), ("source_mnc", "VARCHAR(10)"),
            ):
                if col_name not in ext_cols:
                    conn.exec_driver_sql(
                        f"ALTER TABLE station_external_rows ADD COLUMN {col_name} {col_type}")
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_external_rows_source_lte "
                "ON station_external_rows(city, operator, source_enb_id)")
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_external_rows_source_nr "
                "ON station_external_rows(city, operator, source_gnb_id)")

        # 迁移：邻区核查结果表新增搜索列（覆盖之前无法过滤的覆盖类型/外部规则等）
        trr_cols = [row[1] for row in conn.exec_driver_sql(
            "PRAGMA table_info(task_result_rows)").fetchall()]
        if trr_cols:
            for col_name, col_type in (
                ("a_site_name", "VARCHAR(255)"), ("b_site_name", "VARCHAR(255)"),
                ("a_vendor", "VARCHAR(100)"), ("b_vendor", "VARCHAR(100)"),
                ("a_coverage_type", "VARCHAR(40)"), ("b_coverage_type", "VARCHAR(40)"),
                ("neighbor_count", "VARCHAR(40)"), ("rule", "VARCHAR(100)"),
                ("cell_key", "VARCHAR(100)"), ("field", "VARCHAR(100)"),
                ("external_value", "VARCHAR(100)"), ("workparams_value", "VARCHAR(100)"),
                ("source_file", "VARCHAR(255)"), ("reason", "VARCHAR(500)"),
            ):
                if col_name not in trr_cols:
                    conn.exec_driver_sql(
                        f"ALTER TABLE task_result_rows ADD COLUMN {col_name} {col_type}")

        # 迁移：网优助手指标表添加口径 ID 列（关联指标注册表，比率按分子分母聚合）
        sm_cols = [row[1] for row in conn.exec_driver_sql(
            "PRAGMA table_info(station_metric_rows)").fetchall()]
        if sm_cols and "metric_id" not in sm_cols:
            conn.exec_driver_sql("ALTER TABLE station_metric_rows ADD COLUMN metric_id VARCHAR(64)")
        if sm_cols:
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_metric_rows_group_metric "
                "ON station_metric_rows(city, operator, metric_id)")
            # 迁移：制式快照列 + 单小区/同制式覆盖索引（诊断 KPI 超时修复）。
            # 大库首次建索引耗时较长，属一次性在线 DDL（WAL 下不阻塞读）。
            if "network_type" not in sm_cols:
                conn.exec_driver_sql(
                    "ALTER TABLE station_metric_rows ADD COLUMN network_type VARCHAR(10)")
            # 覆盖索引：尾部带 metric_id/metric_value，聚合纯索引扫描不回表；
            # 淘汰上一版不含指标列的窗口索引（保留会白占空间且优化器可能误选）
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_metric_rows_cell_cov "
                "ON station_metric_rows(city, operator, cell_name, granularity, "
                "metric_time, metric_id, metric_value)")
            conn.exec_driver_sql(
                "CREATE INDEX IF NOT EXISTS idx_metric_rows_nt_cov "
                "ON station_metric_rows(city, operator, network_type, granularity, "
                "metric_time, metric_id, metric_value)")
            conn.exec_driver_sql("DROP INDEX IF EXISTS idx_metric_rows_cell_window")
            conn.exec_driver_sql("DROP INDEX IF EXISTS idx_metric_rows_nt_window")

        # 迁移：网优助手统一主键列（RANCM 真实导出按 ID 对齐工参，新列全 nullable 兼容存量）
        _assistant_key_migrations = {
            "station_param_rows": [
                ("enb_id", "VARCHAR(100)"), ("gnb_id", "VARCHAR(100)"),
                ("mcc", "VARCHAR(10)"), ("mnc", "VARCHAR(10)"),
                ("ne_type", "VARCHAR(20)"), ("ldn", "TEXT"),
            ],
            "station_metric_rows": [
                ("enb_id", "VARCHAR(100)"), ("gnb_id", "VARCHAR(100)"),
                ("mcc", "VARCHAR(10)"), ("mnc", "VARCHAR(10)"),
            ],
            "station_neighbor_rows": [
                ("source_enb_id", "VARCHAR(100)"), ("source_gnb_id", "VARCHAR(100)"),
                ("source_mcc", "VARCHAR(10)"), ("source_mnc", "VARCHAR(10)"),
                ("target_enb_id", "VARCHAR(100)"), ("target_gnb_id", "VARCHAR(100)"),
                ("target_mcc", "VARCHAR(10)"), ("target_mnc", "VARCHAR(10)"),
                ("relation_sheet", "VARCHAR(64)"), ("is_external", "INTEGER DEFAULT 0"),
            ],
        }
        for table, cols in _assistant_key_migrations.items():
            existing = [row[1] for row in conn.exec_driver_sql(
                f"PRAGMA table_info({table})").fetchall()]
            if not existing:
                continue
            for col, decl in cols:
                if col not in existing:
                    conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {col} {decl}")

        # 迁移：工参侧外部核查字段（上行载频/上下行带宽/SSB频点，源列当前可能为空）
        sec_cols = [row[1] for row in conn.exec_driver_sql(
            "PRAGMA table_info(sectors)").fetchall()]
        if sec_cols:
            for col, decl in (("ul_frequency", "FLOAT"), ("ul_bandwidth", "VARCHAR(32)"),
                              ("dl_bandwidth", "VARCHAR(32)"), ("ssb_frequency", "FLOAT")):
                if col not in sec_cols:
                    conn.exec_driver_sql(f"ALTER TABLE sectors ADD COLUMN {col} {decl}")

        # 迁移：RANCM 真实导出按 ID 主键入库，小区名降为可选别名（命中工参才回填）。
        # 旧库 cell_name/source_cell_name/target_cell_name 是 NOT NULL，须放宽为可空，
        # 否则未命中工参的参数/邻区行插入报 NOT NULL constraint failed。
        # SQLite 无法直接 ALTER 列约束，用「建新表→拷数据→换名」标准重建法（保留索引）。
        _nullable_rebuild = {
            "station_param_rows": ("cell_name", "VARCHAR(255)"),
            "station_neighbor_rows": ("source_cell_name", "VARCHAR(255)"),
        }
        for table, (col, decl) in _nullable_rebuild.items():
            info = conn.exec_driver_sql(f"PRAGMA table_info({table})").fetchall()
            if not info:
                continue
            col_row = next((r for r in info if r[1] == col), None)
            if col_row is None or not col_row[3]:  # 已可空则跳过
                continue
            _rebuild_table_nullable(conn, table, info, col, decl)
        # 邻区目标小区名同样放宽（外部目标小区不在工参时为空）
        info = conn.exec_driver_sql("PRAGMA table_info(station_neighbor_rows)").fetchall()
        tcol = next((r for r in info if r[1] == "target_cell_name"), None)
        if tcol is not None and tcol[3]:
            _rebuild_table_nullable(conn, "station_neighbor_rows", info,
                                    "target_cell_name", "VARCHAR(255)")

        # 主键查找索引（组内 ID 对齐）
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_param_rows_lte_key "
            "ON station_param_rows(city, operator, enb_id, cell_id)")
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_param_rows_nr_key "
            "ON station_param_rows(city, operator, mcc, mnc, gnb_id, cell_id)")
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_neighbor_rows_src_lte "
            "ON station_neighbor_rows(city, operator, source_enb_id, source_cell_id)")
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_neighbor_rows_src_nr "
            "ON station_neighbor_rows(city, operator, source_mcc, source_mnc, "
            "source_gnb_id, source_cell_id)")
        # 反向邻区索引（单向核查/反向计数按目标主键查）：存量库补建，
        # 大库首次建索引耗时较长，属一次性在线 DDL（WAL 下不阻塞读）
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_neighbor_rows_tgt_lte "
            "ON station_neighbor_rows(city, operator, target_enb_id, target_cell_id)")
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_neighbor_rows_tgt_nr "
            "ON station_neighbor_rows(city, operator, target_gnb_id, target_cell_id)")

        # 迁移：user_settings 表添加 created_at 列（如从旧表结构升级）
        us_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(user_settings)").fetchall() if row[0] >= 0]
        if us_cols and "created_at" not in us_cols:
            conn.exec_driver_sql("ALTER TABLE user_settings ADD COLUMN created_at VARCHAR(30)")

        # 迁移：user_sessions 表添加 client_type 列
        usess_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(user_sessions)").fetchall()]
        if "client_type" not in usess_cols:
            conn.exec_driver_sql("ALTER TABLE user_sessions ADD COLUMN client_type VARCHAR(10) NOT NULL DEFAULT 'pc'")

        # 迁移：app_versions 表添加 download_count 列
        av_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(app_versions)").fetchall()]
        if av_cols and "download_count" not in av_cols:
            conn.exec_driver_sql("ALTER TABLE app_versions ADD COLUMN download_count INTEGER DEFAULT 0")

        # 迁移：desktop_releases 移除已下线的 mandatory 列
        # 「强制更新」功能已下线，模型里删掉了该列，但旧库残留 mandatory BOOLEAN NOT NULL
        # （无默认值）→ 所有新插入都报 NOT NULL constraint failed，上传安装包直接 500。
        dr_cols = [row[1] for row in conn.exec_driver_sql("PRAGMA table_info(desktop_releases)").fetchall()]
        if "mandatory" in dr_cols:
            import logging
            _dr_logger = logging.getLogger(__name__)
            try:
                conn.exec_driver_sql("ALTER TABLE desktop_releases DROP COLUMN mandatory")
                _dr_logger.info("✅ desktop_releases 已移除废弃的 mandatory 列")
            except Exception as exc:  # noqa: BLE001
                _dr_logger.error(f"❌ 移除 desktop_releases.mandatory 失败（上传安装包会失败）: {exc}")

        # 迁移：数据按（地市+运营商）分组隔离 —— 各业务表添加组归属列
        # 存量行保持 NULL = 仅管理员可见；新数据写入时由上传者/工参所属组盖章
        for table in (
            "workbooks", "sites", "sectors", "geo_files", "layers",
            "station_param_rows", "station_metric_rows", "station_alarm_rows", "task_results",
        ):
            table_cols = [row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table})").fetchall()]
            if not table_cols:
                continue
            if "city" not in table_cols:
                conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN city VARCHAR(100)")
            if "operator" not in table_cols:
                conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN operator VARCHAR(50)")

        # 迁移：协作沟通消息支持 @ 所有人标记（存量消息一律为 False）。
        # 新表 im_message_mentions 由上方 create_all 建立，这里只补旧库缺的列。
        im_msg_cols = [
            row[1] for row in conn.exec_driver_sql("PRAGMA table_info(im_messages)").fetchall()
        ]
        if im_msg_cols and "mention_all" not in im_msg_cols:
            conn.exec_driver_sql(
                "ALTER TABLE im_messages ADD COLUMN mention_all BOOLEAN NOT NULL DEFAULT 0"
            )
        if im_msg_cols and "recalled_at" not in im_msg_cols:
            conn.exec_driver_sql("ALTER TABLE im_messages ADD COLUMN recalled_at VARCHAR(30)")
        # 迁移：自建群头像（存量库补列），与 users.avatar 同为裁剪后的 base64 data URL
        im_conv_cols = [
            row[1] for row in conn.exec_driver_sql("PRAGMA table_info(im_conversations)").fetchall()
        ]
        if im_conv_cols and "avatar" not in im_conv_cols:
            conn.exec_driver_sql("ALTER TABLE im_conversations ADD COLUMN avatar TEXT")

        # 迁移：会话成员冗余未读计数。只在补列时回填一次（存量历史消息用与旧 SQL
        # 完全相同的口径：id > last_read_message_id 且排除自己发出的消息）。
        im_member_cols = [
            row[1] for row in conn.exec_driver_sql(
                "PRAGMA table_info(im_conversation_members)").fetchall()
        ]
        if im_member_cols and "unread_count" not in im_member_cols:
            conn.exec_driver_sql(
                "ALTER TABLE im_conversation_members "
                "ADD COLUMN unread_count INTEGER NOT NULL DEFAULT 0"
            )
            conn.exec_driver_sql(
                "UPDATE im_conversation_members SET unread_count = ("
                "SELECT COUNT(*) FROM im_messages m "
                "WHERE m.conversation_id = im_conversation_members.conversation_id "
                "AND m.id > im_conversation_members.last_read_message_id "
                "AND m.sender_id != im_conversation_members.user_id)"
            )
        # 入群起点：新成员只加载加入后的消息。存量成员默认 0（维持旧语义，可读全历史），
        # 避免一次性回填把老成员的历史聊天也藏掉。
        if im_member_cols and "joined_message_id" not in im_member_cols:
            conn.exec_driver_sql(
                "ALTER TABLE im_conversation_members "
                "ADD COLUMN joined_message_id INTEGER NOT NULL DEFAULT 0"
            )
        # 存量库可能缺模型声明里的索引（create_all 只作用于新表），显式补建。
        # IF NOT EXISTS 让每次启动的代价只是两次元数据查找。
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_im_msg_conv_id "
            "ON im_messages(conversation_id, id)")
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_im_msg_sender_conv_id "
            "ON im_messages(conversation_id, sender_id, id)")
        # IM 在线状态在每次会话列表/通讯录/群成员查询里都要扫 user_sessions，
        # 存量库没有这个复合索引时会随会话数增长线性变慢。
        conn.exec_driver_sql(
            "CREATE INDEX IF NOT EXISTS idx_session_online "
            "ON user_sessions(logout_time, last_activity)")
        # 引用回复（历史消息右键菜单）
        im_msg_cols = [
            row[1] for row in conn.exec_driver_sql(
                "PRAGMA table_info(im_messages)").fetchall()
        ]
        if im_msg_cols and "reply_to_id" not in im_msg_cols:
            conn.exec_driver_sql(
                "ALTER TABLE im_messages ADD COLUMN reply_to_id INTEGER "
                "REFERENCES im_messages(id)")
        conn.commit()

    # 存量无组/误归组数据一次性纠正。两项都是全表扫描（大库 8 张表 + join），
    # 历史数据纠正完毕后用 marker 门控跳过，避免每次冷启动（含桌面模式切换重启）
    # 都为"零行修正"支付扫描成本；marker 随 data.db 同目录，拷库即随迁移状态迁移。
    if not _group_migration_done():
        _migrate_legacy_data_groups()
        _fix_misattributed_task_groups()
        # 还没有组齐全的管理员时迁移无的放矢（首装常见）：不写 marker，下次启动再试
        if _has_grouped_admin():
            _mark_group_migration_done()


def _migrate_legacy_data_groups():
    """存量无组数据一次性迁移：归入主管理员（id 最小、组齐全的管理员）所在组。

    背景：可见性规则已改为「所有用户（含管理员）一律按组隔离」，NULL 组数据
    将对所有人不可见，因此启动时把存量 NULL 组数据盖章为主管理员组（幂等）。
    """
    import logging
    _logger = logging.getLogger(__name__)
    try:
        from app.models.database import User

        db = SessionLocal()
        try:
            admin = (db.query(User)
                     .filter(User.is_admin == True,  # noqa: E712
                             User.city.isnot(None), User.city != "",
                             User.operator.isnot(None), User.operator != "")
                     .order_by(User.id.asc())
                     .first())
        finally:
            db.close()
        if admin is None:
            _logger.warning("[组迁移] 未找到组信息齐全的管理员，跳过存量数据组迁移")
            return {"migrated": 0}

        city, operator = admin.city, admin.operator
        total = 0
        with engine.begin() as conn:
            for table in (
                "workbooks", "sites", "sectors", "geo_files", "layers",
                "station_param_rows", "station_metric_rows", "station_alarm_rows", "task_results",
            ):
                result = conn.exec_driver_sql(
                    f"UPDATE {table} SET city = ?, operator = ? WHERE city IS NULL",
                    (city, operator),
                )
                total += result.rowcount

        # 内存索引条目同步盖章（index.json 中缺组键/空组的存量条目）
        stamped = 0
        try:
            from app.services.data_service import data_service
            for entry in data_service.index.values():
                if not entry.get("city") or not entry.get("operator"):
                    entry["city"] = city
                    entry["operator"] = operator
                    stamped += 1
            if stamped:
                data_service._save_index()
        except Exception as e:
            _logger.warning(f"[组迁移] 索引条目盖章失败（不影响 SQLite 迁移）: {e}")

        if total or stamped:
            _logger.info(f"[组迁移] 存量无组数据已归入 ({city}, {operator}) 组: "
                         f"SQLite {total} 行, 索引条目 {stamped} 个")
        return {"migrated": total, "stamped": stamped}
    except Exception as e:
        _logger.warning(f"[组迁移] 执行失败（不影响启动）: {e}")
        return {"migrated": 0}


def _fix_misattributed_task_groups():
    """纠正误归组的任务结果行（幂等）。

    背景：任务创建端点曾长期不盖（地市+运营商）章，TaskResult 行组为 NULL，
    被 _migrate_legacy_data_groups 误归主管理员组，表现为：
    - 任务创建人刷新后历史任务"清空"（组过滤查不到自己的任务）
    - 主管理员组能看到其他组用户的任务（跨组串数据）
    纠正规则：task_results 中 user_name 对应用户组齐全、且与行组不一致的行，
    一律按创建人组重盖章（用户管理改过组后退回旧组的存量任务也一并归位）。
    创建人本人所属组与行组一致的行不受影响；无对应用户的行保持原样。
    """
    import logging
    _logger = logging.getLogger(__name__)
    try:
        from app.models.database import User, TaskResult

        db = SessionLocal()
        try:
            admin = (db.query(User)
                     .filter(User.is_admin == True,  # noqa: E712
                             User.city.isnot(None), User.city != "",
                             User.operator.isnot(None), User.operator != "")
                     .order_by(User.id.asc())
                     .first())
            if admin is None:
                return {"fixed": 0}

            # 创建人组齐全、且与行组不一致的任务行 → 按创建人组重盖章
            rows = (db.query(TaskResult, User)
                    .join(User, TaskResult.user_name == User.username)
                    .filter(
                        User.city.isnot(None), User.city != "",
                        User.operator.isnot(None), User.operator != "",
                        ((User.city != TaskResult.city) | (User.operator != TaskResult.operator)),
                    )
                    .all())
            fixed = 0
            for tr, u in rows:
                tr.city = u.city
                tr.operator = u.operator
                fixed += 1
            if fixed:
                db.commit()
                _logger.info(f"[组迁移] 误归组任务已按创建人重盖章 {fixed} 行")
            return {"fixed": fixed}
        finally:
            db.close()
    except Exception as e:
        _logger.warning(f"[组迁移] 误归组任务纠正失败（不影响启动）: {e}")
        return {"fixed": 0}


def _migrate_users_db():
    """将旧 users.db 中的用户数据迁移到 data.db"""
    import os
    import sqlite3
    from urllib.parse import urlparse

    old_path = urlparse(OLD_DATABASE_URL).path
    new_path = urlparse(DATABASE_URL).path

    if not os.path.exists(old_path):
        return

    # 情况 1: data.db 不存在 → 直接复制 users.db
    if not os.path.exists(new_path):
        try:
            src = sqlite3.connect(old_path)
            dst = sqlite3.connect(new_path)
            src.backup(dst)
            src.close()
            dst.close()
            os.rename(old_path, old_path + ".backup")
        except Exception:
            pass
        return

    # 情况 2: data.db 已存在但 users 表可能为空 → 补充迁移用户数据
    try:
        dst = sqlite3.connect(new_path)
        has_users = dst.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='users'"
        ).fetchone()[0]
        if not has_users:
            dst.close()
            return
        user_count = dst.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if user_count > 0:
            dst.close()
            return

        # data.db 有 users 表但为空，从 users.db 复制用户数据
        src = sqlite3.connect(old_path)
        src_users = src.execute("SELECT * FROM users").fetchall()
        src_sessions = src.execute("SELECT * FROM user_sessions").fetchall() if src.execute(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='user_sessions'"
        ).fetchone()[0] else []

        if src_users:
            for row in src_users:
                placeholders = ",".join("?" * len(row))
                dst.execute(f"INSERT OR IGNORE INTO users VALUES ({placeholders})", row)
        if src_sessions:
            for row in src_sessions:
                placeholders = ",".join("?" * len(row))
                dst.execute(f"INSERT OR IGNORE INTO user_sessions VALUES ({placeholders})", row)

        dst.commit()
        src.close()
        dst.close()
        os.rename(old_path, old_path + ".backup")
    except Exception:
        pass


def create_default_admin():
    """创建默认管理员账号（如不存在）。

    桌面版（NPT_DESKTOP=1）不预置任何账号：桌面端与网页端共用账号，
    登录时由服务器校验后在本机镜像出本地账号。
    """
    from app.models.database import User
    from app.services.auth_service import auth_service

    db = SessionLocal()
    try:
        if settings.NPT_DESKTOP:
            return

        existing_admin = db.query(User).filter(User.is_admin == True).first()
        if existing_admin is None:
            admin = User(
                username="admin",
                password_hash=auth_service.hash_password("admin123"),
                is_admin=True,
                is_active=True,
                must_change_password=True,
                license_expiry=None,
                city=None,
                operator=None,
            )
            db.add(admin)
            db.commit()
    finally:
        db.close()
