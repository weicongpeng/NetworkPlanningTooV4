/**
 * 诊断报告导出：Markdown 由后端同一套模板生成（与报告正文一致），
 * Excel 按槽位分 sheet（xlsx 已是项目依赖）。
 */
import * as XLSX from 'xlsx'
import { assistantApi, type DiagnosisReport } from '../../services/api'

function downloadText(text: string, filename: string, type = 'text/markdown;charset=utf-8') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

export async function exportReportMarkdown(report: DiagnosisReport,
  granularity?: 'busy_hour' | 'day') {
  if (!report.report_id) return
  const { markdown } = await assistantApi.reportMarkdown(report.report_id, granularity)
  downloadText(markdown, `${report.cell_name || 'cell'}_诊断报告.md`)
}

function addSheet(wb: XLSX.WorkBook, name: string, rows: Record<string, unknown>[]) {
  const sheet = XLSX.utils.json_to_sheet(rows.length ? rows : [{ 说明: '无数据' }])
  XLSX.utils.book_append_sheet(wb, sheet, name.slice(0, 31))
}

export function exportReportExcel(report: DiagnosisReport, kpi = report.kpi) {
  const wb = XLSX.utils.book_new()
  const identity = report.identity || {}
  addSheet(wb, '小区标识', Object.entries(identity).filter(([key]) => key !== 'found')
    .map(([key, value]) => ({ 字段: key, 值: value as string })))
  addSheet(wb, '关键参数', (report.params?.rows || []).map(r => ({
    参数: r.name, 值: r.value as string, 异常: r.anomaly || '',
  })))
  addSheet(wb, '近期告警', [
    ...(report.alarms?.cell_alarms || []).map(a => ({ 级别: '小区级', ...a })),
    ...(report.alarms?.site_alarms || []).map(a => ({ 级别: '站点级', ...a })),
  ])
  addSheet(wb, '关键指标', (kpi?.rows || []).map(r => ({
    指标: r.name, 值: r.value, 单位: r.unit, 组内基线: r.baseline as string,
    聚合: r.aggregation as string, 口径出处: r.source as string,
  })))
  addSheet(wb, '诊断结论', (report.findings || []).map(f => ({
    编号: f.id, 场景: f.scene, 结果: f.status_label, 严重度: f.severity,
    阈值状态: f.threshold_status === 'draft' ? '草稿待复核' : '已确认',
    建议: f.suggestions.join('；'),
  })))
  addSheet(wb, '证据', (report.findings || []).flatMap(f => f.evidence.map(e => ({
    编号: e.id, 关联结论: f.id, 指标: e.label, 值: e.value, 单位: e.unit,
    比较: `${e.op} ${e.threshold}`, 基线: e.baseline as string, 时间窗: e.window as string,
  }))))
  XLSX.writeFile(wb, `${report.cell_name || 'cell'}_诊断报告.xlsx`)
}
