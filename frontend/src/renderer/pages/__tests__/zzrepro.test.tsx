import { describe, expect, it, vi, beforeAll, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'

beforeAll(() => {
  (HTMLElement.prototype as any).scrollTo = () => {}
  ;(HTMLElement.prototype as any).setPointerCapture = () => {}
})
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
      getReport: async (id: number) => ({ report_id: id, cell_name: '持久化小区' }),
    },
  }
})
import { CellDiagnosisPage } from '../assistant/CellDiagnosisPage'
import { AssistantPage } from '../AssistantPage'

beforeEach(() => localStorage.clear())

describe('assistant chat layout', () => {
  it('has a page title and a divider between messages and input', () => {
    render(<MemoryRouter><AssistantPage /></MemoryRouter>)
    expect(screen.getByText('assistant.chatTitle')).toBeTruthy()
    expect(screen.getByRole('separator')).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'assistant.inputPlaceholder' })).toBeTruthy()
  })

  it('历史会话可右键重命名和删除', async () => {
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 7 } } }))
    localStorage.setItem('assistant-history:v1_u7', JSON.stringify([
      { id: 's1', title: '主题A', messages: [], updatedAt: '2026-12-21T00:00:00Z' },
    ]))
    render(<MemoryRouter><AssistantPage /></MemoryRouter>)
    fireEvent.contextMenu(await screen.findByText('主题A'), { clientX: 10, clientY: 10 })
    fireEvent.click(screen.getByText('assistant.renameChat'))
    const input = screen.getByRole('textbox', { name: 'assistant.renameChat' })
    fireEvent.change(input, { target: { value: '新主题' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByText('新主题')).toBeTruthy()
    fireEvent.contextMenu(screen.getByText('新主题'), { clientX: 10, clientY: 10 })
    fireEvent.click(screen.getByText('assistant.deleteChat'))
    expect(screen.queryByText('新主题')).toBeNull()
  })

  it('拖动分隔条可连续增大再减小输入框高度', () => {
    render(<MemoryRouter><AssistantPage /></MemoryRouter>)
    const divider = screen.getByRole('separator')
    const inputArea = screen.getByRole('textbox', { name: 'assistant.inputPlaceholder' }).parentElement as HTMLElement
    fireEvent.pointerDown(divider, { clientY: 100, pointerId: 1 })
    fireEvent.pointerMove(divider, { clientY: 40, pointerId: 1 })
    expect(inputArea.style.height).toBe('108px')
    fireEvent.pointerMove(divider, { clientY: 160, pointerId: 1 })
    expect(inputArea.style.height).toBe('44px')
  })
})

describe('history report sidebar', () => {
  it('已打开报告按账号持久化，重新进入页面自动恢复', async () => {
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 7 } } }))
    localStorage.setItem('assistant-open-report:v1_u7', '14')
    render(<MemoryRouter><CellDiagnosisPage /></MemoryRouter>)
    await waitFor(() => expect(screen.getByTestId('report-card')).toBeTruthy())
  })

  it('打开报告后记录报告 id', async () => {
    render(<MemoryRouter><CellDiagnosisPage /></MemoryRouter>)
    fireEvent.click(screen.getByText('pick report'))
    await waitFor(() => expect(localStorage.getItem('assistant-open-report:v1_anon')).toBe('14'))
  })

  it('侧栏宽度可拖拽调整', () => {
    render(<MemoryRouter><CellDiagnosisPage /></MemoryRouter>)
    const separator = screen.getByRole('separator')
    fireEvent.pointerDown(separator, { clientX: 100, pointerId: 1 })
    fireEvent.pointerMove(separator, { clientX: 160, pointerId: 1 })
    expect((separator.previousElementSibling as HTMLElement).style.width).toBe('374px')
  })

  it('列表常驻左侧，选择报告后展示报告卡', () => {
    render(<MemoryRouter><CellDiagnosisPage /></MemoryRouter>)
    expect(screen.getByTestId('history-panel')).toBeTruthy()
    fireEvent.click(screen.getByText('pick report'))
    expect(screen.getByTestId('report-card')).toBeTruthy()
  })
})
