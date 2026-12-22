"""证据信号：把告警、邻区关系与规划核查整理成带编号的事实，供根因收敛引用。

编号：G# 告警、N# 邻区（含逐邻区偏置）、P# 规划核查；工参检查为 W#（小区画像），
基站参数为 R#，根因假设为 H#。告警用 G 而不用 A，避免与 A1~A5 事件名混淆。
所有事实都来自已采集的槽位或只读查询，不做推断。
"""
from typing import Any, Dict, List, Optional, Tuple

from .. import alarm_query, neighbor_query

# 告警归类：按"根因类型"归类，退服/关断类排在最后兜底（掉电、断链等已归入具体类型）
_CAUSE_KEYWORDS = (
    ("power", "电源类告警", ("电源", "掉电", "断电", "动环")),
    ("transport", "传输/链路类告警", ("传输", "前传", "回传", "链路", "光口", "光模块", "尾纤",
                                   "光功率", "断链")),
    ("clock", "时钟类告警", ("时钟", "1588")),
    ("antenna", "天馈类告警", ("天馈", "驻波")),
    ("manual", "人工操作类告警", ("人工操作", "人工")),
    ("service_down", "退服/关断类告警", ("退服", "退出服务", "关断", "不可用", "中断")),
)
# 规划核查冲突类型 → 中文短名
_CHECK_LABELS = {"reuse_distance": "PCI 复用距离过小", "collision": "同频邻区 PCI 冲突",
                 "confusion": "同频邻区 PCI 混淆", "mod3_same_site": "同站模 3 冲突",
                 "mod3_facing": "对打模 3 冲突", "mod30_same_site": "同站模 30 冲突"}
_MAX_SAMPLES = 3
# 切换场景的邻区数量门限：低于该条数即作为根因证据（4G→4G / 5G→5G / 5G→4G）
MIN_NEIGHBOR_RELATIONS = 10
_FEW_RELATION_TYPES = (
    ("few_lte_lte", "LTE-LTE", "4G→4G"),
    ("few_nr_nr", "NR-NR", "5G→5G"),
    ("few_nr_lte", "NR-LTE", "5G→4G"),
)


def relation_type_of(row: Dict[str, Any]) -> str:
    """统一邻区关系类型：平台导出的原始类型优先，缺失时按 sheet 与源标识兜底。"""
    rel = str(row.get("relation_type") or "").strip()
    if rel in ("LTE-LTE", "NR-NR", "NR-LTE", "LTE-NR"):
        return rel
    sheet = str(row.get("relation_sheet") or "")
    nr_source = rel.startswith("NR-") or bool(row.get("source_gnb_id"))
    if sheet == "NRCellRelation" or (nr_source and sheet != "EutranCellRelation"):
        return "NR-NR"
    if sheet == "EutranCellRelation" and nr_source:
        return "NR-LTE"
    return rel or "未知"


def alarm_category(alarm: Dict[str, Any]) -> Tuple[str, str]:
    """先看故障分类字段，再按告警名关键词兜底；返回 (类型, 中文名)。"""
    text = " ".join(str(alarm.get(key) or "") for key in ("alarm_name", "fault_l1", "fault_l2"))
    for code, label, keywords in _CAUSE_KEYWORDS:
        if any(keyword in text for keyword in keywords):
            return code, label
    return "other", "其他告警"


def _alarm_items(alarms: Optional[Dict[str, Any]], sharing: Dict[str, Any]
                 ) -> Tuple[List[Dict[str, Any]], Dict[str, Any]]:
    """窗口内告警按根因类型归并；统计影响业务条数与站点级告警对共享双方的影响。"""
    src = alarms or {}
    site_rows = (src.get("site_alarms") or {}).get("alarms") or []
    rows = [*((src.get("cell_alarms") or {}).get("alarms") or []), *site_rows]
    buckets: Dict[str, Dict[str, Any]] = {}
    service = unresolved = cell_service = 0
    for row in rows:
        code, label = alarm_category(row)
        bucket = buckets.setdefault(code, {"label": label, "count": 0, "service": 0,
                                           "scopes": set(), "samples": []})
        bucket["count"] += 1
        bucket["scopes"].add(row.get("scope") or "site")
        if row.get("affects_service"):
            bucket["service"] += 1
            service += 1
            cell_service += row.get("scope") == "cell"
            unresolved += not row.get("clear_time")
        if len(bucket["samples"]) < _MAX_SAMPLES and row.get("alarm_name") not in bucket["samples"]:
            bucket["samples"].append(row.get("alarm_name"))
    shared_site = sharing.get("mode") == "shared_carrier" and any(
        row.get("affects_service") for row in site_rows)
    items = []
    for code, bucket in buckets.items():
        detail = f"{'、'.join(bucket['samples'])}；范围：{'/'.join(sorted(bucket['scopes']))}级"
        if shared_site and "site" in bucket["scopes"]:
            detail += "；站点级告警影响电信联通双方"
        items.append({"kind": "alarm", "category": code, "label": bucket["label"],
                      "count": bucket["count"], "value": bucket["count"],
                      "service_affecting": bucket["service"], "detail": detail})
    summary = {"available": bool(src.get("available")), "total": len(rows),
               "service_affecting": service, "cell_service_affecting": cell_service,
               "unresolved_service_affecting": unresolved,
               "affects_both_operators": shared_site}
    return items, summary


