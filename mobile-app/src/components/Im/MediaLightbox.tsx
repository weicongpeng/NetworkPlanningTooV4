/** 聊天媒体灯箱：三页画廊跟随手指滑动切换，图片支持捏合缩放，视频在线/本地播放。 */
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, Image, FlatList, Modal, Animated, PanResponder, ActivityIndicator, Alert,
  TouchableOpacity, TouchableWithoutFeedback, StyleSheet, Dimensions, Easing,
  type NativeSyntheticEvent, type NativeTouchEvent,
} from 'react-native';
import { WebView } from 'react-native-webview';

import { imApi } from '../../services/imApi';
import { peekCachedMediaUri } from '../../services/imAttachment';
import { isVideoAttachment, type ImMessage } from '../../types/im';
import type { ImColors } from './colors';

type TouchEvent = NativeSyntheticEvent<NativeTouchEvent>;
type Touch = { pageX: number; pageY: number };

const MIN_SCALE = 1;
const MAX_SCALE = 5;
const SCREEN_W = Dimensions.get('window').width;
const SWIPE_THRESHOLD = 32;

function distance(a: Touch, b: Touch): number {
  return Math.hypot(a.pageX - b.pageX, a.pageY - b.pageY);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

// 灯箱遮罩在全局 overlayBg 基础上加深一倍，不影响其他弹窗
function deepenOverlay(rgba: string): string {
  const match = /^rgba\(([^)]+)\)$/.exec(rgba.trim());
  if (!match) return rgba;
  const parts = match[1].split(',').map((part) => part.trim());
  const alpha = Number(parts[3] ?? 1);
  if (!Number.isFinite(alpha)) return rgba;
  parts[3] = String(clamp(alpha * 2, 0, 1));
  return `rgba(${parts.join(',')})`;
}

interface Props {
  kind: 'image' | 'video'
  uri: string
  fullUri?: string
  messageId: number
  mediaItems: ImMessage[]
  colors: ImColors
  onClose: () => void
  onSwitch: (message: ImMessage) => void
  onSwitchByOffset: (delta: number) => void
  onDownload: () => void
  onForward: () => void
  onEdit: () => void
}

function videoHtml(uri: string): string {
  const safe = uri.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">`
    + `<style>html,body{margin:0;padding:0;width:100%;height:100%;background:#000;overflow:hidden}`
    + `video{width:100%;height:100%;object-fit:contain;background:#000}</style></head>`
    + `<body><video src="${safe}" controls autoplay playsinline webkit-playsinline preload="auto"></video>`
    + `<script>(function(){var start=null;`
    + `document.addEventListener('touchstart',function(e){`
    + `if(e.touches.length!==1){start=null;return}`
    + `var t=e.touches[0];`
    + `if(t.clientY>window.innerHeight-70){start=null;return}`
    + `start={x:t.clientX,y:t.clientY}},{passive:true});`
    + `document.addEventListener('touchend',function(e){`
    + `if(!start)return;`
    + `var t=e.changedTouches[0];var dx=t.clientX-start.x,dy=t.clientY-start.y;start=null;`
    + `if(Math.abs(dx)>32&&Math.abs(dx)>Math.abs(dy)*1.5&&window.ReactNativeWebView){`
    + `window.ReactNativeWebView.postMessage(JSON.stringify({type:'lightboxSwipe',delta:dx<0?1:-1}))`
    + `}},{passive:true})})();</script></body></html>`;
}

