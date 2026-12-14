"""
图层编辑服务测试（新建空 TAB 图层 + 整层保存重写）

依赖 geopandas/pyogrio（GDAL 绑定），缺失时自动 skip。
"""
import json
from pathlib import Path

import pytest

pytest.importorskip("geopandas")
pytest.importorskip("pyogrio")

from app.core.config import settings  # noqa: E402
from app.services import layer_edit_service  # noqa: E402
from app.services.mapinfo_service import get_layer_data  # noqa: E402


@pytest.fixture
def temp_data_dir(tmp_path: Path, monkeypatch):
    """把 DATA_DIR/UPLOAD_DIR 重定向到临时目录，避免污染真实数据。"""
    data_dir = tmp_path / "data"
    upload_dir = tmp_path / "uploads"
    data_dir.mkdir(parents=True, exist_ok=True)
    upload_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(settings, "DATA_DIR", data_dir)
    monkeypatch.setattr(settings, "UPLOAD_DIR", upload_dir)
    # data_service 单例在首次构造时缓存了 index.json 路径，测试中需重定向
    from app.services.data_service import data_service
    monkeypatch.setattr(data_service, "data_index_file", data_dir / "index.json")
    return data_dir


@pytest.mark.parametrize("geom,expected", [
    ("point", "point"),
    ("line", "line"),
    ("polygon", "polygon"),
])
def test_create_empty_tab_layer(temp_data_dir, geom, expected):
    """三种几何类型建空层：配套文件齐全、layers.json/index 正确、可解析 0 要素。"""
    result = layer_edit_service.create_empty_tab_layer(f"测试_{geom}", geom, user_id=1)

    data_dir = temp_data_dir / result["data_id"]
    tab_path = data_dir / f"{result['name']}.tab"

    # 配套文件齐全
    assert tab_path.exists()
    assert tab_path.with_suffix(".dat").exists()
    assert (data_dir / "layers.json").exists()

    # layers.json 条目
    layers = json.loads((data_dir / "layers.json").read_text(encoding="utf-8"))
    assert len(layers) == 1
    entry = layers[0]
    assert entry["type"] == expected
    assert entry["feature_count"] == 0
    assert entry["id"] == result["layer_id"]
    assert entry["metadata"]["source_file"].endswith(".tab")

    # index.json 注册
    index = json.loads((temp_data_dir / "index.json").read_text(encoding="utf-8"))
    idx = index[result["data_id"]]
    assert idx["type"] == "map"
    assert idx["subType"] == "mapinfo"
    assert idx["status"] == "ready"
    assert idx["metadata"]["layerCount"] == 1

    # 通过图层数据端点链路读回：0 要素
    gj = get_layer_data(result["data_id"], result["layer_id"], data_dir)
    assert gj is not None
    assert gj.get("type") == "FeatureCollection"
    assert len(gj.get("features", [])) == 0


def test_create_invalid_geometry_raises(temp_data_dir):
    """不支持的几何类型应抛 ValueError。"""
    with pytest.raises(ValueError):
        layer_edit_service.create_empty_tab_layer("bad", "sphere")


def test_create_sanitizes_filename(temp_data_dir):
    """文件名非法字符被清洗，落盘文件不包含非法字符。"""
    result = layer_edit_service.create_empty_tab_layer('a/b:c?d*e"f', "point", user_id=1)
    data_dir = temp_data_dir / result["data_id"]
    tabs = list(data_dir.glob("*.tab"))
    assert len(tabs) == 1
    name = tabs[0].stem
    for ch in '/\\:?*"<>|':
        assert ch not in name


def _fc(features):
    return {"type": "FeatureCollection", "features": features}


def _point(lng, lat, name=None):
    props = {}
    if name is not None:
        props["name"] = name
    return {"type": "Feature", "properties": props,
            "geometry": {"type": "Point", "coordinates": [lng, lat]}}


