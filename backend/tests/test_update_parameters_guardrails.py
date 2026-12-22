"""工参更新（现网工参合并进全量工参）：失败必须显式，不允许"提示完成但没写入"。

背景（2026-10-08 用户报）：桌面端执行工参更新提示完成，但下载的文件与更新前一致。
根因是现网工参 CSV 在本机缺失/选错数据集时，合并会静默跑空并照样产出"新文件"。
这里锁定三条契约：
1. 现网工参数据体缺失 → 明确报错（并提示先同步/重新上传），不产出假成功；
2. 一个小区都没匹配上、也没新增行 → 报错（提示核对是否为同一批数据）；
3. 正常合并 → 新文件确实写入现网值，且结果里带统计（匹配/新增行数）。
"""
from __future__ import annotations

import openpyxl
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.models.database import Base
from app.services.data_service import data_service

FULL_ID = "test-upd-full"
CUR_ID = "test-upd-current"
# 含 PCI 列：解析器按列取 _pci，缺列会直接 KeyError（此前夹具缺列，靠吞异常才"通过"）
LTE_HEADER = ["eNodeB标识", "小区标识", "小区名称", "基站名称", "经度", "纬度", "物理小区识别码"]


@pytest.fixture()
def update_env(tmp_path, monkeypatch):
    """临时库 + 临时全量工参 Excel + 现网工参目录（CSV 可选）。"""
    from app.core.config import settings

    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    Base.metadata.create_all(bind=engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    monkeypatch.setattr("app.services.data_service.SessionLocal", Session)

    data_service.index = {}

    full_dir = settings.DATA_DIR / FULL_ID
    full_dir.mkdir(parents=True, exist_ok=True)
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "LTE Project Parameters"
    ws.append(LTE_HEADER)
    ws.append([])  # 标题/副标题行（解析契约：数据从第 4 行开始）
    ws.append([])
    rows = [("1001", "1", "A-1", 1), ("1001", "2", "A-2", 2), ("1002", "1", "B-1", 3)]
    for enb, cell, name, pci in rows:
        ws.append([enb, cell, name, None, 113.0, 23.0, pci])
    wb.save(full_dir / "original.xlsx")
    wb.close()

    data_service.index[FULL_ID] = {
        "id": FULL_ID, "name": "ProjectParameter_test.xlsx", "type": "excel",
        "fileType": "full_params", "status": "ready", "user_id": 1,
    }
    cur_dir = settings.DATA_DIR / CUR_ID
    cur_dir.mkdir(parents=True, exist_ok=True)
    data_service.index[CUR_ID] = {
        "id": CUR_ID, "name": "BaselineLab_test.zip", "type": "map",
        "subType": "offline", "status": "ready", "user_id": 1,
    }
    return {"current_dir": cur_dir, "settings": settings}


def _write_current_csv(current_dir, rows):
    import pandas as pd

    df = pd.DataFrame(rows, columns=["eNBId", "cellLocalId", "eNBName"])
    path = current_dir / "LTE_SDR_CellInfo_20260101000000.csv"
    df.to_csv(path, index=False)
    return path


def _new_excel_values(new_file_id, *, col: str, sheet: str = "LTE Project Parameters"):
    from app.core.config import settings

    path = settings.DATA_DIR / new_file_id / "original.xlsx"
    wb = openpyxl.load_workbook(path, read_only=True)
    try:
        ws = wb[sheet]
        header = [str(c).strip().split("\n")[0] if c else "" for c in
                  next(ws.iter_rows(min_row=1, max_row=1, values_only=True))]
        idx = header.index(col)
        return [row[idx] for row in ws.iter_rows(min_row=4, values_only=True)]
    finally:
        wb.close()


def test_missing_current_params_csv_fails_loudly(update_env):
    """现网工参目录里没有 CSV（本机镜像不完整/选错数据集）→ 必须报错，不产出新文件。"""
    with pytest.raises(ValueError, match="现网工参数据不完整"):
        data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)


def test_unparseable_current_csv_fails_loudly(update_env):
    """CSV 存在但不是网管 CellInfo 结构（无法解析出任何记录）→ 报错而不是产出未变化的文件。"""
    import pandas as pd

    # 缺少 eNBId/cellLocalId 列 → _load_current_params 会整份跳过
    pd.DataFrame([(1, "A")], columns=["cgi", "name"]).to_csv(
        update_env["current_dir"] / "LTE_SDR_CellInfo_20260101000000.csv", index=False
    )
    with pytest.raises(ValueError, match="未匹配到任何小区"):
        data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)