def _neighbor_items(neighbors: Optional[Dict[str, Any]], cell_name: str, user,
                    start: Optional[str], end: Optional[str]) -> List[Dict[str, Any]]:
    """网管邻区关系上的异常事实；未导入邻区数据时不产生证据。"""
    src = neighbors or {}
    if src.get("source") != "nms":
        return []
    rows = src.get("neighbors") or []
    items: List[Dict[str, Any]] = []

    def add(category: str, label: str, count: int, detail: str) -> None:
        items.append({"kind": "neighbor", "category": category, "label": label,
                      "count": count, "value": count, "detail": detail})

    if not rows:
        add("none", "未配置邻区关系", 0, "该小区没有任何作为源的邻区配置，切换与重选只能靠重定向")
    else:
        counts = {rel: 0 for rel in ("LTE-LTE", "NR-NR", "NR-LTE")}
        for row in rows:
            rel = relation_type_of(row)
            if rel in counts:
                counts[rel] += 1
        nr_source = counts["NR-NR"] + counts["NR-LTE"] > 0
        # 关系类型整列缺失时不臆测制式，避免把未知邻区误判为某一制式过少
        if any(counts.values()):
            for category, rel, label in _FEW_RELATION_TYPES:
                if rel == "LTE-LTE" and nr_source:
                    continue
                if rel != "LTE-LTE" and not nr_source:
                    continue
                count = counts[rel]
                if count < MIN_NEIGHBOR_RELATIONS:
                    add(category, f"{label}邻区关系过少", count,
                        f"{label}邻区关系仅 {count} 条，低于 {MIN_NEIGHBOR_RELATIONS} 条门限，切换候选不足")
        if not src.get("reverse_count"):
            add("one_way", "仅有去邻区、无反向邻区", len(rows),
                f"配置了 {len(rows)} 条去邻区关系，但没有小区把本小区配为邻区")
    cross = sum(1 for row in rows
                if str(row.get("source_mnc") or "").lstrip("0") != str(row.get("target_mnc") or "").lstrip("0")
                and row.get("source_mnc") and row.get("target_mnc"))
    if cross:
        add("cross_operator", "跨运营商邻区关系", cross,
            f"{cross} 条邻区关系的目标小区属于另一运营商，属于共享边界小区")
    offsets = neighbor_query.relation_offsets(cell_name, user) or []
    cio = [item for item in offsets if item.get("cio")]
    if cio:
        add("cio", "邻区配置了非零小区个体偏移", len(cio),
            "、".join(f"{item['target_cell_name']}（{item['cio']:+g}dB）" for item in cio[:_MAX_SAMPLES]))
    blocked = [item for item in offsets if item.get("handover_allowed") is False]
    if blocked:
        add("no_handover", "邻区关系不允许切换", len(blocked),
            "、".join(str(item["target_cell_name"]) for item in blocked[:_MAX_SAMPLES]))
    targets = [row.get("target_cell_name") for row in rows if row.get("target_cell_name")]
    down = alarm_query.query_cells_service_alarms(targets, user=user, start=start, end=end)
    if down:
        add("neighbor_down", "邻区在窗口内有退服类告警", len(down),
            "、".join(sorted(down)[:_MAX_SAMPLES]) + "；邻区退服会造成本小区假弱覆盖或假掉线")
    return items


def _planning_items(planning: Optional[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """PCI 复用/模值/邻区冲突与 TAC 插花，按类型归并。"""
    src = planning or {}
    if not src.get("found"):
        return []
    items: List[Dict[str, Any]] = []
    conflicts = [*((src.get("pci") or {}).get("conflicts") or []),
                  *(((src.get("pci") or {}).get("neighbor_assoc") or {}).get("conflicts") or [])]
    by_type: Dict[str, List[Dict[str, Any]]] = {}
    for conflict in conflicts:
        by_type.setdefault(conflict.get("check_type"), []).append(conflict)
    for check_type, group in by_type.items():
        label = _CHECK_LABELS.get(check_type, check_type)
        items.append({"kind": "planning", "category": check_type, "label": label,
                      "count": len(group), "value": len(group),
                      "detail": "、".join(str(row.get("cell_name")) for row in group[:_MAX_SAMPLES])})
    tac = src.get("tac") or {}
    if tac.get("status") == "hit" and tac.get("is_singularity"):
        items.append({"kind": "planning", "category": "tac_singularity", "label": "TAC 插花",
                      "count": 1, "value": 1,
                      "detail": f"本小区 TAC={tac.get('target_tac')}，周边主流 TAC={tac.get('dominant_tac')}"})
    return items


def collect(collected: Dict[str, Any], profile: Dict[str, Any], cell_name: str, user=None
            ) -> Dict[str, Any]:
    """汇总告警、邻区、规划三类证据并统一编号。"""
    window = collected.get("window") or {}
    alarm_items, alarms = _alarm_items(collected.get("alarms"), profile.get("sharing") or {})
    items = alarm_items
    items += _neighbor_items(collected.get("neighbors"), cell_name, user,
                             window.get("start"), window.get("end"))
    items += _planning_items(collected.get("planning"))
    counters: Dict[str, int] = {}
    for item in items:
        prefix = {"alarm": "G", "neighbor": "N", "planning": "P", "capacity": "C"}[item["kind"]]
        counters[prefix] = counters.get(prefix, 0) + 1
        item["id"] = f"{prefix}{counters[prefix]}"
    return {"items": items, "alarms": alarms,
            "alarms_first": alarms["service_affecting"] > 0}
