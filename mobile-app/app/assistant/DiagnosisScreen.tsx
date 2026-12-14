/** 网优助手诊断：从地图弹窗带小区名进入，或按本地报告 id 查看历史。 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, ScrollView, Alert,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRoute } from '@react-navigation/native';

import AuthGuard from '../../src/components/Auth/AuthGuard';
import DiagnosisReportView from '../../src/components/Assistant/DiagnosisReportView';
import { DARK_COLORS, LIGHT_COLORS } from '../../src/components/Profile/ProfileUi';
import {
  assistantApi, DEFAULT_MINI_MAP_RADIUS_KM, type DiagnosisReport,
} from '../../src/services/assistantApi';
import { loadDiagnosisReport, saveDiagnosisReport } from '../../src/services/assistantReportCache';
import { shareReportToApps } from '../../src/services/assistantShare';
import { prepareShareLink } from '../../src/services/reportShareLink';
import { useMapStore } from '../../src/store/mapStore';

function requestError(error: any): string {
  const detail = error?.response?.data;
  if (typeof detail === 'string') return detail;
  return detail?.detail || detail?.error || error?.message || '诊断请求失败';
}

export default function DiagnosisScreen() {
  const insets = useSafeAreaInsets();
  const navigation = useNavigation<any>();
  const route = useRoute<any>();
  const { cellName, localId, reportId } = route.params || {};
  const darkMode = useMapStore((s) => s.darkMode);
  const isLoggedIn = useMapStore((s) => s.isLoggedIn);
  const colors = darkMode ? DARK_COLORS : LIGHT_COLORS;
  const [report, setReport] = useState<DiagnosisReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [saveFailed, setSaveFailed] = useState(false);
  const [mapInteracting, setMapInteracting] = useState(false);
  const [mapRadiusKm, setMapRadiusKm] = useState(DEFAULT_MINI_MAP_RADIUS_KM);
  const handleMapInteraction = useCallback((active: boolean) => setMapInteracting(active), []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    setSaveFailed(false);
    if (!isLoggedIn) {
      setLoading(false);
      return;
    }
    try {
      if (localId) {
        const cached = await loadDiagnosisReport(localId);
        if (!cached) {
          setError('本地报告不存在或已删除');
          return;
        }
        setReport(cached);
        return;
      }
      if (reportId) {
        const cached = await assistantApi.getReport(Number(reportId));
        if (cached.success === false || !cached.report_id) {
          setError('报告不存在或无权查看');
          return;
        }
        setReport(cached);
        return;
      }
      if (!cellName) {
        setError('缺少小区名称，请从地图重新选择');
        return;
      }
      const result = await assistantApi.diagnose(cellName);
      if (!result.ok || !result.report_id) {
        const candidates = Array.isArray(result.candidates) ? result.candidates.length : 0;
        setError(result.error || result.message
          || (candidates ? '小区名不唯一，请在地图中重新选择' : '诊断失败，请稍后重试'));
        return;
      }
      setReport(result);
      try {
        await saveDiagnosisReport(result);
      } catch {
        setSaveFailed(true);
      }
    } catch (e) {
      setError(requestError(e));
    } finally {
      setLoading(false);
    }
  }, [cellName, localId, reportId, isLoggedIn]);

  useEffect(() => { void load(); }, [load]);

  // 报告一打开就在后台准备分享链接，点「分享到其他应用」时不再等待网络与上传
  useEffect(() => {
    if (report?.report_id) void prepareShareLink(report, mapRadiusKm).catch(() => {});
  }, [report, mapRadiusKm]);

  const handleShare = () => {
    if (!report) return;
    Alert.alert('分享诊断报告', '选择分享方式', [
      {
        text: '发送给成员',
        onPress: () => {
          if (!report.report_id) {
            Alert.alert('提示', '报告尚未保存，无法分享完整报告');
            return;
          }
          navigation.navigate('Forward', {
            reportRef: { report_id: report.report_id, cell_name: report.cell_name },
          });
        },
      },
      {
        text: '分享到其他应用',
        onPress: () => {
          void shareReportToApps(report, mapRadiusKm).catch((e) => Alert.alert(
            '提示', e instanceof Error ? e.message : '分享失败，请稍后重试'));
        },
      },
      { text: '取消', style: 'cancel' },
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
          <Text style={[styles.headerTitle, { color: colors.textPrimary }]}>
            {localId ? '历史报告' : reportId ? '诊断报告' : '网优助手诊断'}
          </Text>
          <TouchableOpacity
            onPress={handleShare}
            disabled={!report}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={[styles.shareText, { color: report ? colors.accent : colors.textMuted }]}>
              分享
            </Text>
          </TouchableOpacity>
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          scrollEnabled={!mapInteracting}
        >
          {loading && (
            <View style={styles.state}>
              <ActivityIndicator color={colors.accent} />
              <Text style={[styles.stateText, { color: colors.textSecondary }]}>
                {reportId ? '正在加载报告…' : '正在分析小区数据，请稍候…'}
              </Text>
            </View>
          )}
          {!loading && !!error && (
            <View style={styles.state}>
              <Text style={[styles.stateText, { color: colors.danger }]}>{error}</Text>
              {!!(cellName || reportId) && !localId && (
                <TouchableOpacity style={[styles.retry, { backgroundColor: colors.accent }]} onPress={load}>
                  <Text style={styles.retryText}>重试</Text>
                </TouchableOpacity>
              )}
            </View>
          )}
          {saveFailed && (
            <Text style={[styles.warning, { color: colors.danger }]}>报告已生成，但本地保存失败</Text>
          )}
          {!loading && report && (
            <DiagnosisReportView
              report={report}
              onMapInteractionChange={handleMapInteraction}
              mapRadiusKm={mapRadiusKm}
              onMapRadiusChange={setMapRadiusKm}
            />
          )}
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
  shareText: { fontSize: 14, fontWeight: '600' },
  scroll: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 32 },
  state: { alignItems: 'center', paddingVertical: 60, gap: 12 },
  stateText: { fontSize: 14, textAlign: 'center' },
  retry: { paddingHorizontal: 24, paddingVertical: 10, borderRadius: 8 },
  retryText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  warning: { fontSize: 13, marginBottom: 10 },
});
