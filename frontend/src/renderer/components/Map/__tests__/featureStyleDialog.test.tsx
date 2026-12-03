/**
 * FeatureStyleDialog 中心点展示回归测试
 *
 * 覆盖修复：内部几何/命中均为渲染坐标（GCJ02），弹窗“中心点”此前直接展示
 * GCJ02，与用户可见的 WGS84 口径相差 100~700 米。
 */
import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import FeatureStyleDialog from '../FeatureStyleDialog'
import { wgs84ToGcj02 } from '../../../utils/coordinate'
import '../../../i18n'

describe('FeatureStyleDialog 中心点坐标系', () => {
  it('点要素中心点按 WGS84 展示（内部 GCJ02 需逆转换）', () => {
    const wgsLat = 22.5428
    const wgsLng = 114.0596
    const [gcjLat, gcjLng] = wgs84ToGcj02(wgsLat, wgsLng)

    render(
      <FeatureStyleDialog
        open
        data={{
          layerId: '',
          layerName: '测试图层',
          name: '测试点',
          geometry: { type: 'Point', coordinates: [gcjLng, gcjLat] },
          properties: {},
          editable: false,
        }}
        onClose={() => {}}
      />,
    )

    const value = screen.getByText('中心点').nextElementSibling
    expect(value?.textContent).toBe(`${wgsLng.toFixed(6)}, ${wgsLat.toFixed(6)}`)
  })
})

describe('FeatureStyleDialog 双击打开后的选区清理', () => {
  it('弹窗打开时清除残留文本选区，避免属性标签全部高亮', () => {
    const removeAllRanges = vi.fn()
    vi.spyOn(window, 'getSelection').mockReturnValue({ removeAllRanges } as any)
    try {
      render(
        <FeatureStyleDialog
          open
          data={{
            layerId: '',
            layerName: '测试图层',
            name: '测试面',
            geometry: { type: 'Polygon', coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] },
            properties: {},
            editable: false,
          }}
          onClose={() => {}}
        />,
      )
      expect(removeAllRanges).toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })
})

describe('FeatureStyleDialog 长度展示', () => {
  it('线要素长度只显示单个 km 值（不拼接"公里"重复单位）', () => {
    render(
      <FeatureStyleDialog
        open
        data={{
          layerId: '',
          layerName: '测试图层',
          name: '测试线',
          geometry: { type: 'LineString', coordinates: [[114.0596, 22.5428], [114.0696, 22.5428]] },
          properties: {},
          editable: false,
        }}
        onClose={() => {}}
      />,
    )
    const label = screen.getByText('长度')
    const value = label.nextElementSibling?.textContent || ''
    expect(value).toMatch(/^[\d.]+ km$/)
    expect(value).not.toContain('公里')
  })
})
