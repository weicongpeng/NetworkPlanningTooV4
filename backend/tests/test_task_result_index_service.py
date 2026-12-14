"""结果明细行索引：分页、搜索、按源小区分组与地图数据。"""
from __future__ import annotations

import json

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.models.database import Base, TaskResult, TaskResultRow
from app.services import task_result_index_service as index_service
from app.services.task_manager import TaskManager


@pytest.fixture()
def index_db(monkeypatch):
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(bind=engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    monkeypatch.setattr("app.core.database.SessionLocal", Session)
    monkeypatch.setattr(index_service, "SessionLocal", Session)
    try:
        yield Session
    finally:
        engine.dispose()


def _add_task(Session, task_id: str, task_type: str, result: dict, summary: dict | None = None):
    db = Session()
    try:
        db.add(TaskResult(
            task_id=task_id,
            task_type=task_type,
            task_name=task_id,
            user_name="tester",
            status="completed",
            city="河源",
            operator="联通",
            created_at="2026-10-20T10:00:00",
            summary_json=json.dumps(summary) if summary else None,
            cell_count=(summary or {}).get("cellCount"),
            result_json=json.dumps(result, ensure_ascii=False),
        ))
        db.commit()
    finally:
        db.close()


def _neighbor_result():
    return {
        "totalSectors": 3,
        "totalNeighbors": 3,
        "results": [
            {"relationType": "LTE-LTE", "sourceSiteId": "S1", "sourceCellId": "1",
             "sourceCellName": "A", "sourcePci": 10, "sourceFrequency": 1850,
             "targetSiteId": "S2", "targetCellId": "1", "targetCellName": "B",
             "targetPci": 11, "targetFrequency": 1850, "distance": 0.2},
            {"relationType": "LTE-LTE", "sourceSiteId": "S1", "sourceCellId": "1",
             "sourceCellName": "A", "sourcePci": 10, "sourceFrequency": 1850,
             "targetSiteId": "S3", "targetCellId": "1", "targetCellName": "C",
             "targetPci": 12, "targetFrequency": 1850, "distance": 0.5},
            {"relationType": "LTE-LTE", "sourceSiteId": "S2", "sourceCellId": "2",
             "sourceCellName": "D", "sourcePci": 20, "sourceFrequency": 1850,
             "targetSiteId": "S1", "targetCellId": "1", "targetCellName": "A",
             "targetPci": 10, "targetFrequency": 1850, "distance": 0.3},
        ],
    }


def test_neighbor_index_paging_and_grouping(index_db):
    _add_task(index_db, "t-nb", "neighbor", _neighbor_result(),
              {"totalNeighbors": 3, "cellCount": 3})

    assert index_service.index_task_result("t-nb", "neighbor", _neighbor_result()) == 3
    assert index_service.is_ready("t-nb") is True

    page = index_service.query_rows("t-nb", "neighbor", page=2, page_size=2)
    assert page["total"] == 3
    assert len(page["rows"]) == 1
    assert page["rows"][0]["targetCellName"] == "A"

    filtered = index_service.query_rows(
        "t-nb", "neighbor", page=1, page_size=10, filters={"sourceCellName": "A"}
    )
    assert filtered["total"] == 2

    sources = index_service.query_neighbor_sources("t-nb", page=1, page_size=1)
    assert sources["total"] == 2
    assert sources["sources"][0]["sourceCellId"] == "1"
    assert len(sources["sources"][0]["targets"]) == 2

    relations = index_service.query_neighbor_relations("t-nb", "S2", "2")
    assert len(relations) == 1
    assert relations[0]["targetSiteId"] == "S1"


def test_neighbor_meta_derives_avg_neighbors_for_legacy_summary(index_db):
    """旧摘要（存量行）没有 avgNeighbors 时按总数/小区数补算，结果页不再显示 0。"""
    _add_task(index_db, "t-nb-avg", "neighbor", _neighbor_result(),
              {"totalSectors": 3, "totalNeighbors": 3, "cellCount": 3})

    meta = index_service.get_task_meta("t-nb-avg")

    assert meta["summary"]["avgNeighbors"] == 1.0


def test_neighbor_summary_keeps_avg_neighbors_for_new_results():
    """新任务摘要必须带 avgNeighbors：结果页统计卡读 meta.summary，不读完整结果。"""
    summary = TaskManager._extract_result_summary({
        "status": "completed",
        "totalSectors": 100,
        "totalNeighbors": 257,
        "avgNeighbors": 2.57,
        "results": [],
    })

    assert summary["avgNeighbors"] == 2.57


def test_tac_index_search_and_map(index_db):
    result = {
        "totalCells": 2,
        "results": [
            {"siteId": "S1", "sectorId": "1", "siteName": "站点1", "sectorName": "小区1",
             "networkType": "LTE", "longitude": 114.1, "latitude": 23.1,
             "tac": "100", "existingTac": "100", "matched": True, "isSingularity": False},
            {"siteId": "S2", "sectorId": "2", "siteName": "站点2", "sectorName": "小区2",
             "networkType": "LTE", "longitude": 114.2, "latitude": 23.2,
             "tac": "200", "existingTac": "300", "matched": False, "isSingularity": True,
             "singularityDetails": {"dominantTac": "200"}},
        ],
    }
    _add_task(index_db, "t-tac", "tac", result, {"totalCells": 2, "cellCount": 2})

    assert index_service.index_task_result("t-tac", "tac", result) == 2

    page = index_service.query_rows("t-tac", "tac", page=1, page_size=10,
                                    filters={"matched": "未匹配"})
    assert page["total"] == 1
    assert page["rows"][0]["siteId"] == "S2"

    map_rows = index_service.query_map_rows("t-tac", "tac")
    assert len(map_rows) == 2
    assert map_rows[1]["singularityDetails"]["dominantTac"] == "200"


def test_meta_uses_summary_without_result(index_db):
    _add_task(index_db, "t-meta", "tac", {"results": []}, {"totalCells": 9, "cellCount": 9})
    meta = index_service.get_task_meta("t-meta")
    assert meta["summary"] == {"totalCells": 9, "cellCount": 9}
    assert meta["rowsReady"] is False
    assert meta["rowCount"] == 0


def test_backfill_pending_builds_metadata_and_rows(index_db):
    result = _neighbor_result()
    _add_task(index_db, "t-old", "neighbor", result, None)

    assert index_service.backfill_pending(limit=5) == 1
    meta = index_service.get_task_meta("t-old")
    assert meta["rowsReady"] is True
    assert meta["rowCount"] == 3
    assert meta["summary"]["totalNeighbors"] == 3


def _neighbor_check_result():
    pair = {
        "checkType": "too_far", "checkTypeName": "过远邻区", "networkType": "LTE",
        "relationType": "LTE-LTE",
        "aSiteId": "S1", "aSiteName": "站点A", "aSectorId": "1", "aSectorName": "A", "aPci": 10,
        "aFrequency": 1850, "aCoverageType": "室外",
        "bSiteId": "S2", "bSiteName": "站点B", "bSectorId": "1", "bSectorName": "B", "bPci": 11,
        "bFrequency": 1850, "bCoverageType": "室外",
        "distanceM": 5100.0, "reason": "过远",
    }
    cell = {
        "checkType": "none", "checkTypeName": "无邻区", "networkType": "LTE",
        "aSiteId": "S3", "aSectorId": "1", "aSectorName": "C", "aPci": 12,
        "aFrequency": 1850, "aCoverageType": "室外",
        "neighborCount": 0, "reason": "无邻区",
    }
    return {
        "totalCells": 3,
        "summary": {"too_far": 1, "none": 1},
        "results": {"too_far": [pair], "none": [cell]},
    }


def test_neighbor_check_index_category_paging_and_search(index_db):
    result = _neighbor_check_result()
    _add_task(index_db, "t-nc", "neighbor_check", result,
              {"totalCells": 3, "cellCount": 3, "summary": result["summary"]})
    assert index_service.index_task_result("t-nc", "neighbor_check", result) == 2
    assert index_service.is_ready("t-nc") is True

    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="too_far")
    assert page["total"] == 1
    assert page["rows"][0]["aSectorName"] == "A"
    assert page["rows"][0]["distanceM"] == 5100.0

    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="none")
    assert page["total"] == 1
    assert page["rows"][0]["neighborCount"] == 0

    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="too_far", filters={"aSectorName": "A"})
    assert page["total"] == 1
    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="too_far", filters={"aSectorName": "C"})
    assert page["total"] == 0

    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="too_far", filters={"aCoverageType": "室外"})
    assert page["total"] == 1
    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="too_far", filters={"aCoverageType": "室分"})
    assert page["total"] == 0

    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="too_far", filters={"aSiteName": "站点A"})
    assert page["total"] == 1
    page = index_service.query_rows("t-nc", "neighbor_check", page=1, page_size=10,
                                    category="too_far", filters={"bSiteName": "站点B"})
    assert page["total"] == 1

    rows = list(index_service.iter_category_rows("t-nc", "too_far"))
    assert len(rows) == 1 and rows[0]["bSiteId"] == "S2"


