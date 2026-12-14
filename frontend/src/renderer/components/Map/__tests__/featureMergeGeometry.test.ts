import { describe, it, expect } from 'vitest'
import { mergeGeometries, splitGeometry, mergeKindOf } from '../featureMergeGeometry'

type Geom = { type: string; coordinates: any }
const line = (coords: number[][]) => ({ type: 'LineString', coordinates: coords })
const multiLine = (parts: number[][][]) => ({ type: 'MultiLineString', coordinates: parts })
const polygon = (ring: number[][]) => ({ type: 'Polygon', coordinates: [ring] })
const multiPolygon = (rings: number[][][][]) => ({ type: 'MultiPolygon', coordinates: rings })

const A = [[114.0, 30.0], [114.1, 30.1]]
const B = [[114.2, 30.2], [114.3, 30.3]]
const C = [[114.4, 30.4], [114.5, 30.5]]

describe('mergeKindOf', () => {
  it('点/线/面（含 Multi 变体）映射到对应 kind，其他返回 null', () => {
    expect(mergeKindOf('Point')).toBe('point')
    expect(mergeKindOf('MultiPoint')).toBe('point')
    expect(mergeKindOf('LineString')).toBe('line')
    expect(mergeKindOf('MultiLineString')).toBe('line')
    expect(mergeKindOf('Polygon')).toBe('polygon')
    expect(mergeKindOf('MultiPolygon')).toBe('polygon')
    expect(mergeKindOf('GeometryCollection')).toBeNull()
  })
})

describe('mergeGeometries 要素合并', () => {
  it('不连续路段（线）合并为一个 MultiLineString，部件坐标原样保留（内部结构不变）', () => {
    const r = mergeGeometries([line(A), line(B), line(C)])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.geometry.type).toBe('MultiLineString')
    expect(r.geometry.coordinates).toEqual([A, B, C])
  })

  it('已有 Multi 部件被展开后与新部件一起拼接（合并结果可再次合并）', () => {
    const r = mergeGeometries([multiLine([A, B]), line(C)])
    expect(r.ok && r.geometry.coordinates).toEqual([A, B, C])
  })

  it('面合并为 MultiPolygon，各面的环（含内环）原样保留', () => {
    const outer = [[0, 0], [1, 0], [1, 1], [0, 0]]
    const hole = [[0.2, 0.2], [0.3, 0.2], [0.3, 0.3], [0.2, 0.2]]
    const other = [[2, 2], [3, 2], [3, 3], [2, 2]]
    // 面 = 环数组；MultiPolygon = 面数组
    const r = mergeGeometries([polygon(outer), multiPolygon([[hole], [other]])])
    expect(r.ok && r.geometry.type).toBe('MultiPolygon')
    expect(r.ok && r.geometry.coordinates).toEqual([[outer], [hole], [other]])
  })

  it('带 z 值的坐标原样透传', () => {
    const z1 = [[114, 30, 100], [114.1, 30.1, 101]]
    const z2 = [[114.2, 30.2, 102], [114.3, 30.3, 103]]
    const r = mergeGeometries([line(z1), line(z2)])
    expect(r.ok && r.geometry.coordinates).toEqual([z1, z2])
  })

  it('不足 2 个要素 → tooFew', () => {
    expect(mergeGeometries([line(A)])).toEqual({ ok: false, reason: 'tooFew' })
    expect(mergeGeometries([])).toEqual({ ok: false, reason: 'tooFew' })
  })

  it('线 + 面混合 → mixedKinds（混合图层只允许同类合并）', () => {
    expect(mergeGeometries([line(A), polygon([[0, 0], [1, 0], [1, 1], [0, 0]])]))
      .toEqual({ ok: false, reason: 'mixedKinds' })
  })

  it('点要素 → pointsUnsupported（TAB 写入被拆散 / SHP 拒写，无法落盘）', () => {
    expect(mergeGeometries([{ type: 'Point', coordinates: [1, 1] }, { type: 'Point', coordinates: [2, 2] }]))
      .toEqual({ ok: false, reason: 'pointsUnsupported' })
  })

  it('不支持的几何 / 空坐标 → unsupportedGeometry', () => {
    const collection = { type: 'GeometryCollection', geometries: [] } as unknown as Geom
    expect(mergeGeometries([collection, line(A)])).toEqual({ ok: false, reason: 'unsupportedGeometry' })
    expect(mergeGeometries([{ type: 'LineString', coordinates: null }, line(A)]))
      .toEqual({ ok: false, reason: 'unsupportedGeometry' })
  })
})

describe('splitGeometry 要素拆分（合并的逆操作）', () => {
  it('MultiLineString 按部件拆回 LineString 列表', () => {
    expect(splitGeometry(multiLine([A, B, C]))).toEqual([
      line(A), line(B), line(C),
    ])
  })

  it('MultiPolygon 按部件拆回 Polygon 列表', () => {
    const ring1 = [[0, 0], [1, 0], [1, 1], [0, 0]]
    const ring2 = [[2, 2], [3, 2], [3, 3], [2, 2]]
    expect(splitGeometry(multiPolygon([[ring1], [ring2]]))).toEqual([polygon(ring1), polygon(ring2)])
  })

  it('MultiPoint 拆回 Point 列表（导入图层可能带多点，需能拆开）', () => {
    expect(splitGeometry({ type: 'MultiPoint', coordinates: [[1, 1], [2, 2]] }))
      .toEqual([{ type: 'Point', coordinates: [1, 1] }, { type: 'Point', coordinates: [2, 2] }])
  })

  it('单部件几何 / 只有 1 个部件的 Multi / 不支持类型 → null（无可拆）', () => {
    expect(splitGeometry(line(A))).toBeNull()
    expect(splitGeometry(multiLine([A]))).toBeNull()
    expect(splitGeometry({ type: 'GeometryCollection', geometries: [] } as unknown as Geom)).toBeNull()
    expect(splitGeometry({ type: 'MultiLineString', coordinates: [] })).toBeNull()
  })

  it('合并后再拆分恢复原部件（往返一致）', () => {
    const merged = mergeGeometries([line(A), line(B)])
    if (!merged.ok) throw new Error('merge failed')
    expect(splitGeometry(merged.geometry)).toEqual([line(A), line(B)])
  })
})
