"""知识检索：字符 1~2 gram TF-IDF + 精确术语加权（Top-5）。

不引 embedding：知识库是百级文档，网优问句以精确术语（指标名/告警名/参数名）为主，
字符 n-gram 的中文召回已足够，且不会给桌面离线打包带来额外模型依赖。
"""
from typing import Any, Dict, List, Optional, Tuple

from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.metrics.pairwise import cosine_similarity

from . import loader

TOP_K = 5
_TERM_BOOST = 0.12
_cache: Optional[Tuple[int, Any, Any, List[str]]] = None  # (doc count, vectorizer, matrix, ids)


def _corpus(docs: List[Dict[str, Any]]) -> List[str]:
    out = []
    for doc in docs:
        tags = doc.get("tags") or []
        out.append(" ".join([doc.get("title") or "", " ".join(str(t) for t in tags),
                             doc.get("text") or ""]))
    return out


def _index(docs: List[Dict[str, Any]]):
    global _cache
    if _cache and _cache[0] == len(docs):
        return _cache[1], _cache[2], _cache[3]
    if not docs:
        return None, None, []
    vectorizer = TfidfVectorizer(analyzer="char", ngram_range=(1, 2), sublinear_tf=True)
    matrix = vectorizer.fit_transform(_corpus(docs))
    ids = [d["id"] for d in docs]
    _cache = (len(docs), vectorizer, matrix, ids)
    return vectorizer, matrix, ids


def retrieve(query: str, *, top_k: int = TOP_K,
             category: Optional[str] = None,
             network_type: Optional[str] = None) -> List[Dict[str, Any]]:
    """返回 [{id, title, category, score, snippet, status, source_file}]，按分数降序。"""
    docs = [d for d in loader.load_documents().values()
            if (not category or d.get("category") == category)
            and (not network_type or not d.get("network_types")
                 or str(network_type).upper() in {str(n).upper() for n in d["network_types"]})]
    vectorizer, matrix, ids = _index(docs)
    if not docs or not query:
        return []
    scores = cosine_similarity(vectorizer.transform([query]), matrix)[0]
    by_id = {d["id"]: d for d in docs}
    result = []
    for idx, doc_id in enumerate(ids):
        doc = by_id[doc_id]
        score = float(scores[idx])
        # 标题/标签里的精确术语命中加权（如告警码、参数名、指标别名）
        terms = [t.lower() for t in ([doc.get("title") or ""] + list(doc.get("tags") or []))]
        q = query.lower()
        boost = sum(_TERM_BOOST for term in terms if len(term) >= 2 and term in q)
        result.append({**doc, "score": round(score + boost, 4)})
    result.sort(key=lambda item: -item["score"])
    out = []
    for item in result[:top_k]:
        out.append({
            "id": item["id"], "title": item["title"], "category": item["category"],
            "score": item["score"], "status": item.get("status", "stable"),
            "source_file": item.get("source_file", ""),
            "snippet": (item.get("text") or "")[:300],
            "text": item.get("text") or "",
        })
    return out


def prompt_section(query: str, top_k: int = TOP_K) -> str:
    """给 chat 的参考层片段（短，带 id 便于引用）。"""
    hits = retrieve(query, top_k=top_k)
    if not hits:
        return ""
    return "\n".join(f"[{h['id']}] {h['title']}：{h['snippet']}" for h in hits)
