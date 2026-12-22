import { describe, it, expect } from 'vitest'
import {
  MAP_SOURCE_OPTIONS,
  DEFAULT_TIANDITU_KEY,
  amapTileUrl,
  tiandituTileUrl,
  engineOf,
  layerKindOf,
  isCesiumSource,
  isBaidu3dSource,
  is3dSource,
  lngToTileX,
  latToTileY,
  tileXToLng,
  tileYToLat,
  tiandituTileSource,
  isAnnotationApplicable,
  tiandituBaseLayerOf,
  TIANDITU_MAX_ZOOM,
  TIANDITU_NATIVE_MAX_ZOOM,
  amapTileSourceForWgsTile,
  baiduTileUrl,
  baiduAnnotationUrl,
  baiduTileSourceForGcjTile,
  baiduTileSourceForWgsTile,
  bd09ToMercator,
  mercatorToBd09,
  BAIDU_MAX_ZOOM,
  BAIDU_NATIVE_MAX_ZOOM,
  baiduNativeMaxZoom,
  DEFAULT_BAIDU_API_KEY,
  DEFAULT_TENCENT_KEY,
  tencentTileUrl,
  TENCENT_MAX_ZOOM,
  TENCENT_NATIVE_MAX_ZOOM,
  crsFamilyOf,
} from '../mapSources'
import { gcj02ToBd09, gcj02ToWgs84 } from '../../utils/coordinate'

describe('地图源枚举', () => {
  it('下拉顺序覆盖十一项且不重复', () => {
    expect(MAP_SOURCE_OPTIONS).toHaveLength(11)
    expect(new Set(MAP_SOURCE_OPTIONS).size).toBe(11)
    expect(MAP_SOURCE_OPTIONS).toContain('baidu-vector')
    expect(MAP_SOURCE_OPTIONS).toContain('baidu-satellite')
    expect(MAP_SOURCE_OPTIONS).toContain('tencent-vector')
    expect(MAP_SOURCE_OPTIONS).toContain('tencent-satellite')
    expect(MAP_SOURCE_OPTIONS).toContain('cesium')
    expect(MAP_SOURCE_OPTIONS).toContain('baidu3d')
    expect(MAP_SOURCE_OPTIONS).toContain('none')
  })

  it('cesium / baidu3d 同属 3D 源，其余非 3D', () => {
    for (const s of MAP_SOURCE_OPTIONS) {
      expect(isCesiumSource(s)).toBe(s === 'cesium')
      expect(isBaidu3dSource(s)).toBe(s === 'baidu3d')
      expect(is3dSource(s)).toBe(s === 'cesium' || s === 'baidu3d')
    }
  })

  it('2D 引擎与底图类型解析正确', () => {
    expect(engineOf('amap-vector')).toBe('amap')
    expect(engineOf('amap-satellite')).toBe('amap')
    expect(engineOf('baidu-vector')).toBe('baidu')
    expect(engineOf('baidu-satellite')).toBe('baidu')
    expect(engineOf('tencent-vector')).toBe('tencent')
    expect(engineOf('tencent-satellite')).toBe('tencent')
    expect(engineOf('tdt-vector')).toBe('tianditu')
    expect(engineOf('tdt-satellite')).toBe('tianditu')
    expect(engineOf('cesium')).toBeNull()
    expect(engineOf('none')).toBeNull()

    expect(layerKindOf('amap-vector')).toBe('vector')
    expect(layerKindOf('amap-satellite')).toBe('satellite')
    expect(layerKindOf('baidu-vector')).toBe('vector')
    expect(layerKindOf('baidu-satellite')).toBe('satellite')
    expect(layerKindOf('tencent-vector')).toBe('vector')
    expect(layerKindOf('tencent-satellite')).toBe('satellite')
    expect(layerKindOf('tdt-vector')).toBe('vector')
    expect(layerKindOf('tdt-satellite')).toBe('satellite')
    expect(layerKindOf('none')).toBeNull()
  })

  it('只有 cesium 是 Cesium 3D 源', () => {
    for (const s of MAP_SOURCE_OPTIONS) {
      expect(isCesiumSource(s)).toBe(s === 'cesium')
    }
  })
})

