/**
 * KPI 趋势图：WebView 内联 SVG 绘制，不新增绘图原生依赖。
 * 数据映射与网页端 Charts.tsx 一致；null 处断线（connectNulls:false）。
 */
import React, { useMemo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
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

function chartSvg(chart: AssistantChart, colors: AppColors): string {
  const categories = chart.x?.categories || [];
  const series = seriesData(chart);
  const values = series.flat().filter((v) => Number.isFinite(v));
  if (!categories.length || !values.length) {
    return `<div style="height:100%;display:flex;align-items:center;justify-content:center;color:${colors.textMuted};font-size:12px">暂无图表数据</div>`;
  }
  const min = Math.min(0, ...values);
  const max = Math.max(min + 1, ...values);
  const x = (i: number) => PAD.l + (WIDTH - PAD.l - PAD.r)
    * (categories.length === 1 ? 0.5 : i / (categories.length - 1));
  const y = (v: number) => PAD.t + (max - v) / (max - min) * (HEIGHT - PAD.t - PAD.b);
  const type = chart.type === 'line' ? 'line' : 'bar';
  const body = type === 'line'
    ? lineMarkup(series, x, y)
    : barMarkup(series, chart.type === 'stacked_bar', x, y, 0);
  return `<svg viewBox="0 0 ${WIDTH} ${HEIGHT}" width="100%" height="100%" preserveAspectRatio="xMidYMid meet">`
    + gridMarkup(min, max, y, colors) + body + xLabelsMarkup(categories, x, colors)
    + `<text x="${PAD.l}" y="11" font-size="10" fill="${colors.textMuted}">${escapeXml(chart.y?.label || '')}</text></svg>`;
}

function chartHtml(chart: AssistantChart, colors: AppColors): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"></head>`
    + `<body style="margin:0;background:${colors.card};font-family:system-ui,-apple-system,sans-serif">${chartSvg(chart, colors)}</body></html>`;
}

export default function TrendChart({ chart, colors }: { chart: AssistantChart; colors: AppColors }) {
  const html = useMemo(() => chartHtml(chart, colors), [chart, colors]);
  const series = (chart.series || []).filter((s) => Array.isArray(s.data));
  return (
    <View style={[styles.card, { borderColor: colors.cardBorder, backgroundColor: colors.card }]}>
      <WebView
        source={{ html }}
        style={styles.chart}
        scrollEnabled={false}
        pointerEvents="none"
        originWhitelist={['*']}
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
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 8, overflow: 'hidden' },
  chart: { height: 180, backgroundColor: 'transparent' },
  legend: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: 8, paddingBottom: 8 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: '48%' },
  swatch: { width: 12, height: 3, borderRadius: 2 },
  legendText: { fontSize: 11 },
});
