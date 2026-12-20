"""诊断报告评测：对固定小区生成报告，核对槽位、引用与数字落地，输出 Markdown 供人工复核。

用法（在 backend/ 目录执行）：
    .venv/bin/python scripts/assistant/eval_diagnosis.py --cells /tmp/npt_cells.txt
    .venv/bin/python scripts/assistant/eval_diagnosis.py --cell A1 --cell B1 --no-llm
    # 只读回放生产数据：按数据组取数且不写报告表
    .venv/bin/python scripts/assistant/eval_diagnosis.py --cells /tmp/npt_cells.txt \
        --city 河源 --operator 电信 --no-llm --no-persist
"""
import argparse
import sys
from pathlib import Path
from typing import List, Optional

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.services.assistant.diagnosis import narrative as narrative_module
from app.services.assistant.diagnosis import report_schema, service


class _GroupUser:
    """只读回放用的数据组载体：只带地市/运营商，不对应任何账号。"""

    def __init__(self, city: str, operator: str):
        self.city, self.operator = city, operator
        self.username, self.id, self.is_admin = "eval", None, False


def _check(report: dict) -> List[str]:
    problems: List[str] = []
    if not report.get("ok"):
        return [report.get("error") or "报告生成失败"]
    for slot in ("identity", "params", "alarms", "kpi", "neighbors", "findings", "narrative"):
        if slot not in report:
            problems.append(f"缺槽位 {slot}")
    findings = report.get("findings") or []
    evidence_ids = [e["id"] for f in findings for e in f["evidence"]]
    if len(evidence_ids) != len(set(evidence_ids)):
        problems.append("证据编号重复")
    valid = {f["id"] for f in findings} | set(evidence_ids)
    narrative = report.get("narrative") or {}
    texts = [narrative.get("conclusion") or "",
             *(s.get("text") or "" for s in narrative.get("suggestions") or [])]
    for text in texts:
        # 带上报告：规划核查里的数字（PCI/TAC/冲突数）本就允许出现在结论中
        bad = narrative_module._validate([text], findings, report)
        if bad:
            problems.append(f"结论守卫失败：{bad}")
    if not texts:
        problems.append("结论段为空")
    draft_hint = " ".join([narrative.get("conclusion") or "", *(narrative.get("notes") or [])])
    if any(f.get("status") == "hit" and f.get("threshold_status") == "draft"
           for f in findings) and "草稿" not in draft_hint:
        problems.append("命中草稿阈值但结论未提示待确认")
    return problems


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cells", help="小区清单文件，一行一个小区名")
    parser.add_argument("--cell", action="append", default=[], help="单个小区名，可重复")
    parser.add_argument("--no-llm", action="store_true", help="只用模板结论（不调用大模型）")
    parser.add_argument("--no-persist", action="store_true",
                        help="只读评测：不写 assistant_reports 与调用日志")
    parser.add_argument("--city", help="数据组地市；回放真实数据时与 --operator 成对给出")
    parser.add_argument("--operator", help="数据组运营商")
    parser.add_argument("--start", help="指标与告警窗口起始日 YYYY-MM-DD，可省略")
    parser.add_argument("--end", help="指标与告警窗口结束日 YYYY-MM-DD，可省略")
    parser.add_argument("--out", help="输出 Markdown 文件路径")
    args = parser.parse_args(argv)

    cells = list(args.cell)
    if args.cells:
        cells += [line.strip() for line in Path(args.cells).read_text(encoding="utf-8").splitlines()
                  if line.strip() and not line.startswith("#")]
    if not cells:
        print("请用 --cell 或 --cells 提供小区清单")
        return 2
    user = _GroupUser(args.city, args.operator) if args.city and args.operator else None

    lines = ["# 诊断报告评测", "", f"小区数：{len(cells)}", ""]
    failures = 0
    for cell in cells:
        report = service.build_report(cell, user=user, start=args.start, end=args.end,
                                      use_llm=not args.no_llm, persist=not args.no_persist)
        problems = _check(report)
        if problems:
            failures += 1
        lines.append(f"## {cell} : {'通过' if not problems else '失败'}")
        if problems:
            lines += [f"- {p}" for p in problems]
        else:
            hits = [f["scene"] for f in report.get("findings") or [] if f["status"] == "hit"]
            lines.append(f"- 命中：{'、'.join(hits) or '无'}")
            lines.append(f"- 报告编号：{report.get('report_id')}")
            lines.append(f"- 结论：{(report.get('narrative') or {}).get('conclusion', '')}")
        lines.append("")
    text = "\n".join(lines)
    print(text)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
    print(f"结果：{len(cells) - failures}/{len(cells)} 通过")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
