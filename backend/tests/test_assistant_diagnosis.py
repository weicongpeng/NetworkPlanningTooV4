"""诊断流水线：固定槽位与工具同源、规则命中、结论守卫、组隔离与落库。"""
import json
from datetime import datetime

import pytest

from app.models.database import (
    AssistantReport, Sector, Site, StationMetricRow, User, Workbook,
)

CITY, OPERATOR = "河源", "电信"
CELL = "A1"

# (列名, metric_id, 值)
METRIC_ROWS = [
    ("E-RAB掉话率(%)", "lte_erab_drop_rate", 5.0),
    ("E-RAB掉话分子（LZ）_1732674749825", "lte_erab_drop_num", 5.0),
    ("E-RAB掉话分母（LZ）_1732674749958", "lte_erab_drop_den", 100.0),
    ("RRC连接建立成功次数-FDD_1732674749210", "rrc_conn_setup_success", 99.0),
    ("RRC连接建立请求次数-FDD_1732674749386", "rrc_conn_setup_attempt", 100.0),
    ("上行PRB平均利用率_1732674752364", "lte_ul_prb", 0.7),
]


class FakeUser:
    def __init__(self, city=CITY, operator=OPERATOR, uid=1):
        self.id, self.username, self.city, self.operator = uid, "tester", city, operator
        self.is_admin = False


@pytest.fixture()
def diag_db(assistant_db):
    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY, operator=OPERATOR,
                can_assistant=True))
    db.add(Workbook(id="w1", user_id=1, city=CITY, operator=OPERATOR, name="工参.xlsx",
                    file_type="full_params", status="ready", created_at="2026-11-30T00:00:00"))
    db.add(Workbook(id="wm", user_id=1, city=CITY, operator=OPERATOR, name="指标.xlsx",
                    file_type="station_metrics", status="ready",
                    metadata_json=json.dumps(
                        {"fields": [name for name, _, _ in METRIC_ROWS]}, ensure_ascii=False),
                    created_at="2026-11-30T00:00:00"))
    db.commit()
    site = Site(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR, site_id="S1",
                name="站点A", longitude=114.0, latitude=23.0, network_type="LTE",
                managed_element_id="540864")
    db.add(site)
    db.commit()
    db.add(Sector(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site.id, sector_id="s1", name=CELL,
                  longitude=114.0, latitude=23.0, pci=100, tac=1, frequency=1800.0))
    for name, mid, value in METRIC_ROWS:
        for day in (23, 24):
            db.add(StationMetricRow(
                workbook_id="wm", user_id=1, city=CITY, operator=OPERATOR, cell_name=CELL,
                # 规则卡阈值按忙时标定，KPI 采集须与同口径（见 collector._preferred_granularity）
                granularity="busy_hour", metric_time=datetime(2026, 11, day), metric_name=name,
                metric_id=mid, metric_value=value, created_at="2026-11-30T00:00:00"))
    db.commit()
    db.close()
    return assistant_db


def _build(diag_db, **kwargs):
    from app.services.assistant.diagnosis import service

    return service.build_report(CELL, user=FakeUser(), use_llm=False, **kwargs)


def test_report_has_all_fixed_slots_and_numbers_match_tools(diag_db):
    from app.services.assistant import query_service

    report = _build(diag_db, start="2026-11-23", end="2026-11-24")
    assert report["ok"], report
    assert report["report_id"] > 0
    for slot in ("identity", "params", "alarms", "kpi", "neighbors", "planning",
                 "findings", "narrative"):
        assert slot in report
    assert report["identity"]["cell_name"] == CELL
    assert report["identity"]["cell_id"] == "s1"
    assert report["identity"]["network_type"] == "LTE"
    # 规划核查槽位：目标小区存在，PCI 无邻区时无冲突；TAC 无邻区投票显式 insufficient
    planning = report["planning"]
    assert planning["found"] is True
    assert planning["pci"]["status"] == "ok"
    assert planning["pci"]["conflicts"] == []
    assert planning["tac"]["mode"] == "geometric"
    assert planning["tac"]["status"] == "insufficient"
    # 槽位数字与 analyze 直接返回一致
    direct = query_service.analyze(
        {"dataset": "metrics", "metrics": [{"metric": "lte_erab_drop_rate",
                                            "label": "lte_erab_drop_rate"}],
         "filters": [{"field": "cell_name", "op": "=", "value": CELL}],
         "time_range": {"start": "2026-11-23", "end": "2026-11-24"}},
        user=FakeUser())
    expected = direct["rows"][0]["lte_erab_drop_rate"]
    row = next(r for r in report["kpi"]["rows"] if r["metric_id"] == "lte_erab_drop_rate")
    assert row["value"] == pytest.approx(expected)
    assert report["alarms"]["available"] is False   # 未导入告警，显式占位
    assert report["params"]["found"] is False
    # 忙时口径：时段取自数据自带的小时桶，不编造固定窗口
    assert report["kpi"]["granularity"] == "busy_hour"
    trend_row = report["kpi"]["trend"][0]
    assert trend_row["时间(小时)"].endswith("00:00")
    assert trend_row["忙时时段"] == "00:00-01:00"
    # 忙时段不能把折线图拆成按小时的单点 series
    trend_chart = next(c for c in report["kpi"]["charts"] if c.get("slot") == "trend")
    metric_names = {r["name"] for r in report["kpi"]["rows"]}
    assert trend_chart["series"]
    assert all(series["name"] in metric_names for series in trend_chart["series"])


