"""基站参数证据：合并多行参数、提取诊断关注的参数、判定同组不一致与内部矛盾。

不设固定的参数基线表。参数是否合理看两点：与同组同制式多数小区的取值是否一致、
参数之间是否自相矛盾；具体调整方向由 advice 按小区场景与指标症状给出。
"""
import json
import logging
from collections import Counter
from typing import Any, Dict, List, Optional, Tuple

from app.models.database import StationParamRow
from app.services.data_group import group_sql_filter

from .. import query_service
from ..knowledge import loader

logger = logging.getLogger(__name__)

_REGISTRY_FILE = "param_registry.json"
_PEER_SAMPLE_ROWS = 20000   # 同组取值分布的抽样行数上限
_PEER_MIN_ROWS = 30         # 样本不足时不做一致性判断
_PEER_MODE_SHARE = 0.6      # 众数占比达到该比例才视为"多数小区的取值"
_registry_cache: Dict[str, Any] = {"stamp": None, "entries": []}


def _session_factory():
    from app.core import database as _db
    return _db.SessionLocal


def registry(network_type: Optional[str]) -> List[Dict[str, Any]]:
    """诊断关注的参数条目（内置 + 用户同 id 覆盖，按制式过滤）；文件变更自动重载。"""
    paths = [loader._BUILTIN_DIR / _REGISTRY_FILE,  # noqa: SLF001 与 rule_admin 同一约定
             loader.override_dir() / _REGISTRY_FILE]
    stamp = tuple((str(path), path.stat().st_mtime) for path in paths if path.exists())
    if _registry_cache["stamp"] != stamp:
        merged: Dict[str, Dict[str, Any]] = {}
        for path in paths:
            if not path.exists():
                continue
            try:
                entries = json.loads(path.read_text(encoding="utf-8")).get("params") or []
            except (OSError, ValueError):
                continue
            for entry in entries:
                if isinstance(entry, dict) and entry.get("id"):
                    merged[entry["id"]] = entry
        _registry_cache.update(stamp=stamp, entries=list(merged.values()))
    network = (network_type or "").upper()
    return [entry for entry in _registry_cache["entries"]
            if not network or entry.get("network") == network]


def match(params: Dict[str, str], keys: List[str]) -> Optional[Tuple[str, str]]:
    """按注册表的列名规则取值，返回 (实际列名, 取值)；规则以 * 结尾表示前缀匹配。"""
    for key in keys:
        if key.endswith("*"):
            name = next((item for item in params if item.startswith(key[:-1])), None)
        else:
            name = key if key in params else None
        if name is not None:
            return name, params[name]
    return None


def _peer_modes(network_type: Optional[str], user, specs: List[str]) -> Tuple[Dict[str, Counter], int]:
    """同组同制式参数行的取值分布（抽样），只统计注册表关注的列。"""
    exacts = {spec for spec in specs if not spec.endswith("*")}
    prefixes = [spec[:-1] for spec in specs if spec.endswith("*")]
    modes: Dict[str, Counter] = {}
    with _session_factory()() as db:
        q = db.query(StationParamRow.params_json).filter(
            StationParamRow.network_type == network_type)
        f = group_sql_filter(StationParamRow.city, StationParamRow.operator, user)
        if f is not None:
            q = q.filter(f)
        rows = q.order_by(StationParamRow.id.desc()).limit(_PEER_SAMPLE_ROWS).all()
    for (raw,) in rows:
        try:
            params = json.loads(raw or "{}")
        except (TypeError, ValueError):
            continue
        for name, value in params.items():
            if name in exacts or any(name.startswith(prefix) for prefix in prefixes):
                text = str(value).strip()
                if text:
                    modes.setdefault(name, Counter())[text] += 1
    return modes, len(rows)


def _contradictions(params: Dict[str, str], hit_rules: set) -> List[Tuple[str, str]]:
    """参数之间、参数与指标之间可直接判定的矛盾。"""
    out: List[Tuple[str, str]] = []
    load_balancing = match(params, ["负荷均衡算法开关"])
    if "lte_high_load" in hit_rules and load_balancing and load_balancing[1] == "0":
        out.append(("lb_off_high_load", "指标显示高负荷，但负荷均衡算法开关关闭，无法通过均衡分流"))
    eps_fallback = match(params, ["EPS回落开关"])
    if eps_fallback and eps_fallback[1] == "0":
        out.append(("eps_fallback_off",
                    "EPS 回落开关关闭，语音回落只能依赖重定向，NR→LTE 成功率与回落时延会受影响"))
    return out


