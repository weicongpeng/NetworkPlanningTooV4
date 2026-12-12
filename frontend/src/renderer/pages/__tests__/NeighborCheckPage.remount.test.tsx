/**
 * 邻区核查页面跨页切换时的状态保持（与 PCI核查同口径）：
 * 执行中切到别的页面再切回来，必须仍是执行进度画面，且不能清掉活跃任务 ID。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

const apiMock = vi.hoisted(() => ({
  neighborCheckApi: {
    plan: vi.fn(),
    getProgress: vi.fn(),
    getResult: vi.fn(),
    getHistory: vi.fn(),
    deleteHistory: vi.fn(),
    export: vi.fn(),
  },
}))

vi.mock('../../services/api', () => ({
  neighborCheckApi: apiMock.neighborCheckApi,
  pciApi: { getHistory: vi.fn(), deleteHistory: vi.fn(), getProgress: vi.fn() },
  pciCheckApi: { getHistory: vi.fn(), deleteHistory: vi.fn(), getProgress: vi.fn() },
  neighborApi: { getHistory: vi.fn(), deleteHistory: vi.fn(), getProgress: vi.fn() },
  tacApi: { getHistory: vi.fn(), deleteHistory: vi.fn(), getProgress: vi.fn() },
  tacPlanningApi: { getHistory: vi.fn(), deleteHistory: vi.fn(), getProgress: vi.fn() },
  parameterUpdateApi: { getHistory: vi.fn(), deleteHistory: vi.fn(), getProgress: vi.fn() },
}))

vi.mock('../../services/mapDataService', () => ({
  default: { clearCache: vi.fn() },
  mapDataService: { clearCache: vi.fn() },
  getCellList: vi.fn().mockResolvedValue({ lte: [], nr: [] }),
  clearCellListCache: vi.fn(),
}))

// 向导只回显当前步骤与勾选数，聚焦页面层的状态保持行为
vi.mock('../../components/NeighborCheck/NeighborCheckWizard', () => ({
  NeighborCheckWizard: (props: { wizardStep: string; selectedCellIds: Set<string> }) => (
    <div data-testid="wizard-step">{`${props.wizardStep}:${props.selectedCellIds.size}`}</div>
  ),
}))

vi.mock('../../components/NeighborCheck/NeighborCheckResultPanel', () => ({
  NeighborCheckResultPanel: () => <div data-testid="result-panel" />,
  totalRowCount: (result: any) =>
    Object.values(result?.summary || {}).reduce((sum: number, count: any) => sum + count, 0),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, fallback?: string) => fallback ?? key }),
}))

import { NeighborCheckPage } from '../NeighborCheckPage'
import { useTaskStore } from '../../store/taskStore'
import { useNeighborCheckStore } from '../../store/neighborCheckStore'

const RUNNING_TASK = {
  id: 't-running',
  type: 'neighbor_check' as const,
  status: 'running' as const,
  progress: 42,
  startTime: Date.now(),
}

const resetStores = (activeLeftTab: 'history' | 'task-config' | 'planning-result') => {
  useTaskStore.setState({
    tasks: { 't-running': RUNNING_TASK },
    activeTaskIds: {
      parameter_update: null, pci_planning: null, neighbor_planning: null,
      tac_check: null, tac_planning: null, pci_check: null, neighbor_check: 't-running', upload: null,
    },
    historyCounts: {
      parameter_update: 0, pci_planning: 0, neighbor_planning: 0,
      tac_check: 0, tac_planning: 0, pci_check: 0, neighbor_check: 1, upload: 0,
    },
  })
  useNeighborCheckStore.setState({
    wizardStep: 'executing',
    config: {
      networkType: 'LTE',
      maxNeighborDistanceM: 5000, minNeighborCount: 10, maxNeighborCount: 128,
      tooFarCheck: true, missingCheck: true, noneCheck: true, tooFewCheck: true,
      oneWayCheck: true, tooManyCheck: true, externalCheck: true,
    },
    selectedCellIds: ['S1_1', 'S2_1'],
    activeLeftTab,
    taskName: '核查任务',
  })
}

describe('NeighborCheckPage 切页返回保持执行状态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMock.neighborCheckApi.getProgress.mockResolvedValue({
      success: true,
      data: { taskId: 't-running', status: 'processing', progress: 42 },
    })
    apiMock.neighborCheckApi.getHistory.mockResolvedValue({
      success: true,
      data: { tasks: [], total: 1, page: 1, page_size: 20 },
    })
  })

  it('重新挂载后仍是执行画面，且不丢活跃任务与勾选', async () => {
    resetStores('task-config')
    const first = render(<NeighborCheckPage />)
    expect((await screen.findByTestId('wizard-step')).textContent).toContain('executing:2')

    first.unmount()
    render(<NeighborCheckPage />)

    await waitFor(() => {
      expect(screen.getByTestId('wizard-step').textContent).toContain('executing:2')
    })
    expect(useTaskStore.getState().activeTaskIds.neighbor_check).toBe('t-running')
    expect(useNeighborCheckStore.getState().wizardStep).toBe('executing')

    useTaskStore.getState().stopGlobalPolling('neighbor_check')
  })

  it('执行中切到「新建任务」页签不打断任务', async () => {
    resetStores('planning-result')
    render(<NeighborCheckPage />)
    expect(await screen.findByTestId('result-panel')).toBeTruthy()

    useNeighborCheckStore.setState({ activeLeftTab: 'task-config' })

    await waitFor(() => {
      expect(screen.getByTestId('wizard-step').textContent).toContain('executing:2')
    })
    expect(useTaskStore.getState().activeTaskIds.neighbor_check).toBe('t-running')

    useTaskStore.getState().stopGlobalPolling('neighbor_check')
  })

  it('空闲态切到「新建任务」页签仍会重置向导', async () => {
    resetStores('planning-result')
    useTaskStore.setState({
      tasks: {
        't-running': {
          ...RUNNING_TASK,
          status: 'completed',
          endTime: Date.now(),
          result: { taskId: 't-running', status: 'completed', progress: 100, summary: { too_far: 1 }, results: { too_far: [] } },
        },
      },
    })
    useNeighborCheckStore.setState({ wizardStep: 'completed' })

    render(<NeighborCheckPage />)
    expect(await screen.findByTestId('result-panel')).toBeTruthy()

    useNeighborCheckStore.setState({ activeLeftTab: 'task-config' })

    await waitFor(() => {
      expect(screen.getByTestId('wizard-step').textContent).toContain('idle:0')
    })
    expect(useTaskStore.getState().activeTaskIds.neighbor_check).toBeNull()
  })
})
