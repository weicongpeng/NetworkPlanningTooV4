/**
 * 移动端诊断报告：章节与网页端 ReportCard 一致，按窄屏改为折叠分区 + 键值行。
 */
import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';

import { useMapStore } from '../../store/mapStore';
import MiniMap from './MiniMap';
import TrendChart from './TrendChart';
import { assistantApi } from '../../services/assistantApi';
import type {
  AssistantChart, AssistantPlanning, DiagnosisFinding, DiagnosisReport,
} from '../../services/assistantApi';
import { AppColors, DARK_COLORS, LIGHT_COLORS } from '../Profile/ProfileUi';

function asText(value: any): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function formatKpiValue(row: { value: number; unit?: string }): string {
  const v = Number(row.value);
  if (!Number.isFinite(v)) return asText(row.value);
  const text = v.toFixed(2);
  const unit = (row.unit || '').trim().toLowerCase();
  if (unit === 'percent' || unit === '%') return `${text}%`;
  if (['count', '个', '条', '次'].includes(unit) || !unit) return text;
  return `${text}${row.unit}`;
}

function formatTime(value?: string | null): string {
  if (!value) return '—';
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

function alarmLine(alarm: Record<string, any>): string {
  const base = [alarm.occur_time, alarm.alarm_name, alarm.severity_label]
    .filter(Boolean).map(asText).join(' · ');
  return alarm.affects_service ? `${base} [影响业务]` : base;
}

function Section({ title, colors, children, defaultOpen = false }: {
  title: string; colors: AppColors; children: React.ReactNode; defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <View style={[styles.section, { borderColor: colors.cardBorder, backgroundColor: colors.card }]}>
      <TouchableOpacity style={styles.sectionHead} onPress={() => setOpen(!open)} activeOpacity={0.7}>
        <Text style={[styles.sectionTitle, { color: colors.textPrimary }]}>{title}</Text>
        <Text style={[styles.sectionToggle, { color: colors.textMuted }]}>{open ? '收起' : '展开'}</Text>
      </TouchableOpacity>
      {open && <View style={styles.sectionBody}>{children}</View>}
    </View>
  );
}

function PlainText({ text, colors, muted, danger }: {
  text: string; colors: AppColors; muted?: boolean; danger?: boolean;
}) {
  const color = danger ? colors.danger : muted ? colors.textMuted : colors.textSecondary;
  return <Text style={[styles.plainText, { color }]}>{text}</Text>;
}

function InfoLine({ label, value, colors, danger }: {
  label: string; value: any; colors: AppColors; danger?: boolean;
}) {
  return (
    <View style={styles.infoRow}>
      <Text style={[styles.infoLabel, { color: colors.textMuted }]}>{label}</Text>
      <Text style={[styles.infoValue, { color: danger ? colors.danger : colors.textPrimary }]}>
        {asText(value)}
      </Text>
    </View>
  );
}

/** 报告内表格：对齐网页端 ReportCard 的 DataTable（指标两列 / 规则命中四列）。 */
function DataTable({ headers, rows, colors, flexWeights }: {
  headers: string[]; rows: React.ReactNode[][]; colors: AppColors; flexWeights?: number[];
}) {
  const cellStyle = (index: number) => ({ flex: flexWeights?.[index] ?? 1 });
  return (
    <View style={[styles.table, { borderColor: colors.cardBorder }]}>
      <View style={[styles.tableHead, { backgroundColor: colors.bg }]}>
        {headers.map((header, i) => (
          <Text key={header} style={[styles.tableHeadText, cellStyle(i), { color: colors.textMuted }]}>
            {header}
          </Text>
        ))}
      </View>
      {rows.map((row, ri) => (
        <View key={ri} style={[styles.tableRow, { borderTopColor: colors.cardBorder }]}>
          {row.map((cell, ci) => (
            <View key={ci} style={cellStyle(ci)}>
              {typeof cell === 'string' || typeof cell === 'number' ? (
                <Text style={[styles.tableText, {
                  color: ci === 0 ? colors.textSecondary : colors.textPrimary,
                }]}>{cell}</Text>
              ) : cell}
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

/** 状态徽章：红=存在问题 / 绿=正常 / 灰=数据不足，语义与网页端 StatusBadge 一致。 */
function StatusBadge({ status, text, colors }: {
  status: 'ok' | 'hit' | 'insufficient'; text: string; colors: AppColors;
}) {
  const color = status === 'hit' ? colors.danger
    : status === 'ok' ? colors.success : colors.textMuted;
  return (
    <View style={[styles.badge, { borderColor: color }]}>
      <Text style={[styles.badgeText, { color }]}>{text}</Text>
    </View>
  );
}

function IdentitySection({ identity, cellName, colors, onMapInteractionChange }: {
  identity?: DiagnosisReport['identity']; cellName?: string; colors: AppColors;
  onMapInteractionChange?: (active: boolean) => void;
}) {
  if (!identity?.found) {
    return <PlainText text={identity?.message || '未导入数据'} colors={colors} muted />;
  }
  return (
    <>
      {Object.entries(identity).filter(([key]) => key !== 'found').map(([key, value]) => (
        <InfoLine key={key} label={key} value={value} colors={colors} />
      ))}
      {!!cellName && <MiniMap cellName={cellName} onInteractionChange={onMapInteractionChange} />}
    </>
  );
}

function ParamsSection({ params, colors }: { params?: DiagnosisReport['params']; colors: AppColors }) {
  if (!params?.found) return <PlainText text={params?.message || '未导入数据'} colors={colors} muted />;
  return (
    <>
      {(params.rows || []).slice(0, 20).map((row) => (
        <InfoLine
          key={row.name}
          label={row.name}
          value={row.anomaly ? `${asText(row.value)} [${row.anomaly}]` : row.value}
          colors={colors}
          danger={!!row.anomaly}
        />
      ))}
      {(params.anomalies || []).length > 0 && (
        <PlainText text={`异常项 ${(params.anomalies || []).length} 个`} colors={colors} />
      )}
      {params.note && <PlainText text={params.note} colors={colors} muted />}
      <PlainText text="阈值草稿待复核" colors={colors} muted />
    </>
  );
}

function AlarmsSection({ alarms, colors }: { alarms?: DiagnosisReport['alarms']; colors: AppColors }) {
  if (!alarms?.available) return <PlainText text={alarms?.message || '未导入数据'} colors={colors} muted />;
  const cell = alarms.cell_alarms || [];
  const site = alarms.site_alarms || [];
  return (
    <>
      <PlainText text="小区级告警" colors={colors} />
      {cell.length ? cell.slice(0, 20).map((alarm, i) => (
        <PlainText key={i} text={alarmLine(alarm)} colors={colors} />
      )) : <PlainText text="无" colors={colors} muted />}
      <PlainText text="所属站点级告警" colors={colors} />
      {site.length ? site.slice(0, 10).map((alarm, i) => (
        <PlainText key={i} text={alarmLine(alarm)} colors={colors} />
      )) : <PlainText text="无" colors={colors} muted />}
      {alarms.note && <PlainText text={alarms.note} colors={colors} muted />}
    </>
  );
}

function ChartCard({ chart, colors }: { chart: AssistantChart; colors: AppColors }) {
  const title = chart.title || chart.label || '指标趋势';
  if (chart.type === 'big_number') {
    return <InfoLine label={title} value={`${asText(chart.value)}${chart.unit || ''}`} colors={colors} />;
  }
  const categories = chart.x?.categories || [];
  const series = chart.series || [];
  if (series.length && categories.length && ['line', 'bar', 'stacked_bar'].includes(chart.type)) {
    return (
      <View>
        <TrendChart chart={chart} colors={colors} />
        {chart.note && <PlainText text={chart.note} colors={colors} muted />}
      </View>
    );
  }
  if (series.length) {
    return (
      <View style={[styles.chart, { borderColor: colors.cardBorder }]}>
        {series.map((s, i) => (
          <PlainText
            key={i}
            text={`${s.name || '序列'}：${(s.data || []).map((v, j) => `${categories[j] || ''} ${asText(v)}`).join('，')}`}
            colors={colors}
          />
        ))}
        {chart.note && <PlainText text={chart.note} colors={colors} muted />}
      </View>
    );
  }
  const values = (chart.values || []).slice(0, 12);
  return (
    <View style={[styles.chart, { borderColor: colors.cardBorder }]}>
      {values.length ? values.map((v, i) => (
        <PlainText key={i} text={`${v.x}-${v.y}：${asText(v.v)}`} colors={colors} />
      )) : (
        <PlainText
          text={chart.points?.length ? `周边扇区 ${chart.points.length} 个` : '暂无图表数据'}
          colors={colors}
          muted
        />
      )}
    </View>
  );
}

function GranularityButton({ label, active, disabled, colors, onPress }: {
  label: string; active: boolean; disabled: boolean; colors: AppColors; onPress: () => void;
}) {
  return (
    <TouchableOpacity
      style={[styles.granularityBtn, {
        borderColor: colors.cardBorder,
        backgroundColor: active ? colors.accent : 'transparent',
      }]}
      disabled={disabled}
      onPress={onPress}
    >
      <Text style={[styles.granularityText, { color: active ? '#fff' : colors.textSecondary }]}>
        {label}
      </Text>
    </TouchableOpacity>
  );
}

function KpiSection({ kpi, cellName, timeWindow, colors }: {
  kpi?: DiagnosisReport['kpi']; cellName?: string; timeWindow?: DiagnosisReport['window'];
  colors: AppColors;
}) {
  const [granularity, setGranularity] = useState<'busy_hour' | 'day'>(
    kpi?.granularity === 'day' ? 'day' : 'busy_hour');
  const [override, setOverride] = useState<DiagnosisReport['kpi']>();
  const [switching, setSwitching] = useState(false);
  const [switchFailed, setSwitchFailed] = useState(false);

  useEffect(() => {
    setGranularity(kpi?.granularity === 'day' ? 'day' : 'busy_hour');
    setOverride(undefined);
    setSwitchFailed(false);
  }, [cellName, kpi?.granularity]);

  const switchGranularity = async (next: 'busy_hour' | 'day') => {
    if (next === granularity || switching || !cellName) return;
    setSwitching(true);
    setSwitchFailed(false);
    try {
      const res = await assistantApi.recomputeKpi(
        cellName, next, timeWindow?.start, timeWindow?.end);
      if (res.success && res.kpi) {
        setOverride(res.kpi);
        setGranularity(next);
      } else {
        setSwitchFailed(true);
      }
    } catch {
      setSwitchFailed(true);
    } finally {
      setSwitching(false);
    }
  };

  if (!kpi) return <PlainText text="未导入数据" colors={colors} muted />;
  const activeKpi = override ?? kpi;
  return (
    <>
      <View style={styles.granularityRow}>
        <Text style={[styles.infoLabel, { color: colors.textMuted }]}>指标口径</Text>
        <GranularityButton label="忙时" active={granularity === 'busy_hour'} disabled={switching}
          colors={colors} onPress={() => { void switchGranularity('busy_hour'); }} />
        <GranularityButton label="全天" active={granularity === 'day'} disabled={switching}
          colors={colors} onPress={() => { void switchGranularity('day'); }} />
        {switching && <Text style={[styles.granularityHint, { color: colors.textMuted }]}>切换中</Text>}
      </View>
      {switchFailed && <PlainText text="口径切换失败，请重试" colors={colors} danger />}
      {granularity === 'day' && <PlainText text="规则阈值仍按忙时口径标定" colors={colors} muted />}
      {activeKpi.granularity === null && <PlainText text="全粒度" colors={colors} muted />}
      {(activeKpi.rows || []).length > 0 && (
        <DataTable
          headers={['指标', '值']}
          rows={(activeKpi.rows || []).map(row => [row.name, formatKpiValue(row)])}
          colors={colors}
          flexWeights={[2, 1]}
        />
      )}
      {(activeKpi.charts || []).slice(0, 6).map((chart, i) => (
        <ChartCard key={i} chart={chart} colors={colors} />
      ))}
      {(activeKpi.notes || []).map((note, i) => <PlainText key={i} text={note} colors={colors} />)}
    </>
  );
}

function PciSection({ pci, colors }: { pci?: AssistantPlanning['pci']; colors: AppColors }) {
  if (!pci) return null;
  const status = pci.status === 'hit' ? 'hit' : pci.status === 'ok' ? 'ok' : 'insufficient';
  return (
    <View style={[styles.checkCard, { borderColor: colors.cardBorder }]}>
      <View style={styles.checkCardHead}>
        <Text style={[styles.checkCardTitle, { color: colors.textPrimary }]}>PCI 核查</Text>
        <StatusBadge
          status={status}
          text={status === 'hit' ? '存在问题' : status === 'ok' ? '正常' : '数据不足'}
          colors={colors}
        />
      </View>
      {status === 'insufficient' ? (
        <PlainText text={pci.message || '数据不足'} colors={colors} muted />
      ) : (
        <>
          <View style={styles.factRow}>
            {pci.target_pci !== null && pci.target_pci !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>PCI：{pci.target_pci}</Text>
            )}
            {pci.target_frequency !== null && pci.target_frequency !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>频点：{pci.target_frequency} MHz</Text>
            )}
            {pci.reuse_gate_m !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>
                宏站 PCI 最小复用距离门限：{Math.round(pci.reuse_gate_m)} m
              </Text>
            )}
            {pci.nearest_same_pci_distance_m !== null && pci.nearest_same_pci_distance_m !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>
                最近同频同 PCI：{pci.nearest_same_pci_cell || '—'}（{Math.round(pci.nearest_same_pci_distance_m)} m）
              </Text>
            )}
            {pci.checked_neighbors !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>对照邻区：{pci.checked_neighbors}</Text>
            )}
          </View>
          {(pci.conflicts || []).length > 0 ? (
            <View style={styles.conflictBox}>
              <Text style={[styles.conflictTitle, { color: colors.textPrimary }]}>冲突明细</Text>
              {(pci.conflicts || []).map((c, i) => (
                <Text key={`${c.check_type}-${c.cell_name}-${i}`} style={[styles.factText, { color: colors.danger }]}>
                  [{c.check_label || c.check_type}] {c.cell_name}：{c.reason}
                </Text>
              ))}
            </View>
          ) : (
            <Text style={[styles.factText, { color: colors.success }]}>未发现复用距离/模值冲突</Text>
          )}
          {pci.note && <PlainText text={pci.note} colors={colors} muted />}
        </>
      )}
    </View>
  );
}

function TacSection({ tac, colors }: { tac?: AssistantPlanning['tac']; colors: AppColors }) {
  if (!tac) return null;
  const status = tac.status === 'insufficient' ? 'insufficient'
    : (tac.status === 'hit' || tac.is_singularity) ? 'hit' : 'ok';
  return (
    <View style={[styles.checkCard, { borderColor: colors.cardBorder }]}>
      <View style={styles.checkCardHead}>
        <Text style={[styles.checkCardTitle, { color: colors.textPrimary }]}>TAC 插花核查</Text>
        <StatusBadge
          status={status}
          text={status === 'hit' ? '存在插花' : status === 'ok' ? '未见插花' : '数据不足'}
          colors={colors}
        />
      </View>
      {status === 'insufficient' ? (
        <PlainText text={tac.message || '数据不足'} colors={colors} muted />
      ) : (
        <>
          <View style={styles.factRow}>
            {tac.target_tac !== null && tac.target_tac !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>本小区 TAC：{tac.target_tac}</Text>
            )}
            {tac.dominant_tac !== null && tac.dominant_tac !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>周边主流 TAC：{tac.dominant_tac}</Text>
            )}
            {tac.valid_neighbor_count !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>有效邻区：{tac.valid_neighbor_count}</Text>
            )}
            {tac.diff_tac_ratio !== null && tac.diff_tac_ratio !== undefined && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>
                异 TAC 邻区占比：{(tac.diff_tac_ratio * 100).toFixed(1)}%
              </Text>
            )}
          </View>
          {(tac.neighbor_tac_distribution || []).length > 0 && (
            <View style={styles.factRow}>
              {(tac.neighbor_tac_distribution || []).slice(0, 8).map((d) => (
                <Text key={d.tac} style={[styles.factText, { color: colors.textMuted }]}>
                  TAC {d.tac}：{d.count}
                </Text>
              ))}
            </View>
          )}
          {tac.note && <PlainText text={tac.note} colors={colors} muted />}
        </>
      )}
    </View>
  );
}