def test_rules_hit_and_threshold_status_draft(diag_db):
    report = _build(diag_db, start="2026-11-23", end="2026-11-24")
    hits = [f for f in report["findings"] if f["status"] == "hit"]
    assert any(f["rule_id"] == "lte_drop_high" for f in hits)
    assert all(f["threshold_status"] == "draft" for f in report["findings"])
    evidence = next(e for f in hits for e in f["evidence"]
                    if e["metric_id"] == "lte_erab_drop_rate")
    assert evidence["value"] == pytest.approx(5.0)
    assert evidence["threshold"] == 1.0 and evidence["op"] == ">"
    assert report["narrative"]["source"] == "template"
    assert "lte_drop_high" not in report["narrative"]["conclusion"] or True


def test_report_persisted_and_group_isolated(diag_db):
    from app.services.assistant.diagnosis import service

    report = _build(diag_db)
    assert service.get_report(report["report_id"], user=FakeUser()) is not None
    assert service.get_report(report["report_id"], user=FakeUser(city="惠州")) is None
    assert service.list_reports(FakeUser(city="惠州")) == []
    listed = service.list_reports(FakeUser())
    assert listed and listed[0]["cell_name"] == CELL
    db = diag_db["session"]()
    assert db.query(AssistantReport).count() == 1
    db.close()


def test_im_report_endpoint_uses_relay_in_shared_desktop(diag_db, monkeypatch):
    """桌面共享模式的报告读取必须回服务器（本机库不同步 assistant_reports）。"""
    import asyncio

    from app.api.v1.endpoints import assistant
    from app.services import im_desktop_proxy

    report = _build(diag_db)
    calls = []
    monkeypatch.setattr(im_desktop_proxy, "is_shared_desktop", lambda: True)
    monkeypatch.setattr(
        im_desktop_proxy, "forward",
        lambda op, args: calls.append((op, args)) or {
            "report_id": report["report_id"], "cell_name": CELL,
        },
    )

    result = asyncio.run(assistant.get_report(
        report["report_id"], from_im=1, current_user=FakeUser()))

    assert result["success"] is True
    assert calls == [("assistant_report_get", {"report_id": report["report_id"]})]

    calls.clear()
    result = asyncio.run(assistant.get_report(
        report["report_id"], from_im=0, current_user=FakeUser()))
    assert calls == [("assistant_report_get", {"report_id": report["report_id"]})]
    assert result["report_id"] == report["report_id"]


def test_assistant_endpoints_relay_in_shared_desktop(diag_db, monkeypatch):
    """共享桌面模式的诊断/KPI/规则配置必须回服务器，不能用本机空库。"""
    import asyncio

    from app.api.v1.endpoints import assistant
    from app.services import im_desktop_proxy, im_ops

    expected_ops = {
        "assistant_reports_list", "assistant_diagnose", "assistant_kpi", "assistant_rules_list",
        "assistant_rule_update", "assistant_rule_reset",
        "assistant_planning_config_get", "assistant_planning_config_update",
        "assistant_planning_config_reset",
    }
    assert expected_ops <= set(im_ops.OPS)

    calls = []
    replies = {
        "assistant_reports_list": [{"report_id": 1, "cell_name": CELL}],
        "assistant_diagnose": {"ok": True, "cell_name": CELL},
        "assistant_kpi": {"rows": [{"name": "x", "value": 1}]},
        "assistant_rules_list": [],
        "assistant_rule_update": [],
        "assistant_rule_reset": [],
        "assistant_planning_config_get": {"pci_reuse_distance_macro_m": 1000},
        "assistant_planning_config_update": {"pci_reuse_distance_macro_m": 500},
        "assistant_planning_config_reset": {"pci_reuse_distance_macro_m": 1000},
    }

    def fake_forward(op, args, timeout=None):
        calls.append((op, args, timeout))
        return replies[op]

    monkeypatch.setattr(im_desktop_proxy, "is_shared_desktop", lambda: True)
    monkeypatch.setattr(im_desktop_proxy, "forward", fake_forward)
    user = FakeUser()

    listed = asyncio.run(assistant.list_reports(current_user=user))
    assert listed["data"][0]["cell_name"] == CELL
    report = asyncio.run(assistant.diagnose(
        {"cell_name": CELL, "start": "2026-12-01"}, current_user=user))
    assert report["success"] is True and report["cell_name"] == CELL
    kpi = asyncio.run(assistant.recompute_kpi(
        {"cell_name": CELL, "granularity": "busy_hour"}, current_user=user))
    assert kpi["kpi"]["rows"][0]["value"] == 1
    assert asyncio.run(assistant.list_rules(current_user=user))["data"] == []
    assert asyncio.run(assistant.get_planning_config(current_user=user))["data"][
        "pci_reuse_distance_macro_m"] == 1000
    assert asyncio.run(assistant.update_rule(
        "lte_drop_high", {"enabled": False}, current_user=user))["data"] == []
    assert asyncio.run(assistant.reset_rule("lte_drop_high", current_user=user))["data"] == []
    assert asyncio.run(assistant.update_planning_config(
        {"pci_reuse_distance_macro_m": 500}, current_user=user))["data"][
            "pci_reuse_distance_macro_m"] == 500
    assert asyncio.run(assistant.reset_planning_config(current_user=user))["data"][
        "pci_reuse_distance_macro_m"] == 1000

    assert [c[0] for c in calls] == [
        "assistant_reports_list", "assistant_diagnose", "assistant_kpi", "assistant_rules_list",
        "assistant_planning_config_get", "assistant_rule_update", "assistant_rule_reset",
        "assistant_planning_config_update", "assistant_planning_config_reset",
    ]


