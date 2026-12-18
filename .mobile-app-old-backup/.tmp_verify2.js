// 用船塘镇真实坐标验证后端坐标的坐标系
// 船塘镇政府中心（参考1，地图通用）：114.945557, 24.162165
// 参考2（maps4gis）：114.93306, 24.18441
// 后端站点 24.196389,114.962777 in WGS84 or GCJ02?

function outOfChina(lat, lng) { return (lng < 72.004 || lng > 137.8347) || (lat < 0.8293 || lat > 55.8271); }
function transformLat(lng, lat) {
  let ret = -100.0 + 2.0 * lng + 3.0 * lat + 0.2 * lat * lat + 0.1 * lng * lat + 0.2 * Math.sqrt(Math.abs(lng));
  ret += (20.0 * Math.sin(6.0 * lng * Math.PI) + 20.0 * Math.sin(2.0 * lng * Math.PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(lat * Math.PI) + 40.0 * Math.sin(lat / 3.0 * Math.PI)) * 2.0 / 3.0;
  ret += (160.0 * Math.sin(lat / 12.0 * Math.PI) + 320 * Math.sin(lat * Math.PI / 30.0)) * 2.0 / 3.0;
  return ret;
}
function transformLng(lng, lat) {
  let ret = 300.0 + lng + 2.0 * lat + 0.1 * lng * lng + 0.1 * lng * lat + 0.1 * Math.sqrt(Math.abs(lng));
  ret += (20.0 * Math.sin(6.0 * lng * Math.PI) + 20.0 * Math.sin(2.0 * lng * Math.PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(lng * Math.PI) + 40.0 * Math.sin(lng / 3.0 * Math.PI)) * 2.0 / 3.0;
  ret += (150.0 * Math.sin(lng / 12.0 * Math.PI) + 300.0 * Math.sin(lng / 30.0 * Math.PI)) * 2.0 / 3.0;
  return ret;
}
function wgs84ToGcj02(lat, lng) {
  if (outOfChina(lat, lng)) return [lat, lng];
  let dlat = transformLat(lng - 105.0, lat - 35.0);
  let dlng = transformLng(lng - 105.0, lat - 35.0);
  const radlat = lat / 180.0 * Math.PI;
  let magic = Math.sin(radlat);
  magic = 1 - 0.00669342162296594323 * magic * magic;
  const sqrtmagic = Math.sqrt(magic);
  dlat = (dlat * 180.0) / ((6378245.0 * (1 - 0.00669342162296594323)) / (magic * sqrtmagic) * Math.PI);
  dlng = (dlng * 180.0) / (6378245.0 / sqrtmagic * Math.cos(radlat) * Math.PI);
  return [lat + dlat, lng + dlng];
}
function gcj02ToWgs84(lat, lng) {
  if (outOfChina(lat, lng)) return [lat, lng];
  let wgsLat = lat, wgsLng = lng;
  for (let i = 0; i < 5; i++) {
    const [gLat, gLng] = wgs84ToGcj02(wgsLat, wgsLng);
    wgsLat -= (gLat - lat); wgsLng -= (gLng - lng);
  }
  return [wgsLat, wgsLng];
}
function dist(lat1, lon1, lat2, lon2) {
  var R = 6371000; var dLat = (lat2 - lat1) * Math.PI / 180; var dLon = (lon2 - lon1) * Math.PI / 180;
  var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// 船塘镇政府中心（真实位置基准，源自公开数据）
const refLat = 24.162165, refLng = 114.945557;
// 后端站点"船塘流石3"
const bkLat = 24.196389, bkLng = 114.962777;

console.log('=== 参照: 船塘镇政府中心 (assumed WGS84 by map sources) ===');
console.log('   若船塘镇坐标是 WGS84 → GCJ: ' + JSON.stringify(wgs84ToGcj02(refLat, refLng).map(v => v.toFixed(6))));
console.log('   若船塘镇坐标是 GCJ → WGS: ' + JSON.stringify(gcj02ToWgs84(refLat, refLng).map(v => v.toFixed(6))));

console.log('\n=== 后端站点坐标两种解读 ===');
console.log('   当WGS84画: GCJ=' + JSON.stringify(wgs84ToGcj02(bkLat, bkLng).map(v => v.toFixed(6))));
console.log('   当GCJ画: WGS=' + JSON.stringify(gcj02ToWgs84(bkLat, bkLng).map(v => v.toFixed(6))));

console.log('\n=== 与镇政府中心距离 ===');
const [bkGcjLat, bkGcjLng] = wgs84ToGcj02(bkLat, bkLng);
console.log('   后端坐标->GCJ(当WGS84) 距镇政府: ' + dist(bkGcjLat, bkGcjLng, refLat, refLng).toFixed(0) + 'm');
console.log('   后端坐标本身 距镇政府: ' + dist(bkLat, bkLng, refLat, refLng).toFixed(0) + 'm');