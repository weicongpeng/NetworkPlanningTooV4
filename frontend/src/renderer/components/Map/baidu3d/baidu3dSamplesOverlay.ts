/**
 * 百度 3D「原始采样」热力覆盖层（屏幕空间 canvas，与 2D OriginalSamplesLayer / Cesium 同画法）。
 * 数据点 / 边界坐标均为 BD-09；随相机变化每帧重投影重画。
 */
import type { HeatPoint } from '../../../utils/heatmap'
import type { HeatBoundary } from '../../../utils/heatSurface'
import { layoutSampleBlobs, type ProjectedPoint } from '../../../utils/sampleBlobLayout'
import {
  drawSampleBlobs,
  SAMPLE_BLOB_R_MIN_PX,
  sampleBlobRMax,
} from '../../../utils/sampleBlobDraw'
import { projectBd } from './baidu3dProjection'

export interface BaiduSampleBlobData {
  points: HeatPoint[] // BD09
  pointRadii: Float64Array
  mapValue: (v: number) => number
  lut: Uint8ClampedArray
  opacity: number
  boundary: HeatBoundary | null
  detail: number
  discreteLevels: number
  smooth?: number
}

export class Baidu3DSamplesOverlay {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D | null
  private data: BaiduSampleBlobData | null = null
  private destroyed = false

  constructor(private engine: any, host: HTMLElement) {
    this.canvas = document.createElement('canvas')
    this.canvas.style.position = 'absolute'
    this.canvas.style.left = '0'
    this.canvas.style.top = '0'
    this.canvas.style.width = '100%'
    this.canvas.style.height = '100%'
    this.canvas.style.pointerEvents = 'none'
    host.appendChild(this.canvas)
    this.ctx = this.canvas.getContext('2d')
  }

  setData(data: BaiduSampleBlobData | null): void {
    if (this.destroyed) return
    this.data = data
    this.drawNow()
  }

  drawNow(): void {
    if (this.destroyed || !this.ctx || !this.data) return
    const engine = this.engine
    const container = engine?.container as HTMLElement | undefined
    const w = container?.clientWidth || this.canvas.clientWidth || 0
    const h = container?.clientHeight || this.canvas.clientHeight || 0
    if (!(w > 0) || !(h > 0)) return
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr)
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw
      this.canvas.height = bh
    }
    const ctx = this.ctx
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, w, h)

    const data = this.data
    const { points, pointRadii, mapValue, lut, opacity, boundary, detail, discreteLevels, smooth } = data
    if (points.length === 0) return

    const range = Number(engine.map.getRange?.() ?? 0)
    const fov = (Number(engine.camera?.fov) || 45) * Math.PI / 180
    const pitch = (Number(engine.map.getPitch?.() ?? 0) * Math.PI) / 180
    const metersPerPixel = (2 * Math.max(range, 1) * Math.tan(fov / 2)) / h
      / Math.max(0.35, Math.cos(pitch))
    if (!(metersPerPixel > 0)) return

    const rMax = sampleBlobRMax(smooth)
    const projected: ProjectedPoint[] = []
    for (let i = 0; i < points.length; i++) {
      const p = points[i]
      const sp = projectBd(engine, p.lng, p.lat)
      if (!sp) continue
      if (sp.x < -rMax || sp.y < -rMax || sp.x > w + rMax || sp.y > h + rMax) continue
      const baseR = pointRadii[i] / metersPerPixel
      if (!(baseR > 0.05)) continue
      const t = mapValue(p.weight)
      projected.push({ x: sp.x, y: sp.y, baseR, tc: t <= 0 ? 0 : t >= 1 ? 1 : t })
    }
    const laid = layoutSampleBlobs(projected, { rMin: SAMPLE_BLOB_R_MIN_PX, rMax })
    drawSampleBlobs(ctx, laid, {
      lut,
      opacity,
      detail,
      discreteLevels,
      buildClip: boundary ? (c) => {
        for (const polygon of boundary) {
          for (const ring of polygon) {
            const pts = ring
              .map(([lng, lat]) => projectBd(engine, lng, lat))
              .filter((p): p is { x: number; y: number } => !!p)
            if (pts.length < 2) continue
            pts.forEach((p, idx) => {
              if (idx === 0) c.moveTo(p.x, p.y)
              else c.lineTo(p.x, p.y)
            })
            c.closePath()
          }
        }
      } : null,
    })
  }

  destroy(): void {
    this.destroyed = true
    try { this.canvas.remove() } catch { /* ignore */ }
    this.ctx = null
    this.data = null
  }
}
