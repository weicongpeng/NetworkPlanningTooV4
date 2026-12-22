"""根因评估槽位：小区画像（工参归一、可信度、共享属性、场景画像、功率余量）。"""
import json
from datetime import datetime

import pytest

from app.models.database import Sector, Site, StationParamRow, User, Workbook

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


def _build(profile_db, cell=CELL, network="NR", user=None, neighbors=None):
    from app.services.assistant.diagnosis import cell_profile

    return cell_profile.build(cell, network, user or FakeUser(), neighbors=neighbors)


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


# ---------------------------------------------------------------- 证据信号

def _alarm(name, scope="cell", affects=True, cleared=True, fault_l1=None):
    return {"alarm_name": name, "scope": scope, "affects_service": affects,
            "clear_time": "2026-12-12T10:00:00" if cleared else None, "fault_l1": fault_l1}


def test_alarm_category_falls_back_to_alarm_name():
    from app.services.assistant.diagnosis import evidence

    assert evidence.alarm_category({"alarm_name": "光口链路故障", "fault_l1": None})[0] == "transport"
    assert evidence.alarm_category({"alarm_name": "输入电源断"})[0] == "power"
    assert evidence.alarm_category({"alarm_name": "小区关断", "fault_l1": "人工操作"})[0] == "manual"
    assert evidence.alarm_category({"alarm_name": "DU小区退服"})[0] == "service_down"
    assert evidence.alarm_category({"alarm_name": "1588时钟源异常"})[0] == "clock"


def test_service_affecting_alarm_on_shared_site_marks_both_operators(profile_db):
    from app.services.assistant.diagnosis import evidence

    profile = _build(profile_db)
    collected = {"window": {}, "alarms": {"available": True, "cell_alarms": {"alarms": [
        _alarm("小区关断", affects=False)]}, "site_alarms": {"alarms": [
        _alarm("输入电源断", scope="site", cleared=False)]}}}
    signals = evidence.collect(collected, profile, CELL, FakeUser())
    assert signals["alarms_first"] is True
    assert signals["alarms"]["affects_both_operators"] is True
    assert signals["alarms"]["unresolved_service_affecting"] == 1
    power = next(item for item in signals["items"] if item["category"] == "power")
    assert power["id"].startswith("G") and "影响电信联通双方" in power["detail"]


def test_alarm_outside_window_not_counted_for_neighbors(profile_db):
    from app.models.database import StationAlarmRow
    from app.services.assistant import alarm_query

    db = profile_db["session"]()
    # 窗口内发生的告警计入；窗口前发生且窗口前已清除的不计（未清除的告警视为仍在影响窗口）
    for cell, occur, cleared in (("NB-IN", "2026-12-15T08:00:00", None),
                                 ("NB-OUT", "2026-12-01T08:00:00", "2026-12-02T08:00:00")):
        db.add(StationAlarmRow(
            workbook_id="wm", user_id=1, city=CITY, operator=OPERATOR, cell_name=cell,
            alarm_name="LTE小区退出服务", occur_time=datetime.fromisoformat(occur),
            clear_time=datetime.fromisoformat(cleared) if cleared else None, created_at="2026-12-15"))
    db.commit()
    db.close()
    counts = alarm_query.query_cells_service_alarms(
        ["NB-IN", "NB-OUT"], user=FakeUser(), start="2026-12-11", end="2026-12-16")
    assert counts == {"NB-IN": 1}


