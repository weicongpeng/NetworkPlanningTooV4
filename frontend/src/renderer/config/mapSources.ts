/**
 * 地图源（底图）配置——纯函数，不依赖 Leaflet / Cesium。
 *
 * 十一选一的地图源由工具栏「地图切换」下拉决定（store 的 `mapSource`）：
 *   高德/百度/腾讯/天地图 各矢量图与卫星图 / Cesium3D、百度3D地图 / 空地图
 *
 * 坐标系注意：
 * - 高德瓦片是 GCJ02，本项目的显示链路（工参 displayLat/Lng、图层文件、装饰要素）整体也是 GCJ02，
 *   两者直接对齐。
 * - 天地图是 CGCS2000≈WGS84，与 GCJ02 有 100~700 米整体偏移。2D 侧用 `wgs84TileCoords()`
 *   做瓦片偏移补偿（把 GCJ02 网格的瓦片换算成 WGS84 网格的瓦片再取图）；3D 侧 Cesium 本身
 *   就是 WGS84，无需补偿。
 */
import { gcj02ToBd09, gcj02ToWgs84, wgs84ToBd09, wgs84ToGcj02 } from '../utils/coordinate'

/** 地图源 */
export type MapSource =
  | 'amap-vector'
  | 'amap-satellite'
  | 'baidu-vector'
  | 'baidu-satellite'
  | 'tencent-vector'
  | 'tencent-satellite'
  | 'tdt-vector'
  | 'tdt-satellite'
  | 'cesium'
  | 'baidu3d'
  | 'none'

/** 下拉顺序即此数组顺序 */
export const MAP_SOURCE_OPTIONS: MapSource[] = [
  'amap-vector',
  'amap-satellite',
  'baidu-vector',
  'baidu-satellite',
  'tencent-vector',
  'tencent-satellite',
  'tdt-vector',
  'tdt-satellite',
  'cesium',
  'baidu3d',
  'none',
]

/** 2D 引擎（决定用哪家瓦片） */
export type Map2dEngine = 'amap' | 'baidu' | 'tencent' | 'tianditu'

/** 当前地图源对应的 2D 引擎；3D / 空地图返回 null */
export function engineOf(source: MapSource): Map2dEngine | null {
  if (source === 'amap-vector' || source === 'amap-satellite') return 'amap'
  if (source === 'baidu-vector' || source === 'baidu-satellite') return 'baidu'
  if (source === 'tencent-vector' || source === 'tencent-satellite') return 'tencent'
  if (source === 'tdt-vector' || source === 'tdt-satellite') return 'tianditu'
  return null
}

/** 当前地图源对应的底图类型；3D / 空地图返回 null */
export function layerKindOf(source: MapSource): 'vector' | 'satellite' | null {
  if (source === 'amap-vector' || source === 'tdt-vector' || source === 'baidu-vector'
    || source === 'tencent-vector') return 'vector'
  if (source === 'amap-satellite' || source === 'tdt-satellite' || source === 'baidu-satellite'
    || source === 'tencent-satellite') return 'satellite'
  return null
}

/**
 * CRS 家族：百度用自有分段墨卡托（BD-09），其它 2D 源用标准 Web Mercator。
 * Leaflet 的 CRS 是地图实例级、创建后不可更换，故跨家族切换必须重建地图实例。
 */
export type CrsFamily = 'baidu' | 'standard'
export function crsFamilyOf(source: MapSource): CrsFamily {
  return engineOf(source) === 'baidu' ? 'baidu' : 'standard'
}

/** 是否 3D（CesiumJS） */
export function isCesiumSource(source: MapSource): boolean {
  return source === 'cesium'
}

/** 是否 3D（百度地图 JSAPI Three，基于 Three.js） */
export function isBaidu3dSource(source: MapSource): boolean {
  return source === 'baidu3d'
}

/** 是否任一 3D 地图源 */
export function is3dSource(source: MapSource): boolean {
  return isCesiumSource(source) || isBaidu3dSource(source)
}

// ===== 高德瓦片 =====

