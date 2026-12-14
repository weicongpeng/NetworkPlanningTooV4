"""邻区关系数据集导入：13 列表头映射、zip 解包、入库与组隔离。"""
import zipfile

import pytest

# 与 task_manager.export_result 的 NEIGHBOR 分支 13 列一致
CSV = (
    "关系类型,源基站ID,源小区ID,源小区名称,源频点,源PCI,"
    "目标基站ID,目标小区ID,目标小区名称,目标频点,目标PCI,邻区距离(km),方位角差\n"
    "NR-NR,7906315,1603,GO_N5_河源连平_陂头李坑RRU1,880,557,"
    "7906315,1604,GO_N5_河源连平_陂头李坑RRU2,880,558,0.0,45.5\n"
    "LTE-NR,123.0,10,CELL_A,1850,100,456.0,20,CELL_B,880,200,1.25,\n"
)


def _write_xlsm(path, csv_text):
    """造合法 OOXML 的 .xlsm（先存 xlsx 再改后缀，calamine/openpyxl 均可读）。"""
    from openpyxl import Workbook

    wb = Workbook()
    ws = wb.active
    for line in csv_text.strip().splitlines():
        ws.append(line.split(","))
    tmp = path.with_suffix(".xlsx")
    wb.save(tmp)
    tmp.replace(path)


class FakeUser:
    def __init__(self, city="河源", operator="移动", uid=1):
        self.id = uid
        self.city = city
        self.operator = operator
        self.is_admin = False


@pytest.fixture()
def neighbors_env(assistant_db):
    from app.models.database import User

    db = assistant_db["session"]()
    db.add(User(id=1, username="tester", password_hash="x", city="河源",
                operator="移动", can_assistant=True))
    db.commit()
    db.close()
    return assistant_db


def test_export_header_maps_to_all_required_fields(neighbors_env):
    from app.services.assistant.neighbor_ingest import map_neighbor_columns

    mapping, missing = map_neighbor_columns(CSV.splitlines()[0].split(","))
    assert missing == []
    assert mapping["source_cell_name"] == "源小区名称"
    assert mapping["target_cell_name"] == "目标小区名称"
    assert mapping["distance_km"] == "邻区距离(km)"
    assert mapping["bearing"] == "方位角差"


def test_ingest_neighbor_rows_from_single_file_zip(neighbors_env):
    from app.models.database import StationNeighborRow
    from app.services.assistant import ingest_service

    raw = neighbors_env["tmp"] / "neighbors.csv"
    raw.write_text(CSV, encoding="utf-8-sig")
    archive = neighbors_env["tmp"] / "neighbors.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.write(raw, arcname="邻区关系.csv")

    summary = ingest_service.ingest_file(
        str(archive), "neighbors.zip", 1, "河源", "移动", "station_neighbors")
    assert summary["fileType"] == "station_neighbors"
    assert summary["rowCount"] == 2
    assert summary["sourceCellCount"] == 2

    db = neighbors_env["session"]()
    try:
        rows = db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id == summary["id"]).all()
        assert len(rows) == 2
        by_source = {r.source_cell_name: r for r in rows}
        row = by_source["GO_N5_河源连平_陂头李坑RRU1"]
        assert row.source_site_id == "7906315"
        assert row.target_cell_name == "GO_N5_河源连平_陂头李坑RRU2"
        assert row.source_frequency == "880"  # 数值单元格不得变成 880.0
        assert row.relation_type == "NR-NR"
        assert row.distance_km == pytest.approx(0.0)
        assert row.bearing == pytest.approx(45.5)
        assert by_source["CELL_A"].source_site_id == "123"  # 123.0 → 123
        assert by_source["CELL_A"].bearing is None
        # 统一主键按 LTE 键落列（核查/查询按主键索引过滤的前提）
        assert by_source["CELL_A"].source_enb_id == "123"
        assert by_source["CELL_A"].target_enb_id == "456"
        assert row.source_enb_id == "7906315"
    finally:
        db.close()


def test_neighbor_reimport_retires_old_dataset_and_cleans_in_background(
        neighbors_env, monkeypatch):
    """同组重导邻区包：旧包立即失效但不同步删行，后台清理后再物理删。"""
    from app.models.database import StationNeighborRow, Workbook
    from app.services.assistant import ingest_service

    scheduled = []
    monkeypatch.setattr(ingest_service, "_schedule_row_cleanup", scheduled.append)
    source = neighbors_env["tmp"] / "4G邻区关系ITBBU.csv"
    source.write_text(CSV, encoding="utf-8-sig")
    first = ingest_service.ingest_file(
        str(source), "4G邻区关系ITBBU.csv", 1, "河源", "移动", "station_neighbors")
    source.write_text(CSV, encoding="utf-8-sig")
    second = ingest_service.ingest_file(
        str(source), "4G邻区关系ITBBU.csv", 1, "河源", "移动", "station_neighbors")

    db = neighbors_env["session"]()
    try:
        old = db.query(Workbook).filter(Workbook.id == first["id"]).first()
        assert old is not None and old.deleted_at
        assert db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id == first["id"]).count() == 2
        assert db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id == second["id"]).count() == 2
    finally:
        db.close()
    assert scheduled == [first["id"]]

    ingest_service.cleanup_workbook_rows(first["id"])
    db = neighbors_env["session"]()
    try:
        assert db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id == first["id"]).count() == 0
        assert db.query(Workbook).filter(Workbook.id == first["id"]).first() is None
    finally:
        db.close()


