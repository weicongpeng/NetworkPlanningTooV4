import { describe, expect, it, vi, beforeAll } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

beforeAll(() => { (HTMLElement.prototype as any).scrollTo = () => {} })
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }))
vi.mock('../assistant/Charts', () => ({ ChartRenderer: () => null }))
vi.mock('../assistant/MiniMap', () => ({ MiniMap: () => null }))
vi.mock('../assistant/ReportExport', () => ({ exportReportMarkdown: vi.fn(), exportReportExcel: vi.fn() }))
vi.mock('../assistant/ReportsHistory', () => ({
  ReportsHistory: ({ onSelect }: { onSelect: (r: any) => void }) => (
    <div data-testid="history-panel">
      <button onClick={() => onSelect({ report_id: 14, cell_name: 'A1' })}>pick report</button>
    </div>
  ),
}))
vi.mock('../assistant/ReportCard', () => ({ ReportCard: () => <div data-testid="report-card" /> }))
vi.mock('../../services/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/api')>()
  return {
    ...actual,
    assistantApi: {
      ...actual.assistantApi,
      getLlmConfig: async () => ({ configured: true }),
    },
  }
})
import { AssistantPage } from '../AssistantPage'

describe('history report dropdown', () => {
  it('closes on selecting a report and on outside click', () => {
    render(<MemoryRouter><AssistantPage /></MemoryRouter>)
    const toggle = () => screen.getByText('assistant.reportHistory')
    const panel = () => screen.queryByTestId('history-panel')

    fireEvent.click(toggle())
    expect(panel()).toBeTruthy()

    fireEvent.click(screen.getByText('pick report'))
    expect(panel()).toBeNull()
    expect(screen.getByTestId('report-card')).toBeTruthy()

    fireEvent.click(toggle())
    expect(panel()).toBeTruthy()
    fireEvent.mouseDown(document.body)
    expect(panel()).toBeNull()
  })
})
