"""地图 Web 服务多厂商自动降级：错误码触发、结果归一、响应结构兼容。"""
import pytest

from app.services import map_webservice as mw
from app.utils.coordinate_transformer import CoordinateTransformer as CT


@pytest.mark.asyncio
async def test_place_search_falls_back_from_baidu_quota_error_to_tencent(monkeypatch):
    calls = []

    async def fake_get(client, url, params):
        calls.append(url)
        if url == mw.BAIDU_PLACE_API:
            return {"status": 240, "message": "APP 服务被禁用"}
        return {
            "status": 0,
            "data": [{
                "id": "p1", "title": "颐和园", "address": "海淀区",
                "location": {"lat": 39.9999, "lng": 116.2755},
                "ad_info": {"province": "北京市", "city": "北京市", "district": "海淀区"},
            }],
        }

    monkeypatch.setattr(mw, "_get", fake_get)
    result = await mw.search_place("颐和园", "北京")

    assert result["success"] is True
    assert calls == [mw.BAIDU_PLACE_API, mw.TENCENT_PLACE_API]
    assert result["data"][0]["name"] == "颐和园"
    assert result["data"][0]["location"] == "116.2755,39.9999"


@pytest.mark.asyncio
async def test_place_search_converts_baidu_bd09_to_gcj02(monkeypatch):
    async def fake_get(client, url, params):
        return {
            "status": 0,
            "result": [{
                "name": "天安门", "address": "东城区",
                "province": "北京市", "city": "北京市", "district": "东城区",
                "location": {"lat": 39.908, "lng": 116.397}, "uid": "u1",
            }],
        }

    monkeypatch.setattr(mw, "_get", fake_get)
    result = await mw.search_place("天安门")
    expected_lat, expected_lng = CT.bd09_to_gcj02(39.908, 116.397)

    assert result["success"] is True
    assert result["data"][0]["location"] == f"{expected_lng},{expected_lat}"


@pytest.mark.asyncio
async def test_ip_location_falls_back_from_amap_key_error_to_tencent(monkeypatch):
    calls = []

    async def fake_get(client, url, params):
        calls.append(url)
        if url == mw.AMAP_IP_API:
            return {"status": "0", "info": "INVALID_USER_KEY", "infocode": "10001"}
        return {
            "status": 0,
            "result": {
                "location": {"lat": 39.9, "lng": 116.4},
                "ad_info": {"province": "北京市", "city": "北京市"},
            },
        }

    monkeypatch.setattr(mw, "_get", fake_get)
    result = await mw.ip_location()

    assert result["success"] is True
    assert calls == [mw.AMAP_IP_API, mw.TENCENT_IP_API]
    assert result["data"] == {
        "lat": 39.9, "lng": 116.4, "accuracy": "5000m",
        "source": "ip", "city": "北京市", "province": "北京市",
    }


@pytest.mark.asyncio
async def test_direction_falls_back_to_tencent_and_keeps_amap_route_shape(monkeypatch):
    async def fake_get(client, url, params):
        if url.startswith(mw.AMAP_DIRECTION_API):
            return {"status": "0", "info": "DAILY_LIMIT", "infocode": "10004"}
        return {
            "status": 0,
            "result": {"routes": [{
                "distance": 1000, "duration": 3,
                "polyline": [39.9, 116.4, -20, -697],
                "steps": [{
                    "instruction": "向东直行", "road_name": "长安街",
                    "polyline_idx": [0, 3], "distance": 1000, "duration": 3,
                }],
            }]},
        }

    monkeypatch.setattr(mw, "_get", fake_get)
    result = await mw.direction("116.4,39.9", "116.407,39.9", "drive")
    path = result["data"]["paths"][0]

    assert result["success"] is True
    assert set(path) == {"distance", "duration", "steps"}
    assert path["duration"] == 180
    assert path["steps"][0]["polyline"] == "116.4,39.9;116.399303,39.89998"
    assert path["steps"][0]["road"] == "长安街"


@pytest.mark.asyncio
async def test_direction_falls_back_to_baidu_converts_bd09_polyline(monkeypatch):
    async def fake_get(client, url, params):
        if url.startswith(mw.AMAP_DIRECTION_API):
            return {"status": "0", "info": "INVALID_USER_KEY", "infocode": "10001"}
        if url.startswith(mw.TENCENT_DIRECTION_API):
            return {"status": 121, "message": "daily quota exceeded"}
        return {
            "status": 0,
            "result": {"routes": [{
                "distance": 500, "duration": 2,
                "steps": [{"instruction": "直行", "path": "39.908,116.397;39.909,116.398",
                           "distance": 500, "duration": 2, "road": "东长安街"}],
            }]},
        }

    monkeypatch.setattr(mw, "_get", fake_get)
    result = await mw.direction("116.4,39.9", "116.41,39.9")
    polyline = result["data"]["paths"][0]["steps"][0]["polyline"]
    first_lng, first_lat = polyline.split(";")[0].split(",")
    expected_lat, expected_lng = CT.bd09_to_gcj02(39.908, 116.397)

    assert result["success"] is True
    assert (float(first_lat), float(first_lng)) == pytest.approx((expected_lat, expected_lng))


@pytest.mark.asyncio
async def test_all_providers_fail_reports_every_vendor(monkeypatch):
    async def fake_get(client, url, params):
        if url == mw.BAIDU_PLACE_API:
            return {"status": 240, "message": "disabled"}
        if url == mw.TENCENT_PLACE_API:
            return {"status": 121, "message": "daily quota exceeded"}
        return {"status": "0", "info": "INVALID_USER_KEY", "infocode": "10001"}

    monkeypatch.setattr(mw, "_get", fake_get)
    result = await mw.search_place("测试")

    assert result["success"] is False
    for name in ("百度", "腾讯", "高德"):
        assert name in result["error"]


def test_decode_tencent_polyline_from_official_example():
    points = mw._decode_tencent_polyline([50.243916, 127.496637, -345, -1828, 19867, -26154])
    assert points[0] == (50.243916, 127.496637)
    assert points[1] == pytest.approx((50.243571, 127.494809))
    assert points[2] == pytest.approx((50.263438, 127.468655))
