/**
 * 百度 3D 圈选 / 点选会话（GCJ02 口径，对等 CesiumSelectionSession）。
 *
 * 四种模式：框选（拖动矩形）/ 圆形（拖动半径）/ 多边形（逐点 + 双击或右键闭合）/
 * 边界选择（点击面要素作为边界）。图形走 SVG 覆盖层，命中按 z-order 目标图层收集：
 * 基站 > 图层文件 > 地理化数据 > 装饰图层（只收集启用「可选」的顶层图层）。
 */
import { boundaryOuterRings, isPolygonGeometry } from '../../../services/boundarySelection'
import type { RenderSectorData } from '../../../services/mapDataService'
import type { SelectionTarget, SelectableFeature } from '../cesium/CesiumSelectionSession'
import { sectorRadius, sectorRing } from '../cesium/CesiumSectorLayer'
import { computeEdgePanOffset, getLeftPanelInset } from '../edgePan'
import { geometryHitAt } from './baidu3dGeometryHit'
import { projectGcj, screenToGcj } from './baidu3dProjection'
import { escapeXml, type Baidu3DOverlayHost } from './baidu3dOverlayHost'
import type { BaiduPointerInfo, BaiduPointerTool } from './baidu3dPointerHub'

type Gcj = [number, number] // [lng,lat]

export type BaiduSelectionMode = 'none' | 'point' | 'circle' | 'polygon' | 'boundary'
type Shape =
  | { kind: 'rect'; a: Gcj; b: Gcj }
  | { kind: 'circle'; center: Gcj; radius: number }
  | { kind: 'ring'; ring: Gcj[] }

export interface BaiduSelectionContext {
  getTarget: () => SelectionTarget
  /** 当前可见且参与收集的扇区（GCJ02 display 坐标判定） */
  getSectors: (networkType: 'lte' | 'nr') => RenderSectorData[]
  /** 指定图层的全部要素（GCJ02 几何） */
  getLayerFeatures: (layerId: string) => SelectableFeature[]
  /** 装饰图层要素（GCJ02 几何） */
  getDecorationFeatures: () => SelectableFeature[]
  /** 当前可编辑图层 id（编辑态下圈选走编辑工作集） */
  getEditableLayerId?: () => string | null
  /** 编辑工作集要素（GCJ02，id 为 _editId） */
  getEditFeatures?: () => SelectableFeature[]
  /** 同步编辑态多选高亮（橙色描边 + Delete 删除） */
  setEditShapeSelection?: (ids: Set<string> | null) => void
  applyHighlight: (ids: Set<string> | null) => void
  onSelectionChange: (count: number, properties: Record<string, unknown>[]) => void
  onTip: (tip: string) => void
  t: (key: string, opts?: Record<string, unknown>) => string
  host: Baidu3DOverlayHost
  getEngine: () => any
}

const SHAPE_STROKE = '#00ffff'
const SHAPE_FILL = 'rgba(0,255,255,0.10)'
const SNAP_THRESHOLD_PX = 15
const POINT_HIT_TOLERANCE_M = 30
const MIN_RECT_M = 5
const MIN_CIRCLE_RADIUS_M = 10

function haversine(a: Gcj, b: Gcj): number {
  const R = 6378137
  const toRad = (x: number) => (x * Math.PI) / 180
  const dLat = toRad(b[1] - a[1])
  const dLng = toRad(b[0] - a[0])
  const la1 = toRad(a[1])
  const la2 = toRad(b[1])
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

function pointInRing(lng: number, lat: number, ring: number[][]): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1]
    const xj = ring[j][0], yj = ring[j][1]
    const intersect = (yi > lat) !== (yj > lat)
      && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi
    if (intersect) inside = !inside
  }
  return inside
}

