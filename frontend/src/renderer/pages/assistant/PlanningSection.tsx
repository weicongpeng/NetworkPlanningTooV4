/**
 * 诊断报告「规划参数核查」分区：PCI 复用距离/模值 + TAC 插花。
 * 数据来自后端 planning 槽位（TAC 为无图层几何口径）。
 */
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldCheck, ShieldAlert, HelpCircle } from 'lucide-react'
import type {
  AssistantPlanning, AssistantPlanningPci, AssistantPlanningTac, PlanningNeighborRelations,
} from '../../services/api'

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
            {tac.layer_status === 'unmatched' ? (
              <span className="text-red-600">{t('assistant.planningTacLayerUnmatched')}</span>
            ) : tac.layer_tac !== null && tac.layer_tac !== undefined ? (
              <span>{t('assistant.planningTacLayer')}：
                <span className="text-foreground">{tac.layer_tac}</span></span>
            ) : null}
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

type NeighborRow = NonNullable<PlanningNeighborRelations['rows']>[number]

const cleanFrequency = (value?: string | null) =>
  String(value ?? '').trim().replace(/\.0+$/, '')

const frequencyPair = (row: NeighborRow) => {
  const source = cleanFrequency(row.source_frequency)
  const target = cleanFrequency(row.target_frequency)
  return source && target ? `${source}>${target}` : ''
}

const NEIGHBOR_COLUMNS: {
  header: string
  value: (row: NeighborRow) => string
  compact?: boolean
}[] = [
  { header: 'planningNeighborSourceKey', value: (n) => n.source_key ?? n.source_site_id ?? '' },
  { header: 'planningNeighborSourceCell', value: (n) => n.source_cell_name ?? '' },
  { header: 'planningNeighborTarget', value: (n) => n.cell_name ?? '' },
  { header: 'planningNeighborKey', value: (n) => n.target_key ?? '' },
  { header: 'planningNeighborType', value: (n) => n.relation_type ?? '' },
  { header: 'planningNeighborSourceVendor', value: (n) => n.source_vendor ?? '' },
  { header: 'planningNeighborTargetVendor', value: (n) => n.target_vendor ?? '' },
  { header: 'planningNeighborFrequencyPair', value: frequencyPair, compact: true },
]

function NeighborRelationsBlock({ relations }: { relations?: PlanningNeighborRelations }) {
  const { t } = useTranslation()
  const [searchOpen, setSearchOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [filters, setFilters] = useState<Record<number, string>>({})
  const rows = relations?.rows || []
  const visibleRows = rows.filter((row) => NEIGHBOR_COLUMNS.every((column, index) =>
    column.value(row).toLowerCase().includes((filters[index] || '').trim().toLowerCase())))
  const displayRows = expanded ? visibleRows : visibleRows.slice(0, 10)
  const frequencyCounts = rows.reduce((counts, row) => {
    const source = cleanFrequency(row.source_frequency)
    const target = cleanFrequency(row.target_frequency)
    if (!source || !target) return counts
    const sourceValue = Number(source)
    const targetValue = Number(target)
    if (!Number.isFinite(sourceValue) || !Number.isFinite(targetValue)) return counts
    const same = sourceValue === targetValue
    return same
      ? { ...counts, same: counts.same + 1 }
      : { ...counts, diff: counts.diff + 1 }
  }, { same: 0, diff: 0 })
  const exportExcel = async () => {
    const XLSX = await import('xlsx')
    const aoa = [
      NEIGHBOR_COLUMNS.map(column => t(`assistant.${column.header}`)),
      ...rows.map(row => NEIGHBOR_COLUMNS.map(column => column.value(row))),
    ]
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(aoa), '邻区关系列表')
    XLSX.writeFile(book, '邻区关系列表.xlsx')
  }
  return (
    <div className="rounded border border-border p-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">{t('assistant.planningNeighborRelations')}</span>
        <div className="flex items-center gap-3">
          {relations?.found && (
            <>
              <span className="opacity-70">
                {t('assistant.planningNeighborCount', {
                  count: relations.count ?? rows.length,
                })}
              </span>
              <span className="opacity-70">
                {t('assistant.planningNeighborFreqStats', frequencyCounts)}
              </span>
            </>
          )}
          {rows.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => { setSearchOpen(!searchOpen); setExpanded(true) }}
                className="rounded border border-border px-2 py-0.5 text-xs"
              >
                {t('assistant.planningNeighborSearch')}
              </button>
              <button
                type="button"
                onClick={() => setExpanded(!expanded)}
                className="rounded border border-border px-2 py-0.5 text-xs"
              >
                {t(expanded ? 'assistant.planningNeighborCollapse' : 'assistant.planningNeighborExpand')}
              </button>
              <button
                type="button"
                onClick={exportExcel}
                className="rounded border border-border px-2 py-0.5 text-xs"
              >
                {t('assistant.exportNeighborExcel')}
              </button>
            </>
          )}
        </div>
      </div>
      {!relations?.found || rows.length === 0 ? (
        <div className="pt-1">
          {relations?.message || t('assistant.planningNeighborNoData')}
        </div>
      ) : (
        <div className="overflow-x-auto pt-1">
          <table className="w-full border-collapse text-left">
            <thead>
              <tr className="border-b border-border">
                {NEIGHBOR_COLUMNS.map((column) => (
                  <th key={column.header}
                    className={`py-1 font-medium opacity-70 whitespace-nowrap ${column.compact ? 'w-[104px] px-1' : 'px-2'}`}>
                    {t(`assistant.${column.header}`)}
                  </th>
                ))}
              </tr>
              {searchOpen && (
                <tr className="border-b border-border">
                  {NEIGHBOR_COLUMNS.map((column, index) => (
                    <th key={column.header} className="px-2 py-1">
                      <input
                        aria-label={t(`assistant.${column.header}`)}
                        value={filters[index] || ''}
                        onChange={(e) => setFilters({ ...filters, [index]: e.target.value })}
                        className="w-full min-w-[80px] rounded border border-border bg-background px-1 py-0.5 text-xs font-normal"
                      />
                    </th>
                  ))}
                </tr>
              )}
            </thead>
            <tbody>
              {visibleRows.length === 0 ? (
                <tr>
                  <td colSpan={NEIGHBOR_COLUMNS.length} className="px-2 py-1 opacity-70">
                    {t('assistant.planningNeighborNoMatch')}
                  </td>
                </tr>
              ) : displayRows.map((neighbor, i) => (
                <tr key={`${neighbor.target_key}-${i}`} className="border-b border-border/60">
                  {NEIGHBOR_COLUMNS.map((column) => (
                    <td key={column.header}
                      className={`py-1 text-foreground whitespace-nowrap ${column.compact ? 'w-[104px] px-1' : 'px-2'}`}>
                      {column.value(neighbor) || '—'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {relations?.note && <div className="pt-1 opacity-70">{relations.note}</div>}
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
      <NeighborRelationsBlock relations={planning.neighbor_relations} />
    </div>
  )
}
