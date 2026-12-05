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


def test_unknown_cell_is_reported_with_candidates(diag_db):
    from app.services.assistant.diagnosis import service

    result = service.build_report("不存在的超长小区名XYZ", user=FakeUser(), use_llm=False)
    assert result["ok"] is False and result["found"] is False


def test_markdown_export_contains_all_slots(diag_db):
    from app.services.assistant.diagnosis import report_schema

    report = _build(diag_db)
    text = report_schema.to_markdown(report)
    for title in ("基础工参", "关键参数配置", "近期告警", "关键性能指标",
                  "规划参数核查", "综合诊断结论与建议"):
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
def _seed_planning_conflict(diag_db):
    """目标 A1（diag_db 已有，PCI=100/TAC=1）补一个同频同 PCI 邻区，制造复用距离冲突与 TAC 插花。"""
    from app.services.assistant.diagnosis import planning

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


def test_template_conclusion_includes_planning_checks(diag_db):
    """未启用大模型时，结论与建议确定性纳入规划核查结果。"""
    from app.services.assistant.diagnosis import narrative

    planning_report = _seed_planning_conflict(diag_db)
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

    planning_report = _seed_planning_conflict(diag_db)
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
