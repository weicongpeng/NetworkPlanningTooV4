"""助手数据集入库测试：口径 ID 解析、列画像、数据目录、组隔离删除。"""
import pytest

CSV = (
    "小区名称,统计时间,RRC异常释放次数,RRC连接建立成功次数,掉线率(%)\n"
    "A1,2026-08-01,2,100,2.0\n"
    "A2,2026-08-01,4,100,4.0\n"
    "A1,2026-08-02,2,100,2.0\n"
)


class FakeUser:
    def __init__(self, city="河源", operator="移动", uid=1):
        self.id = uid
        self.city = city
        self.operator = operator
        self.is_admin = False


@pytest.fixture()
def ingested(assistant_db):
    from app.models.database import User

    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city="河源",
                operator="移动", can_assistant=True))
    db.commit()
    db.close()

    path = assistant_db["tmp"] / "metrics.csv"
    path.write_text(CSV, encoding="utf-8")
    source = assistant_db["tmp"] / "upload.csv"
    source.write_text(CSV, encoding="utf-8")

    from app.services.assistant import ingest_service

    summary = ingest_service.ingest_file(
        str(source), "metrics.csv", 1, "河源", "移动",
        data_type="station_metrics")
    return {**assistant_db, "summary": summary}


def test_metric_columns_get_metric_id(ingested):
    from app.models.database import StationMetricRow

    session = ingested["session"]
    db = session()
    ids = {row[0] for row in db.query(StationMetricRow.metric_id).distinct().all()}
    db.close()
    assert "rrc_abnormal_release_times" in ids
    assert "rrc_conn_setup_success" in ids
    assert "call_drop_rate" in ids


def test_reingest_same_window_keeps_other_workbook_rows(ingested):
    """同组两份指标文件含相同小区/时间窗时，重传其中一份不能删掉另一份。"""
    from app.models.database import StationMetricRow
    from app.services.assistant import ingest_service

    path = ingested["tmp"] / "metrics2.csv"
    path.write_text(CSV, encoding="utf-8")
    ingest_service.ingest_file(str(path), "metrics2.csv", 1, "河源", "移动")

    session = ingested["session"]
    db = session()
    try:
        rows = db.query(StationMetricRow).filter(
            StationMetricRow.city == "河源", StationMetricRow.operator == "移动").all()
        assert len(rows) == 18  # 两份工作簿各 9 行，互不覆盖
    finally:
        db.close()


def test_workbook_metadata_records_metric_ids_and_profile(ingested):
    meta = ingested["summary"]
    assert meta["fileType"] == "station_metrics"
    assert "call_drop_rate" in meta["metricIds"]
    columns = meta["columns"]
    assert columns["RRC异常释放次数"]["role"] == "metric"
    assert columns["RRC异常释放次数"]["type"] == "number"
    assert columns["小区名称"]["distinct"] >= 1


def test_catalog_lists_real_metrics(ingested):
    from app.services.assistant import catalog

    cat = catalog.build_catalog(FakeUser())
    assert cat["metrics"]["row_count"] == 9  # 3 行 × 3 指标列
    assert cat["metrics"]["cell_count"] == 2
    assert "call_drop_rate" in cat["metrics"]["resolved_metric_ids"]
    rendered = catalog.render_prompt(cat)
    assert "掉线率" in rendered or "call_drop_rate" in rendered


def test_delete_dataset_is_group_scoped(ingested):
    from app.services.assistant import ingest_service

    dataset_id = ingested["summary"]["id"]
    # 跨组删除应被拒绝
    assert ingest_service.delete_dataset(dataset_id, FakeUser(city="深圳")) is False
    # 同组可删
    assert ingest_service.delete_dataset(dataset_id, FakeUser()) is True


def test_ratio_trend_from_ingested_file(ingested):
    """入库 → 分析全链路：掉线率按天应为 3%（(2+4)/(100+100)）。"""
    from app.services.assistant import query_service

    res = query_service.analyze({
        "dataset": "metrics",
        "metrics": [{"metric": "掉线率"}],
        "dimensions": [{"field": "metric_time", "bucket": "day"}],
        "time_range": {"start": "2026-08-01", "end": "2026-08-01"},
    }, user=FakeUser())
    assert res["ok"], res
    assert res["rows"][0]["掉线率"] == pytest.approx(3.0)


