/**
 * 诊断报告本地持久化：按 username 分桶，一人一份目录，切账号不串历史。
 * 每份报告一个 JSON 文件（摘要 + 全文），列表只读摘要避免一次性解析大报告。
 */
import * as FileSystem from 'expo-file-system';

import { getStoredUser } from './auth';
import type { DiagnosisReport, DiagnosisReportSummary } from './assistantApi';

const ROOT = `${FileSystem.documentDirectory}assistant_reports/`;
const MAX_REPORTS = 100;
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

async function userDir(): Promise<string | null> {
  const user = await getStoredUser();
  if (!user?.username) return null;
  return `${ROOT}${encodeURIComponent(user.username)}/`;
}

async function ensureDir(dir: string): Promise<void> {
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
}

function reportFile(dir: string, localId: string): string {
  return `${dir}${localId}.json`;
}

export async function saveDiagnosisReport(report: DiagnosisReport): Promise<DiagnosisReportSummary | null> {
  const dir = await userDir();
  if (!dir || !report.report_id) return null;
  const localId = `r-${report.report_id}`;
  const savedAt = new Date().toISOString();
  const summary: DiagnosisReportSummary = {
    local_id: localId,
    report_id: report.report_id,
    cell_name: report.cell_name || '未知小区',
    network_type: report.network_type,
    created_at: report.created_at || savedAt,
    saved_at: savedAt,
    conclusion: report.narrative?.conclusion,
    hit_count: (report.findings || []).filter((f) => f.status === 'hit').length,
  };
  await ensureDir(dir);
  await FileSystem.writeAsStringAsync(
    reportFile(dir, localId),
    JSON.stringify({ summary, report }),
  );
  return summary;
}

export async function listDiagnosisReports(): Promise<DiagnosisReportSummary[]> {
  const dir = await userDir();
  if (!dir) return [];
  const info = await FileSystem.getInfoAsync(dir);
  if (!info.exists) return [];
  const names = await FileSystem.readDirectoryAsync(dir);
  const summaries = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => {
    try {
      const raw = await FileSystem.readAsStringAsync(`${dir}${name}`);
      const parsed = JSON.parse(raw) as { summary?: DiagnosisReportSummary };
      return parsed.summary?.local_id ? parsed.summary : null;
    } catch {
      return null;
    }
  }));
  return summaries
    .filter((s): s is DiagnosisReportSummary => !!s)
    .sort((a, b) => b.saved_at.localeCompare(a.saved_at))
    .slice(0, MAX_REPORTS);
}

export async function loadDiagnosisReport(localId: string): Promise<DiagnosisReport | null> {
  if (!SAFE_ID.test(localId)) return null;
  const dir = await userDir();
  if (!dir) return null;
  try {
    const raw = await FileSystem.readAsStringAsync(reportFile(dir, localId));
    const parsed = JSON.parse(raw) as { report?: DiagnosisReport };
    return parsed.report?.cell_name ? parsed.report : null;
  } catch {
    return null;
  }
}

export async function deleteDiagnosisReport(localId: string): Promise<void> {
  if (!SAFE_ID.test(localId)) return;
  const dir = await userDir();
  if (!dir) return;
  await FileSystem.deleteAsync(reportFile(dir, localId), { idempotent: true });
}
