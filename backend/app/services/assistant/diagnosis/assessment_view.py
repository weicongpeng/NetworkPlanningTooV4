"""根因评估槽位的文本视图：报告 Markdown 导出与对话摘要共用同一份措辞。"""

_CONFIDENCE = {"high": "高", "medium": "中", "low": "低"}


def _power_line(assessment: dict) -> str:
    power = assessment.get("power") or {}
    if not power.get("headroom_available"):
        return "功率余量：工参未入库功率字段，无法评估"
    return (f"功率余量：{power['headroom']:+.1f}{power['unit']}"
            f"（最大 {power['max_tx_power']:.1f} − 实际 {power['actual_tx_power']:.1f} {power['unit']}）")


def _header_lines(assessment: dict) -> list:
    scene = assessment.get("scene") or {}
    sharing = assessment.get("sharing") or {}
    parts = [f"工参可信度：{_CONFIDENCE.get(assessment.get('confidence'), '低')}"]
    if sharing.get("mode_label"):
        plmns = "、".join(sharing.get("plmns") or [])
        parts.append(f"共享属性：{sharing['mode_label']}" + (f"（PLMN {plmns}）" if plmns else ""))
    if scene.get("cover_type_label"):
        spacing = scene.get("avg_site_spacing_m")
        scene_text = scene["cover_type_label"]
        if scene.get("spacing_band_label"):
            scene_text += f"·{scene['spacing_band_label']}"
        if spacing:
            scene_text += f"（约 {spacing}m）"
        parts.append(f"场景：{scene_text}")
    if assessment.get("power"):
        parts.append(_power_line(assessment))
    return parts


def _hypothesis_lines(hypothesis: dict) -> list:
    flags = []
    if hypothesis.get("pending_verification"):
        flags.append("待核实")
    if hypothesis.get("note"):
        flags.append(hypothesis["note"])
    suffix = f"（{'，'.join(flags)}）" if flags else ""
    lines = [f"- {hypothesis['id']} {hypothesis['label']}（置信度{_CONFIDENCE.get(hypothesis['confidence'], '低')}）"
             f"{suffix}：{hypothesis['direction']}；依据 {' '.join(hypothesis.get('evidence') or [])[:80]}"]
    for action in hypothesis.get("actions") or []:
        text = f"  {action['priority']}. {action['text']}"
        if action.get("requires_joint_review"):
            text += "【需电信联通联合评估/会签】"
        if action.get("param"):
            param = action["param"]
            text += (f"（{param['name']}；当前 {param['current']}；{param['direction']}，"
                     f"{param['max_step']}）")
        lines.append(text)
        if action.get("monitoring"):
            lines.append(f"     反向监控：{'、'.join(action['monitoring'])}；"
                         f"验证窗口：{action['verification_window']}；回退条件：{action['rollback']}")
    return lines


def to_markdown_lines(assessment: dict) -> list:
    """根因评估的 Markdown 行；评估为空（旧报告）时返回空列表。"""
    if not assessment:
        return []
    lines = ["## 七、根因评估", ""]
    lines += [f"- {part}" for part in _header_lines(assessment)]
    checks = assessment.get("workparam_checks") or []
    if checks:
        lines.append("- 工参检查：" + "；".join(
            f"{check['id']} {check['check']}（{check['message']}）" for check in checks))
    # 工参检查项（W#，无 kind）已单独成行，这里只列告警/邻区/规划/参数证据
    evidence = [item for item in assessment.get("evidence") or [] if item.get("kind")]
    if evidence:
        lines.append("- 证据：" + "；".join(
            f"{item['id']} {item['label']}" + (f" ×{item['count']}" if item.get("count") else "")
            + f"（{item.get('detail', '')}）" for item in evidence))
    lines += [line for hypothesis in assessment.get("hypotheses") or []
              for line in _hypothesis_lines(hypothesis)]
    gaps = assessment.get("data_gaps") or []
    if gaps:
        lines.append("- 数据缺口：" + "；".join(gap["message"] for gap in gaps))
    lines.append("")
    return lines


def summary(assessment: dict) -> dict:
    """对话工具回给模型的精简摘要：只带写结论需要的字段。"""
    if not assessment:
        return {}
    return {
        "confidence": assessment.get("confidence"),
        "sharing_mode": (assessment.get("sharing") or {}).get("mode"),
        "hypotheses": [{key: hypothesis.get(key) for key in
                        ("id", "label", "direction", "confidence", "pending_verification", "evidence")}
                       for hypothesis in assessment.get("hypotheses") or []],
        "data_gaps": [gap.get("message") for gap in assessment.get("data_gaps") or []],
    }
