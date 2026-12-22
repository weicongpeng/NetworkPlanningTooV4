import { Link, useLocation } from 'react-router-dom'
import type { LucideIcon } from 'lucide-react'
import {
  Activity,
  Home,
  Database,
  Settings,
  Map,
  GitCompare,
  Shield,
  Users,
  LogOut,
  ChevronRight,
  Package,
  Download,
  Wrench,
  Bot,
  KeyRound,
  Sun,
  Moon,
  Boxes,
} from 'lucide-react'
import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuthStore } from '../../store/authStore'
import { useThemeStore } from '../../store/themeStore'
import { reloadUserMapSettings } from '../../store/mapStore'
import { Toaster } from './Toaster'
import { UserOnlineBubble } from './UserOnlineBubble'
import { GuideTipsHost } from '../GuideTipsHost'
import { ImHost } from '../Im/ImHost'
import { DesktopUpdateDialog } from '../DesktopUpdateDialog'
import { DesktopUpdateReadyDialog } from '../DesktopUpdateReadyDialog'
import { DesktopSyncIndicator } from '../DesktopSyncIndicator'
import { useDesktopStatusLabel } from '../desktopStatusLabel'
import { DesktopSessionGuard } from '../DesktopSessionGuard'
import { AppDownloadDialog } from '../AppDownloadDialog'
import { UserSettingsDialog } from '../UserSettingsDialog'
import { ImAvatar } from '../Im/ImAvatar'
import { USER_SETTINGS_EVENT } from '../Im/userSettingsBus'
import type { UserSettingsMode } from '../Im/userSettingsBus'
import { prefetchPage } from '../../pageLoaders'

// ===== APP 悬浮图标：可拖拽移动、松手吸附最近左右边缘，位置按登录用户持久化 =====

const APP_ICON_SIZE = 44

function appIconPosKey(): string {
  try {
    const stored = localStorage.getItem('auth-storage')
    if (stored) {
      const u = JSON.parse(stored)?.state?.user
      if (u?.id) return `app-icon-pos-user-${u.id}`
    }
  } catch { /* ignore */ }
  return 'app-icon-pos-anonymous'
}

/** 默认位置：吸附地图右下角 */
function defaultAppIconPos(): { x: number; y: number } {
  return {
    x: Math.max(8, window.innerWidth - APP_ICON_SIZE - 12),
    y: Math.max(8, window.innerHeight - APP_ICON_SIZE - 12),
  }
}

function loadAppIconPos(): { x: number; y: number } {
  try {
    const raw = localStorage.getItem(appIconPosKey())
    if (raw) {
      const p = JSON.parse(raw)
      if (typeof p?.x === 'number' && typeof p?.y === 'number') return p
    }
  } catch { /* ignore */ }
  return defaultAppIconPos()
}

// --- 导航项类型定义 ---
type NavLink = { type: 'link'; name: string; href: string; icon?: LucideIcon }
type NavGroup = { type: 'group'; name: string; icon: LucideIcon; children: NavLink[] }
type NavItem = NavLink | NavGroup

// --- 展开态侧栏宽度自适应：以当前语言的最长标签为准 ---
const SIDEBAR_COLLAPSED_WIDTH = 42
const SIDEBAR_MIN_WIDTH = 180
const SIDEBAR_MAX_WIDTH = 320
// 行内文本可用宽度的占位：左右内边距 6+6 + 图标 24 + 间距 8（子项缩进 38 与图标位等宽）
const ROW_LABEL_OFFSET = 6 + 24 + 8 + 6
// 分组行额外的展开箭头占位：间距 8 + 图标 14
const GROUP_ARROW_OFFSET = 8 + 14
// 导航区滚动条宽度（index.css 中 ::-webkit-scrollbar 为 8px），出现时会挤占标签宽度
const NAV_SCROLLBAR_WIDTH = 8
const MEASURE_LABEL_STYLE: React.CSSProperties = { display: 'inline-block' }

