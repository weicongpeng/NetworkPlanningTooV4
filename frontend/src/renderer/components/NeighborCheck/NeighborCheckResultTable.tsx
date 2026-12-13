import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, Download, GripVertical, Loader2, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'

/** 虚拟滚动配置（与 PCI核查结果表一致） */
const ITEM_HEIGHT = 48
const VISIBLE_COUNT = 20
const BUFFER_COUNT = 5

export interface ResultColumn {
  key: string
  label: string
  defaultWidth: number
}

/** 核查类别（顺序即前端 Tab 顺序，与后端 CheckType 一一对应） */
export const CHECK_TYPES = [
  { key: 'too_far', label: '过远邻区' },
  { key: 'missing', label: '邻区漏配' },
  { key: 'none', label: '无邻区' },
  { key: 'too_few', label: '邻区过少' },
  { key: 'one_way', label: '单向邻区' },
  { key: 'too_many', label: '邻区过多' },
  { key: 'external_mismatch', label: '外部数据不一致' },
] as const

export type CheckTypeKey = (typeof CHECK_TYPES)[number]['key']

/** 邻区对粒度（过远/漏配/单向）：a=源小区、b=目标小区 */
const PAIR_COLUMNS: ResultColumn[] = [
  { key: 'networkType', label: '制式', defaultWidth: 70 },
  { key: 'relationType', label: '关系类型', defaultWidth: 90 },
  { key: 'aCellKey', label: '源小区主键', defaultWidth: 190 },
  { key: 'bCellKey', label: '目标小区主键', defaultWidth: 190 },
  { key: 'aSiteId', label: '源基站ID', defaultWidth: 110 },
  { key: 'aSiteName', label: '源基站名称', defaultWidth: 150 },
  { key: 'aSectorId', label: '源小区ID', defaultWidth: 90 },
  { key: 'aSectorName', label: '源小区名称', defaultWidth: 170 },
  { key: 'aVendor', label: '厂家-源', defaultWidth: 100 },
  { key: 'aPci', label: '源小区PCI', defaultWidth: 80 },
  { key: 'aFrequency', label: '源小区频点', defaultWidth: 90 },
  { key: 'aCoverageType', label: '源小区覆盖类型', defaultWidth: 100 },
  { key: 'bSiteId', label: '目标基站ID', defaultWidth: 110 },
  { key: 'bSiteName', label: '目标基站名称', defaultWidth: 150 },
  { key: 'bSectorId', label: '目标小区ID', defaultWidth: 90 },
  { key: 'bSectorName', label: '目标小区名称', defaultWidth: 170 },
  { key: 'bVendor', label: '厂家-目标', defaultWidth: 100 },
  { key: 'bPci', label: '目标小区PCI', defaultWidth: 80 },
  { key: 'bFrequency', label: '目标小区频点', defaultWidth: 90 },
  { key: 'bCoverageType', label: '目标小区覆盖类型', defaultWidth: 100 },
  { key: 'distanceM', label: '源小区与目标小区距离(米)', defaultWidth: 120 },
]

/** 小区粒度（无邻区/过少/过多） */
const CELL_COLUMNS: ResultColumn[] = [
  { key: 'networkType', label: '制式', defaultWidth: 70 },
  { key: 'aCellKey', label: '源小区主键', defaultWidth: 190 },
  { key: 'aSiteId', label: '基站ID', defaultWidth: 110 },
  { key: 'aSiteName', label: '基站名称', defaultWidth: 150 },
  { key: 'aSectorId', label: '小区ID', defaultWidth: 90 },
  { key: 'aSectorName', label: '小区名称', defaultWidth: 170 },
  { key: 'aVendor', label: '厂家', defaultWidth: 100 },
  { key: 'aPci', label: '小区PCI', defaultWidth: 80 },
  { key: 'aFrequency', label: '小区频点', defaultWidth: 90 },
  { key: 'aCoverageType', label: '小区覆盖类型', defaultWidth: 100 },
  { key: 'neighborCount', label: '已配邻区数', defaultWidth: 90 },
]