def test_unmatched_cells_are_appended(update_env):
    """现网有全量工参里没有的小区 → 追加新行（既有语义，不能被守卫误伤）。"""
    _write_current_csv(update_env["current_dir"], [
        ("1001", "1", "现网-站1"),
        ("1003", "1", "现网-新增站"),
    ])

    result = data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)

    stats = result["stats"]["LTE"]
    assert stats["matched"] == 1 and stats["appended"] == 1
    names = _new_excel_values(result["newFileId"], col="基站名称")
    assert "现网-新增站" in names


def test_merge_writes_values_and_reports_stats(update_env):
    """正常合并：现网值写入新 Excel，返回统计（匹配/新增行数）。"""
    _write_current_csv(update_env["current_dir"], [
        ("1001", "1", "现网-站1"),
        ("1001", "2", "现网-站2"),
        ("1002", "1", "现网-站3"),
    ])

    result = data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)

    assert result["newFileId"] and result["newFileName"].endswith(".xlsx")
    stats = result["stats"]["LTE"]
    assert stats["matched"] == 3 and stats["appended"] == 0

    names = _new_excel_values(result["newFileId"], col="基站名称")
    assert names[:3] == ["现网-站1", "现网-站2", "现网-站3"]
    # 新条目已注册且真正解析入库（其他功能靠 SQLite 数据），旧全量工参已替换
    assert data_service.index[result["newFileId"]]["metadata"]["LTESectorCount"] == 3
    assert data_service._workbook_persisted(result["newFileId"])
    assert FULL_ID not in data_service.index


NR_HEADER = ["小区名称", "gNodeB标识", "小区标识", "基站名称", "基站经度", "基站纬度",
             "移动国家码", "移动网络码", "CGI", "天线方向角", "天线挂高", "小区覆盖类型"]


def _overwrite_with_nr_shared_cell_full_params():
    """把夹具里的 LTE 工参换成 NR：一个共享小区拆成 MNC=01/11 两行且名称一致（可过合规检查）。"""
    import pandas as pd

    from app.core.config import settings

    rows = [NR_HEADER, [], [],
            ["N1-隆街镇南-2RRU2", 7906604, 2, "站A", 114.5, 23.6, 460, "01", "7906604-2", 30, 30, 1],
            ["N1-隆街镇南-2RRU2", 7906604, 2, "站A", 114.5, 23.6, 460, "11", "7906604-2", 30, 30, 1]]
    pd.DataFrame(rows).to_excel(
        settings.DATA_DIR / FULL_ID / "original.xlsx",
        sheet_name="NR Project Parameters", header=False, index=False,
    )


def _write_nr_current_csv(current_dir, rows):
    """现网 NR CellInfo CSV（网管导出为 GBK）：rows = (gNBId, cellLocalId, plmn, CellName)。"""
    import pandas as pd

    pd.DataFrame(rows, columns=["gNBId", "cellLocalId", "plmn", "CellName"]).to_csv(
        current_dir / "NR_CellInfo_20260101000000.csv", index=False, encoding="gbk"
    )


def _data_dir_ids():
    from app.core.config import settings

    return {p.name for p in settings.DATA_DIR.iterdir() if p.is_dir()}


def test_post_update_consistency_violation_cancels_update(update_env):
    """复现 2026-12-03 河源电联：现网 CSV 里同一共享小区两行 PLMN 的 CellName 不同，
    工参更新按 PLMN 行逐行写回后触发「同一小区关键属性不一致」。

    此前该异常被吞掉：新工参以 ready 注册但 SQLite 无数据（其他功能用不了），
    旧工参还被删了，前端却提示更新成功。必须整体失败、保留原工参并带回检查明细。"""
    from app.services.data_service import SessionLocal
    from app.models.database import Workbook

    _overwrite_with_nr_shared_cell_full_params()
    _write_nr_current_csv(update_env["current_dir"], [
        (7906604, 2, "460-01", "N1-隆街镇南-2RRU3"),
        (7906604, 2, "460-11", "N1-隆街镇南-2RRU2"),
    ])

    with pytest.raises(ValueError, match="关键属性不一致") as exc:
        data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)

    message = str(exc.value)
    # 与导入链路一致的检查明细，外加"本次更新已取消"的上下文
    assert "460_7906604_2（小区名称）" in message
    assert "原全量工参保持不变" in message
    # 原工参原封不动：没有注册"ready 但无数据"的新条目，没有落盘残留，数据库无半成品
    assert set(data_service.index) == {FULL_ID, CUR_ID}
    assert _data_dir_ids() == {FULL_ID, CUR_ID}
    db = SessionLocal()
    try:
        assert db.query(Workbook).count() == 0
    finally:
        db.close()


