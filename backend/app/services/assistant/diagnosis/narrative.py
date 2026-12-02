"""结论与建议：LLM 唯一介入点，且服务端校验引用与数字落地。

模型只输出 {conclusion, suggestions[{text, evidence:[F1,K1]}]}；
引用不存在或出现证据外的数字 → 回灌重试一次 → 仍失败则用规则卡模板生成（无 LLM 也有报告）。
"""
import json
import re
from typing import Any, Dict, List, Optional, Tuple

from .. import llm_client

_SYSTEM = """你是网优诊断助手。只基于给定的 findings/evidence 写结论与建议，禁止编造任何数字或事实。
输出严格 JSON：{"conclusion":"...","suggestions":[{"text":"...","evidence":["F1","K1"]}]}
- conclusion 用简体中文、先结论后依据，引用证据编号如 F1/K1；
- suggestions 每条给出可执行动作和证据编号；
- 不要出现给定证据之外的数字、百分比、日期或小区名。"""
_DATE_RE = re.compile(r"\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?")
_NUMBER_RE = re.compile(r"(?<![\w.])(-?\d+(?:\.\d+)?)(?=\s*(?:%|％|个|次|分|dBm|Mbps|GB)?(?![\w.]))")


def _allowed_numbers(findings: List[Dict[str, Any]]) -> set:
    allowed = {str(len([f for f in findings if f.get("status") == "hit"]))}
    for finding in findings:
        for evidence in finding.get("evidence") or []:
            for key in ("value", "threshold", "baseline"):
                value = evidence.get(key)
                if value is None:
                    continue
                try:
                    number = float(value)
                except (TypeError, ValueError):
                    continue
                allowed |= {str(number), str(round(number, 4)),
                            f"{number:.1f}", f"{number:.2f}", f"{number:g}"}
    return allowed


def _validate(texts: List[str], findings: List[Dict[str, Any]]) -> Optional[str]:
    valid_ids = {f.get("id") for f in findings}
    valid_ids |= {e.get("id") for f in findings for e in (f.get("evidence") or [])}
    for text in texts:
        for token in re.findall(r"\b[F]\d+\b|\b[K]\d+\b", text):
            if token not in valid_ids:
                return f"引用 {token} 不存在"
        cleaned = _DATE_RE.sub(" ", text)
        for number in _NUMBER_RE.findall(cleaned):
            if number not in _allowed_numbers(findings):
                return f"数字 {number} 不在证据中"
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


def _fallback(findings: List[Dict[str, Any]], reason: str = "") -> Dict[str, Any]:
    hits = [f for f in findings if f.get("status") == "hit"]
    if hits:
        conclusion = "本次诊断命中 " + str(len(hits)) + " 项异常：" + "、".join(
            f"{f['id']} {f['scene']}" for f in hits) + "。阈值草稿待省公司口径复核。"
        suggestions = [{
            "text": f["suggestions"][0],
            "evidence": [f["id"], *[e["id"] for e in (f.get("evidence") or [])[:1]]],
        } for f in hits if f.get("suggestions")]
    else:
        conclusion = "本次诊断未命中预设异常规则；请结合明细表与取数配方核对。" 
        suggestions = []
    return {"conclusion": conclusion, "suggestions": suggestions,
            "source": "template", "reason": reason}


def compose(report: Dict[str, Any], findings: List[Dict[str, Any]],
            model: Optional[str] = None) -> Dict[str, Any]:
    """生成结论段；任何校验失败都回退模板，保证报告可用且不含编造数字。"""
    if not llm_client.is_configured():
        return _fallback(findings, "大模型未配置")
    summary = [{
        "id": f["id"], "scene": f["scene"], "status": f["status"],
        "severity": f["severity"], "evidence": f["evidence"],
        "root_causes": f["root_causes"], "suggestions": f["suggestions"],
    } for f in findings]
    payload = json.dumps({
        "cell_name": report.get("cell_name"), "network_type": report.get("network_type"),
        "window": report.get("window"), "findings": summary,
        "kpi_rows": (report.get("kpi") or {}).get("rows") or [],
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
            error = _validate(texts, findings)
            if error is None:
                return {**parsed, "source": "llm", "model": model}
        messages.append({"role": "user", "content": f"上次输出不合规：{error}。请按原要求重新输出 JSON。"})
    return _fallback(findings, error or "输出格式不合规")
