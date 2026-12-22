import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

import { LayerAttributeConfig } from '../LayerAttributeConfig'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const COLUMNS = ['小区名称', '经度', '纬度', '方位角', 'PCI']

function setup(selectedFields: Record<string, string> = {}) {
  const onSelectedFieldsChange = vi.fn()
  const onFieldMappingsChange = vi.fn()
  render(
    <LayerAttributeConfig
      columns={COLUMNS}
      includeAzimuth={false}
      selectedFields={selectedFields}
      onSelectedFieldsChange={onSelectedFieldsChange}
      fieldMappings={{}}
      onFieldMappingsChange={onFieldMappingsChange}
    />,
  )
  return { onSelectedFieldsChange, onFieldMappingsChange }
}

describe('LayerAttributeConfig 图层属性', () => {
  it('渲染图层属性标题与全选复选框', () => {
    setup()
    expect(screen.getByText('layer.selectAttributes')).toBeTruthy()
    expect(screen.getByText('common.selectAll')).toBeTruthy()
  })

  it('全选勾选 → 全部列选中', () => {
    const { onSelectedFieldsChange } = setup()
    const selectAll = screen.getByLabelText('common.selectAll') as HTMLInputElement
    expect(selectAll.checked).toBe(false)

    fireEvent.click(selectAll)
    expect(onSelectedFieldsChange).toHaveBeenLastCalledWith(
      Object.fromEntries(COLUMNS.map(c => [c, c])),
    )
  })

  it('全部选中时全选为勾选态，取消勾选 → 全部不选中', () => {
    const { onSelectedFieldsChange } = setup(Object.fromEntries(COLUMNS.map(c => [c, c])))
    const selectAll = screen.getByLabelText('common.selectAll') as HTMLInputElement
    expect(selectAll.checked).toBe(true)

    fireEvent.click(selectAll)
    expect(onSelectedFieldsChange).toHaveBeenLastCalledWith({})
  })

  it('单个勾选逻辑不变，部分选中时全选不勾选', () => {
    const { onSelectedFieldsChange } = setup({ PCI: 'PCI' })
    const selectAll = screen.getByLabelText('common.selectAll') as HTMLInputElement
    expect(selectAll.checked).toBe(false)

    fireEvent.click(screen.getByLabelText('小区名称'))
    expect(onSelectedFieldsChange).toHaveBeenLastCalledWith({ PCI: 'PCI', 小区名称: '小区名称' })

    fireEvent.click(screen.getByLabelText('PCI'))
    expect(onSelectedFieldsChange).toHaveBeenLastCalledWith({})
  })
})
