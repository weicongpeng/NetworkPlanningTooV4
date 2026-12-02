/**
 * 要素合并 / 拆分纯几何算法。
 *
 * 合并：把同一几何类型（线/面）的多个要素拼成一个多部件要素
 * （MultiLineString / MultiPolygon），各部件坐标原样保留——不做并集、不抽稀、
 * 不吸附节点，即"内部结构不变"（例：不连续的隧道路段合并为一个整体）。
 * 拆分：合并的逆操作，把多部件要素按部件拆回独立要素。
 *
 * 点不参与合并：MapInfo TAB 写入时 GDAL 会把 MultiPoint 拆成多条点记录、
 * Shapefile 点层直接拒写，合并结果无法落盘（实测），故显式拒绝。
 *
 * 坐标系：GeoJSON 坐标数组原样透传（含 z 值），不做任何数值运算。
 * 本文件不依赖 Leaflet，便于单元测试。
 */

export type MergeGeomKind = 'point' | 'line' | 'polygon'

export type MergeFailReason =
  /** 同类要素不足 2 个 */
  | 'tooFew'
  /** 选中要素几何类型不一致（如线 + 面），多部件几何无法表达 */
  | 'mixedKinds'
  /** 点要素无法合并（TAB/SHP 无法保存多点要素） */
  | 'pointsUnsupported'
  /** 几何类型不受支持 / 坐标为空 */
  | 'unsupportedGeometry'

export interface MergeGeomOk {
  ok: true
  geometry: { type: string; coordinates: any }
}

export interface MergeGeomFail {
  ok: false
  reason: MergeFailReason
}

export type MergeGeomResult = MergeGeomOk | MergeGeomFail

const MULTI_TYPE_BY_KIND: Record<MergeGeomKind, string> = {
  point: 'MultiPoint',
  line: 'MultiLineString',
  polygon: 'MultiPolygon',
}

const SINGLE_TYPE_BY_KIND: Record<MergeGeomKind, string> = {
  point: 'Point',
  line: 'LineString',
  polygon: 'Polygon',
}

/** GeoJSON 几何类型 → 点/线/面；其他类型返回 null。 */
export function mergeKindOf(type: string): MergeGeomKind | null {
  if (type === 'Point' || type === 'MultiPoint') return 'point'
  if (type === 'LineString' || type === 'MultiLineString') return 'line'
  if (type === 'Polygon' || type === 'MultiPolygon') return 'polygon'
  return null
}

/**
 * 几何 → 部件坐标列表（线部件=坐标序列；面部件=环数组；点部件=单个位置）。
 * 单部件几何即 1 个部件；坐标为空返回 []。
 */
function partsOf(geometry: { type: string; coordinates: any }): any[] {
  const coords = geometry?.coordinates
  if (!coords) return []
  return geometry.type.startsWith('Multi') ? coords : [coords]
}

/**
 * 合并多个几何为一个多部件几何（按传入顺序拼接部件）。
 * 失败原因见 MergeFailReason。
 */
export function mergeGeometries(geometries: Array<{ type: string; coordinates: any }>): MergeGeomResult {
  if (geometries.length < 2) return { ok: false, reason: 'tooFew' }
  const kinds = geometries.map((g) => mergeKindOf(g?.type))
  if (kinds.some((k) => k === null)) return { ok: false, reason: 'unsupportedGeometry' }
  const kind = kinds[0] as MergeGeomKind
  if (kinds.some((k) => k !== kind)) return { ok: false, reason: 'mixedKinds' }
  if (kind === 'point') return { ok: false, reason: 'pointsUnsupported' }
  const parts = geometries.flatMap((g) => partsOf(g))
  if (parts.length < 2) return { ok: false, reason: 'unsupportedGeometry' }
  return { ok: true, geometry: { type: MULTI_TYPE_BY_KIND[kind], coordinates: parts } }
}

/**
 * 多部件几何 → 各部件的独立几何（MultiLineString → LineString[] 等）。
 * 非多部件、或部件不足 2 个（无可拆）时返回 null。
 */
export function splitGeometry(geometry: { type: string; coordinates: any }): Array<{ type: string; coordinates: any }> | null {
  const kind = mergeKindOf(geometry?.type)
  if (!kind || !geometry.type.startsWith('Multi')) return null
  const parts = partsOf(geometry)
  if (parts.length < 2) return null
  const single = SINGLE_TYPE_BY_KIND[kind]
  return parts.map((coordinates) => ({ type: single, coordinates }))
}
