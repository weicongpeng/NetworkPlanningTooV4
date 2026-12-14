---
name: map-sector-rendering-perf-optimization
overview: 排查并修复地图页加载扇区图层后，移动/缩放地图时扇区与底图脱节、跟随不及时的渲染性能问题。交付两部分：（A）现有 WebView+AMap 框架内的 Canvas 同步机制优化实施方案；（B）原生地图 SDK（react-native-amap3d，已装依赖）替代方案的对比与迁移评估，供用户后续决策。
todos:
  - id: gesture-transform-sync
    content: 重构手势跟手机制：rAF 循环 + CSS transform 让扇区 Canvas 与底图同帧同步（MapView.tsx）
    status: completed
  - id: full-redraw-optimize
    content: 优化完整重绘：扇形顶点预计算 + 局部线性投影将投影调用从 14N 降至 N+2（MapView.tsx）
    status: completed
    dependencies:
      - gesture-transform-sync
  - id: local-grid-index
    content: 扇区数据一次性注入与 WebView 内网格索引视窗查询，消除桥接往返（MapView.tsx、sectorRenderer.ts）
    status: completed
    dependencies:
      - gesture-transform-sync
  - id: regression-check
    content: 协议兼容与功能回归：hitTest、选中高亮、图层开关、测量打点、导航图层验证
    status: completed
    dependencies:
      - full-redraw-optimize
      - local-grid-index
  - id: native-sdk-evaluation
    content: 使用 [subagent:research_subagent] 调研 react-native-amap3d 并输出迁移评估文档
    status: completed
  - id: device-perf-verify
    content: 真机万级数据性能验证与调优，确认跟手无脱节、停止后快速恢复
    status: completed
    dependencies:
      - regression-check
---

## 用户需求

优化地图页面交互体验：排查加载扇区图层后移动/缩放地图时扇区没有及时跟随的问题，评估当前渲染方法是否最优；如果当前框架（WebView + 高德 JS API）无法继续提升，给出更高效的替代方案。

## 产品概述

工参地图（Expo SDK 52 / RN 0.76.9，仅 Android）在地图上渲染 LTE/NR 基站扇区。当前扇区通过内嵌 AMap WebView 上方的独立 Canvas 叠加层绘制，万级数据下拖动/缩放时扇区与底图明显脱节。

## 核心功能与确认结论

- **问题排查与修复**：定位扇区"不跟手"的根因并优化渲染管线，作为本次实施主体（在现有 WebView + AMap 框架内）。
- **数据规模**：上万扇区，大范围查看时视窗内经常触发 8000 上限（MAX_VIEWPORT_SECTORS）。
- **跟手标准**：拖动/缩放过程中允许显示简化圆点，但圆点必须与底图同帧同步、不脱节；手势停止后快速恢复完整扇形/圆形。
- **替代方案评估**：同步产出原生地图 SDK（react-native-amap3d，已在依赖中）的对比与迁移评估文档，仅评估不迁移，供用户决策。
- **行为保持不变**：扇区点击命中（hitTest）、选中高亮、LTE/NR 图层开关、测量/打点模式、导航图层（路线/目的地/定位点）等既有功能不受影响。

## 预期效果

拖动/双指缩放全程扇区圆点紧贴底图无延迟脱节；停止后百毫秒级恢复完整扇形；万级数据真机流畅。

## 技术栈

- 复用现有栈：React Native 0.76.9 + Expo SDK 52 + react-native-webview + 高德 JS API 2.0（内嵌 HTML 模板）+ RBush/Supercluster + Zustand，不新增运行时依赖。
- 评估对象：react-native-amap3d@3.2.4（已在 package.json，Android autolinking 已生成，源码未引用）。

## 问题诊断（已核实代码定位）

