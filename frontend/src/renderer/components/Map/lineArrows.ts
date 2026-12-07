/**
 * 线要素"方向线"箭头装饰
 *
 * MapInfo/TAB 的原生 Pen 只有线宽 + 线型图案（1~71），没有箭头线型，
 * 因此箭头由本软件渲染：线样式里带 arrow 标记（随要素 _editStyle 保存到 NPT_FEATSYM），
 * 箭头作为独立的 divIcon 标记沿折线布置；保存/导出的几何仍是普通 LineString
 * （第三方 GIS 打开只看到普通线）。
 *
 * 布置策略：沿折线按固定地理间距取点（不足一个间距时取中点），箭头朝向与所在线段走向一致。
 * 采用 divIcon（屏幕像素尺寸 + CSS 旋转），Leaflet 在缩放/平移时自动重定位标记，
 * 等角投影下尺寸与朝向不随缩放变化，故无需监听 zoom/move 重算（避免大数据量图层的重绘开销）。
 */
import L from 'leaflet'

/** 「形状」下拉中“方向线”的选项值；实际仍由样式 arrow 布尔驱动，不写入 dashArray/shape */
export const DIRECTION_LINE_SHAPE = 'direction-line'

/** 无地图实例时的地理间距（米），仅作兜底 */
const ARROW_SPACING_M = 150
/** 屏幕间距（像素）：有地图实例时按像素均布，缩放后视觉间距不变 */
const ARROW_SPACING_PX = 72
/** 单条折线最多箭头数（加密曲线/超长线防止海量 DOM） */
const MAX_ARROWS_PER_LINE = 24
/** 短于该长度（米）的折线不画箭头（过短无法体现方向） */
const MIN_LINE_LENGTH_M = 20
/** 短于该屏幕长度的线段不画箭头 */
const MIN_LINE_SPAN_PX = 12
/** 箭头图标边长（像素） */
const ARROW_SIZE_PX = 13

const EARTH_R = 6378137
const toRad = (d: number) => (d * Math.PI) / 180

/** 两点球面距离（米） */
function distanceM(a: L.LatLng, b: L.LatLng): number {
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const s =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)))
}

/** 线段当前缩放下的屏幕长度（像素）；无地图时退回地理距离 */
function segmentSpan(a: L.LatLng, b: L.LatLng, map?: L.Map): number {
  if (!map) return distanceM(a, b)
  return map.latLngToLayerPoint(a).distanceTo(map.latLngToLayerPoint(b))
}

/** 按屏幕比例插值，保证像素间距均布；无地图时按经纬度线性插值 */
function pointAlong(a: L.LatLng, b: L.LatLng, t: number, map?: L.Map): L.LatLng {
  if (!map) return L.latLng(a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t)
  const pa = map.latLngToLayerPoint(a)
  const pb = map.latLngToLayerPoint(b)
  return map.layerPointToLatLng(pa.add(pb.subtract(pa).multiplyBy(t)))
}

/** 墨卡托 y（等角投影：屏幕夹角不随缩放变化，可用于计算箭头旋转角） */
function mercatorY(lat: number): number {
  const clamped = Math.max(-85, Math.min(85, lat))
  return Math.log(Math.tan(Math.PI / 4 + toRad(clamped) / 2))
}

/** 线段屏幕朝向（度）：0=向东，顺时针为正（与 CSS rotate 一致） */
function bearingDeg(a: L.LatLng, b: L.LatLng): number {
  // dx/dy 必须同为弧度尺度：mercatorY 用弧度，dx 若直接用“度”会让斜线角度压向水平，
  // 只有水平/竖线因分量为 0 才碰巧正确。
  const dx = toRad(b.lng - a.lng)
  const dy = mercatorY(b.lat) - mercatorY(a.lat)
  return (Math.atan2(-dy, dx) * 180) / Math.PI
}

/** 折线坐标扁平化（MultiLineString / 多段嵌套 → 多条折线） */
export function flattenLineLatLngs(node: any): L.LatLng[][] {
  if (!Array.isArray(node) || node.length === 0) return []
  if (node[0] instanceof L.LatLng) return [node as L.LatLng[]]
  const out: L.LatLng[][] = []
  for (const child of node) out.push(...flattenLineLatLngs(child))
  return out
}

/** 端点连接容差（米）：同一条线合并后的相邻部件共享节点，允许 1m 内的坐标精度差异 */
const ARROW_JOIN_TOLERANCE_M = 1

function sameEndpoint(a: L.LatLng, b: L.LatLng): boolean {
  return distanceM(a, b) <= ARROW_JOIN_TOLERANCE_M
}

/**
 * 把多部件线中首尾相接的部件串成连续路径，方向沿用首个部件。
 * 合并线各部件按自身绘制顺序存储，若不串接，拐点两侧箭头会相向/相背。
 * 不相连的部件保持原样（各自绘制方向独立）。
 */
