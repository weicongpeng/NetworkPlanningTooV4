/** 诊断报告卡：固定槽位渲染与导出入口。 */
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { assistantApi, imApi } from '../../services/api'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))
vi.mock('../assistant/Charts', () => ({ ChartRenderer: () => null }))
vi.mock('../assistant/MiniMap', () => ({ MiniMap: () => null }))
vi.mock('../assistant/ReportExport', () => ({
  captureReportSnapshots: vi.fn(async () => ({ chartUrls: [] })),
  comparisonSymbol: (value: number, threshold: number, fallback = '') =>
    value < threshold ? '<' : value > threshold ? '>' : fallback,
  exportReportWord: vi.fn(), exportReportPdf: vi.fn(),
}))

import { ReportCard } from '../assistant/ReportCard'
import type { DiagnosisReport } from '../../services/api'

const report: DiagnosisReport = {
  ok: true, report_id: 7, cell_name: 'A1', network_type: 'LTE',
  window: { start: '2026-11-23', end: '2026-11-24' },
  identity: { found: true, cell_name: 'A1', cell_id: 's1', pci: 100 },
  params: {
    found: true,
    rows: [{ name: 'A3事件偏移', value: 3, anomaly: null }],
    groups: [
      { key: 'lte_freq_event', label: '4G同频/异频事件和切换门限', total_count: 1,
        rows: [{ name: 'A3事件偏移', value: 3, anomaly: null }] },
      { key: 'lte_to_nr', label: '4G到5G重定向/重选门限', total_count: 0,
        rows: [], message: '未匹配到相关参数' },
    ],
  },
  alarms: { available: true, cell_alarms: [{ alarm_name: 'DU小区退服', occur_time: '2026-11-23 10:00:00', severity_label: '主要', affects_service: true }], site_alarms: [] },
  kpi: {
    rows: [{ metric_id: 'lte_erab_drop_rate', name: 'E-RAB掉话率', value: 5, unit: '%', aggregation: 'ratio' }],
    trend: [
      { '时间(日)': '2026-11-23', lte_erab_drop_rate: 4 },
      { '时间(日)': '2026-11-24', lte_erab_drop_rate: 6 },
    ],
    charts: [],
  },
  planning: {
    found: true, search_radius_km: 2, nearby_count: 12,
    pci: { status: 'ok', target_pci: 100, conflicts: [], reuse_gate_m: 2000,
      nearest_same_pci_distance_m: null, nearest_same_pci_cell: null, checked_neighbors: 12 },
    tac: { status: 'hit', mode: 'geometric', target_tac: 1, layer_status: 'unmatched',
      dominant_tac: 2, is_singularity: true, valid_neighbor_count: 8,
      neighbor_tac_distribution: [{ tac: 2, count: 6 }] },
    neighbor_relations: {
      found: true, source: 'nms', count: 2, is_nr_source: true, nr_lte_count: 0,
      rows: [{ source_key: 'S1_1', source_site_id: 'S1', source_cell_name: 'A1',
        cell_name: 'N1', target_key: '100_1', relation_type: '邻接', is_external: false }],
    },
  },
  findings: [{
    id: 'F1', rule_id: 'lte_drop_high', scene: 'LTE 掉话率偏高', severity: 'high',
    status: 'hit', status_label: '命中', threshold_status: 'draft', root_causes: [],
    suggestions: ['核查告警'], references: [],
    evidence: [{ id: 'K1', metric_id: 'lte_erab_drop_rate', label: 'E-RAB掉话率', value: 5, unit: 'percent', op: '>', threshold: 1 }],
  }],
  narrative: { conclusion: '命中 1 项异常', suggestions: [{ text: '核查告警', evidence: ['F1'] }] },
}

