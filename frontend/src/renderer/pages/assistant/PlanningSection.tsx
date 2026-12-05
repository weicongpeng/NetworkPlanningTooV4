/**
 * 诊断报告「规划参数核查」分区：PCI 复用距离/模值 + TAC 插花。
 * 数据来自后端 planning 槽位（TAC 为无图层几何口径）。
 */
import { useTranslation } from 'react-i18next'
import { ShieldCheck, ShieldAlert, HelpCircle } from 'lucide-react'
import type { AssistantPlanning, AssistantPlanningPci, AssistantPlanningTac } from '../../services/api'

function StatusBadge({ status }: { status: string }) {
  const { t } = useTranslation()
  const key = status === 'ok'
    ? 'planningStatusOk'
    : status === 'hit' ? 'planningStatusHit' : 'planningStatusInsufficient'
  const cls = status === 'ok'
    ? 'text-emerald-600 border-emerald-400'
    : status === 'hit'
      ? 'text-red-600 border-red-400'
      : 'text-muted-foreground border-border'
  const Icon = status === 'ok' ? ShieldCheck : status === 'hit' ? ShieldAlert : HelpCircle
  return (
    <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] ${cls}`}>
      <Icon size={12} /> {t(`assistant.${key}`)}
    </span>
  )
}

function PciBlock({ pci }: { pci: AssistantPlanningPci }) {
  const { t } = useTranslation()
  return (
    <div className="rounded border border-border p-2">
      <div className="flex items-center justify-between">
        <span className="font-medium text-foreground">{t('assistant.planningPci')}</span>
        <StatusBadge status={pci.status} />
      </div>
      {pci.status === 'insufficient' ? (
        <div className="pt-1">{pci.message || t('assistant.planningStatusInsufficient')}</div>
      ) : (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
            {pci.target_pci !== null && pci.target_pci !== undefined && (
              <span>PCI：<span className="text-foreground">{pci.target_pci}</span></span>
            )}
            {pci.target_frequency !== null && pci.target_frequency !== undefined && (
              <span>{t('assistant.miniMapShowFreq')}：
                <span className="text-foreground">{pci.target_frequency} MHz</span></span>
            )}
            {pci.reuse_gate_m !== undefined && (
              <span>{t('assistant.planningReuseGate')}：{Math.round(pci.reuse_gate_m)} m</span>
            )}
            {pci.nearest_same_pci_distance_m !== null && pci.nearest_same_pci_distance_m !== undefined && (
              <span>{t('assistant.planningNearestSamePci')}：
                <span className="text-foreground">
                  {pci.nearest_same_pci_cell}（{Math.round(pci.nearest_same_pci_distance_m)} m）
                </span>
              </span>
            )}
            {pci.checked_neighbors !== undefined && (
              <span>{t('assistant.planningCheckedNeighbors')}：{pci.checked_neighbors}</span>
            )}
          </div>
          {(pci.conflicts || []).length > 0 ? (
            <div className="pt-1.5">
              <div className="font-medium text-foreground">{t('assistant.planningConflicts')}</div>
              {(pci.conflicts || []).map((c, i) => (
                <div key={`${c.check_type}-${c.cell_name}-${i}`} className="pl-2 text-red-600">
                  [{c.check_label || c.check_type}] {c.cell_name}：{c.reason}
                </div>
              ))}
            </div>
          ) : (
            <div className="pt-1 text-emerald-600">{t('assistant.planningNoConflict')}</div>
          )}
          {pci.note && <div className="pt-1 opacity-70">{pci.note}</div>}
        </>
      )}
    </div>
  )
}

function TacBlock({ tac }: { tac: AssistantPlanningTac }) {
  const { t } = useTranslation()
  return (
    <div className="rounded border border-border p-2">
      <div className="flex items-center justify-between">
        <span className="font-medium text-foreground">{t('assistant.planningTac')}</span>
        <StatusBadge status={tac.status} />
      </div>
      {tac.status === 'insufficient' ? (
        <div className="pt-1">{tac.message || t('assistant.planningStatusInsufficient')}</div>
      ) : (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 pt-1">
            {tac.target_tac !== null && tac.target_tac !== undefined && (
              <span>{t('assistant.planningTacTarget')}：
                <span className="text-foreground">{tac.target_tac}</span></span>
            )}
            {tac.dominant_tac !== null && tac.dominant_tac !== undefined && (
              <span>{t('assistant.planningTacDominant')}：
                <span className="text-foreground">{tac.dominant_tac}</span></span>
            )}
            {tac.valid_neighbor_count !== undefined && (
              <span>{t('assistant.planningTacNeighbors')}：{tac.valid_neighbor_count}</span>
            )}
            {tac.diff_tac_ratio !== null && tac.diff_tac_ratio !== undefined && (
              <span>{t('assistant.planningTacDiffRatio')}：
                <span className="text-foreground">{(tac.diff_tac_ratio * 100).toFixed(1)}%</span></span>
            )}
            <span className={tac.is_singularity ? 'text-red-600' : 'text-emerald-600'}>
              {tac.is_singularity ? t('assistant.planningTacSingularity') : t('assistant.planningTacNormal')}
            </span>
          </div>
          {(tac.neighbor_tac_distribution || []).length > 0 && (
            <div className="flex flex-wrap gap-x-3 gap-y-1 pt-1 opacity-80">
              {(tac.neighbor_tac_distribution || []).slice(0, 8).map((d) => (
                <span key={d.tac}>TAC {d.tac}：{d.count}</span>
              ))}
            </div>
          )}
          {tac.note && <div className="pt-1 opacity-70">{tac.note}</div>}
        </>
      )}
    </div>
  )
}

export function PlanningSection({ planning }: { planning?: AssistantPlanning }) {
  const { t } = useTranslation()
  if (!planning || planning.found === false) {
    return (
      <div className="rounded border border-border p-2">
        {planning?.message || t('assistant.noData')}
      </div>
    )
  }
  return (
    <div className="space-y-2">
      <PciBlock pci={planning.pci} />
      <TacBlock tac={planning.tac} />
    </div>
  )
}
