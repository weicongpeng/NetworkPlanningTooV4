/**
 * KPI 趋势图：WebView 内联 SVG 绘制，不新增绘图原生依赖。
 * 数据映射与网页端 Charts.tsx 一致；null 处断线（connectNulls:false）。
 */
import React, { useMemo, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, ScrollView, TouchableOpacity, TouchableWithoutFeedback, Modal,
} from 'react-native';
import { WebView } from 'react-native-webview';

import type { AssistantChart } from '../../services/assistantApi';
import { AppColors } from '../Profile/ProfileUi';

const SERIES_COLORS = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899'];
const WIDTH = 640;
const HEIGHT = 240;
const PAD = { l: 48, r: 16, t: 16, b: 40 };

function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c] as string));
}

function formatTick(value: number): string {
  if (value === 0) return '0';
  const abs = Math.abs(value);
  if (abs >= 1000) return value.toFixed(0);
  if (abs >= 1) return value.toFixed(2);
  return value.toFixed(4);
}

function gridMarkup(min: number, max: number, y: (v: number) => number, colors: AppColors): string {
  const grid = colors.cardBorder;
  const muted = colors.textMuted;
  let markup = '';
  for (let i = 0; i < 5; i++) {
    const value = min + (max - min) * i / 4;
    const py = y(value).toFixed(1);
    markup += `<line x1="${PAD.l}" y1="${py}" x2="${WIDTH - PAD.r}" y2="${py}" stroke="${grid}" stroke-width="1"/>`
      + `<text x="${PAD.l - 6}" y="${(Number(py) + 4).toFixed(1)}" text-anchor="end" font-size="10" fill="${muted}">${formatTick(value)}</text>`;
  }
  return markup;
}

function xLabelsMarkup(categories: string[], x: (i: number) => number, colors: AppColors): string {
  const step = Math.max(1, Math.ceil(categories.length / 6));
  return categories.map((label, i) => {
    if (i % step !== 0 && i !== categories.length - 1) return '';
    const px = x(i).toFixed(1);
    const py = HEIGHT - PAD.b + 16;
    return `<text x="${px}" y="${py}" text-anchor="middle" font-size="10" fill="${colors.textMuted}"`
      + ` transform="rotate(-25 ${px} ${py})">${escapeXml(String(label).slice(0, 10))}</text>`;
  }).join('');
}

function lineMarkup(series: number[][], x: (i: number) => number, y: (v: number) => number): string {
  return series.map((data, index) => {
    const color = SERIES_COLORS[index % SERIES_COLORS.length];
    const segments: string[] = [];
    let points: string[] = [];
    data.forEach((value, i) => {
      if (!Number.isFinite(value)) {
        if (points.length) segments.push(points.join(' '));
        points = [];
      } else {
        points.push(`${x(i).toFixed(1)},${y(value).toFixed(1)}`);
      }
    });
    if (points.length) segments.push(points.join(' '));
    return segments.map((segment) =>
      `<polyline points="${segment}" fill="none" stroke="${color}" stroke-width="2"/>`).join('')
      + data.map((value, i) => Number.isFinite(value)
        ? `<circle cx="${x(i).toFixed(1)}" cy="${y(value).toFixed(1)}" r="2.5" fill="${color}"/>` : '').join('');
  }).join('');
}

function barMarkup(series: number[][], stacked: boolean, x: (i: number) => number,
  y: (v: number) => number, base: number): string {
  const count = series[0]?.length || 0;
  const slot = (WIDTH - PAD.l - PAD.r) / Math.max(count, 1);
  const barWidth = Math.max(3, slot * (stacked ? 0.6 : 0.6 / Math.max(series.length, 1)));
  const offsets = new Array<number>(count).fill(base);
  let markup = '';
  series.forEach((data, index) => {
    data.forEach((value, i) => {
      if (!Number.isFinite(value)) return;
      const bottom = stacked ? offsets[i] : base;
      const top = stacked ? offsets[i] + value : value;
      offsets[i] = top;
      const px = x(i) - (stacked ? barWidth / 2 : slot * 0.3) + (stacked ? 0 : index * barWidth);
      const py = Math.min(y(bottom), y(top));
      markup += `<rect x="${px.toFixed(1)}" y="${py.toFixed(1)}" width="${barWidth.toFixed(1)}"`
        + ` height="${Math.max(1, Math.abs(y(top) - y(bottom))).toFixed(1)}"`
        + ` fill="${SERIES_COLORS[index % SERIES_COLORS.length]}" fill-opacity="0.85"/>`;
    });
  });
  return markup;
}

