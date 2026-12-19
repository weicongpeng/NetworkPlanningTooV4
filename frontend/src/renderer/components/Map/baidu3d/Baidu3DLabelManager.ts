/**
 * 百度 3D 标签渲染（对等 CesiumLabelOverlay / 2D LabelLayoutManager）。
 *
 * 所有图层标签候选统一进 `layoutLabels` 做屏幕空间防重叠布局，再批量画到一张
 * `pointer-events:none` 的 Canvas 上；坐标统一使用 BD-09 直接投影到屏幕。
 * 支持：基站扇区 / 图层文件 / 地理化数据 / 装饰图层（含定位点）。
 */
import { useMapStore } from '../../../store/mapStore'
import { useLayerEditStore } from '../../../store/layerEditStore'
import {
  layoutLabels,
  drawPlacedLabels,
  type LabelCandidateBase,
  type PlacedLabel,
} from '../labelLayoutCore'
import { geometryAnchor, featureSelectionId } from '../cesium/cesiumGeoJson'
import { getFieldValue } from '../../../utils/fieldValue'
import { gcj02ToBd09 } from '../../../utils/coordinate'
import { projectBd } from './baidu3dProjection'
import type { BaiduSectorView, Baidu3DSectorLayer } from './Baidu3DSectorLayer'
import type { Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'
import type { LabelSettings } from '../LabelSettingsModal'

const MAX_CANDIDATES_PER_SOURCE = 1500
const VIEW_PADDING_RATIO = 0.15
const DEFAULT_LABEL_SETTINGS: LabelSettings = {
  content: 'name', color: '#000000', fontSize: 12,
  background: 'halo', backgroundColor: '#ffffff',
}

export interface Baidu3DLabelDeps {
  getEngine: () => any
  getProps: () => any
  getSettings: () => any
  getSectorLayer: (key: 'lte' | 'nr') => Baidu3DSectorLayer | null
  getGeo: () => Baidu3DGeoJsonManager | null
  getSelectionIds: () => Set<string> | null
  getView: () => BaiduSectorView | null
  isHeatmapReplacement: (layerId: string) => boolean
  hostEl: HTMLElement | null
}

function labelSettingsOf(props: any, settings: any, layerId: string): LabelSettings {
  const saved = (props.labelSettingsMap?.[layerId] ?? settings.labelSettingsMap?.[layerId]) as LabelSettings | undefined
  if (saved && saved.content) return saved
  return DEFAULT_LABEL_SETTINGS
}

function inBounds(lng: number, lat: number, bounds: BaiduSectorView['bounds']): boolean {
  if (!bounds) return true
  const padX = (bounds.east - bounds.west) * VIEW_PADDING_RATIO
  const padY = (bounds.north - bounds.south) * VIEW_PADDING_RATIO
  return lng >= Math.min(bounds.west, bounds.east) - padX
    && lng <= Math.max(bounds.west, bounds.east) + padX
    && lat >= Math.min(bounds.south, bounds.north) - padY
    && lat <= Math.max(bounds.south, bounds.north) + padY
}

export class Baidu3DLabelManager {
  private deps: Baidu3DLabelDeps
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private sources = new Map<string, LabelCandidateBase[]>()
  private placements: PlacedLabel[] = []
  private measureCtx: CanvasRenderingContext2D | null = null
  private textWidthCache = new Map<string, number>()
  private layoutQueued = false
  private cssW = 0
  private cssH = 0
  private dpr = 1
  private destroyed = false

  constructor(deps: Baidu3DLabelDeps) {
    this.deps = deps
    if (deps.hostEl) {
      const canvas = document.createElement('canvas')
      canvas.style.position = 'absolute'
      canvas.style.left = '0'
      canvas.style.top = '0'
      canvas.style.width = '100%'
      canvas.style.height = '100%'
      canvas.style.pointerEvents = 'none'
      deps.hostEl.appendChild(canvas)
      this.canvas = canvas
      this.ctx = canvas.getContext('2d')
    }
  }

  /** 根据当前 props / store / 视野重建全部标签源（rAF 合并布局） */
  sync(): void {
    if (this.destroyed) return
    const p = this.deps.getProps()
    const ms = this.deps.getSettings()
    const view = this.deps.getView()
    const bounds = view?.bounds
    const selIds = this.deps.getSelectionIds()
    const editableId = useLayerEditStore.getState().editableLayerId
    const next = new Map<string, LabelCandidateBase[]>()

    // 基站扇区
    for (const key of ['lte', 'nr'] as const) {
      const layerId = key === 'lte' ? 'lte-sectors' : 'nr-sectors'
      const layer = this.deps.getSectorLayer(key)
      if (!layer) continue
      const enabled = !!(p.sectorLabelVisibility?.[layerId] ?? ms.sectorLabelVisibility?.[layerId])
      if (!enabled || !layer.isVisible()) continue
      const ls = labelSettingsOf(p, ms, layerId)
      const cands = layer.labelCandidates(
        view ?? { zoom: 15, centerLat: 23.74, centerLng: 114.7 }, ls)
      if (cands.length > 0) next.set(layerId, cands.slice(0, MAX_CANDIDATES_PER_SOURCE))
    }

    // 图层文件 / 地理化数据
    const files = [
      ...(p.layerFiles ?? []).map((f: any) => ({ f, isGeoData: false })),
      ...(p.pointFiles ?? []).map((f: any) => ({ f, isGeoData: true })),
    ]
    for (const { f, isGeoData } of files) {
      if (editableId === f.id) continue
      const labelVis = isGeoData
        ? ms.pointFileLabelVisibility?.[f.id]
        : ms.layerFileLabelVisibility?.[f.id]
      if (!labelVis) continue
      const layerVis = isGeoData ? ms.pointFileVisibility?.[f.id] : ms.layerFileVisibility?.[f.id]
      const userVisible = layerVis !== undefined ? !!layerVis : !!f.visible
      if (!userVisible || this.deps.isHeatmapReplacement(f.id)) continue
      const ls = labelSettingsOf(p, ms, f.id)
      const features = this.deps.getGeo()?.getLayerFeatures(f.id) ?? []
      const out: LabelCandidateBase[] = []
      for (let fi = 0; fi < features.length; fi++) {
        const feat = features[fi] as any
        if (!feat.geometry) continue
        const anchor = geometryAnchor(feat.geometry)
        if (!anchor) continue
        const lng = anchor[0]
        const lat = anchor[1]
        if (!inBounds(lng, lat, bounds)) continue
        const value = getFieldValue(feat.properties ?? {}, ls.content)
        if (value === undefined || value === null) continue
        const text = String(value)
        if (!text) continue
        const sid = featureSelectionId(feat.properties, f.id, fi)
        out.push({
          id: sid,
          lat,
          lng,
          text,
          fontSize: ls.fontSize || 12,
          fontFamily: ls.fontFamily,
          bold: ls.bold,
          italic: ls.italic,
          shadow: ls.shadow,
          background: ls.background,
          backgroundColor: ls.backgroundColor,
          color: ls.color || '#000000',
          priority: selIds?.has(sid) ? 10 : 0,
        })
      }
      if (out.length > 0) next.set(f.id, out.slice(0, MAX_CANDIDATES_PER_SOURCE))
    }

    // 装饰图层（装饰要素 + 定位点，GCJ02 → BD09）
    const decoEnabled = !!(ms.decorationLabelVisible ?? p.decorationLabelVisible)
    if (decoEnabled && editableId !== 'decoration-layer' && p.decorationLayerVisible !== false) {
      const { decorationFeatures, locationPoints } = useMapStore.getState() as any
      const out: LabelCandidateBase[] = []
      const pushCandidate = (id: string, geomGcj: any, props: Record<string, unknown>) => {
        const anchor = geometryAnchor(geomGcj)
        if (!anchor) return
        const value = getFieldValue(props, 'name')
        const text = value === undefined || value === null ? '' : String(value)
        if (!text) return
        const [lng, lat] = gcj02ToBd09(anchor[0], anchor[1])
        if (!inBounds(lng, lat, bounds)) return
        out.push({
          id, lat, lng, text, fontSize: 12, color: '#000000',
          background: 'halo', backgroundColor: '#ffffff',
          priority: selIds?.has(id) ? 10 : 0,
        })
      }
      ;(decorationFeatures ?? []).forEach((f: any, i: number) => {
        if (!f?.geometry) return
        const sid = featureSelectionId(f.properties, 'decoration-layer', i)
        pushCandidate(sid, f.geometry, f.properties ?? {})
      })
      ;(locationPoints ?? []).forEach((pt: any) => {
        if (pt?.lng == null || pt?.lat == null) return
        const geom = { type: 'Point', coordinates: [pt.lng, pt.lat] }
        pushCandidate(`location-${pt.id}`, geom, { name: pt.label ?? '' })
      })
      if (out.length > 0) next.set('decoration-layer', out.slice(0, MAX_CANDIDATES_PER_SOURCE))
    }

    this.replaceSources(next)
  }

  private replaceSources(next: Map<string, LabelCandidateBase[]>): void {
    let changed = next.size !== this.sources.size
    if (!changed) {
      for (const [k, v] of next) {
        const old = this.sources.get(k)
        if (!old || old.length !== v.length) { changed = true; break }
        if (JSON.stringify(old) !== JSON.stringify(v)) { changed = true; break }
      }
    }
    if (!changed) return
    this.sources = next
    this.requestLayout()
  }

  private requestLayout(): void {
    if (this.layoutQueued || this.destroyed) return
    this.layoutQueued = true
    requestAnimationFrame(() => {
      this.layoutQueued = false
      if (!this.destroyed) this.layout()
    })
  }

  private syncSize(): boolean {
    const canvas = this.canvas
    const ctx = this.ctx
    if (!canvas || !ctx) return false
    const container = this.deps.getEngine()?.container as HTMLElement | undefined
    const w = container?.clientWidth || canvas.clientWidth || 0
    const h = container?.clientHeight || canvas.clientHeight || 0
    if (!(w > 0) || !(h > 0)) return false
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr)
    if (w !== this.cssW || h !== this.cssH || dpr !== this.dpr || canvas.width !== bw || canvas.height !== bh) {
      this.cssW = w
      this.cssH = h
      this.dpr = dpr
      canvas.width = bw
      canvas.height = bh
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    return true
  }

  private project(lat: number, lng: number): { x: number; y: number } | null {
    const engine = this.deps.getEngine()
    if (!engine) return null
    return projectBd(engine, lng, lat)
  }

  private measureText(text: string, font: string): number {
    const key = `${font}|${text}`
    const cached = this.textWidthCache.get(key)
    if (cached !== undefined) return cached
    if (!this.measureCtx) {
      this.measureCtx = document.createElement('canvas').getContext('2d')
    }
    if (this.measureCtx) {
      this.measureCtx.font = font
      const width = this.measureCtx.measureText(text).width
      if (this.textWidthCache.size > 5000) this.textWidthCache.clear()
      this.textWidthCache.set(key, width)
      return width
    }
    return text.length * 12 * 0.9
  }

  private layout(): void {
    if (!this.syncSize() || !this.ctx) return
    this.placements = layoutLabels({
      sources: this.sources,
      width: this.cssW,
      height: this.cssH,
      project: (lat, lng) => this.project(lat, lng),
      measureText: (text, font) => this.measureText(text, font),
    })
    this.draw()
  }

  private draw(): void {
    const ctx = this.ctx
    if (!ctx || !this.syncSize()) return
    ctx.clearRect(0, 0, this.cssW, this.cssH)
    if (this.placements.length === 0) return
    drawPlacedLabels(ctx, this.placements, (lat, lng) => this.project(lat, lng), {
      width: this.cssW,
      height: this.cssH,
    })
  }

  /** 相机移动时按已有布局重绘（不重排） */
  drawNow(): void {
    if (!this.destroyed) this.draw()
  }

  clear(): void {
    this.sources.clear()
    this.placements = []
    this.draw()
  }

  destroy(): void {
    this.destroyed = true
    try { this.canvas?.remove() } catch { /* ignore */ }
    this.canvas = null
    this.ctx = null
    this.sources.clear()
    this.placements = []
  }
}
