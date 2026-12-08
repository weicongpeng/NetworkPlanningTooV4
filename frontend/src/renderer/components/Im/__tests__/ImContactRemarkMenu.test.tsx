/** 联系人备注右键菜单：设置 / 删除备注，输入弹窗写回 store。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({
  setContactRemark: vi.fn(),
  invalidateMembers: vi.fn(),
  ensureMembers: vi.fn(),
  show: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: unknown) => {
      if (typeof fallback === 'string') return fallback
      const opts = (fallback || {}) as { defaultValue?: string; name?: string }
      return (opts.defaultValue || key).replace('{{name}}', opts.name || '')
    },
  }),
}))

vi.mock('../../../store/imStore', () => ({
  useImStore: (selector: (state: unknown) => unknown) => selector({
    setContactRemark: mocks.setContactRemark,
    invalidateMembers: mocks.invalidateMembers,
    ensureMembers: mocks.ensureMembers,
  }),
}))

vi.mock('../../../store/toastStore', () => ({
  useToastStore: { getState: () => ({ show: mocks.show }) },
}))

import { ImContactRemarkMenu } from '../ImContactRemarkMenu'
import type { ImUser } from '../types'

const user: ImUser = {
  id: 9, username: 'bob', nickname: '小鲍',
  is_online: true, city: '广州', operator: '移动',
}

describe('ImContactRemarkMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.setContactRemark.mockResolvedValue(true)
  })

  it('无备注时只提供设置项；保存后写入备注并关闭', async () => {
    const onClose = vi.fn()
    render(<ImContactRemarkMenu state={{ user, x: 40, y: 60 }} onClose={onClose} />)
    expect(screen.getByText('设置备注名称')).toBeTruthy()
    expect(screen.queryByText('删除备注')).toBeNull()

    fireEvent.click(screen.getByText('设置备注名称'))
    const input = screen.getByPlaceholderText('输入备注名称，清空即删除备注') as HTMLInputElement
    expect(input.value).toBe('')
    fireEvent.change(input, { target: { value: '老王' } })
    fireEvent.click(screen.getByText('保存'))

    await waitFor(() => expect(mocks.setContactRemark).toHaveBeenCalledWith(9, '老王'))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
  })

  it('已有备注时提供删除项，删除传 null 并刷新群成员缓存', async () => {
    const onClose = vi.fn()
    render(
      <ImContactRemarkMenu
        state={{ user: { ...user, remark: '老王' }, x: 40, y: 60, conversationId: 12 }}
        onClose={onClose}
      />,
    )
    fireEvent.click(screen.getByText('删除备注'))
    await waitFor(() => expect(mocks.setContactRemark).toHaveBeenCalledWith(9, null))
    expect(mocks.invalidateMembers).toHaveBeenCalledWith(12)
    expect(mocks.ensureMembers).toHaveBeenCalledWith(12)
    expect(onClose).toHaveBeenCalled()
  })

  it('编辑弹窗内点输入框和保存按钮不会被误判为外部点击', async () => {
    const onClose = vi.fn()
    render(<ImContactRemarkMenu state={{ user, x: 40, y: 60 }} onClose={onClose} />)
    fireEvent.click(screen.getByText('设置备注名称'))
    const input = screen.getByPlaceholderText('输入备注名称，清空即删除备注') as HTMLInputElement

    fireEvent.mouseDown(input)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '老王' } })

    const saveButton = screen.getByText('保存')
    fireEvent.mouseDown(saveButton)
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.click(saveButton)

    await waitFor(() => expect(mocks.setContactRemark).toHaveBeenCalledWith(9, '老王'))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('编辑中点弹窗外部仍关闭', () => {
    const onClose = vi.fn()
    render(<ImContactRemarkMenu state={{ user, x: 40, y: 60 }} onClose={onClose} />)
    fireEvent.click(screen.getByText('设置备注名称'))
    fireEvent.mouseDown(document.body)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('保存失败时提示且不关闭弹窗', async () => {
    mocks.setContactRemark.mockResolvedValueOnce(false)
    const onClose = vi.fn()
    render(<ImContactRemarkMenu state={{ user, x: 40, y: 60 }} onClose={onClose} />)
    fireEvent.click(screen.getByText('设置备注名称'))
    fireEvent.click(screen.getByText('保存'))
    await waitFor(() => expect(mocks.show).toHaveBeenCalledWith('备注保存失败'))
    expect(onClose).not.toHaveBeenCalled()
  })

  it('点菜单外部或按 Esc 关闭', () => {
    const onClose = vi.fn()
    render(<ImContactRemarkMenu state={{ user, x: 40, y: 60 }} onClose={onClose} />)
    fireEvent.mouseDown(document.body)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