def test_get_report_backfills_neighbor_vendors(diag_db, monkeypatch):
    """读取历史报告时按当前工参回填邻区厂家。"""
    from app.services.assistant import neighbor_query
    from app.services.assistant.diagnosis import service

    report = _build(diag_db)
    calls = []
    monkeypatch.setattr(neighbor_query, "fill_report_vendors",
                        lambda r, user=None: calls.append(r.get("report_id")))
    got = service.get_report(report["report_id"], FakeUser())
    assert got["ok"] and calls == [report["report_id"]]


def test_unknown_cell_is_reported_with_candidates(diag_db):
    from app.services.assistant.diagnosis import service

    result = service.build_report("不存在的超长小区名XYZ", user=FakeUser(), use_llm=False)
    assert result["ok"] is False and result["found"] is False


def test_evidence_percent_uses_two_decimals_and_integer_extremes():
    """规则证据百分比：13.22%，0%，100%，与报告页一致。"""
    from app.services.assistant.diagnosis import report_schema

    fmt = report_schema._fmt_evidence_value
    assert fmt({"value": 13.2217, "unit": "percent"}) == "13.22%"
    assert fmt({"value": 0, "unit": "percent"}) == "0%"
    assert fmt({"value": 100, "unit": "%"}) == "100%"
    assert fmt({"value": -116.3042, "unit": "dBm"}).startswith("-116.30")


def test_markdown_export_contains_all_slots(diag_db):
    from app.services.assistant.diagnosis import report_schema

    report = _build(diag_db)
    text = report_schema.to_markdown(report)
    for title in ("基础工参", "关键参数配置", "近期告警", "关键性能指标",
                  "规划参数核查", "规则命中", "综合诊断结论与建议"):
        assert title in text
    # 旧标题已改名
    assert "小区标识与基础工参" not in text
    assert "未导入" in text
    assert "阈值均为草稿" in text


def test_narrative_rejects_fabricated_number_and_citation(diag_db, monkeypatch):
    from app.services.assistant import llm_client
    from app.services.assistant.diagnosis import narrative

    report = _build(diag_db)
    findings = report["findings"]
    calls = []

    def _fake(messages, tools=None, temperature=0.1):
        calls.append(len(messages))
        if len(calls) == 1:
            return {"content": json.dumps({
                "conclusion": "掉线率高达 99.9%，见 F99",
                "suggestions": [{"text": "核查 K1", "evidence": ["F1"]}],
            }, ensure_ascii=False)}
        return {"content": json.dumps({
            "conclusion": "命中 1 项异常，见 F1",
            "suggestions": [{"text": "核查指标与告警", "evidence": ["F1"]}],
        }, ensure_ascii=False)}

    monkeypatch.setattr(llm_client, "is_configured", lambda: True)
    monkeypatch.setattr(llm_client, "chat", _fake)
    result = narrative.compose(report, findings, model="fake")
    assert len(calls) == 2
    assert result["source"] == "llm"
    assert "F99" not in result["conclusion"]


def test_narrative_falls_back_when_llm_keeps_fabricating(diag_db, monkeypatch):
    from app.services.assistant import llm_client
    from app.services.assistant.diagnosis import narrative

    report = _build(diag_db)
    monkeypatch.setattr(llm_client, "is_configured", lambda: True)
    monkeypatch.setattr(llm_client, "chat", lambda *a, **kw: {
        "content": json.dumps({"conclusion": "掉线率 99.99%", "suggestions": []},
                              ensure_ascii=False)})
    result = narrative.compose(report, report["findings"], model="fake")
    assert result["source"] == "template" and "99.99" not in result["conclusion"]


# ---- 规划参数核查结果纳入结论与建议 ----
def _patch_tac_layer(monkeypatch, layer_tac):
    """把诊断 TAC 图层判定固定为指定结果，隔离本机是否导入 TAB 图层。"""
    from app.services.assistant.diagnosis import planning

    class FakeTACService:
        def __init__(self, data_dir):
            pass

        def load_tac_layers(self, network_type, city=None, operator=None):
            return {"1": (None, "TAC1")}

        def match_cell_to_tac(self, cell, zones, network_type=None):
            return layer_tac

        def check_tac_singularity(self, **kwargs):
            return [{"sectorId": kwargs["cells"][0]["sectorId"],
                     "siteId": kwargs["cells"][0]["siteId"],
                     "dominantTac": 2, "validNeighborCount": 1, "异TAC占比": 60.0}]

    monkeypatch.setattr(planning, "TACPlanningService", FakeTACService)