/**
 * 高德栅格瓦片 URL。
 *
 * - 卫星 `style=6`：**纯影像，不含任何注记**（实测返回 JPEG）。底图本身没有注记，
 *   地名靠叠加**天地图影像注记 cia**（见 `isAnnotationApplicable`——影像注记跨底图共用）。
 * - 矢量：走**高德官方标准矢量**（`style=8`，注记已烘进底图，参数写法与官方
 *   `webrd?lang=zh_cn&size=1&scale=1&style=8` 一致）。关掉「矢量注记」时改取
 *   `ltype=11` 的**无注记**矢量底图（实测道路/绿地/水系都在、一个文字都没有），
 *   于是开关仍然有效：开=官方原生观感，关=干净底图。
 *
 * 注：`scl=1` 与官方的 `scale=1` 返回同一张瓦片（实测 md5 一致），这里用官方写法。
 */
export function amapTileUrl(
  kind: 'vector' | 'satellite',
  opts?: { vectorAnnotations?: boolean },
): string {
  if (kind === 'satellite') {
    return 'https://webst02.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}'
  }
  const base = 'https://webrd02.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8'
  return opts?.vectorAnnotations === false ? `${base}&ltype=11&x={x}&y={y}&z={z}` : `${base}&x={x}&y={y}&z={z}`
}

/**
 * 高德底图的注记开关。
 *
 * 两项都不是高德自己的注记层（高德矢量已把注记烘进官方 style=8 底图），而是控制
 * **天地图 cia 影像注记**要不要叠在高德卫星影像之上：
 * - `vector`：矢量底图取官方 style=8（自带注记）还是 ltype=11 无注记版
 * - `image`：卫星影像上是否叠加天地图影像注记
 */
export interface AmapAnnotations {
  /** 矢量注记：开=官方 style=8 底图（自带注记），关=ltype=11 无注记底图 */
  vector: boolean
  /** 影像注记：天地图 cia 叠在高德卫星影像上 */
  image: boolean
}

// ===== 腾讯瓦片 =====

/** 内置默认腾讯 Key（浏览器端 Key，出厂值，UI 脱敏展示、用户可更换） */
export const DEFAULT_TENCENT_KEY = 'JB7BZ-K4GCT-QIKX7-LTZYH-CSNBE-DDFJW'

/**
 * 腾讯可缩放到的最深层级：与高德/天地图一致放到 20，19-20 级拉伸 18 级瓦片。
 */
export const TENCENT_MAX_ZOOM = 20

/**
 * 腾讯服务端**真实存在瓦片**的最大层级 = 18（实测：矢量/影像/注记在 z19 全部变成
 * 空白占位图——影像是直接印着「此区域无卫星图」的 PNG，矢量是纯色 JPEG，注记是空 PNG；
 * z20 甚至返回 7 字节响应）。官方 JS API 配置写 1-19 并不代表 19 级有数据。
 *
 * 所以它只约束「请求哪一级瓦片」（Leaflet `maxNativeZoom`），不约束可缩放到的最深层级
 * （那是 `TENCENT_MAX_ZOOM`）。若把它设成 19，缩放到最大就会铺满「此区域无卫星图」占位瓦片。
 */
export const TENCENT_NATIVE_MAX_ZOOM = 18
export const TENCENT_SUBDOMAINS = ['0', '1', '2', '3']

/**
 * 腾讯瓦片 URL 模板。占位符 {z}{x}{y} 由自定义图层替换为**翻转 Y** 网格：
 * 官方瓦片是 TMS 行号（yFlip = 2^z - 1 - y），不是标准 XYZ，直接按同 y 铺会得到空白水域。
 * - 矢量：`styleid=1` 已把注记烘进底图
 * - 卫星：`sateTiles` 纯影像，注记由 `styleid=2` 透明层单独叠加
 * - 卫星 URL 的 `{xb}/{yb}` 是 x/yFlip 右移 4 位的目录分片
 */
