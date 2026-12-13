/**
 * CellSelectionTable - 小区选择表格（虚拟滚动版）
 *
 * 列配置驱动表头/过滤行/数据行，保证三类行始终对齐；
 * 列宽按当前小区列表的最长内容测算，避免固定宽度截断或错位。
 */
import { useState, useRef, useCallback, useMemo, useEffect } from 'react'
import { Search, Loader2, Check, Upload, Download, Play } from 'lucide-react'
import { btn } from '../utils/buttonStyles'

const ITEM_HEIGHT = 40
const OVERSCAN = 5
const CHECKBOX_WIDTH = 40

export interface CellSector {
  id: string
  cellId?: string
  siteId?: string
  name?: string
  frequency?: number
  pci?: number
  operator?: string
  secondGroup?: string
  firstGroup?: string
  longitude?: number | null
  latitude?: number | null
}

type ColumnKey = 'siteId' | 'cellId' | 'operator' | 'district' | 'vendor' |
  'cellFreq' | 'cellPci' | 'cellName' | 'cellLng' | 'cellLat'

interface ColumnDef {
  key: ColumnKey
  fallbackLabel: string
  fullParam?: boolean
  mono?: boolean
  min: number
  max: number
  accessor: (sector: CellSector) => string
  display?: (sector: CellSector) => string
}

const formatCoord = (v?: number | null) =>
  v != null && isFinite(v) ? v.toFixed(6) : '-'

const COLUMNS: ColumnDef[] = [
  { key: 'siteId', fallbackLabel: '基站ID', mono: true, min: 80, max: 220,
    accessor: s => s.siteId ?? '', display: s => s.siteId || 'N/A' },
  { key: 'cellId', fallbackLabel: '小区ID', mono: true, min: 80, max: 220,
    accessor: s => s.cellId ?? s.id.split('_').pop() ?? '',
    display: s => s.cellId ?? s.id.split('_').pop() ?? s.id },
  { key: 'operator', fallbackLabel: '运营商', fullParam: true, min: 70, max: 220,
    accessor: s => s.operator ?? '', display: s => s.operator || '-' },
  { key: 'district', fallbackLabel: '区县', fullParam: true, min: 70, max: 220,
    accessor: s => s.secondGroup ?? '', display: s => s.secondGroup || '-' },
  { key: 'vendor', fallbackLabel: '厂家', fullParam: true, min: 90, max: 260,
    accessor: s => s.firstGroup ?? '', display: s => s.firstGroup || '-' },
  { key: 'cellFreq', fallbackLabel: '频点', mono: true, min: 90, max: 220,
    accessor: s => s.frequency == null ? '' : String(s.frequency),
    display: s => s.frequency == null ? '-' : String(s.frequency) },
  { key: 'cellPci', fallbackLabel: 'PCI', mono: true, min: 70, max: 180,
    accessor: s => s.pci == null ? '' : String(s.pci),
    display: s => s.pci == null ? '-' : String(s.pci) },
  { key: 'cellName', fallbackLabel: '小区名称', min: 160, max: 520,
    accessor: s => s.name ?? '', display: s => s.name || '-' },
  { key: 'cellLng', fallbackLabel: '经度', mono: true, min: 100, max: 220,
    accessor: s => s.longitude == null ? '' : String(s.longitude),
    display: s => formatCoord(s.longitude) },
  { key: 'cellLat', fallbackLabel: '纬度', mono: true, min: 90, max: 220,
    accessor: s => s.latitude == null ? '' : String(s.latitude),
    display: s => formatCoord(s.latitude) },
]

const DEFAULT_LABELS: Record<ColumnKey, string> = {
  siteId: '基站ID',
  cellId: '小区ID',
  operator: '运营商',
  district: '区县',
  vendor: '厂家',
  cellFreq: '频点',
  cellPci: 'PCI',
  cellName: '小区名称',
  cellLng: '经度',
  cellLat: '纬度',
}

let measureContext: CanvasRenderingContext2D | null | undefined
function measureTextWidth(text: string): number {
  if (measureContext === undefined) {
    try {
      measureContext = document.createElement('canvas').getContext('2d')
      if (measureContext) measureContext.font = '12px sans-serif'
    } catch {
      measureContext = null
    }
  }
  if (measureContext) return Math.ceil(measureContext.measureText(text).width)
  // jsdom/无 canvas 环境按字符宽度估算：中文按 12px，其它按 7px
  return Math.ceil([...text].reduce((sum, char) =>
    sum + (/[\u4e00-\u9fa5]/.test(char) ? 12 : 7), 0))
}

