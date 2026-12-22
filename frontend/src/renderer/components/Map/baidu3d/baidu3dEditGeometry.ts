/**
 * 百度 3D 编辑会话的几何工具（命中检测 / 框选 / SVG 渲染），纯函数，坐标统一 GCJ02。
 */
import { mapGeometryCoordinates } from './baidu3dGeo'
import { projectGcj } from './baidu3dProjection'

export type Gcj = [number, number]
export type Geom = { type: string; coordinates: any }

export function cloneGeom<T>(v: T): T {
  return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v))
}

export function geomDepth(type: string): number {
  return ({ Point: 0, LineString: 1, Polygon: 2 } as Record<string, number>)[type] ?? 0
}

export function primaryPoints(geom: Geom): Gcj[] {
  if (geom.type === 'Point') return [geom.coordinates]
  if (geom.type === 'LineString') return geom.coordinates
  if (geom.type === 'Polygon') return geom.coordinates[0] ?? []
  return []
}

function distToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const len2 = dx * dx + dy * dy
  if (len2 === 0) return Math.hypot(px - ax, py - ay)
  let t = ((px - ax) * dx + (py - ay) * dy) / len2
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

function pointInRing(px: number, py: number, ring: Array<{ x: number; y: number }>): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i].x, yi = ring[i].y, xj = ring[j].x, yj = ring[j].y
    const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

export function lineHit(line: Gcj[], x: number, y: number, engine: any): boolean {
  for (let i = 1; i < line.length; i++) {
    const a = projectGcj(engine, line[i - 1][0], line[i - 1][1])
    const b = projectGcj(engine, line[i][0], line[i][1])
    if (a && b && distToSegment(x, y, a.x, a.y, b.x, b.y) <= 7) return true
  }
  return false
}

export function polygonHit(coords: Gcj[][], x: number, y: number, engine: any): boolean {
  const ring = coords[0]
  if (!ring || ring.length < 3) return false
  const pts = ring
    .map((c) => projectGcj(engine, c[0], c[1]))
    .filter((p): p is { x: number; y: number } => !!p)
  if (pts.length < 3) return false
  if (pointInRing(x, y, pts)) return true
  for (let i = 1; i < pts.length; i++) {
    if (distToSegment(x, y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= 7) return true
  }
  return false
}

export function geomHit(geom: Geom, x: number, y: number, engine: any): boolean {
  const proj = (p: Gcj) => projectGcj(engine, p[0], p[1])
  if (geom.type === 'Point') {
    const p = proj(geom.coordinates)
    return !!p && Math.hypot(x - p.x, y - p.y) <= 10
  }
  if (geom.type === 'MultiPoint') {
    return (geom.coordinates as Gcj[]).some((c) => {
      const p = proj(c)
      return !!p && Math.hypot(x - p.x, y - p.y) <= 10
    })
  }
  if (geom.type === 'LineString') return lineHit(geom.coordinates, x, y, engine)
  if (geom.type === 'MultiLineString') {
    return (geom.coordinates as Gcj[][]).some((line) => lineHit(line, x, y, engine))
  }
  if (geom.type === 'Polygon') return polygonHit(geom.coordinates, x, y, engine)
  if (geom.type === 'MultiPolygon') {
    return (geom.coordinates as Gcj[][][]).some((poly) => polygonHit(poly, x, y, engine))
  }
  return false
}

export function geomInBox(geom: Geom, west: number, south: number, east: number, north: number): boolean {
  const depth = geomDepth(geom.type)
  let hit = false
  const walk = (v: unknown, d: number) => {
    if (hit) return
    if (d === 0) {
      const p = v as Gcj
      if (p[0] >= west && p[0] <= east && p[1] >= south && p[1] <= north) hit = true
    } else if (Array.isArray(v)) {
      v.forEach((c) => walk(c, d - 1))
    }
  }
  walk(geom.coordinates, depth)
  return hit
}

export function translateGeom(geom: Geom, dx: number, dy: number): Geom {
  return mapGeometryCoordinates(geom, (p: number[]) => {
    const out = [...p]
    out[0] = p[0] + dx
    out[1] = p[1] + dy
    return out
  }) as Geom
}

export function renderEditGeom(engine: any, geom: Geom, stroke: string, faded: boolean): string {
  const parts: string[] = []
  const pj = (p: Gcj) => projectGcj(engine, p[0], p[1])
  const circle = (p: { x: number; y: number }) =>
    `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="6" fill="${stroke}" stroke="#ffffff" stroke-width="2"/>`
  const line = (coords: Gcj[], width = 3) => {
    const pts = coords.map(pj).filter((p): p is { x: number; y: number } => !!p)
    if (pts.length < 2) return ''
    return `<polyline points="${pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" fill="none" stroke="${stroke}" stroke-width="${width}"/>`
  }
  if (geom.type === 'Point') {
    const p = pj(geom.coordinates)
    if (p) parts.push(circle(p))
  } else if (geom.type === 'MultiPoint') {
    for (const c of geom.coordinates as Gcj[]) {
      const p = pj(c)
      if (p) parts.push(circle(p))
    }
  } else if (geom.type === 'LineString') {
    parts.push(line(geom.coordinates))
  } else if (geom.type === 'MultiLineString') {
    for (const l of geom.coordinates as Gcj[][]) parts.push(line(l))
  } else if (geom.type === 'Polygon') {
    parts.push(renderPolygon(engine, geom.coordinates as Gcj[][], stroke, faded))
  } else if (geom.type === 'MultiPolygon') {
    for (const poly of geom.coordinates as Gcj[][][]) {
      parts.push(renderPolygon(engine, poly, stroke, faded))
    }
  }
  return parts.join('')
}

function renderPolygon(engine: any, rings: Gcj[][], stroke: string, faded: boolean): string {
  const outer = rings[0]
    ?.map((c) => projectGcj(engine, c[0], c[1]))
    .filter((p): p is { x: number; y: number } => !!p) ?? []
  if (outer.length < 3) return ''
  const points = outer.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
  const fillOpacity = faded ? 0.2 : 0.35
  let out = `<polygon points="${points}" fill="${stroke}" fill-opacity="${fillOpacity}" stroke="${stroke}" stroke-width="2"/>`
  for (let i = 1; i < rings.length; i++) {
    const inner = rings[i]
      .map((c) => projectGcj(engine, c[0], c[1]))
      .filter((p): p is { x: number; y: number } => !!p)
    if (inner.length >= 3) {
      out += `<polygon points="${inner.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')}" fill="none" stroke="${stroke}" stroke-width="1.5"/>`
    }
  }
  return out
}
