"""参数抽取评测：用配置的真实大模型跑固定问句，桩掉工具执行，只比对模型产出的工具调用。

用法（在 backend/ 目录执行；会产生真实 LLM 调用费用）：
    .venv/bin/python scripts/assistant/eval_llm.py
    .venv/bin/python scripts/assistant/eval_llm.py --fixture tests/fixtures/assistant_eval_questions.json
"""
import argparse
import json
import sys
from pathlib import Path
from typing import Any, Dict, List

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from app.services.assistant import chat_service, llm_client, logging_service


def _same_args(actual: Dict[str, Any], expected: Dict[str, Any]) -> bool:
    for key, value in expected.items():
        got = actual.get(key)
        if isinstance(value, (int, float)) and isinstance(got, str):
            try:
                got = float(got)
            except ValueError:
                pass
        if got != value:
            return False
    return True


def main(argv: List[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--fixture", default="tests/fixtures/assistant_eval_questions.json")
    parser.add_argument("--threshold", type=float, default=90.0, help="准确率门槛（百分数）")
    args = parser.parse_args(argv)

    if not llm_client.is_configured():
        print("大模型未配置，无法评测")
        return 2
    fixture = Path(args.fixture)
    if not fixture.is_absolute():
        fixture = Path(__file__).resolve().parents[2] / fixture
    items = json.loads(fixture.read_text(encoding="utf-8"))["questions"]

    calls: List[tuple] = []

    def _stub(name: str, arguments: Dict[str, Any], user=None):
        calls.append((name, arguments))
        return {"ok": True, "rows": [], "found": False, "message": "评测桩，不查真实数据"}

    chat_service._exec_tool = _stub
    logging_service.record = lambda *a, **kw: None

    passed = 0
    failures = []
    for item in items:
        calls.clear()
        try:
            chat_service.chat([{"role": "user", "content": item["q"]}])
        except Exception as exc:
            failures.append(f"{item['q']} -> 调用失败：{exc}")
            continue
        hit = any(name == item["tool"] and _same_args(arguments, item.get("args") or {})
                  for name, arguments in calls)
        if hit:
            passed += 1
        else:
            failures.append(f"{item['q']} -> 期望 {item['tool']} {item.get('args')}，"
                            f"实际 {[(n, a) for n, a in calls]}")
    accuracy = passed / len(items) * 100 if items else 0
    print(f"参数抽取准确率：{passed}/{len(items)} = {accuracy:.1f}%（门槛 {args.threshold:.0f}%）")
    for line in failures:
        print("  " + line)
    return 0 if accuracy >= args.threshold else 1


if __name__ == "__main__":
    sys.exit(main())