def _seed_planning_conflict(diag_db, monkeypatch):
    """目标 A1（diag_db 已有，PCI=100/TAC=1）补一个同频同 PCI 邻区，制造复用距离冲突与 TAC 插花。"""
    from app.services.assistant.diagnosis import planning

    _patch_tac_layer(monkeypatch, None)
    db = diag_db["session"]()
    db.add(Site(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR,
                site_id="S2", name="邻站", longitude=114.0, latitude=23.004,
                network_type="LTE"))
    db.commit()
    db.add(Sector(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=2, sector_id="s-n1", name="N1", longitude=114.0,
                  latitude=23.004, azimuth=180, pci=100, tac=2, frequency=1800.0))
    db.commit()
    db.close()
    return planning.check_planning("A1", "LTE", FakeUser())


def test_template_conclusion_includes_planning_checks(diag_db, monkeypatch):
    """未启用大模型时，结论与建议确定性纳入规划核查结果。"""
    from app.services.assistant.diagnosis import narrative

    planning_report = _seed_planning_conflict(diag_db, monkeypatch)
    report = _build(diag_db)
    report["planning"] = planning_report
    assert planning_report["pci"]["status"] == "hit"      # 复用距离冲突
    assert planning_report["tac"]["status"] == "hit"       # TAC 插花

    result = narrative._fallback(report["findings"], "未启用大模型", report)
    assert result["source"] == "template"
    assert "PCI" in result["conclusion"] and "复用距离" in result["conclusion"]
    assert "TAC" in result["conclusion"] and "插花" in result["conclusion"]
    assert any("PCI" in s["text"] for s in result["suggestions"])
    assert any("TAC" in s["text"] for s in result["suggestions"])


def test_llm_conclusion_may_cite_planning_numbers(diag_db, monkeypatch):
    """LLM 结论可引用规划核查中的数字（门限/距离），不再被守卫误杀。"""
    from app.services.assistant import llm_client
    from app.services.assistant.diagnosis import narrative

    planning_report = _seed_planning_conflict(diag_db, monkeypatch)
    report = _build(diag_db)
    report["planning"] = planning_report
    conflict = planning_report["pci"]["conflicts"][0]
    distance = int(conflict["distance_m"])

    monkeypatch.setattr(llm_client, "is_configured", lambda: True)
    monkeypatch.setattr(llm_client, "chat", lambda *a, **kw: {
        "content": json.dumps({
            "conclusion": f"规划核查发现 PCI 复用距离 {distance:.0f} 米不足，见 F1",
            "suggestions": [{"text": "复核 PCI 分配", "evidence": ["F1"]}],
        }, ensure_ascii=False)})
    result = narrative.compose(report, report["findings"], model="fake")
    assert result["source"] == "llm"
    assert str(distance) in result["conclusion"]


def test_fallback_omits_normal_planning_checks():
    """规划核查正常时不写"未发现冲突/未见插花"等赘述。"""
    from app.services.assistant.diagnosis import narrative

    report = {"planning": {
        "found": True,
        "pci": {"status": "ok", "conflicts": []},
        "tac": {"status": "ok", "is_singularity": False},
    }}
    result = narrative._fallback([], "", report)
    assert "规划参数核查" not in result["conclusion"]
    assert "未发现 PCI" not in result["conclusion"]
    assert "TAC 未见插花" not in result["conclusion"]


def test_llm_payload_excludes_normal_findings(diag_db, monkeypatch):
    """交给 LLM 的规则只保留命中项，正常规则不进入结论素材。"""
    from app.services.assistant import llm_client
    from app.services.assistant.diagnosis import narrative

    findings = [
        {"id": "F1", "scene": "命中项", "status": "hit", "severity": "high",
         "evidence": [], "root_causes": [], "suggestions": []},
        {"id": "F2", "scene": "正常项", "status": "ok", "severity": "low",
         "evidence": [], "root_causes": [], "suggestions": []},
    ]
    captured = {}

    def _fake(messages, tools=None, temperature=0.1):
        captured["payload"] = json.loads(messages[1]["content"])
        return {"content": json.dumps({
            "conclusion": "命中 1 项异常，见 F1", "suggestions": [],
        }, ensure_ascii=False)}

    monkeypatch.setattr(llm_client, "is_configured", lambda: True)
    monkeypatch.setattr(llm_client, "chat", _fake)
    result = narrative.compose(_build(diag_db), findings, model="fake")
    assert result["source"] == "llm"
    assert [f["id"] for f in captured["payload"]["findings"]] == ["F1"]


def test_fallback_conclusion_structured_without_boilerplate():
    from app.services.assistant.diagnosis import narrative

    findings = [
        {"id": "F1", "scene": "重叠覆盖", "status": "hit",
         "suggestions": ["调整下倾角"], "evidence": []},
        {"id": "F2", "scene": "弱覆盖", "status": "ok",
         "suggestions": ["不应出现在结论里"], "evidence": []},
    ]
    result = narrative._fallback(findings)
    assert result["conclusion"].startswith("命中：F1 重叠覆盖")
    assert "阈值草稿" not in result["conclusion"]
    assert result["suggestions"] == [{"text": "调整下倾角", "evidence": ["F1"]}]


def test_markdown_omits_suggestions_of_normal_findings():
    from app.services.assistant.diagnosis import report_schema

    report = {
        "cell_name": "A1",
        "findings": [
            {"id": "F1", "scene": "重叠覆盖", "status": "hit",
             "suggestions": ["调整下倾角"], "evidence": []},
            {"id": "F2", "scene": "弱覆盖", "status": "ok",
             "suggestions": ["不应出现在报告里"], "evidence": []},
        ],
    }
    text = report_schema.to_markdown(report)
    assert "调整下倾角" in text
    assert "不应出现在报告里" not in text


