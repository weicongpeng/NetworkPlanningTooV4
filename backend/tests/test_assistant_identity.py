"""统一身份层单测：LDN 提取 / PLMN 前导零 / 参数与邻区主键分支（实测样例值）。"""
from app.services.assistant.identity import cell_key, neighbor_key_resolver, param_key_resolver


def test_norm_id():
    assert cell_key.norm_id(123.0) == "123"
    assert cell_key.norm_id(" 123 ") == "123"
    assert cell_key.norm_id("936413") == "936413"
    assert cell_key.norm_id(None) == ""
    assert cell_key.norm_id("nan") == ""
    assert cell_key.norm_id("460-11_936233") == "460-11_936233"  # 非数字原样


def test_parse_plmn_keeps_leading_zero():
    assert cell_key.parse_plmn("460-11") == ("460", "11")
    assert cell_key.parse_plmn("460-01") == ("460", "01")
    assert cell_key.parse_plmn("46001") == ("460", "01")
    assert cell_key.parse_plmn("46011") == ("460", "11")
    assert cell_key.parse_plmn("") == ("", "")
    assert cell_key.plmn_str("460", "01") == "460-01"


def test_parse_ldn_lte():
    p = cell_key.parse_ldn("ENBCUCPFunction=460-11_936413,CULTE=1,CUEUtranCellFDDLTE=48")
    assert p["enb_id"] == "936413"
    assert p["plmn"] == "460-11"
    assert p["mcc"] == "460" and p["mnc"] == "11"
    assert p["cell_mo_id"] == "48"
    assert p["gnb_id"] == ""


def test_parse_ldn_nr():
    p = cell_key.parse_ldn("GNBCUCPFunction=460-11_7905611,NRCellCU=3")
    assert p["gnb_id"] == "7905611"
    assert p["cell_mo_id"] == "3"
    assert p["mcc"] == "460" and p["mnc"] == "11"


def test_param_key_lte_itbbu():
    row = {"网元类型": "ITBBU", "网元ID": "7906462",
           "LDN": "ENBCUCPFunction=460-11_936413,CULTE=1,CUEUtranCellFDDLTE=48",
           "小区标识": "48"}
    out = param_key_resolver.resolve_param_key(row, "LTE")
    assert out["valid"]
    assert out["lte_key"] == ("936413", "48")  # LDN 提取基站ID，非网元ID
    assert out["enb_id"] == "936413"


def test_param_key_lte_sdr():
    row = {"网元类型": "SDR", "网元ID": "541028", "小区标识": "16"}
    out = param_key_resolver.resolve_param_key(row, "LTE")
    assert out["lte_key"] == ("541028", "16")


def test_param_key_nr():
    row = {"网元类型": "ITBBU", "网元ID": "7905611",
           "LDN": "GNBCUCPFunction=460-11_7905611,NRCellCU=3",
           "PLMN标识列表": "460-11"}
    out = param_key_resolver.resolve_param_key(row, "NR")
    assert out["valid"]
    assert out["nr_key"] == ("460", "11", "7905611", "3")


def test_neighbor_nr_nr():
    row = {"源公共陆地移动网络标识号": "460-11", "源基站标识": "7906424", "源小区标识": "1600",
           "目标公共陆地移动网络标识号": "460-11", "目标基站标识": "7905594", "目标小区标识": "4"}
    out = neighbor_key_resolver.resolve_neighbor_keys("NRCellRelation", row)
    assert out["relation_type"] == "NR-NR"
    assert out["source"]["nr_key"] == ("460", "11", "7906424", "1600")
    assert out["target"]["nr_key"] == ("460", "11", "7905594", "4")


