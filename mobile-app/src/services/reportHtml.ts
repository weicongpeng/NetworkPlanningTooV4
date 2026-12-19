/** 诊断报告自包含 HTML：样式、脚本、数据全部内嵌，任意浏览器可离线打开。 */
import {
  IDENTITY_LABELS, PLAN_CHECK_LABELS,
  type AssistantChart, type DiagnosisReport, type NearbyMapResponse,
} from './assistantApi';
import { LIGHT_COLORS } from '../components/Profile/ProfileUi';
import { chartHtml } from '../components/Assistant/TrendChart';
import { wgs84ToGcj02 } from '../utils/coordinate';
import type { MapSnapshot } from './mapSnapshot';

const SECTOR_RADIUS_M = 70;
const SECTOR_BEAM_DEG = 35;
const NET_COLORS: Record<string, string> = { NR: '#2563eb', LTE: '#16a34a' };

function esc(value: unknown): string {
  return String(value ?? '—')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function attr(value: string): string {
  return esc(value);
}

function fmtValue(row: { value: number | null | undefined; unit?: string }): string {
  if (row.value === null || row.value === undefined) return '—';
  const v = Number(row.value);
  if (!Number.isFinite(v)) return String(row.value);
  const text = v.toFixed(2);
  const unit = (row.unit || '').trim().toLowerCase();
  if (unit === 'percent' || unit === '%') return `${text}%`;
  if (['count', '个', '条', '次'].includes(unit) || !unit) return text;
  return `${text}${row.unit}`;
}

function section(title: string, body: string, open = false): string {
  return `<details${open ? ' open' : ''}><summary>${esc(title)}</summary>${body}</details>`;
}

function table(headers: string[], rows: string[][]): string {
  if (!rows.length) return '<p class="muted">无数据</p>';
  return '<table><thead><tr>' + headers.map((h) => `<th>${esc(h)}</th>`).join('')
    + '</tr></thead><tbody>' + rows.map((row) => '<tr>'
      + row.map((cell) => `<td>${cell}</td>`).join('') + '</tr>').join('') + '</tbody></table>';
}

function alarmLines(rows: Record<string, any>[]): string {
  if (!rows.length) return '<p class="muted">无</p>';
  return rows.map((a) => `<div>${esc([a.occur_time, a.alarm_name, a.severity_label]
    .filter(Boolean).join(' · '))}${a.affects_service ? ' [影响业务]' : ''}</div>`).join('');
}

function identityHtml(identity: DiagnosisReport['identity']): string {
  if (!identity?.found) return `<p class="muted">${esc(identity?.message || '未导入数据')}</p>`;
  const rows = Object.entries(identity).filter(([key]) => key !== 'found')
    .map(([key, value]) => [esc(IDENTITY_LABELS[key] || key), esc(value)]);
  return table(['字段', '值'], rows);
}

function paramsHtml(params: DiagnosisReport['params']): string {
  if (!params?.found) return `<p class="muted">${esc(params?.message || '未导入数据')}</p>`;
  const rows = (params.rows || []).map((row) => [
    esc(row.name), esc(row.value),
    row.anomaly ? `<span class="danger">${esc(row.anomaly)}</span>` : '—',
  ]);
  return table(['参数', '值', '异常'], rows)
    + (params.note ? `<p class="muted">${esc(params.note)}</p>` : '');
}

function alarmsHtml(alarms: DiagnosisReport['alarms']): string {
  if (!alarms?.available) return `<p class="muted">${esc(alarms?.message || '未导入数据')}</p>`;
  return `<h3>小区级告警</h3>${alarmLines(alarms.cell_alarms || [])}`
    + `<h3>所属站点级告警</h3>${alarmLines(alarms.site_alarms || [])}`
    + (alarms.note ? `<p class="muted">${esc(alarms.note)}</p>` : '');
}

function chartHtmlBlock(chart: AssistantChart, index: number): string {
  const doc = chartHtml(chart, LIGHT_COLORS);
  return `<iframe class="chart" title="指标趋势图${index + 1}" srcdoc="${attr(doc)}"></iframe>`;
}

function kpiHtml(kpi: DiagnosisReport['kpi']): string {
  if (!kpi) return '<p class="muted">未导入数据</p>';
  const metrics = kpi.rows || [];
  const trend = kpi.trend || [];
  const dates = trend.map((row) => String(row?.['时间(日)'] ?? '')).filter(Boolean);
  const byDate = new Map(trend.map((row) => [String(row['时间(日)']), row]));
  const rows = metrics.map((row) => dates.length
    ? [
        esc(row.name),
        ...dates.map((date) => esc(fmtValue({
          value: byDate.get(date)?.[row.metric_id] as number | undefined,
          unit: row.unit,
        }))),
        esc(fmtValue(row)),
      ]
    : [esc(row.name), esc(fmtValue(row))]);
  const headers = dates.length ? ['指标', ...dates, '值'] : ['指标', '值'];
  const charts = (kpi.charts || []).slice(0, 6).map(chartHtmlBlock).join('');
  const notes = (kpi.notes || []).map((note) => `<p class="warn">${esc(note)}</p>`).join('');
  return table(headers, rows) + charts + notes;
}

function planningHtml(planning: DiagnosisReport['planning']): string {
  if (!planning?.found) return `<p class="muted">${esc(planning?.message || '未导入数据')}</p>`;
  const pci = planning.pci || {};
  const tac = planning.tac || {};
  const assoc = pci.neighbor_assoc;
  const conflicts = pci.conflicts || [];
  const factRows: string[][] = [
    ['PCI 状态', esc(pci.status)],
    ['目标 PCI', esc(pci.target_pci)],
    ['最近同 PCI 距离', esc(pci.nearest_same_pci_distance_m)],
    ['PCI 冲突数', esc(conflicts.filter((c) => c.check_type === 'collision').length)],
    ['PCI 混淆数', esc(conflicts.filter((c) => c.check_type === 'confusion').length)],
  ];
  if (assoc) {
    const assocStatus = assoc.status === 'hit' ? '存在问题'
      : assoc.status === 'ok' ? '正常' : '数据不足';
    const counts = assoc.checked_neighbors !== undefined
      ? `（核查 ${assoc.checked_neighbors} 条${assoc.skipped_neighbors !== undefined
        ? `，跳过 ${assoc.skipped_neighbors} 条` : ''}）` : '';
    factRows.push(['邻区关联', esc(`${assocStatus}${counts}`)]);
    if (assoc.message) factRows.push(['邻区关联说明', esc(assoc.message)]);
  }
  factRows.push(
    ['TAC 状态', esc(tac.status)],
    ['本小区 TAC', esc(tac.target_tac)],
    ['图层 TAC', tac.layer_status === 'unmatched'
      ? '未落入图层 TAC' : esc(tac.layer_tac)],
    ['周边主流 TAC', esc(tac.dominant_tac)],
    ['TAC 插花', tac.is_singularity ? '是' : '否'],
  );
  let html = table(['检查项', '结果'], factRows)
    + conflicts.map((c) => `<div class="danger">${esc(
      `[${c.check_label || PLAN_CHECK_LABELS[c.check_type] || c.check_type}] `
      + `${c.cell_name}：${c.reason}`)}</div>`).join('');

  const relations = planning.neighbor_relations;
  html += '<h3>已配邻区关系列表</h3>';
  if (relations?.found && (relations.rows || []).length) {
    html += table(
      ['源小区主键', '源小区名称', '目标小区', '邻区主键', '关系类型', '厂家-源', '厂家-目标'],
      (relations.rows || []).map((n) => [
        esc(n.source_key ?? n.source_site_id), esc(n.source_cell_name), esc(n.cell_name),
        esc(n.target_key), esc(n.relation_type), esc(n.source_vendor), esc(n.target_vendor),
      ]),
    );
  } else {
    html += `<p class="muted">${esc(relations?.message || '未导入网管邻区关系数据')}</p>`;
  }
  return html;
}

function findingsHtml(findings: DiagnosisReport['findings']): string {
  if (!findings?.length) return '<p class="muted">未命中任何规则</p>';
  return findings.map((f) => {
    const evidence = (f.evidence || []).map((e) => `${esc(e.id)} ${esc(e.label)} `
      + `${esc(e.value)}${esc(e.unit || '')} ${esc(e.op || '')} ${esc(e.threshold)}`).join('；');
    const suggestions = f.status === 'ok' ? '' : (f.suggestions || [])
      .map((s) => `<div>建议：${esc(s)}</div>`).join('');
    return `<div class="finding"><h3>${esc(`[${f.id}] ${f.scene} · ${f.status_label || f.status}`)}</h3>`
      + `<p class="muted">${evidence}</p>${suggestions}</div>`;
  }).join('');
}

function conclusionHtml(report: DiagnosisReport): string {
  const lines = (report.narrative?.conclusion || '—').split('\n').filter(Boolean)
    .map((line) => `<p>${esc(line)}</p>`).join('');
  const suggestions = (report.narrative?.suggestions || []).map((s, i) =>
    `<li>${esc(s.text)}${(s.evidence || []).length
      ? ` <span class="muted">[${esc((s.evidence || []).join(' '))}]</span>` : ''}</li>`).join('');
  return lines + (suggestions ? `<h3>处理建议</h3><ol>${suggestions}</ol>` : '');
}

interface SectorPoint {
  x: number; y: number; lat: number; lon: number;
  color: string; target: boolean; label: string;
  ring?: [number, number][]; radius?: number;
}

/** 把周边扇区投影成以目标小区为原点的米制坐标，再生成矢量扇区几何。 */
function sectorPoints(nearby: NearbyMapResponse): SectorPoint[] | null {
  const sectors = nearby.sectors || [];
  if (!nearby.found || !sectors.length) return null;
  const center = nearby.center || [sectors[0].longitude, sectors[0].latitude];
  const [clat, clng] = wgs84ToGcj02(Number(center[1]), Number(center[0]));
  const kx = 111319.9 * Math.cos(clat * Math.PI / 180);
  return sectors.map((s) => {
    const [lat, lng] = wgs84ToGcj02(Number(s.latitude), Number(s.longitude));
    const x = (lng - clng) * kx;
    const y = (lat - clat) * 111319.9;
    const color = s.is_target ? '#dc2626'
      : NET_COLORS[(s.network_type || '').toUpperCase()] || '#6b7280';
    const point: SectorPoint = {
      x, y, lat, lon: lng, color, target: !!s.is_target, label: s.cell_name,
    };
    if (Number(s.cell_cover_type ?? 0) === 4) {
      point.radius = SECTOR_RADIUS_M / 2;
    } else {
      const az = Number(s.azimuth ?? 0);
      const bw = Number(s.beamwidth ?? SECTOR_BEAM_DEG);
      const ring: [number, number][] = [[x, y]];
      for (let i = 0; i <= 8; i += 1) {
        const angle = (az - bw / 2 + bw * i / 8) * Math.PI / 180;
        ring.push([x + SECTOR_RADIUS_M * Math.cos(angle), y + SECTOR_RADIUS_M * Math.sin(angle)]);
      }
      ring.push([x, y]);
      point.ring = ring;
    }
    return point;
  });
}

interface Projector {
  at: (point: SectorPoint, mx: number, my: number) => [number, number];
  scale: (point: SectorPoint) => number;
}

function fittedProjector(points: SectorPoint[]): Projector {
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs, -150), maxX = Math.max(...xs, 150);
  const minY = Math.min(...ys, -150), maxY = Math.max(...ys, 150);
  const width = 640, height = 300, pad = 24;
  const scale = Math.min((width - 2 * pad) / (maxX - minX), (height - 2 * pad) / (maxY - minY));
  const px = (x: number) => pad + (x - minX) * scale + ((width - 2 * pad) - (maxX - minX) * scale) / 2;
  const py = (y: number) => height - pad - (y - minY) * scale
    - ((height - 2 * pad) - (maxY - minY) * scale) / 2;
  return { at: (_point, mx, my) => [px(mx), py(my)], scale: () => scale };
}

