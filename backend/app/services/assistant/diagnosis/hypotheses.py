"""根因收敛：按证据组合把规则命中、告警、邻区、工参与参数事实归并为根因假设。

专家证据组合表里用现有数据可计算的部分：
  掉线高 + 窗口内有影响业务的告警        → 设备/传输/电源告警根因，参数调整无效
  弱覆盖 + 工参方位角可疑 / 邻区退服      → 真弱覆盖（工参或天馈）/ 假弱覆盖
  切换差 + 邻区漏配、单向、偏置 / PCI 冲突 → 邻区或 PCI 问题
  切换差 + 切换参数不一致或自相矛盾       → 切换参数配置不当
  干扰 + 模 3/模 30 冲突 / 天馈告警        → 同频干扰（PCI 规划）/ 天馈互调
  共享载波 + 高负荷                      → 共享容量问题（合并口径）
假设只陈述方向与置信度；能不能动手调整由 advice 按工参可信度与告警状态门控。
"""
from typing import Any, Dict, List, Optional, Tuple

SCENE_LABELS = {
    "alarm": "设备/传输/电源告警", "weak_coverage": "弱覆盖", "overlap_handover": "重叠覆盖/切换",
    "interop": "NR→LTE 互操作", "interference": "干扰", "capacity": "容量/负荷",
    "access": "接入", "drop": "掉线", "availability": "小区可用率",
    "pci": "PCI 规划冲突", "tac": "TAC 插花",
}
_SCENE_BY_RULE = {
    "lte_weak_coverage": "weak_coverage", "nr_weak_coverage": "weak_coverage",
    "lte_overlap": "overlap_handover", "lte_handover_poor": "overlap_handover",
    "nr_handover_poor": "overlap_handover", "nr_eps_fallback": "interop",
    "lte_uplink_interference": "interference", "nr_uplink_interference": "interference",
    "nr_quality_poor": "interference", "lte_high_load": "capacity", "nr_high_load": "capacity",
    "lte_low_rate": "capacity", "lte_access_poor": "access", "nr_access_poor": "access",
    "lte_drop_high": "drop", "nr_drop_high": "drop", "lte_voice_loss": "drop",
    "lte_availability": "availability",
}
_SEVERITY_ORDER = {"high": 0, "medium": 1, "low": 2}
_CONFIDENCE_ORDER = ["high", "medium", "low"]
# 共享载波缺分 PLMN KPI：依赖单方用户感知的指标无法归因到某一方，置信度降一级
_PERCEPTION_SCENES = {"access", "drop"}
_PCI_TYPES = {"reuse_distance", "collision", "confusion", "mod3_same_site", "mod3_facing",
              "mod30_same_site"}


def context(assessment: Dict[str, Any]) -> Dict[str, Any]:
    """从评估槽位归纳出判定方向要用到的布尔事实。"""
    checks = {check["check"] for check in assessment.get("workparam_checks") or []}
    kinds = {(item.get("kind"), item.get("category")) for item in assessment.get("evidence") or []}
    values = (assessment.get("params") or {}).get("values") or {}
    codes = {item.get("code") for item in assessment.get("evidence") or []
             if item.get("kind") == "param"}

    def has_param(group: str) -> bool:
        return any((values.get(code) or {}).get("group") == group for code in codes)

    ctx = {
        "azimuth_suspect": "方位角与最近邻方向偏差过大" in checks or "同名工参记录冲突" in checks,
        "neighbor_down": ("neighbor", "neighbor_down") in kinds,
        "neighbor_issue": bool(kinds & {("neighbor", key) for key in
                                        ("none", "one_way", "cio", "no_handover")}),
        "pci_issue": bool(kinds & {("planning", key) for key in _PCI_TYPES}),
        "mod_issue": bool(kinds & {("planning", key) for key in
                                   ("mod3_same_site", "mod3_facing", "mod30_same_site")}),
        "antenna_alarm": ("alarm", "antenna") in kinds,
        "handover_param": "lb_off_high_load" in codes or has_param("lte_intra"),
        "interop_param": "eps_fallback_off" in codes or has_param("nr_to_lte"),
        "shared": (assessment.get("sharing") or {}).get("mode") == "shared_carrier",
        "low_confidence": assessment.get("confidence") == "low",
        "alarms_first": bool(assessment.get("alarms_first")),
        "dense": (assessment.get("scene") or {}).get("spacing_band") == "dense",
        "power_headroom": False,
    }
    ctx["power_headroom"] = bool((assessment.get("power") or {}).get("headroom_available")
                                 and (assessment.get("power") or {}).get("headroom", 0) > 0)
    ctx["no_power_headroom"] = not ctx["power_headroom"]
    return ctx


