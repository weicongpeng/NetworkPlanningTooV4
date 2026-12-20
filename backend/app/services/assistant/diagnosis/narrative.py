"""结论与建议：LLM 唯一介入点，且服务端校验引用与数字落地。

模型只写结论段 {conclusion}；建议由 assessment.hypotheses 的建议块确定性展开。
引用不存在或出现证据外的数字 → 回灌重试一次 → 仍失败则用模板生成（无 LLM 也有报告）。
"""
import json
import re
from typing import Any, Dict, List, Optional, Tuple

from .. import llm_client

_SYSTEM = """你是网优诊断助手。只基于给定的 hypotheses（根因假设）、findings/evidence 与 planning_checks 写结论，禁止编造任何数字或事实。
输出严格 JSON：{"conclusion":"..."}
- conclusion 用简体中文、先结论后依据，控制在 3 句以内；按「结论：…」与「依据：…」分两行写；
- 结论按 hypotheses 的顺序逐条改写根因方向，并用 H1/H2 标注假设编号；依据只引用假设 evidence 里存在的编号（如 F1/K1/G1/N1/R1）；
- 只写命中的异常，不要罗列正常指标、正常规则或"未见异常"；不要写「数据不足」「其余正常」等兜底描述；
- 置信度为"低"或带待核实标记的假设，必须写成"疑似/需核实"，不得写成确定结论；
- 不要出现 hit=true、status、rule_id 这类内部字段名；不要出现给定材料之外的数字、百分比、日期或小区名。"""
_CONFIDENCE_LABELS = {"high": "高", "medium": "中", "low": "低"}
_DATE_RE = re.compile(r"\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?")
_NUMBER_RE = re.compile(r"(?<![\w.])(-?\d+(?:\.\d+)?)(?=\s*(?:%|％|个|次|分|dBm|Mbps|GB)?(?![\w.]))")


def _number_variants(number: float) -> set:
    return {str(number), str(round(number, 4)),
            f"{number:.1f}", f"{number:.2f}", f"{number:g}"}


def _planning_numbers(report: Dict[str, Any]) -> set:
    """规划核查块里允许出现在结论中的数字（门限/距离/PCI/TAC/计数/占比）。"""
    planning = report.get("planning") or {}
    if not planning.get("found"):
        return set()
    pci, tac = planning.get("pci") or {}, planning.get("tac") or {}
    raw: List[float] = []
    for key in ("target_pci", "reuse_gate_m", "nearest_same_pci_distance_m",
                "checked_neighbors", "nearby_count"):
        value = pci.get(key)
        if isinstance(value, (int, float)):
            raw.append(float(value))
    for conflict in pci.get("conflicts") or []:
        if isinstance(conflict.get("distance_m"), (int, float)):
            raw.append(float(conflict["distance_m"]))
    for key in ("target_tac", "dominant_tac", "valid_neighbor_count"):
        value = tac.get(key)
        if isinstance(value, (int, float)):
            raw.append(float(value))
    ratio = tac.get("diff_tac_ratio")
    if isinstance(ratio, (int, float)):
        raw.extend([float(ratio), round(float(ratio) * 100, 2)])
    allowed: set = set()
    for number in raw:
        allowed |= _number_variants(number)
    return allowed


def _allowed_numbers(findings: List[Dict[str, Any]],
                     report: Optional[Dict[str, Any]] = None) -> set:
    allowed = {str(len([f for f in findings if f.get("status") == "hit"]))}
    for finding in findings:
        for evidence in finding.get("evidence") or []:
            if evidence.get("hit") is not True:
                continue
            for key in ("value", "threshold", "baseline"):
                value = evidence.get(key)
                if value is None:
                    continue
                try:
                    number = float(value)
                except (TypeError, ValueError):
                    continue
                allowed |= _number_variants(number)
    if report is not None:
        allowed |= _planning_numbers(report)
        allowed |= _assessment_numbers(report)
    return allowed


_FLOAT_RE = re.compile(r"-?\d+(?:\.\d+)?")


