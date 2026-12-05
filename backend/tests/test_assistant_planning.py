"""诊断规划参数核查（PCI 复用距离/模值 + TAC 几何插花）单测。"""
import pytest

from app.models.database import Sector, Site, User
from app.services.assistant.diagnosis import planning

CITY, OPERATOR = "河源", "电信"
CENTER_LON, CENTER_LAT = 114.0, 23.0


class FakeUser:
    def __init__(self, city=CITY, operator=OPERATOR, uid=1):
        self.id, self.username, self.city, self.operator = uid, "tester", city, operator
        self.is_admin = False


@pytest.fixture()
def plan_db(assistant_db):
    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY, operator=OPERATOR,
                can_assistant=True))
    db.commit()
    db.close()
    return assistant_db


def _add_cell(db, *, cell, site_code, pci, tac, frequency=1800.0,
              dlon=0.0, dlat=0.0, azimuth=0.0, cover_type=1, net="LTE"):
    """在中心点附近加一个站点+扇区（dlon/dlat 为经纬度偏移）。"""
    site = Site(workbook_id="w", user_id=1, city=CITY, operator=OPERATOR, site_id=site_code,
                name=f"站点{site_code}", longitude=CENTER_LON + dlon,
                latitude=CENTER_LAT + dlat, network_type=net)
    db.add(site)
    db.commit()
    db.add(Sector(workbook_id="w", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site.id, sector_id=f"sec-{cell}", name=cell,
                  longitude=CENTER_LON + dlon, latitude=CENTER_LAT + dlat,
                  azimuth=azimuth, pci=pci, tac=tac, frequency=frequency,
                  cell_cover_type=cover_type))
    db.commit()
    return site.id


def test_pci_reuse_distance_conflict(plan_db):
    db = plan_db["session"]()
    _add_cell(db, cell="T1", site_code="S1", pci=100, tac=1)
    # 同频同 PCI、相距约 445m（< 2km 门限）→ 复用距离冲突
    _add_cell(db, cell="N1", site_code="S2", pci=100, tac=2, dlat=0.004)
    db.close()

    r = planning.check_planning("T1", "LTE", FakeUser())
    assert r["found"] is True
    pci = r["pci"]
    assert pci["status"] == "hit"
    reuse = [c for c in pci["conflicts"] if c["check_type"] == "reuse_distance"]
    assert len(reuse) == 1
    assert reuse[0]["cell_name"] == "N1"
    assert reuse[0]["distance_m"] <= pci["reuse_gate_m"]


def test_pci_clean_when_different_pci(plan_db):
    db = plan_db["session"]()
    _add_cell(db, cell="T2", site_code="S1", pci=100, tac=1)
    # 同频但 PCI 不同、模 3 也不同（100 mod3=1，101 mod3=2）→ 无冲突
    _add_cell(db, cell="N2", site_code="S2", pci=101, tac=1, dlat=0.004)
    db.close()

    r = planning.check_planning("T2", "LTE", FakeUser())
    assert r["pci"]["status"] == "ok"
    assert r["pci"]["conflicts"] == []


def test_duplicate_sector_not_self_conflict(plan_db):
    """同名同坐标同 PCI 的重复导入行不得被当成 0m 复用冲突。"""
    db = plan_db["session"]()
    site_a = _add_cell(db, cell="DUP", site_code="S1", pci=200, tac=1)
    # 同站再来一条完全相同的扇区（重复导入）
    db.add(Sector(workbook_id="w", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site_a, sector_id="sec-DUP-2", name="DUP",
                  longitude=CENTER_LON, latitude=CENTER_LAT,
                  azimuth=0.0, pci=200, tac=1, frequency=1800.0, cell_cover_type=1))
    db.commit()
    db.close()

    r = planning.check_planning("DUP", "LTE", FakeUser())
    assert r["found"] is True
    assert r["pci"]["status"] == "ok"
    assert r["pci"]["conflicts"] == []
    # 去重后周边不应包含目标自身
    assert r["nearby_count"] == 0


