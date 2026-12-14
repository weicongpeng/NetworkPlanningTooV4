"""指标口径注册表

为什么需要它：比率类指标（掉线率、接通率）的跨行聚合必须"分子分母分别汇总再相除"，
直接 avg(比率) 是错的；累计量（次数、流量）必须 sum。没有口径元数据，任何聚合都只能猜。

口径来源优先级：data/metric_registry.json（用户覆盖） > 三份内置文件（common/lte/nr）。
每条口径字段：
    metric_id / name / aliases / unit / direction / category / network_types
    aggregation: ratio | sum | avg | max | last
    numerator / denominator: 仅 ratio，形如 {"metric_id": "..."}
    granularities / source

别名匹配规则：先按别名长度倒序（更长、更具体的表头优先），同长度多命中视为歧义，
resolve_column_candidates() 返回全部候选供验收测试与模型消歧使用。
"""
import json
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from app.core.config import settings

_DIR = Path(__file__).parent
_BUILTIN_PATHS = tuple(
    _DIR / name for name in (
        "builtin_metrics_common.json", "builtin_metrics_lte.json", "builtin_metrics_nr.json",
    )
)
_OVERRIDE_PATH = settings.DATA_DIR / "metric_registry.json"

# (builtin mtimes, override mtime, merged)
_cache: Optional[Tuple[Tuple[float, ...], float, Dict[str, Dict[str, Any]]]] = None

AGGREGATIONS = ("ratio", "sum", "avg", "max", "last")


def _read_metrics(path: Path) -> List[Dict[str, Any]]:
    if not path.exists():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return []
    if isinstance(raw, dict):
        raw = raw.get("metrics") or []
    out = []
    for item in raw if isinstance(raw, list) else []:
        if isinstance(item, dict) and item.get("metric_id"):
            out.append(item)
    return out


def _mtime(path: Path) -> float:
    try:
        return path.stat().st_mtime
    except OSError:
        return 0.0


def load_all() -> Dict[str, Dict[str, Any]]:
    """全部口径（三份内置 + 用户覆盖），按 metric_id 索引。"""
    global _cache
    builtin_mtimes = tuple(_mtime(p) for p in _BUILTIN_PATHS)
    override_mtime = _mtime(_OVERRIDE_PATH)
    if _cache and _cache[0] == builtin_mtimes and _cache[1] == override_mtime:
        return _cache[2]
    merged: Dict[str, Dict[str, Any]] = {}
    for path in _BUILTIN_PATHS:
        for item in _read_metrics(path):
            merged[item["metric_id"]] = item
    for item in _read_metrics(_OVERRIDE_PATH):
        base = dict(merged.get(item["metric_id"], {}))
        base.update(item)
        merged[item["metric_id"]] = base
    _cache = (builtin_mtimes, override_mtime, merged)
    return merged


def get(metric_id: str) -> Optional[Dict[str, Any]]:
    return load_all().get(metric_id)


def aggregation_of(metric_id: str) -> str:
    item = get(metric_id) or {}
    agg = item.get("aggregation") or "avg"
    return agg if agg in AGGREGATIONS else "avg"


def components(metric_id: str) -> Tuple[Optional[str], Optional[str]]:
    """比率类返回 (分子 metric_id, 分母 metric_id)；非比率返回 (None, None)。"""
    item = get(metric_id) or {}
    if item.get("aggregation") != "ratio":
        return (None, None)
    num = (item.get("numerator") or {}).get("metric_id")
    den = (item.get("denominator") or {}).get("metric_id")
    return (num, den)


def supports_network(metric_id: str, network_type: Optional[str]) -> bool:
    """口径是否适用于指定制式（LTE / NR）；未声明 network_types 视为通用。"""
    if not network_type:
        return True
    nets = (get(metric_id) or {}).get("network_types") or []
    return not nets or str(network_type).upper() in {str(n).upper() for n in nets}


def _alias_index() -> List[Tuple[str, str]]:
    """(alias小写, metric_id)，按别名长度倒序，保证"最具体的先命中"。"""
    pairs: List[Tuple[str, str]] = []
    for mid, item in load_all().items():
        for alias in [item.get("name") or "", mid, *(item.get("aliases") or [])]:
            a = str(alias).strip().lower()
            if a:
                pairs.append((a, mid))
    pairs.sort(key=lambda p: (-len(p[0]), p[1]))
    return pairs


def resolve_column_candidates(column_name: str, network_type: Optional[str] = None) -> List[str]:
    """把 Excel 原始列名解析到候选 metric_id（最长别名优先；同长度多命中全部返回）。"""
    col = str(column_name or "").strip().lower()
    if not col:
        return []
    best_len = 0
    hits: List[Tuple[str, str]] = []
    for alias, mid in _alias_index():
        if not supports_network(mid, network_type):
            continue
        if alias not in col:
            continue
        if best_len and len(alias) < best_len:
            break
        best_len = len(alias)
        hits.append((alias, mid))
    out: List[str] = []
    for _alias, mid in sorted(hits):
        if mid not in out:
            out.append(mid)
    return out


def resolve_column(column_name: str, network_type: Optional[str] = None) -> Optional[str]:
    """把 Excel 原始列名（如"掉线率(%)"）解析到 metric_id，解析不出返回 None。"""
    candidates = resolve_column_candidates(column_name, network_type)
    return candidates[0] if candidates else None


def resolve_query(keyword: str, network_type: Optional[str] = None) -> List[str]:
    """把用户问法里的指标关键词解析为候选 metric_id 列表（精确优先）。"""
    kw = str(keyword or "").strip().lower()
    if not kw:
        return []
    exact, fuzzy = [], []
    for alias, mid in _alias_index():
        if not supports_network(mid, network_type):
            continue
        if alias == kw:
            exact.append(mid)
        elif alias in kw or kw in alias:
            fuzzy.append(mid)
    ordered: List[str] = []
    for mid in exact + fuzzy:
        if mid not in ordered:
            ordered.append(mid)
    return ordered


def ratio_pair_in_data(metric_id: str, available_ids: set) -> Tuple[Optional[str], Optional[str], Optional[str]]:
    """在"数据里实际存在的指标"中解析比率的分子分母。

    返回 (num_id, den_id, reason)。reason 非空表示无法精确聚合的原因。
    """
    num, den = components(metric_id)
    if not num or not den:
        return (None, None, f"口径 {metric_id} 未定义分子/分母")
    if num not in available_ids or den not in available_ids:
        missing = [m for m in (num, den) if m not in available_ids]
        return (None, None,
                f"数据中缺少口径所需的指标：{'、'.join(missing)}，无法精确聚合")
    return (num, den, "")


def describe(network_type: Optional[str] = None,
             category: Optional[str] = None) -> List[Dict[str, Any]]:
    """给 catalog / 提示词用的精简口径清单。"""
    out = []
    for mid, item in sorted(load_all().items()):
        if not supports_network(mid, network_type):
            continue
        if category and item.get("category") != category:
            continue
        out.append({
            "metric_id": mid,
            "name": item.get("name") or mid,
            "aggregation": item.get("aggregation") or "avg",
            "unit": item.get("unit") or "",
            "direction": item.get("direction") or "none",
            "category": item.get("category") or "other",
            "network_types": item.get("network_types") or [],
        })
    return out


def categories() -> List[str]:
    """口径分类（给目录按类别压缩展示）。"""
    return sorted({(item.get("category") or "other") for item in load_all().values()})
