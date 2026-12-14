# Canvas 批量渲染性能优化实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 用 Canvas 批量绘制替代 AMap.Polygon,使万级扇区在低端 Android 设备上拖动 FPS 从 ~10 提升到 ≥ 30。

**Architecture:** Native 侧 `sectorRenderer` 订阅 store 扇区数据,构建 RBush + Supercluster 索引,根据视窗返回渲染指令;WebView 侧在 AMap 之上叠加 `<canvas>`,接收指令批量绘制扇区(支持 LOD 三档:circle/triangle/polygon),命中检测保留 WebView 侧 `_hitTest` 作为主用、`sectorRenderer.queryAt` 作为备用。

**Tech Stack:** TypeScript、React Native WebView、Canvas 2D API、RBush、Supercluster、AMap JS SDK 2.0

**关联设计文档**:[2026-08-12-canvas-rendering-optimization-design.md](file:///e:/mobile-app/docs/superpowers/specs/2026-08-12-canvas-rendering-optimization-design.md)

**已实现**:`src/services/sectorRenderer.ts`(P0 阶段已完成)

---

## 阶段 P1:WebView Canvas 渲染层

### Task 1:在 HTML 模板中添加 Canvas 元素

**Files:**
- Modify: `src/components/Map/MapView.tsx` (HTML_TEMPLATE 字符串,在 `initMap` 函数之前)

**Step 1: 读取 HTML_TEMPLATE 当前结构**

Run: `Grep "HTML_TEMPLATE|<div id=\"map\">|<script>" src/components/Map/MapView.tsx`
Expected: 定位到 HTML 模板的 body 结构

**Step 2: 在 `<div id="map">` 之后添加 Canvas 元素**

在 HTML 模板的 `<body>` 内,`<div id="map"></div>` 之后添加:

```html
<canvas id="sectorCanvas" style="position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:10;"></canvas>
```

**Step 3: 在 `<script>` 标签内,`initMap` 函数之前添加 Canvas 初始化代码**

```javascript
/* Sector Canvas layer */
var sectorCanvas = document.getElementById('sectorCanvas');
var sctx = sectorCanvas ? sectorCanvas.getContext('2d') : null;
var _canvasDpr = 1;
var _canvasW = 0, _canvasH = 0;

function resizeCanvas() {
  if (!sectorCanvas || !sctx) return;
  _canvasDpr = window.devicePixelRatio || 1;
  _canvasW = window.innerWidth;
  _canvasH = window.innerHeight;
  sectorCanvas.width = _canvasW * _canvasDpr;
  sectorCanvas.height = _canvasH * _canvasDpr;
  sectorCanvas.style.width = _canvasW + 'px';
  sectorCanvas.style.height = _canvasH + 'px';
  sctx.setTransform(_canvasDpr, 0, 0, _canvasDpr, 0, 0);
}
resizeCanvas();
window.addEventListener('resize', resizeCanvas);
```

**Step 4: 验证修改**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 不报新的语法错误(可能有历史遗留错误)

**Step 5: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "feat(map): add Canvas overlay element for sector rendering"
```

---

### Task 2:实现 window.drawSectors 函数

**Files:**
- Modify: `src/components/Map/MapView.tsx` (HTML_TEMPLATE,在 Canvas 初始化代码之后)

**Step 1: 添加 drawSectors 函数**

在 Canvas 初始化代码之后,`initMap` 函数之前添加:

```javascript
/* Batch draw sectors on Canvas with LOD support */
var _lastDrawCmd = null;
var _viewportSectors = [];  // 供 _hitTest 使用的视窗内扇区

window.drawSectors = function(cmd) {
  _lastDrawCmd = cmd;
  _viewportSectors = cmd.sectors || [];
  if (!sctx || !sectorCanvas || !map) return;
  
  // 清空 Canvas
  sctx.clearRect(0, 0, _canvasW, _canvasH);
  
  var lod = cmd.lod;
  var i, n = _viewportSectors.length;
  
  // LOD: circle(聚类点)
  if (lod === 'circle' && cmd.clusters) {
    sctx.fillStyle = 'rgba(76,175,80,0.7)';
    sctx.strokeStyle = '#2E7D32';
    sctx.lineWidth = 1;
    for (i = 0; i < cmd.clusters.length; i++) {
      var c = cmd.clusters[i];
      var pt = map.lngLatToContainer(new AMap.LngLat(c.coordinates[0], c.coordinates[1]));
      // 视窗剔除
      if (pt.x < -30 || pt.x > _canvasW + 30 || pt.y < -30 || pt.y > _canvasH + 30) continue;
      var r = Math.min(20, 6 + Math.log2(c.count || 1) * 3);
      sctx.beginPath();
      sctx.arc(pt.x, pt.y, r, 0, 2 * Math.PI);
      sctx.fill();
      sctx.stroke();
      // 数字
      sctx.fillStyle = '#fff';
      sctx.font = '10px sans-serif';
      sctx.textAlign = 'center';
      sctx.textBaseline = 'middle';
      sctx.fillText(String(c.count), pt.x, pt.y);
      sctx.fillStyle = 'rgba(76,175,80,0.7)';
    }
    return;
  }
  
  // LOD: triangle / polygon
  for (i = 0; i < n; i++) {
    var s = _viewportSectors[i];
    if (!s || s.latitude == null || s.longitude == null) continue;
    
    var gcj = wgs84ToGcj02(s.latitude, s.longitude);
    var center = map.lngLatToContainer(new AMap.LngLat(gcj[1], gcj[0]));
    // 视窗剔除(留 50px 余量)
    if (center.x < -50 || center.x > _canvasW + 50 || center.y < -50 || center.y > _canvasH + 50) continue;
    
    var isSelected = (cmd.selectedId && s.id === cmd.selectedId);
    var color, stroke;
    if (isSelected) {
      color = 'rgba(229,57,53,0.55)';
      stroke = '#B71C1C';
    } else if (s.networkType === 'LTE') {
      color = 'rgba(76,175,80,0.35)';
      stroke = '#2E7D32';
    } else {
      color = 'rgba(33,150,243,0.35)';
      stroke = '#1565C0';
    }
    sctx.fillStyle = color;
    sctx.strokeStyle = stroke;
    sctx.lineWidth = isSelected ? 3 : 1;
    
    // 判断室分扇区
    var ct = String(s.cell_cover_type);
    var isIndoor = s.cell_cover_type === 4 || ct === '室分' || ct === '室内';
    
    if (isIndoor) {
      // 室分画圆:30 米半径
      var edgePt = map.lngLatToContainer(new AMap.LngLat(
        gcj[1] + 30 / (111320 * Math.cos(gcj[0] * Math.PI / 180)),
        gcj[0]
      ));
      var rPx = Math.max(4, Math.abs(edgePt.x - center.x));
      sctx.beginPath();
      sctx.arc(center.x, center.y, rPx, 0, 2 * Math.PI);
      sctx.fill();
      sctx.stroke();
    } else {
      // 室外画扇形
      var az = (s.azimuth == null ? 0 : Number(s.azimuth));
      var bw = (s.beamwidth == null ? 65 : Number(s.beamwidth));
      var sa = (90 - az - bw / 2) * Math.PI / 180;
      var ea = (90 - az + bw / 2) * Math.PI / 180;
      var cosLat = Math.cos(gcj[0] * Math.PI / 180);
      var step = (lod === 'triangle') ? (bw * Math.PI / 180 / 2) : (5 * Math.PI / 180);
      var maxStep = (ea - sa);
      
      sctx.beginPath();
      sctx.moveTo(center.x, center.y);
      if (lod === 'triangle') {
        // 三角形:只画 3 点(中心 + 两端)
        var p1 = map.lngLatToContainer(new AMap.LngLat(
          gcj[1] + 60 * Math.cos(sa) / (111320 * cosLat),
          gcj[0] + 60 * Math.sin(sa) / 110540
        ));
        var p2 = map.lngLatToContainer(new AMap.LngLat(
          gcj[1] + 60 * Math.cos(ea) / (111320 * cosLat),
          gcj[0] + 60 * Math.sin(ea) / 110540
        ));
        sctx.lineTo(p1.x, p1.y);
        sctx.lineTo(p2.x, p2.y);
      } else {
        // polygon:按 5° 步长画完整扇区
        for (var a = sa; a <= ea; a += step) {
          var p = map.lngLatToContainer(new AMap.LngLat(
            gcj[1] + 60 * Math.cos(a) / (111320 * cosLat),
            gcj[0] + 60 * Math.sin(a) / 110540
          ));
          sctx.lineTo(p.x, p.y);
        }
        // 确保画到 ea
        var pEnd = map.lngLatToContainer(new AMap.LngLat(
          gcj[1] + 60 * Math.cos(ea) / (111320 * cosLat),
          gcj[0] + 60 * Math.sin(ea) / 110540
        ));
        sctx.lineTo(pEnd.x, pEnd.y);
      }
      sctx.closePath();
      sctx.fill();
      sctx.stroke();
    }
  }
};
```

**Step 3: 验证语法**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 无新增语法错误

**Step 4: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "feat(map): implement window.drawSectors with LOD support"
```

---

### Task 3:实现 window.highlightSector 和 scheduleRedraw

**Files:**
- Modify: `src/components/Map/MapView.tsx` (HTML_TEMPLATE,在 drawSectors 之后)

**Step 1: 添加 highlightSector 函数**

```javascript
/* Highlight selected sector by re-drawing with selectedId */
window.highlightSector = function(id) {
  if (_lastDrawCmd) {
    _lastDrawCmd.selectedId = id;
    window.drawSectors(_lastDrawCmd);
  }
};

/* Deselect sector */
window.deselectSectorCanvas = function() {
  if (_lastDrawCmd) {
    _lastDrawCmd.selectedId = null;
    window.drawSectors(_lastDrawCmd);
  }
};
```

**Step 2: 添加 scheduleRedraw 函数(80ms 节流)**

```javascript
/* Throttled viewport change notifier */
var _redrawTimer = null;
function scheduleRedraw() {
  if (_redrawTimer) return;
  _redrawTimer = setTimeout(function() {
    _redrawTimer = null;
    if (!map) return;
    var zoom = map.getZoom();
    var bounds = map.getBounds();
    if (window.ReactNativeWebView) {
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type: 'viewportChanged',
        zoom: zoom,
        bounds: {
          west: bounds.getSouthWest().getLng(),
          south: bounds.getSouthWest().getLat(),
          east: bounds.getNorthEast().getLng(),
          north: bounds.getNorthEast().getLat()
        }
      }));
    }
  }, 80);
}

/* Drag-time immediate redraw (reuse last cmd, no data request) */
function redrawOnDrag() {
  if (_lastDrawCmd) window.drawSectors(_lastDrawCmd);
}
```

**Step 3: 在 initMap 函数内添加事件监听**

定位到 `initMap` 函数(L502),在 `map.on('click', ...)` 之前添加:

```javascript
/* Canvas viewport sync */
map.on('zoomend', scheduleRedraw);
map.on('moveend', scheduleRedraw);
map.on('dragend', scheduleRedraw);
map.on('drag', redrawOnDrag);
```

**Step 4: 验证语法**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 无新增语法错误

**Step 5: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "feat(map): add highlightSector and scheduleRedraw for Canvas sync"
```

---

### Task 4:实现 window.hitTestSector

**Files:**
- Modify: `src/components/Map/MapView.tsx` (HTML_TEMPLATE)

**Step 1: 添加 hitTestSector 函数**

在 `scheduleRedraw` 之后添加:

```javascript
/* Hit test: send click point to Native for RBush query */
window.hitTestSector = function(containerX, containerY) {
  if (!map) return;
  var lngLat = map.containerToLngLat(new AMap.Pixel(containerX, containerY));
  if (!lngLat) return;
  if (window.ReactNativeWebView) {
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'hitTest',
      lat: lngLat.getLat(),
      lng: lngLat.getLng()
    }));
  }
};
```

**Step 2: 修改 map.on('click') 逻辑**

定位到 [MapView.tsx#L513](file:///e:/mobile-app/src/components/Map/MapView.tsx#L513) `map.on('click',function(e){...})`。

在现有 `_hitTest(lng,lat)` 调用之前,先尝试在 `_viewportSectors` 上跑 `_hitTest`(主用),未命中则发 `hitTest` 消息(备用):

```javascript
map.on('click', function(e) {
  var lat = e.lnglat.getLat(), lng = e.lnglat.getLng();
  /* In measure/marker mode, send mapClick directly */
  if (window._measureMode || window._markerMode) {
    if (window.ReactNativeWebView) {
      window.ReactNativeWebView.postMessage(JSON.stringify({type: 'mapClick', lat: lat, lng: lng}));
    }
    return;
  }
  /* 主用:在视窗内扇区上跑 _hitTest(同步,低延迟) */
  var hit = _hitTest(lng, lat);
  if (hit) {
    selectSector(hit.data.id);
    if (window.ReactNativeWebView) {
      window.ReactNativeWebView.postMessage(JSON.stringify({type: 'sectorClick', sector: hit.data}));
    }
    return;
  }
  /* 备用:发回 Native 用 RBush 查询 */
  if (window.ReactNativeWebView) {
    window.ReactNativeWebView.postMessage(JSON.stringify({type: 'hitTest', lat: lat, lng: lng}));
  }
});
```

**Step 3: 验证语法**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 无新增语法错误

**Step 4: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "feat(map): add hitTestSector fallback to Native RBush query"
```

