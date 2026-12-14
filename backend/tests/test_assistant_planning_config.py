"""诊断规划核查参数配置：默认值、覆盖持久化、边界校验、恢复默认。"""
import pytest


@pytest.fixture(autouse=True)
def _isolated_data_dir(tmp_path, monkeypatch):
    from app.core.config import settings
    from app.services.assistant import planning_config
    from app.services.assistant.knowledge import loader

    monkeypatch.setattr(settings, "DATA_DIR", tmp_path)
    loader._cache = None
    planning_config._cache = {"mtime": -1.0, "data": {}}
    yield
    planning_config._cache = {"mtime": -1.0, "data": {}}


def test_default_macro_gate_is_1000m_and_marked_builtin():
    from app.services.assistant import planning_config

    config = planning_config.get_config()
    assert config["pci_reuse_distance_macro_m"] == 1000.0
    assert config["pci_reuse_distance_indoor_m"] == 500.0
    assert config["source"] == "builtin"
    assert planning_config.macro_reuse_distance_m() == 1000.0


def test_update_persists_and_hot_reloads():
    from app.services.assistant import planning_config

    updated = planning_config.update_config({"pci_reuse_distance_macro_m": 1500})
    assert updated["pci_reuse_distance_macro_m"] == 1500.0
    assert updated["source"] == "override"
    # 消费侧（planning 核查读取的函数）立即拿到新值
    assert planning_config.macro_reuse_distance_m() == 1500.0

    # 模拟新进程：缓存清空后仍能从覆盖文件读到
    planning_config._cache = {"mtime": -1.0, "data": {}}
    assert planning_config.macro_reuse_distance_m() == 1500.0


def test_reset_restores_default():
    from app.services.assistant import planning_config

    planning_config.update_config({"pci_reuse_distance_macro_m": 800})
    assert planning_config.get_config()["source"] == "override"
    reset = planning_config.reset_config()
    assert reset["pci_reuse_distance_macro_m"] == 1000.0
    assert reset["source"] == "builtin"


@pytest.mark.parametrize("bad_value", [0, 50, 20000, "abc", None])
def test_invalid_gate_rejected(bad_value):
    from app.services.assistant import planning_config

    with pytest.raises(ValueError):
        planning_config.update_config({"pci_reuse_distance_macro_m": bad_value})
    # 校验失败不得落覆盖，默认值不变
    assert planning_config.macro_reuse_distance_m() == 1000.0


def test_corrupt_override_falls_back_to_default(tmp_path):
    from app.services.assistant import planning_config

    path = planning_config._override_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{不是合法json", encoding="utf-8")
    planning_config._cache = {"mtime": -1.0, "data": {}}
    assert planning_config.macro_reuse_distance_m() == 1000.0
