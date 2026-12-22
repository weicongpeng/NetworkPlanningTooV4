"""分场景建议：把根因假设展开成结构化建议块。

每个建议块包含动作、是否需电信联通联合评估、反向监控指标、验证窗口与回退条件。
门控：窗口内有影响业务的告警时，调整类动作让位于告警处理；工参可信度低时，调整类动作改为先核实工参。
只给方向与最小风险动作，不输出"最优参数值"。
"""
import json
import logging
from typing import Any, Dict, List, Optional

from ..knowledge import loader
from . import hypotheses as hypotheses_module

logger = logging.getLogger(__name__)

_FILE = "advice_scenes.json"
# 会改变覆盖或移动性的动作：共享载波或共站时必须联合评估
_ADJUST_TYPES = {"power", "rf", "mobility", "neighbor", "pci", "capacity"}
templates_cache: Dict[str, Any] = {"stamp": None, "data": {}}


def templates() -> Dict[str, Any]:
    """场景模板（内置 + 用户按 scene/symptom 同名覆盖）；文件变更自动重载。"""
    paths = [loader._BUILTIN_DIR / _FILE,  # noqa: SLF001 与 rule_admin 同一约定
             loader.override_dir() / _FILE]
    stamp = tuple((str(path), path.stat().st_mtime) for path in paths if path.exists())
    if templates_cache["stamp"] == stamp:
        return templates_cache["data"]
    data: Dict[str, Any] = {"scenes": {}, "param_advice": {}, "verification_window": "", "rollback": ""}
    for path in paths:
        if not path.exists():
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        data["scenes"].update(raw.get("scenes") or {})
        data["param_advice"].update({item["symptom"]: item
                                     for item in raw.get("param_advice") or [] if item.get("symptom")})
        for key in ("verification_window", "rollback"):
            if raw.get(key):
                data[key] = raw[key]
    templates_cache.update(stamp=stamp, data=data)
    return data


def _scene_actions(hypothesis: Dict[str, Any], ctx: Dict[str, Any],
                   tpl: Dict[str, Any]) -> List[Dict[str, Any]]:
    """按 when 条件选取场景模板里的动作。"""
    actions = []
    for spec in (tpl["scenes"].get(hypothesis["scene"]) or {}).get("actions") or []:
        when = spec.get("when") or "always"
        if when != "always" and not ctx.get(when):
            continue
        actions.append({"type": spec["type"], "text": spec["text"],
                        "monitoring": list(spec.get("monitoring") or [])})
    return actions


def _param_advice(hypothesis: Dict[str, Any], assessment: Dict[str, Any], tpl: Dict[str, Any],
                  network_type: Optional[str]) -> Optional[Dict[str, str]]:
    """把症状映射到参数建议：当前值、调整方向、单步上限。"""
    values = (assessment.get("params") or {}).get("values") or {}
    network = (network_type or "").upper()
    for symptom in hypothesis.get("symptoms") or []:
        spec = tpl["param_advice"].get(symptom)
        if not spec or spec.get("network") not in ("ANY", network):
            continue
        current = [f"{values[p]['label']}={values[p]['value']}{values[p]['unit']}"
                   for p in spec.get("params") or [] if p in values]
        return {"name": spec["text"], "current": "；".join(current) or "未取到当前值",
                "direction": spec["direction"], "max_step": spec["max_step"]}
    return None


def _gate_actions(actions: List[Dict[str, Any]], ctx: Dict[str, Any],
                  hypothesis: Dict[str, Any]) -> List[Dict[str, Any]]:
    """告警未排除或工参可信度低时，把调整类动作替换为前置动作。"""
    def is_adjust(action: Dict[str, Any]) -> bool:
        return action["type"] in _ADJUST_TYPES

    if ctx["alarms_first"] and hypothesis["scene"] != "alarm":
        placeholder = {"type": "alarm", "monitoring": [],
                       "text": "窗口内仍有影响业务的告警，先处理告警并复测，再评估参数或天馈调整"}
        return [action for action in actions if not is_adjust(action)] + [placeholder]
    if hypothesis.get("pending_verification"):
        placeholder = {"type": "verify", "monitoring": [],
                       "text": "工参可信度低（见工参检查项），先核实工参，再评估调整"}
        return [action for action in actions if not is_adjust(action)] + [placeholder]
    return actions


def attach(assessment: Dict[str, Any], hypotheses: List[Dict[str, Any]],
           network_type: Optional[str]) -> None:
    """为每条假设生成建议块并写回 hypotheses。"""
    tpl = templates()
    ctx = hypotheses_module.context(assessment)
    sharing = assessment.get("sharing") or {}
    load = assessment.get("carrier_load") or {}
    joint = ctx["shared"] or bool(sharing.get("co_site_operators"))
    for hypothesis in hypotheses:
        actions = _gate_actions(_scene_actions(hypothesis, ctx, tpl), ctx, hypothesis)
        param = _param_advice(hypothesis, assessment, tpl, network_type)
        seen, blocks = set(), []
        for action in actions:
            if action["text"] in seen:
                continue
            seen.add(action["text"])
            adjust = action["type"] in _ADJUST_TYPES
            block = {**action, "priority": len(blocks) + 1,
                     "requires_joint_review": adjust and joint,
                     "param": param if (adjust and param) else None,
                     "verification_window": tpl["verification_window"] if action["monitoring"] else "",
                     "rollback": tpl["rollback"] if action["monitoring"] else ""}
            blocks.append(block)
        if hypothesis["scene"] == "capacity" and load:
            cross = load.get("cross_rat") or {}
            for block in blocks:
                if block["type"] == "capacity":
                    if cross.get("has_headroom"):
                        peer = cross["best_peer"]
                        block["text"] = (cross["detail"] +
                                         f"；建议将话务从同站 {cross['target_label']} 均衡到同站 "
                                         f"{cross['label']} 小区 {peer['cell_name']}，"
                                         "核对系统间重选/切换策略与负荷均衡门限")
                    else:
                        block["text"] = load["detail"] + ("；优先在低负荷载波上分邻区对、小步长调整负荷均衡参数"
                                                            if load["has_headroom"] else
                                                            "；容量均衡空间有限，建议扩容、新增载波或站间协同，不用切换参数硬均衡")
        hypothesis["actions"] = blocks
