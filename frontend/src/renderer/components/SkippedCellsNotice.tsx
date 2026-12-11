import { AlertCircle } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { SkippedCellInfo } from '@shared/types'

/** 明细最多列出的小区数，超出用「等共 N 个」概括 */
const MAX_LISTED = 5

interface SkippedCellsNoticeProps {
  /** i18n 分组：tac=TAC核查 / tacPlanning=TAC规划 / pciCheck=PCI核查 / neighbor=邻区规划 / neighborCheck=邻区核查 */
  group: 'tac' | 'tacPlanning' | 'pciCheck' | 'neighbor' | 'neighborCheck'
  /** 因工参数据不全被跳过的小区（历史任务摘要可能只保留前若干条） */
  skipped: SkippedCellInfo[]
  /** 实际完成核查/规划的小区数 */
  checkedCount: number
  /** 跳过总数；摘要只带部分明细时用它显示准确数量 */
  skippedCount?: number
  /** 只保留标题行（核查页要求：明细与补充说明都不展示） */
  titleOnly?: boolean
  /** 作为卡片内气泡展示：去掉外层留白与卡片边框 */
  compact?: boolean
}

/**
 * 工参数据不全被跳过的小区提示横幅（黄色，非阻断）
 * 挂在错误横幅同区域，核查/规划完成与查看历史任务时均展示
 */
export function SkippedCellsNotice({ group, skipped, checkedCount, skippedCount, titleOnly = false, compact = false }: SkippedCellsNoticeProps) {
  const { t } = useTranslation()
  const details = skipped || []
  if (details.length === 0 && !skippedCount) return null
  const total = skippedCount ?? details.length

  const reasonText = (reason: SkippedCellInfo['reason']) => {
    switch (reason) {
      case 'missing_ids':
        return t(`${group}.skipReasonMissingIds`) || '缺少基站ID或小区ID'
      case 'not_in_params':
        return t(`${group}.skipReasonNotInParams`) || '工参中未找到该小区'
      case 'missing_pci':
        return t(`${group}.skipReasonMissingPci`) || '缺少PCI，无法核查'
      default:
        return t(`${group}.skipReasonMissingCoordinates`) || '缺少经纬度，无法定位'
    }
  }

  const cellName = (cell: SkippedCellInfo) => cell.sectorName || cell.sectorId || '-'

  return (
    <div className={`${compact ? 'p-2' : 'mb-6 p-3'} bg-amber-500/10 border border-amber-500/20 rounded-lg flex items-start gap-2 shrink-0`}>
      <AlertCircle size={16} className="text-amber-500 flex-shrink-0 mt-0.5" />
      <div className="flex-1">
        <p className="text-amber-500 text-sm font-medium">
          {t(`${group}.skippedCellsTitle`, { count: total }) ||
            `已跳过 ${total} 个工参数据不全的小区`}
        </p>
        {!titleOnly && (
          <>
            <p className="text-amber-600 text-xs mt-0.5">
              {t(`${group}.skippedCellsSummary`, { skipped: total, checked: checkedCount })}
            </p>
            <ul className="mt-1 ml-4 list-disc text-xs text-amber-600 space-y-0.5">
              {details.slice(0, MAX_LISTED).map((cell, i) => (
                <li key={`${cell.siteId || ''}_${cell.sectorId || ''}_${i}`}>
                  {t(`${group}.skippedCellItem`, { name: cellName(cell), reason: reasonText(cell.reason) })}
                </li>
              ))}
            </ul>
            {details.length > MAX_LISTED && (
              <p className="mt-1 ml-4 text-xs text-amber-600">
                {t(`${group}.skippedCellsMore`, { count: total - MAX_LISTED })}
              </p>
            )}
          </>
        )}
      </div>
    </div>
  )
}
