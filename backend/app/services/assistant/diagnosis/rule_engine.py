"""规则评估：策略卡条件 vs 采集到的窗口聚合值 → findings + 证据。

数据缺失一律标 insufficient，不猜、不补全；阈值来自知识库规则卡（draft 会在报告里提示）。
"""
from typing import Any, Dict, List, Optional

from ..semantic import metric_registry

_OPS = {
    ">": lambda a, b: a > b,
    ">=": lambda a, b: a >= b,
    "<": lambda a, b: a < b,
    "<=": lambda a, b: a <= b,
    "=": lambda a, b: a == b,
    "!=": lambda a, b: a != b,
}


def _summary_values(collected: Dict[str, Any]) -> Dict[str, Any]:
    rows = (collected.get("kpi") or {}).get("summary", {}).get("rows") or []
    return rows[0] if rows else {}


def _baseline_values(collected: Dict[str, Any]) -> Dict[str, Any]:
    rows = (collected.get("kpi") or {}).get("baseline", {}).get("rows") or []
    return rows[0] if rows else {}


def evaluate(collected: Dict[str, Any], rules: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """每条规则卡产出一条 finding：status=hit / ok / insufficient。

    证据编号在整份报告内全局递增（K1..Kn），避免多张规则卡各自从 K1 起编导致引用重复。
    """
    values = _summary_values(collected)
    baseline = _baseline_values(collected)
    window = collected.get("window") or {}
    findings: List[Dict[str, Any]] = []
    evidence_seq = 0
    for card in rules:
        evidence: List[Dict[str, Any]] = []
        hits: List[bool] = []
        missing = False
        for cond in card.get("conditions") or []:
            mid = cond.get("metric_id")
            value = values.get(mid)
            if value is None:
                missing = True
                continue
            definition = metric_registry.get(mid) or {}
            op = cond.get("op")
            if op not in _OPS:
                missing = True
                continue
            threshold = float(cond["threshold"])
            hit = bool(_OPS[op](float(value), threshold))
            hits.append(hit)
            evidence_seq += 1
            evidence.append({
                "id": f"K{evidence_seq}",
                "hit": hit,
                "metric_id": mid,
                "label": definition.get("name") or mid,
                "value": round(float(value), 4),
                "unit": definition.get("unit") or "",
                "aggregation": cond.get("agg") or definition.get("aggregation") or "avg",
                "granularity": cond.get("granularity") or "",
                "op": op, "threshold": threshold,
                "baseline": baseline.get(mid),
                "window": f"{window.get('start') or '起'} ~ {window.get('end') or '今'}",
                "source": definition.get("source") or "",
            })
        if not evidence:
            status = "insufficient"
        elif card.get("logic") == "all":
            status = "insufficient" if missing else "hit" if all(hits) else "ok"
        else:
            # any 口径：只要有一个条件取到值就按已取到的条件判定，不因个别指标缺列降级
            status = "hit" if any(hits) else "ok"
        findings.append({
            "id": f"F{len(findings) + 1}",
            "rule_id": card.get("rule_id", ""),
            "scene": card.get("scene") or card.get("title", ""),
            "severity": card.get("severity") or "medium",
            "status": status,
            "status_label": {"hit": "命中", "ok": "未见异常", "insufficient": "数据不足"}[status],
            "threshold_status": card.get("status") or "draft",
            "evidence": evidence,
            "root_causes": card.get("root_causes") or [],
            "suggestions": card.get("suggestions") or [],
            "references": card.get("references") or [],
        })
    return findings


def hit_findings(findings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [f for f in findings if f["status"] == "hit"]


def all_evidence(findings: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    return [e for f in findings for e in f["evidence"]]