export function tencentTileUrl(
  kind: 'vector' | 'satellite', key: string, annotation = false,
): string {
  const tk = key || DEFAULT_TENCENT_KEY
  if (kind === 'satellite' && !annotation) {
    return (
      `https://p{s}.map.gtimg.com/sateTiles/{z}/{xb}/{yb}/{x}_{y}.jpg` +
      `?version=101&key=${tk}`
    )
  }
  return (
    `https://rt{s}.map.gtimg.com/tile?z={z}&x={x}&y={y}` +
    `&styleid=${annotation ? 2 : 1}&scene=0&version=114&key=${tk}`
  )
}

// ===== 天地图瓦片 =====

/** 内置默认天地图 Key（浏览器端 Key，出厂值，UI 脱敏展示、用户可更换） */
export const DEFAULT_TIANDITU_KEY = 'ceab5b4113db5f37b5338361a7ab3fb4'

/** 天地图 WMTS 图层编码 */
export type TiandituLayer = 'vec' | 'cva' | 'img' | 'cia' | 'ter' | 'cta' | 'eva'

/** 天地图 WMTS 子域（t0~t7） */
export const TIANDITU_SUBDOMAINS = ['0', '1', '2', '3', '4', '5', '6', '7']

/**
 * 天地图 WMTS 声明的最大级别（可缩放到的最深层级）。
 *
 * 设成 20（而不是官方文档写的 18）是为了与高德拉齐：高德的栅格瓦片实际可下到 z20，
 * 本项目把最大缩放统一到 20 后，两边"放到最大"的观感一致。
 * 但**取瓦片**的层级仍受 `TIANDITU_NATIVE_MAX_ZOOM` 限制（见下），
 * 19-20 级由客户端拉伸 18 级瓦片显示 —— 与高德分支的 `maxNativeZoom: 18` 同一口径。
 */
export const TIANDITU_MAX_ZOOM = 20

/**
 * 天地图服务端**真实存在瓦片**的最大级别 = 18（官方文档口径，实测超过 18 级：
 * 矢量图会错位、影像图直接提示"此级别下，该区域无影像"）。
 *
 * 所以它只约束"请求哪一级瓦片"（2D `maxNativeZoom`、3D `maximumLevel`），
 * 不约束可缩放到的最深层级（那是 `TIANDITU_MAX_ZOOM`）。
 * 若把它也设成 20，19/20 级会去请求不存在的瓦片 → 底图整片空白/报错。
 */
export const TIANDITU_NATIVE_MAX_ZOOM = 18

/**
 * 天地图 WMTS 瓦片 URL 模板（球面墨卡托 `_w`）。
 * 占位符 `{s}` `{z}` `{x}` `{y}` 同时兼容 Leaflet 与 Cesium 的模板替换。
 */
export function tiandituTileUrl(layer: TiandituLayer, key: string): string {
  const tk = key || DEFAULT_TIANDITU_KEY
  return (
    `https://t{s}.tianditu.gov.cn/${layer}_w/wmts` +
    '?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
    `&LAYER=${layer}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles` +
    `&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=${tk}`
  )
}

/**
 * 天地图注记图层（按当前底图类型叠加）。
 *
 * 影像注记 cia 是**跨底图共用**的：不论底下是高德卫星还是天地图影像，叠加的都是这同一张
 * 天地图 cia（2D 侧靠 `tiandituTileSource` 做 WGS84→GCJ02 纠偏，与底图来源无关；
 * 3D 侧 Cesium 本身就是 WGS84，直接加层无需纠偏）。
 * cva 只给天地图矢量用（高德矢量底图自带官方注记，不需要再叠）；cta 没有匹配底图。
 */
export const TIANDITU_ANNOTATION_BASE: Record<'cva' | 'cia' | 'cta', TiandituLayer> = {
  cva: 'vec', cia: 'img', cta: 'ter',
}

/** 当前地图源对应的天地图底图编码；非天地图/空地图返回 null */
export function tiandituBaseLayerOf(source: MapSource): TiandituLayer | null {
  if (source === 'tdt-vector') return 'vec'
  if (source === 'tdt-satellite') return 'img'
  return null
}

