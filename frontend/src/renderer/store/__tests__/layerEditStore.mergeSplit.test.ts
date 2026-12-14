import { describe, it, expect, beforeEach } from 'vitest'
import { useLayerEditStore, buildSavePlan } from '../layerEditStore'

/**
 * 要素合并 / 拆分（store 口径）
 *
 * 合并：同类要素拼成多部件几何，最靠前的选中要素为保留要素（沿用 _editId/属性/行号），
 * 其余移除；增量保存 = 1 upsert + N-1 delete。
 * 拆分：首部件留原要素，其余部件追加为新要素（继承属性，baseRows=null）。
 */
const line = (coords: number[][]) => ({ type: 'LineString', coordinates: coords })
const A = [[114.0, 30.0], [114.1, 30.1]]
const B = [[114.2, 30.2], [114.3, 30.3]]
const C = [[114.4, 30.4], [114.5, 30.5]]

function feat(editId: string, geometry: any, extra: Record<string, any> = {}) {
  return { type: 'Feature' as const, properties: { name: editId, _editId: editId, ...extra }, geometry }
}

describe('layerEditStore mergeFeatures / splitFeatures', () => {
  beforeEach(() => {
    useLayerEditStore.getState().resetForUserSwitch()
  })

  it('合并：最靠前要素保留 _editId/属性，几何变 MultiLineString，其余移除', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'line', [
      feat('e1', line(A)), feat('e2', line(B)), feat('e3', line(C), { _editStyle: { color: '#f00' } }),
    ])
    // 乱序传入：保留要素按工作集顺序（e2），而非传入顺序
    const r = useLayerEditStore.getState().mergeFeatures('L1', ['e3', 'e2'])
    expect(r).toEqual({ ok: true, merged: 2 })

    const ws = useLayerEditStore.getState().getWorkspace('L1')!
    expect(ws.features.map((f) => f.properties._editId)).toEqual(['e1', 'e2'])
    expect(ws.features[1].geometry).toEqual({ type: 'MultiLineString', coordinates: [B, C] })
    expect(ws.features[1].properties.name).toBe('e2')
    expect(ws.features[1].properties._editStyle).toBeUndefined()
    expect(ws.dirty).toBe(true)
    expect(ws.changedIds.e2).toBe(true)
  })

  it('合并：只压一条历史，撤销恢复原状', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'line', [feat('e1', line(A)), feat('e2', line(B))])
    useLayerEditStore.getState().mergeFeatures('L1', ['e1', 'e2'])
    expect(useLayerEditStore.getState().getWorkspace('L1')!.history.length).toBe(1)

    expect(useLayerEditStore.getState().undo('L1')).toBe(true)
    const ws = useLayerEditStore.getState().getWorkspace('L1')!
    expect(ws.features.map((f) => f.geometry.type)).toEqual(['LineString', 'LineString'])
    expect(ws.dirty).toBe(false)
  })

  it('合并：圆/椭圆元数据随多部件化剔除（只对单部件面成立）', () => {
    const ring = [[0, 0], [1, 0], [1, 1], [0, 0]]
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'polygon', [
      feat('c1', { type: 'Polygon', coordinates: [ring] }, { _shape: 'circle', _ellipse: { rx: 1 } }),
      feat('p2', { type: 'Polygon', coordinates: [ring] }),
    ])
    useLayerEditStore.getState().mergeFeatures('L1', ['c1', 'p2'])
    const merged = useLayerEditStore.getState().getWorkspace('L1')!.features[0]
    expect(merged.geometry.type).toBe('MultiPolygon')
    expect(merged.properties._shape).toBeUndefined()
    expect(merged.properties._ellipse).toBeUndefined()
  })

  it('合并失败：不足 2 个 / 类型不一致 / 点要素 / 无工作集，均不改要素', () => {
    const store = useLayerEditStore.getState()
    store.beginEdit('L1', 'D1', 'mixed', [
      feat('l1', line(A)), feat('l2', line(B)),
      feat('p1', { type: 'Point', coordinates: [1, 1] }), feat('p2', { type: 'Point', coordinates: [2, 2] }),
      feat('g1', { type: 'Polygon', coordinates: [A] }),
    ])
    expect(useLayerEditStore.getState().mergeFeatures('L1', ['l1'])).toEqual({ ok: false, reason: 'tooFew' })
    expect(useLayerEditStore.getState().mergeFeatures('L1', ['l1', 'g1'])).toEqual({ ok: false, reason: 'mixedKinds' })
    expect(useLayerEditStore.getState().mergeFeatures('L1', ['p1', 'p2'])).toEqual({ ok: false, reason: 'pointsUnsupported' })
    expect(useLayerEditStore.getState().mergeFeatures('NOPE', ['p1'])).toEqual({ ok: false, reason: 'noWorkspace' })
    const ws = useLayerEditStore.getState().getWorkspace('L1')!
    expect(ws.features).toHaveLength(5)
    expect(ws.history).toHaveLength(0)
  })

  it('合并后的增量保存计划：保留要素 1 条 upsert（原行号）+ 其余按基底行号 delete', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'line', [
      feat('e1', line(A)), feat('e2', line(B)), feat('e3', line(C)),
    ], { version: '"v1"' })
    useLayerEditStore.getState().mergeFeatures('L1', ['e1', 'e3'])
    const plan = buildSavePlan(useLayerEditStore.getState().getWorkspace('L1')!)
    expect(plan.mode).toBe('patch')
    expect(plan.payload.patch.deletes).toEqual([2])
    expect(plan.payload.patch.upserts).toHaveLength(1)
    expect(plan.payload.patch.upserts[0].row).toBe(0)
    expect(plan.payload.patch.upserts[0].geometry.type).toBe('MultiLineString')
  })

  it('拆分：首部件留原要素，其余部件追加为新要素并继承属性，baseRows 记为新增', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'line', [
      feat('e1', line(A), { road: 'G1' }),
      feat('e2', { type: 'MultiLineString', coordinates: [B, C] }, { road: 'G2', _isNew: true }),
    ], { version: '"v1"' })
    const r = useLayerEditStore.getState().splitFeatures('L1', ['e2'])
    expect(r).toEqual({ ok: true, split: 1, parts: 2 })

    const ws = useLayerEditStore.getState().getWorkspace('L1')!
    expect(ws.features.map((f) => f.geometry.type)).toEqual(['LineString', 'LineString', 'LineString'])
    expect(ws.features[1].properties._editId).toBe('e2')
    expect(ws.features[1].geometry.coordinates).toEqual(B)
    const appended = ws.features[2]
    expect(appended.properties._editId).not.toBe('e2')
    expect(appended.properties.road).toBe('G2')
    expect(appended.properties._isNew).toBe(true)
    expect(appended.geometry.coordinates).toEqual(C)
    expect(ws.baseRows[appended.properties._editId]).toBeNull()
    expect(ws.baseRows.e2).toBe(1)
    expect(ws.changedIds.e2).toBe(true)
    expect(ws.history).toHaveLength(1)

    // 增量保存：e2 原行 upsert + 新部件 row=null 追加
    const plan = buildSavePlan(ws)
    expect(plan.mode).toBe('patch')
    expect(plan.payload.patch.deletes).toEqual([])
    expect(plan.payload.patch.upserts.map((u: any) => u.row)).toEqual([1, null])
  })

  it('拆分：非多部件要素原样跳过；全部不可拆 → notMultipart；撤销恢复', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'line', [
      feat('e1', line(A)),
      feat('e2', { type: 'MultiLineString', coordinates: [B, C] }),
    ])
    expect(useLayerEditStore.getState().splitFeatures('L1', ['e1'])).toEqual({ ok: false, reason: 'notMultipart' })
    expect(useLayerEditStore.getState().splitFeatures('L1', [])).toEqual({ ok: false, reason: 'noSelection' })
    expect(useLayerEditStore.getState().getWorkspace('L1')!.history).toHaveLength(0)

    const r = useLayerEditStore.getState().splitFeatures('L1', ['e1', 'e2'])
    expect(r).toEqual({ ok: true, split: 1, parts: 2 })
    expect(useLayerEditStore.getState().getWorkspace('L1')!.features).toHaveLength(3)

    useLayerEditStore.getState().undo('L1')
    expect(useLayerEditStore.getState().getWorkspace('L1')!.features.map((f) => f.geometry.type))
      .toEqual(['LineString', 'MultiLineString'])
  })
})
