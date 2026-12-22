"""诊断编排：解析一次小区 → 采集 → 规则评估 → 固定槽位 → 结论 → 落库。"""
import json
import time
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from app.core.database import SessionLocal
from app.models.database import AssistantReport, Sector, Site
from app.services.data_group import group_sql_filter, user_group

from .. import catalog, knowledge, llm_config, logging_service, query_service
from ..query_service import _resolve_cell_name  # 与查询工具共用同一套小区解析逻辑
from . import (advice, carrier_balance, cell_profile, collector, evidence, hypotheses,
               narrative as narrative_module, param_evidence, report_schema, rule_engine)


def _network_type(db, cell_name: str, user=None) -> Optional[str]:
    q = db.query(Site.network_type).join(Sector, Sector.site_id_fk == Site.id)\
        .filter(Sector.name == cell_name)
    f = group_sql_filter(Sector.city, Sector.operator, user)
    if f is not None:
        q = q.filter(f)
    row = q.first()
    return row[0] if row else None


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _group(user) -> Dict[str, Any]:
    group = user_group(user) if user is not None else None
    return {"city": group[0] if group else None,
            "operator": group[1] if group else None,
            "username": getattr(user, "username", None) if user else None,
            "user_id": getattr(user, "id", None) if user else None}


def _similar(report: Dict[str, Any], report_id: int, user=None) -> List[Dict[str, Any]]:
    rules = set(report.get("_hit_rules") or [])
    if not rules:
        return []
    with SessionLocal() as db:
        q = db.query(AssistantReport).filter(AssistantReport.id != report_id)
        group = _group(user)
        if group["city"]:
            q = q.filter(AssistantReport.city == group["city"],
                         AssistantReport.operator == group["operator"])
        if report.get("network_type"):
            q = q.filter(AssistantReport.network_type == report["network_type"])
        rows = q.order_by(AssistantReport.created_at.desc()).limit(200).all()
    out = []
    for row in rows:
        try:
            other = set(json.loads(row.rule_ids_json or "[]"))
        except Exception:
            continue
        union = rules | other
        if not union:
            continue
        overlap = len(rules & other) / len(union)
        if overlap > 0:
            out.append({"report_id": row.id, "cell_name": row.cell_name,
                        "created_at": row.created_at, "overlap": round(overlap, 3)})
    out.sort(key=lambda item: -item["overlap"])
    return out[:3]


def _assess(collected: Dict[str, Any], findings: List[Dict[str, Any]], cell_name: str,
            network_type: Optional[str], user) -> Dict[str, Any]:
    """根因评估：小区画像（工参可信度、共享属性、场景、功率）+ 告警/邻区/规划/参数证据。"""
    window = collected.get("window") or {}
    profile = cell_profile.build(cell_name, network_type, user,
                                 neighbors=collected.get("neighbors"))
    signals = evidence.collect(collected, profile, cell_name, user)
    hit_rules = [finding.get("rule_id") for finding in findings if finding.get("status") == "hit"]
    params = param_evidence.collect(cell_name, network_type, user, hit_rules)
    profile["evidence"] = [*profile.get("workparam_checks", []), *signals["items"], *params["items"]]
    profile["alarms"] = signals["alarms"]
    profile["alarms_first"] = signals["alarms_first"]
    profile["params"] = {key: params[key] for key in ("found", "values", "plmns", "param_rows")}
    if params.get("gap"):
        profile.setdefault("data_gaps", []).append(params["gap"])
    if any(f.get("rule_id") in ("lte_high_load", "nr_high_load")
           and f.get("status") == "hit" for f in findings):
        load = carrier_balance.analyze_carrier_load(
            cell_name, network_type, user, window.get("start"), window.get("end"))
        if load:
            profile["carrier_load"] = load
            peer = (load.get("best_peer") or
                    (load.get("cross_rat") or {}).get("best_peer") or {})
            profile.setdefault("evidence", []).append({
                "id": "C1", "kind": "capacity", "category": "carrier_load",
                "label": "同站异频载波负荷对比", "count": len(load["peers"]),
                "value": peer.get("gap", 0), "detail": load["detail"]})
        else:
            profile.setdefault("data_gaps", []).append({
                "code": "carrier_load",
                "message": "未匹配到同站异频载波及其忙时 PRB，无法判断负荷均衡空间"})
    root_causes = hypotheses.converge(profile, findings)
    advice.attach(profile, root_causes, network_type)
    profile["hypotheses"] = root_causes
    return profile


