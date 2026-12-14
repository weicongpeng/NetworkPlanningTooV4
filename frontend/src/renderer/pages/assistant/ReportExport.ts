/**
 * 诊断报告导出：Markdown 由后端同一套模板生成；
 * Word / PDF 在前端生成，均含地图快照、指标趋势图与相关表格。
 */
import {
  AlignmentType, BorderStyle, Document, HeadingLevel, ImageRun, Packer, Paragraph,
  Table, TableCell, TableRow, TextRun, WidthType,
} from 'docx'
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate'
import { toPng } from 'html-to-image'
import html2canvas from 'html2canvas'
import { jsPDF } from 'jspdf'
import * as XLSX from 'xlsx'
import type { DiagnosisReport } from '../../services/api'

type Cell = string | number | null | undefined

interface ExportTable { title: string; headers: string[]; rows: Cell[][] }
interface ExportContent { title: string; subtitle: string; tables: ExportTable[]; paragraphs: string[] }
export interface ReportSnapshots { mapUrl?: string; chartUrls: string[] }

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

/**
 * Leaflet 地图 → 平面 canvas 快照。
 * 底图按瓦片网格直接绘制（不经过 DOM transform，杜绝倾斜）；
 * 扇区几何已由 MiniMap 做 wgs84ToGcj02 纠偏，用同一 Leaflet 投影换算像素。
 */
async function captureLeafletMap(container: HTMLElement): Promise<string | null> {
  await new Promise(resolve => setTimeout(resolve, 350))
  const rect = container.getBoundingClientRect()
  if (!rect.width || !rect.height) return null
  const scale = 2
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(rect.width * scale)
  canvas.height = Math.round(rect.height * scale)
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.scale(scale, scale)
  ctx.fillStyle = '#f3f4f6'
  ctx.fillRect(0, 0, rect.width, rect.height)

  const snapshot = (container as any).__nptMapSnapshot as {
    map?: {
      latLngToContainerPoint: (point: [number, number]) => { x: number; y: number }
      getZoom: () => number
      getPixelBounds: () => { min: { x: number; y: number }; max: { x: number; y: number } }
    }
    sectors?: {
      ring: [number, number][]; center: [number, number]; labelAnchor: [number, number]
      color: string; isTarget: boolean; text: string
    }[]
    targetColor?: string
    tileUrl?: string
  } | undefined

  if (snapshot?.map && snapshot.tileUrl) {
    const map = snapshot.map
    const zoom = Math.round(map.getZoom())
    const bounds = map.getPixelBounds()
    const jobs: { url: string; x: number; y: number }[] = []
    for (let tx = Math.floor(bounds.min.x / 256); tx <= Math.floor((bounds.min.x + rect.width) / 256); tx++) {
      for (let ty = Math.floor(bounds.min.y / 256); ty <= Math.floor((bounds.min.y + rect.height) / 256); ty++) {
        jobs.push({
          url: snapshot.tileUrl
            .replace('{s}', String((tx + ty) % 4 + 1))
            .replace('{z}', String(zoom))
            .replace('{x}', String(tx))
            .replace('{y}', String(ty)),
          x: tx * 256 - bounds.min.x,
          y: ty * 256 - bounds.min.y,
        })
      }
    }
    await Promise.all(jobs.map(async (job) => {
      const img = new Image()
      img.crossOrigin = 'anonymous'
      try {
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve()
          img.onerror = () => reject(new Error('tile load failed'))
          img.src = job.url
        })
        ctx.drawImage(img, job.x, job.y, 256, 256)
      } catch { /* 单块瓦片失败不影响整图 */ }
    }))
  } else {
    const tiles = Array.from(container.querySelectorAll<HTMLImageElement>('img.leaflet-tile'))
    await Promise.all(tiles.map(async (tile) => {
      const src = tile.currentSrc || tile.src
      if (!src) return
      const img = new Image()
      img.crossOrigin = 'anonymous'
      try {
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve()
          img.onerror = () => reject(new Error('tile load failed'))
          img.src = src
        })
        const r = tile.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
          ctx.drawImage(img, r.left - rect.left - 1, r.top - rect.top - 1, r.width + 2, r.height + 2)
        }
      } catch { /* 单块瓦片失败不影响整图 */ }
    }))
  }

  if (snapshot?.map && snapshot.sectors) {
    const project = (point: [number, number]) => snapshot.map!.latLngToContainerPoint(point)
    const targetColor = snapshot.targetColor || '#dc2626'
    ctx.save()
    snapshot.sectors.forEach((item) => {
      const points = item.ring.map(project)
      if (points.length > 1) {
        ctx.beginPath()
        points.forEach((pt, i) => (i === 0 ? ctx.moveTo(pt.x, pt.y) : ctx.lineTo(pt.x, pt.y)))
        ctx.closePath()
        ctx.globalAlpha = item.isTarget ? 0.35 : 0.2
        ctx.fillStyle = item.color
        ctx.fill()
        ctx.globalAlpha = 0.8
        ctx.strokeStyle = item.color
        ctx.lineWidth = 1
        ctx.stroke()
      }
      ctx.globalAlpha = 1
      if (item.isTarget) {
        const center = project(item.center)
        ctx.beginPath()
        ctx.arc(center.x, center.y, 13, 0, Math.PI * 2)
        ctx.strokeStyle = targetColor
        ctx.lineWidth = 1.5
        ctx.stroke()
        const anchor = project(item.labelAnchor)
        ctx.font = '10px sans-serif'
        ctx.textAlign = 'center'
        ctx.shadowColor = '#fff'
        ctx.shadowBlur = 3
        ctx.fillStyle = '#111'
        ctx.fillText(item.text, anchor.x, anchor.y - 10)
        ctx.shadowBlur = 0
      }
    })
    ctx.restore()
  }
  return canvas.toDataURL('image/png')
}