def test_neighbor_signals_from_nms_relations(profile_db):
    from app.models.database import StationNeighborRow, Workbook as Wb
    from app.services.assistant.diagnosis import evidence

    db = profile_db["session"]()
    db.add(Wb(id="wn", user_id=1, city=CITY, operator=OPERATOR, name="邻区", file_type="station_neighbors",
              status="ready", created_at="2026-12-10T00:00:00"))
    db.add(StationNeighborRow(
        workbook_id="wn", user_id=1, city=CITY, operator=OPERATOR, source_cell_name=CELL,
        target_cell_name="T1", source_mnc="11", target_mnc="11", extra_json=json.dumps(
            {"小区个体偏移": "3[21]", "支持切换": "是[1]"}), created_at="2026-12-10T00:00:00"))
    db.add(StationNeighborRow(
        workbook_id="wn", user_id=1, city=CITY, operator=OPERATOR, source_cell_name=CELL,
        target_cell_name="T2", source_mnc="11", target_mnc="01", extra_json=json.dumps(
            {"小区个体偏移": "0[15]", "支持切换": "否[0]"}), created_at="2026-12-10T00:00:00"))
    db.commit()
    db.close()
    neighbors = {"source": "nms", "available": True, "reverse_count": 0, "neighbors": [
        {"target_cell_name": "T1", "source_mnc": "11", "target_mnc": "11"},
        {"target_cell_name": "T2", "source_mnc": "11", "target_mnc": "01"}]}
    items = evidence._neighbor_items(neighbors, CELL, FakeUser(), "2026-12-11", "2026-12-16")
    categories = {item["category"]: item for item in items}
    assert set(categories) == {"one_way", "cross_operator", "cio", "no_handover"}
    assert "T1（+3dB）" in categories["cio"]["detail"]
    assert categories["no_handover"]["count"] == 1


def test_unconfigured_neighbor_relation_is_reported(profile_db):
    from app.services.assistant.diagnosis import evidence

    items = evidence._neighbor_items(
        {"source": "nms", "available": True, "reverse_count": 0, "neighbors": []}, CELL, FakeUser(),
        None, None)
    assert [item["category"] for item in items] == ["none"]


# ---------------------------------------------------------------- 基站参数

def _param_row(cell, plmn, **params):
    return dict(
        workbook_id="wp", user_id=1, city=CITY, operator=OPERATOR, cell_name=cell, site_id="S1",
        network_type="NR", mcc="460", mnc=plmn, params_json=json.dumps(params, ensure_ascii=False),
        created_at="2026-11-30T00:00:00")


@pytest.fixture()
def param_db(profile_db):
    db = profile_db["session"]()
    db.add(Workbook(id="wp", user_id=1, city=CITY, operator=OPERATOR, name="5G到4G互操作",
                    file_type="station_params", status="ready", created_at="2026-12-10T13:10:10"))
    # 同一小区两个 PLMN 分支各一行：回落 B1 门限取值不同
    db.add(StationParamRow(**_param_row(CELL, "11", **{"EPS回落开关": "1", "B1事件邻区判决的RSRP绝对门限": "-110"})))
    db.add(StationParamRow(**_param_row(CELL, "01", **{"EPS回落开关": "1", "B1事件邻区判决的RSRP绝对门限": "-105"})))
    # 同组其他小区：31 行同为 -110，构成"多数取值"
    for index in range(31):
        db.add(StationParamRow(**_param_row(
            f"PEER{index}", "11", **{"B1事件邻区判决的RSRP绝对门限": "-110"})))
    db.commit()
    db.close()
    return profile_db


def test_cell_params_merge_all_rows_across_plmn_branches(param_db):
    from app.services.assistant import query_service

    info = query_service.get_cell_params(CELL, user=FakeUser())
    assert info["found"] is True and info["param_rows"] == 2
    assert info["plmns"] == ["460-01", "460-11"]
    assert info["params"]["EPS回落开关"] == "1"
    assert set(info["params"]["B1事件邻区判决的RSRP绝对门限"].split(" | ")) == {"-110", "-105"}


def test_param_evidence_reports_mixed_value(param_db):
    from app.services.assistant.diagnosis import param_evidence

    result = param_evidence.collect(CELL, "NR", FakeUser())
    assert result["found"] is True
    assert set(result["values"]["eps_fb_b1"]["value"].split(" | ")) == {"-110", "-105"}
    assert result["values"]["eps_fb_switch"]["value"] == "1"
    categories = [item["category"] for item in result["items"]]
    assert categories == ["mixed"]          # 多实例取值不一致优先于同组比对
    assert result["items"][0]["id"] == "R1"


def test_param_inconsistent_with_group_mode(param_db):
    from app.models.database import StationParamRow
    from app.services.assistant.diagnosis import param_evidence

    db = param_db["session"]()
    db.add(StationParamRow(**_param_row(
        "ODD", "11", **{"B1事件邻区判决的RSRP绝对门限": "-95"})))
    db.commit()
    db.close()
    result = param_evidence.collect("ODD", "NR", FakeUser())
    item = next(item for item in result["items"] if item["category"] == "inconsistent")
    assert item["value"] == "-95" and "-110" in item["detail"]