def test_reupload_same_window_is_idempotent(ingested):
    """同窗口重传：先删后插，行数不翻倍，summary 报替换行数。"""
    from app.models.database import StationMetricRow
    from app.services.assistant import ingest_service

    db = ingested["session"]()
    assert db.query(StationMetricRow).count() == 9
    db.close()

    # 首次入库已把源文件 move 进上传目录，重传前重新落一份
    source = ingested["tmp"] / "upload2.csv"
    source.write_text(CSV, encoding="utf-8")
    second = ingest_service.ingest_file(str(source), "metrics.csv", 1, "河源", "移动")
    assert second["replacedRows"] == 9

    db = ingested["session"]()
    assert db.query(StationMetricRow).count() == 9  # 仍是 9 行，没有重复堆积
    db.close()


def test_new_window_appends_without_touching_history(ingested):
    """新时间窗文件：旧窗口保留，新窗口追加。"""
    from app.models.database import StationMetricRow
    from app.services.assistant import ingest_service

    new_csv = (
        "小区名称,统计时间,RRC异常释放次数,RRC连接建立成功次数,掉线率(%)\n"
        "A1,2026-08-03,6,100,6.0\n"
        "A2,2026-08-03,8,100,8.0\n"
    )
    source = ingested["tmp"] / "new_window.csv"
    source.write_text(new_csv, encoding="utf-8")
    summary = ingest_service.ingest_file(str(source), "new_window.csv", 1, "河源", "移动")

    assert summary["replacedRows"] == 0  # 纯追加
    db = ingested["session"]()
    assert db.query(StationMetricRow).count() == 9 + 6
    db.close()


def test_ingest_fills_network_type_snapshot(ingested):
    """入库时按全量工参回填制式快照，工参缺失的小区留 NULL。"""
    from app.models.database import Sector, Site, StationMetricRow
    from app.services.assistant import ingest_service

    db = ingested["session"]()
    site = Site(workbook_id="w-param", user_id=1, city="河源", operator="移动",
                site_id="S1", name="站点A", longitude=114.0, latitude=23.0,
                network_type="LTE")
    db.add(site)
    db.commit()
    db.add(Sector(workbook_id="w-param", user_id=1, city="河源", operator="移动",
                  site_id_fk=site.id, sector_id="sec1", name="A1",
                  longitude=114.0, latitude=23.0))
    db.commit()
    db.close()

    # 首次入库已移走源文件，重新落一份再入库（同窗口先删后插，带制式快照）
    source = ingested["tmp"] / "upload_with_net.csv"
    source.write_text(CSV, encoding="utf-8")
    ingest_service.ingest_file(str(source), "metrics.csv", 1, "河源", "移动")

    db = ingested["session"]()
    a1_nets = {r[0] for r in db.query(StationMetricRow.network_type)
               .filter(StationMetricRow.cell_name == "A1").distinct()}
    a2_nets = {r[0] for r in db.query(StationMetricRow.network_type)
               .filter(StationMetricRow.cell_name == "A2").distinct()}
    db.close()
    assert a1_nets == {"LTE"}
    assert a2_nets == {None}


def test_ingest_writes_only_main_table_and_delete_cleans_rows(ingested):
    """导入只写主库（不再常驻独立库）；删除走软删标记。"""
    from sqlalchemy import func

    from app.models.database import StationMetricRow
    from app.services.assistant import dataset_rows, ingest_service

    data_id = ingested["summary"]["id"]
    assert not dataset_rows.has_rows_db(data_id)

    db = ingested["session"]()
    try:
        main_count = db.query(func.count(StationMetricRow.id)).filter(
            StationMetricRow.workbook_id == data_id).scalar()
    finally:
        db.close()
    assert main_count > 0

    assert ingest_service.delete_dataset(data_id, FakeUser()) is True
    db = ingested["session"]()
    try:
        # 指标行走软删 + 后台分批清理，不在此请求内同步删；断言元数据已软删
        from app.models.database import Workbook

        wb = db.query(Workbook).filter(Workbook.id == data_id).one()
        assert wb.deleted_at is not None
    finally:
        db.close()