def test_update_fails_when_new_workbook_not_persisted(update_env, monkeypatch):
    """_save_to_sqlite 把写入异常当"非致命"吞掉：没入库的新工参不能注册成 ready 再删掉旧工参。"""
    _write_current_csv(update_env["current_dir"], [("1001", "1", "现网-站1")])
    monkeypatch.setattr(data_service, "_save_to_sqlite", lambda **kwargs: None)

    with pytest.raises(ValueError, match="写入数据库失败") as exc:
        data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)

    assert "原全量工参保持不变" in str(exc.value)
    assert set(data_service.index) == {FULL_ID, CUR_ID}
    assert _data_dir_ids() == {FULL_ID, CUR_ID}


# ---------------------------------------------------------------- 桌面端补拉

def test_repair_dataset_repulls_missing_mirror_in_shared_mode(tmp_path, monkeypatch):
    """桌面共享模式：本机镜像不完整时按服务器修订号补拉一次（工参更新读不到 CSV 的自愈路径）。"""
    from types import SimpleNamespace

    from app.core.config import settings
    from app.services import desktop_cloud_client as cloud
    from app.services import desktop_sync_service as sync

    monkeypatch.setattr(settings, "NPT_DESKTOP", True)
    monkeypatch.setattr(settings, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(sync, "state_file", lambda: tmp_path / "sync_state.json")
    sync.save_state(run_mode="shared")

    seen = {}
    monkeypatch.setattr(sync, "_require_active_license", lambda: None)
    monkeypatch.setattr(
        sync, "_local_group",
        lambda: (SimpleNamespace(id=1, username="u"), "河源", "电信"),
    )
    monkeypatch.setattr(cloud, "sync_manifest", lambda: {"items": [{"data_id": "d1", "rev": 7}]})
    monkeypatch.setattr(
        sync, "_pull",
        lambda data_id, user, city, operator, rev, server_updated_at=None: seen.update(
            data_id=data_id, rev=rev, server_updated_at=server_updated_at
        )
        or {"data_id": data_id, "action": "pull", "rev": rev},
    )

    out = sync.repair_dataset("d1")
    assert out["repaired"] is True
    # 补拉同时把服务器最后更新时间转发给 _pull（LWW 基线）
    assert seen == {"data_id": "d1", "rev": 7, "server_updated_at": None}


def test_repair_dataset_skips_when_local_dirty(tmp_path, monkeypatch):
    """本机有未上行修改时不得补拉（避免覆盖用户数据）。"""
    from types import SimpleNamespace

    from app.core.config import settings
    from app.services import desktop_sync_service as sync

    monkeypatch.setattr(settings, "NPT_DESKTOP", True)
    monkeypatch.setattr(settings, "DATA_ROOT", tmp_path)
    monkeypatch.setattr(sync, "state_file", lambda: tmp_path / "sync_state.json")
    sync.save_state(run_mode="shared", datasets={"d1": {"rev": 1, "dirty": True}})
    monkeypatch.setattr(sync, "_local_group",
                        lambda: (SimpleNamespace(id=1, username="u"), "河源", "电信"))
    monkeypatch.setattr(sync, "_require_active_license", lambda: None)
    monkeypatch.setattr(
        sync, "_pull",
        lambda *a, **k: pytest.fail("dirty 数据集不得被补拉覆盖"),
    )

    assert sync.repair_dataset("d1")["repaired"] is False


def test_repair_dataset_noop_outside_desktop_shared():
    """网页端/单机模式不做补拉（避免在服务器上误删重装数据集）。"""
    from app.core.config import settings
    from app.services import desktop_sync_service as sync

    assert settings.NPT_DESKTOP is False
    assert sync.repair_dataset("d1")["repaired"] is False


# ---------------------------------------------------------------- 新增字段映射

LTE_MAPPED_HEADER = LTE_HEADER + [
    "小区参考信号功率", "小区下行系统频域带宽", "小区上行系统频域带宽",
    "根序列索引", "小区实际传输功率", "小区最大传输功率",
    "基站发射天线端口数", "基站接收天线端口数",
]


def _write_lte_mapped_full_params():
    from app.core.config import settings

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "LTE Project Parameters"
    ws.append(LTE_MAPPED_HEADER)
    ws.append([])
    ws.append([])
    ws.append(["1001", "1", "A-1", None, 113.0, 23.0, 1] + [None] * 8)
    wb.save(settings.DATA_DIR / FULL_ID / "original.xlsx")
    wb.close()


def _write_lte_mapped_csv(current_dir):
    import pandas as pd

    pd.DataFrame([{
        "eNBId": "1001", "cellLocalId": "1",
        "cpSpeRefSigPwr": -93.5,
        "bandWidth": 4,
        "rootSequenceIndex": 12,
        "cpTransPwr": 43.2,
        "maxCPTransPwr": 46,
        "antMapDlSeq": 2,
        "antMapUlSeq": 1,
    }]).to_csv(
        current_dir / "LTE_SDR_CellInfo_20260101000000.csv", index=False
    )


def test_lte_mapped_fields_written_including_shared_bandwidth(update_env):
    """现网 4G 的 bandWidth 同时写入全量工参的下行/上行频域带宽两列。"""
    _write_lte_mapped_full_params()
    _write_lte_mapped_csv(update_env["current_dir"])

    result = data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)

    assert result["stats"]["LTE"]["matched"] == 1
    expected = {
        "小区参考信号功率": -93.5,
        "小区下行系统频域带宽": 4,
        "小区上行系统频域带宽": 4,
        "根序列索引": 12,
        "小区实际传输功率": 43.2,
        "小区最大传输功率": 46,
        "基站发射天线端口数": 2,
        "基站接收天线端口数": 1,
    }
    for col, value in expected.items():
        assert _new_excel_values(result["newFileId"], col=col)[0] == value


