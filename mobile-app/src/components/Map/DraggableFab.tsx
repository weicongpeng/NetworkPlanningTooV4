import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { Animated, PanResponder, StyleSheet, View } from 'react-native';

const DEFAULT_SIZE = 40;
const DRAG_MARGIN = 8;
const TAP_SLOP = 6;
const AUTO_SNAP_MS = 8000;
const SNAP_HANDLE = 6;

type Position = { x: number; y: number };
type Bounds = { width: number; height: number };

type Props = {
  initialPosition: Position;
  bounds: Bounds;
  onPress: (point: Position) => void;
  accessibilityLabel: string;
  backgroundColor: string;
  borderColor: string;
  children: React.ReactNode;
  width?: number;
  height?: number;
  borderRadius?: number;
};

function clampPosition(position: Position, bounds: Bounds, width: number, height: number): Position {
  const maxX = Math.max(DRAG_MARGIN, bounds.width - width - DRAG_MARGIN);
  const maxY = Math.max(DRAG_MARGIN, bounds.height - height - DRAG_MARGIN);
  return {
    x: Math.min(maxX, Math.max(DRAG_MARGIN, position.x)),
    y: Math.min(maxY, Math.max(DRAG_MARGIN, position.y)),
  };
}

function snapPosition(position: Position, bounds: Bounds, width: number, height: number): Position {
  const maxY = Math.max(DRAG_MARGIN, bounds.height - height - DRAG_MARGIN);
  return {
    x: position.x + width / 2 < bounds.width / 2
      ? -width + SNAP_HANDLE
      : bounds.width - SNAP_HANDLE,
    y: Math.min(maxY, Math.max(DRAG_MARGIN, position.y)),
  };
}

export default function DraggableFab({
  initialPosition, bounds, onPress, accessibilityLabel, backgroundColor, borderColor, children,
  width = DEFAULT_SIZE, height = DEFAULT_SIZE, borderRadius = width / 2,
}: Props) {
  const pan = useRef(new Animated.ValueXY(clampPosition(initialPosition, bounds, width, height))).current;
  const positionRef = useRef(clampPosition(initialPosition, bounds, width, height));
  const expandedPositionRef = useRef(positionRef.current);
  const dragOriginRef = useRef(positionRef.current);
  const movedRef = useRef(false);
  const snappedRef = useRef(false);
  const snapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const boundsRef = useRef(bounds);
  const onPressRef = useRef(onPress);
  boundsRef.current = bounds;
  onPressRef.current = onPress;

  const clearSnapTimer = useCallback(() => {
    if (snapTimerRef.current) {
      clearTimeout(snapTimerRef.current);
      snapTimerRef.current = null;
    }
  }, []);

  const animateTo = useCallback((next: Position) => {
    positionRef.current = next;
    Animated.spring(pan, { toValue: next, useNativeDriver: true }).start();
  }, [pan]);

  const scheduleSnap = useCallback(() => {
    clearSnapTimer();
    snapTimerRef.current = setTimeout(() => {
      snapTimerRef.current = null;
      if (snappedRef.current) return;
      expandedPositionRef.current = positionRef.current;
      snappedRef.current = true;
      animateTo(snapPosition(positionRef.current, boundsRef.current, width, height));
    }, AUTO_SNAP_MS);
  }, [animateTo, clearSnapTimer, height, width]);

  const restore = useCallback(() => {
    snappedRef.current = false;
    animateTo(clampPosition(expandedPositionRef.current, boundsRef.current, width, height));
  }, [animateTo, height, width]);

  useEffect(() => {
    // 用户未拖动过时按最新 bounds 重新取初始位置：首次 onLayout 高度可能偏小，
    // 若只 clamp 旧坐标，控件会一直停在偏上位置而非中部。
    const base = movedRef.current ? positionRef.current : initialPosition;
    const next = snappedRef.current
      ? snapPosition(positionRef.current, bounds, width, height)
      : clampPosition(base, bounds, width, height);
    positionRef.current = next;
    pan.setValue(next);
  }, [bounds.width, bounds.height, height, initialPosition.x, initialPosition.y, pan, width]);

  useEffect(() => {
    scheduleSnap();
    return clearSnapTimer;
  }, [clearSnapTimer, scheduleSnap]);

  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: () => {
      clearSnapTimer();
      dragOriginRef.current = positionRef.current;
      movedRef.current = false;
    },
    onPanResponderMove: (_, state) => {
      if (Math.abs(state.dx) > TAP_SLOP || Math.abs(state.dy) > TAP_SLOP) movedRef.current = true;
      if (!movedRef.current) return;
      snappedRef.current = false;
      const next = clampPosition({
        x: dragOriginRef.current.x + state.dx,
        y: dragOriginRef.current.y + state.dy,
      }, boundsRef.current, width, height);
      positionRef.current = next;
      pan.setValue(next);
    },
    onPanResponderRelease: (event, state) => {
      const next = clampPosition({
        x: dragOriginRef.current.x + state.dx,
        y: dragOriginRef.current.y + state.dy,
      }, boundsRef.current, width, height);
      if (!movedRef.current && Math.abs(next.x - dragOriginRef.current.x) <= TAP_SLOP
        && Math.abs(next.y - dragOriginRef.current.y) <= TAP_SLOP) {
        if (snappedRef.current) restore();
        else onPressRef.current({ x: event.nativeEvent.locationX, y: event.nativeEvent.locationY });
        scheduleSnap();
        return;
      }
      snappedRef.current = false;
      animateTo(next);
      scheduleSnap();
    },
    onPanResponderTerminate: (_, state) => {
      const next = clampPosition({
        x: dragOriginRef.current.x + state.dx,
        y: dragOriginRef.current.y + state.dy,
      }, boundsRef.current, width, height);
      snappedRef.current = false;
      positionRef.current = next;
      pan.setValue(next);
      scheduleSnap();
    },
  }), [animateTo, clearSnapTimer, height, pan, restore, scheduleSnap, width]);

  return (
    <Animated.View
      accessible
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      hitSlop={{ top: 0, bottom: 0, left: 8, right: 8 }}
      onAccessibilityTap={() => {
        if (snappedRef.current) restore();
        else onPress({ x: 0, y: 0 });
        scheduleSnap();
      }}
      style={[
        styles.fab,
        {
          width,
          height,
          borderRadius,
          backgroundColor,
          borderColor,
          transform: pan.getTranslateTransform(),
        },
      ]}
      {...panResponder.panHandlers}
    >
      <View pointerEvents="none" style={styles.content}>
        {children}
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  fab: {
    position: 'absolute',
    left: 0,
    top: 0,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15,
    shadowRadius: 4,
    elevation: 6,
    zIndex: 60,
  },
  content: { flex: 1, justifyContent: 'center', alignItems: 'center' },
});
