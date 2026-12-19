/**
 * 百度 3D 地图的悬浮 UI（倾斜/复位按钮、属性面板、打点面板、圈选提示、热力加载提示）。
 */
import { useTranslation } from 'react-i18next'
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react'
import { FeatureInfoPanel } from '../FeatureInfoPanel'
import { SectorInfoPanel } from '../SectorInfoPanel'
import { CapturePointPanel } from '../CapturePointPanel'
import { selectionManager } from '../../../services/selectionManager'
import type { RenderSectorData } from '../../../services/mapDataService'
import type { CapturePoint } from '../cesium/CesiumMapTools'
import { frequencyColorMapper } from '../../../utils/frequencyColors'
import type { BaiduOverlapHit } from './baidu3dClickHandlers'

export interface Baidu3DMapChromeProps {
  containerEl: HTMLDivElement | null
  loading: boolean
  loadError: string
  showControls: boolean
  pitchDeg: number
  headingDeg: number
  onRotateStep: (deltaDeg: number) => void
  onTiltStep: (deltaPitch: number) => void
  onResetView: () => void
  geoInfo: { layerId: string; props: Record<string, unknown>; position: { x: number; y: number } } | null
  onCloseGeo: () => void
  layerName: (layerId: string) => string
  sectorInfo: RenderSectorData | null
  sectorInfoPos: { x: number; y: number } | null
  onCloseSector: () => void
  onBackFromPanel?: () => void
  overlapHits: BaiduOverlapHit[]
  overlapPos: { x: number; y: number } | null
  onSelectOverlap: (hit: BaiduOverlapHit) => void
  onCloseOverlap: () => void
  capturePanel: CapturePoint | null
  capturePanelPos: { x: number; y: number }
  onRenameCapture: (id: string, name: string) => void
  onMoveCapture: (id: string, lng: number, lat: number) => void
  onRemoveCapture: (id: string) => void
  onCloseCapture: () => void
  selectionTip: string
  selectedCount: number
  selectionMode: string
  heatmapBusy: number
}

