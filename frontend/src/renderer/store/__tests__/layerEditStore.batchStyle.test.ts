import { describe, it, expect, beforeEach } from 'vitest'
import { useLayerEditStore } from '../layerEditStore'

/**
 * 批量风格 updateFeaturesStyle 测试
 *
 * 编辑态多选右键统一配置风格：必须一次 set、一条历史快照（Ctrl+Z 整体撤销），
 * 并只把被改要素标为变更（增量保存口径）。
 */
describe('layerEditStore updateFeaturesStyle 批量风格', () => {
  beforeEach(() => {
    useLayerEditStore.setState({
      editableLayerId: null,
      drawTool: 'none',
      selectMode: false,
      nodeMergeMode: false,
      workspaces: {},
      clipboard: [],
      inspectFeature: null,
    })
  })

  function makeFeature(editId: string) {
    return {
      type: 'Feature' as const,
      properties: { _editId: editId },
      geometry: { type: 'Point', coordinates: [0, 0] },
    }
  }

  it('一次写入多个要素并返回实际修改数', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'point', [
      makeFeature('e1'), makeFeature('e2'), makeFeature('e3'),
    ])
    const n = useLayerEditStore.getState().updateFeaturesStyle('L1', ['e1', 'e3'], { markerColor: '#f00' })
    expect(n).toBe(2)

    const ws = useLayerEditStore.getState().getWorkspace('L1')!
    expect(ws.features[0].properties._editStyle).toEqual({ markerColor: '#f00' })
    expect(ws.features[1].properties._editStyle).toBeUndefined()
    expect(ws.features[2].properties._editStyle).toEqual({ markerColor: '#f00' })
  })

  it('只压一条 history：一次撤销回退全部风格变更', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'point', [
      makeFeature('e1'), makeFeature('e2'),
    ])
    const before = useLayerEditStore.getState().getWorkspace('L1')!.history.length
    useLayerEditStore.getState().updateFeaturesStyle('L1', ['e1', 'e2'], { markerColor: '#0f0' })
    const ws = useLayerEditStore.getState().getWorkspace('L1')!
    expect(ws.history.length).toBe(before + 1)
    expect(Object.keys(ws.changedIds).sort()).toEqual(['e1', 'e2'])

    useLayerEditStore.getState().undo('L1')
    const restored = useLayerEditStore.getState().getWorkspace('L1')!
    expect(restored.features.every((f) => !f.properties._editStyle)).toBe(true)
  })

  it('空数组 / 不存在的 id / 不存在的图层：不产生变更', () => {
    useLayerEditStore.getState().beginEdit('L1', 'D1', 'point', [makeFeature('e1')])
    const before = useLayerEditStore.getState().getWorkspace('L1')!.changeCount

    expect(useLayerEditStore.getState().updateFeaturesStyle('L1', [], { markerColor: '#000' })).toBe(0)
    expect(useLayerEditStore.getState().updateFeaturesStyle('L1', ['nope'], { markerColor: '#000' })).toBe(0)
    expect(useLayerEditStore.getState().updateFeaturesStyle('NOPE', ['e1'], { markerColor: '#000' })).toBe(0)
    expect(useLayerEditStore.getState().getWorkspace('L1')!.changeCount).toBe(before)
  })
})
