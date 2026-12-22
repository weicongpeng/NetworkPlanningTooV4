/**
 * 小区诊断独立页：按小区生成诊断报告、查看历史报告与规则配置。
 * 与智能问答页分开，聊天框不再占据诊断页；按组隔离由后端保证。
 */
import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Activity, AlertTriangle, ArrowRight, CalendarDays, Database, SlidersHorizontal, X } from 'lucide-react'
import { assistantApi, type DiagnosisReport } from '../../services/api'
import { userCacheSuffix } from '../../utils/cacheKey'
import type { CellSearchItem } from '@shared/types'
import { ReportCard } from './ReportCard'
import { ReportsHistory } from './ReportsHistory'
import { RuleManager } from './RuleManager'

const openReportKey = () => `assistant-open-report:v1${userCacheSuffix()}`

function rememberReport(report: DiagnosisReport | null) {
  try {
    if (report?.report_id) localStorage.setItem(openReportKey(), String(report.report_id))
    else localStorage.removeItem(openReportKey())
  } catch {
    // 隐私模式不可写时退化为仅当前页面有效
  }
}

/** 文本框 + 原生取日期器：占位与显示格式不依赖 WebView2/浏览器 locale。 */
function DiagnosisDateField({ value, onChange, placeholder }: {
  value: string
  onChange: (value: string) => void
  placeholder: string
}) {
  const nativeRef = useRef<HTMLInputElement>(null)
  const normalize = (text: string) => text
    .replace(/[年月.\s]/g, '-').replace(/日/g, '').replace(/\//g, '-')
  return (
    <div className="relative flex items-center">
      <input
        type="text"
        inputMode="numeric"
        value={value.replace(/-/g, '/')}
        placeholder={placeholder}
        onChange={(e) => onChange(normalize(e.target.value))}
        onBlur={() => { if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) onChange('') }}
        className="w-[112px] rounded border border-border bg-background text-foreground px-2 py-1.5 pr-7 text-xs"
      />
      <button type="button" title={placeholder}
        onClick={() => {
          const input = nativeRef.current
          if (!input) return
          try {
            if (typeof input.showPicker === 'function') input.showPicker()
            else input.click()
          } catch {
            input.click()
          }
        }}
        className="absolute right-1 p-0.5 text-muted-foreground hover:text-foreground">
        <CalendarDays size={12} />
      </button>
      <input ref={nativeRef} type="date" value={value} tabIndex={-1}
        onChange={(e) => onChange(e.target.value)}
        className="pointer-events-none absolute inset-0 h-full w-full opacity-0" />
    </div>
  )
}

