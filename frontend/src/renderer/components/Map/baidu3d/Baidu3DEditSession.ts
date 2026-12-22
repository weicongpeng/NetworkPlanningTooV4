/**
 * 百度 3D 图层编辑会话（简化版 CesiumEditSession）。
 *
 * 与 Cesium 侧共用同一个 layerEditStore（工作集/撤销/保存真源），坐标统一 GCJ02：
 * - 打开可编辑图层/装饰图层时播种工作集（缓存/接口取 GCJ02 GeoJSON）
 * - 绘制点 / 线 / 面（双击或 Enter 完成，Esc 取消草稿，Backspace 删末点）
 * - 点击选中、拖拽顶点/整体移动、框选（Select 工具）、Delete 删除
 * - 图形走 SVG 覆盖层显示，保存仍由 MapPage 的 buildSavePlan 负责
 */
import {
  useLayerEditStore,
  DECORATION_LAYER_ID,
  DECORATION_DATA_ID,
  type EditFeature,
} from '../../../store/layerEditStore'
import { useMapStore, loadUserDecorations, getCurrentMapStorageKey } from '../../../store/mapStore'
import { useMapDataCacheStore } from '../../../store/mapDataCacheStore'
import { layerApi } from '../../../services/api'
import { projectGcj } from './baidu3dProjection'
import {
  cloneGeom,
  geomHit,
  geomInBox,
  primaryPoints,
  renderEditGeom,
  translateGeom,
  type Gcj,
  type Geom,
} from './baidu3dEditGeometry'
import type { Baidu3DOverlayHost } from './baidu3dOverlayHost'
import type { BaiduPointerInfo, BaiduPointerTool } from './baidu3dPointerHub'

export interface Baidu3DEditDeps {
  host: Baidu3DOverlayHost
  getEngine: () => any
  getLayerFiles: () => any[]
  onWorkspaceChanged?: () => void
  /** 手形工具激活时编辑会话不拦截指针事件（与 2D isPanToolActive 一致） */
  isHandToolActive?: () => boolean
}

function editIdOf(f: EditFeature): string { return String(f.properties._editId) }

interface DragState {
  kind: 'vertex' | 'feature'
  editId: string
  index: number
  startGcj: Gcj
  original: Geom
  preview: Geom
}

export class Baidu3DEditSession implements BaiduPointerTool {
  private deps: Baidu3DEditDeps
  private activeId: string | null = null
  private loadingId: string | null = null
  private selectedEditId: string | null = null
  private shapeSelected = new Set<string>()
  private drawPoints: Gcj[] = []
  private hoverGcj: Gcj | null = null
  private drag: DragState | null = null
  private marqueeStart: Gcj | null = null
  private marqueeEnd: Gcj | null = null
  private unsub: () => void
  private boundKeyDown: (e: KeyboardEvent) => void

  constructor(deps: Baidu3DEditDeps) {
    this.deps = deps
    deps.host.addSource({ id: 'edit', render: () => this.renderOverlay() })
    this.boundKeyDown = (e) => this.onKeyDown(e)
    document.addEventListener('keydown', this.boundKeyDown)
    this.unsub = useLayerEditStore.subscribe(() => this.syncFromStore())
    this.syncFromStore()
  }

  getSelectedEditId(): string | null { return this.selectedEditId }
  getActiveId(): string | null { return this.activeId }

  /** 工作集全部要素（GCJ02，id 为 _editId），供圈选收集 */
  getWorkspaceFeatures(): Array<{ id: string; geometry: any; properties: Record<string, unknown> }> {
    if (!this.activeId) return []
    const ws = useLayerEditStore.getState().getWorkspace(this.activeId)
    const out: Array<{ id: string; geometry: any; properties: Record<string, unknown> }> = []
    for (const feat of (ws?.features ?? []) as EditFeature[]) {
      if (!feat?.geometry) continue
      out.push({
        id: editIdOf(feat),
        geometry: feat.geometry,
        properties: (feat.properties ?? {}) as Record<string, unknown>,
      })
    }
    return out
  }

  /** 外部圈选写入编辑态多选集合（橙色描边高亮，Delete 可删） */
  setShapeSelection(ids: Set<string> | null): void {
    this.shapeSelected = new Set(ids ?? [])
    this.draw()
  }

  clearSelection(): void {
    this.shapeSelected.clear()
    this.selectedEditId = null
    this.draw()
    this.deps.onWorkspaceChanged?.()
  }

