/**
 * 诊断规则管理弹窗：阈值/运算符/逻辑/严重度/制式/启停的应用内配置入口。
 * 保存写后端用户覆盖目录并热重载，下次诊断立即生效；可逐条恢复内置默认。
 * 配色只用主题语义 token（项目主题切 CSS 变量，dark: 变体不生效）。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { X, RefreshCw, Save, RotateCcw, SlidersHorizontal, Loader2 } from 'lucide-react'
import { assistantApi, type AssistantPlanningConfig, type AssistantRule, type AssistantRuleCondition } from '../../services/api'

const OPS: Array<AssistantRuleCondition['op']> = ['>', '>=', '<', '<=', '=', '!=']
const SEVERITIES: Array<AssistantRule['severity']> = ['high', 'medium', 'low']

type Draft = {
  enabled: boolean
  logic: AssistantRule['logic']
  severity: AssistantRule['severity']
  network_types: Array<'LTE' | 'NR'>
  conditions: AssistantRuleCondition[]
}

function toDraft(rule: AssistantRule): Draft {
  return {
    enabled: rule.enabled,
    logic: rule.logic,
    severity: rule.severity,
    network_types: [...rule.network_types],
    conditions: rule.conditions.map(c => ({ ...c })),
  }
}

function isDirty(rule: AssistantRule, draft: Draft): boolean {
  if (rule.enabled !== draft.enabled || rule.logic !== draft.logic
      || rule.severity !== draft.severity) return true
  if (rule.network_types.join(',') !== draft.network_types.join(',')) return true
  if (rule.conditions.length !== draft.conditions.length) return true
  return rule.conditions.some((c, i) => {
    const d = draft.conditions[i]
    return !d || c.metric_id !== d.metric_id || c.op !== d.op
      || Number(c.threshold) !== Number(d.threshold)
  })
}

export function RuleManager({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation()
  const [rules, setRules] = useState<AssistantRule[]>([])
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const [loading, setLoading] = useState(false)
  const [savingId, setSavingId] = useState('')
  const [error, setError] = useState('')
  const [hint, setHint] = useState('')
  const [planCfg, setPlanCfg] = useState<AssistantPlanningConfig | null>(null)
  const [planGate, setPlanGate] = useState('')
  const [planSaving, setPlanSaving] = useState(false)
  const [planMsg, setPlanMsg] = useState('')

  const loadPlanCfg = useCallback(async () => {
    setPlanMsg('')
    try {
      const res = await assistantApi.getPlanningConfig()
      setPlanCfg(res.data)
      setPlanGate(String(res.data.pci_reuse_distance_macro_m))
    } catch (e: any) {
      setPlanCfg(null)
      setPlanMsg(e?.response?.data?.detail || e?.message || t('assistant.unknownError'))
    }
  }, [t])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const res = await assistantApi.listRules()
      const list = res.data || []
      setRules(list)
      setDrafts(Object.fromEntries(list.map(r => [r.rule_id, toDraft(r)])))
    } catch (e: any) {
      setError(e?.response?.data?.detail || e.message || t('assistant.unknownError'))
    }
    await loadPlanCfg()
    setLoading(false)
  }, [loadPlanCfg, t])

  useEffect(() => { load() }, [load])

  const grouped = useMemo(() => {
    const groups: Record<string, AssistantRule[]> = { NR: [], LTE: [] }
    for (const rule of rules) {
      const key = rule.network_types.includes('NR') ? 'NR' : 'LTE'
      ;(groups[key] || (groups[key] = [])).push(rule)
    }
    return groups
  }, [rules])

  const patchDraft = (ruleId: string, fn: (d: Draft) => void) => {
    setDrafts(prev => {
      const cur = prev[ruleId]
      if (!cur) return prev
      const next = { ...cur, conditions: cur.conditions.map(c => ({ ...c })) }
      fn(next)
      return { ...prev, [ruleId]: next }
    })
  }

  const save = async (rule: AssistantRule) => {
    const draft = drafts[rule.rule_id]
    if (!draft) return
    setSavingId(rule.rule_id)
    setError('')
    setHint('')
    try {
      const res = await assistantApi.updateRule(rule.rule_id, draft)
      setRules(res.data || [])
      setDrafts(Object.fromEntries((res.data || []).map(r => [r.rule_id, toDraft(r)])))
      setHint(t('assistant.ruleSaved'))
      setTimeout(() => setHint(''), 2500)
    } catch (e: any) {
      setError(e?.response?.data?.detail || e.message || t('assistant.unknownError'))
    } finally {
      setSavingId('')
    }
  }

  const reset = async (rule: AssistantRule) => {
    setSavingId(rule.rule_id)
    setError('')
    try {
      const res = await assistantApi.resetRule(rule.rule_id)
      setRules(res.data || [])
      setDrafts(Object.fromEntries((res.data || []).map(r => [r.rule_id, toDraft(r)])))
    } catch (e: any) {
      setError(e?.response?.data?.detail || e.message || t('assistant.unknownError'))
    } finally {
      setSavingId('')
    }
  }

  const toggleNetwork = (ruleId: string, net: 'LTE' | 'NR') => {
    patchDraft(ruleId, d => {
      d.network_types = d.network_types.includes(net)
        ? d.network_types.filter(n => n !== net)
        : [...d.network_types, net]
    })
  }

  const savePlanCfg = async () => {
    const value = Number(planGate)
    if (!Number.isFinite(value) || value <= 0) {
      setPlanMsg(t('assistant.planningGateInvalid'))
      return
    }
    setPlanSaving(true)
    try {
      const res = await assistantApi.updatePlanningConfig({ pci_reuse_distance_macro_m: value })
      setPlanCfg(res.data)
      setPlanMsg(res.data.source === 'override' ? t('assistant.planningSaved') : t('assistant.planningSavedDefault'))
    } catch (e: any) {
      setPlanMsg(e?.response?.data?.detail || e?.message || t('assistant.unknownError'))
    } finally {
      setPlanSaving(false)
    }
  }

  const resetPlanCfg = async () => {
    setPlanSaving(true)
    try {
      const res = await assistantApi.resetPlanningConfig()
      setPlanCfg(res.data)
      setPlanGate(String(res.data.pci_reuse_distance_macro_m))
      setPlanMsg(t('assistant.planningResetDone'))
    } catch (e: any) {
      setPlanMsg(e?.response?.data?.detail || e?.message || t('assistant.unknownError'))
    } finally {
      setPlanSaving(false)
    }
  }

  // portal 到 body 并抬高层级：Leaflet 地图窗格 z-index 可达 700+，
  //  留在报告卡内部会被后续渲染的地图盖住。
  return createPortal(
    <div className="fixed inset-0 z-[10020] flex items-center justify-center bg-black/40 p-4"
      onClick={onClose}>
      <div className="w-full max-w-3xl max-h-[85vh] flex flex-col rounded-lg border border-border bg-card shadow-xl"
        onClick={e => e.stopPropagation()}>
        {/* 头部 */}
        <div className="flex items-center justify-between border-b border-border px-4 py-3">
          <span className="flex items-center gap-2 text-sm font-medium text-foreground">
            <SlidersHorizontal size={16} /> {t('assistant.ruleManagerTitle')}
          </span>
          <div className="flex items-center gap-2">
            <button onClick={load} disabled={loading}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
              <RefreshCw size={12} className={loading ? 'animate-spin' : ''} /> {t('assistant.refresh')}
            </button>
            <button onClick={onClose}
              className="rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground">
              <X size={16} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4 text-xs">
          <p className="text-muted-foreground leading-relaxed">{t('assistant.ruleManagerHint')}</p>
          {error && <div className="rounded border border-red-500/30 bg-red-500/10 px-2 py-1.5 text-red-600">{error}</div>}
          {hint && <div className="rounded border border-green-500/30 bg-green-500/10 px-2 py-1.5 text-green-600">{hint}</div>}
          {loading && <div className="flex items-center gap-2 text-muted-foreground"><Loader2 size={14} className="animate-spin" /> {t('assistant.loading')}</div>}

          {/* 规划核查参数 */}
          <div className="rounded-lg border border-border bg-muted/30 p-3">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-sm font-semibold text-foreground">
                {t('assistant.planningParamsTitle')}
              </span>
              {planCfg && (
                <span className={`text-[11px] ${planCfg.source === 'override' ? 'text-primary' : 'opacity-60'}`}>
                  {planCfg.source === 'override'
                    ? t('assistant.ruleCustomized') : t('assistant.ruleBuiltin')}
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1 text-muted-foreground">
                {t('assistant.planningReuseGate')}
                <input
                  type="number" min={planCfg?.bounds_m?.min} max={planCfg?.bounds_m?.max}
                  value={planGate}
                  onChange={(e) => setPlanGate(e.target.value)}
                  className="w-24 rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
                />
                m
              </label>
              <button onClick={savePlanCfg} disabled={planSaving}
                className="inline-flex items-center gap-1 rounded border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:border-primary hover:text-primary disabled:opacity-50">
                <Save size={12} /> {t('assistant.ruleSave')}
              </button>
              <button onClick={resetPlanCfg} disabled={planSaving}
                className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
                <RotateCcw size={12} /> {t('assistant.planningReset')}
              </button>
            </div>
            <div className="mt-1.5 text-[11px] opacity-70">
              {t('assistant.planningParamsHint', {
                default: planCfg?.defaults?.pci_reuse_distance_macro_m ?? 1000,
                indoor: planCfg?.pci_reuse_distance_indoor_m ?? 500,
              })}
            </div>
            {planMsg && <div className="mt-1 text-[11px] text-muted-foreground">{planMsg}</div>}
          </div>

          {Object.entries(grouped).map(([net, list]) => list.length > 0 && (
            <div key={net}>
              <div className="sticky top-0 bg-card py-1 text-sm font-semibold text-foreground border-b border-border mb-2">
                {net === 'NR' ? t('assistant.ruleGroupNR') : t('assistant.ruleGroupLTE')}
                <span className="ml-2 text-muted-foreground font-normal">（{list.length}）</span>
              </div>
              <div className="space-y-2">
                {list.map(rule => {
                  const draft = drafts[rule.rule_id]
                  if (!draft) return null
                  const dirty = isDirty(rule, draft)
                  return (
                    <div key={rule.rule_id}
                      className={`rounded border px-3 py-2 ${draft.enabled ? 'border-border bg-background' : 'border-border bg-muted/40 opacity-75'}`}>
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input type="checkbox" checked={draft.enabled}
                            onChange={e => patchDraft(rule.rule_id, d => { d.enabled = e.target.checked })}
                            className="accent-[var(--primary)]" />
                          <span className="font-medium text-foreground">{rule.scene}</span>
                        </label>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          {t(`assistant.severity_${draft.severity}`)}
                        </span>
                        {rule.source === 'override' && (
                          <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[10px] text-primary">
                            {t('assistant.ruleCustomized')}
                          </span>
                        )}
                        <div className="ml-auto flex items-center gap-1.5">
                          {(['LTE', 'NR'] as const).map(netOpt => (
                            <label key={netOpt}
                              className="inline-flex items-center gap-1 text-muted-foreground cursor-pointer">
                              <input type="checkbox" checked={draft.network_types.includes(netOpt)}
                                onChange={() => toggleNetwork(rule.rule_id, netOpt)}
                                className="accent-[var(--primary)]" />
                              {netOpt}
                            </label>
                          ))}
                          {rule.source === 'override' && (
                            <button onClick={() => reset(rule)} disabled={savingId === rule.rule_id}
                              title={t('assistant.ruleReset')}
                              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50">
                              <RotateCcw size={12} />
                            </button>
                          )}
                          <button onClick={() => save(rule)} disabled={!dirty || savingId === rule.rule_id}
                            className="inline-flex items-center gap-1 rounded bg-primary px-2 py-1 text-primary-foreground hover:opacity-90 disabled:opacity-40">
                            {savingId === rule.rule_id
                              ? <Loader2 size={12} className="animate-spin" />
                              : <Save size={12} />}
                            {t('assistant.ruleSave')}
                          </button>
                        </div>
                      </div>

                      {/* 阈值条件 */}
                      <div className="mt-2 space-y-1.5">
                        {draft.conditions.map((cond, idx) => (
                          <div key={`${rule.rule_id}-${idx}`}
                            className="flex flex-wrap items-center gap-2 text-muted-foreground">
                            <code className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-foreground">
                              {cond.metric_id}
                            </code>
                            <select value={cond.op}
                              onChange={e => patchDraft(rule.rule_id, d => {
                                d.conditions[idx].op = e.target.value as AssistantRuleCondition['op']
                              })}
                              className="rounded border border-border bg-background px-1.5 py-1 text-foreground focus:outline-none focus:border-primary">
                              {OPS.map(op => <option key={op} value={op}>{op}</option>)}
                            </select>
                            <input type="number" step="any" value={cond.threshold}
                              onChange={e => patchDraft(rule.rule_id, d => {
                                d.conditions[idx].threshold = Number(e.target.value)
                              })}
                              className="w-28 rounded border border-border bg-background px-2 py-1 text-foreground focus:outline-none focus:border-primary" />
                            {cond.granularity && (
                              <span className="text-[10px] opacity-75">{cond.granularity}</span>
                            )}
                          </div>
                        ))}
                      </div>

                      {/* 命中逻辑 + 严重度 */}
                      <div className="mt-2 flex flex-wrap items-center gap-3 text-muted-foreground">
                        <label className="inline-flex items-center gap-1.5">
                          {t('assistant.ruleLogic')}
                          <select value={draft.logic}
                            onChange={e => patchDraft(rule.rule_id, d => {
                              d.logic = e.target.value as Draft['logic']
                            })}
                            className="rounded border border-border bg-background px-1.5 py-1 text-foreground focus:outline-none focus:border-primary">
                            <option value="any">{t('assistant.ruleLogicAny')}</option>
                            <option value="all">{t('assistant.ruleLogicAll')}</option>
                          </select>
                        </label>
                        <label className="inline-flex items-center gap-1.5">
                          {t('assistant.ruleSeverity')}
                          <select value={draft.severity}
                            onChange={e => patchDraft(rule.rule_id, d => {
                              d.severity = e.target.value as Draft['severity']
                            })}
                            className="rounded border border-border bg-background px-1.5 py-1 text-foreground focus:outline-none focus:border-primary">
                          {SEVERITIES.map(sv => (
                            <option key={sv} value={sv}>{t(`assistant.severity_${sv}`)}</option>
                          ))}
                          </select>
                        </label>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body,
  )
}