function anchorOf(geom: any): Gcj | null {
  if (!geom) return null
  if (geom.type === 'Point' && Array.isArray(geom.coordinates)) {
    return [geom.coordinates[0], geom.coordinates[1]]
  }
  let minLat = Infinity, maxLat = -Infinity, minLng = Infinity, maxLng = -Infinity, count = 0
  const walk = (node: any) => {
    if (!Array.isArray(node)) return
    if (node.length >= 2 && typeof node[0] === 'number' && typeof node[1] === 'number') {
      const [lng, lat] = node as [number, number]
      if (lat < minLat) minLat = lat
      if (lat > maxLat) maxLat = lat
      if (lng < minLng) minLng = lng
      if (lng > maxLng) maxLng = lng
      count += 1
      return
    }
    node.forEach(walk)
  }
  walk(geom.coordinates)
  if (count === 0) return null
  return [(minLng + maxLng) / 2, (minLat + maxLat) / 2]
}

function rectOf(a: Gcj, b: Gcj): [number, number, number, number] {
  return [
    Math.min(a[0], b[0]), Math.max(a[0], b[0]),
    Math.min(a[1], b[1]), Math.max(a[1], b[1]),
  ]
}

interface HitItem {
  id: string
  properties: Record<string, unknown>
}

interface HitSet {
  ids: Set<string>
  items: HitItem[]
}

function addHit(hits: HitSet, id: string, properties: Record<string, unknown>): void {
  const key = String(id)
  if (!key || hits.ids.has(key)) return
  hits.ids.add(key)
  hits.items.push({ id: key, properties })
}

export class Baidu3DSelectionSession implements BaiduPointerTool {
  private mode: BaiduSelectionMode = 'none'
  private dragging = false
  private start: Gcj | null = null
  private current: Gcj | null = null
  private polygonPoints: Gcj[] = []
  private nearStart = false
  private suppressClick = false
  private preview: Shape | null = null
  private selectedIds = new Set<string>()
  private selectedItems: HitItem[] = []
  private edgePanRaf: number | null = null
  private edgePanPointer: { x: number; y: number } | null = null
  private boundLeave: () => void

  constructor(private ctx: BaiduSelectionContext) {
    ctx.host.addSource({ id: 'selection', render: () => this.renderOverlay() })
    this.boundLeave = () => this.stopEdgePan()
    const container = ctx.getEngine()?.container as HTMLElement | undefined
    container?.addEventListener('mouseleave', this.boundLeave)
  }

  getMode(): BaiduSelectionMode { return this.mode }

  setMode(mode: BaiduSelectionMode): void {
    if (mode === this.mode) return
    this.mode = mode
    this.reset()
    this.applyCursor()
    this.draw()
    if (mode !== 'none') this.ctx.onTip(this.hintFor(mode))
  }

  selectSingle(id: string, properties: Record<string, unknown>): void {
    this.applySelection({ ids: new Set([String(id)]), items: [{ id: String(id), properties }] })
  }

  clearSelection(): void {
    this.selectedIds = new Set()
    this.selectedItems = []
    this.ctx.setEditShapeSelection?.(null)
    this.ctx.applyHighlight(null)
    this.ctx.onSelectionChange(0, [])
  }

  clearShape(): void {
    this.reset()
    this.draw()
  }

  getSelectedProperties(): Record<string, unknown>[] {
    return this.selectedItems.map((item) => item.properties)
  }
  getSelectedIds(): Set<string> { return this.selectedIds }

  handleKeyDown(e: KeyboardEvent): boolean {
    if (this.mode === 'none') return false
    if (e.key === 'Escape') {
      e.preventDefault()
      this.reset()
      this.ctx.onTip(this.ctx.t('map.escCancelledDraft') || '已取消本次绘制，工具保持激活')
      return true
    }
    if (e.key === 'Backspace' && this.mode === 'polygon' && this.polygonPoints.length > 0) {
      e.preventDefault()
      this.polygonPoints.pop()
      this.current = null
      this.nearStart = false
      this.applyCursor()
      this.draw()
      return true
    }
    return false
  }

  finishPolygon(multi: boolean = false): void {
    if (this.mode !== 'polygon' || this.polygonPoints.length < 3) return
    this.closePolygon([...this.polygonPoints], multi)
  }

