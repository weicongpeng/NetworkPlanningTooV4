"""编译器回归：历史行中文列名回退 + 多口径显式消歧。

既有数据（2026-11 导入的 1781 万行）里大量行的 metric_id 为空，
旧回退用英文 metric_id 做 LIKE，永远匹配不到中文列名，比率被静默降级。
"""
import json
from datetime import datetime

import pytest

from app.models.database import StationMetricRow, User, Workbook
from app.services.assistant import catalog, compiler
from app.services.assistant.query_plan import PlanError, validate_plan

CITY, OPERATOR = "河源", "电信"

# 历史行：只有中文列名，没有 metric_id
LTE_ROWS = [
    ("E-RAB掉话率(%)", None),  # 率列只在源表头里，历史指标行只存分子/分母
    ("E-RAB掉话分子（LZ）_1732674749825", 3.0),
    ("E-RAB掉话分母（LZ）_1732674749958", 100.0),
]
NR_ROWS = [
    ("UE上下文掉线率_20220118", None),
    ("深爱优-UE上下文掉线率-分子", 5.0),
    ("深爱优-UE上下文掉线率-分母", 100.0),
]


class FakeUser:
    city, operator, is_admin = CITY, OPERATOR, False


@pytest.fixture()
def legacy_db(assistant_db):
    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY, operator=OPERATOR,
                can_assistant=True))
    db.commit()
    specs = [
        ("wb-lte", "4G指标.xlsx", LTE_ROWS),
        ("wb-nr", "5G指标.xlsx", NR_ROWS),
    ]
    for wb_id, name, rows in specs:
        fields = [col for col, _ in rows]
        db.add(Workbook(id=wb_id, user_id=1, city=CITY, operator=OPERATOR, name=name,
                        file_type="station_metrics", status="ready",
                        metadata_json=json.dumps({"fields": fields}, ensure_ascii=False),
                        created_at="2026-11-30T00:00:00"))
        for col, value in rows:
            if value is None:
                continue
            db.add(StationMetricRow(
                workbook_id=wb_id, user_id=1, city=CITY, operator=OPERATOR,
                cell_name="A1", granularity="day", metric_time=datetime(2026, 11, 23),
                metric_name=col, metric_id=None, metric_value=value,
                created_at="2026-11-30T00:00:00"))
    db.commit()
    db.close()
    return assistant_db


def _plan(**kwargs):
    base = {"dataset": "metrics", "metrics": [{"metric": "掉线率"}]}
    base.update(kwargs)
    return validate_plan(base)


def test_legacy_rows_match_real_column_names_not_english_id(legacy_db):
    from app.services.assistant import executor

    available = catalog.available_metric_ids(FakeUser())
    assert "lte_erab_drop_rate" in available      # 由真实表头反推，而非行上 metric_id
    compiled = compiler.compile_plan(
        _plan(metrics=[{"metric": "lte_erab_drop_rate"}], filters=[]),
        FakeUser(), available_metric_ids=available)
    assert "metric_name IN (" in compiled.sql
    # 回退分支必须带 metric_id IS NULL 守卫：已回填行走索引 id 匹配，
    # 历史空 id 行走列名匹配，两分支互斥不重复计数
    assert "m.metric_id IS NULL AND m.metric_name IN (" in compiled.sql
    assert "E-RAB掉话分子（LZ）_1732674749825" in set(compiled.params.values())
    # 比率口径展开为分子/分母组件，组件 id 与历史中文列名同时作为匹配参数
    assert "lte_erab_drop_num" in set(compiled.params.values())
    assert "lte_erab_drop_den" in set(compiled.params.values())
    result = executor.execute(compiled.sql, compiled.params,
                              db_path=legacy_db["path"])
    # 同时命中 LTE 与 NR 两张数据集的分子/分母（历史行 metric_id 都为空）
    assert result["rows"][0]["m0"] == pytest.approx(3.0)


def test_ambiguous_drop_rate_requires_disambiguation(legacy_db):
    available = catalog.available_metric_ids(FakeUser())
    with pytest.raises(PlanError, match="多个可用候选"):
        compiler.compile_plan(_plan(), FakeUser(), available_metric_ids=available)


def test_network_type_filter_selects_single_interpretation(legacy_db):
    available = catalog.available_metric_ids(FakeUser())
    compiled = compiler.compile_plan(
        _plan(filters=[{"field": "network_type", "op": "=", "value": "NR"}]),
        FakeUser(), available_metric_ids=available)
    assert "深爱优-UE上下文掉线率-分子" in set(compiled.params.values())
    assert "E-RAB掉话分子" not in set(compiled.params.values())
    assert compiled.metric_meta[0]["metric_id"] == "nr_ue_drop_rate"


def test_legacy_group_without_metadata_still_degrades_explicitly(assistant_db):
    """没有任何列画像时保持旧行为：显式降级，不报错也不静默用错口径。"""
    from app.services.assistant.query_plan import validate_plan

    plan = validate_plan({"dataset": "metrics", "metrics": [{"metric": "掉线率"}]})
    compiled = compiler.compile_plan(plan, FakeUser(),
                                     available_metric_ids={"call_drop_rate"})
    assert "avg(degraded)" == compiled.metric_meta[0]["aggregation"]
    assert compiled.degraded


def test_ratio_stored_as_zero_to_one_is_displayed_as_percent(assistant_db):
    """生产源文件里百分比列存 0~1（PRB 0.7），展示必须是 70 而不是 0.7。"""
    from app.services.assistant import executor

    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY, operator=OPERATOR))
    db.add(Workbook(id="wb-prb", user_id=1, city=CITY, operator=OPERATOR, name="p.xlsx",
                    file_type="station_metrics", status="ready", created_at="2026-11-30T00:00:00"))
    db.commit()
    col = "上行PRB平均利用率_1512375082961-0-8_1732674752364"
    db.add(StationMetricRow(workbook_id="wb-prb", user_id=1, city=CITY, operator=OPERATOR,
                            cell_name="A1", granularity="day",
                            metric_time=datetime(2026, 11, 23), metric_name=col,
                            metric_id="lte_ul_prb", metric_value=0.7,
                            created_at="2026-11-30T00:00:00"))
    db.commit()
    db.close()
    compiled = compiler.compile_plan(
        validate_plan({"dataset": "metrics", "metrics": [{"metric": "lte_ul_prb"}]}),
        FakeUser())
    assert compiled.metric_meta[0]["value_scale"] == "0~1"
    result = executor.execute(compiled.sql, compiled.params, db_path=assistant_db["path"])
    assert result["rows"][0]["m0"] == pytest.approx(70.0)
