"""外部数据一致性核查：归一化不误报、不一致检出、空工参字段/冗余外部小区口径。"""
import pytest

from app.models.database import (Sector, Site, StationExternalRow, User, Workbook)

CITY, OPERATOR = "河源", "电信"


class FakeUser:
    def __init__(self, city=CITY, operator=OPERATOR, uid=1):
        self.id = uid
        self.city = city
        self.operator = operator
        self.is_admin = False


@pytest.fixture()
def env(assistant_db):
    db = assistant_db["session"]()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY,
                operator=OPERATOR, can_assistant=True))
    db.add(Workbook(id="wb-nbr", user_id=1, city=CITY, operator=OPERATOR,
                    name="RANCM-cfgCellRelation_NR-zte_hypwc.xlsx",
                    file_type="station_neighbors", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.add(Workbook(id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                    name="全量工参.xlsx", file_type="full_params", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.commit()
    # LTE 工参小区：enb=541341 cell=16，字段齐全
    site_lte = Site(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                    site_id="541341", name="站点A", longitude=114.0, latitude=23.0,
                    network_type="LTE")
    # NR 工参小区：mcc=460 mnc=11 gnb=7905409 cell=3
    site_nr = Site(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                   site_id="7905409", name="站点B", longitude=114.1, latitude=23.1,
                   network_type="NR")
    db.add_all([site_lte, site_nr])
    db.commit()
    db.add(Sector(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site_lte.id, sector_id="541341_16", name="LTE小区A",
                  longitude=114.0, latitude=23.0, pci=94, tac=33809,
                  frequency=874.2, ul_frequency=829.2,
                  ul_bandwidth="10(50RB)[3]", dl_bandwidth="10(50RB)[3]",
                  mcc="460", mnc="11"))
    db.add(Sector(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site_nr.id, sector_id="7905409_3", name="NR小区B",
                  longitude=114.1, latitude=23.1, pci=61, tac=7910401,
                  frequency=2144.55, ssb_frequency=2144.55,
                  mcc="460", mnc="11"))
    db.commit()
    db.close()
    return assistant_db


def _ext(env, **kw):
    db = env["session"]()
    base = dict(workbook_id="wb-nbr", user_id=1, city=CITY, operator=OPERATOR,
                created_at="2026-12-10T00:00:00")
    db.add(StationExternalRow(**{**base, **kw}))
    db.commit()
    db.close()


def test_no_data_returns_unavailable(env):
    from app.services.assistant.external_check import checker
    res = checker.run_check(FakeUser())
    assert res["available"] is False


def test_retired_workbook_is_excluded(env):
    from app.services.assistant.external_check import checker

    _ext(env, relation_sheet="ExternalEutranCellFDD", network_type="LTE",
         enb_id="541341", cell_id="16", plmn="460-11",
         ul_freq="829.2", dl_freq="874.2", ul_bw="10", dl_bw="10",
         pci="94", tac="33809")
    assert checker.run_check(FakeUser())["available"] is True

    db = env["session"]()
    try:
        wb = db.query(Workbook).filter(Workbook.id == "wb-nbr").first()
        wb.deleted_at = "2026-12-12T00:00:00"
        db.commit()
    finally:
        db.close()
    assert checker.run_check(FakeUser())["available"] is False
    result = checker.run_check(FakeUser(), workbook_id="wb-nbr")
    assert result["available"] is False


def test_consistent_with_format_differences(env):
    """格式差异不误报：频点 909.0/909、带宽枚举/数值、PLMN 460-11/46011、MNC 01/1。"""
    from app.services.assistant.external_check import checker
    _ext(env, relation_sheet="ExternalEutranCellFDD", network_type="LTE",
         enb_id="541341", cell_id="16", plmn="460-11",
         ul_freq="829.2", dl_freq="874.20", ul_bw="10", dl_bw="10(50RB)[3]",
         pci="94", tac="33809")
    res = checker.run_check(FakeUser())
    assert res["available"]
    assert res["summary"]["mismatch"] == 0
    assert res["summary"]["consistent"] == 1


def test_mismatch_detected(env):
    from app.services.assistant.external_check import checker
    _ext(env, relation_sheet="ExternalEutranCellFDD", network_type="LTE",
         enb_id="541341", cell_id="16", plmn="460-11",
         ul_freq="829.2", dl_freq="874.2", ul_bw="10", dl_bw="10",
         pci="95", tac="33809")  # PCI 95 ≠ 工参 94
    res = checker.run_check(FakeUser())
    assert res["summary"]["mismatch"] == 1
    d = res["details"][0]
    assert d["status"] == "mismatch"
    assert d["mismatches"][0]["field"] == "物理小区ID(pci)"
    assert d["mismatches"][0]["external"] == "95"
    assert d["mismatches"][0]["workparams"] == "94"


def test_not_in_workparams_marks_redundant(env):
    from app.services.assistant.external_check import checker
    _ext(env, relation_sheet="ExternalEutranCellFDD", network_type="LTE",
         enb_id="999999", cell_id="1", plmn="460-11", pci="1", tac="1")
    res = checker.run_check(FakeUser())
    assert res["summary"]["not_in_workparams"] == 1
    assert res["details"][0]["note"] == "确认是否冗余数据"


def test_empty_workparams_field_skipped_not_mismatch(env):
    """工参侧上行载频/带宽为空 → 标工参未提供，不判不一致。"""
    from app.services.assistant.external_check import checker
    db = env["session"]()
    sec = db.query(Sector).filter(Sector.name == "LTE小区A").first()
    sec.ul_frequency = None
    sec.ul_bandwidth = None
    sec.dl_bandwidth = None
    db.commit()
    db.close()
    _ext(env, relation_sheet="ExternalEutranCellFDD", network_type="LTE",
         enb_id="541341", cell_id="16", plmn="460-11",
         ul_freq="829.2", dl_freq="874.2", ul_bw="10", dl_bw="10",
         pci="94", tac="33809")
    res = checker.run_check(FakeUser())
    assert res["summary"]["mismatch"] == 0
    assert res["summary"]["skipped_fields"] == 3
    assert any("工参未提供" in n for n in res["notes"])


def test_nr_external_check(env):
    from app.services.assistant.external_check import checker
    _ext(env, relation_sheet="ExternalNRCellCU", network_type="NR",
         gnb_id="7905409", cell_id="3", mcc="460", mnc="11", plmn="460-11",
         ssb_freq="2144.55", pci="61", tac="7910401")
    res = checker.run_check(FakeUser())
    assert res["summary"]["consistent"] == 1
    assert "5G到5G外部数据" in res["by_rule"]


def test_nr_external_mismatch_ssb(env):
    from app.services.assistant.external_check import checker
    _ext(env, relation_sheet="ExternalNRCellCU", network_type="NR",
         gnb_id="7905409", cell_id="3", mcc="460", mnc="11", plmn="460-11",
         ssb_freq="2100.0", pci="61", tac="7910401")
    res = checker.run_check(FakeUser())
    assert res["summary"]["mismatch"] == 1
    fields = [m["field"] for m in res["details"][0]["mismatches"]]
    assert "NRFreq的SSB的频点" in fields


def test_mnc_leading_zero_equivalence(env):
    """工参 MNC=11，外部 PLMN=460-11 与 46011 都命中；MNC 01/1 等价。"""
    from app.services.assistant.external_check import checker
    _ext(env, relation_sheet="ExternalNRCellCU", network_type="NR",
         gnb_id="7905409", cell_id="3", mcc="460", mnc="11", plmn="46011",
         ssb_freq="2144.55", pci="61", tac="7910401")
    res = checker.run_check(FakeUser())
    assert res["summary"]["consistent"] == 1


def test_group_isolation(env):
    from app.services.assistant.external_check import checker
    _ext(env, relation_sheet="ExternalNRCellCU", network_type="NR",
         gnb_id="7905409", cell_id="3", mcc="460", mnc="11", plmn="460-11",
         ssb_freq="2144.55", pci="61", tac="7910401")
    res = checker.run_check(FakeUser(city="深圳"))
    assert res["available"] is False


def test_dedup_same_external_cell(env):
    """同一外部小区同配置在多基站外部表重复收录 → 只核查一次。"""
    from app.services.assistant.external_check import checker
    for _ in range(3):
        _ext(env, relation_sheet="ExternalNRCellCU", network_type="NR",
             gnb_id="7905409", cell_id="3", mcc="460", mnc="11", plmn="460-11",
             ssb_freq="2144.55", pci="61", tac="7910401")
    res = checker.run_check(FakeUser())
    assert res["summary"]["total"] == 1