  // ===== 指针交互 =====
  isActive(): boolean { return this.mode !== 'none' }

  onPointerDown(info: BaiduPointerInfo): boolean {
    if (this.mode === 'none') return false
    if (this.mode === 'point' || this.mode === 'circle') {
      if (!info.gcj) return true
      this.dragging = true
      this.start = info.gcj
      this.current = info.gcj
      this.preview = this.shapeOf(info.gcj, info.gcj)
      this.draw()
      this.scheduleEdgePan(info)
      return true
    }
    if (this.mode === 'polygon') {
      if (this.isNearStart(info.x, info.y)) {
        this.suppressClick = true
        this.closePolygon([...this.polygonPoints], info.shift)
      }
      return true
    }
    return true
  }

  onPointerMove(info: BaiduPointerInfo, _pressed?: boolean): void {
    if (this.mode === 'polygon') {
      if (info.gcj) this.current = info.gcj
      this.nearStart = this.isNearStart(info.x, info.y)
      this.applyCursor()
      if (this.polygonPoints.length > 0) this.draw()
      this.scheduleEdgePan(info)
      return
    }
    if (this.mode === 'boundary') {
      this.scheduleEdgePan(info)
      return
    }
    if (!this.dragging) return
    if (info.gcj) {
      this.current = info.gcj
      this.preview = this.shapeOf(this.start, info.gcj)
      this.draw()
    }
    this.scheduleEdgePan(info)
  }

  onPointerUp(info: BaiduPointerInfo, moved: boolean = false): void {
    if (!this.dragging) return
    this.stopEdgePan()
    this.dragging = false
    const a = this.start
    const b = this.current
    this.start = null
    this.current = null
    if (!a || !b) { this.preview = null; this.draw(); return }
    if (this.mode === 'point') {
      if (!moved) {
        this.preview = null
        this.clickSelectAtPoint(info, info.shift)
        return
      }
      const [west, east, south, north] = rectOf(a, b)
      const widthM = haversine([west, south], [east, south])
      const heightM = haversine([west, south], [west, north])
      if (widthM > MIN_RECT_M || heightM > MIN_RECT_M) this.collectInRect(a, b, info.shift)
    } else if (this.mode === 'circle') {
      const radius = haversine(a, b)
      if (radius >= MIN_CIRCLE_RADIUS_M) this.collectInCircle(a, radius, info.shift)
    }
    this.preview = null
    this.draw()
  }

  onClick(info: BaiduPointerInfo): boolean {
    if (this.mode === 'polygon') {
      if (this.suppressClick) { this.suppressClick = false; return true }
      if (!info.gcj) return true
      this.polygonPoints.push(info.gcj)
      this.current = info.gcj
      this.nearStart = this.isNearStart(info.x, info.y)
      this.applyCursor()
      this.scheduleEdgePan(info)
      const count = this.polygonPoints.length
      this.ctx.onTip(count >= 3
        ? `已添加 ${count} 个顶点，将鼠标移到起点附近单击闭合`
        : `已添加 ${count} 个顶点（至少需要 3 个），点击继续添加顶点`)
      this.draw()
      return true
    }
    if (this.mode === 'boundary') {
      if (info.gcj) this.selectByBoundary(info.gcj, info.shift)
      return true
    }
    return true
  }

  onDblClick(info: BaiduPointerInfo): boolean {
    if (this.mode === 'polygon') { this.finishPolygon(info.shift); return true }
    return false
  }

  onRightClick(info: BaiduPointerInfo): boolean {
    if (this.mode === 'polygon') { this.finishPolygon(info.shift); return true }
    return false
  }

  // ===== 内部 =====
  private hintFor(mode: BaiduSelectionMode): string {
    const t = this.ctx.t
    if (mode === 'circle') return t('map.circleSelectHint') || '按住左键拖出圆形范围'
    if (mode === 'polygon') return t('map.clickToAddPolygon') || '点击添加多边形顶点'
    if (mode === 'boundary') return t('map.boundaryClickHint') || '点击一个面要素作为边界'
    return t('map.dragSelectHint') || '按住左键拖出矩形范围'
  }

