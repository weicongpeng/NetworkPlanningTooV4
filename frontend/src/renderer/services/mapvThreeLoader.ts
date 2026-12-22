/**
 * 百度地图 JSAPI Three（`@baidumap/mapv-three`）动态加载器。
 *
 * 与 CesiumJS 一致：仅在真正切换到「百度3D地图」时才加载引擎分包，
 * 不拖慢首屏。静态资源（worker / 样式 / 图标）由 Vite 插件从
 * node_modules 复制到 `public/mapvthree/assets`，经后端同域托管。
 */

/** 与 package.json 中依赖版本保持一致（vite 插件校验资源版本用） */
export const MAPV_THREE_VERSION = '1.8.0'

/** 引擎静态资源根路径（末尾必须有 `/`，对应 public/mapvthree 目录） */
export const MAPV_BASE_URL = '/mapvthree/'

type MapvThreeModule = Record<string, any>

let loadPromise: Promise<MapvThreeModule> | null = null

/** 加载 mapv-three（幂等，重复调用复用同一 Promise） */
export function loadMapvThree(): Promise<MapvThreeModule> {
  if (loadPromise) return loadPromise
  const win = window as unknown as Record<string, unknown>
  win.MAPV_BASE_URL = MAPV_BASE_URL
  loadPromise = import('@baidumap/mapv-three')
    .then((mod) => mod as unknown as MapvThreeModule)
    .catch((err) => {
      loadPromise = null
      throw err
    })
  return loadPromise
}
