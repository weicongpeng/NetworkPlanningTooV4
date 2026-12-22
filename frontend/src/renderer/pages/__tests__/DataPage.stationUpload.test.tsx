/**
 * 数据管理「基站参数/指标/历史告警」多选导入回归：
 * 三个入口都开启 multiple，选中多个文件时每个文件都要走一次上传。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, waitFor } from '@testing-library/react'

const h = vi.hoisted(() => {
  const fetchList = vi.fn(() => Promise.resolve())
  const uploadDataset = vi.fn()
  const uploadStatus = vi.fn()
  return {
    fetchList,
    uploadDataset,
    uploadStatus,
    deleteCache: vi.fn(() => Promise.resolve()),
    triggerDataRefresh: vi.fn(),
    authState: {
      user: { username: 'tester', is_admin: true },
      fetchUser: vi.fn(() => Promise.resolve()),
    },
    dataState: {
      items: [],
      loading: false,
      uploadingType: '',
      isUpdating: false,
      error: null,
      fetchList,
      uploadExcel: vi.fn(() => Promise.resolve(true)),
      uploadMap: vi.fn(() => Promise.resolve(true)),
      uploadGeoData: vi.fn(() => Promise.resolve(true)),
      deleteItem: vi.fn(() => Promise.resolve(true)),
      updateParameters: vi.fn(() => Promise.resolve(true)),
    },
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: unknown) => {
      const text: Record<string, string> = {
        'data.stationParams': '基站参数（网优助手）',
        'data.stationNeighbors': '邻区关系（网优助手）',
        'data.stationMetrics': '基站指标（网优助手）',
        'data.stationUploadStart': '开始{{label}}上传：{{name}}',
        'data.stationImported': '{{label}}导入成功：{{name}}',
        'data.stationParseFailed': '{{label}}解析失败：{{error}}',
        'data.stationNoData': '未识别到可导入的数据表，文件未入库',
      }
      const raw = text[key] || (typeof options === 'string' ? options : key)
      const vars = options && typeof options === 'object' ? options as Record<string, unknown> : {}
      return raw.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name] ?? ''))
    },
  }),
}))

vi.mock('../../store/authStore', () => {
  const useAuthStore: any = (selector?: any) => selector ? selector(h.authState) : h.authState
  useAuthStore.getState = () => h.authState
  return { useAuthStore }
})

vi.mock('../../store/dataStore', () => ({
  useDataStore: () => h.dataState,
  DATA_REFRESH_EVENT: 'data-refresh',
  triggerDataRefresh: h.triggerDataRefresh,
}))

vi.mock('../../store/desktopSyncStore', () => ({ DESKTOP_SYNCED_EVENT: 'desktop-synced' }))
vi.mock('../../store/downloadStore', () => ({
  useDownloadStore: () => ({ downloadingIds: new Set(), statusText: {}, progress: {} }),
}))

vi.mock('../../services/api', () => ({
  assistantApi: { uploadDataset: h.uploadDataset, uploadStatus: h.uploadStatus },
  dataApi: { list: vi.fn(), delete: vi.fn(), checkCellDuplicates: vi.fn() },
  getStoredAuthToken: vi.fn(() => 'token'),
}))

vi.mock('../../services/mapDataService', () => ({ mapDataService: { clearCache: vi.fn() } }))
vi.mock('../../services/indexedDBService', () => ({ indexedDBService: { delete: h.deleteCache } }))
vi.mock('../../components/DataTable/CellParamsTable', () => ({ CellParamsTable: () => null }))
vi.mock('../../components/DataTable/CellQueryUpdateCard', () => ({ CellQueryUpdateContent: () => null }))

import { DataPage } from '../DataPage'

describe('DataPage 基站参数/指标/历史告警多选导入', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('alert', vi.fn())
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      value: vi.fn(),
    })
    h.uploadDataset.mockResolvedValue({ pollKey: 'u:key' })
    h.uploadStatus.mockResolvedValue({ status: 'ready' })
    delete (window as any).__nptLogByUser
  })

  it('四个入口均支持多选，选中多个文件时逐个上传并刷新数据', async () => {
    const { container } = render(<DataPage />)
    const inputs = Array.from(container.querySelectorAll('input[type="file"]')) as HTMLInputElement[]
    expect(inputs.length).toBeGreaterThanOrEqual(8)
    const stationInputs = inputs.slice(4, 8)
    expect(stationInputs.map(input => input.multiple)).toEqual([true, true, true, true])
    const paramsInput = stationInputs.find(input =>
      input.closest('label')?.textContent?.includes('data.stationParams'))
    expect(paramsInput?.accept).toContain('.zip')
    expect(paramsInput?.accept).toContain('.xlsm')
    const neighborsInput = stationInputs.find(input =>
      input.closest('label')?.textContent?.includes('data.stationNeighbors'))
    expect(neighborsInput?.accept).toContain('.xlsm')

    h.fetchList.mockClear()
    const files = [new File(['a'], 'a.xlsx'), new File(['b'], 'b.xlsx')]
    fireEvent.change(stationInputs[0], { target: { files } })

    await waitFor(() => expect(h.uploadDataset).toHaveBeenCalledTimes(2))
    expect(h.uploadDataset.mock.calls.map(([file, type]) => [file.name, type])).toEqual([
      ['a.xlsx', 'station_params'],
      ['b.xlsx', 'station_params'],
    ])
    await waitFor(() => expect(h.deleteCache).toHaveBeenCalledWith('data_list_cache'))
    expect(h.triggerDataRefresh).toHaveBeenCalled()
    const batch = (window as any).__nptLogByUser.tester.entries.find(
      (entry: any) => entry.opKey === 'upload:station_params:a.xlsx, b.xlsx')
    expect(batch?.status).toBe('success')
  })

  it('解析后无入库数据时不得提示导入成功', async () => {
    h.uploadStatus.mockResolvedValue({
      status: 'ready',
      result: { noData: true, skippedFiles: [{ name: 'x.xlsx', reason: '未识别到小区名列' }] },
    })
    const { container } = render(<DataPage />)
    const stationInput = Array.from(container.querySelectorAll('input[type="file"]'))[4] as HTMLInputElement
    fireEvent.change(stationInput, { target: { files: [new File(['a'], 'sdr.zip')] } })

    await waitFor(() => expect(h.deleteCache).toHaveBeenCalledWith('data_list_cache'))
    const logs = (window as any).__nptLogByUser.tester.entries
    expect(logs.some((entry: any) => entry.status === 'success'
      && entry.message?.includes('导入成功'))).toBe(false)
    expect(logs.some((entry: any) => entry.status === 'error'
      && entry.message?.includes('未识别到小区名列'))).toBe(true)
  })

  it('历史告警入口多选时，每个文件都按 station_alarms 上传', async () => {
    const { container } = render(<DataPage />)
    const inputs = Array.from(container.querySelectorAll('input[type="file"]')) as HTMLInputElement[]
    const alarmInput = inputs.slice(4, 8).find(input =>
      input.closest('label')?.textContent?.includes('data.stationAlarms'))
    expect(alarmInput).toBeDefined()

    const files = [new File(['a'], 'a.zip'), new File(['b'], 'b.zip')]
    fireEvent.change(alarmInput!, { target: { files } })

    await waitFor(() => expect(h.uploadDataset).toHaveBeenCalledTimes(2))
    expect(h.uploadDataset.mock.calls.map(([file, type]) => [file.name, type])).toEqual([
      ['a.zip', 'station_alarms'],
      ['b.zip', 'station_alarms'],
    ])
  })

  it('邻区关系入口支持 zip 多选，每个文件按 station_neighbors 上传', async () => {
    const { container } = render(<DataPage />)
    const inputs = Array.from(container.querySelectorAll('input[type="file"]')) as HTMLInputElement[]
    const neighborInput = inputs.slice(4, 8).find(input =>
      input.closest('label')?.textContent?.includes('data.stationNeighbors'))
    expect(neighborInput).toBeDefined()
    expect(neighborInput!.multiple).toBe(true)
    expect(neighborInput!.accept).toContain('.zip')

    const files = [new File(['a'], 'a.zip'), new File(['b'], 'b.zip')]
    fireEvent.change(neighborInput!, { target: { files } })

    await waitFor(() => expect(h.uploadDataset).toHaveBeenCalledTimes(2))
    expect(h.uploadDataset.mock.calls.map(([file, type]) => [file.name, type])).toEqual([
      ['a.zip', 'station_neighbors'],
      ['b.zip', 'station_neighbors'],
    ])
  })

  it('多文件上传时先把全部文件传完再逐个等待解析，不被首份解析阻塞', async () => {
    const { container } = render(<DataPage />)
    const stationInput = (container.querySelectorAll('input[type="file"]') as HTMLInputElement[])[4]

    const events: string[] = []
    h.uploadDataset.mockImplementation(async (file: File) => {
      events.push(`upload:${file.name}`)
      return { pollKey: `u:${file.name}` }
    })
    // 解析轮询延迟触发，并记录顺序
    h.uploadStatus.mockImplementation(async (pollKey: string) => {
      events.push(`poll:${pollKey}`)
      return { status: 'ready' }
    })

    fireEvent.change(stationInput, {
      target: { files: [new File(['a'], 'a.xlsx'), new File(['b'], 'b.xlsx')] },
    })

    await waitFor(() => expect(h.deleteCache).toHaveBeenCalledWith('data_list_cache'))
    expect(events).toEqual([
      'upload:a.xlsx',
      'upload:b.xlsx',
      'poll:u:a.xlsx',
      'poll:u:b.xlsx',
    ])
  })

  it('轮询状态遇到瞬时 502 时继续等待，不直接判上传失败', async () => {
    const { container } = render(<DataPage />)
    const inputs = Array.from(container.querySelectorAll('input[type="file"]')) as HTMLInputElement[]
    const stationInput = inputs[4]
    h.uploadStatus
      .mockReset()
      .mockRejectedValueOnce(new Error('Request failed with status code 502'))
      .mockResolvedValueOnce({ status: 'processing' })
      .mockResolvedValueOnce({ status: 'ready' })

    fireEvent.change(stationInput, { target: { files: [new File(['a'], 'a.xlsx')] } })

    await waitFor(() => expect(h.uploadStatus).toHaveBeenCalledTimes(3), { timeout: 8000 })
    await waitFor(() => expect(h.deleteCache).toHaveBeenCalledWith('data_list_cache'))
    expect(h.uploadDataset).toHaveBeenCalledTimes(1)
  })
})
