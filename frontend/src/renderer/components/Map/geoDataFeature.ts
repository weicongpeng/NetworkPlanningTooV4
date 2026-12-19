/**
 * 地理化数据（Excel 行）→ GeoJSON Feature（WGS84）。
 *
 * 对等 2D `GeoDataLayer._renderSectors`：
 * - 扇区型文件（`geometryType/type === 'sector'`）且非全向/非室内/非低 zoom → 扇形（半径 80 米）
 * - 其余（点型文件、方位角 360°、室内小区、低 zoom）→ 点
 * Cesium 与百度 3D 共用同一份几何口径，各自再做源坐标系到引擎坐标系的转换。
 */
import { geoDataSectorRing, isGeoDataDot } from './cesium/cesiumGeoJson'

export function buildGeoDataFeature(
  file: { geometryType?: string; type?: string },
  row: any,
  zoom: number,
): any {
  const isSectorFile = file.geometryType === 'sector' || file.type === 'sector'
  if (isSectorFile && !isGeoDataDot(row, zoom)) {
    const azimuth = row.azimuth ?? 0
    const beamwidth = row.beamwidth || 65
    return {
      type: 'Feature',
      geometry: {
        type: 'Polygon',
        coordinates: [geoDataSectorRing(row.latitude, row.longitude, azimuth, beamwidth)],
      },
      properties: row,
    }
  }
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [row.longitude, row.latitude] },
    properties: row,
  }
}
