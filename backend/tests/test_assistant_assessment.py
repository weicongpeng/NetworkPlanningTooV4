"""根因评估槽位：小区画像（工参归一、可信度、共享属性、场景画像、功率余量）。"""
import json

import pytest

from app.models.database import Sector, Site, User, Workbook

CITY, OPERATOR = "河源", "电信"
CELL = "N1"
# 纬度 1 度约 111.32km：周边站放在正北方向，距离分别为 250/400/600/900m
_M_PER_DEG_LAT = 111320.0


class FakeUser:
    def __init__(self, city=CITY, operator=OPERATOR, uid=1):
        self.id, self.username, self.city, self.operator = uid, "tester", city, operator
        self.is_admin = False


def _sector(site, name, *, mnc="11", pci=100, lon=114.0, lat=None, azimuth=0.0, **overrides):
    fields = dict(
        workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR, site_id_fk=site.id,
        sector_id=f"{site.site_id}_{mnc}", name=name, longitude=lon,
        latitude=site.latitude if lat is None else lat,
        azimuth=azimuth, height=20.0, pci=pci, tac=7905, frequency=3408.96,
        cell_cover_type=1, is_shared="是", operator_name="电信", first_group="电信中兴",
        mcc="460", mnc=mnc, dl_bandwidth="100", rs_power=400.0, max_tx_power=460.0,
        actual_tx_power=432.0, aau_channels=64)
    return Sector(**{**fields, **overrides})


def _site(db, site_id, lat=23.0, network="NR", city=CITY):
    site = Site(workbook_id="w1", user_id=1, city=city, operator=OPERATOR, site_id=site_id,
                name=f"站点{site_id}", longitude=114.0, latitude=lat, network_type=network)
    db.add(site)
    db.flush()
    return site


@pytest.fixture()
def profile_db(assistant_db):
    """目标小区是共享 NR 小区（电信/联通两条 PLMN 行），周边有共站的联通小区与 4 个异站点。"""
    db = assistant_db["session"]()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY, operator=OPERATOR,
                can_assistant=True))
    db.add(Workbook(id="w1", user_id=1, city=CITY, operator=OPERATOR, name="工参.xlsx",
                    file_type="full_params", status="ready", created_at="2026-12-18T17:52:39"))
    db.add(Workbook(id="w2", user_id=1, city="梅州", operator=OPERATOR, name="梅州工参.xlsx",
                    file_type="full_params", status="ready", created_at="2026-12-18T17:52:39"))
    db.add(Workbook(id="wm", user_id=1, city=CITY, operator=OPERATOR, name="指标.xlsx",
                    file_type="station_metrics", status="ready", created_at="2026-12-17T08:31:21",
                    metadata_json=json.dumps(
                        {"timeRange": ["2026-12-11T00:00:00", "2026-12-16T23:00:00"]})))
    db.commit()

    target = _site(db, "S1")
    for mnc in ("11", "01"):
        db.add(_sector(target, CELL, mnc=mnc))
    # 共站（约 22m）的联通小区
    db.add(_sector(_site(db, "S2", lat=23.0 + 22 / _M_PER_DEG_LAT), "L1",
                   operator_name="联通", first_group="联通爱立信", is_shared="否", pci=7))
    for index, meters in enumerate((250, 400, 600, 900), start=3):
        db.add(_sector(_site(db, f"S{index}", lat=23.0 + meters / _M_PER_DEG_LAT), f"NB{index}",
                       is_shared="否", pci=200 + index))
    db.commit()
    db.close()
    return assistant_db


def _build(profile_db, cell=CELL, network="NR", user=None, neighbors=None, window_end="2026-12-20"):
    from app.services.assistant.diagnosis import cell_profile

    return cell_profile.build(cell, network, user or FakeUser(), neighbors=neighbors,
                              window_end=window_end)


def test_shared_nr_cell_merges_plmn_rows(profile_db):
    profile = _build(profile_db)
    assert profile["found"] is True
    sharing = profile["sharing"]
    assert sharing["mode"] == "shared_carrier"
    assert sharing["plmns"] == ["460-01", "460-11"]
    assert sharing["operators"] == ["电信"]
    assert sharing["is_boundary"] is False
    # 22m 内的联通小区视为共站；是否共天馈无数据，只能列为缺口
    assert sharing["co_site_operators"] == ["联通"]
    assert profile["profile"]["rows"] == 2
    assert profile["profile"]["pci"] == 100


def test_scene_spacing_and_power(profile_db):
    profile = _build(profile_db)
    scene = profile["scene"]
    # 最近 4 个其他物理点：250/400/600/900m，均值约 538m → 城区档
    assert scene["avg_site_spacing_m"] == pytest.approx(538, abs=2)
    assert scene["spacing_band"] == "urban"
    assert scene["cover_type"] == "macro"
    assert scene["bandwidth"] == "100"
    power = profile["power"]
    # 5G 工参单位 0.1dBm：400 → 40.0dBm；余量 = 最大 − 实际
    assert power["unit"] == "dBm"
    assert power["rs_power"] == 40.0 and power["max_tx_power"] == 46.0
    assert power["actual_tx_power"] == 43.2
    assert power["headroom"] == pytest.approx(2.8)
    assert power["headroom_available"] is True
    assert power["aau_channels"] == 64


def test_data_gaps_for_shared_cosite_cell(profile_db):
    codes = {gap["code"] for gap in _build(profile_db)["data_gaps"]}
    assert {"kpi_by_plmn", "co_antenna", "downtilt"} <= codes
    assert "power_fields" not in codes


