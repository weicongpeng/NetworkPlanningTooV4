import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { LoadingSpinner } from '../LoadingSpinner'
import { SkippedCellsNotice } from '../SkippedCellsNotice'
import { CHECK_TYPES, NeighborCheckResultTable, type CheckTypeKey } from './NeighborCheckResultTable'
import { btn } from '../../utils/buttonStyles'
import type { NeighborCheckConfig } from '../../store/neighborCheckStore'
import type { SkippedCellInfo } from '@shared/types'


export interface NeighborCheckResultData {
  taskId: string
  status: 'pending' | 'processing' | 'completed' | 'failed'
  progress: number
  networkType?: 'LTE' | 'NR'
  maxNeighborDistanceM?: number
  minNeighborCount?: number
  maxNeighborCount?: number
  tooFarCheck?: boolean
  missingCheck?: boolean
  noneCheck?: boolean
  tooFewCheck?: boolean
  oneWayCheck?: boolean
  tooManyCheck?: boolean
  externalCheck?: boolean
  totalCells?: number
  poolCells?: number
  neighborRelationCount?: number
  externalRowCount?: number
  hasNeighborData?: boolean
  hasExternalData?: boolean
  notes?: string[]
  summary?: Record<string, number>
  skippedCells?: SkippedCellInfo[]
  skippedCount?: number
  /** { 核查类型: 异常行列表 } */
  results?: Record<string, any[]>
  startTime: string
  endTime?: string
  error?: string
}

/** 异常行总数（历史列表摘要只有 summary 或 results 之一，两者都能算） */
export function totalRowCount(result: NeighborCheckResultData | null | undefined): number {
  if (!result) return 0
  if (result.summary) return Object.values(result.summary).reduce((sum, count) => sum + count, 0)
  if (result.results) return Object.values(result.results).reduce((sum, rows) => sum + (rows?.length || 0), 0)
  return 0
}

interface NeighborCheckResultPanelProps {
  result: NeighborCheckResultData | null
  config: NeighborCheckConfig
  loading: boolean
  /** 无结果时的引导文案（区分“未建任务”和“未开始核查”） */
  emptyHint: string
  activeCategory: CheckTypeKey
  onCategoryChange: (category: CheckTypeKey) => void
  /** 服务端分页：当前类别页行与总数（大结果不整份下发） */
  pagedRows: any[]
  pagedTotal: number
  pagedPage: number
  pageSize: number
  pagedLoading: boolean
  preparing: boolean
  onPageChange: (page: number) => void
  onFiltersChange: (filters: Record<string, string>) => void
  exportState: 'idle' | 'exporting' | 'success'
  onExportAll: () => void
  onExportCsv: (category: CheckTypeKey) => void
}