def test_save_point_roundtrip_and_coord_transform(temp_data_dir):
    """保存后文件内为 WGS84，读回（get_layer_data）为 GCJ02，中文属性保留、内部字段剔除。"""
    from app.utils.coordinate_transformer import CoordinateTransformer
    from app.services.layer_edit_service import save_layer_geojson, _read_tab_gdf

    r = layer_edit_service.create_empty_tab_layer("保存测试", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    tab = temp_data_dir / did / f"{r['name']}.tab"

    gcj = [(116.40, 39.90), (121.47, 31.23)]
    feats = []
    for i, (lng, lat) in enumerate(gcj):
        f = _point(lng, lat, name=f"点{i}")
        f["properties"]["_editId"] = f"e{i}"
        f["properties"]["_style"] = {"markerColor": "#fff"}
        feats.append(f)

    res = layer_edit_service.save_layer_geojson(did, lid, _fc(feats), user_id=1)
    assert res["feature_count"] == 2

    # 文件内坐标应为 WGS84（GCJ02 逆转换）
    gdf = _read_tab_gdf(tab)
    _, exp_lng = CoordinateTransformer.gcj02_to_wgs84(gcj[0][1], gcj[0][0])
    assert abs(gdf.geometry.iloc[0].x - exp_lng) < 1e-6
    # 中文属性保留
    assert gdf.iloc[0]["name"] == "点0"
    # 内部字段不落盘
    assert "_editId" not in gdf.columns and "_style" not in gdf.columns

    # 读回（下发链路）坐标 ≈ 原始 GCJ02（逆转换精度内，约数米）
    gj = get_layer_data(did, lid, temp_data_dir / did)
    back_lng = gj["features"][0]["geometry"]["coordinates"][0]
    assert abs(back_lng - gcj[0][0]) < 2e-5
    assert gj["features"][0]["properties"]["name"] == "点0"


def test_save_delete_all_then_rewrite(temp_data_dir):
    """删空后保存：0 要素可读、类型保留；再写回要素正常。"""
    from app.services.layer_edit_service import save_layer_geojson, _read_tab_gdf

    r = layer_edit_service.create_empty_tab_layer("删空测试", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    tab = temp_data_dir / did / f"{r['name']}.tab"

    save_layer_geojson(did, lid, _fc([_point(116.4, 39.9, "a"), _point(116.5, 39.9, "b")]), user_id=1)
    assert len(_read_tab_gdf(tab)) == 2

    # 删空
    save_layer_geojson(did, lid, _fc([]), user_id=1)
    assert len(_read_tab_gdf(tab)) == 0
    gj = get_layer_data(did, lid, temp_data_dir / did)
    assert len(gj["features"]) == 0
    entry = json.loads((temp_data_dir / did / "layers.json").read_text("utf-8"))[0]
    assert entry["type"] == "point" and entry["feature_count"] == 0

    # 再写回
    save_layer_geojson(did, lid, _fc([_point(116.4, 39.9, "c")]), user_id=1)
    assert len(_read_tab_gdf(tab)) == 1


def test_save_extends_schema_for_new_scalar_keys(temp_data_dir):
    """粘贴跨源要素（如基站）携带的新标量属性键自动扩展进 schema；
    内部字段（下划线开头）与绘制样式键仍不落盘。"""
    from app.services.layer_edit_service import save_layer_geojson, _read_tab_gdf

    r = layer_edit_service.create_empty_tab_layer("schema测试", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    tab = temp_data_dir / did / f"{r['name']}.tab"

    f = _point(116.4, 39.9)
    f["properties"]["pci"] = 123          # 粘贴基站带来的新标量属性 → 扩展列
    f["properties"]["azimuth"] = 30.5
    f["properties"]["_internal"] = "不应出现"   # 内部字段
    f["properties"]["markerColor"] = "#ff0000"  # 绘制样式键 → 不扩展
    save_layer_geojson(did, lid, _fc([f]), user_id=1)
    gdf = _read_tab_gdf(tab)
    assert "pci" in gdf.columns
    assert "azimuth" in gdf.columns
    assert "_internal" not in gdf.columns
    assert "markerColor" not in gdf.columns
    assert "name" in gdf.columns


def test_saved_chinese_columns_read_back_intact(temp_data_dir):
    """保存后经下发链路（get_layer_data）读回：中文字段名不得是二次转码的乱码。

    回归：读取侧若先强制 encoding='gbk'，本工具写出的 TAB（GBK 字节 + 声明
    WindowsSimpChinese）会被二次转码，"面积km2" 变成 "闈㈢Нkm2"——本机与同组
    用户看到的都是乱码列名。
    """
    r = layer_edit_service.create_empty_tab_layer("中文列测试", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    data_dir = temp_data_dir / did

    get_layer_data(did, lid, data_dir)  # 先建缓存，模拟"改动前已被别人读过"
    f = _point(116.4, 39.9)
    f["properties"].update({"名称": "站点A", "面积km2": 1.25})
    layer_edit_service.save_layer_geojson(did, lid, _fc([f]), user_id=1)

    back = get_layer_data(did, lid, data_dir)
    props = back["features"][0]["properties"]
    assert "面积km2" in props and "名称" in props
    assert not any("闈" in k or "�" in k for k in props)


def test_save_drops_legacy_columns(temp_data_dir):
    """drop_fields 整列删除：历史无单位列（面积/长度）被移除，带单位列（面积km2）落盘，
    且被删列即使仍出现在要素属性里也不会复活。"""
    from app.services.layer_edit_service import save_layer_geojson, _read_tab_gdf

    r = layer_edit_service.create_empty_tab_layer("删列测试", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    tab = temp_data_dir / did / f"{r['name']}.tab"

    # 第一次：旧版口径写入无单位列
    f1 = _point(116.4, 39.9)
    f1["properties"].update({"面积": 1.5, "长度": 2.5})
    save_layer_geojson(did, lid, _fc([f1]), user_id=1)
    assert {"面积", "长度"} <= set(_read_tab_gdf(tab).columns)

    # 第二次：删除旧列，写带单位列（属性里仍残留旧键，模拟前端未清理干净）
    f2 = _point(116.4, 39.9)
    f2["properties"].update({"面积": 1.5, "长度": 2.5, "面积km2": 1.5, "长度m": 2.5})
    save_layer_geojson(did, lid, _fc([f2]), user_id=1, drop_fields=["面积", "长度"])

    cols = set(_read_tab_gdf(tab).columns)
    assert "面积km2" in cols and "长度m" in cols
    assert "面积" not in cols and "长度" not in cols


def test_save_rejects_non_tab(temp_data_dir):
    """源文件非 .tab（MIF/KML）时保存应抛错。"""
    r = layer_edit_service.create_empty_tab_layer("非tab测试", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    # 篡改为 .mif 源
    lj_path = temp_data_dir / did / "layers.json"
    layers = json.loads(lj_path.read_text("utf-8"))
    layers[0]["metadata"]["source_file"] = str(temp_data_dir / did / "fake.mif")
    lj_path.write_text(json.dumps(layers, ensure_ascii=False), encoding="utf-8")

    with pytest.raises(ValueError):
        layer_edit_service.save_layer_geojson(did, lid, _fc([_point(1, 2)]), user_id=1)


def test_mixed_layer_save_point_line_polygon(temp_data_dir):
    """混合图层（默认 mixed）可同时写入点/线/面，读回三类型，layers.json 类型保持 mixed。"""
    from app.services.layer_edit_service import save_layer_geojson, _read_tab_gdf

    r = layer_edit_service.create_empty_tab_layer("混合", user_id=1)  # 不传几何 → mixed
    assert r["name"] == "混合"
    did, lid = r["data_id"], r["layer_id"]
    tab = temp_data_dir / did / f"{r['name']}.tab"
    entry = json.loads((temp_data_dir / did / "layers.json").read_text("utf-8"))[0]
    assert entry["type"] == "mixed"

    feats = [
        {"type": "Feature", "properties": {"name": "点"},
         "geometry": {"type": "Point", "coordinates": [116.4, 39.9]}},
        {"type": "Feature", "properties": {"name": "线"},
         "geometry": {"type": "LineString", "coordinates": [[116.4, 39.9], [116.41, 39.91]]}},
        {"type": "Feature", "properties": {"name": "面"},
         "geometry": {"type": "Polygon",
                      "coordinates": [[[116.4, 39.9], [116.41, 39.9], [116.41, 39.91], [116.4, 39.9]]]}},
    ]
    res = save_layer_geojson(did, lid, {"type": "FeatureCollection", "features": feats}, user_id=1)
    assert res["feature_count"] == 3

    gdf = _read_tab_gdf(tab)
    assert sorted(set(gdf.geom_type)) == ["LineString", "Point", "Polygon"]
    gj = get_layer_data(did, lid, temp_data_dir / did)
    assert sorted({f["geometry"]["type"] for f in gj["features"]}) == ["LineString", "Point", "Polygon"]
    # 类型仍为 mixed
    assert json.loads((temp_data_dir / did / "layers.json").read_text("utf-8"))[0]["type"] == "mixed"


def test_save_single_layer_upgrades_when_mixed_content(temp_data_dir):
    """单点图层写入线要素 → 自动升级为 mixed，避免写 Point 图层报错。"""
    from app.services.layer_edit_service import save_layer_geojson, _read_tab_gdf

    r = layer_edit_service.create_empty_tab_layer("升级", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    tab = temp_data_dir / did / f"{r['name']}.tab"
    feats = [
        {"type": "Feature", "properties": {"name": "点"},
         "geometry": {"type": "Point", "coordinates": [116.4, 39.9]}},
        {"type": "Feature", "properties": {"name": "线"},
         "geometry": {"type": "LineString", "coordinates": [[116.4, 39.9], [116.41, 39.91]]}},
    ]
    save_layer_geojson(did, lid, {"type": "FeatureCollection", "features": feats}, user_id=1)
    gdf = _read_tab_gdf(tab)
    assert sorted(set(gdf.geom_type)) == ["LineString", "Point"]
    entry = json.loads((temp_data_dir / did / "layers.json").read_text("utf-8"))[0]
    assert entry["type"] == "mixed"


def test_build_layer_zip_bundles_all_tab_files(temp_data_dir):
    """保存后能把 MapInfo 全套文件（.tab/.dat/.id/.map）打包 zip，供"另存为"下载。"""
    import io, zipfile
    from app.services.layer_edit_service import save_layer_geojson, build_layer_zip, _read_tab_gdf

    r = layer_edit_service.create_empty_tab_layer("打包", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    feats = [{"type": "Feature", "properties": {"name": "点"},
              "geometry": {"type": "Point", "coordinates": [116.4, 39.9]}}]
    save_layer_geojson(did, lid, {"type": "FeatureCollection", "features": feats}, user_id=1)

    data, filename = build_layer_zip(did, lid)
    assert filename.endswith(".tab.zip")
    with zipfile.ZipFile(io.BytesIO(data)) as zf:
        names = zf.namelist()
        # 4 个关联文件齐全
        assert any(n.endswith(".tab") for n in names)
        assert any(n.endswith(".dat") for n in names)
        assert any(n.endswith(".map") for n in names)
        assert any(n.endswith(".id") for n in names)


def test_empty_layer_has_default_attribute_column(temp_data_dir):
    """空图层必须带至少 1 个属性列（0 字段 .dat 无法被 MapInfo 驱动读回）。"""
    import geopandas as gpd
    result = layer_edit_service.create_empty_tab_layer("空层", "point", user_id=1)
    tab = temp_data_dir / result["data_id"] / f"{result['name']}.tab"
    gdf = gpd.read_file(tab, encoding="gbk")
    # 0 要素读回时 geopandas 不推断 geometry 列，但默认 name 属性列必须存在、行数为 0
    assert "name" in gdf.columns
    assert len(gdf) == 0


def test_save_resolves_foreign_source_path(temp_data_dir):
    """layers.json 记录的是另一台机器/旧数据根的绝对路径时，保存应回退到本机同名文件。

    回归点（用户报告）：桌面端共享模式/网页端保存图层报
    「图层源文件不存在: C:\\Users\\...\\NetworkPlanningTool\\data\\<id>\\xxx.tab」——
    图层文件随数据集同步到了当前数据目录，但 metadata.source_file 还是打包端的绝对路径。
    """
    from app.services.layer_edit_service import save_layer_geojson, build_layer_zip

    r = layer_edit_service.create_empty_tab_layer("跨端图层", "point", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    data_dir = temp_data_dir / did
    layers_file = data_dir / "layers.json"
    layers = json.loads(layers_file.read_text("utf-8"))
    layers[0]["metadata"]["source_file"] = (
        rf"C:\Users\old\AppData\Roaming\NetworkPlanningTool\data\{did}\\{r['name']}.tab"
    )
    layers_file.write_text(json.dumps(layers, ensure_ascii=False), encoding="utf-8")

    feats = [{"type": "Feature", "properties": {"name": "点"},
              "geometry": {"type": "Point", "coordinates": [116.4, 39.9]}}]
    save_layer_geojson(did, lid, _fc(feats), user_id=1)

    # 保存后路径自愈为本机真实路径
    healed = json.loads(layers_file.read_text("utf-8"))[0]
    assert healed["metadata"]["source_file"] == str(data_dir / f"{r['name']}.tab")
    # 下载打包同样不受影响
    data, _ = build_layer_zip(did, lid)
    assert data


def _line(lng, lat, name=None):
    props = {"name": name} if name is not None else {}
    return {"type": "Feature", "properties": props,
            "geometry": {"type": "LineString", "coordinates": [[lng, lat], [lng + 0.01, lat + 0.01]]}}


def test_cache_not_poisoned_when_source_rewritten_during_parse(temp_data_dir, monkeypatch):
    """解析期间源文件被保存改写（删除要素后 Ctrl+S 与预解析并发）：

    解析出的旧内容不得冒用新 mtime 写入缓存，否则删掉的要素随缓存"复活"且 mtime
    校验永远通过（用户报告：删完保存后刷新，要素又回来了）。
    """
    from app.services import mapinfo_service as ms
    from app.services.layer_edit_service import save_layer_geojson

    r = layer_edit_service.create_empty_tab_layer("并发保存", "line", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    data_dir = temp_data_dir / did
    save_layer_geojson(did, lid, _fc([_line(116.4, 39.9, "a"), _line(116.5, 39.9, "b")]), user_id=1)

    real_parse = ms.MapInfoParser.parse_file
    calls = {"n": 0}

    def parse_then_concurrent_save(path):
        layer = real_parse(path)  # 读的是旧内容
        if calls["n"] == 0:
            calls["n"] += 1
            # 模拟并发保存：删掉一条并写盘（mtime 变化）
            save_layer_geojson(did, lid, _fc([_line(116.4, 39.9, "a")]), user_id=1)
        return layer

    monkeypatch.setattr(ms.MapInfoParser, "parse_file", staticmethod(parse_then_concurrent_save))
    ms.clear_layer_cache(did)

    gj = ms.get_layer_data(did, lid, data_dir)
    names = [f["properties"]["name"] for f in gj["features"]]
    assert names == ["a"], "解析期间被改写后应丢弃旧结果重新解析"
    assert calls["n"] == 1, "只应重试一次"

    # 缓存时间戳 = 解析前采样且仍等于源文件 mtime；内存缓存内容与源文件一致
    marker = (ms.layer_cache_dir(data_dir) / f"{lid}.mtime").read_text().strip()
    assert marker == str((data_dir / f"{r['name']}.tab").stat().st_mtime)
    assert [f["properties"]["name"] for f in ms._layer_cache[f"{did}:{lid}"]["features"]] == ["a"]

    # 第二次请求命中缓存，仍是新内容
    monkeypatch.setattr(ms.MapInfoParser, "parse_file", staticmethod(real_parse))
    gj2 = ms.get_layer_data(did, lid, data_dir)
    assert [f["properties"]["name"] for f in gj2["features"]] == ["a"]


def test_cache_retries_exhausted_leaves_stale_marker_for_next_reparse(temp_data_dir, monkeypatch):
    """两次解析期间源文件都变化：结果按第二次解析前采样的 mtime 入缓存，
    该 mtime 与最终源文件不等 → 下次请求自动重解析，不会把过期内容固化。"""
    from app.services import mapinfo_service as ms
    from app.services.layer_edit_service import save_layer_geojson

    r = layer_edit_service.create_empty_tab_layer("连续改写", "line", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    data_dir = temp_data_dir / did
    save_layer_geojson(did, lid, _fc([_line(116.4, 39.9, "a")]), user_id=1)

    real_parse = ms.MapInfoParser.parse_file
    counter = {"n": 0}

    def parse_then_save(path):
        layer = real_parse(path)
        counter["n"] += 1
        save_layer_geojson(did, lid, _fc([_line(116.4, 39.9, f"v{counter['n']}")]), user_id=1)
        return layer

    monkeypatch.setattr(ms.MapInfoParser, "parse_file", staticmethod(parse_then_save))
    ms.clear_layer_cache(did)
    ms.get_layer_data(did, lid, data_dir)
    assert counter["n"] == 2

    marker = (ms.layer_cache_dir(data_dir) / f"{lid}.mtime").read_text().strip()
    assert marker != str((data_dir / f"{r['name']}.tab").stat().st_mtime)

    monkeypatch.setattr(ms.MapInfoParser, "parse_file", staticmethod(real_parse))
    gj = ms.get_layer_data(did, lid, data_dir)
    assert [f["properties"]["name"] for f in gj["features"]] == ["v2"]


def test_etag_follows_source_mtime_even_if_marker_unlink_fails(temp_data_dir, monkeypatch):
    """保存时 .mtime 标记因文件占用删不掉（Windows 并发读句柄）：

    ETag 必须跟源文件 mtime 走，否则浏览器带旧 ETag 请求被判 304，一直复用删改前的内容。
    """
    from app.services import mapinfo_service as ms
    from app.services.layer_edit_service import save_layer_geojson

    r = layer_edit_service.create_empty_tab_layer("标记残留", "line", user_id=1)
    did, lid = r["data_id"], r["layer_id"]
    data_dir = temp_data_dir / did
    save_layer_geojson(did, lid, _fc([_line(116.4, 39.9, "a"), _line(116.5, 39.9, "b")]), user_id=1)
    ms.get_layer_data(did, lid, data_dir)
    old_etag = ms.layer_version_etag(data_dir, lid)
    assert old_etag is not None

    real_unlink = Path.unlink

    def unlink_but_keep_marker(self, *args, **kwargs):
        if self.name.endswith(".mtime"):
            raise PermissionError(13, "simulated: file in use")
        return real_unlink(self, *args, **kwargs)

    monkeypatch.setattr(Path, "unlink", unlink_but_keep_marker)
    save_layer_geojson(did, lid, _fc([_line(116.4, 39.9, "a")]), user_id=1)
    monkeypatch.setattr(Path, "unlink", real_unlink)
    # 标记残留且仍是旧值；源文件已是新 mtime
    marker_file = ms.layer_cache_dir(data_dir) / f"{lid}.mtime"
    old_mtime = old_etag.strip('"').split("-")[-1]
    assert marker_file.exists() and marker_file.read_text().strip() == old_mtime
    assert str((data_dir / f"{r['name']}.tab").stat().st_mtime) != old_mtime

    new_etag = ms.layer_version_etag(data_dir, lid)
    assert new_etag != old_etag
    assert new_etag == f'"{lid}-{(data_dir / f"{r["name"]}.tab").stat().st_mtime}"'
    # 读取链路同样不认残留标记：按源文件重建，返回删减后的内容
    ms.clear_layer_cache(did)
    gz = ms.get_layer_data_gz_bytes(did, lid, data_dir)
    assert gz is not None
    gj = ms.get_layer_data(did, lid, data_dir)
    assert [f["properties"]["name"] for f in gj["features"]] == ["a"]
