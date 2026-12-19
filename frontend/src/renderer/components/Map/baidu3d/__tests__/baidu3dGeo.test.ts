import { describe, it, expect } from 'vitest'
import {
  transformGeometryToBd09,
  transformFeatureCollectionToBd09,
  transformFeatureCollectionToBd09Async,
  zoomToRange,
  rangeToZoom,
} from '../baidu3dGeo'
import { gcj02ToBd09, wgs84ToBd09 } from '../../../../utils/coordinate'

describe('百度 3D 坐标转换', () => {
  const gcjLng = 114.6974
  const gcjLat = 23.7433

  it('GCJ02 点按显示链路转到 BD-09 并保留高度分量', () => {
    const out = transformGeometryToBd09(
      { type: 'Point', coordinates: [gcjLng, gcjLat, 35] }, 'gcj02')
    const [bdLng, bdLat] = gcj02ToBd09(gcjLng, gcjLat)
    expect(out.coordinates[0]).toBeCloseTo(bdLng, 9)
    expect(out.coordinates[1]).toBeCloseTo(bdLat, 9)
    expect(out.coordinates[2]).toBe(35)
  })

  it('WGS84 地理化数据转到 BD-09', () => {
    const out = transformGeometryToBd09(
      { type: 'LineString', coordinates: [[gcjLng, gcjLat], [gcjLng + 0.01, gcjLat + 0.01]] }, 'wgs84')
    const [bdLng, bdLat] = wgs84ToBd09(gcjLat, gcjLng)
    expect(out.coordinates[0][0]).toBeCloseTo(bdLng, 9)
    expect(out.coordinates[0][1]).toBeCloseTo(bdLat, 9)
  })

  it('面/MultiPolygon 递归转换且不改动原几何', () => {
    const ring = [[114.69, 23.74], [114.70, 23.74], [114.70, 23.75], [114.69, 23.74]]
    const geom = { type: 'Polygon', coordinates: [ring] }
    const out = transformGeometryToBd09(geom, 'gcj02')
    const [bdLng, bdLat] = gcj02ToBd09(ring[2][0], ring[2][1])
    expect(out.coordinates[0][2][0]).toBeCloseTo(bdLng, 9)
    expect(out.coordinates[0][2][1]).toBeCloseTo(bdLat, 9)
    expect(ring[2]).toEqual([114.70, 23.75])
  })

  it('未知几何类型原样返回', () => {
    const geom = { type: 'GeometryCollection', coordinates: [] }
    expect(transformGeometryToBd09(geom, 'gcj02')).toBe(geom)
  })

  it('FeatureCollection 保留属性并转换所有要素', () => {
    const fc = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [gcjLng, gcjLat] },
        properties: { id: 'a' },
      }],
    }
    const out = transformFeatureCollectionToBd09(fc, 'gcj02')
    expect(out.features[0].properties).toEqual({ id: 'a' })
    expect(out.features[0].geometry.type).toBe('Point')
    expect(out.features[0] === fc.features[0]).toBe(false)
  })

  it('异步分块转换与同步结果一致', async () => {
    const features = Array.from({ length: 2005 }, (_, i) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [gcjLng + i * 1e-6, gcjLat] },
      properties: { i },
    }))
    const fc = { type: 'FeatureCollection', features }
    const sync = transformFeatureCollectionToBd09(fc, 'gcj02')
    const asyncOut = await transformFeatureCollectionToBd09Async(fc, 'gcj02')
    expect(asyncOut.features.length).toBe(2005)
    expect(asyncOut.features[2004].geometry.coordinates[0])
      .toBeCloseTo(sync.features[2004].geometry.coordinates[0], 9)
  })
})

describe('相机 zoom ↔ range 换算', () => {
  it('往返恢复原 zoom（整数档）', () => {
    for (const zoom of [6, 10, 13, 15, 18]) {
      const range = zoomToRange(zoom, 23.74, 800)
      expect(rangeToZoom(range, 23.74, 800)).toBe(zoom)
    }
  })

  it('zoom 越大相机越近', () => {
    expect(zoomToRange(16, 23.74, 800)).toBeLessThan(zoomToRange(12, 23.74, 800))
  })
})
