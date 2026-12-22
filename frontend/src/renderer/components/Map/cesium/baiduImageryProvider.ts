/**
 * 百度瓦片影像提供器（Cesium）——**带 BD-09 + 百度分段墨卡托 → WGS84 纠偏**。
 *
 * 与 2D 的 `baiduLeafletLayer` 同构：Cesium 场景是 WGS84，百度瓦片是 BD-09 + 百度自有
 * 墨卡托网格。对每个请求的 **WGS84 瓦片**，用 `baiduTileSourceForWgsTile` 反算出它对应
 * 哪张百度瓦片的哪个像素，把（最多 4 张）百度瓦片按该偏移画进一张 256×256 画布返回给 Cesium。
 *
 * 失败语义与 `amapImageryProvider` 一致：子瓦片重试后仍失败或请求被取消一律 reject，
 * 绝不返回"全透明画布冒充成功"（Cesium 会缓存成功纹理且不再重试，形成永久空洞）。
 */
import { baiduSubdomains, baiduTileSourceForWgsTile, baiduNativeMaxZoom } from '../../../config/mapSources'

export const BAIDU_TILE_RETRY_DELAYS_MS = [200, 600] as const
export const BAIDU_TILE_TIMEOUT_MS = 8000

export interface BaiduImageryOptions {
  credit?: string
}

/**
 * 创建一个"纠偏后的百度瓦片"影像提供器。
 * urlTemplate 形如 `baiduTileUrl(kind, ak)`，含 {s}{x}{y}{z} 占位符。
 */
export function createBaiduImageryProvider(
  C: any,
  urlTemplate: string,
  opts: BaiduImageryOptions = {},
): any {
  const kind: 'vector' | 'satellite' = urlTemplate.includes('qt=satepc') ? 'satellite' : 'vector'
  const subs = baiduSubdomains(kind)
  const provider = new C.UrlTemplateImageryProvider({
    url: urlTemplate,
    subdomains: subs,
    minimumLevel: 3,
    maximumLevel: baiduNativeMaxZoom(kind),
    credit: opts.credit ?? '百度地图',
  })

  const tileUrl = (z: number, x: number, y: number): string => {
    const enc = (v: number) => (v < 0 ? `M${Math.abs(v)}` : String(v))
    return urlTemplate
      .replace('{s}', subs[Math.abs(x + y) % subs.length])
      .replace('{x}', enc(x))
      .replace('{y}', enc(y))
      .replace('{z}', String(z))
  }

  const loadTileOnce = (
    z: number, x: number, y: number, isCancelled: () => boolean,
  ): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      let settled = false
      const finish = (fn: () => void) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn()
      }
      const timer = setTimeout(
        () => finish(() => reject(new Error(`baidu tile timeout ${z}/${x}/${y}`))),
        BAIDU_TILE_TIMEOUT_MS,
      )
      img.onload = () => finish(() => {
        if (isCancelled()) reject(new Error(`baidu imagery cancelled ${z}/${x}/${y}`))
        else resolve(img)
      })
      img.onerror = () => finish(() => reject(new Error(`baidu tile ${z}/${x}/${y}`)))
      img.src = tileUrl(z, x, y)
    })

  const loadTile = async (
    z: number, x: number, y: number, isCancelled: () => boolean,
  ): Promise<HTMLImageElement> => {
    let lastError: unknown
    for (let attempt = 0; attempt <= BAIDU_TILE_RETRY_DELAYS_MS.length; attempt++) {
      if (isCancelled()) throw new Error(`baidu imagery cancelled ${z}/${x}/${y}`)
      try {
        return await loadTileOnce(z, x, y, isCancelled)
      } catch (e) {
        lastError = e
        const delay = BAIDU_TILE_RETRY_DELAYS_MS[attempt]
        if (delay !== undefined && !isCancelled()) {
          await new Promise((r) => setTimeout(r, delay))
        }
      }
    }
    throw lastError
  }

  provider.requestImage = function (x: number, y: number, level: number, request: any) {
    const size = 256
    const src = baiduTileSourceForWgsTile(level, x, y, size)
    const scale = size / src.span
    const sx = src.bx * size + src.offX
    const sy = src.by * size + src.offY // 源区域上边界（百度 y 最大）
    // 只请求与源矩形 [sx,sx+span] × [sy-span,sy] 真正相交的瓦片，
    // 避免多请求边缘瓦片偶发失败导致整块 reject（3D 无重试缓存，失败即空洞）
    const tx0 = src.bx
    const tx1 = Math.floor((sx + src.span - 1) / size)
    const ty1 = src.by
    const ty0 = Math.floor((sy - src.span) / size)
    const tiles: Array<[number, number]> = []
    for (let tx = tx0; tx <= tx1; tx++) {
      for (let ty = ty0; ty <= ty1; ty++) tiles.push([tx, ty])
    }

    let cancelled = false
    if (request && typeof request === 'object') {
      const prevCancel = request.cancelFunction
      request.cancelFunction = () => {
        cancelled = true
        if (typeof prevCancel === 'function') prevCancel.call(request)
      }
    }

    const requests = tiles.map(([tx, ty]) =>
      loadTile(level, tx, ty, () => cancelled).then((img) => ({ img, tx, ty })))

    return Promise.all(requests).then((parts) => {
      const canvas = document.createElement('canvas')
      canvas.width = size
      canvas.height = size
      const ctx = canvas.getContext('2d')
      if (ctx) {
        for (const p of parts) {
          // 瓦片顶行 = 百度 y 最大 = (ty+1)*size；画布 y 与百度 y 反向
          const dx = (p.tx * size - sx) * scale
          const dy = (sy - (p.ty + 1) * size) * scale
          ctx.drawImage(p.img, dx, dy, size * scale, size * scale)
        }
      }
      return canvas
    }).catch((err) => {
      if (cancelled) throw new Error(`baidu imagery cancelled ${level}/${x}/${y}`)
      throw new Error(`baidu tile unavailable ${level}/${x}/${y}: ${String(err?.message || err)}`)
    })
  }

  return provider
}