export function MainLayout({ children }: { children: React.ReactNode }) {
  const { t, i18n } = useTranslation()
  const [sidebarOpen, setSidebarOpen] = useState(true)
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_MIN_WIDTH)
  const navMeasureRef = useRef<HTMLDivElement>(null)
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set())
  // 用户手动收起的分组（即使子项被选中也不自动展开）；路由切换时清空
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set())
  // 侧栏收起（隐藏标签）态：点击分组图标时弹出二级菜单浮层，不展开整个侧栏
  const [navFlyout, setNavFlyout] = useState<{ group: string; top: number } | null>(null)
  const location = useLocation()
  const { user, isAuthenticated, logout } = useAuthStore()
  const desktopMode = useAuthStore((s) => s.desktopMode)
  const { themeMode, setThemeMode } = useThemeStore()
  // 桌面端：应用名旁的运行模式 + 实时同步状态（网页端为 null）
  const desktopStatus = useDesktopStatusLabel()

  // 侧边栏底部用户信息浮层：悬浮显示，点击固定（再次点击或点击浮层外关闭）
  const [userInfoHovered, setUserInfoHovered] = useState(false)
  const [userInfoPinned, setUserInfoPinned] = useState(false)
  const userInfoRef = useRef<HTMLDivElement>(null)
  const showUserInfo = userInfoHovered || userInfoPinned
  // 用户设置弹窗（所有登录用户均可用）：修改密码统一收口在「设置」里，
  // 不再从用户冒泡框单独提供「修改密码」入口。mode 决定弹窗展示哪一组内容。
  const [showUserSettings, setShowUserSettings] = useState(false)
  const [userSettingsMode, setUserSettingsMode] = useState<UserSettingsMode>('app')

  useEffect(() => {
    if (!userInfoPinned) return
    const onDocMouseDown = (e: MouseEvent) => {
      if (!userInfoRef.current?.contains(e.target as Node)) setUserInfoPinned(false)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    return () => document.removeEventListener('mousedown', onDocMouseDown)
  }, [userInfoPinned])

  // 协作沟通侧栏底部的头像 / 齿轮入口复用同一个用户设置弹窗，按 mode 切换内容
  useEffect(() => {
    const onOpen = (event: Event) => {
      const mode = (event as CustomEvent<UserSettingsMode>).detail
      setUserSettingsMode(mode === 'im' ? 'im' : 'app')
      setShowUserSettings(true)
    }
    window.addEventListener(USER_SETTINGS_EVENT, onOpen)
    return () => window.removeEventListener(USER_SETTINGS_EVENT, onOpen)
  }, [])

  const navigation: NavItem[] = [
    { type: 'link', name: t('nav.home'), href: '/', icon: Home },
    { type: 'link', name: t('nav.data'), href: '/data', icon: Database },
    {
      type: 'group',
      name: t('nav.paramPlanning'),
      icon: Settings,
      children: [
        { type: 'link', name: t('nav.pci'), href: '/pci' },
        { type: 'link', name: t('nav.neighbor'), href: '/neighbor' },
        { type: 'link', name: t('nav.tacPlanning'), href: '/tac-planning' },
      ],
    },
    {
      type: 'group',
      name: t('nav.paramCheck'),
      icon: GitCompare,
      children: [
        { type: 'link', name: t('nav.tac'), href: '/tac' },
        { type: 'link', name: t('nav.pciCheck'), href: '/pci-check' },
        { type: 'link', name: t('nav.neighborCheck'), href: '/neighbor-check' },
      ],
    },
    // 小区诊断与智能问答：管理员或被授予 can_assistant 权限的用户可见
    ...(isAuthenticated && (user?.is_admin || user?.can_assistant) ? [
      { type: 'link' as const, name: t('nav.diagnosis', '小区诊断'), href: '/assistant/diagnosis', icon: Activity },
      { type: 'link' as const, name: t('nav.assistant', '智能问答'), href: '/assistant', icon: Bot },
    ] : []),
    { type: 'link', name: t('nav.map'), href: '/map', icon: Map },
    {
      type: 'group',
      name: t('nav.tools'),
      icon: Wrench,
      children: [
        { type: 'link', name: t('nav.layerTools'), href: '/layer' },
        { type: 'link', name: t('nav.distanceMatch'), href: '/distance-match' },
        { type: 'link', name: t('nav.siteSpacing'), href: '/site-spacing' },
        { type: 'link', name: t('nav.freqConversion'), href: '/frequency-conversion' },
        { type: 'link', name: t('nav.im3Evaluation'), href: '/intermodulation' },
        { type: 'link', name: t('nav.tableMerge'), href: '/table-merge' },
      ],
    },
    { type: 'link', name: t('nav.config'), href: '/license', icon: Shield },
    // 桌面版是单用户形态，没有管理员与用户管理，以下服务器端管理入口全部隐藏
    ...(isAuthenticated && user?.is_admin && !desktopMode ? [
      { type: 'link' as const, name: t('admin.title', '用户管理'), href: '/admin/users', icon: Users },
      { type: 'link' as const, name: t('sidebar.versionManagement', '版本管理'), href: '/version-management', icon: Package },
      { type: 'link' as const, name: t('sidebar.desktopLicenses', '桌面授权'), href: '/desktop-licenses', icon: KeyRound },
    ] : []),
  ]

  // 语言或权限变化导致标签内容变化后，重新测量最宽标签并调整展开态侧栏宽度
  useLayoutEffect(() => {
    const root = navMeasureRef.current
    if (!root) return
    const maxLabelWidth = (kind: 'link' | 'group') => {
      let max = 0
      root.querySelectorAll<HTMLElement>(`[data-measure="${kind}"]`).forEach((el) => {
        max = Math.max(max, el.getBoundingClientRect().width)
      })
      return max
    }
    const required = Math.max(
      ROW_LABEL_OFFSET + maxLabelWidth('link'),
      ROW_LABEL_OFFSET + GROUP_ARROW_OFFSET + maxLabelWidth('group'),
    ) + NAV_SCROLLBAR_WIDTH
    setSidebarWidth(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Math.ceil(required))))
  }, [i18n.language, isAuthenticated, user?.is_admin, user?.can_assistant, desktopMode])

  /** 判断分组是否展开：用户手动收起则收起；否则当前路径匹配子项或手动展开时展开 */
  const isGroupExpanded = (group: NavGroup) => {
    // 用户手动收起的分组优先（即使子项被选中也保持收起）
    if (collapsedGroups.has(group.name)) return false
    // 当前路径匹配子项时自动展开
    if (group.children.some(child => location.pathname === child.href)) {
      return true
    }
    return expandedGroups.has(group.name)
  }

  /** 分组主菜单是否有选中的子项（用于蓝底高亮） */
  const isGroupActive = (group: NavGroup) =>
    group.children.some(child => location.pathname === child.href)

  // 路由变化时自动展开匹配的分组（刷新页面也用），并清空手动收起标记
  useEffect(() => {
    const groupsToExpand = navigation
      .filter((item): item is NavGroup =>
        item.type === 'group' &&
        item.children.some(child => location.pathname === child.href)
      )
      .map(g => g.name)

    if (groupsToExpand.length > 0) {
      setExpandedGroups(prev => {
        const next = new Set(prev)
        groupsToExpand.forEach(name => next.add(name))
        if (groupsToExpand.every(name => prev.has(name))) return prev
        return next
      })
    }
    // 路由切换后重置手动收起标记，使新页面的分组正常自动展开
    setCollapsedGroups(new Set())
  }, [location.pathname])

  // 路由切换、侧栏展开时收起二级菜单浮层
  useEffect(() => {
    setNavFlyout(null)
  }, [location.pathname, sidebarOpen])

  // 点击浮层外或按 Esc 关闭浮层
  useEffect(() => {
    if (!navFlyout) return
    const onDocMouseDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest('[data-nav-flyout], [data-nav-group]')) {
        setNavFlyout(null)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setNavFlyout(null)
    }
    document.addEventListener('mousedown', onDocMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [navFlyout])

  // 点击分组主菜单：收起态→在图标旁弹出二级菜单（不展开侧栏）；展开态→切换子菜单展开/收起
  const handleGroupClick = (group: NavGroup, button?: HTMLButtonElement) => {
    if (!sidebarOpen) {
      setNavFlyout(prev => {
        if (prev?.group === group.name) return null
        return { group: group.name, top: button?.getBoundingClientRect().top ?? 0 }
      })
      return
    }
    setNavFlyout(null)
    const expanded = isGroupExpanded(group)
    const nextCollapsed = new Set(collapsedGroups)
    const nextExpanded = new Set(expandedGroups)
    if (expanded) {
      nextCollapsed.add(group.name)
      nextExpanded.delete(group.name)
    } else {
      nextCollapsed.delete(group.name)
      nextExpanded.add(group.name)
    }
    setCollapsedGroups(nextCollapsed)
    setExpandedGroups(nextExpanded)
  }

  // ===== 应用下载弹窗（手机APP / 电脑端）：内容与数据加载在 AppDownloadDialog，网页端悬浮图标打开 =====
  const [showAppDownload, setShowAppDownload] = useState(false)

  // ===== APP 悬浮图标拖拽（点击不动 = 打开下载弹窗；拖动后吸附最近左右边缘并持久化） =====
  const [appIconPos, setAppIconPos] = useState(loadAppIconPos)
  const appIconDragRef = useRef<{ startX: number; startY: number; origX: number; origY: number; moved: boolean } | null>(null)

  const clampAppIconPos = (x: number, y: number) => ({
    x: Math.min(Math.max(8, x), window.innerWidth - APP_ICON_SIZE - 8),
    y: Math.min(Math.max(8, y), window.innerHeight - APP_ICON_SIZE - 8),
  })

  /** 吸附到最近的左/右边缘（拖拽松手与窗口缩放共用） */
  const snapAppIconToEdge = (p: { x: number; y: number }) => {
    const mid = window.innerWidth / 2
    return clampAppIconPos(
      p.x + APP_ICON_SIZE / 2 < mid ? 12 : window.innerWidth - APP_ICON_SIZE - 12,
      p.y,
    )
  }

  const onAppIconPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    e.preventDefault()
    ;(e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId)
    appIconDragRef.current = {
      startX: e.clientX, startY: e.clientY,
      origX: appIconPos.x, origY: appIconPos.y,
      moved: false,
    }
  }

  const onAppIconPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = appIconDragRef.current
    if (!d) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved && Math.abs(dx) < 4 && Math.abs(dy) < 4) return
    d.moved = true
    setAppIconPos(clampAppIconPos(d.origX + dx, d.origY + dy))
  }

  const onAppIconPointerUp = () => {
    const d = appIconDragRef.current
    appIconDragRef.current = null
    if (!d) return
    if (!d.moved) {
      // 未拖动 = 点击：保持原有行为（打开 APP 下载弹窗）
      setShowAppDownload(true)
      return
    }
    setAppIconPos((p) => {
      const next = snapAppIconToEdge(p)
      try { localStorage.setItem(appIconPosKey(), JSON.stringify(next)) } catch { /* ignore */ }
      return next
    })
  }

  // 窗口尺寸变化时把图标夹回可视范围并重新吸附到最近的左/右边缘（始终贴在地图边缘上）
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const onResize = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        setAppIconPos((p) => snapAppIconToEdge(clampAppIconPos(p.x, p.y)))
      }, 120)
    }
    window.addEventListener('resize', onResize)
    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('resize', onResize)
    }
  }, [])

  const handleLogout = async () => {
    await logout()
  }

  // 监听用户登录状态变化，切换地图设置
  useEffect(() => {
    reloadUserMapSettings()
  }, [isAuthenticated, user?.id])

  // ===== 地图工具页面自动折叠侧边栏 =====
  // 进入 /map（地图工具）页面 3 秒后自动隐藏左侧边栏，为地图留出更多可视空间；
  // 离开页面时清理定时器，用户手动展开后不会再被强制折叠（除非再次进入该页面）
  useEffect(() => {
    if (location.pathname !== '/map') return
    const timer = setTimeout(() => {
      setSidebarOpen(false)
    }, 3000)
    return () => clearTimeout(timer)
  }, [location.pathname])

  return (
    <div className="flex h-full bg-background overflow-hidden">
      {/* 侧边栏容器 - 包含侧边栏和控件（MapPage 全屏 CSS 用 data-app-sidebar 定位隐藏） */}
      <div className="relative" data-app-sidebar>
        {/* 侧边栏 - 使用主题变量，跟随系统主题设置 */}
        <aside
          onClick={(e) => {
            // 点击侧边栏空白处（非导航项/按钮）时切换展开/收起，保留右下角按钮原有行为
            if (!(e.target as HTMLElement).closest('a, button')) {
              setSidebarOpen((v) => !v)
            }
          }}
          style={{
            width: `${sidebarOpen ? sidebarWidth : SIDEBAR_COLLAPSED_WIDTH}px`,
            height: '100%',
            transition: 'width 0.35s cubic-bezier(0.25, 0.1, 0.25, 1)',
            backgroundColor: 'hsl(var(--background))',
          }}
          className="border-r border-border/60 flex flex-col relative z-20"
        >
          {/* 隐藏测量层：用当前语言的真实标签字体渲染文本，供侧栏宽度自适应取值 */}
          <div
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: 0,
              overflow: 'hidden',
              visibility: 'hidden',
              pointerEvents: 'none',
            }}
          >
            <div ref={navMeasureRef} style={{ width: 'max-content', whiteSpace: 'nowrap' }}>
              {navigation.flatMap((item) => (
                item.type === 'group'
                  ? [
                      <span key={`measure-group-${item.name}`} data-measure="group" style={MEASURE_LABEL_STYLE}>{item.name}</span>,
                      ...item.children.map((child) => (
                        <span key={`measure-link-${child.href}`} data-measure="link" style={MEASURE_LABEL_STYLE}>{child.name}</span>
                      )),
                    ]
                  : [
                      <span key={`measure-link-${item.href}`} data-measure="link" style={MEASURE_LABEL_STYLE}>{item.name}</span>,
                    ]
              ))}
            </div>
          </div>

          {/* 应用名 + 运行模式/同步状态（桌面端常驻标注；网页端只显示应用名） */}
          <div className="flex-shrink-0 border-b border-border/60 py-3" style={{ paddingLeft: '6px', paddingRight: '6px' }}>
            <div className="flex items-center h-[30px]" style={{ gap: '8px' }}>
              <div className="flex-shrink-0 w-6 flex justify-center">
                <Boxes size={20} className="text-primary" />
              </div>
              {/* 标题外再包一层 relative 容器：上线提醒气泡贴在「网优引擎」右侧，
                  绝对定位不占布局，气泡溢出侧栏也不会被标题的 overflow:hidden 裁掉 */}
              <div className="relative inline-block align-middle">
                <span
                  className="text-sm font-semibold text-foreground"
                  style={{
                    opacity: sidebarOpen ? 1 : 0,
                    maxWidth: sidebarOpen ? '120px' : '0px',
                    transition: 'opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), max-width 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    display: 'inline-block',
                    verticalAlign: 'middle',
                  }}
                >
                  {desktopStatus?.appName || t('common.appName', '网优引擎')}
                </span>
                <UserOnlineBubble />
              </div>
            </div>
            {/* 桌面端运行模式/同步状态不再在侧栏重复展示：窗口标题栏已有同一份文案
                （DesktopSyncIndicator → desktopStatusLabel.title → 本机窗口标题） */}
          </div>

          {/* 导航菜单 - 固定高度和间距，避免上下移动，图标位置固定，内容边距统一 */}
          <nav className="flex-1 overflow-y-auto py-3">
            {navigation.map((item) => {
              if (item.type === 'group') {
                const GroupIcon = item.icon
                const groupExpanded = isGroupExpanded(item)
                const groupActive = isGroupActive(item)

                return (
                  <div key={item.name}>
                    {/* 分组标题 */}
                    <button
                      onClick={(e) => handleGroupClick(item, e.currentTarget)}
                      title={!sidebarOpen ? item.name : undefined}
                      data-nav-group
                      className="flex items-center h-[42px] w-full rounded-lg transition-colors"
                      style={{
                        paddingLeft: '6px',
                        paddingRight: '6px',
                        gap: '8px',
                        // 仅在侧边栏收起（图标态）且有选中子项时主菜单蓝底高亮；
                        // 展开时只高亮子菜单，主菜单不高亮
                        backgroundColor: (groupActive && !sidebarOpen) ? 'hsl(var(--primary))' : 'transparent',
                        color: (groupActive && !sidebarOpen) ? 'hsl(var(--primary-foreground))' : 'hsl(var(--foreground))',
                      }}
                      onMouseEnter={(e) => {
                        if (!(groupActive && !sidebarOpen)) e.currentTarget.style.backgroundColor = 'hsl(var(--muted))'
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = (groupActive && !sidebarOpen) ? 'hsl(var(--primary))' : 'transparent'
                      }}
                    >
                      <div className="flex-shrink-0 w-6 flex justify-center">
                        <GroupIcon size={20} />
                      </div>
                      <span
                        style={{
                          opacity: sidebarOpen ? 1 : 0,
                          maxWidth: sidebarOpen ? `${sidebarWidth}px` : '0px',
                          transition: 'opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), max-width 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          display: 'block',
                          flex: 1,
                          textAlign: 'left',
                        }}
                      >
                        {item.name}
                      </span>
                      {/* 展开/折叠箭头 - 仅在侧边栏展开时显示 */}
                      {sidebarOpen && (
                        <ChevronRight
                          size={14}
                          style={{
                            color: (groupActive && !sidebarOpen) ? 'hsl(var(--primary-foreground))' : 'hsl(var(--muted-foreground))',
                            transition: 'transform 0.25s cubic-bezier(0.4, 0, 0.2, 1)',
                            transform: groupExpanded ? 'rotate(90deg)' : 'rotate(0deg)',
                            flexShrink: 0,
                          }}
                        />
                      )}
                    </button>

                    {/* 分组子项 */}
                    <div
                      style={{
                        maxHeight: groupExpanded && sidebarOpen ? `${item.children.length * 42}px` : '0px',
                        opacity: groupExpanded && sidebarOpen ? 1 : 0,
                        overflow: 'hidden',
                        transition: 'max-height 0.3s cubic-bezier(0.25, 0.1, 0.25, 1), opacity 0.2s ease',
                      }}
                    >
                      {item.children.map((child) => {
                        const isChildActive = location.pathname === child.href

                        return (
                          <Link
                            key={child.name}
                            to={child.href}
                            className="flex items-center h-[42px] rounded-lg transition-colors"
                            style={{
                              paddingLeft: '38px',
                              paddingRight: '6px',
                              gap: '8px',
                              backgroundColor: isChildActive ? 'hsl(var(--primary))' : 'transparent',
                              color: isChildActive ? 'hsl(var(--primary-foreground))' : 'hsl(var(--foreground))',
                            }}
                            onMouseEnter={(e) => {
                              prefetchPage(child.href)
                              if (!isChildActive) {
                                e.currentTarget.style.backgroundColor = 'hsl(var(--muted))'
                                e.currentTarget.style.color = 'hsl(var(--foreground))'
                              }
                            }}
                            onMouseLeave={(e) => {
                              if (!isChildActive) {
                                e.currentTarget.style.backgroundColor = 'transparent'
                                e.currentTarget.style.color = 'hsl(var(--foreground))'
                              }
                            }}
                          >
                            {child.icon && (
                              <div className="flex-shrink-0 w-6 flex justify-center">
                                <child.icon size={20} />
                              </div>
                            )}
                            <span
                              style={{
                                whiteSpace: 'nowrap',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                              }}
                            >
                              {child.name}
                            </span>
                          </Link>
                        )
                      })}
                    </div>
                  </div>
                )
              }

              // --- 普通链接项 ---
              const LinkIcon = item.icon
              const isActive = location.pathname === item.href

              return (
                <Link
                  key={item.name}
                  to={item.href}
                  className="flex items-center h-[42px] rounded-lg transition-colors"
                  style={{
                    paddingLeft: '6px',
                    paddingRight: '6px',
                    gap: '8px',
                    backgroundColor: isActive ? 'hsl(var(--primary))' : 'transparent',
                    color: isActive ? 'hsl(var(--primary-foreground))' : 'hsl(var(--foreground))',
                  }}
                  onMouseEnter={(e) => {
                    prefetchPage(item.href)
                    if (!isActive) {
                      e.currentTarget.style.backgroundColor = 'hsl(var(--muted))'
                      e.currentTarget.style.color = 'hsl(var(--foreground))'
                    }
                  }}
                  onMouseLeave={(e) => {
                    if (!isActive) {
                      e.currentTarget.style.backgroundColor = 'transparent'
                      e.currentTarget.style.color = 'hsl(var(--foreground))'
                    }
                  }}
                >
                  {LinkIcon && (
                    <div className="flex-shrink-0 w-6 flex justify-center">
                      <LinkIcon size={20} />
                    </div>
                  )}
                  <span
                    style={{
                      opacity: sidebarOpen ? 1 : 0,
                      maxWidth: sidebarOpen ? `${sidebarWidth}px` : '0px',
                      transition: 'opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), max-width 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      display: 'block',
                    }}
                  >
                    {item.name}
                  </span>
                </Link>
              )
            })}
          </nav>

          {/* 底部用户信息 & 退出：用户区为"头像 + 所属组"（不再显示用户名文字），退出为图标+文字 */}
          {isAuthenticated && user && (
            <div className="border-t border-border flex-shrink-0">
              {/* 用户信息行：头像图标 + 所属组；鼠标悬浮或点击显示全名与所属组（点击可固定浮层） */}
              <div
                ref={userInfoRef}
                className="relative"
                onMouseEnter={() => setUserInfoHovered(true)}
                onMouseLeave={() => setUserInfoHovered(false)}
              >
                <button
                  type="button"
                  onClick={() => setUserInfoPinned(v => !v)}
                  aria-label={user.username}
                  className="flex items-center w-full h-[42px] rounded-lg transition-colors hover:bg-muted"
                  style={{ paddingLeft: '6px', paddingRight: '6px', gap: '8px' }}
                >
                  <div className="flex-shrink-0 w-6 flex justify-center">
                    <ImAvatar name={user.username} avatar={user.avatar} kind="user" size={24} rounded="full" />
                  </div>
                  {/* 所属组（地市·运营商）：侧栏展开时显示；收起时仅头像，组信息仍在悬浮浮层中 */}
                  {sidebarOpen && (user.city || user.operator) && (
                    <span
                      className="text-[10px] px-1.5 rounded bg-primary/10 text-primary flex-shrink-0"
                      style={{
                        transition: 'opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {[user.city, user.operator].filter(Boolean).join(' · ')}
                    </span>
                  )}
                </button>
                {showUserInfo && (
                  <div
                    role="tooltip"
                    onClick={(e) => e.stopPropagation()}
                    className="absolute left-full bottom-1 ml-2 z-[3000] w-56 rounded-lg border border-border bg-card px-3 py-2 shadow-lg"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <ImAvatar name={user.username} avatar={user.avatar} kind="user" size={28} rounded="full" />
                        <div className="min-w-0 text-sm font-medium text-foreground break-all">{user.username}</div>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          setUserInfoPinned(false)
                          setUserInfoHovered(false)
                          setUserSettingsMode('app')
                          setShowUserSettings(true)
                        }}
                        className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-primary/10 px-2 py-1 text-xs text-primary hover:bg-primary/20"
                      >
                        <Settings size={12} />
                        {t('im.settings.title', '设置')}
                      </button>
                    </div>
                    <div className="mt-1 text-xs text-muted-foreground break-all">
                      {t('auth.userGroup')}：{[user.city, user.operator].filter(Boolean).join(' · ') || '—'}
                    </div>
                    {user.is_admin && (
                      <span className="mt-1.5 inline-block text-[10px] px-1.5 py-0.5 rounded bg-primary/10 text-primary">
                        {t('auth.adminBadge')}
                      </span>
                    )}
                  </div>
                )}
              </div>
              {/* 退出登录按钮：收起时仅显示图标（悬停提示），与导航项图标尺寸一致。
                  桌面端与网页端一致，退出后回到登录页（可换账号或换运行模式） */}
              <button
                onClick={handleLogout}
                title={!sidebarOpen ? t('auth.logout', '退出登录') : undefined}
                className="flex items-center w-full h-[42px] rounded-lg transition-colors text-muted-foreground hover:text-red-400"
                style={{ paddingLeft: '6px', paddingRight: '6px', gap: '8px' }}
                onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'hsl(var(--muted))' }}
                onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent' }}
              >
                <div className="flex-shrink-0 w-6 flex justify-center">
                  <LogOut size={20} />
                </div>
                <span
                  className="text-xs"
                  style={{
                    opacity: sidebarOpen ? 1 : 0,
                    maxWidth: sidebarOpen ? '140px' : '0px',
                    transition: 'opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), max-width 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    display: 'block',
                    textAlign: 'left',
                  }}
                >
                  {t('auth.logout', '退出登录')}
                </span>
              </button>
            </div>
          )}

          {/* 底部：深色/浅色主题切换（替代原版本号与展开/隐藏按钮） */}
          <div className="border-t border-border flex-shrink-0 py-2">
            <button
              onClick={() => setThemeMode(themeMode === 'dark' ? 'light' : 'dark')}
              className="flex items-center w-full h-[42px] rounded-lg transition-colors"
              style={{
                paddingLeft: '6px',
                paddingRight: '6px',
                gap: '8px',
                backgroundColor: 'transparent',
                color: 'hsl(var(--foreground))',
              }}
              onMouseEnter={(e) => { e.currentTarget.style.backgroundColor = 'hsl(var(--muted))' }}
              onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = 'transparent' }}
              title={themeMode === 'dark'
                ? (t('common.lightMode') || '浅色模式')
                : (t('common.darkMode') || '深色模式')}
            >
              <div className="flex-shrink-0 w-6 flex justify-center">
                {themeMode === 'dark' ? <Sun size={20} /> : <Moon size={20} />}
              </div>
              <span
                className="text-xs"
                style={{
                  opacity: sidebarOpen ? 1 : 0,
                  maxWidth: sidebarOpen ? '140px' : '0px',
                  transition: 'opacity 0.2s cubic-bezier(0.4, 0, 0.2, 1), max-width 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  display: 'block',
                  textAlign: 'left',
                }}
              >
                {themeMode === 'dark' ? (t('common.lightMode') || '浅色模式') : (t('common.darkMode') || '深色模式')}
              </span>
            </button>
          </div>

        </aside>

        {/* 收起态分组二级菜单：贴在图标右侧弹出，点击子项直接跳转，侧栏保持收起 */}
        {!sidebarOpen && navFlyout && (() => {
          const group = navigation.find(
            (item): item is NavGroup => item.type === 'group' && item.name === navFlyout.group
          )
          if (!group) return null
          return (
            <div
              data-nav-flyout
              role="menu"
              onClick={(e) => e.stopPropagation()}
              className="fixed z-[3000] min-w-[180px] rounded-lg border border-border bg-card py-1 shadow-lg"
              style={{
                left: SIDEBAR_COLLAPSED_WIDTH,
                top: navFlyout.top,
                maxHeight: '70vh',
                overflowY: 'auto',
              }}
            >
              <div className="px-3 py-1.5 text-xs text-muted-foreground whitespace-nowrap">
                {group.name}
              </div>
              {group.children.map(child => {
                const isChildActive = location.pathname === child.href
                return (
                  <Link
                    key={child.name}
                    to={child.href}
                    role="menuitem"
                    onClick={() => setNavFlyout(null)}
                    onMouseEnter={() => prefetchPage(child.href)}
                    className={`flex items-center h-[38px] mx-1 px-3 rounded-md text-sm whitespace-nowrap transition-colors ${
                      isChildActive ? '' : 'hover:bg-muted'
                    }`}
                    style={isChildActive ? {
                      backgroundColor: 'hsl(var(--primary))',
                      color: 'hsl(var(--primary-foreground))',
                    } : undefined}
                  >
                    {child.name}
                  </Link>
                )
              })}
            </div>
          )
        })()}
      </div>

      {/* 应用下载悬浮图标（仅网页端：桌面端入口已迁到自绘标题栏 WindowTitleBar）：
          可拖拽移动，默认吸附右侧中部，位置按用户持久化；点击打开下载弹窗。
          协作沟通悬浮图标在 ImHost 中，样式/尺寸与本图标保持一致 */}
      {!desktopMode && (
        <button
          onPointerDown={onAppIconPointerDown}
          onPointerMove={onAppIconPointerMove}
          onPointerUp={onAppIconPointerUp}
          className="fixed z-50 w-11 h-11 rounded-full bg-card border border-border shadow-lg flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-muted transition-colors touch-none select-none"
          style={{ left: appIconPos.x, top: appIconPos.y, cursor: 'grab' }}
          title={t('app.downloadTitle')}
        >
          <Download size={18} />
        </button>
      )}
      {/* 主内容区域 */}
      <main className="flex-1 overflow-auto flex flex-col relative z-10">

        <DesktopSyncIndicator />
        <DesktopSessionGuard />
        {children}
      </main>

      {/* 应用下载弹窗（手机APP / 电脑端）- 放在 main 外部避免地图组件层叠上下文遮挡 */}
      <AppDownloadDialog open={showAppDownload} onClose={() => setShowAppDownload(false)} />
      {/* 用户设置：修改密码统一在此（app 模式）；协作沟通入口为 im 模式（头像 + 昵称） */}
      <UserSettingsDialog
        open={showUserSettings}
        mode={userSettingsMode}
        onClose={() => setShowUserSettings(false)}
      />
      <Toaster />
      {/* 页面冒泡引导：所有登录用户；停留 3 秒触发、同刻只显示一条；登录周期内每条一次、账号累计 30 次后停止 */}
      <GuideTipsHost />
      {/* 桌面版 OTA 更新提示（网页端自动静默：接口 404） */}
      <DesktopUpdateDialog />
      {/* 后台下载完成后的「重启更新 / 稍后更新」提示 */}
      <DesktopUpdateReadyDialog />
      {/* 协作沟通：放 main 外避免地图层叠上下文裁切。网页端渲染悬浮入口 + 窗口；
          桌面端入口已迁到 WindowTitleBar（下载应用左侧），此处仅保留窗口与事件/轮询 */}
      <ImHost />
    </div>
  )
}
