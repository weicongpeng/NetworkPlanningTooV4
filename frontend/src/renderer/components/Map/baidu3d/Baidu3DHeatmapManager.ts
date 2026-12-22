/**
 * 百度 3D 热力图层管理器（对等 CesiumHeatmapLayer / 2D HeatmapLayerManager）。
 *
 * - 栅格模式：复用 2D/Cesium 的 `computeHeatComputation` + `renderHeatRaster`，把同一张位图
 *   用 mapvthree `GroundOverlay` 铺在 BD-09 地理矩形上（计算结果坐标统一转 BD-09）
 * - 原始采样模式：屏幕空间 canvas 逐点色斑（与 2D/Cesium 同画法），随相机重绘
 * - 边界裁剪/统计/图例/预览/替换模式与 CesiumMap 同口径
 */
import {
  computeHeatComputation,
  renderHeatRaster,
  heatSettingsSignature,
  fingerprintHeatPoints,
  type HeatmapStats,
} from '../HeatmapLayerManager'
import { DEFAULT_HEATMAP_SETTINGS, type HeatmapSettings } from '../LabelSettingsModal'
import type { HeatPoint } from '../../../utils/heatmap'
import { buildGradientLut, resolveHeatGradient, resolveLevelGradient } from '../../../utils/heatmap'
import {
  collectBoundaryPolygons,
  collectGeoDataPolygons,
  type HeatBoundary,
} from '../../../utils/heatSurface'
import { layerApi, dataApi } from '../../../services/api'
import { useMapDataCacheStore } from '../../../store/mapDataCacheStore'
import { useMapStore } from '../../../store/mapStore'
import { gcj02ToBd09 } from '../../../utils/coordinate'
import { geometryAnchor } from '../cesium/cesiumGeoJson'
import { getFieldValue, toNumber } from '../../../utils/fieldValue'
import { resolveSectorField } from '../../../config/sector-config'
import type { RenderSectorData } from '../../../services/mapDataService'
import { Baidu3DSamplesOverlay } from './baidu3dSamplesOverlay'

interface HeatEntry {
  layerId: string
  overlay: any | null
  samples: Baidu3DSamplesOverlay | null
  stats: HeatmapStats | null
  rendered: boolean
  destroyed: boolean
}

export interface Baidu3DHeatmapDeps {
  getMod: () => any
  getEngine: () => any
  getSamplesHost: () => HTMLElement | null
  getProps: () => any
  getSettings: () => any
  getSectorLayer: (key: 'lte' | 'nr') => any | null
  getLayerFeatures: (layerId: string) => any[]
  isSourceVisible: (layerId: string) => boolean
  onVisibilityChanged: () => void
  onBusy: (delta: 1 | -1) => void
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

function toBdBoundary(polygons: HeatBoundary): HeatBoundary {
  return polygons.map((rings) => rings.map((ring) => ring.map(([lng, lat]) => {
    const [bLng, bLat] = gcj02ToBd09(lng, lat)
    return [bLng, bLat]
  })))
}

export class Baidu3DHeatmapManager {
  private deps: Baidu3DHeatmapDeps
  private entries = new Map<string, HeatEntry>()
  private preview = new Map<string, HeatmapSettings | null>()
  private tokens = new Map<string, number>()
  private reqSig = new Map<string, string>()

  constructor(deps: Baidu3DHeatmapDeps) {
    this.deps = deps
  }

  getEffectiveHeatSettings(layerId: string): HeatmapSettings | undefined {
    if (this.preview.has(layerId)) return this.preview.get(layerId) ?? undefined
    return this.deps.getSettings().heatmapSettingsMap?.[layerId] as HeatmapSettings | undefined
  }

  /** 热力替换模式：热力启用且不显示原图层 */
  isHeatmapReplacement(layerId: string): boolean {
    const hs = this.getEffectiveHeatSettings(layerId)
    return !!(hs?.enabled && hs?.field && !hs?.showOriginal)
  }

  getStats(layerId: string): HeatmapStats | null {
    return this.entries.get(layerId)?.stats ?? null
  }

  setHeatmapSettings(layerId: string, settings: HeatmapSettings | null): void {
    this.preview.delete(layerId)
    void this.renderHeatmapFor(layerId, settings)
    this.deps.onVisibilityChanged()
  }

  previewHeatmapSettings(layerId: string, settings: HeatmapSettings | null): void {
    const committed = this.deps.getSettings().heatmapSettingsMap?.[layerId] as HeatmapSettings | undefined
    const previewSig = settings ? heatSettingsSignature(settings) : null
    const committedSig = committed ? heatSettingsSignature(committed) : null
    if (previewSig === committedSig) this.preview.delete(layerId)
    else this.preview.set(layerId, settings)
    void this.renderHeatmapFor(layerId, settings)
    this.deps.onVisibilityChanged()
  }

