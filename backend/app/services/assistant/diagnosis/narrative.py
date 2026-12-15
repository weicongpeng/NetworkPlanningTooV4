"""结论与建议：LLM 唯一介入点，且服务端校验引用与数字落地。

模型只输出 {conclusion, suggestions[{text, evidence:[F1,K1]}]}；
引用不存在或出现证据外的数字 → 回灌重试一次 → 仍失败则用规则卡模板生成（无 LLM 也有报告）。
"""
import json
import re
from typing import Any, Dict, List, Optional, Tuple

from .. import llm_client

_SYSTEM = """你是网优诊断助手。只基于给定的 findings/evidence 与 planning_checks 写结论与建议，禁止编造任何数字或事实。
输出严格 JSON：{"conclusion":"...","suggestions":[{"text":"...","evidence":["F1","K1"]}]}
- conclusion 用简体中文、先结论后依据，引用规则证据编号如 F1/K1；只写命中的异常，不要罗列正常指标项、正常规则或"未见异常"等正常结论；
- conclusion 控制在 3 句以内，按「命中：…」与「依据：…」分两行写，不要写「其余指标正常」「数据不足」等兜底描述；
- planning_checks 是规划参数核查的确定事实（PCI 复用距离/模值冲突、TAC 插花），可直接引用其中的数字与小区名；仅在存在冲突或插花时才另起一行给出规划判断，正常时完全不提；
- 结论只引用 hit=true 的证据；未命中的证据不得写成"超门槛/异常/偏高"，也不要同时写出它的数值与门槛；描述数值方向必须与 op 一致（> 用"高于/超过"，< 用"低于"）；
- suggestions 最多 3 条，每条一句话给出可执行动作和证据编号（规划类建议可不带编号），不重复结论；建议必须具体到操作对象、参数名与调整方向，禁止只写"检查/评估/查看/分析"等泛泛表述；
- 不要出现给定材料之外的数字、百分比、日期或小区名。"""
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
    return allowed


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
    allowed_numbers = _allowed_numbers(findings, report)
    for text in texts:
        for token in re.findall(r"\b[F]\d+\b|\b[K]\d+\b", text):
            if token not in valid_ids:
                return f"引用 {token} 不存在"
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
            texts = [parsed["conclusion"], *(s["text"] for s in parsed["suggestions"])]
            error = _validate(texts, findings, report)
            if error is None:
                return {**parsed, "source": "llm", "model": model}
        messages.append({"role": "user", "content": f"上次输出不合规：{error}。请按原要求重新输出 JSON。"})
    return _fallback(findings, error or "输出格式不合规", report)