def test_tac_singularity_detected(plan_db):
    db = plan_db["session"]()
    _add_cell(db, cell="TAC-T", site_code="S0", pci=10, tac=100)
    # 1km 内 3 个邻区均为异 TAC（主流 200），目标 TAC=100 占少数 → 插花
    for i, dlat in enumerate((0.003, -0.003, 0.003), start=1):
        _add_cell(db, cell=f"TAC-N{i}", site_code=f"SN{i}", pci=20 + i, tac=200,
                  dlon=0.003 if i != 2 else -0.003, dlat=dlat)
    db.close()

    r = planning.check_planning("TAC-T", "LTE", FakeUser())
    tac = r["tac"]
    assert tac["mode"] == "geometric"
    assert tac["status"] == "hit"
    assert tac["is_singularity"] is True
    assert tac["dominant_tac"] == 200
    assert tac["target_tac"] == 100


def test_tac_normal_when_majority_matches(plan_db):
    db = plan_db["session"]()
    _add_cell(db, cell="TAC-OK", site_code="S0", pci=30, tac=300)
    for i, dlat in enumerate((0.003, -0.003, 0.003), start=1):
        _add_cell(db, cell=f"OK-N{i}", site_code=f"SO{i}", pci=40 + i, tac=300,
                  dlon=0.003 if i != 2 else -0.003, dlat=dlat)
    db.close()

    r = planning.check_planning("TAC-OK", "LTE", FakeUser())
    tac = r["tac"]
    assert tac["status"] == "ok"
    assert tac["is_singularity"] is False
    assert tac["dominant_tac"] == 300


def test_missing_cell_returns_insufficient(plan_db):
    db = plan_db["session"]()
    _add_cell(db, cell="EXIST", site_code="S1", pci=100, tac=1)
    db.close()

    r = planning.check_planning("GHOST", "LTE", FakeUser())
    assert r["found"] is False
    assert r["pci"]["status"] == "insufficient"
    assert r["tac"]["status"] == "insufficient"


def test_missing_pci_returns_insufficient(plan_db):
    db = plan_db["session"]()
    _add_cell(db, cell="NOPCI", site_code="S1", pci=None, tac=1)
    db.close()

    r = planning.check_planning("NOPCI", "LTE", FakeUser())
    assert r["found"] is True
    assert r["pci"]["status"] == "insufficient"


def test_configurable_reuse_gate_changes_conflict(plan_db, monkeypatch):
    """规则配置里的宏站复用门限实时影响复用距离核查结果。"""
    from app.services.assistant import planning_config

    db = plan_db["session"]()
    _add_cell(db, cell="GT", site_code="S1", pci=100, tac=1)
    # 同频同 PCI、相距约 445m
    _add_cell(db, cell="GN", site_code="S2", pci=100, tac=2, dlat=0.004)
    db.close()
    monkeypatch.setattr(planning_config, "_cache", {"mtime": -1.0, "data": {}})

    # 默认门限 1000m：445m 命中复用距离冲突
    default_r = planning.check_planning("GT", "LTE", FakeUser())
    assert default_r["pci"]["reuse_gate_m"] == 1000
    assert any(c["check_type"] == "reuse_distance"
               for c in default_r["pci"]["conflicts"])

    # 把门限收紧到 200m：同一对小区不再构成复用距离冲突
    planning_config.update_config({"pci_reuse_distance_macro_m": 200})
    monkeypatch.setattr(planning_config, "_cache", {"mtime": -1.0, "data": {}})
    tight_r = planning.check_planning("GT", "LTE", FakeUser())
    try:
        assert tight_r["pci"]["reuse_gate_m"] == 200
        assert not any(c["check_type"] == "reuse_distance"
                       for c in tight_r["pci"]["conflicts"])
    finally:
        planning_config.reset_config()
