"""告警数据集：zip 直读、ZTE 真实表头映射、小区级/站点级两级查询、时间窗重叠语义、组隔离。

守住的事实：
1. 告警文件没有「小区名」列——小区身份只取 告警对象类型 == CELL 行的 告警对象名称；
2. 站点级告警经全量工参站点关联：LTE 用 sites.managed_element_id，NR 用 sites.site_id；
3. 时间窗按"告警与窗口有重叠"判定，而不是只看发生时间。
"""
import json
import zipfile
from datetime import datetime

import pandas as pd
import pytest

from app.models.database import Sector, Site, StationAlarmRow, User, Workbook

CITY, OPERATOR = "河源", "电信"
LTE_NE, NR_NE = "540864", "7906307"

# 中兴网管「历史告警数据」真实表头（66 列）
HEADER = [
    "网元", "告警码名称", "关联", "资源类型", "告警码", "告警原因", "告警级别", "发生时间", "确认状态",
    "告警ID", "确认/反确认用户", "服务端时间", "确认/反确认时间", "改变时间", "确认/反确认系统",
    "确认/反确认原因", "振荡计数", "告警类型", "对象原始流水号", "重复计数", "网元类型", "清除用户",
    "清除时间", "注释用户", "链路", "清除系统", "注释系统", "清除类型", "注释时间", "业务", "位置",
    "切片和子切片", "注释信息", "附加信息", "网元UUID", "网元ID", "网元IP", "关联网元", "关联网元名称",
    "持续时间", "ADMC", "清除消息到达系统时间", "产生方式", "PLMN信息", "虚拟化标识", "产品", "附加参数",
    "定位信息", "站点名称(局向)", "告警对象类型", "告警对象ID", "告警对象名称", "基站业务ID", "单板类型",
    "告警对象", "DN", "S-NSSAI", "虚拟资源信息", "未关联", "最后诊断时间", "诊断状态", "根因分析结果",
    "告警标题", "工程状态", "故障一级分类", "故障二级分类",
]


def _row(**kw):
    row = {h: None for h in HEADER}
    row.update(kw)
    return row


# (对象类型, 对象名称, 网元ID, 资源类型, 告警名, 级别, 发生, 清除)
ALARMS = [
    # 小区级：LTE 小区 A1 退服（窗口内发生、窗口内清除）
    ("CELL", "A1", LTE_NE, "LTE FDD业务告警", "LTE小区退出服务", "主要",
     "2026-08-01 10:00:00", "2026-08-01 11:30:00"),
    # 小区级：窗口前发生、窗口内才清除 → 与窗口重叠，应命中
    ("CELL", "A1", LTE_NE, "LTE FDD业务告警", "小区关断告警", "次要",
     "2026-07-30 22:00:00", "2026-08-02 08:00:00"),
    # 小区级：窗口前已清除 → 不应命中
    ("CELL", "A1", LTE_NE, "LTE FDD业务告警", "LTE小区退出服务", "严重",
     "2026-07-20 10:00:00", "2026-07-20 10:20:00"),
    # 站点级：LTE 站点电源告警（无小区名），经 managed_element_id 关联
    ("RU", "东源茶科所Y_800M", LTE_NE, "LTE FDD", "设备掉电", "严重",
     "2026-08-01 09:00:00", "2026-08-01 09:40:00"),
    # 小区级：NR 小区 B1
    ("CELL", "B1", NR_NE, "NR", "DU小区退服", "主要",
     "2026-08-01 12:00:00", "2026-08-01 13:00:00"),
    # 站点级：NR 站点 BBU 传输告警，经 site_id 关联
    ("ITBBU", "连平溪山支局5GBBU_3", NR_NE, "ITBBU 公共", "光口链路故障", "主要",
     "2026-08-01 14:00:00", "2026-08-01 15:00:00"),
    # 对象名称为空的脏行 → 入库时跳过
    ("CELL", None, NR_NE, "NR", "DU小区退服", "主要", "2026-08-01 12:00:00", None),
]


class FakeUser:
    def __init__(self, city=CITY, operator=OPERATOR, uid=1):
        self.id = uid
        self.username = "tester"
        self.is_admin = False
        self.city = city
        self.operator = operator


