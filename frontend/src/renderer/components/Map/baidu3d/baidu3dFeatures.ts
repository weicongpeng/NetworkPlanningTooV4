/**
 * 百度 3D 地图交互能力装配：覆盖层宿主、测量/打点、圈选、图层编辑、热力图、指针中枢。
 * 组件只持有实例并用 ref 命令式接口转发，避免把工具逻辑堆进 React 组件。
 */
import { useFeatureSelectionStore } from '../../../store/featureSelectionStore'
import { useLayerEditStore } from '../../../store/layerEditStore'
import { Baidu3DOverlayHost } from './baidu3dOverlayHost'
import { Baidu3DPointerHub, type BaiduPointerTool } from './baidu3dPointerHub'
import { Baidu3DMapTools } from './Baidu3DMapTools'
import { Baidu3DSelectionSession } from './Baidu3DSelectionSession'
import { Baidu3DEditSession } from './Baidu3DEditSession'
import { Baidu3DHeatmapManager } from './Baidu3DHeatmapManager'
import { Baidu3DLabelManager } from './Baidu3DLabelManager'
import { createSelectionHighlightSource } from './baidu3dSelectionHighlight'
import type { Baidu3DSectorLayer } from './Baidu3DSectorLayer'
import type { Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'
import {
  gcjDecorationSelectables,
  gcjLayerSelectables,
  resolveBaiduSelectionTarget,
} from './baidu3dSelectionHelpers'
import type { CapturePoint } from '../cesium/CesiumMapTools'

export interface Baidu3DFeatureDeps {
  mod: any
  engine: any
  root: HTMLElement
  container: HTMLElement
  overlayEl: SVGSVGElement | null
  samplesHost: HTMLElement | null
  labelHost: HTMLElement | null
  getView: () => any
  getProps: () => any
  getSettings: () => any
  getVisibility: () => { lte: boolean; nr: boolean }
  getSectorLayer: (key: 'lte' | 'nr') => Baidu3DSectorLayer | null
  getGeo: () => Baidu3DGeoJsonManager | null
  syncAll: () => void
  setSelectionIds: (ids: Set<string> | null) => void
  getSelectionIds: () => Set<string> | null
  onTip: (tip: string) => void
  onSelectedCount: (count: number, properties: Record<string, unknown>[]) => void
  onCaptureCoord: (lng: number, lat: number) => void
  onCapturePick: (point: CapturePoint, screen: { x: number; y: number }) => void
  onVisibilityChanged: () => void
  onBusy: (delta: 1 | -1) => void
  getT: () => (key: string, opts?: Record<string, unknown>) => string
  /** 手形工具点击：命中返回 true 并弹窗；未命中返回 false */
  onHandClick?: (pixel: { x: number; y: number }) => boolean
  /** 点击空白处收起属性/重叠面板 */
  onMapBlankClick?: () => void
}

export interface Baidu3DFeatures {
  host: Baidu3DOverlayHost
  pointerHub: Baidu3DPointerHub
  mapTools: Baidu3DMapTools
  selection: Baidu3DSelectionSession
  edit: Baidu3DEditSession
  heatmaps: Baidu3DHeatmapManager
  labels: Baidu3DLabelManager
  isSectorHeatSourceVisible: (layerId: string) => boolean
  destroy: () => void
}

function isHeatSourceVisible(layerId: string, deps: Baidu3DFeatureDeps): boolean {
  if (layerId === 'lte-sectors') return deps.getVisibility().lte
  if (layerId === 'nr-sectors') return deps.getVisibility().nr
  if (layerId === 'decoration-layer') return deps.getProps().decorationLayerVisible !== false
  const p = deps.getProps()
  const ms = deps.getSettings()
  const isGeo = (p.pointFiles ?? []).some((x: any) => x.id === layerId)
  const f = (isGeo ? (p.pointFiles ?? []) : (p.layerFiles ?? [])).find((x: any) => x.id === layerId)
  if (!f) return false
  const vis = isGeo ? ms.pointFileVisibility?.[layerId] : ms.layerFileVisibility?.[layerId]
  const userVisible = vis !== undefined ? !!vis : !!f.visible
  return userVisible
}

export function setupBaidu3DFeatures(deps: Baidu3DFeatureDeps): Baidu3DFeatures {
  const host = new Baidu3DOverlayHost()
  host.attach(deps.overlayEl)

  const mapTools = new Baidu3DMapTools({
    host,
    getEngine: () => deps.engine,
    getContainer: () => deps.container,
    getT: () => (key: string) => String(deps.getT()(key) ?? key),
    onCapture: deps.onCaptureCoord,
    onCapturePick: deps.onCapturePick,
    canCapture: () => deps.getProps().decorationLayerVisible !== false,
    onCaptureBlocked: () => deps.getProps().onCaptureBlocked?.(),
  })

  const edit = new Baidu3DEditSession({
    host,
    getEngine: () => deps.engine,
    getLayerFiles: () => [
      ...(deps.getProps().layerFiles ?? []),
      ...(deps.getProps().pointFiles ?? []),
    ],
    isHandToolActive: () => !!deps.getProps().mapDragTool
      && (deps.getProps().selectionMode ?? 'none') === 'none',
  })

  const selection = new Baidu3DSelectionSession({
    host,
    getEngine: () => deps.engine,
    getTarget: () => resolveBaiduSelectionTarget(deps.getProps(), deps.getSettings(), deps.getVisibility()),
    getSectors: (networkType) => {
      const layer = deps.getSectorLayer(networkType)
      return layer && layer.isVisible() ? layer.getAllSectors() : []
    },
    getLayerFeatures: (layerId) => gcjLayerSelectables(deps.getGeo(), layerId),
    getDecorationFeatures: () => gcjDecorationSelectables(),
    getEditableLayerId: () => useLayerEditStore.getState().editableLayerId,
    getEditFeatures: () => edit.getWorkspaceFeatures(),
    setEditShapeSelection: (ids) => edit.setShapeSelection(ids),
    applyHighlight: (ids) => {
      deps.setSelectionIds(ids)
      deps.syncAll()
    },
    onSelectionChange: (count, properties) => {
      deps.onSelectedCount(count, properties)
      useFeatureSelectionStore.getState().setFeatures(count > 0 ? properties : [])
    },
    onTip: deps.onTip,
    t: (key, opts) => String(deps.getT()(key, opts) ?? key),
  })

  const heatmaps = new Baidu3DHeatmapManager({
    getMod: () => deps.mod,
    getEngine: () => deps.engine,
    getSamplesHost: () => deps.samplesHost,
    getProps: deps.getProps,
    getSettings: deps.getSettings,
    getSectorLayer: deps.getSectorLayer,
    getLayerFeatures: (layerId) => deps.getGeo()?.getLayerFeatures(layerId) ?? [],
    isSourceVisible: (layerId) => isHeatSourceVisible(layerId, deps),
    onVisibilityChanged: deps.onVisibilityChanged,
    onBusy: deps.onBusy,
  })

  const labels = new Baidu3DLabelManager({
    getEngine: () => deps.engine,
    getProps: deps.getProps,
    getSettings: deps.getSettings,
    getSectorLayer: deps.getSectorLayer,
    getGeo: deps.getGeo,
    getSelectionIds: deps.getSelectionIds,
    getView: deps.getView,
    isHeatmapReplacement: (layerId) => heatmaps.isHeatmapReplacement(layerId),
    hostEl: deps.labelHost,
  })

  host.addSource(createSelectionHighlightSource({
    getEngine: () => deps.engine,
    getProps: deps.getProps,
    getSettings: deps.getSettings,
    getSelectionIds: deps.getSelectionIds,
    getSectorLayer: deps.getSectorLayer,
    getGeo: deps.getGeo,
  }))

  const handClickTool: BaiduPointerTool = {
    isActive: () => {
      const p = deps.getProps()
      return !!p.mapDragTool && (p.selectionMode ?? 'none') === 'none'
        && !p.measureMode && !p.captureMode
    },
    onClick: (info) => {
      if (deps.onHandClick?.({ x: info.x, y: info.y })) return true
      deps.onMapBlankClick?.()
      return true
    },
  }

  const tools: BaiduPointerTool[] = [mapTools, selection, edit, handClickTool]
  const pointerHub = new Baidu3DPointerHub({
    root: deps.root,
    container: deps.container,
    getEngine: () => deps.engine,
    tools,
    onUnhandledClick: () => deps.onMapBlankClick?.(),
  })
  pointerHub.attach()

  // 覆盖层等引擎完成本帧渲染后再按最新相机矩阵重投影（避免在渲染中读到临时相机状态）
  let overlayRafPending = false
  let overlayRaf = 0
  const syncOverlaysAfterRender = () => {
    if (overlayRafPending) return
    overlayRafPending = true
    overlayRaf = requestAnimationFrame(() => {
      overlayRafPending = false
      host.drawNow()
      heatmaps.drawSamplesNow()
      labels.drawNow()
    })
  }
  try { deps.engine.addBeforeRenderListener(syncOverlaysAfterRender) } catch { /* ignore */ }

  return {
    host,
    pointerHub,
    mapTools,
    selection,
    edit,
    heatmaps,
    labels,
    isSectorHeatSourceVisible: (layerId) => isHeatSourceVisible(layerId, deps),
    destroy: () => {
      try { deps.engine.removeBeforeRenderListener?.(syncOverlaysAfterRender) } catch { /* ignore */ }
      if (overlayRaf) cancelAnimationFrame(overlayRaf)
      pointerHub.destroy()
      try { mapTools.destroy() } catch { /* ignore */ }
      try { selection.destroy() } catch { /* ignore */ }
      try { edit.destroy() } catch { /* ignore */ }
      try { heatmaps.destroy() } catch { /* ignore */ }
      try { labels.destroy() } catch { /* ignore */ }
      host.clear()
    },
  }
}
