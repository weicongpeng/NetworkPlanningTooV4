"""知识文档加载：内置 knowledge/builtin + 用户覆盖 <DATA_DIR>/assistant_knowledge。

覆盖按 id 合并（整条替换），改动落在用户数据目录即可生效，不需要改代码；
mtime 变化自动重载（仿 metric_registry）。指标口径库不单独维护，直接从注册表生成。
"""
import json
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from app.core.config import settings
from app.services.assistant.semantic import metric_registry

_BUILTIN_DIR = Path(__file__).parent / "builtin"
_OVERRIDE_DIR_NAME = "assistant_knowledge"
CATEGORIES = ("params", "alarm", "strategy", "spec", "metric")
_REQUIRED_META = ("id", "title", "category")

_cache: Optional[Tuple[Tuple[Tuple[str, float], ...], Dict[str, Dict[str, Any]]]] = None


def override_dir() -> Path:
    return settings.DATA_DIR / _OVERRIDE_DIR_NAME


def _frontmatter(text: str) -> Tuple[Dict[str, Any], str]:
    """极简 frontmatter：--- 之间的 key: value；逗号分隔的转成 list。"""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text.strip()
    meta: Dict[str, Any] = {}
    idx = 1
    while idx < len(lines) and lines[idx].strip() != "---":
        raw = lines[idx].strip()
        if ":" in raw and not raw.startswith("#"):
            key, value = raw.split(":", 1)
            value = value.strip()
            if "," in value:
                meta[key.strip()] = [v.strip() for v in value.split(",") if v.strip()]
            else:
                meta[key.strip()] = value
        idx += 1
    return meta, "\n".join(lines[idx + 1:]).strip()


def _as_list(value: Any) -> List[str]:
    if isinstance(value, list):
        return [str(v) for v in value]
    return [str(value)] if value else []


def _load_file(path: Path) -> Optional[Dict[str, Any]]:
    try:
        if path.suffix.lower() == ".json":
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, list):
                return None  # 规则卡文件由 _load_rules 单独处理
            meta, text = dict(raw), str(raw.get("text") or "")
        elif path.suffix.lower() == ".md":
            meta, text = _frontmatter(path.read_text(encoding="utf-8"))
        else:
            return None
    except Exception:
        return None
    if not all(meta.get(k) for k in _REQUIRED_META):
        return None
    return {
        **meta, "text": text,
        "tags": _as_list(meta.get("tags")),
        "network_types": _as_list(meta.get("network_types")),
        "status": meta.get("status") or "stable",
        "source_file": str(path),
    }


def _load_rules(path: Path) -> List[Dict[str, Any]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return []
    cards = raw.get("rules") if isinstance(raw, dict) else raw
    if not isinstance(cards, list):
        return []
    out = []
    for card in cards:
        if not isinstance(card, dict) or not card.get("rule_id"):
            continue
        out.append({
            **card,
            "id": f"rule:{card['rule_id']}",
            "title": card.get("scene") or card["rule_id"],
            "category": "strategy",
            "tags": card.get("tags") or [],
            "network_types": card.get("network_types") or [],
            "status": card.get("status") or "draft",
            "text": card.get("text") or "；".join(card.get("root_causes") or []),
            "source_file": str(path),
        })
    return out


def _metric_documents() -> Dict[str, Dict[str, Any]]:
    """指标口径库：注册表是单一真源，动态生成检索文档。"""
    out: Dict[str, Dict[str, Any]] = {}
    for item in metric_registry.describe():
        mid = item["metric_id"]
        definition = metric_registry.get(mid) or {}
        num, den = metric_registry.components(mid)
        parts = [
            item["name"], mid,
            "聚合=" + item["aggregation"],
            "单位=" + (item["unit"] or "无量纲"),
            "分类=" + item["category"],
            "制式=" + "/".join(item["network_types"]) if item["network_types"] else "通用",
        ]
        if num and den:
            parts.append(f"口径=SUM({num})/SUM({den})")
        if definition.get("value_scale"):
            parts.append("源列量纲=" + definition["value_scale"])
        if definition.get("source"):
            parts.append("出处=" + definition["source"])
        out[f"metric:{mid}"] = {
            "id": f"metric:{mid}", "title": item["name"], "category": "metric",
            "tags": [mid, item["name"], *(definition.get("aliases") or [])],
            "network_types": item["network_types"], "status": "stable",
            "text": "；".join(parts), "source_file": "metric_registry",
            "metric_id": mid,
        }
    return out


def _fingerprint() -> Tuple[Tuple[str, float], ...]:
    paths = list(_BUILTIN_DIR.glob("**/*")) if _BUILTIN_DIR.exists() else []
    paths += list(override_dir().glob("**/*")) if override_dir().exists() else []
    return tuple(sorted((str(p), p.stat().st_mtime) for p in paths if p.is_file()))


def _load_all() -> Dict[str, Dict[str, Any]]:
    merged = _metric_documents()
    for directory in (_BUILTIN_DIR, override_dir()):
        if not directory.exists():
            continue
        for path in sorted(directory.glob("**/*")):
            if not path.is_file():
                continue
            if path.name.startswith("rules") and path.suffix.lower() == ".json":
                for card in _load_rules(path):
                    merged[card["id"]] = card
            else:
                doc = _load_file(path)
                if doc:
                    merged[doc["id"]] = doc
    return merged


def load_documents() -> Dict[str, Dict[str, Any]]:
    """全部知识文档（id -> doc），内置 + 覆盖，mtime 变化自动重载。"""
    global _cache
    fingerprint = _fingerprint()
    if _cache and _cache[0] == fingerprint:
        return _cache[1]
    docs = _load_all()
    _cache = (fingerprint, docs)
    return docs


def get(document_id: str) -> Optional[Dict[str, Any]]:
    return load_documents().get(document_id)


def by_category(category: str) -> List[Dict[str, Any]]:
    return [d for d in load_documents().values() if d.get("category") == category]


def rules(network_type: Optional[str] = None) -> List[Dict[str, Any]]:
    """优化策略卡（规则引擎消费）；按制式过滤，status=disabled 的用户停用卡不参与诊断。"""
    out = []
    for card in by_category("strategy"):
        if str(card.get("status") or "").lower() == "disabled":
            continue
        nets = card.get("network_types") or []
        if network_type and nets and str(network_type).upper() not in {str(n).upper() for n in nets}:
            continue
        out.append(card)
    return out
