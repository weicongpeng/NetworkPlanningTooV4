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

from .evidence import MIN_NEIGHBOR_RELATIONS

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
_MOD_TYPES = {"mod3_same_site", "mod3_facing", "mod30_same_site"}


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
        # 同名多行工参的规划字段冲突才是可用证据；方位角与最近邻方向的比对并不可靠
        "azimuth_suspect": "同名工参记录冲突" in checks,
        "neighbor_down": ("neighbor", "neighbor_down") in kinds,
        "neighbor_issue": bool(kinds & {("neighbor", key) for key in
                                        ("none", "one_way", "cio", "no_handover")}),
        # 切换指标按制式关联对应邻区关系数量：4G→4G / 5G→5G / 5G→4G
        "few_lte_lte": ("neighbor", "few_lte_lte") in kinds,
        "few_nr_nr": ("neighbor", "few_nr_nr") in kinds,
        "few_nr_lte": ("neighbor", "few_nr_lte") in kinds,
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
        "carrier_load": assessment.get("carrier_load") or {},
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


def _fmt(value: Any, unit: str) -> str:
    text = f"{float(value):.2f}".rstrip("0").rstrip(".")
    if unit in ("percent", "%"):
        return f"{text}%"
    return text if unit in ("", "count", "个", "条", "次") else f"{text}{unit}"


def kpi_facts(items: List[Dict[str, Any]]) -> str:
    """命中指标的数值事实：取值、与门限的关系、同组基线。假设里的数字只来自这里。"""
    parts = []
    for item in items:
        for entry in (item.get("evidence") or [])[:2]:
            if entry.get("hit") is not True or entry.get("value") is None:
                continue
            unit = str(entry.get("unit") or "")
            relation = "高于" if entry.get("op") in (">", ">=") else "低于"
            fact = (f"{entry.get('label')}{_fmt(entry['value'], unit)}{relation}门限"
                    f"{_fmt(entry['threshold'], unit)}")
            if entry.get("baseline") is not None:
                fact += f"（同组基线{_fmt(entry['baseline'], unit)}）"
            parts.append(fact)
    return "；".join(parts)


def _evidence_cells(assessment: Dict[str, Any], categories: set) -> str:
    """某类证据涉及的小区名（最多 3 个），用于把假设落到具体对象。"""
    detail = next((item.get("detail") for item in assessment.get("evidence") or []
                   if item.get("kind") == "planning" and item.get("category") in categories), "")
    return detail.split("；")[0]


def _neighbor_count(assessment: Dict[str, Any], category: str) -> int:
    """邻区数量证据里的条数，供根因方向引用具体数字。"""
    return next((item.get("count") or 0 for item in assessment.get("evidence") or []
                 if item.get("kind") == "neighbor" and item.get("category") == category), 0)