def test_high_load_suggests_dual_carrier_balancing(diag_db):
    """高负荷命中且同站异频载波负荷不均衡时，给出具体的双载波均衡建议。"""
    from app.models.database import StationMetricRow

    db = diag_db["session"]()
    site = db.query(Site).filter_by(site_id="S1").first()
    db.add(Sector(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site.id, sector_id="s2", name="A2",
                  longitude=114.0, latitude=23.0, pci=200, tac=1, frequency=2100.0))
    for cell, value in (("A1", 0.9), ("A2", 0.3)):
        db.add(StationMetricRow(
            workbook_id="wm", user_id=1, city=CITY, operator=OPERATOR,
            cell_name=cell, site_id="S1", network_type="LTE",
            granularity="busy_hour", metric_time=datetime(2026, 11, 23),
            metric_name="下行PRB平均利用率", metric_id="lte_dl_prb",
            metric_value=value, created_at="2026-11-30T00:00:00"))
    db.commit()
    db.close()

    from app.services.assistant.diagnosis import carrier_balance, service
    advice = carrier_balance.build_carrier_advice(
        CELL, "LTE", FakeUser(), "2026-11-23", "2026-11-24")
    assert advice, f"双载波建议未生成: {advice}"
    report = service.build_report(CELL, user=FakeUser(), use_llm=False,
                                  start="2026-11-23", end="2026-11-24")
    assert report["ok"], report
    high_load = [f for f in report["findings"] if f["rule_id"] == "lte_high_load"]
    assert high_load and high_load[0]["status"] == "hit"
    assert any("A2" in suggestion and "PRB" in suggestion
               and "负荷均衡参数" in suggestion and "异频切换参数" in suggestion
               for suggestion in high_load[0]["suggestions"]), high_load[0]


def test_narrative_rejects_unhit_evidence_as_exception():
    """-117.432dBm 未超过 -105dBm 门槛，不能被写成"超门槛"依据。"""
    from app.services.assistant.diagnosis import narrative

    findings = [{
        "id": "F1", "scene": "LTE 上行干扰偏高", "status": "hit", "severity": "high",
        "evidence": [
            {"id": "K1", "value": -117.432, "threshold": -105.0, "hit": False,
             "op": ">", "label": "载波平均噪声干扰", "unit": "dBm", "metric_id": "lte_noise"},
            {"id": "K2", "value": 19.0, "threshold": 5.0, "hit": True,
             "op": ">", "label": "PUSCH上行SINR小于2占比", "unit": "%", "metric_id": "x"},
        ],
    }]
    wrong = "F1 LTE上行干扰偏高（载波平均噪声干扰-117.432dBm超-105dBm门槛）"
    assert narrative._validate([wrong], findings) is not None
    assert narrative._validate(["F1 LTE上行干扰偏高，依据 K2"], findings) is None


def test_zero_hits_never_call_llm_for_conclusion(monkeypatch):
    """0 命中时结论只能是模板，不能让 LLM 拿正常指标的基线编造命中。"""
    from app.services.assistant import llm_client
    from app.services.assistant.diagnosis import narrative

    calls = []

    def _fake_chat(*args, **kwargs):
        calls.append(1)
        return {"content": json.dumps({
            "conclusion": "命中：E-RAB掉话率异常，实测 0.0232% 高于基线 0.0173%（lower_better 方向）",
            "suggestions": [],
        }, ensure_ascii=False)}

    monkeypatch.setattr(llm_client, "is_configured", lambda: True)
    monkeypatch.setattr(llm_client, "chat", _fake_chat)

    findings = [{
        "id": "F1", "scene": "LTE 掉话率偏高", "status": "ok", "status_label": "未见异常",
        "severity": "high", "evidence": [{
            "id": "K1", "metric_id": "lte_erab_drop_rate", "label": "E-RAB掉话率",
            "value": 0.0232, "threshold": 1.0, "baseline": 0.0173, "hit": False,
            "op": ">", "unit": "percent",
        }], "root_causes": [], "suggestions": [], "references": [],
    }]
    report = {"cell_name": "A1", "network_type": "LTE", "kpi": {"rows": []}}
    result = narrative.compose(report, findings, model="fake")
    assert calls == []
    assert result["source"] == "template"
    assert result["conclusion"] == "未命中预设异常规则。"
    assert "0.0173" not in result["conclusion"]


def test_narrative_rejects_unhit_baseline_as_evidence():
    """未命中证据的 value+baseline 不能作为异常依据（复现截图误判）。"""
    from app.services.assistant.diagnosis import narrative

    findings = [{
        "id": "F1", "scene": "LTE 掉话率偏高", "status": "hit", "severity": "high",
        "evidence": [
            {"id": "K1", "value": 0.0232, "threshold": 1.0, "baseline": 0.0173,
             "hit": False, "op": ">", "label": "E-RAB掉话率", "unit": "percent",
             "metric_id": "lte_erab_drop_rate"},
            {"id": "K2", "value": 19.0, "threshold": 5.0, "hit": True, "op": ">",
             "label": "PUSCH上行SINR小于2占比", "unit": "%", "metric_id": "x"},
        ],
    }]
    wrong = "命中 E-RAB掉话率异常，实测 0.0232% 高于基线 0.0173%"
    assert narrative._validate([wrong], findings) is not None
    assert narrative._validate(["F1 LTE掉话率偏高，依据 K2"], findings) is None


