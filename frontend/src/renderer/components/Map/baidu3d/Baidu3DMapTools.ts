/**
 * 百度 3D 地图工具：测距 / 打点（定位）/ 搜索标记。
 *
 * 交互与 CesiumMapTools / 2D 对齐：
 * - 测距：左键逐点加点（8px 判重），移动预览累计距离，右键结束（保留轨迹 + 总长 + 删除按钮），
 *   Esc/Delete 清空、Backspace 撤销上一点；
 * - 打点：单击记录 WGS84 并回调上层，可连续打多个点；点击已有标记弹属性面板；
 * - 搜索标记：地名搜索定位的红色标记。
 * 图形统一走 SVG 覆盖层（屏幕空间投影，随相机重算）。
 */
import { calculateDistance } from '../../../utils/coordinate'
import { projectGcj, projectWgs } from './baidu3dProjection'
import { escapeXml, type Baidu3DOverlayHost } from './baidu3dOverlayHost'
import type { BaiduPointerInfo, BaiduPointerTool } from './baidu3dPointerHub'
import type { CapturePoint } from '../cesium/CesiumMapTools'

type Wgs = [number, number] // [lng,lat]

const DUPLICATE_CLICK_PX = 8

interface FinishedTrace {
  pts: Wgs[]
  total: number
}

export interface BaiduSearchMarker {
  lng: number
  lat: number
  name: string
}

export interface Baidu3DMapToolsDeps {
  host: Baidu3DOverlayHost
  getEngine: () => any
  getContainer: () => HTMLElement | null
  getT: () => (key: string) => string
  onCapture: (lng: number, lat: number) => void
  onCapturePick: (point: CapturePoint, screen: { x: number; y: number }) => void
  canCapture?: () => boolean
  onCaptureBlocked?: () => void
}

