/** 智能问答左侧历史记录：整页侧栏（非独立卡片），按时间分组，右键/更多菜单重命名与删除。 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react'
import type { ChatSession } from '../../utils/assistantHistory'

type Props = {
  sessions: ChatSession[]
  activeId: string | null
  onSelect: (id: string) => void
  onNew: () => void
  onRename: (id: string, title: string) => void
  onDelete: (id: string) => void
}

type MenuState = { id: string; x: number; y: number }
type Bucket = 'today' | 'yesterday' | 'week' | 'month' | 'older'

const BUCKET_LABELS: Record<Bucket, string> = {
  today: 'assistant.historyToday',
  yesterday: 'assistant.historyYesterday',
  week: 'assistant.history7Days',
  month: 'assistant.history30Days',
  older: 'assistant.historyOlder',
}

function bucketOf(iso: string): Bucket {
  const time = new Date(iso).getTime()
  if (!Number.isFinite(time)) return 'older'
  const startOfToday = new Date()
  startOfToday.setHours(0, 0, 0, 0)
  const days = Math.floor((startOfToday.getTime() - time) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days <= 7) return 'week'
  if (days <= 30) return 'month'
  return 'older'
}

export function ChatHistorySidebar({ sessions, activeId, onSelect, onNew, onRename, onDelete }: Props) {
  const { t } = useTranslation()
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!menu) return
    const close = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(null)
    }
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenu(null) }
    document.addEventListener('mousedown', close, true)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', close, true)
      document.removeEventListener('keydown', onKey)
    }
  }, [menu])

  const commitRename = () => {
    if (!editingId) return
    const title = draft.trim()
    if (title) onRename(editingId, title)
    setEditingId(null)
  }

  const grouped = sessions.reduce<Record<Bucket, ChatSession[]>>((acc, session) => {
    acc[bucketOf(session.updatedAt)].push(session)
    return acc
  }, { today: [], yesterday: [], week: [], month: [], older: [] })

  return (
    <aside className="flex w-56 shrink-0 flex-col border-r border-border">
      <div className="px-3 pb-2 pt-3">
        <button onClick={onNew}
          className="w-full rounded-lg border border-border bg-background px-3 py-2 text-left text-xs text-foreground hover:border-primary hover:text-primary">
          <span className="flex items-center gap-2"><Plus size={14} /> {t('assistant.newChat')}</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-2 pb-4">
        {(Object.keys(BUCKET_LABELS) as Bucket[]).map(bucket => (
          grouped[bucket].length > 0 && (
            <div key={bucket} className="mb-3">
              <div className="px-2 py-1 text-[11px] text-muted-foreground">{t(BUCKET_LABELS[bucket])}</div>
              <div className="space-y-0.5">
                {grouped[bucket].map(session => (
                  <div key={session.id}
                    onClick={() => editingId !== session.id && onSelect(session.id)}
                    onContextMenu={(event) => {
                      event.preventDefault()
                      setMenu({ id: session.id, x: event.clientX, y: event.clientY })
                    }}
                    className={`group flex items-center gap-1 rounded px-2 py-1.5 text-xs ${
                      session.id === activeId
                        ? 'bg-primary/10 text-primary'
                        : 'text-foreground hover:bg-muted'}`}>
                    {editingId === session.id ? (
                      <input autoFocus value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        onBlur={commitRename}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') commitRename()
                          if (event.key === 'Escape') setEditingId(null)
                        }}
                        onClick={(event) => event.stopPropagation()}
                        aria-label={t('assistant.renameChat')}
                        className="w-full rounded border border-border bg-background px-1 py-0.5 text-xs focus:outline-none focus:border-primary" />
                    ) : (
                      <>
                        <span className="flex-1 truncate">{session.title}</span>
                        <button type="button"
                          aria-label={t('assistant.chatActions')}
                          onClick={(event) => {
                            event.stopPropagation()
                            setMenu({ id: session.id, x: event.clientX, y: event.clientY })
                          }}
                          className="shrink-0 rounded p-0.5 text-muted-foreground opacity-0 hover:bg-muted hover:text-foreground group-hover:opacity-100">
                          <MoreHorizontal size={14} />
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )
        ))}
        {sessions.length === 0 && (
          <div className="px-2 py-2 text-[11px] opacity-70">{t('assistant.noChats')}</div>
        )}
      </div>

      {menu && createPortal(
        <div ref={menuRef} data-chat-history-menu
          className="fixed z-[10050] min-w-[120px] rounded-lg border border-border bg-popover p-1 shadow-lg"
          style={{ left: Math.max(4, menu.x), top: Math.max(4, menu.y) }}
          onContextMenu={(event) => event.preventDefault()}>
          <button type="button"
            onClick={() => {
              const target = sessions.find(item => item.id === menu.id)
              setDraft(target?.title || '')
              setEditingId(menu.id)
              setMenu(null)
            }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-foreground hover:bg-muted">
            <Pencil size={13} /> {t('assistant.renameChat')}
          </button>
          <button type="button"
            onClick={() => { onDelete(menu.id); setMenu(null) }}
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-destructive/10">
            <Trash2 size={13} /> {t('assistant.deleteChat')}
          </button>
        </div>, document.body)}
    </aside>
  )
}