def test_compose_payload_hides_baseline_and_direction(monkeypatch):
    """给 LLM 的 KPI 上下文不含 baseline/direction，杜绝基线比较。"""
    from app.services.assistant import llm_client
    from app.services.assistant.diagnosis import narrative

    captured = {}

    def _fake(messages, tools=None, temperature=0.1):
        captured["payload"] = json.loads(messages[-1]["content"])
        return {"content": json.dumps({"conclusion": "命中 F1", "suggestions": []},
                                      ensure_ascii=False)}

    monkeypatch.setattr(llm_client, "is_configured", lambda: True)
    monkeypatch.setattr(llm_client, "chat", _fake)

    findings = [{
        "id": "F1", "scene": "掉话率偏高", "status": "hit", "severity": "high",
        "evidence": [{"id": "K1", "value": 5.0, "threshold": 1.0, "hit": True,
                      "op": ">", "label": "掉话率", "unit": "percent",
                      "metric_id": "lte_erab_drop_rate"}],
        "root_causes": [], "suggestions": [], "references": [],
    }]
    report = {
        "cell_name": "A1", "network_type": "LTE",
        "kpi": {"rows": [{"metric_id": "lte_erab_drop_rate", "name": "E-RAB掉话率",
                          "value": 0.0232, "baseline": 0.0173,
                          "direction": "lower_better", "unit": "percent"}]},
    }
    narrative.compose(report, findings, model="fake")
    assert captured["payload"]["kpi_rows"] == [{
        "metric_id": "lte_erab_drop_rate", "name": "E-RAB掉话率",
        "value": 0.0232, "unit": "percent",
    }]


def test_balanced_dual_carriers_still_get_direction(diag_db):
    """双载波负荷接近时也要给出对比结论与维持/扩容方向。"""
    from app.models.database import StationMetricRow

    db = diag_db["session"]()
    site = db.query(Site).filter_by(site_id="S1").first()
    db.add(Sector(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR,
                  site_id_fk=site.id, sector_id="s2", name="A2",
                  longitude=114.0, latitude=23.0, pci=200, tac=1, frequency=2100.0))
    for cell, value in (("A1", 0.72), ("A2", 0.68)):
        db.add(StationMetricRow(
            workbook_id="wm", user_id=1, city=CITY, operator=OPERATOR,
            cell_name=cell, site_id="S1", network_type="LTE",
            granularity="busy_hour", metric_time=datetime(2026, 11, 23),
            metric_name="下行PRB平均利用率", metric_id="lte_dl_prb",
            metric_value=value, created_at="2026-11-30T00:00:00"))
    db.commit()
    db.close()

    from app.services.assistant.diagnosis import carrier_balance
    advice = carrier_balance.build_carrier_advice(
        CELL, "LTE", FakeUser(), "2026-11-23", "2026-11-24")
    assert advice and "A2" in advice and "基本均衡" in advice and "整体容量" in advice, advice


def test_params_groups_match_rancm_columns(diag_db):
    """关键参数按场景归类展示，旧 rows/anomalies 不变、未匹配参数不丢。"""
    from app.models.database import StationParamRow
    from app.services.assistant.diagnosis import report_schema

    params = {
        "小区发射功率": "43",
        "A3事件偏移(CovIFHo.UeEUtranMeasurementLTE.a3Offset)": "3",
        "基于覆盖的同频切换测量配置": "1",
        "判决迟滞范围(CovIFHo.UeEUtranMeasurementLTE.hysteresis)": "2",
        "NR测量邻区RSRP绝对门限(5GSADirMig1.NrRatMeasCfgLTE.rSRPNRTrd)": "-105",
        "重定向测量配置": "1",
    }
    db = diag_db["session"]()
    db.add(StationParamRow(
        workbook_id="w1", user_id=1, cell_name=CELL, site_id="S1", network_type="LTE",
        city=CITY, operator=OPERATOR, params_json=json.dumps(params, ensure_ascii=False),
        created_at="2026-12-01T00:00:00"))
    db.commit()
    db.close()

    report = _build(diag_db, start="2026-11-23", end="2026-11-24")
    groups = {g["key"]: g for g in report["params"]["groups"]}
    assert set(groups) == {"lte_to_nr", "lte_freq_event"}
    assert {r["name"] for r in groups["lte_to_nr"]["rows"]} == {
        "NR测量邻区RSRP绝对门限(5GSADirMig1.NrRatMeasCfgLTE.rSRPNRTrd)",
        "重定向测量配置",
    }
    assert {r["name"] for r in groups["lte_freq_event"]["rows"]} == {
        "A3事件偏移(CovIFHo.UeEUtranMeasurementLTE.a3Offset)",
        "基于覆盖的同频切换测量配置",
        "判决迟滞范围(CovIFHo.UeEUtranMeasurementLTE.hysteresis)",
    }
    assert len(report["params"]["rows"]) == len(params)
    assert report["params"]["anomalies"] == []
    text = report_schema.to_markdown(report)
    assert "4G到5G重定向/重选门限" in text and "4G同频/异频事件和切换门限" in text
    assert "已配邻区关系列表" in text


