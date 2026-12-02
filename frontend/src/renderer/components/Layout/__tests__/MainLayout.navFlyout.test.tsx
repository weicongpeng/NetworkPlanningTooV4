import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

const authState = vi.hoisted(() => ({
  state: {
    user: { id: 1, username: 'admin', is_admin: true, city: '河源', operator: '电信' },
    isAuthenticated: true,
    logout: vi.fn(),
    desktopMode: false,
  },
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
    i18n: { language: 'zh' },
  }),
}))

vi.mock('../../../store/authStore', () => {
  const useAuthStore = (selector?: (s: typeof authState.state) => unknown) =>
    selector ? selector(authState.state) : authState.state
  return { useAuthStore }
})

vi.mock('../../../store/themeStore', () => ({
  useThemeStore: () => ({ themeMode: 'light', setThemeMode: vi.fn() }),
}))

vi.mock('../../../store/mapStore', () => ({ reloadUserMapSettings: vi.fn() }))
vi.mock('../../../pageLoaders', () => ({ prefetchPage: vi.fn() }))
vi.mock('../Im/userSettingsBus', () => ({ USER_SETTINGS_EVENT: 'user-settings' }))

vi.mock('../Toaster', () => ({ Toaster: () => null }))
vi.mock('../UserOnlineBubble', () => ({ UserOnlineBubble: () => null }))
vi.mock('../GuideTipsHost', () => ({ GuideTipsHost: () => null }))
vi.mock('../Im/ImHost', () => ({ ImHost: () => null }))
vi.mock('../DesktopUpdateDialog', () => ({ DesktopUpdateDialog: () => null }))
vi.mock('../DesktopUpdateReadyDialog', () => ({ DesktopUpdateReadyDialog: () => null }))
vi.mock('../DesktopSyncIndicator', () => ({ DesktopSyncIndicator: () => null }))
vi.mock('../desktopStatusLabel', () => ({ useDesktopStatusLabel: () => null }))
vi.mock('../DesktopSessionGuard', () => ({ DesktopSessionGuard: () => null }))
vi.mock('../AppDownloadDialog', () => ({ AppDownloadDialog: () => null }))
vi.mock('../UserSettingsDialog', () => ({ UserSettingsDialog: () => null }))
vi.mock('../Im/ImAvatar', () => ({ ImAvatar: () => null }))

import { MainLayout } from '../MainLayout'

function LocationProbe() {
  const loc = useLocation()
  return <span data-testid="path">{loc.pathname}</span>
}

function renderLayout() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <Routes>
        <Route path="*" element={<MainLayout><LocationProbe /></MainLayout>} />
      </Routes>
    </MemoryRouter>
  )
}

describe('MainLayout 收起态分组二级菜单', () => {
  it('点击分组图标弹出二级菜单，侧栏保持收起，子项可直接点击跳转', () => {
    renderLayout()
    const aside = document.querySelector('aside') as HTMLElement

    fireEvent.click(screen.getByText('网优引擎'))
    expect(aside.style.width).toBe('42px')

    fireEvent.click(document.querySelector('[data-nav-group]') as HTMLElement)

    expect(aside.style.width).toBe('42px')
    const menu = screen.getByRole('menu')
    const pciLink = menu.querySelector('a[href="/pci"]') as HTMLAnchorElement
    expect(pciLink).toBeTruthy()

    fireEvent.click(pciLink)
    expect(screen.getByTestId('path').textContent).toBe('/pci')
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('当前页面对应的二级菜单项 hover 时保持蓝底高亮，不被刷成浅底白字', () => {
    render(
      <MemoryRouter initialEntries={['/pci']}>
        <Routes>
          <Route path="*" element={<MainLayout><LocationProbe /></MainLayout>} />
        </Routes>
      </MemoryRouter>
    )
    fireEvent.click(screen.getByText('网优引擎'))
    fireEvent.click(document.querySelector('[data-nav-group]') as HTMLElement)

    const menu = screen.getByRole('menu')
    const activeLink = menu.querySelector('a[href="/pci"]') as HTMLAnchorElement
    const idleLink = menu.querySelector('a[href="/neighbor"]') as HTMLAnchorElement
    const activeBackground = activeLink.style.backgroundColor

    fireEvent.mouseEnter(activeLink)
    expect(activeLink.style.backgroundColor).toBe(activeBackground)
    expect(activeLink.className).not.toContain('hover:bg-muted')

    fireEvent.mouseEnter(idleLink)
    expect(idleLink.className).toContain('hover:bg-muted')
  })

  it('再次点击同一分组关闭浮层；展开态下点击分组仍走原有的子菜单折叠逻辑', () => {
    renderLayout()
    const aside = document.querySelector('aside') as HTMLElement
    const groupBtn = document.querySelector('[data-nav-group]') as HTMLElement

    fireEvent.click(screen.getByText('网优引擎'))
    fireEvent.click(groupBtn)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.click(groupBtn)
    expect(screen.queryByRole('menu')).toBeNull()

    fireEvent.click(screen.getByText('网优引擎'))
    expect(aside.style.width).not.toBe('42px')
    fireEvent.click(groupBtn)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