describe('ReportCard', () => {
  it('独立浏览模式冻结标题行并填满顶部间隙', () => {
    const { container } = render(<ReportCard report={report} stickyHeader />)
    const title = screen.getByText(/assistant.reportTitle/).parentElement as HTMLElement
    expect(title.className).toContain('sticky')
    expect(title.className).toContain('-mt-3')
    expect(container.firstElementChild?.className).not.toContain('mt-2')
  })

  it('规则证据百分比保留 2 位小数，0/100 显示整数', () => {
    const percentReport: DiagnosisReport = {
      ...report,
      findings: [{
        ...report.findings![0],
        evidence: [
          { id: 'K0', value: 0, unit: 'percent', op: '<', threshold: 1 },
          { id: 'K100', value: 100, unit: '%', op: '>', threshold: 99 },
          { id: 'K13', value: 13.2217, unit: 'percent', op: '>', threshold: 10 },
        ],
      }],
    }
    render(<ReportCard report={percentReport} />)
    expect(screen.getByText(/K0 0%/)).toBeTruthy()
    expect(screen.getByText(/K100 100%/)).toBeTruthy()
    expect(screen.getByText(/K13 13.22%/)).toBeTruthy()
  })

  it('renders all fixed slots with evidence and narrative', () => {
    render(<ReportCard report={report} />)
    expect(screen.getAllByText(/A1/).length).toBeGreaterThan(0)
    expect(screen.getByText('assistant.reportIdentity')).toBeTruthy()
    expect(screen.getByText('cell_id')).toBeTruthy()
    expect(screen.getByText('assistant.reportParams')).toBeTruthy()
    expect(screen.getByText('assistant.reportAlarms')).toBeTruthy()
    expect(screen.getByText('assistant.reportKpi')).toBeTruthy()
    // KPI 数值：百分比加 %、保留 2 位小数；组内基线列已移除
    expect(screen.getByText('5.00%')).toBeTruthy()
    expect(screen.getByText(/K1 E-RAB掉话率 5.00%/)).toBeTruthy()
    expect(screen.queryByText('assistant.reportKpiBaseline')).toBeNull()
    expect(screen.getByText('assistant.reportPlanning')).toBeTruthy()
    expect(screen.getByText('assistant.planningPci')).toBeTruthy()
    expect(screen.getByText('assistant.planningTac')).toBeTruthy()
    expect(screen.getAllByText(/DU小区退服/).length).toBeGreaterThan(0)
    expect(screen.getByText(/命中 1 项异常/)).toBeTruthy()
    expect(screen.getAllByText(/K1/).length).toBeGreaterThan(0)
  })

  it('renders rule findings as a table and highlights hit titles', () => {
    const { container } = render(<ReportCard report={report} />)
    expect(container.querySelector('table')).toBeTruthy()
    expect(screen.getByText('assistant.reportFindingScene')).toBeTruthy()
    expect(screen.getByText('LTE 掉话率偏高').className).toContain('text-destructive')
  })

  it('splits conclusion into paragraphs and lists suggestions', () => {
    const segmented: DiagnosisReport = {
      ...report,
      narrative: {
        conclusion: '第一段结论。第二段结论！第三段结论？',
        suggestions: [{ text: '核查告警', evidence: ['F1'] }, { text: '复核阈值', evidence: [] }],
      },
    }
    const { container } = render(<ReportCard report={segmented} />)
    const section = Array.from(container.querySelectorAll('details')).find(d =>
      d.querySelector('summary')?.textContent?.includes('assistant.reportConclusion'))
    expect(section).toBeTruthy()
    expect(section!.querySelectorAll('p')).toHaveLength(3)
    expect(section!.querySelectorAll('ol > li')).toHaveLength(2)
  })

  it('渲染关键参数场景匹配与已配邻区关系列表', () => {
    render(<ReportCard report={report} />)
    expect(screen.getByText('4G同频/异频事件和切换门限')).toBeTruthy()
    expect(screen.getByText('4G到5G重定向/重选门限')).toBeTruthy()
    expect(screen.getByText('assistant.paramGroupEmpty')).toBeTruthy()
    expect(screen.getByText('assistant.planningNeighborRelations')).toBeTruthy()
    expect(screen.getByText('assistant.planningTacLayerUnmatched')).toBeTruthy()
    fireEvent.click(screen.getByText('assistant.planningNeighborExpand'))
    expect(screen.getByText('S1_1')).toBeTruthy()
    expect(screen.getAllByText('A1').length).toBeGreaterThan(0)
    expect(screen.getByText('100_1')).toBeTruthy()
    expect(screen.getByText('邻接')).toBeTruthy()
    expect(screen.getByText('assistant.planningNeighborSearch')).toBeTruthy()
    expect(screen.getByText('assistant.exportNeighborExcel')).toBeTruthy()
    expect(screen.queryByText('assistant.planningNeighborExternal')).toBeNull()

    const noNeighbors: DiagnosisReport = {
      ...report,
      planning: { ...report.planning!, neighbor_relations: { found: false, message: '未导入邻区数据' } },
    }
    render(<ReportCard report={noNeighbors} />)
    expect(screen.getAllByText('未导入邻区数据').length).toBeGreaterThan(0)
  })

  it('已配邻区关系列表支持逐列搜索过滤', () => {
    render(<ReportCard report={report} />)
    fireEvent.click(screen.getByText('assistant.planningNeighborSearch'))
    fireEvent.change(screen.getByLabelText('assistant.planningNeighborSourceKey'), {
      target: { value: '无匹配主键' },
    })
    expect(screen.getByText('assistant.planningNeighborNoMatch')).toBeTruthy()
    expect(screen.queryByText('S1_1')).toBeNull()
  })

  it('已配邻区关系列表默认10条并可展开全部', () => {
    const many: DiagnosisReport = {
      ...report,
      planning: {
        ...report.planning!,
        neighbor_relations: {
          found: true, source: 'nms', count: 12,
          rows: Array.from({ length: 12 }, (_, i) => ({
            source_key: `K${i}`, source_cell_name: `S${i}`, cell_name: `N${i}`,
            target_key: `T${i}`, relation_type: 'NR-NR',
          })),
        },
      },
    }
    render(<ReportCard report={many} />)
    expect(screen.getByText('K9')).toBeTruthy()
    expect(screen.queryByText('K10')).toBeNull()
    expect(screen.queryByText('K11')).toBeNull()
    fireEvent.click(screen.getByText('assistant.planningNeighborExpand'))
    expect(screen.getByText('K11')).toBeTruthy()
    fireEvent.click(screen.getByText('assistant.planningNeighborCollapse'))
    expect(screen.queryByText('K11')).toBeNull()
  })

  it('迷你地图半径支持 5/10/20km 档位', async () => {
    const miniMap = await vi.importActual<typeof import('../assistant/MiniMap')>(
      '../assistant/MiniMap')
    expect(miniMap.MINI_MAP_RADIUS_OPTIONS).toEqual([0.5, 1, 2, 3, 5, 10, 20])
  })

  it('迷你地图按 LTE/NR 复选框过滤扇区', async () => {
    const miniMap = await vi.importActual<typeof import('../assistant/MiniMap')>(
      '../assistant/MiniMap')
    const sectors = [{ name: 'l1', network_type: 'LTE' }, { name: 'n1', network_type: 'NR' }]
    expect(miniMap.filterSectorsByNetwork(sectors, { LTE: true, NR: true })).toHaveLength(2)
    expect(miniMap.filterSectorsByNetwork(sectors, { LTE: true, NR: false }))
      .toEqual([sectors[0]])
    expect(miniMap.filterSectorsByNetwork(sectors, { LTE: false, NR: true }))
      .toEqual([sectors[1]])
  })

  it('导出内容包含报告表格与结论段落', async () => {
    const actual = await vi.importActual<typeof import('../assistant/ReportExport')>(
      '../assistant/ReportExport')
    const content = actual.buildExportContent(report)
    expect(content.tables.map(t => t.title)).toEqual(expect.arrayContaining([
      '基础工参', '关键参数匹配', '关键性能指标', '规划参数核查',
      '邻区关系列表', '规则命中', '证据',
    ]))
    const groupTable = content.tables.find(t => t.title === '关键参数匹配')!
    expect(groupTable.rows.some(row => row[0] === '4G到5G重定向/重选门限'
      && row[1] === '未匹配到相关参数')).toBe(true)
    const relationTable = content.tables.find(t => t.title === '邻区关系列表')!
    expect(relationTable.headers).toEqual([
      '源小区主键', '源小区名称', '目标小区', '邻区主键', '关系类型', '厂家-源', '厂家-目标', '源频点-目标频点',
    ])
    expect(relationTable.rows[0][0]).toBe('S1_1')
    expect(actual.comparisonSymbol(-117.432, -105, '>')).toBe('<')
    const kpiTable = content.tables.find(t => t.title === '关键性能指标')!
    expect(kpiTable.headers).not.toContain('单位')
    expect(kpiTable.rows[0][1]).toBe('5.00%')
    expect(content.paragraphs).toContain('命中 1 项异常')
  })

  it('邻区列表不再导出为 OLE 附件', async () => {
    const actual = await vi.importActual<typeof import('../assistant/ReportExport')>(
      '../assistant/ReportExport')
    expect('embedNeighborAttachment' in actual).toBe(false)
    expect('NEIGHBOR_ATTACHMENT_MARKER' in actual).toBe(false)
  })

  it('邻区列表默认展示前 10 条，点击展开后显示完整表格', () => {
    render(<ReportCard report={report} />)
    expect(screen.getByText('S1_1')).toBeTruthy()
    fireEvent.click(screen.getByText('assistant.planningNeighborExpand'))
    expect(screen.getByText('S1_1')).toBeTruthy()
    expect(screen.getByText('assistant.planningNeighborCollapse')).toBeTruthy()
  })

  it('邻区列表展示源-目标频点组合列与同异频统计', () => {
    const freqReport: DiagnosisReport = {
      ...report,
      planning: {
        ...report.planning!,
        neighbor_relations: {
          found: true, count: 3,
          rows: [
            { source_key: 'K1', source_cell_name: 'S1', cell_name: 'N1', target_key: 'T1',
              relation_type: 'LTE-LTE', source_frequency: '1870', target_frequency: '1870.0' },
            { source_key: 'K2', source_cell_name: 'S1', cell_name: 'N2', target_key: 'T2',
              relation_type: 'LTE-LTE', source_frequency: '1870', target_frequency: '874.2' },
            { source_key: 'K3', source_cell_name: 'S1', cell_name: 'N3', target_key: 'T3',
              relation_type: 'LTE-LTE', source_frequency: null, target_frequency: '874.2' },
          ],
        },
      },
    }
    render(<ReportCard report={freqReport} />)
    fireEvent.click(screen.getByText('assistant.planningNeighborExpand'))
    expect(screen.getByText('1870>1870')).toBeTruthy()
    expect(screen.getByText('1870>874.2')).toBeTruthy()
    expect(screen.getByText('assistant.planningNeighborFreqStats')).toBeTruthy()
  })

  it('导出入口合并为下拉，可选 Word 或 PDF', async () => {
    const exportModule = await import('../assistant/ReportExport')
    vi.mocked(exportModule.exportReportWord).mockClear()
    render(<ReportCard report={report} />)
    expect(screen.queryByText('assistant.exportWord')).toBeNull()
    fireEvent.click(screen.getByText('assistant.export'))
    expect(screen.getByText('assistant.exportWord')).toBeTruthy()
    expect(screen.getByText('assistant.exportPdf')).toBeTruthy()
    fireEvent.click(screen.getByText('assistant.exportWord'))
    await waitFor(() => expect(exportModule.exportReportWord).toHaveBeenCalled())
    expect(screen.queryByText('assistant.exportWord')).toBeNull()
  })

  it('导出左侧有分享入口，可发送给成员或复制链接', () => {
    render(<ReportCard report={report} />)
    const shareButton = screen.getByText('assistant.share')
    const exportButton = screen.getByText('assistant.export')
    expect(shareButton.compareDocumentPosition(exportButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(shareButton)
    expect(screen.getByText('assistant.shareToMembers')).toBeTruthy()
    expect(screen.getByText('assistant.shareCopyLink')).toBeTruthy()
  })

  it('分享给成员发送诊断报告卡片消息并带分享令牌', async () => {
    const token = 'abcDEF123456ghijkLMNOP78'
    const publish = vi.spyOn(assistantApi, 'publishReportShare').mockResolvedValue({
      success: true, token, expires_at: '2026-12-20T00:00:00',
    })
    const conversations = vi.spyOn(imApi, 'conversations').mockResolvedValue({
      success: true,
      data: { server_time: '', items: [{ id: 12, kind: 'direct', name: 'Bob',
        other_user: { id: 2, username: 'bob', is_online: true }, member_count: 2 }] },
    } as any)
    const send = vi.spyOn(imApi, 'send').mockResolvedValue({ success: true } as any)
    render(<ReportCard report={report} />)
    fireEvent.click(screen.getByText('assistant.share'))
    fireEvent.click(screen.getByText('assistant.shareToMembers'))
    await screen.findByText('bob')
    fireEvent.click(screen.getByText('bob'))
    fireEvent.click(screen.getByText('im.message.forward'))
    await waitFor(() => expect(send).toHaveBeenCalled())
    expect(send.mock.calls[0][0]).toBe(12)
    expect(send.mock.calls[0][1].kind).toBe('diagnosis_report')
    expect(JSON.parse(send.mock.calls[0][1].content_text || '')).toEqual({
      report_id: report.report_id, cell_name: report.cell_name, share_token: token,
    })
    publish.mockRestore()
    conversations.mockRestore()
    send.mockRestore()
  })

  it('点击复制链接会发布报告快照', async () => {
    const publish = vi.spyOn(assistantApi, 'publishReportShare').mockResolvedValue({
      success: true, token: 'share-token-123', expires_at: '2026-12-20T00:00:00',
    })
    render(<ReportCard report={report} />)
    fireEvent.click(screen.getByText('assistant.share'))
    fireEvent.click(screen.getByText('assistant.shareCopyLink'))
    await waitFor(() => expect(publish).toHaveBeenCalled())
    expect(publish.mock.calls[0][0]).toBe(report.report_id)
    publish.mockRestore()
  })

  it('分享快照携带地图扇区数据，供匿名分享页直接渲染', async () => {
    const publish = vi.spyOn(assistantApi, 'publishReportShare').mockResolvedValue({
      success: true, token: 'map-token-123', expires_at: '2026-12-20T00:00:00',
    })
    const nearby = { success: true, found: true, cell_name: 'A1', radius_km: 1,
      count: 1, sectors: [{ cell_name: 'A1', network_type: 'LTE',
        latitude: 23.1, longitude: 114.2, distance_km: 0, is_target: true }] }
    render(<ReportCard report={report} initialNearbyData={nearby as any} />)
    fireEvent.click(screen.getByText('assistant.share'))
    fireEvent.click(screen.getByText('assistant.shareCopyLink'))
    await waitFor(() => expect(publish).toHaveBeenCalled())
    expect(publish.mock.calls[0][2].nearby_map).toEqual(nearby)
    publish.mockRestore()
  })

  it('关键性能指标按天横向列出且标题不显示报告编号', () => {
    render(<ReportCard report={report} />)
    expect(screen.queryByText('#7')).toBeNull()
    expect(screen.getByRole('columnheader', { name: '2026-11-23' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '2026-11-24' })).toBeTruthy()
    expect(screen.getByText('4.00%')).toBeTruthy()
    expect(screen.getByText('6.00%')).toBeTruthy()
    expect(screen.getByText('5.00%')).toBeTruthy()
  })

  it('忙时口径在日期列表头只显示起始时间，全天口径不变', () => {
    const busy: DiagnosisReport = {
      ...report,
      kpi: {
        ...report.kpi!,
        granularity: 'busy_hour',
        trend: (report.kpi!.trend || []).map((row) => ({
          ...row,
          '时间(小时)': `${row['时间(日)']} 18:00`,
          '忙时时段': '18:00-19:00',
        })),
      },
    }
    render(<ReportCard report={busy} />)
    expect(screen.getByRole('columnheader', { name: '2026-11-23 18:00' })).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '2026-11-24 18:00' })).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: /19:00/ })).toBeNull()

    const day: DiagnosisReport = { ...report, kpi: { ...report.kpi!, granularity: 'day' } }
    render(<ReportCard report={day} />)
    expect(screen.getAllByRole('columnheader', { name: '2026-11-23' }).length).toBeGreaterThan(0)
  })
})
