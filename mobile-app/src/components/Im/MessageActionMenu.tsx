/** 长按消息后的操作菜单：按触发点定位，点击外部关闭。 */
import React from 'react';
import {
  View, Text, TouchableOpacity, TouchableWithoutFeedback, Modal,
  StyleSheet, Dimensions,
} from 'react-native';

import type { ImColors } from './colors';

export type MenuAction = 'copy' | 'recall' | 'quote' | 'multi' | 'forward' | 'delete';
export type MenuItem = { key: MenuAction; label: string; icon: string; disabled?: boolean; danger?: boolean };

interface Props {
  x: number
  y: number
  items: MenuItem[]
  colors: ImColors
  onSelect: (action: MenuAction) => void
  onClose: () => void
}

export default function MessageActionMenu({ x, y, items, colors, onSelect, onClose }: Props) {
  const { width, height } = Dimensions.get('window');
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.overlay}>
          <TouchableWithoutFeedback>
            <View style={[styles.menu, {
              left: Math.max(8, Math.min(x, width - 184)),
              top: Math.max(8, Math.min(y, height - items.length * 44 - 16)),
              backgroundColor: colors.card,
              borderColor: colors.divider,
            }]}>
              {items.map((item) => (
                <TouchableOpacity
                  key={item.key}
                  disabled={item.disabled}
                  onPress={() => onSelect(item.key)}
                  style={styles.item}
                >
                  <Text style={[
                    styles.icon,
                    { color: item.danger ? colors.danger : colors.textSecondary },
                    item.disabled && styles.disabled,
                  ]}>{item.icon}</Text>
                  <Text style={[
                    styles.label,
                    { color: item.danger ? colors.danger : colors.textPrimary },
                    item.disabled && styles.disabled,
                  ]}>{item.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: { flex: 1 },
  menu: {
    position: 'absolute', width: 176, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth,
    paddingVertical: 4, elevation: 8, zIndex: 100,
  },
  item: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 11 },
  icon: { width: 20, fontSize: 16, textAlign: 'center' },
  label: { fontSize: 15 },
  disabled: { opacity: 0.35 },
});