def _inconsistencies(values: Dict[str, Dict[str, Any]], network_type: Optional[str],
                     user) -> List[Dict[str, Any]]:
    """本小区取值与同组同制式多数小区不同的参数。"""
    if not values:
        return []
    specs = [key for entry in registry(network_type) for key in entry.get("keys") or []]
    modes, sampled = _peer_modes(network_type, user, specs)
    if sampled < _PEER_MIN_ROWS:
        return []
    items = []
    for param_id, info in values.items():
        if info["mixed"]:      # 多实例取值不一致已单独成证据，不参与同组比对
            continue
        counter = modes.get(info["column"])
        if not counter:
            continue
        top_value, top_count = counter.most_common(1)[0]
        share = top_count / sum(counter.values())
        if share >= _PEER_MODE_SHARE and info["value"] != top_value:
            items.append({
                "kind": "param", "category": "inconsistent", "code": param_id,
                "label": info["label"], "value": info["value"],
                "detail": f"{info['label']}取值为 {info['value']}，与同组同制式多数小区的取值 "
                          f"{top_value} 不同（约 {share:.0%} 的参数行为该值），需核实是否有意配置"})
    return items


def _value_list(entries: List[Dict[str, Any]], params: Dict[str, str]) -> Dict[str, Dict[str, Any]]:
    values: Dict[str, Dict[str, Any]] = {}
    for entry in entries:
        hit = match(params, entry.get("keys") or [])
        if hit is None:
            continue
        values[entry["id"]] = {
            "label": entry.get("label") or entry["id"], "value": hit[1],
            "unit": entry.get("unit") or "", "group": entry.get("group"),
            "symptom": entry.get("symptom") or "", "column": hit[0],
            "mixed": " | " in hit[1],
        }
    return values


def collect(cell_name: str, network_type: Optional[str], user=None,
            hit_rules: Any = ()) -> Dict[str, Any]:
    """生成参数证据；未导入参数或核对失败时只记数据缺口，不影响诊断其余部分。"""
    empty: Dict[str, Any] = {"found": False, "items": [], "values": {}, "plmns": [],
                             "param_rows": 0, "gap": None}
    try:
        info = query_service.get_cell_params(cell_name, user=user)
        if not info.get("found"):
            summary = query_service.param_dataset_summary(user)
            if summary["datasets"]:
                message = (f"基站参数数据集共 {summary['datasets']} 个、只覆盖 {summary['cells']} 个小区，"
                           "未包含该小区；切换与互操作配置无法核对，需在网管按该小区导出参数包后导入")
            else:
                message = "尚未导入基站参数，切换与互操作配置无法核对"
            return {**empty, "gap": {"code": "params", "message": message}}
        values = _value_list(registry(network_type), info["params"])
        items = [{"kind": "param", "category": "contradiction", "code": code,
                  "label": "参数之间自相矛盾", "detail": text}
                 for code, text in _contradictions(info["params"], set(hit_rules))]
        items += [{"kind": "param", "category": "mixed", "code": param_id,
                   "label": info["label"], "value": info["value"],
                   "detail": f"{info['label']}在不同 PLMN 分支或目标频点上的取值不一致（{info['value']}）"}
                  for param_id, info in values.items() if info["mixed"]]
        items += _inconsistencies(values, network_type, user)
        for index, item in enumerate(items, start=1):
            item.update(id=f"R{index}", count=item.get("count", 1))
        return {"found": True, "items": items, "values": values,
                "plmns": info.get("plmns") or [], "param_rows": info.get("param_rows") or 0,
                "gap": None}
    except Exception as exc:
        logger.warning("基站参数核对失败：%s", exc, exc_info=True)
        return {**empty, "gap": {"code": "params", "message": f"基站参数核对失败：{exc}"}}