function PlanningSection({ planning, colors }: { planning?: AssistantPlanning; colors: AppColors }) {
  if (!planning || planning.found === false) {
    return <PlainText text={planning?.message || '未导入数据'} colors={colors} muted />;
  }
  return <><PciSection pci={planning.pci} colors={colors} /><TacSection tac={planning.tac} colors={colors} /></>;
}

function FindingTable({ findings, colors }: {
  findings: DiagnosisFinding[]; colors: AppColors;
}) {
  if (!findings.length) return <PlainText text="未命中任何规则" colors={colors} muted />;
  return (
    <DataTable
      headers={['规则', '场景', '状态', '证据']}
      flexWeights={[1, 2, 1, 3]}
      colors={colors}
      rows={findings.map(f => [
        f.id,
        <Text key={`${f.id}-scene`} style={[styles.tableText, {
          color: f.status === 'hit' ? colors.danger : colors.textPrimary,
          fontWeight: f.status === 'hit' ? '600' : '400',
        }]}>{f.scene}</Text>,
        <Text key={`${f.id}-status`} style={[styles.tableText, { color: colors.textSecondary }]}>
          {f.status_label || f.status}
        </Text>,
        <View key={`${f.id}-evidence`} style={styles.evidenceCell}>
          {(f.evidence || []).map(e => (
            <Text key={e.id} style={[styles.tableText, { color: colors.textSecondary }]}>
              {e.id} {e.label || ''} {asText(e.value)}{e.unit || ''} {e.op || ''} {asText(e.threshold)}
            </Text>
          ))}
          {f.threshold_status === 'draft' && (
            <Text style={[styles.tableText, { color: colors.textMuted }]}>阈值草稿待复核</Text>
          )}
          {(f.status !== 'ok' && f.status !== 'hit' && (f.suggestions || []).length > 0) && (
            <Text style={[styles.tableText, { color: colors.textSecondary }]}>
              建议：{(f.suggestions || []).join('；')}
            </Text>
          )}
        </View>,
      ])}
    />
  );
}

