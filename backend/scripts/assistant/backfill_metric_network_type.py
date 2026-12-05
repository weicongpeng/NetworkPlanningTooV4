"""存量指标行回填 network_type 快照（诊断基线查询提速迁移）。

背景：station_metric_rows 新增 network_type 列后，新上传的文件入库即带制式；
历史行该列为 NULL，同制式基线查询会漏数。本脚本按全量工参 小区名→制式
映射，逐小区批量 UPDATE（走 cell_name 索引，避免全表关联），幂等可重复执行。

用法（在 backend/ 目录执行）：
    .venv/bin/python scripts/assistant/backfill_metric_network_type.py            # 预演，只统计
    .venv/bin/python scripts/assistant/backfill_metric_network_type.py --apply    # 实际回填
"""
import argparse
import sys
from pathlib import Path
from typing import Dict, List

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.core.database import SessionLocal  # noqa: E402
from app.models.database import Sector, Site, StationMetricRow  # noqa: E402


def _network_map(db) -> Dict[str, str]:
    rows = (db.query(Sector.name, Site.network_type)
            .join(Site, Site.id == Sector.site_id_fk)
            .filter(Site.network_type.in_(("LTE", "NR")))
            .all())
    mapping: Dict[str, str] = {}
    for cell_name, network_type in rows:
        if cell_name and cell_name not in mapping:
            mapping[cell_name] = network_type
    return mapping


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="回填指标表 network_type 快照")
    parser.add_argument("--apply", action="store_true", help="实际执行 UPDATE（默认仅预演统计）")
    args = parser.parse_args(argv)

    db = SessionLocal()
    try:
        mapping = _network_map(db)
        print(f"[info] 工参小区→制式映射 {len(mapping)} 个小区")

        pending = [r[0] for r in db.query(StationMetricRow.cell_name)
                   .filter(StationMetricRow.network_type.is_(None))
                   .distinct().all()]
        print(f"[info] 待回填（network_type IS NULL）小区数 {len(pending)}")

        matched = 0
        unmatched: List[str] = []
        updated_rows = 0
        for cell in pending:
            net = mapping.get(cell)
            if not net:
                unmatched.append(cell)
                continue
            matched += 1
            if args.apply:
                result = (db.query(StationMetricRow)
                          .filter(StationMetricRow.cell_name == cell,
                                  StationMetricRow.network_type.is_(None))
                          .update({StationMetricRow.network_type: net},
                                  synchronize_session=False))
                updated_rows += result
                if matched % 200 == 0:
                    db.commit()
                    print(f"[progress] 已处理 {matched}/{len(pending)} 小区，"
                          f"更新 {updated_rows} 行")
        if args.apply:
            db.commit()

        mode = "APPLY" if args.apply else "DRY-RUN"
        print(f"[{mode}] 可匹配小区 {matched} 个，工参缺失无法匹配 {len(unmatched)} 个，"
              f"回填行数 {updated_rows if args.apply else '（未执行）'}")
        if unmatched[:10]:
            print("[warn] 未匹配小区示例：" + "、".join(unmatched[:10]))
        if not args.apply:
            print("[hint] 确认无误后加 --apply 执行")
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
