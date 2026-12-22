/** 历史报告：单条删除、全选与批量删除的交互。 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const api = vi.hoisted(() => ({
  listReports: vi.fn(),
  getReport: vi.fn(),
  deleteReport: vi.fn(),
  deleteReports: vi.fn(),
  t: (key: string) => key,
}))

vi.mock('../../../services/api', () => ({ assistantApi: api }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: api.t }) }))

import { ReportsHistory } from '../ReportsHistory'

const items = [
  { report_id: 1, cell_name: 'CELL-A', created_at: '2026-12-21 10:00', hit_count: 2 },
  { report_id: 2, cell_name: 'CELL-B', created_at: '2026-12-21 09:00', hit_count: 1 },
]

function setup() {
  api.listReports.mockResolvedValue({ data: items, total: items.length })
  api.deleteReport.mockResolvedValue({ success: true, deleted: 1 })
  api.deleteReports.mockResolvedValue({ success: true, deleted: 2, missing: [] })
  return render(<ReportsHistory onSelect={() => {}} />)
}

describe('ReportsHistory', () => {
  it('每项都有复选框与删除按钮，右上角可全选并批量删除', async () => {
    setup()
    await waitFor(() => expect(screen.getByText(/CELL-A/)).toBeTruthy())
    expect(screen.getAllByRole('checkbox').length).toBe(3) // 全选 + 两项

    expect(api.deleteReports).not.toHaveBeenCalled()
    const checkboxes = screen.getAllByRole('checkbox')
    fireEvent.click(checkboxes[0]) // 全选
    fireEvent.click(screen.getByRole('button', { name: 'assistant.reportDeleteSelected' }))
    await waitFor(() => expect(api.deleteReports).toHaveBeenCalledWith([1, 2]))
  })

  it('列表项只显示小区名与时间戳，不显示命中数与结论', async () => {
    setup()
    await waitFor(() => expect(screen.getByText('CELL-A')).toBeTruthy())
    expect(screen.getByText('2026-12-21 10:00')).toBeTruthy()
    expect(screen.queryByText(/assistant.reportHitCount/)).toBeNull()
  })

  it('标题显示历史报告总数', async () => {
    setup()
    await waitFor(() => expect(screen.getByText(/assistant.reportHistory \(2\)/)).toBeTruthy())
  })

  it('搜索框按小区名模糊过滤历史报告', async () => {
    setup()
    await waitFor(() => expect(screen.getByText(/CELL-A/)).toBeTruthy())
    fireEvent.change(screen.getByRole('textbox', { name: 'assistant.reportSearchPlaceholder' }), {
      target: { value: 'cell-b' },
    })
    expect(screen.queryByText(/CELL-A/)).toBeNull()
    expect(screen.getByText(/CELL-B/)).toBeTruthy()
  })

  it('单条删除只移除对应报告', async () => {
    setup()
    await waitFor(() => expect(screen.getByText(/CELL-A/)).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'assistant.reportDelete CELL-B' }))
    await waitFor(() => expect(api.deleteReport).toHaveBeenCalledWith(2))
    expect(screen.queryByText(/CELL-B/)).toBeNull()
    expect(screen.getByText(/CELL-A/)).toBeTruthy()
  })
})
