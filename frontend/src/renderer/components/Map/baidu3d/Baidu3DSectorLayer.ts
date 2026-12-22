/**
 * 百度 3D 扇区图层（LTE / NR）——用 mapv-three 的 Polygon / Polyline 渲染。
 *
 * 复用 Cesium 侧的纯样式与几何口径（resolveSectorStyle / resolvePlanningStyle /
 * sectorRing / sectorRadius），坐标从显示链路 GCJ02 转到百度底图的 BD-09。
 *
 * 性能与层级：
 * - 视口剔除（按当前地图视野 BD-09 包围盒 + 外扩），只构建可见扇区，低 zoom 再按步长降采样
 * - 重建由宿主在相机停下后节流触发，几何按「配置 + LOD + 视野量化键」缓存
 * - 填充/描边关闭深度测试并抬高 renderOrder，避免被百度 3D 建筑遮挡
 */
import { getCellCoverStyle } from '../../../config/sector-config'
import type { RenderSectorData } from '../../../services/mapDataService'
import { gcj02ToBd09 } from '../../../utils/coordinate'
import { getSectorPCI, resolveSectorStyle, type SectorStyleContext } from '../cesium/cesiumSectorStyle'
import { resolvePlanningStyle, type PlanningHighlight } from '../cesium/cesiumHighlight'
import {
  MAX_RENDER_SECTORS,
  arcPointsCount,
  circlePointsCount,
  sameSelection,
  sectorRadius,
  sectorRing,
} from '../cesium/CesiumSectorLayer'
import { computeThematicStats, type ThematicStats } from '../../../utils/thematicStats'
import type { LabelSettings } from '../LabelSettingsModal'
import type { LabelCandidateBase } from '../labelLayoutCore'

const STROKE_MIN_ZOOM = 12
/** 百度 3D 单次重建的扇区上限（比 Cesium 更低，保证拖动/缩放流畅） */
const MAX_BAIDU_SECTORS = 1200
/** 弧/圆采样数上限：3D 扇区固定 55m，过大采样只增顶点数不增观感 */
const MAX_ARC_SEGMENTS = 18
const MAX_CIRCLE_SEGMENTS = 24
const VIEW_PADDING_RATIO = 0.08

/** 配置对象内容比较（避免相机轮询重复推送未变化的配置触发重建） */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  try { return JSON.stringify(a) === JSON.stringify(b) } catch { return false }
}

function sameHighlight(a: PlanningHighlight, b: PlanningHighlight): boolean {
  if (a === b) return true
  const pci = (x: PlanningHighlight['pci']) => x ? `${x.selectedId}|${x.relatedIds.join(',')}` : ''
  const tac = (x: PlanningHighlight['tac']) => x ? JSON.stringify(x) : ''
  const neighbor = (x: PlanningHighlight['neighbor']) => x
    ? `${x.sourceSectorId}|${x.sourceColor}|${x.targetColor}|${[...x.targetSectorIds].sort().join(',')}`
    : ''
  return pci(a.pci) === pci(b.pci) && tac(a.tac) === tac(b.tac) && neighbor(a.neighbor) === neighbor(b.neighbor)
}

export interface BaiduViewBounds {
  west: number
  south: number
  east: number
  north: number
}

export interface BaiduSectorView {
  zoom: number
  centerLat: number
  centerLng: number
  /** 当前视口地理包围盒（BD-09，经纬度），来源 engine.map.getBounds() */
  bounds?: BaiduViewBounds
}

/** 从 mapv-three 事件对象里取要素属性（兼容 entity.value.attributes / entity.pairs 等形态） */
export function readEventAttr(event: any, key: string): unknown {
  const entity = event?.entity
  const candidates = [
    entity?.value?.attributes,
    entity?.attributes,
    entity?.pairs,
    entity?.value?.properties,
    entity?.properties,
    event?.attributes,
  ]
  for (const c of candidates) {
    if (c && c[key] !== undefined) return c[key]
  }
  return undefined
}

