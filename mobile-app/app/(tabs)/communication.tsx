/** 通讯：消息 / 通讯录 两栏，默认展示消息；两栏可左右滑动切换。 */
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Animated, Easing, PanResponder, View, Text, TouchableOpacity, StyleSheet, useWindowDimensions,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import MessagesScreen from './messages';
import ContactsScreen from './contacts';
import { useMapStore } from '../../src/store/mapStore';
import { useImStore } from '../../src/store/imStore';

type Channel = 'messages' | 'contacts';

const SWIPE_START_DISTANCE = 4;
const SWIPE_COMMIT_DISTANCE = 8;
const SWIPE_DIRECTION_RATIO = 1;
const SWIPE_DURATION = 140;

// 横向位移大于纵向即可接管；保留极小距离避免点击误触
function isHorizontalSwipe(dx: number, dy: number, minDistance: number) {
  return Math.abs(dx) > minDistance && Math.abs(dx) > Math.abs(dy) * SWIPE_DIRECTION_RATIO;
}

function getSwipeTarget(channel: Channel, dx: number): Channel | null {
  if (dx < 0 && channel === 'messages') return 'contacts';
  if (dx > 0 && channel === 'contacts') return 'messages';
  return null;
}

function useChannelSwipe(channel: Channel, onChange: (next: Channel) => void) {
  const translateX = useRef(new Animated.Value(0)).current;
  const channelRef = useRef(channel);
  const { width } = useWindowDimensions();
  channelRef.current = channel;

  useLayoutEffect(() => {
    translateX.stopAnimation();
    translateX.setValue(0);
  }, [channel, translateX]);

  const settle = useCallback(() => {
    Animated.spring(translateX, { toValue: 0, useNativeDriver: true }).start();
  }, [translateX]);

  const pan = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponderCapture: (_, state) => (
      isHorizontalSwipe(state.dx, state.dy, SWIPE_START_DISTANCE)
    ),
    onMoveShouldSetPanResponder: (_, state) => (
      isHorizontalSwipe(state.dx, state.dy, SWIPE_START_DISTANCE)
    ),
    onPanResponderGrant: () => {
      translateX.stopAnimation();
      translateX.setValue(0);
    },
    onPanResponderMove: (_, state) => {
      const target = getSwipeTarget(channelRef.current, state.dx);
      translateX.setValue(target ? state.dx : state.dx * 0.2);
    },
    onPanResponderRelease: (_, state) => {
      const target = getSwipeTarget(channelRef.current, state.dx);
      if (!target || !isHorizontalSwipe(state.dx, state.dy, SWIPE_COMMIT_DISTANCE)) {
        settle();
        return;
      }
      const offset = state.dx < 0 ? -width : width;
      Animated.timing(translateX, {
        toValue: offset,
        duration: SWIPE_DURATION,
        easing: Easing.out(Easing.cubic),
        useNativeDriver: true,
      }).start(() => {
        translateX.setValue(offset);
        onChange(target);
      });
    },
    onPanResponderTerminate: settle,
    onPanResponderTerminationRequest: (_, state) => (
      !isHorizontalSwipe(state.dx, state.dy, SWIPE_START_DISTANCE)
    ),
  }), [onChange, settle, translateX, width]);

  return { panHandlers: pan.panHandlers, translateX };
}

export default function CommunicationScreen() {
  const [channel, setChannel] = useState<Channel>('messages');
  const { panHandlers, translateX } = useChannelSwipe(channel, setChannel);
  const insets = useSafeAreaInsets();
  const darkMode = useMapStore((s) => s.darkMode);
  const unread = useImStore((s) => s.conversations.reduce(
    (sum, conv) => sum + (conv.muted ? 0 : (conv.unread || 0)), 0,
  ));
  const colors = darkMode
    ? { bg: '#2B2B2F', card: '#36363A', text: '#E8E6E3', muted: '#8A8880', accent: '#7EB6F6', badge: '#F07070' }
    : { bg: '#f5f5f5', card: '#FFFFFF', text: '#1A1A1A', muted: '#999999', accent: '#007AFF', badge: '#FF3B30' };

  return (
    <View style={[styles.container, { paddingTop: insets.top, backgroundColor: colors.bg }]}>
      <StatusBar style={darkMode ? 'light' : 'dark'} />
      <View style={[styles.switcher, { backgroundColor: colors.card }]}>
        {([
          { key: 'messages', label: '消息' },
          { key: 'contacts', label: '通讯录' },
        ] as Array<{ key: Channel; label: string }>).map((item) => (
          <TouchableOpacity
            key={item.key}
            style={[styles.switchItem, channel === item.key && { borderBottomColor: colors.accent }]}
            onPress={() => setChannel(item.key)}
            activeOpacity={0.7}
          >
            <Text style={[styles.switchLabel, { color: channel === item.key ? colors.accent : colors.muted }]}>
              {item.label}
              {item.key === 'messages' && unread > 0 ? ` · ${unread > 99 ? '99+' : unread}` : ''}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      <View style={styles.content}>
        <Animated.View style={[styles.pager, { transform: [{ translateX }] }]} {...panHandlers}>
          {channel === 'messages' ? <MessagesScreen embedded /> : <ContactsScreen embedded />}
        </Animated.View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  switcher: { flexDirection: 'row', borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E5E5E5' },
  switchItem: { flex: 1, alignItems: 'center', paddingVertical: 12, borderBottomWidth: 2, borderBottomColor: 'transparent' },
  switchLabel: { fontSize: 15, fontWeight: '600' },
  content: { flex: 1, overflow: 'hidden' },
  pager: { flex: 1 },
});