/** 该注记是否适用于当前地图源（不适用则不渲染，避免多套注记叠加） */
export function isAnnotationApplicable(
  code: 'cva' | 'cia' | 'cta', source: MapSource,
): boolean {
  // 影像注记：凡是卫星/影像类底图都叠（高德卫星、天地图卫星）
  if (code === 'cia') return layerKindOf(source) === 'satellite'
  // 其余注记只服务天地图自己的底图
  const base = tiandituBaseLayerOf(source)
  return base !== null && TIANDITU_ANNOTATION_BASE[code] === base
}

/** 天地图注记图层（按当前底图类型叠加） */
export interface TiandituAnnotations {
  /** 矢量注记 cva */
  vector: boolean
  /** 影像注记 cia */
  image: boolean
  /** 地形注记 cta */
  terrain: boolean
}

// ===== 瓦片坐标换算（Web Mercator） =====

/** 经度 → 瓦片列号（浮点） */
export function lngToTileX(lng: number, z: number): number {
  return ((lng + 180) / 360) * Math.pow(2, z)
}

/** 纬度 → 瓦片行号（浮点） */
export function latToTileY(lat: number, z: number): number {
  const rad = (lat * Math.PI) / 180
  return ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, z)
}

/** 瓦片列号 → 经度 */
export function tileXToLng(x: number, z: number): number {
  return (x / Math.pow(2, z)) * 360 - 180
}

/** 瓦片行号 → 纬度 */
export function tileYToLat(y: number, z: number): number {
  const n = Math.PI - (2 * Math.PI * y) / Math.pow(2, z)
  return (180 / Math.PI) * Math.atan(Math.sinh(n))
}

/** 天地图瓦片重投影源：应从哪张 WGS84 瓦片的哪个像素偏移开始绘制 */
export interface TiandituTileSource {
  /** WGS84 瓦片列号（起始，可能为负/越界，调用方需按 2^z 取模） */
  wx: number
  /** WGS84 瓦片行号（起始） */
  wy: number
  /** 起始瓦片内的像素偏移（0 ≤ off < tileSize） */
  offX: number
  offY: number
}

/**
 * 天地图瓦片纠偏：一张 GCJ02 瓦片对应的 WGS84 重投影源。
 *
 * 天地图瓦片是 WGS84，而本页显示链路整体是 GCJ02（工参已转 GCJ02、高德瓦片也是 GCJ02），
 * 直接按同 z/x/y 铺会整体偏移 100~700 米。
 *
 * 做法：取该 GCJ02 瓦片**左上角**，换算到 WGS84 后落在 WGS84 网格的哪个像素；
 * 把这个 WGS84 像素画到画布的 (0,0)，整张瓦片就与 GCJ02 数据对齐了。
 *
 * 关键：**偏移必须烘进瓦片位图，不能用"平移瓦片层容器"实现**——容器平移量随缩放级别
 * 翻倍，而 Leaflet 的缩放动画期间只按旧 zoom 的平移量渲染，动画中底图会整幅漂移。
 * 也不能像更早的实现那样把整张瓦片取整到一张 WGS84 瓦片（残留最多半张瓦片错位）。
 */
export function tiandituTileSource(
  z: number,
  x: number,
  y: number,
  tileSize = 256,
): TiandituTileSource {
  const lngG = tileXToLng(x, z)
  const latG = tileYToLat(y, z)
  const [latW, lngW] = gcj02ToWgs84(latG, lngG)
  const px = lngToTileX(lngW, z) * tileSize
  const py = latToTileY(latW, z) * tileSize
  const wx = Math.floor(px / tileSize)
  const wy = Math.floor(py / tileSize)
  return { wx, wy, offX: px - wx * tileSize, offY: py - wy * tileSize }
}

/**
 * 高德瓦片纠偏（3D 用）：一张 **WGS84** 瓦片应当从哪张 **GCJ02** 瓦片的哪个像素开始绘制。
 *
 * 与 `tiandituTileSource` **互为反向**：那边解决"2D 显示链路是 GCJ02、天地图是 WGS84"，
 * 这边解决"3D（Cesium）是 WGS84、高德是 GCJ02"。不纠偏的话，高德底图会相对工参/图层
 * 整体偏 100~700 米。
 *
 * 同 2D 的做法：取 WGS84 瓦片左上角换算到 GCJ02 网格 → 落在哪张 GCJ02 瓦片的哪个像素，
 * 把该 GCJ02 瓦片按这个偏移画到画布 (0,0)，整张瓦片就与 WGS84 数据对齐了。
 * （GCJ02 偏移在一张瓦片范围内变化只有几米，远小于 1 像素，所以按左上角取整张偏移即可。）
 */