def _carrier_advice(findings: List[Dict[str, Any]], cell_name: str, network_type: Optional[str],
                    user, start: Optional[str], end: Optional[str]) -> None:
    """高负荷命中时，结合同站异频载波的忙时 PRB 给出负荷均衡建议。"""
    if not any(carrier_balance.is_high_load(f.get("rule_id")) and f.get("status") == "hit"
               for f in findings):
        return
    advice = carrier_balance.build_carrier_advice(cell_name, network_type, user, start, end)
    if not advice:
        return
    for finding in findings:
        if carrier_balance.is_high_load(finding.get("rule_id")) and finding.get("status") == "hit":
            finding["suggestions"] = [advice, *(finding.get("suggestions") or [])]


def _persist_report(report: Dict[str, Any], hits: List[str], resolved: str,
                    network_type: Optional[str], start: Optional[str], end: Optional[str],
                    model: Optional[str], user) -> Tuple[Optional[int], str]:
    """报告落库并补相似案例；返回 (report_id, created_at)。"""
    with SessionLocal() as db:
        row = AssistantReport(
            **_group(user), cell_name=resolved, network_type=network_type,
            window_start=start, window_end=end,
            report_json=json.dumps(report, ensure_ascii=False, default=str),
            rule_ids_json=json.dumps(hits, ensure_ascii=False),
            model=model, created_at=_now())
        db.add(row)
        db.commit()
        report_id, created_at = row.id, row.created_at
    report["similar_cases"] = _similar(report, report_id, user)
    return report_id, created_at


def build_report(cell_name: str, user=None, start: Optional[str] = None,
                 end: Optional[str] = None, use_llm: bool = True,
                 persist: bool = True) -> Dict[str, Any]:
    """生成并持久化诊断报告；失败返回 ok=false + 原因（不抛给前端）。

    persist=False 仅供只读评测：不写报告表与调用日志。
    """
    started = time.monotonic()
    if user is not None and user_group(user) is None:
        return {"ok": False, "error": "当前账号未配置地市/运营商，无法查询任何数据"}
    with SessionLocal() as db:
        resolved, candidates = _resolve_cell_name(db, cell_name, user)
        if not resolved:
            return {"ok": False, "found": False, "candidates": candidates,
                    "error": (f"未唯一确定「{cell_name}」，请用候选中的精确名称重问"
                              if candidates else f"未找到名称含「{cell_name}」的小区")}
        network_type = _network_type(db, resolved, user)

    collected = collector.collect(resolved, network_type, user, start, end)
    rules = knowledge.loader.rules(network_type)
    findings = rule_engine.evaluate(collected, rules)
    _carrier_advice(findings, resolved, network_type, user, start, end)
    assessment = _assess(collected, findings, resolved, network_type, user)
    model = llm_config.public_config()["model"] if use_llm else None
    report = report_schema.build(collected, findings, model=model, assessment=assessment)
    report["narrative"] = (narrative_module.compose(report, findings, model)
                           if use_llm else narrative_module._fallback(
                               findings, "未启用大模型", report))

    hits = [f["rule_id"] for f in findings if f["status"] == "hit" and f.get("rule_id")]
    report_id: Optional[int] = None
    created_at = _now()
    if persist:
        report["_hit_rules"] = hits
        report_id, created_at = _persist_report(
            report, hits, resolved, network_type, start, end, model, user)
        report.pop("_hit_rules", None)
        logging_service.record("diagnose", cell_name, user=user, report_id=report_id,
                               model=model, elapsed_ms=int((time.monotonic() - started) * 1000))
    report.setdefault("similar_cases", [])
    report.update({"ok": True, "report_id": report_id, "created_at": created_at})
    return report


