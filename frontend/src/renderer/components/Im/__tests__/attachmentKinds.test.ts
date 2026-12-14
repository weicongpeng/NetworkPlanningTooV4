/** 点击打开即缓存（仅桌面端）：统一分发与缓存触发的回归。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const cacheMock = vi.fn()
vi.mock('../../../services/api', () => ({
  imApi: { startAttachmentCache: (...args: unknown[]) => cacheMock(...args) },
}))

import { cacheAttachmentOnOpen, openReceivedFile } from '../attachmentKinds'

beforeEach(() => {
  cacheMock.mockReset()
  cacheMock.mockResolvedValue({})
  URL.createObjectURL = vi.fn(() => 'blob:attachment')
  URL.revokeObjectURL = vi.fn()
})

describe('聊天附件点击打开即缓存', () => {
  it('桌面端打开文件时先触发后台缓存，再交给系统应用', async () => {
    const openDesktop = vi.fn().mockResolvedValue(undefined)
    const blob = vi.fn()

    await openReceivedFile(42, '方案.pdf', true, openDesktop, blob)

    expect(cacheMock).toHaveBeenCalledWith(42, '方案.pdf')
    expect(openDesktop).toHaveBeenCalledWith(42)
    expect(blob).not.toHaveBeenCalled()
  })

  it('网页端不触发桌面缓存，仍走新标签页预览', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({} as Window)
    const blob = vi.fn().mockResolvedValue(new Blob(['x']))

    await openReceivedFile(42, '方案.pdf', false, vi.fn(), blob)

    expect(cacheMock).not.toHaveBeenCalled()
    expect(blob).toHaveBeenCalledWith(42)
    expect(open).toHaveBeenCalled()
    open.mockRestore()
  })

  it('后台缓存失败不影响本次打开', async () => {
    cacheMock.mockRejectedValue(new Error('offline'))
    const openDesktop = vi.fn().mockResolvedValue(undefined)

    await expect(openReceivedFile(42, '方案.pdf', true, openDesktop, vi.fn()))
      .resolves.toBeUndefined()

    expect(openDesktop).toHaveBeenCalledWith(42)
  })

  it('缓存触发严格按桌面开关门控', () => {
    cacheAttachmentOnOpen(7, 'a.png', false)
    expect(cacheMock).not.toHaveBeenCalled()

    cacheAttachmentOnOpen(7, 'a.png', true)
    expect(cacheMock).toHaveBeenCalledWith(7, 'a.png')
  })
})
