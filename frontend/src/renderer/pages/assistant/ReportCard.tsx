/**
 * 诊断报告卡：按固定槽位分段渲染，证据可展开；配色仅用主题语义 token。
 */
import { useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { FileText, Table2, BellRing, Activity, ListChecks, Download } from 'lucide-react'
import type { DiagnosisReport } from '../../services/api'
import { ChartRenderer } from './Charts'
import { exportReportExcel, exportReportMarkdown } from './ReportExport'

function Section({ title, icon, children, defaultOpen = false }: {
  title: string; icon: ReactNode; children: ReactNode; defaultOpen?: boolean
}) {
  return (
    <details open={defaultOpen} className="rounded border border-border bg-card">
      <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-foreground flex items-center gap-2">
        {icon}{title}
      </summary>
      <div className="px-3 pb-3 pt-1 text-xs text-muted-foreground space-y-1.5">{children}</div>
    </details>
  )
}

function KV({ label, value }: { label: string; value: unknown }) {
  if (value === null || value === undefined || value === '') return null
  return <span className="inline-block mr-3">{label}：<span className="text-foreground">{String(value)}</span></span>
}

export function ReportCard({ report }: { report: DiagnosisReport }) {
  const { t } = useTranslation()
  const [exporting, setExporting] = useState(false)
  const window = report.window || {}
  const identity = report.identity || {}
  const params = report.params || {}
  const alarms = report.alarms || {}
  const kpi = report.kpi || {}
  const findings = report.findings || []
  const hits = findings.filter(f => f.status === 'hit')

  const doMarkdown = async () => {
    setExporting(true)
    try { await exportReportMarkdown(report) } finally { setExporting(false) }
  }

  return (
    <div className="mt-2 space-y-2 rounded-lg border border-primary/30 bg-background/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-sm font-medium text-foreground">
          {t('assistant.reportTitle')}：{report.cell_name} · {window.start || '—'} ~ {window.end || '—'}
          {report.report_id ? <span className="ml-2 opacity-60">#{report.report_id}</span> : null}
        </div>
        <div className="flex gap-1.5">
          <button onClick={doMarkdown} disabled={exporting || !report.report_id}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
            <FileText size={12} /> {t('assistant.exportMarkdown')}
          </button>
          <button onClick={() => exportReportExcel(report)}
            className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary">
            <Download size={12} /> {t('assistant.exportExcel')}
          </button>
        </div>
      </div>

      <Section title={t('assistant.reportIdentity')} icon={<FileText size={14} />}>
        <div className="flex flex-wrap gap-y-1">
          {Object.entries(identity).filter(([k]) => k !== 'found').map(([k, v]) =>
            <KV key={k} label={k} value={v} />)}
        </div>
        {!identity.found && <div>{identity.message || t('assistant.noData')}</div>}
      </Section>

      <Section title={t('assistant.reportParams')} icon={<Table2 size={14} />}>
        {params.found ? (
          <>
            {(params.rows || []).slice(0, 20).map(row => (
              <div key={row.name}>
                {row.name}：{String(row.value)}
                {row.anomaly && <span className="ml-2 text-warning-foreground">[{row.anomaly}]</span>}
              </div>
            ))}
            <div className="opacity-70">{t('assistant.thresholdDraft')}</div>
          </>
        ) : <div>{params.message || t('assistant.noData')}</div>}
      </Section>

      <Section title={t('assistant.reportAlarms')} icon={<BellRing size={14} />}>
        {alarms.available ? (
          <>
            <div className="font-medium">{t('assistant.alarmCellLevel')}</div>
            {(alarms.cell_alarms || []).map((a, i) => (
              <div key={i}>{String(a.occur_time)} · {String(a.alarm_name)} · {String(a.severity_label)}
                {a.affects_service ? <span className="ml-1 text-warning-foreground">[{t('assistant.alarmAffects')}]</span> : null}
              </div>
            ))}
            <div className="font-medium pt-1">{t('assistant.alarmSiteLevel')}</div>
            {(alarms.site_alarms || []).slice(0, 10).map((a, i) => (
              <div key={i}>{String(a.occur_time)} · {String(a.alarm_name)} · {String(a.severity_label)}</div>
            ))}
            {alarms.note && <div className="opacity-70">{alarms.note}</div>}
          </>
        ) : <div>{alarms.message || t('assistant.noData')}</div>}
      </Section>

      <Section title={t('assistant.reportKpi')} icon={<Activity size={14} />} defaultOpen>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {(kpi.rows || []).map(row => (
            <span key={row.metric_id}>{row.name}：<span className="text-foreground">{row.value}{row.unit}</span>
              {row.baseline !== null && row.baseline !== undefined
                ? <span className="ml-1 opacity-70">（{t('assistant.baseline')} {String(row.baseline)}）</span> : null}
            </span>
          ))}
        </div>
        {(kpi.charts || []).slice(0, 6).map((chart, i) => <ChartRenderer key={i} chart={chart} />)}
        {(kpi.notes || []).map((note, i) => <div key={i} className="text-warning-foreground">{note}</div>)}
      </Section>

      <Section title={`${t('assistant.reportFindings')}（${hits.length}）`} icon={<ListChecks size={14} />} defaultOpen>
        {(report.findings || []).map(f => (
          <div key={f.id} className="rounded border border-border px-2 py-1.5">
            <div className="text-foreground">
              [{f.id}] {f.scene} · {f.status_label}
              {f.threshold_status === 'draft' && <span className="ml-1 text-warning-foreground">{t('assistant.thresholdDraft')}</span>}
            </div>
            {f.evidence.map(e => (
              <div key={e.id} className="pl-3 opacity-80">
                {e.id} {e.label} {e.value}{e.unit} {e.op} {e.threshold}
              </div>
            ))}
          </div>
        ))}
      </Section>

      <Section title={t('assistant.reportConclusion')} icon={<FileText size={14} />} defaultOpen>
        <div className="text-foreground whitespace-pre-wrap">{report.narrative?.conclusion || '—'}</div>
        {(report.narrative?.suggestions || []).map((s, i) => (
          <div key={i} className="pl-2">- {s.text} <span className="opacity-60">{(s.evidence || []).join(' ')}</span></div>
        ))}
        {(report.similar_cases || []).length > 0 && (
          <div className="pt-1 opacity-70">
            {t('assistant.similarCases')}：{(report.similar_cases || []).map(c =>
              `${c.cell_name}(${(c.overlap * 100).toFixed(0)}%)`).join('、')}
          </div>
        )}
      </Section>
    </div>
  )
}
