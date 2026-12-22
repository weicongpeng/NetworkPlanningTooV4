"""RANCM 读取器单测：多行表头探测 / sheet 分派 / 列名清洗消歧。

用合成多行表头（不依赖大样例文件），行序与真实导出一致：
  参数包：row0 分组 / row1 英文 / row2 中文列名 / row3 类型 / row4 描述 / row5 标记 / row6+ 数据
  邻区包：row0 英文 / row1 中文列名 / row2 类型 / row3 描述 / row4 标记 / row5+ 数据
"""
import io

import pandas as pd
import pytest

from app.services.assistant import rancm_reader as rr


def _xlsx_bytes(sheets: dict) -> io.BytesIO:
    buf = io.BytesIO()
    with pd.ExcelWriter(buf, engine="openpyxl") as w:
        for name, rows in sheets.items():
            pd.DataFrame(rows).to_excel(w, sheet_name=name, header=False, index=False)
    buf.seek(0)
    return buf


PARAM_ROWS = [
    ["操作指示", "网元信息", "网元信息", "网元信息", "网元信息", "服务小区", "服务小区", "服务小区"],
    ["MODIND", "NE_Name", "ManagedElement", "SubNetwork", "ManagedElementType",
     "CUEUtranCellFDDLTE.ldn", "CUEUtranCellFDDLTE.moId", "CUEUtranCellFDDLTE.cellLocalId"],
    ["操作指示", "网元名称", "网元ID", "子网ID", "网元类型", "LDN", "对象标识", "小区标识"],
    ["M", "string", "string", "string", "string", "string:length[0..200]", "string", "long:[0..255]"],
    ["操作指示", "网元名称", "网元ID", "子网ID", "网元类型", "描述对象的唯一标识，字符串类型，用户可以根据规划填写。", "对象标识", "该参数是小区ID，用于标识一个小区。"],
    ["nan", "R", "Primary Key", "Primary Key", "Primary Key", "M", "M", "M"],
    ["nan", "龙川火车站新局5GBBU_37", "7906462", "441601", "ITBBU",
     "ENBCUCPFunction=460-11_936413,CULTE=1,CUEUtranCellFDDLTE=48", "48", "48"],
]

NEIGHBOR_ROWS = [
    ["MODIND", "ManagedElementType", "SubNetwork", "ManagedElement", "NE_Name", "moId", "sourceEnbId", "CellId"],
    ["操作指示", "网元类型", "子网ID", "网元ID", "网元名称", "对象标识", "源ENBCUCPFunction标识", "源小区标识"],
    ["A,D,M", "string", "string", "string", "string", "string", "long:[0..1048575]", "long:[0..255]"],
    ["A: 增加,D: 删除,M: 修改", "网元类型", "子网ID", "网元ID", "网元名称", "描述对象", "eNB ID", "该参数是小区ID"],
    ["nan", "Primary Key", "Primary Key", "Primary Key", "R", "Primary Key", "Primary Key", "Primary Key"],
    ["nan", "ITBBU", "441601", "7905588", "和平新局5GBBU_3", "ANR-1", "542329", "1"],
]


def test_param_header_detection():
    sheets = rr.read_workbook(_xlsx_bytes({"ITRAN_LTEFDD_Connected_4TO4": PARAM_ROWS}),
                              ".xlsx", "aggregatedView.xlsm")
    assert len(sheets) == 1
    s = sheets[0]
    assert s.kind == "param"
    assert s.header_row == 2
    assert s.data_start == 6
    assert len(s.df) == 1
    assert s.df.iloc[0]["网元ID"] == "7906462"
    assert s.df.iloc[0]["网元类型"] == "ITBBU"
    assert s.df.iloc[0]["小区标识"] == "48"


def test_neighbor_header_detection():
    sheets = rr.read_workbook(_xlsx_bytes({"EUtranRelationFDDLTE": NEIGHBOR_ROWS}),
                              ".xlsx", "RANCM.xlsx")
    s = sheets[0]
    assert s.kind == "neighbor"
    assert s.header_row == 1
    assert s.data_start == 5
    assert len(s.df) == 1
    assert s.df.iloc[0]["源ENBCUCPFunction标识"] == "542329"


def test_skip_aux_sheets_and_result():
    sheets = rr.read_workbook(
        _xlsx_bytes({"Index": [["a", "b"]], "HideEnum": [["x"]],
                     "EUtranRelation": NEIGHBOR_ROWS}), ".xlsx", "RANCM.xlsx")
    assert [s.sheet_name for s in sheets] == ["EUtranRelation"]


def test_single_row_header_metric():
    rows = [["开始时间", "粒度", "网元ID", "eNodeBId", "cellId", "掉线率(%)"],
            ["2026-11-30 00:00:00", "1 小时", "542654", "542654", "16", "0.01"]]
    s = rr.read_workbook(_xlsx_bytes({"Sheet0": rows}), ".xlsx", "m.xlsx")[0]
    assert s.header_row == 0 and s.data_start == 1
    assert s.df.iloc[0]["eNodeBId"] == "542654"


def test_clean_col_invisible():
    assert rr.clean_col("E-UTRAN\xa0FDD小区ID") == "E-UTRANFDD小区ID"
    assert rr.clean_col(" 网元ID ") == "网元ID"


def test_dedupe_columns():
    cn = ["LDN", "对象标识", "LDN", "对象标识"]
    en = ["NRCellCU.ldn", "NRCellCU.moId", "EutranFreqRelation.ldn", "EutranFreqRelation.moId"]
    out = rr._dedupe_columns(cn, en)
    assert len(set(out)) == 4
    assert out[0] == "LDN"
    assert "EutranFreqRelation.ldn" in out[2]


def test_classify_sheet():
    assert rr.classify_sheet("NRCellRelation") == "neighbor"
    assert rr.classify_sheet("EutranCellRelation") == "neighbor"
    assert rr.classify_sheet("ExternalNRCellCU") == "external"
    assert rr.classify_sheet("ITRAN_LTEFDD_Connected_4TO5") == "param"
    assert rr.classify_sheet("NR-LTE连接态") == "param"
    # SDR 导出的空闲态/互操作 sheet 与 ITBBU 命名不同，同样属于参数表
    assert rr.classify_sheet("EUtranReselectionFDDLTE") == "param"
    assert rr.classify_sheet("4G系统间空闲态互操作配置") == "param"


def test_param_network_of_sdr_sheet():
    from app.services.assistant.ingest_service import _param_network_of_sheet

    assert _param_network_of_sheet("EUtranReselectionFDDLTE") == "LTE"
    assert _param_network_of_sheet("NR系统内连接态互操作配置") == "NR"


def test_sdr_sheet_with_unknown_name_classified_by_columns():
    """SDR 导出的 sheet 名不含 ITRAN/连接态等关键词，按表头锚点识别为参数表。"""
    sheets = rr.read_workbook(
        _xlsx_bytes({"系统间空闲态互操作配置": PARAM_ROWS}), ".xlsx", "sdr.zip")
    assert len(sheets) == 1
    assert sheets[0].kind == "param"
    assert sheets[0].df.iloc[0]["小区标识"] == "48"
    assert rr.classify_param_columns(["网元ID", "LDN(EUtranReselectionFDDLTE.ldn)", "其他"]) is True
