/** 百度 3D 地图的功能联动 effects（工具模式、圈选、热力重放、标签同步、编辑隐藏、快捷键）。 */
import { useEffect, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from 'react'
import { selectionManager } from '../../../services/selectionManager'
import type { Baidu3DFeatures } from './baidu3dFeatures'
import type { Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'

export interface Baidu3DFeatureBindingsOptions {
  ready: boolean
  featuresRef: RefObject<Baidu3DFeatures | null>
  geoRef: RefObject<Baidu3DGeoJsonManager | null>
  engineRef: RefObject<any>
  tRef: MutableRefObject<(key: string, opts?: any) => any>
  setSelectionTip: Dispatch<SetStateAction<string>>
  measureMode?: boolean
  captureMode?: boolean
  selectionMode?: string
  sectorLabelVisibility?: Record<string, boolean>
  labelSettingsMap?: Record<string, any>
  layerFiles?: any[]
  pointFiles?: any[]
  decorationLayerVisible?: boolean
  decorationFeatures?: any[]
  locationPoints?: any[]
  editableLayerId: string | null
  mapSettings: any
}

export function useBaidu3DFeatureBindings(o: Baidu3DFeatureBindingsOptions): void {
  const { ready, featuresRef, geoRef, engineRef, tRef, setSelectionTip, mapSettings } = o
  const replayHeat = () => {
    featuresRef.current?.heatmaps.replayHeatmaps()
    featuresRef.current?.labels.sync()
  }

  useEffect(() => {
    if (!ready) return
    void geoRef.current?.syncLayers().then(replayHeat)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    ready, o.layerFiles, o.pointFiles,
    mapSettings.layerFileVisibility, mapSettings.pointFileVisibility,
    mapSettings.colorSettingsMap, mapSettings.thematicSettingsMap,
  ])

  useEffect(() => {
    if (!ready) return
    geoRef.current?.syncDecoration()
    featuresRef.current?.labels.sync()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, o.decorationFeatures, o.locationPoints, o.decorationLayerVisible])

  useEffect(() => {
    if (!ready) return
    void geoRef.current?.syncLayers().then(replayHeat)
    geoRef.current?.syncDecoration()
    featuresRef.current?.heatmaps.replayHeatmaps()
    featuresRef.current?.labels.sync()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, o.editableLayerId])

  useEffect(() => {
    if (!ready) return
    const tools = featuresRef.current?.mapTools
    if (!tools) return
    if (o.measureMode) tools.setMode('measure')
    else if (o.captureMode) tools.setMode('capture')
    else tools.setMode(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, o.measureMode, o.captureMode])

  useEffect(() => {
    if (!ready) return
    const mode = o.selectionMode ?? 'none'
    featuresRef.current?.selection.setMode(mode as any)
    const ctrl = engineRef.current?.controller
    if (!ctrl) return
    const active = mode !== 'none'
    try {
      ctrl.enablePan = !active
      ctrl.enableRotate = !active
      ctrl.enableTilt = !active
    } catch { /* ignore */ }
    return () => {
      try {
        if (ctrl) { ctrl.enablePan = true; ctrl.enableRotate = true; ctrl.enableTilt = true }
      } catch { /* ignore */ }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, o.selectionMode])

  useEffect(() => {
    if (!ready) return
    featuresRef.current?.heatmaps.replayHeatmaps()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, mapSettings.heatmapSettingsMap])

  useEffect(() => {
    if (!ready) return
    featuresRef.current?.labels.sync()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    ready, o.sectorLabelVisibility, o.labelSettingsMap,
    mapSettings.sectorLabelVisibility, mapSettings.layerFileLabelVisibility,
    mapSettings.pointFileLabelVisibility, mapSettings.labelSettingsMap,
    mapSettings.decorationLabelVisible, o.decorationLayerVisible,
    o.layerFiles, o.pointFiles,
  ])

  useEffect(() => {
    if (!ready) return
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null
      const tag = el?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return
      const features = featuresRef.current
      if (!features) return
      if (features.mapTools.handleKeyDown(e)) return
      if (features.selection.handleKeyDown(e)) return
      if (e.key === 'c' && (e.ctrlKey || e.metaKey)) {
        const picked = features.selection.getSelectedProperties()
        if (picked.length === 0) return
        void selectionManager.copyToClipboard(picked).then((res) => {
          setSelectionTip((prev) => {
            const suffix = res.success
              ? String(tRef.current('map.copiedExcelHint') || '属性文本已复制，可直接粘贴到 Excel')
              : String(tRef.current('map.copyFailed') || '复制失败，请检查浏览器剪贴板权限')
            return prev ? `${prev}；${suffix}` : suffix
          })
        })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready])
}