def test_prune_keeps_latest_metric_dataset(assistant_db, monkeypatch):
    """同类指标文件只保留最新 N 份：导入第二份后第一份自动软删。"""
    from app.core.config import settings
    from app.models.database import User, Workbook
    from app.services.assistant import ingest_service

    monkeypatch.setattr(settings, "NPT_DATASET_KEEP_LATEST", 1)

    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city="河源",
                operator="移动", can_assistant=True))
    db.commit()
    db.close()

    tmp = assistant_db["tmp"]
    first = tmp / "first.csv"
    first.write_text(CSV, encoding="utf-8")
    second = tmp / "second.csv"
    second.write_text(CSV, encoding="utf-8")
    ingest_service.ingest_file(str(first), "first.csv", 1, "河源", "移动")
    latest = ingest_service.ingest_file(str(second), "second.csv", 1, "河源", "移动")

    db = session()
    try:
        alive = db.query(Workbook).filter(
            Workbook.file_type == "station_metrics",
            Workbook.deleted_at.is_(None)).all()
    finally:
        db.close()
    assert [wb.id for wb in alive] == [latest["id"]]


def test_rancm_external_batch_keeps_latest_duplicate(assistant_db):
    """同批 External 表同一业务主键重复时只写最后一条。"""
    import pandas as pd

    from app.models.database import StationExternalRow
    from app.services.assistant import ingest_service
    from app.services.assistant.rancm_reader import RancmSheet

    df = pd.DataFrame([
        {"源基站标识": "7906512", "源公共陆地移动网络标识号": "460-11",
         "eNodeB标识": "7906632", "PLMN": "460-01", "小区标识": "1",
         "物理小区ID": "9", "跟踪区域码": "33808", "上行中心载频": "909",
         "下行中心载频": "954", "上行系统带宽": "10", "下行系统带宽": "10"},
        {"源基站标识": "7906512", "源公共陆地移动网络标识号": "460-11",
         "eNodeB标识": "7906632", "PLMN": "460-01", "小区标识": "1",
         "物理小区ID": "10", "跟踪区域码": "33808", "上行中心载频": "909",
         "下行中心载频": "954", "上行系统带宽": "10", "下行系统带宽": "10"},
        {"源基站标识": "7906512", "源公共陆地移动网络标识号": "460-01",
         "eNodeB标识": "7906632", "PLMN": "460-01", "小区标识": "1",
         "物理小区ID": "11", "跟踪区域码": "33808", "上行中心载频": "909",
         "下行中心载频": "954", "上行系统带宽": "10", "下行系统带宽": "10"},
    ])
    sheet = RancmSheet("x.xlsx", "ExternalEutranCellFDD", "external",
                       list(df.columns), [], df)
    meta = ingest_service._ingest_rancm_external(
        sheet, "wb-ext", 1, "2026-12-12T00:00:00", "河源", "电信")

    assert meta["dedupedRows"] == 1
    assert meta["rowCount"] == 2  # 源PLMN不同属于不同唯一键
    db = assistant_db["session"]()
    try:
        rows = db.query(StationExternalRow).filter(
            StationExternalRow.workbook_id == "wb-ext").order_by(
            StationExternalRow.id).all()
        assert len(rows) == 2
        assert {row.pci for row in rows} == {"10", "11"}
        assert {row.source_mnc for row in rows} == {"01", "11"}
    finally:
        db.close()


def test_same_name_metric_reingest_is_noop(ingested):
    """同名指标文件重传：直接复用已有数据集，不新建 workbook、不重写指标行。"""
    from app.models.database import StationMetricRow, Workbook
    from app.services.assistant import ingest_service

    path = ingested["tmp"] / "metrics-again.csv"
    path.write_text(CSV, encoding="utf-8")
    summary = ingest_service.ingest_file(
        str(path), "metrics.csv", 1, "河源", "移动",
        data_type="station_metrics")

    assert summary["unchanged"] is True
    assert summary["id"] == ingested["summary"]["id"]
    session = ingested["session"]
    db = session()
    try:
        assert db.query(Workbook).filter(
            Workbook.file_type == "station_metrics",
            Workbook.deleted_at.is_(None)).count() == 1
        assert db.query(StationMetricRow).count() == 9
    finally:
        db.close()


def test_same_name_metric_other_group_still_ingests(ingested):
    """同名但不同组：不能跳过（组隔离），仍按正常流程入库。"""
    from app.services.assistant import ingest_service

    path = ingested["tmp"] / "metrics-other-group.csv"
    path.write_text(CSV, encoding="utf-8")
    summary = ingest_service.ingest_file(
        str(path), "metrics.csv", 1, "河源", "联通",
        data_type="station_metrics")

    assert "unchanged" not in summary
    assert summary["id"] != ingested["summary"]["id"]