/** 页面上的迷你地图与趋势图容器 → PNG dataURL（高德瓦片已开放 CORS） */
export async function captureReportSnapshots(root: HTMLElement | null): Promise<ReportSnapshots> {
  if (!root) return { chartUrls: [] }
  const opts = { pixelRatio: 1, useCORS: true, cacheBust: true, skipFonts: true }
  const mapEl = root.querySelector<HTMLElement>('[data-report-minimap]')
  let mapUrl: string | undefined
  try {
    if (mapEl) mapUrl = await captureLeafletMap(mapEl) ?? await toPng(mapEl, opts)
  } catch {
    mapUrl = undefined
  }
  const chartEls = Array.from(root.querySelectorAll<HTMLElement>('[data-report-chart]'))
  const results = await Promise.all(chartEls.map(async (el) => {
    try { return await toPng(el, opts) } catch { return null }
  }))
  return { mapUrl, chartUrls: results.filter((url): url is string => !!url) }
}

/** 证据比较符按实际数值关系展示（规则卡的 op 是期望关系，负数场景会相反） */
export function comparisonSymbol(value: number | string, threshold: number | string,
  fallback = ''): string {
  const actual = Number(value)
  const limit = Number(threshold)
  if (Number.isNaN(actual) || Number.isNaN(limit)) return fallback
  return actual < limit ? '<' : actual > limit ? '>' : '='
}

/** 报告数据 → 导出内容（Word / PDF 共用，保证两种格式一致） */
/** 指标值统一保留 2 位小数，单位以符号并入数值 */
function formatKpiCell(value: number, unit?: string): string {
  const text = Number(value).toFixed(2)
  const raw = (unit || '').trim()
  const normalized = raw.toLowerCase()
  if (normalized === 'percent' || normalized === '%') return `${text}%`
  if (!raw || ['count', '个', '条', '次'].includes(normalized)) return text
  return `${text}${raw}`
}

