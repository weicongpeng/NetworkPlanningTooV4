/**
 * 诊断报告的工具栏：分享（转发给成员 / 复制链接）与导出（Word / PDF）。
 * 从 ReportCard 抽出，报告卡本身只负责分区渲染。
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Download, Loader2, Share2 } from 'lucide-react'

const BUTTON_CLASS = 'inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary disabled:opacity-50'
const MENU_CLASS = 'absolute right-0 top-full z-30 mt-1 min-w-[132px] rounded-lg border border-border bg-background py-1 shadow-lg'
const ITEM_CLASS = 'block w-full px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted'

/** 点击菜单外部时关闭；返回挂载菜单的容器引用 */
function useOutsideClose(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const handler = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) close()
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open, close])
  return ref
}

function Menu({ label, icon, busy, items }: {
  label: string; icon: ReactNode; busy: boolean
  items: { text: string; onClick: () => void }[]
}) {
  const [open, setOpen] = useState(false)
  const ref = useOutsideClose(open, () => setOpen(false))
  return (
    <div className="relative" ref={ref}>
      <button onClick={() => setOpen(value => !value)} disabled={busy} className={BUTTON_CLASS}>
        {busy ? <Loader2 size={12} className="animate-spin" /> : icon}
        {label} <ChevronDown size={12} />
      </button>
      {open && (
        <div className={MENU_CLASS}>
          {items.map(item => (
            <button key={item.text} onClick={() => { setOpen(false); item.onClick() }} className={ITEM_CLASS}>
              {item.text}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ReportActions({ shareBusy, exporting, onForward, onCopyLink, onExport }: {
  shareBusy: boolean
  exporting: boolean
  onForward: () => void
  onCopyLink: () => void
  onExport: (kind: 'word' | 'pdf') => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex items-center gap-1.5">
      <Menu label={t('assistant.share')} icon={<Share2 size={12} />} busy={shareBusy} items={[
        { text: t('assistant.shareToMembers'), onClick: onForward },
        { text: t('assistant.shareCopyLink'), onClick: onCopyLink },
      ]} />
      <Menu label={t('assistant.export')} icon={<Download size={12} />} busy={exporting} items={[
        { text: t('assistant.exportWord'), onClick: () => onExport('word') },
        { text: t('assistant.exportPdf'), onClick: () => onExport('pdf') },
      ]} />
    </div>
  )
}
