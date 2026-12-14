# Canvas 批量渲染性能优化设计文档

**文档日期**:2026-08-12
**作者**:brainstorming session
**状态**:已批准(实施中)
**关联文件**:[MapView.tsx](file:///e:/mobile-app/src/components/Map/MapView.tsx)、[sectorRenderer.ts](file:///e:/mobile-app/src/services/sectorRenderer.ts)、[viewportFilter.ts](file:///e:/mobile-app/src/utils/viewportFilter.ts)、[clusterManager.ts](file:///e:/mobile-app/src/utils/clusterManager.ts)

---

## 1. 背景与目标

### 1.1 问题陈述

工参地图应用在配置较低的 Android 终端上,加载扇区图层后地图窗口拖动或缩放不流畅。根本原因:

1. **全量 JSON.stringify 扇区数据**:[MapView.tsx#L698](file:///e:/mobile-app/src/components/Map/MapView.tsx#L698) 将所有扇区序列化为字符串,万级扇区耗时 ~1.5s,GC 压力大
2. **全量 injectJavaScript**:[MapView.tsx#L598-L607](file:///e:/mobile-app/src/components/Map/MapView.tsx#L598-L607) JS Bridge 阻塞主线程
3. **WebView 内全量重建 Overlay**:万级 `AMap.Polygon` 实例化耗时 ~3s
4. **现有工具未启用**:[viewportFilter.ts](file:///e:/mobile-app/src/utils/viewportFilter.ts) 和 [clusterManager.ts](file:///e:/mobile-app/src/utils/clusterManager.ts) 已实现但从未被调用(全代码库搜索零引用)

### 1.2 性能目标

万级扇区,低端机 Android 7.0:

| 指标 | 当前 | 目标 | 测量方法 |
|---|---|---|---|
| 万级扇区首屏渲染 | ~5s | < 1.5s | `adb logcat` 时间戳 |
| 拖动 FPS | ~10 | ≥ 30 | `adb shell dumpsys gfxinfo` |
| 缩放 FPS | ~5 | ≥ 20 | 同上 |
| 内存峰值 | ~250MB | < 100MB | Android Studio Profiler |
| JSON 序列化耗时 | ~1.5s | < 100ms | Native 侧 `console.time` |
| 命中检测延迟 | ~200ms | < 50ms | 点击到 UI 响应计时 |

### 1.3 兼容性目标

- Android 7.0+(WebView Chrome 55+)原生支持 Canvas 2D
- 保留 AMap 底图与所有现有功能(导航、搜索、测量、标记)

### 1.4 架构目标

- 改动范围集中在 [MapView.tsx](file:///e:/mobile-app/src/components/Map/MapView.tsx) 与新增 1 个服务文件
- **不改动** mapStore / api / cacheService / navigationService
- 复用现有 `viewportFilter` 和 `clusterManager` 工具

---

## 2. 方案选择

经过 3 种方案对比,选择 **方案 2:Canvas 批量绘制扇区**:

| 方案 | 描述 | 优势 | 劣势 | 选择 |
|---|---|---|---|---|
| 1. 启用现有工具 + 差异更新 | 启用 viewportFilter/clusterManager,AMap.Polygon 差异更新 | 改动小 | 万级数据下仍受限于 AMap.Polygon 性能 | ❌ |
| 2. Canvas 批量绘制扇区 | WebView 内新增 `<canvas>` 覆盖在 AMap 之上,批量绘制 | 性能接近原生,远超 AMap.Polygon | 重写 WebView 渲染层,命中检测需要重做 | ✅ |
| 3. 原生 AMap Overlay + JSI 同步 | Native 侧用原生 Polygon,JSI 绕过 JSON 序列化 | 性能最好 | 需重写整个 MapView,工作量是方案 2 的 3 倍以上 | ❌ |

**选择方案 2 的理由**:
1. 保留 AMap 底图能力(卫星图、路径规划、定位)
2. Canvas 渲染万级 polygon 的性能接近原生,远超 AMap.Polygon
3. 改动集中在 MapView.tsx 内,不扩散到其他模块
4. 可与方案 1 的视窗筛选工具复用(`viewportFilter` 仍由 Native 侧调用)

---

## 3. 架构设计

### 3.1 总览

```
┌──────────────────────────────────────────────────────────┐
│  Native 侧 (React Native JS Thread)                     │
│  ┌─────────────────────┐   ┌──────────────────────┐      │
│  │ useMapStore         │   │ viewportFilter       │      │
│  │ (lteSectors/        │──▶│ (RBush 空间索引)     │      │
│  │  nrSectors)         │   │  queryViewport(bounds)│      │
│  └─────────────────────┘   └──────────┬───────────┘      │
│           ▲                           │                  │
│           │ subscribe                 ▼                  │
│  ┌─────────────────────┐   ┌──────────────────────┐      │
│  │ clusterManager     │   │ sectorRenderer       │      │
│  │ (Supercluster)      │──▶│  - updateSectors     │      │
│  │  getClusters(zoom)  │   │  - computeRender     │      │
│  └─────────────────────┘   │  - queryAt (hitTest) │      │
│           ▲                           │                  │
│           │                           ▼                  │
│  ┌─────────────────────────────────────────────────┐    │
│  │  JS Bridge (injectJavaScript / postMessage)     │    │
│  └────────────────────────┬────────────────────────┘    │
└───────────────────────────┼──────────────────────────────┘
                            ▼
┌──────────────────────────────────────────────────────────┐
│  WebView 侧 (AMap + Canvas)                              │
│  ┌─────────────────────────────────────────────────┐     │
│  │  <div id="map"> (AMap 底图)                     │     │
│  │  - zoom/drag/pan 事件                           │     │
│  │  - 路径、定位、搜索、测量标记                    │     │
│  └────────────────────────┬────────────────────────┘    │
│                           │ 同步 transform               │
│  ┌────────────────────────▼────────────────────────┐    │
│  │  <canvas id="sectorCanvas"> (扇区图层)          │    │
│  │  - requestAnimationFrame 重绘                    │    │
│  │  - 批量 path + fill                              │    │
│  │  - LOD: 圆点 / 三角形 / 完整 polygon            │    │
│  │  - 命中检测 isPointInPath                        │    │
│  └─────────────────────────────────────────────────┘     │
└──────────────────────────────────────────────────────────┘
```

### 3.2 核心组件

#### 组件 1:Native 侧扇区数据管线([src/services/sectorRenderer.ts](file:///e:/mobile-app/src/services/sectorRenderer.ts))

**职责**:订阅 store 扇区数据,构建空间索引,根据视窗/缩放返回需要渲染的扇区子集

**核心 API**:

| 方法 | 用途 | 复杂度 |
|---|---|---|
| `updateSectors(lte, nr)` | store 数据变化时重建索引 | O(n log n),万级 ~30ms |
| `computeRender(zoom, bounds)` | 计算渲染指令 | 视窗查询 O(log n + k),~5ms |
| `queryAt(lat, lng, maxDistance?)` | 点击命中查询(4 级优先级) | O(log n + k) |
| `getLod(zoom)` | LOD 级别判定 | O(1) |
| `clear()` | 清空数据 | O(1) |

**关键设计点**:
- 复用现有 `viewportFilter` 和 `clusterManager` 单例(与 AGENTS.md 约定一致)
- 所有几何计算在 Native 侧完成,WebView 只负责 Canvas 绘制
- 三档 LOD:zoom<12 画圆点聚类,12-15 画三角形简形,15+ 画完整扇区
- WGS84 透传:Native 侧不做 GCJ02 转换,留给 WebView 的 `drawSectors` 内做

#### 组件 2:WebView 侧 Canvas 渲染层(嵌入 [MapView.tsx](file:///e:/mobile-app/src/components/Map/MapView.tsx) HTML 模板)

**职责**:在 AMap 之上叠加 Canvas,接收 Native 推送的扇区数据并批量绘制

**关键 JavaScript 函数**:

| 函数 | 用途 |
|---|---|
| `window.drawSectors(cmd)` | 批量绘制扇区,支持 LOD 分级 |
| `window.highlightSector(id)` | 选中扇区高亮(触发 Canvas 重绘) |
| `window.hitTestSector(x, y)` | 点击命中检测,发回 Native 用 RBush 查询 |
| `scheduleRedraw()` | 视窗变化触发重绘(80ms 节流) |

#### 组件 3:MapView.tsx 改造

| 改造点 | 旧代码 | 新代码 |
|---|---|---|
| 数据同步 | 全量 `JSON.stringify` | 调 `sectorRenderer.computeRender`,只传视窗内子集 |
| 数据传输 | 全量 injectJSON | 增量 injectJSON,`requestAnimationFrame` 批处理 |
| 缩放监听 | 无 | 新增 `viewportChanged` 消息处理 |
| 命中检测 | WebView 内循环 `sectorOverlayMap` | 发回 Native 用 RBush 查询(保留 WebView `_hitTest` 作为主用) |

---

## 4. 数据流对比

### 4.1 旧数据流(全量同步)

```
store.setSectors(10000)
  → MapView useEffect 触发
  → JSON.stringify(10000 sectors)  // 耗时 ~1.5s,主线程阻塞
  → injectJavaScript(全量)
  → WebView window.updateSectors
  → sectorGroup.clearOverlays()  // 销毁 10000 个 Polygon
  → 循环创建 10000 个 AMap.Polygon  // 耗时 ~3s
  → sectorGroup.addOverlays()
```

### 4.2 新数据流(视窗 + Canvas)

```
store.setSectors(10000)
  → MapView useEffect 触发
  → sectorRenderer.updateSectors  // 仅建索引,RBush load ~30ms
  → injectJS(`window.requestSectors()`)
  → WebView 触发 map.on('moveend') → scheduleRedraw (80ms 节流)
  → postMessage('viewportChanged')
  → Native: sectorRenderer.computeRender → 返回 ~500 个视窗内扇区
  → JSON.stringify(500 sectors)  // 耗时 ~50ms
  → injectJS → window.drawSectors(cmd)
  → Canvas clearRect + 500 次 fill()  // 耗时 ~5ms
```

**性能对比**:
- 首次渲染:4.5s → 85ms
- 拖动重绘:全量重建 3s → Canvas 重绘 5ms(无数据传输)
- 内存:10000 个 Polygon 实例 ~150MB → 1 个 Canvas + 数据 ~20MB

---

## 5. LOD(细节层级)策略

| 缩放级别 | 数据形态 | 绘制方式 | 单扇区绘制成本 |
|---|---|---|---|
| zoom < 12 | 聚类点(clusterManager) | 圆 + 数字 | ~0.01ms |
| 12 ≤ zoom < 15 | 视窗内扇区 | 三角形(3 顶点) | ~0.05ms |
| zoom ≥ 15 | 视窗内扇区 | 完整扇区 polygon(~15 顶点) | ~0.1ms |

**阈值依据**:
- zoom 12 对应省级视野,扇区密度极高,单扇区细节不可见
- zoom 15 对应街区视野,扇区形状开始可辨
- zoom 15+ 视窗内扇区数量自然减少(视窗小),可承受 polygon 成本

**视窗超额自动降级**:视窗内扇区 ≥ 5000 时自动回退到聚类模式,防止 Canvas 过载。

---

## 6. 命中检测设计(4 级优先级)

与 [MapView.tsx#L142-L178](file:///e:/mobile-app/src/components/Map/MapView.tsx#L142-L178) `_hitTest` 逻辑完全对齐:

| 优先级 | 条件 | 距离阈值 | 对应 MapView.tsx 行 |
|---|---|---|---|
| 1. `inside` | 点在多边形内(室外)或圆内(室分) | 无 | L155 / L152 |
| 2. `bearing` | 方位角在波束内 `aDiff ≤ bw/2` | ≤ 300m | L163 |
| 3. `near` | 近距离匹配 | 室分 ≤ 150m,室外 ≤ 300m | L153 / L168 |
| 4. `nearest` | 最近扇区回退 | ≤ 800m | L176 |

### 6.1 双层命中检测架构

- **主用**:WebView 侧 `_hitTest` 在 `window._viewportSectors` 上跑(同步,低延迟)
- **备用**:`sectorRenderer.queryAt()` 在 WebView 侧未命中或数据不可靠时调用,从完整 RBush 索引查询

### 6.2 关键算法(已实现于 sectorRenderer.ts)

- `buildSectorPolygon()`:构建扇区多边形顶点(60m 半径,5° 步长,与 MapView.tsx L94-L104 一致)
- `inPoly()`:射线法点在多边形内判断(与 MapView.tsx L107-L115 一致)
- `bearing()`:罗盘方位角计算(与 MapView.tsx L117-L123 一致)
- `angleDiff()`:方位角夹角(与 MapView.tsx L125-L128 一致)
- `isIndoorSector()`:判断室分扇区(`cell_cover_type === 4 / '室分' / '室内'`)

---

## 7. 错误处理与降级

### 7.1 Canvas API 不可用(Android 7.0 早期 WebView)

```javascript
if (!sectorCanvas.getContext) {
  // 降级到旧方案:AMap.Polygon 全量
  window.drawSectors = fallbackToAMapPolygon;
}
```

### 7.2 视窗内扇区超限

```typescript
const MAX_VIEWPORT_SECTORS = 5000;
if (features.length >= MAX_VIEWPORT_SECTORS) {
  // 自动降级到聚类模式
  return this.computeRender(zoom - 2, bounds);
}
```

### 7.3 索引未就绪时的请求

```typescript
if (!this.viewportFilter.isIndexed()) {
  return { type: 'full', zoom, bounds, sectors: [], lod: 'circle' };
}
```

### 7.4 内存压力监控

```javascript
setInterval(function() {
  if (performance.memory && performance.memory.usedJSHeapSize > 100 * 1024 * 1024) {
    window.ReactNativeWebView.postMessage(JSON.stringify({type: 'memoryWarning'}));
  }
}, 10000);
```

---

## 8. 与现有功能的兼容性处理

| 功能 | 处理方式 |
|---|---|
| 导航模式(NavigationPanel) | Canvas 不参与导航路径渲染(仍由 AMap.Polyline 处理);导航时 `scheduleRedraw` 节流加大到 200ms |
| 选中扇区高亮 | 在 `drawSectors` 中,选中扇区用高亮色单独绘制 |
| 测量与标记 | 测量点和标记**不走 Canvas**,仍由 AMap.Marker 处理(数量小) |
| 卫星图切换 | Canvas 在 AMap 卫星层之上,透明背景,切换时无需重绘 |
| 暗色模式 | 通过 `injectJS` 推送颜色主题,Canvas 重绘时使用新色值 |

---

## 9. 改动范围与文件清单

### 9.1 新增文件(1 个)

- [src/services/sectorRenderer.ts](file:///e:/mobile-app/src/services/sectorRenderer.ts) — Native 侧扇区数据管线 ✅ 已实现
  - 订阅 store、构建索引、计算渲染指令、命中查询
  - 导出 `sectorRenderer` 单例 + `RenderCommand` / `HitTestResult` / `LodLevel` / `HitReason` 类型

### 9.2 修改文件(1 个)

- [src/components/Map/MapView.tsx](file:///e:/mobile-app/src/components/Map/MapView.tsx)
  - HTML 模板新增 Canvas 元素、`drawSectors`、`scheduleRedraw`、`hitTestSector`
  - 移除 `window.updateSectors`(改为 `drawSectors`)
  - 移除 `window.selectSector` 内的 Polygon 操作(改为 Canvas 高亮)
  - `handleMessage` 新增 `viewportChanged`、`hitTest`、`memoryWarning` 分支
  - 新增 useEffect 监听 `selectedSector` 触发 Canvas 高亮
  - `useImperativeHandle` 中 `setNavContext` 等导航方法保持不变

### 9.3 不改动的文件(关键)

- `src/store/mapStore.ts` — `lteSectors/nrSectors` 结构不变
- `src/services/cacheService.ts` — 缓存逻辑不变
- `src/services/navigationService.ts` — 导航逻辑不变
- `src/utils/coordinate.ts` — 坐标转换不变
- `src/utils/viewportFilter.ts` — 直接复用
- `src/utils/clusterManager.ts` — 直接复用
- `app/(tabs)/index.tsx` — 业务逻辑不变

---

## 10. 已实现部分(sectorRenderer.ts)

### 10.1 已完成的 API

| 方法 | 状态 | 说明 |
|---|---|---|
| `updateSectors(lte, nr)` | ✅ | 重建 RBush + Supercluster 索引 |
| `computeRender(zoom, bounds)` | ✅ | 返回 RenderCommand,支持 LOD + 视窗超额降级 |
| `queryAt(lat, lng, maxDistance?)` | ✅ | 4 级优先级命中检测,返回 HitTestResult[] |
| `getLod(zoom)` | ✅ | LOD 级别判定 |
| `isIndexed()` | ✅ | 索引状态 |
| `getTotalCount()` | ✅ | 扇区总数 |
| `clear()` | ✅ | 清空数据 |

### 10.2 已导出的类型

```typescript
export type LodLevel = 'circle' | 'triangle' | 'polygon';
export type HitReason = 'inside' | 'bearing' | 'near' | 'nearest';

export interface RenderCommand {
  type: 'full' | 'delta';
  zoom: number;
  bounds: ViewportBounds;
  sectors: SectorData[];
  clusters?: ClusterPoint[];
  lod: LodLevel;
}

export interface HitTestResult {
  sector: SectorData;
  distance: number;
  reason: HitReason;
  angleDiff?: number;
}
```

### 10.3 验证结果

- TypeScript strict 模式:`sectorRenderer.ts` 零错误 ✅
- 项目其他文件的 17 个错误均为历史遗留,与本次改动无关

---

## 11. MapView.tsx 改造清单(待实施)

### 11.1 HTML 模板新增

1. `<canvas id="sectorCanvas">` 元素,z-index:10,`pointer-events:none`
2. `window.drawSectors(cmd)` 函数,支持 LOD 分级绘制
3. `window.highlightSector(id)` 函数,触发 Canvas 重绘高亮
4. `window.hitTestSector(x, y)` 函数,发回 Native 用 RBush 查询
5. `scheduleRedraw()` 函数,80ms 节流
6. `resizeCanvas()` 函数,dpr 适配高分屏
7. `map.on('zoomend'/'moveend'/'drag')` 事件监听

### 11.2 关键改造点

| # | 改造点 | 旧代码位置 | 新代码 |
|---|---|---|---|
| 1 | 扇区数据同步 | [L696-L699](file:///e:/mobile-app/src/components/Map/MapView.tsx#L696-L699) | 调 `sectorRenderer.computeRender(zoom, bounds)` |
| 2 | 命中检测 | WebView 内循环 | 发回 Native 用 `sectorRenderer.queryAt()` |
| 3 | 选中高亮 | `overlay.setOptions()` | Canvas 重绘高亮色 |
| 4 | 室分扇区 | `new AMap.Circle()` | Canvas `arc()` |
| 5 | `updateSectors` 调用 | [L603](file:///e:/mobile-app/src/components/Map/MapView.tsx#L603), [L698](file:///e:/mobile-app/src/components/Map/MapView.tsx#L698) | 统一替换为 `sectorRenderer` 管线 |

### 11.3 保留的现有逻辑

- `_hitTest`、`_inPoly`、`_bearing`、`_angleDiff`、`_nearestSector`、`_dist` 几何算法(命中检测主用)
- `wgs84ToGcj02` 坐标转换
- `makeSectorOverlay` 几何生成逻辑(供 `_hitTest` 使用)
- `sectorOverlayMap` 结构(改为只存数据不存 overlay)
- 所有 AMap.Marker / AMap.Polyline / AMap.CircleMarker(标记、测量、导航路径)

---

## 12. 性能验证指标

实施完成后,在测试矩阵的**低端机(Android 7.0 Nexus 5X / Redmi 4A)**上测量:

| 指标 | 当前 | 目标 | 测量方法 |
|---|---|---|---|
| 万级扇区首屏渲染 | ~5s | < 1.5s | `adb logcat` 时间戳 |
| 拖动 FPS | ~10 | ≥ 30 | `adb shell dumpsys gfxinfo` |
| 缩放 FPS | ~5 | ≥ 20 | 同上 |
| 内存峰值 | ~250MB | < 100MB | Android Studio Profiler |
| JSON 序列化耗时 | ~1.5s | < 100ms | Native 侧 `console.time` |
| 命中检测延迟 | ~200ms | < 50ms | 点击到 UI 响应计时 |

---

## 13. 实施分阶段

| 阶段 | 目标 | 验证 |
|---|---|---|
| P0 | 实现 `sectorRenderer.ts` + 启用 `viewportFilter`/`clusterManager`,但暂用旧 AMap.Polygon 渲染(只做视窗筛选) | 万级扇区不 OOM,首屏 < 3s | ✅ 已完成 |
| P1 | WebView 内实现 Canvas 渲染层,替换 `window.updateSectors` | 拖动 FPS ≥ 30 | 待实施 |
| P2 | LOD 分级 + 命中检测迁移到 Native 侧 | 低缩放流畅,点击响应 < 50ms | 待实施 |
| P3 | 降级与边界处理、暗色模式、内存监控 | 在 Android 7.0 真机通过全部 10 个场景 | 待实施 |

---

## 14. 关键设计决策记录

### 决策 1:扇区几何用地理坐标,不用像素半径

**背景**:初版设计用像素半径(`r=60` 像素),会导致低缩放级别扇区小到看不见,高缩放级别扇区过大覆盖整屏。

**决策**:Canvas 渲染时仍用地理坐标计算顶点(60 米半径),然后用 `map.lngLatToContainer([lng, lat])` 转屏幕坐标,再画 path。扇区大小随缩放自然变化,与旧方案视觉一致。

### 决策 2:命中检测保留 WebView 侧 _hitTest 作为主用

**背景**:初版设计将命中检测完全迁移到 Native 侧 `sectorRenderer.queryAt()`。

**决策**:
- **主用**:WebView 侧 `_hitTest` 在 `window._viewportSectors` 上跑(同步,低延迟)
- **备用**:`sectorRenderer.queryAt()` 在 WebView 侧未命中或数据不可靠时调用
- 理由:WebView 侧 `_hitTest` 已实现 4 级优先级,逻辑完善,迁移成本高且收益低

### 决策 3:室分扇区画圆,不画扇形

**背景**:初版设计统一按 polygon 画所有扇区。

**决策**:在 `drawSectors` 中判断 `cell_cover_type`,室分画圆(30 米半径),室外画扇形。与 [MapView.tsx#L89-L92](file:///e:/mobile-app/src/components/Map/MapView.tsx#L89-L92) 逻辑一致。

### 决策 4:delta 渲染初版统一返回 false

**背景**:理论上 zoom 不变且 bounds 仅小幅平移时可以走 delta 渲染,只传新增/移除的扇区。

**决策**:`canUseDelta()` 初版统一返回 false,所有渲染走 'full' 路径,简化逻辑。后续可优化。

---

## 15. 风险与待决问题

1. **Canvas 与 AMap 缩放/旋转/倾斜同步**:Canvas 需要跟随 AMap 的 `moveend`/`zoomend` 事件同步重绘,3D 视图模式下坐标变换需要小心处理
2. **命中检测双层架构的边界**:WebView 侧 `_hitTest` 在 `window._viewportSectors` 上跑,如果视窗内扇区与完整索引不一致,可能出现误判,需要在 P2 阶段验证
3. **低缩放级别拖动时的聚类点更新**:zoom < 12 时用聚类模式,拖动会触发 `scheduleRedraw`,但聚类点更新需要重新调 `clusterManager.getClusters`,可能有延迟
