import React, { useEffect, useMemo, useState } from 'react';
import {
  View, Text, Image, StyleSheet, FlatList, TouchableOpacity, Alert, TextInput,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useImColors } from '../../src/components/Im/colors';
import { useImStore } from '../../src/store/imStore';
import { useMapStore } from '../../src/store/mapStore';
import { avatarUri, conversationTitle, messagePreview, type DiagnosisReportRef } from '../../src/types/im';

interface Target {
  key: string;
  title: string;
  subtitle: string;
  avatar?: string | null;
  conversationId?: number;
  userId?: number;
}

export default function ForwardScreen({ route, navigation }: any) {
  const messageIds: number[] = route.params?.messageIds || [];
  const pendingAttachment = route.params?.pendingAttachment;
  const text: string | undefined = route.params?.text;
  const reportRef: DiagnosisReportRef | undefined = route.params?.reportRef;
  const sharing = !!text || !!reportRef;
  const insets = useSafeAreaInsets();
  const colors = useImColors();
  const darkMode = useMapStore((s) => s.darkMode);
  const conversations = useImStore((s) => s.conversations);
  const contacts = useImStore((s) => s.contacts);
  const loadContacts = useImStore((s) => s.loadContacts);
  const openDirect = useImStore((s) => s.openDirect);
  const sendText = useImStore((s) => s.sendText);
  const sendReport = useImStore((s) => s.sendReport);
  const forward = useImStore((s) => s.forward);
  const sendAttachment = useImStore((s) => s.sendAttachment);
  const [selected, setSelected] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const [query, setQuery] = useState('');

  useEffect(() => {
    if (sharing) void loadContacts();
  }, [sharing, loadContacts]);

  const targets = useMemo<Target[]>(() => {
    const list: Target[] = conversations.map((c) => ({
      key: `c-${c.id}`,
      title: conversationTitle(c),
      subtitle: messagePreview(c.last_message),
      avatar: avatarUri(c.kind === 'direct' ? c.other_user?.avatar : c.avatar),
      conversationId: c.id,
    }));
    if (sharing) {
      const directUserIds = new Set(
        conversations.filter((c) => c.kind === 'direct' && c.other_user)
          .map((c) => c.other_user!.id),
      );
      (contacts?.users || []).forEach((user) => {
        if (directUserIds.has(user.id)) return;
        list.push({
          key: `u-${user.id}`,
          title: user.nickname || user.username,
          subtitle: [user.city, user.operator].filter(Boolean).join(' · ') || '成员',
          avatar: avatarUri(user.avatar),
          userId: user.id,
        });
      });
    }
    return list;
  }, [conversations, contacts, sharing]);

  const filtered = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return targets;
    return targets.filter((t) => t.title.toLowerCase().includes(keyword)
      || t.subtitle.toLowerCase().includes(keyword));
  }, [targets, query]);

  const submit = async () => {
    if (!selected.length) { Alert.alert('提示', '请选择目标会话'); return; }
    setSending(true);
    try {
      const chosen = targets.filter((t) => selected.includes(t.key));
      const resolved: number[] = [];
      if (sharing) {
        for (const target of chosen) {
          const conversationId = target.conversationId
            ?? (target.userId ? await openDirect(target.userId) : null);
          if (!conversationId) throw new Error('会话创建失败');
          const ok = reportRef
            ? await sendReport(conversationId, reportRef)
            : await sendText(conversationId, text!);
          if (!ok) throw new Error('发送失败');
          resolved.push(conversationId);
        }
      } else {
        const ids = chosen.map((t) => t.conversationId).filter((id): id is number => !!id);
        if (pendingAttachment) {
          for (const conversationId of ids) {
            const ok = await sendAttachment(conversationId, pendingAttachment);
            if (!ok) throw new Error('发送失败');
          }
        } else {
          await forward(messageIds, ids);
        }
        resolved.push(...ids);
      }
      if (resolved.length) {
        navigation.navigate('Chat', {
          conversationId: resolved[0],
          title: chosen[0]?.title || '会话',
        });
      }
    } catch {
      Alert.alert('提示', sharing ? '发送失败，请稍后重试' : '转发失败，请稍后重试');
    } finally {
      setSending(false);
    }
  };

  return (
    <View style={[styles.container, { paddingTop: insets.top, backgroundColor: colors.bg }]}>
      <StatusBar style={darkMode ? 'light' : 'dark'} />
      <View style={[styles.header, { borderBottomColor: colors.divider }]}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.back}>
          <Text style={[styles.backText, { color: colors.accent }]}>‹</Text>
        </TouchableOpacity>
        <Text style={[styles.title, { color: colors.textPrimary }]}>
          {sharing ? '分享给成员' : pendingAttachment ? '转发图片' : `转发 ${messageIds.length} 条消息`}
        </Text>
        <TouchableOpacity onPress={() => void submit()} disabled={sending}>
          <Text style={[styles.submit, { color: colors.accent }]}>{sending ? '发送中' : '确定'}</Text>
        </TouchableOpacity>
      </View>
      {sharing && (
        <View style={[styles.searchWrap, { backgroundColor: colors.card }]}>
          <TextInput
            style={[styles.searchInput, { color: colors.textPrimary }]}
            placeholder="搜索成员或会话"
            placeholderTextColor={colors.textMuted}
            value={query}
            onChangeText={setQuery}
            autoCorrect={false}
          />
        </View>
      )}
      <FlatList
        data={filtered}
        keyExtractor={(item) => item.key}
        renderItem={({ item }) => {
          const checked = selected.includes(item.key);
          return (
            <TouchableOpacity
              style={[styles.row, { backgroundColor: colors.card }]}
              onPress={() => setSelected((prev) => (
                checked ? prev.filter((v) => v !== item.key) : [...prev, item.key]
              ))}
            >
              <View style={[styles.check, {
                borderColor: checked ? colors.accent : colors.textMuted,
                backgroundColor: checked ? colors.accent : 'transparent',
              }]}>
                {checked ? <Text style={styles.checkText}>✓</Text> : null}
              </View>
              {item.avatar ? (
                <Image source={{ uri: item.avatar }} style={styles.avatar} />
              ) : (
                <View style={[styles.avatar, styles.avatarFallback, { backgroundColor: colors.avatarBg }]}>
                  <Text style={[styles.avatarText, { color: colors.accent }]}>{item.title.slice(0, 1)}</Text>
                </View>
              )}
              <View style={styles.info}>
                <Text style={[styles.name, { color: colors.textPrimary }]}>{item.title}</Text>
                <Text style={[styles.preview, { color: colors.textMuted }]} numberOfLines={1}>
                  {item.subtitle}
                </Text>
              </View>
            </TouchableOpacity>
          );
        }}
        ListEmptyComponent={
          <Text style={[styles.empty, { color: colors.textMuted }]}>暂无会话或成员</Text>
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 9, borderBottomWidth: StyleSheet.hairlineWidth },
  back: { width: 34 },
  backText: { fontSize: 32, lineHeight: 30 },
  title: { flex: 1, textAlign: 'center', fontSize: 15, fontWeight: '600' },
  submit: { fontSize: 14 },
  searchWrap: { paddingHorizontal: 12, paddingVertical: 8 },
  searchInput: { height: 34, borderRadius: 6, paddingHorizontal: 10, fontSize: 13 },
  row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 14, paddingVertical: 11, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#E5E5E5' },
  check: { width: 20, height: 20, borderRadius: 10, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
  checkText: { color: '#FFFFFF', fontSize: 12, fontWeight: '600' },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#E5E5E5', marginLeft: 12 },
  avatarFallback: { alignItems: 'center', justifyContent: 'center' },
  avatarText: { fontSize: 18, fontWeight: '600' },
  info: { flex: 1, marginLeft: 10 },
  name: { fontSize: 14 },
  preview: { fontSize: 11, marginTop: 3 },
  empty: { textAlign: 'center', marginTop: 60 },
});
