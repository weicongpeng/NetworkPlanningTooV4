/** 「我的」页的版本检查与 APK 下载状态；逻辑与 UI 解耦，供弹层直接消费。 */
import { useState, useCallback } from 'react';
import { Alert } from 'react-native';
import Constants from 'expo-constants';

import { apiService } from '../../services/api';
import { downloadApk, installApk, DownloadProgressInfo } from '../../services/downloadService';
import { buildApkDownloadUrl, isNewerAppVersion } from '../../utils/appUpdate';

export type DownloadPhase = 'idle' | 'downloading' | 'installing' | 'done' | 'error';

export function useAppUpdate() {
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadModalVisible, setDownloadModalVisible] = useState(false);
  const [downloadPercent, setDownloadPercent] = useState(0);
  const [downloadedBytes, setDownloadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState(0);
  const [downloadPhase, setDownloadPhase] = useState<DownloadPhase>('idle');

  const getAppDownloadUrl = useCallback(async (): Promise<string> => {
    try {
      const latest = await apiService.checkAppVersion();
      if (!latest?.download_url) return '';
      const baseUrl = await apiService.getCurrentBaseUrl();
      return buildApkDownloadUrl(baseUrl, latest.download_url);
    } catch {
      return '';
    }
  }, []);

  const handleCheckUpdate = useCallback(async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const latest = await apiService.checkAppVersion();
      if (!latest || !latest.version) {
        Alert.alert('检查失败', '无法获取版本信息，请检查网络或后端地址');
        return;
      }
      const currentVersion = Constants.expoConfig?.version || '2.0.0';
      if (!isNewerAppVersion(latest.version, currentVersion)) {
        Alert.alert('已是最新版本', `当前版本 V${currentVersion}`);
        return;
      }
      const baseUrl = await apiService.getCurrentBaseUrl();
      const downloadUrl = buildApkDownloadUrl(baseUrl, latest.download_url);
      if (!downloadUrl) {
        Alert.alert('错误', '未获取到下载地址');
        return;
      }
      Alert.alert(
        '发现新版本',
        `最新版本: V${latest.version}${latest.file_size_display ? ` (${latest.file_size_display})` : ''}\n\n` +
          (latest.changelog ? `更新说明:\n${latest.changelog}\n\n` : '') +
          '是否立即下载更新？',
        [
          { text: '稍后再说', style: 'cancel' },
          {
            text: '立即下载',
            onPress: () => {
              setDownloadPercent(0);
              setDownloadedBytes(0);
              setTotalBytes(0);
              setDownloadPhase('downloading');
              setDownloadModalVisible(true);
              downloadApk(downloadUrl, baseUrl, (info: DownloadProgressInfo) => {
                setDownloadPercent(info.percent);
                setDownloadedBytes(info.downloadedBytes);
                setTotalBytes(info.totalBytes);
              })
                .then(async (result) => {
                  if (result.ok) {
                    setDownloadPhase('installing');
                    try {
                      await installApk(result.uri);
                      setDownloadPhase('done');
                    } catch (e: any) {
                      setDownloadPhase('error');
                      Alert.alert('安装失败', 'APK 已下载但无法直接安装。\n\n' + (e?.message || ''), [{ text: '知道了' }]);
                    }
                  } else {
                    setDownloadPhase('error');
                    Alert.alert(
                      '下载失败',
                      '是否使用浏览器下载？\n\n' + (result as any).error,
                      [
                        { text: '取消', style: 'cancel' },
                        {
                          text: '浏览器下载',
                          onPress: () => {
                            const { Linking } = require('react-native');
                            Linking.openURL(downloadUrl).catch(() => {});
                          },
                        },
                      ],
                    );
                  }
                })
                .catch((e) => {
                  setDownloadPhase('error');
                  Alert.alert('下载失败', e?.message || '未知错误');
                });
            },
          },
        ],
      );
    } catch (e: any) {
      const status = e?.response?.status;
      const detail = status ? `版本服务返回 ${status}` : (e?.message || '无法连接版本服务');
      Alert.alert('检查失败', detail);
    } finally {
      setCheckingUpdate(false);
    }
  }, [checkingUpdate]);

  return {
    checkingUpdate,
    downloadModalVisible,
    setDownloadModalVisible,
    downloadPercent,
    downloadedBytes,
    totalBytes,
    downloadPhase,
    handleCheckUpdate,
    getAppDownloadUrl,
  };
}
