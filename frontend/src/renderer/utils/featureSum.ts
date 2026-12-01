/**
 * 选中图层要素求和统计（点/线/面/混合）。
 *
 * 口径：
 * - 点：要素数、点位数（含 MultiPoint 内的点）
 * - 线：按部件统计总长度（球面 haversine）、节点数、线段数、独立节点数、平均/最长长度
 * - 面：按部件统计周长、面积（球面 Chamberlain–Duquette，扣内环孔洞）、节点数、
 *   线段数、独立节点数、外环/孔洞数、平均/最大面积
 * - 混合：按点/线/面分组后汇总
 *
 * 坐标：前端选中要素携带的 _geometry 是 GCJ02 渲染坐标，量测前逐点逆转换为 WGS84，
 * 与后端持久化坐标一致。z 值忽略。
 * 纯函数，无 React / Leaflet 依赖，便于单元测试。
 */
import { gcj02ToWgs84 } from './coordinate'

interface Geometry {
  type: string
  coordinates?: any
  geometries?: Geometry[]
}

export interface PointSum {
  /** 含点几何的要素数 */
  features: number
  /** 点位数（MultiPoint 按实际点数计） */
  points: number
}

export interface LineSum {
  features: number
  parts: number
  /** 节点数（顶点总数） */
  nodes: number
  /** 独立节点数（坐标去重，精度 1e-6 度） */
  uniqueNodes: number
  /** 线段数 */
  segments: number
  totalLength: number
  avgLength: number
  maxLength: number
}

export interface PolygonSum {
  features: number
  parts: number
  /** 环总数（外环 + 内环） */
  rings: number
  /** 孔洞数（内环数） */
  holes: number
  nodes: number
  uniqueNodes: number
  segments: number
  totalPerimeter: number
  avgPerimeter: number
  totalArea: number
  avgArea: number
  maxArea: number
}

export interface FeatureSumResult {
  featureCount: number
  /** 带几何的要素数 / 无几何（如纯属性行）的要素数 */
  withGeometry: number
  withoutGeometry: number
  point: PointSum
  line: LineSum
  polygon: PolygonSum
  /** 不支持的几何类型数量 */
  other: number
  totalLength: number
  totalArea: number
}

const EARTH_RADIUS = 6378137 // WGS84 长半轴（米）
const RAD = Math.PI / 180

/** GCJ02 [lng,lat] → WGS84 [lng,lat]；非法坐标返回 null */
function toWgs(p: any): [number, number] | null {
  if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) return null
  const [lat, lng] = gcj02ToWgs84(p[1], p[0])
  return Number.isFinite(lat) && Number.isFinite(lng) ? [lng, lat] : null
}

/** 球面两点距离（米） */
export function haversineMeters(a: [number, number], b: [number, number]): number {
  const dLat = (b[1] - a[1]) * RAD
  const dLng = (b[0] - a[0]) * RAD
  const s = Math.sin(dLat / 2) ** 2
    + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(s)))
}

/** 折线/环长度，closed=true 时补首末闭合边 */
export function pathLengthMeters(coords: any[], closed: boolean): number {
  const pts = (coords || []).map(toWgs).filter((p): p is [number, number] => !!p)
  if (pts.length < 2) return 0
  let sum = 0
  for (let i = 1; i < pts.length; i++) sum += haversineMeters(pts[i - 1], pts[i])
  if (closed && pts.length > 2) sum += haversineMeters(pts[pts.length - 1], pts[0])
  return sum
}

/**
 * 球面多边形环面积（m²，取绝对值）。
 * Chamberlain & Duquette 公式：A = |Σ (λ₂−λ₁)(2+sinφ₁+sinφ₂)| · R² / 2
 */
export function ringAreaSqMeters(ring: any[]): number {
  const pts = (ring || []).map(toWgs).filter((p): p is [number, number] => !!p)
  if (pts.length < 3) return 0
  let acc = 0
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    acc += (b[0] - a[0]) * RAD * (2 + Math.sin(a[1] * RAD) + Math.sin(b[1] * RAD))
  }
  return Math.abs(acc * EARTH_RADIUS * EARTH_RADIUS / 2)
}

function zeroResult(): FeatureSumResult {
  return {
    featureCount: 0, withGeometry: 0, withoutGeometry: 0, other: 0,
    point: { features: 0, points: 0 },
    line: { features: 0, parts: 0, nodes: 0, uniqueNodes: 0, segments: 0, totalLength: 0, avgLength: 0, maxLength: 0 },
    polygon: {
      features: 0, parts: 0, rings: 0, holes: 0, nodes: 0, uniqueNodes: 0, segments: 0,
      totalPerimeter: 0, avgPerimeter: 0, totalArea: 0, avgArea: 0, maxArea: 0,
    },
    totalLength: 0, totalArea: 0,
  }
}

/** 闭合环的首末重复点不计为两个节点 */
function nodeCount(ring: any[]): number {
  const n = (ring || []).length
  if (n < 2) return n
  const a = ring[0]
  const b = ring[n - 1]
  return Array.isArray(a) && Array.isArray(b) && a[0] === b[0] && a[1] === b[1] ? n - 1 : n
}

interface Acc {
  result: FeatureSumResult
  lineLengths: number[]
  lineNodes: Set<string>
  polyPerimeters: number[]
  polyAreas: number[]
  polyNodes: Set<string>
}