export function normalizeArrowLines(lines: L.LatLng[][]): L.LatLng[][] {
  if (lines.length <= 1) return lines
  const pending = lines.filter((line) => line.length >= 2)
  const shortLines = lines.filter((line) => line.length < 2)
  const result: L.LatLng[][] = []

  while (pending.length > 0) {
    let chain = pending.shift()!.slice()
    let extended = true
    while (extended) {
      extended = false
      for (let i = 0; i < pending.length; i++) {
        const part = pending[i]
        const head = part[0]
        const tail = part[part.length - 1]
        const chainHead = chain[0]
        const chainTail = chain[chain.length - 1]
        if (sameEndpoint(head, chainTail)) {
          chain = chain.concat(part.slice(1))
        } else if (sameEndpoint(tail, chainTail)) {
          chain = chain.concat(part.slice(0, -1).reverse())
        } else if (sameEndpoint(tail, chainHead)) {
          chain = part.slice(0, -1).concat(chain)
        } else if (sameEndpoint(head, chainHead)) {
          chain = part.slice(1).reverse().concat(chain)
        } else {
          continue
        }
        pending.splice(i, 1)
        extended = true
        break
      }
    }
    result.push(chain)
  }
  return [...result, ...shortLines]
}

/**
 * 箭头图标：以采样点为中心的等距 V 形标记。
 * 两臂等长、夹角固定 90°，关于线段方向严格对称；尖端指向 +x，随线段方向旋转。
 * SVG transform 属性避免 CSS 旋转在 WebView 失效。
 */
function arrowIcon(color: string, opacity: number, rot: number): L.DivIcon {
  const s = ARROW_SIZE_PX
  const mid = s / 2
  const arm = 5
  const tipX = mid + arm
  const rearX = mid - arm
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" style="display:block">` +
    `<g transform="rotate(${rot.toFixed(1)} ${mid} ${mid})">` +
    `<path d="M ${rearX} ${mid - arm} L ${tipX} ${mid} L ${rearX} ${mid + arm}" ` +
    `fill="none" stroke="${color}" stroke-opacity="${opacity}" stroke-width="2.2" ` +
    `stroke-linecap="round" stroke-linejoin="round"/></g></svg>`
  return L.divIcon({ className: '', iconSize: [s, s], iconAnchor: [mid, mid], html: svg })
}

/**
 * 生成折线的方向箭头标记（interactive:false，可直接加入 LayerGroup）。
 * @param latlngs Leaflet 折线坐标（支持 MultiLineString 嵌套结构）
 * @param opts.color 线条颜色（箭头同色）；opts.opacity 线条透明度
 * @param opts.maxArrows 单条折线箭头数上限（默认 24）
 * @param opts.map 传入后按当前缩放的像素间距均布，视觉间距不随缩放变化
 */
export function buildLineArrows(
  latlngs: any,
  opts: { color: string; opacity?: number; pane?: string; maxArrows?: number; map?: L.Map },
): L.Marker[] {
  const lines = normalizeArrowLines(flattenLineLatLngs(latlngs))
  if (lines.length === 0) return []
  const out: L.Marker[] = []
  const maxArrows = opts.maxArrows ?? MAX_ARROWS_PER_LINE
  const opacity = opts.opacity ?? 1
  const spacing = opts.map ? ARROW_SPACING_PX : ARROW_SPACING_M
  const minSpan = opts.map ? MIN_LINE_SPAN_PX : MIN_LINE_LENGTH_M

  for (const line of lines) {
    if (line.length < 2) continue
    const segs: number[] = []
    let total = 0
    for (let i = 0; i < line.length - 1; i++) {
      const d = segmentSpan(line[i], line[i + 1], opts.map)
      segs.push(d)
      total += d
    }
    if (total < minSpan) continue

    // 逐线段均布：每枚 V 标记都落在单一线段中点附近，以该线段为对称轴，
    // 不跨拐点；按屏幕像素计距，缩放后视觉间距恒定。超上限时按比例缩减。
    let counts = segs.map((d) => (d > 1e-9 ? Math.max(1, Math.round(d / spacing)) : 0))
    let planned = counts.reduce((s, c) => s + c, 0)
    if (planned > maxArrows) {
      const scale = maxArrows / planned
      counts = counts.map((c) => Math.max(c > 0 ? 1 : 0, Math.floor(c * scale)))
      planned = counts.reduce((s, c) => s + c, 0)
      for (let i = counts.length - 1; i >= 0 && planned > maxArrows; i--) {
        if (counts[i] > 0) { counts[i] -= 1; planned -= 1 }
      }
    }

    for (let i = 0; i < segs.length; i++) {
      const n = counts[i]
      if (!n) continue
      const a = line[i]
      const b = line[i + 1]
      const rot = bearingDeg(a, b)
      for (let j = 0; j < n; j++) {
        const t = (j + 0.5) / n
        const markerOpts: L.MarkerOptions = {
          interactive: false,
          keyboard: false,
          icon: arrowIcon(opts.color, opacity, rot),
        }
        if (opts.pane) markerOpts.pane = opts.pane
        out.push(L.marker(pointAlong(a, b, t, opts.map), markerOpts))
      }
    }
  }
  return out
}
