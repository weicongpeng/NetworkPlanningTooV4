import { describe, it, expect } from 'vitest'
import { Baidu3DSectorLayer } from '../Baidu3DSectorLayer'

function createHarness() {
  const added: any[] = []
  class FakeLayer {
    lineWidth = 2
    visible = true
    opacity = 1
    transparent = false
    _object = { renderOrder: 0 }
    addEventListener() {}
  }
  const mod = {
    Polygon: class extends FakeLayer {},
    Polyline: class extends FakeLayer {},
    GeoJSONDataSource: {
      fromGeoJSON: () => ({ defineAttribute: () => {} }),
    },
  }
  const engine = {
    add: (layer: any) => { added.push(layer); return layer },
    requestRender: () => {},
    remove: () => {},
  }
  const layer = new Baidu3DSectorLayer(mod, engine, () => {})
  return { layer, outline: added[1] as FakeLayer }
}

const sectors = [
  { id: 's1', name: 's1', siteId: 'site1', sectorId: '1', displayLat: 23.74, displayLng: 114.69, azimuth: 0, cell_cover_type: 1, networkType: 'LTE' },
  { id: 's2', name: 's2', siteId: 'site1', sectorId: '2', displayLat: 23.74, displayLng: 114.69, azimuth: 120, cell_cover_type: 1, networkType: 'LTE' },
] as any

const view = {
  zoom: 15,
  centerLat: 23.74,
  centerLng: 114.69,
  bounds: { west: 114.68, south: 23.73, east: 114.70, north: 23.75 },
}

describe('百度 3D 扇区描边线宽', () => {
  it('搜索定位选中扇区后不要拉高整层描边线宽', () => {
    const { layer, outline } = createHarness()
    layer.setRenderData(sectors)
    layer.update(view)
    const before = outline.lineWidth

    layer.setSelectionIds(new Set(['s1']))
    layer.update(view)

    expect(outline.lineWidth).toBe(before)
    expect(outline.lineWidth).toBe(2)
  })

  it('清除选中后描边线宽保持不变', () => {
    const { layer, outline } = createHarness()
    layer.setRenderData(sectors)
    layer.update(view)
    layer.setSelectionIds(new Set(['s1']))
    layer.update(view)
    const selected = outline.lineWidth

    layer.setSelectionIds(null)
    layer.update(view)
    expect(outline.lineWidth).toBe(selected)
  })
})
