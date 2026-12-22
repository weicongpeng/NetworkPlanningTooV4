import { create } from 'zustand'
import { desktopCloudApi } from '../services/api'
import type { DesktopSyncStatus } from '../services/api'
import { triggerDataRefresh } from './dataStore'
import { useToastStore } from './toastStore'

/** 桌面端数据同步完成：页面据此刷新数据（事件名，供各业务页监听） */
export const DESKTOP_SYNCED_EVENT = 'desktop:synced'

interface DesktopSyncState {
  status: DesktopSyncStatus | null
  /** 轮询是否已启动（桌面端登录后启动一次） */
  polling: boolean
  startPolling: () => void
  stopPolling: () => void
}

let timer: number | null = null
let frozenNotifiedAt: string | null = null
let refreshedOnce = false

export const useDesktopSyncStore = create<DesktopSyncState>((set, get) => ({
  status: null,
  polling: false,

  startPolling: () => {
    if (get().polling) return
    set({ polling: true })

    const tick = async () => {
      try {
        const res = await desktopCloudApi.getSyncStatus()
        if (!res.success) return
        const next = res.data
        const prev = get().status
        set({ status: next })

        // 跨档切回共享时冻结的旧改动：暂停上行以防覆盖同组数据，提示一次并引导确认
        const frozen = next?.frozen_local_changes
        const frozenKey = frozen?.frozen_at ? `${frozen.frozen_at}:${frozen.reason ?? ''}` : null
        if (frozenKey && frozenKey !== frozenNotifiedAt) {
          frozenNotifiedAt = frozenKey
          useToastStore.getState().show(
            '检测到切换模式前遗留的未同步改动，已暂停上行以防覆盖同组数据；'
            + '请在同步设置中确认丢弃或恢复（恢复后将重新上行）。',
          )
        } else if (!frozenKey) {
          frozenNotifiedAt = null
        }

        // 新一次同步落地：提示结果并通知页面刷新（避免正在用的数据仍旧是旧版本）
        // 首次轮询（prev=null）只做基线：不弹提示，但若上次同步已有落地变更
        // （登录后后台同步先于本页启动完成）也要刷新一次，避免页面停留在
        // 同步前取到的（可能是空）小区列表上
        if (next?.last_sync_at) {
          // 首次拿到同步状态就无条件刷新一次：同步可能在本页启动前已完成，
          // 此时 last_sync_at 不再变化、moved 也可能为 0，旧缓存会一直挡住新工参。
          const firstPoll = !refreshedOnce
          if (firstPoll) {
            refreshedOnce = true
            triggerDataRefresh('full')
          }
          if (next.last_sync_at === prev?.last_sync_at) return
          const r = next.last_result || {}
          // 数据集变更 + 同组任务历史变更（镜像新增/上行/删除/应用标记更新）都要通知页面
          const t = r.tasks || {}
          // 工参副本落后被自动补拉（后端只在本机工参与服务器应用结果不一致时才做）
          const paramsRepaired = r.params_repaired ? 1 : 0
          const moved =
            (r.pulled || 0) + (r.pushed || 0) + (r.deleted || 0) + paramsRepaired +
            (t.pulled || 0) + (t.pushed || 0) + (t.deleted || 0) + (t.updated || 0)
          // 镜像任务结果预拉取（results_pulled）只影响历史列表的「已应用」判定，
          // 工参没变：通知历史列表重载即可，不需要整表刷新/提示
          const resultsPulled = t.results_pulled || 0
          if (moved > 0 || resultsPulled > 0) {
            if (prev && moved > 0) useToastStore.getState().show(`数据已同步（${moved} 项）`)
            if (moved > 0 && !firstPoll) {
              // 同组数据落地 = 工参变了：走统一刷新（内部清小区列表缓存并广播 DATA_REFRESH_EVENT），
              // 否则规划/核查页的「小区选择」仍停留在同步前取到的（可能是空）列表
              triggerDataRefresh('full')
            }
            window.dispatchEvent(new CustomEvent(DESKTOP_SYNCED_EVENT, { detail: r }))
          }
        }
      } catch {
        // 非桌面端或本机后端不可用：静默
      }
    }

    void tick()
    timer = window.setInterval(tick, 5000)
  },

  stopPolling: () => {
    if (timer !== null) {
      window.clearInterval(timer)
      timer = null
    }
    set({ polling: false, status: null })
  },
}))