def test_missing_required_columns_is_explicit(neighbors_env):
    from app.services.assistant import ingest_service

    bad = neighbors_env["tmp"] / "bad.csv"
    bad.write_text("小区名,频点\nA1,880\n", encoding="utf-8")
    with pytest.raises(ValueError, match="邻区文件缺少必要列"):
        ingest_service.ingest_file(
            str(bad), "bad.csv", 1, "河源", "移动", "station_neighbors")


def test_zip_with_multiple_files_imports_all(neighbors_env):
    from app.models.database import StationNeighborRow
    from app.services.assistant import ingest_service

    second = CSV.replace("GO_N5_河源连平_陂头李坑RRU1", "SRC_2").replace(
        "GO_N5_河源连平_陂头李坑RRU2", "DST_2")
    archive = neighbors_env["tmp"] / "two.csv.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("a.csv", CSV)
        zf.writestr("b.csv", second)
        zf.writestr("__MACOSX/._a.csv", "junk")  # 系统文件必须忽略
        zf.writestr("~$temp.csv", "junk")

    summary = ingest_service.ingest_file(
        str(archive), "two.csv.zip", 1, "河源", "移动", "station_neighbors")
    assert summary["rowCount"] == 4
    assert summary["sourceCellCount"] == 4

    db = neighbors_env["session"]()
    try:
        rows = db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id == summary["id"]).all()
        assert len(rows) == 4
        assert {r.source_cell_name for r in rows} == {
            "GO_N5_河源连平_陂头李坑RRU1", "CELL_A", "SRC_2"}
    finally:
        db.close()


def test_neighbor_query_ignores_retired_workbook(neighbors_env, monkeypatch):
    """后台清理前，诊断查询也不能读已退役 workbook 的邻区行。"""
    from app.services.assistant import ingest_service, neighbor_query

    monkeypatch.setattr(ingest_service, "_schedule_row_cleanup", lambda _wid: None)
    source = neighbors_env["tmp"] / "4G邻区关系ITBBU.csv"
    source.write_text(CSV, encoding="utf-8-sig")
    ingest_service.ingest_file(
        str(source), "4G邻区关系ITBBU.csv", 1, "河源", "移动", "station_neighbors")
    source.write_text(
        CSV.replace("GO_N5_河源连平_陂头李坑RRU2", "DST_NEW"), encoding="utf-8-sig")
    ingest_service.ingest_file(
        str(source), "4G邻区关系ITBBU.csv", 1, "河源", "移动", "station_neighbors")

    result = neighbor_query.query_cell_neighbors(
        "GO_N5_河源连平_陂头李坑RRU1", FakeUser())
    assert result["available"] is True
    assert {row["target_cell_name"] for row in result["neighbors"]} == {"DST_NEW"}


def test_station_params_zip_imports_multiple_files(neighbors_env):
    from app.models.database import StationParamRow
    from app.services.assistant import ingest_service

    archive = neighbors_env["tmp"] / "params.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("a.csv", "小区名称,基站ID,功率\nA1,100,43\n")
        zf.writestr("b.csv", "小区名称,基站ID,功率\nA2,200,40\n")

    summary = ingest_service.ingest_file(
        str(archive), "params.zip", 1, "河源", "移动", "station_params")
    assert summary["rowCount"] == 2
    assert summary["fields"] == ["功率"]  # 既有口径：fields 只记录参数列

    db = neighbors_env["session"]()
    try:
        rows = db.query(StationParamRow).filter(
            StationParamRow.workbook_id == summary["id"]).all()
        assert {r.cell_name for r in rows} == {"A1", "A2"}
    finally:
        db.close()


def test_bad_zip_member_error_names_source_file(neighbors_env):
    from app.services.assistant import ingest_service

    archive = neighbors_env["tmp"] / "bad-member.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("good.csv", CSV)
        zf.writestr("bad.csv", "小区名,频点\nA1,880\n")
    with pytest.raises(ValueError, match="bad.csv.*邻区文件缺少必要列"):
        ingest_service.ingest_file(
            str(archive), "bad-member.zip", 1, "河源", "移动", "station_neighbors")