  // ===== store 同步与工作集播种 =====
  private syncFromStore(): void {
    const store = useLayerEditStore.getState()
    const id = store.editableLayerId
    const idChanged = id !== this.activeId
    this.activeId = id
    if (idChanged) {
      this.selectedEditId = null
      this.shapeSelected.clear()
      this.drawPoints = []
      this.hoverGcj = null
      this.drag = null
    }
    if (id && !store.getWorkspace(id) && this.loadingId !== id) {
      void this.ensureWorkspace(id)
    }
    this.draw()
    this.deps.onWorkspaceChanged?.()
  }

  private async ensureWorkspace(layerId: string): Promise<void> {
    this.loadingId = layerId
    try {
      if (useLayerEditStore.getState().editableLayerId !== layerId) return
      if (layerId === DECORATION_LAYER_ID) {
        let feats = (useMapStore.getState() as any).decorationFeatures ?? []
        if (feats.length === 0) {
          feats = await loadUserDecorations(getCurrentMapStorageKey())
          if (feats.length > 0) useMapStore.setState({ decorationFeatures: feats } as any)
        }
        useLayerEditStore.getState().seedWorkspace(DECORATION_LAYER_ID, DECORATION_DATA_ID, 'mixed', feats)
        return
      }
      const lf = this.deps.getLayerFiles().find((f) => f.id === layerId)
      if (!lf || (lf.sourceType && lf.sourceType !== 'mapinfo')) return
      const geomType = ['point', 'line', 'polygon', 'mixed'].includes(lf.type) ? lf.type : 'mixed'
      const cached = useMapDataCacheStore.getState().layers[layerId]
      let geojson: any = cached?.geojson
      let version: string | null = cached?.version ?? null
      if (!geojson) {
        const { data, version: v } = await layerApi.getLayerDataWithVersion(lf.dataId, layerId)
        geojson = data
        version = v
        if (geojson) useMapDataCacheStore.getState().cacheLayerGeoJSON(layerId, geojson, v)
      }
      if (useLayerEditStore.getState().editableLayerId !== layerId) return
      const features = (geojson?.features || []).map((f: any) => ({ ...f }))
      useLayerEditStore.getState().beginEdit(
        layerId, lf.dataId, geomType as any, features, { version })
    } catch (e) {
      console.warn('[Baidu3DEdit] ensureWorkspace failed', layerId, e)
    } finally {
      this.loadingId = null
    }
  }

  // ===== 键盘 =====
  private onKeyDown(e: KeyboardEvent): void {
    if (!this.activeId) return
    const tag = (e.target as HTMLElement)?.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
    const store = useLayerEditStore.getState()
    const t = store.drawTool
    if (t !== 'none') {
      if (e.key === 'Escape') {
        e.preventDefault()
        this.drawPoints = []
        this.hoverGcj = null
        this.draw()
        return
      }
      if (t === 'line' || t === 'polygon') {
        if (e.key === 'Enter') { e.preventDefault(); this.finishDrawing() }
        else if (e.key === 'Backspace' && this.drawPoints.length > 0) {
          e.preventDefault()
          this.drawPoints.pop()
          this.draw()
        }
      }
      return
    }
    if (e.key === 'Escape') {
      this.selectedEditId = null
      this.draw()
      return
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (this.shapeSelected.size > 0) {
        e.preventDefault()
        store.deleteFeatures(this.activeId, Array.from(this.shapeSelected))
        this.shapeSelected.clear()
        this.draw()
        return
      }
      if (this.selectedEditId) {
        e.preventDefault()
        store.deleteFeature(this.activeId, this.selectedEditId)
        this.selectedEditId = null
        this.draw()
      }
    }
  }

  private finishDrawing(): void {
    const tool = useLayerEditStore.getState().drawTool as 'line' | 'polygon'
    if (!this.activeId) return
    if (this.drawPoints.length >= 2) {
      const coords = tool === 'line'
        ? this.drawPoints
        : [[...this.drawPoints, this.drawPoints[0]]]
      useLayerEditStore.getState().addFeature(this.activeId, {
        type: tool === 'line' ? 'LineString' : 'Polygon',
        coordinates: coords,
      } as any)
    }
    this.drawPoints = []
    this.hoverGcj = null
    useLayerEditStore.getState().setDrawTool('none')
    this.draw()
  }

  // ===== 命中检测 =====
  private workspaceFeatures(): EditFeature[] {
    if (!this.activeId) return []
    return useLayerEditStore.getState().getWorkspace(this.activeId)?.features ?? []
  }

