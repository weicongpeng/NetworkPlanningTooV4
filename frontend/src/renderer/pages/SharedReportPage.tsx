/** 匿名分享页：用报告快照 + 视图状态还原同一套报告组件，无需登录。 */
import { useEffect, useState, type CSSProperties } from 'react'
import { useTranslation } from 'react-i18next'
import { assistantApi, type DiagnosisReport, type NearbyMapResponse } from '../services/api'
import { LoadingSpinner } from '../components/LoadingSpinner'
import { ReportCard } from './assistant/ReportCard'
import type { MapViewState } from './assistant/MiniMap'
import { LIGHT_THEME_VARS, THEME_COLORS, kebabCase, useThemeStore } from '../store/themeStore'

const lightVars = Object.fromEntries(
  [...Object.entries(LIGHT_THEME_VARS), ...Object.entries(THEME_COLORS.blue)]
    .map(([key, value]) => [`--${kebabCase(key)}`, value]),
) as CSSProperties

export function SharedReportPage({ token = '' }: { token?: string }) {
  const { t } = useTranslation()
  const setThemeMode = useThemeStore(s => s.setThemeMode)
  const [report, setReport] = useState<DiagnosisReport | null>(null)
  const [viewState, setViewState] = useState<{
    map_view?: MapViewState | null
    kpi_granularity?: 'busy_hour' | 'day'
    network_types?: Record<string, boolean> | null
    nearby_map?: NearbyMapResponse | null
  }>({})
  const [error, setError] = useState('')

  useEffect(() => {
    const previous = useThemeStore.getState().themeMode
    setThemeMode('light')
    return () => setThemeMode(previous)
  }, [setThemeMode])

  useEffect(() => {
    let active = true
    assistantApi.getSharedReportData(token)
      .then(res => {
        if (!active) return
        setReport(res.data?.report || null)
        setViewState(res.data?.view_state || {})
      })
      .catch(() => { if (active) setError(t('assistant.shareLinkFailed')) })
    return () => { active = false }
  }, [token, t])

  return (
    <div className="min-h-screen bg-background text-foreground" style={lightVars}>
      {error ? (
        <div className="p-6 text-sm text-warning-foreground">{error}</div>
      ) : !report ? (
        <LoadingSpinner variant="spinner" />
      ) : (
        <div className="mx-auto max-w-6xl p-4">
          <ReportCard report={report}
            initialGranularity={viewState.kpi_granularity}
            initialMapView={viewState.map_view ?? null}
            initialNetworkTypes={viewState.network_types ?? null}
            initialNearbyData={viewState.nearby_map ?? null} />
        </div>
      )}
    </div>
  )
}