def test_other_dataset_types_still_require_single_zip_file(neighbors_env):
    from app.services.assistant import ingest_service

    archive = neighbors_env["tmp"] / "two-alarms.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("a.csv", CSV)
        zf.writestr("b.csv", CSV)
    with pytest.raises(ValueError, match="仅基站参数/邻区关系支持多文件"):
        ingest_service.ingest_file(
            str(archive), "two-alarms.zip", 1, "河源", "移动", "station_alarms")


def test_dataset_list_and_delete_are_group_scoped(neighbors_env):
    from app.services.assistant import ingest_service

    source = neighbors_env["tmp"] / "neighbors.csv"
    source.write_text(CSV, encoding="utf-8-sig")
    summary = ingest_service.ingest_file(
        str(source), "neighbors.csv", 1, "河源", "移动", "station_neighbors")

    same_group = ingest_service.list_datasets(FakeUser())
    other_group = ingest_service.list_datasets(FakeUser(city="深圳"))
    assert summary["id"] in {d["id"] for d in same_group}
    assert summary["id"] not in {d["id"] for d in other_group}
    assert ingest_service.delete_dataset(summary["id"], FakeUser(city="深圳")) is False
    assert ingest_service.delete_dataset(summary["id"], FakeUser()) is True


def test_neighbor_xlsm_file_is_imported(neighbors_env):
    from app.models.database import StationNeighborRow
    from app.services.assistant import ingest_service

    path = neighbors_env["tmp"] / "neighbors.xlsm"
    _write_xlsm(path, CSV)
    summary = ingest_service.ingest_file(
        str(path), "neighbors.xlsm", 1, "河源", "移动", "station_neighbors")
    assert summary["rowCount"] == 2

    db = neighbors_env["session"]()
    try:
        rows = db.query(StationNeighborRow).filter(
            StationNeighborRow.workbook_id == summary["id"]).all()
        assert {r.source_cell_name for r in rows} == {
            "GO_N5_河源连平_陂头李坑RRU1", "CELL_A"}
    finally:
        db.close()


def test_zip_with_xlsm_members_is_imported(neighbors_env):
    from app.services.assistant import ingest_service

    first = neighbors_env["tmp"] / "a.xlsm"
    second = neighbors_env["tmp"] / "b.xlsm"
    _write_xlsm(first, CSV)
    _write_xlsm(second, CSV.replace("GO_N5_河源连平_陂头李坑RRU1", "SRC_XL"))

    archive = neighbors_env["tmp"] / "xlsm-bundle.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.write(first, arcname="a.xlsm")
        zf.write(second, arcname="b.xlsm")

    summary = ingest_service.ingest_file(
        str(archive), "xlsm-bundle.zip", 1, "河源", "移动", "station_neighbors")
    assert summary["rowCount"] == 4


def test_station_params_xlsm_in_zip_is_imported(neighbors_env):
    from app.models.database import StationParamRow
    from app.services.assistant import ingest_service

    sheet = neighbors_env["tmp"] / "params.xlsm"
    _write_xlsm(sheet, "小区名称,基站ID,功率\nA1,100,43\nA2,200,40\n")
    archive = neighbors_env["tmp"] / "params-bundle.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.write(sheet, arcname="params.xlsm")

    summary = ingest_service.ingest_file(
        str(archive), "params-bundle.zip", 1, "河源", "移动", "station_params")
    assert summary["rowCount"] == 2

    db = neighbors_env["session"]()
    try:
        rows = db.query(StationParamRow).filter(
            StationParamRow.workbook_id == summary["id"]).all()
        assert {r.cell_name for r in rows} == {"A1", "A2"}
    finally:
        db.close()


def test_params_zip_skips_unrecognized_member(neighbors_env):
    """截图场景：zip 内 result.xlsx 缺小区名列，舍弃该文件但保留其余可识别数据。"""
    from app.models.database import StationParamRow
    from app.services.assistant import ingest_service

    bad = neighbors_env["tmp"] / "result.xlsx"
    _write_xlsm(bad, "指标,数值\n切换次数,5\n")
    archive = neighbors_env["tmp"] / "mixed.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.writestr("params.csv", "小区名称,基站ID,功率\nA1,100,43\n")
        zf.write(bad, arcname="result.xlsx")

    summary = ingest_service.ingest_file(
        str(archive), "mixed.zip", 1, "河源", "移动", "station_params")
    assert summary["rowCount"] == 1
    assert [s["name"] for s in summary["skippedFiles"]] == ["result.xlsx"]
    assert "未识别到" in summary["skippedFiles"][0]["reason"]

    db = neighbors_env["session"]()
    try:
        rows = db.query(StationParamRow).filter(
            StationParamRow.workbook_id == summary["id"]).all()
        assert [r.cell_name for r in rows] == ["A1"]
    finally:
        db.close()


