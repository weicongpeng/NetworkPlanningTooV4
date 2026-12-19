/**
 * 百度 3D 地图——基于百度地图 JSAPI Three（@baidumap/mapv-three）的 3D 引擎实现。
 *
 * 与 CesiumMap 同构：沿用 OnlineMap 的 props 与 OnlineMapRef 命令式接口，
 * 由 MapPage / MapCanvas 按地图源切换。mapv-three 的底图与数据统一为 BD-09，
 * 本组件负责把 GCJ02（显示链路）/ WGS84（地理化数据）转换到 BD-09。
 * 测量/打点/圈选/绘制编辑/热力图能力由 baidu3dFeatures 装配，图形走 SVG/Canvas 覆盖层。
 */
import {
  forwardRef, useEffect, useImperativeHandle, useRef, useState,
  type ComponentProps,
} from 'react'
import { useTranslation } from 'react-i18next'
import { OnlineMap, type OnlineMapRef } from '../OnlineMap'
import { loadMapvThree } from '../../../services/mapvThreeLoader'
import { mapStateService } from '../../../services/mapStateService'
import { mapDataService, type RenderSectorData } from '../../../services/mapDataService'
import { useMapStore } from '../../../store/mapStore'
import { useLayerEditStore } from '../../../store/layerEditStore'
import { DEFAULT_BAIDU_API_KEY } from '../../../config/mapSources'
import { gcj02ToBd09 } from '../../../utils/coordinate'
import { buildPciModPalette } from '../../../utils/pciModColor'
import type { LayerColorSettings, ThematicSettings } from '../LabelSettingsModal'
import type { SectorStyleContext } from '../cesium/cesiumSectorStyle'
import type { PlanningHighlight } from '../cesium/cesiumHighlight'
import type { CapturePoint } from '../cesium/CesiumMapTools'
import {
  Baidu3DSectorLayer,
  sectorViewKey,
  type BaiduSectorView,
} from './Baidu3DSectorLayer'
import { Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'
import { setupBaidu3DFeatures, type Baidu3DFeatures } from './baidu3dFeatures'
import { createBaidu3DRef } from './baidu3dRef'
import { Baidu3DMapChrome } from './Baidu3DMapChrome'
import { useBaidu3DFeatureBindings } from './useBaidu3DFeatureBindings'
import { useBaidu3DCameraControls } from './useBaidu3DCameraControls'
import { zoomToRange } from './baidu3dGeo'
import { getBaiduView, jumpToGcj, mapFov } from './baidu3dView'
import { createBaiduClickHandlers, type BaiduOverlapHit } from './baidu3dClickHandlers'

type Baidu3DMapProps = ComponentProps<typeof OnlineMap>
type LayerKey = 'lte' | 'nr'

const LAYER_IDS: Record<LayerKey, string> = { lte: 'lte-sectors', nr: 'nr-sectors' }
const CAMERA_POLL_MS = 150
const IDLE_SECTOR_SYNC_MS = 320

export const Baidu3DMap = forwardRef<OnlineMapRef, Baidu3DMapProps>((props, ref) => {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<SVGSVGElement>(null)
  const heatSamplesHostRef = useRef<HTMLDivElement>(null)
  const labelHostRef = useRef<HTMLDivElement>(null)
  const engineRef = useRef<any>(null)
  const geoRef = useRef<Baidu3DGeoJsonManager | null>(null)
  const featuresRef = useRef<Baidu3DFeatures | null>(null)
  const sectorLayersRef = useRef<Record<LayerKey, Baidu3DSectorLayer | null>>({ lte: null, nr: null })
  const visibilityRef = useRef<Record<LayerKey, boolean>>({
    lte: props.initialLayerVisibility?.lte ?? false,
    nr: props.initialLayerVisibility?.nr ?? false,
  })
  const colorSettingsRef = useRef<Record<string, any>>({})
  const highlightRef = useRef<PlanningHighlight>({})
  const whitelistRef = useRef<Set<string> | null>(null)
  const selectionIdsRef = useRef<Set<string> | null>(null)

  const [ready, setReady] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [sectorInfo, setSectorInfo] = useState<RenderSectorData | null>(null)
  const [sectorInfoPos, setSectorInfoPos] = useState<{ x: number; y: number } | null>(null)
  const [geoInfo, setGeoInfo] = useState<{
    layerId: string; props: Record<string, unknown>; position: { x: number; y: number }
  } | null>(null)
  const [selectionTip, setSelectionTip] = useState('')
  const [selectedCount, setSelectedCount] = useState(0)
  const [capturePanel, setCapturePanel] = useState<CapturePoint | null>(null)
  const [capturePanelPos, setCapturePanelPos] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
  const [heatmapBusy, setHeatmapBusy] = useState(0)
  const [overlapHits, setOverlapHits] = useState<BaiduOverlapHit[]>([])
  const [overlapPos, setOverlapPos] = useState<{ x: number; y: number } | null>(null)
  const overlapCacheRef = useRef<{ hits: BaiduOverlapHit[]; pos: { x: number; y: number } } | null>(null)

  const editableLayerId = useLayerEditStore((s) => s.editableLayerId)
  const {
    pitchDeg, headingDeg, setPitchDeg, setHeadingDeg, rotateViewBy, tiltViewBy, resetView,
  } = useBaidu3DCameraControls(
    ready, () => engineRef.current, () => containerRef.current, () => syncAll())

  const { mapSettings, decorationFeatures, locationPoints } = useMapStore() as any
  const propsRef = useRef(props)
  const mapSettingsRef = useRef(mapSettings)
  const tRef = useRef(t)
  propsRef.current = props
  mapSettingsRef.current = mapSettings
  tRef.current = t

  /** 当前相机视野（GCJ02 中心 + 等效 zoom；bounds 保持 BD-09 与底图一致） */
  function getView(): BaiduSectorView | null {
    const engine = engineRef.current
    return engine
      ? getBaiduView(engine, containerRef.current?.clientHeight || 600, mapFov(engine))
      : null
  }

  function effectiveColorSettings(layerId: string): LayerColorSettings | undefined {
    return (mapSettingsRef.current.colorSettingsMap?.[layerId]
      ?? colorSettingsRef.current[layerId]) as LayerColorSettings | undefined
  }

  function effectiveThematicSettings(layerId: string): ThematicSettings | null {
    return (mapSettingsRef.current.thematicSettingsMap?.[layerId] as ThematicSettings | undefined) ?? null
  }

  function isHeatmapReplacement(layerId: string): boolean {
    return featuresRef.current?.heatmaps.isHeatmapReplacement(layerId) ?? false
  }

  /** 把当前配置推给扇区图层与已加载图层 */
  function syncAll() {
    const engine = engineRef.current
    if (!engine) return
    const p = propsRef.current as any
    const view = getView() ?? { zoom: 15, centerLat: 23.74, centerLng: 114.7 }
    ;(Object.keys(LAYER_IDS) as LayerKey[]).forEach((key) => {
      const layer = sectorLayersRef.current[key]
      if (!layer) return
      const layerId = LAYER_IDS[key]
      const freqList = (key === 'lte' ? p.frequencies?.lte : p.frequencies?.nr) ?? []
      const visibleFreqs = freqList.filter((f: any) => f.visible).map((f: any) => f.frequency)
      const colorSet = effectiveColorSettings(layerId)
      const ctx: SectorStyleContext = {
        colorOverrides: colorSet
          ? { fillOpacity: colorSet.fillOpacity, borderWidth: colorSet.borderWidth } : null,
        pciRender: colorSet?.pciRenderEnabled
          ? { enabled: true, mod: colorSet.pciMod ?? 3 } : null,
        pciPalette: colorSet?.pciRenderEnabled
          ? buildPciModPalette(visibleFreqs.length, colorSet.pciMod ?? 3) : null,
        pciFrequencies: visibleFreqs,
        thematic: effectiveThematicSettings(layerId),
      }
      layer.setVisibleFrequencies(freqList)
      layer.setStyleContext(ctx)
      layer.setHighlight(highlightRef.current)
      layer.setWhitelist(whitelistRef.current)
      layer.setSelectionIds(selectionIdsRef.current)
      layer.setRenderMode(p.mode ?? 'default')
      layer.setVisible(visibilityRef.current[key] && !isHeatmapReplacement(layerId))
      layer.update(view)
    })
    geoRef.current?.setSelectionIds(selectionIdsRef.current)
    featuresRef.current?.labels.sync()
    featuresRef.current?.host.drawNow()
  }

  const clickHandlersRef = useRef<ReturnType<typeof createBaiduClickHandlers> | null>(null)
  if (!clickHandlersRef.current) {
    clickHandlersRef.current = createBaiduClickHandlers({
      getProps: () => propsRef.current,
      getSelectionIds: () => selectionIdsRef.current,
      setSelectionIds: (ids) => { selectionIdsRef.current = ids },
      syncAll: () => syncAll(),
      setSectorInfo: (s) => setSectorInfo(s),
      setSectorInfoPos: (pos) => setSectorInfoPos(pos),
      setGeoInfo: (info) => setGeoInfo(info),
      setOverlapHits: (hits) => {
        if (hits.length <= 1) overlapCacheRef.current = null
        setOverlapHits(hits)
      },
      setOverlapPos: (pos) => setOverlapPos(pos),
      getEngine: () => engineRef.current,
      getView: () => getView(),
      getSectorLayer: (key) => sectorLayersRef.current[key],
      getGeo: () => geoRef.current,
      getSettings: () => mapSettingsRef.current,
      getT: () => (key) => String(tRef.current(key) ?? key),
      getEditFeatures: () => featuresRef.current?.edit.getWorkspaceFeatures() ?? [],
    })
  }

  // 初始化引擎与底层数据
  useEffect(() => {
    let disposed = false
    let pollTimer: ReturnType<typeof setInterval> | null = null
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    async function init() {
      const container = containerRef.current
      if (!container || !rootRef.current) return
      try {
        const initialZoom = mapStateService.getState().zoom
        const [mod, mapData] = await Promise.all([
          loadMapvThree(),
          mapDataService.getMapData(initialZoom),
        ])
        if (disposed) return
        mod.BaiduMapConfig.ak = mapSettingsRef.current.baiduApiKey || DEFAULT_BAIDU_API_KEY
        const saved = mapStateService.getState()
        const [bLng, bLat] = gcj02ToBd09(saved.center[1], saved.center[0])
        const height = container.clientHeight || 600
        const engine = new mod.Engine(container, {
          map: {
            projection: 'EPSG:3857',
            center: [bLng, bLat],
            range: zoomToRange(saved.zoom, saved.center[0], height),
            pitch: 0,
            heading: 0,
            provider: new mod.BaiduVectorTileProvider(),
          },
          rendering: { sky: null, pixelRatio: window.devicePixelRatio || 1 },
          widgets: {
            zoom: { enabled: false }, scale: { enabled: false }, compass: { enabled: false },
            fullscreen: { enabled: false }, geoLocate: { enabled: false },
            exportImage: { enabled: false }, mapInfo: { enabled: false }, logo: { enabled: false },
          },
        })
        if (disposed) { engine.dispose(); return }
        engineRef.current = engine
        ;(window as unknown as Record<string, unknown>).__nptBaidu3DEngine = engine

        geoRef.current = new Baidu3DGeoJsonManager(mod, engine, {
          getProps: () => propsRef.current,
          getSettings: () => mapSettingsRef.current,
          getView: () => getView(),
          effectiveColorSettings,
          effectiveThematicSettings,
          isHeatmapReplacement,
          onFeatureClick: clickHandlersRef.current!.handleFeatureClick,
        })

        const lte = new Baidu3DSectorLayer(mod, engine, clickHandlersRef.current!.handleSectorClick)
        const nr = new Baidu3DSectorLayer(mod, engine, clickHandlersRef.current!.handleSectorClick)
        lte.setRenderData((mapData.lteSectors ?? []) as RenderSectorData[])
        nr.setRenderData((mapData.nrSectors ?? []) as RenderSectorData[])
        sectorLayersRef.current = { lte, nr }

        featuresRef.current = setupBaidu3DFeatures({
          mod, engine, root: rootRef.current, container,
          overlayEl: overlayRef.current,
          samplesHost: heatSamplesHostRef.current,
          labelHost: labelHostRef.current,
          getView: () => getView(),
          getProps: () => propsRef.current,
          getSettings: () => mapSettingsRef.current,
          getVisibility: () => visibilityRef.current,
          getSectorLayer: (key) => sectorLayersRef.current[key],
          getGeo: () => geoRef.current,
          syncAll: () => syncAll(),
          setSelectionIds: (ids) => { selectionIdsRef.current = ids },
          getSelectionIds: () => selectionIdsRef.current,
          onTip: (tip) => setSelectionTip(tip),
          onSelectedCount: (count) => { setSelectedCount(count); if (count === 0) setSelectionTip('') },
          onCaptureCoord: (lng, lat) => propsRef.current?.onCaptureCoord?.(lng, lat),
          onCapturePick: (point, screen) => { setCapturePanel(point); setCapturePanelPos(screen) },
          onVisibilityChanged: () => { syncAll(); void geoRef.current?.syncLayers() },
          onBusy: (delta) => setHeatmapBusy((prev) => Math.max(0, prev + delta)),
          getT: () => (key, opts) => String(tRef.current(key, opts as any) ?? key),
          onHandClick: (pixel) => clickHandlersRef.current!.handleHandClickAt(pixel),
          onMapBlankClick: () => {
            setSectorInfo(null)
            setSectorInfoPos(null)
            setGeoInfo(null)
            setOverlapHits([])
            setOverlapPos(null)
            overlapCacheRef.current = null
          },
        })

        let lastStateKey = ''
        let lastMoveKey = ''
        let lastSectorKey = ''
        let lastMoveAt = Date.now()
        const trySyncSectors = () => {
          idleTimer = null
          const wait = IDLE_SECTOR_SYNC_MS - (Date.now() - lastMoveAt)
          if (wait > 0) { idleTimer = setTimeout(trySyncSectors, wait); return }
          if (!disposed) syncAll()
        }
        pollTimer = setInterval(() => {
          if (disposed || !engineRef.current) return
          const view = getView()
          if (!view) return
          const rpm = engineRef.current
          const nextPitch = Math.round(Number(rpm.map.getPitch?.() ?? 0))
          const nextHeading = ((Math.round(Number(rpm.map.getHeading?.() ?? 0)) % 360) + 360) % 360
          setPitchDeg((prev) => (prev === nextPitch ? prev : nextPitch))
          setHeadingDeg((prev) => (prev === nextHeading ? prev : nextHeading))
          const b = view.bounds
          const moveKey = `${view.centerLat.toFixed(6)}|${view.centerLng.toFixed(6)}|${Math.round(Number(rpm.map.getRange?.() ?? 0))}|${nextPitch}|${nextHeading}|${b ? `${b.west.toFixed(4)}|${b.south.toFixed(4)}|${b.east.toFixed(4)}|${b.north.toFixed(4)}` : ''}`
          if (moveKey !== lastMoveKey) { lastMoveKey = moveKey; lastMoveAt = Date.now() }
          const stateKey = `${view.centerLat.toFixed(5)}|${view.centerLng.toFixed(5)}|${view.zoom}`
          if (stateKey !== lastStateKey) {
            lastStateKey = stateKey
            mapStateService.setState({ center: [view.centerLat, view.centerLng], zoom: view.zoom })
          }
          const sectorKey = sectorViewKey(view)
          if (sectorKey !== lastSectorKey) {
            lastSectorKey = sectorKey
            if (idleTimer) clearTimeout(idleTimer)
            idleTimer = setTimeout(trySyncSectors, IDLE_SECTOR_SYNC_MS)
          }
        }, CAMERA_POLL_MS)

        setLoading(false)
        setReady(true)
        syncAll()
        lastSectorKey = sectorViewKey(getView() ?? { zoom: 15, centerLat: 23.74, centerLng: 114.7 })
        void geoRef.current?.syncLayers().then(() => { featuresRef.current?.heatmaps.replayHeatmaps(); featuresRef.current?.labels.sync() })
      } catch (e: any) {
        if (!disposed) {
          setLoadError(e?.message ? String(e.message) : (t('map.baidu3dLoadFailed') || '百度 3D 地图初始化失败'))
          setLoading(false)
        }
      }
    }
    init()
    return () => {
      disposed = true
      if (pollTimer) clearInterval(pollTimer)
      if (idleTimer) clearTimeout(idleTimer)
      try { featuresRef.current?.destroy() } catch { /* ignore */ }
      featuresRef.current = null
      try { sectorLayersRef.current.lte?.destroy() } catch { /* ignore */ }
      try { sectorLayersRef.current.nr?.destroy() } catch { /* ignore */ }
      sectorLayersRef.current = { lte: null, nr: null }
      try { geoRef.current?.destroy() } catch { /* ignore */ }
      geoRef.current = null
      try { engineRef.current?.dispose() } catch { /* ignore */ }
      engineRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // props / 设置变化 → 重新推送扇区配置
  useEffect(() => {
    if (!ready) return
    syncAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    ready, props.mode, props.frequencies, props.sectorLabelVisibility, props.labelSettingsMap,
    mapSettings.colorSettingsMap, mapSettings.thematicSettingsMap, mapSettings.heatmapSettingsMap,
  ])

  // 初始图层可见性跟随外部勾选状态
  useEffect(() => {
    const next: Record<LayerKey, boolean> = {
      lte: props.initialLayerVisibility?.lte ?? false,
      nr: props.initialLayerVisibility?.nr ?? false,
    }
    let changed = false
    for (const key of Object.keys(next) as LayerKey[]) {
      if (visibilityRef.current[key] !== next[key]) { visibilityRef.current[key] = next[key]; changed = true }
    }
    if (changed && ready) syncAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, props.initialLayerVisibility?.lte, props.initialLayerVisibility?.nr])

  // 功能联动（工具模式、圈选、热力、标签、编辑隐藏、快捷键）
  useBaidu3DFeatureBindings({
    ready,
    featuresRef,
    geoRef,
    engineRef,
    tRef,
    setSelectionTip,
    measureMode: props.measureMode,
    captureMode: props.captureMode,
    selectionMode: props.selectionMode,
    sectorLabelVisibility: props.sectorLabelVisibility,
    labelSettingsMap: props.labelSettingsMap,
    layerFiles: props.layerFiles,
    pointFiles: props.pointFiles,
    decorationLayerVisible: props.decorationLayerVisible,
    decorationFeatures,
    locationPoints,
    editableLayerId,
    mapSettings,
  })

  const handleSelectOverlap = (hit: BaiduOverlapHit) => {
    const pos = overlapPos
    if (!pos) return
    overlapCacheRef.current = { hits: overlapHits, pos }
    setOverlapHits([])
    setOverlapPos(null)
    if (hit.kind === 'sector' && hit.sector) {
      setGeoInfo(null)
      setSectorInfoPos(pos)
      setSectorInfo(hit.sector)
    } else if (hit.layerId) {
      setSectorInfo(null)
      setGeoInfo({ layerId: hit.layerId, props: hit.properties, position: pos })
    }
  }
  const closeOverlapMenu = () => { setOverlapHits([]); setOverlapPos(null); overlapCacheRef.current = null }
  const backToOverlapList = () => {
    const cache = overlapCacheRef.current
    if (!cache) return
    setGeoInfo(null)
    setSectorInfo(null)
    setOverlapHits(cache.hits)
    setOverlapPos(cache.pos)
    overlapCacheRef.current = null
  }

  // 命令式接口（与 OnlineMapRef / CesiumMap 同构）
  useImperativeHandle(ref, () => createBaidu3DRef({
    getEngine: () => engineRef.current,
    getContainer: () => containerRef.current,
    getView: () => getView(),
    mapFov: () => mapFov(engineRef.current),
    getSectorLayer: (key) => sectorLayersRef.current[key],
    geo: () => geoRef.current,
    syncAll: () => syncAll(),
    getSelectionIds: () => selectionIdsRef.current,
    setSelectionIds: (ids) => { selectionIdsRef.current = ids },
    getHighlight: () => highlightRef.current,
    setHighlight: (hl) => { highlightRef.current = hl },
    setWhitelist: (w) => { whitelistRef.current = w },
    setVisibility: (key, visible) => { visibilityRef.current[key] = visible },
    setSectorColorOverride: (layerId, settings) => {
      if (settings === null) delete colorSettingsRef.current[layerId]
      else colorSettingsRef.current[layerId] = settings
    },
    refreshSectorColors: () => {
      sectorLayersRef.current.lte?.refresh()
      sectorLayersRef.current.nr?.refresh()
    },
    jumpTo: (lat, lng, zoom, immediate) => jumpToGcj(engineRef.current, containerRef.current?.clientHeight || 600, mapFov(engineRef.current), lat, lng, zoom, immediate),
    getMapTools: () => featuresRef.current?.mapTools ?? null,
    getSelectionSession: () => featuresRef.current?.selection ?? null,
    getEditSession: () => featuresRef.current?.edit ?? null,
    heatmaps: () => featuresRef.current?.heatmaps ?? null,
    setMeasureMode: (enabled) => featuresRef.current?.mapTools.setMode(enabled ? 'measure' : null),
    syncLabels: () => {
      featuresRef.current?.labels.sync()
      featuresRef.current?.host.drawNow()
    },
    setFrequencyVisible: (networkType, frequency, visible) => {
      const key: LayerKey = networkType === 'NR' ? 'nr' : 'lte'
      const list = (propsRef.current?.frequencies?.[key] ?? []).map((f: any) =>
        (f.frequency === frequency ? { ...f, visible } : f))
      sectorLayersRef.current[key]?.setVisibleFrequencies(list)
      sectorLayersRef.current[key]?.update(getView() ?? { zoom: 15, centerLat: 23.74, centerLng: 114.7 })
      featuresRef.current?.labels.sync()
      featuresRef.current?.host.drawNow()
    },
  }), [ready])

  return (
    <div ref={rootRef} className="absolute inset-0">
      <div ref={containerRef} className="w-full h-full" />
      <div ref={heatSamplesHostRef} className="absolute inset-0 w-full h-full pointer-events-none z-[899]" aria-hidden="true" />
      <svg ref={overlayRef} className="absolute inset-0 w-full h-full pointer-events-none z-[900]" aria-hidden="true" />
      <div ref={labelHostRef} className="absolute inset-0 w-full h-full pointer-events-none z-[902]" aria-hidden="true" />
      <Baidu3DMapChrome
        containerEl={containerRef.current}
        loading={loading}
        loadError={loadError}
        showControls={!loading && !loadError}
        pitchDeg={pitchDeg}
        headingDeg={headingDeg}
        onRotateStep={rotateViewBy}
        onTiltStep={tiltViewBy}
        onResetView={resetView}
        geoInfo={geoInfo}
        onCloseGeo={() => { setGeoInfo(null); overlapCacheRef.current = null }}
        layerName={clickHandlersRef.current!.layerDisplayName}
        sectorInfo={sectorInfo}
        sectorInfoPos={sectorInfoPos}
        onCloseSector={() => { setSectorInfo(null); setSectorInfoPos(null); overlapCacheRef.current = null }}
        onBackFromPanel={overlapCacheRef.current ? backToOverlapList : undefined}
        overlapHits={overlapHits}
        overlapPos={overlapPos}
        onSelectOverlap={handleSelectOverlap}
        onCloseOverlap={closeOverlapMenu}
        capturePanel={capturePanel}
        capturePanelPos={capturePanelPos}
        onRenameCapture={(id, name) => {
          featuresRef.current?.mapTools.renameCapturePoint(id, name)
          setCapturePanel((prev) => (prev && prev.id === id ? { ...prev, name } : prev))
        }}
        onMoveCapture={(id, lng, lat) => {
          featuresRef.current?.mapTools.moveCapturePoint(id, lng, lat)
          setCapturePanel((prev) => (prev && prev.id === id ? { ...prev, lng, lat } : prev))
        }}
        onRemoveCapture={(id) => {
          featuresRef.current?.mapTools.removeCapturePoint(id)
          setCapturePanel((prev) => (prev && prev.id === id ? null : prev))
        }}
        onCloseCapture={() => setCapturePanel(null)}
        selectionTip={selectionTip}
        selectedCount={selectedCount}
        selectionMode={props.selectionMode ?? 'none'}
        heatmapBusy={heatmapBusy}
      />
    </div>
  )
})

Baidu3DMap.displayName = 'Baidu3DMap'