def test_param_contradiction_eps_fallback_off(param_db):
    from app.models.database import StationParamRow
    from app.services.assistant.diagnosis import param_evidence

    db = param_db["session"]()
    db.add(StationParamRow(**_param_row("OFF", "11", **{"EPS回落开关": "0"})))
    db.commit()
    db.close()
    result = param_evidence.collect("OFF", "NR", FakeUser())
    # 回落开关关闭既是参数矛盾，也与其他小区（均为开启）不一致
    codes = [item["code"] for item in result["items"]]
    assert "eps_fallback_off" in codes


def test_missing_params_is_a_data_gap(profile_db):
    from app.services.assistant.diagnosis import service

    report = service.build_report(CELL, user=FakeUser(), use_llm=False, persist=False)
    assessment = report["assessment"]
    assert assessment["params"]["found"] is False
    assert any(gap["code"] == "params" for gap in assessment["data_gaps"])
    assert "evidence" in assessment and "alarms_first" in assessment


# ---------------------------------------------------------------- 根因假设与建议

def _finding(rule_id, scene="x", evidence_id="K1"):
    return {"id": "F1", "rule_id": rule_id, "scene": scene, "status": "hit", "severity": "high",
            "evidence": [{"id": evidence_id, "hit": True}]}


def _converge(profile_db, findings, **overrides):
    from app.services.assistant.diagnosis import advice, hypotheses

    profile = _build(profile_db)
    profile.update(overrides)
    result = hypotheses.converge(profile, findings)
    advice.attach(profile, result, "LTE")
    return profile, result


def _types(hypothesis):
    return [action["type"] for action in hypothesis["actions"]]


def test_alarm_first_suppresses_adjust_actions(profile_db):
    profile, result = _converge(
        profile_db, [_finding("lte_drop_high")], alarms_first=True,
        alarms={"service_affecting": 2, "cell_service_affecting": 2},
        evidence=[{"id": "G1", "kind": "alarm", "category": "transport", "label": "传输/链路类告警",
                   "count": 2, "value": 2, "detail": ""}])
    assert result[0]["scene"] == "alarm" and result[0]["confidence"] == "high"
    assert result[0]["id"] == "H1" and "G1" in result[0]["evidence"]
    drop = result[1]
    assert drop["scene"] == "drop"
    assert not {"power", "rf", "mobility"} & set(_types(drop))
    assert any("先处理告警" in action["text"] for action in drop["actions"])


def test_low_workparam_confidence_only_verifies(profile_db):
    profile, result = _converge(profile_db, [_finding("lte_weak_coverage")], confidence="low")
    assert result and all(h["pending_verification"] is True for h in result)
    for hypothesis in result:
        assert not {"power", "rf", "mobility"} & set(_types(hypothesis))
        assert any("先核实工参" in action["text"] for action in hypothesis["actions"])


def test_shared_capacity_action_requires_joint_review(profile_db):
    profile, result = _converge(profile_db, [_finding("lte_high_load")])
    capacity = next(h for h in result if h["scene"] == "capacity")
    assert "共享载波" in capacity["direction"]
    assert all(action["requires_joint_review"] for action in capacity["actions"])


def test_weak_coverage_uses_power_headroom(profile_db):
    profile, result = _converge(profile_db, [_finding("lte_weak_coverage")])
    weak = result[0]
    power = next(action for action in weak["actions"] if action["type"] == "power")
    assert power["param"]["direction"] == "上调参考信号功率"
    assert not any(action["type"] == "rf" for action in weak["actions"])
    # 没有功率余量（功率字段未入库）时不再出现上调功率的动作
    profile, result = _converge(
        profile_db, [_finding("lte_weak_coverage")],
        power={"unit": "dBm", "headroom": None, "headroom_available": False})
    types = _types(result[0])
    assert "power" not in types and "rf" in types