  private reset(): void {
    this.stopEdgePan()
    this.dragging = false
    this.start = null
    this.current = null
    this.polygonPoints = []
    this.preview = null
    this.nearStart = false
    this.suppressClick = false
  }

  private isNearStart(x: number, y: number): boolean {
    if (this.mode !== 'polygon' || this.polygonPoints.length < 3) return false
    const engine = this.ctx.getEngine()
    if (!engine) return false
    const first = this.polygonPoints[0]
    const p = projectGcj(engine, first[0], first[1])
    if (!p) return false
    return Math.hypot(x - p.x, y - p.y) < SNAP_THRESHOLD_PX
  }

  private closePolygon(ring: Gcj[], multi: boolean = false): void {
    this.stopEdgePan()
    this.collectInPolygon(ring, multi)
    this.polygonPoints = []
    this.current = null
    this.preview = null
    this.nearStart = false
    this.applyCursor()
    this.draw()
  }

  private shapeOf(a: Gcj | null, b: Gcj | null): Shape | null {
    if (!a || !b) return null
    if (this.mode === 'circle') return { kind: 'circle', center: a, radius: haversine(a, b) }
    return { kind: 'rect', a, b }
  }

  private applyCursor(): void {
    const el = this.ctx.getEngine()?.container as HTMLElement | undefined
    if (!el) return
    if (this.mode === 'none') { el.style.cursor = ''; return }
    el.style.cursor = (this.mode === 'polygon' && this.nearStart) ? 'pointer' : 'crosshair'
  }

  private isEdgePanActive(): boolean {
    if (this.mode === 'none') return false
    if (this.mode === 'point' || this.mode === 'circle') return this.dragging && !!this.start
    if (this.mode === 'polygon') return this.polygonPoints.length > 0
    return true
  }

  private stopEdgePan(): void {
    if (this.edgePanRaf !== null) {
      cancelAnimationFrame(this.edgePanRaf)
      this.edgePanRaf = null
    }
    this.edgePanPointer = null
  }

  private mapSize(engine: any): { w: number; h: number; el: HTMLElement | null } {
    const el = (engine?.container ?? engine?.map?.domContainer ?? null) as HTMLElement | null
    return { w: el?.clientWidth ?? 0, h: el?.clientHeight ?? 0, el }
  }

  private scheduleEdgePan(position: { x: number; y: number }): void {
    if (!this.isEdgePanActive()) return
    const engine = this.ctx.getEngine()
    if (!engine) return
    const { w, h } = this.mapSize(engine)
    if (position.x < 0 || position.y < 0 || position.x > w || position.y > h) {
      this.stopEdgePan()
      return
    }
    this.edgePanPointer = { x: position.x, y: position.y }
    if (this.edgePanRaf === null) this.edgePanRaf = requestAnimationFrame(this.tickEdgePan)
  }

  private panMapByPixels(engine: any, dx: number, dy: number): void {
    const map = engine?.map
    if (!map) return
    try {
      const pc = map.getProjectionCenter?.()
      const units = Number(map.getZoomUnits?.() ?? 0)
      if (!pc || !(units > 0)) return
      const heading = (Number(map.getHeading?.() ?? 0) * Math.PI) / 180
      const pitch = (Number(map.getPitch?.() ?? 0) * Math.PI) / 180
      const cosP = Math.max(0.25, Math.cos(pitch))
      const rx = Math.cos(heading), ry = Math.sin(heading)
      const ux = -Math.sin(heading), uy = Math.cos(heading)
      const wx = dx * rx * units + (-dy) * ux * units / cosP
      const wy = dx * ry * units + (-dy) * uy * units / cosP
      const geo = map.unprojectArrayCoordinate?.([Number(pc[0]) + wx, Number(pc[1]) + wy, Number(pc[2]) || 0])
      if (!geo || !Number.isFinite(geo[0]) || !Number.isFinite(geo[1])) return
      map.lookAt?.(geo, {
        heading: map.getHeading?.() ?? 0,
        pitch: map.getPitch?.() ?? 0,
        range: map.getRange?.(),
      })
      engine.requestRender?.()
    } catch { /* ignore */ }
  }

