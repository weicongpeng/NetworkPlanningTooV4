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

/** 静态底图缩放随小地图半径变化，保证 5/10/20km 档位的扇区仍落在画布内。 */
function zoomForRadius(lat: number, radiusKm: number): number {
  const metersPerPixel = 156543.03392 * Math.cos(lat * Math.PI / 180);
  const raw = Math.log2(metersPerPixel * HEIGHT / (Math.max(radiusKm, 0.2) * 2000));
  return Math.max(3, Math.min(17, Math.round(raw)));
}

export async function fetchMapSnapshot(centerWgs?: [number, number] | null,
  radiusKm = 1): Promise<MapSnapshot | null> {
  if (!centerWgs) return null;
  const [lat, lng] = wgs84ToGcj02(Number(centerWgs[1]), Number(centerWgs[0]));
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const zoom = zoomForRadius(lat, radiusKm);
  const baseUrl = (await getEffectiveApiBaseUrl()).replace(/\/+$/, '');
  const url = `${baseUrl}/api/v1/assistant/static-map`
    + `?location=${encodeURIComponent(`${lng},${lat}`)}&zoom=${zoom}`;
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
      center: [lat, lng], zoom, width: WIDTH, height: HEIGHT,
    };
  } catch {
    return null;
  } finally {
    void FileSystem.deleteAsync(filePath, { idempotent: true }).catch(() => {});
  }
}
