/**
 * 百度 3D 图层文件 / 地理化数据渲染器（一个文件 = 三个 mapv-three 图层）。
 *
 * 输入 FeatureCollection 已转为 BD-09。面/线/点分别走 Polygon / Polyline / SimplePoint，
 * 逐要素颜色走 vertexColors；样式优先级与 2D / Cesium 一致（见 baidu3dStyle）。
 * 选中高亮只改描边为红色（2D 口径，不加整面填充）。
 */
import type { LayerColorSettings, ThematicSettings } from '../LabelSettingsModal'
import { featureSelectionId } from '../cesium/cesiumGeoJson'
import { resolveBaiduFeatureStyle, type BaiduGeomKind } from './baidu3dStyle'
import { sameSelection } from '../cesium/CesiumSectorLayer'
import { readEventAttr, readEventPixel } from './Baidu3DSectorLayer'
import { computeThematicStats, type ThematicStats } from '../../../utils/thematicStats'
import { geometryBoundsBd, geometryHitAt } from './baidu3dGeometryHit'

const SELECTED_STROKE_COLOR = '#ef4444'

interface GeoFeature {
  type: string
  geometry?: { type: string; coordinates: any }
  properties?: Record<string, unknown>
}

export interface BaiduGeoJsonConfig {
  visible: boolean
  color: LayerColorSettings | null
  thematic: ThematicSettings | null
}

function geomKindOf(type: string): BaiduGeomKind | null {
  if (type === 'Point' || type === 'MultiPoint') return 'point'
  if (type === 'LineString' || type === 'MultiLineString') return 'line'
  if (type === 'Polygon' || type === 'MultiPolygon') return 'polygon'
  return null
}

export class Baidu3DGeoJsonLayer {
  private mod: any
  private engine: any
  private layerId: string
  private polygonLayer: any = null
  private lineLayer: any = null
  private pointLayer: any = null
  private fc: { features: GeoFeature[] } | null = null
  private visible = true
  private color: LayerColorSettings | null = null
  private thematic: ThematicSettings | null = null
  private selectionIds: Set<string> | null = null
  private raf = 0
  private featureBounds: Array<{ south: number; west: number; north: number; east: number } | null> | null = null
  private destroyed = false
  private onFeatureClick: (layerId: string, feature: GeoFeature, selectionId: string, pixel: { x: number; y: number }) => void

  constructor(
    mod: any, engine: any, layerId: string,
    onFeatureClick: (layerId: string, feature: GeoFeature, selectionId: string, pixel: { x: number; y: number }) => void,
  ) {
    this.mod = mod
    this.engine = engine
    this.layerId = layerId
    this.onFeatureClick = onFeatureClick
    this.polygonLayer = engine.add(new mod.Polygon({
      vertexColors: true, transparent: true, opacity: 0.85, zOffset: 1,
      depthTest: false, depthWrite: false, renderOrder: 90,
    }))
    this.lineLayer = engine.add(new mod.Polyline({
      vertexColors: true, lineWidth: 2, height: 1.5, transparent: true, opacity: 0.95,
      depthTest: false, depthWrite: false,
    }))
    try {
      if (this.lineLayer?._object) this.lineLayer._object.renderOrder = 91
    } catch { /* ignore */ }
    this.pointLayer = engine.add(new mod.SimplePoint({
      vertexColors: true, vertexSizes: true, transparent: true, size: 8,
      depthTest: false, depthWrite: false, renderOrder: 92,
    }))
    for (const layer of [this.polygonLayer, this.lineLayer, this.pointLayer]) {
      layer.addEventListener('click', (event: any) => {
        if (this.destroyed) return
        const fi = Number(readEventAttr(event, '__fi'))
        const feature = this.fc?.features?.[fi]
        if (!feature) return
        event?.stopPropagation?.()
        this.onFeatureClick(
          this.layerId, feature, featureSelectionId(feature.properties, this.layerId, fi),
          readEventPixel(event))
      })
    }
    this.applyVisibility()
  }

  setData(fc: { features: GeoFeature[] } | null): void {
    this.fc = fc
    this.featureBounds = null
    this.scheduleRebuild()
  }

  setConfig(cfg: BaiduGeoJsonConfig): void {
    if (cfg.visible !== this.visible) {
      this.visible = cfg.visible
      this.applyVisibility()
    }
    this.color = cfg.color
    this.thematic = cfg.thematic
    this.scheduleRebuild()
  }

  setSelectionIds(ids: Set<string> | null): void {
    if (sameSelection(this.selectionIds, ids)) return
    this.selectionIds = ids
    this.scheduleRebuild()
  }

  isVisible(): boolean { return this.visible }
  getFeatures(): GeoFeature[] { return this.fc?.features ?? [] }