export default function MediaLightbox({
  kind, uri, fullUri, messageId, mediaItems, colors, onClose, onSwitch, onSwitchByOffset, onDownload, onForward, onEdit,
}: Props) {
  const scale = useRef(new Animated.Value(1)).current;
  const translateX = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(0)).current;
  const galleryX = useRef(new Animated.Value(-SCREEN_W)).current;
  const fullOpacity = useRef(new Animated.Value(0)).current;
  const [videoLoading, setVideoLoading] = useState(true);
  const [showGallery, setShowGallery] = useState(false);

  const currentIndex = useMemo(
    () => mediaItems.findIndex((m) => m.id === messageId),
    [mediaItems, messageId],
  );
  const prev = currentIndex > 0 ? mediaItems[currentIndex - 1] : null;
  const next = currentIndex >= 0 && currentIndex < mediaItems.length - 1 ? mediaItems[currentIndex + 1] : null;

  // PanResponder 只在首次渲染创建，必须通过 ref 读取最新回调和边界
  const switchRef = useRef(onSwitchByOffset);
  switchRef.current = onSwitchByOffset;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const boundsRef = useRef({ prev: false, next: false });
  boundsRef.current = { prev: !!prev, next: !!next };
  const slideDir = useRef(0);

  useEffect(() => {
    setVideoLoading(true);
    // 动画已把相邻页滑到居中，三槽重排后直接锚回中点，画面不跳
    galleryX.setValue(-SCREEN_W);
    slideDir.current = 0;
  }, [messageId, galleryX]);

  // 绘制前同步隐藏全图层，避免切换瞬间旧全图残留一帧造成闪烁
  useLayoutEffect(() => {
    fullOpacity.setValue(0);
  }, [messageId, fullUri, fullOpacity]);

  // 松手即刻用缓动把相邻页滑到居中，动画结束才切换数据，消除等待造成的停顿
  const trySwitch = (delta: number): boolean => {
    if (delta > 0 && !boundsRef.current.next) return false;
    if (delta < 0 && !boundsRef.current.prev) return false;
    slideDir.current = delta;
    Animated.timing(galleryX, {
      toValue: -SCREEN_W - delta * SCREEN_W,
      duration: 220,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(() => { switchRef.current(delta); });
    return true;
  };

  const gesture = useRef({
    mode: 0, scale: 1, x: 0, y: 0,
    startScale: 1, startDistance: 0,
    startX: 0, startY: 0, baseX: 0, baseY: 0,
  }).current;

  const reset = () => {
    slideDir.current = 0;
    gesture.scale = 1; gesture.x = 0; gesture.y = 0;
    Animated.parallel([
      Animated.timing(scale, { toValue: 1, duration: 160, useNativeDriver: true }),
      Animated.timing(translateX, { toValue: 0, duration: 160, useNativeDriver: true }),
      Animated.timing(translateY, { toValue: 0, duration: 160, useNativeDriver: true }),
      Animated.timing(galleryX, {
        toValue: -SCREEN_W, duration: 220, easing: Easing.out(Easing.cubic), useNativeDriver: true,
      }),
    ]).start();
  };

  const beginPinch = (touches: Touch[]) => {
    gesture.startDistance = distance(touches[0], touches[1]);
    gesture.startScale = gesture.scale;
    gesture.mode = 2;
  };

  const beginPan = (touches: Touch[]) => {
    gesture.startX = touches[0].pageX;
    gesture.startY = touches[0].pageY;
    gesture.baseX = gesture.x;
    gesture.baseY = gesture.y;
    gesture.mode = 1;
  };

  const pan = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (event: TouchEvent) => {
      // 打断上一次未完成的切换动画，避免动画与手势同时改 galleryX 造成抖动
      galleryX.stopAnimation();
      const touches = event.nativeEvent.touches as unknown as Touch[];
      if (touches.length >= 2) beginPinch(touches);
      else if (touches.length === 1) beginPan(touches);
    },
    onPanResponderMove: (event: TouchEvent) => {
      const touches = event.nativeEvent.touches as unknown as Touch[];
      if (touches.length >= 2) {
        if (gesture.mode < 2 || gesture.startDistance <= 0) beginPinch(touches);
        const next = clamp(
          gesture.startScale * distance(touches[0], touches[1]) / gesture.startDistance,
          MIN_SCALE, MAX_SCALE,
        );
        gesture.scale = next;
        scale.setValue(next);
        if (next <= MIN_SCALE) {
          gesture.x = 0; gesture.y = 0;
          translateX.setValue(0); translateY.setValue(0);
        }
        return;
      }
      if (touches.length !== 1) return;
      if (gesture.scale <= MIN_SCALE) {
        // 双指缩放后松开一指时重新锚定，避免按旧起点跳变
        if (gesture.mode !== 1) beginPan(touches);
        // 未放大时整条画廊跟随手指，左右页同时进入视野
        const min = boundsRef.current.next ? -2 * SCREEN_W : -SCREEN_W;
        const max = boundsRef.current.prev ? 0 : -SCREEN_W;
        galleryX.setValue(clamp(-SCREEN_W + (touches[0].pageX - gesture.startX), min, max));
      } else {
        if (gesture.mode > 1) beginPan(touches);
        gesture.x = gesture.baseX + (touches[0].pageX - gesture.startX);
        gesture.y = gesture.baseY + (touches[0].pageY - gesture.startY);
        translateX.setValue(gesture.x);
        translateY.setValue(gesture.y);
      }
    },
    onPanResponderRelease: (event: TouchEvent, state: { dx: number; dy: number }) => {
      // 多指手势中抬起一根手指时不当作手势结束，继续交给剩余手指平移/缩放
      if ((event.nativeEvent.touches as unknown as Touch[]).length > 0) return;
      const wasPinch = gesture.mode === 2 || gesture.startDistance > 0;
      const singleTap = !wasPinch && gesture.mode === 1
        && Math.abs(state.dx) < 10 && Math.abs(state.dy) < 10;
      const horizontalSwipe = !wasPinch && gesture.mode === 1 && gesture.scale <= MIN_SCALE
        && Math.abs(state.dx) > SWIPE_THRESHOLD && Math.abs(state.dx) > Math.abs(state.dy) * 1.5;
      if (singleTap) closeRef.current();
      else if (horizontalSwipe && trySwitch(state.dx < 0 ? 1 : -1)) {
        // 缓动动画接管，结束后再切换消息
      } else if (!wasPinch && gesture.scale <= MIN_SCALE) reset();
      // 捏合结束后保留当前缩放与位移，只有再次捏回最小时才复位
      gesture.mode = 0;
      gesture.startDistance = 0;
    },
    onPanResponderTerminate: () => {
      if (gesture.scale <= MIN_SCALE) reset();
      gesture.mode = 0;
      gesture.startDistance = 0;
    },
    onPanResponderTerminationRequest: () => false,
  })).current;

  const overlayBg = deepenOverlay(colors.overlayBg);

  const renderSide = (message: ImMessage) => {
    const video = isVideoAttachment(message.attachment);
    // 相邻页在拖动中频繁进入视野，只用轻量缩略图，避免全图解码造成掉帧闪烁
    const cached = message.attachment ? peekCachedMediaUri(message.attachment.id, 'thumb') : null;
    const url = cached || (message.attachment ? imApi.peekSignedUrl(message.attachment.id, true) : null);
    if (!video && url) {
      return <Image source={{ uri: url }} style={styles.image} resizeMode="contain" fadeDuration={0} />;
    }
    return (
      <View style={[styles.sidePlaceholder, { backgroundColor: colors.card }]}>
        <Text style={{ color: colors.textMuted, fontSize: 28 }}>{video ? '▶' : '▧'}</Text>
      </View>
    );
  };

  const actions = [
    {
      key: 'edit', label: '编辑', icon: '✎', disabled: false,
      onPress: () => {
        if (kind === 'video') {
          Alert.alert('提示', '当前仅支持图片标注，视频请先下载后再编辑');
          return;
        }
        onEdit();
      },
    },
    { key: 'download', label: '下载', icon: '↓', disabled: false, onPress: onDownload },
    { key: 'forward', label: '转发', icon: '↗', disabled: false, onPress: onForward },
    { key: 'gallery', label: '查看', icon: '▦', disabled: false, onPress: () => setShowGallery(true) },
  ];

  return (
    <View style={[styles.container, { backgroundColor: overlayBg }]}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.blank} />
      </TouchableWithoutFeedback>

      <View style={styles.mediaArea}>
        <Animated.View
          style={[styles.galleryTrack, { transform: [{ translateX: galleryX }] }]}
          {...pan.panHandlers}
        >
          <View style={styles.galleryPage}>{prev ? renderSide(prev) : null}</View>
          <View style={styles.galleryPage}>
            {kind === 'image' ? (
              <View style={styles.mediaInner}>
                <Animated.Image
                  source={{ uri }}
                  style={[styles.image, { transform: [{ translateX }, { translateY }, { scale }] }]}
                  resizeMode="contain"
                  fadeDuration={0}
                />
                {!!fullUri && fullUri !== uri && (
                  <Animated.Image
                    source={{ uri: fullUri }}
                    style={[
                      styles.image, styles.fullImage,
                      { transform: [{ translateX }, { translateY }, { scale }], opacity: fullOpacity },
                    ]}
                    resizeMode="contain"
                    fadeDuration={0}
                    onLoadEnd={() => {
                      Animated.timing(fullOpacity, { toValue: 1, duration: 150, useNativeDriver: true }).start();
                    }}
                  />
                )}
              </View>
            ) : (
              <View style={styles.mediaInner}>
                <WebView
                  source={{ html: videoHtml(uri) }}
                  style={styles.video}
                  allowsInlineMediaPlayback
                  allowsFullscreenVideo
                  mediaPlaybackRequiresUserAction={false}
                  javaScriptEnabled
                  domStorageEnabled
                  mixedContentMode="always"
                  onLoadEnd={() => setVideoLoading(false)}
                  onMessage={(event) => {
                    try {
                      const data = JSON.parse(event.nativeEvent.data);
                      if (data?.type === 'lightboxSwipe' && typeof data.delta === 'number') {
                        trySwitch(data.delta);
                      }
                    } catch (error) {
                      console.warn('[MediaLightbox] invalid web message', error);
                    }
                  }}
                />
                {videoLoading && (
                  <View style={styles.loading}>
                    <ActivityIndicator color="#FFFFFF" size="large" />
                  </View>
                )}
              </View>
            )}
          </View>
          <View style={styles.galleryPage}>{next ? renderSide(next) : null}</View>
        </Animated.View>
      </View>

      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.blank} />
      </TouchableWithoutFeedback>

      <View style={[styles.toolbar, { backgroundColor: colors.card, borderTopColor: colors.cardBorder }]}>
        {actions.map((action) => (
          <TouchableOpacity
            key={action.key}
            style={styles.action}
            onPress={action.onPress}
            disabled={action.disabled}
            activeOpacity={0.7}
          >
            <Text style={[styles.actionIcon, { color: action.disabled ? colors.textMuted : colors.textPrimary }]}>
              {action.icon}
            </Text>
            <Text style={[styles.actionLabel, { color: action.disabled ? colors.textMuted : colors.textPrimary }]}>
              {action.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <Modal visible={showGallery} transparent animationType="fade" onRequestClose={() => setShowGallery(false)}>
        <TouchableWithoutFeedback onPress={() => setShowGallery(false)}>
          <View style={[styles.galleryOverlay, { backgroundColor: overlayBg }]}>
            <TouchableWithoutFeedback onPress={() => {}}>
              <View style={[styles.galleryPanel, { backgroundColor: colors.card }]}>
                <Text style={[styles.galleryTitle, { color: colors.textPrimary }]}>
                  全部图片 / 视频（{mediaItems.length}）
                </Text>
                <FlatList
                  data={mediaItems}
                  numColumns={4}
                  keyExtractor={(item) => String(item.id)}
                  renderItem={({ item }) => {
                    const video = isVideoAttachment(item.attachment);
                    const url = item.attachment
                      ? (peekCachedMediaUri(item.attachment.id, 'thumb') || imApi.peekSignedUrl(item.attachment.id, true))
                      : null;
                    return (
                      <TouchableOpacity
                        style={styles.thumbCell}
                        onPress={() => { setShowGallery(false); onSwitch(item); }}
                      >
                        {video || !url ? (
                          <View style={[styles.thumb, { backgroundColor: colors.inputBg }]}>
                            <Text style={{ color: colors.textMuted, fontSize: 20 }}>{video ? '▶' : '▧'}</Text>
                          </View>
                        ) : (
                          <Image source={{ uri: url }} style={styles.thumb} resizeMode="cover" />
                        )}
                      </TouchableOpacity>
                    );
                  }}
                />
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  blank: { flex: 1 },
  mediaArea: { height: '62%', overflow: 'hidden' },
  galleryTrack: { flexDirection: 'row', width: SCREEN_W * 3, height: '100%' },
  galleryPage: { width: SCREEN_W, height: '100%', alignItems: 'center', justifyContent: 'center' },
  mediaInner: { width: '100%', height: '100%' },
  image: { width: '100%', height: '100%' },
  fullImage: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 },
  sidePlaceholder: { width: 72, height: 72, borderRadius: 36, alignItems: 'center', justifyContent: 'center' },
  video: { flex: 1, backgroundColor: '#000000' },
  loading: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  toolbar: { flexDirection: 'row', borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: 10 },
  action: { flex: 1, alignItems: 'center', paddingVertical: 4 },
  actionIcon: { fontSize: 22, lineHeight: 26 },
  actionLabel: { fontSize: 12, marginTop: 3 },
  galleryOverlay: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  galleryPanel: { width: '92%', maxHeight: '72%', borderRadius: 12, padding: 12 },
  galleryTitle: { fontSize: 14, fontWeight: '600', marginBottom: 10 },
  thumbCell: { width: '25%', padding: 3 },
  thumb: { width: '100%', aspectRatio: 1, borderRadius: 6, alignItems: 'center', justifyContent: 'center' },
});
