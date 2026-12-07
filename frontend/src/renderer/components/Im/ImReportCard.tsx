/** IM 诊断报告卡片：按 report_id 拉取详情，正文复用报告页同一份 ReportCard。 */
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { assistantApi, type DiagnosisReport } from '../../services/api'
import { ReportCard } from '../../pages/assistant/ReportCard'
import { parseDiagnosisReportRef } from './types'

export function ImReportCard({ contentText }: { contentText: string | null | undefined }) {
  const { t } = useTranslation()
  const ref = parseDiagnosisReportRef(contentText)
  const reportId = ref?.report_id
  const [report, setReport] = useState<DiagnosisReport | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!reportId) return
    let active = true
    setFailed(false)
    assistantApi.getReport(reportId)
      .then(res => { if (active && res.success) setReport(res) })
      .catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [reportId])

  if (!reportId) {
    return <span className="text-xs opacity-75">{t('im.message.reportUnavailable')}</span>
  }

  return (
    <div className="w-full min-w-0 text-left">
      <div className="mb-1 text-xs font-medium opacity-80">
        {t('assistant.reportTitle')}{ref?.cell_name ? ` · ${ref.cell_name}` : ''}
      </div>
      {report ? <ReportCard report={report} /> : failed ? (
        <div className="text-xs text-red-300">{t('im.message.reportUnavailable')}</div>
      ) : (
        <div className="text-xs opacity-75">{t('im.message.reportLoading')}</div>
      )}
    </div>
  )
}
