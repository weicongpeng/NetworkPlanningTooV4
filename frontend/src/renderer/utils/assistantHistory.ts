/**
 * 智能问答会话历史：按账号（含桌面运行模式）分桶持久化到 localStorage。
 * 会话以「主题」为单位保存，切换账号/运行模式互不串数据。
 */
import type { AssistantArtifact } from '../services/api'
import { userCacheSuffix } from './cacheKey'

export type ChatMessage = {
  role: 'user' | 'assistant'
  content: string
  artifacts?: AssistantArtifact[]
}

export type ChatSession = {
  id: string
  title: string
  messages: ChatMessage[]
  updatedAt: string
}

const KEY_PREFIX = 'assistant-history:v1'
const MAX_SESSIONS = 50
const MAX_MESSAGES = 200

const key = () => `${KEY_PREFIX}${userCacheSuffix()}`

export function loadSessions(): ChatSession[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(key()) || '[]')
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is ChatSession => !!item && typeof item.id === 'string'
        && typeof item.title === 'string' && Array.isArray(item.messages))
      .map(item => ({ ...item, messages: item.messages.slice(-MAX_MESSAGES) }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  } catch {
    return []
  }
}

export function saveSessions(sessions: ChatSession[]): void {
  try {
    localStorage.setItem(key(), JSON.stringify(sessions.slice(0, MAX_SESSIONS)))
  } catch {
    // 隐私模式或配额不足：退化为仅内存，不影响当前会话
  }
}

export function newSession(title: string): ChatSession {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    title,
    messages: [],
    updatedAt: new Date().toISOString(),
  }
}

/** 会话主题取首条用户提问的前 24 字，未提问时沿用调用方给的兜底标题。 */
export function titleFromMessages(messages: ChatMessage[], fallback: string): string {
  const first = messages.find(message => message.role === 'user')?.content.trim()
  if (!first) return fallback
  return first.length > 24 ? `${first.slice(0, 24)}…` : first
}