@pytest.mark.asyncio
async def test_neighbor_check_export_from_index_streams_sheets(index_db, tmp_path, monkeypatch):
    from openpyxl import load_workbook

    from app.core.config import settings
    from app.services.export_service import export_neighbor_check_result

    result = _neighbor_check_result()
    _add_task(index_db, "t-ncx", "neighbor_check", result,
              {"totalCells": 3, "cellCount": 3, "summary": result["summary"]})
    index_service.index_task_result("t-ncx", "neighbor_check", result)
    monkeypatch.setattr(settings, "EXPORT_DIR", tmp_path)

    response = await export_neighbor_check_result("t-ncx", None, "xlsx")
    workbook = load_workbook(response.path)
    assert workbook.sheetnames == ["过远邻区", "无邻区"]
    headers = [c.value for c in workbook["过远邻区"][1]]
    assert "源小区名称" in headers and "目标小区名称" in headers
    assert workbook["过远邻区"].cell(row=2, column=headers.index("源小区名称") + 1).value == "A"

    response = await export_neighbor_check_result("t-ncx", None, "csv", "none")
    import csv as _csv
    with open(response.path, newline="", encoding="utf-8-sig") as handle:
        rows = list(_csv.DictReader(handle))
    assert len(rows) == 1 and rows[0]["小区名称"] == "C"


