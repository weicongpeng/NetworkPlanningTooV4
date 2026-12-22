/** 百度 3D 几何命中检测（BD-09 经纬度，米制近似，用于手形工具重叠拾取）。 */

type Pos = [number, number] // [lng, lat]

function metersOf(lng: number, lat: number, cLng: number, cLat: number, cosLat: number): [number, number] {
  return [(lng - cLng) * 111320 * cosLat, (lat - cLat) * 111320]
}

function pointInRing(x: number, y: number, ring: Array<[number, number]>): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1]
    const xj = ring[j][0], yj = ring[j][1]
    const intersect = (yi > y) !== (yj > y)
      && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

function distToSegment(
  px: number, py: number, ax: number, ay: number, bx: number, by: number,
): number {
  const dx = bx - ax, dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return Math.hypot(px - ax, py - ay)
  let t = ((px - ax) * dx + (py - ay) * dy) / len2
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

function ringMinDist(ringPx: Array<[number, number]>, closed: boolean): number {
  let min = Infinity
  const n = ringPx.length
  if (n === 0) return min
  const segCount = closed ? n : n - 1
  for (let i = 0; i < segCount; i++) {
    const a = ringPx[i]
    const b = ringPx[(i + 1) % n]
    const d = distToSegment(0, 0, a[0], a[1], b[0], b[1])
    if (d < min) min = d
  }
  return min
}

/** 判断要素几何（BD-09）在点击点附近是否命中；tolMeters 为像素换算后的地面容差（米） */
export function geometryHitAt(
  geom: { type: string; coordinates: any } | null | undefined,
  lng: number, lat: number, tolMeters: number,
): boolean {
  if (!geom) return false
  const cosLat = Math.max(0.2, Math.cos((lat * Math.PI) / 180))
  const toPx = (c: Pos): [number, number] => {
    const [x, y] = metersOf(c[0], c[1], lng, lat, cosLat)
    return [x, y]
  }
  const lineHit = (line: Pos[]): boolean => {
    if (!Array.isArray(line)) return false
    if (line.length === 1) {
      const p = toPx(line[0])
      return Math.hypot(p[0], p[1]) <= tolMeters
    }
    if (line.length < 2) return false
    for (let i = 1; i < line.length; i++) {
      const a = toPx(line[i - 1])
      const b = toPx(line[i])
      if (distToSegment(0, 0, a[0], a[1], b[0], b[1]) <= tolMeters) return true
    }
    return false
  }
  const polygonHit = (rings: Pos[][]): boolean => {
    if (!Array.isArray(rings) || rings.length === 0) return false
    const outers = rings.map((r) => (Array.isArray(r) ? r.map(toPx) : []))
    let inside = false
    for (const ring of outers) {
      if (ring.length >= 3 && pointInRing(0, 0, ring)) inside = !inside
    }
    if (inside) return true
    for (const ring of outers) {
      if (ring.length >= 3 && ringMinDist(ring, true) <= tolMeters) return true
    }
    return false
  }

  switch (geom.type) {
    case 'Point': {
      const p = toPx(geom.coordinates)
      return Math.hypot(p[0], p[1]) <= tolMeters
    }
    case 'MultiPoint':
      return (geom.coordinates as Pos[]).some((c) => {
        const p = toPx(c)
        return Math.hypot(p[0], p[1]) <= tolMeters
      })
    case 'LineString':
      return lineHit(geom.coordinates)
    case 'MultiLineString':
      return (geom.coordinates as Pos[][]).some(lineHit)
    case 'Polygon':
      return polygonHit(geom.coordinates)
    case 'MultiPolygon':
      return (geom.coordinates as Pos[][][]).some(polygonHit)
    default:
      return false
  }
}

/** 几何批量包围盒（BD-09），用于点击拾取前粗筛 */
export function geometryBoundsBd(
  geom: { type: string; coordinates: any } | null | undefined,
): { south: number; west: number; north: number; east: number } | null {
  if (!geom) return null
  let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity, found = false
  const walk = (node: any) => {
    if (!Array.isArray(node) || node.length === 0) return
    if (typeof node[0] === 'number' && typeof node[1] === 'number') {
      const lng = node[0], lat = node[1]
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) return
      if (lat < south) south = lat
      if (lat > north) north = lat
      if (lng < west) west = lng
      if (lng > east) east = lng
      found = true
      return
    }
    for (const child of node) walk(child)
  }
  walk(geom.coordinates)
  return found ? { south, west, north, east } : null
}
