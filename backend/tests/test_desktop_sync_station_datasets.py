"""桌面共享同步：网优助手「基站指标 / 历史告警」必须跨端可见。

回归点（用户报告：网页端数据管理导入的指标和告警在桌面端始终是 0）：
- 助手数据集必须登记进 data_service.index —— 同步清单/指纹/打包只认这一处
- 打包必须带 source.* 源文件；解包必须按原 data_id 重建 station_*_rows，
  不能走 _process_upload_sync（会把指标/告警当普通工参解析，行表全丢）
- 删除必须写墓碑，否则桌面端会把本地删除当成新建再次推回服务器
"""
from __future__ import annotations

import asyncio
import zipfile
from pathlib import Path

import pytest

METRICS_CSV = (
    "小区名称,统计时间,RRC连接建立成功次数,掉线率(%)\n"
    "A1,2026-08-01,100,2.0\n"
    "A2,2026-08-01,90,4.0\n"
)
ALARM_CSV = (
    "告警对象类型,告警对象名称,网元ID,资源类型,告警码名称,告警码,告警级别,发生时间\n"
    "CELL,A1,7906307,LTE,无线链路失败,29250,严重,2026-08-01 10:00:00\n"
)


class FakeUser:
    id = 1
    city = "河源"
    operator = "移动"
    is_admin = False


@pytest.fixture()
def station_env(assistant_db, monkeypatch):
    from app.models.database import User
    from app.services import data_service as data_service_module
    from app.services.assistant import ingest_service
    from app.services.data_service import data_service

    session = assistant_db["session"]
    monkeypatch.setattr(data_service_module, "SessionLocal", session, raising=False)
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city="河源",
                operator="移动", can_assistant=True))
    db.commit()
    db.close()

    def _ingest(name, content, data_type):
        path = assistant_db["tmp"] / name
        path.write_text(content, encoding="utf-8")
        summary = ingest_service.ingest_file(
            str(path), name, 1, "河源", "移动", data_type)
        return summary["id"]

    return {
        **assistant_db,
        "ingest": _ingest,
        "data_service": data_service,
        "ingest_service": ingest_service,
    }


def _manifest_ids(city="河源", operator="移动"):
    from app.api.v1.endpoints.desktop_cloud import _collect_manifest

    return {item["data_id"]: item for item in _collect_manifest(city, operator)}


def test_metrics_ingest_registers_manifest_entry(station_env):
    from app.api.v1.endpoints.desktop_cloud import _group_fingerprint

    before = _group_fingerprint("河源", "移动")
    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")

    entry = station_env["data_service"].index[data_id]
    assert entry["fileType"] == "station_metrics"
    assert (entry["city"], entry["operator"]) == ("河源", "移动")

    item = _manifest_ids()[data_id]
    assert item["file_type"] == "station_metrics"
    assert item["rev"] >= 1 and item["deleted"] is False
    assert _group_fingerprint("河源", "移动") != before


def test_data_list_has_no_duplicate_entry(station_env):
    from app.api.v1.endpoints.data import list_data

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    result = asyncio.run(list_data(page=1, page_size=50, current_user=FakeUser()))
    ids = [getattr(item, "id", None) or item["id"] for item in result["data"]]
    assert ids.count(data_id) == 1


def test_legacy_null_size_entry_is_listed(station_env):
    """重启后从 Workbook 合并进索引的存量条目 size=None，不能再被 DataItem 校验丢掉。"""
    from app.api.v1.endpoints.data import list_data
    from app.services.data_service import data_service

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    entry = dict(data_service.index[data_id])
    entry["size"] = None
    data_service.index[data_id] = entry

    result = asyncio.run(list_data(page=1, page_size=50, current_user=FakeUser()))
    items = {getattr(item, "id", None) or item["id"]: item for item in result["data"]}
    assert data_id in items
    assert items[data_id].size == 0


def test_package_install_rebuilds_metric_rows(station_env, monkeypatch):
    from app.models.database import StationMetricRow, Workbook
    from app.services import desktop_dataset_packager as packager
    from app.services.data_service import data_service

    def _must_not_run(*_a, **_kw):  # pragma: no cover - 只在回归时触发
        raise AssertionError("助手数据集不得走工参 Excel 解析管线")

    monkeypatch.setattr(data_service, "_process_upload_sync", _must_not_run)

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    zip_path = Path(packager.build_package(data_id)["path"])
    names = zipfile.ZipFile(zip_path).namelist()
    assert "meta.json" in names
    assert any(n.startswith("source.") for n in names)

    packager.install_package(
        zip_path, user_id=2, city="深圳", operator="联通", username="peer")

    entry = data_service.index[data_id]
    assert entry["fileType"] == "station_metrics"
    assert (entry["city"], entry["operator"]) == ("深圳", "联通")

    session = station_env["session"]
    db = session()
    try:
        wb = db.query(Workbook).filter(Workbook.id == data_id).one()
        assert wb.file_type == "station_metrics"
        rows = db.query(StationMetricRow).filter(
            StationMetricRow.workbook_id == data_id).all()
        assert len(rows) == 4  # 2 小区 × 2 指标
        assert {(r.city, r.operator, r.user_id) for r in rows} == {("深圳", "联通", 2)}
        assert all(r.metric_id for r in rows)

        # 同步后接收方诊断必须能解析出口径，不能只看到索引条目
        from app.services.assistant import catalog

        peer = type("PeerUser", (), {
            "id": 2, "city": "深圳", "operator": "联通", "is_admin": False,
        })()
        ids = catalog.available_metric_ids(peer)
        assert "rrc_conn_setup_success" in ids
        assert "call_drop_rate" in ids
    finally:
        db.close()


