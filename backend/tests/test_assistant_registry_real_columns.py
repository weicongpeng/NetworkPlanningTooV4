"""指标口径字典 vs 生产真实表头（一手验收）

守住的事实：
1. 生产 4 个指标数据集的数值列 100% 解析到恰好 1 个口径，维度列不解析成指标；
2. 每个比率口径的分子/分母都能在同一数据集的真实表头里找到对应列；
3. 4G/5G 同名口径（掉线率/切换成功率等）按专属表头分流，不再统一降级为 avg。
"""
import json
from pathlib import Path

import pytest

FIXTURE = Path(__file__).parent / "fixtures" / "assistant_real_columns.json"
NETWORK_OF = {"lte": "LTE", "nr": "NR"}
# 通用问法口径：别名"掉线率"是用户措辞而非真实表头，真实文件的掉线率列由
# LTE/NR 专属口径承接；它的分子分母不必出现在某个具体数据集内。
LEGACY_QUERY_ONLY = {"call_drop_rate"}


@pytest.fixture(scope="module")
def real_columns():
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _registry():
    from app.services.assistant.semantic import metric_registry

    return metric_registry


def test_every_numeric_header_resolves_to_exactly_one_metric(real_columns):
    registry = _registry()
    problems = []
    for key, spec in real_columns.items():
        net = NETWORK_OF[key.split("_")[0]]
        for column in spec["numeric_fields"]:
            candidates = registry.resolve_column_candidates(column, network_type=net)
            if len(candidates) != 1:
                problems.append(f"{key}:{column} -> {candidates}")
        for column in spec["dimensions"]:
            if registry.resolve_column(column, network_type=net) is not None:
                problems.append(f"{key}:维度列 {column} 被误判为指标")
    assert not problems, "表头解析异常：" + "\n".join(problems[:20])


def test_ratio_components_exist_in_same_real_dataset(real_columns):
    """比率口径若在真实数据集出现，其分子分母必须是同一文件的真实列。"""
    registry = _registry()
    problems = []
    for key, spec in real_columns.items():
        net = NETWORK_OF[key.split("_")[0]]
        fields = set(spec["fields"])
        for mid, item in registry.load_all().items():
            if item.get("aggregation") != "ratio" or mid in LEGACY_QUERY_ONLY:
                continue
            nets = item.get("network_types") or []
            if nets and net not in nets:
                continue
            if not any(alias.lower() in field.lower()
                       for alias in [*(item.get("aliases") or []), item.get("name", "")]
                       for field in fields):
                continue
            num, den = registry.components(mid)
            for role, metric_id in (("分子", num), ("分母", den)):
                definition = registry.get(metric_id) or {}
                if not any(alias.lower() in field.lower()
                           for alias in [*(definition.get("aliases") or []),
                                         definition.get("name", "")]
                           for field in fields):
                    problems.append(f"{key}:{mid} 的{role} {metric_id} 不在同文件表头内")
    assert not problems, "分子分母缺失：" + "\n".join(problems[:20])


def test_4g_and_5g_drop_rate_use_their_own_components():
    registry = _registry()
    lte = registry.resolve_column("E-RAB掉话率(%)", network_type="LTE")
    nr = registry.resolve_column("UE上下文掉线率_20220118", network_type="NR")
    assert lte == "lte_erab_drop_rate"
    assert nr == "nr_ue_drop_rate"
    assert registry.components(lte) == ("lte_erab_drop_num", "lte_erab_drop_den")
    assert registry.components(nr) == ("nr_ue_drop_num", "nr_ue_drop_den")
    # 通用问法仍解析到既有口径，保证既有问法与测试兼容
    assert registry.resolve_query("掉线率")[0] == "call_drop_rate"


def test_network_type_filters_catalog():
    registry = _registry()
    lte_ids = {d["metric_id"] for d in registry.describe(network_type="LTE")}
    nr_ids = {d["metric_id"] for d in registry.describe(network_type="NR")}
    assert "lte_erab_drop_rate" in lte_ids and "lte_erab_drop_rate" not in nr_ids
    assert "nr_ue_drop_rate" in nr_ids and "nr_ue_drop_rate" not in lte_ids
    assert "call_drop_rate" in lte_ids and "call_drop_rate" in nr_ids


def test_registry_covers_dimensionless_real_headers(real_columns):
    """回归兜底：表头快照与注册表都随数据演进而更新，条数不应大幅倒退。"""
    registry = _registry()
    assert len(registry.load_all()) >= 100
    for key in ("lte_day", "nr_day"):
        assert len(real_columns[key]["numeric_fields"]) >= 70
