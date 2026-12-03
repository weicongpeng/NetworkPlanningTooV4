import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  updateParameters: vi.fn(),
  getUpdateParamsProgress: vi.fn(),
}))

vi.mock('../../services/api', () => ({
  dataApi: { updateParameters: h.updateParameters, getUpdateParamsProgress: h.getUpdateParamsProgress },
}))

import { useDataStore } from '../dataStore'

describe('dataStore.updateParameters 失败标记', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    h.updateParameters.mockResolvedValue({ success: true, data: { taskId: 'task-1', message: '' } })
  })

  it('后端任务 failed：带 taskFailed=true 返回后端报错原文', async () => {
    const error = '工参更新已取消，原全量工参保持不变。解析工参表 NR Project Parameters 失败: …'
    h.getUpdateParamsProgress.mockResolvedValue({ success: true, data: { status: 'failed', error } })
    vi.useFakeTimers()
    try {
      const pending = useDataStore.getState().updateParameters('full-1', 'cur-1')
      await vi.advanceTimersByTimeAsync(2000)

      await expect(pending).resolves.toEqual({ success: false, message: error, data: null, taskFailed: true })
      expect(useDataStore.getState().isUpdating).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('轮询网络错误：taskFailed=false，页面仍可按列表兜底', async () => {
    h.getUpdateParamsProgress.mockRejectedValue({ code: 502, message: 'Bad Gateway' })
    vi.useFakeTimers()
    try {
      const pending = useDataStore.getState().updateParameters('full-1', 'cur-1')
      // 每 2s 轮询一次，连续 5 次出错才判定失败
      await vi.advanceTimersByTimeAsync(10000)

      await expect(pending).resolves.toMatchObject({ success: false, message: 'Bad Gateway', taskFailed: false })
    } finally {
      vi.useRealTimers()
    }
  })
})