function mercator(lat: number, lng: number, zoom: number): [number, number] {
  const size = 256 * Math.pow(2, zoom);
  const rad = lat * Math.PI / 180;
  return [
    (lng + 180) / 360 * size,
    (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * size,
  ];
}

/** 静态底图与扇区共用 GCJ02 墨卡托投影，保证叠加位置一致。 */
function snapshotProjector(snapshot: MapSnapshot): Projector {
  const [clat, clng] = snapshot.center;
  const [cx, cy] = mercator(clat, clng, snapshot.zoom);
  const metersPerPixel = (lat: number) =>
    156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, snapshot.zoom);
  return {
    at: (point, mx, my) => {
      const [sx, sy] = mercator(point.lat, point.lon, snapshot.zoom);
      const k = metersPerPixel(point.lat);
      return [snapshot.width / 2 + sx - cx + mx * k, snapshot.height / 2 + sy - cy - my * k];
    },
    scale: (point) => metersPerPixel(point.lat),
  };
}

function shapesMarkup(points: SectorPoint[], projector: Projector): string {
  let svg = '';
  points.forEach((p) => {
    if (p.ring) {
      const path = p.ring.map(([mx, my], i) => {
        const [px, py] = projector.at(p, mx, my);
        return `${i ? 'L' : 'M'}${px.toFixed(1)} ${py.toFixed(1)}`;
      }).join(' ');
      svg += `<path d="${path}Z" fill="${p.color}" fill-opacity="${p.target ? 0.35 : 0.2}" stroke="${p.color}" stroke-width="1"/>`;
    } else if (p.radius) {
      const [px, py] = projector.at(p, 0, 0);
      svg += `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${(p.radius * projector.scale(p)).toFixed(1)}" fill="${p.color}" fill-opacity="0.25" stroke="${p.color}" stroke-width="1"/>`;
    }
  });
  points.forEach((p) => {
    const [px, py] = projector.at(p, 0, 0);
    svg += `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${p.target ? 5 : 3}" fill="${p.color}" stroke="#fff" stroke-width="1.5"/>`;
  });
  points.filter((p) => p.target).concat(points.filter((p) => !p.target).slice(0, 5))
    .forEach((p) => {
      const [px, py] = projector.at(p, 0, 0);
      svg += `<text x="${(px + 6).toFixed(1)}" y="${(py - 6).toFixed(1)}" font-size="10" fill="#1f2937">${esc(p.label)}</text>`;
    });
  return svg;
}

