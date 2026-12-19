/**
 * 百度 3D 地图的倾斜/旋转交互：
 * - 鼠标中键拖动：上下调整 pitch（倾斜），左右以光标下方地面点为轴旋转地图
 * - 方向控件：点击上/下调整倾斜、点击左/右旋转、双击中部复位视角
 */
import { useEffect, useRef, useState } from 'react'
import { screenToBd } from './baidu3dProjection'

const TILT_MAX_DEG = 80
const TILT_STEP_DEG = 15
const ROTATE_STEP_DEG = 15
const PITCH_SPEED = 0.3
const HEADING_SPEED = 0.4

export interface Baidu3DCameraControls {
  pitchDeg: number
  headingDeg: number
  setPitchDeg: React.Dispatch<React.SetStateAction<number>>
  setHeadingDeg: React.Dispatch<React.SetStateAction<number>>
  rotateViewBy: (deltaDeg: number) => void
  tiltViewBy: (deltaPitch: number) => void
  resetView: () => void
}

function normHeading(deg: number): number {
  const h = ((deg % 360) + 360) % 360
  return Math.round(h)
}

export function useBaidu3DCameraControls(
  ready: boolean,
  getEngine: () => any,
  getContainer: () => HTMLDivElement | null,
  syncAll: () => void,
): Baidu3DCameraControls {
  const [pitchDeg, setPitchDeg] = useState(0)
  const [headingDeg, setHeadingDeg] = useState(0)
  const depsRef = useRef({ getEngine, getContainer, syncAll })
  depsRef.current = { getEngine, getContainer, syncAll }

  useEffect(() => {
    if (!ready) return
    const el = getContainer()
    if (!el) return
    interface DragState {
      x: number
      y: number
      pitch: number
      heading: number
      range: number
      /** 光标下方的地面点（投影坐标）——旋转轴心 */
      pivot: [number, number] | null
      /** 起始视野中心（投影坐标） */
      centerProj: [number, number] | null
      centerGeo: [number, number] | null
    }
    let drag: DragState | null = null
    function endDrag() {
      if (!drag) return
      drag = null
      document.body.style.cursor = ''
    }
    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 1) return
      const engine = depsRef.current.getEngine()
      if (!engine) return
      e.preventDefault()
      e.stopPropagation()
      const rect = el.getBoundingClientRect()
      const bd = screenToBd(engine, e.clientX - rect.left, e.clientY - rect.top)
      let pivot: [number, number] | null = null
      if (bd) {
        try {
          const proj = engine.map.projectArrayCoordinate([bd[0], bd[1], 0])
          if (proj && Number.isFinite(proj[0]) && Number.isFinite(proj[1])) pivot = [proj[0], proj[1]]
        } catch { /* ignore */ }
      }
      let centerProj: [number, number] | null = null
      try {
        const pc = engine.map.getProjectionCenter?.()
        if (pc && Number.isFinite(pc[0]) && Number.isFinite(pc[1])) centerProj = [pc[0], pc[1]]
      } catch { /* ignore */ }
      let centerGeo: [number, number] | null = null
      try {
        const c = engine.map.getCenter?.()
        if (c && Number.isFinite(c[0]) && Number.isFinite(c[1])) centerGeo = [c[0], c[1]]
      } catch { /* ignore */ }
      drag = {
        x: e.clientX,
        y: e.clientY,
        pitch: Number(engine.map.getPitch?.() ?? 0),
        heading: Number(engine.map.getHeading?.() ?? 0),
        range: Number(engine.map.getRange?.() ?? 0),
        pivot,
        centerProj,
        centerGeo,
      }
      document.body.style.cursor = 'grabbing'
    }
    const onPointerMove = (e: PointerEvent) => {
      if (!drag) return
      const engine = depsRef.current.getEngine()
      if (!engine || (e.buttons & 4) === 0) { endDrag(); return }
      const pitch = Math.max(0, Math.min(TILT_MAX_DEG, drag.pitch + (e.clientY - drag.y) * PITCH_SPEED))
      const deltaDeg = (e.clientX - drag.x) * HEADING_SPEED
      const heading = drag.heading + deltaDeg
      let target: [number, number] | null = drag.centerGeo
      // 以光标处地面点为轴旋转：新中心 = 轴心 + R(Δ)·(原中心 - 轴心)
      if (drag.pivot && drag.centerProj) {
        const a = (deltaDeg * Math.PI) / 180
        const vx = drag.centerProj[0] - drag.pivot[0]
        const vy = drag.centerProj[1] - drag.pivot[1]
        const nx = drag.pivot[0] + Math.cos(a) * vx - Math.sin(a) * vy
        const ny = drag.pivot[1] + Math.sin(a) * vx + Math.cos(a) * vy
        try {
          const geo = engine.map.unprojectArrayCoordinate([nx, ny, 0])
          if (geo && Number.isFinite(geo[0]) && Number.isFinite(geo[1])) target = [geo[0], geo[1]]
        } catch { /* ignore */ }
      }
      if (target) {
        engine.map.lookAt(target, { heading, pitch, range: drag.range })
      } else {
        engine.map.setPitch?.(pitch)
        engine.map.setHeading?.(heading)
      }
      engine.requestRender?.()
      setPitchDeg((prev) => { const n = Math.round(pitch); return prev === n ? prev : n })
      setHeadingDeg((prev) => {
        const n = normHeading(heading)
        return prev === n ? prev : n
      })
    }
    const preventMiddleDefault = (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault()
    }
    el.addEventListener('pointerdown', onPointerDown, true)
    el.addEventListener('mousedown', preventMiddleDefault)
    el.addEventListener('auxclick', preventMiddleDefault)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', endDrag)
    window.addEventListener('pointercancel', endDrag)
    window.addEventListener('blur', endDrag)
    return () => {
      el.removeEventListener('pointerdown', onPointerDown, true)
      el.removeEventListener('mousedown', preventMiddleDefault)
      el.removeEventListener('auxclick', preventMiddleDefault)
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', endDrag)
      window.removeEventListener('pointercancel', endDrag)
      window.removeEventListener('blur', endDrag)
      document.body.style.cursor = ''
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready])

  const rotateViewBy = (deltaDeg: number) => {
    const engine = depsRef.current.getEngine()
    if (!engine) return
    const current = Number(engine.map.getHeading?.() ?? 0)
    const next = current + deltaDeg
    engine.map.setHeading?.(next)
    engine.requestRender?.()
    setHeadingDeg(normHeading(next))
  }

  const tiltViewBy = (deltaPitch: number) => {
    const engine = depsRef.current.getEngine()
    if (!engine) return
    const current = Number(engine.map.getPitch?.() ?? 0)
    const next = Math.max(0, Math.min(TILT_MAX_DEG, current + deltaPitch))
    engine.map.setPitch?.(next)
    engine.requestRender?.()
    setPitchDeg(Math.round(next))
  }

  const resetView = () => {
    const engine = depsRef.current.getEngine()
    if (!engine) return
    engine.map.setPitch?.(0)
    engine.map.setHeading?.(0)
    engine.requestRender?.()
    setPitchDeg(0)
    setHeadingDeg(0)
    depsRef.current.syncAll()
  }

  return { pitchDeg, headingDeg, setPitchDeg, setHeadingDeg, rotateViewBy, tiltViewBy, resetView }
}

export { TILT_STEP_DEG, ROTATE_STEP_DEG }
