import { create } from 'zustand'
import { persist } from 'zustand/middleware'

type WizardStep = 'idle' | 'task_created' | 'params_set' | 'cells_selected' | 'executing' | 'completed'
type LeftTab = 'history' | 'task-config' | 'planning-result'

export interface NeighborCheckConfig {
  networkType: 'LTE' | 'NR'
  /** 过远邻区距离门限（米） */
  maxNeighborDistanceM: number
  /** 邻区过少门限：源邻区数小于该值(且>0)判过少 */
  minNeighborCount: number
  /** 邻区过多门限：源邻区数大于该值判过多 */
  maxNeighborCount: number
  /** 过远邻区核查 */
  tooFarCheck: boolean
  /** 邻区漏配核查（应配参考集复用邻区规划V1算法） */
  missingCheck: boolean
  /** 无邻区核查 */
  noneCheck: boolean
  /** 邻区过少核查 */
  tooFewCheck: boolean
  /** 单向邻区核查 */
  oneWayCheck: boolean
  /** 邻区过多核查 */
  tooManyCheck: boolean
  /** 外部数据不一致核查（频点/TAC/PCI/带宽/PLMN，范围限勾选小区） */
  externalCheck: boolean
}

const defaultConfig: NeighborCheckConfig = {
  networkType: 'LTE',
  maxNeighborDistanceM: 5000,
  minNeighborCount: 10,
  maxNeighborCount: 128,
  tooFarCheck: true,
  missingCheck: true,
  noneCheck: true,
  tooFewCheck: true,
  oneWayCheck: true,
  tooManyCheck: true,
  externalCheck: true,
}

interface NeighborCheckState {
  wizardStep: WizardStep
  config: NeighborCheckConfig
  /** 已勾选小区（siteId_sectorId），切页返回后恢复勾选 */
  selectedCellIds: string[]
  activeLeftTab: LeftTab
  taskName: string

  setWizardStep: (step: WizardStep) => void
  setConfig: (config: Partial<NeighborCheckConfig>) => void
  setSelectedCellIds: (ids: string[]) => void
  setActiveLeftTab: (tab: LeftTab) => void
  setTaskName: (name: string) => void
  resetConfig: () => void
}

export const useNeighborCheckStore = create<NeighborCheckState>()(
  persist(
    (set) => ({
      wizardStep: 'idle',
      config: { ...defaultConfig },
      selectedCellIds: [],
      activeLeftTab: 'history',
      taskName: '',

      setWizardStep: (step) => set({ wizardStep: step }),
      setConfig: (partial) => set((state) => ({ config: { ...state.config, ...partial } })),
      setSelectedCellIds: (ids) => set({ selectedCellIds: ids }),
      setActiveLeftTab: (tab) => set({ activeLeftTab: tab }),
      setTaskName: (name) => set({ taskName: name }),
      resetConfig: () =>
        set({
          wizardStep: 'idle',
          config: { ...defaultConfig },
          selectedCellIds: [],
          taskName: '',
        }),
    }),
    {
      name: 'neighbor-check-storage',
      // 旧版本缓存里没有新增门限/开关字段，按默认值补齐
      merge: (persisted, current) => {
        const saved = (persisted ?? {}) as Partial<NeighborCheckState>
        return {
          ...current,
          ...saved,
          config: { ...defaultConfig, ...(saved.config ?? {}) },
        }
      },
      partialize: (state) => ({
        wizardStep: state.wizardStep,
        config: state.config,
        selectedCellIds: state.selectedCellIds,
        activeLeftTab: state.activeLeftTab,
        taskName: state.taskName,
      }),
    }
  )
)