function seriesData(chart: AssistantChart): number[][] {
  return (chart.series || [])
    .filter((s) => Array.isArray(s.data))
    .map((s) => (s.data || []).map((v) => (v === null || v === undefined ? NaN : Number(v))));
}

/** 插入 <script> 的字符串必须转义尖括号，避免指标名里的文本提前闭合脚本 */
function jsJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function chartRange(chart: AssistantChart): { min: number; max: number } {
  const values = seriesData(chart).flat().filter((v) => Number.isFinite(v));
  if (!values.length) return { min: 0, max: 1 };
  const min = Math.min(0, ...values);
  return { min, max: Math.max(min + 1, ...values) };
}

function cursorMarkup(count: number, colors: AppColors): string {
  return `<g id="cursor" style="display:none">`
    + `<line id="cursorLine" y1="${PAD.t}" y2="${HEIGHT - PAD.b}" stroke="${colors.textMuted}" stroke-width="1" stroke-dasharray="3 3"/>`
    + Array.from({ length: count }, (_, i) =>
      `<circle id="dot${i}" r="4" fill="${SERIES_COLORS[i % SERIES_COLORS.length]}"`
      + ` stroke="${colors.card}" stroke-width="1.5"/>`).join('')
    + '</g>';
}

function chartSvg(chart: AssistantChart, colors: AppColors): string {
  const categories = chart.x?.categories || [];
  const series = seriesData(chart);
  const values = series.flat().filter((v) => Number.isFinite(v));
  if (!categories.length || !values.length) {
    return `<div style="height:100%;display:flex;align-items:center;justify-content:center;color:${colors.textMuted};font-size:12px">暂无图表数据</div>`;
  }
  const { min, max } = chartRange(chart);
  const x = (i: number) => PAD.l + (WIDTH - PAD.l - PAD.r)
    * (categories.length === 1 ? 0.5 : i / (categories.length - 1));
  const y = (v: number) => PAD.t + (max - v) / (max - min) * (HEIGHT - PAD.t - PAD.b);
  const type = chart.type === 'line' ? 'line' : 'bar';
  const body = type === 'line'
    ? lineMarkup(series, x, y)
    : barMarkup(series, chart.type === 'stacked_bar', x, y, 0);
  return `<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" width="100%" height="100%" preserveAspectRatio="none">`
    + gridMarkup(min, max, y, colors) + body + xLabelsMarkup(categories, x, colors)
    + `<text x="${PAD.l}" y="11" font-size="10" fill="${colors.textMuted}">${escapeXml(chart.y?.label || '')}</text>`
    + cursorMarkup(series.length, colors) + '</svg>';
}