def test_restore_same_name_metric_still_ingests(ingested):
    """桌面同步解包沿用原 data_id：同名也不能跳过，否则本地拿不到行数据。"""
    from app.services.assistant import ingest_service

    path = ingested["tmp"] / "metrics-restore.csv"
    path.write_text(CSV, encoding="utf-8")
    restored_id = "restore-same-name-id"
    summary = ingest_service.ingest_file(
        str(path), "metrics.csv", 1, "河源", "移动",
        data_type="station_metrics", workbook_id=restored_id, notify_sync=False)

    assert "unchanged" not in summary
    assert summary["id"] == restored_id


def test_prune_keeps_three_latest_metric_datasets(assistant_db):
    """默认配置每制式（同粒度）保留最近 3 份指标数据集。"""
    from app.models.database import User, Workbook
    from app.services.assistant import ingest_service

    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city="河源",
                operator="移动", can_assistant=True))
    db.commit()
    db.close()

    tmp = assistant_db["tmp"]
    ids = []
    for i in range(4):
        path = tmp / f"keep{i}.csv"
        path.write_text(CSV, encoding="utf-8")
        ids.append(ingest_service.ingest_file(
            str(path), f"keep{i}.csv", 1, "河源", "移动")["id"])

    db = session()
    try:
        alive = [wb.id for wb in db.query(Workbook).filter(
            Workbook.file_type == "station_metrics",
            Workbook.deleted_at.is_(None)).all()]
    finally:
        db.close()
    assert ids[0] not in alive
    assert set(alive) == set(ids[1:])


def test_mark_stale_processing_syncs_index(assistant_db, monkeypatch):
    """启动标记中断导入为 failed 时，必须同步 index.json，前端才不会永远显示解析中。"""
    import json

    from app.models.database import Workbook
    from app.services.data_service import data_service

    session = assistant_db["session"]
    db = session()
    try:
        db.add(Workbook(id="stale-wb", name="stale.xlsx", file_type="station_metrics",
                        user_id=1, status="processing", created_at="2026-12-17T15:11:51"))
        db.commit()
    finally:
        db.close()

    monkeypatch.setattr(data_service, "index", {
        "stale-wb": {"id": "stale-wb", "name": "stale.xlsx", "status": "processing"},
    })
    monkeypatch.setattr("app.services.data_service.SessionLocal", session, raising=False)
    # _save_index 走 self._index_file()；conftest 已把 data_index_file 指向 tmp。
    data_service._mark_stale_processing()

    db = session()
    try:
        wb = db.query(Workbook).filter(Workbook.id == "stale-wb").one()
        assert wb.status == "failed"
        assert wb.error_message == "导入被服务重启中断，请重新导入"
    finally:
        db.close()

    assert data_service.index["stale-wb"]["status"] == "failed"
    index_file = data_service._index_file()
    assert json.loads(index_file.read_text(encoding="utf-8"))["stale-wb"]["status"] == "failed"


def test_ingest_file_serializes_concurrent_uploads(monkeypatch):
    """多份文件同时上传时后台解析必须串行，避免并发写 SQLite 报 database is locked。"""
    import threading
    import time

    from app.services.assistant import ingest_service

    entered = threading.Event()
    release = threading.Event()
    started = []

    def fake_locked(*args, **kwargs):
        started.append(args[1])
        entered.set()
        assert release.wait(3), "测试未及时释放解析"
        return {"id": args[1]}

    monkeypatch.setattr(ingest_service, "_ingest_file_locked", fake_locked)
    threads = [
        threading.Thread(target=ingest_service.ingest_file,
                         args=(name, name, 1), kwargs={"data_type": "station_neighbors"})
        for name in ("a.zip", "b.zip", "c.zip")
    ]
    for thread in threads:
        thread.start()

    assert entered.wait(3)
    time.sleep(0.1)  # 让其余线程有机会抢锁：串行时它们必须停在锁外
    assert len(started) == 1
    release.set()
    for thread in threads:
        thread.join(3)
    assert all(not thread.is_alive() for thread in threads)
    assert len(started) == 3