def _direction(scene: str, ctx: Dict[str, Any], facts: str, rules: set,
               assessment: Dict[str, Any]) -> Tuple[str, str]:
    """按证据组合给出根因方向与基础置信度；方向只陈述已命中的证据，不替证据下结论。"""
    lead = f"{facts}。" if facts else ""
    if scene == "weak_coverage":
        if ctx["neighbor_down"]:
            return lead + "窗口内有邻区退服，本小区的弱覆盖可能是邻区退服造成的假象，先恢复邻区再复测", "medium"
        if ctx["azimuth_suspect"]:
            return lead + "同名工参记录在方位角等规划字段上相互矛盾，弱覆盖可能来自工参错误，先核实工参", "medium"
        return lead + "弱覆盖，需结合路测与 MR 分布核实", "medium"
    if scene == "overlap_handover":
        if "lte_handover_poor" in rules or "nr_handover_poor" in rules:
            if ctx["pci_issue"]:
                return lead + f"切换成功率偏低，存在 PCI 复用或模值冲突（{_evidence_cells(assessment, _PCI_TYPES)}）", "medium"
            few_key = "few_lte_lte" if "lte_handover_poor" in rules else "few_nr_nr"
            if ctx[few_key]:
                label = "4G→4G" if few_key == "few_lte_lte" else "5G→5G"
                text = (f"切换成功率偏低，{label}邻区关系仅 {_neighbor_count(assessment, few_key)} 条"
                        f"（门限 {MIN_NEIGHBOR_RELATIONS} 条），切换候选不足")
                if ctx["neighbor_issue"]:
                    text += "，并存在邻区漏配、单向或偏置配置不当"
                return lead + text, "medium"
            if ctx["neighbor_issue"]:
                return lead + "切换成功率偏低，存在邻区漏配、单向或偏置配置不当", "medium"
            if ctx["handover_param"]:
                return lead + "切换成功率偏低，切换参数与同场景小区不一致或自相矛盾", "medium"
            return lead + "切换成功率偏低，未关联到邻区、PCI 或参数异常，需结合切换失败原因核实", "medium"
        if ctx["handover_param"]:
            return lead + "切换参数与同场景小区不一致或自相矛盾，疑似切换参数配置不当", "medium"
        return lead + "重叠覆盖偏高，可能造成同频干扰与切换频繁，优先评估覆盖重叠", "medium"
    if scene == "interop":
        if ctx["few_nr_lte"]:
            text = (f"NR→LTE 邻区关系仅 {_neighbor_count(assessment, 'few_nr_lte')} 条"
                    f"（门限 {MIN_NEIGHBOR_RELATIONS} 条），回落切换候选不足")
            if ctx["interop_param"]:
                text += "，同时需核对回落与异系统测量门限"
            return lead + text, "medium"
        if ctx["interop_param"]:
            return lead + "EPS 回落或异系统测量参数配置不当，导致 NR→LTE 切换成功率低", "medium"
        if ctx["neighbor_issue"]:
            return lead + "缺少到 LTE 的邻区关系或邻区不允许切换，导致 NR→LTE 切换准备失败", "medium"
        return lead + "NR→LTE 互操作成功率低，需结合 NR 覆盖水平与回落门限核实", "medium"
    if scene == "interference":
        if ctx["antenna_alarm"]:
            return lead + "上行干扰偏高，同时存在天馈告警，先处理天馈驻波或接头故障再复测", "medium"
        if "lte_overlap" in rules:
            return lead + "上行干扰偏高，同时重叠覆盖比偏高，优先判断为覆盖重叠引起的同频干扰", "medium"
        if ctx["mod_issue"]:
            return lead + f"上行干扰偏高，存在 PCI 模值冲突（{_evidence_cells(assessment, _MOD_TYPES)}），需先做 PCI 规划", "medium"
        return lead + "上行干扰偏高，未关联到重叠覆盖、PCI 冲突或天馈告警，优先排查外部干扰与设备通道", "medium"
    if scene == "capacity":
        load = ctx.get("carrier_load") or {}
        cross = load.get("cross_rat") or {}
        if cross.get("has_headroom"):
            peer = cross["best_peer"]
            return (lead + f"同站 {cross['target_label']} 高负荷、{cross['label']} 低负荷"
                    f"（PRB {load['target_prb']:.1f}% / {peer['prb']:.1f}%），"
                    f"建议将话务均衡到同站 {cross['label']} 小区 {peer['cell_name']}"), "medium"
        if cross and not load.get("best_peer"):
            peer = cross["best_peer"]
            return (lead + f"同站 {cross['target_label']} 与 {cross['label']} 小区 "
                    f"{peer['cell_name']} PRB 分别为 {load['target_prb']:.1f}% / {peer['prb']:.1f}%，"
                    "负荷基本均衡，优先评估整体容量"), "medium"
        if load:
            peer = load["best_peer"]
            if load["has_headroom"]:
                return (lead + f"同站异频载波 {peer['cell_name']}（{peer['frequency']}MHz）忙时 PRB "
                        f"{peer['prb']:.1f}%，比本小区低 {peer['gap']:.1f} 个百分点，存在负荷不均衡，可先做负荷均衡"), "medium"
            return (lead + f"同站异频载波 {peer['cell_name']}（{peer['frequency']}MHz）忙时 PRB "
                    f"{peer['prb']:.1f}%，与本小区相差 {peer['gap']:.1f} 个百分点，负荷均衡空间有限，倾向容量受限"), "medium"
        return lead + ("共享载波合并负荷偏高，需电信联通双方联合评估容量" if ctx["shared"]
                       else "容量或负荷偏高，未匹配到同站异频载波，无法判断负荷均衡空间"), "medium"
    if scene == "access":
        return lead + "接入成功率偏低，需核查 RACH 配置、接入门限与上行覆盖", "medium"
    if scene == "drop":
        if "lte_overlap" in rules:
            return lead + "掉线率偏高，同时重叠覆盖比偏高，可能由覆盖重叠引起的干扰导致", "medium"
        return lead + "掉线率偏高，需按释放原因区分空口失败、切换失败与设备原因", "medium"
    return lead + "小区可用率偏低，窗口内未查到本小区或所属站点的影响业务告警，需核对是否人工闭塞或传输中断", "medium"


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
    # 方向判断要看本小区全部命中的规则（如干扰场景需要知道是否同时命中重叠覆盖）
    all_rules = {item.get("rule_id") for item in findings if item.get("status") == "hit"}
    out = []
    all_evidence = assessment.get("evidence") or []
    neighbor_kinds = {
        "weak_coverage": ("neighbor_down",),
        "overlap_handover": ("none", "one_way", "cio", "no_handover",
                             "few_lte_lte", "few_nr_nr"),
        "interop": ("none", "no_handover", "few_nr_lte"),
    }
    for scene, items in _hit_groups(findings):
        direction, confidence = _direction(scene, ctx, kpi_facts(items), all_rules, assessment)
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
