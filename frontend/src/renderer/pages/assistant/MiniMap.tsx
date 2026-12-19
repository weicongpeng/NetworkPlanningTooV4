/**
 * 诊断报告内嵌迷你地图：诊断小区 + 周边 4G/5G 扇区分布。
 *
 * 数据来自 /assistant/map/nearby（后端按逻辑小区去重，含 PCI/TAC/频点/方位角）。
 * 底图为高德 GCJ02 瓦片，后端工参是 WGS84，渲染前用 wgs84ToGcj02 纠偏。
 * 用原生 Leaflet 命令式绘制（扇区多、配色模式会切换），避免 react-leaflet 频繁重挂载。
 *
 * 标签可勾选小区名 / 频点 / PCI，每个扇区一条标签、多字段横向拼接
 * （如「小区名 PCI 986」）；屏幕像素空间做贪心碰撞检测防重叠
 * （目标小区常显，其余按距离优先，重叠即隐藏；缩放/平移后防抖重算）。
 * 可手动切换配色模式（制式 / 模3 / 模30）、卫星图/普通地图、全屏展示。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { assistantApi, type MapSector, type NearbyMapResponse } from '../../services/api'
import { wgs84ToGcj02 } from '../../utils/coordinate'
import { buildPciModPalette, getPciModColor, type PciMod } from '../../utils/pciModColor'

export function filterSectorsByNetwork<T extends { network_type?: string | null }>(
  sectors: T[], types: Record<string, boolean>): T[] {
  return sectors.filter(s => types[s.network_type || ''] !== false)
}

type ColorMode = 'net' | 'mod3' | 'mod30'
type MapStyle = 'normal' | 'satellite'

const TILE_URL =
  'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}'
const TILE_SATELLITE_URL =
  'https://webst0{s}.is.autonavi.com/appmaptile?style=6&x={x}&y={y}&z={z}'
const NET_COLORS: Record<string, string> = { NR: '#2563eb', LTE: '#16a34a' }
const TARGET_COLOR = '#dc2626'
export const MINI_MAP_RADIUS_OPTIONS = [0.5, 1, 2, 3, 5, 10, 20]
const SECTOR_RADIUS_M = 70
const SECTOR_BEAMWIDTH_DEG = 35
const METERS_PER_LAT_DEG = 111319.9

/** 后端 WGS84 经纬度 → Leaflet(GCJ02) [lat, lng] */
function toLatLng(s: MapSector): [number, number] {
  return wgs84ToGcj02(Number(s.latitude), Number(s.longitude))
}

/** 方位角（正北 0° 顺时针）+ 距离（米）→ [lat, lng] */
function destination(lat: number, lng: number, azimuthDeg: number, distanceM: number): [number, number] {
  const az = (azimuthDeg * Math.PI) / 180
  return [
    lat + (distanceM * Math.cos(az)) / METERS_PER_LAT_DEG,
    lng + (distanceM * Math.sin(az)) / (METERS_PER_LAT_DEG * Math.cos((lat * Math.PI) / 180)),
  ]
}

/** 固定 35° 波瓣、70m 半径的扇区闭合环；室内（cover_type=4）按圆画、半径减半 */
function sectorRing(s: MapSector): [number, number][] {
  const [lat, lng] = toLatLng(s)
  const azimuth = s.azimuth === null || s.azimuth === undefined ? 0 : Number(s.azimuth)
  const isIndoor = s.cell_cover_type === 4
  const radius = isIndoor ? SECTOR_RADIUS_M / 2 : SECTOR_RADIUS_M
  if (isIndoor) {
    const ring: [number, number][] = [[lat, lng]]
    for (let i = 0; i <= 36; i++) ring.push(destination(lat, lng, i * 10, radius))
    ring.push([lat, lng])
    return ring
  }
  const start = azimuth - SECTOR_BEAMWIDTH_DEG / 2
  const end = azimuth + SECTOR_BEAMWIDTH_DEG / 2
  const segments = 8
  const ring: [number, number][] = [[lat, lng]]
  for (let i = 0; i <= segments; i++) {
    ring.push(destination(lat, lng, start + ((end - start) * i) / segments, radius))
  }
  ring.push([lat, lng])
  return ring
}