def test_alarm_dataset_survives_roundtrip(station_env):
    from app.models.database import StationAlarmRow
    from app.services import desktop_dataset_packager as packager
    from app.services.data_service import data_service

    data_id = station_env["ingest"]("alarms.csv", ALARM_CSV, "station_alarms")
    assert _manifest_ids()[data_id]["file_type"] == "station_alarms"

    zip_path = Path(packager.build_package(data_id)["path"])
    packager.install_package(zip_path, user_id=2, city="深圳", operator="联通")

    assert data_service.index[data_id]["fileType"] == "station_alarms"
    session = station_env["session"]
    db = session()
    try:
        rows = db.query(StationAlarmRow).filter(
            StationAlarmRow.workbook_id == data_id).all()
        assert len(rows) == 1
        assert (rows[0].city, rows[0].operator) == ("深圳", "联通")
    finally:
        db.close()


def test_package_carries_rows_snapshot_and_install_skips_parse(station_env, monkeypatch):
    """同步包带已解析行快照；接收端直接装载，不再重跑 ingest_file。"""
    from app.models.database import StationMetricRow, Workbook
    from app.services import desktop_dataset_packager as packager
    from app.services.assistant import dataset_rows
    from app.services.data_service import data_service

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    zip_path = Path(packager.build_package(data_id)["path"])
    names = zipfile.ZipFile(zip_path).namelist()
    assert dataset_rows.ROWS_MEMBER in names
    meta = packager.read_package_meta(zip_path)
    assert meta["rows"]["rowCount"] == 4
    assert meta["rows"]["rowsSha256"]

    def _must_not_parse(*_a, **_kw):  # pragma: no cover - 快速路径生效则绝不被调用
        raise AssertionError("带行快照时不得重解析源文件")

    monkeypatch.setattr(station_env["ingest_service"], "ingest_file", _must_not_parse)
    monkeypatch.setattr(data_service, "_process_upload_sync", _must_not_parse)

    packager.install_package(
        zip_path, user_id=2, city="深圳", operator="联通", username="peer")

    session = station_env["session"]
    db = session()
    try:
        assert db.query(Workbook).filter(Workbook.id == data_id).one().status == "ready"
        rows = db.query(StationMetricRow).filter(
            StationMetricRow.workbook_id == data_id).all()
        assert len(rows) == 4
        assert {(r.user_id, r.city, r.operator) for r in rows} == {(2, "深圳", "联通")}
    finally:
        db.close()
    assert dataset_rows.has_rows_db(data_id)
    assert dataset_rows.snapshot_info(dataset_rows.rows_db_path(data_id))["total_rows"] == 4


def test_package_without_snapshot_falls_back_to_parse(station_env, monkeypatch):
    """旧端/超限包没有 rows.db → 回退 restore_dataset 重解析，行为不变。"""
    from app.models.database import StationMetricRow
    from app.services import desktop_dataset_packager as packager
    from app.services.assistant import ingest_service

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    zip_path = Path(packager.build_package(data_id)["path"])

    import zipfile as _zf

    stripped = zip_path.with_name(zip_path.stem + "-nostore.zip")
    with _zf.ZipFile(zip_path) as src, _zf.ZipFile(stripped, "w", _zf.ZIP_DEFLATED) as dst:
        for item in src.infolist():
            if item.filename != packager.ROWS_MEMBER:
                dst.writestr(item, src.read(item.filename))

    called = []
    real_restore = ingest_service.restore_dataset

    def _spy(*args, **kwargs):
        called.append(True)
        return real_restore(*args, **kwargs)

    monkeypatch.setattr(ingest_service, "restore_dataset", _spy)
    packager.install_package(stripped, user_id=2, city="深圳", operator="联通")
    assert called, "无快照包必须回退到 restore_dataset"

    session = station_env["session"]
    db = session()
    try:
        rows = db.query(StationMetricRow).filter(
            StationMetricRow.workbook_id == data_id).all()
        assert len(rows) == 4
    finally:
        db.close()


def test_delete_writes_tombstone(station_env):
    from app.services import dataset_revision_service as revs

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    assert station_env["ingest_service"].delete_dataset(data_id, FakeUser())

    assert data_id not in station_env["data_service"].index
    assert revs.get(data_id)["deleted"] is True
    assert _manifest_ids()[data_id]["deleted"] is True


def test_snapshot_from_main_streams_rows_and_enforces_limit(station_env):
    """快照从主库流式导出：行数正确；超过上限立即中止并清理临时库。"""
    from app.services.assistant import dataset_rows

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    ok_dest = station_env["tmp"] / "snap-ok.db"
    assert dataset_rows.snapshot_from_main(data_id, ok_dest) is True
    assert dataset_rows.snapshot_info(ok_dest)["total_rows"] == 4

    over_dest = station_env["tmp"] / "snap-over.db"
    assert dataset_rows.snapshot_from_main(data_id, over_dest, max_bytes=1) is False
    assert not over_dest.exists()


def test_build_package_omits_snapshot_over_limit(station_env, monkeypatch):
    """行快照超阈值时包内不带 rows.db，meta 标记为空，接收端回退源文件解析。"""
    from app.services import desktop_dataset_packager as packager
    from app.services.assistant import dataset_rows

    data_id = station_env["ingest"]("metrics.csv", METRICS_CSV, "station_metrics")
    monkeypatch.setenv("NPT_SYNC_ROWS_SNAPSHOT_MAX_MB", "0")
    zip_path = Path(packager.build_package(data_id)["path"])
    assert dataset_rows.ROWS_MEMBER not in zipfile.ZipFile(zip_path).namelist()
    assert packager.read_package_meta(zip_path)["rows"] == {}
