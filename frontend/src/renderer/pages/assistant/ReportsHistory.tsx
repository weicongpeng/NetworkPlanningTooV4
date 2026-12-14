/** 同组历史诊断报告列表（按组隔离，后端保证）。 */
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { History, RefreshCw } from 'lucide-react'
import { assistantApi, type DiagnosisReport, type DiagnosisReportSummary } from '../../services/api'

export function ReportsHistory({ onSelect }: { onSelect: (report: DiagnosisReport) => void }) {
  const { t } = useTranslation()
  const [items, setItems] = useState<DiagnosisReportSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await assistantApi.listReports()
      setItems(res.data || [])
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

  return (
    <div className="rounded-lg border border-border bg-card p-3 text-xs">
      <div className="flex items-center justify-between mb-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <History size={14} /> {t('assistant.reportHistory')}
        </span>
        <button onClick={load} disabled={loading}
          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> {t('assistant.refresh')}
        </button>
      </div>
      {error && <div className="text-warning-foreground mb-2">{error}</div>}
      <div className="space-y-1.5 max-h-64 overflow-y-auto">
        {items.length === 0 && !loading && <div className="opacity-70">{t('assistant.noReports')}</div>}
        {items.map(item => (
          <button key={item.report_id} onClick={() => open(item.report_id)}
            className="w-full text-left rounded border border-border px-2 py-1.5 hover:border-primary">
            <div className="text-foreground">{item.cell_name} · {item.created_at}</div>
            <div className="opacity-70">
              {t('assistant.reportHitCount', { count: item.hit_count })}
              {item.conclusion ? ` · ${item.conclusion.slice(0, 60)}` : ''}
            </div>
          </button>
        ))}
      </div>
    </div>
  )
}