def test_handover_param_issue_gives_param_advice(profile_db):
    profile, result = _converge(
        profile_db, [_finding("lte_overlap")],
        evidence=[{"id": "R1", "kind": "param", "category": "inconsistent", "code": "a3_offset",
                   "label": "A3 事件偏移", "value": "5", "detail": ""}],
        params={"found": True, "values": {"a3_offset": {
            "label": "A3 事件偏移", "value": "5", "unit": "dB", "group": "lte_intra"}}})
    handover = result[0]
    assert "切换参数" in handover["direction"]
    mobility = next(action for action in handover["actions"] if action["type"] == "mobility")
    assert mobility["param"]["current"] == "A3 事件偏移=5dB"
    assert mobility["param"]["max_step"]
    assert mobility["monitoring"] and mobility["verification_window"] and mobility["rollback"]


def test_interop_param_contradiction_points_to_eps_fallback(profile_db):
    profile, result = _converge(
        profile_db, [_finding("nr_eps_fallback")],
        evidence=[{"id": "R1", "kind": "param", "category": "contradiction", "code": "eps_fallback_off",
                   "label": "参数之间自相矛盾", "value": None, "detail": ""}])
    assert "EPS 回落" in result[0]["direction"]


def _neighbor_evidence(row_specs, reverse_count):
    from app.services.assistant.diagnosis import evidence

    rows = [{"source_mnc": "11", "target_mnc": "11", "target_cell_name": f"t{i}", **row}
            for i, row in enumerate(row_specs)]
    return evidence._neighbor_items(
        {"source": "nms", "neighbors": rows, "reverse_count": reverse_count},
        "CELL", None, None, None)


def test_neighbor_count_evidence_by_relation_type(profile_db, monkeypatch):
    """邻区条数按制式分三类取证，10 条门限；非本制式的类型不产生噪声证据。"""
    from app.services.assistant.diagnosis import evidence

    monkeypatch.setattr(evidence.neighbor_query, "relation_offsets", lambda *a, **k: [])
    monkeypatch.setattr(evidence.alarm_query, "query_cells_service_alarms", lambda *a, **k: [])

    lte_items = _neighbor_evidence([{"relation_type": "LTE-LTE"}] * 2, 2)
    few_lte = next(item for item in lte_items if item["category"] == "few_lte_lte")
    assert few_lte["count"] == 2 and "10 条" in few_lte["detail"]
    assert not any(item["category"].startswith("few_nr") for item in lte_items)

    nr_specs = [{"relation_type": "NR-NR"}] * 3 + [{"relation_type": "NR-LTE"}]
    nr_items = _neighbor_evidence(nr_specs, 4)
    assert next(item for item in nr_items if item["category"] == "few_nr_nr")["count"] == 3
    assert next(item for item in nr_items if item["category"] == "few_nr_lte")["count"] == 1
    assert not any(item["category"] == "few_lte_lte" for item in nr_items)

    full_items = _neighbor_evidence([{"relation_type": "LTE-LTE"}] * 10, 10)
    assert not any(item["category"].startswith("few_") for item in full_items)


def test_few_lte_neighbors_correlates_with_lte_handover(profile_db):
    profile, result = _converge(
        profile_db, [_finding("lte_handover_poor")],
        evidence=[{"id": "N1", "kind": "neighbor", "category": "few_lte_lte",
                   "label": "4G→4G邻区关系过少", "count": 2, "value": 2, "detail": ""}])
    handover = result[0]
    assert "4G→4G" in handover["direction"] and "10 条" in handover["direction"]
    assert "N1" in handover["evidence"]
    assert any("4G→4G 邻区关系少于 10 条" in action["text"] for action in handover["actions"])


def test_few_nr_neighbors_correlates_with_nr_handover_and_interop(profile_db):
    items = [
        {"id": "N1", "kind": "neighbor", "category": "few_nr_nr",
         "label": "5G→5G邻区关系过少", "count": 3, "value": 3, "detail": ""},
        {"id": "N2", "kind": "neighbor", "category": "few_nr_lte",
         "label": "5G→4G邻区关系过少", "count": 1, "value": 1, "detail": ""},
    ]
    _, nr_result = _converge(profile_db, [_finding("nr_handover_poor")], evidence=items)
    assert "5G→5G" in nr_result[0]["direction"] and "10 条" in nr_result[0]["direction"]
    assert "N1" in nr_result[0]["evidence"]
    assert any("5G→5G 邻区关系少于 10 条" in action["text"]
               for action in nr_result[0]["actions"])

    _, interop_result = _converge(profile_db, [_finding("nr_eps_fallback")], evidence=items)
    assert "NR→LTE 邻区关系仅 1 条" in interop_result[0]["direction"]
    assert "N2" in interop_result[0]["evidence"]
    assert any("5G→4G 邻区关系少于 10 条" in action["text"]
               for action in interop_result[0]["actions"])


