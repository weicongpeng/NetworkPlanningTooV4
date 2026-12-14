/** 通讯录 / 群成员右键：设置或删除我对该成员的私人备注。 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { Pencil, Trash2 } from 'lucide-react'

import { useImStore } from '../../store/imStore'
import { useToastStore } from '../../store/toastStore'
import type { ImUser } from './types'

export interface ContactMenuState {
  user: ImUser
  x: number
  y: number
  /** 群成员弹窗触发时传入，保存后重取该会话成员列表 */
  conversationId?: number
}

interface Props {
  state: ContactMenuState | null
  onClose: () => void
}

interface Target {
  user: ImUser
  conversationId?: number
}

export function ImContactRemarkMenu({ state, onClose }: Props) {
  const { t } = useTranslation()
  const menuRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const [target, setTarget] = useState<Target | null>(null)
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  const setContactRemark = useImStore(s => s.setContactRemark)
  const invalidateMembers = useImStore(s => s.invalidateMembers)
  const ensureMembers = useImStore(s => s.ensureMembers)

  useEffect(() => {
    if (!state) return
    setTarget({ user: state.user, conversationId: state.conversationId })
    setEditing(false)
    setValue(state.user.remark || '')
    setSaving(false)
  }, [state])

  const closeMenu = () => {
    setEditing(false)
    onClose()
  }

  useEffect(() => {
    if (!state) return
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (menuRef.current?.contains(target) || dialogRef.current?.contains(target)) return
      closeMenu()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      event.preventDefault()
      closeMenu()
    }
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
    // closeMenu 只依赖稳定的 onClose / setEditing，跟随 state 生命周期即可
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, onClose])

  const afterSave = async (userId: number, remark: string | null) => {
    const ok = await setContactRemark(userId, remark)
    if (!ok) {
      useToastStore.getState().show(t('im.contactMenu.saveFailed', '备注保存失败'))
      return false
    }
    if (target?.conversationId) {
      invalidateMembers(target.conversationId)
      void ensureMembers(target.conversationId)
    }
    useToastStore.getState().show(remark
      ? t('im.contactMenu.saved', '备注已保存')
      : t('im.contactMenu.removed', '备注已删除，恢复原显示名'))
    return true
  }

  const remove = async () => {
    if (!state || saving) return
    setSaving(true)
    await afterSave(state.user.id, null)
    setSaving(false)
    closeMenu()
  }

  const save = async () => {
    if (!target || saving) return
    const clean = value.trim()
    setSaving(true)
    const ok = await afterSave(target.user.id, clean || null)
    setSaving(false)
    if (ok) closeMenu()
  }

  return createPortal(
    <>
      {state && (
        <div ref={menuRef} data-im-contact-menu
             className="fixed z-[10050] min-w-[152px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-xl"
             style={{
               left: Math.max(4, Math.min(state.x, window.innerWidth - 164)),
               top: Math.max(4, Math.min(state.y, window.innerHeight - 100)),
             }}
             onContextMenu={event => event.preventDefault()}>
          <button type="button" disabled={saving}
                  onClick={() => setEditing(true)}
                  className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground cursor-pointer disabled:opacity-50">
            <Pencil size={14} /> {t('im.contactMenu.setRemark', '设置备注名称')}
          </button>
          {state.user.remark?.trim() && (
            <button type="button" disabled={saving}
                    onClick={() => void remove()}
                    className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs text-destructive hover:bg-destructive/10 cursor-pointer disabled:opacity-50">
              <Trash2 size={14} /> {t('im.contactMenu.deleteRemark', '删除备注')}
            </button>
          )}
        </div>
      )}

      {editing && target && (
        <div className="fixed inset-0 z-[10060] flex items-center justify-center bg-black/45 p-4">
          <div ref={dialogRef}
               className="w-[320px] rounded-2xl border border-border bg-card p-4 shadow-2xl"
               onContextMenu={event => event.preventDefault()}>
            <h3 className="mb-3 text-sm font-semibold">
              {t('im.contactMenu.title', { defaultValue: '备注 · {{name}}', name: target.user.username })}
            </h3>
            <input
              autoFocus
              value={value}
              maxLength={24}
              onChange={event => setValue(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Enter') { event.preventDefault(); void save() }
              }}
              placeholder={t('im.contactMenu.placeholder', '输入备注名称，清空即删除备注')}
              className="h-9 w-full rounded-lg border border-border/60 bg-background/60 px-2.5 text-xs outline-none focus:border-primary/60 focus:ring-2 focus:ring-primary/10"
            />
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={closeMenu}
                      className="rounded-lg px-3 py-1.5 text-xs text-muted-foreground hover:bg-accent cursor-pointer">
                {t('im.contactMenu.cancel', '取消')}
              </button>
              <button type="button" disabled={saving} onClick={() => void save()}
                      className="rounded-lg bg-primary px-3 py-1.5 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-50 cursor-pointer">
                {saving ? t('im.contactMenu.saving', '保存中') : t('im.contactMenu.save', '保存')}
              </button>
            </div>
          </div>
        </div>
      )}
    </>,
    document.body,
  )
}
