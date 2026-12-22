/** 分享链接公共工具：网页用当前站点，桌面共享模式用配置的服务器地址。 */
import { desktopCloudApi } from './api'
import { useAuthStore } from '../store/authStore'

export async function getShareBaseUrl(): Promise<string> {
  if (useAuthStore.getState().desktopMode) {
    try {
      const status = await desktopCloudApi.getSyncStatus()
      const serverUrl = status?.data?.server_url
      if (serverUrl) return String(serverUrl).replace(/\/$/, '')
    } catch { /* 取不到服务器地址时退回当前站点 */ }
  }
  try {
    const origin = new URL(window.location.href).origin
    if (origin !== 'null') return origin
  } catch { /* WebView 初始 about:blank 时无绝对地址 */ }
  return ''
}

export function buildSharedReportUrl(token: string, base: string): string {
  return `${base}/shared-report/${token}`
}