/** 外部数据不一致：字段级 diff */
const EXTERNAL_COLUMNS: ResultColumn[] = [
  { key: 'networkType', label: '制式', defaultWidth: 70 },
  { key: 'rule', label: '外部表规则', defaultWidth: 130 },
  { key: 'aSiteId', label: '源基站ID', defaultWidth: 160 },
  { key: 'aSiteName', label: '源基站名称', defaultWidth: 150 },
  { key: 'aVendor', label: '厂家-源', defaultWidth: 100 },
  { key: 'cellKey', label: '外部小区主键', defaultWidth: 140 },
  { key: 'bSectorName', label: '目标小区名称', defaultWidth: 170 },
  { key: 'bVendor', label: '厂家-目标', defaultWidth: 100 },
  { key: 'field', label: '不一致字段', defaultWidth: 140 },
  { key: 'externalValue', label: '外部值', defaultWidth: 100 },
  { key: 'workparamsValue', label: '工参值', defaultWidth: 100 },
  { key: 'sourceFile', label: '来源文件', defaultWidth: 200 },
]

const REASON_COLUMN: ResultColumn = { key: 'reason', label: '问题描述', defaultWidth: 320 }

export function columnsForCheckType(checkType: CheckTypeKey): ResultColumn[] {
  if (checkType === 'too_far' || checkType === 'missing' || checkType === 'one_way') {
    return [...PAIR_COLUMNS, REASON_COLUMN]
  }
  if (checkType === 'external_mismatch') {
    return [...EXTERNAL_COLUMNS, REASON_COLUMN]
  }
  return [...CELL_COLUMNS, REASON_COLUMN]
}

interface NeighborCheckResultTableProps {
  /** 当前类别页的行（服务端分页） */
  rows: any[]
  checkType: CheckTypeKey
  /** 当前类别总行数（服务端 COUNT） */
  total: number
  page: number
  pageSize: number
  loading: boolean
  /** 明细索引后台构建中 */
  preparing: boolean
  onPageChange: (page: number) => void
  /** 列搜索条件变化（服务端过滤） */
  onFiltersChange: (filters: Record<string, string>) => void
  exportState: 'idle' | 'exporting' | 'success'
  onExportAll: () => void
  onExportCsv: () => void
  /** 分类页签，由结果面板下传，与搜索/导出按钮合并到同一行 */
  tabs?: ReactNode
}