def test_index_drops_inline_result_when_sidecar_exists(index_db, tmp_path, monkeypatch):
    """旧任务建索引后清掉巨型 result_json，历史列表不再读整份结果。"""
    from app.core.config import settings
    from app.services.task_manager import task_manager

    monkeypatch.setattr(settings, "OUTPUT_DIR", tmp_path)
    result = _neighbor_check_result()
    _add_task(index_db, "t-drop", "neighbor_check", result,
              {"totalCells": 3, "cellCount": 3, "summary": result["summary"]})
    sidecar = task_manager._result_sidecar_path("t-drop")
    sidecar.parent.mkdir(parents=True, exist_ok=True)
    sidecar.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")

    assert index_service.index_task_result("t-drop", "neighbor_check", result) == 2
    db = index_db()
    try:
        inline = db.query(TaskResult.result_json).filter(
            TaskResult.task_id == "t-drop"
        ).scalar()
        assert inline is None
    finally:
        db.close()


def test_drop_inline_results_skips_tasks_without_sidecar(index_db, tmp_path, monkeypatch):
    """启动回填只清有 sidecar 兜底的已索引任务，绝不丢无备份结果。"""
    from app.core.config import settings
    from app.services.task_manager import task_manager

    monkeypatch.setattr(settings, "OUTPUT_DIR", tmp_path)
    result = _neighbor_check_result()
    summary = {"totalCells": 3, "cellCount": 3, "summary": result["summary"]}
    _add_task(index_db, "t-backed", "neighbor_check", result, summary)
    _add_task(index_db, "t-no-sidecar", "neighbor_check", result, summary)
    db = index_db()
    try:
        db.query(TaskResult).filter(TaskResult.task_id == "t-backed").update(
            {TaskResult.rows_ready: 1}, synchronize_session=False
        )
        db.query(TaskResult).filter(TaskResult.task_id == "t-no-sidecar").update(
            {TaskResult.rows_ready: 1}, synchronize_session=False
        )
        db.commit()
    finally:
        db.close()
    sidecar = task_manager._result_sidecar_path("t-backed")
    sidecar.parent.mkdir(parents=True, exist_ok=True)
    sidecar.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")

    assert index_service.drop_backed_up_inline_results() == 1
    db = index_db()
    try:
        values = dict(
            db.query(TaskResult.task_id, TaskResult.result_json).all()
        )
    finally:
        db.close()
    assert values["t-backed"] is None
    assert values["t-no-sidecar"] is not None


def test_neighbor_check_external_rule_search(index_db):
    """外部表规则此前不在索引列里，搜索框输入后无结果。"""
    row_4g = {
        "checkType": "external_mismatch", "networkType": "LTE",
        "rule": "4G到4G外部数据", "aSiteId": "S1", "aSectorName": "A",
        "field": "下行中心载频", "externalValue": "1867.5",
    }
    row_5g = {**row_4g, "rule": "5G到4G外部数据", "aSectorName": "B"}
    result = {"networkType": "LTE", "summary": {"external_mismatch": 2},
              "results": {"external_mismatch": [row_4g, row_5g]}}
    _add_task(index_db, "t-rule", "neighbor_check", result,
              {"totalCells": 1, "cellCount": 1, "networkType": "LTE",
               "summary": result["summary"]})
    index_service.index_task_result("t-rule", "neighbor_check", result)

    page = index_service.query_rows("t-rule", "neighbor_check",
                                    category="external_mismatch",
                                    filters={"rule": "4G到4G"})
    assert page["total"] == 1
    page = index_service.query_rows("t-rule", "neighbor_check",
                                    category="external_mismatch",
                                    filters={"rule": "5G到4G"})
    assert page["total"] == 0

    # LTE 任务默认也不返回 5G 来源的外部数据，摘要计数同步扣减
    page = index_service.query_rows("t-rule", "neighbor_check",
                                    category="external_mismatch")
    assert page["total"] == 1
    meta = index_service.get_task_meta("t-rule")
    assert meta["summary"]["summary"]["external_mismatch"] == 1