def _hit_groups(findings: List[Dict[str, Any]]) -> List[Tuple[str, List[Dict[str, Any]]]]:
    """命中规则按场景归并，最严重的场景排前。"""
    groups: Dict[str, List[Dict[str, Any]]] = {}
    for finding in findings:
        if finding.get("status") == "hit":
            groups.setdefault(_SCENE_BY_RULE.get(finding.get("rule_id"), "drop"), []).append(finding)
    severity = {scene: min(_SEVERITY_ORDER.get(f.get("severity"), 1) for f in items)
                for scene, items in groups.items()}
    return sorted(groups.items(), key=lambda pair: severity[pair[0]])


def _evidence_ids(evidence: List[Dict[str, Any]], *categories: str) -> List[str]:
    return [item["id"] for item in evidence if item.get("category") in categories]


def _direction(scene: str, ctx: Dict[str, Any]) -> Tuple[str, str]:
    """按证据组合给出根因方向与基础置信度。"""
    if scene == "weak_coverage":
        if ctx["azimuth_suspect"]:
            return "工参方位角可疑，弱覆盖可能来自工参错误或天馈姿态偏差", "medium"
        if ctx["neighbor_down"]:
            return "邻区在窗口内退服，本小区的弱覆盖可能是邻区退服造成的假象", "medium"
        return "弱覆盖，需结合路测与 MR 分布核实", "medium"
    if scene == "overlap_handover":
        if ctx["pci_issue"]:
            return "PCI 复用或模值冲突导致切换异常", "high" if ctx["mod_issue"] else "medium"
        if ctx["neighbor_issue"]:
            return "邻区漏配、单向或偏置配置不当导致切换异常", "medium"
        if ctx["handover_param"]:
            return "切换参数与同场景小区不一致或自相矛盾，疑似切换参数配置不当", "medium"
        return "重叠覆盖偏高，疑似切换参数与站间距不匹配", "medium"
    if scene == "interop":
        if ctx["interop_param"]:
            return "EPS 回落或异系统测量参数配置不当，导致 NR→LTE 切换成功率低", "medium"
        if ctx["neighbor_issue"]:
            return "缺少到 LTE 的邻区关系或邻区不允许切换，导致 NR→LTE 切换准备失败", "medium"
        return "NR→LTE 互操作成功率低，需结合 NR 覆盖水平与回落门限核实", "medium"
    if scene == "interference":
        if ctx["mod_issue"]:
            return "同频干扰，存在 PCI 模值冲突，需先做 PCI 规划", "high"
        if ctx["antenna_alarm"]:
            return "天馈告警引起的互调或驻波问题", "medium"
        return "上行干扰偏高，未关联到 PCI 冲突或天馈告警，优先排查外部干扰与设备通道", "medium"
    if scene == "capacity":
        return ("共享载波合并负荷偏高，需电信联通双方联合评估容量", "medium") if ctx["shared"] \
            else ("容量或负荷偏高，先看邻区与异频载波是否有容量余量", "medium")
    if scene == "access":
        return "接入成功率低，疑似接入拥塞或覆盖不足", "low"
    if scene == "drop":
        return "掉线率偏高，可能由覆盖、干扰或切换失败引起", "low"
    return "小区可用率偏低，未关联到窗口内告警，需核实", "low"


def _downgrade(confidence: str) -> str:
    index = _CONFIDENCE_ORDER.index(confidence)
    return _CONFIDENCE_ORDER[min(index + 1, len(_CONFIDENCE_ORDER) - 1)]