  private hitVertexHandle(x: number, y: number): { editId: string; index: number; geom: Geom } | null {
    if (!this.selectedEditId || !this.activeId) return null
    if (useLayerEditStore.getState().drawTool !== 'none') return null
    const feat = this.workspaceFeatures().find((f) => editIdOf(f) === this.selectedEditId)
    if (!feat) return null
    const geom = feat.geometry as Geom
    const engine = this.deps.getEngine()
    if (!engine) return null
    const pts = primaryPoints(geom)
    for (let i = 0; i < pts.length; i++) {
      const p = projectGcj(engine, pts[i][0], pts[i][1])
      if (p && Math.hypot(x - p.x, y - p.y) <= 9) {
        return { editId: this.selectedEditId, index: i, geom }
      }
    }
    return null
  }

  private hitFeature(x: number, y: number): { editId: string; geom: Geom } | null {
    const engine = this.deps.getEngine()
    if (!engine) return null
    const feats = this.workspaceFeatures()
    for (let i = feats.length - 1; i >= 0; i--) {
      const feat = feats[i]
      if (feat.geometry && geomHit(feat.geometry as Geom, x, y, engine)) {
        return { editId: editIdOf(feat), geom: feat.geometry as Geom }
      }
    }
    return null
  }

  // ===== 指针交互 =====
  isActive(): boolean { return !!this.activeId && !this.deps.isHandToolActive?.() }

  onPointerDown(info: BaiduPointerInfo): boolean {
    if (!this.activeId) return false
    const store = useLayerEditStore.getState()
    if (store.drawTool !== 'none') return true
    if (store.selectMode) {
      if (!info.gcj) return true
      this.marqueeStart = info.gcj
      this.marqueeEnd = info.gcj
      this.draw()
      return true
    }
    if (!info.gcj) return false
    const handle = this.hitVertexHandle(info.x, info.y)
    if (handle) {
      const original = cloneGeom(handle.geom)
      this.drag = { kind: 'vertex', editId: handle.editId, index: handle.index, startGcj: info.gcj, original, preview: original }
      return true
    }
    const feat = this.hitFeature(info.x, info.y)
    if (feat) {
      const original = cloneGeom(feat.geom)
      this.drag = { kind: 'feature', editId: feat.editId, index: -1, startGcj: info.gcj, original, preview: original }
      return true
    }
    return false
  }

  onPointerMove(info: BaiduPointerInfo): void {
    const store = useLayerEditStore.getState()
    if ((store.drawTool === 'line' || store.drawTool === 'polygon') && info.gcj) {
      this.hoverGcj = info.gcj
      this.draw()
      return
    }
    if (this.marqueeStart && info.gcj) {
      this.marqueeEnd = info.gcj
      this.draw()
      return
    }
    if (this.drag && info.gcj) {
      this.updateDragPreview(info.gcj)
      this.draw()
    }
  }

  private updateDragPreview(gcj: Gcj): void {
    const drag = this.drag
    if (!drag) return
    if (drag.kind === 'vertex') {
      const next = cloneGeom(drag.original)
      if (next.type === 'Point') next.coordinates = gcj
      else if (next.type === 'LineString') next.coordinates[drag.index] = gcj
      else if (next.type === 'Polygon') next.coordinates[0][drag.index] = gcj
      drag.preview = next
    } else {
      const dx = gcj[0] - drag.startGcj[0]
      const dy = gcj[1] - drag.startGcj[1]
      drag.preview = translateGeom(drag.original, dx, dy)
    }
  }

  onPointerUp(_info: BaiduPointerInfo, moved: boolean): void {
    const store = useLayerEditStore.getState()
    if (this.marqueeStart) {
      if (moved && this.marqueeEnd && this.activeId) {
        const a = this.marqueeStart
        const b = this.marqueeEnd
        const west = Math.min(a[0], b[0]), east = Math.max(a[0], b[0])
        const south = Math.min(a[1], b[1]), north = Math.max(a[1], b[1])
        for (const feat of this.workspaceFeatures()) {
          const editId = editIdOf(feat)
          if (feat.geometry && geomInBox(feat.geometry as Geom, west, south, east, north)) {
            this.shapeSelected.add(editId)
          }
        }
        this.deps.onWorkspaceChanged?.()
      }
      this.marqueeStart = null
      this.marqueeEnd = null
      this.draw()
      return
    }
    if (this.drag) {
      const drag = this.drag
      this.drag = null
      if (moved && this.activeId) {
        store.updateFeatureGeometry(this.activeId, drag.editId, drag.preview as any)
      }
      this.draw()
    }
  }