export function amapTileSourceForWgsTile(
  z: number,
  x: number,
  y: number,
  tileSize = 256,
): TiandituTileSource {
  const lngW = tileXToLng(x, z)
  const latW = tileYToLat(y, z)
  const [latG, lngG] = wgs84ToGcj02(latW, lngW)
  const px = lngToTileX(lngG, z) * tileSize
  const py = latToTileY(latG, z) * tileSize
  const gx = Math.floor(px / tileSize)
  const gy = Math.floor(py / tileSize)
  return { wx: gx, wy: gy, offX: px - gx * tileSize, offY: py - gy * tileSize }
}

// ===== 百度瓦片 =====

/**
 * 内置默认百度 AK（浏览器端类型，出厂值，UI 脱敏展示、用户可更换）。
 * 服务端类型 AK 不能用于浏览器地图加载，故此处只放浏览器端 AK。
 */
export const DEFAULT_BAIDU_API_KEY = 'x5GHxe726F8jpSILH3mbtRBxMoBntUuR'

/** 百度矢量/卫星瓦片域名（实测官方 JS API 3.0 两者都用 maponline0~3，非已失效的 api.map.baidu.com/images） */
const BAIDU_VECTOR_SUBDOMAINS = ['0', '1', '2', '3']
const BAIDU_SATELLITE_SUBDOMAINS = ['0', '1', '2', '3']
/** 官方瓦片版本标记（udt）；百度会定期更新，失效时仅需改这里 */
const BAIDU_TILE_UDT = '20261217'

/**
 * 百度可缩放到的最深层级。实测 z19 矢量/卫星/注记瓦片在部分区域为空白占位图，
 * 即便 maxNativeZoom=18 拉伸显示，仍会在缩放到底时偶发白块。
 * 按"避免空白"的要求，直接把最大可缩放级别封顶到 18（与原生数据级别一致），
 * 彻底消除 z19 拉伸层。
 */
export const BAIDU_MAX_ZOOM = 18
/**
 * 百度各类瓦片真实存在数据的最大层级（实测 map.baidu.com 真实请求 + 直接抓瓦片）：
 * - 矢量底图 styles=pl：z18 有大量真实数据（河源市区 50 张样本 62% >2KB，最高 10KB，
 *   含建筑栋数/POI），官网 z18 也请求 z18 原生瓦片；z19 是空白占位图（197B 纯色）。
 * - 卫星影像 starpic：z19 仍是真实影像（约 12KB JPEG），z20 才明显变差。
 * - 注记层 styles=sl：z19 已是空白（210B），故注记上限 18。
 * 更早曾统一设为 17，导致 z18 用 z17 拉伸 2×，注记被拉大模糊、建筑栋数丢失。
 */
export const BAIDU_VECTOR_NATIVE_MAX_ZOOM = 18
/**
 * 卫星影像原生上限设为 18（应用户要求）：z19 部分区域瓦片为空白，
 * 收到 18 后由 Leaflet 拉伸显示，避免缩放到底出现整片空白。
 */
export const BAIDU_SATELLITE_NATIVE_MAX_ZOOM = 18
/** 兼容旧引用：底图默认取矢量上限；具体到图层请用 baiduNativeMaxZoom() */
export const BAIDU_NATIVE_MAX_ZOOM = BAIDU_VECTOR_NATIVE_MAX_ZOOM

/** 按瓦片类型返回原生最大层级 */
export function baiduNativeMaxZoom(kind: 'vector' | 'satellite' | 'annotation'): number {
  if (kind === 'satellite') return BAIDU_SATELLITE_NATIVE_MAX_ZOOM
  return BAIDU_VECTOR_NATIVE_MAX_ZOOM // vector 与 annotation 均为 18
}