export function buildExportContent(report: DiagnosisReport,
  kpi = report.kpi): ExportContent {
  const window = report.window || {}
  const planning = report.planning
  const tables: ExportTable[] = [
    {
      title: '基础工参',
      headers: ['字段', '值'],
      rows: Object.entries(report.identity || {})
        .filter(([key]) => key !== 'found')
        .map(([key, value]) => [key, value as Cell]),
    },
    {
      title: '关键参数',
      headers: ['参数', '值', '异常'],
      rows: (report.params?.rows || []).map(r => [r.name, r.value as Cell, r.anomaly]),
    },
    {
      title: '关键参数匹配',
      headers: ['类别', '参数', '值', '异常'],
      rows: (report.params?.groups || []).flatMap(group =>
        group.message
          ? [[group.label, group.message, null, null] as Cell[]]
          : (group.rows || []).map(r => [group.label, r.name, r.value as Cell, r.anomaly])),
    },
    {
      title: '近期告警',
      headers: ['级别', '时间', '告警', '严重度', '影响业务'],
      rows: [
        ...(report.alarms?.cell_alarms || []).map(a => ['小区级', a.occur_time, a.alarm_name, a.severity_label, a.affects_service]),
        ...(report.alarms?.site_alarms || []).map(a => ['站点级', a.occur_time, a.alarm_name, a.severity_label, a.affects_service]),
      ] as Cell[][],
    },
    {
      title: '关键性能指标',
      headers: ['指标', '值', '聚合', '口径出处'],
      rows: (kpi?.rows || []).map(r => [
        r.name, formatKpiCell(r.value, r.unit), r.aggregation as Cell, r.source as Cell,
      ]),
    },
  ]
  if (planning?.found) {
    tables.push({
      title: '规划参数核查',
      headers: ['检查项', '结果'],
      rows: [
        ['PCI 状态', planning.pci.status],
        ['目标 PCI', planning.pci.target_pci],
        ['复用距离门限', planning.pci.reuse_gate_m],
        ['最近同 PCI 距离', planning.pci.nearest_same_pci_distance_m],
        ['PCI 冲突数', planning.pci.conflicts?.filter(c => c.check_type === 'collision').length || 0],
        ['PCI 混淆数', planning.pci.conflicts?.filter(c => c.check_type === 'confusion').length || 0],
        ['TAC 状态', planning.tac.status],
        ['本小区 TAC', planning.tac.target_tac],
        ['图层 TAC', planning.tac.layer_status === 'unmatched' ? '未落入图层' : planning.tac.layer_tac],
        ['周边主流 TAC', planning.tac.dominant_tac],
        ['异 TAC 邻区占比', planning.tac.diff_tac_ratio],
        ['TAC 插花', planning.tac.is_singularity ? '是' : '否'],
      ],
    })
    const relations = planning.neighbor_relations
    tables.push({
      title: '邻区关系列表',
      headers: ['源小区主键', '源小区名称', '目标小区', '邻区主键', '关系类型', '厂家-源', '厂家-目标'],
      rows: relations?.found
        ? (relations.rows || []).map(n => [
          n.source_key ?? n.source_site_id, n.source_cell_name, n.cell_name,
          n.target_key, n.relation_type, n.source_vendor, n.target_vendor,
        ])
        : [[relations?.message || '未导入网管邻区关系数据',
          null, null, null, null, null, null]],
    })
  }
  tables.push({
    title: '规则命中',
    headers: ['编号', '场景', '结果', '严重度', '建议'],
    rows: (report.findings || []).map(f => [
      f.id, f.scene, f.status_label, f.severity, f.suggestions.join('；'),
    ]),
  })
  tables.push({
    title: '证据',
    headers: ['编号', '关联结论', '指标', '值', '比较', '基线'],
    rows: (report.findings || []).flatMap(f => f.evidence.map(e => [
      e.id, f.id, e.label, formatKpiCell(e.value, e.unit),
      `${comparisonSymbol(e.value, e.threshold, e.op)} ${e.threshold}`,
      e.baseline as Cell,
    ])),
  })

  const paragraphs: string[] = []
  if (report.narrative?.conclusion) {
    paragraphs.push(...(report.narrative.conclusion.match(/[^。！？!?\n]+[。！？!?]?/g) || [])
      .map(part => part.trim()).filter(Boolean))
  }
  ;(report.narrative?.suggestions || []).forEach((s, i) => {
    const refs = (s.evidence || []).join(' ')
    paragraphs.push(`${i + 1}. ${s.text}${refs ? ` [${refs}]` : ''}`)
  })

  return {
    title: `${report.cell_name || 'cell'} 诊断报告`,
    subtitle: `${window.start || '—'} ~ ${window.end || '—'}`,
    tables,
    paragraphs,
  }
}

