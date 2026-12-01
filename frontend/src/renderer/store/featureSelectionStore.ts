/**
 * 地图选中要素（工具栏「∑ 求和」取数用）
 *
 * OnlineMap / CesiumMap 的选区原本是各自组件内的 ref/state，顶部工具栏拿不到。
 * 这里只放一份「选中要素属性（含 _geometry）」快照：地图端在 setSelectedFeatureCount /
 * onSelectionChange 时写入，工具栏只订阅 features.length 决定是否高亮，求和弹窗按需读取。
 * 不承载选中高亮本身（那是各地图引擎的职责）。
 */
import { create } from 'zustand'

interface FeatureSelectionState {
  features: Array<Record<string, any>>
  setFeatures: (features: Array<Record<string, any>>) => void
  clear: () => void
}

export const useFeatureSelectionStore = create<FeatureSelectionState>((set) => ({
  features: [],
  setFeatures: (features) => set({ features }),
  clear: () => set({ features: [] }),
}))