/**
 * 百度瓦片 URL 模板（占位符 {s}{x}{y}{z} 兼容 Leaflet/Cesium）。
 *
 * 参数形态来自 headless Chromium 实测百度官方地图（map.baidu.com）真实发出的瓦片请求，
 * 与 JS API 文档里"带 ak/from"的写法不同——裸瓦片 CDN 并不需要 ak：
 * - 矢量：`maponline{s}.bdimg.com/tile/?qt=vtile&x=&y=&z=&styles=pl&udt=&scaler=1&showtext=1`
 * - 卫星：`maponline{s}.bdimg.com/starpic/?qt=satepc&u=x=..;y=..;z=..;v=009;type=sate&fm=46&udt=`
 *
 * ak 参数保留在签名里只为将来可切换到需鉴权的官方服务；当前裸瓦片 URL 不使用它。
 * 注意：x/y 必须是百度自有分段墨卡托网格编号（`baiduTileSource*` 算出），非标准 XYZ。
 */
export function baiduTileUrl(kind: 'vector' | 'satellite', ak: string, showText = true): string {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  void ak
  if (kind === 'satellite') {
    return (
      `https://maponline{s}.bdimg.com/starpic/?qt=satepc` +
      `&u=x={x};y={y};z={z};v=009;type=sate&fm=46&udt=${BAIDU_TILE_UDT}`
    )
  }
  return (
    `https://maponline{s}.bdimg.com/tile/?qt=vtile` +
    `&x={x}&y={y}&z={z}&styles=pl&udt=${BAIDU_TILE_UDT}&scaler=1&showtext=${showText ? 1 : 0}`
  )
}

/**
 * 百度卫星注记层（透明底、只有文字/道路名）。
 * 官方卫星模式实测：底图 starpic(type=sate) 之上叠一层
 * `qt=vtile&styles=sl&v=083&udt=...` 的透明 PNG（带 tRNS）。
 * 传 showText=false 时矢量底图去掉注记（showtext=0）。
 */
export function baiduAnnotationUrl(kind: 'vector' | 'satellite'): string {
  if (kind === 'satellite') {
    return (
      `https://maponline{s}.bdimg.com/tile/?qt=vtile` +
      `&x={x}&y={y}&z={z}&styles=sl&v=083&udt=${BAIDU_TILE_UDT}&scaler=1&showtext=1`
    )
  }
  return (
    `https://maponline{s}.bdimg.com/tile/?qt=vtile` +
    `&x={x}&y={y}&z={z}&styles=pl&udt=${BAIDU_TILE_UDT}&scaler=1&showtext=1`
  )
}

/** 百度瓦片子域列表（按 kind 取），供 Leaflet/Cesium 的 subdomains 使用 */
export function baiduSubdomains(kind: 'vector' | 'satellite'): string[] {
  return kind === 'satellite' ? BAIDU_SATELLITE_SUBDOMAINS : BAIDU_VECTOR_SUBDOMAINS
}

