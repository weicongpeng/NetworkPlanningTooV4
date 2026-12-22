/** 同组历史诊断报告列表（按组隔离，后端保证）。 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { History, RefreshCw, Search, Trash2 } from 'lucide-react'
import { assistantApi, type DiagnosisReport, type DiagnosisReportSummary } from '../../services/api'

export function ReportsHistory({ onSelect, onDeleted }: {
  onSelect: (report: DiagnosisReport) => void
  onDeleted?: (id: number) => void
}) {
  const { t } = useTranslation()
  const [items, setItems] = useState<DiagnosisReportSummary[]>([])
  const [selected, setSelected] = useState<number[]>([])
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await assistantApi.listReports()
      setItems(res.data || [])
      setSelected([])
    } catch (e: any) {
      setError(e?.response?.data?.detail || e.message || t('assistant.unknownError'))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => { load() }, [load])

  const open = async (id: number) => {
    try {
      const report = await assistantApi.getReport(id)
      onSelect(report)
    } catch (e: any) {
      setError(e?.response?.data?.detail || e.message || t('assistant.unknownError'))
    }
  }

  const toggle = (id: number) => {
    setSelected(prev => prev.includes(id) ? prev.filter(value => value !== id) : [...prev, id])
  }

  const remove = async (ids: number[]) => {
    if (!ids.length || busy) return
    setBusy(true)
    setError('')
    try {
      await (ids.length === 1
        ? assistantApi.deleteReport(ids[0])
        : assistantApi.deleteReports(ids))
      setItems(prev => prev.filter(item => !ids.includes(item.report_id)))
      setSelected(prev => prev.filter(id => !ids.includes(id)))
      ids.forEach(id => onDeleted?.(id))
    } catch (e: any) {
      setError(e?.response?.data?.detail || e.message || t('assistant.unknownError'))
    } finally {
      setBusy(false)
    }
  }

  const keyword = query.trim().toLowerCase()
  const visible = keyword
    ? items.filter(item => [item.cell_name, item.created_at, item.conclusion]
        .some(value => value?.toLowerCase().includes(keyword)))
    : items
  const allSelected = visible.length > 0 && visible.every(item => selected.includes(item.report_id))

  return (
    <aside className="flex h-full flex-col text-xs">
      <div className="flex items-center justify-between mb-2 shrink-0">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <History size={14} /> {t('assistant.reportHistory')} ({items.length})
        </span>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <button onClick={load} disabled={loading || busy}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> {t('assistant.refresh')}
          </button>
          <label className="inline-flex items-center gap-1 text-muted-foreground">
            <input type="checkbox" checked={allSelected}
              onChange={() => setSelected(allSelected
                ? selected.filter(id => !visible.some(item => item.report_id === id))
                : [...new Set([...selected, ...visible.map(item => item.report_id)])])}
              disabled={!visible.length || busy} aria-label={t('assistant.reportSelectAll')} />
            {t('assistant.reportSelectAll')}
          </label>
          <button onClick={() => remove(selected)} disabled={!selected.length || busy}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
            <Trash2 size={12} /> {t('assistant.reportDeleteSelected')}
          </button>
        </div>
      </div>
      {error && <div className="text-warning-foreground mb-2">{error}</div>}
      <div className="relative mb-2">
        <Search size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <input value={query} onChange={e => setQuery(e.target.value)}
          placeholder={t('assistant.reportSearchPlaceholder')}
          aria-label={t('assistant.reportSearchPlaceholder')}
          className="w-full rounded border border-border bg-background text-foreground pl-7 pr-2 py-1.5 text-xs focus:outline-none focus:border-primary" />
      </div>
      <div className="flex-1 min-h-0 space-y-1.5 overflow-y-auto">
        {visible.length === 0 && !loading && (
          <div className="opacity-70">{keyword ? t('assistant.noReportMatch') : t('assistant.noReports')}</div>
        )}
        {visible.map(item => (
          <div key={item.report_id}
            className="rounded border border-border px-2 py-1.5 hover:border-primary">
            <div className="flex items-start gap-2">
              <button onClick={() => open(item.report_id)} className="flex-1 min-w-0 text-left">
                <span className="block truncate text-foreground">{item.cell_name}</span>
                <span className="block truncate text-[10px] opacity-60">{item.created_at}</span>
              </button>
              <input type="checkbox" checked={selected.includes(item.report_id)}
                onChange={() => toggle(item.report_id)}
                disabled={busy} aria-label={`${t('assistant.reportDelete')} ${item.cell_name}`} />
              <button onClick={() => remove([item.report_id])} disabled={busy}
                title={t('assistant.reportDelete')}
                aria-label={`${t('assistant.reportDelete')} ${item.cell_name}`}
                className="rounded px-1 text-muted-foreground hover:text-warning-foreground disabled:opacity-50">
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </aside>
  )
}
