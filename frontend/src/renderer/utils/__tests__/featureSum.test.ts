import { describe, it, expect } from 'vitest'
import {
  summarizeFeatures, haversineMeters, pathLengthMeters, ringAreaSqMeters,
  formatLength, formatArea,
} from '../featureSum'

const GEOM = (type: string, coordinates: any) => ({ _geometry: { type, coordinates } })
const DEG = Math.PI * 6378137 / 180 // 球面 1° 弧长（米）

describe('featureSum 选中要素求和', () => {
  it('haversine / 折线长度：赤道 1° ≈ 111.3km', () => {
    expect(haversineMeters([0, 0], [1, 0])).toBeCloseTo(DEG, 0)
    expect(pathLengthMeters([[0, 0], [1, 0]], false)).toBeCloseTo(DEG, 0)
    // 闭合环补上首末边（正方形 4 边，首末重复点不产生额外边）
    expect(pathLengthMeters([[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]], true)).toBeCloseTo(4 * DEG, -2)
  })

  it('点图层：要素数与点位数（MultiPoint 按实际点数）', () => {
    const r = summarizeFeatures([
      GEOM('Point', [0, 0]),
      GEOM('Point', [1, 1]),
      GEOM('MultiPoint', [[2, 2], [3, 3], [4, 4]]),
    ])
    expect(r.point).toEqual({ features: 3, points: 5 })
    expect(r.featureCount).toBe(3)
    expect(r.line.features).toBe(0)
    expect(r.polygon.features).toBe(0)
  })

  it('线图层：总长度、节点数、线段数（按部件）、独立节点数', () => {
    const r = summarizeFeatures([
      GEOM('LineString', [[0, 0], [1, 0]]),
      GEOM('MultiLineString', [
        [[2, 0], [3, 0], [4, 0]],
        [[5, 0], [6, 0]],
      ]),
    ])
    expect(r.line.features).toBe(2)
    expect(r.line.parts).toBe(3)
    expect(r.line.nodes).toBe(7)
    expect(r.line.segments).toBe(4) // 1 + 2 + 1
    expect(r.line.uniqueNodes).toBe(7)
    expect(r.line.totalLength).toBeCloseTo(4 * DEG, -2)
    expect(r.line.avgLength).toBeCloseTo(4 * DEG / 3, -2)
    expect(r.line.maxLength).toBeCloseTo(2 * DEG, -2)
    expect(r.totalLength).toBeCloseTo(4 * DEG, -2)
  })

  it('线节点去重：共享端点只计一次', () => {
    const r = summarizeFeatures([
      GEOM('LineString', [[0, 0], [1, 0]]),
      GEOM('LineString', [[1, 0], [2, 0]]),
    ])
    expect(r.line.nodes).toBe(4)
    expect(r.line.uniqueNodes).toBe(3)
  })

  it('面图层：周长、面积、节点数、线段数（闭合点不重复计）', () => {
    const square = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]
    const r = summarizeFeatures([GEOM('Polygon', [square])])
    expect(r.polygon.features).toBe(1)
    expect(r.polygon.parts).toBe(1)
    expect(r.polygon.rings).toBe(1)
    expect(r.polygon.holes).toBe(0)
    expect(r.polygon.nodes).toBe(4)
    expect(r.polygon.segments).toBe(4)
    expect(r.polygon.totalPerimeter).toBeCloseTo(4 * DEG, -2)
    expect(r.polygon.totalArea).toBeGreaterThan(1.23e10)
    expect(r.polygon.totalArea).toBeLessThan(1.25e10)
    expect(r.totalArea).toBe(r.polygon.totalArea)
  })

  it('面含孔洞：面积扣减内环，孔洞数/环数正确', () => {
    const outer = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]
    const hole = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8], [0.2, 0.2]]
    const r = summarizeFeatures([GEOM('Polygon', [outer, hole])])
    expect(r.polygon.rings).toBe(2)
    expect(r.polygon.holes).toBe(1)
    // 0.6°×0.6° 孔洞约占外环面积 36%，剩余约 7.9e9 m²
    expect(r.polygon.totalArea).toBeGreaterThan(7.5e9)
    expect(r.polygon.totalArea).toBeLessThan(8.2e9)
  })

  it('面周长仅统计外环（孔洞不计入周长合计）', () => {
    const outer = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]
    const hole = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8], [0.2, 0.2]]
    const a = summarizeFeatures([GEOM('Polygon', [outer])])
    const b = summarizeFeatures([GEOM('Polygon', [outer, hole])])
    expect(b.polygon.totalPerimeter).toBeCloseTo(a.polygon.totalPerimeter, 6)
  })

  it('混合图层：点/线/面分组统计，多点/多面按部件累计', () => {
    const square = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]
    const r = summarizeFeatures([
      GEOM('Point', [0, 0]),
      GEOM('LineString', [[0, 0], [1, 0]]),
      GEOM('MultiPolygon', [[square], [[[2, 2], [3, 2], [3, 3], [2, 3], [2, 2]]]]),
    ])
    expect(r.point.features).toBe(1)
    expect(r.line.features).toBe(1)
    expect(r.polygon.features).toBe(1)
    expect(r.polygon.parts).toBe(2)
    expect(r.polygon.holes).toBe(0)
    expect(r.polygon.maxArea).toBeGreaterThan(0)
  })

  it('GeometryCollection 递归统计；无几何/不支持类型单独计数', () => {
    const r = summarizeFeatures([
      GEOM('GeometryCollection', undefined),
      { name: '属性行' },
      { _geometry: { type: 'Unknown', coordinates: [] } },
    ])
    // GeometryCollection 无 geometries 字段时不崩溃
    expect(r.featureCount).toBe(3)
    expect(r.withGeometry).toBe(2)
    expect(r.withoutGeometry).toBe(1)
  })

  it('支持纯 GeoJSON Feature（geometry 字段）与空选区', () => {
    const r = summarizeFeatures([
      { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [0, 0] } },
    ])
    expect(r.point.points).toBe(1)
    expect(summarizeFeatures([]).featureCount).toBe(0)
  })

  it('面积球面公式：小环面积非负、退化环为 0', () => {
    expect(ringAreaSqMeters([[0, 0], [0, 0], [0, 0]])).toBe(0)
    expect(ringAreaSqMeters([[0.1, 0.1], [0.2, 0.1], [0.2, 0.2], [0.1, 0.2], [0.1, 0.1]])).toBeGreaterThan(0)
  })

  it('显示格式：米/千米、平方米/公顷/平方千米', () => {
    expect(formatLength(500)).toContain('m')
    expect(formatLength(2500)).toContain('km')
    expect(formatArea(100)).toContain('m²')
    expect(formatArea(20000)).toContain('公顷')
    expect(formatArea(2e6)).toContain('km²')
    expect(formatArea(Number.NaN)).toBe('—')
  })
})