1. **根因：Canvas 不在 AMap pane 体系**（MapView.tsx 模板 L628-631，`mapDiv.appendChild(sectorCanvas)`）。AMap 拖动时底图 pane 走 CSS transform GPU 合成即时平移，扇区 Canvas 必须等 JS rAF 重绘，天然落后 ≥1 帧，数据量大时掉帧即肉眼可见脱节。
2. **拖动中逐帧全量重投影**（`_redrawSectorsFast` L291-315 + `_dragLoop` L709-715）：rAF 每帧对最多 8000 个扇区各调 1 次 `map.lngLatToContainer`，单帧 O(N) 投影必然掉帧。
3. **缩放事件稀疏**（仅 `map.on('zoom')` L726-730）：移动端双指捏合时事件触发晚/稀疏，扇区看似"卡住"，且无 transform 补偿。
4. **停止后桥接往返延迟**：`moveend/zoomend` → `scheduleRedraw` 30ms 节流 → postMessage 过桥 → RN 侧 `sectorRenderer.computeRender`（RBush 查询 + 逐扇区坐标转换）→ `JSON.stringify` → `injectJavaScript` → `_redrawSectors` 完整重绘（每扇区约 14 顶点 × 投影 = 14N 次 `lngLatToContainer`），链路长、恢复慢。
5. `sectorRenderer.computeRenderKey/canUseDelta` 已预留 delta 接口但未启用（L507 恒 false）。

## 实施方案（WebView 内优化，本次实施主体）

### A. 手势跟手机制重构（修根因）

- `dragstart`/双指 `zoomstart` 时记录锚点（手势起点 center 经纬度 + zoom），进入 rAF 手势循环：每帧仅读 `map.getCenter()/getZoom()`，对锚点做 **1 次** `lngLatToContainer`，算出像素位移 `dx,dy` 与缩放因子 `scale=2^(z-z0)`，对 Canvas 施加 `transform: translate3d(dx,dy,0) scale(s)`（GPU 合成、与底图同帧、0 次逐扇区投影）。
- rAF 循环不依赖 AMap 事件粒度，规避 `zoom` 事件稀疏问题；`dragend/zoomend` 时清 transform 并触发本地完整重绘。
- 拖动/缩放中保持现有简化圆点视觉（3px 圆点、选中红色放大），但由 transform 承载画面，无需逐帧重画。

### B. 完整重绘降载

- 数据注入时一次性预计算每扇区 GCJ02 扇形地理顶点（约 14 点）与室分半径，存入扇区对象。
- `_redrawSectors` 改为：每帧先做 2 次投影标定米/像素比与旋转基准，之后每扇区仅中心点 1 次 `lngLatToContainer`，扇形顶点用局部线性偏移（60m 半径下误差亚像素级）换算像素。投影调用从 14N 降至 N+2。

### C. 视窗筛选下沉 WebView（消除桥接往返）

- Native 侧新增一次性全量注入入口：扇区字段裁剪（仅渲染+hitTest 所需：id/name/lat/lng/gcjLat/gcjLng/azimuth/beamwidth/cell_cover_type/networkType）+ 预转 GCJ02 + 预建扇形顶点，`injectJavaScript` 一次性下发（万级约 1-3MB，一次性成本可接受）。
- WebView 模板内建均匀网格索引（cell 约 0.01°，纯 JS 百行内，无需打包 rbush）；`moveend/zoomend` 本地查询视窗子集并立即完整重绘，不再走 postMessage→computeRender→injectJS 往返，停止后恢复延迟从"桥接 RTT + 重绘"降至"本地查询 + 重绘"（目标 <150ms）。
- 超阈值（如 >50000 扇区）自动回退现有桥模式；`viewportChanged` 消息与 `sectorRenderer.computeRender` 保留作为回退路径，协议向后兼容。

### D. 原生 SDK 替代评估（独立交付，不实施迁移）

输出评估文档：能力映射（Marker/Polyline/自定义覆盖物、点击/长按事件、万级覆盖物性能与聚合能力）、迁移清单（MapView.tsx 整体替换、postMessage 协议改 props/callback、hitTest 迁移、导航/测量/打点平移）、风险（需单独申请高德 Android 平台 key、Expo SDK 52/RN 0.76 兼容性、NavigationPanel 联动）、工作量估算与建议。

