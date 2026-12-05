"""诊断规则卡管理（应用内配置入口）。

内置规则卡随代码发布，用户在界面上的阈值/启停/制式调整以「整条覆盖」方式
写到 <DATA_DIR>/assistant_knowledge/rules_user_override.json；knowledge.loader
按 rule_id 合并且按文件 mtime 热重载，改完立即对下一次诊断生效，无需重启、无需登服务器。

可编辑字段白名单：conditions（op/threshold/agg/granularity）、logic、severity、
network_types、enabled；场景描述与根因/建议/参考等知识文本不在界面编辑范围。
"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, List, Optional

from .knowledge import loader
from .semantic import metric_registry

_OVERRIDE_FILE = "rules_user_override.json"
_ALLOWED_OPS = (">", ">=", "<", "<=", "=", "!=")
_ALLOWED_NETWORKS = ("LTE", "NR")
_ALLOWED_LOGIC = ("any", "all")
_ALLOWED_SEVERITY = ("high", "medium", "low")
_EDITABLE_CARD_KEYS = (
    "rule_id", "scene", "network_types", "status", "conditions", "logic",
    "severity", "root_causes", "suggestions", "references", "text", "tags",
)


def _override_path() -> Path:
    return loader.override_dir() / _OVERRIDE_FILE


def _builtin_cards() -> Dict[str, Dict[str, Any]]:
    """内置规则卡（rule_id -> card），只认 builtin 目录。"""
    out: Dict[str, Dict[str, Any]] = {}
    builtin = loader._BUILTIN_DIR  # noqa: SLF001
    if not builtin.exists():
        return out
    for path in sorted(builtin.glob("rules*.json")):
        for card in loader._load_rules(path):  # noqa: SLF001
            out[card["rule_id"]] = card
    return out


def _override_cards() -> Dict[str, Dict[str, Any]]:
    """用户覆盖规则卡（rule_id -> card）。"""
    path = _override_path()
    if not path.exists():
        return {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    cards = raw.get("rules") if isinstance(raw, dict) else raw
    if not isinstance(cards, list):
        return {}
    return {c["rule_id"]: c for c in cards if isinstance(c, dict) and c.get("rule_id")}


def _effective_cards() -> Dict[str, Dict[str, Any]]:
    """内置 + 覆盖合并后的生效卡（与 loader 同语义：同 id 整条替换）。"""
    merged = _builtin_cards()
    merged.update(_override_cards())
    return merged


def list_rules() -> List[Dict[str, Any]]:
    """规则管理列表：内置卡为底，标注覆盖来源、启停态与可编辑条件。"""
    builtin = _builtin_cards()
    overrides = _override_cards()
    effective = _effective_cards()
    out: List[Dict[str, Any]] = []
    for rule_id, card in sorted(effective.items()):
        base = builtin.get(rule_id, {})
        disabled = str(card.get("status") or "").lower() == "disabled"
        # 覆盖了哪些字段，给前端做"已修改/恢复默认"提示
        changed = sorted(k for k in ("conditions", "logic", "severity", "network_types")
                         if k in overrides.get(rule_id, {}))
        out.append({
            "rule_id": rule_id,
            "scene": card.get("scene") or rule_id,
            "network_types": card.get("network_types") or [],
            "logic": card.get("logic") or "any",
            "severity": card.get("severity") or "medium",
            "status": "disabled" if disabled else (card.get("status") or "draft"),
            "builtin_status": base.get("status") or "draft",
            "enabled": not disabled,
            "conditions": card.get("conditions") or [],
            "root_causes": card.get("root_causes") or [],
            "suggestions": card.get("suggestions") or [],
            "source": "override" if rule_id in overrides else "builtin",
            "changed_fields": changed,
            "editable": rule_id in builtin,  # 只允许编辑内置规则，不支持界面新建
        })
    return out


def _validate_conditions(conditions: Any) -> List[Dict[str, Any]]:
    if not isinstance(conditions, list) or not conditions:
        raise ValueError("conditions 必须是非空数组")
    cleaned: List[Dict[str, Any]] = []
    for cond in conditions:
        if not isinstance(cond, dict):
            raise ValueError("条件项必须是对象")
        mid = str(cond.get("metric_id") or "").strip()
        if not mid or not metric_registry.get(mid):
            raise ValueError(f"指标口径不存在：{mid or '(空)'}")
        op = str(cond.get("op") or "").strip()
        if op not in _ALLOWED_OPS:
            raise ValueError(f"比较运算符必须是 {'/'.join(_ALLOWED_OPS)}")
        try:
            threshold = float(cond["threshold"])
        except (KeyError, TypeError, ValueError):
            raise ValueError("阈值必须是数字")
        item: Dict[str, Any] = {"metric_id": mid, "op": op, "threshold": threshold}
        if cond.get("agg"):
            item["agg"] = str(cond["agg"])
        if cond.get("granularity"):
            item["granularity"] = str(cond["granularity"])
        cleaned.append(item)
    return cleaned


def update_rule(rule_id: str, patch: Dict[str, Any]) -> Dict[str, Any]:
    """保存单条规则覆盖。patch 可含 enabled/conditions/logic/severity/network_types。"""
    builtin = _builtin_cards()
    if rule_id not in builtin:
        raise KeyError(rule_id)
    base = dict(builtin[rule_id])
    overrides = _override_cards()
    current = dict(overrides.get(rule_id) or base)

    enabled = patch.get("enabled", True)
    if "conditions" in patch:
        current["conditions"] = _validate_conditions(patch["conditions"])
    if "logic" in patch:
        logic = str(patch["logic"]).lower()
        if logic not in _ALLOWED_LOGIC:
            raise ValueError(f"logic 必须是 {'/'.join(_ALLOWED_LOGIC)}")
        current["logic"] = logic
    if "severity" in patch:
        severity = str(patch["severity"]).lower()
        if severity not in _ALLOWED_SEVERITY:
            raise ValueError(f"severity 必须是 {'/'.join(_ALLOWED_SEVERITY)}")
        current["severity"] = severity
    if "network_types" in patch:
        nets = [str(n).upper() for n in (patch["network_types"] or [])]
        bad = [n for n in nets if n not in _ALLOWED_NETWORKS]
        if bad:
            raise ValueError(f"制式只支持 {'/'.join(_ALLOWED_NETWORKS)}")
        current["network_types"] = nets

    # 启停态：停用写 disabled；启用恢复内置卡的原始状态（draft/stable）
    current["status"] = "disabled" if not enabled else (base.get("status") or "draft")
    current["rule_id"] = rule_id

    # 只持久化白名单字段，避免把管理列表的派生字段写回知识文件
    overrides[rule_id] = {k: current[k] for k in _EDITABLE_CARD_KEYS if k in current}
    _write_overrides(overrides)
    loader._cache = None  # noqa: SLF001  强制下次读取重载（mtime 指纹兜底）
    return list_rules()


def reset_rule(rule_id: str) -> List[Dict[str, Any]]:
    """删除单条用户覆盖，恢复内置默认。"""
    overrides = _override_cards()
    if rule_id not in overrides:
        return list_rules()
    overrides.pop(rule_id)
    _write_overrides(overrides)
    loader._cache = None  # noqa: SLF001
    return list_rules()


def _write_overrides(overrides: Dict[str, Dict[str, Any]]) -> None:
    path = _override_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"_comment": "网优助手规则卡用户覆盖（界面生成，勿手工合并冲突）",
               "rules": list(overrides.values())}
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)