def test_params_zip_all_unrecognized_returns_empty_success(neighbors_env):
    """整包都识别不了：返回 ready 空摘要，不抛错，也不在已导入列表留空数据集。"""
    from app.models.database import Workbook
    from app.services.assistant import ingest_service

    bad = neighbors_env["tmp"] / "result.xlsx"
    _write_xlsm(bad, "指标,数值\n切换次数,5\n")
    archive = neighbors_env["tmp"] / "all-bad.zip"
    with zipfile.ZipFile(archive, "w") as zf:
        zf.write(bad, arcname="result.xlsx")

    summary = ingest_service.ingest_file(
        str(archive), "all-bad.zip", 1, "河源", "移动", "station_params")
    assert summary["status"] == "ready"
    assert summary["noData"] is True
    assert summary["rowCount"] == 0
    assert summary["skippedFiles"][0]["name"] == "result.xlsx"

    db = neighbors_env["session"]()
    try:
        assert db.query(Workbook).filter(Workbook.name == "all-bad.zip").count() == 0
    finally:
        db.close()


def test_neighbor_prefix_validation():
    """只认三种固定前缀，按外层上传文件名判定。"""
    from app.services.assistant.ingest_service import _validate_neighbor_family

    assert _validate_neighbor_family(
        ["4G邻区关系ITBBU.zip"], "4G邻区关系ITBBU.zip") == ("LTE", "4G邻区关系ITBBU")
    assert _validate_neighbor_family(
        ["4G邻区关系SDR.zip"], "4G邻区关系SDR.zip") == ("LTE", "4G邻区关系SDR")
    assert _validate_neighbor_family(
        ["5G邻区关系.zip"], "5G邻区关系.zip") == ("NR", "5G邻区关系")
    assert _validate_neighbor_family(
        ["raw.zip"], "5G邻区关系-RANCM.zip") == ("NR", "5G邻区关系")
    with pytest.raises(ValueError, match="须以"):
        _validate_neighbor_family(["4G邻区关系1.zip"], "4G邻区关系1.zip")
    with pytest.raises(ValueError, match="须以"):
        _validate_neighbor_family(["neighbors.zip"], "neighbors.zip")


def test_neighbor_prune_keeps_latest_per_prefix(neighbors_env, monkeypatch):
    """同组按三种前缀各保留最新一份，不同前缀互不退役。"""
    import json

    from app.models.database import Workbook
    from app.services.assistant import ingest_service

    scheduled = []
    monkeypatch.setattr(ingest_service, "_schedule_row_cleanup", scheduled.append)
    db = neighbors_env["session"]()
    try:
        specs = (
            ("old-itbbu", "LTE", "4G邻区关系ITBBU", "2026-12-10T00:00:00"),
            ("new-itbbu", "LTE", "4G邻区关系ITBBU", "2026-12-12T00:00:00"),
            ("old-sdr", "LTE", "4G邻区关系SDR", "2026-12-10T00:00:00"),
            ("new-sdr", "LTE", "4G邻区关系SDR", "2026-12-12T00:00:00"),
            ("old-5g", "NR", "5G邻区关系", "2026-12-10T00:00:00"),
            ("new-5g", "NR", "5G邻区关系", "2026-12-12T00:00:00"),
        )
        for wid, family, prefix, created in specs:
            db.add(Workbook(id=wid, user_id=1, city="河源", operator="移动",
                            name=f"{prefix}-{wid}.zip", file_type="station_neighbors",
                            status="ready", created_at=created,
                            metadata_json=json.dumps({"neighborFamily": family,
                                                      "neighborPrefix": prefix})))
        db.commit()
    finally:
        db.close()

    ingest_service._prune_old_neighbor_datasets("new-itbbu")
    db = neighbors_env["session"]()
    try:
        state = {wid: db.query(Workbook).filter(Workbook.id == wid).first().deleted_at
                 for wid, _, _, _ in specs}
        assert state["old-itbbu"] is not None
        assert state["new-itbbu"] is None
        assert state["old-sdr"] is None
        assert state["new-sdr"] is None
        assert state["old-5g"] is None
        assert state["new-5g"] is None
    finally:
        db.close()
    assert scheduled == ["old-itbbu"]


def test_other_types_still_fail_on_unrecognized_table(neighbors_env):
    from app.services.assistant import ingest_service

    bad = neighbors_env["tmp"] / "result.xlsx"
    _write_xlsm(bad, "指标,数值\n切换次数,5\n")
    with pytest.raises(ValueError, match="未识别到「小区名」列"):
        ingest_service.ingest_file(
            str(bad), "result.xlsx", 1, "河源", "移动", "station_metrics")
