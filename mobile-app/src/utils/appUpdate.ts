/** APP 版本比较、下载地址拼接与自动提示去重，供启动检查与手动检查共用。 */
import AsyncStorage from '@react-native-async-storage/async-storage';

const DISMISSED_VERSION_KEY = '@npt_ota_dismissed_version';

export interface AppVersionInfo {
  version?: string
  download_url?: string
  file_size_display?: string
  changelog?: string
}

/** 后端版本号形如 2.0.2.104，与 app.json 的 2.0.2 按段逐位比较。 */
export function isNewerAppVersion(server: string, current: string): boolean {
  const serverParts = server.split('.').map((p) => Number.parseInt(p, 10) || 0);
  const currentParts = current.split('.').map((p) => Number.parseInt(p, 10) || 0);
  for (let i = 0; i < Math.max(serverParts.length, currentParts.length); i += 1) {
    const sv = serverParts[i] || 0;
    const cv = currentParts[i] || 0;
    if (sv !== cv) return sv > cv;
  }
  return false;
}

/** download_url 为相对路径时，拼到当前生效的后端地址（getCurrentBaseUrl 不含 /api/v1）。 */
export function buildApkDownloadUrl(baseUrl: string, downloadUrl?: string): string {
  if (!downloadUrl) return '';
  if (/^https?:\/\//i.test(downloadUrl)) return downloadUrl;
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}${downloadUrl.startsWith('/') ? '' : '/'}${downloadUrl}`;
}

/** 自动提示按版本去重：用户点「稍后再说」后，同一版本不再反复弹窗。 */
export async function wasOtaDismissed(version: string): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(DISMISSED_VERSION_KEY)) === version;
  } catch {
    return false;
  }
}

export async function dismissOtaVersion(version: string): Promise<void> {
  try {
    await AsyncStorage.setItem(DISMISSED_VERSION_KEY, version);
  } catch {
    // 存储失败只影响去重，不影响更新流程
  }
}
