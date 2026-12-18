/** 诊断报告内嵌地图：滚轮默认只滚动整页，点击地图后才接管滚轮缩放。 */
import { describe, expect, it, beforeEach, vi } from 'vitest'
import { render } from '@testing-library/react'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

class ResizeObserverMock {
  observe() {}
  disconnect() {}
}

import { MiniMap } from '../MiniMap'

describe('MiniMap 滚轮缩放门控', () => {
  beforeEach(() => {
    ;(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverMock
  })

  function setup() {
    const view = render(
      <MiniMap cellName="A1" initialNearbyData={{ found: false, sectors: [] } as any} />,
    )
    const container = view.container.querySelector('[data-report-minimap="1"]') as HTMLElement
    return { container, map: (container as any).__nptMapSnapshot.map }
  }

  it('初始禁用滚轮缩放，光标经过地图只滚动整页', () => {
    expect(setup().map.scrollWheelZoom.enabled()).toBe(false)
  })

  it('点击地图后才启用滚轮缩放', () => {
    const { map } = setup()
    map.fire('click')
    expect(map.scrollWheelZoom.enabled()).toBe(true)
  })

  it('光标移出地图即失活，再次经过滚轮不会缩放', () => {
    const { container, map } = setup()
    map.fire('click')
    expect(map.scrollWheelZoom.enabled()).toBe(true)
    container.dispatchEvent(new MouseEvent('mouseleave'))
    expect(map.scrollWheelZoom.enabled()).toBe(false)
  })
})
