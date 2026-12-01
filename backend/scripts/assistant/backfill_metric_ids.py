"""历史指标行回填 metric_id（默认 dry-run，需 --apply 才写入）。

新口径字典扩充后，旧导入的行可能 metric_id 为空。编译器已支持编译期按真实列名回退，
因此本脚本是可选优化（让按 metric_id 的检索走覆盖索引），不是使用新口径的前提。
建议在低峰、且先备份 data.db 后执行。
用法（在 backend/ 目录执行）：
    .venv/bin/python scripts/assistant/backfill_metric_ids.py
    .venv/bin/python scripts/assistant/backfill_metric_ids.py --apply
"""
import argparse
import sys
from collections import Counter
from pathlib import Path
from typing import Dict, List

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))  # backend/ 加入导入路径

from app.core.database import SessionLocal
from sqlalchemy import text
from app.models.database import Workbook
from app.services.assistant.semantic import metric_registry
from app.services.assistant.ingest_service import METRIC_TYPE


def _columns_by_workbook(db) -> Dict[str, List[str]]:
    import json

    out: Dict[str, List[str]] = {}
    for wb in db.query(Workbook).filter(Workbook.file_type == METRIC_TYPE).all():
        try:
            out[wb.id] = list(json.loads(wb.metadata_json or "{}").get("fields") or [])
        except Exception:
            continue
    return out


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="真正写库；缺省只打印将要更新的行数")
    args = parser.parse_args(argv)

    db = SessionLocal()
    total = Counter()
    try:
        for workbook_id, fields in _columns_by_workbook(db).items():
            for column in fields:
                metric_id = metric_registry.resolve_column(column)
                if not metric_id:
                    total["unresolved"] += 1
                    continue
                sql = ("UPDATE station_metric_rows SET metric_id = :mid "
                       "WHERE workbook_id = :wb AND metric_name = :name AND metric_id IS NULL")
                params = {"mid": metric_id, "wb": workbook_id, "name": column}
                if args.apply:
                    rows = db.execute(text(sql), params).rowcount
                else:
                    rows = db.execute(
                        text("SELECT COUNT(*) FROM station_metric_rows WHERE workbook_id = :wb "
                             "AND metric_name = :name AND metric_id IS NULL"), params).scalar()
                total["rows"] += rows or 0
                if rows:
                    print(f"{'更新' if args.apply else '待更新'} {rows:>9,} 行: "
                          f"{workbook_id} {column} -> {metric_id}")
        if args.apply:
            db.commit()
    finally:
        db.close()
    print(f"{'已回填' if args.apply else '预计回填'} {total['rows']:,} 行；"
          f"未解析表头 {total['unresolved']} 个")
    return 0


if __name__ == "__main__":
    sys.exit(main())