def test_neighbor_nr_lte():
    row = {"源公共陆地移动网络标识号": "460-11", "源基站标识": "7906424", "源小区标识": "1600",
           "目标公共陆地移动网络标识号": "460-01", "目标eNodeB标识": "297133", "目标小区标识": "131"}
    out = neighbor_key_resolver.resolve_neighbor_keys("EutranCellRelation", row)
    assert out["relation_type"] == "NR-LTE"
    assert out["source"]["nr_key"] == ("460", "11", "7906424", "1600")
    assert out["target"]["lte_key"] == ("297133", "131")
    assert out["target"]["mnc"] == "01"


def test_neighbor_lte_itbbu():
    row = {"源ENBCUCPFunction标识": "542329", "源小区标识": "1",
           "目标ENBCUCPFunction标识": "53194", "目标小区标识": "142",
           "邻接小区所在的移动国家码": "460", "邻接小区所在的移动网络码": "01"}
    out = neighbor_key_resolver.resolve_neighbor_keys("EUtranRelationFDDLTE", row)
    assert out["source"]["lte_key"] == ("542329", "1")
    assert out["target"]["lte_key"] == ("53194", "142")
    assert out["target"]["mnc"] == "01"


def test_neighbor_lte_sdr():
    row = {"源小区所在的eNodeB标识": "541028", "小区标识": "16",
           "邻接小区所在的eNodeB标识": "541341", "邻接小区标识": "16",
           "邻接小区所在的移动国家码": "460", "邻接小区所在的移动网络码": "11"}
    out = neighbor_key_resolver.resolve_neighbor_keys("EUtranRelation", row)
    assert out["source"]["lte_key"] == ("541028", "16")
    assert out["target"]["lte_key"] == ("541341", "16")


def test_unknown_sheet_returns_none():
    assert neighbor_key_resolver.resolve_neighbor_keys("HideEnum", {}) is None


def test_resolve_nr_keeps_plmn_operator(assistant_db):
    """NR共享小区按PLMN分支解析，联通460-01不能落到电信460-11工参。"""
    from app.models.database import Sector, Site
    from app.services.assistant.identity import workparams_index

    db = assistant_db["session"]()
    site = Site(workbook_id="wb-plmn", user_id=1, city="韶关", operator="电信",
                site_id="7905883", name="共享小区基站", longitude=114.0, latitude=23.0,
                network_type="NR")
    db.add(site)
    db.commit()
    db.add_all([
        Sector(workbook_id="wb-plmn", user_id=1, city="韶关", operator="电信",
               site_id_fk=site.id, sector_id="7905883_1", name="电信小区1",
               mcc="460", mnc="11", pci=101, longitude=114.0, latitude=23.0),
        Sector(workbook_id="wb-plmn", user_id=1, city="韶关", operator="电信",
               site_id_fk=site.id, sector_id="7905883_1", name="联通小区1",
               mcc="460", mnc="01", pci=201, longitude=114.0, latitude=23.0),
    ])
    db.commit()
    db.close()

    index = workparams_index.WorkparamsIndex("韶关", "电信")
    assert index.resolve_nr("460", "11", "7905883", "1")["cell_name"] == "电信小区1"
    assert index.resolve_nr("460", "01", "7905883", "1")["cell_name"] == "联通小区1"
    assert index.resolve_nr("460", "1", "7905883", "1")["cell_name"] == "联通小区1"


def test_param_network_infer_sdr_by_cell_id_column():
    """SDR sheet 名不含 LTE 关键词时，按「小区标识」列仍走 LTE 主键。"""
    row = {"网元ID": "541028", "小区标识": "16", "网元类型": "SDR"}
    assert param_key_resolver.infer_param_network(row, "NR") == "LTE"
    row_network = param_key_resolver.infer_param_network(row, "NR")
    out = param_key_resolver.resolve_param_key(row, row_network)
    assert out["valid"]
    assert out["lte_key"] == ("541028", "16")
    # NR 参数表无独立小区标识列：保持 sheet 推断的制式
    nr_row = {"PLMN标识列表": "460-11", "LDN": "GNBCUCPFunction=460-11_7905611,NRCellCU=3"}
    assert param_key_resolver.infer_param_network(nr_row, "NR") == "NR"