def test_planning_conflicts_become_hypotheses_without_kpi_hit(profile_db):
    profile, result = _converge(
        profile_db, [],
        evidence=[{"id": "P1", "kind": "planning", "category": "reuse_distance", "label": "PCI 复用距离过小",
                   "count": 2, "value": 2, "detail": ""},
                  {"id": "P2", "kind": "planning", "category": "tac_singularity", "label": "TAC 插花",
                   "count": 1, "value": 1, "detail": ""}])
    assert [h["scene"] for h in result] == ["pci", "tac"]
    assert result[0]["evidence"] == ["P1"]


def test_shared_carrier_perception_scene_is_flagged(profile_db):
    profile, result = _converge(profile_db, [_finding("lte_drop_high")])
    drop = result[0]
    assert "分 PLMN" in drop["note"] and drop["confidence"] == "low"


def test_guard_accepts_assessment_ids_and_rejects_fabrication(profile_db):
    from app.services.assistant.diagnosis import narrative

    from app.services.assistant.diagnosis import service

    report = service.build_report(CELL, user=FakeUser(), use_llm=False, persist=False)
    findings = report["findings"]
    # 工参检查项与假设编号都可供结论引用
    report["assessment"]["workparam_checks"] = [
        {"id": "W1", "level": "warn", "check": "TAC 缺失", "message": "工参TAC缺失"}]
    report["assessment"]["evidence"] = list(report["assessment"]["workparam_checks"])
    ids = narrative._assessment_ids(report)
    assert "W1" in ids
    good = "结论：工参需核实，见 W1。"
    assert narrative._validate([good], findings, report) is None
    assert "引用 G9 不存在" in narrative._validate(["依据 G9"], findings, report)
    assert "内部字段名" in narrative._validate(["该指标 hit=true"], findings, report)


def test_markdown_and_narrative_render_assessment(profile_db):
    from app.services.assistant.diagnosis import report_schema, service

    report = service.build_report(CELL, user=FakeUser(), use_llm=False, persist=False)
    text = report_schema.to_markdown(report)
    assert "## 七、根因评估" in text and "## 八、综合诊断结论与建议" in text
    assert "共享载波" in text and "数据缺口" in text
    # 旧报告没有根因评估槽位：照常导出，不出现空的根因评估段
    legacy = {**report, "assessment": {}}
    legacy_text = report_schema.to_markdown(legacy)
    assert "根因评估" not in legacy_text and "综合诊断结论与建议" in legacy_text


def test_hypothesis_direction_cites_kpi_values_and_baseline(profile_db):
    from app.services.assistant.diagnosis import hypotheses

    profile = _build(profile_db)
    finding = {"id": "F1", "rule_id": "lte_overlap", "scene": "重叠覆盖", "status": "hit",
               "severity": "low", "evidence": [{"id": "K1", "hit": True, "label": "重叠覆盖比",
                                                "value": 49.2, "unit": "percent", "op": ">",
                                                "threshold": 30.0, "baseline": 24.9}]}
    result = hypotheses.converge(profile, [finding])
    assert result[0]["confidence"] == "medium"
    assert "重叠覆盖比49.2%高于门限30%（同组基线24.9%）" in result[0]["direction"]
    # 只命中重叠覆盖时不能说成"PCI 冲突导致切换异常"
    assert "切换异常" not in result[0]["direction"]


def test_missing_params_gap_explains_dataset_coverage(profile_db):
    from app.models.database import Workbook as Wb
    from app.services.assistant.diagnosis import param_evidence

    db = profile_db["session"]()
    db.add(Wb(id="wp0", user_id=1, city=CITY, operator=OPERATOR, name="4G系统内切换参数",
              file_type="station_params", status="ready", created_at="2026-12-10T13:10:48",
              metadata_json=json.dumps({"cellCount": 5})))
    db.commit()
    db.close()
    gap = param_evidence.collect(CELL, "NR", FakeUser())["gap"]
    assert "共 1 个" in gap["message"] and "未包含该小区" in gap["message"]