def test_confidence_high_without_workparam_issues(profile_db):
    profile = _build(profile_db)
    assert profile["workparam_checks"] == []
    assert profile["confidence"] == "high"


def test_workparam_imported_after_kpi_window_is_flagged(profile_db):
    """工参 12-18 导入、指标 12-16 结束：提示版本可能不一致，可信度降为中。"""
    profile = _build(profile_db, window_end="2026-12-16")
    checks = {check["check"]: check for check in profile["workparam_checks"]}
    assert "工参版本与指标周期不一致" in checks
    assert profile["confidence"] == "medium"


def test_conflicting_records_lower_confidence(profile_db):
    db = profile_db["session"]()
    site = db.query(Site).filter_by(site_id="S1").one()
    db.add(_sector(site, CELL, mnc="01", pci=101))
    db.commit()
    db.close()
    profile = _build(profile_db)
    conflict = next(c for c in profile["workparam_checks"] if c["check"] == "同名工参记录冲突")
    assert "PCI" in conflict["message"] and conflict["level"] == "error"
    assert profile["confidence"] == "low"


def test_zero_coordinates_count_as_missing(profile_db):
    db = profile_db["session"]()
    db.add(_sector(_site(db, "SZ", lat=23.5), "ZERO", lon=0.0, lat=0.0, is_shared="否"))
    db.commit()
    db.close()
    profile = _build(profile_db, cell="ZERO")
    assert any(c["check"] == "坐标缺失" and c["level"] == "error"
               for c in profile["workparam_checks"])
    assert profile["scene"]["avg_site_spacing_m"] is None
    assert profile["confidence"] == "low"


def test_lte_power_keeps_dbm_and_port_config_text(profile_db):
    db = profile_db["session"]()
    db.add(_sector(_site(db, "SL", network="LTE", lat=23.3), "LTE1", is_shared="否",
                   frequency=1825.0, dl_bandwidth="20M", tx_antenna_ports="1;0;0;1",
                   rs_power=15.2, max_tx_power=49.0, actual_tx_power=48.9, aau_channels=None))
    db.commit()
    db.close()
    power = _build(profile_db, cell="LTE1", network="LTE")["power"]
    assert power["rs_power"] == 15.2 and power["max_tx_power"] == 49.0
    assert power["headroom"] == pytest.approx(0.1)
    assert power["tx_antenna_ports"] == "1;0;0;1"
    assert power["aau_channels"] is None


def test_cross_operator_neighbors_mark_boundary(profile_db):
    neighbors = {"source": "nms", "neighbors": [
        {"source_mnc": "11", "target_mnc": "01"},
        {"source_mnc": "01", "target_mnc": "1"},     # 01 与 1 是同一 MNC
        {"source_mnc": "11", "target_mnc": "11"},
        {"source_mnc": None, "target_mnc": "01"},    # 缺 PLMN 的邻区关系不计
    ]}
    sharing = _build(profile_db, neighbors=neighbors)["sharing"]
    assert sharing["is_boundary"] is True
    assert sharing["cross_operator_neighbors"] == 1


def test_rows_of_other_groups_are_ignored(profile_db):
    db = profile_db["session"]()
    db.add(_sector(_site(db, "OTHER", city="梅州"), CELL, pci=999,
                   city="梅州", workbook_id="w2"))
    db.commit()
    db.close()
    profile = _build(profile_db)
    assert profile["profile"]["rows"] == 2
    assert profile["profile"]["pci"] == 100


def test_bearing_mismatch_is_reported_for_macro_cell(profile_db):
    """方位角朝南（180°），最近的异站小区在正北 250m：偏差超过 90°。"""
    db = profile_db["session"]()
    db.add(_sector(_site(db, "SB", lat=23.6), "SOUTH", azimuth=180.0, is_shared="否"))
    # 正北 250m 的异站小区
    db.add(_sector(_site(db, "SBN", lat=23.6 + 250 / _M_PER_DEG_LAT), "NORTH", is_shared="否"))
    db.commit()
    db.close()
    profile = _build(profile_db, cell="SOUTH")
    check = next(c for c in profile["workparam_checks"] if c["check"] == "方位角与最近邻方向偏差过大")
    assert "疑似方位角与规划不一致" in check["message"]


def test_indoor_cell_skips_bearing_check_and_band(profile_db):
    db = profile_db["session"]()
    db.add(_sector(_site(db, "SI", lat=23.7), "INDOOR", azimuth=180.0, cell_cover_type=4,
                   is_shared="否"))
    db.commit()
    db.close()
    profile = _build(profile_db, cell="INDOOR")
    assert profile["scene"]["spacing_band"] == "indoor"
    assert all(c["check"] != "方位角与最近邻方向偏差过大"
               for c in profile["workparam_checks"])


def test_missing_cell_is_low_confidence(profile_db):
    profile = _build(profile_db, cell="不存在的小区")
    assert profile["found"] is False
    assert profile["confidence"] == "low"
    assert profile["data_gaps"][0]["code"] == "workparams"


def test_report_exposes_assessment_slot(profile_db):
    from app.services.assistant.diagnosis import service

    report = service.build_report(CELL, user=FakeUser(), use_llm=False, persist=False)
    assert report["ok"], report
    assessment = report["assessment"]
    assert assessment["found"] is True
    assert assessment["sharing"]["mode"] == "shared_carrier"
    assert assessment["scene"]["spacing_band"] == "urban"
    assert report["report_id"] is None
