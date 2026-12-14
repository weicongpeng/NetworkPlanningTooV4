"""诊断规划核查参数的应用内配置（规则配置弹窗中的「规划核查参数」）。

与 rule_admin 同目录约定：用户覆盖写到
<DATA_DIR>/assistant_knowledge/planning_params_override.json，
读时按文件 mtime 缓存，保存即对下一次诊断生效。

当前只放开一个量：宏站 PCI 最小复用距离门限（米）。
室分门限沿用 PCI 核查领域常量 0.5km，不在界面放开（现场无调整诉求）。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict

from .knowledge import loader

_FILE_NAME = "planning_params_override.json"
# 宏站 PCI 最小复用距离默认门限（米）：原硬编码 2000m，按现网口径收紧为 1000m
DEFAULT_PCI_REUSE_DISTANCE_MACRO_M = 1000.0
# 室分门限固定（与 PCICheckParams.min_reuse_distance_indoor_km 对齐）
PCI_REUSE_DISTANCE_INDOOR_M = 500.0
# 合理取值区间，挡住手滑/单位写错（米）
_MIN_GATE_M, _MAX_GATE_M = 100.0, 10000.0

_cache: Dict[str, Any] = {"mtime": -1.0, "data": {}}


def _override_path() -> Path:
    return loader.override_dir() / _FILE_NAME


def _read_override() -> Dict[str, Any]:
    """按 mtime 缓存读取覆盖文件；文件缺失/损坏时视为无覆盖。"""
    path = _override_path()
    if not path.exists():
        _cache.update(mtime=-1.0, data={})
        return {}
    mtime = path.stat().st_mtime
    if _cache["mtime"] == mtime:
        return _cache["data"]
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        data = data if isinstance(data, dict) else {}
    except Exception:
        data = {}
    _cache.update(mtime=mtime, data=data)
    return data


def macro_reuse_distance_m() -> float:
    """生效中的宏站最小复用距离门限（米），供 planning 核查直接消费。"""
    raw = _read_override().get("pci_reuse_distance_macro_m")
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return DEFAULT_PCI_REUSE_DISTANCE_MACRO_M
    return value if _MIN_GATE_M <= value <= _MAX_GATE_M else DEFAULT_PCI_REUSE_DISTANCE_MACRO_M


def get_config() -> Dict[str, Any]:
    """规则配置弹窗回显：生效值 + 默认值 + 来源标记。"""
    override = _read_override()
    customized = "pci_reuse_distance_macro_m" in override
    return {
        "pci_reuse_distance_macro_m": macro_reuse_distance_m(),
        "pci_reuse_distance_indoor_m": PCI_REUSE_DISTANCE_INDOOR_M,
        "defaults": {"pci_reuse_distance_macro_m": DEFAULT_PCI_REUSE_DISTANCE_MACRO_M},
        "bounds_m": {"min": _MIN_GATE_M, "max": _MAX_GATE_M},
        "source": "override" if customized else "builtin",
    }


def update_config(patch: Dict[str, Any]) -> Dict[str, Any]:
    """保存规划参数覆盖；目前仅宏站复用门限一个可编辑字段。"""
    if "pci_reuse_distance_macro_m" not in patch:
        raise ValueError("缺少 pci_reuse_distance_macro_m")
    try:
        value = float(patch["pci_reuse_distance_macro_m"])
    except (TypeError, ValueError):
        raise ValueError("复用距离门限必须是数字（单位：米）")
    if not _MIN_GATE_M <= value <= _MAX_GATE_M:
        raise ValueError(f"复用距离门限需在 {_MIN_GATE_M:.0f}~{_MAX_GATE_M:.0f} 米之间")

    path = _override_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"_comment": "诊断规划核查参数用户覆盖（界面生成）",
               "pci_reuse_distance_macro_m": value}
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)
    _cache.update(mtime=-1.0, data={})  # 强制下次重读
    return get_config()


def reset_config() -> Dict[str, Any]:
    """删除覆盖文件，恢复内置默认。"""
    path = _override_path()
    if path.exists():
        path.unlink()
    _cache.update(mtime=-1.0, data={})
    return get_config()
