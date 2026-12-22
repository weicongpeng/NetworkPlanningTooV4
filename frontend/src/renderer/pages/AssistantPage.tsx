/**
 * 智能问答页面（小区诊断已拆到独立页）
 * - 对话查基站参数/小区指标/周边站点/全量工参（Function Calling，数值全部来自后端）
 * - 每条回答带「图表 / 明细表 / 取数配方」三段，图上数字与明细同源、可核对
 * - 配色一律用主题语义 token（项目主题只切 CSS 变量、不加 .dark 类，dark: 变体不生效）
 */
import { useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { Bot, Send, Database, AlertTriangle, Loader2, ArrowRight, Table2, Receipt } from 'lucide-react'
import { assistantApi, type AssistantArtifact, type AssistantProvenance } from '../services/api'
import { ChartRenderer } from './assistant/Charts'
import { ReportCard } from './assistant/ReportCard'
import { ChatHistorySidebar } from './assistant/ChatHistorySidebar'
import {
  loadSessions, newSession, saveSessions, titleFromMessages,
  type ChatMessage, type ChatSession,
} from '../utils/assistantHistory'

type Msg = ChatMessage

export function AssistantPage() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const [messages, setMessages] = useState<Msg[]>([])
  const [sessions, setSessions] = useState<ChatSession[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [hydrated, setHydrated] = useState(false)
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [configured, setConfigured] = useState<boolean | null>(null)
  const [inputHeight, setInputHeight] = useState<number | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const dividerRef = useRef<{ startY: number; startHeight: number } | null>(null)

  const onDividerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const area = e.currentTarget.nextElementSibling as HTMLElement | null
    dividerRef.current = { startY: e.clientY, startHeight: area?.offsetHeight || 48 }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onDividerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dividerRef.current) return
    // 上拖增大输入框、下拖减小；上下限按当前面板实测高度计算，避免首拖跳变
    const max = Math.max(72, (panelRef.current?.offsetHeight || 400) - 160)
    const next = dividerRef.current.startHeight - (e.clientY - dividerRef.current.startY)
    setInputHeight(Math.max(44, Math.min(max, next)))
  }
  const onDividerUp = () => { dividerRef.current = null }

  useEffect(() => {
    assistantApi.getLlmConfig().then((c) => setConfigured(!!c.configured)).catch(() => setConfigured(false))
    const loaded = loadSessions()
    setSessions(loaded)
    setActiveId(loaded[0]?.id || null)
    setMessages(loaded[0]?.messages || [])
    setHydrated(true)
  }, [])

  useEffect(() => {
    if (hydrated) saveSessions(sessions)
  }, [sessions, hydrated])

  useEffect(() => {
    if (!hydrated || !activeId) return
    setSessions(prev => prev.map(session => session.id === activeId ? {
      ...session,
      title: titleFromMessages(messages, session.title),
      messages,
      updatedAt: new Date().toISOString(),
    } : session))
  }, [messages, activeId, hydrated])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: 'smooth' })
  }, [messages, loading])

  const send = async (text: string) => {
    const q = text.trim()
    if (!q || loading) return
    const history: Msg[] = [...messages, { role: 'user', content: q }]
    if (!activeId) {
      const session = newSession(titleFromMessages(history, t('assistant.newChatTitle')))
      setActiveId(session.id)
      setSessions(prev => [session, ...prev])
    }
    setMessages(history)
    setInput('')
    setLoading(true)
    try {
      const res = await assistantApi.chat(history.map((m) => ({ role: m.role, content: m.content })))
      if (!res.configured) {
        setMessages((m) => [...m, { role: 'assistant', content: res.message || t('assistant.notConfiguredShort') }])
      } else {
        setMessages((m) => [...m, { role: 'assistant', content: res.reply, artifacts: res.artifacts }])
      }
    } catch (e: any) {
      setMessages((m) => [...m, {
        role: 'assistant',
        content: `${t('assistant.errorPrefix')}：${e?.response?.data?.detail || e.message || t('assistant.unknownError')}`,
      }])
    } finally {
      setLoading(false)
    }
  }

  const selectSession = (id: string) => {
    const session = sessions.find(item => item.id === id)
    if (!session) return
    setActiveId(id)
    setMessages(session.messages)
  }

  const createSession = () => {
    const session = newSession(t('assistant.newChatTitle'))
    setActiveId(session.id)
    setMessages([])
    setSessions(prev => [session, ...prev])
  }

  const renameSession = (id: string, title: string) => {
    setSessions(prev => prev.map(session => session.id === id ? { ...session, title } : session))
  }

  const deleteSession = (id: string) => {
    setSessions(prev => prev.filter(session => session.id !== id))
    if (activeId === id) {
      setActiveId(null)
      setMessages([])
    }
  }

  return (
    <div className="flex h-full p-4">
      <div className="flex flex-1 min-h-0 flex-col overflow-hidden rounded-lg border border-border bg-card">
        <div className="flex items-center gap-1.5 border-b border-border px-4 py-2.5 text-sm font-medium text-foreground">
          <Bot size={16} /> {t('assistant.chatTitle')}
        </div>
        <div className="flex flex-1 min-h-0">
          <ChatHistorySidebar sessions={sessions} activeId={activeId}
            onSelect={selectSession} onNew={createSession}
            onRename={renameSession} onDelete={deleteSession} />
          <div className="flex flex-1 min-w-0 flex-col">
      {configured === false && (
        <button
          onClick={() => navigate('/license')}
          className="flex items-start gap-2 text-left rounded-lg px-3 py-2 border border-amber-500/20 bg-amber-500/10 text-sm text-warning-foreground hover:border-amber-500/50"
        >
          <AlertTriangle size={18} className="mt-0.5 shrink-0" />
          <div className="flex-1">{t('assistant.notConfigured')}</div>
          <ArrowRight size={16} className="mt-0.5 shrink-0" />
        </button>
      )}

          <div ref={panelRef} className="flex flex-col flex-1 min-h-0 overflow-hidden">
        <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
          {messages.length === 0 && (
            <div className="h-full flex flex-col items-center justify-center text-center gap-4 text-muted-foreground">
              <Bot size={40} />
              <div className="text-sm max-w-2xl">{t('assistant.emptyHint')}</div>
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`flex gap-3 ${m.role === 'user' ? 'flex-row-reverse' : ''}`}>
              <div className={`shrink-0 w-8 h-8 rounded-full flex items-center justify-center ${
                m.role === 'user'
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-secondary text-secondary-foreground'}`}>
                {m.role === 'user' ? <Database size={16} /> : <Bot size={16} />}
              </div>
              <div className={`max-w-[85%] rounded-lg px-4 py-2.5 text-sm whitespace-pre-wrap ${
                m.role === 'user'
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-muted text-foreground'}`}>
                {m.content}
                {m.artifacts?.map((a, ai) => <ArtifactView key={ai} artifact={a} />)}
              </div>
            </div>
          ))}
          {loading && (
            <div className="flex gap-3 items-center text-muted-foreground text-sm">
              <Loader2 size={16} className="animate-spin" /> {t('assistant.loading')}
            </div>
          )}
        </div>

        <div role="separator" aria-orientation="horizontal"
          title={t('assistant.resizeHint')}
          onPointerDown={onDividerDown} onPointerMove={onDividerMove}
          onPointerUp={onDividerUp} onPointerCancel={onDividerUp}
          className="h-1.5 shrink-0 cursor-row-resize border-t border-border bg-muted/40" />

        <div className="flex shrink-0 gap-2 px-3 py-2.5"
          style={inputHeight === null ? undefined : { height: inputHeight }}>
          <textarea
            value={input}
            rows={1}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                send(input)
              }
            }}
            placeholder={t('assistant.inputPlaceholder')}
            aria-label={t('assistant.inputPlaceholder')}
            className="flex-1 min-h-0 resize-none rounded border border-border bg-background text-foreground px-2.5 py-1.5 text-xs leading-5 focus:outline-none focus:border-primary placeholder:text-muted-foreground"
          />
          <button
            onClick={() => send(input)}
            disabled={loading || !input.trim()}
            className="self-end flex items-center gap-1.5 rounded bg-primary text-primary-foreground px-3 py-1.5 text-xs hover:opacity-90 disabled:opacity-50"
          >
            <Send size={15} /> {t('assistant.send')}
          </button>
        </div>
          </div>
          </div>
        </div>
      </div>
    </div>
  )
}

