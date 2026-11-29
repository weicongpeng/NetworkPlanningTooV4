/** IM 新消息提醒：系统通知推送 + 与桌面端一致的「叮咚」提示音。 */
import { Platform } from 'react-native';
import type { Audio as AvAudio } from 'expo-av';

/**
 * expo-notifications / expo-av 含原生模块：旧 APK 通过 OTA 拿到新 JS 时顶层 import 会直接崩溃，
 * 这里用可失败加载降级——老包里提醒静默失效，重新出包后自动生效。
 */
type NotificationsModule = typeof import('expo-notifications');
type AvModule = typeof import('expo-av');
type Subscription = { remove: () => void };

let Notifications: NotificationsModule | null = null;
let Audio: AvModule['Audio'] | null = null;
try {
  Notifications = require('expo-notifications') as NotificationsModule;
  Audio = (require('expo-av') as AvModule).Audio;
} catch (error) {
  console.warn('[imNotification] native modules unavailable, reminders disabled', error);
}

if (Notifications) {
  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowAlert: true,
      shouldPlaySound: false,
      shouldSetBadge: true,
    }),
  });
}

const CHANNEL_ID = 'im_messages';
let channelReady: Promise<void> | null = null;
let sound: AvAudio.Sound | null = null;
let lastSoundAt = 0;

function ensureChannel(): Promise<void> {
  if (!channelReady) {
    channelReady = (async () => {
      if (Platform.OS !== 'android' || !Notifications) return;
      await Notifications.setNotificationChannelAsync(CHANNEL_ID, {
        name: '新消息',
        importance: Notifications.AndroidImportance.HIGH,
        sound: 'default',
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#007AFF',
      });
    })();
  }
  return channelReady;
}

/** 应用启动时申请通知权限；用户拒绝时静默降级，不影响消息接收。 */
export async function requestNotificationPermission(): Promise<boolean> {
  if (!Notifications) return false;
  try {
    await ensureChannel();
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) return true;
    const next = await Notifications.requestPermissionsAsync();
    return next.granted;
  } catch (error) {
    console.warn('[imNotification] permission failed', error);
    return false;
  }
}

/** 非当前会话的新消息推送系统通知；点击通知由调用方跳转对应会话。 */
export async function presentMessageNotification(title: string, body: string, conversationId: number): Promise<void> {
  if (!Notifications) return;
  try {
    await ensureChannel();
    await Notifications.scheduleNotificationAsync({
      content: {
        title,
        body,
        sound: 'default',
        data: { conversationId, type: 'im_message' },
      },
      trigger: Platform.OS === 'android'
        ? ({ channelId: CHANNEL_ID } as any)
        : null,
    });
  } catch (error) {
    console.warn('[imNotification] present failed', error);
  }
}

export function addNotificationResponseListener(
  handler: (conversationId: number) => void,
): Subscription {
  if (!Notifications) return { remove: () => {} };
  return Notifications.addNotificationResponseReceivedListener((response) => {
    const id = response.notification.request.content.data?.conversationId;
    if (typeof id === 'number') handler(id);
  });
}

/**
 * 1046Hz→784Hz 双音「叮咚」：与桌面端 messageSound 一致。
 * 用 expo-av 播放运行时合成的短 WAV，避免额外音频文件；连续消息 1.2 秒内只响一次。
 */
export async function playMessageSound(): Promise<void> {
  if (!Audio) return;
  const now = Date.now();
  if (now - lastSoundAt < 1200) return;
  lastSoundAt = now;
  try {
    if (!sound) {
      const audioBase64 = buildChimeWav();
      const { sound: created } = await Audio.Sound.createAsync(
        { uri: `data:audio/wav;base64,${audioBase64}` },
        { shouldPlay: false },
      );
      sound = created;
    }
    await sound.replayAsync();
  } catch (error) {
    console.warn('[imNotification] sound failed', error);
  }
}

/** 生成 1046.5Hz + 784Hz 双音的 16-bit PCM WAV（44.1kHz，单声道）。 */
function buildChimeWav(): string {
  const rate = 44100;
  const firstDuration = 0.16;
  const secondDuration = 0.22;
  const total = Math.floor(rate * (firstDuration + secondDuration));
  const bytes = new Uint8Array(44 + total * 2);
  const view = new DataView(bytes.buffer);
  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + total * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, total * 2, true);
  const firstCount = Math.floor(rate * firstDuration);
  for (let i = 0; i < total; i += 1) {
    const firstHalf = i < firstCount;
    const freq = firstHalf ? 1046.5 : 784;
    const localTime = firstHalf ? i : i - firstCount;
    const duration = firstHalf ? firstDuration : secondDuration;
    const envelope = Math.exp(-3 * localTime / duration);
    const sample = Math.sin(2 * Math.PI * freq * localTime / rate) * envelope * 0.35;
    view.setInt16(44 + i * 2, Math.max(-32767, Math.min(32767, sample * 32767)), true);
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}
