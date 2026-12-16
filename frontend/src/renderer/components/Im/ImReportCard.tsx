/** IM 诊断报告消息：气泡内显示引用摘要，点击后弹出完整报告。 */
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { FileText, X } from 'lucide-react'

import { assistantApi, type DiagnosisReport, type NearbyMapResponse } from '../../services/api'
import { ReportCard } from '../../pages/assistant/ReportCard'
import type { MapViewState } from '../../pages/assistant/MiniMap'
import { useAuthStore } from '../../store/authStore'
import { parseDiagnosisReportRef } from './types'

/** 桌面端自绘标题栏高度：详情弹层从标题栏下沿开始，避免被状态条盖住。 */
const DESKTOP_TITLEBAR_HEIGHT = 32

interface SharedSnapshot {
  report: DiagnosisReport
  view_state?: {
    map_view?: MapViewState | null
    kpi_granularity?: 'busy_hour' | 'day'
    network_types?: Record<string, boolean> | null
    nearby_map?: NearbyMapResponse | null
  }
}

export function ImReportCard({ contentText }: { contentText: string | null | undefined }) {
  const { t } = useTranslation()
  const desktopMode = useAuthStore(s => s.desktopMode)
  const ref = parseDiagnosisReportRef(contentText)
  const reportId = ref?.report_id
  const [report, setReport] = useState<DiagnosisReport | null>(null)
  const [shared, setShared] = useState<SharedSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState(false)
  const [open, setOpen] = useState(false)

  const openDetail = async () => {
    if (!reportId || loading) return
    setOpen(true)
    if (ref?.share_token) {
      if (shared) return
      setFailed(false)
      setLoading(true)
      try {
        // 成员间分享在应用内弹层打开快照，不跳外部浏览器
        const res = await assistantApi.getSharedReportData(ref.share_token)
        if (res.success && res.data?.report) setShared(res.data as SharedSnapshot)
        else setFailed(true)
      } catch {
        setFailed(true)
      } finally {
        setLoading(false)
      }
      return
    }
    if (report) return
    setFailed(false)
    setLoading(true)
    try {
      const res = await assistantApi.getReport(reportId, true)
      if (res.success) setReport(res)
      else setFailed(true)
    } catch {
      setFailed(true)
    } finally {
      setLoading(false)
    }
  }

  if (!reportId) {
    return <span className="text-xs opacity-75">{t('im.message.reportUnavailable')}</span>
  }

  const summary = ref?.cell_name || `#${reportId}`
  const detailSummary = shared?.report?.cell_name || summary
  const close = () => setOpen(false)

  return (
    <>
      <button
        type="button"
        onClick={() => void openDetail()}
        title={t('im.message.reportOpenHint', '点击查看完整报告')}
        className="flex min-w-0 items-center gap-2 text-left cursor-pointer hover:opacity-90"
      >
        <FileText size={14} className="shrink-0" />
        <span className="min-w-0 truncate">
          {t('assistant.reportTitle', '诊断报告')} · {summary}
        </span>
        <span className="shrink-0 text-[11px] opacity-70">
          {t('im.message.reportOpenHint', '点击查看完整报告')}
        </span>
      </button>
      {open && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t('im.message.reportDetailTitle', '诊断报告详情')}
          className="fixed inset-x-0 bottom-0 z-[10020] flex items-center justify-center bg-black/60 p-4"
          style={{ top: desktopMode ? DESKTOP_TITLEBAR_HEIGHT : 0 }}
          onMouseDown={event => { if (event.target === event.currentTarget) close() }}
        >
          <div className="relative flex max-h-full w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-border bg-card shadow-xl">
            <div className="flex h-10 shrink-0 items-center justify-between border-b border-border/70 px-3">
              <span className="truncate text-sm font-medium">
                {t('assistant.reportTitle', '诊断报告')} · {detailSummary}
              </span>
              <button
                type="button"
                onClick={close}
                title={t('im.common.close', '关闭')}
                aria-label={t('im.common.close', '关闭')}
                className="flex h-7 w-7 items-center justify-center rounded hover:bg-accent cursor-pointer"
              >
                <X size={15} />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-3">
              {shared ? (
                <ReportCard report={shared.report}
                  initialGranularity={shared.view_state?.kpi_granularity}
                  initialMapView={shared.view_state?.map_view ?? null}
                  initialNetworkTypes={shared.view_state?.network_types ?? null}
                  initialNearbyData={shared.view_state?.nearby_map ?? null} />
              ) : report ? <ReportCard report={report} /> : failed ? (
                <div className="text-sm text-destructive">{t('im.message.reportUnavailable')}</div>
              ) : (
                <div className="text-sm text-muted-foreground">{t('im.message.reportLoading')}</div>
              )}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
