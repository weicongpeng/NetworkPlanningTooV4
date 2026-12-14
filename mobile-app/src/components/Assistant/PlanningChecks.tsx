/** 诊断报告「规划参数核查」分区：PCI + TAC + 已配邻区关系，独立于报告主体便于窄屏维护。 */
import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, TextInput } from 'react-native';

import {
  PLAN_CHECK_LABELS, type AssistantPlanning, type PlanningNeighborRelations,
} from '../../services/assistantApi';
import type { AppColors } from '../Profile/ProfileUi';

function asText(value: any): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function PlainText({ text, colors, muted, danger }: {
  text: string; colors: AppColors; muted?: boolean; danger?: boolean;
}) {
  const color = danger ? colors.danger : muted ? colors.textMuted : colors.textSecondary;
  return <Text style={[styles.plainText, { color }]}>{text}</Text>;
}

function DataTable({ headers, rows, colors, columnWidths,
  searchOpen, filters, onFilterChange }: {
  headers: string[]; rows: React.ReactNode[][]; colors: AppColors; columnWidths?: number[];
  searchOpen?: boolean; filters?: Record<number, string>;
  onFilterChange?: (index: number, value: string) => void;
}) {
  const widths = columnWidths || headers.map(() => 120);
  const cellStyle = (index: number) => ({ width: widths[index] ?? 120 });
  const minWidth = widths.reduce((sum, width) => sum + width, 16);
  return (
    <ScrollView horizontal style={styles.tableScroll} showsHorizontalScrollIndicator>
      <View style={[styles.table, { borderColor: colors.cardBorder, minWidth }]}>
        <View style={[styles.tableHead, { backgroundColor: colors.bg }]}>
          {headers.map((header, i) => (
            <Text
              key={header}
              numberOfLines={1}
              style={[styles.tableHeadText, cellStyle(i), { color: colors.textMuted }]}
            >
              {header}
            </Text>
          ))}
        </View>
        {searchOpen && (
          <View style={[styles.tableSearchRow, { borderTopColor: colors.cardBorder }]}>
            {headers.map((header, i) => (
              <TextInput
                key={`${header}-search`}
                value={filters?.[i] || ''}
                onChangeText={(value) => onFilterChange?.(i, value)}
                placeholder="搜索"
                placeholderTextColor={colors.textMuted}
                accessibilityLabel={`${header}搜索`}
                style={[styles.tableSearchInput, cellStyle(i), {
                  borderColor: colors.cardBorder, color: colors.textPrimary,
                }]}
              />
            ))}
          </View>
        )}
        {rows.map((row, ri) => (
          <View key={ri} style={[styles.tableRow, { borderTopColor: colors.cardBorder }]}>
            {row.map((cell, ci) => (
              <View key={ci} style={cellStyle(ci)}>
                {typeof cell === 'string' || typeof cell === 'number' ? (
                  <Text
                    numberOfLines={1}
                    style={[styles.tableText, {
                      color: ci === 0 ? colors.textSecondary : colors.textPrimary,
                    }]}
                  >{cell}</Text>
                ) : cell}
              </View>
            ))}
          </View>
        ))}
      </View>
    </ScrollView>
  );
}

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

