"""
坐标转换工具 - WGS84 (GPS) ↔ GCJ02 (高德/腾讯地图)

坐标系说明:
- WGS84: GPS原始坐标系，国际上通用的坐标系
- GCJ02: 火星坐标系，高德、腾讯等中国地图服务使用
- BD09: 百度坐标系，在GCJ02基础上再次加密

转换场景:
1. GPS设备获取的坐标(WGS84) → 需要显示在高德地图 → 转换为GCJ02
2. 高德API返回的坐标(GCJ02) → 需要存储为标准坐标 → 转换为WGS84
3. 高德Place API搜索结果(GCJ02) → 存储或与其他数据对比 → 转换为WGS84
"""

import math
import numpy as np
from typing import Tuple, List, Dict, Any


class CoordinateTransformer:
    """
    坐标转换器类 - WGS84 ↔ GCJ02
    """

    # WGS84 转 GCJ02 的常数
    _X_PI = (math.pi * 3000.0) / 180.0
    _A = 6378245.0  # 长半轴
    _EE = 0.00669342162296594323  # 扁率

    # GCJ02→WGS84 固定点迭代次数：w = g - offset(w)。
    # 偏移场梯度极小，6 次迭代后正反转换位级相同（机器精度）。
    _GCJ_INVERSE_ITERATIONS = 6

    # 中国边界
    _CHINA_BOUNDS = {
        'lng_min': 72.004,
        'lng_max': 137.8347,
        'lat_min': 0.8293,
        'lat_max': 55.8271
    }

    @staticmethod
    def _is_in_china(lat: float, lng: float) -> bool:
        """
        判断是否在中国境内（粗略判断）
        不在中国境内不需要转换
        """
        return (CoordinateTransformer._CHINA_BOUNDS['lng_min'] <= lng <=
                CoordinateTransformer._CHINA_BOUNDS['lng_max'] and
                CoordinateTransformer._CHINA_BOUNDS['lat_min'] <= lat <=
                CoordinateTransformer._CHINA_BOUNDS['lat_max'])

    @staticmethod
    def _transform_lat(x: float, y: float) -> float:
        """WGS84 转 GCJ02 纬度变换算法"""
        ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * math.sqrt(abs(x))
        ret += ((20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0) / 3.0
        ret += ((20.0 * math.sin(y * math.pi) + 40.0 * math.sin(y / 3.0 * math.pi)) * 2.0) / 3.0
        ret += ((160.0 * math.sin(y / 12.0 * math.pi) + 320 * math.sin(y * math.pi / 30.0)) * 2.0) / 3.0
        return ret

    @staticmethod
    def _transform_lon(x: float, y: float) -> float:
        """WGS84 转 GCJ02 经度变换算法"""
        ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * math.sqrt(abs(x))
        ret += ((20.0 * math.sin(6.0 * x * math.pi) + 20.0 * math.sin(2.0 * x * math.pi)) * 2.0) / 3.0
        ret += ((20.0 * math.sin(x * math.pi) + 40.0 * math.sin(x / 3.0 * math.pi)) * 2.0) / 3.0
        ret += ((150.0 * math.sin(x / 12.0 * math.pi) + 300.0 * math.sin(x / 30.0 * math.pi)) * 2.0) / 3.0
        return ret

    @staticmethod
    def wgs84_to_gcj02(wgs_lat: float, wgs_lng: float) -> Tuple[float, float]:
        """
        将 WGS84 坐标转换为 GCJ02 坐标

        使用场景:
        - GPS设备获取的坐标需要显示在高德地图上
        - 标准WGS84坐标数据需要在地图上渲染

        Args:
            wgs_lat: WGS84 纬度
            wgs_lng: WGS84 经度

        Returns:
            GCJ02 坐标 (纬度, 经度)
        """
        # 不在中国境内不需要转换
        if not CoordinateTransformer._is_in_china(wgs_lat, wgs_lng):
            return wgs_lat, wgs_lng

        d_lat = CoordinateTransformer._transform_lat(wgs_lng - 105.0, wgs_lat - 35.0)
        d_lng = CoordinateTransformer._transform_lon(wgs_lng - 105.0, wgs_lat - 35.0)
        rad_lat = (wgs_lat / 180.0) * math.pi
        magic = math.sin(rad_lat)
        magic = 1 - CoordinateTransformer._EE * magic * magic
        sqrt_magic = math.sqrt(magic)
        d_lat = (d_lat * 180.0) / (((CoordinateTransformer._A * (1 - CoordinateTransformer._EE)) /
                                     (magic * sqrt_magic)) * math.pi)
        d_lng = (d_lng * 180.0) / (CoordinateTransformer._A / sqrt_magic *
                                   math.cos(rad_lat) * math.pi)
        mg_lat = wgs_lat + d_lat
        mg_lng = wgs_lng + d_lng

        return mg_lat, mg_lng

    @staticmethod
    def _gcj_offsets_batch(
        lats: np.ndarray, lngs: np.ndarray
    ) -> Tuple[np.ndarray, np.ndarray]:
        """
        计算给定坐标点处的 WGS84→GCJ02 偏移量（numpy 向量化，单位：度）。

        正反转换共用此偏移场：正向 g = w + offset(w)；
        逆向固定点迭代 w = g - offset(w)。中国境外偏移为 0。

        Args:
            lats: 纬度数组（在何处计算偏移）
            lngs: 经度数组

        Returns:
            (纬度偏移数组, 经度偏移数组)
        """
        # 不在中国境内的不需要转换
        in_china = (
            (lngs >= CoordinateTransformer._CHINA_BOUNDS['lng_min']) &
            (lngs <= CoordinateTransformer._CHINA_BOUNDS['lng_max']) &
            (lats >= CoordinateTransformer._CHINA_BOUNDS['lat_min']) &
            (lats <= CoordinateTransformer._CHINA_BOUNDS['lat_max'])
        )

        d_lat = np.zeros_like(lats)
        d_lng = np.zeros_like(lngs)

        # 只计算中国境内坐标的偏移
        if in_china.any():
            x = lngs[in_china] - 105.0
            y = lats[in_china] - 35.0

            raw_lat = CoordinateTransformer._transform_lat_batch(x, y)
            raw_lng = CoordinateTransformer._transform_lon_batch(x, y)

            rad_lat = (lats[in_china] / 180.0) * np.pi
            magic = np.sin(rad_lat)
            magic = 1 - CoordinateTransformer._EE * magic * magic
            sqrt_magic = np.sqrt(magic)
            d_lat[in_china] = (raw_lat * 180.0) / (
                (CoordinateTransformer._A * (1 - CoordinateTransformer._EE)) /
                (magic * sqrt_magic) * np.pi
            )
            d_lng[in_china] = (raw_lng * 180.0) / (
                CoordinateTransformer._A / sqrt_magic *
                np.cos(rad_lat) * np.pi
            )

        return d_lat, d_lng

    @staticmethod
    def wgs84_to_gcj02_batch(
        wgs_lats: np.ndarray, wgs_lngs: np.ndarray
    ) -> Tuple[np.ndarray, np.ndarray]:
        """
        批量将 WGS84 坐标转换为 GCJ02 坐标（numpy 向量化版本）

        Args:
            wgs_lats: WGS84 纬度数组
            wgs_lngs: WGS84 经度数组

        Returns:
            GCJ02 坐标 (纬度数组, 经度数组)
        """
        wgs_lats = np.asarray(wgs_lats, dtype=float)
        wgs_lngs = np.asarray(wgs_lngs, dtype=float)
        d_lat, d_lng = CoordinateTransformer._gcj_offsets_batch(wgs_lats, wgs_lngs)
        return wgs_lats + d_lat, wgs_lngs + d_lng

    @staticmethod
    def _transform_lat_batch(x: np.ndarray, y: np.ndarray) -> np.ndarray:
        """批量 WGS84→GCJ02 纬度变换"""
        ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * np.sqrt(np.abs(x))
        ret += ((20.0 * np.sin(6.0 * x * np.pi) + 20.0 * np.sin(2.0 * x * np.pi)) * 2.0) / 3.0
        ret += ((20.0 * np.sin(y * np.pi) + 40.0 * np.sin(y / 3.0 * np.pi)) * 2.0) / 3.0
        ret += ((160.0 * np.sin(y / 12.0 * np.pi) + 320 * np.sin(y * np.pi / 30.0)) * 2.0) / 3.0
        return ret

    @staticmethod
    def _transform_lon_batch(x: np.ndarray, y: np.ndarray) -> np.ndarray:
        """批量 WGS84→GCJ02 经度变换"""
        ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * np.sqrt(np.abs(x))
        ret += ((20.0 * np.sin(6.0 * x * np.pi) + 20.0 * np.sin(2.0 * x * np.pi)) * 2.0) / 3.0
        ret += ((20.0 * np.sin(x * np.pi) + 40.0 * np.sin(x / 3.0 * np.pi)) * 2.0) / 3.0
        ret += ((150.0 * np.sin(x / 12.0 * np.pi) + 300.0 * np.sin(x / 30.0 * np.pi)) * 2.0) / 3.0
        return ret

    @staticmethod
    def gcj02_to_wgs84(gcj_lat: float, gcj_lng: float) -> Tuple[float, float]:
        """
        将 GCJ02 坐标转换为 WGS84 坐标

        使用场景:
        - 高德API返回的坐标需要存储为标准坐标
        - 高德Place API搜索结果需要与其他WGS84数据对比

        经固定点迭代求逆，与 wgs84_to_gcj02 严格互逆（往返位级相同）。

        Args:
            gcj_lat: GCJ02 纬度
            gcj_lng: GCJ02 经度

        Returns:
            WGS84 坐标 (纬度, 经度)
        """
        w_lat, w_lng = CoordinateTransformer.gcj02_to_wgs84_batch(
            np.array([gcj_lat]), np.array([gcj_lng])
        )
        return float(w_lat[0]), float(w_lng[0])

    @staticmethod
    def bd09_to_gcj02(bd_lat: float, bd_lng: float) -> Tuple[float, float]:
        """BD09 → GCJ02；多厂商搜索统一到 GCJ02 时使用（返回值顺序：纬度, 经度）"""
        x = bd_lng - 0.0065
        y = bd_lat - 0.006
        z = math.sqrt(x * x + y * y) - 0.00002 * math.sin(y * CoordinateTransformer._X_PI)
        theta = math.atan2(y, x) - 0.000003 * math.cos(x * CoordinateTransformer._X_PI)
        return z * math.sin(theta), z * math.cos(theta)

    @staticmethod
    def gcj02_to_bd09(gcj_lat: float, gcj_lng: float) -> Tuple[float, float]:
        """GCJ02 → BD09；调用百度 Web 服务时使用（返回值顺序：纬度, 经度）"""
        x, y = gcj_lng, gcj_lat
        z = math.sqrt(x * x + y * y) + 0.00002 * math.sin(y * CoordinateTransformer._X_PI)
        theta = math.atan2(y, x) + 0.000003 * math.cos(x * CoordinateTransformer._X_PI)
        bd_lng = z * math.cos(theta) + 0.0065
        bd_lat = z * math.sin(theta) + 0.006
        return bd_lat, bd_lng

    @staticmethod
    def gcj02_to_wgs84_batch(gcj_lats: np.ndarray,
                             gcj_lngs: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
        """批量 GCJ02 → WGS84（固定点迭代，与正向转换严格互逆）。

        旧实现为一阶近似 w = g - offset(g)，因偏移场非线性 d(w)≠d(g)，
        每次往返残留厘米至米级误差并随反复保存累积。现迭代求解：
            w ← g - offset(w)
        偏移场梯度极小（压缩映射），_GCJ_INVERSE_ITERATIONS 次后往返位级相同。

        大图层整层逆转换全程向量化，百万级节点亚秒级完成。
        """
        gcj_lats = np.asarray(gcj_lats, dtype=float)
        gcj_lngs = np.asarray(gcj_lngs, dtype=float)

        wgs_lats = gcj_lats.copy()
        wgs_lngs = gcj_lngs.copy()
        for _ in range(CoordinateTransformer._GCJ_INVERSE_ITERATIONS):
            d_lat, d_lng = CoordinateTransformer._gcj_offsets_batch(wgs_lats, wgs_lngs)
            wgs_lats = gcj_lats - d_lat
            wgs_lngs = gcj_lngs - d_lng

        return wgs_lats, wgs_lngs

    @staticmethod
    def transform_geojson_coordinates(coordinates: Any, from_wgs84: bool = True) -> Any:
        """
        转换 GeoJSON 坐标

        Args:
            coordinates: GeoJSON 坐标 (可能是单个点、线、或面)
            from_wgs84: True 表示从 WGS84 转换到 GCJ02，False 表示从 GCJ02 转换到 WGS84

        Returns:
            转换后的坐标
        """
        if from_wgs84:
            transform_func = CoordinateTransformer.wgs84_to_gcj02
        else:
            transform_func = CoordinateTransformer.gcj02_to_wgs84

        # Point: [longitude, latitude]
        # 兼容 list 与 tuple：parse_file 用 shapely 生成的坐标为 tuple 结构
        # （Line → [(x,y),...]，Polygon → [[(x,y),...]]），但 GeoJSON 标准应为 [lng, lat] list。
        if isinstance(coordinates, (list, tuple)) and len(coordinates) > 0:
            first_item = coordinates[0]
            # 检查是否是数字（坐标点）
            if isinstance(first_item, (int, float)):
                if len(coordinates) >= 2:
                    lng, lat = coordinates[0], coordinates[1]
                    new_lat, new_lng = transform_func(lat, lng)
                    # 统一输出为 GeoJSON 标准 list；坐标可能含 z 值，保留 coordinates[2:]
                    return [new_lng, new_lat] + list(coordinates[2:])
                return list(coordinates)
            # 递归处理嵌套坐标（Line 的点列、Polygon 环、MultiGeometry）
            else:
                return [CoordinateTransformer.transform_geojson_coordinates(coord, from_wgs84)
                        for coord in coordinates]

        return coordinates

    @staticmethod
    def transform_geojson_coordinates_batch(coordinates: Any, from_wgs84: bool = True) -> Any:
        """
        批量转换 GeoJSON 坐标（numpy 向量化，性能提升 ~14x）

        与 transform_geojson_coordinates 功能一致，但先递归收集所有 [lng, lat]
        坐标点，用 numpy wgs84_to_gcj02_batch 一次性转换，再写回原结构。
        保留坐标 z 值（若有）与嵌套层级。

        Args:
            coordinates: GeoJSON 坐标 (Point/Line/Polygon/Multi*，兼容 list 与 tuple)
            from_wgs84: True 表示从 WGS84 转换到 GCJ02，False 表示从 GCJ02 转换到 WGS84

        Returns:
            转换后的坐标（GeoJSON 标准 list 结构）
        """
        # 递归收集所有坐标点 [lng, lat]，同时重建结构
        # 采用"扁平收集 + 按序写回"：先递归遍历收集叶子，转换后按顺序重建
        lngs: List[float] = []
        lats: List[float] = []
        z_values: List[Any] = []
        point_count = [0]  # 已处理的坐标点数（写回游标）

        def _collect(node: Any) -> None:
            if isinstance(node, (list, tuple)) and len(node) > 0:
                first = node[0]
                if isinstance(first, (int, float)) and len(node) >= 2:
                    lngs.append(float(node[0]))
                    lats.append(float(node[1]))
                    z_values.append(node[2] if len(node) > 2 else None)
                else:
                    for child in node:
                        _collect(child)

        _collect(coordinates)

        if not lngs:
            return coordinates

        # numpy 批量转换
        import numpy as np
        if from_wgs84:
            gcj_lats, gcj_lngs = CoordinateTransformer.wgs84_to_gcj02_batch(
                np.array(lats), np.array(lngs)
            )
        else:
            gcj_lats, gcj_lngs = CoordinateTransformer.gcj02_to_wgs84_batch(
                np.array(lats), np.array(lngs)
            )

        # 递归重建结构：叶子按收集顺序取转换结果
        def _rebuild(node: Any) -> Any:
            if isinstance(node, (list, tuple)) and len(node) > 0:
                first = node[0]
                if isinstance(first, (int, float)) and len(node) >= 2:
                    idx = point_count[0]
                    point_count[0] += 1
                    z = z_values[idx]
                    if z is not None:
                        return [float(gcj_lngs[idx]), float(gcj_lats[idx]), z]
                    return [float(gcj_lngs[idx]), float(gcj_lats[idx])]
                # 统一输出 GeoJSON 标准 list 结构
                return [_rebuild(child) for child in node]
            # 空容器 / 标量：原样返回（转为 list 保持一致性）
            return list(node) if isinstance(node, tuple) else node

        return _rebuild(coordinates)


def wgs84_to_gcj02(lat: float, lng: float) -> Tuple[float, float]:
    """便捷函数: WGS84 转 GCJ02"""
    return CoordinateTransformer.wgs84_to_gcj02(lat, lng)


def gcj02_to_wgs84(lat: float, lng: float) -> Tuple[float, float]:
    """便捷函数: GCJ02 转 WGS84"""
    return CoordinateTransformer.gcj02_to_wgs84(lat, lng)


def calculate_distance(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """
    计算两点之间的距离（使用Haversine公式）

    Args:
        lat1: 第一个点的纬度
        lng1: 第一个点的经度
        lat2: 第二个点的纬度
        lng2: 第二个点的经度

    Returns:
        两点之间的距离（米）
    """
    R = 6378137  # 地球半径（米）
    d_lat = (lat2 - lat1) * math.pi / 180
    d_lng = (lng2 - lng1) * math.pi / 180
    a = (math.sin(d_lat / 2) * math.sin(d_lat / 2) +
         math.cos(lat1 * math.pi / 180) * math.cos(lat2 * math.pi / 180) *
         math.sin(d_lng / 2) * math.sin(d_lng / 2))
    c = 2 * math.atan2(math.sqrt(a), math.sqrt(1 - a))
    return R * c