@pytest.fixture()
def alarm_db(assistant_db):
    session = assistant_db["session"]
    db = session()
    db.add(User(id=1, username="tester", password_hash="x", city=CITY, operator=OPERATOR,
                can_assistant=True))
    db.add(Workbook(id="w1", user_id=1, city=CITY, operator=OPERATOR, name="工参.xlsx",
                    file_type="full_params", status="ready", created_at="2026-08-01T00:00:00"))
    db.commit()
    lte_site = Site(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR, site_id="S-LTE",
                    name="东源新港海事处F", longitude=114.0, latitude=23.0,
                    network_type="LTE", managed_element_id=LTE_NE)
    nr_site = Site(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR, site_id=NR_NE,
                   name="连平溪山支局5GBBU_3", longitude=114.05, latitude=23.05,
                   network_type="NR", managed_element_id=None)
    db.add_all([lte_site, nr_site])
    db.commit()
    db.add_all([
        Sector(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR, site_id_fk=lte_site.id,
               sector_id="s1", name="A1", longitude=114.0, latitude=23.0, pci=100),
        Sector(workbook_id="w1", user_id=1, city=CITY, operator=OPERATOR, site_id_fk=nr_site.id,
               sector_id="s2", name="B1", longitude=114.05, latitude=23.05, pci=200),
    ])
    db.commit()
    lte_id, nr_id = lte_site.id, nr_site.id
    db.close()
    return {**assistant_db, "lte_site": lte_id, "nr_site": nr_id}


def _write_alarm_zip(tmp_path, rows, columns=HEADER):
    """按网管导出习惯写成 zip 包 xlsx。"""
    df = pd.DataFrame(rows, columns=columns)
    xlsx = tmp_path / "fm-history.xlsx"
    df.to_excel(xlsx, index=False)
    zipped = tmp_path / "fm-history-所有-zte_hypwc-20261201163812.zip"
    with zipfile.ZipFile(zipped, "w") as zf:
        zf.write(xlsx, "fm-history-所有-zte_hypwc-20261201163812.xlsx")
    return zipped


@pytest.fixture()
def alarm_rows():
    return [
        _row(**{"告警对象类型": ot, "告警对象名称": name, "网元ID": ne, "资源类型": rt,
                "告警码名称": an, "告警标题": an, "告警码": 200201006, "告警级别": sev,
                "发生时间": start, "清除时间": end, "网元": f"NE({ne})",
                "故障一级分类": "动环故障", "故障二级分类": "电源故障",
                "站点名称(局向)": "站点", "定位信息": "机架=1,机框=1,单板=1",
                "根因分析结果": "1) 故障一级分类：\n    人工操作\n    处理建议：\n    1.请核实闭塞小区的目的；"})
        for ot, name, ne, rt, an, sev, start, end in ALARMS
    ]


def _ingest(alarm_db, alarm_rows, name="fm-history.zip"):
    from app.services.assistant import ingest_service

    zipped = _write_alarm_zip(alarm_db["tmp"], alarm_rows)
    summary = ingest_service.ingest_file(str(zipped), name, 1, CITY, OPERATOR,
                                         data_type=ingest_service.ALARM_TYPE)
    return {**alarm_db, "summary": summary}


def _alarms(res, scope):
    return [a["alarm_name"] for a in res[f"{scope}_alarms"]["alarms"]]


# ------------------------------------------------------------------ 入库

def test_zip_alarm_file_ingests_rows_and_metadata(alarm_db, alarm_rows):
    env = _ingest(alarm_db, alarm_rows)
    summary = env["summary"]
    assert summary["fileType"] == "station_alarms"
    assert summary["rowCount"] == len(ALARMS) - 1  # 脏行被跳过
    assert summary["skippedRows"] == 1
    assert summary["cellCount"] == 2               # A1、B1
    assert summary["timeRange"][0].startswith("2026-07-20")
    assert summary["severityCounts"]["主要"] == 3
    assert summary["networkCounts"] == {"LTE": 4, "NR": 1, "其他": 1}

    db = env["session"]()
    rows = db.query(StationAlarmRow).order_by(StationAlarmRow.id).all()
    assert len(rows) == len(ALARMS) - 1
    first = rows[0]
    assert first.cell_name == "A1" and first.object_type == "CELL"
    assert first.network_type == "LTE" and first.severity == 2
    assert first.duration_min == 90                 # 10:00 → 11:30
    assert first.alarm_code == "200201006"          # 数值单元格读出的 .0 已归一
    assert json.loads(first.extra_json)["root_cause"].startswith("1) 故障一级分类")
    site_ru = next(r for r in rows if r.object_type == "RU")
    assert site_ru.cell_name is None and site_ru.ne_id == LTE_NE
    nr = next(r for r in rows if r.cell_name == "B1")
    assert nr.network_type == "NR" and nr.severity == 2
    db.close()


