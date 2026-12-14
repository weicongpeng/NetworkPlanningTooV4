/**
 * FeatureStyleDialog 中心点展示回归测试
 *
 * 覆盖修复：内部几何/命中均为渲染坐标（GCJ02），弹窗“中心点”此前直接展示
 * GCJ02，与用户可见的 WGS84 口径相差 100~700 米。
 */
import { describe, it, expect, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import FeatureStyleDialog from '../FeatureStyleDialog'
import { DIRECTION_LINE_SHAPE } from '../lineArrows'
import { useLayerEditStore } from '../../../store/layerEditStore'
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

describe('FeatureStyleDialog 方向线形状选项', () => {
  const lineGeometry = { type: 'LineString', coordinates: [[114.0596, 22.5428], [114.0696, 22.5428]] }

  it('线要素形状下拉包含方向线，且不再显示独立复选框', () => {
    render(
      <FeatureStyleDialog
        open
        data={{
          layerId: 'L1',
          layerName: '测试图层',
          name: '测试线',
          geometry: lineGeometry,
          properties: { _editStyle: { arrow: true } },
          editable: false,
        }}
        onClose={() => {}}
      />,
    )

    const select = screen.getByRole('combobox') as HTMLSelectElement
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual([
      '实线', '虚线', '长虚线', '点线', '方向线',
    ])
    expect(select.value).toBe(DIRECTION_LINE_SHAPE)
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('选择方向线后按 arrow 标记保存并清空线型', () => {
    const updateFeatureStyle = vi.spyOn(useLayerEditStore.getState(), 'updateFeatureStyle')
    try {
      render(
        <FeatureStyleDialog
          open
          data={{
            layerId: 'L1',
            editId: 'e1',
            geometry: lineGeometry,
            properties: {},
            editable: true,
          }}
          onClose={() => {}}
        />,
      )
      fireEvent.change(screen.getByRole('combobox'), { target: { value: DIRECTION_LINE_SHAPE } })
      fireEvent.click(screen.getByRole('button', { name: '应用' }))

      expect(updateFeatureStyle).toHaveBeenCalledWith(
        'L1', 'e1', expect.objectContaining({ arrow: true, dashArray: '' }),
      )
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('从方向线切回其它形状时关闭 arrow 标记', () => {
    const updateFeatureStyle = vi.spyOn(useLayerEditStore.getState(), 'updateFeatureStyle')
    try {
      render(
        <FeatureStyleDialog
          open
          data={{
            layerId: 'L1',
            editId: 'e1',
            geometry: lineGeometry,
            properties: { _editStyle: { arrow: true, dashArray: '' } },
            editable: true,
          }}
          onClose={() => {}}
        />,
      )
      fireEvent.change(screen.getByRole('combobox'), { target: { value: '5,5' } })
      fireEvent.click(screen.getByRole('button', { name: '应用' }))

      expect(updateFeatureStyle).toHaveBeenCalledWith(
        'L1', 'e1', expect.objectContaining({ arrow: false, dashArray: '5,5' }),
      )
    } finally {
      vi.restoreAllMocks()
    }
  })
})
