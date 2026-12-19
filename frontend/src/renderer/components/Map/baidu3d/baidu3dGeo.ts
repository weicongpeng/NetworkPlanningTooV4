/**
 * 百度 3D 地图坐标工具（纯函数，不依赖 mapv-three）。
 *
 * 百度 3D 引擎（JSAPI Three）底图与数据统一按 **BD-09** 对齐，而本项目：
 * - 显示链路（工参 displayLat/Lng、图层文件、装饰要素）是 GCJ02
 * - 地理化数据 Excel 行是 WGS84
 * 因此加载前必须按来源转换到 BD-09，避免整体偏移几百米。
 */
import { bd09ToGcj02, gcj02ToBd09, wgs84ToBd09 } from '../../../utils/coordinate'

type Position = number[]

/** 坐标来源坐标系 */
export type Bd09Source = 'gcj02' | 'wgs84'

function convertPosition(p: Position, source: Bd09Source): Position {
  const lng = p[0]
  const lat = p[1]
  const [bdLng, bdLat] = source === 'gcj02'
    ? gcj02ToBd09(lng, lat)
    : wgs84ToBd09(lat, lng)
  return p.length > 2 ? [bdLng, bdLat, ...p.slice(2)] : [bdLng, bdLat]
}

/** 递归转换到指定层级（0=点,1=线/MultiPoint,2=面/MultiLine,3=MultiPolygon） */
function convertAt(coords: unknown, depth: number, source: Bd09Source): unknown {
  if (depth === 0) return convertPosition(coords as Position, source)
  return (coords as unknown[]).map((c) => convertAt(c, depth - 1, source))
}

const GEOMETRY_DEPTH: Record<string, number> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
}

/** 深度转换一个 GeoJSON geometry 到 BD-09 */
export function transformGeometryToBd09<T extends { type: string; coordinates: unknown }>(
  geometry: T, source: Bd09Source,
): T {
  const depth = GEOMETRY_DEPTH[geometry.type]
  if (depth === undefined) return geometry
  return { ...geometry, coordinates: convertAt(geometry.coordinates, depth, source) }
}

/** 转换整个 FeatureCollection 到 BD-09 */
export function transformFeatureCollectionToBd09<FC extends {
  features: Array<{ geometry?: { type: string; coordinates: unknown } }>
}>(fc: FC, source: Bd09Source): FC {
  return {
    ...fc,
    features: fc.features.map((f) =>
      f.geometry ? { ...f, geometry: transformGeometryToBd09(f.geometry, source) } : f),
  }
}

const CHUNK = 2000

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
    else setTimeout(resolve, 0)
  })
}

/** 分块转换 FeatureCollection（大图层每块之间让出一帧，避免冻结主线程） */
export async function transformFeatureCollectionToBd09Async<FC extends {
  features: Array<{ geometry?: { type: string; coordinates: unknown } }>
}>(fc: FC, source: Bd09Source): Promise<FC> {
  const total = fc.features.length
  if (total <= CHUNK) return transformFeatureCollectionToBd09(fc, source)
  const out: typeof fc.features = new Array(total)
  for (let start = 0; start < total; start += CHUNK) {
    const end = Math.min(start + CHUNK, total)
    for (let i = start; i < end; i++) {
      const f = fc.features[i]
      out[i] = f.geometry ? { ...f, geometry: transformGeometryToBd09(f.geometry, source) } : f
    }
    await yieldFrame()
  }
  return { ...fc, features: out }
}

/** Web Mercator 赤道每像素米数（zoom 0） */
const EQUATOR_MPP = 156543.03392

/**
 * 等效缩放级别 → 相机到中心点的距离（米）。
 * 与 Cesium 侧同一套口径：城市级俯视视角下用 range 反推 zoom 以便持久化地图状态。
 */
export function zoomToRange(
  zoom: number, lat: number, viewportHeight: number, fovYDeg = 45,
): number {
  const fov = (fovYDeg * Math.PI) / 180
  const mpp = (EQUATOR_MPP * Math.cos((lat * Math.PI) / 180)) / Math.pow(2, zoom)
  return Math.max(1, (mpp * Math.max(1, viewportHeight)) / (2 * Math.tan(fov / 2)))
}

/** 相机距离（米）→ 等效缩放级别（整数档，与 mapState 持久化同口径） */
export function rangeToZoom(
  range: number, lat: number, viewportHeight: number, fovYDeg = 45,
): number {
  const fov = (fovYDeg * Math.PI) / 180
  const mpp = (range * 2 * Math.tan(fov / 2)) / Math.max(1, viewportHeight)
  if (!Number.isFinite(mpp) || mpp <= 0) return 15
  return Math.round(Math.log2((EQUATOR_MPP * Math.cos((lat * Math.PI) / 180)) / mpp))
}

/**
 * 递归映射几何坐标（保留多余维度，如高度）。
 * depth 由几何类型决定（点 0 / 线 1 / 面 2 / Multi* 对应递增）。
 */
const GEOMETRY_MAP_DEPTH: Record<string, number> = {
  Point: 0,
  MultiPoint: 1,
  LineString: 1,
  MultiLineString: 2,
  Polygon: 2,
  MultiPolygon: 3,
}

export function mapGeometryCoordinates<T extends { type: string; coordinates: unknown }>(
  geometry: T, fn: (pos: number[]) => number[],
): T {
  const depth = GEOMETRY_MAP_DEPTH[geometry.type]
  if (depth === undefined) return geometry
  const walk = (node: unknown, d: number): unknown => {
    if (d === 0) return fn(node as number[])
    return (node as unknown[]).map((c) => walk(c, d - 1))
  }
  return { ...geometry, coordinates: walk(geometry.coordinates, depth) }
}

/** BD-09 GeoJSON 几何 → GCJ02 几何（工具层统一在 GCJ02 下判定/绘制） */
export function transformGeometryBd09ToGcj02<T extends { type: string; coordinates: unknown }>(
  geometry: T,
): T {
  return mapGeometryCoordinates(geometry, (p) => {
    const [lng, lat] = bd09ToGcj02(p[0], p[1])
    return p.length > 2 ? [lng, lat, ...p.slice(2)] : [lng, lat]
  })
}

/** 坐标采样转 BD-09（用于热力图等以 BD-09 计算的链路） */
export function gcjPointsToBd09<T extends { lat: number; lng: number }>(items: T[]): T[] {
  return items.map((it) => {
    const [lng, lat] = gcj02ToBd09(it.lng, it.lat)
    return { ...it, lng, lat }
  })
}
