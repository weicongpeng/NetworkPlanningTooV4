/** 诊断报告分享链接预热：报告打开后后台生成并缓存，点分享时立即可用。 */
import {
  assistantApi, DEFAULT_MINI_MAP_RADIUS_KM, type DiagnosisReport, type NearbyMapResponse,
} from './assistantApi';
import { getEffectiveApiBaseUrl } from '../utils/config';
import { buildReportHtml } from './reportHtml';
import { fetchMapSnapshot } from './mapSnapshot';

interface ShareLink {
  url: string;
  expiresAt: number;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const cache = new Map<string, ShareLink>();
const pending = new Map<string, Promise<ShareLink>>();

function cacheKey(reportId: number, radiusKm: number): string {
  return `${reportId}:${radiusKm}`;
}

function cachedUrl(key: string): string | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return null;
  }
  return entry.url;
}

/** 同一报告+地图半径只生成一次；后台预热与点击分享共用同一个进行中的任务。 */
export function prepareShareLink(report: DiagnosisReport,
  radiusKm = DEFAULT_MINI_MAP_RADIUS_KM): Promise<ShareLink> {
  const reportId = report.report_id!;
  const key = cacheKey(reportId, radiusKm);
  const url = cachedUrl(key);
  if (url) return Promise.resolve({ url, expiresAt: cache.get(key)!.expiresAt });
  const running = pending.get(key);
  if (running) return running;

  const task = (async () => {
    let nearby: NearbyMapResponse | null = null;
    if (report.cell_name) {
      try {
        nearby = await assistantApi.getNearbyMap(report.cell_name, radiusKm);
      } catch {
        nearby = null;
      }
    }
    const snapshot = nearby?.center
      ? await fetchMapSnapshot(nearby.center as [number, number], radiusKm) : null;
    const html = buildReportHtml(report, nearby, snapshot);
    const published = await assistantApi.publishSharedReport(reportId, html);
    if (published.success === false || !published.token) {
      throw new Error('分享链接生成失败');
    }
    const baseUrl = (await getEffectiveApiBaseUrl()).replace(/\/+$/, '');
    const entry: ShareLink = {
      url: `${baseUrl}/api/v1/assistant/shared/${published.token}`,
      expiresAt: published.expires_at ? Date.parse(published.expires_at) : Date.now() + WEEK_MS,
    };
    cache.set(key, entry);
    return entry;
  })().finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

export async function getShareLink(report: DiagnosisReport,
  radiusKm = DEFAULT_MINI_MAP_RADIUS_KM): Promise<string> {
  const key = cacheKey(report.report_id!, radiusKm);
  const url = cachedUrl(key);
  return url || (await prepareShareLink(report, radiusKm)).url;
}
