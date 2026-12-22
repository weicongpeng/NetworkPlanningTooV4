"""地图 Web 服务多厂商适配与自动降级。

对外统一返回 GCJ02 坐标与既有响应结构；按厂商优先级顺序调用，额度超限、
鉴权失败或网络异常时自动切到下一家，保证地点搜索 / IP 定位 / 路径规划可用。
"""
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, List, Tuple

import httpx

from app.core.config import settings
from app.utils.coordinate_transformer import CoordinateTransformer

AMAP_PLACE_API = "https://restapi.amap.com/v3/place/text"
AMAP_IP_API = "https://restapi.amap.com/v3/ip"
AMAP_DIRECTION_API = "https://restapi.amap.com/v3/direction"
BAIDU_PLACE_API = "https://api.map.baidu.com/place/v2/suggestion"
BAIDU_IP_API = "https://api.map.baidu.com/location/ip"
BAIDU_DIRECTION_API = "https://api.map.baidu.com/direction/v2"
TENCENT_PLACE_API = "https://apis.map.qq.com/ws/place/v1/search"
TENCENT_IP_API = "https://apis.map.qq.com/ws/location/v1/ip"
TENCENT_DIRECTION_API = "https://apis.map.qq.com/ws/direction/v1"

MODE_MAP = {"drive": "driving", "walk": "walking", "bicycling": "bicycling"}

# 腾讯 status：0 正常；110/111/112/113 鉴权、120/121 每秒/每日额度、190/199 Key 无效或未开通
TENCENT_FAILURE_CODES = {110, 111, 112, 113, 120, 121, 190, 199}

Provider = Callable[[httpx.AsyncClient], Awaitable["_Outcome"]]


@dataclass
class _Outcome:
    ok: bool
    data: Any = None
    error: str = ""


async def _get(client: httpx.AsyncClient, url: str, params: dict) -> dict:
    resp = await client.get(url, params=params)
    resp.raise_for_status()
    return resp.json()


async def _with_fallback(label: str, providers: List[Tuple[str, Provider]]) -> _Outcome:
    """按序调用厂商；任一成功即返回，全部失败时汇总各家错误。"""
    errors: List[str] = []
    async with httpx.AsyncClient(timeout=12.0) as client:
        for name, call in providers:
            try:
                outcome = await call(client)
            except Exception as exc:
                errors.append(f"{name}: {exc}")
                continue
            if outcome.ok:
                return outcome
            errors.append(f"{name}: {outcome.error}")
    return _Outcome(False, error=f"{label}全部厂商失败: " + " | ".join(errors))


def _response(outcome: _Outcome) -> dict:
    if outcome.ok:
        return {"success": True, "data": outcome.data}
    return {"success": False, "error": outcome.error}


def _place_item(name: str, address: str, district: str, location: str, uid: str) -> dict:
    return {
        "name": name, "address": address, "district": district,
        "location": location, "uid": uid,
    }


def _ip_item(lat: float, lng: float, accuracy: str, city: str, province: str) -> dict:
    return {
        "lat": lat, "lng": lng, "accuracy": accuracy,
        "source": "ip", "city": city, "province": province,
    }


# ---------- 地点搜索（统一 GCJ02） ----------

async def _baidu_place(client: httpx.AsyncClient, keyword: str, region: str) -> _Outcome:
    data = await _get(client, BAIDU_PLACE_API, {
        "query": keyword, "region": region or "全国", "output": "json", "ak": settings.BAIDU_SERVER_AK,
    })
    if data.get("status") != 0:
        return _Outcome(False, error=f"status={data.get('status')} {data.get('message', '')}")
    items = []
    for item in data.get("result") or []:
        loc = item.get("location") or {}
        try:
            lat, lng = CoordinateTransformer.bd09_to_gcj02(float(loc["lat"]), float(loc["lng"]))
        except (KeyError, TypeError, ValueError):
            continue
        district = "".join(filter(None, [
            item.get("province", ""), item.get("city", ""), item.get("district", ""),
        ]))
        items.append(_place_item(item.get("name", ""), item.get("address", ""),
                                 district, f"{lng},{lat}", item.get("uid", "")))
    return _Outcome(True, items)