  private tickEdgePan = (): void => {
    this.edgePanRaf = null
    if (!this.isEdgePanActive()) return
    const p = this.edgePanPointer
    const engine = this.ctx.getEngine()
    if (!p || !engine) return
    const { w, h, el } = this.mapSize(engine)
    if (!(w > 0) || !(h > 0)) return
    const { dx, dy } = computeEdgePanOffset(p.x, p.y, w, h, getLeftPanelInset(el))
    if (dx === 0 && dy === 0) return
    this.panMapByPixels(engine, dx, dy)
    const gcj = screenToGcj(engine, p.x, p.y)
    if (gcj) {
      this.current = gcj
      if ((this.mode === 'point' || this.mode === 'circle') && this.start) {
        this.preview = this.shapeOf(this.start, gcj)
      }
    }
    this.nearStart = this.isNearStart(p.x, p.y)
    this.applyCursor()
    this.draw()
    this.edgePanRaf = requestAnimationFrame(this.tickEdgePan)
  }

  private collectInRect(a: Gcj, b: Gcj, multi: boolean = false): void {
    const [west, east, south, north] = rectOf(a, b)
    this.collect((lng, lat) => lng >= west && lng <= east && lat >= south && lat <= north, multi)
  }

  private collectInCircle(center: Gcj, radius: number, multi: boolean = false): void {
    this.collect((lng, lat) => haversine(center, [lng, lat]) <= radius, multi)
  }

  private collectInPolygon(ring: Gcj[], multi: boolean = false): void {
    const coords = ring.map((p) => [p[0], p[1]])
    this.collect((lng, lat) => pointInRing(lng, lat, coords), multi)
  }

  private isEditingTarget(target: SelectionTarget): boolean {
    const editable = this.ctx.getEditableLayerId?.() ?? null
    if (!editable || !target) return false
    if (target.kind === 'layer') return target.layerId === editable
    if (target.kind === 'decoration') return editable === 'decoration-layer'
    return false
  }

  private targetFeatures(target: SelectionTarget, editing: boolean): SelectableFeature[] {
    if (!target) return []
    if (target.kind === 'sector') return []
    if (editing) return this.ctx.getEditFeatures?.() ?? []
    if (target.kind === 'layer') return this.ctx.getLayerFeatures(target.layerId)
    return this.ctx.getDecorationFeatures()
  }

  private collect(test: (lng: number, lat: number) => boolean, multi: boolean = false): void {
    const target = this.ctx.getTarget()
    const editing = this.isEditingTarget(target)
    const hits: HitSet = { ids: new Set(), items: [] }
    if (target?.kind === 'sector') {
      for (const sector of this.ctx.getSectors(target.networkType)) {
        if (!test(sector.displayLng, sector.displayLat)) continue
        addHit(hits, String(sector.id), { ...sector, _layerType: sector.networkType } as unknown as Record<string, unknown>)
      }
    } else if (target?.kind === 'layer' || target?.kind === 'decoration') {
      const layerType = target.kind === 'decoration' ? 'Decoration' : 'MapInfo'
      for (const f of this.targetFeatures(target, editing)) {
        const anchor = anchorOf(f.geometry)
        if (!anchor || !test(anchor[0], anchor[1])) continue
        addHit(hits, f.id, { ...f.properties, _layerType: layerType, _geometry: f.geometry })
      }
    }
    this.applySelection(hits, editing, multi)
  }