  /** 幂等重放全部热力设置（设置/数据/显隐变化后调用） */
  replayHeatmaps(forceIds?: Set<string>): void {
    const settingsMap = { ...(this.deps.getSettings().heatmapSettingsMap ?? {}) } as Record<string, HeatmapSettings>
    for (const [layerId, preview] of this.preview) {
      if (preview) settingsMap[layerId] = preview
      else delete settingsMap[layerId]
    }
    for (const [layerId, settings] of Object.entries(settingsMap)) {
      if (!settings?.enabled || !settings.field) continue
      if (!this.isActive(layerId)) continue
      const sig = heatSettingsSignature(settings)
      const entry = this.entries.get(layerId)
      if (!forceIds?.has(layerId) && entry?.rendered && this.reqSig.get(layerId) === sig) continue
      this.reqSig.set(layerId, sig)
      void this.renderHeatmapFor(layerId, settings)
    }
    for (const [layerId, entry] of [...this.entries]) {
      if (!settingsMap[layerId]?.enabled || !this.isActive(layerId)) {
        this.cancelPending(layerId)
        this.destroyEntry(layerId, entry)
        this.entries.delete(layerId)
        this.reqSig.delete(layerId)
      }
    }
  }

  private isActive(layerId: string): boolean {
    return this.deps.isSourceVisible(layerId)
  }

  private cancelPending(layerId: string): void {
    this.tokens.set(layerId, (this.tokens.get(layerId) ?? 0) + 1)
  }

  private ensureEntry(layerId: string): HeatEntry {
    let entry = this.entries.get(layerId)
    if (!entry) {
      entry = { layerId, overlay: null, samples: null, stats: null, rendered: false, destroyed: false }
      this.entries.set(layerId, entry)
    }
    return entry
  }

  private destroyEntry(layerId: string, entry: HeatEntry): void {
    entry.destroyed = true
    this.removeVisual(entry)
    entry.stats = null
    entry.rendered = false
    void layerId
  }

  private removeVisual(entry: HeatEntry): void {
    const engine = this.deps.getEngine()
    if (entry.overlay && engine) {
      try { engine.remove(entry.overlay) } catch { /* ignore */ }
    }
    entry.overlay = null
    try { entry.samples?.destroy() } catch { /* ignore */ }
    entry.samples = null
  }

  private async renderHeatmapFor(layerId: string, settings: HeatmapSettings | null): Promise<void> {
    this.cancelPending(layerId)
    const token = this.tokens.get(layerId) ?? 0
    const entry = this.entries.get(layerId)
    if (!settings?.enabled || !settings.field || !this.isActive(layerId)) {
      if (entry) { this.destroyEntry(layerId, entry); this.entries.delete(layerId) }
      this.reqSig.delete(layerId)
      return
    }
    const targetEntry = this.ensureEntry(layerId)
    this.deps.onBusy(1)
    try {
      await nextPaint()
      if (this.tokens.get(layerId) !== token || targetEntry.destroyed) return
      const boundary = await this.loadHeatBoundary(settings)
      if (this.tokens.get(layerId) !== token || targetEntry.destroyed) return
      const points = this.collectHeatPoints(layerId, settings.field)
      this.renderIntoEntry(targetEntry, points, settings, boundary)
    } finally {
      this.deps.onBusy(-1)
    }
  }

  private collectHeatPoints(layerId: string, field: string): HeatPoint[] {
    const out: HeatPoint[] = []
    if (layerId === 'lte-sectors' || layerId === 'nr-sectors') {
      const key = layerId === 'lte-sectors' ? 'lte' : 'nr'
      const layer = this.deps.getSectorLayer(key)
      const realField = resolveSectorField(field)
      for (const s of (layer?.getAllSectors() ?? []) as RenderSectorData[]) {
        const w = toNumber((s as unknown as Record<string, unknown>)[realField])
        if (w === null || !Number.isFinite(s.displayLat) || !Number.isFinite(s.displayLng)) continue
        if (s.displayLat === 0 && s.displayLng === 0) continue
        const [lng, lat] = gcj02ToBd09(s.displayLng, s.displayLat)
        out.push({ lat, lng, weight: w })
      }
      return out
    }
    if (layerId === 'decoration-layer') {
      const { decorationFeatures } = useMapStore.getState() as any
      for (const f of (decorationFeatures ?? []) as any[]) {
        const props = f.properties ?? {}
        const w = toNumber(getFieldValue(props, field))
        if (w === null) continue
        const anchor = geometryAnchor(f.geometry)
        if (!anchor) continue
        const [lng, lat] = gcj02ToBd09(anchor[0], anchor[1])
        out.push({ lat, lng, weight: w })
      }
      return out
    }
    for (const f of this.deps.getLayerFeatures(layerId)) {
      const props = (f.properties ?? {}) as Record<string, unknown>
      const w = toNumber(getFieldValue(props, field))
      if (w === null) continue
      const anchor = geometryAnchor((f as any).geometry)
      if (!anchor) continue
      out.push({ lat: anchor[1], lng: anchor[0], weight: w })
    }
    return out
  }

