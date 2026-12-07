/** 聊天内诊断报告消息：普通气泡只显示主题，完整内容点消息进入 Diagnosis 页浏览。 */
import React from 'react';
import { View, Text, StyleSheet } from 'react-native';

import { parseDiagnosisReportRef, type ImMessage } from '../../types/im';
import type { ImColors } from './colors';

export default function DiagnosisReportCard({ message, colors, isSelf }: {
  message: ImMessage; colors: ImColors; isSelf: boolean;
}) {
  const ref = parseDiagnosisReportRef(message.content_text);
  const titleColor = isSelf ? '#FFFFFF' : colors.textPrimary;
  const hintColor = isSelf ? '#E8F1FF' : colors.textMuted;
  if (!ref) {
    return <Text style={[styles.title, { color: hintColor }]}>报告不可用</Text>;
  }
  return (
    <View style={styles.card}>
      <Text style={[styles.title, { color: titleColor }]} numberOfLines={2}>
        [诊断报告] {ref.cell_name || `#${ref.report_id}`}
      </Text>
      <Text style={[styles.hint, { color: hintColor }]}>点击查看完整报告 ›</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { minWidth: 0, gap: 4 },
  title: { fontSize: 15, fontWeight: '600' },
  hint: { fontSize: 11 },
});