/** 完整图表文档：手机端 WebView 与分享出去的 HTML 报告共用，保留点击预览 */
export function chartHtml(chart: AssistantChart, colors: AppColors,
  options?: { nativeTip?: boolean }): string {
  // nativeTip=true 时由 RN 层渲染悬浮指标列表：WebView 高度有限，HTML 浮层会被裁掉。
  const nativeTip = !!options?.nativeTip;
  const categories = chart.x?.categories || [];
  const names = (chart.series || []).filter((s) => Array.isArray(s.data))
    .map((s) => s.name || '序列');
  const values = seriesData(chart);
  const { min, max } = chartRange(chart);
  const script = `
var CATS=${jsJson(categories)};
var DATA=${jsJson(values)};
var NAMES=${jsJson(names)};
var COLORS=${jsJson(SERIES_COLORS.slice(0, names.length))};
var W=${WIDTH}, H=${HEIGHT}, X0=${PAD.l}, X1=${WIDTH - PAD.r}, Y0=${PAD.t}, Y1=${HEIGHT - PAD.b}, MIN=${min}, MAX=${max};
var NATIVE_TIP=${nativeTip ? 'true' : 'false'};
function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
function fmt(v){
  if(v===null||v===undefined||!isFinite(v))return '—';
  return Math.abs(v)>=1000?v.toFixed(0):String(Number(v.toFixed(4)));
}
function cx(i){return X0+(X1-X0)*(CATS.length===1?0.5:i/(CATS.length-1));}
function cy(v){return Y0+(MAX-v)/(MAX-MIN)*(Y1-Y0);}
function hideCursor(){var c=document.getElementById('cursor');if(c)c.style.display='none';}
function hideTip(){var t=document.getElementById('tip');if(t)t.style.display='none';}
function showAt(clientX){
  var svg=document.querySelector('svg');
  if(!svg||!CATS.length)return -1;
  var rect=svg.getBoundingClientRect();
  if(!rect.width)return -1;
  var sx=(clientX-rect.left)/rect.width*W;
  var i=Math.max(0,Math.min(CATS.length-1,Math.round((sx-X0)/(X1-X0)*(CATS.length-1))));
  var px=cx(i);
  var cursor=document.getElementById('cursor');
  if(cursor)cursor.style.display='';
  var line=document.getElementById('cursorLine');
  if(line){line.setAttribute('x1',px);line.setAttribute('x2',px);}
  DATA.forEach(function(row,k){
    var dot=document.getElementById('dot'+k), v=row[i];
    if(!dot)return;
    if(v!==null&&isFinite(v)){dot.style.display='';dot.setAttribute('cx',px);dot.setAttribute('cy',cy(v));}
    else dot.style.display='none';
  });
  if(!NATIVE_TIP){
    var tip=document.getElementById('tip');
    if(tip){
      tip.innerHTML='<div class="head"><span>'+esc(CATS[i])+'</span><span class="close" onclick="event.stopPropagation();hideTip()">×</span></div>'
        +DATA.map(function(row,k){
          return '<div class="row"><i style="background:'+COLORS[k%COLORS.length]+'"></i><span class="nm">'+esc(NAMES[k])+'</span><b>'+fmt(row[i])+'</b></div>';
        }).join('');
      tip.style.display='block';
      var left=Math.max(4,Math.min(px/W*rect.width+10,rect.width-tip.offsetWidth-4));
      tip.style.left=left+'px';
    }
  }
  return i;
}
function inPlot(e){
  var svg=document.querySelector('svg');
  if(!svg)return false;
  var r=svg.getBoundingClientRect();
  if(!r.width||!r.height)return false;
  var sx=(e.clientX-r.left)/r.width*W;
  var sy=(e.clientY-r.top)/r.height*H;
  return sx>=X0-8&&sx<=X1+8&&sy>=Y0-8&&sy<=Y1+26;
}
function notify(type,index){
  if(NATIVE_TIP&&window.ReactNativeWebView){
    window.ReactNativeWebView.postMessage(JSON.stringify(index===undefined?{type:type}:{type:type,index:index}));
  }
}
document.addEventListener('click',function(e){
  if(e.target.closest&&e.target.closest('#tip'))return;
  if(!inPlot(e)){
    hideCursor();
    if(NATIVE_TIP)notify('hide');else hideTip();
    return;
  }
  var i=showAt(e.clientX);
  if(i>=0)notify('show',i);
});
`;
  const style = `html,body{height:100%;margin:0;overflow:hidden}`
    + `#tip{display:none;position:absolute;top:6px;z-index:9;min-width:120px;max-width:92%;max-height:calc(100% - 12px);overflow-y:auto;background:${colors.card};border:1px solid ${colors.cardBorder};border-radius:6px;padding:6px 8px;box-shadow:0 2px 8px rgba(0,0,0,.15);font-size:11px;color:${colors.textPrimary};}`
    + '#tip .head{font-weight:600;margin-bottom:4px;display:flex;justify-content:space-between;gap:8px}'
    + '#tip .close{cursor:pointer;opacity:.6}'
    + '#tip .row{display:flex;align-items:center;gap:4px;line-height:16px}'
    + '#tip .row i{width:8px;height:8px;border-radius:2px;flex:none}'
    + '#tip .nm{opacity:.8;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}'
    + '#tip b{font-weight:600}';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><style>${style}</style></head>`
    + `<body style="margin:0;position:relative;background:${colors.card};font-family:system-ui,-apple-system,sans-serif">`
    + chartSvg(chart, colors) + '<div id="tip"></div>'
    + `<script>${script}</script></body></html>`;
}

function formatTipValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  return Math.abs(n) >= 1000 ? n.toFixed(0) : String(Number(n.toFixed(4)));
}

export default function TrendChart({ chart, colors }: { chart: AssistantChart; colors: AppColors }) {
  const html = useMemo(() => chartHtml(chart, colors, { nativeTip: true }), [chart, colors]);
  const series = (chart.series || []).filter((s) => Array.isArray(s.data));
  const categories = chart.x?.categories || [];
  const cardRef = useRef<View>(null);
  const webviewRef = useRef<WebView>(null);
  const [tipIndex, setTipIndex] = useState<number | null>(null);
  const [tipTop, setTipTop] = useState(8);

  const closeTip = () => {
    setTipIndex(null);
    webviewRef.current?.injectJavaScript('hideCursor();true;');
  };

  const onMessage = (event: any) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);
      if (data.type === 'show' && Number.isInteger(data.index)) {
        // Modal 是独立全屏层，这里拿到的 pageY 正好是屏幕坐标
        cardRef.current?.measure((_x, _y, _w, _h, _pageX, pageY) => setTipTop(pageY + 6));
        setTipIndex(data.index);
      } else {
        setTipIndex(null);
      }
    } catch {
      setTipIndex(null);
    }
  };

  return (
    <View style={styles.wrap}>
      <View ref={cardRef} collapsable={false}
            style={[styles.card, { borderColor: colors.cardBorder, backgroundColor: colors.card }]}>
          <WebView
            ref={webviewRef}
            source={{ html }}
            style={styles.chart}
          scrollEnabled={false}
          originWhitelist={['*']}
          onMessage={onMessage}
        />
        {series.length > 1 && (
          <View style={styles.legend}>
            {series.map((s, i) => (
              <View key={i} style={styles.legendItem}>
                <View style={[styles.swatch, { backgroundColor: SERIES_COLORS[i % SERIES_COLORS.length] }]} />
                <Text style={[styles.legendText, { color: colors.textSecondary }]} numberOfLines={1}>
                  {s.name || `序列${i + 1}`}
                </Text>
              </View>
            ))}
          </View>
        )}
      </View>

      <Modal visible={tipIndex !== null} transparent animationType="none"
             onRequestClose={closeTip}>
        <View style={styles.modalOverlay}>
          <TouchableWithoutFeedback onPress={closeTip}>
            <View style={StyleSheet.absoluteFill} />
          </TouchableWithoutFeedback>
          {tipIndex !== null && (
            <View style={[
              styles.tip,
              { marginTop: tipTop, backgroundColor: colors.card, borderColor: colors.cardBorder },
            ]}>
              <View style={styles.tipHead}>
                <Text style={[styles.tipHeadText, { color: colors.textPrimary }]}>
                  {categories[tipIndex] || ''}
                </Text>
                <TouchableOpacity onPress={closeTip}
                                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
                  <Text style={[styles.tipClose, { color: colors.textMuted }]}>×</Text>
                </TouchableOpacity>
              </View>
              <ScrollView style={styles.tipList} nestedScrollEnabled showsVerticalScrollIndicator>
                {series.map((s, i) => (
                  <View key={i} style={styles.tipRow}>
                    <View style={[styles.tipDot, {
                      backgroundColor: SERIES_COLORS[i % SERIES_COLORS.length],
                    }]} />
                    <Text style={[styles.tipName, { color: colors.textSecondary }]}>
                      {s.name || `序列${i + 1}`}
                    </Text>
                    <Text style={[styles.tipValue, { color: colors.textPrimary }]}>
                      {formatTipValue((s.data || [])[tipIndex])}
                    </Text>
                  </View>
                ))}
              </ScrollView>
            </View>
          )}
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 8, overflow: 'hidden' },
  chart: { height: 180, backgroundColor: 'transparent' },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 8, paddingBottom: 8 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '48%' },
  swatch: { width: 12, height: 3, borderRadius: 2 },
  legendText: { fontSize: 11 },
  wrap: { position: 'relative' },
  modalOverlay: { flex: 1, alignItems: 'flex-start' },
  tip: {
    width: 250, maxWidth: '94%', marginLeft: 8, maxHeight: 360,
    borderWidth: 1, borderRadius: 8, padding: 8,
  },
  tipHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 },
  tipHeadText: { fontSize: 12, fontWeight: '600' },
  tipClose: { fontSize: 16, lineHeight: 16 },
  tipList: { maxHeight: 310 },
  tipRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, paddingVertical: 2 },
  tipDot: { width: 8, height: 8, borderRadius: 2, marginTop: 3, flexShrink: 0 },
  tipName: { flex: 1, fontSize: 12 },
  tipValue: { width: 56, fontSize: 12, fontWeight: '600', textAlign: 'right' },
});
