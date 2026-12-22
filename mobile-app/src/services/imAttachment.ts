/** IM 附件：拍照/相册/文件选择、分片上传、图片直链与 Bearer 回退下载。 */
import * as FileSystem from 'expo-file-system';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';

import { imApi } from './imApi';
import { getToken } from './auth';
import type { ImAttachmentBrief, ImMessageKind, PendingAttachment } from '../types/im';

/**
 * expo-image-picker 是新增的原生模块：旧 APK 里没有编译进 ExponentImagePicker，
 * 顶层 import 会让整个 App 启动崩溃。这里改成可失败加载，缺模块时拍照给出提示、
 * 相册降级到已存在的文档选择器，重新出包后自动恢复完整能力。
 */
type ImagePickerModule = typeof import('expo-image-picker');
let ImagePicker: ImagePickerModule | null = null;
try {
  ImagePicker = require('expo-image-picker') as ImagePickerModule;
} catch {
  ImagePicker = null;
}

/** expo-clipboard 同理：旧 APK 未编入原生模块时惰性降级，避免启动即崩溃。 */
type ClipboardModule = typeof import('expo-clipboard');
let ExpoClipboard: ClipboardModule | null = null;
try {
  ExpoClipboard = require('expo-clipboard') as ClipboardModule;
} catch {
  ExpoClipboard = null;
}
export function getExpoClipboard(): ClipboardModule | null {
  return ExpoClipboard;
}

const CHUNK_SIZE = 2 * 1024 * 1024;
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  pdf: 'application/pdf', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel', csv: 'text/csv', doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain', zip: 'application/zip',
};

export function newClientMsgId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function mimeOf(name: string, fallback?: string | null): string {
  if (fallback) return fallback;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

async function infoOf(uri: string): Promise<number> {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && typeof info.size === 'number' ? info.size : 0;
}

/** 把剪贴板/粘贴得到的本地或 content:// URI 复制成可上传的待发送附件。 */
export async function attachmentFromUri(uri: string, name: string): Promise<PendingAttachment> {
  const target = `${FileSystem.cacheDirectory}im/pasted-${Date.now()}-${name}`;
  await FileSystem.makeDirectoryAsync(`${FileSystem.cacheDirectory}im/`, { intermediates: true });
  const source = uri.trim();
  if (/^https?:\/\//i.test(source)) {
    await FileSystem.downloadAsync(source, target);
  } else {
    await FileSystem.copyAsync({ from: source, to: target });
  }
  return { uri: target, name, mime: mimeOf(name), size: await infoOf(target) };
}

/** 把剪贴板图片 data URL 落成可上传的附件。 */
export async function attachmentFromBase64(dataUrl: string, name: string): Promise<PendingAttachment> {
  const target = `${FileSystem.cacheDirectory}im/pasted-${Date.now()}-${name}`;
  await FileSystem.makeDirectoryAsync(`${FileSystem.cacheDirectory}im/`, { intermediates: true });
  const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : dataUrl;
  await FileSystem.writeAsStringAsync(target, base64, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return { uri: target, name, mime: mimeOf(name), size: await infoOf(target) };
}

/** 旧版本复制到剪贴板的纯文件名（如 edited-*.jpg），尝试还原本地缓存文件。 */
export async function attachmentFromLocalName(name: string): Promise<PendingAttachment | null> {
  const safe = name.split(/[/\\]/).pop() || '';
  if (!/^[\w.-]+\.(png|jpe?g|gif|webp|mp4|mov|m4v|webm|3gp)$/i.test(safe)) return null;
  const uri = `${FileSystem.cacheDirectory}im/${safe}`;
  const size = await infoOf(uri);
  if (!size) return null;
  return { uri, name: safe, mime: mimeOf(safe), size };
}

/** 复制聊天图片/视频时写入剪贴板的可解析引用，粘贴时再转成附件。 */
export async function clipboardRefForAttachment(
  attachment: ImAttachmentBrief,
  kind: ImMessageKind,
): Promise<string> {
  const uri = kind === 'image'
    ? await resolveImageUri(attachment.id, false)
    : await resolveVideoUri(attachment.id);
  if (!uri) return attachment.original_name;
  return JSON.stringify({ nptAttachment: { id: attachment.id, name: attachment.original_name, uri } });
}

/** 拍照：拒绝权限时返回 null，由 UI 提示用户改用相册。 */
export async function pickFromCamera(square = false): Promise<PendingAttachment | null> {
  if (!ImagePicker) {
    throw new Error('当前安装包未包含相机模块，请重新安装新版 APK；也可先用「件」从文件里选图片');
  }
  const permission = await ImagePicker.requestCameraPermissionsAsync();
  if (!permission.granted) throw new Error('未获得相机权限，请在系统设置中开启');
  const result = await ImagePicker.launchCameraAsync({
    quality: square ? 0.5 : 0.6,
    allowsEditing: square,
    ...(square ? { aspect: [1, 1] as [number, number] } : {}),
  });
  if (result.canceled || !result.assets?.[0]) return null;
  const asset = result.assets[0];
  const name = asset.fileName || `photo-${Date.now()}.jpg`;
  return {
    uri: asset.uri, name,
    mime: mimeOf(name, asset.mimeType),
    size: typeof asset.fileSize === 'number' ? asset.fileSize : await infoOf(asset.uri),
  };
}

export async function pickFromLibrary(square = false): Promise<PendingAttachment | null> {
  if (!ImagePicker) return pickFromFile();
  const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) throw new Error('未获得相册权限，请在系统设置中开启');
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    quality: square ? 0.5 : 0.6,
    allowsEditing: square,
    ...(square ? { aspect: [1, 1] as [number, number] } : {}),
  });
  if (result.canceled || !result.assets?.[0]) return null;
  const asset = result.assets[0];
  const name = asset.fileName || `image-${Date.now()}.jpg`;
  return {
    uri: asset.uri, name,
    mime: mimeOf(name, asset.mimeType),
    size: typeof asset.fileSize === 'number' ? asset.fileSize : await infoOf(asset.uri),
  };
}

