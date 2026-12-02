"""助手调用日志：审计与真实问句评测集积累。日志失败绝不影响业务。"""
import json
import logging
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional

from app.core.database import SessionLocal
from app.models.database import AssistantCallLog
from app.services.data_group import user_group

logger = logging.getLogger(__name__)


def record(kind: str, question: str, user=None, tools: Optional[List[str]] = None,
           report_id: Optional[int] = None, model: Optional[str] = None,
           elapsed_ms: Optional[int] = None, error: Optional[str] = None) -> None:
    group = user_group(user) if user is not None else None
    try:
        with SessionLocal() as db:
            db.add(AssistantCallLog(
                city=group[0] if group else None,
                operator=group[1] if group else None,
                user_id=getattr(user, "id", None) if user else None,
                username=getattr(user, "username", None) if user else None,
                kind=kind, question=(question or "")[:4000],
                tools_json=json.dumps(tools or [], ensure_ascii=False),
                report_id=report_id, model=model, elapsed_ms=elapsed_ms,
                error=(error or "")[:1000] or None,
                created_at=datetime.now(timezone.utc).isoformat(),
            ))
            db.commit()
    except Exception as exc:
        logger.warning("assistant call log failed: %s", exc)


def export_questions(limit: int = 200) -> List[Dict[str, Any]]:
    """给评测脚本积累真实问句（按组隔离由调用方传入 user 后过滤）。"""
    with SessionLocal() as db:
        rows = (db.query(AssistantCallLog)
                .filter(AssistantCallLog.kind == "chat", AssistantCallLog.error.is_(None))
                .order_by(AssistantCallLog.created_at.desc()).limit(limit).all())
    return [{"question": r.question, "tools": json.loads(r.tools_json or "[]"),
             "created_at": r.created_at, "model": r.model} for r in rows]