/** 邻区核查结果面板：统计卡 + 口径提示 + 分类页签 + 异常行表 */
export function NeighborCheckResultPanel(props: NeighborCheckResultPanelProps) {
  const { t } = useTranslation()
  const {
    result, config, loading, emptyHint, activeCategory,
    onCategoryChange, pagedRows, pagedTotal, pagedPage, pageSize,
    pagedLoading, preparing, onPageChange, onFiltersChange,
    exportState, onExportAll, onExportCsv
  } = props

  if (loading) return <LoadingSpinner variant="spinner" text={t('common.loadingResult') || '正在加载核查结果...'} />
  if (!result) return <p className="text-sm text-muted-foreground">{emptyHint}</p>

  // 分类页签：有结果时下传给结果表，与「搜索/导出」合并到同一行；无异常结果时单独显示
  const categoryTabs = (
    <div className="flex items-center gap-1 flex-1 min-w-0 overflow-x-auto">
      {CHECK_TYPES.filter((category) => (result.summary?.[category.key] ?? 0) > 0).map((category) => (
        <button
          key={category.key}
          onClick={() => onCategoryChange(category.key)}
          className={`whitespace-nowrap px-3 py-1.5 text-sm rounded-t-md transition-colors ${activeCategory === category.key ? btn.activeTab : btn.ghost}`}
        >
          {t(`neighborCheck.types.${category.key}`) || category.label}
          <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded-full bg-muted text-muted-foreground">
            {result.summary?.[category.key] ?? 0}
          </span>
        </button>
      ))}
    </div>
  )

  return (
    <div className="flex flex-col h-full min-h-0 overflow-hidden">
      {result.status === 'failed' && result.error && (
        <div className="mb-3 p-3 bg-red-500/10 border border-red-500/20 rounded-lg flex items-start gap-2">
          <AlertCircle size={14} className="text-red-500 flex-shrink-0 mt-0.5" />
          <p className="text-xs text-red-600">{result.error}</p>
        </div>
      )}

      {result.status === 'completed' && (
        <>
          <div className="mb-3 shrink-0 grid grid-cols-4 xl:grid-cols-7 gap-2">
            <Stat label={t('neighborCheck.networkType') || '网络类型'} value={result.networkType || '-'} />
            <Stat label={t('neighborCheck.totalCells') || '核查小区'} value={result.totalCells || 0} />
            <Stat label={t('neighborCheck.poolCells') || '对照小区池'} value={result.poolCells || 0} />
            <Stat
              label={t('neighborCheck.distanceThreshold') || '过远门限'}
              value={`${result.maxNeighborDistanceM ?? config.maxNeighborDistanceM}米`}
            />
            <Stat
              label={t('neighborCheck.countThresholds') || '过少/过多门限'}
              value={`${result.minNeighborCount ?? config.minNeighborCount}/${result.maxNeighborCount ?? config.maxNeighborCount}个`}
            />
            <Stat
              label={t('neighborCheck.abnormalRows') || '异常条目'}
              value={totalRowCount(result)}
              tone="blue"
            />
            <SkippedStatCard
              label={t('neighborCheck.skippedCells') || '跳过小区'}
              total={result.skippedCount ?? result.skippedCells?.length ?? 0}
              checkedCount={result.totalCells || 0}
              skipped={result.skippedCells || []}
            />
          </div>

          {(result.notes || []).length > 0 && (
            <div className="mb-3 p-2 rounded-md bg-muted/60 shrink-0">
              {(result.notes || []).map((note, i) => (
                <p key={i} className="text-[11px] text-muted-foreground">{note}</p>
              ))}
            </div>
          )}

          {preparing || (pagedLoading && pagedTotal === 0) ? (
            <LoadingSpinner
              variant="spinner"
              size={36}
              text={preparing
                ? (t('neighborCheck.preparingRows') || '明细索引构建中，稍后自动加载…')
                : (t('common.loadingResult') || '正在加载核查结果...')}
            />
          ) : totalRowCount(result) === 0 ? (
            <>
              <div className="flex items-center mb-3 border-b border-border shrink-0">
                {categoryTabs}
              </div>
              <div className="flex-1 flex items-center justify-center text-muted-foreground text-sm">
                {t('neighborCheck.noAbnormal') || '未发现邻区配置问题'}
              </div>
            </>
          ) : (
            <NeighborCheckResultTable
              tabs={categoryTabs}
              rows={pagedRows}
              checkType={activeCategory}
              total={pagedTotal}
              page={pagedPage}
              pageSize={pageSize}
              loading={pagedLoading}
              preparing={preparing}
              onPageChange={onPageChange}
              onFiltersChange={onFiltersChange}
              exportState={exportState}
              onExportAll={onExportAll}
              onExportCsv={() => onExportCsv(activeCategory)}
            />
          )}
        </>
      )}
    </div>
  )
}

function Stat({ label, value, tone, title }: { label: string; value: string | number; tone?: 'blue'; title?: string }) {
  const toneClass = tone === 'blue'
    ? 'bg-primary/10 border border-primary/20'
    : 'bg-muted/50'
  const valueClass = tone === 'blue' ? 'text-sm font-semibold text-primary' : 'text-sm font-semibold'
  const labelClass = tone === 'blue' ? 'text-[10px] text-primary' : 'text-[10px] text-muted-foreground'
  return (
    <div className={`px-2.5 py-1.5 rounded-md ${toneClass}`} title={title}>
      <p className={labelClass}>{label}</p>
      <p className={valueClass}>{value}</p>
    </div>
  )
}

function SkippedStatCard({ label, total, checkedCount, skipped }: {
  label: string
  total: number
  checkedCount: number
  skipped: SkippedCellInfo[]
}) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState({ top: 0, left: 0 })
  const ref = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const closeOnOutside = (event: MouseEvent) => {
      const target = event.target as Node
      if (!ref.current?.contains(target) && !popoverRef.current?.contains(target)) setOpen(false)
    }
    const closeOnScroll = () => setOpen(false)
    document.addEventListener('mousedown', closeOnOutside)
    window.addEventListener('resize', closeOnScroll)
    window.addEventListener('scroll', closeOnScroll, true)
    return () => {
      document.removeEventListener('mousedown', closeOnOutside)
      window.removeEventListener('resize', closeOnScroll)
      window.removeEventListener('scroll', closeOnScroll, true)
    }
  }, [open])

  const toggle = () => {
    if (!open && ref.current) {
      const rect = ref.current.getBoundingClientRect()
      setPosition({
        top: rect.bottom + 6,
        left: Math.max(8, Math.min(rect.left, window.innerWidth - 336)),
      })
    }
    setOpen(prev => !prev)
  }

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={toggle}
        className="w-full px-2.5 py-1.5 rounded-md bg-muted/50 text-left hover:bg-muted"
        title={label}
      >
        <p className="text-[10px] text-muted-foreground">{label}</p>
        <p className="text-sm font-semibold">{total}</p>
      </button>
      {open && total > 0 && createPortal(
        <div
          ref={popoverRef}
          className="fixed z-[3000] w-80 max-w-[calc(100vw-1rem)] rounded-lg bg-card border border-border p-1 shadow-xl"
          style={{ top: position.top, left: position.left }}
        >
          <SkippedCellsNotice
            group="neighborCheck"
            skipped={skipped}
            checkedCount={checkedCount}
            skippedCount={total}
            compact
          />
        </div>,
        document.body
      )}
    </div>
  )
}