function ArtifactView({ artifact }: { artifact: AssistantArtifact }) {
  const { t } = useTranslation()
  const [showTable, setShowTable] = useState(false)
  const [showRecipe, setShowRecipe] = useState(false)
  const charts = artifact.charts || []
  const table = artifact.table
  const prov = artifact.provenance
  const hasPanel = (table?.rows?.length || 0) > 0 || !!prov

  return (
    <div className="mt-2 space-y-2">
      {artifact.report && <ReportCard report={artifact.report} />}
      {charts.map((c, i) => <ChartRenderer key={i} chart={c} />)}

      {hasPanel && (
        <div className="flex flex-wrap gap-2 text-xs">
          {!!table?.rows?.length && (
            <button onClick={() => setShowTable((v) => !v)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary">
              <Table2 size={13} /> {t('assistant.details')}（{prov?.row_count ?? table.rows.length}）
            </button>
          )}
          {!!prov && (
            <button onClick={() => setShowRecipe((v) => !v)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary">
              <Receipt size={13} /> {t('assistant.recipe')}
            </button>
          )}
        </div>
      )}

      {showTable && table && (
        <div className="max-h-72 overflow-auto rounded border border-border">
          <table className="min-w-full text-xs npt-resizable">
            <thead className="sticky top-0 bg-muted text-muted-foreground">
              <tr>
                {table.columns.map((c) => (
                  <th key={c} className="px-2 py-1.5 text-left font-medium whitespace-nowrap">{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, ri) => (
                <tr key={ri} className="border-t border-border">
                  {table.columns.map((c) => (
                    <td key={c} className="px-2 py-1 whitespace-nowrap text-foreground">{formatCell(row[c])}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {showRecipe && prov && <RecipePanel prov={prov} />}
    </div>
  )
}

function RecipePanel({ prov }: { prov: AssistantProvenance }) {
  const { t } = useTranslation()
  const timeText = prov.time_range?.start || prov.time_range?.end
    ? `${prov.time_range?.start || '—'} ~ ${prov.time_range?.end || '—'}`
    : t('assistant.allTime')
  return (
    <div className="rounded border border-border bg-card p-2.5 text-[11px] leading-5 text-muted-foreground space-y-0.5">
      <div><span className="opacity-70">{t('assistant.dataset')}：</span>{prov.dataset_label}</div>
      <div><span className="opacity-70">{t('assistant.timeRange')}：</span>{timeText}{prov.granularity ? ` · ${prov.granularity}` : ''}</div>
      {!!prov.dimensions?.length && (
        <div><span className="opacity-70">{t('assistant.groupBy')}：</span>{prov.dimensions.join('、')}</div>
      )}
      {!!prov.filters?.length && (
        <div><span className="opacity-70">{t('assistant.filters')}：</span>
          {prov.filters.map((f) => `${f.field} ${f.op} ${Array.isArray(f.value) ? f.value.join(',') : f.value ?? ''}`).join('；')}
        </div>
      )}
      <div><span className="opacity-70">{t('assistant.aggregation')}：</span>
        {prov.metrics.map((m) => `${m.metric}=${m.aggregation}${m.unit ? `(${m.unit})` : ''}`).join('；') || '—'}
      </div>
      <div><span className="opacity-70">{t('assistant.performance')}：</span>
        {t('assistant.rowsCount', { count: prov.row_count })} · {prov.elapsed_ms}ms · limit {prov.limit}
      </div>
      {!!prov.degraded?.length && (
        <div className="text-warning-foreground">{t('assistant.degraded')}：{prov.degraded.join('；')}</div>
      )}
      {prov.metrics.some((m) => m.source) && (
        <div className="opacity-70">{t('assistant.source')}：{prov.metrics.map((m) => m.source).filter(Boolean).join('；')}</div>
      )}
    </div>
  )
}

function formatCell(v: any): string {
  if (v === null || v === undefined) return '—'
  if (typeof v === 'number') {
    return Number.isInteger(v) ? String(v) : String(Math.round(v * 10000) / 10000)
  }
  return String(v)
}