function ConclusionSection({ report, colors }: { report: DiagnosisReport; colors: AppColors }) {
  const conclusionLines = (report.narrative?.conclusion || '—')
    .split('\n').map((line) => line.trim()).filter(Boolean);
  const suggestions = report.narrative?.suggestions || [];
  return (
    <>
      <Text style={[styles.subhead, { color: colors.textPrimary }]}>诊断结论</Text>
      {conclusionLines.map((line, i) => (
        <PlainText key={i} text={`· ${line}`} colors={colors} />
      ))}
      {!!suggestions.length && (
        <>
          <Text style={[styles.subhead, { color: colors.textPrimary }]}>处理建议</Text>
          {suggestions.map((s, i) => (
            <PlainText
              key={i}
              text={`${i + 1}. ${s.text}${(s.evidence || []).length ? ` [${(s.evidence || []).join(' ')}]` : ''}`}
              colors={colors}
            />
          ))}
        </>
      )}
      {!!(report.similar_cases || []).length && (
        <PlainText
          text={`相似案例：${(report.similar_cases || []).map((c) => `${c.cell_name}(${(c.overlap * 100).toFixed(0)}%)`).join('、')}`}
          colors={colors}
          muted
        />
      )}
      {report.narrative?.source === 'template' && report.narrative.reason && (
        <PlainText text={report.narrative.reason} colors={colors} muted />
      )}
    </>
  );
}

