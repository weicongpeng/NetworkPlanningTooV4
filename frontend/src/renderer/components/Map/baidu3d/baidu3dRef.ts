/**
 * 百度 3D 地图的 OnlineMapRef 命令式接口实现（与 OnlineMap / CesiumMap 同构）。
 * 未实现能力（测距、圈选、热力、编辑、标签等）为 no-op，与 CesiumMap 早期阶段一致。
 */
import type { OnlineMapRef } from '../OnlineMap'
import { gcj02ToBd09 } from '../../../utils/coordinate'
import { emptyBounds, hasBounds, extendBounds, extendBoundsWithPoint } from '../cesium/cesiumGeoJson'
import type { PlanningHighlight } from '../cesium/cesiumHighlight'
import type { BaiduSectorView, Baidu3DSectorLayer } from './Baidu3DSectorLayer'
import type { Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'
import type { Baidu3DMapTools } from './Baidu3DMapTools'
import type { Baidu3DSelectionSession } from './Baidu3DSelectionSession'
import type { Baidu3DEditSession } from './Baidu3DEditSession'
import type { Baidu3DHeatmapManager } from './Baidu3DHeatmapManager'
import { zoomToRange } from './baidu3dGeo'

type LayerKey = 'lte' | 'nr'

export interface Baidu3DRefContext {
  getEngine: () => any
  getContainer: () => HTMLDivElement | null
  getView: () => BaiduSectorView | null
  mapFov: () => number
  getSectorLayer: (key: LayerKey) => Baidu3DSectorLayer | null
  geo: () => Baidu3DGeoJsonManager | null
  syncAll: () => void
  getSelectionIds: () => Set<string> | null
  setSelectionIds: (ids: Set<string> | null) => void
  getHighlight: () => PlanningHighlight
  setHighlight: (hl: PlanningHighlight) => void
  setWhitelist: (w: Set<string> | null) => void
  setVisibility: (key: LayerKey, visible: boolean) => void
  setSectorColorOverride: (layerId: string, settings: any) => void
  refreshSectorColors: () => void
  jumpTo: (gcjLat: number, gcjLng: number, zoom?: number, immediate?: boolean) => void
  getMapTools: () => Baidu3DMapTools | null
  getSelectionSession: () => Baidu3DSelectionSession | null
  getEditSession: () => Baidu3DEditSession | null
  heatmaps: () => Baidu3DHeatmapManager | null
  setMeasureMode: (enabled: boolean) => void
  syncLabels: () => void
  setFrequencyVisible: (networkType: 'LTE' | 'NR', frequency: number, visible: boolean) => void
}

export function createBaidu3DRef(ctx: Baidu3DRefContext): OnlineMapRef {
  const noop = () => {}
  const { getEngine, getContainer, geo: getGeo } = ctx

  const fitRect = (west: number, south: number, east: number, north: number) => {
    const engine = getEngine()
    if (!engine) return
    const cLng = (west + east) / 2
    const cLat = (south + north) / 2
    const spanLng = Math.max(1e-4, east - west)
    const spanLat = Math.max(1e-4, north - south)
    const h = getContainer()?.clientHeight || 600
    const w = getContainer()?.clientWidth || 800
    const zoom = Math.max(3, Math.min(18, Math.min(
      Math.log2((360 * w) / (spanLng * 256)),
      Math.log2((360 * h) / (spanLat * 256))) - 0.5))
    engine.map.lookAt([cLng, cLat], {
      range: zoomToRange(zoom, cLat, h, ctx.mapFov()),
      pitch: engine.map.getPitch?.() ?? 0,
      heading: engine.map.getHeading?.() ?? 0,
    })
    engine.requestRender?.()
  }

  return {
    flyTo: (latLng, zoom, duration = 1.5) => {
      const engine = getEngine()
      if (!engine) return
      const [bLng, bLat] = gcj02ToBd09(latLng[1], latLng[0])
      const h = getContainer()?.clientHeight || 600
      const range = zoom !== undefined ? zoomToRange(zoom, latLng[0], h, ctx.mapFov()) : engine.map.getRange()
      const opts = {
        range,
        pitch: engine.map.getPitch?.() ?? 0,
        heading: engine.map.getHeading?.() ?? 0,
      }
      if (duration === 0) engine.map.lookAt([bLng, bLat], opts)
      else engine.map.flyTo([bLng, bLat], { ...opts, duration: Math.max(200, duration * 1000) })
    },
    fitBounds: (latLngs) => {
      if (latLngs.length === 0) return
      const bd = latLngs.map(([lat, lng]) => gcj02ToBd09(lng, lat))
      const lngs = bd.map((p) => p[0])
      const lats = bd.map((p) => p[1])
      fitRect(Math.min(...lngs), Math.min(...lats), Math.max(...lngs), Math.max(...lats))
    },
    setSearchMarker: (marker) => ctx.getMapTools()?.setSearchMarker(marker),
    clearSearchMarker: () => ctx.getMapTools()?.clearSearchMarker(),
    setLayerVisibility: (layer, visible) => {
      ctx.setVisibility(layer === 'lte' ? 'lte' : 'nr', visible)
      ctx.syncAll()
    },
    setSectorLabelVisibility: () => ctx.syncLabels(),
    setPointFileLabelVisibility: () => ctx.syncLabels(),
    setMapInfoLayerVisibility: () => ctx.syncLabels(),
    refreshLayerData: async (layerId) => {
      await getGeo()?.refreshLayerData(layerId)
    },
    setMapType: noop,
    setLayerFileLabelVisibility: () => ctx.syncLabels(),
    setLayerColorSettings: noop,
    setSectorColorSettings: (layerId, settings) => {
      ctx.setSectorColorOverride(layerId, settings)
      ctx.syncAll()
    },
    getPciRenderStats: () => null,
    refreshSectorColors: () => {
      ctx.refreshSectorColors()
      ctx.syncAll()
    },
    setLayerThematicSettings: noop,
    setSectorThematicSettings: () => ctx.syncAll(),
    setLayerHeatmapSettings: (fileId, settings) => ctx.heatmaps()?.setHeatmapSettings(fileId, settings),
    setSectorHeatmapSettings: (layerId, settings) => ctx.heatmaps()?.setHeatmapSettings(layerId, settings),
    previewHeatmapSettings: (layerId, settings) => ctx.heatmaps()?.previewHeatmapSettings(layerId, settings),
    previewLabelSettings: noop,
    previewColorSettings: noop,
    previewThematicSettings: noop,
    getHeatmapStats: (layerId) => ctx.heatmaps()?.getStats(layerId) ?? null,
    replayHeatmapSettings: () => ctx.heatmaps()?.replayHeatmaps(),
    getSectorThematicStats: (layerId) => {
      const key: LayerKey | null = layerId === 'lte-sectors' ? 'lte' : layerId === 'nr-sectors' ? 'nr' : null
      return key ? ctx.getSectorLayer(key)?.getThematicStats() ?? null : null
    },
    getLayerThematicStats: (fileId) => {
      const key: LayerKey | null = fileId === 'lte-sectors' ? 'lte' : fileId === 'nr-sectors' ? 'nr' : null
      if (key) return ctx.getSectorLayer(key)?.getThematicStats() ?? null
      return getGeo()?.getLayer(fileId)?.getThematicStats() ?? null
    },
    toggleMapType: noop,
    setFrequencyVisibility: (networkType, frequency, visible) => ctx.setFrequencyVisible(networkType, frequency, visible),
    setCustomLayerVisibility: noop,
    setDecorationLabelVisibility: () => ctx.syncLabels(),
    setBaseMapVisibility: noop,
    refreshData: async () => {
      ctx.syncAll()
      await getGeo()?.refreshData()
    },
    addLocationMarker: (marker) => ctx.getMapTools()?.addLocationMarker(marker.lng, marker.lat),
    clearLocationMarkers: () => ctx.getMapTools()?.clearCapture(),
    clearMeasurements: () => ctx.getMapTools()?.clearMeasure(),
    setLayerFileLabelSettings: () => ctx.syncLabels(),
    setMeasureMode: (enabled) => ctx.setMeasureMode(enabled),
    setNeighborHighlight: (config) => {
      ctx.setHighlight({ ...ctx.getHighlight(), neighbor: config })
      ctx.syncAll()
    },
    clearNeighborHighlight: () => {
      ctx.setHighlight({ ...ctx.getHighlight(), neighbor: null })
      ctx.syncAll()
    },
    setSectorIdWhitelist: (whitelist) => {
      ctx.setWhitelist(whitelist)
      ctx.syncAll()
    },
    clearSectorIdWhitelist: () => {
      ctx.setWhitelist(null)
      ctx.syncAll()
    },
    setPCIHighlightMode: (config) => {
      ctx.setHighlight({ ...ctx.getHighlight(), pci: config })
      ctx.syncAll()
    },
    clearPCIHighlight: () => {
      ctx.setHighlight({ ...ctx.getHighlight(), pci: null })
      ctx.syncAll()
    },
    setTACHighlightMode: (config) => {
      ctx.setHighlight({ ...ctx.getHighlight(), tac: config })
      ctx.syncAll()
    },
    clearSelectionHighlight: () => {
      const sel = ctx.getSelectionSession()
      if (sel) sel.clearSelection()
      else { ctx.setSelectionIds(null); ctx.syncAll() }
    },
    setSelectionHighlight: (ids) => {
      ctx.setSelectionIds(ids)
      ctx.syncAll()
    },
    focusLayer: (fileId) => {
      const engine = getEngine()
      if (!engine) return
      const b = emptyBounds()
      if (fileId === 'lte-sectors' || fileId === 'nr-sectors') {
        const key: LayerKey = fileId === 'lte-sectors' ? 'lte' : 'nr'
        for (const s of ctx.getSectorLayer(key)?.getAllSectors() ?? []) {
          if ((s.displayLat === 0 && s.displayLng === 0)
            || Math.abs(s.displayLng) > 180 || Math.abs(s.displayLat) > 90) continue
          const [bLng, bLat] = gcj02ToBd09(s.displayLng, s.displayLat)
          extendBoundsWithPoint(b, bLng, bLat)
        }
      } else {
        for (const f of getGeo()?.getLayerFeatures(fileId) ?? []) extendBounds(b, (f as any).geometry)
      }
      if (!hasBounds(b)) return
      fitRect(b.west, b.south, b.east, b.north)
    },
    locateLayerFeature: async (opts) => {
      const findLayer = () => {
        const l = getGeo()?.getLayer(opts.layerId)
        return l && l.isVisible() && l.getFeatures().length > 0 ? l : null
      }
      let layer = findLayer()
      const deadline = Date.now() + 30000
      while (!layer && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200))
        layer = findLayer()
      }
      if (!layer) {
        console.warn('[Baidu3DMap] locateLayerFeature: 图层未加载或不可见', opts.layerId)
        return false
      }
      const next = new Set(ctx.getSelectionIds() ?? [])
      next.add(String(opts.featureId))
      ctx.setSelectionIds(next)
      if (opts.bounds) {
        const [[s, w], [n, e]] = opts.bounds
        const [bLng, bLat] = gcj02ToBd09((w + e) / 2, (s + n) / 2)
        const engine = getEngine()
        if (engine) {
          const h = getContainer()?.clientHeight || 600
          engine.map.lookAt([bLng, bLat], {
            range: zoomToRange(18, (s + n) / 2, h, ctx.mapFov()),
            pitch: 0,
            heading: 0,
          })
          engine.requestRender?.()
        }
      } else if (opts.center) {
        ctx.jumpTo(opts.center[0], opts.center[1], 18, true)
      }
      ctx.syncAll()
      return true
    },
    clearLayerFeatureHighlight: () => {
      ctx.setSelectionIds(null)
      ctx.syncAll()
    },
    locateSector: (opts) => {
      const next = new Set(ctx.getSelectionIds() ?? [])
      next.add(String(opts.id))
      ctx.setSelectionIds(next)
      const view = ctx.getView()
      const targetZoom = opts.zoom ?? Math.max(view?.zoom ?? 15, 16)
      ctx.jumpTo(opts.lat, opts.lng, targetZoom, true)
      ctx.syncAll()
    },
    clearSectorHighlight: () => {
      ctx.setSelectionIds(null)
      ctx.syncAll()
    },
    getPointFileData: () => ({}),
    setSectorLabelSettings: () => ctx.syncLabels(),
    clearCaptureMarkers: () => ctx.getMapTools()?.clearCapture(),
    clearShapeSelection: () => {
      ctx.getEditSession()?.clearSelection()
      ctx.getSelectionSession()?.clearShape()
    },
    mergeSelectedFeatures: () => ({ ok: false, reason: 'unsupported3d' }),
    splitSelectedFeatures: () => ({ ok: false, reason: 'unsupported3d' }),
  }
}