//
// 百度分段墨卡托投影（BD-09 经纬度 ↔ BD-09 墨卡托米）
// 常量直接取自百度官方 JS API 3.0 的 MercatorProjection（GG/Ru/YP/DG），
// 保证与百度瓦片网格完全一致；算法见下方 ll2mc/mc2ll。
//
const BD_MC_BAND = [1.289059486e7, 8362377.87, 5591021, 3481989.83, 1678043.12, 0]
const BD_LL_BAND = [86, 60, 45, 30, 15, 0]
/** 墨卡托米 → 经纬度（对应官方 YP / MC2LL） */
const BD_MC2LL = [
  [1.410526172116255e-8, 8.98305509648872e-6, -1.9939833816331, 200.9824383106796, -187.2403703815547, 91.6087516669843, -23.38765649603339, 2.57121317296198, -0.03801003308653, 1.73379812e7],
  [-7.435856389565537e-9, 8.983055097726239e-6, -0.78625201886289, 96.32687599759846, -1.85204757529826, -59.36935905485877, 47.40033549296737, -16.50741931063887, 2.28786674699375, 1.026014486e7],
  [-3.030883460898826e-8, 8.98305509983578e-6, 0.30071316287616, 59.74293618442277, 7.357984074871, -25.38371002664745, 13.45380521110908, -3.29883767235584, 0.32710905363475, 6856817.37],
  [-1.981981304930552e-8, 8.983055099779535e-6, 0.03278182852591, 40.31678527705744, 0.65659298677277, -4.44255534477492, 0.85341911805263, 0.12923347998204, -0.04625736007561, 4482777.06],
  [3.09191371068437e-9, 8.983055096812155e-6, 6.995724062e-5, 23.10934304144901, -2.3663490511e-4, -0.6321817810242, -0.00663494467273, 0.03430082397953, -0.00466043876332, 2555164.4],
  [2.890871144776878e-9, 8.983055095805407e-6, -3.068298e-8, 7.47137025468032, -3.53937994e-6, -0.02145144861037, -1.234426596e-5, 1.0322952773e-4, -3.23890364e-6, 826088.5],
]
/** 经纬度 → 墨卡托米（对应官方 DG / LL2MC） */
const BD_LL2MC = [
  [-0.0015702102444, 111320.7020616939, 1704480524535203, -10338987376042340, 26112667856603880, -35149669176653700, 26595700718403920, -10725012454188240, 1800819912950474, 82.5],
  [8.277824516172526e-4, 111320.7020463578, 6.477955746671607e8, -4.082003173641316e9, 1.077490566351142e10, -1.517187553151559e10, 1.205306533862167e10, -5.124939663577472e9, 9.133119359512032e8, 67.5],
  [0.00337398766765, 111320.7020202162, 4481351.045890365, -2.339375119931662e7, 7.968221547186455e7, -1.159649932797253e8, 9.723671115602145e7, -4.366194633752821e7, 8477230.501135234, 52.5],
  [0.00220636496208, 111320.7020209128, 51751.86112841131, 3796837.749470245, 992013.7397791013, -1221952.21711287, 1340652.697009075, -620943.6990984312, 144416.9293806241, 37.5],
  [-3.441963504368392e-4, 111320.7020576856, 278.2353980772752, 2485758.690035394, 6070.750963243378, 54821.18345352118, 9540.606633304236, -2710.55326746645, 1405.483844121726, 22.5],
  [-3.218135878613132e-4, 111320.7020701615, 0.00369383431289, 823725.6402795718, 0.46104986909093, 2351.343141331292, 1.58060784298199, 8.77738589078284, 0.37238884252424, 7.45],
]

/** 官方 EK：按分段系数把 (lng,lat) 做多项式变换，返回 [x,y] */
function bdEKoeff(lng: number, lat: number, c: number[]): [number, number] {
  const x = (c[0] + c[1] * Math.abs(lng)) * (lng < 0 ? -1 : 1)
  const t = Math.abs(lat) / c[9]
  const y = (
    c[2] + c[3] * t + c[4] * t * t + c[5] * t * t * t
    + c[6] * t ** 4 + c[7] * t ** 5 + c[8] * t ** 6
  ) * (lat < 0 ? -1 : 1)
  return [x, y]
}

/** BD-09 经纬度 → 百度墨卡托米，返回 [x, y] */
export function bd09ToMercator(lng: number, lat: number): [number, number] {
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return [0, 0]
  const absLat = Math.abs(lat)
  let c = BD_LL2MC[BD_LL2MC.length - 1]
  for (let i = 0; i < BD_LL_BAND.length; i++) {
    if (absLat >= BD_LL_BAND[i]) { c = BD_LL2MC[i]; break }
  }
  return bdEKoeff(lng, lat, c)
}

/** 百度墨卡托米 → BD-09 经纬度，返回 [lng, lat] */
export function mercatorToBd09(x: number, y: number): [number, number] {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return [0, 0]
  const absY = Math.abs(y)
  let c = BD_MC2LL[BD_MC2LL.length - 1]
  for (let i = 0; i < BD_MC_BAND.length; i++) {
    if (absY >= BD_MC_BAND[i]) { c = BD_MC2LL[i]; break }
  }
  return bdEKoeff(x, y, c)
}