def recompute_kpi(cell_name: str, granularity: str, user=None,
                  start: Optional[str] = None, end: Optional[str] = None) -> Dict[str, Any]:
    """仅重算 KPI 槽位（忙时/全天）：不动规则结论，也不新增报告记录。"""
    if user is not None and user_group(user) is None:
        return {}
    with SessionLocal() as db:
        resolved, _ = _resolve_cell_name(db, cell_name, user)
        if not resolved:
            return {}
        network_type = _network_type(db, resolved, user)
    available = catalog.available_metric_ids(user)
    metrics = collector.key_metrics(network_type, available)
    for mid in collector.rule_condition_metrics(network_type, available):
        if mid not in metrics:
            metrics.append(mid)
    block = collector._kpi_block(
        resolved, network_type, metrics, user, start, end, granularity=granularity)
    return report_schema._kpi({"kpi": block})


def _to_summary(row: AssistantReport) -> Dict[str, Any]:
    try:
        report = json.loads(row.report_json or "{}")
    except Exception:
        report = {}
    return {
        "report_id": row.id, "cell_name": row.cell_name, "network_type": row.network_type,
        "created_at": row.created_at, "window_start": row.window_start,
        "window_end": row.window_end, "model": row.model,
        "conclusion": (report.get("narrative") or {}).get("conclusion", ""),
        "hit_count": len([f for f in report.get("findings") or [] if f.get("status") == "hit"]),
    }


def list_reports(user=None, cell_name: Optional[str] = None, limit: int = 50) -> List[Dict[str, Any]]:
    with SessionLocal() as db:
        q = db.query(AssistantReport)
        group = _group(user)
        if group["city"]:
            q = q.filter(AssistantReport.city == group["city"],
                         AssistantReport.operator == group["operator"])
        if cell_name:
            q = q.filter(AssistantReport.cell_name == cell_name)
        rows = q.order_by(AssistantReport.created_at.desc()).limit(min(limit, 200)).all()
        return [_to_summary(r) for r in rows]


def delete_reports(report_ids: List[int], user=None) -> Dict[str, Any]:
    """按数据组删除历史报告；返回实际删除数与未找到/越权的 id。"""
    ids = sorted({int(rid) for rid in report_ids
                  if not isinstance(rid, bool) and str(rid).strip().isdigit() and int(rid) > 0})
    if not ids:
        return {"deleted": 0, "missing": []}
    with SessionLocal() as db:
        q = db.query(AssistantReport).filter(AssistantReport.id.in_(ids))
        group = _group(user)
        if group["city"]:
            q = q.filter(AssistantReport.city == group["city"],
                         AssistantReport.operator == group["operator"])
        rows = q.all()
        found = {row.id for row in rows}
        for row in rows:
            db.delete(row)
        db.commit()
    return {"deleted": len(found), "missing": sorted(set(ids) - found)}


def get_report(report_id: int, user=None) -> Optional[Dict[str, Any]]:
    with SessionLocal() as db:
        q = db.query(AssistantReport).filter(AssistantReport.id == report_id)
        group = _group(user)
        if group["city"]:
            q = q.filter(AssistantReport.city == group["city"],
                         AssistantReport.operator == group["operator"])
        row = q.first()
        if not row:
            return None
        try:
            report = json.loads(row.report_json or "{}")
        except Exception:
            return None
        report.update({"ok": True, "report_id": row.id, "created_at": row.created_at})
        # 旧报告快照的邻区厂家可能为空：按当前工参回填，避免表格恒显示「—」
        from app.services.assistant.neighbor_query import fill_report_vendors
        fill_report_vendors(report, user)
        return report
