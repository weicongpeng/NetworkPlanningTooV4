/** 智能问答会话历史：按账号隔离、主题推导与持久化。 */
import { beforeEach, describe, expect, it } from 'vitest'
import { loadSessions, newSession, saveSessions, titleFromMessages } from '../assistantHistory'

describe('assistantHistory', () => {
  beforeEach(() => localStorage.clear())

  it('不同账号的会话互不串数据', () => {
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 7 } } }))
    saveSessions([newSession('甲的会话')])
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 8 } } }))
    expect(loadSessions()).toEqual([])
    localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 7 } } }))
    expect(loadSessions()[0].title).toBe('甲的会话')
  })

  it('会话标题取首条用户提问', () => {
    expect(titleFromMessages([
      { role: 'user', content: '  河源切换成功率核查  ' },
      { role: 'assistant', content: '结果' },
    ], '新会话')).toBe('河源切换成功率核查')
    expect(titleFromMessages([], '新会话')).toBe('新会话')
  })
})
