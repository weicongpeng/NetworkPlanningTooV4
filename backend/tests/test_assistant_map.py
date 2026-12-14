"""诊断迷你地图周边扇区接口 find_nearby_sectors_map 单测。"""
import pytest

from app.models.database import Sector, Site, User
from app.services.assistant import query_service

CITY, OPERATOR = "河源", "电信"
CENTER_LON, CENTER_LAT = 114.0, 23.0


class FakeUser:
    def __init__(self, city=CITY, operator=OPERATOR, uid=1):
        self.id, self.username, self.city, self.operator = uid, "tester", city, operator
        self.is_admin = False


@pytest.fixture()
def map_db(assistant_db):
    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY, operator=OPERATOR,
                can_assistant=True))
    db.commit()
    db.close()
    return assistant_db


def _add_sector(db, *, cell, site_code, pci, tac, frequency, net,
                dlon=0.0, dlat=0.0, azimuth=0.0):
    site = Site(workbook_id="w", user_id=1, city=CITY, operator=OPERATOR, site_id=site_code,
                name=f"站点{site_code}", longitude=CENTER_LON + dlon,
                latitude=CENTER_LAT + dlat, network_type=net)
    db.add(site)
    db.commit()
    db.add(Sector(workbook_id="w", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site.id, sector_id=f"sec-{cell}", name=cell,
                  longitude=CENTER_LON + dlon, latitude=CENTER_LAT + dlat,
                  azimuth=azimuth, pci=pci, tac=tac, frequency=frequency,
                  cell_cover_type=1))
    db.commit()
    return site.id


def test_map_returns_deduped_sectors_with_target_and_net_types(map_db):
    db = map_db["session"]()
    # 目标 LTE 小区
    target_site = _add_sector(db, cell="MAP-T", site_code="S0", pci=100, tac=1,
                              frequency=1800.0, net="LTE")
    # 目标的重复导入行（同名同坐标同 PCI/方位角/频点）→ 应去重
    db.add(Sector(workbook_id="w", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=target_site, sector_id="sec-MAP-T-2", name="MAP-T",
                  longitude=CENTER_LON, latitude=CENTER_LAT,
                  azimuth=0.0, pci=100, tac=1, frequency=1800.0, cell_cover_type=1))
    # 1km 内 LTE、NR 邻区各一个
    _add_sector(db, cell="MAP-L", site_code="S1", pci=101, tac=1, frequency=1800.0,
                net="LTE", dlat=0.004)
    _add_sector(db, cell="MAP-N", site_code="S2", pci=500, tac=2, frequency=3400.0,
                net="NR", dlon=0.004)
    # 半径外（约 2.2km）扇区 → 不返回
    _add_sector(db, cell="MAP-FAR", site_code="S3", pci=102, tac=1, frequency=1800.0,
                net="LTE", dlat=0.02)
    db.close()

    r = query_service.find_nearby_sectors_map("MAP-T", radius_km=1.0, user=FakeUser())
    assert r["found"] is True
    assert r["center"] == [CENTER_LON, CENTER_LAT]
    assert r["truncated"] is False
    # 去重后：目标 1 + 两个近邻 = 3，重复行与远端都不计入
    assert r["count"] == 3
    names = {s["cell_name"] for s in r["sectors"]}
    assert names == {"MAP-T", "MAP-L", "MAP-N"}

    target = next(s for s in r["sectors"] if s["cell_name"] == "MAP-T")
    assert target["is_target"] is True
    assert target["network_type"] == "LTE"
    nr = next(s for s in r["sectors"] if s["cell_name"] == "MAP-N")
    assert nr["network_type"] == "NR"
    assert nr["pci"] == 500 and nr["tac"] == 2 and nr["frequency"] == 3400.0
    # 按距离升序，目标排第一
    assert r["sectors"][0]["cell_name"] == "MAP-T"
    assert all(s["distance_km"] <= 1.0 for s in r["sectors"])


def test_map_large_radius_samples_full_extent(map_db, monkeypatch):
    """大半径扇区不能始终被最近的 600 个占满，需抽样覆盖到远端。"""
    monkeypatch.setattr(query_service, "_MAX_MAP_SECTORS", 6)
    db = map_db["session"]()
    _add_sector(db, cell="MAP-T", site_code="S0", pci=100, tac=1,
                frequency=1800.0, net="LTE")
    for i in range(1, 10):
        _add_sector(db, cell=f"MAP-F{i}", site_code=f"S{i}", pci=100 + i, tac=1,
                    frequency=1800.0, net="LTE", dlat=i * 0.004)
    db.close()

    result = query_service.find_nearby_sectors_map("MAP-T", radius_km=5.0, user=FakeUser())
    assert result["count"] == 10
    assert len(result["sectors"]) == 6
    assert result["truncated"] is True
    assert any(s["distance_km"] > 3.0 for s in result["sectors"])


def test_map_sampling_keeps_whole_site(map_db, monkeypatch):
    """远端抽样按基站整站返回，不能把一个站点拆成只剩单个扇区。"""
    monkeypatch.setattr(query_service, "_MAX_MAP_SECTORS", 6)
    db = map_db["session"]()
    _add_sector(db, cell="MAP-T", site_code="S0", pci=100, tac=1,
                frequency=1800.0, net="LTE")
    _add_sector(db, cell="NEAR", site_code="S1", pci=101, tac=1,
                frequency=1800.0, net="LTE", dlat=0.004)
    far_site = _add_sector(db, cell="FAR1-1", site_code="SF1", pci=200, tac=1,
                           frequency=1800.0, net="LTE", dlat=0.03)
    for idx, pci in ((2, 201), (3, 202)):
        db.add(Sector(workbook_id="w", user_id=1, city=CITY, operator=OPERATOR,
                      site_id_fk=far_site, sector_id=f"sec-FAR1-{idx}",
                      name=f"FAR1-{idx}", longitude=CENTER_LON,
                      latitude=CENTER_LAT + 0.03, azimuth=idx * 120,
                      pci=pci, tac=1, frequency=1800.0, cell_cover_type=1))
    _add_sector(db, cell="FAR2-1", site_code="SF2", pci=300, tac=1,
                frequency=1800.0, net="LTE", dlat=0.035)
    db.commit()
    db.close()

    result = query_service.find_nearby_sectors_map("MAP-T", radius_km=5.0, user=FakeUser())
    names = [s["cell_name"] for s in result["sectors"]]
    assert len([name for name in names if name.startswith("FAR1-")]) == 3


def test_map_missing_cell_returns_not_found(map_db):
    db = map_db["session"]()
    _add_sector(db, cell="EXIST", site_code="S1", pci=1, tac=1,
                frequency=1800.0, net="LTE")
    db.close()

    r = query_service.find_nearby_sectors_map("GHOST", radius_km=1.0, user=FakeUser())
    assert r["found"] is False
    assert "sectors" not in r
