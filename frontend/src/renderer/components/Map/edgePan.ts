/**
 * 圈选绘制时的"光标贴边自动平移"速度计算（2D Leaflet / 3D Cesium 共用）。
 *
 * 纯函数：输入光标在地图容器内的像素坐标与容器尺寸，输出本帧的平移像素量。
 * 越靠近边缘平移越快，中心区域返回 0（不平移）；方向为"地图中心移动方向"，
 * 即光标贴右边缘时 dx>0（看到更右侧的内容），贴下边缘时 dy>0。
 */
export interface EdgePanOffset {
  dx: number
  dy: number
}

/**
 * 左侧被控制面板遮挡的宽度（面板右边缘相对地图容器左边缘的 x）。
 * 面板是覆盖在地图上的浮层，贴左时 x=0 完全被挡，左平移必须改以面板右边缘为边界；
 * 面板被拖到容器右半侧时不再视为左遮挡，避免整个地图都被判为"贴左"。
 */
export function getLeftPanelInset(container: HTMLElement | null | undefined): number {
  if (!container || typeof document === 'undefined') return 0
  const panel = document.querySelector('[data-testid="layer-panel"]')
  if (!panel) return 0
  const cr = container.getBoundingClientRect()
  const pr = panel.getBoundingClientRect()
  const inset = pr.right - cr.left
  if (!Number.isFinite(inset) || inset <= 0 || inset >= cr.width) return 0
  // 仅当面板贴左边界时生效；被拖到中间/右侧后不再视为"左侧控制面板"
  return pr.left - cr.left <= 8 ? inset : 0
}

export function computeEdgePanOffset(
  x: number,
  y: number,
  width: number,
  height: number,
  leftInset: number = 0,
  edgePx: number = 56,
  maxSpeedPx: number = 16,
): EdgePanOffset {
  if (width <= 0 || height <= 0) return { dx: 0, dy: 0 }
  const inset = Math.max(0, Math.min(leftInset, width - 1))

  // 容器（扣除左侧面板遮挡后）过小时收窄边缘带，避免左右/上下带重叠导致中心区域也被判为贴边
  const edge = Math.min(edgePx, (width - inset) / 3, height / 3)
  if (edge <= 0) return { dx: 0, dy: 0 }

  const along = (pos: number, lo: number, hi: number): number => {
    if (pos < lo + edge) return -maxSpeedPx * (1 - Math.max(0, Math.min((pos - lo) / edge, 1)))
    if (pos > hi - edge) return maxSpeedPx * (1 - Math.max(0, Math.min((hi - pos) / edge, 1)))
    return 0
  }

  return { dx: along(x, inset, width), dy: along(y, 0, height) }
}
