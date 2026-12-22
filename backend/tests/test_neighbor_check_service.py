"""邻区核查七规则：门限边界/反向缺失/无邻区数据/外部范围/组隔离/开关/共享去重。"""
import pytest

from app.models.database import (Sector, Site, StationExternalRow,
                                 StationNeighborRow, User, Workbook)

CITY, OPERATOR = "河源", "电信"


def _service():
    from app.algorithms.neighbor_check_service import NeighborCheckService
    return NeighborCheckService()


def _params(**kw):
    from app.algorithms.neighbor_check_types import NeighborCheckParams
    base = dict(network_type="LTE", enable_missing=False)
    base.update(kw)
    return NeighborCheckParams(**base)


def _site(lon, lat, sectors, site_id, name="站点", network="LTE", mcc=None, mnc=None):
    return {"id": site_id, "name": name, "longitude": lon, "latitude": lat,
            "networkType": network,
            "sectors": [dict(id=cid, name=cname, longitude=lon, latitude=lat,
                             pci=pci, earfcn=100, azimuth=0, cell_cover_type=1,
                             mcc=mcc, mnc=mnc, **extra)
                        for cid, cname, pci, extra in sectors]}


@pytest.fixture()
def env(assistant_db):
    """LTE 三站：A(114.0,23.0) B(114.002,23.0)≈205m C(114.05,23.0)≈5.1km。"""
    db = assistant_db["session"]()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY,
                operator=OPERATOR, can_assistant=True))
    db.add(Workbook(id="wb-nbr", user_id=1, city=CITY, operator=OPERATOR,
                    name="RANCM-cellRelationMng_FDD-zte.xlsx",
                    file_type="station_neighbors", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.add(Workbook(id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                    name="全量工参.xlsx", file_type="full_params", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.commit()
    sites = []
    for sid, lon, lat in (("1", 114.0, 23.0), ("2", 114.002, 23.0), ("3", 114.05, 23.0)):
        site = Site(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                    site_id=sid, name=f"站点{sid}", longitude=lon, latitude=lat,
                    network_type="LTE")
        db.add(site)
        db.commit()
        db.add(Sector(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                      site_id_fk=site.id, sector_id=f"{sid}_1", name=f"小区{sid}",
                      longitude=lon, latitude=lat, pci=int(sid) * 10, tac=100,
                      frequency=100, azimuth=0, cell_cover_type=1))
        db.commit()
        sites.append(_site(lon, lat, [("1", f"小区{sid}", int(sid) * 10, {"first_group": "华为"})], sid))
    db.close()
    return {"db": assistant_db, "sites": sites}


def _nbr(env, src, tgt, city=CITY, operator=OPERATOR, **kw):
    db = env["db"]["session"]()
    base = dict(workbook_id="wb-nbr", user_id=1, city=city, operator=operator,
                created_at="2026-12-10T00:00:00", relation_type="LTE-LTE",
                relation_sheet="EUtranRelation")
    for side, (enb, cell) in (("source", src), ("target", tgt)):
        base[f"{side}_enb_id"] = enb
        base[f"{side}_cell_id"] = cell
        base[f"{side}_site_id"] = enb
    db.add(StationNeighborRow(**{**base, **kw}))
    db.commit()
    db.close()


def _ext(env, enb, cell, city=CITY, operator=OPERATOR, **kw):
    db = env["db"]["session"]()
    base = dict(workbook_id="wb-nbr", user_id=1, city=city, operator=operator,
                created_at="2026-12-10T00:00", relation_sheet="ExternalEUtranCellFDDLTE",
                network_type="LTE", source_enb_id=enb,
                enb_id=enb, cell_id=cell, mcc="460", mnc="11")
    db.add(StationExternalRow(**{**base, **kw}))
    db.commit()
    db.close()


def _add_site(env, site_id, sector_id, lon, lat, network, mcc, mnc, pci):
    db = env["db"]["session"]()
    site = Site(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                site_id=site_id, name=f"站点{site_id}", longitude=lon, latitude=lat,
                network_type=network)
    db.add(site)
    db.commit()
    db.add(Sector(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site.id, sector_id=sector_id, name=f"小区{site_id}-{sector_id}",
                  longitude=lon, latitude=lat, pci=pci, frequency=100,
                  mcc=mcc, mnc=mnc, azimuth=0, cell_cover_type=1))
    db.commit()
    db.close()
    return _site(lon, lat, [(sector_id, f"小区{site_id}-{sector_id}", pci,
                             {"first_group": "华为"})], site_id,
                 network=network, mcc=mcc, mnc=mnc)


def test_too_far_boundary(env):
    """门限恰好不报、超过才报；源侧限勾选。"""
    _nbr(env, ("1", "1"), ("2", "1"))   # ≈205m
    _nbr(env, ("1", "1"), ("3", "1"))   # ≈5.1km
    _nbr(env, ("2", "1"), ("3", "1"))   # 源未勾选，不报
    res = _service().run(env["sites"], ["1_1"], _params(max_neighbor_distance_km=0.206),
                         CITY, OPERATOR)
    rows = res["results"]["too_far"]
    assert len(rows) == 1
    assert rows[0]["aSiteId"] == "1" and rows[0]["bSiteId"] == "3"
    assert rows[0]["aCellKey"] == "1_1"
    assert rows[0]["bCellKey"] == "3_1"
    assert rows[0]["distanceM"] > 3000
    assert rows[0]["aVendor"] == "华为" and rows[0]["bVendor"] == "华为"
    # 门限放宽到 6km：两对都不报
    res = _service().run(env["sites"], ["1_1"], _params(max_neighbor_distance_km=6.0),
                         CITY, OPERATOR)
    assert res["results"]["too_far"] == []


def test_nr_pair_keys_use_external_style(env):
    """5G到5G/5G到4G邻区对主键按External口径：PLMN+基站+小区。"""
    src = _add_site(env, "7905883", "1", 114.0, 23.0, "NR", "460", "01", 4)
    nr_tgt = _add_site(env, "7906632", "1", 114.05, 23.0, "NR", "460", "11", 5)
    lte_tgt = _add_site(env, "103605", "132", 114.05, 23.0, "LTE", "460", "11", 20)
    _nbr(env, ("7905883", "1"), ("7906632", "1"), relation_type="NR-NR",
         relation_sheet="NRCellRelation", source_enb_id=None, target_enb_id=None,
         source_gnb_id="7905883", target_gnb_id="7906632",
         source_mcc="460", source_mnc="01", target_mcc="460", target_mnc="11")
    _nbr(env, ("7905883", "1"), ("103605", "132"), relation_type="NR-LTE",
         relation_sheet="ExternalEutranCellFDD", source_enb_id=None,
         source_gnb_id="7905883",
         source_mcc="460", source_mnc="01", target_mcc="460", target_mnc="11")
    sites = env["sites"] + [src, nr_tgt, lte_tgt]
    res = _service().run(sites, ["7905883_1"], _params(
        network_type="NR", max_neighbor_distance_km=0.1, enable_one_way=True),
        CITY, OPERATOR)
    too_far = {(r["bCellKey"]): r for r in res["results"]["too_far"]}
    assert too_far["NR:460_11_7906632_1"]["aCellKey"] == "NR:460_01_7905883_1"
    assert too_far["LTE:460_11_103605_132"]["aCellKey"] == "NR:460_01_7905883_1"
    one_way = {(r["bCellKey"]): r for r in res["results"]["one_way"]}
    assert one_way["NR:460_11_7906632_1"]["aCellKey"] == "NR:460_01_7905883_1"
    assert one_way["LTE:460_11_103605_132"]["aCellKey"] == "NR:460_01_7905883_1"


def test_nr_keys_pad_single_digit_mnc(env):
    """5G 结果主键 MNC 补零：源数据写 1 时也显示 460_01（External 口径）。"""
    src = _add_site(env, "7905883", "1", 114.0, 23.0, "NR", "460", "1", 4)
    nr_tgt = _add_site(env, "7906632", "1", 114.05, 23.0, "NR", "460", "11", 5)
    _nbr(env, ("7905883", "1"), ("7906632", "1"), relation_type="NR-NR",
         relation_sheet="NRCellRelation", source_enb_id=None, target_enb_id=None,
         source_gnb_id="7905883", target_gnb_id="7906632",
         source_mcc="460", source_mnc="1", target_mcc="460", target_mnc="11")
    sites = env["sites"] + [src, nr_tgt]
    res = _service().run(sites, ["7905883_1"], _params(
        network_type="NR", max_neighbor_distance_km=0.1, enable_one_way=True),
        CITY, OPERATOR)
    for check in ("too_far", "one_way"):
        assert res["results"][check], check
        assert all(r["aCellKey"] == "NR:460_01_7905883_1"
                   for r in res["results"][check])
    orphan = _add_site(env, "7905999", "1", 114.0, 23.0, "NR", "460", "1", 6)
    res_none = _service().run(env["sites"] + [src, nr_tgt, orphan], ["7905999_1"],
                              _params(network_type="NR", enable_none=True,
                                      enable_too_few=False, enable_too_far=False,
                                      enable_one_way=False), CITY, OPERATOR)
    assert res_none["results"]["none"][0]["aCellKey"] == "NR:460_01_7905999_1"


def test_nr_cell_level_key_uses_external_style(env):
    """5G邻区过多/过少/无邻区的源主键按PLMN+gNB+小区输出。"""
    src = _add_site(env, "7905883", "1", 114.0, 23.0, "NR", "460", "01", 4)
    for check, params in (
        ("none", _params(network_type="NR", enable_none=True, enable_too_few=False)),
        ("too_few", _params(network_type="NR", enable_none=False, enable_too_few=True)),
    ):
        res = _service().run(env["sites"] + [src], ["7905883_1"], params, CITY, OPERATOR)
        assert len(res["results"][check]) == 1
        assert res["results"][check][0]["aCellKey"] == "NR:460_01_7905883_1"


def test_retired_neighbor_workbook_not_checked(env):
    """已软退役 workbook 的行在后台清理前也不能进入核查。"""
    _nbr(env, ("1", "1"), ("3", "1"))
    db = env["db"]["session"]()
    try:
        wb = db.query(Workbook).filter(Workbook.id == "wb-nbr").first()
        wb.deleted_at = "2026-12-12T00:00:00"
        db.commit()
    finally:
        db.close()
    res = _service().run(env["sites"], ["1_1"], _params(max_neighbor_distance_km=0.206),
                         CITY, OPERATOR)
    assert res["results"]["too_far"] == []


def test_one_way_and_reverse(env):
    _nbr(env, ("1", "1"), ("2", "1"))
    res = _service().run(env["sites"], ["1_1", "2_1"], _params(), CITY, OPERATOR)
    assert len(res["results"]["one_way"]) == 1
    assert res["results"]["one_way"][0]["aSiteId"] == "1"
    _nbr(env, ("2", "1"), ("1", "1"))  # 补反向
    res = _service().run(env["sites"], ["1_1", "2_1"], _params(), CITY, OPERATOR)
    assert res["results"]["one_way"] == []


def test_none_too_few_too_many(env):
    _nbr(env, ("1", "1"), ("2", "1"))
    _nbr(env, ("1", "1"), ("3", "1"))
    res = _service().run(env["sites"], ["1_1", "2_1", "3_1"],
                         _params(min_neighbor_count=3, max_neighbor_count=1), CITY, OPERATOR)
    assert [r["aSiteId"] for r in res["results"]["none"]] == ["2", "3"]
    assert [r["aSiteId"] for r in res["results"]["too_few"]] == ["1"]
    assert res["results"]["too_few"][0]["neighborCount"] == 2
    assert [r["aSiteId"] for r in res["results"]["too_many"]] == ["1"]


def test_no_neighbor_data(env):
    res = _service().run(env["sites"], ["1_1"], _params(), CITY, OPERATOR)
    assert res["hasNeighborData"] is False
    assert len(res["results"]["none"]) == 1
    assert res["results"]["too_far"] == [] and res["results"]["one_way"] == []


def test_missing_uses_planning_reference(env):
    """300m 内强制邻区：A↔B 应配；已配 A→B 后漏配只剩 B→A。"""
    _nbr(env, ("1", "1"), ("2", "1"))
    res = _service().run(env["sites"], ["1_1", "2_1"],
                         _params(enable_missing=True), CITY, OPERATOR)
    pairs = {(r["aSiteId"], r["bSiteId"]) for r in res["results"]["missing"]}
    assert ("2", "1") in pairs and ("1", "2") not in pairs
    assert ("1", "3") not in pairs  # 5km 超覆盖圆，不应配


def test_external_scope_and_mismatch(env):
    _ext(env, "1", "1", pci="99", tac="100", dl_freq="100")   # 勾选小区，PCI 不一致
    _ext(env, "2", "1", pci="99", tac="100", dl_freq="100")   # 未勾选，不报
    _ext(env, "9", "9", pci="1", tac="1")                    # 不在工参，新页面不报
    res = _service().run(env["sites"], ["1_1"], _params(), CITY, OPERATOR)
    rows = res["results"]["external_mismatch"]
    assert len(rows) == 1
    assert rows[0]["aSiteId"] == "1"
    assert rows[0]["field"] == "物理小区识别码"
    assert rows[0]["externalValue"] == "99" and rows[0]["workparamsValue"] == "10"
    assert rows[0]["aVendor"] == "华为" and rows[0]["bVendor"] == "华为"
    assert rows[0]["bSectorName"] == "小区1"


def test_nr_external_includes_nr_to_lte_with_source_site_id(env):
    """NR核查包含5G到4G外部表；源基站ID按外部表源PLMN+源gNB展示。"""
    db = env["db"]["session"]()
    db.add(Workbook(id="wb-5g", user_id=1, city=CITY, operator=OPERATOR,
                    name="5G-5G_5G-4G邻区-RANCM.zip", file_type="station_neighbors",
                    status="ready", created_at="2026-12-12T00:00:00"))
    db.commit()
    db.close()
    _ext(env, "1", "1", workbook_id="wb-5g",
         relation_sheet="ExternalEutranCellFDD", source_enb_id=None,
         source_gnb_id="7905883", source_mcc="460", source_mnc="01",
         plmn="460-11", pci="99", tac="100",
         ul_freq="100", dl_freq="100", ul_bw="10", dl_bw="10")
    nr_site = _site(114.01, 23.0, [("1", "NR小区1", 1, {})], "7905883",
                    network="NR", mcc="460", mnc="11")
    res = _service().run(env["sites"] + [nr_site], ["7905883_1"],
                         _params(network_type="NR"), CITY, OPERATOR)
    rows = res["results"]["external_mismatch"]
    assert any(row["rule"] == "5G到4G外部数据" for row in rows)
    row = next(row for row in rows if row["rule"] == "5G到4G外部数据")
    assert row["aSiteId"] == "NR:460_01_7905883"
    assert row["cellKey"] == "LTE:460_11_1_1"


def test_nr_to_nr_external_key_uses_target_plmn(env):
    """5G到5G外部主键按External目标PLMN+目标gNB+小区展示。"""
    db = env["db"]["session"]()
    db.add(Workbook(id="wb-5g-nr", user_id=1, city=CITY, operator=OPERATOR,
                    name="5G邻区关系1.xlsx", file_type="station_neighbors",
                    status="ready", created_at="2026-12-12T00:00:00"))
    target_site = Site(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                       site_id="7906632", name="NR目标站", longitude=114.2, latitude=23.0,
                       network_type="NR")
    db.add(target_site)
    db.commit()
    db.add(Sector(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=target_site.id, sector_id="7906632_1", name="NR目标小区1",
                  mcc="460", mnc="01", pci=808, tac=7905304,
                  frequency=2144.55, ssb_frequency=2144.55,
                  longitude=114.2, latitude=23.0))
    db.commit()
    db.close()
    for source_gnb, source_mnc in (("7905883", "01"), ("7905884", "11")):
        _ext(env, "1", "1", workbook_id="wb-5g-nr", relation_sheet="ExternalNRCellCU",
             network_type="NR", source_enb_id=None, enb_id=None,
             source_gnb_id=source_gnb, source_mcc="460", source_mnc=source_mnc,
             gnb_id="7906632", cell_id="1", mcc="460", mnc="01", plmn="460-01",
             pci="999", tac="7905304", ssb_freq="2144.55")
    source_a = _site(114.0, 23.0, [("1", "NR源小区1", 1, {})], "7905883",
                     network="NR", mcc="460", mnc="01")
    source_b = _site(114.0, 23.0, [("1", "NR源小区2", 1, {})], "7905884",
                     network="NR", mcc="460", mnc="11")
    target_site_data = _site(114.2, 23.0, [("1", "NR目标小区1", 808, {})], "7906632",
                             network="NR", mcc="460", mnc="01")
    res = _service().run(env["sites"] + [source_a, source_b, target_site_data],
                         ["7905883_1", "7905884_1"],
                         _params(network_type="NR"), CITY, OPERATOR)
    rows = [row for row in res["results"]["external_mismatch"]
            if row["rule"] == "5G到5G外部数据"]
    assert len(rows) == 2
    assert {row["aSiteId"] for row in rows} == {
        "NR:460_01_7905883", "NR:460_11_7905884"}
    assert {row["cellKey"] for row in rows} == {"NR:460_01_7906632_1"}


def test_nr_external_keys_pad_single_digit_mnc(env):
    """5G 外部不一致结果的 aSiteId/cellKey MNC 补零。"""
    db = env["db"]["session"]()
    db.add(Workbook(id="wb-5g", user_id=1, city=CITY, operator=OPERATOR,
                    name="5G-5G_5G-4G邻区-RANCM.zip", file_type="station_neighbors",
                    status="ready", created_at="2026-12-12T00:00:00"))
    db.commit()
    db.close()
    _ext(env, "1", "1", workbook_id="wb-5g",
         relation_sheet="ExternalEutranCellFDD", source_enb_id=None,
         source_gnb_id="7905883", source_mcc="460", source_mnc="1",
         mnc="1", plmn="460-1", pci="99", tac="100",
         ul_freq="100", dl_freq="100", ul_bw="10", dl_bw="10")
    nr_site = _site(114.01, 23.0, [("1", "NR小区1", 1, {})], "7905883",
                    network="NR", mcc="460", mnc="1")
    res = _service().run(env["sites"] + [nr_site], ["7905883_1"],
                         _params(network_type="NR"), CITY, OPERATOR)
    rows = [row for row in res["results"]["external_mismatch"]
            if row["rule"] == "5G到4G外部数据"]
    assert rows
    assert rows[0]["aSiteId"] == "NR:460_01_7905883"
    assert rows[0]["cellKey"] == "LTE:460_01_1_1"


def test_external_duplicate_uses_latest_import(env):
    """同一外部小区多次导入时只按最新配置核查，旧批次错误值不再误报。"""
    _ext(env, "1", "1", pci="99", tac="100", dl_freq="100")   # 过期行
    _ext(env, "1", "1", pci="10", tac="100", dl_freq="100")   # 最新行与工参一致
    res = _service().run(env["sites"], ["1_1"], _params(), CITY, OPERATOR)
    assert res["results"]["external_mismatch"] == []


def test_external_5g_to_4g_rule_excluded_from_lte(env):
    """5G包里的「5G到4G外部数据」归 NR 来源，不进入 LTE 核查结果。"""
    db = env["db"]["session"]()
    db.add(Workbook(id="wb-5g-ext", user_id=1, city=CITY, operator=OPERATOR,
                    name="cfgCellRelation_NR-5G.xlsx", file_type="station_neighbors",
                    status="ready", created_at="2026-12-10T00:00:00"))
    db.commit()
    db.close()
    _ext(env, "1", "1", workbook_id="wb-5g-ext",
         relation_sheet="ExternalEutranCellFDD", plmn="460-11",
         pci="99", tac="100", ul_freq="100", dl_freq="100",
         ul_bw="10M", dl_bw="10M")
    res = _service().run(env["sites"], ["1_1"], _params(), CITY, OPERATOR)
    assert res["results"]["external_mismatch"] == []


def test_external_no_data_note(env):
    res = _service().run(env["sites"], ["1_1"], _params(), CITY, OPERATOR)
    assert res["results"]["external_mismatch"] == []
    assert any("尚未导入外部小区数据" in n for n in res["notes"])


def test_group_isolation(env):
    _nbr(env, ("1", "1"), ("3", "1"), city="深圳", operator="电信")
    _ext(env, "1", "1", city="深圳", operator="电信", pci="99")
    res = _service().run(env["sites"], ["1_1"], _params(), CITY, OPERATOR)
    assert res["neighborRelationCount"] == 0
    assert res["results"]["too_far"] == []
    assert res["results"]["external_mismatch"] == []


def test_switches_off(env):
    _nbr(env, ("1", "1"), ("3", "1"))
    res = _service().run(env["sites"], ["1_1"],
                         _params(enable_too_far=False, enable_none=False,
                                 enable_too_few=False, enable_one_way=False,
                                 enable_too_many=False, enable_external=False),
                         CITY, OPERATOR)
    assert res["results"] == {}
    assert res["summary"] == {}


def test_nr_shared_dedup(assistant_db):
    """NR 共享小区（MNC 01/1 双行）邻区按物理键去重，计数不双计。"""
    db = assistant_db["session"]()
    db.add(Workbook(id="wb-nbr", user_id=1, city=CITY, operator=OPERATOR,
                    name="RANCM-cfgCellRelation_NR-zte.xlsx",
                    file_type="station_neighbors", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.add(Workbook(id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                    name="全量工参.xlsx", file_type="full_params", status="ready",
                    created_at="2026-12-10T00:00:00"))
    db.commit()
    sites = []
    for sid, mncs in (("7905409", ("01", "1")), ("7905410", ("01",))):
        site = Site(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                    site_id=sid, name=f"站点{sid}", longitude=114.0, latitude=23.0,
                    network_type="NR")
        db.add(site)
        db.commit()
        sectors = []
        for mnc in mncs:
            db.add(Sector(workbook_id="wb-full", user_id=1, city=CITY, operator=OPERATOR,
                          site_id_fk=site.id, sector_id=f"{sid}_3", name=f"NR小区{sid}",
                          longitude=114.0, latitude=23.0, pci=61, tac=1,
                          frequency=2144.55, ssb_frequency=2144.55, azimuth=0,
                          cell_cover_type=1, mcc="460", mnc=mnc))
            sectors.append(("3", f"NR小区{sid}", 61, {}))
        db.commit()
        sites.append(_site(114.0, 23.0, sectors, sid, network="NR", mcc="460", mnc=mncs[0]))
    for mnc in ("01", "1"):  # 共享源小区的两条 PLMN 关系行
        db.add(StationNeighborRow(
            workbook_id="wb-nbr", user_id=1, city=CITY, operator=OPERATOR,
            created_at="2026-12-10T00:00:00", relation_type="NR-NR",
            relation_sheet="NRCellRelation",
            source_gnb_id="7905409", source_cell_id="3", source_mcc="460", source_mnc=mnc,
            target_gnb_id="7905410", target_cell_id="3", target_mcc="460", target_mnc="01"))
    db.commit()
    db.close()
    res = _service().run(sites, ["7905409_3"], _params(network_type="NR"), CITY, OPERATOR)
    assert res["totalCells"] == 1  # 共享双 PLMN 行去重为 1 个物理小区
    assert res["results"]["none"] == []
    # 两条 PLMN 关系行按物理键去重后邻区数=1（未去重会=2），min=3 报过少
    assert len(res["results"]["too_few"]) == 1
    assert res["results"]["too_few"][0]["neighborCount"] == 1


def test_selected_not_in_params(env):
    with pytest.raises(ValueError):
        _service().run(env["sites"], ["9_9"], _params(), CITY, OPERATOR)


def test_skipped_missing_coordinates(env):
    bad = _site(0, 0, [("1", "坏小区", 1, {})], "8")
    bad["sectors"][0]["longitude"] = None
    res = _service().run(env["sites"] + [bad], ["1_1", "8_1"], _params(), CITY, OPERATOR)
    # 跳过项与 TAC/PCI 同口径：仅保留本次勾选的小区
    assert any(s["siteId"] == "8" and s["sectorId"] == "1"
               and s["reason"] == "missing_coordinates" for s in res["skippedCells"])


def test_task_lifecycle(env, monkeypatch):
    """任务框架接入：创建→执行→历史→删除 全链路（组快照盖章）。"""
    import asyncio
    from types import SimpleNamespace

    from app.models.schemas import NeighborCheckConfig
    from app.services.task_manager import TaskManager, task_manager

    monkeypatch.setattr(TaskManager, "_find_full_params_item",
                        lambda self, city, operator: SimpleNamespace(id="fake"))
    monkeypatch.setattr("app.services.task_manager.data_service.get_data",
                        lambda data_id: {"LTE": env["sites"], "NR": []})
    _nbr(env, ("1", "1"), ("3", "1"))

    async def scenario():
        config = NeighborCheckConfig(networkType="LTE", selectedCellIds=["1_1"],
                                     missingCheck=False)
        task_id = await task_manager.create_neighbor_check_task(
            config, task_name="邻区核查测试", user_name="tester")
        await task_manager.tasks[task_id].task
        result = task_manager.get_task_result(task_id)
        assert result["status"] == "completed"
        assert result["summary"]["too_far"] == 1
        assert result["totalCells"] == 1
        history = task_manager.list_task_history(
            task_type="neighbor_check", page=1, page_size=20,
            user=SimpleNamespace(city=CITY, operator=OPERATOR, is_admin=False,
                                 username="tester"))
        assert any(t["taskId"] == task_id for t in history["tasks"])
        assert task_manager.delete_task(task_id)

    asyncio.run(scenario())


@pytest.mark.asyncio
async def test_export_xlsx_one_sheet_per_category(tmp_path, monkeypatch):
    from openpyxl import load_workbook

    from app.core.config import settings
    from app.services.export_service import export_neighbor_check_result

    monkeypatch.setattr(settings, "EXPORT_DIR", tmp_path)
    rows = {
        "too_far": [{"checkTypeName": "过远邻区", "networkType": "LTE", "relationType": "LTE-LTE",
                     "aSiteId": "1", "aSiteName": "站点1", "aSectorId": "1", "aSectorName": "小区1",
                     "aPci": 10, "aFrequency": 100, "aCoverageType": "室外",
                     "aLongitude": 114.0, "aLatitude": 23.0,
                     "bSiteId": "3", "bSiteName": "站点3", "bSectorId": "1", "bSectorName": "小区3",
                     "bPci": 30, "bFrequency": 100, "bCoverageType": "室外",
                     "bLongitude": 114.05, "bLatitude": 23.0,
                     "distanceM": 5100.0, "reason": "过远"}],
        "none": [{"checkTypeName": "无邻区", "networkType": "LTE",
                  "aSiteId": "2", "aSiteName": "站点2", "aSectorId": "1", "aSectorName": "小区2",
                  "aPci": 20, "aFrequency": 100, "aCoverageType": "室外",
                  "aLongitude": 114.0, "aLatitude": 23.0,
                  "neighborCount": 0, "reason": "无邻区"}],
        "external_mismatch": [{"checkTypeName": "外部数据不一致", "networkType": "LTE",
                               "rule": "4G到4G外部数据", "aSiteId": "1", "aSectorId": "1",
                               "aSectorName": "小区1", "cellKey": "LTE:1_1",
                               "field": "物理小区识别码", "externalValue": "99",
                               "workparamsValue": "10", "sourceFile": "nbr.xlsx"}],
    }
    response = await export_neighbor_check_result("t-nbr", {"results": rows}, "xlsx")
    workbook = load_workbook(response.path)
    assert workbook.sheetnames == ["过远邻区", "无邻区", "外部数据不一致"]
    headers = [c.value for c in workbook["过远邻区"][1]]
    assert "源小区名称" in headers and "目标小区名称" in headers
    ext_headers = [c.value for c in workbook["外部数据不一致"][1]]
    assert "外部值" in ext_headers and "工参值" in ext_headers


@pytest.mark.asyncio
async def test_export_csv_requires_check_type(tmp_path, monkeypatch):
    from app.core.config import settings
    from app.services.export_service import export_neighbor_check_result

    monkeypatch.setattr(settings, "EXPORT_DIR", tmp_path)
    with pytest.raises(ValueError, match="CSV 导出需指定有效的核查类型"):
        await export_neighbor_check_result("t-nbr", {"results": {"none": [{"aSiteId": "1"}]}}, "csv")


def test_save_indexed_result_skips_giant_result_json(env, monkeypatch):
    """索引型任务 result_json 不落整份 JSON（历史列表不被巨型 TEXT 拖垮），摘要仍含核查字段。"""
    import asyncio
    import json
    from types import SimpleNamespace

    from app.models.schemas import NeighborCheckConfig
    from app.services.task_manager import TaskManager, task_manager

    monkeypatch.setattr(TaskManager, "_find_full_params_item",
                        lambda self, city, operator: SimpleNamespace(id="fake"))
    monkeypatch.setattr("app.services.task_manager.data_service.get_data",
                        lambda data_id: {"LTE": env["sites"], "NR": []})
    _nbr(env, ("1", "1"), ("3", "1"))

    async def scenario():
        config = NeighborCheckConfig(networkType="LTE", selectedCellIds=["1_1"],
                                     missingCheck=False)
        task_id = await task_manager.create_neighbor_check_task(
            config, task_name="落库口径", user_name="tester")
        await task_manager.tasks[task_id].task
        db = env["db"]["session"]()
        try:
            from app.models.database import TaskResult
            row = db.query(TaskResult).filter(TaskResult.task_id == task_id).first()
            assert row.result_json is None
            summary = json.loads(row.summary_json)
            assert summary["summary"]["too_far"] == 1
            assert summary["totalCells"] == 1
            assert summary["hasNeighborData"] is True
        finally:
            db.close()
        assert task_manager.delete_task(task_id)

    asyncio.run(scenario())


@pytest.mark.asyncio
async def test_export_endpoint_awaits_async_exporter(monkeypatch, tmp_path):
    """索引就绪时导出端点必须 await async 导出函数，不能返回 coroutine。"""
    from fastapi.responses import FileResponse
    from app.api.v1.endpoints import neighbor_check as endpoint
    from app.services import export_service as exporter
    from app.services import task_result_index_service as index_service

    expected = FileResponse(path=tmp_path / "export.csv", media_type="text/csv")
    monkeypatch.setattr(index_service, "is_ready", lambda task_id: True)

    async def fake_export(task_id, result, format, check_type):
        assert result is None and format == "csv" and check_type == "none"
        return expected

    monkeypatch.setattr(exporter, "export_neighbor_check_result", fake_export)
    actual = await endpoint.export_neighbor_check_result("t-export", "csv", "none", None)
    assert actual is expected
