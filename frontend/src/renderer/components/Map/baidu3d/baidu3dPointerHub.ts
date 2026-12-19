/**
 * 百度 3D 地图的交互事件中枢。
 *
 * 测量 / 打点 / 圈选 / 绘制 / 编辑都会占用左键，这里统一在容器外层捕获指针事件，
 * 由当前激活的工具决定是否消费（消费时阻止引擎默认平移）；未消费时地图仍可正常拖拽平移。
 * 鼠标中键倾斜/旋转由独立 hook 处理，不受本中枢影响；滚轮缩放照常透传给引擎。
 */
import { bd09ToGcj02, bd09ToWgs84 } from '../../../utils/coordinate'
import { screenToBd, type ScreenPoint } from './baidu3dProjection'

export interface BaiduPointerInfo extends ScreenPoint {
  clientX: number
  clientY: number
  shift: boolean
  bd: [number, number] | null
  gcj: [number, number] | null
  wgs: [number, number] | null
}

export interface BaiduPointerTool {
  isActive: () => boolean
  /** 返回 true 表示消费本次按下（阻止地图默认平移/旋转） */
  onPointerDown?: (p: BaiduPointerInfo) => boolean | void
  onPointerMove?: (p: BaiduPointerInfo, pressed: boolean) => void
  onPointerUp?: (p: BaiduPointerInfo, moved: boolean) => void
  onClick?: (p: BaiduPointerInfo) => boolean | void
  onDblClick?: (p: BaiduPointerInfo) => boolean | void
  onRightClick?: (p: BaiduPointerInfo) => boolean | void
}

export interface BaiduPointerHubOptions {
  /** 事件监听宿主（地图容器的外层元素，捕获阶段先于引擎/子元素） */
  root: HTMLElement
  /** 地图容器（用于坐标换算与判断事件是否落在地图上，而不是悬浮面板按钮） */
  container: HTMLElement
  getEngine: () => any
  tools: BaiduPointerTool[]
  /** 未被任何工具消费的左键点击（如空白处点击） */
  onUnhandledClick?: (info: BaiduPointerInfo) => void
}

const DRAG_THRESHOLD_PX = 4
const DBLCLICK_MS = 360
const DBLCLICK_DIST_PX = 8

export class Baidu3DPointerHub {
  private opts: BaiduPointerHubOptions
  private captured: BaiduPointerTool | null = null
  private downAt: { x: number; y: number; clientX: number; clientY: number } | null = null
  private lastClickAt = 0
  private lastClickPos: { x: number; y: number } | null = null
  private onDown: (e: PointerEvent) => void
  private onMove: (e: PointerEvent) => void
  private onUp: (e: PointerEvent) => void
  private onContextMenu: (e: MouseEvent) => void
  private onCancel: () => void
  private bound = false

  constructor(opts: BaiduPointerHubOptions) {
    this.opts = opts
    this.onDown = (e) => this.handlePointerDown(e)
    this.onMove = (e) => this.handlePointerMove(e)
    this.onUp = (e) => this.handlePointerUp(e)
    this.onContextMenu = (e) => this.handleContextMenu(e)
    this.onCancel = () => this.resetCapture()
  }

  attach(): void {
    if (this.bound) return
    this.bound = true
    const { root } = this.opts
    root.addEventListener('pointerdown', this.onDown, true)
    root.addEventListener('contextmenu', this.onContextMenu, true)
    window.addEventListener('pointermove', this.onMove)
    window.addEventListener('pointerup', this.onUp)
    window.addEventListener('pointercancel', this.onCancel)
    window.addEventListener('blur', this.onCancel)
  }

  destroy(): void {
    if (!this.bound) return
    this.bound = false
    const { root } = this.opts
    root.removeEventListener('pointerdown', this.onDown, true)
    root.removeEventListener('contextmenu', this.onContextMenu, true)
    window.removeEventListener('pointermove', this.onMove)
    window.removeEventListener('pointerup', this.onUp)
    window.removeEventListener('pointercancel', this.onCancel)
    window.removeEventListener('blur', this.onCancel)
    this.resetCapture()
  }

  private resetCapture(): void {
    this.captured = null
    this.downAt = null
  }

  private insideMap(target: EventTarget | null): boolean {
    return !!target && this.opts.container.contains(target as Node)
  }

