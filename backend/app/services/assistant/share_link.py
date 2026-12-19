"""诊断报告 HTML 快照分享：随机令牌 + 有效期，匿名只读单个快照。"""
import json
import re
import secrets
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict

from fastapi import HTTPException

from app.core.config import settings

TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{24}$")
TTL_DAYS = 7
MAX_HTML_BYTES = 5 * 1024 * 1024


def _dir() -> Path:
    path = settings.DATA_DIR / "shared_reports"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _error(status: int, detail: str) -> HTTPException:
    return HTTPException(status_code=status, detail=detail)


def _expired(meta: Dict[str, Any]) -> bool:
    try:
        return datetime.fromisoformat(meta["expires_at"]) <= datetime.now(timezone.utc)
    except (KeyError, ValueError, TypeError):
        return True


def cleanup_expired() -> None:
    """发布时顺手清理过期快照，避免长期堆积。"""
    for meta_path in _dir().glob("*.json"):
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            meta_path.unlink(missing_ok=True)
            continue
        if not _expired(meta):
            continue
        html_path = meta_path.with_suffix(".html")
        html_path.unlink(missing_ok=True)
        meta_path.unlink(missing_ok=True)


def publish(html: str, report_id: int, owner: str) -> Dict[str, Any]:
    """保存一份不可修改的 HTML 快照，返回 24 字符随机令牌。"""
    if not isinstance(html, str) or not html.strip() or len(html.encode("utf-8")) > MAX_HTML_BYTES:
        raise _error(400, "报告内容无效或过大")
    cleanup_expired()
    token = secrets.token_urlsafe(18)
    expires_at = (datetime.now(timezone.utc) + timedelta(days=TTL_DAYS)).isoformat()
    meta = {"report_id": report_id, "owner": owner, "expires_at": expires_at}
    html_path = _dir() / f"{token}.html"
    meta_path = _dir() / f"{token}.json"
    html_path.write_text(html, encoding="utf-8")
    meta_path.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    return {"token": token, "expires_at": expires_at}


def _read_meta(token: str) -> Dict[str, Any]:
    if not TOKEN_RE.fullmatch(token or ""):
        raise _error(404, "分享链接不存在或已过期")
    meta_path = _dir() / f"{token}.json"
    if not meta_path.exists():
        raise _error(404, "分享链接不存在或已过期")
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise _error(404, "分享链接不存在或已过期") from None
    if _expired(meta):
        meta_path.with_suffix(".html").unlink(missing_ok=True)
        meta_path.unlink(missing_ok=True)
        raise _error(404, "分享链接不存在或已过期")
    return meta


def publish_data(report: Dict[str, Any], view_state: Dict[str, Any],
                 report_id: int, owner: str) -> Dict[str, Any]:
    """保存报告 JSON + 视图状态，供网页端用同一套组件还原展示。"""
    try:
        payload = json.dumps(report, ensure_ascii=False, allow_nan=False)
    except (TypeError, ValueError):
        raise _error(400, "报告内容无法序列化") from None
    if len(payload.encode("utf-8")) > MAX_HTML_BYTES:
        raise _error(400, "报告内容过大")
    cleanup_expired()
    token = secrets.token_urlsafe(18)
    expires_at = (datetime.now(timezone.utc) + timedelta(days=TTL_DAYS)).isoformat()
    meta = {"report_id": report_id, "owner": owner, "expires_at": expires_at,
            "report": report, "view_state": view_state}
    (_dir() / f"{token}.json").write_text(
        json.dumps(meta, ensure_ascii=False, allow_nan=False), encoding="utf-8")
    return {"token": token, "expires_at": expires_at}


def read_data(token: str) -> Dict[str, Any]:
    """读取报告 JSON 分享；令牌非法/不存在/过期一律 404。"""
    meta = _read_meta(token)
    if not isinstance(meta.get("report"), dict):
        raise _error(404, "分享链接不存在或已过期")
    return {"report": meta["report"], "view_state": meta.get("view_state") or {},
            "expires_at": meta["expires_at"]}


def read(token: str) -> str:
    """按令牌读取 HTML 快照；令牌格式非法、不存在或过期一律 404。"""
    meta = _read_meta(token)
    html_path = _dir() / f"{token}.html"
    if not html_path.exists():
        raise _error(404, "分享链接不存在或已过期")
    try:
        return html_path.read_text(encoding="utf-8")
    except OSError:
        raise _error(404, "分享链接不存在或已过期") from None
