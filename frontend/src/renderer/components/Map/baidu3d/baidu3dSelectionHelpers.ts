/**
 * 百度 3D 圈选目标解析与要素收集辅助（GCJ02 口径）。
 * 与 CesiumMap 的 resolveSelectionTarget / layerSelectables / decorationSelectables 同口径。
 */
import { useMapStore } from '../../../store/mapStore'
import { orderWithIds, isLayerSelectable } from '../layerZOrder'
import { featureSelectionId } from '../cesium/cesiumGeoJson'
import type { SelectionTarget, SelectableFeature } from '../cesium/CesiumSelectionSession'
import { transformGeometryBd09ToGcj02 } from './baidu3dGeo'
import type { Baidu3DGeoJsonManager } from './Baidu3DGeoJsonManager'

export function resolveBaiduSelectionTarget(
  props: any,
  mapSettings: any,
  visibility: { lte: boolean; nr: boolean },
): SelectionTarget {
  const order = props.layerOrder
  const selectable = props.selectableMap ?? {}
  // 1. 基站
  for (const id of orderWithIds(order?.sector, ['lte-sectors', 'nr-sectors'])) {
    const visible = id === 'lte-sectors' ? visibility.lte : visibility.nr
    if (visible && isLayerSelectable(selectable, id)) {
      return { kind: 'sector', networkType: id === 'lte-sectors' ? 'lte' : 'nr' }
    }
  }
  // 2. 图层文件
  const mapInfoFiles = (props.layerFiles ?? []) as any[]
  for (const id of orderWithIds(order?.mapinfo, mapInfoFiles.map((f) => f.id))) {
    const f = mapInfoFiles.find((x) => x.id === id)
    if (!f) continue
    const vis = mapSettings.layerFileVisibility?.[id] ?? f.visible
    if (vis && isLayerSelectable(selectable, id)) return { kind: 'layer', layerId: id }
  }
  // 3. 地理化数据
  const geoFiles = (props.pointFiles ?? []) as any[]
  for (const id of orderWithIds(order?.geodata, geoFiles.map((f) => f.id))) {
    const f = geoFiles.find((x) => x.id === id)
    if (!f) continue
    const vis = mapSettings.pointFileVisibility?.[id] ?? f.visible
    if (vis && isLayerSelectable(selectable, id)) return { kind: 'layer', layerId: id }
  }
  // 4. 装饰图层
  if (props.decorationLayerVisible !== false && isLayerSelectable(selectable, 'decoration-layer')) {
    return { kind: 'decoration' }
  }
  return null
}

/** 指定图层要素（管理器内部按 BD09 存储，这里转回 GCJ02 供圈选/编辑命中） */
export function gcjLayerSelectables(
  geo: Baidu3DGeoJsonManager | null, layerId: string,
): SelectableFeature[] {
  const features = geo?.getLayerFeatures(layerId) ?? []
  const out: SelectableFeature[] = []
  features.forEach((f: any, i: number) => {
    if (!f.geometry) return
    out.push({
      id: featureSelectionId(f.properties, layerId, i),
      geometry: transformGeometryBd09ToGcj02(f.geometry),
      properties: (f.properties ?? {}) as Record<string, unknown>,
    })
  })
  return out
}

/** 装饰图层要素（store 中本就是 GCJ02） */
export function gcjDecorationSelectables(): SelectableFeature[] {
  const { decorationFeatures } = useMapStore.getState() as any
  const out: SelectableFeature[] = []
  ;(decorationFeatures ?? []).forEach((f: any, i: number) => {
    if (!f.geometry) return
    out.push({
      id: featureSelectionId(f.properties, 'decoration-layer', i),
      geometry: f.geometry,
      properties: (f.properties ?? {}) as Record<string, unknown>,
    })
  })
  return out
}