/** 从事件对象里取屏幕像素坐标 { x, y } */
export function readEventPixel(event: any): { x: number; y: number } {
  const p = event?.pixel ?? event?.position
  if (Array.isArray(p)) return { x: Number(p[0]) || 0, y: Number(p[1]) || 0 }
  if (p && typeof p === 'object') return { x: Number(p.x) || 0, y: Number(p.y) || 0 }
  return { x: 0, y: 0 }
}


function pointInPolygonGcj(lng: number, lat: number, ring: Array<[number, number]>): boolean {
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

/** 视口变化量化键：只让"真正改变可见扇区集合"的视野变化触发重建 */
export function sectorViewKey(view: BaiduSectorView): string {
  const z = Math.round(view.zoom * 2)
  const b = view.bounds
  if (b) return `${z}|${b.west.toFixed(4)}|${b.south.toFixed(4)}|${b.east.toFixed(4)}|${b.north.toFixed(4)}`
  return `${z}|c${view.centerLat.toFixed(2)}|${view.centerLng.toFixed(2)}`
}

export class Baidu3DSectorLayer {
  private mod: any
  private engine: any
  private fillLayer: any = null
  private outlineLayer: any = null
  private allSectors: RenderSectorData[] = []
  private visible = true
  private styleCtx: SectorStyleContext = {}
  private highlight: PlanningHighlight = {}
  private renderMode = 'default'
  private whitelist: Set<string> | null = null
  private selectionIds: Set<string> | null = null
  private hiddenFrequencies = new Set<number>()
  private dataVersion = 0
  private configVersion = 0
  private lastKey = ''
  private destroyed = false
  private onClick: (sector: RenderSectorData, pixel: { x: number; y: number }) => void

  constructor(
    mod: any, engine: any,
    onClick: (sector: RenderSectorData, pixel: { x: number; y: number }) => void,
  ) {
    this.mod = mod
    this.engine = engine
    this.onClick = onClick
    // depthTest:false + 高 renderOrder：覆盖在 3D 建筑之上（扇区是业务图形，不应被楼块遮挡）
    this.fillLayer = engine.add(new mod.Polygon({
      vertexColors: true,
      transparent: true,
      opacity: 0.85,
      zOffset: 2,
      depthTest: false,
      depthWrite: false,
      renderOrder: 100,
    }))
    this.outlineLayer = engine.add(new mod.Polyline({
      vertexColors: true,
      lineWidth: 2,
      height: 3,
      transparent: true,
      opacity: 1,
      depthTest: false,
      depthWrite: false,
    }))
    // Polyline 代理构造器把 renderOrder 设在 Group 上无效，渲染排序取内部 _object
    try {
      if (this.outlineLayer?._object) this.outlineLayer._object.renderOrder = 101
    } catch { /* ignore */ }
    const onEvent = (event: any) => {
      if (this.destroyed) return
      const id = readEventAttr(event, 'sectorId')
      if (id === undefined || id === null) return
      event?.stopPropagation?.()
      const sector = this.allSectors.find((s) => String(s.id) === String(id))
      if (sector) this.onClick(sector, readEventPixel(event))
    }
    this.fillLayer.addEventListener('click', onEvent)
    this.outlineLayer.addEventListener('click', onEvent)
  }

  setRenderData(sectors: RenderSectorData[]): void {
    this.allSectors = sectors
    this.dataVersion += 1
  }

  getAllSectors(): RenderSectorData[] {
    return this.allSectors
  }

  getThematicStats(): ThematicStats | null {
    return computeThematicStats(
      this.styleCtx.thematic, this.allSectors as unknown as Array<Record<string, any>>)
  }

  isVisible(): boolean { return this.visible }
  setVisible(visible: boolean): void {
    if (this.visible === visible) return
    this.visible = visible
    this.configVersion += 1
  }

  setStyleContext(ctx: SectorStyleContext): void {
    if (sameJson(this.styleCtx, ctx)) return
    this.styleCtx = ctx
    this.configVersion += 1
  }
  setHighlight(hl: PlanningHighlight): void {
    if (sameHighlight(this.highlight, hl)) return
    this.highlight = hl
    this.configVersion += 1
  }
  setRenderMode(mode: string): void {
    if (this.renderMode === mode) return
    this.renderMode = mode
    this.configVersion += 1
  }
  setWhitelist(whitelist: Set<string> | null): void {
    if (sameSelection(this.whitelist, whitelist)) return
    this.whitelist = whitelist
    this.configVersion += 1
  }
  setSelectionIds(ids: Set<string> | null): void {
    if (sameSelection(this.selectionIds, ids)) return
    this.selectionIds = ids
    this.configVersion += 1
  }
  refresh(): void { this.configVersion += 1 }

  /** 频点勾选过滤：仅显式 visible=false 的频点隐藏（与 2D 口径一致，未登记频点放行） */
  setVisibleFrequencies(list: Array<{ frequency?: number; visible?: boolean }> | null | undefined): void {
    const next = new Set<number>()
    for (const it of list ?? []) {
      if (!it) continue
      const f = Number(it.frequency)
      if (Number.isFinite(f) && it.visible === false) next.add(f)
    }
    if (next.size === this.hiddenFrequencies.size) {
      let same = true
      for (const f of next) if (!this.hiddenFrequencies.has(f)) { same = false; break }
      if (same) return
    }
    this.hiddenFrequencies = next
    this.configVersion += 1
  }

  private isSelected(sector: RenderSectorData): boolean {
    if (!this.selectionIds) return false
    const id = String(sector.id)
    const composite = sector.siteId && sector.sectorId ? `${sector.siteId}_${sector.sectorId}` : null
    return this.selectionIds.has(id)
      || (!!composite && this.selectionIds.has(composite))
      || (!!sector.name && this.selectionIds.has(sector.name))
  }

  /** 视口内扇区（可选白名单 + 低 zoom 降采样 + 距中心近者优先截断） */
  private pickSectors(view: BaiduSectorView, limit: number): RenderSectorData[] {
    let list = this.whitelist
      ? this.allSectors.filter((s) => this.whitelist!.has(String(s.id)))
      : this.allSectors.slice()

    if (this.hiddenFrequencies.size > 0) {
      list = list.filter((s) => {
        const raw = Number(s.frequency)
        if (!Number.isFinite(raw) || raw <= 0) return true
        return !this.hiddenFrequencies.has(raw)
      })
    }

    const b = view.bounds
    if (b) {
      const padX = (b.east - b.west) * VIEW_PADDING_RATIO
      const padY = (b.north - b.south) * VIEW_PADDING_RATIO
      const west = Math.min(b.west, b.east) - padX
      const east = Math.max(b.west, b.east) + padX
      const south = Math.min(b.south, b.north) - padY
      const north = Math.max(b.south, b.north) + padY
      list = list.filter((s) => {
        if (!Number.isFinite(s.displayLng) || !Number.isFinite(s.displayLat)) return false
        const [bdLng, bdLat] = gcj02ToBd09(s.displayLng, s.displayLat)
        return bdLng >= west && bdLng <= east && bdLat >= south && bdLat <= north
      })
    }

    const step = view.zoom < 10 ? 4 : view.zoom < 12 ? 2 : 1
    if (step > 1) list = list.filter((_, i) => i % step === 0)

    if (list.length > limit) {
      const dist2 = (s: RenderSectorData) =>
        (s.displayLat - view.centerLat) ** 2 + (s.displayLng - view.centerLng) ** 2
      list = list
        .map((s) => ({ s, d: dist2(s) }))
        .sort((a, b2) => a.d - b2.d)
        .slice(0, limit)
        .map((x) => x.s)
    }
    // 选中的扇区（搜索定位/圈选）即使频点被过滤或不在视野内也要保留，保证红框可见
    if (this.selectionIds && this.selectionIds.size > 0) {
      const included = new Set(list.map((s) => String(s.id)))
      for (const s of this.allSectors) {
        if (!included.has(String(s.id)) && this.isSelected(s)) list = [s, ...list]
      }
    }
    return list
  }

  /** 手形工具重叠拾取：返回在指定 GCJ02 经纬度处命中的全部可见扇区（按渲染过滤口径） */
  getSectorsAtGcj(
    lngGcj: number, latGcj: number, view?: BaiduSectorView | null,
  ): RenderSectorData[] {
    if (!this.visible) return []
    const latFilter = 0.002 // ≈ 220m 粗筛
    const lngFilter = latFilter / Math.max(0.2, Math.cos((latGcj * Math.PI) / 180))
    const list = view ? this.pickSectors(view, 3000) : this.allSectors
    const out: RenderSectorData[] = []
    for (const sector of list) {
      if (!Number.isFinite(sector.displayLat) || !Number.isFinite(sector.displayLng)) continue
      if (Math.abs(sector.displayLat - latGcj) > latFilter) continue
      if (Math.abs(sector.displayLng - lngGcj) > lngFilter) continue
      const cover = getCellCoverStyle(sector.cell_cover_type, sector.networkType)
      const radius = sectorRadius(sector, false)
      const segments = cover.isCircular ? 24 : 20
      const ring = sectorRing(sector, radius, segments, {
        lat: sector.displayLat, lng: sector.displayLng,
      })
      // ring 为 [lat,lng]；转 [lng,lat] 做射线法判定
      const pts = ring.map(([lat, lng]) => [lng, lat] as [number, number])
      if (pointInPolygonGcj(lngGcj, latGcj, pts)) out.push(sector)
    }
    return out
  }

  /** 扇区标签候选（BD-09 坐标；视口/频点/白名单过滤与渲染同口径） */
  labelCandidates(view: BaiduSectorView, settings: LabelSettings | null): LabelCandidateBase[] {
    if (!this.visible || !settings) return []
    const ls = settings
    const out: LabelCandidateBase[] = []
    const sectors = this.pickSectors(view, 3000)
    for (const sector of sectors) {
      const text = this.labelText(sector, ls)
      if (!text) continue
      if (!Number.isFinite(sector.displayLng) || !Number.isFinite(sector.displayLat)) continue
      const [bdLng, bdLat] = gcj02ToBd09(sector.displayLng, sector.displayLat)
      out.push({
        id: String(sector.id),
        lat: bdLat,
        lng: bdLng,
        text,
        fontSize: ls.fontSize || 12,
        fontFamily: ls.fontFamily,
        bold: ls.bold,
        italic: ls.italic,
        shadow: ls.shadow,
        background: ls.background,
        backgroundColor: ls.backgroundColor,
        color: ls.color || '#000000',
        priority: this.isSelected(sector) ? 10 : 0,
      })
    }
    return out
  }

  private labelText(sector: RenderSectorData, settings: LabelSettings): string {
    if (this.renderMode === 'pci-planning') {
      return `${sector.name || ''} (PCI: ${getSectorPCI(sector) ?? '-'})`
    }
    const field = settings.content || 'name'
    const value = (sector as unknown as Record<string, unknown>)[field]
    return value === undefined || value === null ? '' : String(value)
  }

  update(view: BaiduSectorView): void {
    if (this.destroyed || !this.fillLayer || !this.outlineLayer) return
    const pciPlanning = this.renderMode === 'pci-planning'
    const baseArcSeg = Math.min(arcPointsCount(view.zoom, pciPlanning), MAX_ARC_SEGMENTS)
    const baseCircleSeg = Math.min(circlePointsCount(view.zoom, pciPlanning), MAX_CIRCLE_SEGMENTS)
    const showStroke = view.zoom >= STROKE_MIN_ZOOM
    const key = `${this.configVersion}|${this.dataVersion}|${baseArcSeg}|${baseCircleSeg}|${showStroke}|${sectorViewKey(view)}`
    if (key === this.lastKey) return
    this.lastKey = key

    if (!this.visible) {
      this.fillLayer.visible = false
      this.outlineLayer.visible = false
      this.engine.requestRender()
      return
    }

    const sectors = this.pickSectors(view, Math.min(MAX_RENDER_SECTORS, MAX_BAIDU_SECTORS))
    // 扇区数量越多越降采样/省描边：优先保证拖动缩放流畅（用户允许降低渲染质量）
    const count = sectors.length
    let arcSeg = baseArcSeg
    let circleSeg = baseCircleSeg
    let denseOutlines = false
    if (count > 700) {
      arcSeg = Math.min(arcSeg, 6)
      circleSeg = Math.min(circleSeg, 8)
      denseOutlines = true
    } else if (count > 350) {
      arcSeg = Math.min(arcSeg, 8)
      circleSeg = Math.min(circleSeg, 10)
    } else if (count > 150) {
      arcSeg = Math.min(arcSeg, 12)
      circleSeg = Math.min(circleSeg, 16)
    }
    const fills: any[] = []
    const outlines: any[] = []
    let maxFillOpacity = 0
    let maxStrokeWidth = 1

    for (const sector of sectors) {
      const cover = getCellCoverStyle(sector.cell_cover_type, sector.networkType)
      const selected = this.isSelected(sector)
      const nh = this.highlight.neighbor
      const magnify = !!nh && this.renderMode === 'neighbor-planning' && (
        String(sector.id) === String(nh.sourceSectorId)
        || nh.targetSectorIds.has(String(sector.id)))
      const radius = sectorRadius(sector, magnify)
      const segments = cover.isCircular ? circleSeg : arcSeg
      const ring = sectorRing(sector, radius, segments, {
        lat: sector.displayLat, lng: sector.displayLng,
      })
      const ringBd = ring.map(([lat, lng]) => {
        const [bdLng, bdLat] = gcj02ToBd09(lng, lat)
        return [bdLng, bdLat]
      })
      const style = resolvePlanningStyle(sector, this.renderMode, this.highlight)
        ?? resolveSectorStyle(sector, this.styleCtx)
      const strokeColor = selected ? '#ef4444' : style.strokeColor
      maxFillOpacity = Math.max(maxFillOpacity, style.fillOpacity)
      // 描边线宽是整层共享属性：选中态不得拉高全局线宽，否则所有扇区边框都会变粗。
      // 选中高亮靠描边颜色 + 独立 SVG 红框覆盖层表达，不依赖加粗线宽。
      maxStrokeWidth = Math.max(maxStrokeWidth, style.strokeWidth)

      fills.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: [ringBd] },
        properties: { color: style.fillColor, sectorId: String(sector.id) },
      })
      if (selected || (showStroke && !denseOutlines)) {
        outlines.push({
          type: 'Feature',
          geometry: { type: 'LineString', coordinates: ringBd },
          properties: { color: strokeColor, sectorId: String(sector.id) },
        })
      }
    }

    const setSource = (layer: any, features: any[]) => {
      const source = this.mod.GeoJSONDataSource.fromGeoJSON({
        type: 'FeatureCollection',
        features,
      })
      source.defineAttribute('color')
      layer.dataSource = source
    }
    setSource(this.fillLayer, fills)
    setSource(this.outlineLayer, outlines)
    this.fillLayer.visible = fills.length > 0
    this.outlineLayer.visible = outlines.length > 0
    const fillOpacity = Math.max(0.05, Math.min(1, maxFillOpacity || 0.85))
    try { this.fillLayer.opacity = fillOpacity } catch { /* ignore */ }
    // 不透明扇区走不透明渲染队列（免混合、免透明排序），大量扇区时显著提升帧率
    try { this.fillLayer.transparent = fillOpacity < 0.999 } catch { /* ignore */ }
    try { this.outlineLayer.transparent = false } catch { /* ignore */ }
    try { this.outlineLayer.lineWidth = Math.max(1, Math.min(5, maxStrokeWidth)) } catch { /* ignore */ }
    this.engine.requestRender()
  }

  destroy(): void {
    this.destroyed = true
    try { if (this.fillLayer) this.engine.remove(this.fillLayer) } catch { /* ignore */ }
    try { if (this.outlineLayer) this.engine.remove(this.outlineLayer) } catch { /* ignore */ }
    this.fillLayer = null
    this.outlineLayer = null
  }
}