describe('天地图注记按底图同显（影像注记跨底图共用）', () => {
  it('矢量图只放矢量注记', () => {
    expect(isAnnotationApplicable('cva', 'tdt-vector')).toBe(true)
    expect(isAnnotationApplicable('cia', 'tdt-vector')).toBe(false)
    expect(isAnnotationApplicable('cta', 'tdt-vector')).toBe(false)
  })

  it('卫星图只放影像注记（含百度/高德卫星）', () => {
    expect(isAnnotationApplicable('cia', 'tdt-satellite')).toBe(true)
    expect(isAnnotationApplicable('cia', 'baidu-satellite')).toBe(true)
    expect(isAnnotationApplicable('cia', 'amap-satellite')).toBe(true)
    expect(isAnnotationApplicable('cva', 'tdt-satellite')).toBe(false)
    expect(isAnnotationApplicable('cta', 'tdt-satellite')).toBe(false)
  })

  it('无地形底图 → 地形注记不适用', () => {
    for (const s of MAP_SOURCE_OPTIONS) {
      expect(isAnnotationApplicable('cta', s)).toBe(false)
    }
  })

  it('影像注记 cia 跨底图共用：高德卫星也叠同一张天地图影像注记', () => {
    expect(isAnnotationApplicable('cia', 'amap-satellite')).toBe(true)
    expect(isAnnotationApplicable('cia', 'tdt-satellite')).toBe(true)
    // 矢量底图不叠 cia（高德矢量自带官方注记、天地图矢量用 cva）
    expect(isAnnotationApplicable('cia', 'amap-vector')).toBe(false)
    expect(isAnnotationApplicable('cia', 'tdt-vector')).toBe(false)
  })

  it('矢量注记 cva 只配天地图矢量（高德矢量底图已自带官方注记）', () => {
    expect(isAnnotationApplicable('cva', 'amap-vector')).toBe(false)
    expect(isAnnotationApplicable('cva', 'tdt-vector')).toBe(true)
  })

  it('3D 与空地图不放任何 2D 天地图注记（3D 的 cia 由 CesiumMap 自己加层）', () => {
    for (const s of ['cesium', 'none'] as const) {
      expect(isAnnotationApplicable('cva', s)).toBe(false)
      expect(isAnnotationApplicable('cia', s)).toBe(false)
    }
  })

  it('任一底图下最多只匹配一类注记（默认全开也不会叠加）', () => {
    for (const s of MAP_SOURCE_OPTIONS) {
      const matched = (['cva', 'cia', 'cta'] as const)
        .filter((c) => isAnnotationApplicable(c, s))
      expect(matched.length).toBeLessThanOrEqual(1)
    }
  })

  it('tiandituBaseLayerOf 只认天地图矢量/卫星', () => {
    expect(tiandituBaseLayerOf('tdt-vector')).toBe('vec')
    expect(tiandituBaseLayerOf('tdt-satellite')).toBe('img')
    expect(tiandituBaseLayerOf('amap-vector')).toBeNull()
    expect(tiandituBaseLayerOf('cesium')).toBeNull()
    expect(tiandituBaseLayerOf('none')).toBeNull()
  })
})

describe('瓦片 URL', () => {
  it('高德矢量/卫星走不同 style', () => {
    expect(amapTileUrl('satellite')).toContain('style=6')
    expect(amapTileUrl('vector')).toContain('style=8')
    expect(amapTileUrl('vector')).toContain('{x}')
  })

  it('高德矢量默认是官方配置（style=8 且不带 ltype，注记烘在底图里）', () => {
    const url = amapTileUrl('vector')
    expect(url).toContain('style=8')
    expect(url).not.toContain('ltype')
    // 官方写法：lang/size/scale
    expect(url).toContain('lang=zh_cn')
    expect(url).toContain('size=1')
    expect(url).toContain('scale=1')
  })

  it('天地图 URL 带图层编码、Key 与占位符', () => {
    const url = tiandituTileUrl('vec', 'MY_KEY')
    expect(url).toContain('vec_w/wmts')
    expect(url).toContain('LAYER=vec')
    expect(url).toContain('tk=MY_KEY')
    expect(url).toContain('TILEMATRIX={z}')
    expect(url).toContain('TILEROW={y}')
    expect(url).toContain('TILECOL={x}')
    expect(url).toContain('{s}')
  })

  it('Key 为空时回退到内置默认 Key', () => {
    expect(tiandituTileUrl('img', '')).toContain(`tk=${DEFAULT_TIANDITU_KEY}`)
  })
})

describe('Web Mercator 瓦片坐标换算', () => {
  it('经纬度 → 瓦片 → 经纬度 可逆（瓦片中心）', () => {
    const z = 12
    const lng = 114.6974
    const lat = 23.7433
    const cx = lngToTileX(lng, z)
    const cy = latToTileY(lat, z)
    expect(tileXToLng(cx, z)).toBeCloseTo(lng, 6)
    expect(tileYToLat(cy, z)).toBeCloseTo(lat, 6)
  })

  it('z=0 时整幅世界只有一个瓦片', () => {
    expect(lngToTileX(-180, 0)).toBe(0)
    expect(lngToTileX(180, 0)).toBe(1)
    expect(latToTileY(0, 0)).toBeCloseTo(0.5, 6)
  })
})

