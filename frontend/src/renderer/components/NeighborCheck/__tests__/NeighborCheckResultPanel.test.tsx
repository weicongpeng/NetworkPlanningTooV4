import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

const dict: Record<string, string> = {
  'neighborCheck.types.too_far': '过远邻区',
  'neighborCheck.types.external_mismatch': '外部数据不一致',
  'neighborCheck.column.aSectorName': '源小区名称',
  'neighborCheck.column.bSectorName': '目标小区名称',
  'neighborCheck.column.pair.aSectorName': '源小区名称',
  'neighborCheck.column.pair.bSectorName': '目标小区名称',
  'neighborCheck.column.pair.aVendor': '厂家-源',
  'neighborCheck.column.pair.bVendor': '厂家-目标',
  'neighborCheck.column.cell.aSectorName': '小区名称',
  'neighborCheck.column.cell.aVendor': '厂家',
  'neighborCheck.column.distanceM': '源小区与目标小区距离(米)',
  'neighborCheck.column.field': '不一致字段',
  'neighborCheck.column.externalValue': '外部值',
  'neighborCheck.column.workparamsValue': '工参值',
  'neighborCheck.column.sourceFile': '来源文件',
  'neighborCheck.search': '搜索',
  'neighborCheck.export': '导出',
  'neighborCheck.exportAll': '全部导出',
  'neighborCheck.exportCsv': '导出当前类别',
  'neighborCheck.skippedCells': '跳过小区',
  'neighborCheck.skippedCellsTitle': '已跳过 {{count}} 个工参数据不全的小区',
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, optionsOrFallback?: string | Record<string, unknown>) => {
      const raw = dict[key] ?? (typeof optionsOrFallback === 'string' ? optionsOrFallback : undefined)
      if (raw === undefined) return undefined
      if (!optionsOrFallback || typeof optionsOrFallback === 'string') return raw
      return raw.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(optionsOrFallback[name] ?? ''))
    },
  }),
}))

import { NeighborCheckResultPanel } from '../NeighborCheckResultPanel'

const PAIR_ROW = {
  networkType: 'LTE', relationType: 'LTE-LTE',
  aCellKey: 'S1_1', bCellKey: 'S3_1',
  aSiteId: 'S1', aSiteName: '站点1', aSectorId: '1', aSectorName: '小区1',
  aVendor: '华为', aPci: 10, aFrequency: 100, aCoverageType: '室外',
  bSiteId: 'S3', bSiteName: '站点3', bSectorId: '1', bSectorName: '小区3',
  bVendor: '中兴', bPci: 30, bFrequency: 100, bCoverageType: '室外',
  distanceM: 5100, reason: '过远',
}

const EXTERNAL_ROW = {
  networkType: 'LTE', rule: '4G到4G外部数据',
  aSiteId: 'S1', aSectorId: '1', aSectorName: '小区1', aVendor: '华为',
  cellKey: 'LTE:1_1', bSectorName: '外部小区3', bVendor: '中兴',
  field: '物理小区识别码',
  externalValue: '99', workparamsValue: '10', sourceFile: 'nbr.xlsx',
  reason: '外部值不一致',
}

const RESULT = {
  taskId: 't-1',
  status: 'completed' as const,
  progress: 100,
  networkType: 'LTE' as const,
  totalCells: 10,
  poolCells: 100,
  hasNeighborData: true,
  skippedCount: 1,
  skippedCells: [{ siteId: 'S9', sectorId: '9', sectorName: '小区9', reason: 'missing_coordinates' as const }],
  startTime: '',
  summary: { too_far: 1, external_mismatch: 1 },
  results: { too_far: [PAIR_ROW], external_mismatch: [EXTERNAL_ROW] },
}

const renderPanel = (activeCategory: 'too_far' | 'external_mismatch' | 'none',
  loadingFlags: { pagedLoading?: boolean; preparing?: boolean } = {}) => {
  const onExportAll = vi.fn()
  const onExportCsv = vi.fn()
  const view = render(
    <NeighborCheckResultPanel
      result={RESULT}
      config={{} as any}
      loading={false}
      emptyHint=""
      activeCategory={activeCategory}
      onCategoryChange={vi.fn()}
      pagedRows={activeCategory === 'too_far' ? [PAIR_ROW] : [EXTERNAL_ROW]}
      pagedTotal={1}
      pagedPage={1}
      pageSize={200}
      pagedLoading={loadingFlags.pagedLoading ?? false}
      preparing={loadingFlags.preparing ?? false}
      onPageChange={vi.fn()}
      onFiltersChange={vi.fn()}
      exportState="idle"
      onExportAll={onExportAll}
      onExportCsv={onExportCsv}
    />
  )
  return { ...view, onExportAll, onExportCsv }
}

describe('NeighborCheckResultPanel', () => {
  it('邻区对表格展示源/目标列与距离', () => {
    renderPanel('too_far')
    expect(screen.getByRole('columnheader', { name: '源小区主键' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '目标小区主键' })).toBeTruthy()
    expect(screen.getByText('S1_1')).toBeTruthy()
    expect(screen.getByText('S3_1')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '源小区名称' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '目标小区名称' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '源小区与目标小区距离(米)' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '厂家-源' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '厂家-目标' })).toBeTruthy()
    expect(screen.getByText('华为')).toBeTruthy()
    // 类别名只在页签出现一次，下方结果表不再重复标签
    expect(screen.getAllByText('过远邻区')).toHaveLength(1)
  })

  it('非邻区对类别列名不带「源」前缀', () => {
    renderPanel('none')
    expect(screen.getByRole('columnheader', { name: '小区名称' })).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: '源小区名称' })).toBeNull()
  })

  it('跳过小区卡片点击后展示明细气泡', () => {
    renderPanel('too_far')
    expect(screen.queryByText('已跳过 1 个工参数据不全的小区')).toBeNull()
    fireEvent.click(screen.getByTitle('跳过小区'))
    expect(screen.getByText('已跳过 1 个工参数据不全的小区')).toBeTruthy()
  })

  it('外部不一致表格展示字段级 diff 列', () => {
    renderPanel('external_mismatch')
    expect(screen.getByRole('columnheader', { name: '不一致字段' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '外部值' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '工参值' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '来源文件' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '厂家-源' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '厂家-目标' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '目标小区名称' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '源基站ID' })).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: '基站ID', exact: true })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: '小区ID' })).toBeNull()
    expect(screen.queryByRole('columnheader', { name: '小区名称' })).toBeNull()
  })

  it('搜索在导出左侧，导出下拉提供全部导出与导出当前类别', () => {
    const { onExportAll, onExportCsv } = renderPanel('too_far')
    const searchButton = screen.getByRole('button', { name: /搜索/ })
    const exportButton = screen.getByRole('button', { name: /导出/ })
    expect(searchButton.compareDocumentPosition(exportButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    fireEvent.click(exportButton)
    expect(screen.getByRole('button', { name: '全部导出' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '导出当前类别' }))
    expect(onExportCsv).toHaveBeenCalledTimes(1)

    fireEvent.click(exportButton)
    fireEvent.click(screen.getByRole('button', { name: '全部导出' }))
    expect(onExportAll).toHaveBeenCalledTimes(1)
  })

  it('明细索引准备中显示转圈提示，不误报无异常', () => {
    renderPanel('none', { preparing: true })
    expect(screen.getByText('明细索引构建中，稍后自动加载…')).toBeTruthy()
    expect(screen.queryByText('未发现邻区配置问题')).toBeNull()
  })
})