/** 标签落在扇区内部，避免同站多扇区锚点重合 */
function labelAnchor(s: MapSector): [number, number] {
  const [lat, lng] = toLatLng(s)
  if (s.cell_cover_type === 4) return [lat, lng]
  const azimuth = s.azimuth === null || s.azimuth === undefined ? 0 : Number(s.azimuth)
  return destination(lat, lng, azimuth, SECTOR_RADIUS_M * 0.6)
}

function fullTooltip(s: MapSector): string {
  const rows: string[] = [`<b>${s.cell_name}</b>`]
  if (s.network_type) rows.push(`制式：${s.network_type}`)
  if (s.site_name) rows.push(`站点：${s.site_name}`)
  if (s.frequency !== null && s.frequency !== undefined) rows.push(`频点：${s.frequency} MHz`)
  if (s.pci !== null && s.pci !== undefined) rows.push(`PCI：${s.pci}`)
  if (s.tac !== null && s.tac !== undefined) rows.push(`TAC：${s.tac}`)
  if (s.azimuth !== null && s.azimuth !== undefined) rows.push(`方位角：${s.azimuth}°`)
  rows.push(`距离：${(Number(s.distance_km) * 1000).toFixed(0)} m`)
  return rows.join('<br/>')
}

export interface MapViewState { center: [number, number]; zoom: number }

