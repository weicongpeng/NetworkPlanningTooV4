"""知识库：覆盖优先级、规则卡 schema、检索命中、三层 Prompt 长度。"""
import json

import pytest

from app.services.assistant import chat_service


@pytest.fixture(autouse=True)
def _reset_knowledge_cache():
    from app.services.assistant.knowledge import loader, retriever

    loader._cache = None
    retriever._cache = None
    yield
    loader._cache = None
    retriever._cache = None


def test_builtin_documents_load_and_groups():
    from app.services.assistant.knowledge import loader

    docs = loader.load_documents()
    assert "params-lte-key" in docs and "alarms-zte-meaning" in docs
    assert "rule:lte_drop_high" in docs and "rule:nr_drop_high" in docs
    assert "metric:lte_erab_drop_rate" in docs
    assert len(loader.rules("LTE")) >= 10
    assert len(loader.rules("NR")) >= 8
    assert all(r["status"] == "draft" for r in loader.rules())


def test_rule_cards_are_well_formed():
    from app.services.assistant.knowledge import loader
    from app.services.assistant.semantic import metric_registry

    for card in loader.rules():
        assert card.get("scene") and card.get("severity")
        assert card["conditions"], card["rule_id"]
        for cond in card["conditions"]:
            mid = cond["metric_id"]
            assert metric_registry.get(mid), f"{card['rule_id']} 引用了不存在的口径 {mid}"
            assert isinstance(cond["threshold"], (int, float)), card["rule_id"]
            assert cond["op"] in (">", ">=", "<", "<=", "=", "!=")
        assert card.get("root_causes") and card.get("suggestions"), card["rule_id"]


def test_user_override_wins(tmp_path, monkeypatch):
    from app.core.config import settings
    from app.services.assistant.knowledge import loader

    override_dir = tmp_path / "assistant_knowledge"
    override_dir.mkdir()
    (override_dir / "params.md").write_text(
        "---\nid: params-lte-key\ntitle: LTE 关键参数（复核版）\ncategory: params\n"
        "network_types: LTE\nstatus: stable\n---\n经复核：功率范围为 40~49 dBm。\n",
        encoding="utf-8")
    monkeypatch.setattr(settings, "DATA_DIR", tmp_path)
    loader._cache = None
    doc = loader.get("params-lte-key")
    assert doc["title"] == "LTE 关键参数（复核版）"
    assert "40~49 dBm" in doc["text"]
    assert doc["network_types"] == ["LTE"]


@pytest.mark.parametrize("query,category,expected", [
    ("掉线率 分子分母 口径", "metric", "metric:lte_erab_drop_rate"),
    ("RRC连接建立成功率 口径", "metric", "metric:conn_success_rate"),
    ("上行干扰 噪声电平 排查", "strategy", "rule:lte_uplink_interference"),
    ("小区关断 退服 告警含义", "alarm", "alarms-zte-meaning"),
    ("1588时钟源异常 影响", "alarm", "alarms-zte-meaning"),
    ("LTE 功率 下倾角 参数范围", "params", "params-lte-key"),
    ("NR 关键参数 PCI TAC", "params", "params-nr-key"),
    ("重建立比例 分子 分母", "metric", "metric:nr_rrc_rebuild_ratio"),
    ("高负荷 PRB 利用率 扩容", "strategy", "rule:lte_high_load"),
    ("NR EPS Fallback 回落 LTE", "strategy", "rule:nr_eps_fallback"),
])
def test_retriever_top5_hits_fixed_queries(query, category, expected):
    from app.services.assistant.knowledge import retriever

    hits = retriever.retrieve(query, category=category, top_k=5)
    assert hits, query
    assert expected in {h["id"] for h in hits}, (query, [h["id"] for h in hits])


def test_lookup_tool_returns_compact_hits():
    result = chat_service._lookup("上行干扰")
    assert result["count"] > 0
    assert all(set(h) == {"id", "title", "category", "score", "snippet", "status"}
               for h in result["hits"])
    assert any("lookup_knowledge" in t["function"]["name"] for t in chat_service.TOOLS)


def test_catalog_prompt_stays_bounded():
    from app.services.assistant import catalog

    cat = {
        "sectors": {"cell_count": 100, "network_types": ["LTE", "NR"],
                    "tac_count": 10, "frequency_range": [800, 3500]},
        "metrics": {"row_count": 1000, "cell_count": 100,
                    "time_range": ["2026-11-23", "2026-11-29"], "granularities": ["day"],
                    "definitions": [{"name": f"指标{i}", "metric_id": f"m{i}",
                                     "aggregation": "avg", "category": "quality"}
                                    for i in range(200)],
                    "column_names": [f"列名{i}" for i in range(160)]},
        "fields": {"metrics": [{"name": f"f{i}"} for i in range(40)]},
    }
    prompt = catalog.render_prompt(cat)
    assert "口径目录" in prompt and "完整清单" in prompt
    assert len(prompt) < 2000, f"提示词过长：{len(prompt)}"