function dataUrlBytes(dataUrl: string): Uint8Array {
  const base64 = dataUrl.split(',')[1] || ''
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

const BODY_SPACING = { after: 120, line: 360 }
const CELL_MARGINS = { top: 60, bottom: 60, left: 80, right: 80 }
const GRID_LINE = { style: BorderStyle.SINGLE, size: 4, color: 'BFBFBF' }
const TABLE_BORDERS = {
  top: GRID_LINE, bottom: GRID_LINE, left: GRID_LINE, right: GRID_LINE,
  insideHorizontal: GRID_LINE, insideVertical: GRID_LINE,
}

export const NEIGHBOR_ATTACHMENT_MARKER = '__NPT_NEIGHBOR_ATTACHMENT__'
const NEIGHBOR_ATTACHMENT_PART = 'word/embeddings/neighbor_relations.xlsx'

function buildNeighborWorkbook(table: ExportTable): Uint8Array<ArrayBuffer> {
  const sheet = XLSX.utils.aoa_to_sheet([
    table.headers,
    ...table.rows.map(row => row.map(cell => cell ?? '')),
  ])
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, '邻区关系')
  const data = new Uint8Array(XLSX.write(book, {
    bookType: 'xlsx', type: 'array',
  }) as ArrayBuffer)
  const bytes = new Uint8Array(data.byteLength)
  bytes.set(data)
  return bytes
}

function nextRelationshipId(rels: string): string {
  const ids = Array.from(rels.matchAll(/Id="rId(\d+)"/g), match => Number(match[1]))
  return `rId${Math.max(0, ...ids) + 1}`
}

/** 把邻区 XLSX 作为 OLE 表格附件嵌入 docx，正文只保留一个可双击的附件对象。 */
export function embedNeighborAttachment(docx: ArrayBuffer,
  table: ExportTable): Uint8Array<ArrayBuffer> {
  const files = unzipSync(new Uint8Array(docx))
  const relId = nextRelationshipId(strFromU8(files['word/_rels/document.xml.rels']))

  let documentXml = strFromU8(files['word/document.xml'])
  const objectXml = '<w:object w:dxaOrig="9360" w:dyaOrig="5400">'
    + '<v:shapetype id="_x0000_t75" coordsize="21600,21600" o:spt="75" '
    + 'o:preferrelative="t" path="m@4@5l@4@11@9@11@9@5xe" filled="f" stroked="f">'
    + '<v:stroke joinstyle="miter"/><v:formulas><v:f eqn="if lineDrawn pixelLineWidth 0"/>'
    + '<v:f eqn="sum @0 1 0"/><v:f eqn="sum 0 0 @1"/><v:f eqn="prod @2 1 2"/>'
    + '<v:f eqn="prod @3 21600 pixelWidth"/><v:f eqn="prod @3 21600 pixelHeight"/>'
    + '<v:f eqn="sum @0 0 1"/><v:f eqn="prod @6 1 2"/><v:f eqn="prod @7 21600 pixelWidth"/>'
    + '<v:f eqn="sum @8 21600 0"/><v:f eqn="prod @7 21600 pixelHeight"/>'
    + '<v:f eqn="sum @10 21600 0"/></v:formulas>'
    + '<v:path o:extrusionok="f" gradientshapeok="t" o:connecttype="rect"/></v:shapetype>'
    + '<v:shape id="_x0000_S1026" type="#_x0000_t75" style="width:460pt;height:220pt" '
    + 'o:allowincell="f" stroke="t" strokecolor="#7F7F7F">'
    + '<v:fill color="#F8FAFC"/></v:shape>'
    + `<o:OLEObject Type="Embed" ProgID="Excel.Sheet.12" ShapeID="_x0000_S1026" `
    + `DrawAspect="Content" ObjectMode="Once" r:id="${relId}"/></w:object>`
  documentXml = documentXml.replace(
    new RegExp(`<w:t[^>]*>${NEIGHBOR_ATTACHMENT_MARKER}</w:t>`), objectXml)
  files['word/document.xml'] = strToU8(documentXml)

  const relPath = 'word/_rels/document.xml.rels'
  let rels = strFromU8(files[relPath])
  rels = rels.replace('</Relationships>',
    `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/package" Target="embeddings/neighbor_relations.xlsx"/></Relationships>`)
  files[relPath] = strToU8(rels)

  const typesPath = '[Content_Types].xml'
  let types = strFromU8(files[typesPath])
  if (!types.includes('Extension="xlsx"')) {
    types = types.replace('</Types>',
      '<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/></Types>')
  }
  files[typesPath] = strToU8(types)
  files[NEIGHBOR_ATTACHMENT_PART] = buildNeighborWorkbook(table)
  const zipped = zipSync(files, { level: 6 })
  const output = new Uint8Array(zipped.byteLength)
  output.set(zipped)
  return output
}

