/**
 * 构建期复制 mapv-three 运行所需静态资源到 `public/mapvthree/assets`。
 *
 * SDK 的 worker 必须以同源 URL 加载（跨域 Worker 会被浏览器拦截），
 * 因此不能像 Cesium 那样直接指向 CDN。只复制引擎实际会用到的目录
 * （workers / 样式 / libs / 图标，约 8MB），跳过 100MB+ 的模型与天空贴图；
 * 引擎初始化时显式 `sky: null`，不依赖天空纹理。
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

const ASSET_DIRS = ['workers', 'map', 'libs', 'images']

function copyAssets(root: string): void {
  const pkgJsonPath = path.resolve(root, 'node_modules/@baidumap/mapv-three/package.json')
  if (!fs.existsSync(pkgJsonPath)) {
    console.warn('[mapvthree-assets] 缺少 node_modules/@baidumap/mapv-three，跳过静态资源复制')
    return
  }
  const version: string = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')).version
  const srcRoot = path.resolve(root, 'node_modules/@baidumap/mapv-three/dist/assets')
  const destRoot = path.resolve(root, 'public/mapvthree/assets')
  const marker = path.join(destRoot, '.version')
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8') === version) return
  fs.rmSync(destRoot, { recursive: true, force: true })
  fs.mkdirSync(destRoot, { recursive: true })
  for (const dir of ASSET_DIRS) {
    const src = path.join(srcRoot, dir)
    if (!fs.existsSync(src)) continue
    fs.cpSync(src, path.join(destRoot, dir), { recursive: true })
  }
  fs.writeFileSync(marker, version)
}

export function mapvThreeAssetsPlugin(): Plugin {
  let root = process.cwd()
  return {
    name: 'npt-mapvthree-assets',
    configResolved(config) {
      root = config.root
    },
    buildStart() {
      copyAssets(root)
    },
    configureServer() {
      copyAssets(root)
    },
  }
}