function textLabel(x: number, y: number, text: string, fill = '#ef4444', size = 12): string {
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-size="${size}" font-weight="600" font-family="sans-serif" fill="${fill}" stroke="#ffffff" stroke-width="3" paint-order="stroke" text-anchor="middle">${escapeXml(text)}</text>`
}

export class Baidu3DMapTools implements BaiduPointerTool {
  private deps: Baidu3DMapToolsDeps
  private active: 'measure' | 'capture' | null = null
  private captures: CapturePoint[] = []
  private captureSeq = 0
  private measurePoints: Wgs[] = []
  private lastPointPx: { x: number; y: number } | null = null
  private finished: FinishedTrace[] = []
  private previewWgs: Wgs | null = null
  private searchMarker: BaiduSearchMarker | null = null

  constructor(deps: Baidu3DMapToolsDeps) {
    this.deps = deps
    deps.host.addSource({ id: 'map-tools', render: () => this.renderOverlay() })
  }

  isActive(): boolean {
    return this.active === 'measure' || this.active === 'capture'
  }

  setMode(mode: 'measure' | 'capture' | null): void {
    if (this.active === mode) return
    const prev = this.active
    this.active = mode
    if (prev === 'measure') this.clearInProgress()
    this.applyCursor()
    this.draw()
  }

  private applyCursor(): void {
    const el = this.deps.getContainer()
    if (!el) return
    el.style.cursor = this.active === 'measure' ? 'crosshair' : ''
  }

  private draw(): void {
    this.deps.host.drawNow()
  }

  private t(key: string): string {
    return this.deps.getT()(key)
  }

  // ===== 测距 =====
  private cumulative(pts = this.measurePoints): number {
    let total = 0
    for (let i = 1; i < pts.length; i++) {
      total += calculateDistance(pts[i - 1][1], pts[i - 1][0], pts[i][1], pts[i][0])
    }
    return total
  }

  private formatDistance(meters: number): string {
    return `${meters.toFixed(2)}${this.t('map.meters') || '米'}`
  }

  private finishMeasurement(): void {
    if (this.active !== 'measure') return
    if (this.measurePoints.length < 2) { this.previewWgs = null; return }
    this.finished.push({ pts: [...this.measurePoints], total: this.cumulative() })
    this.clearInProgress()
  }

  private clearInProgress(): void {
    this.measurePoints = []
    this.lastPointPx = null
    this.previewWgs = null
    this.draw()
  }

  private undoLastPoint(): void {
    if (this.measurePoints.length <= 1) {
      if (this.measurePoints.length === 1) this.clearInProgress()
      return
    }
    this.measurePoints.pop()
    this.lastPointPx = null
    this.draw()
  }

  clearMeasure(): void {
    this.finished = []
    this.clearInProgress()
  }

  /** 已完成测量的删除按钮屏幕位置 */
  private deleteButtonPos(trace: FinishedTrace): { x: number; y: number } | null {
    const last = trace.pts[trace.pts.length - 1]
    const engine = this.deps.getEngine()
    const p = engine ? projectWgs(engine, last[0], last[1]) : null
    return p ? { x: p.x, y: p.y + 18 } : null
  }

  private hitDeleteButton(x: number, y: number): boolean {
    const engine = this.deps.getEngine()
    if (!engine) return false
    for (let i = 0; i < this.finished.length; i++) {
      const pos = this.deleteButtonPos(this.finished[i])
      if (pos && Math.hypot(x - pos.x, y - pos.y) <= 11) {
        this.finished.splice(i, 1)
        this.draw()
        return true
      }
    }
    return false
  }

  // ===== 打点 / 定位 =====
  pickCapture(info: { x: number; y: number }): CapturePoint | null {
    const engine = this.deps.getEngine()
    if (!engine) return null
    for (const c of this.captures) {
      const p = projectWgs(engine, c.lng, c.lat)
      if (p && Math.hypot(info.x - p.x, info.y - p.y) <= 12) return { ...c }
    }
    return null
  }

  clearCapture(): void {
    this.captures = []
    this.captureSeq = 0
    this.draw()
  }

  getCapturePoints(): CapturePoint[] {
    return this.captures.map((c) => ({ ...c }))
  }

  renameCapturePoint(id: string, name: string): void {
    const p = this.captures.find((c) => c.id === id)
    if (!p) return
    p.name = name
    this.draw()
  }

  moveCapturePoint(id: string, lng: number, lat: number): void {
    const p = this.captures.find((c) => c.id === id)
    if (!p) return
    p.lng = lng
    p.lat = lat
    this.draw()
  }

  removeCapturePoint(id: string): void {
    this.captures = this.captures.filter((c) => c.id !== id)
    this.draw()
  }

  addLocationMarker(lng: number, lat: number, label?: string): void {
    this.addCapturePoint([lng, lat], label)
  }

  private addCapturePoint(wgs: Wgs, label?: string): CapturePoint {
    this.captureSeq += 1
    const id = `capture-${Date.now()}-${this.captureSeq}`
    const name = label ?? `${this.t('map.capturePoint') || '打点'}${this.captureSeq}`
    const point: CapturePoint = { id, name, lng: wgs[0], lat: wgs[1] }
    this.captures.push(point)
    this.draw()
    return point
  }

  // ===== 搜索标记 =====
  setSearchMarker(marker: BaiduSearchMarker | null): void {
    this.searchMarker = marker ? { ...marker } : null
    this.draw()
  }

  clearSearchMarker(): void {
    this.searchMarker = null
    this.draw()
  }

  // ===== 键盘 =====
  handleKeyDown(e: KeyboardEvent): boolean {
    if (this.active !== 'measure') return false
    if (e.key === 'Escape' || e.key === 'Delete') {
      this.clearMeasure()
      if (e.key === 'Delete') this.clearCapture()
      return true
    }
    if (e.key === 'Backspace') {
      this.undoLastPoint()
      return true
    }
    return false
  }

  // ===== 指针交互 =====
  onPointerDown(): boolean {
    return this.isActive()
  }

  onPointerMove(info: BaiduPointerInfo, pressed: boolean): void {
    if (pressed) return
    if (this.active === 'measure') {
      this.previewWgs = info.wgs ? [info.wgs[0], info.wgs[1]] : null
      this.draw()
    } else if (this.active === 'capture') {
      const el = this.deps.getContainer()
      if (el) el.style.cursor = this.pickCapture(info) ? 'pointer' : ''
    }
  }

  onClick(info: BaiduPointerInfo): boolean {
    if (this.active === 'measure') {
      if (this.hitDeleteButton(info.x, info.y)) return true
      if (!info.wgs) return true
      if (this.lastPointPx && Math.hypot(info.x - this.lastPointPx.x, info.y - this.lastPointPx.y) < DUPLICATE_CLICK_PX) return true
      this.measurePoints.push([info.wgs[0], info.wgs[1]])
      this.lastPointPx = { x: info.x, y: info.y }
      this.previewWgs = [info.wgs[0], info.wgs[1]]
      this.draw()
      return true
    }
    if (this.active === 'capture') {
      const hit = this.pickCapture(info)
      if (hit) { this.deps.onCapturePick(hit, { x: info.x, y: info.y }); return true }
      if (!info.wgs) return true
      if (this.deps.canCapture && !this.deps.canCapture()) {
        this.deps.onCaptureBlocked?.()
        return true
      }
      const point = this.addCapturePoint([info.wgs[0], info.wgs[1]])
      this.deps.onCapture(point.lng, point.lat)
      this.deps.onCapturePick(point, { x: info.x, y: info.y })
      return true
    }
    return false
  }

  onRightClick(): boolean {
    if (this.active !== 'measure') return false
    this.finishMeasurement()
    return true
  }

  onDblClick(): boolean {
    // 测距双击不重复加点（判重已兜底）；不消费以保持与点击一致
    return false
  }

  // ===== 渲染 =====
  private renderOverlay(): string {
    const engine = this.deps.getEngine()
    if (!engine) return ''
    const parts: string[] = []

    // 搜索标记（GCJ02）
    if (this.searchMarker) {
      const p = projectGcj(engine, this.searchMarker.lng, this.searchMarker.lat)
      if (p) {
        parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="7" fill="#ef4444" stroke="#ffffff" stroke-width="2"/>`)
        parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.5" fill="#ffffff"/>`)
        if (this.searchMarker.name) parts.push(textLabel(p.x, p.y - 14, this.searchMarker.name))
      }
    }

    // 打点标记（WGS84）
    for (const c of this.captures) {
      const p = projectWgs(engine, c.lng, c.lat)
      if (!p) continue
      parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="6" fill="#ef4444" stroke="#ffffff" stroke-width="2"/>`)
      if (c.name) parts.push(textLabel(p.x, p.y - 12, c.name))
    }

    // 已完成的测量
    for (const tr of this.finished) {
      const px = tr.pts.map(([lng, lat]) => projectWgs(engine, lng, lat))
      const valid = px.filter((p): p is { x: number; y: number } => !!p)
      if (valid.length >= 2) {
        const points = valid.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
        parts.push(`<polyline points="${points}" fill="none" stroke="#ef4444" stroke-width="2"/>`)
      }
      for (const p of valid) {
        parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="#ffffff" stroke="#ef4444" stroke-width="2"/>`)
      }
      const last = valid[valid.length - 1]
      if (last) {
        parts.push(textLabel(last.x, last.y - 22, `${this.t('map.totalDistance') || '总长'} ${this.formatDistance(tr.total)}`, '#ef4444', 13))
        const del = this.deleteButtonPos(tr)
        if (del) {
          parts.push(`<circle cx="${del.x.toFixed(1)}" cy="${del.y.toFixed(1)}" r="8" fill="#ef4444" opacity="0.9"/>`)
          parts.push(`<text x="${del.x.toFixed(1)}" y="${(del.y + 4).toFixed(1)}" font-size="14" font-weight="700" font-family="sans-serif" fill="#ffffff" text-anchor="middle">×</text>`)
        }
      }
    }

    // 当前测距轨迹 + 预览
    if (this.active === 'measure') {
      const pts: Wgs[] = [...this.measurePoints]
      const px = pts.map(([lng, lat]) => projectWgs(engine, lng, lat))
      const valid = px.filter((p): p is { x: number; y: number } => !!p)
      if (valid.length >= 2) {
        const points = valid.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
        parts.push(`<polyline points="${points}" fill="none" stroke="#ef4444" stroke-width="2"/>`)
      }
      for (const p of valid) {
        parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="#ffffff" stroke="#ef4444" stroke-width="2"/>`)
      }
      const lastPt = pts[pts.length - 1]
      const previewPx = this.previewWgs ? projectWgs(engine, this.previewWgs[0], this.previewWgs[1]) : null
      const lastPx = valid[valid.length - 1]
      if (lastPt && lastPx && previewPx) {
        const seg = calculateDistance(lastPt[1], lastPt[0], this.previewWgs![1], this.previewWgs![0])
        parts.push(`<line x1="${lastPx.x.toFixed(1)}" y1="${lastPx.y.toFixed(1)}" x2="${previewPx.x.toFixed(1)}" y2="${previewPx.y.toFixed(1)}" stroke="#ef4444" stroke-width="2" stroke-dasharray="4,4" opacity="0.7"/>`)
        parts.push(textLabel(previewPx.x + 14, previewPx.y + 14, this.formatDistance(this.cumulative() + seg)))
      } else if (lastPx && lastPt && !previewPx) {
        parts.push(textLabel(lastPx.x, lastPx.y - 18, pts.length === 1 ? (this.t('map.measureStartPoint') || '起点') : this.formatDistance(this.cumulative())))
      } else if (lastPx && pts.length === 1) {
        parts.push(textLabel(lastPx.x, lastPx.y - 18, this.t('map.measureStartPoint') || '起点'))
      }
    }

    return parts.join('')
  }

  destroy(): void {
    this.deps.host.removeSource('map-tools')
    const el = this.deps.getContainer()
    if (el) el.style.cursor = ''
  }
}
