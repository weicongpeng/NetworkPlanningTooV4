"""网管邻区查询：按名/主键匹配、外部标记、反向计数、无数据回退口径。"""
import pytest

from app.models.database import Sector, Site, StationNeighborRow, User, Workbook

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
                    name="邻区.xlsx", file_type="station_neighbors", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.add(Workbook(id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                    name="工参.xlsx", file_type="full_params", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.commit()
    site = Site(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                site_id="541028", name="站点A", longitude=114.0, latitude=23.0,
                network_type="LTE")
    db.add(site)
    db.commit()
    db.add(Sector(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site.id, sector_id="541028_16", name="小区A",
                  longitude=114.0, latitude=23.0))
    db.commit()
    db.close()
    return assistant_db


def _nbr(env, **kw):
    db = env["session"]()
    base = dict(workbook_id="wb-nbr", user_id=1, city=CITY, operator=OPERATOR,
                relation_type="LTE-LTE", relation_sheet="EUtranRelation",
                created_at="2026-12-10T00:00:00")
    db.add(StationNeighborRow(**{**base, **kw}))
    db.commit()
    db.close()


def test_no_data_unavailable(env):
    from app.services.assistant import neighbor_query
    res = neighbor_query.query_cell_neighbors("小区A", FakeUser())
    assert res["available"] is False


def test_match_by_name(env):
    from app.services.assistant import neighbor_query
    _nbr(env, source_cell_name="小区A", source_enb_id="541028", source_cell_id="16",
         target_cell_name="小区B", target_enb_id="541341", target_cell_id="16")
    res = neighbor_query.query_cell_neighbors("小区A", FakeUser())
    assert res["available"] and res["found"]
    assert res["matched_by"] == "cell_name"
    assert res["count"] == 1
    assert res["neighbors"][0]["target_cell_name"] == "小区B"


def test_match_by_lte_key_when_name_missing(env):
    """RANCM 邻区入库时源小区名可能未回填（工参后导入），按主键回退命中。"""
    from app.services.assistant import neighbor_query
    _nbr(env, source_cell_name=None, source_enb_id="541028", source_cell_id="16",
         target_cell_name=None, target_enb_id="541341", target_cell_id="16",
         is_external=1)
    res = neighbor_query.query_cell_neighbors("小区A", FakeUser())
    assert res["found"]
    assert res["matched_by"] == "lte_key"
    assert res["external_count"] == 1
    assert res["neighbors"][0]["is_external"] is True


def test_reverse_count(env):
    from app.services.assistant import neighbor_query
    _nbr(env, source_cell_name="小区X", source_enb_id="999", source_cell_id="1",
         target_cell_name="小区A", target_enb_id="541028", target_cell_id="16")
    res = neighbor_query.query_cell_neighbors("小区A", FakeUser())
    assert res["found"] is False  # 无作为源的配置
    assert res["reverse_count"] == 1
    assert "漏配" in res["note"]


def test_group_isolation(env):
    from app.services.assistant import neighbor_query
    _nbr(env, source_cell_name="小区A", source_enb_id="541028", source_cell_id="16",
         target_cell_name="小区B", target_enb_id="541341", target_cell_id="16")
    res = neighbor_query.query_cell_neighbors("小区A", FakeUser(city="深圳"))
    assert res["available"] is False


def test_diagnosis_slot_uses_nms_neighbors(env):
    """诊断邻区槽位：有网管邻区时 source=nms，报告行含关系类型与主键。"""
    from app.services.assistant.diagnosis import collector, report_schema
    _nbr(env, source_cell_name="小区A", source_enb_id="541028", source_cell_id="16",
         target_cell_name="小区B", target_enb_id="541341", target_cell_id="16")
    collected = collector.collect("小区A", "LTE", user=FakeUser())
    assert collected["neighbors"].get("source") == "nms"
    slot = report_schema._neighbors(collected)
    assert slot["found"] and slot["source"] == "nms"
    assert slot["rows"][0]["relation_type"] == "LTE-LTE"
    assert slot["rows"][0]["target_key"] == "541341_16"


def test_diagnosis_slot_falls_back_to_geo(env):
    """无邻区数据：回退地理最近邻并显式标注 source=geo。"""
    from app.services.assistant.diagnosis import collector, report_schema
    collected = collector.collect("小区A", "LTE", user=FakeUser())
    assert collected["neighbors"].get("source") == "geo"
    slot = report_schema._neighbors(collected)
    assert slot.get("source") == "geo"
    assert "非网管邻区" in slot.get("note", "")