describe('天地图纠偏：瓦片重投影源', () => {
  // 河源市附近（GCJ02 显示链路下的典型工作区域）
  const z = 15
  const x = Math.floor(lngToTileX(114.6974, z))
  const y = Math.floor(latToTileY(23.7433, z))

  it('偏移量恒在半张瓦片内（这正是"取整到整瓦片"方案残留错位的量级）', () => {
    for (const zz of [10, 12, 15, 18]) {
      const xx = Math.floor(lngToTileX(114.6974, zz))
      const yy = Math.floor(latToTileY(23.7433, zz))
      const src = tiandituTileSource(zz, xx, yy)
      expect(src.offX).toBeGreaterThanOrEqual(0)
      expect(src.offX).toBeLessThan(256)
      expect(src.offY).toBeGreaterThanOrEqual(0)
      expect(src.offY).toBeLessThan(256)
    }
  })

  it('亚像素余量真的被用上（不是退化成整瓦片对齐）', () => {
    const src = tiandituTileSource(z, x, y)
    // 基准差在 z=15 约 0.4~0.5 张瓦片，因此偏移既非 0 也不会是整数瓦片
    expect(src.offX).toBeGreaterThan(0)
    expect(src.offY).toBeGreaterThan(0)
  })

  it('绘制原点 = 该 GCJ02 瓦片左上角对应的 WGS84 像素（画到画布 0,0）', () => {
    const src = tiandituTileSource(z, x, y)
    const [latW, lngW] = gcj02ToWgs84(tileYToLat(y, z), tileXToLng(x, z))
    // WGS84 网格像素 = 起始瓦片原点 + 偏移
    expect(src.wx * 256 + src.offX).toBeCloseTo(lngToTileX(lngW, z) * 256, 6)
    expect(src.wy * 256 + src.offY).toBeCloseTo(latToTileY(latW, z) * 256, 6)
  })

  it('纬度/经度参数顺序正确：写反会得到完全不同的瓦片', () => {
    const src = tiandituTileSource(z, x, y)
    // 正确实现的起始瓦片与请求瓦片相差不超过 1 张
    expect(Math.abs(src.wx - x)).toBeLessThanOrEqual(1)
    expect(Math.abs(src.wy - y)).toBeLessThanOrEqual(1)
  })

  it('不做纠偏就是整体偏移（该点的 GCJ02 与 WGS84 不在同一张瓦片）', () => {
    const lngW = gcj02ToWgs84(23.7433, 114.6974)[1]
    expect(Math.floor(lngToTileX(lngW, z))).not.toBe(Math.floor(lngToTileX(114.6974, z)))
  })

  it('起始瓦片允许越界（由调用方按 2^z 取模处理）', () => {
    const src = tiandituTileSource(3, 0, 0)
    expect(Number.isFinite(src.wx)).toBe(true)
    expect(Number.isFinite(src.wy)).toBe(true)
  })
})

describe('天地图缩放上限：可缩放到 20，但只请求真实存在的层级', () => {
  it('可缩放上限 = 20（与高德侧 maxZoom 拉齐，用户要求能再放大底图）', () => {
    expect(TIANDITU_MAX_ZOOM).toBe(20)
  })

  it('取瓦片层级上限 = 18（服务端真实级别；19-20 由客户端拉伸 18 级瓦片）', () => {
    // 服务端没有 19/20 级瓦片：请求它们会得到空白/错位底图
    expect(TIANDITU_NATIVE_MAX_ZOOM).toBe(18)
    expect(TIANDITU_NATIVE_MAX_ZOOM).toBeLessThan(TIANDITU_MAX_ZOOM)
  })
})

describe('高德注记口径：矢量底图二选一，卫星不叠注记层', () => {
  it('关掉「矢量注记」时矢量底图换成 ltype=11 无注记版', () => {
    const off = amapTileUrl('vector', { vectorAnnotations: false })
    expect(off).toContain('style=8')
    expect(off).toContain('ltype=11')
    // 与官方版必须是两张不同的瓦片
    expect(off).not.toBe(amapTileUrl('vector'))
  })

  it('卫星影像不随注记开关变化（高德只提供一种注记瓦片，文字与图标捆绑）', () => {
    expect(amapTileUrl('satellite')).toBe(amapTileUrl('satellite', { vectorAnnotations: false }))
    expect(amapTileUrl('satellite')).toContain('style=6')
  })
})