/** Word：结构化表格 + 内嵌 PNG，文字可选中 */
export async function exportReportWord(report: DiagnosisReport, kpi = report.kpi,
  snapshots: ReportSnapshots = { chartUrls: [] }) {
  const content = buildExportContent(report, kpi)
  const children: (Paragraph | Table)[] = [
    new Paragraph({ text: content.title, heading: HeadingLevel.TITLE, spacing: { after: 200 } }),
    new Paragraph({
      children: [new TextRun({ text: content.subtitle, size: 20 })], spacing: BODY_SPACING,
    }),
  ]
  const addImage = (dataUrl: string, label: string, height: number) => {
    children.push(new Paragraph({ text: label, heading: HeadingLevel.HEADING_2 }))
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 160 },
      children: [new ImageRun({ data: dataUrlBytes(dataUrl), type: 'png',
        transformation: { width: 600, height } })],
    }))
  }
  content.tables.forEach((table) => {
    if (table.title === '关键参数' && snapshots.mapUrl) {
      addImage(snapshots.mapUrl, '周边扇区地图', 320)
    }
    children.push(new Paragraph({ text: table.title, heading: HeadingLevel.HEADING_2 }))
    if (table.title === '邻区关系列表') {
      children.push(new Paragraph({
        children: [new TextRun({
          text: `共 ${table.rows.length} 对邻区，完整关系见下表附件（双击打开）`,
          size: 20,
        })], spacing: BODY_SPACING,
      }))
      children.push(new Paragraph({ text: NEIGHBOR_ATTACHMENT_MARKER, spacing: BODY_SPACING }))
      return
    }
    children.push(new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      borders: TABLE_BORDERS,
      rows: [
        new TableRow({
          tableHeader: true,
          children: table.headers.map(h => new TableCell({
            margins: CELL_MARGINS,
            shading: { fill: 'EDEDED' },
            children: [new Paragraph({
              children: [new TextRun({ text: h, bold: true, size: 20 })],
            })],
          })),
        }),
        ...table.rows.map(row => new TableRow({
          children: row.map(cell => new TableCell({
            margins: CELL_MARGINS,
            children: [new Paragraph({
              children: [new TextRun({ text: String(cell ?? '—'), size: 20 })],
            })],
          })),
        })),
      ],
    }))
  })
  snapshots.chartUrls.forEach((url, i) => addImage(url, `指标趋势图 ${i + 1}`, 260))
  children.push(new Paragraph({ text: '综合诊断结论与建议', heading: HeadingLevel.HEADING_1 }))
  content.paragraphs.forEach(text => children.push(new Paragraph({
    children: [new TextRun({ text, size: 20 })], spacing: BODY_SPACING,
  })))

  const packed = await Packer.toArrayBuffer(new Document({
    sections: [{
      properties: { page: { margin: { top: 1000, right: 1000, bottom: 1000, left: 1000 } } },
      children,
    }],
  }))
  const neighborTable = content.tables.find(table => table.title === '邻区关系列表')
  const finalBuffer = neighborTable
    ? embedNeighborAttachment(packed, neighborTable) : packed
  downloadBlob(new Blob([finalBuffer as BlobPart], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  }), `${report.cell_name || 'cell'}_诊断报告.docx`)
}