function mapHtml(nearby: NearbyMapResponse | null, snapshot: MapSnapshot | null): string {
  const points = nearby ? sectorPoints(nearby) : null;
  if (!points) return '<p class="muted">暂无周边扇区数据</p>';
  const projector = snapshot ? snapshotProjector(snapshot) : fittedProjector(points);
  const svg = `<svg viewBox="0 0 640 300" xmlns="http://www.w3.org/2000/svg">`
    + `${shapesMarkup(points, projector)}</svg>`;
  if (!snapshot) {
    return `<div class="mapbox">${svg}</div><p class="muted">${points.length} 个扇区 · 纯矢量分布图（无底图瓦片）</p>`;
  }
  return `<div class="mapbox with-base"><img src="${attr(snapshot.dataUrl)}" alt="底图"/>${svg}</div>`
    + `<p class="muted">${points.length} 个扇区 · 高德静态底图</p>`;
}

export function buildReportHtml(report: DiagnosisReport, nearby: NearbyMapResponse | null,
  snapshot: MapSnapshot | null = null): string {
  const hits = (report.findings || []).filter((f) => f.status === 'hit').length;
  const cellName = report.cell_name || '小区诊断报告';
  const meta = `<div class="meta"><h1>${esc(cellName)}</h1>`
    + `<p class="muted">${esc(report.network_type)} · 命中 ${hits} 项</p></div>`;
  const body = [
    section('一、基础工参', identityHtml(report.identity), true),
    section('二、关键参数配置', paramsHtml(report.params)),
    section('三、近期告警', alarmsHtml(report.alarms)),
    section('四、关键性能指标', kpiHtml(report.kpi), true),
    section('五、规划参数核查', planningHtml(report.planning), true),
    section(`六、规则命中（${hits}）`, findingsHtml(report.findings), true),
    section('七、综合诊断结论与建议', conclusionHtml(report), true),
  ].join('');
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">`
    + `<meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<title>${esc(cellName)} 诊断报告</title>`
    + `<meta property="og:title" content="${attr(`${cellName} 诊断报告`)}">`
    + `<meta property="og:description" content="${attr(
      `${report.window?.start || '—'} ~ ${report.window?.end || '—'} · 命中 ${hits} 项`)}">`
    + `${style()}</head><body>${meta}`
    + section('小区分布图', mapHtml(nearby, snapshot), true) + body + footer() + '</body></html>';
}