---

### Task 5:修改 _hitTest 使用 _viewportSectors

**Files:**
- Modify: `src/components/Map/MapView.tsx` (HTML_TEMPLATE,`_hitTest` 函数附近 L142-L178)

**Step 1: 修改 _hitTest 从 _viewportSectors 读取数据**

现有 `_hitTest` 遍历 `sectorOverlayMap`,改为遍历 `_viewportSectors`:

```javascript
/* Hit-test: find sector at point (using _viewportSectors) */
function _hitTest(lng, lat) {
  var bestInside = null, bestInsideDist = Infinity;
  var bestBearing = null, bestBearingDist = Infinity, bestBearingDiff = Infinity;
  var bestNear = null, bestNearDist = Infinity;
  var checked = 0;
  
  for (var i = 0; i < _viewportSectors.length; i++) {
    var sector = _viewportSectors[i];
    if (!sector || sector.latitude == null || sector.longitude == null) continue;
    
    var gcj = wgs84ToGcj02(sector.latitude, sector.longitude);
    var sLat = gcj[0], sLng = gcj[1];
    var d = _dist(sLat, sLng, lat, lng);
    checked++;
    
    var ct = String(sector.cell_cover_type);
    var isIndoor = sector.cell_cover_type === 4 || ct === '室分' || ct === '室内';
    
    if (isIndoor) {
      if (d <= 30 && d < bestInsideDist) {
        bestInsideDist = d;
        bestInside = { data: sector, gcjLat: sLat, gcjLng: sLng, type: 'circle', radius: 30 };
      } else if (d <= 150 && d < bestNearDist) {
        bestNearDist = d;
        bestNear = { data: sector, gcjLat: sLat, gcjLng: sLng };
      }
    } else {
      // 构建多边形
      var az = (sector.azimuth == null ? 0 : Number(sector.azimuth));
      var bw = (sector.beamwidth == null ? 65 : Number(sector.beamwidth));
      var pts = [[sLng, sLat]];
      var sa = 90 - az - bw / 2, ea = 90 - az + bw / 2;
      for (var a = sa; a <= ea; a += 5) {
        var rad = a * Math.PI / 180;
        var dx = 60 * Math.cos(rad), dy = 60 * Math.sin(rad);
        var dLng = dx / (111320 * Math.cos(sLat * Math.PI / 180));
        var dLat = dy / 110540;
        pts.push([sLng + dLng, sLat + dLat]);
      }
      pts.push([sLng, sLat]);
      
      if (_inPoly(lng, lat, pts)) {
        if (d < bestInsideDist) {
          bestInsideDist = d;
          bestInside = { data: sector, gcjLat: sLat, gcjLng: sLng, type: 'poly', path: pts };
        }
      } else {
        var bearing = _bearing(sLat, sLng, lat, lng);
        var aDiff = _angleDiff(bearing, az);
        if (aDiff <= bw / 2 && d <= 300) {
          if (aDiff < bestBearingDiff || (aDiff === bestBearingDiff && d < bestBearingDist)) {
            bestBearingDiff = aDiff;
            bestBearingDist = d;
            bestBearing = { data: sector, gcjLat: sLat, gcjLng: sLng };
          }
        } else if (d <= 300 && d < bestNearDist) {
          bestNearDist = d;
          bestNear = { data: sector, gcjLat: sLat, gcjLng: sLng };
        }
      }
    }
  }
  
  var best = bestInside || bestBearing || bestNear;
  return best;
}
```

