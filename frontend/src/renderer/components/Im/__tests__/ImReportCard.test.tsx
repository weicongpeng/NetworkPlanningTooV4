/** 诊断报告消息：气泡内只显示摘要，点击后才按需加载并展开完整报告。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  getReport: vi.fn(),
  getSharedReportData: vi.fn(),
  desktopMode: { value: false },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => {
      const texts: Record<string, string> = {
        'im.message.reportUnavailable': '报告不可用或无权查看',
        'im.message.reportLoading': '正在加载报告…',
        'im.message.reportOpenHint': '点击查看完整报告',
        'im.message.reportDetailTitle': '诊断报告详情',
        'assistant.reportTitle': '诊断报告',
        'im.common.close': '关闭',
      }
      return texts[key] ?? (typeof fallback === 'string' ? fallback : key)
    },
  }),
}))

vi.mock('../../../services/api', () => ({
  assistantApi: {
    getReport: mocks.getReport,
    getSharedReportData: mocks.getSharedReportData,
  },
}))
vi.mock('../../../store/authStore', () => ({
  useAuthStore: (selector: (state: { desktopMode: boolean }) => unknown) =>
    selector({ desktopMode: mocks.desktopMode.value }),
}))
vi.mock('../../../pages/assistant/ReportCard', () => ({
  ReportCard: ({ report }: { report: { cell_name?: string } }) => (
    <div data-testid="report-detail">{report.cell_name}</div>
  ),
}))

import { ImReportCard } from '../ImReportCard'

const contentText = JSON.stringify({ report_id: 7, cell_name: 'A1' })

describe('ImReportCard 摘要与展开', () => {
  beforeEach(() => {
    mocks.desktopMode.value = false
    mocks.getReport.mockReset()
    mocks.getSharedReportData.mockReset()
  })
  afterEach(() => { vi.clearAllMocks() })

  it('点击前不拉详情，点击后展开完整报告', async () => {
    mocks.getReport.mockResolvedValue({ success: true, cell_name: 'A1' })
    render(<ImReportCard contentText={contentText} />)

    expect(mocks.getReport).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /诊断报告 · A1/ }))

    const detail = await screen.findByTestId('report-detail')
    expect(detail.textContent).toBe('A1')
    expect(mocks.getReport).toHaveBeenCalledWith(7, true)

    fireEvent.click(screen.getByTitle('关闭'))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('带分享令牌时在应用内弹层打开快照，不跳浏览器', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    const token = 'abcDEF123456ghijkLMNOP78'
    mocks.getSharedReportData.mockResolvedValue({
      success: true, data: { report: { cell_name: 'A1' }, view_state: {} },
    })
    render(<ImReportCard contentText={JSON.stringify({ report_id: 7, cell_name: 'A1', share_token: token })} />)

    fireEvent.click(screen.getByRole('button', { name: /诊断报告 · A1/ }))
    const detail = await screen.findByTestId('report-detail')
    expect(detail.textContent).toBe('A1')
    expect(mocks.getSharedReportData).toHaveBeenCalledWith(token)
    expect(open).not.toHaveBeenCalled()
    expect(mocks.getReport).not.toHaveBeenCalled()
    open.mockRestore()
  })

  it('业务失败也结束加载态并提示不可用', async () => {
    mocks.getReport.mockResolvedValue({ success: false })
    render(<ImReportCard contentText={contentText} />)

    fireEvent.click(screen.getByRole('button', { name: /诊断报告 · A1/ }))

    expect(await screen.findByText('报告不可用或无权查看')).toBeTruthy()
  })

  it('桌面端弹层避开自绘标题栏', async () => {
    mocks.desktopMode.value = true
    mocks.getReport.mockResolvedValue({ success: true, cell_name: 'A1' })
    render(<ImReportCard contentText={contentText} />)

    fireEvent.click(screen.getByRole('button', { name: /诊断报告 · A1/ }))

    const dialog = await screen.findByRole('dialog')
    expect(dialog.style.top).toBe('32px')
    // IM 窗口是 z-[6000]，详情必须更高，否则被聊天窗口盖住
    expect(dialog.className).toContain('z-[10020]')
  })
})