NR_MAPPED_HEADER = NR_HEADER + [
    "物理小区识别码", "根序列索引", "逻辑根索引长度",
    "下行bandwidth标识", "下行CarrierFrequency",
    "AAU信道数", "小区最大配置功率", "小区实际配置功率", "小区参考功率",
]


def _write_nr_mapped_full_params():
    from app.core.config import settings

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "NR Project Parameters"
    ws.append(NR_MAPPED_HEADER)
    ws.append([])
    ws.append([])
    ws.append(["N1-站A-2", 7906604, 2, "站A", 114.5, 23.6, 460, "01",
               "7906604-2", 30, 30, 1, 123] + [None] * 8)
    wb.save(settings.DATA_DIR / FULL_ID / "original.xlsx")
    wb.close()


def _write_nr_mapped_csv(current_dir):
    import pandas as pd

    pd.DataFrame([{
        "gNBId": 7906604, "cellLocalId": 2, "plmn": "460-01",
        "CellName": "N1-站A-2",
        "l839": 291,
        "prachRootSequenceIndex": "l839",
        "carrierBandwidth": 100,
        "frequency": 3450.0,
        "aauChannel": 64,
        "configuredMaxTxPower": 460,
        "maximumTransmissionPower": 432,
        "powerPerRERef": 400,
    }]).to_csv(
        current_dir / "NR_CellInfo_20260101000000.csv", index=False, encoding="gbk"
    )


def test_nr_mapped_fields_written(update_env):
    """现网 5G 的功率/信道等映射字段写入全量工参（含与 4G 同名的 maximumTransmissionPower）。"""
    _write_nr_mapped_full_params()
    _write_nr_mapped_csv(update_env["current_dir"])

    result = data_service.update_parameters(FULL_ID, CUR_ID, username="u", user_id=1)

    assert result["stats"]["NR"]["matched"] == 1
    expected = {
        "根序列索引": 291,
        "逻辑根索引长度": "l839",
        "下行bandwidth标识": 100,
        "下行CarrierFrequency": 3450.0,
        "AAU信道数": 64,
        "小区最大配置功率": 460,
        "小区实际配置功率": 432,
        "小区参考功率": 400,
    }
    for col, value in expected.items():
        assert _new_excel_values(
            result["newFileId"], col=col, sheet="NR Project Parameters"
        )[0] == value
