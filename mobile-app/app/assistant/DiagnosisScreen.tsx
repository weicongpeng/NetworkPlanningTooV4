/** 网优助手诊断：从地图弹窗带小区名进入，或按本地报告 id 查看历史。 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, ScrollView, Alert, AppState,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRoute } from '@react-navigation/native';

import AuthGuard from '../../src/components/Auth/AuthGuard';
import DiagnosisReportView from '../../src/components/Assistant/DiagnosisReportView';
import { DARK_COLORS, LIGHT_COLORS } from '../../src/components/Profile/ProfileUi';
import { assistantApi, type DiagnosisReport } from '../../src/services/assistantApi';
import { imWebSocket } from '../../src/services/imWebSocket';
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
  const [taskId, setTaskId] = useState<string | null>(null);
  const [taskStatus, setTaskStatus] = useState('');
  const taskStartedAt = useRef(0);
  const handleMapInteraction = useCallback((active: boolean) => setMapInteracting(active), []);

  const loadReportById = useCallback(async (id: number) => {
    const cached = await assistantApi.getReport(id);
    if (cached.success === false || !cached.report_id) {
      setError('报告不存在或无权查看');
      return;
    }
    setReport(cached);
    try {
      await saveDiagnosisReport(cached);
    } catch {
      setSaveFailed(true);
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    setSaveFailed(false);
    setTaskId(null);
    setTaskStatus('');
    if (!isLoggedIn) {
      setLoading(false);
      return;
    }
    let waitForTask = false;
    try {
      if (localId) {
        const cached = await loadDiagnosisReport(localId);
        if (!cached) setError('本地报告不存在或已删除');
        else setReport(cached);
        return;
      }
      if (reportId) {
        await loadReportById(Number(reportId));
        return;
      }
      if (!cellName) {
        setError('缺少小区名称，请从地图重新选择');
        return;
      }
      // 提交后立即返回 task_id，正文由下面的轮询 + REST 补拉，避免长连接被代理超时打断
      const submitted = await assistantApi.startDiagnose(cellName);
      if (!submitted?.task_id) {
        setError('提交诊断任务失败');
        return;
      }
      taskStartedAt.current = Date.now();
      setTaskId(submitted.task_id);
      setTaskStatus('任务已提交，正在排队…');
      waitForTask = true;
    } catch (e) {
      setError(requestError(e));
    } finally {
      if (!waitForTask) setLoading(false);
    }
  }, [cellName, localId, reportId, isLoggedIn, loadReportById]);

  useEffect(() => { void load(); }, [load]);

  // 诊断任务轮询：只在前台执行，完成/失败或 10 分钟超时后停止
  useEffect(() => {
    if (!taskId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setInterval> | null = null;
    const tick = async () => {
      if (cancelled || AppState.currentState !== 'active') return;
      try {
        const st = await assistantApi.diagnoseTaskStatus(taskId);
        if (cancelled) return;
        if (st.status === 'completed') {
          if (timer) clearInterval(timer);
          if (st.report_id) await loadReportById(st.report_id);
          else setError('诊断已完成，但未生成报告');
          setLoading(false);
          return;
        }
        if (st.status === 'failed') {
          if (timer) clearInterval(timer);
          setError(st.error || '诊断失败，请稍后重试');
          setLoading(false);
          return;
        }
        setTaskStatus(st.status === 'processing' ? '正在分析小区数据…' : '任务排队中…');
        if (Date.now() - taskStartedAt.current > 10 * 60 * 1000) {
          if (timer) clearInterval(timer);
          setError('诊断时间过长，请稍后从历史报告查看结果');
          setLoading(false);
        }
      } catch {
        // 单次轮询失败不终止，继续重试；整体由 10 分钟超时兜底
      }
    };
    void tick();
    timer = setInterval(() => { void tick(); }, 2000);
    const removeTaskListener = imWebSocket.addTaskListener((message) => {
      if (message?.type === 'assistant_diagnose_complete'
          && message?.data?.taskId === taskId) void tick();
    });
    return () => {
      cancelled = true;
      removeTaskListener();
      if (timer) clearInterval(timer);
    };
  }, [taskId, loadReportById]);

  // 报告一打开就在后台准备分享链接，点「分享到其他应用」时不再等待网络与上传
  useEffect(() => {
    if (report?.report_id) void prepareShareLink(report).catch(() => {});
  }, [report]);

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
          void shareReportToApps(report).catch((e) => Alert.alert(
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
                {reportId ? '正在加载报告…' : (taskStatus || '正在分析小区数据，请稍候…')}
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
            <DiagnosisReportView report={report} onMapInteractionChange={handleMapInteraction} />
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
