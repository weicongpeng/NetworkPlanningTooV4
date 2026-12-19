/**
 * 网优助手页面
 * - 对话查基站参数/小区指标/周边站点/全量工参（Function Calling，数值全部来自后端）
 * - 每条回答带「图表 / 明细表 / 取数配方」三段，图上数字与明细同源、可核对
 * - 数据导入与管理统一在【数据管理】页完成；只读助手，不提供参数修改入口
 * - 配色一律用主题语义 token（项目主题只切 CSS 变量、不加 .dark 类，dark: 变体不生效）
 */
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Bot, Send, Database, AlertTriangle, Loader2, ArrowRight, Table2, Receipt, History, X, SlidersHorizontal, CalendarDays } from 'lucide-react'
import { assistantApi, type AssistantArtifact, type AssistantProvenance, type DiagnosisReport } from '../services/api'
import type { CellSearchItem } from '@shared/types'
import { ChartRenderer } from './assistant/Charts'
import { ReportCard } from './assistant/ReportCard'
import { ReportsHistory } from './assistant/ReportsHistory'
import { RuleManager } from './assistant/RuleManager'

type Msg = { role: 'user' | 'assistant'; content: string; artifacts?: AssistantArtifact[] }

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

export function AssistantPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [messages, setMessages] = useState<Msg[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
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
  const [showHistory, setShowHistory] = useState(false)
  const [showRuleManager, setShowRuleManager] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const skipSearchRef = useRef(false)
  const historyButtonRef = useRef<HTMLButtonElement>(null)
  const historyPanelRef = useRef<HTMLDivElement>(null)

  // 历史报告面板：点面板/按钮以外区域即收起（mousedown 先于 click，toggle 按钮不受影响）
  useEffect(() => {
    if (!showHistory) return
    const handler = (e: MouseEvent) => {
      const target = e.target as Node
      if (historyButtonRef.current?.contains(target) || historyPanelRef.current?.contains(target)) return
      setShowHistory(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [showHistory])

  // 诊断小区名模糊检索：输入 ≥2 字符后防抖拉取下拉候选
  useEffect(() => {
    // 点选候选项回填时不再触发检索，否则下拉会在关闭后重新弹出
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
  }, [])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, loading])

  const send = async (text: string) => {
    const q = text.trim()
    if (!q || loading) return
    const history: Msg[] = [...messages, { role: 'user', content: q }]
    setMessages(history)
    setInput('')
    setLoading(true)
    try {
      const res = await assistantApi.chat(history.map((m) => ({ role: m.role, content: m.content })))
      if (!res.configured) {
        setMessages((m) => [...m, { role: 'assistant', content: res.message || t('assistant.notConfiguredShort') }])
      } else {
        setMessages((m) => [...m, { role: 'assistant', content: res.reply, artifacts: res.artifacts }])
      }
    } catch (e: any) {
      setMessages((m) => [...m, {
        role: 'assistant',
        content: `${t('assistant.errorPrefix')}：${e?.response?.data?.detail || e.message || t('assistant.unknownError')}`,
      }])
    } finally {
      setLoading(false)
    }
  }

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
      } else {
        setDirectReport(null)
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
    <div className="flex flex-col h-full p-4 gap-3">
      {configured === false && (
        <button
          onClick={() => navigate('/license')}
          className="flex items-start gap-2 text-left rounded-lg px-3 py-2 border border-amber-500/20 bg-amber-500/10 text-sm text-warning-foreground hover:border-amber-500/50"
        >
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          <div className="flex-1">{t('assistant.notConfigured')}</div>
          <ArrowRight size={16} className="mt-0.5 shrink-0" />
        </button>
      )}

      {/* 诊断报告直连入口：无需先让模型路由，按组隔离由后端保证 */}
      <div className="rounded-lg border border-border bg-card px-3 py-2.5 space-y-2">
        <div className="text-sm font-medium text-foreground">{t('assistant.diagnoseTitle')}</div>
        <div className="flex flex-wrap gap-2">
          <button onClick={() => navigate('/data')}
            title={t('assistant.dataHint')}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary">
            <Database size={12} /> {t('assistant.dataImport')}
          </button>
          <div className="relative flex-1 min-w-[180px]">
            <input value={diagnoseCell} onChange={(e) => setDiagnoseCell(e.target.value)}
              onFocus={() => cellOptions.length > 0 && setCellDropOpen(true)}
              onBlur={() => setTimeout(() => setCellDropOpen(false), 150)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setCellDropOpen(false)
              }}
              placeholder={t('assistant.diagnoseCellPlaceholder')}
              className="w-full rounded border border-border bg-background text-foreground px-2.5 py-1.5 text-xs focus:outline-none focus:border-primary" />
            {cellDropOpen && (
              <div className="absolute z-20 left-0 right-0 top-full mt-1 max-h-56 overflow-y-auto rounded border border-border bg-card shadow-lg">
                {cellSearching && <div className="px-2.5 py-1.5 text-xs text-muted-foreground">{t('assistant.searching')}</div>}
                {!cellSearching && cellOptions.length === 0 && (
                  <div className="px-2.5 py-1.5 text-xs text-muted-foreground">{t('assistant.noCellMatch')}</div>
                )}
                {cellOptions.map((c) => (
                  <button key={`${c.networkType}-${c.cellName}`}
                    type="button"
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
          <button ref={historyButtonRef} onClick={() => setShowHistory(v => !v)}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1.5 text-xs text-muted-foreground hover:border-primary hover:text-primary">
            <History size={12} /> {t('assistant.reportHistory')}
          </button>
        </div>
        {showHistory && (
          <div ref={historyPanelRef}>
            <ReportsHistory onSelect={(r) => { setDiagnoseError(''); setDirectReport(r); setShowHistory(false) }} />
          </div>
        )}
      </div>

      <div ref={scrollRef} className="flex-1 overflow-y-auto rounded-lg border border-border bg-card p-4 space-y-4">
        {directReport && (
          <div className="relative">
            <button onClick={() => setDirectReport(null)} title={t('assistant.closeReport')}
              className="absolute right-2 top-2 z-10 rounded p-1 text-muted-foreground hover:text-foreground">
              <X size={14} />
            </button>
            <ReportCard report={directReport} />
          </div>
        )}
        {!directReport && diagnoseError && (
          <div role="alert" className="rounded border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {t('assistant.errorPrefix')}：{diagnoseError}
          </div>
        )}
        {messages.length === 0 && (
          <div className="h-full flex flex-col items-center justify-center text-center gap-4 text-muted-foreground">
            <Bot size={40} />
            <div className="text-sm max-w-2xl">{t('assistant.emptyHint')}</div>
          </div>
        )}
        {messages.map((m, i) => (
          <div key={i} className={`flex gap-3 ${m.role === 'user' ? 'flex-row-reverse' : ''}`}>
            <div className={`shrink-0 w-8 h-8 rounded-full flex items-center justify-center ${
              m.role === 'user'
                ? 'bg-primary text-primary-foreground'
                : 'bg-secondary text-secondary-foreground'}`}>
              {m.role === 'user' ? <Database size={16} /> : <Bot size={16} />}
            </div>
            <div className={`max-w-[85%] rounded-lg px-4 py-2.5 text-sm whitespace-pre-wrap ${
              m.role === 'user'
                ? 'bg-primary text-primary-foreground'
                : 'bg-muted text-foreground'}`}>
              {m.content}
              {m.artifacts?.map((a, ai) => <ArtifactView key={ai} artifact={a} />)}
            </div>
          </div>
        ))}
        {loading && (
          <div className="flex gap-3 items-center text-muted-foreground text-sm">
            <Loader2 size={16} className="animate-spin" /> {t('assistant.loading')}
          </div>
        )}
      </div>

      <div className="flex gap-2 rounded-lg border border-border bg-card px-3 py-2.5">
        <input
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && send(input)}
          className="flex-1 rounded border border-border bg-background text-foreground px-2.5 py-1.5 text-xs focus:outline-none focus:border-primary placeholder:text-muted-foreground"
        />
        <button
          onClick={() => send(input)}
          disabled={loading || !input.trim()}
          className="flex items-center gap-1.5 rounded bg-primary text-primary-foreground px-3 py-1.5 text-xs hover:opacity-90 disabled:opacity-50"
        >
          <Send size={15} /> {t('assistant.send')}
        </button>
      </div>

      {showRuleManager && <RuleManager onClose={() => setShowRuleManager(false)} />}
    </div>
  )
}

function ArtifactView({ artifact }: { artifact: AssistantArtifact }) {
  const { t } = useTranslation()
  const [showTable, setShowTable] = useState(false)
  const [showRecipe, setShowRecipe] = useState(false)
  const charts = artifact.charts || []
  const table = artifact.table
  const prov = artifact.provenance
  const hasPanel = (table?.rows?.length || 0) > 0 || !!prov

  return (
    <div className="mt-2 space-y-2">
      {artifact.report && <ReportCard report={artifact.report} />}
      {charts.map((c, i) => <ChartRenderer key={i} chart={c} />)}

      {hasPanel && (
        <div className="flex flex-wrap gap-2 text-xs">
          {!!table?.rows?.length && (
            <button onClick={() => setShowTable((v) => !v)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary">
              <Table2 size={13} /> {t('assistant.details')}（{prov?.row_count ?? table.rows.length}）
            </button>
          )}
          {!!prov && (
            <button onClick={() => setShowRecipe((v) => !v)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary">
              <Receipt size={13} /> {t('assistant.recipe')}
            </button>
          )}
        </div>
      )}

      {showTable && table && (
        <div className="max-h-72 overflow-auto rounded border border-border">
          <table className="min-w-full text-xs npt-resizable">
            <thead className="sticky top-0 bg-muted text-muted-foreground">
              <tr>
                {table.columns.map((c) => (
                  <th key={c} className="px-2 py-1.5 text-left font-medium whitespace-nowrap">{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, ri) => (
                <tr key={ri} className="border-t border-border">
                  {table.columns.map((c) => (
                    <td key={c} className="px-2 py-1 whitespace-nowrap text-foreground">{formatCell(row[c])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showRecipe && prov && <RecipePanel prov={prov} />}
    </div>
  )
}

function RecipePanel({ prov }: { prov: AssistantProvenance }) {
  const { t } = useTranslation()
  const timeText = prov.time_range?.start || prov.time_range?.end
    ? `${prov.time_range?.start || '—'} ~ ${prov.time_range?.end || '—'}`
    : t('assistant.allTime')
  return (
    <div className="rounded border border-border bg-card p-2.5 text-[11px] leading-5 text-muted-foreground space-y-0.5">
      <div><span className="opacity-70">{t('assistant.dataset')}：</span>{prov.dataset_label}</div>
      <div><span className="opacity-70">{t('assistant.timeRange')}：</span>{timeText}{prov.granularity ? ` · ${prov.granularity}` : ''}</div>
      {!!prov.dimensions?.length && (
        <div><span className="opacity-70">{t('assistant.groupBy')}：</span>{prov.dimensions.join('、')}</div>
      )}
      {!!prov.filters?.length && (
        <div><span className="opacity-70">{t('assistant.filters')}：</span>
          {prov.filters.map((f) => `${f.field} ${f.op} ${Array.isArray(f.value) ? f.value.join(',') : f.value ?? ''}`).join('；')}
        </div>
      )}
      <div><span className="opacity-70">{t('assistant.aggregation')}：</span>
        {prov.metrics.map((m) => `${m.metric}=${m.aggregation}${m.unit ? `(${m.unit})` : ''}`).join('；') || '—'}
      </div>
      <div><span className="opacity-70">{t('assistant.performance')}：</span>
        {t('assistant.rowsCount', { count: prov.row_count })} · {prov.elapsed_ms}ms · limit {prov.limit}
      </div>
      {!!prov.degraded?.length && (
        <div className="text-warning-foreground">{t('assistant.degraded')}：{prov.degraded.join('；')}</div>
      )}
      {prov.metrics.some((m) => m.source) && (
        <div className="opacity-70">{t('assistant.source')}：{prov.metrics.map((m) => m.source).filter(Boolean).join('；')}</div>
      )}
    </div>
  )
}

function formatCell(v: any): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'number') {
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 10000) / 10000)
  }
  return String(v)
}
