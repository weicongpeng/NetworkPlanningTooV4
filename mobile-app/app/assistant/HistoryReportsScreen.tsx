/** 历史诊断报告：只读手机本地持久化数据，按当前账号隔离。 */
import React, { useCallback, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ScrollView, Alert, ActivityIndicator,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useNavigation } from '@react-navigation/native';

import AuthGuard from '../../src/components/Auth/AuthGuard';
import { DARK_COLORS, LIGHT_COLORS } from '../../src/components/Profile/ProfileUi';
import {
  deleteDiagnosisReport, listDiagnosisReports,
} from '../../src/services/assistantReportCache';
import type { DiagnosisReportSummary } from '../../src/services/assistantApi';
import { useMapStore } from '../../src/store/mapStore';

function formatTime(value: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN', { hour12: false });
}

export default function HistoryReportsScreen() {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<any>();
  const darkMode = useMapStore((s) => s.darkMode);
  const isLoggedIn = useMapStore((s) => s.isLoggedIn);
  const colors = darkMode ? DARK_COLORS : LIGHT_COLORS;
  const [items, setItems] = useState<DiagnosisReportSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const refresh = useCallback(async () => {
    if (!isLoggedIn) {
      setItems([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError('');
    try {
      setItems(await listDiagnosisReports());
    } catch {
      setItems([]);
      setError('读取本地报告失败，请重试');
    } finally {
      setLoading(false);
    }
  }, [isLoggedIn]);

  useFocusEffect(useCallback(() => { void refresh(); }, [refresh]));

  const confirmDelete = (item: DiagnosisReportSummary) => {
    Alert.alert('删除报告', `确定删除「${item.cell_name}」的这份报告吗？`, [
      { text: '取消' },
      {
        text: '删除',
        style: 'destructive',
        onPress: async () => {
          try {
            await deleteDiagnosisReport(item.local_id);
            await refresh();
          } catch {
            Alert.alert('删除失败', '本地报告删除失败，请重试');
          }
        },
      },
    ]);
  };

  return (
    <AuthGuard>
      <View style={[styles.container, { paddingTop: insets.top, backgroundColor: colors.bg }]}>
        <StatusBar style={darkMode ? 'light' : 'dark'} />
        <View style={styles.header}>
          <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
            <Text style={[styles.back, { color: colors.accent }]}>‹</Text>
          </TouchableOpacity>
          <Text style={[styles.headerTitle, { color: colors.textPrimary }]}>历史报告</Text>
          <View style={styles.headerSpacer} />
        </View>

        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          {loading ? (
            <View style={styles.state}><ActivityIndicator color={colors.accent} /></View>
          ) : !!error ? (
            <Text style={[styles.empty, { color: colors.danger }]}>{error}</Text>
          ) : items.length === 0 ? (
            <Text style={[styles.empty, { color: colors.textMuted }]}>暂无本地报告，在地图小区属性中点击「诊断」即可生成</Text>
          ) : items.map((item) => (
            <View key={item.local_id} style={[styles.card, { backgroundColor: colors.card, borderColor: colors.cardBorder }]}>
              <TouchableOpacity
                style={styles.cardBody}
                onPress={() => navigation.navigate('Diagnosis', { localId: item.local_id })}
                activeOpacity={0.7}
              >
                <View style={styles.titleRow}>
                  <Text style={[styles.cellName, { color: colors.textPrimary }]}>{item.cell_name}</Text>
                  <Text style={[styles.network, { color: colors.accent }]}>{item.network_type || '—'}</Text>
                </View>
                <Text style={[styles.meta, { color: colors.textMuted }]}>
                  {formatTime(item.created_at)} · 命中 {item.hit_count} 项
                </Text>
                {!!item.conclusion && (
                  <Text style={[styles.conclusion, { color: colors.textSecondary }]} numberOfLines={2}>
                    {item.conclusion}
                  </Text>
                )}
              </TouchableOpacity>
              <TouchableOpacity style={styles.delete} onPress={() => confirmDelete(item)} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                <Text style={[styles.deleteText, { color: colors.danger }]}>删除</Text>
              </TouchableOpacity>
            </View>
          ))}
        </ScrollView>
      </View>
    </AuthGuard>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10 },
  back: { fontSize: 30, lineHeight: 30, width: 28 },
  headerTitle: { flex: 1, textAlign: 'center', fontSize: 17, fontWeight: '600' },
  headerSpacer: { width: 28 },
  scroll: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 32 },
  state: { alignItems: 'center', paddingVertical: 60 },
  empty: { fontSize: 14, textAlign: 'center', lineHeight: 22, paddingVertical: 60 },
  card: { flexDirection: 'row', alignItems: 'center', borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, marginBottom: 10 },
  cardBody: { flex: 1, paddingVertical: 12 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cellName: { fontSize: 15, fontWeight: '600', flexShrink: 1 },
  network: { fontSize: 12 },
  meta: { fontSize: 12, marginTop: 4 },
  conclusion: { fontSize: 13, marginTop: 6, lineHeight: 19 },
  delete: { paddingLeft: 12 },
  deleteText: { fontSize: 13 },
});