export function NeighborCheckResultTable({
  rows, checkType, total, page, pageSize, loading, preparing,
  onPageChange, onFiltersChange, exportState, onExportAll, onExportCsv, tabs
}: NeighborCheckResultTableProps) {
  const { t } = useTranslation()
  const columns = useMemo(() => columnsForCheckType(checkType), [checkType])
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const exportMenuRef = useRef<HTMLDivElement>(null)

  const [searchEnabled, setSearchEnabled] = useState(false)
  const [searchFilters, setSearchFilters] = useState<Record<string, string>>({})
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>(
    () => Object.fromEntries(columns.map(col => [col.key, col.defaultWidth]))
  )
  const [resizingColumn, setResizingColumn] = useState<string | null>(null)
  const resizingStartX = useRef(0)
  const resizingStartWidth = useRef(0)
  const [scrollTop, setScrollTop] = useState(0)
  const tableContainerRef = useRef<HTMLDivElement>(null)

  // 切换类别时重置筛选与列宽，避免残留上一类别的搜索词
  useEffect(() => {
    setSearchFilters({})
    setScrollTop(0)
    if (tableContainerRef.current) tableContainerRef.current.scrollTop = 0
    setColumnWidths(Object.fromEntries(columns.map(col => [col.key, col.defaultWidth])))
  }, [checkType, columns])

  useEffect(() => {
    if (!exportMenuOpen) return
    const handleClickOutside = (event: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(event.target as Node)) {
        setExportMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [exportMenuOpen])

  // 邻区对类别用「源/目标」口径，其它类别去掉「源」前缀；i18n 按作用域分键
  const columnScope = checkType === 'too_far' || checkType === 'missing' || checkType === 'one_way'
    ? 'pair'
    : checkType === 'external_mismatch' ? 'external' : 'cell'
  const columnLabel = (column: ResultColumn) =>
    t(`neighborCheck.column.${columnScope}.${column.key}`) || t(`neighborCheck.column.${column.key}`) || column.label

  // 搜索走服务端：输入防抖后上抛条件，由页面按类别+条件重新分页查询
  const filtersRef = useRef(searchFilters)
  filtersRef.current = searchFilters
  useEffect(() => {
    if (!searchEnabled) return
    const timer = window.setTimeout(() => {
      const active = Object.fromEntries(
        Object.entries(filtersRef.current).filter(([, value]) => value.trim())
      )
      onFiltersChange(active)
    }, 400)
    return () => window.clearTimeout(timer)
  }, [searchFilters, searchEnabled, onFiltersChange])

  const virtualData = useMemo(() => {
    const startIndex = Math.max(0, Math.floor(scrollTop / ITEM_HEIGHT) - BUFFER_COUNT)
    const endIndex = Math.min(
      rows.length,
      Math.ceil((scrollTop + VISIBLE_COUNT * ITEM_HEIGHT) / ITEM_HEIGHT) + BUFFER_COUNT
    )
    return {
      startIndex,
      visibleData: rows.slice(startIndex, endIndex),
      totalHeight: rows.length * ITEM_HEIGHT,
      offsetY: startIndex * ITEM_HEIGHT
    }
  }, [scrollTop, rows])

  const handleResizeStart = useCallback((columnKey: string, startX: number) => {
    setResizingColumn(columnKey)
    resizingStartX.current = startX
    resizingStartWidth.current = columnWidths[columnKey]
    document.body.classList.add('resizing-column')
  }, [columnWidths])

  useEffect(() => {
    if (!resizingColumn) return
    const handleMouseMove = (e: MouseEvent) => {
      const newWidth = Math.max(50, resizingStartWidth.current + (e.clientX - resizingStartX.current))
      setColumnWidths(prev => ({ ...prev, [resizingColumn]: newWidth }))
    }
    const handleMouseUp = () => {
      setResizingColumn(null)
      document.body.classList.remove('resizing-column')
    }
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [resizingColumn])

  const renderCell = (row: any, key: string) => {
    const value = row[key]
    if (key === 'networkType') {
      return (
        <span className="px-1.5 py-0.5 rounded text-[10px] bg-primary/10 text-primary">
          {value || '-'}
        </span>
      )
    }
    if (key === 'distanceM') {
      return value == null ? '-' : Number(value).toFixed(1)
    }
    if (key === 'reason') {
      return <span title={String(value ?? '')}>{value ?? '-'}</span>
    }
    return value == null || value === '' ? '-' : String(value)
  }

  const totalPages = Math.max(1, Math.ceil(total / pageSize))

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <div className="flex items-center gap-2 mb-3 border-b border-border shrink-0">
        {tabs}
        <div className="flex items-center gap-2 shrink-0 ml-auto">
          <button
            onClick={() => {
              if (searchEnabled) {
                setSearchFilters({})
                onFiltersChange({})
              }
              setSearchEnabled(!searchEnabled)
            }}
            className={`flex items-center gap-2 px-3 py-1.5 rounded-lg transition-colors text-sm ${searchEnabled ? 'bg-primary text-primary-foreground hover:bg-primary/90' : 'bg-muted hover:bg-muted/80'}`}
          >
            <Search size={16} />
            {t('neighborCheck.search') || '搜索'}
          </button>
          <div className="relative" ref={exportMenuRef}>
            <button
              onClick={() => setExportMenuOpen(prev => !prev)}
              disabled={exportState !== 'idle'}
              className="flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm bg-muted hover:bg-muted/80 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {exportState === 'exporting'
                ? <Loader2 size={16} className="animate-spin text-primary" />
                : exportState === 'success'
                  ? <Check size={16} className="text-green-600" />
                  : <Download size={16} />}
              {exportState === 'exporting'
                ? (t('neighborCheck.exporting') || '导出中...')
                : exportState === 'success'
                  ? (t('neighborCheck.exportSuccess') || '已导出')
                  : (t('neighborCheck.export') || '导出')}
              <ChevronDown size={14} />
            </button>
            {exportMenuOpen && (
              <div className="absolute right-0 top-full mt-1 z-30 min-w-[140px] rounded-lg border border-border bg-background shadow-lg py-1">
                <button
                  onClick={() => { setExportMenuOpen(false); onExportAll() }}
                  disabled={exportState !== 'idle'}
                  className="w-full text-left px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
                >
                  {t('neighborCheck.exportAll') || '全部导出'}
                </button>
                <button
                  onClick={() => { setExportMenuOpen(false); onExportCsv() }}
                  disabled={exportState !== 'idle' || total === 0}
                  className="w-full text-left px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50"
                >
                  {t('neighborCheck.exportCsv') || '导出当前页'}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {preparing && (
        <div className="flex-1 flex items-center justify-center gap-2 text-muted-foreground text-sm">
          <Loader2 size={16} className="animate-spin text-primary" />
          {t('neighborCheck.preparingRows') || '明细索引构建中，稍后自动加载…'}
        </div>
      )}

      <div
        ref={tableContainerRef}
        onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
        className={`overflow-x-auto overflow-y-auto flex-1 min-h-0 ${preparing ? 'hidden' : ''}`}
      >
        <table className="w-full text-xs border-collapse table-fixed">
          <thead className="sticky top-0 z-20 bg-background border-b border-border shadow-sm">
            <tr>
              {columns.map((column) => (
                <th
                  key={column.key}
                  className="text-left p-2 font-medium bg-background z-20 relative group border-r border-border"
                  style={{ width: `${columnWidths[column.key]}px`, minWidth: `${columnWidths[column.key]}px` }}
                >
                  <span className="block pr-3">{columnLabel(column)}</span>
                  {searchEnabled && (
                    <input
                      type="text"
                      value={searchFilters[column.key] || ''}
                      onChange={(e) => setSearchFilters(prev => ({ ...prev, [column.key]: e.target.value }))}
                      placeholder={t('neighborCheck.search') || '搜索'}
                      className="mt-1 w-full p-1 border border-border rounded text-[10px] text-foreground bg-input placeholder:text-muted-foreground"
                    />
                  )}
                  <div
                    className={`table-resize-handle ${resizingColumn === column.key ? 'resizing' : ''}`}
                    onMouseDown={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      handleResizeStart(column.key, e.clientX)
                    }}
                  >
                    <GripVertical size={12} className="opacity-0 group-hover:opacity-40 text-muted-foreground absolute right-0.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  </div>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr style={{ height: `${virtualData.offsetY}px` }}>
              <td colSpan={columns.length}></td>
            </tr>
            {virtualData.visibleData.map((row, index) => (
              <tr
                key={`${row.aSectorId}-${row.bSectorId ?? ''}-${row.field ?? ''}-${virtualData.startIndex + index}`}
                className="border-b hover:bg-muted/50"
                style={{ height: `${ITEM_HEIGHT}px` }}
              >
                {columns.map((column) => (
                  <td
                    key={column.key}
                    className="p-2 border-r border-border truncate"
                    style={{
                      width: `${columnWidths[column.key]}px`,
                      minWidth: `${columnWidths[column.key]}px`,
                      maxWidth: `${columnWidths[column.key]}px`
                    }}
                    title={column.key.endsWith('Name') || column.key === 'reason' || column.key === 'sourceFile' ? String(row[column.key] ?? '') : undefined}
                  >
                    {renderCell(row, column.key)}
                  </td>
                ))}
              </tr>
            ))}
            <tr style={{ height: `${virtualData.totalHeight - virtualData.offsetY - virtualData.visibleData.length * ITEM_HEIGHT}px` }}>
              <td colSpan={columns.length}></td>
            </tr>
          </tbody>
        </table>
        {rows.length === 0 && !loading && (
          <div className="py-10 text-center text-muted-foreground text-sm">
            {t('neighborCheck.noMatch') || '暂无匹配结果'}
          </div>
        )}
      </div>

      {!preparing && (
        <div className="flex items-center justify-end gap-3 pt-2 shrink-0 text-xs text-muted-foreground">
          {loading && <Loader2 size={12} className="animate-spin text-primary" />}
          <span>{(t('neighborCheck.rowTotal') || '共 {{total}} 条').replace('{{total}}', String(total))}</span>
          <span>
            {(t('neighborCheck.pageInfo') || '第 {{page}} / {{totalPages}} 页')
              .replace('{{page}}', String(page))
              .replace('{{totalPages}}', String(totalPages))}
          </span>
          <button
            className="px-2 py-1 rounded border border-border hover:bg-muted disabled:opacity-50"
            onClick={() => onPageChange(page - 1)}
            disabled={page <= 1 || loading}
          >
            {t('common.prevPage') || '上一页'}
          </button>
          <button
            className="px-2 py-1 rounded border border-border hover:bg-muted disabled:opacity-50"
            onClick={() => onPageChange(page + 1)}
            disabled={page >= totalPages || loading}
          >
            {t('common.nextPage') || '下一页'}
          </button>
        </div>
      )}
    </div>
  )
}