  /** 点选：与高德矢量一致，点击单要素切换选中，Shift 点击切换多选成员 */
  private clickSelectAtPoint(info: BaiduPointerInfo, multi: boolean): void {
    const point = info.gcj
    const target = this.ctx.getTarget()
    if (!point || !target) {
      if (!multi) this.clearSelection()
      return
    }
    const editing = this.isEditingTarget(target)
    const hits: HitSet = { ids: new Set(), items: [] }
    if (target.kind === 'sector') {
      for (const sector of this.ctx.getSectors(target.networkType)) {
        if (!sectorContainsPoint(sector, point)) continue
        addHit(hits, String(sector.id), { ...sector, _layerType: sector.networkType } as unknown as Record<string, unknown>)
      }
    } else {
      const layerType = target.kind === 'decoration' ? 'Decoration' : 'MapInfo'
      for (const f of this.targetFeatures(target, editing)) {
        if (!geometryHitAt(f.geometry, point[0], point[1], POINT_HIT_TOLERANCE_M)) continue
        addHit(hits, f.id, { ...f.properties, _layerType: layerType, _geometry: f.geometry })
      }
    }
    if (hits.ids.size === 0) {
      if (!multi) this.clearSelection()
      return
    }
    this.applySelection(hits, editing, false, true)
  }

  private selectByBoundary(point: Gcj, multi: boolean = false): void {
    const target = this.ctx.getTarget()
    if (!target || target.kind !== 'layer') {
      this.ctx.onTip(this.ctx.t('map.boundaryNotFound') || '未找到面状边界要素')
      return
    }
    const editing = this.isEditingTarget(target)
    const features = this.targetFeatures(target, editing)
    const boundary = features.find((f) => isPolygonGeometry(f.geometry)
      && pointInFeature(point, f.geometry))
    if (!boundary) {
      this.ctx.onTip(this.ctx.t('map.boundaryNotFound') || '未找到面状边界要素')
      return
    }
    const rings = boundaryOuterRings(boundary.geometry)
    if (rings.length === 0) return
    const hits: HitSet = { ids: new Set(), items: [] }
    for (const f of features) {
      if (String(f.id) === String(boundary.id)) continue
      const anchor = anchorOf(f.geometry)
      if (!anchor) continue
      if (rings.some((ring) => pointInRing(anchor[0], anchor[1], ring))) {
        addHit(hits, f.id, { ...f.properties, _layerType: 'MapInfo', _geometry: f.geometry })
      }
    }
    this.applySelection(hits, editing, multi)
  }

  private applySelection(hits: HitSet, editing: boolean = false, multi: boolean = false, toggle: boolean = false): void {
    let ids: Set<string>
    let items: HitItem[]
    if (toggle) {
      ids = new Set(this.selectedIds)
      items = [...this.selectedItems]
      for (const hit of hits.items) {
        if (ids.has(hit.id)) {
          ids.delete(hit.id)
          items = items.filter((it) => it.id !== hit.id)
        } else {
          ids.add(hit.id)
          items.push(hit)
        }
      }
    } else if (multi) {
      ids = new Set(this.selectedIds)
      items = [...this.selectedItems]
      for (const hit of hits.items) {
        if (ids.has(hit.id)) continue
        ids.add(hit.id)
        items.push(hit)
      }
    } else {
      ids = new Set(hits.ids)
      items = [...hits.items]
    }
    this.selectedIds = ids
    this.selectedItems = items
    if (editing) {
      this.ctx.applyHighlight(null)
      this.ctx.setEditShapeSelection?.(ids.size > 0 ? new Set(ids) : null)
    } else {
      this.ctx.setEditShapeSelection?.(null)
      this.ctx.applyHighlight(ids.size > 0 ? ids : null)
    }
    this.ctx.onSelectionChange(ids.size, items.map((it) => it.properties))
    const t = this.ctx.t
    this.ctx.onTip(
      ids.size > 0
        ? `${t('map.featuresSelected', { count: ids.size }) || `已选中 ${ids.size} 个要素`}，${t('map.copyTip') || '按 Ctrl+C 复制'}`
        : (t('map.noFeaturesSelected') || '未选中要素'),
    )
  }