  onClick(info: BaiduPointerInfo): boolean {
    if (!this.activeId) return false
    const store = useLayerEditStore.getState()
    if (store.drawTool === 'point') {
      if (info.gcj) store.addFeature(this.activeId, { type: 'Point', coordinates: info.gcj } as any)
      return true
    }
    if (store.drawTool === 'line' || store.drawTool === 'polygon') {
      if (info.gcj) {
        this.drawPoints.push(info.gcj)
        this.hoverGcj = info.gcj
        this.draw()
      }
      return true
    }
    if (store.selectMode) {
      const feat = this.hitFeature(info.x, info.y)
      if (feat) {
        if (this.shapeSelected.has(feat.editId)) this.shapeSelected.delete(feat.editId)
        else this.shapeSelected.add(feat.editId)
        this.draw()
        this.deps.onWorkspaceChanged?.()
      }
      return true
    }
    const feat = this.hitFeature(info.x, info.y)
    this.selectedEditId = feat?.editId ?? null
    this.draw()
    return false
  }

  onDblClick(_info: BaiduPointerInfo): boolean {
    const store = useLayerEditStore.getState()
    if (store.drawTool === 'line' || store.drawTool === 'polygon') {
      this.finishDrawing()
      return true
    }
    return false
  }

  // ===== 渲染 =====
  private draw(): void {
    this.deps.host.drawNow()
  }

  private renderOverlay(): string {
    const engine = this.deps.getEngine()
    if (!engine || !this.activeId) return ''
    const store = useLayerEditStore.getState()
    const ws = store.getWorkspace(this.activeId)
    if (!ws) return ''
    const drawTool = store.drawTool
    const parts: string[] = []
    for (const feat of ws.features as EditFeature[]) {
      const editId = editIdOf(feat)
      const isShapeSel = this.shapeSelected.has(editId)
      const isSelected = this.selectedEditId === editId
      const faded = drawTool !== 'none' && !isShapeSel
      const stroke = isShapeSel ? '#f97316' : isSelected ? '#ef4444' : '#3b82f6'
      const geom = this.drag && this.drag.editId === editId ? this.drag.preview : (feat.geometry as Geom)
      parts.push(renderEditGeom(engine, geom, stroke, faded))
    }
    // 顶点把手
    if (this.selectedEditId && drawTool === 'none') {
      const feat = (ws.features as EditFeature[]).find((f) => editIdOf(f) === this.selectedEditId)
      if (feat?.geometry) {
        for (const p of primaryPoints(feat.geometry as Geom)) {
          const sp = projectGcj(engine, p[0], p[1])
          if (sp) parts.push(`<circle cx="${sp.x.toFixed(1)}" cy="${sp.y.toFixed(1)}" r="5" fill="#ffffff" stroke="#f97316" stroke-width="2"/>`)
        }
      }
    }
    // 绘制预览
    parts.push(this.renderDrawPreview(engine, drawTool))
    // 框选预览
    if (this.marqueeStart && this.marqueeEnd) {
      const p1 = projectGcj(engine, this.marqueeStart[0], this.marqueeStart[1])
      const p2 = projectGcj(engine, this.marqueeEnd[0], this.marqueeEnd[1])
      if (p1 && p2) {
        const x = Math.min(p1.x, p2.x), y = Math.min(p1.y, p2.y)
        parts.push(`<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${Math.abs(p2.x - p1.x).toFixed(1)}" height="${Math.abs(p2.y - p1.y).toFixed(1)}" fill="rgba(34,197,94,0.1)" stroke="#22c55e" stroke-width="2" stroke-dasharray="4,4"/>`)
      }
    }
    return parts.join('')
  }

  private renderDrawPreview(engine: any, drawTool: string): string {
    if (drawTool !== 'line' && drawTool !== 'polygon') return ''
    const pts: Gcj[] = this.hoverGcj ? [...this.drawPoints, this.hoverGcj] : [...this.drawPoints]
    if (pts.length === 0) return ''
    const projected = pts.map((p) => projectGcj(engine, p[0], p[1]))
      .filter((p): p is { x: number; y: number } => !!p)
    if (projected.length === 0) return ''
    const points = projected.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
    const parts: string[] = []
    if (drawTool === 'polygon' && projected.length >= 3) {
      parts.push(`<polygon points="${points}" fill="#22c55e" fill-opacity="0.25" stroke="#22c55e" stroke-width="2"/>`)
    } else if (projected.length >= 2) {
      parts.push(`<polyline points="${points}" fill="none" stroke="#22c55e" stroke-width="3"/>`)
    }
    for (const p of projected) {
      parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="#22c55e"/>`)
    }
    return parts.join('')
  }

  destroy(): void {
    this.unsub()
    document.removeEventListener('keydown', this.boundKeyDown)
    this.deps.host.removeSource('edit')
  }
}