async def _tencent_place(client: httpx.AsyncClient, keyword: str, region: str) -> _Outcome:
    data = await _get(client, TENCENT_PLACE_API, {
        "boundary": f"region({region or '全国'})", "keyword": keyword,
        "page_size": 20, "page_index": 1, "key": settings.TENCENT_API_KEY,
    })
    status = data.get("status")
    if status != 0:
        tag = "额度/鉴权" if status in TENCENT_FAILURE_CODES else "参数"
        return _Outcome(False, error=f"{tag} status={status} {data.get('message', '')}")
    rows = data.get("data") or (data.get("result") or {}).get("data") or []
    items = []
    for item in rows:
        loc = item.get("location") or {}
        try:
            lng, lat = float(loc["lng"]), float(loc["lat"])
        except (KeyError, TypeError, ValueError):
            continue
        ad = item.get("ad_info") or {}
        district = "".join(filter(None, [
            ad.get("province", ""), ad.get("city", ""), ad.get("district", ""),
        ]))
        items.append(_place_item(item.get("title", ""), item.get("address", ""),
                                 district, f"{lng},{lat}", item.get("id", "")))
    return _Outcome(True, items)


async def _amap_place(client: httpx.AsyncClient, keyword: str, region: str) -> _Outcome:
    data = await _get(client, AMAP_PLACE_API, {
        "key": settings.AMAP_API_KEY, "keywords": keyword,
        "city": "" if region == "全国" else region, "offset": 20,
    })
    if data.get("status") != "1":
        return _Outcome(False, error=f"{data.get('info', '')} code={data.get('infocode', '')}")
    items = []
    for item in data.get("pois") or []:
        loc = item.get("location") or ""
        if "," not in loc:
            continue
        district = "".join(filter(None, [
            item.get("provincename", ""), item.get("cityname", ""), item.get("adname", ""),
        ]))
        items.append(_place_item(item.get("name", ""), item.get("address", ""),
                                 district, loc, item.get("id", "")))
    return _Outcome(True, items)


async def search_place(keyword: str, region: str = "全国") -> dict:
    """地点搜索：百度 → 腾讯 → 高德，结果统一为 GCJ02。"""
    if not keyword.strip():
        return {"success": True, "data": []}
    word = keyword.strip()
    outcome = await _with_fallback("地点搜索", [
        ("百度", lambda c: _baidu_place(c, word, region)),
        ("腾讯", lambda c: _tencent_place(c, word, region)),
        ("高德", lambda c: _amap_place(c, word, region)),
    ])
    return _response(outcome)


# ---------- IP 定位（统一 GCJ02） ----------

def _amap_accuracy(rectangle: str) -> str:
    parts = rectangle.split(",")
    if len(parts) != 4:
        return "unknown"
    min_lng, min_lat, max_lng, max_lat = map(float, parts)
    return f"{int(max(abs(max_lng - min_lng) * 111000, abs(max_lat - min_lat) * 111000))}m"


async def _amap_ip(client: httpx.AsyncClient) -> _Outcome:
    data = await _get(client, AMAP_IP_API, {"key": settings.AMAP_API_KEY})
    if data.get("status") != "1":
        return _Outcome(False, error=f"{data.get('info', '')} code={data.get('infocode', '')}")
    location = data.get("location", "")
    if "," not in location:
        return _Outcome(False, error="未返回坐标")
    lng, lat = location.split(",", 1)
    return _Outcome(True, _ip_item(float(lat), float(lng),
                                   _amap_accuracy(data.get("rectangle", "")),
                                   data.get("city", ""), data.get("province", "")))


