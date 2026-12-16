/** 多系列折线图：图例分两行展示，并留出足够底部空间给旋转后的时间轴标签。 */
import { describe, expect, it } from 'vitest'

import { buildOption } from '../Charts'

const colors = {
  text: '#8b95a5', axis: '#4a4f57', grid: '#4a4f57', split: '#3a3f47',
  tooltipBg: '#34383f', tooltipBorder: '#4a4f57', tooltipText: '#e6ebf2',
}

describe('AssistantChart 图例布局', () => {
  it('多系列时图例分两行，时间轴标签仍保留旋转空间', () => {
    const chart = {
      type: 'line',
      x: { categories: Array.from({ length: 12 }, (_, i) => `2026-08-${i + 1}`) },
      series: [
        { name: 'RRC连接建立成功率', data: [1, 2, 3] },
        { name: '掉线率', data: [3, 2, 1] },
      ],
    }
    const option = buildOption(chart as any, colors as any)

    expect(Array.isArray(option.legend)).toBe(true)
    expect(option.legend).toHaveLength(2)
    expect(option.legend.every((row: any) => row.type === 'plain')).toBe(true)
    expect(option.legend[0].data).toHaveLength(1)
    expect(option.legend[1].data).toHaveLength(1)
    expect(option.grid.bottom).toBe(64)
    expect(option.xAxis.axisLabel.rotate).toBe(30)
  })

  it('单系列时不渲染图例', () => {
    const chart = {
      type: 'line',
      x: { categories: ['2026-08-01'] },
      series: [{ name: '掉线率', data: [1] }],
    }
    expect(buildOption(chart as any, colors as any).legend).toBeUndefined()
  })
})