export function CellDiagnosisPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [diagnoseCell, setDiagnoseCell] = useState('')
  const [cellOptions, setCellOptions] = useState<CellSearchItem[]>([])
  const [cellSearching, setCellSearching] = useState(false)
  const [cellDropOpen, setCellDropOpen] = useState(false)
  const [diagnoseStart, setDiagnoseStart] = useState('')
  const [diagnoseEnd, setDiagnoseEnd] = useState('')
  const [diagnosing, setDiagnosing] = useState(false)
  const [directReport, setDirectReport] = useState<DiagnosisReport | null>(null)
  const [diagnoseError, setDiagnoseError] = useState('')
  const [showRuleManager, setShowRuleManager] = useState(false)
  const [sidebarWidth, setSidebarWidth] = useState(314)
  const skipSearchRef = useRef(false)
  const sidebarDragRef = useRef<{ startX: number; startWidth: number } | null>(null)

  const onSidebarDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    sidebarDragRef.current = { startX: e.clientX, startWidth: sidebarWidth }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onSidebarMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!sidebarDragRef.current) return
    const next = sidebarDragRef.current.startWidth + (e.clientX - sidebarDragRef.current.startX)
    setSidebarWidth(Math.max(240, Math.min(640, next)))
  }
  const onSidebarUp = () => { sidebarDragRef.current = null }

  useEffect(() => {
    if (skipSearchRef.current) { skipSearchRef.current = false; return }
    const keyword = diagnoseCell.trim()
    if (keyword.length < 2) {
      setCellOptions([]); setCellSearching(false); setCellDropOpen(false); return
    }
    setCellDropOpen(true)
    setCellSearching(true)
    const timer = setTimeout(() => {
      assistantApi.searchCells(keyword)
        .then((res) => { setCellOptions(res.cells || []) })
        .catch(() => setCellOptions([]))
        .finally(() => setCellSearching(false))
    }, 300)
    return () => clearTimeout(timer)
  }, [diagnoseCell])

  useEffect(() => {
    assistantApi.getLlmConfig().then((c) => setConfigured(!!c.configured)).catch(() => setConfigured(false))
    let stored: string | null = null
    try { stored = localStorage.getItem(openReportKey()) } catch { /* 忽略不可读 */ }
    if (stored && /^\d+$/.test(stored)) {
      assistantApi.getReport(Number(stored))
        .then((res) => { if (res?.report_id) setDirectReport(res as DiagnosisReport) })
        .catch(() => rememberReport(null))
    }
  }, [])

  const runDiagnose = async () => {
    const cell = diagnoseCell.trim()
    if (!cell || diagnosing) return
    setDiagnosing(true)
    try {
      const res: any = await assistantApi.diagnose({
        cell_name: cell,
        start: diagnoseStart.trim() || undefined,
        end: diagnoseEnd.trim() || undefined,
      })
      if (res.success) {
        setDiagnoseError('')
        setDirectReport(res as DiagnosisReport)
        rememberReport(res as DiagnosisReport)
      } else {
        setDirectReport(null)
        rememberReport(null)
        setDiagnoseError(res.detail || res.error || t('assistant.unknownError'))
      }
    } catch (e: any) {
      setDirectReport(null)
      setDiagnoseError(e?.response?.data?.detail || e.message || t('assistant.unknownError'))
    } finally {
      setDiagnosing(false)
    }
  }

  return (
    <div className="flex h-full p-4">
      <div className="flex flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card">
      {configured === false && (
        <button onClick={() => navigate('/license')}
          className="flex items-start gap-2 text-left px-3 py-2 border-b border-amber-500/20 bg-amber-500/10 text-sm text-warning-foreground hover:bg-amber-500/20">
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          <div className="flex-1">{t('assistant.notConfigured')}</div>
          <ArrowRight size={16} className="mt-0.5 shrink-0" />
        </button>
      )}

      <div className="shrink-0 border-b border-border px-3 py-2.5">
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <Activity size={15} /> {t('assistant.diagnoseTitle')}
        </div>
      </div>

      <div className="flex flex-1 min-h-0">
        <aside style={{ width: sidebarWidth }} className="shrink-0 p-3">
          <ReportsHistory onSelect={(r) => {
            setDiagnoseError('')
            setDirectReport(r)
            rememberReport(r)
          }} onDeleted={(id) => {
            if (directReport?.report_id === id) {
              setDirectReport(null)
              rememberReport(null)
            }
          }} />
        </aside>
        <div role="separator" aria-orientation="vertical" title={t('assistant.resizeSidebar')}
          onPointerDown={onSidebarDown} onPointerMove={onSidebarMove}
          onPointerUp={onSidebarUp} onPointerCancel={onSidebarUp}
          className="w-1.5 shrink-0 cursor-col-resize border-l border-border hover:bg-primary/20" />

        <div className="flex flex-1 min-w-0 flex-col">
          <div className="relative z-30 shrink-0 border-b border-border px-3 py-2.5">
            <div className="flex flex-wrap gap-2">
              <button onClick={() => navigate('/data')}
                title={t('assistant.dataHint')}
                className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary">
                <Database size={12} /> {t('assistant.dataImport')}
              </button>
              <div className="relative w-[504px]">
                <input value={diagnoseCell} onChange={(e) => setDiagnoseCell(e.target.value)}
                  onFocus={() => cellOptions.length > 0 && setCellDropOpen(true)}
                  onBlur={() => setTimeout(() => setCellDropOpen(false), 150)}
                  onKeyDown={(e) => { if (e.key === 'Escape') setCellDropOpen(false) }}
                  placeholder={t('assistant.diagnoseCellPlaceholder')}
                  className="w-full rounded border border-border bg-background text-foreground px-2.5 py-1.5 text-xs focus:outline-none focus:border-primary" />
                {cellDropOpen && (
                  <div className="absolute z-50 left-0 right-0 top-full mt-1 max-h-56 overflow-y-auto rounded border border-border bg-card shadow-lg">
                    {cellSearching && <div className="px-2.5 py-1.5 text-xs text-muted-foreground">{t('assistant.searching')}</div>}
                    {!cellSearching && cellOptions.length === 0 && (
                      <div className="px-2.5 py-1.5 text-xs text-muted-foreground">{t('assistant.noCellMatch')}</div>
                    )}
                    {cellOptions.map((c) => (
                      <button key={`${c.networkType}-${c.cellName}`} type="button"
                        onMouseDown={(e) => {
                          e.preventDefault()
                          skipSearchRef.current = true
                          setDiagnoseCell(c.cellName)
                          setCellDropOpen(false)
                        }}
                        className="block w-full text-left px-2.5 py-1.5 text-xs text-foreground hover:bg-muted">
                        <span className="font-medium">{c.cellName}</span>
                        <span className="ml-2 opacity-60">{c.networkType} · {c.siteName || '—'}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button onClick={runDiagnose} disabled={!diagnoseCell.trim() || diagnosing}
                className="rounded bg-primary text-primary-foreground px-3 py-1.5 text-xs hover:opacity-90 disabled:opacity-50">
                {diagnosing ? t('assistant.loading') : t('assistant.diagnoseButton')}
              </button>
              <DiagnosisDateField value={diagnoseStart} onChange={setDiagnoseStart}
                placeholder={t('assistant.datePlaceholder')} />
              <DiagnosisDateField value={diagnoseEnd} onChange={setDiagnoseEnd}
                placeholder={t('assistant.datePlaceholder')} />
              <button onClick={() => setShowRuleManager(true)}
                className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary">
                <SlidersHorizontal size={12} /> {t('assistant.ruleManagerEntry')}
              </button>
            </div>
          </div>

          <div className={`flex-1 min-h-0 overflow-y-auto space-y-4 ${directReport ? 'p-0' : 'p-4'}`}>
            {directReport && (
              <div className="relative">
                <button onClick={() => { setDirectReport(null); rememberReport(null) }} title={t('assistant.closeReport')}
                  className="absolute right-2 top-2 z-10 rounded p-1 text-muted-foreground hover:text-foreground">
                  <X size={14} />
                </button>
                <ReportCard report={directReport} stickyHeader />
              </div>
            )}
            {!directReport && diagnoseError && (
              <div role="alert" className="rounded border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {t('assistant.errorPrefix')}：{diagnoseError}
              </div>
            )}
            {!directReport && !diagnoseError && (
              <div className="h-full flex flex-col items-center justify-center text-center gap-2 text-muted-foreground">
                <Database size={36} />
                <div className="text-sm">{t('assistant.diagnoseHint')}</div>
              </div>
            )}
          </div>
        </div>
      </div>
      </div>

      {showRuleManager && <RuleManager onClose={() => setShowRuleManager(false)} />}
    </div>
  )
}
