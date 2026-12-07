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
      {(activeKpi.rows || []).map((row) => (
        <InfoLine key={row.metric_id} label={row.name} value={formatKpiValue(row)} colors={colors} />
      ))}
      {(activeKpi.charts || []).slice(0, 6).map((chart, i) => (
        <ChartCard key={i} chart={chart} colors={colors} />
      ))}
      {(activeKpi.notes || []).map((note, i) => <PlainText key={i} text={note} colors={colors} />)}
    </>
  );
}

function PciSection({ pci, colors }: { pci?: AssistantPlanning['pci']; colors: AppColors }) {
  if (!pci) return null;
  if (pci.status === 'insufficient') {
    return <PlainText text={pci.message || '数据不足'} colors={colors} muted />;
  }
  return (
    <>
      <PlainText text="PCI 核查" colors={colors} />
      <InfoLine label="状态" value={pci.status === 'hit' ? '存在问题' : '正常'} colors={colors} danger={pci.status === 'hit'} />
      {pci.target_pci !== null && pci.target_pci !== undefined && <InfoLine label="PCI" value={pci.target_pci} colors={colors} />}
      {pci.target_frequency !== null && pci.target_frequency !== undefined && (
        <InfoLine label="频点" value={`${pci.target_frequency} MHz`} colors={colors} />
      )}
      {pci.reuse_gate_m !== undefined && <InfoLine label="宏站 PCI 最小复用距离门限" value={`${Math.round(pci.reuse_gate_m)} m`} colors={colors} />}
      {pci.nearest_same_pci_distance_m !== null && pci.nearest_same_pci_distance_m !== undefined && (
        <InfoLine label="最近同频同 PCI" value={`${pci.nearest_same_pci_cell || '—'}（${Math.round(pci.nearest_same_pci_distance_m)} m）`} colors={colors} />
      )}
      {pci.checked_neighbors !== undefined && <InfoLine label="对照邻区" value={pci.checked_neighbors} colors={colors} />}
      {(pci.conflicts || []).length ? (
        <PlainText text="冲突明细" colors={colors} />
      ) : <PlainText text="未发现复用距离/模值冲突" colors={colors} muted />}
      {(pci.conflicts || []).map((c, i) => (
        <PlainText
          key={i}
          text={`[${c.check_label || c.check_type}] ${c.cell_name}：${c.reason}`}
          colors={colors}
          danger
        />
      ))}
      {pci.note && <PlainText text={pci.note} colors={colors} muted />}
    </>
  );
}

function TacSection({ tac, colors }: { tac?: AssistantPlanning['tac']; colors: AppColors }) {
  if (!tac) return null;
  if (tac.status === 'insufficient') {
    return <PlainText text={tac.message || '数据不足'} colors={colors} muted />;
  }
  return (
    <>
      <PlainText text="TAC 插花核查" colors={colors} />
      <InfoLine label="状态" value={tac.is_singularity ? '存在插花' : '未见插花'} colors={colors} danger={tac.is_singularity} />
      {tac.target_tac !== null && tac.target_tac !== undefined && <InfoLine label="本小区 TAC" value={tac.target_tac} colors={colors} />}
      {tac.dominant_tac !== null && tac.dominant_tac !== undefined && <InfoLine label="周边主流 TAC" value={tac.dominant_tac} colors={colors} />}
      {tac.valid_neighbor_count !== undefined && <InfoLine label="有效邻区" value={tac.valid_neighbor_count} colors={colors} />}
      {tac.diff_tac_ratio !== null && tac.diff_tac_ratio !== undefined && (
        <InfoLine label="异 TAC 邻区占比" value={`${(tac.diff_tac_ratio * 100).toFixed(1)}%`} colors={colors} />
      )}
      {(tac.neighbor_tac_distribution || []).slice(0, 8).map((d) => (
        <PlainText key={d.tac} text={`TAC ${d.tac}：${d.count}`} colors={colors} muted />
      ))}
      {tac.note && <PlainText text={tac.note} colors={colors} muted />}
    </>
  );
}

function PlanningSection({ planning, colors }: { planning?: AssistantPlanning; colors: AppColors }) {
  if (!planning || planning.found === false) {
    return <PlainText text={planning?.message || '未导入数据'} colors={colors} muted />;
  }
  return <><PciSection pci={planning.pci} colors={colors} /><TacSection tac={planning.tac} colors={colors} /></>;
}

function FindingCard({ finding, colors }: { finding: DiagnosisFinding; colors: AppColors }) {
  return (
    <View style={[styles.finding, { borderColor: colors.cardBorder }]}>
      <Text style={[styles.findingTitle, { color: colors.textPrimary }]}>
        [{finding.id}] {finding.scene} · {finding.status_label || finding.status}
        {finding.threshold_status === 'draft' ? ' · 阈值草稿待复核' : ''}
      </Text>
      {(finding.evidence || []).map((e) => (
        <PlainText
          key={e.id}
          text={`${e.id} ${e.label || ''} ${asText(e.value)}${e.unit || ''} ${e.op || ''} ${asText(e.threshold)}`}
          colors={colors}
          muted
        />
      ))}
      {finding.status !== 'ok' && (finding.suggestions || []).map(
        (s, i) => <PlainText key={i} text={`建议：${s}`} colors={colors} />)}
    </View>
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
        {(report.findings || []).length ? (report.findings || []).map((f) => (
          <FindingCard key={f.id} finding={f} colors={colors} />
        )) : <PlainText text="未命中任何规则" colors={colors} muted />}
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
  finding: { borderWidth: 1, borderRadius: 8, padding: 8, gap: 3 },
  findingTitle: { fontSize: 13, fontWeight: '600', marginBottom: 2 },
  subhead: { fontSize: 13, fontWeight: '600', marginTop: 2 },
});