function style(): string {
  return `<style>body{margin:0;padding:16px;font:14px/1.6 system-ui,-apple-system,"Microsoft YaHei",sans-serif;color:#1f2937;background:#fff}`
    + 'h1{font-size:20px;margin:0 0 6px}h3{font-size:14px;margin:12px 0 4px}'
    + 'details{border:1px solid #e5e7eb;border-radius:8px;margin:10px 0;padding:8px 12px}'
    + 'summary{font-weight:600;cursor:pointer}table{border-collapse:collapse;width:100%;font-size:12px}'
    + 'th,td{border:1px solid #e5e7eb;padding:4px 6px;text-align:left}th{background:#f3f4f6}'
    + '.muted{color:#6b7280}.warn{color:#b45309}.danger{color:#dc2626}'
    + '.chart{width:100%;height:240px;border:0;display:block;margin:8px 0}'
    + '.mapbox svg{width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;background:#f3f4f6}'
    + '.mapbox.with-base{position:relative;width:100%;max-width:640px;aspect-ratio:640/300}'
    + '.mapbox.with-base img,.mapbox.with-base svg{position:absolute;inset:0;width:100%;height:100%;border:0;border-radius:6px;background:transparent}'
    + '.finding{border:1px solid #e5e7eb;border-radius:6px;padding:6px 10px;margin:8px 0}'
    + 'footer{margin-top:20px;color:#9ca3af;font-size:11px}</style>';
}

function footer(): string {
  return '<footer>本报告阈值均为草稿，待省公司口径复核。</footer>';
}