  /** 手形工具重叠拾取：返回点击 BD-09 坐标附近命中的全部要素（米制容差） */
  getFeaturesAtPoint(
    lngBd: number, latBd: number, tolMeters: number,
  ): Array<{ feature: GeoFeature; index: number }> {
    if (!this.fc?.features?.length) return []
    if (!this.featureBounds) {
      this.featureBounds = this.fc.features.map((f) => geometryBoundsBd(f.geometry))
    }
    const dLat = tolMeters / 111320
    const dLng = tolMeters / (111320 * Math.max(0.2, Math.cos((latBd * Math.PI) / 180)))
    const out: Array<{ feature: GeoFeature; index: number }> = []
    for (let i = 0; i < this.fc.features.length; i++) {
      const b = this.featureBounds[i]
      if (!b) continue
      if (latBd < b.south - dLat || latBd > b.north + dLat) continue
      if (lngBd < b.west - dLng || lngBd > b.east + dLng) continue
      const f = this.fc.features[i]
      if (!geometryHitAt(f.geometry, lngBd, latBd, tolMeters)) continue
      out.push({ feature: f, index: i })
    }
    return out
  }

  getThematicStats(): ThematicStats | null {
    return computeThematicStats(
      this.thematic,
      (this.fc?.features ?? []).map((f) => (f.properties ?? {})),
    )
  }

  private applyVisibility(): void {
    for (const layer of [this.polygonLayer, this.lineLayer, this.pointLayer]) {
      if (layer) layer.visible = this.visible
    }
    this.engine.requestRender()
  }

  private scheduleRebuild(): void {
    if (this.destroyed || this.raf) return
    this.raf = requestAnimationFrame(() => {
      this.raf = 0
      if (!this.destroyed) this.rebuild()
    })
  }

  private isSelected(fi: number, feature: GeoFeature): boolean {
    if (!this.selectionIds) return false
    return this.selectionIds.has(featureSelectionId(feature.properties, this.layerId, fi))
  }

  private rebuild(): void {
    if (this.destroyed || !this.polygonLayer) return
    const polygonFeatures: any[] = []
    const lineFeatures: any[] = []
    const pointFeatures: any[] = []
    let fillOpacity = 0

    const features = this.fc?.features ?? []
    for (let fi = 0; fi < features.length; fi++) {
      const f = features[fi]
      if (!f.geometry) continue
      const kind = geomKindOf(f.geometry.type)
      if (!kind) continue
      const style = resolveBaiduFeatureStyle(f, kind, this.color, this.thematic)
      const selected = this.isSelected(fi, f)
      const strokeColor = selected ? SELECTED_STROKE_COLOR : style.strokeColor
      const strokeWidth = selected ? Math.max(4, style.strokeWidth) : style.strokeWidth
      const props = { ...(f.properties ?? {}), __fi: fi }
      const c = f.geometry.coordinates

      if (kind === 'point') {
        const list: any[] = f.geometry.type === 'Point' ? [c] : c
        for (const p of list) {
          if (!Array.isArray(p)) continue
          pointFeatures.push({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: p },
            properties: {
              ...props,
              color: style.fillColor,
              size: Math.max(4, style.pointSize),
            },
          })
        }
        continue
      }

      if (kind === 'line') {
        const list: any[] = f.geometry.type === 'LineString' ? [c] : c
        for (const line of list) {
          if (!Array.isArray(line) || line.length < 2) continue
          lineFeatures.push({
            type: 'Feature',
            geometry: { type: 'LineString', coordinates: line },
            properties: { ...props, color: strokeColor, __lineWidth: strokeWidth },
          })
        }
        continue
      }

      // 面：填充 + 描边（描边走 Polyline，支持逐要素颜色与选中红框）
      const polygons: any[] = f.geometry.type === 'Polygon' ? [c] : c
      for (const rings of polygons) {
        if (!Array.isArray(rings) || rings.length === 0) continue
        if (!style.noFill && style.fillOpacity > 0) {
          fillOpacity = Math.max(fillOpacity, style.fillOpacity)
          polygonFeatures.push({
            type: 'Feature',
            geometry: { type: 'Polygon', coordinates: rings },
            properties: { ...props, color: style.fillColor },
          })
        }
        if (!style.noStroke || selected) {
          for (const ring of rings) {
            if (!Array.isArray(ring) || ring.length < 2) continue
            lineFeatures.push({
              type: 'Feature',
              geometry: { type: 'LineString', coordinates: ring },
              properties: { ...props, color: strokeColor, __lineWidth: strokeWidth },
            })
          }
        }
      }
    }

    const setSource = (layer: any, featuresOut: any[], attrs: string[]) => {
      const source = this.mod.GeoJSONDataSource.fromGeoJSON({
        type: 'FeatureCollection', features: featuresOut,
      })
      for (const a of attrs) source.defineAttribute(a)
      layer.dataSource = source
      layer.visible = this.visible && featuresOut.length > 0
    }
    setSource(this.polygonLayer, polygonFeatures, ['color'])
    setSource(this.lineLayer, lineFeatures, ['color'])
    setSource(this.pointLayer, pointFeatures, ['color', 'size'])
    try { this.polygonLayer.opacity = Math.max(0.05, Math.min(1, fillOpacity || 0.85)) } catch { /* ignore */ }
    try { this.lineLayer.lineWidth = 2 } catch { /* ignore */ }
    this.engine.requestRender()
  }

  destroy(): void {
    this.destroyed = true
    if (this.raf) cancelAnimationFrame(this.raf)
    this.raf = 0
    for (const layer of [this.polygonLayer, this.lineLayer, this.pointLayer]) {
      try { if (layer) this.engine.remove(layer) } catch { /* ignore */ }
    }
    this.polygonLayer = null
    this.lineLayer = null
    this.pointLayer = null
    this.fc = null
  }
}