## 实现要点（执行注意事项）

- **性能**：手势期间逐扇区投影调用归零；完整重绘 N+2 次投影；注入一次性完成；视窗查询 O(网格覆盖单元)。注入体积靠字段裁剪控制。
- **日志**：沿用模板内 `_log/_logLater` 批处理通道，手势热路径不新增日志。
- **爆炸半径**：所有改动集中在 MapView.tsx HTML 模板 + sectorRenderer.ts 新增注入入口；`app/(tabs)/index.tsx` 无需改动（viewportChanged 仅 MapView 自消费，已核实 app/ 目录无引用）；测量/打点/路线/定位均走 AMap overlay，不触碰；保留桥模式回退开关（如 `window.__USE_LOCAL_INDEX`）。
- **兼容**：hitTest 的 Canvas 模式改为查本地网格结果集，4 级优先级逻辑不变；`window.drawSectors/updateSectors` 等既有 JS 接口保留。

## 架构与数据流

```mermaid
flowchart LR
  subgraph Native[RN 侧]
    Store[useMapStore] --> SR[sectorRenderer<br/>新增:全量注入序列化]
  end
  subgraph WebView[WebView 内]
    Grid[网格空间索引] --> Draw[Canvas 本地重绘]
    Gesture[rAF 手势循环<br/>CSS transform 同步] --> Draw
  end
  SR -->|一次性 injectJS| Grid
  Draw -.回退路径.-> SR
```

## 目录结构

```
e:/mobile-app/
├── src/components/Map/
│   └── MapView.tsx                      # [MODIFY] 核心改造。HTML 模板内：新增手势 rAF+transform 同步循环、扇形顶点预计算、局部线性投影重绘、均匀网格索引、本地 moveend/zoomend 查询重绘；RN 侧 syncAllData 改为调用全量注入入口；保留桥模式回退。要求：手势热路径零逐扇区投影、既有 JS 接口签名不变。
├── src/services/
│   └── sectorRenderer.ts                # [MODIFY] 新增 buildInjectionPayload()（字段裁剪+GCJ02 预转+扇形顶点预计算+阈值判断），供 MapView 一次性注入；computeRender 保留为回退路径，逻辑不动。
├── app/(tabs)/
│   └── index.tsx                        # [检查] 预计不改；仅需确认 onMapInteraction/onMapReady 等回调与新协议无冲突。
└── docs/plans/
    └── react-native-amap3d-migration-evaluation.md  # [NEW] 原生 SDK 替代方案评估：能力映射表、性能对比、迁移清单与工作量、风险与建议。
```

## 关键代码结构（接口级）

```ts
// sectorRenderer.ts 新增（Native 侧一次性注入载荷）
interface SectorInjectionPayload {
  version: 1;
  count: number;
  useLocalIndex: boolean;      // 超阈值时为 false → WebView 回退桥模式
  sectors: InjectedSector[];   // 字段裁剪 + gcjLat/gcjLng + 预算扇形顶点 geoPts
}

// MapView.tsx 模板内新增 JS 接口（伪签名）
window.setSectorData(payloadJson);   // 建网格索引 + 立即绘制当前视窗
window._syncGestureTransform();      // rAF 手势循环:1 次锚点投影 → translate3d/scale
```

## Agent Extensions

### SubAgent

- **research_subagent**
- Purpose：调研 react-native-amap3d@3.2.4 的能力边界与性能特征（万级覆盖物、聚合支持、事件体系、Expo SDK 52/RN 0.76 兼容性、Android key 要求），并收集官方文档与社区实践作为迁移评估依据。
- Expected outcome：产出结构化调研结果，支撑 `docs/plans/react-native-amap3d-migration-evaluation.md` 评估文档的能力映射、风险清单与工作量估算。