const escapeHtml = (value: Cell): string => String(value ?? '—')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;')

/** PDF：同一份内容渲染成 HTML 后由 html2pdf 分页，中文字体随浏览器渲染 */
export async function exportReportPdf(report: DiagnosisReport, kpi = report.kpi,
  snapshots: ReportSnapshots = { chartUrls: [] }) {
  const content = buildExportContent(report, kpi)
  const el = document.createElement('div')
  el.style.cssText = 'position:absolute;left:0;top:0;width:760px;padding:20px;background:#fff;color:#111;z-index:2147483647;font-family:Arial,"Microsoft YaHei",sans-serif;font-size:12px;line-height:1.5;'
  const tableHtml = (table: ExportTable) => `<h2>${escapeHtml(table.title)}</h2>`
    + `<table style="border-collapse:collapse;width:100%"><thead><tr>`
    + table.headers.map(h => `<th style="border:1px solid #999;padding:4px;text-align:left">${escapeHtml(h)}</th>`).join('')
    + `</tr></thead><tbody>`
    + table.rows.map(row => `<tr>${row.map(c =>
      `<td style="border:1px solid #999;padding:4px">${escapeHtml(c)}</td>`).join('')}</tr>`).join('')
    + `</tbody></table>`
  const imageHtml = (url: string, label: string) =>
    `<h2>${escapeHtml(label)}</h2><img src="${url}" style="max-width:100%" />`
  el.innerHTML = `<h1>${escapeHtml(content.title)}</h1><p>${escapeHtml(content.subtitle)}</p>`
    + content.tables.map(table => (table.title === '关键参数' && snapshots.mapUrl
      ? imageHtml(snapshots.mapUrl, '周边扇区地图') : '') + tableHtml(table)).join('')
    + snapshots.chartUrls.map((url, i) => imageHtml(url, `指标趋势图 ${i + 1}`)).join('')
    + `<h1>综合诊断结论与建议</h1>`
    + content.paragraphs.map(p => `<p>${escapeHtml(p)}</p>`).join('')
  document.body.appendChild(el)
  try {
    // html2canvas 需要元素完成布局后再取像素
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const canvas = await html2canvas(el, {
      scale: 2, useCORS: true, backgroundColor: '#ffffff', logging: false,
    })
    const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' })
    const margin = 10
    const pageW = pdf.internal.pageSize.getWidth()
    const pageH = pdf.internal.pageSize.getHeight()
    const imgW = pageW - margin * 2
    const sliceHeightPx = Math.max(1, Math.floor((pageH - margin * 2) * canvas.width / imgW))
    let srcY = 0
    while (srcY < canvas.height) {
      const h = Math.min(sliceHeightPx, canvas.height - srcY)
      const slice = document.createElement('canvas')
      slice.width = canvas.width
      slice.height = h
      const sctx = slice.getContext('2d')
      if (!sctx) break
      sctx.fillStyle = '#ffffff'
      sctx.fillRect(0, 0, slice.width, slice.height)
      sctx.drawImage(canvas, 0, srcY, canvas.width, h, 0, 0, canvas.width, h)
      if (srcY > 0) pdf.addPage()
      pdf.addImage(slice.toDataURL('image/jpeg', 0.95), 'JPEG', margin, margin, imgW, h * imgW / canvas.width)
      srcY += h
    }
    pdf.save(`${report.cell_name || 'cell'}_诊断报告.pdf`)
  } finally {
    el.remove()
  }
}
