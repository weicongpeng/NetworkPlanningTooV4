/** 百度 3D 扇区/图层要素点击处理（含手形工具重叠图形列表，与 CesiumMap / 2D 语义一致）。 */
import { useLayerEditStore } from '../../../store/layerEditStore'
import type { RenderSectorData } from '../../../services/mapDataService'
import { bd09ToGcj02 } from '../../../utils/coordinate'
import { featureSelectionId } from '../cesium/cesiumGeoJson'
import { geometryHitAt } from './baidu3dGeometryHit'
import type { BaiduGeoFeature, Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'
import type { BaiduSectorView, Baidu3DSectorLayer } from './Baidu3DSectorLayer'
import { screenToBd } from './baidu3dProjection'

/** 重叠命中项（扇区或图层要素） */
export interface BaiduOverlapHit {
  kind: 'sector' | 'feature'
  sector?: RenderSectorData
  layerId?: string
  layerName: string
  name: string
  properties: Record<string, unknown>
  selectionId?: string
}

export interface BaiduClickHandlersDeps {
  getProps: () => any
  getSelectionIds: () => Set<string> | null
  setSelectionIds: (ids: Set<string> | null) => void
  syncAll: () => void
  setSectorInfo: (s: RenderSectorData | null) => void
  setSectorInfoPos: (pos: { x: number; y: number } | null) => void
  setGeoInfo: (info: { layerId: string; props: Record<string, unknown>; position: { x: number; y: number } } | null) => void
  setOverlapHits: (hits: BaiduOverlapHit[]) => void
  setOverlapPos: (pos: { x: number; y: number } | null) => void
  getEngine: () => any
  getView: () => BaiduSectorView | null
  getSectorLayer: (key: 'lte' | 'nr') => Baidu3DSectorLayer | null
  getGeo: () => Baidu3DGeoJsonManager | null
  getSettings: () => any
  getT: () => (key: string) => string
  /** 当前编辑工作集要素（GCJ02，含尚未保存的手绘要素） */
  getEditFeatures?: () => Array<{ id: string; geometry: any; properties: Record<string, unknown> }>
}

function extractFeatureName(properties: Record<string, any> | null | undefined): string {
  if (!properties) return ''
  const nameFields = [
    'name', '小区名称', '站点名称', 'CELLNAME', 'CELL_NAME', 'CELL NAME',
    'Cell Name', 'cellName', 'NAME', 'Name', 'zhLabel', '名称', '图层名称',
  ]
  for (const f of nameFields) {
    const v = properties[f]
    if (v !== undefined && v !== null && String(v).trim()) return String(v).trim()
  }
  const nested = properties.properties
  if (nested && typeof nested === 'object') {
    const nestedName = extractFeatureName(nested)
    if (nestedName) return nestedName
  }
  for (const f of ['OBJECTID', 'GRID_ID', 'id', 'ID', 'Id']) {
    const v = properties[f]
    if (v !== undefined && v !== null && String(v).trim()) return String(v).trim()
  }
  return ''
}

export function createBaiduClickHandlers(deps: BaiduClickHandlersDeps) {
  const displayLayerName = (layerId: string): string => {
    if (layerId === 'decoration-layer') {
      return String(deps.getT()('map.decorationLayer') || '装饰图层')
    }
    const p = deps.getProps()
    const all = [...(p.layerFiles ?? []), ...(p.pointFiles ?? [])] as any[]
    return all.find((f) => f.id === layerId)?.name ?? layerId
  }

  /** 手形工具点击：收集点击像素处所有重叠扇区与图层要素 */
  function collectOverlaps(pixel: { x: number; y: number }): BaiduOverlapHit[] {
    const engine = deps.getEngine()
    const geo = deps.getGeo()
    if (!engine || !geo) return []
    const bd = screenToBd(engine, pixel.x, pixel.y)
    if (!bd) return []
    const [gLng, gLat] = bd09ToGcj02(bd[0], bd[1])
    const view = deps.getView()
    const zoom = view?.zoom ?? 15
    const mpp = (156543.03392 * Math.cos((gLat * Math.PI) / 180)) / Math.pow(2, zoom)
    const tolMeters = Math.max(2, 12 * mpp)
    const hits: BaiduOverlapHit[] = []
    const seen = new Set<string>()

    // 1. 基站扇区（可见图层、当前频点/白名单过滤口径）
    for (const key of ['lte', 'nr'] as const) {
      const layer = deps.getSectorLayer(key)
      if (!layer || !layer.isVisible()) continue
      for (const sector of layer.getSectorsAtGcj(gLng, gLat, view)) {
        const id = String(sector.id)
        if (seen.has(`sector:${id}`)) continue
        seen.add(`sector:${id}`)
        hits.push({
          kind: 'sector',
          sector,
          name: id,
          layerName: `${sector.name || ''} | ${sector.networkType} | PCI: ${sector.pci ?? '-'}`,
          properties: sector as unknown as Record<string, unknown>,
        })
      }
    }

    // 2. 图层文件 / 地理化数据 / 装饰图层（按可见渲染层，BD-09 几何）
    const p = deps.getProps()
    const ms = deps.getSettings()
    const t = deps.getT()
    const files = [
      ...(p.layerFiles ?? []).map((f: any) => ({ f, isGeoData: false })),
      ...(p.pointFiles ?? []).map((f: any) => ({ f, isGeoData: true })),
    ]
    const layerEntries: Array<{ id: string; name: string }> = [
      ...files.map(({ f, isGeoData }) => {
        const vis = isGeoData ? ms.pointFileVisibility?.[f.id] : ms.layerFileVisibility?.[f.id]
        const visible = vis !== undefined ? !!vis : !!f.visible
        return visible ? { id: f.id, name: f.name ?? f.id } : null
      }).filter((x): x is { id: string; name: string } => !!x),
      {
        id: 'decoration-layer',
        name: String(t('map.decorationLayer') || '装饰图层'),
      },
    ]
    for (const entry of layerEntries) {
      const layer = geo.getLayer(entry.id)
      if (!layer || !layer.isVisible()) continue
      for (const { feature, index } of layer.getFeaturesAtPoint(bd[0], bd[1], tolMeters)) {
        const props = (feature.properties ?? {}) as Record<string, unknown>
        const selectionId = featureSelectionId(props, entry.id, index)
        if (seen.has(`feature:${entry.id}:${selectionId}`)) continue
        seen.add(`feature:${entry.id}:${selectionId}`)
        hits.push({
          kind: 'feature',
          layerId: entry.id,
          layerName: entry.name,
          name: extractFeatureName(props) || entry.name,
          properties: props,
          selectionId,
        })
      }
    }
    // 3. 编辑工作集要素（原始渲染层已隐藏，几何为 GCJ02）
    const editableId = useLayerEditStore.getState().editableLayerId
    if (editableId) {
      const layerName = editableId === 'decoration-layer'
        ? String(t('map.decorationLayer') || '装饰图层')
        : displayLayerName(editableId)
      for (const feat of deps.getEditFeatures?.() ?? []) {
        if (!geometryHitAt(feat.geometry, gLng, gLat, tolMeters)) continue
        const raw = feat.properties ?? {}
        const props: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(raw)) {
          if (!k.startsWith('_')) props[k] = v
        }
        const selectionId = String(feat.id)
        if (seen.has(`feature:${editableId}:${selectionId}`)) continue
        seen.add(`feature:${editableId}:${selectionId}`)
        hits.push({
          kind: 'feature',
          layerId: editableId,
          layerName,
          name: extractFeatureName(props) || layerName,
          properties: props,
          selectionId,
        })
      }
    }
    return hits
  }

  /** 手形工具点击：多个命中弹重叠列表，单个直接弹属性框 */
  function handleHandClick(hits: BaiduOverlapHit[], pixel: { x: number; y: number }): void {
    deps.setGeoInfo(null)
    deps.setSectorInfo(null)
    deps.setSectorInfoPos(pixel)
    if (hits.length > 1) {
      deps.setOverlapHits(hits)
      deps.setOverlapPos(pixel)
      return
    }
    deps.setOverlapHits([])
    deps.setOverlapPos(null)
    if (hits.length === 0) return
    const h = hits[0]
    if (h.kind === 'sector' && h.sector) {
      deps.setSectorInfo(h.sector)
      deps.setSectorInfoPos(pixel)
    } else if (h.layerId) {
      deps.setGeoInfo({ layerId: h.layerId, props: h.properties, position: pixel })
    }
  }

  return {
    /** 手形工具统一点击入口：收集全部命中并弹对应面板；无命中返回 false */
    handleHandClickAt(pixel: { x: number; y: number }): boolean {
      const hits = collectOverlaps(pixel)
      if (hits.length === 0) return false
      handleHandClick(hits, pixel)
      return true
    },
    handleSectorClick(sector: RenderSectorData, pixel: { x: number; y: number }) {
      const p = deps.getProps()
      if (p.captureMode) return
      if ((p.mode ?? 'default') !== 'default') {
        p.onSectorClick?.(sector)
        return
      }
      if (useLayerEditStore.getState().selectMode && !p.mapDragTool) {
        deps.setSelectionIds(new Set([String(sector.id)]))
        deps.syncAll()
        return
      }
      if (!p.mapDragTool) return
      handleHandClick(collectOverlaps(pixel), pixel)
    },
    handleFeatureClick(
      _layerId: string, feature: BaiduGeoFeature, selectionId: string, pixel: { x: number; y: number },
    ) {
      const p = deps.getProps()
      if (p.captureMode) return
      if (useLayerEditStore.getState().selectMode && !p.mapDragTool) {
        const next = new Set(deps.getSelectionIds() ?? [])
        next.add(selectionId)
        deps.setSelectionIds(next)
        deps.syncAll()
        return
      }
      if (!p.mapDragTool) return
      handleHandClick(collectOverlaps(pixel), pixel)
      void feature
    },
    layerDisplayName(layerId: string) {
      return displayLayerName(layerId)
    },
  }
}
