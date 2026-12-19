import { describe, it, expect } from 'vitest'
import { computeEdgePanOffset } from '../edgePan'

describe('computeEdgePanOffset 贴边自动平移速度', () => {
  const W = 800
  const H = 600

  it('中心区域不平移', () => {
    expect(computeEdgePanOffset(W / 2, H / 2, W, H)).toEqual({ dx: 0, dy: 0 })
  })

  it('贴右/下边缘向正方向平移，贴左/上边缘向负方向平移', () => {
    expect(computeEdgePanOffset(790, 300, W, H).dx).toBeGreaterThan(0)
    expect(computeEdgePanOffset(10, 300, W, H).dx).toBeLessThan(0)
    expect(computeEdgePanOffset(400, 590, W, H).dy).toBeGreaterThan(0)
    expect(computeEdgePanOffset(400, 10, W, H).dy).toBeLessThan(0)
  })

  it('越靠近边缘速度越大', () => {
    const near = computeEdgePanOffset(795, 300, W, H).dx
    const far = computeEdgePanOffset(760, 300, W, H).dx
    expect(near).toBeGreaterThan(far)
    expect(far).toBeGreaterThan(0)
  })

  it('角落同时触发横向与纵向平移', () => {
    const { dx, dy } = computeEdgePanOffset(2, 2, W, H)
    expect(dx).toBeLessThan(0)
    expect(dy).toBeLessThan(0)
  })

  it('无效尺寸返回零，不产生平移', () => {
    expect(computeEdgePanOffset(0, 0, 0, 0)).toEqual({ dx: 0, dy: 0 })
  })

  it('左侧面板遮挡时，左边界以面板右边缘为准：贴面板右边缘平移，远离则不平移', () => {
    const inset = 480
    // 贴面板右边缘（原本的容器左缘 0 已被遮挡）触发向左平移
    expect(computeEdgePanOffset(490, 300, W, H, inset).dx).toBeLessThan(0)
    // 面板内部区域同样向左平移（地图 mousemove 实际不会落在面板上，属无害兜底）
    expect(computeEdgePanOffset(300, 300, W, H, inset).dx).toBeLessThan(0)
    // 远离面板右边缘不平移
    expect(computeEdgePanOffset(600, 300, W, H, inset).dx).toBe(0)
  })

  it('leftInset 不影响右/上/下边缘判定', () => {
    expect(computeEdgePanOffset(790, 300, W, H, 480).dx).toBeGreaterThan(0)
    expect(computeEdgePanOffset(400, 10, W, H, 480).dy).toBeLessThan(0)
  })
})
