"""诊断规则卡管理：阈值覆盖、启停、恢复默认与校验，全部落用户覆盖目录并热重载。"""
import pytest


@pytest.fixture(autouse=True)
def _isolated_override_dir(tmp_path, monkeypatch):
    from app.core.config import settings
    from app.services.assistant.knowledge import loader, retriever

    monkeypatch.setattr(settings, "DATA_DIR", tmp_path)
    loader._cache = None
    retriever._cache = None
    yield
    loader._cache = None
    retriever._cache = None


def _rule(rule_id: str) -> dict:
    from app.services.assistant import rule_admin

    return next(r for r in rule_admin.list_rules() if r["rule_id"] == rule_id)


def test_list_rules_marks_builtin_and_editable():
    from app.services.assistant import rule_admin

    rules = rule_admin.list_rules()
    assert rules, "内置规则卡应被加载"
    nr_rule = _rule("nr_drop_high")
    assert nr_rule["source"] == "builtin"
    assert nr_rule["editable"] is True
    assert nr_rule["enabled"] is True
    assert nr_rule["changed_fields"] == []
    assert nr_rule["conditions"]


def test_threshold_override_persists_and_reloads():
    from app.services.assistant import rule_admin
    from app.services.assistant.knowledge import loader

    original = _rule("nr_drop_high")
    new_conditions = [dict(original["conditions"][0])]
    new_conditions[0]["threshold"] = 99.5

    rule_admin.update_rule("nr_drop_high", {"conditions": new_conditions})

    updated = _rule("nr_drop_high")
    assert updated["source"] == "override"
    assert "conditions" in updated["changed_fields"]
    assert updated["conditions"][0]["threshold"] == 99.5
    # 规则引擎消费侧同步看到新阈值（热重载生效）
    live = next(r for r in loader.rules("NR") if r["rule_id"] == "nr_drop_high")
    assert live["conditions"][0]["threshold"] == 99.5


def test_disabled_rule_exits_engine_but_stays_listed():
    from app.services.assistant import rule_admin
    from app.services.assistant.knowledge import loader

    rule_admin.update_rule("nr_drop_high", {"enabled": False})
    assert _rule("nr_drop_high")["enabled"] is False
    assert all(r["rule_id"] != "nr_drop_high" for r in loader.rules("NR"))

    # 重新启用：恢复内置卡原始状态（draft），规则再次参与诊断
    rule_admin.update_rule("nr_drop_high", {"enabled": True})
    assert _rule("nr_drop_high")["enabled"] is True
    assert any(r["rule_id"] == "nr_drop_high" for r in loader.rules("NR"))


def test_reset_restores_builtin_defaults():
    from app.services.assistant import rule_admin

    original = _rule("nr_drop_high")["conditions"][0]["threshold"]
    rule_admin.update_rule("nr_drop_high", {
        "conditions": [{**_rule("nr_drop_high")["conditions"][0], "threshold": original + 1}]})
    assert _rule("nr_drop_high")["source"] == "override"

    rule_admin.reset_rule("nr_drop_high")
    assert _rule("nr_drop_high")["source"] == "builtin"
    assert _rule("nr_drop_high")["conditions"][0]["threshold"] == original


def test_invalid_patch_is_rejected():
    from app.services.assistant import rule_admin

    bad_metric = [{**_rule("nr_drop_high")["conditions"][0], "metric_id": "not_exist_id"}]
    with pytest.raises(ValueError, match="指标口径不存在"):
        rule_admin.update_rule("nr_drop_high", {"conditions": bad_metric})

    bad_op = [{**_rule("nr_drop_high")["conditions"][0], "op": "~~"}]
    with pytest.raises(ValueError, match="比较运算符"):
        rule_admin.update_rule("nr_drop_high", {"conditions": bad_op})

    with pytest.raises(KeyError):
        rule_admin.update_rule("not_a_builtin_rule", {"enabled": False})


def test_unknown_builtin_rule_not_creatable():
    # 界面只允许调整内置规则，不支持新建，避免脱离知识评审的野生规则
    from app.services.assistant import rule_admin

    with pytest.raises(KeyError):
        rule_admin.update_rule("custom_new_rule", {"enabled": True})