async def _tencent_ip(client: httpx.AsyncClient) -> _Outcome:
    data = await _get(client, TENCENT_IP_API, {"key": settings.TENCENT_API_KEY})
    status = data.get("status")
    if status != 0:
        tag = "额度/鉴权" if status in TENCENT_FAILURE_CODES else "参数"
        return _Outcome(False, error=f"{tag} status={status} {data.get('message', '')}")
    loc = (data.get("result") or {}).get("location") or {}
    try:
        lat, lng = float(loc["lat"]), float(loc["lng"])
    except (KeyError, TypeError, ValueError):
        return _Outcome(False, error="未返回坐标")
    ad = (data.get("result") or {}).get("ad_info") or {}
    return _Outcome(True, _ip_item(lat, lng, "5000m", ad.get("city", ""), ad.get("province", "")))


async def _baidu_ip(client: httpx.AsyncClient) -> _Outcome:
    data = await _get(client, BAIDU_IP_API, {
        "ak": settings.BAIDU_SERVER_AK, "coor": "bd09ll",
    })
    if data.get("status") != 0:
        return _Outcome(False, error=f"status={data.get('status')} {data.get('message', '')}")
    content = data.get("content") or {}
    point = content.get("point") or {}
    try:
        lat, lng = CoordinateTransformer.bd09_to_gcj02(float(point["y"]), float(point["x"]))
    except (KeyError, TypeError, ValueError):
        return _Outcome(False, error="未返回坐标")
    detail = content.get("address_detail") or {}
    return _Outcome(True, _ip_item(lat, lng, "5000m",
                                   detail.get("city", ""), detail.get("province", "")))


async def ip_location() -> dict:
    """IP 定位：高德 → 腾讯 → 百度。"""
    outcome = await _with_fallback("IP定位", [
        ("高德", _amap_ip), ("腾讯", _tencent_ip), ("百度", _baidu_ip),
    ])
    return _response(outcome)


# ---------- 路径规划（统一为高德 route 结构，兼容既有客户端） ----------

def _lnglat_to_lat(lnglat: str) -> Tuple[float, float]:
    lng, lat = lnglat.split(",", 1)
    return float(lat), float(lng)


def _amap_polyline(points: List[Tuple[float, float]]) -> str:
    return ";".join(f"{lng},{lat}" for lat, lng in points)


def _decode_tencent_polyline(values: List[Any]) -> List[Tuple[float, float]]:
    """腾讯 polyline：首点为绝对 (lat,lng)，后续为 1e-6 度前向差分。"""
    points: List[Tuple[float, float]] = []
    for i in range(0, len(values) - 1, 2):
        if i == 0:
            points.append((float(values[0]), float(values[1])))
        else:
            lat, lng = points[-1]
            points.append((lat + float(values[i]) / 1e6, lng + float(values[i + 1]) / 1e6))
    return points


def _tencent_path(route: dict) -> dict:
    points = _decode_tencent_polyline(route.get("polyline") or [])
    steps = []
    for step in route.get("steps") or []:
        idx = step.get("polyline_idx") or []
        if len(idx) < 2:
            continue
        steps.append({
            "instruction": step.get("instruction", ""),
            "polyline": _amap_polyline(points[idx[0]:idx[1] + 1]),
            "distance": step.get("distance", 0),
            "duration": float(step.get("duration", 0)) * 60,
            "road": step.get("road_name", ""),
        })
    return {
        "distance": route.get("distance", 0),
        "duration": float(route.get("duration", 0)) * 60,
        "steps": steps,
    }


def _baidu_polyline(path: str) -> str:
    """百度 BD09 "lat,lng;..." → 高德 GCJ02 "lng,lat;..."。"""
    parts = []
    for seg in path.split(";"):
        if "," not in seg:
            continue
        lat, lng = seg.split(",", 1)
        try:
            g_lat, g_lng = CoordinateTransformer.bd09_to_gcj02(float(lat), float(lng))
        except ValueError:
            continue
        parts.append(f"{g_lng},{g_lat}")
    return ";".join(parts)


