/**
 * 诊断报告卡：按固定槽位分段渲染，证据可展开；配色仅用主题语义 token。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { FileText, Table2, BellRing, Activity, ListChecks, Download, MapPin, ChevronDown, Loader2, Share2 } from 'lucide-react'
import { assistantApi, imApi, type DiagnosisReport, type NearbyMapResponse } from '../../services/api'
import { buildSharedReportUrl, getShareBaseUrl } from '../../services/shareLink'
import { useToastStore } from '../../store/toastStore'
import { ImForwardDialog } from '../../components/Im/ImForwardDialog'
import { ChartRenderer } from './Charts'
import { MiniMap, type MapViewState } from './MiniMap'
import { PlanningSection } from './PlanningSection'
import {
  captureReportSnapshots, comparisonSymbol, exportReportPdf, exportReportWord,
} from './ReportExport'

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

/** KPI 数值展示：百分比加 %、计数去单位，统一保留 2 位小数 */
function formatKpiValue(row: { value: number | null | undefined; unit?: string }): string {
  if (row.value === null || row.value === undefined) return '—'
  const v = Number(row.value)
  if (!Number.isFinite(v)) return String(row.value)
  const text = v.toFixed(2)
  const unit = (row.unit || '').trim().toLowerCase()
  if (unit === 'percent' || unit === '%') return `${text}%`
  if (['count', '个', '条', '次'].includes(unit) || !unit) return text
  return `${text}${row.unit}`
}

/** 规则证据沿用指标元数据的 percent 单位，展示时统一为 % */
function formatEvidenceUnit(unit?: string): string {
  const normalized = (unit || '').trim().toLowerCase()
  return normalized === 'percent' || normalized === '%' ? '%' : unit || ''
}

/** 规则证据：百分比保留 2 位小数，0/100 显示为整数，其余单位原样。 */
function formatEvidenceValue(value: unknown, unit?: string): string {
  const normalized = (unit || '').trim().toLowerCase()
  const numeric = Number(value)
  if ((normalized === 'percent' || normalized === '%') && Number.isFinite(numeric)) {
    if (numeric === 0 || numeric === 100) return `${numeric}%`
    return `${numeric.toFixed(2)}%`
  }
  return `${value ?? ''}${formatEvidenceUnit(unit)}`
}

/** 关键性能指标按日横向展开：行=指标，列=日期，末列=窗口汇总 */
function kpiDailyTable(kpi: DiagnosisReport['kpi'], t: (key: string) => string) {
  const metrics = kpi?.rows || []
  const trend = kpi?.trend || []
  const dates = trend.map(row => String(row?.['时间(日)'] ?? '')).filter(Boolean)
  const valueHeader = t('assistant.reportKpiValue')
  if (!dates.length) {
    return {
      headers: [t('assistant.reportKpiMetric'), valueHeader],
      rows: metrics.map(row => [row.name, formatKpiValue(row)]),
    }
  }
  const byDate = new Map(trend.map(row => [String(row['时间(日)']), row]))
  const dateHeaders = dates.map(date => {
    const interval = byDate.get(date)?.['忙时时段']
    // 忙时段由后端给出（如 16:00-17:00），表头只展示起始时间，兼容 - / ~ 两种分隔符
    const start = interval ? String(interval).split(/[-~～]/)[0].trim() : ''
    return start ? `${date} ${start}` : date
  })
  return {
    headers: [t('assistant.reportKpiMetric'), ...dateHeaders, valueHeader],
    rows: metrics.map(row => [
      row.name,
      ...dates.map(date => formatKpiValue({
        value: byDate.get(date)?.[row.metric_id] as number | undefined,
        unit: row.unit,
      })),
      formatKpiValue(row),
    ]),
  }
}

/** 结论按句末标点/换行拆段，避免长句挤成一整块 */
function splitConclusion(text: string): string[] {
  return (text.match(/[^。！？!?\n]+[。！？!?]?/g) || [])
    .map(part => part.trim())
    .filter(Boolean)
}

