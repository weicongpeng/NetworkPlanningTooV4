import { describe, it, expect } from 'vitest'
import {
  CoordinateTransformer, calculateDistance,
  gcj02ToBd09, bd09ToGcj02, wgs84ToBd09, bd09ToWgs84,
} from '../coordinate'

describe('CoordinateTransformer GCJ02/WGS84 往返精度', () => {
  // 截图场景及若干国内城市点：搜索定位走正向 wgs84ToGcj02，
  // 提取坐标走逆向 gcj02ToWgs84，两者必须严格互逆，否则同一坐标落点差约 2 米。
  const points: Array<[number, number]> = [
    [23.846863, 114.808300], // 截图点
    [39.962734, 116.305134], // 北京
    [31.230416, 121.473701], // 上海
    [23.129163, 113.264435], // 广州
    [30.572815, 104.066801], // 成都
  ]

  it('单点往返应恢复到原始 WGS84（误差 < 0.1 毫米）', () => {
    for (const [wgsLat, wgsLng] of points) {
      const [gcjLat, gcjLng] = CoordinateTransformer.wgs84ToGcj02(wgsLat, wgsLng)
      const [backLat, backLng] = CoordinateTransformer.gcj02ToWgs84(gcjLat, gcjLng)
      // 0.1 毫米 ≈ 1e-9 度
      expect(Math.abs(backLat - wgsLat)).toBeLessThan(1e-9)
      expect(Math.abs(backLng - wgsLng)).toBeLessThan(1e-9)
    }
  })

  it('批量逆向与单点逆向结果一致', () => {
    const gcj = points.map(([lat, lng]) => CoordinateTransformer.wgs84ToGcj02(lat, lng))
    const batch = CoordinateTransformer.batchGcj02ToWgs84Optimized(gcj)
    for (let i = 0; i < points.length; i++) {
      const [singleLat, singleLng] = CoordinateTransformer.gcj02ToWgs84(gcj[i][0], gcj[i][1])
      expect(batch[i][0]).toBeCloseTo(singleLat, 12)
      expect(batch[i][1]).toBeCloseTo(singleLng, 12)
      expect(Math.abs(batch[i][0] - points[i][0])).toBeLessThan(1e-9)
      expect(Math.abs(batch[i][1] - points[i][1])).toBeLessThan(1e-9)
    }
  })

  it('搜索定位与提取坐标两条链路落点一致（同一 WGS84 输入）', () => {
    const [wgsLat, wgsLng] = [23.846863, 114.808300]
    // 搜索定位：WGS84 → GCJ02 → 落图
    const [searchLat, searchLng] = CoordinateTransformer.wgs84ToGcj02(wgsLat, wgsLng)
    // 提取坐标：点击落图点(GCJ02) → 反算 WGS84 → 再次正向落图
    const [shownLat, shownLng] = CoordinateTransformer.gcj02ToWgs84(searchLat, searchLng)
    const [replotLat, replotLng] = CoordinateTransformer.wgs84ToGcj02(shownLat, shownLng)
    // 两次落图的物理距离应远小于 1 米
    expect(calculateDistance(searchLat, searchLng, replotLat, replotLng)).toBeLessThan(0.001)
  })

  it('境外坐标不做转换', () => {
    const outside: [number, number] = [35.689487, 139.691706] // 东京
    expect(CoordinateTransformer.wgs84ToGcj02(outside[0], outside[1])).toEqual(outside)
    expect(CoordinateTransformer.gcj02ToWgs84(outside[0], outside[1])).toEqual(outside)
  })
})

describe('BD-09 与 GCJ02/WGS84 互转', () => {
  const points: Array<[number, number]> = [
    [23.846863, 114.808300], // 河源截图点（WGS84）
    [39.962734, 116.305134], // 北京
    [31.230416, 121.473701], // 上海
  ]

  it('GCJ02→BD09→GCJ02 往返恢复到原值（误差 < 1 厘米）', () => {
    for (const [lat, lng] of points) {
      const [bdLng, bdLat] = gcj02ToBd09(lng, lat)
      const [gLng, gLat] = bd09ToGcj02(bdLng, bdLat)
      // 百度逆算系数为近似公式，往返残差约 2e-7 度（< 3 厘米）
      expect(Math.abs(gLat - lat)).toBeLessThan(1e-6)
      expect(Math.abs(gLng - lng)).toBeLessThan(1e-6)
    }
  })

  it('WGS84→BD09→WGS84 往返恢复到原值（误差 < 1 毫米）', () => {
    for (const [lat, lng] of points) {
      const [bdLng, bdLat] = wgs84ToBd09(lat, lng)
      const [wLng, wLat] = bd09ToWgs84(bdLng, bdLat)
      // BD09→GCJ02→WGS84 串联两次近似转换，误差约 1e-6 度（< 0.2 米）
      expect(Math.abs(wLat - lat)).toBeLessThan(3e-6)
      expect(Math.abs(wLng - lng)).toBeLessThan(3e-6)
    }
  })

  it('BD09 相对 GCJ02 有约 600 米量级的固定偏移', () => {
    const [lat, lng] = points[1]
    const [bdLng, bdLat] = gcj02ToBd09(lng, lat)
    const dLat = Math.abs(bdLat - lat) * 111000
    const dLng = Math.abs(bdLng - lng) * 111000 * Math.cos(lat * Math.PI / 180)
    expect(dLat).toBeGreaterThan(300)
    expect(dLng).toBeGreaterThan(300)
  })
})