function PciSection({ pci, colors }: { pci?: AssistantPlanning['pci']; colors: AppColors }) {
  if (!pci) return null;
  const status = pci.status === 'hit' ? 'hit' : pci.status === 'ok' ? 'ok' : 'insufficient';
  const assoc = pci.neighbor_assoc;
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
            {assoc && (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>
                邻区关联：{assoc.status === 'hit' ? '存在问题'
                  : assoc.status === 'ok' ? '正常' : '数据不足'}
                {assoc.checked_neighbors !== undefined ? `（核查 ${assoc.checked_neighbors} 条` : ''}
                {assoc.skipped_neighbors !== undefined
                  ? `，跳过 ${assoc.skipped_neighbors} 条）` : assoc.checked_neighbors !== undefined ? '）' : ''}
              </Text>
            )}
          </View>
          {(pci.conflicts || []).length > 0 ? (
            <View style={styles.conflictBox}>
              <Text style={[styles.conflictTitle, { color: colors.textPrimary }]}>冲突明细</Text>
              {(pci.conflicts || []).map((c, i) => (
                <Text key={`${c.check_type}-${c.cell_name}-${i}`} style={[styles.factText, { color: colors.danger }]}>
                  [{c.check_label || PLAN_CHECK_LABELS[c.check_type] || c.check_type}] {c.cell_name}：{c.reason}
                </Text>
              ))}
            </View>
          ) : (
            <Text style={[styles.factText, { color: colors.success }]}>未发现复用距离/模值/邻区冲突或混淆</Text>
          )}
          {assoc?.message && <PlainText text={assoc.message} colors={colors} muted />}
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
            {tac.layer_status === 'unmatched' ? (
              <Text style={[styles.factText, { color: colors.danger }]}>未落入图层 TAC</Text>
            ) : tac.layer_tac !== null && tac.layer_tac !== undefined ? (
              <Text style={[styles.factText, { color: colors.textSecondary }]}>图层 TAC：{tac.layer_tac}</Text>
            ) : null}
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

const NEIGHBOR_HEADERS = ['源小区主键', '源小区名称', '目标小区', '邻区主键', '关系类型', '厂家-源', '厂家-目标'];
const NEIGHBOR_WIDTHS = [190, 220, 220, 190, 100, 90, 90];

function NeighborRelationsSection({ relations, colors }: {
  relations?: PlanningNeighborRelations; colors: AppColors;
}) {
  const [expanded, setExpanded] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [filters, setFilters] = useState<Record<number, string>>({});
  const rows = relations?.rows || [];
  const rowValues = (n: NonNullable<PlanningNeighborRelations['rows']>[number]) => [
    asText(n.source_key ?? n.source_site_id), asText(n.source_cell_name), asText(n.cell_name),
    asText(n.target_key), asText(n.relation_type), asText(n.source_vendor), asText(n.target_vendor),
  ];
  const filteredRows = rows.filter((n) => rowValues(n).every((value, index) =>
    value.toLowerCase().includes((filters[index] || '').trim().toLowerCase())));
  const displayRows = expanded ? filteredRows : filteredRows.slice(0, 10);
  return (
    <View style={[styles.checkCard, { borderColor: colors.cardBorder }]}>
      <View style={styles.checkCardHead}>
        <Text style={[styles.checkCardTitle, { color: colors.textPrimary }]}>已配邻区关系列表</Text>
        <View style={styles.headActions}>
          {relations?.found && (
            <Text style={[styles.factText, { color: colors.textMuted }]}>邻区 {relations.count ?? rows.length} 条</Text>
          )}
          {rows.length > 0 && (
            <TouchableOpacity onPress={() => setSearchOpen(!searchOpen)} hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}>
              <Text style={[styles.factText, { color: colors.accent }]}>{searchOpen ? '关闭搜索' : '搜索'}</Text>
            </TouchableOpacity>
          )}
          {rows.length > 10 && (
            <TouchableOpacity onPress={() => setExpanded(!expanded)} hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}>
              <Text style={[styles.factText, { color: colors.accent }]}>{expanded ? '收起' : '展开全部'}</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
      {!relations?.found || rows.length === 0 ? (
        <PlainText text={relations?.message || '未导入网管邻区关系数据'} colors={colors} muted />
      ) : (
        <DataTable
          headers={NEIGHBOR_HEADERS}
          columnWidths={NEIGHBOR_WIDTHS}
          colors={colors}
          rows={displayRows.map(rowValues)}
          searchOpen={searchOpen}
          filters={filters}
          onFilterChange={(index, value) => setFilters({ ...filters, [index]: value })}
        />
      )}
      {relations?.note && <PlainText text={relations.note} colors={colors} muted />}
    </View>
  );
}

export default function PlanningSection({ planning, colors }: {
  planning?: AssistantPlanning; colors: AppColors;
}) {
  if (!planning || planning.found === false) {
    return <PlainText text={planning?.message || '未导入数据'} colors={colors} muted />;
  }
  return (
    <>
      <PciSection pci={planning.pci} colors={colors} />
      <TacSection tac={planning.tac} colors={colors} />
      <NeighborRelationsSection relations={planning.neighbor_relations} colors={colors} />
    </>
  );
}

const styles = StyleSheet.create({
  plainText: { fontSize: 13, lineHeight: 19 },
  tableScroll: { width: '100%' },
  table: { borderWidth: 1, borderRadius: 8, overflow: 'hidden' },
  tableHead: { flexDirection: 'row', paddingHorizontal: 8, paddingVertical: 7 },
  tableHeadText: { fontSize: 12, fontWeight: '600' },
  tableSearchRow: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 8, paddingVertical: 4 },
  tableSearchInput: { borderWidth: 1, borderRadius: 4, paddingHorizontal: 5, paddingVertical: 3, fontSize: 11, height: 28 },
  tableRow: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingHorizontal: 8, paddingVertical: 6, minHeight: 30 },
  tableText: { fontSize: 12, lineHeight: 17 },
  badge: { borderWidth: 1, borderRadius: 5, paddingHorizontal: 7, paddingVertical: 2 },
  badgeText: { fontSize: 11, fontWeight: '600' },
  checkCard: { borderWidth: 1, borderRadius: 8, padding: 10, gap: 6 },
  checkCardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  checkCardTitle: { fontSize: 13, fontWeight: '600' },
  factRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  factText: { fontSize: 12, lineHeight: 18 },
  conflictBox: { gap: 2 },
  conflictTitle: { fontSize: 12, fontWeight: '600', marginBottom: 2 },
});
