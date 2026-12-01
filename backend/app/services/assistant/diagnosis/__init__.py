"""网优诊断流水线：采集 → 规则评估 → 固定槽位 → 结论落地校验 → 落库。"""
from . import collector, rule_engine, report_schema, narrative, service  # noqa: F401

__all__ = ["collector", "rule_engine", "report_schema", "narrative", "service"]
