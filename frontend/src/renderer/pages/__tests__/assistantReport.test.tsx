/** 诊断报告卡：固定槽位渲染与导出入口。 */
import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../assistant/Charts', () => ({ ChartRenderer: () => null }))
vi.mock('../assistant/ReportExport', () => ({
  exportReportMarkdown: vi.fn(), exportReportExcel: vi.fn(),
}))

import { ReportCard } from '../assistant/ReportCard'
import type { DiagnosisReport } from '../../services/api'

const report: DiagnosisReport = {
  ok: true, report_id: 7, cell_name: 'A1', network_type: 'LTE',
  window: { start: '2026-11-23', end: '2026-11-24' },
  identity: { found: true, cell_name: 'A1', pci: 100 },
  params: { found: false, message: '未导入数据' },
  alarms: { available: true, cell_alarms: [{ alarm_name: 'DU小区退服', occur_time: '2026-11-23 10:00:00', severity_label: '主要', affects_service: true }], site_alarms: [] },
  kpi: { rows: [{ metric_id: 'lte_erab_drop_rate', name: 'E-RAB掉话率', value: 5, unit: '%', aggregation: 'ratio' }], charts: [] },
  findings: [{
    id: 'F1', rule_id: 'lte_drop_high', scene: 'LTE 掉话率偏高', severity: 'high',
    status: 'hit', status_label: '命中', threshold_status: 'draft', root_causes: [],
    suggestions: ['核查告警'], references: [],
    evidence: [{ id: 'K1', metric_id: 'lte_erab_drop_rate', label: 'E-RAB掉话率', value: 5, unit: '%', op: '>', threshold: 1 }],
  }],
  narrative: { conclusion: '命中 1 项异常', suggestions: [{ text: '核查告警', evidence: ['F1'] }] },
}

describe('ReportCard', () => {
  it('renders all fixed slots with evidence and narrative', () => {
    render(<ReportCard report={report} />)
    expect(screen.getAllByText(/A1/).length).toBeGreaterThan(0)
    expect(screen.getByText('assistant.reportIdentity')).toBeTruthy()
    expect(screen.getByText('assistant.reportParams')).toBeTruthy()
    expect(screen.getByText('assistant.reportAlarms')).toBeTruthy()
    expect(screen.getByText('assistant.reportKpi')).toBeTruthy()
    expect(screen.getAllByText(/DU小区退服/).length).toBeGreaterThan(0)
    expect(screen.getByText(/命中 1 项异常/)).toBeTruthy()
    expect(screen.getAllByText(/K1/).length).toBeGreaterThan(0)
  })
})