def test_missing_required_column_reports_names(alarm_db, alarm_rows):
    from app.services.assistant import ingest_service

    columns = [h for h in HEADER if h != "告警级别"]
    zipped = _write_alarm_zip(alarm_db["tmp"], alarm_rows, columns=columns)
    with pytest.raises(ValueError, match="告警级别"):
        ingest_service.ingest_file(str(zipped), "x.zip", 1, CITY, OPERATOR,
                                   data_type=ingest_service.ALARM_TYPE)
    # 失败后不留下孤儿 Workbook
    db = alarm_db["session"]()
    assert db.query(Workbook).filter(Workbook.file_type == "station_alarms").count() == 0
    db.close()


# ------------------------------------------------------------------ 查询

def test_query_returns_cell_and_site_scopes_with_workparam_join(alarm_db, alarm_rows):
    from app.services.assistant import query_service

    env = _ingest(alarm_db, alarm_rows)
    lte = query_service.query_cell_alarms("A1", user=FakeUser(), start="2026-08-01", end="2026-08-03")
    assert lte["found"] and lte["available"]
    assert _alarms(lte, "cell") == ["LTE小区退出服务", "小区关断告警"]   # 按级别 2 → 3
    assert _alarms(lte, "site") == ["设备掉电"]                         # 经 managed_element_id 关联
    assert lte["site_alarms"]["ne_ids"] == sorted([LTE_NE, "S-LTE"])
    assert lte["cell_alarms"]["count"] == 2

    nr = query_service.query_cell_alarms("B1", user=FakeUser())
    assert _alarms(nr, "cell") == ["DU小区退服"]
    assert _alarms(nr, "site") == ["光口链路故障"]                      # 经 site_id 关联
    assert nr["note"].startswith("告警数据覆盖 2026-07-20 ~ 2026-08-01")


def test_window_is_overlap_semantics_and_severity_filter(alarm_db, alarm_rows):
    from app.services.assistant import query_service

    _ingest(alarm_db, alarm_rows)
    user = FakeUser()
    # 只看 7 月：8 月初才清除的告警与窗口重叠，仍应命中
    july = query_service.query_cell_alarms("A1", user=user, start="2026-07-01", end="2026-07-31")
    assert _alarms(july, "cell") == ["LTE小区退出服务", "小区关断告警"]
    # 只看严重级别
    severe = query_service.query_cell_alarms("A1", user=user, severity=1)
    assert _alarms(severe, "cell") == ["LTE小区退出服务"]   # 7-20 那条严重退服
    assert _alarms(severe, "site") == ["设备掉电"]
    # 窗口超出告警覆盖范围时给出提示
    late = query_service.query_cell_alarms("A1", user=user, start="2026-09-01", end="2026-09-07")
    assert "未被完全覆盖" in late["note"]
    assert late["cell_alarms"]["count"] == 0


def test_without_alarm_data_reports_unavailable(alarm_db, alarm_rows):
    from app.services.assistant import query_service

    res = query_service.query_cell_alarms("A1", user=FakeUser())
    assert res["available"] is False and "尚未导入" in res["message"]
    # 目录提示词里不出现告警段
    from app.services.assistant import catalog
    assert "历史告警" not in catalog.render_prompt(catalog.build_catalog(FakeUser()))


def test_group_isolation_on_query_and_delete(alarm_db, alarm_rows):
    from app.services.assistant import catalog, ingest_service, query_service

    env = _ingest(alarm_db, alarm_rows)
    other = FakeUser(city="惠州", operator=OPERATOR)
    assert query_service.query_cell_alarms("A1", user=other)["available"] is False
    assert "历史告警" not in catalog.render_prompt(catalog.build_catalog(other))
    wb = env["session"]().query(Workbook).filter(Workbook.file_type == "station_alarms").first()
    assert ingest_service.delete_dataset(wb.id, user=other) is False
    assert ingest_service.delete_dataset(wb.id, user=FakeUser()) is True


def test_unresolved_cell_returns_candidates(alarm_db, alarm_rows):
    from app.services.assistant import query_service

    _ingest(alarm_db, alarm_rows)
    res = query_service.query_cell_alarms("ZZZ", user=FakeUser())
    assert res["found"] is False


def test_catalog_prompt_lists_alarm_coverage(alarm_db, alarm_rows):
    from app.services.assistant import catalog

    _ingest(alarm_db, alarm_rows)
    prompt = catalog.render_prompt(catalog.build_catalog(FakeUser()))
    assert "【历史告警】1 个数据集" in prompt and "query_cell_alarms" in prompt