export function MiniMap({ cellName, initialView, onViewChange, initialNetworkTypes,
  onNetworkTypesChange, initialNearbyData, onNearbyData }: {
  cellName: string
  initialView?: MapViewState | null
  onViewChange?: (view: MapViewState) => void
  initialNetworkTypes?: Record<string, boolean> | null
  onNetworkTypesChange?: (types: Record<string, boolean>) => void
  /** 分享页用快照数据渲染，匿名访问无需 /assistant/map/nearby 鉴权 */
  initialNearbyData?: NearbyMapResponse | null
  onNearbyData?: (data: NearbyMapResponse) => void
}) {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const appliedInitialViewRef = useRef(false)
  const layerRef = useRef<L.LayerGroup | null>(null)
  const labelLayerRef = useRef<L.LayerGroup | null>(null)
  const normalTileRef = useRef<L.TileLayer | null>(null)
  const satTileRef = useRef<L.TileLayer | null>(null)

  const [sectors, setSectors] = useState<MapSector[]>([])
  const [networkTypes, setNetworkTypes] = useState<Record<string, boolean>>(
    initialNetworkTypes ?? { LTE: true, NR: true })
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [noData, setNoData] = useState(false)
  const [radius, setRadius] = useState(
    initialNearbyData?.radius_km && initialNearbyData.radius_km > 0
      ? initialNearbyData.radius_km : 1)
  const [colorMode, setColorMode] = useState<ColorMode>('net')
  const [mapStyle, setMapStyle] = useState<MapStyle>('normal')
  const [fullscreen, setFullscreen] = useState(false)
  // 标签字段开关：每个标签只显示单个字段的内容（小区名 / 频点 / PCI）
  const [labels, setLabels] = useState({ showName: true, showFreq: false, showPci: false })
  const visibleSectors = useMemo(
    () => filterSectorsByNetwork(sectors, networkTypes), [sectors, networkTypes])

  // 初始化地图（只一次）。地图在 <details> 折叠时容器尺寸为 0，
  // 用 ResizeObserver 在展开/尺寸变化时 invalidateSize，纠正瓦片与视野。
  useEffect(() => {
    const container = containerRef.current
    if (!container || mapRef.current) return
    const map = L.map(container, {
      center: [23.75, 114.7], zoom: 15, zoomControl: true, attributionControl: false,
      // 滚轮默认只滚动整页：光标经过报告内嵌地图时不应误缩放，点击地图后才接管滚轮
      scrollWheelZoom: false,
    })
    // 卫星层只创建不入图；切换时 addLayer/removeLayer，避免两层同时请求瓦片
    normalTileRef.current = L.tileLayer(TILE_URL, { subdomains: ['1', '2', '3', '4'] }).addTo(map)
    satTileRef.current = L.tileLayer(TILE_SATELLITE_URL, { subdomains: ['1', '2', '3', '4'] })
    layerRef.current = L.layerGroup().addTo(map)
    mapRef.current = map
    // 导出快照用：暴露地图实例与纠偏后的扇区几何，避免截图时反推 DOM 变换
    ;(container as any).__nptMapSnapshot = {
      map, sectors: [], targetColor: TARGET_COLOR, tileUrl: TILE_URL,
    }

    // 滚轮缩放需先点击地图激活；光标移出地图即失活，保证随后滚动页面不再缩放地图
    const onMapClick = () => map.scrollWheelZoom.enable()
    const onContainerLeave = () => map.scrollWheelZoom.disable()
    map.on('click', onMapClick)
    container.addEventListener('mouseleave', onContainerLeave)

    const ro = new ResizeObserver(() => {
      // 容器从 0 变为可见（details 展开）或窗口缩放时重算尺寸
      if (container.clientHeight > 0) {
        map.invalidateSize()
      }
    })
    ro.observe(container)

    // 全屏状态变化（用户按 Esc 退出等）同步到按钮图标
    const onFsChange = () => setFullscreen(!!document.fullscreenElement)
    document.addEventListener('fullscreenchange', onFsChange)
    const emitView = () => {
      if (!onViewChange) return
      const center = map.getCenter()
      onViewChange({ center: [center.lat, center.lng], zoom: map.getZoom() })
    }
    map.on('moveend zoomend', emitView)

    return () => {
      map.off('click', onMapClick)
      container.removeEventListener('mouseleave', onContainerLeave)
      map.off('moveend zoomend', emitView)
      ro.disconnect()
      document.removeEventListener('fullscreenchange', onFsChange)
      delete (container as any).__nptMapSnapshot
      map.remove()
      mapRef.current = null
      layerRef.current = null
      normalTileRef.current = null
      satTileRef.current = null
    }
  }, [])

  // 卫星图/普通地图切换：Leaflet 无 setVisible，用 addLayer/removeLayer 切瓦片
  useEffect(() => {
    const map = mapRef.current
    const normal = normalTileRef.current
    const sat = satTileRef.current
    if (!map || !normal || !sat) return
    if (mapStyle === 'normal') {
      if (map.hasLayer(sat)) map.removeLayer(sat)
      if (!map.hasLayer(normal)) map.addLayer(normal)
    } else {
      if (map.hasLayer(normal)) map.removeLayer(normal)
      if (!map.hasLayer(sat)) map.addLayer(sat)
    }
    const snapshot = (containerRef.current as any).__nptMapSnapshot
    if (snapshot) snapshot.tileUrl = mapStyle === 'normal' ? TILE_URL : TILE_SATELLITE_URL
  }, [mapStyle])

  // 全屏切换：作用于地图容器的外层包裹 div
  const toggleFullscreen = () => {
    const wrap = containerRef.current?.parentElement
    if (!wrap) return
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {})
    } else {
      wrap.requestFullscreen().catch(() => {})
    }
  }

  // 拉取数据（小区或半径变化）；分享页直接使用快照，避免匿名 401
  useEffect(() => {
    let alive = true
    setLoading(true); setFailed(false); setNoData(false)
    if (initialNearbyData) {
      const data = initialNearbyData
      if (!data.found || !data.sectors?.length) {
        setNoData(true); setSectors([])
      } else {
        setSectors(data.sectors)
      }
      setLoading(false)
      return () => { alive = false }
    }
    assistantApi.getNearbyMap(cellName, radius)
      .then((res) => {
        if (!alive) return
        if (!res.found || !res.sectors?.length) {
          setNoData(true); setSectors([])
        } else {
          setSectors(res.sectors)
        }
        onNearbyData?.(res)
      })
      .catch(() => { if (alive) setFailed(true) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [cellName, radius, initialNearbyData, onNearbyData])

  // 模值配色调色板（按出现的频点排序编号）
  const paletteInfo = useMemo(() => {
    if (colorMode === 'net') return null
    const mod: PciMod = colorMode === 'mod3' ? 3 : 30
    const freqs = Array.from(
      new Set(sectors.map((s) => s.frequency).filter((f): f is number => f !== null && f !== undefined)),
    ).sort((a, b) => a - b)
    const palette = buildPciModPalette(Math.max(freqs.length, 1), mod)
    return { mod, freqs, palette }
  }, [colorMode, sectors])

  const colorOf = useCallback((s: MapSector): string => {
    if (colorMode === 'net' || !paletteInfo) {
      return NET_COLORS[(s.network_type || '').toUpperCase()] || '#6b7280'
    }
    if (s.pci === null || s.pci === undefined || s.frequency === null || s.frequency === undefined) {
      return '#9ca3af'
    }
    const freqIndex = paletteInfo.freqs.indexOf(s.frequency)
    if (freqIndex < 0) return '#9ca3af'
    return getPciModColor(paletteInfo.palette, freqIndex, paletteInfo.mod, s.pci)
  }, [colorMode, paletteInfo])

  // 重绘图层
  useEffect(() => {
    const map = mapRef.current
    const group = layerRef.current
    if (!map || !group) return
    group.clearLayers()
    if (!visibleSectors.length) return

    const points: [number, number][] = []
    visibleSectors.forEach((s) => {
      const center = toLatLng(s)
      points.push(center)
      const color = colorOf(s)
      const isTarget = !!s.is_target

      L.polygon(sectorRing(s), {
        color, weight: 1, opacity: 0.8,
        fillColor: color, fillOpacity: isTarget ? 0.35 : 0.2,
      })
        .bindTooltip(fullTooltip(s), { direction: 'top', offset: [0, -6] })
        .addTo(group)
    })
    // 红圈最后绘制：否则后续扇区多边形会盖住它，放大后尤其明显
    visibleSectors.filter(s => s.is_target).forEach((s) => {
      L.circleMarker(toLatLng(s), {
        radius: 13, color: TARGET_COLOR, weight: 1.5, fill: false,
      }).addTo(group)
    })

    renderLabels(map, group, visibleSectors, colorOf, labels)

    const snapshot = (containerRef.current as any).__nptMapSnapshot
    if (snapshot) {
      snapshot.sectors = visibleSectors.map(s => ({
        ring: sectorRing(s), center: toLatLng(s), labelAnchor: labelAnchor(s),
        color: colorOf(s), isTarget: !!s.is_target, text: s.cell_name,
      }))
    }

    // 缩放/平移后像素位置变化，标签避让需重算（防抖，避免拖动过程频繁计算）
    let zoomTimer: ReturnType<typeof setTimeout> | null = null
    const onMove = () => {
      if (zoomTimer) clearTimeout(zoomTimer)
      zoomTimer = setTimeout(() => {
        if (mapRef.current && layerRef.current) {
          renderLabels(mapRef.current, layerRef.current, visibleSectors, colorOf, labels)
        }
      }, 150)
    }
    map.on('zoomend moveend', onMove)
    if (initialNearbyData) {
      // 分享页按快照扇区自动居中：发布者的视野尺寸与接收方容器可能不同，
      // 直接 setView 会让扇区落在视窗之外，接收方还得手动平移缩放。
      if (points.length) {
        map.fitBounds(L.latLngBounds(points), { padding: [24, 24], maxZoom: 16 })
      }
    } else if (initialView && !appliedInitialViewRef.current) {
      map.setView(initialView.center, initialView.zoom)
      appliedInitialViewRef.current = true
    } else if (!initialView) {
      map.fitBounds(L.latLngBounds(points), { padding: [24, 24], maxZoom: 16 })
    }

    return () => {
      map.off('zoomend moveend', onMove)
      if (zoomTimer) clearTimeout(zoomTimer)
    }
  }, [visibleSectors, colorOf, labels, initialView, initialNearbyData])

  // 屏幕像素空间贪心碰撞检测：目标小区标签常显，其余按距离近的优先，
  // 与已放置标签矩形相交则隐藏（Leaflet 无内置避让，等价于 hideOverlap 策略）。
  // 每个小区一条标签：多字段横向拼接（「小区名 PCI 986」），宽度按中英文估算。
  const renderLabels = useCallback((map: L.Map, group: L.LayerGroup,
    list: MapSector[], colorOf: (s: MapSector) => string,
    labelOpt: { showName: boolean; showFreq: boolean; showPci: boolean }) => {
    // 清理上一轮标签层（缩放/平移重算或配色切换重绘时叠加）
    if (labelLayerRef.current) {
      map.removeLayer(labelLayerRef.current)
      labelLayerRef.current = null
    }
    const labelGroup = L.layerGroup().addTo(map)
    labelLayerRef.current = labelGroup
    const placed: { x: number; y: number; w: number; h: number }[] = []

    // 先按「目标优先、距离升序」排序，每个扇区一条标签，
    // 多字段横向追加拼接（如「小区名 PCI 986」），标签宽度按拼接文本估算。
    const ordered = [...list].sort((a, b) => {
      if (!!b.is_target !== !!a.is_target) return a.is_target ? -1 : 1
      return Number(a.distance_km) - Number(b.distance_km)
    })
    type LabelItem = { s: MapSector; text: string; isTarget: boolean }
    const items: LabelItem[] = []
    for (const s of ordered) {
      const isTarget = !!s.is_target
      const parts: string[] = []
      if (labelOpt.showName && s.cell_name) parts.push(s.cell_name)
      if (labelOpt.showFreq && s.frequency !== null && s.frequency !== undefined) {
        parts.push(`${Number(s.frequency).toFixed(1)}MHz`)
      }
      if (labelOpt.showPci && s.pci !== null && s.pci !== undefined) {
        parts.push(`PCI ${s.pci}`)
      }
      if (parts.length) items.push({ s, text: parts.join(' '), isTarget })
    }
    for (const item of items) {
      const [lat, lng] = labelAnchor(item.s)
      const point = map.latLngToContainerPoint([lat, lng])
      // 标签悬于标记上方：估算 10px 字号文本宽高（中文全宽、ASCII 半宽）
      const textW = [...item.text].reduce(
        (acc, ch) => acc + (ch.charCodeAt(0) > 0x2e80 ? 10 : 5.5), 0)
      const w = Math.max(textW, 24) + 4
      const h = 14
      const rect = { x: point.x - w / 2, y: point.y - 22 - h, w, h }
      if (!item.isTarget && placed.some((r) =>
        rect.x < r.x + r.w && rect.x + rect.w > r.x &&
        rect.y < r.y + r.h && rect.y + rect.h > r.y)) {
        continue // 与已有标签重叠，隐藏
      }
      placed.push(rect)
      L.marker([lat, lng], {
        icon: L.divIcon({
          className: '',
          html: `<div style="font-size:10px;white-space:nowrap;color:hsl(var(--foreground));`
            + `text-shadow:0 0 3px #fff,0 0 3px #fff,0 0 2px #fff;`
            + `transform:translate(-50%,-130%);font-weight:${item.isTarget ? 700 : 400}`
            + `;${item.isTarget ? 'background:hsl(var(--card));padding:0 2px;border-radius:2px;' : ''}">${item.text}</div>`,
          iconSize: [0, 0],
        }),
        interactive: false,
        zIndex: item.isTarget ? 1000 : 400,
      }).addTo(labelGroup)
    }
  }, [])

  const modLegend = useMemo(() => {
    if (colorMode === 'net') {
      return [
        { color: NET_COLORS.NR, label: 'NR (5G)' },
        { color: NET_COLORS.LTE, label: 'LTE (4G)' },
        { color: TARGET_COLOR, label: t('assistant.miniMapTarget') },
      ]
    }
    if (!paletteInfo) return []
    const { mod, palette } = paletteInfo
    // 模30 图例只展示前 10 个模值，避免过长
    const shown = Array.from({ length: Math.min(mod, 10) }, (_, i) => ({
      color: palette[i], label: `mod ${i}`,
    }))
    return shown
  }, [colorMode, paletteInfo, t])

  return (
    <div className="mt-2 rounded-lg border border-border overflow-hidden">
      {/* 控件条 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-muted/40 px-3 py-1.5 text-[11px]">
        <span className="font-medium">{t('assistant.miniMapTitle')}</span>
        <label className="flex items-center gap-1">
          {t('assistant.miniMapRadius')}
          <select
            className="rounded border border-border bg-background px-1 py-0.5"
            value={radius}
            disabled={!!initialNearbyData}
            onChange={(e) => setRadius(Number(e.target.value))}
          >
            {MINI_MAP_RADIUS_OPTIONS.map((r) => <option key={r} value={r}>{r} km</option>)}
          </select>
        </label>
        <span className="opacity-70">
          {t('assistant.miniMapSectorCount')}: {visibleSectors.length}
        </span>
        <span className="ml-auto flex items-center gap-1">
          {/* 卫星图/普通地图切换 */}
          {(['normal', 'satellite'] as const).map((style) => (
            <button key={style} onClick={() => setMapStyle(style)}
              className={`rounded border px-2 py-0.5 ${
                mapStyle === style
                  ? 'border-primary text-primary'
                  : 'border-border text-muted-foreground hover:border-primary hover:text-primary'}`}>
              {t(`assistant.miniMapStyle${style === 'normal' ? 'Normal' : 'Satellite'}`)}
            </button>
          ))}
          {/* 全屏 */}
          <button onClick={toggleFullscreen}
            className="rounded border border-border px-2 py-0.5 text-muted-foreground hover:border-primary hover:text-primary"
            title={t('assistant.miniMapFullscreen')}>
            {fullscreen ? t('assistant.miniMapExitFullscreen') : t('assistant.miniMapFullscreen')}
          </button>
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 text-[11px]">
        <span className="opacity-70">{t('assistant.miniMapNetworkLabel')}:</span>
        {(['LTE', 'NR'] as const).map(net => (
          <label key={net} className="flex items-center gap-1">
            <input type="checkbox" checked={networkTypes[net] !== false}
              onChange={(e) => {
                const next = { ...networkTypes, [net]: e.target.checked }
                setNetworkTypes(next)
                onNetworkTypesChange?.(next)
              }} />
            {net}
          </label>
        ))}
        <span className="opacity-70">|</span>
        <span className="opacity-70">{t('assistant.miniMapLayerLabel')}:</span>
        {([
          ['showName', 'miniMapShowName'],
          ['showFreq', 'miniMapShowFreq'],
          ['showPci', 'miniMapShowPci'],
        ] as const).map(([key, i18nKey]) => (
          <label key={key} className="flex items-center gap-1">
            <input
              type="checkbox"
              checked={labels[key]}
              onChange={(e) => setLabels((prev) => ({ ...prev, [key]: e.target.checked }))}
            />
            {t(`assistant.${i18nKey}`)}
          </label>
        ))}
        <span className="opacity-70">|</span>
        {([
          ['net', 'miniMapColorNet'],
          ['mod3', 'miniMapColorMod3'],
          ['mod30', 'miniMapColorMod30'],
        ] as const).map(([mode, i18nKey]) => (
          <label key={mode} className="flex items-center gap-1">
            <input
              type="radio"
              name="mini-map-color"
              checked={colorMode === mode}
              onChange={() => setColorMode(mode)}
            />
            {t(`assistant.${i18nKey}`)}
          </label>
        ))}
      </div>

      {/* 地图容器 */}
      <div className={fullscreen ? 'relative h-full' : 'relative'}>
        <div ref={containerRef} data-report-minimap="1"
          style={{ height: fullscreen ? '100%' : 320, width: '100%' }} />
        {loading && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/60 text-xs">
            {t('assistant.miniMapLoading')}
          </div>
        )}
        {(failed || noData) && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background/70 text-xs text-muted-foreground">
            {failed ? t('assistant.miniMapLoadFailed') : t('assistant.miniMapNoData')}
          </div>
        )}
      </div>

      {/* 图例 */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3 py-1.5 text-[10px]">
        <span className="opacity-70">{t('assistant.miniMapLegend')}:</span>
        {modLegend.map((item) => (
          <span key={item.label} className="flex items-center gap-1">
            <span
              className="inline-block h-2.5 w-2.5 rounded-full"
              style={{ backgroundColor: item.color }}
            />
            {item.label}
          </span>
        ))}
        {colorMode === 'mod30' && <span className="opacity-60">…(同频同模同色)</span>}
      </div>
    </div>
  )
}