/** 一张标准 XYZ 瓦片应采样百度瓦片的哪个区域 */
export interface BaiduTileSource {
  /** 源区域左上角所在的百度瓦片列/行 */
  bx: number
  by: number
  /** 源区域左上角在该百度瓦片内的像素偏移 */
  offX: number
  offY: number
  /** 源区域在百度瓦片坐标系下的边长（像素）；标准瓦片 fix 256px 需放大 256/span 倍 */
  span: number
}

/**
 * Web Mercator 在赤道的标准分辨率（米/像素），与 `tileXToLng/tileYToLat` 同源。
 * 标准 XYZ 瓦片固定跨 256 个 Web Mercator 像素，其地面跨度 = 256 * 该分辨率。
 */
const WEB_MERCATOR_EQUATOR_RESOLUTION = 156543.03392804097

/**
 * 百度瓦片源计算：给定显示网格里的标准 XYZ 瓦片左上角经纬度（GCJ02 或 WGS84），
 * 换到 BD-09 的百度墨卡托米，再按 `res = 2^(18-z)` 米/像素换算到百度瓦片坐标系。
 *
 * 关键：百度瓦片与标准 XYZ **分辨率不同**——
 * - 标准 XYZ z 级：156543/2^z 米/像素，一张瓦片跨 256 标准像素
 * - 百度 z 级：2^(18-z) 米/像素，一张瓦片跨 256 百度像素
 * 两者比值恒为 2^18/156543 ≈ 1.674。因此一张标准瓦片只覆盖
 * `span = 256 * (156543/2^z) / 2^(18-z) ≈ 152.87` 个百度像素，
 * 绘制时须把采样到的百度瓦片放大 `256/span ≈ 1.674` 倍，否则相邻瓦片重叠出错（重影）。
 *
 * 百度瓦片 x/y 均直接取百度墨卡托米除以分辨率（y 为正、不取反）——
 * 实测百度地图中心墨卡托 (12960000,3400000)、z=13 时请求瓦片 x=1582,y=415，
 * 正好对应 mx/res/256=1582.03、my/res/256=415.04。
 */
function baiduTileSourceFromLngLat(
  lng: number,
  lat: number,
  toBd: (lng: number, lat: number) => [number, number],
  z: number,
  tileSize: number,
): BaiduTileSource {
  const [bdLng, bdLat] = toBd(lng, lat)
  const [mx, my] = bd09ToMercator(bdLng, bdLat)
  const res = Math.pow(2, 18 - z) // 百度官方 Ub(z)：米/像素
  // 标准 XYZ 瓦片左上角 = 经度最小、纬度最大（北）——即百度网格的左上采样点。
  // 百度墨卡托 x 向东递增、y 向北递增；标准瓦片向右/向下延伸对应百度 x 增、y 减。
  // 因此源区域在百度像素空间为 [px, px+span] × [py-span, py]，
  // 左上角 (px, py) 就是要画到画布 (0,0) 的采样点，但需要垂直翻转绘制。
  const px = mx / res
  const py = my / res
  const span = tileSize * (WEB_MERCATOR_EQUATOR_RESOLUTION / Math.pow(2, z)) / res
  const bx = Math.floor(px / tileSize)
  // by 用区域【上边界】py（最大 y）；绘制时覆盖 [py-span, py]
  const by = Math.floor(py / tileSize)
  return {
    bx, by,
    offX: px - bx * tileSize,
    offY: py - by * tileSize,
    span,
  }
}

/** 2D：标准 GCJ02 XYZ 瓦片 → 百度瓦片源 */
export function baiduTileSourceForGcjTile(z: number, x: number, y: number, tileSize = 256): BaiduTileSource {
  return baiduTileSourceFromLngLat(tileXToLng(x, z), tileYToLat(y, z), (lng, lat) => gcj02ToBd09(lng, lat), z, tileSize)
}

/** 3D：标准 WGS84 XYZ 瓦片 → 百度瓦片源 */
export function baiduTileSourceForWgsTile(z: number, x: number, y: number, tileSize = 256): BaiduTileSource {
  return baiduTileSourceFromLngLat(tileXToLng(x, z), tileYToLat(y, z), (lng, lat) => wgs84ToBd09(lat, lng), z, tileSize)
}
