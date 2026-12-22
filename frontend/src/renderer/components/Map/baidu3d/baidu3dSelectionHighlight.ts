/**
 * 百度 3D 选中/搜索定位红色边框覆盖层（SVG）。
 *
 * 不依赖各 WebGL 图层的选中描边实现：统一在本覆盖层按当前 selectionIds 画红色描边，
 * 保证工参搜索定位的基站扇区、图层文件/地理化数据/装饰要素（点/线/面）边框都清晰可见，
 * 即使扇区处于大量降质模式（省描边）或要素为点类型也不会丢失高亮。
 */
import { useMapStore } from '../../../store/mapStore'
import { useLayerEditStore } from '../../../store/layerEditStore'
import { featureSelectionId } from '../cesium/cesiumGeoJson'
import { sectorRadius, sectorRing } from '../cesium/CesiumSectorLayer'
import { projectBd, projectGcj } from './baidu3dProjection'
import type { Baidu3DSectorLayer } from './Baidu3DSectorLayer'
import type { Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'
import type { OverlaySource } from './baidu3dOverlayHost'

const RED = '#ef4444'

export interface BaiduSelectionHighlightDeps {
  getEngine: () => any
  getProps: () => any
  getSettings: () => any
  getSelectionIds: () => Set<string> | null
  getSectorLayer: (key: 'lte' | 'nr') => Baidu3DSectorLayer | null
  getGeo: () => Baidu3DGeoJsonManager | null
}

function ringMarkup(points: Array<{ x: number; y: number }>): string {
  if (points.length < 2) return ''
  const pts = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  return `<polyline points="${pts}" fill="none" stroke="${RED}" stroke-width="3" stroke-linejoin="round" stroke-linecap="round"/>`
}

function circleMarkup(p: { x: number; y: number }): string {
  return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="8" fill="none" stroke="${RED}" stroke-width="3"/>`
}

function renderGeometry(
  geom: any, project: (lng: number, lat: number) => { x: number; y: number } | null,
): string {
  if (!geom) return ''
  const parts: string[] = []
  const lineOf = (coords: any) => {
    if (!Array.isArray(coords)) return ''
    const pts: Array<{ x: number; y: number }> = []
    for (const c of coords) {
      if (!Array.isArray(c) || typeof c[0] !== 'number' || typeof c[1] !== 'number') continue
      const p = project(c[0], c[1])
      if (p) pts.push(p)
    }
    return ringMarkup(pts)
  }
  const pointOf = (c: any) => {
    if (!Array.isArray(c) || typeof c[0] !== 'number' || typeof c[1] !== 'number') return ''
    const p = project(c[0], c[1])
    return p ? circleMarkup(p) : ''
  }
  switch (geom.type) {
    case 'Point':
      parts.push(pointOf(geom.coordinates))
      break
    case 'MultiPoint':
      for (const c of geom.coordinates ?? []) parts.push(pointOf(c))
      break
    case 'LineString':
      parts.push(lineOf(geom.coordinates))
      break
    case 'MultiLineString':
      for (const l of geom.coordinates ?? []) parts.push(lineOf(l))
      break
    case 'Polygon':
      for (const ring of geom.coordinates ?? []) parts.push(lineOf(ring))
      break
    case 'MultiPolygon':
      for (const poly of geom.coordinates ?? []) {
        for (const ring of poly ?? []) parts.push(lineOf(ring))
      }
      break
    default:
      break
  }
  return parts.join('')
}

function matchSector(sector: any, ids: Set<string>): boolean {
  const id = String(sector.id)
  const composite = sector.siteId && sector.sectorId ? `${sector.siteId}_${sector.sectorId}` : null
  return ids.has(id)
    || (!!composite && ids.has(composite))
    || (!!sector.name && ids.has(sector.name))
}

export function createSelectionHighlightSource(deps: BaiduSelectionHighlightDeps): OverlaySource {
  return {
    id: 'selection-highlight',
    render: () => {
      const ids = deps.getSelectionIds()
      if (!ids || ids.size === 0) return ''
      const engine = deps.getEngine()
      if (!engine) return ''
      const parts: string[] = []

      // 基站扇区（显示坐标 GCJ02）
      for (const key of ['lte', 'nr'] as const) {
        const layer = deps.getSectorLayer(key)
        if (!layer || !layer.isVisible()) continue
        for (const sector of layer.getAllSectors()) {
          if (!matchSector(sector, ids)) continue
          const ring = sectorRing(sector, sectorRadius(sector, false), 24, {
            lat: sector.displayLat, lng: sector.displayLng,
          })
          const pts: Array<{ x: number; y: number }> = []
          for (const [lat, lng] of ring) {
            const p = projectGcj(engine, lng, lat)
            if (p) pts.push(p)
          }
          parts.push(ringMarkup(pts))
        }
      }

      // 图层文件 / 地理化数据（管理器内部 BD09 几何）
      const p = deps.getProps()
      const ms = deps.getSettings()
      const geo = deps.getGeo()
      const editableId = useLayerEditStore.getState().editableLayerId
      if (geo) {
        const files = [
          ...(p.layerFiles ?? []).map((f: any) => ({ f, isGeoData: false })),
          ...(p.pointFiles ?? []).map((f: any) => ({ f, isGeoData: true })),
        ]
        for (const { f, isGeoData } of files) {
          if (editableId === f.id) continue
          const vis = isGeoData ? ms.pointFileVisibility?.[f.id] : ms.layerFileVisibility?.[f.id]
          const userVisible = vis !== undefined ? !!vis : !!f.visible
          if (!userVisible) continue
          const features = geo.getLayerFeatures(f.id)
          features.forEach((feat: any, fi: number) => {
            if (!feat?.geometry) return
            const sid = featureSelectionId(feat.properties, f.id, fi)
            if (!ids.has(sid)) return
            parts.push(renderGeometry(
              feat.geometry, (lng, lat) => projectBd(engine, lng, lat)))
          })
        }
      }

      // 装饰图层（store 中 GCJ02）
      if (editableId !== 'decoration-layer') {
        const { decorationFeatures } = useMapStore.getState() as any
        ;(decorationFeatures ?? []).forEach((f: any, i: number) => {
          if (!f?.geometry) return
          const sid = featureSelectionId(f.properties, 'decoration-layer', i)
          if (!ids.has(sid)) return
          parts.push(renderGeometry(
            f.geometry, (lng, lat) => projectGcj(engine, lng, lat)))
        })
      }
      return parts.join('')
    },
  }
}
