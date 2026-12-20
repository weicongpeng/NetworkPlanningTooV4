"""全量工参功率/天线通道字段的入库与迁移。

诊断需要功率余量（最大 − 实际）、4G 发射天线端口配置与 NR 带宽，这些列此前只存在于
工参源文件：Sector 表没有对应列，NR 的"下行bandwidth标识"也没有映射。
"""
import sqlite3

from app.services.data_service import data_service

# 2026-12 之前建库的 sectors 表（27 列），不含功率/天线通道列
LEGACY_SECTORS_DDL = """
CREATE TABLE sectors (
    id INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    site_id_fk INTEGER,
    workbook_id VARCHAR(36) NOT NULL,
    user_id INTEGER NOT NULL,
    city VARCHAR(100),
    operator VARCHAR(50),
    sector_id VARCHAR(100) NOT NULL,
    name VARCHAR(255),
    longitude FLOAT,
    latitude FLOAT,
    azimuth FLOAT,
    beamwidth FLOAT,
    height FLOAT,
    pci INTEGER,
    tac INTEGER,
    frequency FLOAT,
    ul_frequency FLOAT,
    ul_bandwidth VARCHAR(32),
    dl_bandwidth VARCHAR(32),
    ssb_frequency FLOAT,
    cell_cover_type INTEGER,
    is_shared VARCHAR(10),
    first_group VARCHAR(100),
    second_group VARCHAR(100),
    mcc VARCHAR(10),
    mnc VARCHAR(10),
    operator_name VARCHAR(50)
)
"""

POWER_COLUMNS = ("tx_antenna_ports", "aau_channels", "rs_power", "max_tx_power", "actual_tx_power")


def test_init_db_adds_power_columns_to_legacy_sectors(tmp_path, monkeypatch):
    """存量库启动迁移补齐 5 列，且保留原有数据行。"""
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.core import database as db_module

    db_path = tmp_path / "legacy.db"
    raw = sqlite3.connect(db_path)
    try:
        raw.execute(LEGACY_SECTORS_DDL)
        raw.execute(
            "INSERT INTO sectors (workbook_id, user_id, sector_id, name) "
            "VALUES ('w', 1, '100_1', 'LTE小区A')")
        raw.commit()
    finally:
        raw.close()

    engine = create_engine(f"sqlite:///{db_path}")
    monkeypatch.setattr(db_module, "engine", engine)
    monkeypatch.setattr(
        db_module, "SessionLocal", sessionmaker(bind=engine, autoflush=False, autocommit=False)
    )
    db_module.init_db()

    conn = sqlite3.connect(db_path)
    try:
        cols = [row[1] for row in conn.execute("PRAGMA table_info(sectors)")]
        row = conn.execute(
            "SELECT name, rs_power, max_tx_power, actual_tx_power, tx_antenna_ports, aau_channels "
            "FROM sectors").fetchone()
    finally:
        conn.close()
    engine.dispose()

    assert all(col in cols for col in POWER_COLUMNS)
    assert row == ("LTE小区A", None, None, None, None, None)


def _workparams_df(rows, **columns):
    """构造全量工参 DataFrame：LTE/NR 常用列的超集 + 各用例追加的功率列。"""
    import pandas as pd

    default = {
        "eNodeB标识": "0", "gNodeB标识": "0", "小区标识": "0", "小区名称": "X",
        "基站名称": "站", "移动国家码": "460", "移动网络码": "11",
        "基站经度": 113.0, "基站纬度": 23.0, "天线方向角": 0, "天线挂高": 30,
        "物理小区识别码": 0, "跟踪区码": 1, "小区覆盖类型": 1, "是否共享": "否",
        "第一分组": "电信中兴", "下行链路的中心载频": 1825.0, "填写SSB频点": 327040.0,
        **columns,
    }
    return pd.DataFrame([{**default, **row} for row in rows])


def _first_sector(df, network_type):
    data_service.full_params_dup_report = {}
    sites = data_service._parse_full_params_dataframe(df, network_type)
    return sites[0]["sectors"][0]


def test_lte_power_fields_keep_original_values():
    """4G 功率按工参原值入库（dBm）；发射天线端口数是端口配置串，按原文保存。"""
    sector = _first_sector(_workparams_df(
        [{"eNodeB标识": "100", "小区标识": "1", "小区名称": "A"}],
        小区参考信号功率="15.2", 小区最大传输功率=49.0, 小区实际传输功率="48.9",
        基站发射天线端口数="1;0;0;1",
    ), "LTE")
    assert sector["rs_power"] == 15.2
    assert sector["max_tx_power"] == 49.0
    assert sector["actual_tx_power"] == 48.9
    assert sector["tx_antenna_ports"] == "1;0;0;1"
    assert "aau_channels" not in sector


def test_lte_power_fields_absent_when_blank():
    """功率列为空时不落键，诊断侧据此提示"功率字段未入库"。"""
    sector = _first_sector(_workparams_df(
        [{"eNodeB标识": "100", "小区标识": "1", "小区名称": "A"}],
        小区参考信号功率=None, 小区最大传输功率="", 基站发射天线端口数=None,
    ), "LTE")
    assert "rs_power" not in sector
    assert "max_tx_power" not in sector
    assert "tx_antenna_ports" not in sector


def test_nr_power_fields_and_bandwidth_parsed():
    """5G 功率按工参原值入库（0.1dBm，不在入库时换算），AAU 信道数存整数；
    "下行bandwidth标识"映射到 dl_bandwidth。"""
    sector = _first_sector(_workparams_df(
        [{"gNodeB标识": "300", "小区标识": "1", "移动网络码": "11", "小区名称": "T"}],
        下行bandwidth标识=100, 小区参考功率=400, 小区最大配置功率=460,
        小区实际配置功率=432, AAU信道数=64,
    ), "NR")
    assert sector["rs_power"] == 400.0
    assert sector["max_tx_power"] == 460.0
    assert sector["actual_tx_power"] == 432.0
    assert sector["aau_channels"] == 64
    assert float(sector["dl_bandwidth"]) == 100.0
    assert "tx_antenna_ports" not in sector