  private async loadHeatBoundary(settings: HeatmapSettings): Promise<HeatBoundary | null> {
    const layerId = settings.boundaryLayerId
    if (!layerId) return null
    try {
      let polygons: HeatBoundary | null = null
      if ((settings.boundarySource ?? 'mapinfo') === 'excel') {
        const resp = await dataApi.get(settings.boundaryDataId ?? '')
        polygons = collectGeoDataPolygons(resp?.data)
      } else {
        let geojson: any = useMapDataCacheStore.getState().layers[layerId]?.geojson
        if (!geojson && settings.boundaryDataId) {
          const resp = await layerApi.getLayerData(settings.boundaryDataId, layerId)
          if (resp.success && resp.data) geojson = resp.data
        }
        polygons = collectBoundaryPolygons(geojson)
      }
      return polygons ? toBdBoundary(polygons) : null
    } catch (e) {
      console.warn('[Baidu3DHeatmap] 热力边界加载失败:', layerId, e)
      return null
    }
  }

  private renderIntoEntry(
    entry: HeatEntry,
    points: HeatPoint[],
    settings: HeatmapSettings,
    boundary: HeatBoundary | null,
  ): void {
    const mod = this.deps.getMod()
    const engine = this.deps.getEngine()
    if (!mod || !engine || entry.destroyed) return
    const comp = computeHeatComputation(points, settings)
    if (!comp) {
      this.removeVisual(entry)
      entry.stats = null
      entry.rendered = true
      return
    }
    entry.rendered = true
    if (comp.isOriginal) {
      if (entry.overlay) {
        try { engine.remove(entry.overlay) } catch { /* ignore */ }
        entry.overlay = null
      }
      if (!entry.samples) {
        const host = this.deps.getSamplesHost()
        if (host) entry.samples = new Baidu3DSamplesOverlay(engine, host)
      }
      entry.samples?.setData({
        points: comp.normalized.points,
        pointRadii: comp.pointRadii,
        mapValue: comp.mapValue,
        lut: buildGradientLut(resolveLevelGradient(
          resolveHeatGradient(settings.colorScheme, settings.colorDirection),
          comp.stats.levels,
          settings.colorDirection,
        )),
        opacity: settings.opacity ?? 1,
        boundary,
        detail: settings.detail ?? DEFAULT_HEATMAP_SETTINGS.detail!,
        discreteLevels: settings.discrete
          ? Math.max(2, settings.inflections ?? DEFAULT_HEATMAP_SETTINGS.inflections!)
          : 0,
        smooth: settings.smooth,
      })
      entry.stats = comp.stats
      this.deps.getEngine()?.requestRender?.()
      return
    }
    entry.samples?.setData(null)
    try { entry.samples?.destroy() } catch { /* ignore */ }
    entry.samples = null
    const raster = renderHeatRaster(comp, settings, boundary)
    if (!raster) {
      this.removeVisual(entry)
      entry.stats = comp.stats
      return
    }
    const bounds: [[number, number], [number, number]] = [
      [raster.bounds.west, raster.bounds.south],
      [raster.bounds.east, raster.bounds.north],
    ]
    const opacity = settings.opacity ?? 1
    try {
      if (entry.overlay) {
        entry.overlay.bounds = bounds
        entry.overlay.url = raster.canvas
        entry.overlay.opacity = opacity
      } else {
        entry.overlay = engine.add(new mod.GroundOverlay({
          bounds,
          url: raster.canvas,
          type: 'canvas',
          opacity,
        }))
      }
    } catch (e) {
      console.warn('[Baidu3DHeatmap] 热力面贴图失败:', e)
      this.removeVisual(entry)
      entry.stats = comp.stats
      return
    }
    entry.stats = comp.stats
    engine.requestRender()
  }

  drawSamplesNow(): void {
    for (const entry of this.entries.values()) entry.samples?.drawNow()
  }

  destroy(): void {
    for (const [layerId, entry] of [...this.entries]) {
      this.cancelPending(layerId)
      this.destroyEntry(layerId, entry)
    }
    this.entries.clear()
    this.preview.clear()
    this.reqSig.clear()
  }
}

export { fingerprintHeatPoints }
