/** 分享报告用的高德静态底图：生成时下载一次，Base64 内嵌，打开时离线可见。 */
import * as FileSystem from 'expo-file-system';

import { getToken } from './auth';
import { getEffectiveApiBaseUrl } from '../utils/config';
import { wgs84ToGcj02 } from '../utils/coordinate';

export interface MapSnapshot {
  dataUrl: string;
  center: [number, number];
  zoom: number;
  width: number;
  height: number;
}

const WIDTH = 640;
const HEIGHT = 300;
const ZOOM = 15;

export async function fetchMapSnapshot(centerWgs?: [number, number] | null): Promise<MapSnapshot | null> {
  if (!centerWgs) return null;
  const [lat, lng] = wgs84ToGcj02(Number(centerWgs[1]), Number(centerWgs[0]));
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const baseUrl = (await getEffectiveApiBaseUrl()).replace(/\/+$/, '');
  const url = `${baseUrl}/api/v1/assistant/static-map`
    + `?location=${encodeURIComponent(`${lng},${lat}`)}&zoom=${ZOOM}`;
  const token = await getToken();
  const filePath = `${FileSystem.cacheDirectory}report_map_${Date.now()}.png`;
  try {
    await FileSystem.downloadAsync(url, filePath, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const base64 = await FileSystem.readAsStringAsync(filePath, {
      encoding: FileSystem.EncodingType.Base64,
    });
    // 高德参数错误时同样返回 200，但正文是 JSON，不能当图片嵌进去
    if (!base64.startsWith('iVBORw0KGgo')) return null;
    return {
      dataUrl: `data:image/png;base64,${base64}`,
      center: [lat, lng], zoom: ZOOM, width: WIDTH, height: HEIGHT,
    };
  } catch {
    return null;
  } finally {
    void FileSystem.deleteAsync(filePath, { idempotent: true }).catch(() => {});
  }
}
