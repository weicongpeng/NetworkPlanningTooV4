"""活动助手数据集判定：排除已软删 workbook，按数据组隔离。"""
from typing import Any, Set

from sqlalchemy.orm import Session

from app.models.database import Workbook
from app.services.data_group import group_sql_filter


def active_workbook_ids(db: Session, file_type: str, group: Any) -> Set[str]:
    """返回当前组内指定类型、未软删的 workbook id 集合。"""
    q = db.query(Workbook.id).filter(
        Workbook.file_type == file_type,
        Workbook.deleted_at.is_(None),
    )
    f = group_sql_filter(Workbook.city, Workbook.operator, group)
    if f is not None:
        q = q.filter(f)
    return {row[0] for row in q.all()}