  private makeInfo(e: MouseEvent, containerRect?: DOMRect): BaiduPointerInfo | null {
    const rect = containerRect ?? this.opts.container.getBoundingClientRect()
    const x = e.clientX - rect.left
    const y = e.clientY - rect.top
    const engine = this.opts.getEngine()
    const bd = engine ? screenToBd(engine, x, y) : null
    let gcj: [number, number] | null = null
    let wgs: [number, number] | null = null
    if (bd) {
      const [gLng, gLat] = bd09ToGcj02(bd[0], bd[1])
      gcj = [gLng, gLat]
      const [wLng, wLat] = bd09ToWgs84(bd[0], bd[1])
      wgs = [wLng, wLat]
    }
    return { x, y, clientX: e.clientX, clientY: e.clientY, shift: e.shiftKey, bd, gcj, wgs }
  }

  private handlePointerDown(e: PointerEvent): void {
    if (e.button !== 0) return
    if (!this.insideMap(e.target)) return
    const info = this.makeInfo(e)
    if (!info) return
    this.downAt = { x: info.x, y: info.y, clientX: info.clientX, clientY: info.clientY }
    for (const tool of this.opts.tools) {
      if (!tool.isActive()) continue
      const consumed = tool.onPointerDown?.(info)
      if (consumed) {
        this.captured = tool
        // 捕获阶段阻断引擎默认平移（同一事件不再传给下层地图监听）
        e.preventDefault()
        e.stopImmediatePropagation()
        return
      }
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    const engine = this.opts.getEngine()
    if (!engine) return
    const pressed = this.captured !== null
    if (!pressed && !this.insideMap(e.target)) return
    const info = this.makeInfo(e)
    if (!info) return
    if (this.captured) {
      if (pressed && e.buttons === 0) {
        // 丢失 pointerup（窗口外松开）时兜底结束
        this.handlePointerUp(e)
        return
      }
      this.captured.onPointerMove?.(info, true)
      return
    }
    for (const tool of this.opts.tools) {
      if (tool.isActive()) tool.onPointerMove?.(info, false)
    }
  }

  private handlePointerUp(e: PointerEvent): void {
    if (e.button !== 0 && e.type === 'pointerup') return
    const down = this.downAt
    if (!down) return
    const captured = this.captured
    const containerRect = this.opts.container.getBoundingClientRect()
    const info = this.makeInfo(e, containerRect)
    this.downAt = null
    this.captured = null
    if (!info) return
    const moved = Math.hypot(info.x - down.x, info.y - down.y) > DRAG_THRESHOLD_PX
    if (captured) {
      captured.onPointerUp?.(info, moved)
      if (!moved) this.handleClick(info, captured)
      return
    }
    if (moved) return
    // 未消费指针按下的工具（如编辑态空白点击）也能通过 click 回调处理
    this.handleClick(info, null)
  }

  private handleClick(info: BaiduPointerInfo, preferred: BaiduPointerTool | null): void {
    const now = performance.now()
    const last = this.lastClickPos
    const isDouble = !!last && now - this.lastClickAt <= DBLCLICK_MS
      && Math.hypot(info.x - last.x, info.y - last.y) <= DBLCLICK_DIST_PX
    this.lastClickAt = now
    this.lastClickPos = { x: info.x, y: info.y }
    if (isDouble) {
      this.lastClickPos = null
      const order = preferred ? [preferred, ...this.opts.tools] : this.opts.tools
      for (const tool of order) {
        if (!tool.isActive()) continue
        if (tool.onDblClick?.(info)) return
      }
      return
    }
    const order = preferred ? [preferred, ...this.opts.tools] : this.opts.tools
    for (const tool of order) {
      if (!tool.isActive()) continue
      if (tool.onClick?.(info)) return
    }
    this.opts.onUnhandledClick?.(info)
  }

  private handleContextMenu(e: MouseEvent): void {
    if (!this.insideMap(e.target)) return
    const info = this.makeInfo(e)
    if (!info) return
    for (const tool of this.opts.tools) {
      if (!tool.isActive()) continue
      if (tool.onRightClick?.(info)) {
        e.preventDefault()
        e.stopImmediatePropagation()
        return
      }
    }
  }
}