export interface CellSelectionTableProps {
  sectors: CellSector[]
  selectedCellIds: Set<string>
  onToggleCell: (cellId: string) => void
  onSelectAll: (filteredIds: string[]) => void
  onClearSelections: () => void
  selectedCountText?: string
  searchPlaceholder?: string
  /** 是否启用「搜索」按钮 + 表头下方按列模糊过滤 */
  enableColumnSearch?: boolean
  /** 是否展示全量工参扩展列：运营商 / 区县 / 厂家 */
  showFullParamColumns?: boolean
  loading?: boolean
  columnLabels?: Partial<Record<ColumnKey, string>> & {
    selectAll?: string
    clearSelections?: string
    uploadCellFile?: string
    downloadCellTemplate?: string
    search?: string
  }
  onUploadCellFile?: () => void
  onDownloadCellTemplate?: () => void
  uploading?: boolean
  onExecute?: () => void
  executeLabel?: string
  executeDisabled?: boolean
  isExecuting?: boolean
  executionProgress?: number
  disabled?: boolean
}

export const CellSelectionTable = ({
  sectors,
  selectedCellIds,
  onToggleCell,
  onSelectAll,
  onClearSelections: _onClearSelections,
  selectedCountText,
  searchPlaceholder = '搜索基站ID、小区ID或名称...',
  enableColumnSearch = false,
  showFullParamColumns = false,
  loading = false,
  columnLabels,
  onUploadCellFile,
  onDownloadCellTemplate,
  uploading = false,
  onExecute,
  executeLabel = '执行',
  executeDisabled = true,
  isExecuting = false,
  executionProgress = 0,
  disabled = false,
}: CellSelectionTableProps) => {
  const [searchValue, setSearchValue] = useState('')
  const [columnSearchEnabled, setColumnSearchEnabled] = useState(false)
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({})
  const [scrollTop, setScrollTop] = useState(0)
  const containerRef = useRef<HTMLDivElement>(null)

  const columns = useMemo(
    () => COLUMNS.filter(col => !col.fullParam || showFullParamColumns),
    [showFullParamColumns]
  )
  const labelsKey = JSON.stringify(columnLabels || {})
  const colLabels = useMemo(
    () => ({ ...DEFAULT_LABELS, ...(columnLabels || {}) }),
    // 页面通常内联传入 columnLabels；用内容键避免勾选行时重复测算 19k 小区列宽
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [labelsKey]
  )
  const labelOf = (col: ColumnDef) => colLabels[col.key] || col.fallbackLabel

  // 列宽按表头 + 当前列表最长内容测算，三类行共用同一宽度
  const columnWidths = useMemo(() => {
    const widths: Record<string, number> = {}
    for (const col of columns) {
      let max = measureTextWidth(labelOf(col)) + 28
      for (const sector of sectors) {
        max = Math.max(max, measureTextWidth(col.display?.(sector) ?? col.accessor(sector)) + 28)
      }
      widths[col.key] = Math.min(Math.max(max, col.min), col.max)
    }
    return widths
  }, [columns, sectors, colLabels])
  const tableWidth = CHECKBOX_WIDTH + columns.reduce((sum, col) => sum + columnWidths[col.key], 0)
  const cellStyle = (key: ColumnKey) => ({
    width: columnWidths[key],
    minWidth: columnWidths[key],
    maxWidth: columnWidths[key],
    flexShrink: 0,
  })

  const filtered = useMemo(() => {
    const query = searchValue.toLowerCase()
    const active = Object.entries(columnFilters).filter(([, value]) => value.trim())
    if (!query && active.length === 0) return sectors
    return sectors.filter(s => {
      if (query && !columns.some(col => col.accessor(s).toLowerCase().includes(query))) return false
      return active.every(([key, value]) =>
        (COLUMNS.find(col => col.key === key)?.accessor(s) ?? '').toLowerCase().includes(value.trim().toLowerCase())
      )
    })
  }, [sectors, searchValue, columnFilters, columns])

  const { visibleData, totalHeight, offsetY } = useMemo(() => {
    if (filtered.length === 0) return { visibleData: [] as CellSector[], totalHeight: 0, offsetY: 0 }
    const containerHeight = containerRef.current?.clientHeight || 600
    const totalH = filtered.length * ITEM_HEIGHT
    if (totalH <= containerHeight) return { visibleData: filtered, totalHeight: totalH, offsetY: 0 }
    const startIdx = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - OVERSCAN)
    const endIdx = Math.min(
      filtered.length,
      Math.ceil((scrollTop + containerHeight) / ITEM_HEIGHT) + OVERSCAN
    )
    return {
      visibleData: filtered.slice(startIdx, endIdx),
      totalHeight: totalH,
      offsetY: startIdx * ITEM_HEIGHT,
    }
  }, [filtered, scrollTop])

  useEffect(() => {
    setScrollTop(0)
    if (containerRef.current) containerRef.current.scrollTop = 0
  }, [searchValue, columnFilters])

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop)
  }, [])

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center text-muted-foreground">
        <Loader2 className="animate-spin" size={24} />
        <span className="ml-2 text-sm">加载中...</span>
      </div>
    )
  }

  const allSelected = filtered.length > 0 && filtered.every(s => selectedCellIds.has(s.id))
  const someSelected = filtered.some(s => selectedCellIds.has(s.id))
  const noneSelected = !someSelected

  return (
    <div className="flex flex-col h-full min-h-0">
      <div className="flex items-center gap-2 mb-2 shrink-0">
        <div className="relative flex-1 min-w-0">
          <Search size={14} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
          <input
            type="text"
            value={searchValue}
            onChange={e => setSearchValue(e.target.value)}
            placeholder={searchPlaceholder}
            className="w-full pl-7 pr-3 py-1.5 text-xs bg-background border border-border rounded-lg focus:outline-none focus:ring-2 focus:ring-inset focus:ring-primary"
          />
        </div>
        {enableColumnSearch && (
          <button
            onClick={() => {
              if (columnSearchEnabled) setColumnFilters({})
              setColumnSearchEnabled(prev => !prev)
            }}
            className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs transition-colors shrink-0 ${
              columnSearchEnabled
                ? 'bg-primary text-primary-foreground hover:bg-primary/90'
                : 'bg-card border border-border hover:bg-muted/80'
            }`}
            title={columnLabels?.search || '搜索'}
          >
            <Search size={14} />
            {columnLabels?.search || '搜索'}
          </button>
        )}
        {onUploadCellFile && (
          <button
            onClick={onUploadCellFile}
            disabled={uploading || disabled}
            className="p-1.5 text-xs bg-card border border-border rounded-lg hover:bg-muted/80 transition-colors shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            title={columnLabels?.uploadCellFile || '上传待规划小区文件'}
          >
            {uploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
          </button>
        )}
        {onDownloadCellTemplate && (
          <button
            onClick={onDownloadCellTemplate}
            disabled={disabled}
            className="p-1.5 text-xs bg-card border border-border rounded-lg hover:bg-muted/80 transition-colors shrink-0 disabled:opacity-50 disabled:cursor-not-allowed"
            title={columnLabels?.downloadCellTemplate || '下载待规划小区模板'}
          >
            <Download size={14} />
          </button>
        )}
        <span className="text-xs text-muted-foreground shrink-0 whitespace-nowrap">
          {selectedCountText ?? `已选中 ${selectedCellIds.size} 个小区`}
        </span>
        {onExecute && (
          <button
            onClick={onExecute}
            disabled={executeDisabled || isExecuting}
            className={`${btn.primary} ${isExecuting ? 'btn-task-executing' : ''} shrink-0`}
          >
            {isExecuting ? (
              <>
                <Loader2 size={16} className="animate-spin" />
                <span>{executeLabel} ({executionProgress}%)</span>
              </>
            ) : (
              <>
                <Play size={16} />
                <span>{executeLabel}</span>
              </>
            )}
          </button>
        )}
      </div>

      {sectors.length === 0 ? (
        <div className="flex-1 flex items-center justify-center text-muted-foreground">
          <p>暂无小区数据</p>
        </div>
      ) : (
        <div
          ref={containerRef}
          onScroll={handleScroll}
          className="overflow-y-auto overflow-x-auto rounded-lg border border-border flex-1 min-h-0"
        >
          <div
            className="relative"
            style={{ height: totalHeight, minHeight: '100%', width: tableWidth, minWidth: '100%' }}
          >
            <div className="sticky top-0 z-10 bg-background border-b border-border shadow-sm">
              <div className="npt-row flex text-[10px] font-medium" style={{ width: tableWidth }}>
                <div
                  className="p-2 bg-muted border-r border-border flex items-center justify-center"
                  style={{ width: CHECKBOX_WIDTH, minWidth: CHECKBOX_WIDTH }}
                >
                  <button
                    onClick={() => !disabled && onSelectAll(filtered.map(s => s.id))}
                    disabled={disabled}
                    className="w-4 h-4 rounded-sm border flex items-center justify-center disabled:opacity-50 disabled:cursor-not-allowed"
                    style={{
                      borderColor: noneSelected ? 'hsl(var(--muted-foreground))' : 'hsl(var(--primary))',
                      backgroundColor: noneSelected ? 'transparent' : 'hsl(var(--primary))',
                    }}
                  >
                    {allSelected && <Check size={12} className="text-white" />}
                    {someSelected && !allSelected && (
                      <div className="w-[6px] h-[6px] bg-white rounded-[1px]" />
                    )}
                  </button>
                </div>
                {columns.map((col, index) => (
                  <div
                    key={col.key}
                    className={`p-2 bg-muted truncate ${index === columns.length - 1 ? '' : 'border-r border-border'}`}
                    style={cellStyle(col.key)}
                    title={labelOf(col)}
                  >
                    {labelOf(col)}
                  </div>
                ))}
              </div>
              {enableColumnSearch && columnSearchEnabled && (
                <div className="npt-row flex text-[10px]" style={{ width: tableWidth }}>
                  <div
                    className="p-1 bg-card border-t border-r border-border"
                    style={{ width: CHECKBOX_WIDTH, minWidth: CHECKBOX_WIDTH }}
                  />
                  {columns.map((col, index) => (
                    <div
                      key={col.key}
                      className={`p-1 bg-card border-t ${index === columns.length - 1 ? '' : 'border-r border-border'}`}
                      style={cellStyle(col.key)}
                    >
                      <input
                        type="text"
                        value={columnFilters[col.key] || ''}
                        onChange={e => setColumnFilters(prev => ({ ...prev, [col.key]: e.target.value }))}
                        aria-label={`${col.fallbackLabel}筛选`}
                        className="w-full px-1 py-0.5 border border-border rounded text-[10px] text-foreground bg-input focus:outline-none focus:ring-1 focus:ring-primary"
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>

            {filtered.length === 0 && (
              <div className="p-4 text-center text-xs text-muted-foreground">无匹配小区</div>
            )}

            <div className="w-full" style={{ transform: `translateY(${offsetY}px)` }}>
              {visibleData.map(sector => (
                <div
                  key={sector.id}
                  onClick={() => !disabled && onToggleCell(sector.id)}
                  className={`npt-row flex transition-colors text-xs border-b border-border ${
                    disabled ? 'cursor-not-allowed' : 'cursor-pointer'
                  } ${
                    selectedCellIds.has(sector.id)
                      ? 'bg-primary/10'
                      : disabled ? 'bg-card' : 'bg-card hover:bg-muted/50'
                  }`}
                  style={{ height: ITEM_HEIGHT, width: tableWidth }}
                >
                  <div
                    className="p-2 border-r border-border flex items-center"
                    style={{ width: CHECKBOX_WIDTH, minWidth: CHECKBOX_WIDTH }}
                  >
                    <div
                      className={`w-4 h-4 rounded-sm border flex items-center justify-center ${
                        selectedCellIds.has(sector.id) ? 'bg-primary border-primary' : 'border-border'
                      }`}
                    >
                      {selectedCellIds.has(sector.id) && <Check size={12} className="text-white" />}
                    </div>
                  </div>
                  {columns.map((col, index) => {
                    const text = col.display?.(sector) ?? col.accessor(sector)
                    return (
                      <div
                        key={col.key}
                        className={`p-2 truncate ${col.mono ? 'font-mono' : ''} ${
                          index === columns.length - 1 ? '' : 'border-r border-border'
                        }`}
                        style={{ ...cellStyle(col.key), lineHeight: `${ITEM_HEIGHT - 16}px` }}
                        title={text}
                      >
                        {text}
                      </div>
                    )
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

export default CellSelectionTable
