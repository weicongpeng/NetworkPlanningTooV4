/**
 * 百度 3D 图层要素样式解析（纯函数）。
 *
 * 优先级与 2D `MapInfoLayer` / Cesium `CesiumGeoJsonLayer` 保持一致：
 * 渲染默认值 < 要素自带 `_style` < 图层级用户设置 < 专题。
 * mapv-three 的 Polygon / Polyline / SimplePoint 只支持逐要素颜色与尺寸，
 * 因此颜色用 vertexColors 下发，透明度等图层级参数由调用方统一设置。
 */
import { getFieldValue, matchThematicColor, NO_FILL_COLOR } from '../../../utils/fieldValue'
import type { LayerColorSettings, ThematicSettings } from '../LabelSettingsModal'

export type BaiduGeomKind = 'point' | 'line' | 'polygon'

export interface BaiduFeatureStyle {
  fillColor: string
  strokeColor: string
  strokeWidth: number
  fillOpacity: number
  noFill: boolean
  noStroke: boolean
  pointSize: number
}

const DEFAULT_BY_KIND: Record<BaiduGeomKind, {
  fill: string; stroke: string; width: number; fillOpacity: number; pointSize: number
}> = {
  point: { fill: '#f59e0b', stroke: NO_FILL_COLOR, width: 2, fillOpacity: 1, pointSize: 6 },
  line: { fill: '#8b5cf6', stroke: '#8b5cf6', width: 3, fillOpacity: 1, pointSize: 0 },
  polygon: { fill: '#10b981', stroke: '#10b981', width: 2, fillOpacity: 1, pointSize: 0 },
}

interface FeatureStyleRaw {
  markerColor?: string
  markerSize?: number
  strokeColor?: string
  strokeWidth?: number
  strokeOpacity?: number
  fillColor?: string
  fillOpacity?: number
  fill?: boolean
}

export function resolveBaiduFeatureStyle(
  feature: { properties?: Record<string, unknown> },
  kind: BaiduGeomKind,
  color?: LayerColorSettings | null,
  thematic?: ThematicSettings | null,
): BaiduFeatureStyle {
  const props = feature.properties ?? {}
  const fs = ((props._style ?? {}) as FeatureStyleRaw)
  const user = color
  const def = DEFAULT_BY_KIND[kind]

  let fillColor: string
  let strokeColor: string

  if (kind === 'line') {
    const userLineColor = user?.borderColor && user.borderColor !== NO_FILL_COLOR
      ? user.borderColor
      : user?.fillColor
    fillColor = userLineColor ?? fs.strokeColor ?? def.stroke
    strokeColor = fillColor
  } else {
    fillColor = user?.fillColor ?? fs.fillColor ?? fs.markerColor ?? def.fill
    strokeColor = user?.borderColor ?? fs.strokeColor ?? def.stroke
  }

  let fillOpacity = user?.fillOpacity ?? fs.fillOpacity ?? def.fillOpacity
  let strokeWidth = user?.borderWidth ?? fs.strokeWidth ?? def.width
  let pointSize = user?.pointSize ?? fs.markerSize ?? def.pointSize

  if (thematic?.enabled) {
    if (thematic.field && feature.properties) {
      const c = matchThematicColor(thematic, getFieldValue(feature.properties, thematic.field))
      if (c) { fillColor = c; if (kind === 'line') strokeColor = c }
    }
    if (typeof thematic.fillOpacity === 'number') fillOpacity = thematic.fillOpacity
    if (thematic.borderColor) strokeColor = thematic.borderColor
    if (typeof thematic.pointSize === 'number') {
      if (kind === 'point') pointSize = thematic.pointSize
      else strokeWidth = thematic.pointSize
    }
  }

  const noFill = fillColor === NO_FILL_COLOR
    || (kind !== 'line' && fs.fill === false && user?.fillColor === undefined)
  const noStroke = strokeColor === NO_FILL_COLOR

  return {
    fillColor: fillColor === NO_FILL_COLOR ? def.fill : fillColor,
    strokeColor: noStroke ? def.stroke : strokeColor,
    strokeWidth,
    fillOpacity,
    noFill,
    noStroke,
    pointSize,
  }
}