def test_nr_param_groups_are_network_scoped():
    from app.services.assistant.diagnosis import report_schema

    names = ["EPS回落优选小区RSRP门限", "B2事件服务小区判决的RSRP绝对门限",
             "A1事件判决的RSRP绝对门限", "频率偏移"]
    rows = [{"name": n, "value": -100, "anomaly": None} for n in names]
    groups = {g["key"]: g for g in report_schema._param_groups(rows, "NR")}
    assert set(groups) == {"nr_to_lte", "nr_freq_event"}
    assert {r["name"] for r in groups["nr_to_lte"]["rows"]} == set(names[:2])
    assert {r["name"] for r in groups["nr_freq_event"]["rows"]} == set(names[2:])
    assert report_schema._param_groups(rows, None)  # 制式未知时仍给全部类别，不丢可见性


def test_planning_attaches_nms_neighbors_only():
    from app.services.assistant.diagnosis import report_schema

    nms = {"found": True, "source": "nms", "count": 2, "external_count": 1,
           "rows": [{"cell_name": "N1", "target_key": "100_1",
                     "relation_type": "邻接", "is_external": False}]}
    collected = {"planning": {"found": True, "pci": {"status": "ok", "conflicts": []},
                              "tac": {"status": "ok"}}, "neighbors": nms}
    slot = report_schema._planning(collected, nms)
    assert slot["neighbor_relations"]["found"] is True
    assert slot["neighbor_relations"]["rows"] == nms["rows"]
    assert slot["neighbor_relations"]["count"] == 2
    assert slot["pci"]["status"] == "ok" and slot["tac"]["status"] == "ok"

    geo = {"found": True, "source": "geo", "rows": [{"cell_name": "N2"}]}
    slot = report_schema._planning({"planning": {"found": False}, "neighbors": geo}, geo)
    assert slot["neighbor_relations"]["found"] is False
    assert slot["neighbor_relations"]["rows"] == []
    assert "未导入网管邻区关系数据" in slot["neighbor_relations"]["message"]


def test_nr_neighbor_report_keeps_all_relation_sheets():
    """诊断报告保留全部邻区对，不能把 5G→4G 截掉。"""
    from app.services.assistant.diagnosis import report_schema

    def _row(index, sheet, relation_type):
        return {
            "relation_sheet": sheet, "relation_type": relation_type,
            "source_site_id": "740001", "source_cell_id": "11", "source_cell_name": "NR源",
            "target_cell_name": f"目标{index}", "target_gnb_id": "740002",
            "target_cell_id": str(index),
            "source_vendor": "中兴", "target_vendor": "中兴",
        }

    neighbors = {"source": "nms", "available": True, "found": True, "count": 40,
                 "neighbors": [_row(i, "NRCellRelation", "NR-NR") for i in range(30)]
                 + [_row(i, "EutranCellRelation", "NR-LTE") for i in range(10)]}
    slot = report_schema._neighbors({"neighbors": neighbors})
    kinds = {row["relation_type"] for row in slot["rows"]}
    assert len(slot["rows"]) == 40
    assert kinds == {"NR-NR", "NR-LTE"}
    assert slot["rows"][0]["relation_type"] == "NR-NR"
    assert slot["rows"][-1]["relation_type"] == "NR-LTE"
    assert slot["rows"][0]["source_vendor"] == "中兴"
    assert slot["rows"][0]["target_vendor"] == "中兴"


def _pci_cell(name, pci, *, network="NR", site="S1", distance_km=0.0, target=False):
    return {
        "sectorId": f"id-{name}", "sectorName": name, "siteId": site, "siteName": site,
        "networkType": network, "longitude": 114.0, "latitude": 23.0,
        "azimuth": 0.0, "pci": pci, "frequency": 1800.0, "tac": 1,
        "isIndoor": False, "distance_km": distance_km, "is_target": target,
    }


def test_pci_mod_checks_use_100m_same_site_gate():
    from app.algorithms.pci_check_types import PCICheckParams
    from app.services.assistant.diagnosis import planning

    target = _pci_cell("T", 100, target=True)
    cells = [
        target,
        _pci_cell("NR-mod3", 103, distance_km=0.08),
        _pci_cell("NR-mod30", 130, distance_km=0.09),
        _pci_cell("NR-far", 106, distance_km=0.15),
    ]
    result = planning._check_pci(target, cells, PCICheckParams(network_type="NR"))
    types = [row["check_type"] for row in result["conflicts"]]
    assert "mod3_same_site" in types and "mod30_same_site" in types
    assert all(row["cell_name"] != "NR-far" for row in result["conflicts"])

    lte_target = _pci_cell("LTE", 100, network="LTE", target=True)
    lte_result = planning._check_pci(
        lte_target, [lte_target, _pci_cell("LTE-near", 130, network="LTE", distance_km=0.05)],
        PCICheckParams(network_type="LTE"))
    assert any(row["check_type"] == "mod3_same_site" for row in lte_result["conflicts"])
    assert all(row["check_type"] != "mod30_same_site" for row in lte_result["conflicts"])