export function Baidu3DMapChrome(props: Baidu3DMapChromeProps) {
  const { t } = useTranslation()
  const {
    containerEl, loading, loadError, showControls, pitchDeg, headingDeg,
    onRotateStep, onTiltStep, onResetView, geoInfo, onCloseGeo, layerName,
    sectorInfo, sectorInfoPos, onCloseSector, onBackFromPanel,
    overlapHits, overlapPos, onSelectOverlap, onCloseOverlap,
    capturePanel, capturePanelPos, onRenameCapture, onMoveCapture, onRemoveCapture, onCloseCapture,
    selectionTip, selectedCount, selectionMode, heatmapBusy,
  } = props
  const viewportBounds = containerEl
    ? { width: containerEl.clientWidth, height: containerEl.clientHeight }
    : null
  return (
    <>
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center bg-muted/40 text-foreground text-xs pointer-events-none">
          {t('map.baidu3dLoading') || '正在加载百度 3D 地图…'}
        </div>
      )}
      {!!loadError && (
        <div className="absolute inset-0 flex items-center justify-center bg-muted/60 text-destructive text-xs px-6 text-center">
          {loadError}
        </div>
      )}
      {showControls && (
        <div className="absolute top-28 right-3 z-[1000]">
          <div
            className="relative w-[42px] h-[42px] rounded-full bg-card/95 border border-border shadow-lg grid grid-cols-3 grid-rows-3 p-0.5"
            style={{ transform: `rotate(0deg)` }}
          >
            <span aria-hidden="true" />
            <button
              onClick={() => onTiltStep(15)}
              className="flex items-center justify-center rounded-full text-muted-foreground hover:text-primary hover:bg-muted transition-colors"
              title={t('map.baidu3dTiltUp') || '增大倾斜角'}
              aria-label={t('map.baidu3dTiltUp') || '增大倾斜角'}
            >
              <ChevronUp size={10} />
            </button>
            <span aria-hidden="true" />
            <button
              onClick={() => onRotateStep(-15)}
              className="flex items-center justify-center rounded-full text-muted-foreground hover:text-primary hover:bg-muted transition-colors"
              title={t('map.baidu3dRotateLeft') || '逆时针旋转'}
              aria-label={t('map.baidu3dRotateLeft') || '逆时针旋转'}
            >
              <ChevronLeft size={10} />
            </button>
            <button
              onClick={onResetView}
              className={`flex items-center justify-center rounded-full border text-muted-foreground hover:text-primary transition-colors ${
                pitchDeg > 5 ? 'bg-primary/10 border-primary/40 text-primary' : 'bg-muted/50 border-border'
              }`}
              title={t('map.baidu3dResetHint') || '点击复位视角（回正北俯视）'}
              aria-label={t('map.baidu3dResetHint') || '点击复位视角（回正北俯视）'}
            >
              <svg
                width={14}
                height={14}
                viewBox="0 0 24 24"
                aria-hidden="true"
                style={{
                  transform: `rotate(${((headingDeg % 360) + 360) % 360}deg)`,
                  transition: 'transform 120ms linear',
                }}
              >
                <polygon points="12,2.5 16.5,12 7.5,12" fill="#ef4444" />
                <polygon points="12,21.5 16.5,12 7.5,12" fill="#1f2937" />
                <circle cx="12" cy="12" r="1.6" fill="#ffffff" />
              </svg>
            </button>
            <button
              onClick={() => onRotateStep(15)}
              className="flex items-center justify-center rounded-full text-muted-foreground hover:text-primary hover:bg-muted transition-colors"
              title={t('map.baidu3dRotateRight') || '顺时针旋转'}
              aria-label={t('map.baidu3dRotateRight') || '顺时针旋转'}
            >
              <ChevronRight size={10} />
            </button>
            <span aria-hidden="true" />
            <button
              onClick={() => onTiltStep(-15)}
              className="flex items-center justify-center rounded-full text-muted-foreground hover:text-primary hover:bg-muted transition-colors"
              title={t('map.baidu3dTiltDown') || '减小倾斜角'}
              aria-label={t('map.baidu3dTiltDown') || '减小倾斜角'}
            >
              <ChevronDown size={10} />
            </button>
            <span aria-hidden="true" />
          </div>
        </div>
      )}
      <FeatureInfoPanel
        visible={!!geoInfo}
        properties={geoInfo?.props ?? null}
        subtitle={geoInfo ? layerName(geoInfo.layerId) : undefined}
        position={geoInfo?.position}
        viewportBounds={containerEl?.getBoundingClientRect() ?? null}
        onClose={onCloseGeo}
        onBack={onBackFromPanel}
      />
      <SectorInfoPanel
        sector={sectorInfo}
        visible={!!sectorInfo}
        position={sectorInfoPos ?? undefined}
        viewportBounds={containerEl?.getBoundingClientRect() ?? null}
        onClose={onCloseSector}
        onBack={onBackFromPanel}
      />
      {/* 手形工具点击重叠图形：列出全部重叠项供选择 */}
      {overlapHits.length > 1 && overlapPos && (
        <div
          className="absolute z-[1001] w-64 max-h-80 flex flex-col bg-card/95 border border-border rounded-lg shadow-lg overflow-hidden"
          style={{
            left: Math.min(overlapPos.x, Math.max(0, (containerEl?.clientWidth ?? 400) - 272)),
            top: Math.min(overlapPos.y, Math.max(0, (containerEl?.clientHeight ?? 400) - 280)),
          }}
        >
          <div className="px-3 py-1.5 text-xs font-semibold text-foreground border-b border-border flex items-center justify-between">
            <span>{t('map.overlappingFeatures', { count: overlapHits.length }) || `检测到 ${overlapHits.length} 个重叠要素：`}</span>
            <button
              onClick={onCloseOverlap}
              className="text-muted-foreground hover:text-foreground leading-none px-1"
              title={t('map.overlapCancel') || '取消'}
              aria-label={t('map.overlapCancel') || '取消'}
            >
              ×
            </button>
          </div>
          <div className="flex-1 overflow-y-auto">
            {overlapHits.map((hit, idx) => {
              const sectorColor = hit.sector?.frequency
                ? (frequencyColorMapper.getColor(hit.sector.frequency, hit.sector.networkType)?.color || '#ccc')
                : '#ccc'
              return (
                <button
                  key={hit.kind === 'sector' ? `sector-${hit.sector?.id ?? idx}` : `feature-${hit.layerId}-${hit.selectionId ?? idx}`}
                  onClick={() => onSelectOverlap(hit)}
                  className="w-full text-left px-3 py-2 text-xs hover:bg-muted hover:text-primary transition-colors flex items-center gap-2"
                >
                  <span
                    className={`inline-block w-2.5 h-2.5 shrink-0 border border-border ${
                      hit.kind === 'sector' ? 'rounded-sm' : 'rounded-full bg-primary'
                    }`}
                    style={hit.kind === 'sector' ? { backgroundColor: sectorColor } : undefined}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium text-foreground truncate">{hit.name}</span>
                    <span className="block text-[11px] text-muted-foreground truncate">{hit.layerName}</span>
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
      {capturePanel && (
        <CapturePointPanel
          point={capturePanel}
          position={capturePanelPos}
          viewportBounds={viewportBounds}
          onRename={(name) => onRenameCapture(capturePanel.id, name)}
          onMove={(lng, lat) => onMoveCapture(capturePanel.id, lng, lat)}
          onCopy={() => {
            void selectionManager.copyToClipboard([{
              [t('map.labelName') || '标签']: capturePanel.name,
              [t('map.longitude') || '经度']: capturePanel.lng.toFixed(6),
              [t('map.latitude') || '纬度']: capturePanel.lat.toFixed(6),
            }])
          }}
          onDelete={() => onRemoveCapture(capturePanel.id)}
          onClose={onCloseCapture}
          t={t as any}
        />
      )}
      {selectionTip && selectionMode !== 'none' && (
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-[1000] px-3 py-1.5 rounded-md bg-card/95 border border-border shadow-md text-xs text-foreground whitespace-nowrap">
          {selectionTip}
          {selectedCount > 0 && <span className="ml-2 text-primary">{selectedCount}</span>}
        </div>
      )}
      {heatmapBusy > 0 && (
        <div className="absolute inset-0 z-[1100] flex items-center justify-center pointer-events-none">
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-card/95 border border-border shadow-lg">
            <span className="text-xs text-foreground">{t('map.loading') || '加载中…'}</span>
          </div>
        </div>
      )}
    </>
  )
}
