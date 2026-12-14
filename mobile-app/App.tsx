import { registerRootComponent } from 'expo';
import React, { useCallback, useEffect, useRef } from 'react';
import { Alert, AppState } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { NavigationContainer, useNavigationContainerRef } from '@react-navigation/native';
import Constants from 'expo-constants';
import AppNavigator from './app/navigation/AppNavigator';
import { useRestoreAuth } from './src/hooks/useRestoreAuth';
import { useHeartbeat } from './src/hooks/useHeartbeat';
import { apiService } from './src/services/api';
import { downloadAndInstall } from './src/services/downloadService';
import { setUnauthorizedHandler } from './src/services/sessionEvents';
import { invalidateSession } from './src/services/sessionGuard';
import { addNotificationResponseListener } from './src/services/imNotification';
import { useImStore } from './src/store/imStore';
import {
  buildApkDownloadUrl, dismissOtaVersion, isNewerAppVersion, wasOtaDismissed,
} from './src/utils/appUpdate';

type RootRoute = { Chat: { conversationId: number; title: string }; [key: string]: object | undefined };

function App() {
  const navRef = useNavigationContainerRef<RootRoute>();
  // 点击新消息通知直接进入对应会话
  useEffect(() => {
    const sub = addNotificationResponseListener((conversationId) => {
      const conv = useImStore.getState().conversations.find((c) => c.id === conversationId);
      navRef.navigate('Chat', {
        conversationId,
        title: conv ? conv.name || '群聊' : '会话',
      });
    });
    return () => sub.remove();
  }, [navRef]);

  // APP 启动时从 AsyncStorage 恢复登录状态，确保 AuthGuard 在所有页面正确判断
  useRestoreAuth();
  // 心跳放在根组件常驻，避免 Tab 懒加载导致 profile 未挂载、会话空闲超时
  useHeartbeat();

  // 任意带 token 的请求返回 401：统一清理本地登录态，不再让页面停在「假登录」
  useEffect(() => {
    setUnauthorizedHandler((message) => { void invalidateSession(message); });
    return () => setUnauthorizedHandler(null);
  }, []);

  const lastUpdateCheckRef = useRef(0);
  const updateCheckRunningRef = useRef(false);
  const lastPromptedVersionRef = useRef('');

  // 后端发布新版本后，启动/回前台/前台定时检查并弹窗；失败静默，不阻塞使用
  const checkAutoUpdate = useCallback(async () => {
    if (updateCheckRunningRef.current) return;
    const now = Date.now();
    if (now - lastUpdateCheckRef.current < 10 * 60 * 1000) return;
    lastUpdateCheckRef.current = now;
    updateCheckRunningRef.current = true;
    try {
      const latest = await apiService.checkAppVersion();
      if (!latest?.version || await wasOtaDismissed(latest.version)) return;
      const currentVersion = Constants.expoConfig?.version || '2.0.0';
      if (!isNewerAppVersion(latest.version, currentVersion)) return;
      if (lastPromptedVersionRef.current === latest.version) return;
      lastPromptedVersionRef.current = latest.version;

      const baseUrl = await apiService.getCurrentBaseUrl();
      const downloadUrl = buildApkDownloadUrl(baseUrl, latest.download_url);
      if (!downloadUrl) return;

      Alert.alert(
        '发现新版本',
        `最新版本: V${latest.version}${latest.file_size_display ? ` (${latest.file_size_display})` : ''}\n\n` +
        (latest.changelog ? `更新说明:\n${latest.changelog}\n\n` : '') +
        '是否立即下载更新？',
        [
          {
            text: '稍后再说', style: 'cancel',
            onPress: () => { void dismissOtaVersion(latest.version || ''); },
          },
          {
            text: '立即下载',
            onPress: () => {
              void downloadAndInstall(downloadUrl, baseUrl).catch(() => {
                // downloadAndInstall 内部已处理所有兜底弹窗
              });
            },
          },
        ],
      );
    } catch {
      // 自动检查失败不影响使用；用户仍可在「关于」里手动检查
    } finally {
      updateCheckRunningRef.current = false;
    }
  }, []);

  useEffect(() => {
    void checkAutoUpdate();
    const subscription = AppState.addEventListener('change', (state) => {
      useImStore.getState().setAppActive(state === 'active');
      if (state === 'active') void checkAutoUpdate();
    });
    const timer = setInterval(() => {
      if (AppState.currentState === 'active') void checkAutoUpdate();
    }, 10 * 60 * 1000);
    return () => {
      subscription.remove();
      clearInterval(timer);
    };
  }, [checkAutoUpdate]);

  return (
    <SafeAreaProvider>
      <NavigationContainer ref={navRef}>
        <AppNavigator />
      </NavigationContainer>
    </SafeAreaProvider>
  );
}

registerRootComponent(App);
