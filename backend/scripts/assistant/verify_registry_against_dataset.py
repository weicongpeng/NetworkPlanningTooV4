"""口径回算校验（只读）：验证"分子/分母 × 100 ≈ 率列"在生产指标行上成立。

这是指标字典的外部证据：注册表把某个比率口径的分子/分母指向真实列后，
源数据同一小区、同一时间的率列必须能由这两列复算出来。
用法（在 backend/ 目录执行）：
    .venv/bin/python scripts/assistant/verify_registry_against_dataset.py --workbook <数据集id>
    .venv/bin/python scripts/assistant/verify_registry_against_dataset.py --cell GO_N5_河源连平_溪山东罗RRU3
"""
import argparse
import sqlite3
import sys
from pathlib import Path
from typing import Any, Dict, List, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))  # backend/ 加入导入路径

from app.core.config import settings
from app.services.assistant.semantic import metric_registry

TOLERANCE_RATIO = 0.001   # 相对误差 0.1%（率列通常按小数位四舍五入）
TOLERANCE_ABS = 0.05      # 百分点绝对误差兜底


def _load_groups(con: sqlite3.Connection, args) -> Dict[Tuple[str, str], Dict[str, Any]]:
    where: List[str] = []
    params: List[Any] = []
    if args.workbook:
        where.append("workbook_id = ?")
        params.append(args.workbook)
    if args.cell:
        where.append("cell_name = ?")
        params.append(args.cell)
    elif not args.workbook:
        cells = [r[0] for r in con.execute("SELECT DISTINCT cell_name FROM station_metric_rows LIMIT 3")]
        if not cells:
            return {}
        where.append("cell_name IN (%s)" % ",".join("?" * len(cells)))
        params.extend(cells)
    sql = ("SELECT cell_name, metric_time, metric_name, metric_value FROM station_metric_rows"
           + (" WHERE " + " AND ".join(where) if where else "")
           + " ORDER BY cell_name, metric_time LIMIT ?")
    params.append(args.limit)
    groups: Dict[Tuple[str, str], Dict[str, Any]] = {}
    for cell, when, name, value in con.execute(sql, params):
        if value is None:
            continue
        by_metric = groups.setdefault((str(cell), str(when)), {})
        mid = metric_registry.resolve_column(name)
        if mid:
            by_metric[mid] = float(value)
        by_metric[f"col:{name}"] = float(value)
    return groups


def _verify(groups: Dict[Tuple[str, str], Dict[str, Any]]) -> int:
    checked = 0
    scale_stats: Dict[str, int] = {}
    mismatches: List[str] = []
    for mid, definition in sorted(metric_registry.load_all().items()):
        if definition.get("aggregation") != "ratio":
            continue
        num, den = metric_registry.components(mid)
        aliases = [str(a).lower() for a in [definition.get("name", ""),
                                            *(definition.get("aliases") or [])]]
        scale = 100.0 if definition.get("unit") == "percent" else 1.0
        for (cell, when), by_metric in groups.items():
            if num not in by_metric or den not in by_metric or by_metric[den] == 0:
                continue
            # 找到率列（"col:xxx"，其列名命中该口径别名，且不是分子/分母列）
            num_cols = {str(a).lower() for a in
                        (metric_registry.get(num) or {}).get("aliases") or []}
            den_cols = {str(a).lower() for a in
                        (metric_registry.get(den) or {}).get("aliases") or []}
            rate = None
            for key, value in by_metric.items():
                if not key.startswith("col:"):
                    continue
                col = key[4:].lower()
                if any(a in col for a in aliases) and not any(a in col for a in num_cols | den_cols):
                    rate = value
                    break
            if rate is None:
                continue
            checked += 1
            # 源文件列名带 (%) 但值可能是 0~1 的比例（本项目生产数据即如此），
            # 也可能已是 0~100 的百分数；两种量纲都接受，但记录实际命中的量纲。
            ratio, percent = by_metric[num] / by_metric[den], scale * by_metric[num] / by_metric[den]
            hits = [name for name, expected in (("0~1", ratio), ("0~100", percent))
                    if abs(expected - rate) <= max(TOLERANCE_ABS, abs(expected) * TOLERANCE_RATIO)]
            if hits:
                scale_stats[hits[0]] = scale_stats.get(hits[0], 0) + 1
                continue
            mismatches.append(
                f"{mid} {cell}@{when}: 分子={by_metric[num]} 分母={by_metric[den]} "
                f"复算(0~1)={ratio:.4f} / (0~100)={percent:.4f} 率列={rate:.4f}")
    print(f"复算校验：{checked} 组（率列 + 分子 + 分母齐全），源列量纲分布 {scale_stats}")
    if not mismatches:
        print("全部通过：分子/分母与率列一致")
        return 0
    print(f"不一致 {len(mismatches)} 组（可能是口径配对错误，需修订注册表）：")
    for line in mismatches[:20]:
        print("  " + line)
    return 1


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workbook", help="只校验某个指标数据集（workbooks.id）")
    parser.add_argument("--cell", help="只校验某个小区")
    parser.add_argument("--limit", type=int, default=20000,
                        help="最多读取多少行指标行（默认 20000）")
    args = parser.parse_args(argv)
    path = Path(settings.DATA_DIR) / "data.db"
    if not path.exists():
        print(f"数据库不存在：{path}")
        return 2
    con = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
    try:
        groups = _load_groups(con, args)
        print(f"取样 {len(groups)} 个（小区 × 时间）组合")
        return _verify(groups)
    finally:
        con.close()


if __name__ == "__main__":
    sys.exit(main())