**Step 2: 修改 selectSector 函数**

[L179-L193](file:///e:/mobile-app/src/components/Map/MapView.tsx#L179-L193) 改为调 `highlightSector`:

```javascript
var selectedSectorId = null;
function selectSector(id) {
  selectedSectorId = id;
  window.highlightSector(id);
}
function deselectSector() {
  selectedSectorId = null;
  window.deselectSectorCanvas();
}
window.selectSector = function(id) { selectSector(id); };
window.deselectSector = function() { deselectSector(); };
```

**Step 3: 验证语法**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 无新增语法错误

**Step 4: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "refactor(map): rewrite _hitTest to use _viewportSectors, selectSector to use Canvas highlight"
```

---

### Task 6:移除旧的 window.updateSectors 实现并保留兼容入口

**Files:**
- Modify: `src/components/Map/MapView.tsx` (HTML_TEMPLATE,L196-L215)

**Step 1: 修改 window.updateSectors 为兼容入口**

不再创建 AMap.Polygon,改为存数据到 `_viewportSectors` 并触发 `drawSectors`(但此时没有 cmd,所以仅存数据):

```javascript
/* Legacy compat: store sectors data (called by Native for initial sync) */
window.updateSectors = function(sectors) {
  _log('updateSectors (legacy): ' + sectors.length);
  _viewportSectors = sectors || [];
  /* 不再创建 AMap.Polygon,由 sectorRenderer 管线驱动 Canvas */
};
```

**Step 2: 修改 clearOverlays 函数**

[L485-L498](file:///e:/mobile-app/src/components/Map/MapView.tsx#L485-L498) 在最后添加 Canvas 清空:

```javascript
window.clearOverlays = function() {
  _log('clearOverlays');
  if (window.sectorGroup) { window.sectorGroup.clearOverlays(); }
  if (window.markerGroup) { window.markerGroup.clearOverlays(); }
  if (window.measureGroup) { window.measureGroup.clearOverlays(); }
  if (_routeGroup) { _routeGroup.clearOverlays(); }
  if (_destinationPin) { map.remove(_destinationPin); _destinationPin = null; }
  if (_destinationMarker) { map.remove(_destinationMarker); _destinationMarker = null; }
  if (_userLocationMarker) { map.remove(_userLocationMarker); _userLocationMarker = null; }
  _routePolyline = null; _routePassedPolyline = null; _routePolylinePoints = [];
  /* 清空 Canvas */
  if (sctx && sectorCanvas) sctx.clearRect(0, 0, _canvasW, _canvasH);
  _viewportSectors = [];
  _lastDrawCmd = null;
  window.deselectSector();
};
```

**Step 3: 验证语法**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 无新增语法错误

**Step 4: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "refactor(map): replace updateSectors AMap.Polygon with Canvas data store"
```

---

## 阶段 P2:Native 侧集成 sectorRenderer

### Task 7:在 MapView.tsx 导入 sectorRenderer 并替换 syncAllData

**Files:**
- Modify: `src/components/Map/MapView.tsx` (顶部 imports + syncAllData 函数 L595-L609)

**Step 1: 添加 import**

在文件顶部 imports 区域添加:

```typescript
import { sectorRenderer, RenderCommand } from '@/services/sectorRenderer';
```

**Step 2: 修改 syncAllData 函数**

[L597-L609](file:///e:/mobile-app/src/components/Map/MapView.tsx#L597-L609) 修改扇区同步部分:

```typescript
const syncAllData = useCallback(() => {
  if (!mapReady) return;
  const state = useMapStore.getState();
  const visibleLte = state.layers?.lte?.visible ? state.lteSectors : [];
  const visibleNr = state.layers?.nr?.visible ? state.nrSectors : [];
  
  // 扇区:走 sectorRenderer 管线
  sectorRenderer.updateSectors(visibleLte, visibleNr);
  // 触发首次视窗查询
  injectJS(`window.requestAnimationFrame(function(){ if(window._triggerViewport) window._triggerViewport(); });`);
  
  // 其他数据保持不变
  injectJS(`window.updateMarkers(${JSON.stringify(state.markers || [])});`);
  injectJS(`window.updateMeasurePoints(${JSON.stringify(state.measurePoints || [])}, ${!!state.measureMode}, ${!!state.measureFinished});`);
  injectJS(`window.updateMarkerMode(${!!state.markerMode});`);
  if (state.searchMarker) injectJS(`window.updateSearchMarker(${JSON.stringify(state.searchMarker)});`);
  else injectJS('window.updateSearchMarker(null);');
}, [mapReady, injectJS]);
```

**Step 3: 在 HTML_TEMPLATE 内添加 _triggerViewport 函数**

在 `scheduleRedraw` 之后添加:

```javascript
/* Called by Native after updateSectors to trigger first render */
window._triggerViewport = function() {
  if (!map) return;
  var zoom = map.getZoom();
  var bounds = map.getBounds();
  if (window.ReactNativeWebView) {
    window.ReactNativeWebView.postMessage(JSON.stringify({
      type: 'viewportChanged',
      zoom: zoom,
      bounds: {
        west: bounds.getSouthWest().getLng(),
        south: bounds.getSouthWest().getLat(),
        east: bounds.getNorthEast().getLng(),
        north: bounds.getNorthEast().getLat()
      }
    }));
  }
};
```

**Step 4: 验证语法**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 无新增语法错误

**Step 5: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "feat(map): integrate sectorRenderer in syncAllData"
```

---

### Task 8:修改扇区数据变化的 useEffect

**Files:**
- Modify: `src/components/Map/MapView.tsx` (useEffect L688-L699)

**Step 1: 修改 useEffect 调用 sectorRenderer**

```typescript
// Re-sync sectors when data changes (skip initial mapReady)
const sectorSyncedRef = useRef(false);
useEffect(() => {
  if (!mapReady) return;
  if (!sectorSyncedRef.current) {
    sectorSyncedRef.current = true;
    return; // skip first run — handled by syncAllData
  }
  const visibleLte = layers?.lte?.visible ? lteSectors : [];
  const visibleNr = layers?.nr?.visible ? nrSectors : [];
  // 走 sectorRenderer 管线,不直接 injectJS
  sectorRenderer.updateSectors(visibleLte, visibleNr);
  // 触发视窗重绘
  injectJS(`window._triggerViewport && window._triggerViewport();`);
}, [lteSectors, nrSectors, layers?.lte?.visible, layers?.nr?.visible, mapReady]);
```

**Step 2: 验证语法**

Run: `npx tsc --noEmit --pretty false 2>&1 | findstr "MapView"`
Expected: 无新增语法错误

**Step 3: 提交**

```bash
git add src/components/Map/MapView.tsx
git commit -m "feat(map): route sector data changes through sectorRenderer"
```

---

### Task 9:在 handleMessage 添加 viewportChanged 分支

**Files:**
- Modify: `src/components/Map/MapView.tsx` (handleMessage 函数 L611+)

**Step 1: 在 switch(data.type) 中添加 viewportChanged 分支**

```typescript
case 'viewportChanged': {
  // 计算渲染指令
  const cmd = sectorRenderer.computeRender(data.zoom, data.bounds);
  // 如果有选中扇区,传入