import { describe, expect, it } from 'vitest'
import L from 'leaflet'
import { buildLineArrows, normalizeArrowLines } from '../lineArrows'

function rotations(markers: L.Marker[]): number[] {
  return markers.map((marker) => {
    const html = String((marker.options.icon as L.DivIcon).options.html || '')
    return Number(html.match(/rotate\(([-\d.]+)/)?.[1] ?? NaN)
  })
}

function fakeMap(scale: number): any {
  return {
    latLngToLayerPoint: (latlng: L.LatLng) => L.point(latlng.lng * scale, -latlng.lat * scale),
    layerPointToLatLng: (point: L.Point) => L.latLng(-point.y / scale, point.x / scale),
  }
}

describe('方向线箭头多部件串接', () => {
  const a = L.latLng(22, 114)
  const b = L.latLng(22, 114.01)
  const c = L.latLng(22, 114.02)

  it('末尾相接的部件反向存储时，串接后沿用首段方向', () => {
    const [chain] = normalizeArrowLines([[a, b], [c, b]])
    expect(chain.map((p) => p.lng)).toEqual([114, 114.01, 114.02])
  })

  it('开头相接的部件反向存储时，串接后沿用首段方向', () => {
    const [chain] = normalizeArrowLines([[b, c], [a, b]])
    expect(chain.map((p) => p.lng)).toEqual([114, 114.01, 114.02])
  })

  it('不相连的部件保持各自绘制方向', () => {
    const d = L.latLng(23, 115)
    const e = L.latLng(23, 115.01)
    const lines = normalizeArrowLines([[a, b], [d, e]])
    expect(lines).toHaveLength(2)
    expect(lines[1].map((p) => p.lng)).toEqual([115, 115.01])
  })

  it('拐点两侧箭头按同一连续方向渲染，不再相向', () => {
    const markers = buildLineArrows([[a, b], [c, b]], { color: '#ff6b6b' })
    expect(markers.length).toBeGreaterThan(1)
    expect(rotations(markers).every((r) => Math.abs(r) < 0.1)).toBe(true)
  })

  it('竖向线箭头沿线段方向旋转，不保持水平', () => {
    const north = L.latLng(22, 114)
    const south = L.latLng(22.01, 114)
    const markers = buildLineArrows([[north, south]], { color: '#ff6b6b' })
    expect(markers.length).toBeGreaterThan(0)
    expect(rotations(markers).every((r) => Math.abs(Math.abs(r) - 90) < 0.1)).toBe(true)
  })

  it('斜线箭头按屏幕走向旋转，不被压向水平（dx/dy 同为弧度尺度）', () => {
    const diagonal = L.latLng(22.01, 114.01)
    const markers = buildLineArrows([[a, diagonal]], { color: '#ff6b6b' })
    expect(markers.length).toBeGreaterThan(0)
    const angle = Math.abs(rotations(markers)[0])
    expect(angle).toBeGreaterThan(35)
    expect(angle).toBeLessThan(60)
  })

  it('箭头为关于线段对称的 V 形，而非实心三角形', () => {
    const markers = buildLineArrows([[a, b]], { color: '#ff6b6b' })
    const html = String((markers[0].options.icon as L.DivIcon).options.html || '')
    expect(html).toContain('<path')
    expect(html).not.toContain('<polygon')
    expect(html).toMatch(/M 1\.5 1\.5 L 11\.5 6\.5 L 1\.5 11\.5/)
  })

  it('标记逐线段均匀布置，不落在拐点上', () => {
    const markers = buildLineArrows([[a, b], [c, b]], { color: '#ff6b6b' })
    const lngs = markers.map((m) => m.getLatLng().lng)
    expect(lngs.some((lng) => lng < 114.01)).toBe(true)
    expect(lngs.some((lng) => lng > 114.01)).toBe(true)
    expect(lngs.every((lng) => Math.abs(lng - 114.01) > 1e-6)).toBe(true)
  })

  it('按屏幕像素均布：缩放后标记数量随像素长度变化，间距保持视觉恒定', () => {
    const end = L.latLng(22, 114.03)
    const map = fakeMap(10000)
    const markers = buildLineArrows([[a, end]], { color: '#ff6b6b', map })
    const points = markers.map((m) => map.latLngToLayerPoint(m.getLatLng()))
    const gaps = points.slice(1).map((p, i) => p.distanceTo(points[i]))

    expect(markers.length).toBe(4)
    expect(gaps.every((gap) => Math.abs(gap - 75) < 0.01)).toBe(true)

    const zoomed = buildLineArrows([[a, end]], { color: '#ff6b6b', map: fakeMap(20000) })
    expect(zoomed.length).toBe(8)
  })
})