def _gate(hypothesis: Dict[str, Any], scene: str, ctx: Dict[str, Any]) -> None:
    """门控：共享载波感知类指标降级；工参可信度低时一律待核实。"""
    if ctx["shared"] and scene in _PERCEPTION_SCENES:
        hypothesis["confidence"] = _downgrade(hypothesis["confidence"])
        hypothesis["note"] = "共享载波缺分 PLMN KPI，无法区分双方用户的感知差异"
    if ctx["low_confidence"]:
        hypothesis["confidence"] = "low"
        hypothesis["pending_verification"] = True


def _hit_hypotheses(assessment: Dict[str, Any], findings: List[Dict[str, Any]],
                    ctx: Dict[str, Any]) -> List[Dict[str, Any]]:
    out = []
    all_evidence = assessment.get("evidence") or []
    neighbor_kinds = {
        "weak_coverage": ("neighbor_down",),
        "overlap_handover": ("none", "one_way", "cio", "no_handover"),
        "interop": ("none", "no_handover"),
    }
    for scene, items in _hit_groups(findings):
        direction, confidence = _direction(scene, ctx)
        evidence = [item["id"] for item in items]
        evidence += [entry["id"] for item in items for entry in (item.get("evidence") or [])[:2]]
        evidence += _evidence_ids(all_evidence, *neighbor_kinds.get(scene, ()))
        hypothesis = {"scene": scene, "label": SCENE_LABELS[scene], "direction": direction,
                      "confidence": confidence, "evidence": evidence,
                      "symptoms": _symptoms(scene, ctx, items)}
        _gate(hypothesis, scene, ctx)
        out.append(hypothesis)
    return out


def _symptoms(scene: str, ctx: Dict[str, Any], items: List[Dict[str, Any]]) -> List[str]:
    """供 advice 匹配参数建议的症状。"""
    rules = {item.get("rule_id") for item in items}
    symptoms = []
    if scene == "overlap_handover":
        symptoms.append("ping_pong" if "lte_overlap" in rules or ctx["dense"] else "late_ho")
        if ctx["handover_param"]:
            symptoms.append("handover_param")
    if scene == "weak_coverage":
        symptoms.append("power_up" if ctx["power_headroom"] else "no_power_headroom")
    if scene == "interop":
        symptoms.append("nr_to_lte_fail")
    return symptoms


def _planning_hypotheses(assessment: Dict[str, Any], scenes: set) -> List[Dict[str, Any]]:
    """规则未命中但规划核查有冲突时，单独给出 PCI/TAC 假设。"""
    out = []
    for scene, categories, direction in (
            ("pci", _PCI_TYPES, "PCI 复用距离或模值冲突，可能引起切换失败与同频干扰"),
            ("tac", {"tac_singularity"}, "TAC 插花，可能引起频繁位置更新与寻呼异常")):
        evidence = _evidence_ids(assessment.get("evidence") or [], *categories)
        if evidence and "overlap_handover" not in scenes and "interference" not in scenes:
            out.append({"scene": scene, "label": SCENE_LABELS[scene], "direction": direction,
                        "confidence": "medium", "evidence": evidence, "symptoms": []})
    return out


def converge(assessment: Dict[str, Any], findings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """证据组合 → 根因假设（告警根因置顶），统一编号 H1..Hn。"""
    ctx = context(assessment)
    hypotheses: List[Dict[str, Any]] = []
    alarms = assessment.get("alarms") or {}
    if ctx["alarms_first"]:
        evidence = _evidence_ids(assessment.get("evidence") or [], *(
            "power", "transport", "clock", "antenna", "manual", "service_down"))
        hypotheses.append({
            "scene": "alarm", "label": SCENE_LABELS["alarm"],
            "direction": "窗口内存在影响业务的告警，优先按设备、传输或电源故障处理，参数调整无效",
            "confidence": "high" if alarms.get("cell_service_affecting") else "medium",
            "evidence": evidence + [item["id"] for item in findings if item.get("status") == "hit"],
            "symptoms": [], "primary": True})
    hypotheses += _hit_hypotheses(assessment, findings, ctx)
    hypotheses += _planning_hypotheses(
        assessment, {scene for scene, _ in _hit_groups(findings)})
    for index, hypothesis in enumerate(hypotheses, start=1):
        hypothesis.setdefault("pending_verification", False)
        hypothesis["id"] = f"H{index}"
    return hypotheses
