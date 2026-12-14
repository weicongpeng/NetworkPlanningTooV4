/**
 * 工参更新失败反馈回归：后端已明确判定任务失败（如更新后的全量工参未通过合规性检查）时，
 * 报错必须原样弹给用户——此前"列表里有别的全量工参就当成功"的兜底会把它吞成"更新成功"。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => {
  const fetchList = vi.fn(() => Promise.resolve())
  const updateParameters = vi.fn()
  const fullParams = (id: string) => ({
    id, name: `${id}.xlsx`, type: 'excel', size: 1, status: 'ready', fileType: 'full_params',
  })
  return {
    fetchList,
    updateParameters,
    triggerDataRefresh: vi.fn(),
    authState: {
      user: { username: 'tester', is_admin: true },
      fetchUser: vi.fn(() => Promise.resolve()),
    },
    // 同组有两份全量工参：旧的失败兜底会据此把失败判成"成功"
    dataState: {
      items: [
        fullParams('full-1'),
        fullParams('full-2'),
        { id: 'cur-1', name: 'BaselineLab.zip', type: 'map', size: 1, status: 'ready', subType: 'offline' },
      ],
      loading: false,
      uploadingType: '',
      isUpdating: false,
      updateProgress: null,
      error: null,
      fetchList,
      updateParameters,
      uploadExcel: vi.fn(() => Promise.resolve(true)),
      uploadMap: vi.fn(() => Promise.resolve(true)),
      uploadGeoData: vi.fn(() => Promise.resolve(true)),
      deleteItem: vi.fn(() => Promise.resolve(true)),
    },
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    // 未映射的 key 原样返回：按钮/下拉标题即 i18n key
    t: (key: string, options?: unknown) => (typeof options === 'string' ? options : key),
  }),
}))

vi.mock('../../store/authStore', () => {
  const useAuthStore: any = (selector?: any) => selector ? selector(h.authState) : h.authState
  useAuthStore.getState = () => h.authState
  return { useAuthStore }
})

vi.mock('../../store/dataStore', () => {
  const useDataStore: any = (selector?: any) => selector ? selector(h.dataState) : h.dataState
  useDataStore.getState = () => h.dataState
  return { useDataStore, DATA_REFRESH_EVENT: 'data-refresh', triggerDataRefresh: h.triggerDataRefresh }
})

vi.mock('../../store/desktopSyncStore', () => ({ DESKTOP_SYNCED_EVENT: 'desktop-synced' }))
vi.mock('../../store/downloadStore', () => ({
  useDownloadStore: () => ({ downloadingIds: new Set(), statusText: {}, progress: {} }),
}))

vi.mock('../../services/api', () => ({
  assistantApi: { uploadDataset: vi.fn(), uploadStatus: vi.fn() },
  dataApi: { list: vi.fn(), delete: vi.fn(), checkCellDuplicates: vi.fn() },
  getStoredAuthToken: vi.fn(() => 'token'),
}))

vi.mock('../../services/mapDataService', () => ({ mapDataService: { clearCache: vi.fn() } }))
vi.mock('../../services/indexedDBService', () => ({ indexedDBService: { delete: vi.fn() } }))
vi.mock('../../components/DataTable/CellParamsTable', () => ({ CellParamsTable: () => null }))
vi.mock('../../components/DataTable/CellQueryUpdateCard', () => ({ CellQueryUpdateContent: () => null }))

import { DataPage } from '../DataPage'

const CONFLICT_ERROR = '工参更新已取消，原全量工参保持不变。解析工参表 NR Project Parameters 失败: '
  + 'NR工参中同一小区（不区分MNC，MCC+基站ID+小区ID）的关键属性不一致：460_7906604_2（小区名称）'

function runUpdate(container: HTMLElement) {
  fireEvent.change(container.querySelector('select[title="data.selectFullParams"]')!, { target: { value: 'full-1' } })
  fireEvent.change(container.querySelector('select[title="data.selectCurrentParams"]')!, { target: { value: 'cur-1' } })
  fireEvent.click(screen.getByRole('button', { name: 'data.startUpdate' }))
}

describe('DataPage 工参更新失败反馈', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('alert', vi.fn())
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
  })

  it('后端明确失败：原样弹出检查报错，不被"列表里有别的全量工参"兜底成成功', async () => {
    h.updateParameters.mockResolvedValue({ success: false, message: CONFLICT_ERROR, data: null, taskFailed: true })
    const { container } = render(<DataPage />)

    runUpdate(container)

    await waitFor(() => expect(window.alert).toHaveBeenCalledTimes(1))
    const text = (window.alert as unknown as { mock: { calls: string[][] } }).mock.calls[0][0]
    expect(text).toContain(CONFLICT_ERROR)
    // 报错自带处理指引，不再追加"服务重启/缓存过期"的排查提示
    expect(text).not.toContain('data.updateFailedHint')
    expect(container.textContent).not.toContain('data.updateSuccess')
  })

  it('轮询网络错误（后端未明确失败）：保留"刷新列表见新工参即成功"的兜底', async () => {
    h.updateParameters.mockResolvedValue({ success: false, message: '网关超时', data: null })
    vi.useFakeTimers()
    try {
      const { container } = render(<DataPage />)

      runUpdate(container)
      // 列表轮询按 500ms×n 递增等待（合计约 7.5s），逐秒推进直到兜底命中
      for (let i = 0; i < 12 && !container.textContent?.includes('data.updateSuccess'); i++) {
        await act(async () => {
          vi.advanceTimersByTime(1000)
          for (let j = 0; j < 5; j++) await Promise.resolve()
        })
      }

      expect(container.textContent).toContain('data.updateSuccess')
      expect(window.alert).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
