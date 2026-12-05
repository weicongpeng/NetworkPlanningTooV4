/** 诊断报告分享：发给成员用摘要文本，分享到其他应用导出后端 Markdown。 */
import { Share } from 'react-native';
import * as FileSystem from 'expo-file-system';
import * as Sharing from 'expo-sharing';

import { assistantApi, type DiagnosisReport } from './assistantApi';

/** 会话内分享用的精简摘要，避免长文本刷屏 */
export function buildShareText(report: DiagnosisReport): string {
  const window = report.window || {};
  const hits = (report.findings || []).filter((f) => f.status === 'hit');
  const lines = [
    '【网优助手诊断报告】',
    `小区：${report.cell_name || '—'}（${report.network_type || '—'}）`,
    `时间窗：${window.start || '—'} ~ ${window.end || '—'}`,
    `命中规则：${hits.length} 项`,
  ];
  hits.slice(0, 5).forEach((f) => {
    const evidence = (f.evidence || []).map((e) =>
      `${e.label || ''}${e.value ?? ''}${e.unit || ''}`).join('，');
    lines.push(`- ${f.id} ${f.scene}${evidence ? `：${evidence}` : ''}`);
  });
  lines.push(`结论：${report.narrative?.conclusion || '—'}`);
  (report.narrative?.suggestions || []).slice(0, 3).forEach((s) => lines.push(`建议：${s.text}`));
  lines.push('完整报告可在 App「我的 → 历史报告」查看');
  return lines.join('\n');
}

/** Markdown 导出失败或设备不支持文件分享时，回退到系统文本分享 */
export async function shareReportToApps(report: DiagnosisReport): Promise<void> {
  const summary = buildShareText(report);
  const shareText = async () => {
    await Share.share({ title: '网优助手诊断报告', message: summary });
  };
  if (!report.report_id) {
    await shareText();
    return;
  }
  try {
    const res = await assistantApi.reportMarkdown(report.report_id);
    if (!res.success || !res.markdown) throw new Error('导出失败');
    const safeName = (report.cell_name || '小区').replace(/[^\w\u4e00-\u9fa5-]/g, '_');
    const fileName = `诊断报告_${safeName}_${report.report_id}.md`;
    const filePath = `${FileSystem.cacheDirectory}${fileName}`;
    await FileSystem.writeAsStringAsync(filePath, res.markdown, {
      encoding: FileSystem.EncodingType.UTF8,
    });
    if (!(await Sharing.isAvailableAsync())) {
      await shareText();
      return;
    }
    await Sharing.shareAsync(filePath, { mimeType: 'text/markdown', dialogTitle: fileName });
  } catch {
    await shareText();
  }
}