export default function DiagnosisReportView({ report, onMapInteractionChange }: {
  report: DiagnosisReport; onMapInteractionChange?: (active: boolean) => void;
}) {
  const darkMode = useMapStore((s) => s.darkMode);
  const colors: AppColors = darkMode ? DARK_COLORS : LIGHT_COLORS;
  const hits = (report.findings || []).filter((f) => f.status === 'hit');
  return (
    <View style={styles.stack}>
      <View style={[styles.meta, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
        <Text style={[styles.metaTitle, { color: colors.textPrimary }]}>
          诊断报告 · {report.cell_name || '—'}
        </Text>
        <Text style={[styles.metaSub, { color: colors.textMuted }]}>
          {formatTime(report.window?.start)} ~ {formatTime(report.window?.end)}
          {report.report_id ? ` · #${report.report_id}` : ''}
        </Text>
        <Text style={[styles.metaSub, { color: colors.textMuted }]}>
          {formatTime(report.created_at)} · {report.network_type || '—'} · 命中 {hits.length} 项
        </Text>
      </View>
      <Section title="一、基础工参" colors={colors} defaultOpen>
        <IdentitySection
          identity={report.identity}
          cellName={report.cell_name}
          colors={colors}
          onMapInteractionChange={onMapInteractionChange}
        />
      </Section>
      <Section title="二、关键参数配置" colors={colors}><ParamsSection params={report.params} colors={colors} /></Section>
      <Section title="三、近期告警" colors={colors}><AlarmsSection alarms={report.alarms} colors={colors} /></Section>
      <Section title="四、关键性能指标" colors={colors} defaultOpen>
        <KpiSection kpi={report.kpi} cellName={report.cell_name} timeWindow={report.window} colors={colors} />
      </Section>
      <Section title="五、规划参数核查" colors={colors} defaultOpen><PlanningSection planning={report.planning} colors={colors} /></Section>
      <Section title={`六、规则命中（${hits.length}）`} colors={colors} defaultOpen>
        <FindingTable findings={report.findings || []} colors={colors} />
      </Section>
      <Section title="七、综合诊断结论与建议" colors={colors} defaultOpen>
        <ConclusionSection report={report} colors={colors} />
      </Section>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 10 },
  meta: { borderWidth: 1, borderRadius: 10, padding: 12 },
  metaTitle: { fontSize: 16, fontWeight: '600', marginBottom: 4 },
  metaSub: { fontSize: 12, marginTop: 2 },
  section: { borderWidth: 1, borderRadius: 10, overflow: 'hidden' },
  sectionHead: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 11 },
  sectionTitle: { flex: 1, fontSize: 14, fontWeight: '600' },
  sectionToggle: { fontSize: 12 },
  sectionBody: { paddingHorizontal: 12, paddingBottom: 12, gap: 6 },
  plainText: { fontSize: 13, lineHeight: 19 },
  infoRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  infoLabel: { fontSize: 13, width: '38%', flexShrink: 0 },
  infoValue: { fontSize: 13, flex: 1, flexShrink: 1 },
  granularityRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  granularityBtn: { borderWidth: 1, borderRadius: 6, paddingHorizontal: 12, paddingVertical: 5 },
  granularityText: { fontSize: 12, fontWeight: '600' },
  granularityHint: { fontSize: 11 },
  chart: { borderWidth: 1, borderRadius: 8, padding: 8, gap: 4 },
  table: { borderWidth: 1, borderRadius: 8, overflow: 'hidden' },
  tableHead: { flexDirection: 'row', paddingHorizontal: 8, paddingVertical: 7 },
  tableHeadText: { fontSize: 12, fontWeight: '600' },
  tableRow: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 8, paddingVertical: 7 },
  tableText: { fontSize: 12, lineHeight: 17 },
  evidenceCell: { gap: 1 },
  badge: { borderWidth: 1, borderRadius: 5, paddingHorizontal: 7, paddingVertical: 2 },
  badgeText: { fontSize: 11, fontWeight: '600' },
  checkCard: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 6 },
  checkCardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  checkCardTitle: { fontSize: 13, fontWeight: '600' },
  factRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  factText: { fontSize: 12, lineHeight: 18 },
  conflictBox: { gap: 2 },
  conflictTitle: { fontSize: 12, fontWeight: '600', marginBottom: 2 },
  subhead: { fontSize: 13, fontWeight: '600', marginTop: 2 },
});
