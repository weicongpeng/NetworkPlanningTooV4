# 室内模糊定位 + 地图图层遮挡修复设计

日期：2026-08-17
状态：已批准（用户确认采用 AMap.CustomLayer 迁移 + GPS 恢复自动重规划）

## 背景

1. 室内无 GPS、仅数据/WiFi 网络时无法规划导航路线。
2. 测距、打点、搜索定位产生的点标记、测量线路被扇区图层遮挡。

## 根因

### 问题 1
- `navigationService.getCurrentPosition()` 的 expo-location 网络定位在国产无 GMS 手机上可能整体失效；后端 `/map/ip-location` IP 兜底失败后直接返回 null → "所有定位方式均失败"。
- 导航追踪以 `BestForNavigation` 启动，室内可能完全没有位置回调，而现有降级逻辑必须收到位置后才触发 → 卡死在高精度模式。

### 问题 2
- 扇区用独立 DOM canvas 叠加在 `#map` 容器上（`z-index:1`），位于高德内部覆盖物面板之上，盖住测距线/打点/搜索点/路线等 AMap 矢量覆盖物。

## 方案

### 问题 1：高德 Web 模糊定位兜底 + 追踪降级/升级
- WebView 已加载 `AMap.Geolocation` 插件且 `geolocationEnabled=true`，新增 H5 `window.requestAmapLocation(reqId)`：先 `getCurrentPosition`（系统融合定位，WiFi/基站，室内可用，不依赖 GMS），失败再 `getCityInfo`（IP 城市级）。坐标为 GCJ-02，RN 侧转 WGS84。
- RN MapView 新增 `requestAmapLocationAsync`（Promise + reqId 注册表，12s 超时），并通过 `registerAmapLocationProvider` 注册给 navigationService。
- `getCurrentPosition()` 在现有竞速失败后、后端 IP 兜底前插入该通道，来源标记 `amap-web`/`ip`，信号质量为 weak。
- 追踪"无位置看门狗"：导航启动后 8s 无任何位置回调且仍处于 BestForNavigation，自动降级 Balanced 网络定位（复用 applyNewAccuracy）。
- 模糊→精确升级：以模糊定位起步的导航打 `_startedWithFuzzyOrigin` 标记；首次收到 GPS/北斗级定位（acc≤30m）时自动升级回 BestForNavigation（已有逻辑）并重规划一次路线（reroute）。
- UI：GPS 信号指示器在来源为 network/amap-web/ip 时追加"网络"小标签。

### 问题 2：扇区迁移到 AMap.CustomLayer
- 官方 `AMap.CustomLayer`（zIndex:12, zooms:[3,20], alwaysRender:false）承载扇区 canvas；高德保证图层渲染在所有覆盖物之下，测距/打点/搜索/路线自然置顶。
- `customLayer.render = _redrawSectors`；拖动/缩放由高德 pane 机制原生跟手，移除手动 translate3d 手势同步（保留为降级路径）。
- 降级：CustomLayer 创建失败或无 getContext 时，沿用现有手动 DOM canvas + AMap.Polygon 通道。

## 影响文件
- `src/components/Map/MapView.tsx`（H5 模板 + RN 桥接）
- `src/services/navigationService.ts`
- `src/components/Navigation/NavigationPanel.tsx`（信号来源标签）

## 验证
- 室内关 GPS 仅 WiFi/数据：可规划路线并以模糊定位起步导航；GPS 恢复后自动切换精确定位并重规划。
- 打点/测距/搜索标记在密集扇区区域不被遮挡，可正常点击。