def test_no_bearing_mismatch_check_for_nearby_cells(profile_db):
    """方位角与最近邻方向的比对不可靠（天线本来可能背向邻站），诊断不再输出该检查。"""
    from app.services.assistant.diagnosis import cell_profile

    db = profile_db["session"]()
    site = _site(db, "SBEAR", lat=23.6 + 180 / _M_PER_DEG_LAT)
    db.add(_sector(site, "NEARBEAR", azimuth=360.0, is_shared="否"))
    db.commit()
    db.close()
    profile = _build(profile_db, cell="NEARBEAR")
    assert all(check["check"] != "方位角与最近邻方向偏差过大"
               for check in profile["workparam_checks"])


# ---------------------------------------------------------------- 同站异频负荷

@pytest.fixture()
def carrier_db(profile_db):
    """一个 LTE 站点下两个异频载波，忙时 PRB 分别为 90% 与 30%。"""
    from app.models.database import StationMetricRow

    db = profile_db["session"]()
    site = _site(db, "SLOAD", lat=23.8, network="LTE")
    for name, freq in (("LOAD_A", 1800.0), ("LOAD_B", 2100.0)):
        db.add(_sector(site, name, is_shared="否", frequency=freq, pci=1000 if name.endswith("A") else 1001))
    for name, value in (("LOAD_A", 0.9), ("LOAD_B", 0.3)):
        db.add(StationMetricRow(
            workbook_id="wm", user_id=1, city=CITY, operator=OPERATOR, cell_name=name,
            site_id="SLOAD", network_type="LTE", granularity="busy_hour",
            metric_time=datetime(2026, 12, 15), metric_name="下行PRB平均利用率",
            metric_id="lte_dl_prb", metric_value=value, created_at="2026-12-17"))
    db.commit()
    db.close()
    return profile_db


def _capacity_report(carrier_db, cell="LOAD_A"):
    from app.services.assistant.diagnosis import service

    return service.build_report(cell, user=FakeUser(), use_llm=False, persist=False,
                                start="2026-12-11", end="2026-12-17")


def test_carrier_load_evidence_and_advice(carrier_db):
    report = _capacity_report(carrier_db)
    assert report["ok"], report
    load = report["assessment"]["carrier_load"]
    assert load["target_prb"] == pytest.approx(90.0)
    assert load["best_peer"]["cell_name"] == "LOAD_B"
    assert load["best_peer"]["gap"] == pytest.approx(60.0)
    assert load["has_headroom"] is True
    assert any(item["id"] == "C1" for item in report["assessment"]["evidence"])
    capacity = next(h for h in report["assessment"]["hypotheses"] if h["scene"] == "capacity")
    assert "低 60.0 个百分点" in capacity["direction"]
    assert "负荷均衡" in capacity["actions"][0]["text"]
    assert "90.0%" in capacity["actions"][0]["text"] and "30.0%" in capacity["actions"][0]["text"]


def test_carrier_load_without_headroom_suggests_capacity(carrier_db):
    from app.models.database import StationMetricRow

    db = carrier_db["session"]()
    row = db.query(StationMetricRow).filter_by(cell_name="LOAD_B").one()
    row.metric_value = 0.85
    db.commit()
    db.close()
    report = _capacity_report(carrier_db)
    capacity = next(h for h in report["assessment"]["hypotheses"] if h["scene"] == "capacity")
    assert report["assessment"]["carrier_load"]["has_headroom"] is False
    assert "负荷均衡空间有限" in capacity["direction"]
    assert "扩容" in capacity["actions"][0]["text"]


@pytest.fixture()
def cross_rat_db(carrier_db):
    """同站 4G 高负荷 + 5G 低负荷：site_id 不同但站名与坐标一致（现场常见形态）。"""
    from app.models.database import StationMetricRow

    db = carrier_db["session"]()
    lte_site = db.query(Site).filter_by(site_id="SLOAD").first()
    nr_site = _site(db, "SLOAD_NR", lat=23.8, network="NR")
    nr_site.name = lte_site.name
    db.add(nr_site)
    db.add(_sector(nr_site, "NR_LOAD", is_shared="否", frequency=3408.96, pci=300))
    db.add(StationMetricRow(
        workbook_id="wm", user_id=1, city=CITY, operator=OPERATOR, cell_name="NR_LOAD",
        site_id="SLOAD_NR", network_type="NR", granularity="busy_hour",
        metric_time=datetime(2026, 12, 15), metric_name="下行PRB平均利用率",
        metric_id="nr_dl_prb", metric_value=0.2, created_at="2026-12-17"))
    db.commit()
    db.close()
    return carrier_db


