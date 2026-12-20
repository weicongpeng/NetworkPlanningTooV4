/**
 * 诊断报告「根因评估」分区：工参可信度、共享属性、场景画像、功率余量、
 * 证据、根因假设与建议块、数据缺口。数据来自后端 assessment 槽位；旧报告没有该槽位时不渲染。
 * 文字（方向、告警类别、指标名等）由后端给出，固定标签走 i18n；配色只用主题语义 token。
 */
import { useTranslation } from 'react-i18next'
import { AlertTriangle, CheckCircle2, HelpCircle } from 'lucide-react'
import type { AssistantAction, AssistantAssessment, AssistantHypothesis } from '../../services/api'

function Chip({ children, tone = 'default' }: { children: React.ReactNode; tone?: 'default' | 'warn' | 'danger' }) {
  const cls = tone === 'danger'
    ? 'text-destructive border-destructive/50'
    : tone === 'warn' ? 'text-warning-foreground border-warning-foreground/50'
      : 'text-foreground border-border'
  return <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] ${cls}`}>{children}</span>
}

function HeaderFacts({ assessment }: { assessment: AssistantAssessment }) {
  const { t } = useTranslation()
  const sharing = assessment.sharing || {}
  const scene = assessment.scene || {}
  const power = assessment.power
  const confidence = assessment.confidence || 'low'
  const facts: { label: string; value: string; tone?: 'warn' | 'danger' }[] = [{
    label: t('assistant.assessmentConfidence'),
    value: assessment.confidence_label || t(`assistant.assessment${confidence[0].toUpperCase()}${confidence.slice(1)}`),
    tone: confidence === 'low' ? 'danger' : confidence === 'medium' ? 'warn' : undefined,
  }]
  if (sharing.mode_label) {
    const plmns = (sharing.plmns || []).join('、')
    facts.push({ label: t('assistant.assessmentSharing'), value: sharing.mode_label + (plmns ? `（${plmns}）` : '') })
  }
  if (scene.cover_type_label) {
    const spacing = scene.avg_site_spacing_m ? `（≈${scene.avg_site_spacing_m}m）` : ''
    facts.push({
      label: t('assistant.assessmentScene'),
      value: `${scene.cover_type_label}${scene.spacing_band_label ? `·${scene.spacing_band_label}` : ''}${spacing}`,
    })
  }
  if (power) {
    facts.push({
      label: t('assistant.assessmentPowerHeadroom'),
      value: power.headroom_available
        ? `${power.headroom} ${power.unit || 'dBm'}（${power.max_tx_power} − ${power.actual_tx_power}）`
        : t('assistant.assessmentPowerMissing'),
      tone: power.headroom_available ? undefined : 'warn',
    })
  }
  return (
    <div className="flex flex-wrap gap-1.5 pb-1">
      {facts.map(fact => (
        <span key={fact.label} className="text-foreground">
          <span className="opacity-70">{fact.label}：</span>
          <Chip tone={fact.tone}>{fact.value}</Chip>
        </span>
      ))}
    </div>
  )
}

function ActionBlock({ action }: { action: AssistantAction }) {
  const { t } = useTranslation()
  return (
    <li className="whitespace-normal">
      <span className="text-foreground">{action.priority}. {action.text}</span>
      {action.requires_joint_review && (
        <Chip tone="warn"><AlertTriangle size={11} />{t('assistant.assessmentJointReview')}</Chip>
      )}
      {action.param && (
        <div className="pl-3 opacity-90">
          {action.param.name}
          <span className="ml-1 opacity-70">[{t('assistant.assessmentParamCurrent')} {action.param.current}]</span>
          <div className="pl-3">{action.param.direction}；{action.param.max_step}</div>
        </div>
      )}
      {action.monitoring.length > 0 && (
        <div className="pl-3 opacity-70">
          {t('assistant.assessmentMonitoring')}：{action.monitoring.join('、')}
          <span className="mx-1">·</span>{t('assistant.assessmentVerification')}：{action.verification_window}
          <span className="mx-1">·</span>{t('assistant.assessmentRollback')}：{action.rollback}
        </div>
      )}
    </li>
  )
}

function HypothesisCard({ hypothesis }: { hypothesis: AssistantHypothesis }) {
  const { t } = useTranslation()
  const Icon = hypothesis.confidence === 'high' ? CheckCircle2
    : hypothesis.confidence === 'medium' ? HelpCircle : AlertTriangle
  return (
    <div className="rounded border border-border p-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="font-medium text-foreground">
          {hypothesis.id} {hypothesis.label}
        </span>
        <Chip tone={hypothesis.confidence === 'low' ? 'danger' : hypothesis.confidence === 'medium' ? 'warn' : 'default'}>
          <Icon size={12} />{hypothesis.confidence}
        </Chip>
        {hypothesis.pending_verification && <Chip tone="warn">{t('assistant.assessmentPending')}</Chip>}
      </div>
      <div className="pt-1 text-foreground">{hypothesis.direction}</div>
      {hypothesis.note && <div className="opacity-70">{hypothesis.note}</div>}
      <div className="opacity-70">
        {t('assistant.reportFindingEvidence')}：{hypothesis.evidence.join(' ')}
      </div>
      {hypothesis.actions.length > 0 && (
        <ol className="list-none space-y-1 pl-1 pt-1">
          {hypothesis.actions.map(action => <ActionBlock key={action.priority} action={action} />)}
        </ol>
      )}
    </div>
  )
}

export function AssessmentSection({ assessment }: { assessment?: AssistantAssessment }) {
  const { t } = useTranslation()
  if (!assessment?.found) {
    return (
      <div className="rounded border border-border p-2">
        {assessment?.message || t('assistant.noData')}
      </div>
    )
  }
  const checks = assessment.workparam_checks || []
  const evidence = (assessment.evidence || []).filter(item => item.kind)
  const gaps = assessment.data_gaps || []
  return (
    <div className="space-y-2">
      <HeaderFacts assessment={assessment} />
      {checks.length > 0 && (
        <div>
          <div className="font-medium text-foreground">{t('assistant.assessmentChecks')}</div>
          {checks.map(check => (
            <div key={check.id} className={check.level === 'error' ? 'text-destructive' : 'text-warning-foreground'}>
              {check.id} {check.check}：{check.message}
            </div>
          ))}
        </div>
      )}
      <div>
        <div className="font-medium text-foreground">{t('assistant.assessmentHypotheses')}</div>
        {(assessment.hypotheses || []).length === 0
          ? <div className="opacity-70">{t('assistant.noData')}</div>
          : (assessment.hypotheses || []).map(hypothesis => (
            <div key={hypothesis.id} className="pb-2">
              <HypothesisCard hypothesis={hypothesis} />
            </div>
          ))}
      </div>
      {gaps.length > 0 && (
        <div>
          <div className="font-medium text-foreground">{t('assistant.assessmentDataGaps')}</div>
          {gaps.map(gap => <div key={gap.code} className="text-warning-foreground">{gap.message}</div>)}
        </div>
      )}
      {evidence.length > 0 && (
        <details>
          <summary className="cursor-pointer text-foreground">{t('assistant.assessmentEvidence')}（{evidence.length}）</summary>
          {evidence.map(item => (
            <div key={item.id}>
              {item.id} {item.label}{item.count ? ` ×${item.count}` : ''}
              {item.detail ? <span className="opacity-70">（{item.detail}）</span> : null}
            </div>
          ))}
        </details>
      )}
    </div>
  )
}
