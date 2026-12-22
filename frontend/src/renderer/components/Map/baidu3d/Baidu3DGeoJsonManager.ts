/**
 * 百度 3D 的图层文件 / 地理化数据同步管理器。
 *
 * 负责：按需取数（并发上限）、GCJ02 / WGS84 → BD-09 转换、遮罩/显隐配置同步、
 * 装饰图层同步与缓存失效。组件只负责引擎生命周期与 UI。
 */
import { useMapStore } from '../../../store/mapStore'
import { useMapDataCacheStore } from '../../../store/mapDataCacheStore'
import { useLayerEditStore } from '../../../store/layerEditStore'
import { layerApi, dataApi } from '../../../services/api'
import { buildGeoDataFeature } from '../geoDataFeature'
import { Baidu3DGeoJsonLayer } from './Baidu3DGeoJsonLayer'
import {
  transformFeatureCollectionToBd09,
  transformFeatureCollectionToBd09Async,
} from './baidu3dGeo'
import type { LayerColorSettings, ThematicSettings } from '../LabelSettingsModal'
import type { BaiduSectorView } from './Baidu3DSectorLayer'

const GEO_FETCH_CONCURRENCY = 4

export interface BaiduGeoFeature {
  type: string
  geometry?: { type: string; coordinates: any }
  properties?: Record<string, unknown>
}

export interface Baidu3DGeoManagerDeps {
  getProps: () => any
  getSettings: () => any
  getView: () => BaiduSectorView | null
  effectiveColorSettings: (layerId: string) => LayerColorSettings | undefined
  effectiveThematicSettings: (layerId: string) => ThematicSettings | null
  isHeatmapReplacement: (layerId: string) => boolean
  onFeatureClick: (
    layerId: string, feature: BaiduGeoFeature, selectionId: string, pixel: { x: number; y: number },
  ) => void
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

export class Baidu3DGeoJsonManager {
  private mod: any
  private engine: any
  private deps: Baidu3DGeoManagerDeps
  private layers = new Map<string, Baidu3DGeoJsonLayer>()
  private decoration: Baidu3DGeoJsonLayer | null = null
  private rawGeo = new Map<string, unknown>()
  private excelCache = new Map<string, { dataId: string; geojson: any }>()
  private selectionIds: Set<string> | null = null
  private runSeq = 0
  private destroyed = false

  constructor(mod: any, engine: any, deps: Baidu3DGeoManagerDeps) {
    this.mod = mod
    this.engine = engine
    this.deps = deps
  }

  setSelectionIds(ids: Set<string> | null): void {
    this.selectionIds = ids
    for (const layer of this.layers.values()) layer.setSelectionIds(ids)
    this.decoration?.setSelectionIds(ids)
  }

  getLayer(id: string): Baidu3DGeoJsonLayer | undefined {
    return this.layers.get(id)
  }

  getLayerFeatures(id: string): BaiduGeoFeature[] {
    return (this.layers.get(id)?.getFeatures() ?? []) as BaiduGeoFeature[]
  }