describe('高德瓦片纠偏（3D）：WGS84 瓦片 → GCJ02 源', () => {
  it('返回的源瓦片与偏移能把 WGS84 瓦片对齐（偏移量 < 一张瓦片）', () => {
    const src = amapTileSourceForWgsTile(14, 13382, 7138)
    expect(src.offX).toBeGreaterThanOrEqual(0)
    expect(src.offX).toBeLessThan(256)
    expect(src.offY).toBeGreaterThanOrEqual(0)
    expect(src.offY).toBeLessThan(256)
    // 深圳一带 GCJ02 相对 WGS84 是"向东北"偏，所以源瓦片不会跑到西/南边去
    expect(Number.isFinite(src.wx)).toBe(true)
    expect(Number.isFinite(src.wy)).toBe(true)
  })

  it('与 2D 的天地图纠偏互为反向（同一位置两套换算各自自洽）', () => {
    // 2D：GCJ02 瓦片 → WGS84 源；3D：WGS84 瓦片 → GCJ02 源。
    // 取 2D 的源瓦片，反算回 3D 时应当落在原瓦片附近（±1 张瓦片内）
    const tdt = tiandituTileSource(14, 13382, 7138)
    const back = amapTileSourceForWgsTile(14, tdt.wx, tdt.wy)
    expect(Math.abs(back.wx - 13382)).toBeLessThanOrEqual(1)
    expect(Math.abs(back.wy - 7138)).toBeLessThanOrEqual(1)
  })
})

