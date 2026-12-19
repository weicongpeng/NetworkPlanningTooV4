/** 百度 3D 视图参数计算与相机跳转辅助。 */
import { bd09ToGcj02, gcj02ToBd09 } from '../../../utils/coordinate'
import { rangeToZoom, zoomToRange } from './baidu3dGeo'
import type { BaiduSectorView, BaiduViewBounds } from './Baidu3DSectorLayer'

export const DEFAULT_FOV_DEG = 45

export function mapFov(engine: any): number {
  const fov = Number(engine?.camera?.fov)
  return Number.isFinite(fov) && fov > 0 ? fov : DEFAULT_FOV_DEG
}

export function getBaiduView(
  engine: any, containerHeight: number, fov: number,
): BaiduSectorView | null {
  if (!engine) return null
  try {
    const center = engine.map.getCenter() as number[]
    if (!center || center.length < 2) return null
    const [gLng, gLat] = bd09ToGcj02(Number(center[0]), Number(center[1]))
    const range = Number(engine.map.getRange())
    const zoom = rangeToZoom(range, gLat, containerHeight || 600, fov)
    let bounds: BaiduViewBounds | undefined
    try {
      const box = engine.map.getBounds?.()
      const min = box?.min
      const max = box?.max
      if (min && max && Number.isFinite(min.x) && Number.isFinite(min.y)
        && Number.isFinite(max.x) && Number.isFinite(max.y) && max.x > min.x && max.y > min.y) {
        bounds = {
          west: Math.min(min.x, max.x), east: Math.max(min.x, max.x),
          south: Math.min(min.y, max.y), north: Math.max(min.y, max.y),
        }
      }
    } catch { /* ignore */ }
    return { zoom, centerLat: gLat, centerLng: gLng, bounds }
  } catch {
    return null
  }
}

export function jumpToGcj(
  engine: any, containerHeight: number, fov: number,
  gcjLat: number, gcjLng: number, zoom?: number, immediate = false,
): void {
  if (!engine) return
  const [bLng, bLat] = gcj02ToBd09(gcjLng, gcjLat)
  const range = zoom !== undefined ? zoomToRange(zoom, gcjLat, containerHeight || 600, fov) : engine.map.getRange()
  const opts = {
    range,
    pitch: engine.map.getPitch?.() ?? 0,
    heading: engine.map.getHeading?.() ?? 0,
  }
  if (immediate) {
    engine.map.lookAt([bLng, bLat], opts)
    engine.requestRender?.()
  } else {
    engine.map.flyTo([bLng, bLat], { ...opts, duration: 1500 })
    engine.requestRender?.()
  }
}