export async function pickFromFile(): Promise<PendingAttachment | null> {
  const result = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
  if (result.canceled) return null;
  const asset = (result as any).assets?.[0] || (result as any);
  if (!asset?.uri) return null;
  const name = asset.name || `file-${Date.now()}`;
  return {
    uri: asset.uri, name,
    mime: mimeOf(name, asset.mimeType),
    size: typeof asset.size === 'number' ? asset.size : await infoOf(asset.uri),
  };
}

/** 三步分片上传；取消时清掉服务端临时分片。 */
export async function uploadAttachment(
  conversationId: number,
  attachment: PendingAttachment,
  onProgress?: (percent: number) => void,
  isCancelled?: () => boolean,
): Promise<ImAttachmentBrief> {
  const size = await infoOf(attachment.uri) || attachment.size;
  if (!size) throw new Error('文件为空或无法读取');
  const started = await imApi.attachmentStart(conversationId, attachment.name, attachment.mime, size);
  const chunkSize = started.chunk_size > 0 ? started.chunk_size : CHUNK_SIZE;
  const uploadId = started.upload_id;
  const total = started.total_chunks;
  try {
    // 后端 write_chunk 带锁按 offset 写入、分片顺序无关；提高并发摊薄公网 RTT 与弱网等待
    const concurrency = Math.min(6, total);
    let nextIndex = 0;
    let done = 0;
    const worker = async () => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= total) return;
        if (isCancelled?.()) throw new Error('上传已取消');
        const position = index * chunkSize;
        const length = Math.min(chunkSize, size - position);
        const dataB64 = await FileSystem.readAsStringAsync(attachment.uri, {
          encoding: FileSystem.EncodingType.Base64, position, length,
        });
        await imApi.attachmentChunk(uploadId, index, dataB64);
        done += 1;
        onProgress?.(Math.round((done / total) * 100));
      }
    };
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return await imApi.attachmentComplete(uploadId);
  } catch (error) {
    if (isCancelled?.()) await imApi.attachmentCancel(uploadId);
    throw error;
  }
}

const imageCacheDir = `${FileSystem.cacheDirectory}im/`;
type MediaVariant = 'thumb' | 'full' | 'video';

/** 本次启动已落盘的媒体，供画廊相邻页同步命中，不必等签名请求。 */
const localMedia = new Map<string, string>();
/** 同一附件的并发解析合并为一次下载，避免多个组件抢同一个临时文件。 */
const pendingMedia = new Map<string, Promise<string>>();
let pendingCacheClear: Promise<void> | null = null;
const variantKey = (id: number, variant: MediaVariant) => `${id}-${variant}`;