def _baidu_path(route: dict) -> dict:
    steps = []
    for step in route.get("steps") or []:
        steps.append({
            "instruction": step.get("instruction", ""),
            "polyline": _baidu_polyline(step.get("path", "")),
            "distance": step.get("distance", 0),
            "duration": float(step.get("duration", 0)) * 60,
            "road": step.get("road", ""),
        })
    return {
        "distance": route.get("distance", 0),
        "duration": float(route.get("duration", 0)) * 60,
        "steps": steps,
    }


async def _amap_direction(client: httpx.AsyncClient, origin: str, destination: str, mode: str) -> _Outcome:
    api_mode = MODE_MAP.get(mode, "driving")
    params = {
        "key": settings.AMAP_API_KEY, "origin": origin, "destination": destination,
    }
    if api_mode == "driving":
        params["strategy"] = "0"
    data = await _get(client, f"{AMAP_DIRECTION_API}/{api_mode}", params)
    if data.get("status") == "1":
        return _Outcome(True, data.get("route", {}))
    if data.get("errcode") == 0:
        return _Outcome(True, data.get("data", {}))
    return _Outcome(False, error=f"{data.get('info', data.get('errmsg', ''))} "
                                 f"code={data.get('infocode', data.get('errcode', ''))}")


async def _tencent_direction(client: httpx.AsyncClient, origin: str, destination: str, mode: str) -> _Outcome:
    api_mode = MODE_MAP.get(mode, "driving")
    o_lat, o_lng = _lnglat_to_lat(origin)
    d_lat, d_lng = _lnglat_to_lat(destination)
    data = await _get(client, f"{TENCENT_DIRECTION_API}/{api_mode}", {
        "from": f"{o_lat},{o_lng}", "to": f"{d_lat},{d_lng}", "key": settings.TENCENT_API_KEY,
    })
    status = data.get("status")
    if status != 0:
        tag = "额度/鉴权" if status in TENCENT_FAILURE_CODES else "参数"
        return _Outcome(False, error=f"{tag} status={status} {data.get('message', '')}")
    routes = (data.get("result") or {}).get("routes") or []
    if not routes:
        return _Outcome(False, error="无可用路线")
    return _Outcome(True, {"paths": [_tencent_path(route) for route in routes]})


async def _baidu_direction(client: httpx.AsyncClient, origin: str, destination: str, mode: str) -> _Outcome:
    api_mode = MODE_MAP.get(mode, "driving")
    o_lat, o_lng = _lnglat_to_lat(origin)
    d_lat, d_lng = _lnglat_to_lat(destination)
    o_bd_lat, o_bd_lng = CoordinateTransformer.gcj02_to_bd09(o_lat, o_lng)
    d_bd_lat, d_bd_lng = CoordinateTransformer.gcj02_to_bd09(d_lat, d_lng)
    data = await _get(client, f"{BAIDU_DIRECTION_API}/{api_mode}", {
        "origin": f"{o_bd_lat},{o_bd_lng}", "destination": f"{d_bd_lat},{d_bd_lng}",
        "ak": settings.BAIDU_SERVER_AK,
    })
    if data.get("status") != 0:
        return _Outcome(False, error=f"status={data.get('status')} {data.get('message', '')}")
    routes = (data.get("result") or {}).get("routes") or []
    if not routes:
        return _Outcome(False, error="无可用路线")
    return _Outcome(True, {"paths": [_baidu_path(route) for route in routes]})


async def direction(origin: str, destination: str, mode: str = "drive") -> dict:
    """路径规划：高德 → 腾讯 → 百度，返回兼容高德的 route 结构。"""
    outcome = await _with_fallback("路径规划", [
        ("高德", lambda c: _amap_direction(c, origin, destination, mode)),
        ("腾讯", lambda c: _tencent_direction(c, origin, destination, mode)),
        ("百度", lambda c: _baidu_direction(c, origin, destination, mode)),
    ])
    return _response(outcome)
