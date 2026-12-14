/** 诊断报告分享到外部应用：直接分享预热好的报告链接，微信内可打开。 */
import { Share } from 'react-native';

import { DEFAULT_MINI_MAP_RADIUS_KM, type DiagnosisReport } from './assistantApi';
import { getShareLink } from './reportShareLink';

export async function shareReportToApps(report: DiagnosisReport,
  radiusKm = DEFAULT_MINI_MAP_RADIUS_KM): Promise<void> {
  if (!report.report_id) throw new Error('报告尚未保存，无法分享');
  let link: string;
  try {
    link = await getShareLink(report, radiusKm);
  } catch {
    throw new Error('分享链接生成失败，请稍后重试');
  }
  const title = `诊断报告 · ${report.cell_name || `#${report.report_id}`}`;
  await Share.share({ title, message: `${title} ${link}`, url: link });
}