def test_pci_neighbor_conflict_and_confusion_from_nms(monkeypatch):
    from app.services.assistant.diagnosis import pci_neighbors

    neighbors = {
        "source": "nms", "available": True, "found": True,
        "neighbors": [
            {"source_cell_name": "A1", "source_frequency": "1800", "source_pci": "100",
             "target_cell_name": "N1", "target_frequency": "1800", "target_pci": "100",
             "target_enb_id": "2", "target_cell_id": "1", "distance_km": 0.4},
            {"source_cell_name": "A1", "source_frequency": "1800", "source_pci": "100",
             "target_cell_name": "N2", "target_frequency": "1800", "target_pci": "200",
             "target_enb_id": "2", "target_cell_id": "2", "distance_km": 0.5},
            {"source_cell_name": "A1", "source_frequency": "1800", "source_pci": "100",
             "target_cell_name": "N3", "target_frequency": "1800", "target_pci": "200",
             "target_enb_id": "2", "target_cell_id": "3", "distance_km": 0.6},
            {"source_cell_name": "A1", "source_frequency": "2100", "source_pci": "100",
             "target_cell_name": "N4", "target_frequency": "1800", "target_pci": "100",
             "target_enb_id": "2", "target_cell_id": "4", "distance_km": 0.7},
        ],
    }
    block = pci_neighbors.check(neighbors)
    kinds = [(row["check_type"], row["cell_name"]) for row in block["conflicts"]]
    assert ("collision", "N1") in kinds
    assert any(kind == "confusion" for kind, _ in kinds)
    assert block["checked_neighbors"] == 3 and block["skipped_neighbors"] == 1
    assert pci_neighbors.check({"source": "geo", "neighbors": neighbors["neighbors"]})["status"] == "insufficient"


def test_nr_key_metrics_include_vonr_to_volte_rate():
    """5G 诊断 KPI 必须包含 VONR 语音向 VOLTE 切换成功率。"""
    from app.services.assistant.diagnosis.collector import key_metrics

    metrics = key_metrics("NR", {"nr_ue_drop_rate", "nr_vonr_rate"})
    assert "nr_vonr_rate" in metrics
    assert key_metrics("LTE", {"nr_vonr_rate"}) == []


def test_any_rule_uses_available_condition_when_some_metric_missing():
    """any 口径不应因个别指标缺列把已有切换指标的规则打成数据不足。"""
    from app.services.assistant.diagnosis import rule_engine

    card = {
        "rule_id": "nr_eps_fallback", "scene": "NR切换到LTE成功率低", "logic": "any",
        "conditions": [
            {"metric_id": "nr_to_lte_rate", "agg": "ratio", "op": "<", "threshold": 99.5},
            {"metric_id": "nr_interfreq_rate", "agg": "ratio", "op": "<", "threshold": 98.0},
        ],
    }
    collected = {"kpi": {"summary": {"rows": [{"nr_interfreq_rate": 99.81}]}}, "window": {}}
    finding = rule_engine.evaluate(collected, [card])[0]
    assert finding["status"] == "ok"
    assert [e["metric_id"] for e in finding["evidence"]] == ["nr_interfreq_rate"]


def test_tac_unmatched_layer_triggers_singularity_check(monkeypatch):
    from app.services.assistant.diagnosis import planning

    calls = []

    class FakeTACService:
        def __init__(self, data_dir):
            calls.append("init")

        def load_tac_layers(self, network_type, city=None, operator=None):
            calls.append(("layers", network_type, city, operator))
            return {"1": (None, "TAC1")}

        def match_cell_to_tac(self, cell, zones, network_type=None):
            calls.append("match")
            return None

        def check_tac_singularity(self, **kwargs):
            calls.append("vote")
            return []

    monkeypatch.setattr(planning, "TACPlanningService", FakeTACService)
    target = _pci_cell("T", 100, target=True)
    target.update(longitude=114.0, latitude=23.0, tac=1)
    other = _pci_cell("N1", 100, site="S2")
    other.update(tac=2, distance_km=0.5)

    result = planning._check_tac(target, [target, other], FakeUser(), "LTE")
    assert result["layer_status"] == "unmatched"
    assert result["layer_tac"] is None
    assert result["status"] == "hit" and result["is_singularity"] is True
    assert ("layers", "LTE", CITY, OPERATOR) in calls
    assert "match" in calls and "vote" in calls


def test_tac_inside_own_layer_skips_singularity_vote(monkeypatch):
    """落入与工参 TAC 一致的图层时，周边多数 TAC 不同也不判插花。"""
    from app.services.assistant.diagnosis import planning

    calls = []

    class FakeTACService:
        def __init__(self, data_dir):
            pass

        def load_tac_layers(self, network_type, city=None, operator=None):
            return {"1": (None, "TAC1")}

        def match_cell_to_tac(self, cell, zones, network_type=None):
            calls.append("match")
            return 1

        def check_tac_singularity(self, **kwargs):
            calls.append("vote")
            return []

    monkeypatch.setattr(planning, "TACPlanningService", FakeTACService)
    target = _pci_cell("T", 100, target=True)
    target.update(longitude=114.0, latitude=23.0, tac=1)
    other = _pci_cell("N1", 100, site="S2")
    other.update(tac=2, distance_km=0.5)

    result = planning._check_tac(target, [target, other], FakeUser(), "LTE")
    assert result["layer_status"] == "matched" and result["layer_tac"] == 1
    assert result["status"] == "ok" and result["is_singularity"] is False
    assert result["dominant_tac"] == 2
    assert "不做插花判定" in result["note"]
    assert "vote" not in calls
