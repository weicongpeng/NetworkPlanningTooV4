/**
 * 选中图层要素求和结果弹窗（点/线/面/混合）
 *
 * 数据取自 featureSelectionStore（地图选区），统计口径见 utils/featureSum.ts。
 */
import { useMemo } from 'react'
import { X, Sigma, Copy } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import {
  summarizeFeatures, formatLength, formatArea,
  type FeatureSumResult, type PointSum, type LineSum, type PolygonSum,
} from '../../utils/featureSum'
import { useToastStore } from '../../store/toastStore'

interface FeatureSumDialogProps {
  open: boolean
  features: Array<Record<string, any>>
  onClose: () => void
}

type Row = { label: string; value: string | number }

function StatRow({ label, value }: Row) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1 border-b border-border/50 last:border-0">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-xs font-medium text-foreground tabular-nums text-right">{value}</span>
    </div>
  )
}

function Section({ title, rows }: { title: string; rows: Row[] }) {
  if (rows.length === 0) return null
  return (
    <div className="flex flex-col gap-0.5">
      <div className="text-xs font-semibold text-primary mt-2 mb-0.5">{title}</div>
      {rows.map((row) => <StatRow key={row.label} {...row} />)}
    </div>
  )
}

function pointRows(s: PointSum, t: (key: string) => string): Row[] {
  if (s.features === 0) return []
  return [
    { label: t('map.sumFeatures'), value: s.features },
    { label: t('map.sumPointCount'), value: s.points },
  ]
}

function lineRows(s: LineSum, t: (key: string) => string): Row[] {
  if (s.features === 0) return []
  return [
    { label: t('map.sumFeatures'), value: s.features },
    { label: t('map.sumParts'), value: s.parts },
    { label: t('map.sumTotalLength'), value: formatLength(s.totalLength) },
    { label: t('map.sumAvgLength'), value: formatLength(s.avgLength) },
    { label: t('map.sumMaxLength'), value: formatLength(s.maxLength) },
    { label: t('map.sumNodes'), value: s.nodes },
    { label: t('map.sumUniqueNodes'), value: s.uniqueNodes },
    { label: t('map.sumSegments'), value: s.segments },
  ]
}

function polygonRows(s: PolygonSum, t: (key: string) => string): Row[] {
  if (s.features === 0) return []
  return [
    { label: t('map.sumFeatures'), value: s.features },
    { label: t('map.sumParts'), value: s.parts },
    { label: t('map.sumTotalArea'), value: formatArea(s.totalArea) },
    { label: t('map.sumAvgArea'), value: formatArea(s.avgArea) },
    { label: t('map.sumMaxArea'), value: formatArea(s.maxArea) },
    { label: t('map.sumTotalPerimeter'), value: formatLength(s.totalPerimeter) },
    { label: t('map.sumAvgPerimeter'), value: formatLength(s.avgPerimeter) },
    { label: t('map.sumNodes'), value: s.nodes },
    { label: t('map.sumUniqueNodes'), value: s.uniqueNodes },
    { label: t('map.sumSegments'), value: s.segments },
    { label: t('map.sumRings'), value: s.rings },
    { label: t('map.sumHoles'), value: s.holes },
  ]
}

/** 结果转纯文本（复制用） */
function resultText(
  r: FeatureSumResult,
  rows: Array<[string, Row[]]>,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  const lines = [t('map.sumFeatureCount', { count: r.featureCount })]
  for (const [title, group] of rows) {
    if (group.length === 0) continue
    lines.push(`[${title}]`, ...group.map((x) => `${x.label}: ${x.value}`))
  }
  return lines.join('\n')
}

/** 剪贴板写入（WebView2 / 非安全上下文降级 execCommand），失败显式提示 */
async function copyText(text: string, t: (key: string) => string): Promise<void> {
  const toast = useToastStore.getState().show
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(ta)
      if (!ok) throw new Error('execCommand copy failed')
    }
    toast(t('map.sumCopyDone') || '求和结果已复制')
  } catch (e) {
    console.error('[FeatureSumDialog] 复制失败:', e)
    toast(t('map.sumCopyFailed') || '复制失败，请手动选取结果文本')
  }
}

export default function FeatureSumDialog({ open, features, onClose }: FeatureSumDialogProps) {
  const { t } = useTranslation()
  const result = useMemo(() => summarizeFeatures(features), [features])

  if (!open) return null

  const sections: Array<[string, Row[]]> = [
    [t('map.sumPointSection'), pointRows(result.point, t)],
    [t('map.sumLineSection'), lineRows(result.line, t)],
    [t('map.sumPolygonSection'), polygonRows(result.polygon, t)],
  ]
  const hasGeometry = result.withGeometry > 0

  const copyResult = () => {
    void copyText(resultText(result, sections, t), t)
  }

  return (
    <div
      className="fixed inset-0 z-[5000] flex items-center justify-center bg-black/20"
      onClick={onClose}
    >
      <div
        className="bg-card border border-border rounded-lg shadow-lg p-5 w-[540px] max-h-[80vh] flex flex-col gap-2"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Sigma size={16} className="text-primary" />
            {t('map.sumDialogTitle') || '选中要素求和'}
            <span className="text-xs font-normal text-muted-foreground">
              {t('map.sumFeatureCount', { count: result.featureCount })}
            </span>
          </div>
          <button
            className="text-muted-foreground hover:text-foreground transition-colors"
            onClick={onClose}
            title={t('common.close') || '关闭'}
          >
            <X size={16} />
          </button>
        </div>

        <div className="text-[11px] text-muted-foreground">
          {t('map.sumBasisHint') || '长度/面积按选中图形的 WGS84 坐标计算，多部件按部件累计'}
        </div>

        <div className="flex-1 overflow-y-auto pr-1">
          {hasGeometry ? (
            <>
              <Section title={t('map.sumOverview')} rows={[
                { label: t('map.sumFeatures'), value: result.featureCount },
                { label: t('map.sumWithGeometry'), value: result.withGeometry },
                ...(result.withoutGeometry > 0
                  ? [{ label: t('map.sumWithoutGeometry'), value: result.withoutGeometry } as Row] : []),
                ...(result.other > 0
                  ? [{ label: t('map.sumOtherGeometry'), value: result.other } as Row] : []),
              ]} />
              {sections.map(([title, rows]) => <Section key={title} title={title} rows={rows} />)}
            </>
          ) : (
            <div className="py-8 text-center text-xs text-muted-foreground">
              {t('map.sumNoGeometry') || '当前选中要素没有图形几何，无法计算长度/面积'}
            </div>
          )}
        </div>

        <div className="flex justify-end gap-2 mt-2">
          <button
            onClick={copyResult}
            disabled={!hasGeometry}
            className="px-3 py-1.5 text-xs rounded border border-border text-foreground hover:bg-muted transition-colors flex items-center gap-1 disabled:opacity-40"
            title={t('map.sumCopyHint') || '复制统计结果为文本'}
          >
            <Copy size={13} />
            {t('map.sumCopy') || '复制结果'}
          </button>
          <button
            onClick={onClose}
            className="px-3 py-1.5 text-xs rounded bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
          >
            {t('common.close') || '关闭'}
          </button>
        </div>
      </div>
    </div>
  )
}