def test_cross_rat_load_balance_direction(cross_rat_db):
    """4G 高负荷、同站 5G 低负荷 → 根因与建议都指向把话务均衡到 5G。"""
    report = _capacity_report(cross_rat_db, cell="LOAD_A")
    load = report["assessment"]["carrier_load"]
    cross = load["cross_rat"]
    assert cross and cross["best_peer"]["cell_name"] == "NR_LOAD"
    assert cross["best_peer"]["gap"] == pytest.approx(70.0)
    capacity = next(h for h in report["assessment"]["hypotheses"] if h["scene"] == "capacity")
    assert "将话务均衡到同站 5G 小区 NR_LOAD" in capacity["direction"]
    assert "从同站 4G 均衡到同站 5G" in capacity["actions"][0]["text"]


def test_cross_rat_advice_reverse_direction(cross_rat_db):
    """5G 高负荷、同站 4G 低负荷 → 方向反过来，均衡到 4G 小区。"""
    from app.models.database import StationMetricRow
    from app.services.assistant.diagnosis import carrier_balance

    db = cross_rat_db["session"]()
    rows = db.query(StationMetricRow).filter(
        StationMetricRow.cell_name.in_(("LOAD_A", "NR_LOAD"))).all()
    by_name = {row.cell_name: row for row in rows}
    by_name["LOAD_A"].metric_value = 0.2
    by_name["NR_LOAD"].metric_value = 0.95
    db.commit()
    db.close()
    advice = carrier_balance.build_carrier_advice(
        "NR_LOAD", "NR", FakeUser(), "2026-12-11", "2026-12-17")
    assert advice and "从同站 5G 小区均衡到同站 4G 小区" in advice, advice


def test_cross_rat_no_headroom_without_same_rat_peer(cross_rat_db):
    """只有异制式对端且负荷接近时，不因缺少同制式载波而报错或误判为无数据。"""
    from app.models.database import StationMetricRow

    db = cross_rat_db["session"]()
    db.query(Sector).filter_by(name="LOAD_B").delete()
    db.query(StationMetricRow).filter_by(cell_name="NR_LOAD").one().metric_value = 0.85
    db.commit()
    db.close()
    report = _capacity_report(cross_rat_db, cell="LOAD_A")
    assert not any(gap["code"] == "carrier_load"
                   for gap in report["assessment"]["data_gaps"])
    capacity = next(h for h in report["assessment"]["hypotheses"] if h["scene"] == "capacity")
    assert "负荷基本均衡" in capacity["direction"]


def test_carrier_load_gap_when_no_second_carrier(carrier_db):
    db = carrier_db["session"]()
    db.query(Sector).filter_by(name="LOAD_B").delete()
    db.commit()
    db.close()
    report = _capacity_report(carrier_db)
    assert any(gap["code"] == "carrier_load" for gap in report["assessment"]["data_gaps"])
    capacity = next(h for h in report["assessment"]["hypotheses"] if h["scene"] == "capacity")
    assert "未匹配到同站异频载波" in capacity["direction"]


def test_missing_cell_param_message_explains_coverage(profile_db):
    """目标小区在工参里但不在参数包里时，提示数据集覆盖范围与导入入口。"""
    from app.services.assistant import query_service

    db = profile_db["session"]()
    db.add(Workbook(id="wp0", user_id=1, city=CITY, operator=OPERATOR, name="4G系统内切换参数",
                    file_type="station_params", status="ready", created_at="2026-12-10T13:10:48",
                    metadata_json=json.dumps({"cellCount": 5})))
    db.commit()
    db.close()
    info = query_service.get_cell_params(CELL, user=FakeUser())
    assert info["found"] is False
    assert "共 1 个包" in info["message"] and "只覆盖 0 个小区" in info["message"]
    assert "网优助手" in info["message"]
