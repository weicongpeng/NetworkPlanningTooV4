/** 会话区贴底：发送时先滚一次，消息渲染后内容变高还要再补滚到最新。 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, arg?: string | Record<string, unknown>) => {
      if (typeof arg === 'string') return arg
      if (arg && typeof arg === 'object') return String(arg.defaultValue ?? key)
      return key
    },
    i18n: { language: 'zh' },
  }),
}))

vi.mock('../../../services/api', () => ({
  IM_CHUNK_SIZE: 2 * 1024 * 1024,
  imApi: {
    conversations: vi.fn(), contacts: vi.fn(), messages: vi.fn(), send: vi.fn(),
    markRead: vi.fn(), createConversation: vi.fn(), createGroup: vi.fn(),
    uploadAttachment: vi.fn(), downloadAttachment: vi.fn(), attachmentBlob: vi.fn(),
  },
}))

vi.mock('../../../store/authStore', () => ({
  useAuthStore: (selector: (s: { user: { id: number } }) => unknown) => selector({ user: { id: 1 } }),
}))

vi.mock('../ImComposer', () => ({
  ImComposer: ({ onSent }: { onSent?: () => void }) => (
    <button type="button" data-testid="composer" onClick={() => onSent?.()}>发送</button>
  ),
}))
vi.mock('../ImMessageItem', () => ({
  ImMessageItem: ({ message, onContextMenu }: {
    message: { content_text?: string }; onContextMenu?: (event: any, message: any) => void
  }) => (
    <div data-testid="message" onClick={event => onContextMenu?.(event, message)}>
      {message.content_text}
    </div>
  ),
}))
vi.mock('../ImAvatar', () => ({ ImAvatar: () => <div /> }))
vi.mock('../ImGroupMembersDialog', () => ({ ImGroupMembersDialog: () => null }))
vi.mock('../ImForwardDialog', () => ({ ImForwardDialog: () => null }))
vi.mock('../ImImageLightbox', () => ({ ImImageLightbox: () => null }))
vi.mock('../ImMessageContextMenu', () => ({
  ImMessageContextMenu: ({ state, onCopy, onRecall, canRecall }: {
    state: { message: any }; onCopy: (message: any) => void
    onRecall: (message: any) => void; canRecall?: boolean
  }) => (
    <div data-testid="context-menu" data-can-recall={String(Boolean(canRecall))}>
      <button type="button" data-testid="copy-message" onClick={() => onCopy(state.message)}>复制</button>
      <button type="button" data-testid="recall-message" disabled={!canRecall}
              onClick={() => onRecall(state.message)}>撤回</button>
    </div>
  ),
}))

let resizeCallback: (() => void) | null = null
const observeMock = vi.fn()
class MockResizeObserver {
  constructor(callback: () => void) { resizeCallback = callback }
  observe() { observeMock() }
  disconnect() { resizeCallback = null }
}

const scrollToMock = vi.fn()

import { imApi } from '../../../services/api'
import { useImStore } from '../../../store/imStore'
import { useToastStore } from '../../../store/toastStore'
import { ImChatPanel } from '../ImChatPanel'
import type { ImConversation, ImMessage } from '../types'

function message(id: number): ImMessage {
  return {
    id, conversation_id: 7, sender_id: 1, sender_name: '我', kind: 'text',
    content_text: `消息-${id}`, attachment: null, client_msg_id: null,
    created_at: new Date().toISOString(),
  }
}

const conversation: ImConversation = {
  id: 7, kind: 'direct', name: null, group_key: null, other_user: null,
  member_count: 2, last_message: null, last_message_at: null, unread: 0, muted: false,
}

describe('会话区发送后贴底', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resizeCallback = null
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true, value: MockResizeObserver,
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true, value: scrollToMock,
    })
    useImStore.setState({
      conversations: [conversation],
      messages: { 7: [message(1)] },
      cursors: { 7: { next: 1, prev: 1, hasMore: false } },
      activeConversationId: 7,
      online: {}, lightbox: null, error: null, errorScope: null,
      replyTo: null, sending: false, uploadProgress: null,
      draftFor: vi.fn(() => ''), setDraft: vi.fn(),
      sendText: vi.fn().mockResolvedValue(true),
      markConversationRead: vi.fn(),
      setReplyTo: vi.fn(), deleteMessage: vi.fn(), recallMessage: vi.fn().mockResolvedValue(true),
      fillComposer: vi.fn(), forwardMessages: vi.fn(),
      loadMessages: vi.fn().mockResolvedValue(undefined),
    } as unknown as Partial<ReturnType<typeof useImStore.getState>>)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('内容在发送滚动之后变高时，ResizeObserver 补滚到新底部', () => {
    const { container } = render(
      <ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />,
    )
    const scrollEl = container.querySelector('.overflow-y-auto') as HTMLElement
    expect(scrollEl).toBeTruthy()
    let height = 1000
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, get: () => height })
    Object.defineProperty(scrollEl, 'clientHeight', { configurable: true, value: 400 })
    Object.defineProperty(scrollEl, 'scrollTop', { configurable: true, writable: true, value: 600 })

    // 用户此前停留在历史位置
    fireEvent.scroll(scrollEl)
    scrollToMock.mockClear()

    // 发送：先滚到当前底部
    fireEvent.click(screen.getByTestId('composer'))
    expect(scrollToMock).toHaveBeenLastCalledWith({ top: 1000, behavior: 'auto' })

    // 新消息渲染后内容变高：监听回调应再贴一次底
    scrollToMock.mockClear()
    height = 1400
    act(() => { resizeCallback?.() })
    expect(scrollToMock).toHaveBeenLastCalledWith({ top: 1400, behavior: 'auto' })
  })

  it('会话头部不显示头像与在线状态，群成员数以「名称(数量)」显示在名称旁', () => {
    const direct = render(
      <ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />,
    )
    expect(direct.container.querySelector('header')?.textContent).toContain('自己')
    expect(direct.container.querySelector('header')?.textContent).not.toContain('(2)')
    expect(screen.queryByText('在线')).toBeNull()
    expect(screen.queryByText('离线')).toBeNull()
    direct.unmount()

    const group: ImConversation = {
      ...conversation, id: 8, kind: 'custom_group', name: 'test', member_count: 10,
    }
    useImStore.setState({ conversations: [group], messages: { 8: [] }, cursors: {} })
    const grouped = render(
      <ImChatPanel conversation={group} narrow={false} onBack={vi.fn()} />,
    )
    const header = grouped.container.querySelector('header') as HTMLElement
    expect(header.textContent).toContain('test')
    expect(header.textContent).toContain('(10)')
    expect(screen.queryByText('10 位成员')).toBeNull()
  })

  it('不再渲染「回到最新」控件', () => {
    render(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    expect(screen.queryByText('回到最新')).toBeNull()
  })

  it('挂载时无会话、之后点开会话也要补上内容高度监听', () => {
    const { rerender } = render(
      <ImChatPanel conversation={null} narrow={false} onBack={vi.fn()} />,
    )
    expect(observeMock).not.toHaveBeenCalled()

    rerender(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    expect(observeMock).toHaveBeenCalled()
  })

  it('消息条数不变但内容被替换（乐观消息换成服务端消息）时也会补滚', () => {
    const { container } = render(
      <ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />,
    )
    const scrollEl = container.querySelector('.overflow-y-auto') as HTMLElement
    Object.defineProperty(scrollEl, 'scrollHeight', { configurable: true, value: 1000 })
    scrollToMock.mockClear()

    fireEvent.click(screen.getByTestId('composer'))
    expect(scrollToMock).toHaveBeenLastCalledWith({ top: 1000, behavior: 'auto' })
    scrollToMock.mockClear()

    act(() => {
      useImStore.setState({ messages: { 7: [{ ...message(1), content_text: '服务端消息' }] } })
    })
    expect(scrollToMock).toHaveBeenLastCalledWith({ top: 1000, behavior: 'auto' })
  })

  it('复制文本消息只写入正文，不带发送人和时间', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { writeText, write: vi.fn() },
    })
    useImStore.setState({
      messages: { 7: [{ ...message(1), sender_name: '张三', content_text: '正文内容' }] },
    })
    render(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    fireEvent.click(screen.getByTestId('message'))
    fireEvent.click(screen.getByTestId('copy-message'))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('正文内容'))
  })

  it('复制 PNG 图片写入 image/png 与原图字节，粘贴时得到图片本身', async () => {
    const blob = new Blob(['png'], { type: 'image/png' })
    const write = vi.fn().mockResolvedValue(undefined)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { write, writeText },
    })
    let item: Record<string, Promise<Blob>> = {}
    vi.stubGlobal('ClipboardItem', class {
      constructor(items: Record<string, Promise<Blob>>) { item = items }
    })
    vi.mocked(imApi.attachmentBlob).mockResolvedValue(blob)
    const imageMessage: ImMessage = {
      ...message(1), kind: 'image', content_text: '',
      attachment: {
        id: 42, original_name: 'image.png', mime: 'image/png',
        size_bytes: 125600, has_thumb: true,
      },
    }
    useImStore.setState({ messages: { 7: [imageMessage] } })
    render(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    fireEvent.click(screen.getByTestId('message'))
    fireEvent.click(screen.getByTestId('copy-message'))
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(Object.keys(item)).toEqual(['image/png'])
    expect(await item['image/png']).toBe(blob)
    expect(vi.mocked(imApi.attachmentBlob)).toHaveBeenCalledWith(42, false)
    expect(writeText).not.toHaveBeenCalled()
  })

  it('复制 JPEG 图片先转 PNG 再写入，不落文件名文本', async () => {
    const jpeg = new Blob(['jpeg'], { type: 'image/jpeg' })
    const png = new Blob(['png'], { type: 'image/png' })
    const write = vi.fn().mockResolvedValue(undefined)
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { write, writeText },
    })
    let item: Record<string, Promise<Blob>> = {}
    vi.stubGlobal('ClipboardItem', class {
      constructor(items: Record<string, Promise<Blob>>) { item = items }
    })
    const close = vi.fn()
    const createBitmap = vi.fn().mockResolvedValue({ width: 2, height: 2, close })
    vi.stubGlobal('createImageBitmap', createBitmap)
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true, value: () => ({ drawImage: vi.fn() }),
    })
    Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
      configurable: true, value: (cb: BlobCallback) => cb(png),
    })
    vi.mocked(imApi.attachmentBlob).mockResolvedValue(jpeg)
    const imageMessage: ImMessage = {
      ...message(1), kind: 'image', content_text: '',
      attachment: {
        id: 43, original_name: 'shot.jpg', mime: 'image/jpeg',
        size_bytes: 61239, has_thumb: true,
      },
    }
    useImStore.setState({ messages: { 7: [imageMessage] } })
    render(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    fireEvent.click(screen.getByTestId('message'))
    fireEvent.click(screen.getByTestId('copy-message'))
    await waitFor(() => expect(write).toHaveBeenCalledTimes(1))
    expect(Object.keys(item)).toEqual(['image/png'])
    expect(await item['image/png']).toBe(png)
    expect(createBitmap).toHaveBeenCalledWith(jpeg)
    expect(close).toHaveBeenCalled()
    expect(writeText).not.toHaveBeenCalled()
  })

  it('图片复制失败时提示失败，不再降级成文件名文本', async () => {
    const write = vi.fn().mockRejectedValue(new Error('not supported'))
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true, value: { write, writeText },
    })
    vi.stubGlobal('ClipboardItem', class { constructor(_items: Record<string, unknown>) {} })
    vi.mocked(imApi.attachmentBlob).mockResolvedValue(new Blob(['png'], { type: 'image/png' }))
    const show = vi.spyOn(useToastStore.getState(), 'show').mockImplementation(() => {})
    const imageMessage: ImMessage = {
      ...message(1), kind: 'image', content_text: '',
      attachment: {
        id: 44, original_name: 'shot.jpg', mime: 'image/jpeg',
        size_bytes: 61239, has_thumb: true,
      },
    }
    useImStore.setState({ messages: { 7: [imageMessage] } })
    render(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    fireEvent.click(screen.getByTestId('message'))
    fireEvent.click(screen.getByTestId('copy-message'))
    await waitFor(() => expect(show).toHaveBeenCalled())
    expect(show).toHaveBeenCalledWith('图片复制失败，请下载图片后使用')
    expect(writeText).not.toHaveBeenCalled()
    show.mockRestore()
  })

  it('自己的新消息可以撤回，超过 5 分钟菜单置灰', () => {
    const fresh = { ...message(1), created_at: new Date().toISOString() }
    useImStore.setState({ messages: { 7: [fresh] } })
    const first = render(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    fireEvent.click(screen.getByTestId('message'))
    expect(screen.getByTestId('context-menu').getAttribute('data-can-recall')).toBe('true')
    fireEvent.click(screen.getByTestId('recall-message'))
    expect(vi.mocked(useImStore.getState().recallMessage)).toHaveBeenCalledWith(7, 1)
    first.unmount()

    const old = { ...message(1), created_at: new Date(Date.now() - 6 * 60 * 1000).toISOString() }
    useImStore.setState({ messages: { 7: [old] } })
    render(<ImChatPanel conversation={conversation} narrow={false} onBack={vi.fn()} />)
    fireEvent.click(screen.getByTestId('message'))
    expect(screen.getByTestId('context-menu').getAttribute('data-can-recall')).toBe('false')
    expect((screen.getByTestId('recall-message') as HTMLButtonElement).disabled).toBe(true)
  })
})
