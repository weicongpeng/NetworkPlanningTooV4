/**
 * 百度 3D 地图的地理坐标 ↔ 屏幕像素投影工具。
 *
 * 统一约定：
 * - 底图 / mapvthree 引擎坐标一律 BD-09
 * - 交互工具内部（测量/圈选/绘制/编辑）一律 GCJ02（与 2D 显示链路一致）
 * - 抓取坐标回调 / 面板展示为 WGS84（与 OnlineMap 口径一致）
 */
import { bd09ToGcj02, bd09ToWgs84, gcj02ToBd09, wgs84ToBd09, wgs84ToGcj02 } from '../../../utils/coordinate'

export interface ScreenPoint { x: number; y: number }

/** 用 4x4 列主序矩阵变换点（含透视除法），等价于 THREE.Vector3.applyMatrix4/project */
function applyMat4(
  m: { elements: ArrayLike<number> }, x: number, y: number, z: number,
): [number, number, number] {
  const e = m.elements
  const nx = e[0] * x + e[4] * y + e[8] * z + e[12]
  const ny = e[1] * x + e[5] * y + e[9] * z + e[13]
  const nz = e[2] * x + e[6] * y + e[10] * z + e[14]
  let w = e[3] * x + e[7] * y + e[11] * z + e[15]
  if (w === 0) w = 1
  return [nx / w, ny / w, nz / w]
}

/** BD-09 经纬度 → 屏幕像素（相对地图容器；相机背面/投影失败返回 null） */
export function projectBd(
  engine: any, bdLng: number, bdLat: number, height = 0,
): ScreenPoint | null {
  try {
    const world = engine.map.projectArrayCoordinate([bdLng, bdLat, height])
    if (!world || world.length < 2) return null
    const cam = engine.camera
    // 等价 THREE：view 空间 → 裁剪空间（两次 applyMatrix4 + 透视除法）
    const view = applyMat4(cam.matrixWorldInverse, world[0], world[1], world[2] || 0)
    const ndc = applyMat4(cam.projectionMatrix, view[0], view[1], view[2])
    const v = { x: ndc[0], y: ndc[1], z: ndc[2] }
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y)) return null
    const el = engine.container as HTMLElement | undefined
    const w = el?.clientWidth || 0
    const h = el?.clientHeight || 0
    if (w <= 0 || h <= 0) return null
    return { x: (v.x * 0.5 + 0.5) * w, y: (1 - (v.y * 0.5 + 0.5)) * h }
  } catch {
    return null
  }
}

export function projectGcj(
  engine: any, lngGcj: number, latGcj: number, height = 0,
): ScreenPoint | null {
  const [bLng, bLat] = gcj02ToBd09(lngGcj, latGcj)
  return projectBd(engine, bLng, bLat, height)
}

export function projectWgs(
  engine: any, lngWgs: number, latWgs: number, height = 0,
): ScreenPoint | null {
  const [bLng, bLat] = wgs84ToBd09(latWgs, lngWgs)
  return projectBd(engine, bLng, bLat, height)
}

/** 屏幕像素（相对地图容器）→ BD-09 经纬度 */
export function screenToBd(engine: any, x: number, y: number): [number, number] | null {
  try {
    const world = engine.rendering?.picking?.pickSeaLevelWorldPosition({ x, y })
    if (!world) return null
    const arr = [Number(world.x), Number(world.y), Number(world.z) || 0]
    const geo = engine.map.unprojectArrayCoordinate(arr)
    if (!geo || !Number.isFinite(geo[0]) || !Number.isFinite(geo[1])) return null
    return [geo[0], geo[1]]
  } catch {
    return null
  }
}

/** 屏幕像素（相对地图容器）→ GCJ02 经纬度 */
export function screenToGcj(engine: any, x: number, y: number): [number, number] | null {
  const bd = screenToBd(engine, x, y)
  if (!bd) return null
  const [gLng, gLat] = bd09ToGcj02(bd[0], bd[1])
  return [gLng, gLat]
}

/** 屏幕像素（相对地图容器）→ WGS84 经纬度 */
export function screenToWgs(engine: any, x: number, y: number): [number, number] | null {
  const bd = screenToBd(engine, x, y)
  if (!bd) return null
  const [wLng, wLat] = bd09ToWgs84(bd[0], bd[1])
  return [wLng, wLat]
}

/** WGS84 → GCJ02（[lng,lat]） */
export function wgsToGcj(lngWgs: number, latWgs: number): [number, number] {
  const [gLat, gLng] = wgs84ToGcj02(latWgs, lngWgs)
  return [gLng, gLat]
}