def _assessment_numbers(report: Dict[str, Any]) -> set:
    """根因评估里允许出现在结论中的数字：证据计数、参数当前值、功率与站间距。"""
    assessment = report.get("assessment") or {}
    raw: List[Any] = []
    for item in assessment.get("evidence") or []:
        raw += [item.get("count"), item.get("value")]
    for value in ((assessment.get("params") or {}).get("values") or {}).values():
        text = str(value.get("value") or "")
        if not value.get("mixed"):
            raw += _FLOAT_RE.findall(text)
    raw += list((assessment.get("power") or {}).values())
    raw += [(assessment.get("scene") or {}).get("avg_site_spacing_m")]
    raw += [len(assessment.get("hypotheses") or [])]
    allowed: set = set()
    for value in raw:
        try:
            allowed |= _number_variants(float(value))
        except (TypeError, ValueError):
            continue
    return allowed


def _assessment_ids(report: Dict[str, Any]) -> set:
    assessment = report.get("assessment") or {}
    ids = {item.get("id") for item in assessment.get("workparam_checks") or []}
    ids |= {item.get("id") for item in assessment.get("evidence") or []}
    ids |= {item.get("id") for item in assessment.get("hypotheses") or []}
    return {item for item in ids if item}


def _from_assessment(report: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """有根因评估时，结论与建议都由假设确定性生成（LLM 只负责改写结论）。"""
    assessment = report.get("assessment") or {}
    hypotheses = assessment.get("hypotheses") or []
    if not assessment:
        return None
    lines = []
    if hypotheses:
        lines.append("结论：" + "；".join(
            f"{h['id']} {h['direction']}（置信度{_CONFIDENCE_LABELS.get(h['confidence'], '低')}）"
            for h in hypotheses))
        lines.append("依据：" + "；".join(
            f"{h['id']} 见 {' '.join(h['evidence'][:4])}" for h in hypotheses if h.get("evidence")))
    else:
        lines.append("未命中预设异常规则。")
    gaps = [gap.get("message") for gap in assessment.get("data_gaps") or []]
    if gaps:
        lines.append("数据缺口：" + "；".join(gaps[:3]))
    suggestions = []
    for hypothesis in hypotheses:
        for action in hypothesis.get("actions") or []:
            text = action["text"]
            if action.get("requires_joint_review"):
                text += "（需电信联通联合评估/会签）"
            if action.get("param"):
                text += f"。{action['param']['name']}；当前 {action['param']['current']}；{action['param']['direction']}，{action['param']['max_step']}"
            if action.get("monitoring"):
                text += f"。反向监控：{'、'.join(action['monitoring'])}；验证窗口：{action['verification_window']}；回退条件：{action['rollback']}"
            suggestions.append({"text": text, "evidence": (hypothesis.get("evidence") or [])[:3]})
    notes = []
    if any(f.get("status") == "hit" for f in report.get("findings") or []):
        notes.append("规则阈值与场景建议均为草稿，待省公司口径确认")
    return {"conclusion": "\n".join(lines), "suggestions": suggestions,
            "source": "template", "notes": notes}


def _planning_summary(report: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """供 LLM 引用的规划核查事实摘要（只保留结论所需字段，冲突取前 5 条）。"""
    planning = report.get("planning") or {}
    if not planning.get("found"):
        return None
    pci, tac = planning.get("pci") or {}, planning.get("tac") or {}
    conflicts = [
        {"check_label": c.get("check_label") or c.get("check_type"),
         "cell_name": c.get("cell_name"), "reason": c.get("reason"),
         "distance_m": c.get("distance_m")}
        for c in (pci.get("conflicts") or [])[:5]
    ]
    ratio = tac.get("diff_tac_ratio")
    return {
        "pci": {
            "status": pci.get("status"), "target_pci": pci.get("target_pci"),
            "reuse_gate_m": pci.get("reuse_gate_m"),
            "nearest_same_pci_cell": pci.get("nearest_same_pci_cell"),
            "nearest_same_pci_distance_m": pci.get("nearest_same_pci_distance_m"),
            "conflicts": conflicts,
        },
        "tac": {
            "status": tac.get("status"), "is_singularity": tac.get("is_singularity"),
            "target_tac": tac.get("target_tac"), "dominant_tac": tac.get("dominant_tac"),
            "diff_tac_ratio_percent": round(ratio * 100, 2)
            if isinstance(ratio, (int, float)) else None,
            "valid_neighbor_count": tac.get("valid_neighbor_count"),
        },
    }


def _validate(texts: List[str], findings: List[Dict[str, Any]],
              report: Optional[Dict[str, Any]] = None) -> Optional[str]:
    valid_ids = {f.get("id") for f in findings}
    valid_ids |= {e.get("id") for f in findings for e in (f.get("evidence") or [])}
    if report is not None:
        valid_ids |= _assessment_ids(report)
    allowed_numbers = _allowed_numbers(findings, report)
    for text in texts:
        for token in re.findall(r"(?<![A-Za-z0-9])[FKWGNPRHC]\d+(?![A-Za-z0-9])", text):
            if token not in valid_ids:
                return f"引用 {token} 不存在"
        if re.search(r"hit\s*=\s*(true|false)", text):
            return "结论中出现内部字段名 hit=true/false"
        cleaned = _DATE_RE.sub(" ", text)
        numbers = set(_NUMBER_RE.findall(cleaned))
        for number in numbers:
            if number not in allowed_numbers:
                return f"数字 {number} 不在证据中"
        # 未命中的证据不能写成"超门槛/异常依据"：其值与门槛同时出现即判为误述。
        # 中文紧贴数字时 _NUMBER_RE 取不到值，这里用宽松正则单独提取。
        text_numbers = set(re.findall(r"-?\d+(?:\.\d+)?", cleaned))
        for finding in findings:
            for evidence in finding.get("evidence") or []:
                if evidence.get("hit") is not False:
                    continue
                variants: set = set()
                for key in ("value", "threshold", "baseline"):
                    value = evidence.get(key)
                    if value is None:
                        continue
                    try:
                        number = float(value)
                        variants |= _number_variants(number)
                        # 数字紧邻中文时正则会丢掉负号，绝对值形式也要能匹配
                        variants |= _number_variants(abs(number))
                    except (TypeError, ValueError):
                        continue
                if len(variants & text_numbers) >= 2:
                    return f"证据 {evidence.get('id')} 未命中，不能作为异常依据"
    return None


def _parse(content: str) -> Optional[Dict[str, Any]]:
    content = (content or "").strip()
    if content.startswith("```"):
        content = re.sub(r"^```(?:json)?\s*|\s*```$", "", content, flags=re.MULTILINE).strip()
    match = re.search(r"\{.*\}", content, flags=re.DOTALL)
    if not match:
        return None
    try:
        parsed = json.loads(match.group(0))
    except json.JSONDecodeError:
        return None
    if not isinstance(parsed, dict) or not isinstance(parsed.get("conclusion"), str):
        return None
    suggestions = parsed.get("suggestions") or []
    if not isinstance(suggestions, list):
        return None
    return {
        "conclusion": parsed["conclusion"],
        "suggestions": [s for s in suggestions
                        if isinstance(s, dict) and isinstance(s.get("text"), str)],
    }


# 规划核查冲突类型 → 中文标签（与 report_schema._PLAN_CHECK_LABELS 保持一致）
_PLAN_CHECK_LABELS = {
    "reuse_distance": "复用距离",
    "mod3_same_site": "同站模3",
    "mod3_facing": "对打模3",
    "mod30_same_site": "同站模30",
}


def _planning_fallback(report: Dict[str, Any]) -> Tuple[str, List[Dict[str, Any]]]:
    """无 LLM 时把规划核查结果确定性地写进结论与建议（数字全部来自报告槽位）。"""
    planning = report.get("planning") or {}
    if not planning.get("found"):
        return "", []
    pci, tac = planning.get("pci") or {}, planning.get("tac") or {}
    parts: List[str] = []
    suggestions: List[Dict[str, Any]] = []
    conflicts = pci.get("conflicts") or []
    if pci.get("status") == "hit" and conflicts:
        labels = "、".join(dict.fromkeys(
            c.get("check_label") or _PLAN_CHECK_LABELS.get(c.get("check_type"), c.get("check_type"))
            for c in conflicts))
        parts.append(f"PCI{labels}共 {len(conflicts)} 项冲突")
        suggestions.append({
            "text": "结合规划核查结果现场复核 PCI 分配，对复用距离不足或模值冲突的小区重新规划 PCI。",
            "evidence": []})
    if tac.get("status") == "hit" and tac.get("is_singularity"):
        ratio = tac.get("diff_tac_ratio")
        ratio_text = (f"，异 TAC 邻区占比 {ratio * 100:.1f}%"
                      if isinstance(ratio, (int, float)) else "")
        parts.append(f"TAC 存在插花（本小区 TAC={tac.get('target_tac')}，"
                     f"周边主流 TAC={tac.get('dominant_tac')}{ratio_text}）")
        suggestions.append({
            "text": "核查 TAC 插花成因，评估将本小区 TAC 调整为与周边主流区域一致。",
            "evidence": []})
    suffix = ("规划参数核查：" + "；".join(parts) + "。") if parts else ""
    return suffix, suggestions


def _fallback(findings: List[Dict[str, Any]], reason: str = "",
              report: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    if report is not None and report.get("assessment"):
        assessed = _from_assessment(report)
        if assessed is not None:
            return {**assessed, "reason": reason}
    hits = [f for f in findings if f.get("status") == "hit"]
    lines: List[str] = []
    if hits:
        lines.append("命中：" + "、".join(f"{f['id']} {f['scene']}" for f in hits) + "。")
        suggestions = [{
            "text": f["suggestions"][0],
            "evidence": [f["id"], *[e["id"] for e in (f.get("evidence") or [])[:1]]],
        } for f in hits if f.get("suggestions")]
    else:
        lines.append("未命中预设异常规则。")
        suggestions = []
    if report is not None:
        planning_suffix, planning_suggestions = _planning_fallback(report)
        if planning_suffix:
            lines.append(planning_suffix)
            suggestions.extend(planning_suggestions)
    return {"conclusion": "\n".join(lines), "suggestions": suggestions,
            "source": "template", "reason": reason}


def _hypotheses_summary(report: Dict[str, Any]) -> List[Dict[str, Any]]:
    """交给 LLM 的根因假设摘要：只保留写结论需要的字段。"""
    return [{key: hypothesis.get(key) for key in
             ("id", "direction", "confidence", "pending_verification", "evidence")}
            for hypothesis in (report.get("assessment") or {}).get("hypotheses") or []]


def _llm_result(parsed: Dict[str, Any], report: Dict[str, Any],
                model: Optional[str]) -> Dict[str, Any]:
    """LLM 只负责结论；有根因评估时建议与提示由建议块确定性给出。"""
    assessed = _from_assessment(report)
    if assessed is None:
        return {**parsed, "source": "llm", "model": model}
    return {**assessed, "conclusion": parsed["conclusion"],
            "source": "llm", "model": model}


def compose(report: Dict[str, Any], findings: List[Dict[str, Any]],
            model: Optional[str] = None) -> Dict[str, Any]:
    """生成结论段；任何校验失败都回退模板，保证报告可用且不含编造数字。"""
    hits = [f for f in findings if f.get("status") == "hit"]
    if not llm_client.is_configured():
        return _fallback(findings, "大模型未配置", report)
    # 无命中时结论只能是"未命中预设异常规则"；不给 LLM 机会拿正常指标的
    # 值/基线自行比较后编造"命中"，否则会与规则命中表自相矛盾。
    if not hits:
        return _fallback(findings, "无规则命中", report)
    summary = [{
        "id": f["id"], "scene": f["scene"], "status": f["status"],
        "severity": f["severity"], "evidence": f["evidence"],
        "root_causes": f["root_causes"], "suggestions": f["suggestions"],
    } for f in hits]
    # 基线/方向仅用于人工对照：一旦喂给 LLM，它会拿"高于基线"自行判命中，
    # 与规则卡的硬阈值判定不一致。这里只保留值/单位，不暴露基线与方向。
    kpi_rows = [
        {k: row.get(k) for k in ("metric_id", "name", "value", "unit")}
        for row in ((report.get("kpi") or {}).get("rows") or [])
    ]
    payload = json.dumps({
        "cell_name": report.get("cell_name"), "network_type": report.get("network_type"),
        "window": report.get("window"), "findings": summary,
        "kpi_rows": kpi_rows,
        "planning_checks": _planning_summary(report),
        "hypotheses": _hypotheses_summary(report),
    }, ensure_ascii=False, default=str)
    messages = [
        {"role": "system", "content": _SYSTEM},
        {"role": "user", "content": payload},
    ]
    for attempt in range(2):
        try:
            reply = llm_client.chat(messages, tools=None, temperature=0.1)
            parsed = _parse(reply.get("content") or "")
        except Exception as exc:
            parsed, error = None, f"调用失败：{exc}"
        else:
            error = None
        if parsed:
            # 建议段由建议块确定性生成，不经过模型；守卫只校验模型写的结论段
            error = _validate([parsed["conclusion"]], findings, report)
            if error is None:
                return _llm_result(parsed, report, model)
        messages.append({"role": "user", "content": f"上次输出不合规：{error}。请按原要求重新输出 JSON。"})
    return _fallback(findings, error or "输出格式不合规", report)
