/**
 * 诊断报告基础工参内嵌小地图：目标小区 + 周边 4G/5G 扇区。
 * 数据来自 /assistant/map/nearby（WGS84），渲染前纠偏为 GCJ02 交高德底图。
 * 扇区几何沿用网页端口径：固定 70m/35°，室分半径减半；半径档位只控制查询范围。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View, Text, StyleSheet, ActivityIndicator, Modal, TouchableOpacity,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { WebView } from 'react-native-webview';

import { AMAP_KEY } from '../Map/MapView';
import { DARK_COLORS, LIGHT_COLORS } from '../Profile/ProfileUi';
import {
  assistantApi, DEFAULT_MINI_MAP_RADIUS_KM, MINI_MAP_RADIUS_OPTIONS,
  type MapSector, type NearbyMapResponse,
} from '../../services/assistantApi';
import { useMapStore } from '../../store/mapStore';
import { wgs84ToGcj02 } from '../../utils/coordinate';

interface HtmlSector {
  lat: number;
  lng: number;
  cell_name: string;
  network_type: string;
  azimuth: number;
  beamwidth: number;
  cover_type: number;
  is_target: boolean;
  color: string;
  distance_km: number;
}

interface MapPayload {
  center: [number, number];
  sectors: HtmlSector[];
  labeled: HtmlSector[];
}

const NET_COLORS: Record<string, string> = { NR: '#2563eb', LTE: '#16a34a' };
const TARGET_COLOR = '#dc2626';
const SECTOR_RADIUS_M = 70;
const SECTOR_BEAMWIDTH_DEG = 35;
const METERS_PER_LAT_DEG = 111319.9;

function sectorColor(s: MapSector): string {
  if (s.is_target) return TARGET_COLOR;
  return NET_COLORS[(s.network_type || '').toUpperCase()] || '#6b7280';
}

function toPayload(res: NearbyMapResponse): MapPayload | null {
  if (!res.found || !res.sectors?.length) return null;
  const centerWgs = res.center || [res.sectors[0].longitude, res.sectors[0].latitude];
  const [centerLat, centerLng] = wgs84ToGcj02(Number(centerWgs[1]), Number(centerWgs[0]));
  const sectors: HtmlSector[] = res.sectors.map((s) => {
    const [lat, lng] = wgs84ToGcj02(Number(s.latitude), Number(s.longitude));
    return {
      lat, lng,
      cell_name: s.cell_name,
      network_type: s.network_type || '',
      azimuth: Number(s.azimuth ?? 0),
      beamwidth: Number(s.beamwidth ?? SECTOR_BEAMWIDTH_DEG),
      cover_type: Number(s.cell_cover_type ?? 0),
      is_target: !!s.is_target,
      color: sectorColor(s),
      distance_km: Number(s.distance_km ?? 0),
    };
  });
  const labeled = [...sectors]
    .sort((a, b) => Number(b.is_target) - Number(a.is_target) || a.distance_km - b.distance_km)
    .slice(0, 6);
  return { center: [centerLng, centerLat], sectors, labeled };
}

function buildHtml(payload: MapPayload, dark: boolean): string {
  const data = JSON.stringify(payload).replace(/</g, '\\u003c');
  const textColor = dark ? '#E8E6E3' : '#1A1A1A';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
<style>html,body{margin:0;height:100%;overflow:hidden}#map{width:100%;height:100%}.amap-logo,.amap-copyright{display:none!important}</style>
<script>
var DATA=${data};
function destination(lat,lng,azimuth,distance){
 var az=azimuth*Math.PI/180;
 return [lat+distance*Math.cos(az)/111319.9,
   lng+distance*Math.sin(az)/(111319.9*Math.cos(lat*Math.PI/180))];
}
function sectorRing(s){
 if(s.cover_type===4)return null;
 var ring=[[s.lng,s.lat]];
 var start=s.azimuth-${SECTOR_BEAMWIDTH_DEG}/2,end=s.azimuth+${SECTOR_BEAMWIDTH_DEG}/2;
 for(var i=0;i<=8;i++){
  var p=destination(s.lat,s.lng,start+(end-start)*i/8,${SECTOR_RADIUS_M});
  ring.push([p[1],p[0]]);
 }
 ring.push([s.lng,s.lat]);
 return ring;
}
function escapeHtml(text){
 return String(text).replace(/[&<>"']/g,function(c){
  return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
 });
}
/* 地图操作时通知 RN 暂停外层 ScrollView，避免缩放/平移与页面滚动抢手势 */
function notifyInteraction(active){
 if(window.ReactNativeWebView)window.ReactNativeWebView.postMessage(JSON.stringify({type:'mapInteraction',active:active}));
}
document.addEventListener('touchstart',function(){notifyInteraction(true);},{capture:true,passive:true});
['touchend','touchcancel'].forEach(function(evt){
 document.addEventListener(evt,function(){notifyInteraction(false);},{capture:true,passive:true});
});
window.onAMapLoaded=function(){
 if(!window.AMap)return;
 var map=new AMap.Map('map',{zoom:15,center:DATA.center,viewMode:'2D',resizeEnable:true});
 DATA.sectors.forEach(function(s){
  var overlay;
  if(s.cover_type===4){
   overlay=new AMap.Circle({center:[s.lng,s.lat],radius:${SECTOR_RADIUS_M / 2},
    fillColor:s.color,fillOpacity:s.is_target?0.35:0.2,strokeColor:s.color,strokeWeight:1});
  }else{
   overlay=new AMap.Polygon({path:sectorRing(s),fillColor:s.color,
    fillOpacity:s.is_target?0.35:0.2,strokeColor:s.color,strokeWeight:1});
  }
  map.add(overlay);
  map.add(new AMap.CircleMarker({center:[s.lng,s.lat],radius:s.is_target?8:5,
   strokeColor:'#ffffff',strokeWeight:s.is_target?2:1,
   fillColor:s.is_target?'${TARGET_COLOR}':s.color,fillOpacity:1,zIndex:s.is_target?20:10}));
  if(s.is_target){
   map.add(new AMap.CircleMarker({center:[s.lng,s.lat],radius:13,
    strokeColor:'${TARGET_COLOR}',strokeWeight:1.5,fillOpacity:0,zIndex:9}));
  }
 });
 DATA.labeled.forEach(function(s){
  map.add(new AMap.Marker({position:[s.lng,s.lat],title:s.cell_name,
   label:{content:'<span style="font-size:10px;color:${textColor};background:rgba(255,255,255,.75);padding:0 2px;border-radius:2px">'+escapeHtml(s.cell_name)+'</span>',direction:'top'},
   zIndex:s.is_target?30:15}));
 });
 map.setFitView();
};
</script>
<script src="https://webapi.amap.com/maps?v=2.0&key=${AMAP_KEY}&callback=onAMapLoaded" onerror="window._mapScriptError=true"></script>
</head><body><div id="map"></div></body></html>`;
}

export default function MiniMap({ cellName, onInteractionChange, radiusKm, onRadiusChange }: {
  cellName: string; onInteractionChange?: (active: boolean) => void;
  radiusKm?: number; onRadiusChange?: (radius: number) => void;
}) {
  const insets = useSafeAreaInsets();
  const darkMode = useMapStore((s) => s.darkMode);
  const colors = darkMode ? DARK_COLORS : LIGHT_COLORS;
  const radius = radiusKm ?? DEFAULT_MINI_MAP_RADIUS_KM;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [response, setResponse] = useState<NearbyMapResponse | null>(null);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    assistantApi.getNearbyMap(cellName, radius)
      .then((res) => { if (alive) setResponse(res); })
      .catch(() => { if (alive) setError('地图数据加载失败'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [cellName, radius]);

  const payload = useMemo(() => (response ? toPayload(response) : null), [response]);
  const html = useMemo(() => (payload ? buildHtml(payload, darkMode) : ''), [payload, darkMode]);

  const handleMessage = useCallback((event: any) => {
    try {
      const message = JSON.parse(event.nativeEvent.data);
      if (message.type === 'mapInteraction') onInteractionChange?.(!!message.active);
    } catch {
      // 忽略 WebView 其他消息（如高德脚本日志）
    }
  }, [onInteractionChange]);

  useEffect(() => () => onInteractionChange?.(false), [onInteractionChange]);

  const openFullscreen = () => {
    setFullscreen(true);
    onInteractionChange?.(true);
  };

  const closeFullscreen = () => {
    setFullscreen(false);
    onInteractionChange?.(false);
  };

  const renderMap = (style: any) => (
    <WebView
      source={{ html }}
      style={style}
      scrollEnabled={false}
      originWhitelist={['*']}
      mixedContentMode="compatibility"
      onMessage={handleMessage}
    />
  );

  const legend = (
    <View style={styles.legend}>
      <Text style={[styles.legendText, { color: colors.textMuted }]}>图例</Text>
      <View style={styles.legendItem}><View style={[styles.dot, { backgroundColor: TARGET_COLOR }]} /><Text style={[styles.legendText, { color: colors.textSecondary }]}>目标小区</Text></View>
      <View style={styles.legendItem}><View style={[styles.dot, { backgroundColor: NET_COLORS.NR }]} /><Text style={[styles.legendText, { color: colors.textSecondary }]}>NR</Text></View>
      <View style={styles.legendItem}><View style={[styles.dot, { backgroundColor: NET_COLORS.LTE }]} /><Text style={[styles.legendText, { color: colors.textSecondary }]}>LTE</Text></View>
    </View>
  );

  return (
    <>
      <View style={[styles.card, { borderColor: colors.cardBorder }]}>
        <View style={styles.header}>
          <Text style={[styles.title, { color: colors.textPrimary }]}>小区分布图</Text>
          <Text style={[styles.meta, { color: colors.textMuted }]}>
            {payload ? `${payload.sectors.length} 个扇区` : '—'}
            {response?.truncated ? ' · 已抽样显示' : ''}
          </Text>
          <TouchableOpacity onPress={openFullscreen} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}>
            <Text style={[styles.action, { color: colors.accent }]}>全屏</Text>
          </TouchableOpacity>
        </View>
        <View style={styles.radiusRow}>
          <Text style={[styles.radiusLabel, { color: colors.textMuted }]}>半径</Text>
          {MINI_MAP_RADIUS_OPTIONS.map((option) => (
            <TouchableOpacity
              key={option}
              onPress={() => onRadiusChange?.(option)}
              style={[styles.radiusBtn, {
                borderColor: colors.cardBorder,
                backgroundColor: option === radius ? colors.accent : 'transparent',
              }]}
            >
              <Text style={[styles.radiusBtnText, {
                color: option === radius ? '#fff' : colors.textSecondary,
              }]}>{option}km</Text>
            </TouchableOpacity>
          ))}
        </View>
        <View
          style={styles.mapWrap}
          onTouchStart={() => onInteractionChange?.(true)}
          onTouchEnd={() => onInteractionChange?.(false)}
          onTouchCancel={() => onInteractionChange?.(false)}
        >
          {payload ? renderMap(styles.map) : null}
          {loading && (
            <View style={styles.overlay}>
              <ActivityIndicator color={colors.accent} />
            </View>
          )}
          {!loading && (error || !payload) && (
            <View style={styles.overlay}>
              <Text style={[styles.empty, { color: colors.textMuted }]}>{error || '暂无周边扇区数据'}</Text>
            </View>
          )}
        </View>
        {legend}
      </View>
      <Modal
        visible={fullscreen}
        animationType="slide"
        onRequestClose={closeFullscreen}
        statusBarTranslucent
      >
        <View style={[styles.fullscreen, { paddingTop: insets.top, backgroundColor: colors.bg }]}>
          <View style={styles.fullscreenHeader}>
            <Text style={[styles.fullscreenTitle, { color: colors.textPrimary }]}>
              {cellName} · 小区分布图
            </Text>
            <TouchableOpacity onPress={closeFullscreen} hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}>
              <Text style={[styles.action, { color: colors.accent }]}>关闭</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.fullscreenMap}>{payload ? renderMap(styles.map) : null}</View>
          {legend}
        </View>
      </Modal>
    </>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderColor: '#E5E5E5', borderRadius: 8, overflow: 'hidden', marginTop: 4 },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 10, paddingVertical: 6 },
  title: { flex: 1, fontSize: 13, fontWeight: '600' },
  meta: { fontSize: 11 },
  action: { fontSize: 13, fontWeight: '600', paddingLeft: 8 },
  radiusRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingBottom: 6 },
  radiusLabel: { fontSize: 11 },
  radiusBtn: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 7, paddingVertical: 3 },
  radiusBtnText: { fontSize: 11 },
  mapWrap: { height: 220, backgroundColor: '#E9EEF2' },
  map: { flex: 1, backgroundColor: 'transparent' },
  overlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center' },
  empty: { fontSize: 12 },
  legend: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10, paddingHorizontal: 10, paddingVertical: 6 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  legendText: { fontSize: 11 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  fullscreen: { flex: 1 },
  fullscreenHeader: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 10 },
  fullscreenTitle: { flex: 1, fontSize: 15, fontWeight: '600' },
  fullscreenMap: { flex: 1 },
});