describe('百度瓦片 URL 与纠偏', () => {
  it('矢量/卫星 URL 用官方域名并带 ak 与 {s}{x}{y}{z} 占位符', () => {
    const vec = baiduTileUrl('vector', DEFAULT_BAIDU_API_KEY)
    const sat = baiduTileUrl('satellite', DEFAULT_BAIDU_API_KEY)
    expect(vec).toContain('maponline{s}.bdimg.com/tile/')
    expect(vec).toContain('qt=vtile')
    expect(vec).toContain('showtext=1')
    expect(vec).toContain('{x}')
    // 卫星：maponline 域 + u=x=..;y=..;z=.. 单参数（实测官方请求形态）
    expect(sat).toContain('maponline{s}.bdimg.com/starpic/')
    expect(sat).toContain('qt=satepc')
    expect(sat).toContain('&u=x={x};y={y};z={z};v=009;type=sate&fm=46')
  })

  it('投影往返：经纬度 → 百度墨卡托米 → 经纬度恢复到原值', () => {
    const cases: Array<[number, number]> = [
      [116.305134, 39.962734], // 北京 BD-09 近似
      [114.808300, 23.846863], // 河源
      [121.473701, 31.230416], // 上海
    ]
    for (const [lng, lat] of cases) {
      const [mx, my] = bd09ToMercator(lng, lat)
      const [backLng, backLat] = mercatorToBd09(mx, my)
      expect(Math.abs(backLng - lng)).toBeLessThan(1e-6)
      expect(Math.abs(backLat - lat)).toBeLessThan(1e-6)
    }
  })

  it('瓦片源计算给出整数瓦片号与 [0,256) 像素偏移', () => {
    for (const src of [
      baiduTileSourceForGcjTile(12, 3434, 1576),
      baiduTileSourceForWgsTile(12, 3434, 1576),
    ]) {
      expect(Number.isInteger(src.bx)).toBe(true)
      expect(Number.isInteger(src.by)).toBe(true)
      expect(src.offX).toBeGreaterThanOrEqual(0)
      expect(src.offX).toBeLessThan(256)
      expect(src.offY).toBeGreaterThanOrEqual(0)
      expect(src.offY).toBeLessThan(256)
      expect(src.span).toBeGreaterThan(0)
      expect(src.span).toBeLessThan(256)
    }
  })

  it('百度中心墨卡托坐标反算的瓦片号与官方地图实测一致（x=1582,y=415,z=13）', () => {
    // 实测：百度地图中心 @12960000,3400000,13z 发出瓦片 x=1582,y=415
    const [lng] = mercatorToBd09(12960000, 3400000)
    const src = baiduTileSourceForGcjTile(13, 0, 0) // 仅用于拿 span，下面直接验证投影
    expect(src.span).toBeCloseTo(152.87, 1)
    // 直接换算：mx/res/256 应落在 1582 号瓦片内
    const res = Math.pow(2, 18 - 13)
    expect(Math.floor(12960000 / res / 256)).toBe(1582)
    expect(Math.floor(3400000 / res / 256)).toBe(415)
    expect(lng).toBeGreaterThan(116)
    expect(lng).toBeLessThan(117)
  })

  it('百度墨卡托 y 向北递增：标准瓦片北边(纬度大)的百度 y 大于南边', () => {
    // 回归：此前把 y 方向写反，导致纵向条带错位、各缩放级别位置漂移
    const gLngN = 116.4111, gLatN = 29.3822 // 北边（纬度大）
    const gLngS = 116.4111, gLatS = 29.3439 // 南边（纬度小）
    const [bLngN, bLatN] = gcj02ToBd09(gLngN, gLatN)
    const [bLngS, bLatS] = gcj02ToBd09(gLngS, gLatS)
    const [, myN] = bd09ToMercator(bLngN, bLatN)
    const [, myS] = bd09ToMercator(bLngS, bLatS)
    expect(myN).toBeGreaterThan(myS) // 北边百度 y 更大 → 源区域 y ∈ [y-span, y]
  })

  it('矢量底图 showtext 随注记开关切换', () => {
    expect(baiduTileUrl('vector', DEFAULT_BAIDU_API_KEY, true)).toContain('showtext=1')
    expect(baiduTileUrl('vector', DEFAULT_BAIDU_API_KEY, false)).toContain('showtext=0')
  })

  it('卫星注记层 URL 为 styles=sl 透明层（官方卫星模式同款）', () => {
    const ann = baiduAnnotationUrl('satellite')
    expect(ann).toContain('maponline{s}.bdimg.com/tile/')
    expect(ann).toContain('qt=vtile')
    expect(ann).toContain('styles=sl')
    expect(ann).toContain('&x={x}&y={y}&z={z}')
  })

  it('缩放常量：百度最大可缩放级别与原生上限均为 18（避免 z19 空白瓦片）', () => {
    expect(BAIDU_MAX_ZOOM).toBe(18)
    expect(BAIDU_NATIVE_MAX_ZOOM).toBe(18)
    expect(baiduNativeMaxZoom('vector')).toBe(18)
    expect(baiduNativeMaxZoom('annotation')).toBe(18)
    expect(baiduNativeMaxZoom('satellite')).toBe(18)
  })

  it('CRS 家族：百度源独立，切源需重建地图实例', () => {
    expect(crsFamilyOf('baidu-vector')).toBe('baidu')
    expect(crsFamilyOf('baidu-satellite')).toBe('baidu')
    expect(crsFamilyOf('tencent-satellite')).toBe('standard')
    expect(crsFamilyOf('amap-vector')).toBe('standard')
    expect(crsFamilyOf('tdt-satellite')).toBe('standard')
    expect(crsFamilyOf('cesium')).toBe('standard')
  })

  it('自定义 CRS 的瓦片换算：Leaflet(x,y,z) → 百度(x,-y-1,z) 与官方一致', () => {
    // 官方中心墨卡托 (12960000,3400000) z13 → 百度瓦片 (1582,415)
    const a = 1 / (256 * Math.pow(2, 18))
    const z = 13, scale = 256 * Math.pow(2, z)
    const leafX = Math.floor(a * 12960000 * scale / 256)
    const leafY = Math.floor(-a * 3400000 * scale / 256)
    const baiduX = leafX
    const baiduY = -leafY - 1
    expect(baiduX).toBe(1582)
    expect(baiduY).toBe(415)
  })

  it('腾讯瓦片 URL：矢量自带注记、卫星独立影像、注记走 styleid=2', () => {
    const vector = tencentTileUrl('vector', DEFAULT_TENCENT_KEY)
    const satellite = tencentTileUrl('satellite', DEFAULT_TENCENT_KEY)
    const annotation = tencentTileUrl('vector', DEFAULT_TENCENT_KEY, true)

    expect(vector).toContain('rt{s}.map.gtimg.com/tile')
    expect(vector).toContain('styleid=1')
    expect(vector).toContain(`key=${DEFAULT_TENCENT_KEY}`)
    expect(satellite).toContain('p{s}.map.gtimg.com/sateTiles')
    expect(satellite).toContain('{xb}/{yb}/{x}_{y}.jpg')
    expect(annotation).toContain('styleid=2')
  })

  it('腾讯瓦片原生上限低于可缩放上限：超过 18 级拉伸而非请求占位瓦片', () => {
    // z19 起矢量/影像/注记均返回空白或「此区域无卫星图」占位图，必须由 Leaflet 拉伸 z18 显示
    expect(TENCENT_NATIVE_MAX_ZOOM).toBe(18)
    expect(TENCENT_MAX_ZOOM).toBeGreaterThan(TENCENT_NATIVE_MAX_ZOOM)
  })
})