  // ===== SVG 覆盖层 =====
  private draw(): void {
    this.ctx.host.drawNow()
  }

  private renderOverlay(): string {
    const engine = this.ctx.getEngine()
    if (!engine) return ''
    const shapeMarkup = (shape: Shape, dashed: boolean): string => {
      const dash = dashed ? ' stroke-dasharray="5,5"' : ''
      if (shape.kind === 'rect') {
        const [west, east, south, north] = rectOf(shape.a, shape.b)
        const p1 = projectGcj(engine, west, north)
        const p2 = projectGcj(engine, east, south)
        if (!p1 || !p2) return ''
        const x = Math.min(p1.x, p2.x), y = Math.min(p1.y, p2.y)
        return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.abs(p2.x - p1.x).toFixed(1)}" height="${Math.abs(p2.y - p1.y).toFixed(1)}" fill="${SHAPE_FILL}" stroke="${SHAPE_STROKE}" stroke-width="2"${dash}/>`
      }
      if (shape.kind === 'circle') {
        const c = projectGcj(engine, shape.center[0], shape.center[1])
        if (!c) return ''
        const edge = projectGcj(engine, shape.center[0], shape.center[1] + shape.radius / 111320)
        const r = edge ? Math.hypot(edge.x - c.x, edge.y - c.y) : 0
        if (r <= 1) return ''
        return `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${r.toFixed(1)}" fill="${SHAPE_FILL}" stroke="${SHAPE_STROKE}" stroke-width="2"${dash}/>`
      }
      const pts = shape.ring
        .map((p) => projectGcj(engine, p[0], p[1]))
        .filter((p): p is { x: number; y: number } => !!p)
      if (pts.length < 2) return ''
      const path = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
      if (dashed) {
        return `<polyline points="${path}" fill="none" stroke="${SHAPE_STROKE}" stroke-width="2"${dash}/>`
          + pts.map((p) => `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="${SHAPE_STROKE}"/>`).join('')
      }
      return `<polygon points="${path}" fill="${SHAPE_FILL}" stroke="${SHAPE_STROKE}" stroke-width="2"/>`
    }

    const parts: string[] = []
    if (this.preview) {
      const m = shapeMarkup(this.preview, true)
      if (m) parts.push(m)
    } else if (this.mode === 'polygon' && this.polygonPoints.length > 0) {
      if (this.nearStart) {
        const closed = [...this.polygonPoints, this.polygonPoints[0]]
        const m = shapeMarkup({ kind: 'ring', ring: closed }, false)
        if (m) parts.push(m)
        const sp = projectGcj(engine, this.polygonPoints[0][0], this.polygonPoints[0][1])
        if (sp) parts.push(`<circle cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="10" fill="${SHAPE_FILL}" stroke="${SHAPE_STROKE}" stroke-width="3"/>`)
      } else {
        const pts = this.current ? [...this.polygonPoints, this.current] : this.polygonPoints
        const m = shapeMarkup({ kind: 'ring', ring: pts }, true)
        if (m) parts.push(m)
      }
    }
    return parts.join('')
  }

  destroy(): void {
    this.stopEdgePan()
    this.mode = 'none'
    this.applyCursor()
    const container = this.ctx.getEngine()?.container as HTMLElement | undefined
    container?.removeEventListener('mouseleave', this.boundLeave)
    this.ctx.host.removeSource('selection')
  }
}

function pointInFeature(point: Gcj, geom: any): boolean {
  const rings = boundaryOuterRings(geom)
  return rings.some((ring) => pointInRing(point[0], point[1], ring))
}

function sectorContainsPoint(sector: RenderSectorData, point: Gcj): boolean {
  try {
    const ring = sectorRing(sector, sectorRadius(sector, false), 24, {
      lat: sector.displayLat, lng: sector.displayLng,
    })
    return pointInRing(point[0], point[1], ring.map(([lat, lng]) => [lng, lat]))
  } catch {
    return false
  }
}

export { escapeXml }