  /** 轻量刷新（不重新建图层）：随 props/设置变化重建显隐与配置 */
  async syncLayers(): Promise<void> {
    if (this.destroyed) return
    const runId = ++this.runSeq
    const p = this.deps.getProps()
    const ms = this.deps.getSettings()
    const files = [
      ...(p.layerFiles ?? []).map((f: any) => ({ f, isGeoData: false })),
      ...(p.pointFiles ?? []).map((f: any) => ({ f, isGeoData: true })),
    ]
    const liveIds = new Set<string>()
    const pending: Array<{ f: any; layer: Baidu3DGeoJsonLayer; geojson: any; alreadyWgs84: boolean }> = []

    for (const { f, isGeoData } of files) {
      liveIds.add(f.id)
      let layer = this.layers.get(f.id)
      if (!layer) {
        layer = new Baidu3DGeoJsonLayer(this.mod, this.engine, f.id, this.deps.onFeatureClick)
        this.layers.set(f.id, layer)
      }
      const vis = isGeoData ? ms.pointFileVisibility?.[f.id] : ms.layerFileVisibility?.[f.id]
      const userVisible = vis !== undefined ? !!vis : !!f.visible
      const editing = useLayerEditStore.getState().editableLayerId === f.id
      layer.setConfig({
        visible: !editing && userVisible && !this.deps.isHeatmapReplacement(f.id),
        color: this.deps.effectiveColorSettings(f.id) ?? null,
        thematic: this.deps.effectiveThematicSettings(f.id),
      })
      if (!userVisible) continue
      if (f.sourceType === 'excel') {
        const cached = this.excelCache.get(f.id)
        pending.push({
          f, layer,
          geojson: cached && cached.dataId === f.dataId ? cached.geojson : null,
          alreadyWgs84: true,
        })
        continue
      }
      const cached = useMapDataCacheStore.getState().layers[f.id]?.geojson
      pending.push({ f, layer, geojson: cached ?? null, alreadyWgs84: false })
    }

    const needFetch = pending.filter((x) => !x.geojson)
    if (needFetch.length > 0) {
      let cursor = 0
      const worker = async (): Promise<void> => {
        for (;;) {
          const idx = cursor++
          if (idx >= needFetch.length) return
          const item = needFetch[idx]
          try {
            if (item.f.sourceType === 'excel') {
              const res = await dataApi.get(item.f.dataId)
              let rows = Array.isArray(res.data) ? res.data : (res.data?.data ?? [])
              rows = rows.filter((r: any) => r && r.longitude != null && r.latitude != null)
              const zoom = this.deps.getView()?.zoom ?? 15
              item.geojson = {
                type: 'FeatureCollection',
                features: rows.map((r: any) => buildGeoDataFeature(item.f, r, zoom)),
              }
              this.excelCache.set(item.f.id, { dataId: item.f.dataId, geojson: item.geojson })
            } else {
              const fetched = await layerApi.getLayerDataWithVersion(item.f.dataId, item.f.id)
              item.geojson = fetched?.data ?? null
              if (item.geojson) {
                useMapDataCacheStore.getState()
                  .cacheLayerGeoJSON(item.f.id, item.geojson, fetched.version)
              }
            }
          } catch (e: any) {
            console.warn('[Baidu3DMap] load layer failed', item.f?.name, e?.message)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(GEO_FETCH_CONCURRENCY, needFetch.length) }, worker))
      if (this.runSeq !== runId || this.destroyed) return
    }

    for (const item of pending) {
      const geojson = item.geojson
      if (!geojson || this.rawGeo.get(item.f.id) === geojson) continue
      await nextPaint()
      if (this.runSeq !== runId || this.destroyed) return
      this.rawGeo.set(item.f.id, geojson)
      const bd09 = item.alreadyWgs84
        ? await transformFeatureCollectionToBd09Async(geojson, 'wgs84')
        : await transformFeatureCollectionToBd09Async(geojson, 'gcj02')
      if (this.runSeq !== runId || this.destroyed) return
      const pNow = this.deps.getProps()
      const msNow = this.deps.getSettings()
      const isGeoData = (pNow.pointFiles ?? []).some((x: any) => x.id === item.f.id)
      const vis = isGeoData ? msNow.pointFileVisibility?.[item.f.id] : msNow.layerFileVisibility?.[item.f.id]
      const userVisible = vis !== undefined ? !!vis : !!item.f.visible
      item.layer.setData(bd09)
      const editingNow = useLayerEditStore.getState().editableLayerId === item.f.id
      item.layer.setConfig({
        visible: !editingNow && userVisible && !this.deps.isHeatmapReplacement(item.f.id),
        color: this.deps.effectiveColorSettings(item.f.id) ?? null,
        thematic: this.deps.effectiveThematicSettings(item.f.id),
      })
      item.layer.setSelectionIds(this.selectionIds)
    }

    for (const [id, layer] of [...this.layers]) {
      if (!liveIds.has(id)) {
        layer.destroy()
        this.layers.delete(id)
        this.rawGeo.delete(id)
        this.excelCache.delete(id)
      }
    }
    this.syncDecoration()
  }

  /** 同步装饰图层（装饰要素 + 定位点，均为 GCJ02） */
  syncDecoration(): void {
    if (this.destroyed) return
    if (!this.decoration) {
      this.decoration = new Baidu3DGeoJsonLayer(
        this.mod, this.engine, 'decoration-layer', this.deps.onFeatureClick)
    }
    const { decorationFeatures, locationPoints } = useMapStore.getState() as any
    const feats = (decorationFeatures ?? []).map((f: unknown) => ({ ...(f as object) }))
    const pointFeats = (locationPoints ?? []).map((p: any) => ({
      type: 'Feature',
      geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
      properties: { id: p.id, name: p.label ?? '' },
    }))
    const fc = { type: 'FeatureCollection', features: [...feats, ...pointFeats] }
    this.decoration.setData(transformFeatureCollectionToBd09(fc as any, 'gcj02'))
    const editingDeco = useLayerEditStore.getState().editableLayerId === 'decoration-layer'
    this.decoration.setConfig({
      visible: !editingDeco && this.deps.getProps().decorationLayerVisible !== false,
      color: null,
      thematic: null,
    })
    this.decoration.setSelectionIds(this.selectionIds)
  }

  async refreshLayerData(layerId: string): Promise<void> {
    this.excelCache.delete(layerId)
    this.rawGeo.delete(layerId)
    useMapDataCacheStore.getState().invalidateLayer(layerId)
    await this.syncLayers()
  }

  async refreshData(): Promise<void> {
    this.excelCache.clear()
    await this.syncLayers()
  }

  destroy(): void {
    this.destroyed = true
    for (const layer of this.layers.values()) {
      try { layer.destroy() } catch { /* ignore */ }
    }
    this.layers.clear()
    try { this.decoration?.destroy() } catch { /* ignore */ }
    this.decoration = null
    this.rawGeo.clear()
    this.excelCache.clear()
  }
}