/** 报告内小表格：仅用主题 token 配色 */
function DataTable({ headers, rows }: {
  headers: string[]
  rows: ReactNode[][]
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-left">
        <thead>
          <tr className="border-b border-border">
            {headers.map((h) => (
              <th key={h} className="px-2 py-1 font-medium opacity-70 whitespace-nowrap">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={i} className="border-b border-border/60">
              {row.map((cell, j) => (
                <td key={j} className={`px-2 py-1 whitespace-nowrap ${j === 0 ? 'opacity-80' : 'text-foreground'}`}>
                  {cell === null || cell === undefined ? '—' : cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function ReportCard({ report, initialGranularity, initialMapView,
  initialNetworkTypes, initialNearbyData }: {
  report: DiagnosisReport
  initialGranularity?: 'busy_hour' | 'day'
  initialMapView?: MapViewState | null
  initialNetworkTypes?: Record<string, boolean> | null
  initialNearbyData?: NearbyMapResponse | null
}) {
  const { t } = useTranslation()
  const toast = useToastStore(s => s.show)
  const rootRef = useRef<HTMLDivElement>(null)
  const [exporting, setExporting] = useState(false)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const exportMenuRef = useRef<HTMLDivElement>(null)
  const [shareOpen, setShareOpen] = useState(false)
  const shareMenuRef = useRef<HTMLDivElement>(null)
  const [shareBusy, setShareBusy] = useState(false)
  const [shareMessage, setShareMessage] = useState('')
  const [forwardOpen, setForwardOpen] = useState(false)
  const [conversations, setConversations] = useState<any[]>([])
  const [shareLink, setShareLink] = useState('')
  const [shareToken, setShareToken] = useState('')
  const [granularity, setGranularity] = useState<'busy_hour' | 'day'>(
    initialGranularity ?? (report.kpi?.granularity === 'day' ? 'day' : 'busy_hour'))
  // 视野只作为分享快照的采集值：若用 state 回传给 MiniMap 的 initialView，
  // moveend → setView 会形成回环，用户一拖动地图就被重置，表现为无法平移。
  const mapViewRef = useRef<MapViewState | null>(initialMapView ?? null)
  const nearbyDataRef = useRef<NearbyMapResponse | null>(initialNearbyData ?? null)
  const onNearbyData = useCallback((data: NearbyMapResponse) => { nearbyDataRef.current = data }, [])
  const [networkTypes, setNetworkTypes] = useState<Record<string, boolean>>(
    initialNetworkTypes ?? { LTE: true, NR: true })
  const onMapViewChange = useCallback((view: MapViewState) => { mapViewRef.current = view }, [])
  const [kpiOverride, setKpiOverride] = useState<DiagnosisReport['kpi']>()
  const [switchingKpi, setSwitchingKpi] = useState(false)
  const [granularityError, setGranularityError] = useState(false)
  const window = report.window || {}
  const identity = report.identity || {}
  const params = report.params || {}
  const alarms = report.alarms || {}
  const kpi = kpiOverride ?? report.kpi ?? {}
  const findings = report.findings || []
  const hits = findings.filter(f => f.status === 'hit')

  useEffect(() => {
    if (!exportMenuOpen) return
    const handler = (e: MouseEvent) => {
      if (!exportMenuRef.current?.contains(e.target as Node)) setExportMenuOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [exportMenuOpen])

  useEffect(() => {
    if (!shareOpen) return
    const handler = (e: MouseEvent) => {
      if (!shareMenuRef.current?.contains(e.target as Node)) setShareOpen(false)
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [shareOpen])

  useEffect(() => {
    setGranularity(initialGranularity ?? (report.kpi?.granularity === 'day' ? 'day' : 'busy_hour'))
    setKpiOverride(undefined)
    setGranularityError(false)
  }, [report.report_id, report.cell_name, report.kpi?.granularity, initialGranularity])

  const switchGranularity = async (next: 'busy_hour' | 'day') => {
    if (next === granularity || switchingKpi || !report.cell_name) return
    setSwitchingKpi(true)
    setGranularityError(false)
    try {
      const res = await assistantApi.recomputeKpi({
        cell_name: report.cell_name, granularity: next,
        start: window.start || undefined, end: window.end || undefined,
      })
      if (res.success && res.kpi) {
        setKpiOverride(res.kpi)
        setGranularity(next)
      } else {
        setGranularityError(true)
      }
    } catch {
      setGranularityError(true)
    } finally {
      setSwitchingKpi(false)
    }
  }

  const doExport = async (kind: 'word' | 'pdf') => {
    setExporting(true)
    try {
      const snapshots = await captureReportSnapshots(rootRef.current)
      if (kind === 'word') await exportReportWord(report, kpi, snapshots)
      else await exportReportPdf(report, kpi, snapshots)
    } finally {
      setExporting(false)
    }
  }

  const createShareLink = async () => {
    if (!report.report_id) throw new Error('报告尚未保存')
    const res = await assistantApi.publishReportShare(report.report_id, report, {
      map_view: mapViewRef.current,
      kpi_granularity: granularity,
      network_types: networkTypes,
      nearby_map: nearbyDataRef.current,
    })
    setShareToken(res.token)
    return buildSharedReportUrl(res.token, await getShareBaseUrl())
  }

  const copyText = async (text: string): Promise<boolean> => {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch { /* 无剪贴板权限时退回手工复制 */ }
    }
    try {
      const input = document.createElement('textarea')
      input.value = text
      document.body.appendChild(input)
      input.select()
      const copied = document.execCommand('copy')
      input.remove()
      return copied
    } catch {
      return false
    }
  }

  const copyShareLink = async () => {
    setShareBusy(true)
    setShareOpen(false)
    setShareMessage('')
    try {
      const link = await createShareLink()
      setShareLink(link)
      const copied = await copyText(link)
      setShareMessage(copied ? t('assistant.shareLinkCopied') : link)
      if (copied) toast(t('assistant.shareLinkCopied'))
    } catch (error) {
      console.error('[ReportCard] 生成分享链接失败', error)
      setShareMessage(t('assistant.shareLinkFailed'))
      toast(t('assistant.shareLinkFailed'))
    } finally {
      setShareBusy(false)
    }
  }

  const openForward = async () => {
    setShareBusy(true)
    setShareOpen(false)
    setShareMessage('')
    try {
      const link = await createShareLink()
      setShareLink(link)
      const res = await imApi.conversations()
      setConversations(res?.data?.items || [])
      setForwardOpen(true)
    } catch (error) {
      console.error('[ReportCard] 分享给成员失败', error)
      setShareMessage(t('assistant.shareLinkFailed'))
      toast(t('assistant.shareLinkFailed'))
    } finally {
      setShareBusy(false)
    }
  }

  const confirmForward = async (ids: number[]) => {
    let ok = true
    const payload = {
      report_id: report.report_id,
      cell_name: report.cell_name || '',
      ...(shareToken ? { share_token: shareToken } : {}),
    }
    for (const id of ids) {
      try {
        await imApi.send(id, {
          kind: 'diagnosis_report', content_text: JSON.stringify(payload),
        })
      } catch {
        ok = false
      }
    }
    return ok
  }

  return (
    <div ref={rootRef} className="mt-2 space-y-2 rounded-lg border border-primary/30 bg-background/40 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pr-8">
        <div className="text-sm font-medium text-foreground">
          {t('assistant.reportTitle')}：{report.cell_name}
        </div>
        <div className="flex items-center gap-1.5">
          <div className="relative" ref={shareMenuRef}>
            <button onClick={() => setShareOpen(open => !open)} disabled={shareBusy}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
              {shareBusy ? <Loader2 size={12} className="animate-spin" /> : <Share2 size={12} />}
              {t('assistant.share')}
            </button>
            {shareOpen && (
              <div className="absolute right-0 top-full z-30 mt-1 min-w-[132px] rounded-lg border border-border bg-background py-1 shadow-lg">
                <button onClick={() => { void openForward() }}
                  className="block w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted">
                  {t('assistant.shareToMembers')}
                </button>
                <button onClick={() => { void copyShareLink() }}
                  className="block w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted">
                  {t('assistant.shareCopyLink')}
                </button>
              </div>
            )}
          </div>
          <div className="relative" ref={exportMenuRef}>
            <button onClick={() => setExportMenuOpen(open => !open)} disabled={exporting}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
              {exporting ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />}
              {t('assistant.export')} <ChevronDown size={12} />
            </button>
            {exportMenuOpen && (
              <div className="absolute right-0 top-full z-30 mt-1 min-w-[132px] rounded-lg border border-border bg-background py-1 shadow-lg">
                <button onClick={() => { setExportMenuOpen(false); void doExport('word') }}
                  className="block w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted">
                  {t('assistant.exportWord')}
                </button>
                <button onClick={() => { setExportMenuOpen(false); void doExport('pdf') }}
                  className="block w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted">
                  {t('assistant.exportPdf')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <Section title={t('assistant.reportIdentity')} icon={<FileText size={14} />}>
        {identity.found ? (
          <DataTable
            headers={[t('assistant.reportIdentityField'), t('assistant.reportIdentityValue')]}
            rows={Object.entries(identity)
              .filter(([k]) => k !== 'found')
              .map(([k, v]) => [k, String(v)])}
          />
        ) : <div>{identity.message || t('assistant.noData')}</div>}
        {identity.found && report.cell_name && (
          <MiniMap cellName={report.cell_name} initialView={initialMapView ?? null}
            initialNetworkTypes={networkTypes} onNetworkTypesChange={setNetworkTypes}
            initialNearbyData={initialNearbyData ?? null} onNearbyData={onNearbyData}
            onViewChange={onMapViewChange} />
        )}
      </Section>

      <Section title={t('assistant.reportParams')} icon={<Table2 size={14} />}>
        {params.found ? (
          <>
            {(params.groups || []).map(group => (
              <div key={group.key} className="rounded border border-border p-2">
                <div className="font-medium text-foreground">
                  {group.label}
                  {group.total_count !== undefined && (
                    <span className="ml-2 opacity-70">
                      {t('assistant.paramGroupCount', { count: group.total_count })}
                    </span>
                  )}
                </div>
                {group.message ? (
                  <div className="pt-1 opacity-70">{t('assistant.paramGroupEmpty')}</div>
                ) : (
                  (group.rows || []).map(row => (
                    <div key={row.name}>
                      {row.name}：{String(row.value)}
                      {row.anomaly && <span className="ml-2 text-warning-foreground">[{row.anomaly}]</span>}
                    </div>
                  ))
                )}
              </div>
            ))}
            <div className="pt-1 font-medium">{t('assistant.paramAll')}</div>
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
        <div className="flex flex-wrap items-center gap-2 pb-1">
          <span className="opacity-80">{t('assistant.kpiGranularity')}：</span>
          <select
            value={granularity}
            disabled={switchingKpi}
            onChange={(e) => switchGranularity(e.target.value as 'busy_hour' | 'day')}
            className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] text-foreground disabled:opacity-50">
            <option value="busy_hour">{t('assistant.kpiGranularityBusy')}</option>
            <option value="day">{t('assistant.kpiGranularityDay')}</option>
          </select>
          {switchingKpi && <span className="opacity-70">{t('assistant.kpiGranularitySwitching')}</span>}
          {granularityError && <span className="text-warning-foreground">{t('assistant.kpiGranularityError')}</span>}
          {kpi.granularity === null && <span className="opacity-70">{t('assistant.kpiGranularityAll')}</span>}
        </div>
        {granularity === 'day' && (
          <div className="pb-1 text-warning-foreground">{t('assistant.kpiGranularityNote')}</div>
        )}
        {(kpi.rows || []).length > 0 && <DataTable {...kpiDailyTable(kpi, t)} />}
        {(kpi.charts || []).slice(0, 6).map((chart, i) => <ChartRenderer key={i} chart={chart} />)}
        {(kpi.notes || []).map((note, i) => <div key={i} className="text-warning-foreground">{note}</div>)}
      </Section>

      <Section title={t('assistant.reportPlanning')} icon={<MapPin size={14} />} defaultOpen>
        <PlanningSection planning={report.planning} />
      </Section>

      <Section title={`${t('assistant.reportFindings')}（${hits.length}）`} icon={<ListChecks size={14} />} defaultOpen>
        <DataTable
          headers={[
            t('assistant.reportFindingId'), t('assistant.reportFindingScene'),
            t('assistant.reportFindingStatus'), t('assistant.reportFindingEvidence'),
          ]}
          rows={findings.map(f => [
            f.id,
            <span key={`${f.id}-scene`} className={f.status === 'hit' ? 'font-medium text-destructive' : undefined}>
              {f.scene}
            </span>,
            <span key={`${f.id}-status`}>{f.status_label}</span>,
            <div key={`${f.id}-evidence`} className="whitespace-normal">
              {f.evidence.map(e => (
                <div key={e.id}>
                  {e.id} {e.label} {formatEvidenceValue(e.value, e.unit)} {comparisonSymbol(e.value, e.threshold, e.op)} {e.threshold}
                </div>
              ))}
            </div>,
          ])}
        />
      </Section>

      <Section title={t('assistant.reportConclusion')} icon={<FileText size={14} />} defaultOpen>
        <div className="text-foreground space-y-1.5">
          {splitConclusion(report.narrative?.conclusion || '—').map((part, i) => <p key={i}>{part}</p>)}
        </div>
        {(report.narrative?.suggestions || []).length > 0 && (
          <div className="pt-1">
            <div className="font-medium text-foreground">{t('assistant.reportSuggestions')}</div>
            <ol className="list-decimal space-y-1 pl-5">
              {(report.narrative?.suggestions || []).map((s, i) => (
                <li key={i}>
                  {s.text}
                  {(s.evidence || []).length > 0 && (
                    <span className="ml-1 opacity-60">[{(s.evidence || []).join(' ')}]</span>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
        {(report.similar_cases || []).length > 0 && (
          <div className="pt-1 opacity-70">
            {t('assistant.similarCases')}：{(report.similar_cases || []).map(c =>
              `${c.cell_name}(${(c.overlap * 100).toFixed(0)}%)`).join('、')}
          </div>
        )}
      </Section>
      {shareMessage && <div className="text-xs text-muted-foreground">{shareMessage}</div>}
      <ImForwardDialog open={forwardOpen} conversations={conversations} count={1}
        onClose={() => setForwardOpen(false)} onConfirm={confirmForward} />
    </div>
  )
}