export function peekCachedMediaUri(attachmentId: number, variant: MediaVariant): string | null {
  return localMedia.get(variantKey(attachmentId, variant)) ?? null;
}

async function ensureCacheDir(): Promise<void> {
  const info = await FileSystem.getInfoAsync(imageCacheDir);
  if (!info.exists) await FileSystem.makeDirectoryAsync(imageCacheDir, { intermediates: true });
}

async function downloadMedia(attachmentId: number, thumb: boolean, temp: string): Promise<void> {
  const signed = await imApi.signedImageUrl(attachmentId, thumb);
  if (signed) {
    await FileSystem.downloadAsync(signed, temp);
    return;
  }
  const token = await getToken();
  const url = await imApi.attachmentDownloadPath(attachmentId, thumb);
  await FileSystem.downloadAsync(url, temp, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
}

async function commitMediaCache(key: string, target: string, temp: string): Promise<string> {
  const settled = await FileSystem.getInfoAsync(target);
  if (settled.exists && settled.size > 0) {
    localMedia.set(key, target);
    return target;
  }
  await ensureCacheDir();
  if (settled.exists) await FileSystem.deleteAsync(target, { idempotent: true });
  await FileSystem.moveAsync({ from: temp, to: target });
  localMedia.set(key, target);
  return target;
}

async function downloadMediaToCache(
  attachmentId: number,
  variant: MediaVariant,
  thumb: boolean,
  target: string,
): Promise<string> {
  const key = variantKey(attachmentId, variant);
  const hit = localMedia.get(key);
  if (hit) {
    const info = await FileSystem.getInfoAsync(hit);
    if (info.exists && info.size > 0) return hit;
    localMedia.delete(key);
  }
  const cached = await FileSystem.getInfoAsync(target);
  // 有文件但为空说明上次下载中断，先清掉再重下，避免坏缓存被当成有效图片
  if (cached.exists && cached.size > 0) {
    localMedia.set(key, target);
    return target;
  }
  if (cached.exists) await FileSystem.deleteAsync(target, { idempotent: true });

  await ensureCacheDir();
  const temp = `${target}.${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await downloadMedia(attachmentId, thumb, temp);
    return await commitMediaCache(key, target, temp);
  } finally {
    await FileSystem.deleteAsync(temp, { idempotent: true });
  }
}

async function cachedOrDownload(
  attachmentId: number,
  variant: MediaVariant,
  thumb: boolean,
  target: string,
): Promise<string> {
  if (pendingCacheClear) await pendingCacheClear;
  const key = variantKey(attachmentId, variant);
  const pending = pendingMedia.get(key);
  if (pending) return pending;
  const task = downloadMediaToCache(attachmentId, variant, thumb, target).finally(() => {
    pendingMedia.delete(key);
  });
  pendingMedia.set(key, task);
  return task;
}

/** 图片缩略图/全图都落本地；打开过的图再次浏览直接读手机文件。 */
export async function resolveImageUri(attachmentId: number, thumb: boolean): Promise<string> {
  await ensureCacheDir();
  const variant = thumb ? 'thumb' : 'full';
  return cachedOrDownload(attachmentId, variant, thumb, `${imageCacheDir}${attachmentId}-${variant}`);
}

/** 发送成功后把本地图片直接落入缓存，让本端气泡立即显示，不必重新下载。 */
export async function seedImageCache(attachmentId: number, localUri: string): Promise<void> {
  await ensureCacheDir();
  const full = `${imageCacheDir}${attachmentId}-full`;
  try {
    await FileSystem.copyAsync({ from: localUri, to: full });
    localMedia.set(variantKey(attachmentId, 'full'), full);
    // 气泡先请求缩略图：让原图先命中缩略图 key，后台拿到真缩略图后会覆盖
    localMedia.set(variantKey(attachmentId, 'thumb'), full);
  } catch (e) {
    // content:// 权限失效等情况忽略，回到正常的网络下载链路
    console.warn('[imAttachment] seedImageCache failed', attachmentId, e);
  }
}

/** 视频首次用签名直链边下边播，同时后台落盘；再次打开直接读本地文件。 */
export function resolveVideoUri(attachmentId: number): Promise<string> {
  const hit = peekCachedMediaUri(attachmentId, 'video');
  if (hit) return Promise.resolve(hit);
  void cacheVideo(attachmentId);
  return imApi.signedImageUrl(attachmentId, true).then((signed) => signed || '');
}

async function cacheVideo(attachmentId: number): Promise<void> {
  try {
    await ensureCacheDir();
    await cachedOrDownload(attachmentId, 'video', false, `${imageCacheDir}${attachmentId}-video.mp4`);
  } catch (e) {
    console.warn('[imAttachment] cacheVideo failed', attachmentId, e);
  }
}

/** 媒体缓存占用（含缩略图、全图和视频）。 */
export async function getMediaCacheSize(): Promise<number> {
  await ensureCacheDir();
  const files = await FileSystem.readDirectoryAsync(imageCacheDir);
  let total = 0;
  for (const file of files) {
    const info = await FileSystem.getInfoAsync(`${imageCacheDir}${file}`);
    if (info.exists && info.size) total += info.size;
  }
  return total;
}

/** 撤回消息后按附件 id 销毁媒体缓存（缩略图/全图/视频文件 + 内存映射）。 */
export async function removeMediaCache(attachmentId: number): Promise<void> {
  if (pendingCacheClear) await pendingCacheClear;
  const variants: MediaVariant[] = ['thumb', 'full', 'video'];
  // 正在下载的解析任务先等它结束，避免删完又被写回
  const inFlight = variants
    .map((variant) => pendingMedia.get(variantKey(attachmentId, variant)))
    .filter((p): p is Promise<string> => !!p);
  await Promise.allSettled(inFlight);
  const files = [
    `${imageCacheDir}${attachmentId}-thumb`,
    `${imageCacheDir}${attachmentId}-full`,
    `${imageCacheDir}${attachmentId}-video.mp4`,
  ];
  await Promise.all(files.map((file) => FileSystem.deleteAsync(file, { idempotent: true })));
  variants.forEach((variant) => localMedia.delete(variantKey(attachmentId, variant)));
}

export async function clearMediaCache(): Promise<void> {
  if (pendingCacheClear) {
    await pendingCacheClear;
    return;
  }
  const task = (async () => {
    await Promise.allSettled([...pendingMedia.values()]);
    await FileSystem.deleteAsync(imageCacheDir, { idempotent: true });
    localMedia.clear();
  })();
  pendingCacheClear = task;
  try {
    await task;
  } finally {
    pendingCacheClear = null;
  }
}

export async function downloadAndShare(attachmentId: number, filename: string): Promise<void> {
  await ensureCacheDir();
  const target = `${imageCacheDir}${Date.now()}-${filename.replace(/[^\w.\-]/g, '_')}`;
  const token = await getToken();
  const url = await imApi.attachmentDownloadPath(attachmentId, false);
  await FileSystem.downloadAsync(url, target, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!(await Sharing.isAvailableAsync())) throw new Error('当前设备不支持分享文件');
  await Sharing.shareAsync(target, { dialogTitle: filename });
}

/** 后端 normalize_avatar 只接受 png/jpeg/webp/gif 的 data URL，且不超过 256KB。 */
export const AVATAR_MAX_BYTES = 256 * 1024;
const AVATAR_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif',
};

function normalizedAvatarMime(mime: string, name: string): string {
  const normalized = mime.toLowerCase() === 'image/jpg' ? 'image/jpeg' : mime.toLowerCase();
  if (Object.values(AVATAR_MIME_BY_EXT).includes(normalized)) return normalized;
  const ext = name.split('.').pop()?.toLowerCase() || '';
  const fallback = AVATAR_MIME_BY_EXT[ext];
  if (!fallback) throw new Error('头像仅支持 PNG / JPG / WEBP / GIF 图片');
  return fallback;
}

export interface AvatarImageData {
  mime: string
  base64: string
  bytes: number
}

/** 读取头像原始内容；超大图片交给 AvatarCompressor 自动压缩，不再直接拦截。 */
export async function readAvatarData(attachment: PendingAttachment): Promise<AvatarImageData> {
  const mime = normalizedAvatarMime(attachment.mime, attachment.name);
  const base64 = await FileSystem.readAsStringAsync(attachment.uri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  return { mime, base64, bytes: Math.floor(base64.length * 3 / 4) };
}