function addNode(set: Set<string>, p: any) {
  const w = toWgs(p)
  if (w) set.add(`${w[0].toFixed(6)},${w[1].toFixed(6)}`)
}

function addLine(coords: any[], acc: Acc) {
  const pts = coords || []
  const len = pathLengthMeters(pts, false)
  acc.lineLengths.push(len)
  acc.result.line.parts += 1
  acc.result.line.nodes += pts.length
  acc.result.line.segments += Math.max(0, pts.length - 1)
  pts.forEach((p: any) => addNode(acc.lineNodes, p))
}

function addPolygon(rings: any[], acc: Acc) {
  const list = rings || []
  acc.result.polygon.parts += 1
  acc.result.polygon.rings += list.length
  acc.result.polygon.holes += Math.max(0, list.length - 1)
  let area = 0
  list.forEach((ring: any[], i: number) => {
    const n = nodeCount(ring)
    acc.result.polygon.nodes += n
    acc.result.polygon.segments += n
    ;(ring || []).forEach((p: any) => addNode(acc.polyNodes, p))
    const ringArea = ringAreaSqMeters(ring)
    area += i === 0 ? ringArea : -ringArea // 内环（孔洞）扣减
    if (i === 0) {
      const peri = pathLengthMeters(ring, true)
      acc.polyPerimeters.push(peri)
      acc.result.polygon.totalPerimeter += peri
    }
  })
  const absArea = Math.abs(area)
  acc.polyAreas.push(absArea)
  acc.result.polygon.totalArea += absArea
}

/** 遍历几何，按几何类型累加统计；kinds 用于本要素归属的图层类别 */
function walkGeometry(geom: Geometry | undefined, acc: Acc, kinds: Set<'point' | 'line' | 'polygon'>) {
  if (!geom || !geom.type) return
  switch (geom.type) {
    case 'Point':
      kinds.add('point')
      acc.result.point.points += 1
      break
    case 'MultiPoint':
      kinds.add('point')
      acc.result.point.points += (geom.coordinates || []).length
      break
    case 'LineString':
      kinds.add('line')
      addLine(geom.coordinates || [], acc)
      break
    case 'MultiLineString':
      kinds.add('line')
      ;(geom.coordinates || []).forEach((c: any[]) => addLine(c, acc))
      break
    case 'Polygon':
      kinds.add('polygon')
      addPolygon(geom.coordinates || [], acc)
      break
    case 'MultiPolygon':
      kinds.add('polygon')
      ;(geom.coordinates || []).forEach((p: any[]) => addPolygon(p, acc))
      break
    case 'GeometryCollection':
      ;(geom.geometries || []).forEach((g) => walkGeometry(g, acc, kinds))
      break
    default:
      acc.result.other += 1
  }
}

/**
 * 对选中要素求和。兼容两种载荷：地图选区属性（含 _geometry）与纯 GeoJSON Feature。
 */
export function summarizeFeatures(
  features: Array<Record<string, any> | null | undefined>,
): FeatureSumResult {
  const acc: Acc = {
    result: zeroResult(),
    lineLengths: [], lineNodes: new Set<string>(),
    polyPerimeters: [], polyAreas: [], polyNodes: new Set<string>(),
  }
  for (const f of features || []) {
    if (!f) continue
    acc.result.featureCount += 1
    const geom = (f._geometry || f.geometry) as Geometry | undefined
    if (!geom || !geom.type) {
      acc.result.withoutGeometry += 1
      continue
    }
    acc.result.withGeometry += 1
    const kinds = new Set<'point' | 'line' | 'polygon'>()
    walkGeometry(geom, acc, kinds)
    kinds.forEach((k) => { acc.result[k].features += 1 })
  }
  const r = acc.result
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0)
  const max = (a: number[]) => a.reduce((x, y) => Math.max(x, y), 0)
  r.line.totalLength = sum(acc.lineLengths)
  r.line.avgLength = acc.lineLengths.length ? r.line.totalLength / acc.lineLengths.length : 0
  r.line.maxLength = max(acc.lineLengths)
  r.line.uniqueNodes = acc.lineNodes.size
  r.polygon.totalPerimeter = sum(acc.polyPerimeters)
  r.polygon.avgPerimeter = acc.polyPerimeters.length ? r.polygon.totalPerimeter / acc.polyPerimeters.length : 0
  r.polygon.avgArea = acc.polyAreas.length ? r.polygon.totalArea / acc.polyAreas.length : 0
  r.polygon.maxArea = max(acc.polyAreas)
  r.polygon.uniqueNodes = acc.polyNodes.size
  r.totalLength = r.line.totalLength + r.polygon.totalPerimeter
  r.totalArea = r.polygon.totalArea
  return r
}

/** 长度显示：≥1km 用 km，否则 m */
export function formatLength(m: number): string {
  if (!Number.isFinite(m)) return '—'
  return m >= 1000 ? `${(m / 1000).toFixed(3)} km` : `${m.toFixed(1)} m`
}

/** 面积显示：≥1km² 用 km²，≥1公顷用公顷，否则 m² */
export function formatArea(m2: number): string {
  if (!Number.isFinite(m2)) return '—'
  if (m2 >= 1e6) return `${(m2 / 1e6).toFixed(4)} km²`
  if (m2 >= 1e4) return `${(m2 / 1e4).toFixed(3)} 公顷`
  return `${m2.toFixed(1)} m²`
}
