/**
 * 百度 3D 地图的 SVG 覆盖层宿主。
 *
 * 测量/打点/圈选/绘制/编辑的轨迹与把手统一画在一张屏幕空间 SVG 上
 * （pointer-events:none），每帧随相机重新投影；与 Cesium 侧用 SVG 覆盖层的做法一致，
 * 避免把大量交互图形送进 3D 场景造成重建开销。
 */
export interface OverlaySource {
  id: string
  render: (w: number, h: number) => string
}

export function escapeXml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export class Baidu3DOverlayHost {
  private el: SVGSVGElement | null = null
  private sources: OverlaySource[] = []
  private lastMarkup = ''

  attach(el: SVGSVGElement | null): void {
    this.el = el
    this.lastMarkup = ''
    this.drawNow()
  }

  addSource(source: OverlaySource): void {
    this.removeSource(source.id)
    this.sources.push(source)
    this.drawNow()
  }

  removeSource(id: string): void {
    const idx = this.sources.findIndex((s) => s.id === id)
    if (idx >= 0) this.sources.splice(idx, 1)
    this.drawNow()
  }

  drawNow(): void {
    const el = this.el
    if (!el) return
    const parent = el.parentElement
    const w = parent?.clientWidth || el.clientWidth || 0
    const h = parent?.clientHeight || el.clientHeight || 0
    if (!(w > 0) || !(h > 0)) return
    let markup = ''
    for (const source of this.sources) {
      try { markup += source.render(w, h) } catch { /* 单个来源失败不影响其它覆盖物 */ }
    }
    if (markup === this.lastMarkup) return
    this.lastMarkup = markup
    el.setAttribute('viewBox', `0 0 ${w} ${h}`)
    el.innerHTML = markup
  }

  clear(): void {
    this.sources = []
    this.lastMarkup = ''
    if (this.el) this.el.innerHTML = ''
  }
}
