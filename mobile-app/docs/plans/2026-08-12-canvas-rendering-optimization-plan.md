# Canvas 批量渲染性能优化实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 用 Canvas 批量绘制替代 AMap.Polygon 全量创建,使万级扇区在低端机 Android 7.0 上首屏渲染 < 1.5s、拖动 FPS ≥ 30。

**Architecture:** Native 侧新增 `sectorRenderer` 单例(✅ 已实现),订阅 store 扇区数据,通过 `viewportFilter` (RBush) 与 `clusterManager` (Supercluster) 计算视窗内子集,通过 JS Bridge 推送给 WebView。WebView 侧在 AMap 之上叠加 `<canvas>`,批量 `fill()` 绘制扇区,支持三档 LOD(circle/triangle/polygon)。

**Tech Stack:** TypeScript、React Native WebView、Canvas 2D API、RBush、Supercluster

**关联设计文档**:[2026-08-12-canvas-rendering-optimization-design.md](file:///e:/mobile-app/docs/superpowers/specs/2026-08-12-canvas-rendering-optimization-design.md)

**已实现**:[src/services/sectorRenderer.ts](file:///e:/mobile-app/src/services/sectorRenderer.ts) — 含 updateSectors / computeRender / queryAt(4 级命中检测) / getLod / clear

**测试策略说明**:项目未配置测试框架(见 [AGENTS.md](file:///e:/mobile-app/AGENTS.md)),本计划以"TypeScript 类型检查 + 手工验证步骤 + 期望结果"代替自动化测试。关键算法已在 `sectorRenderer.ts` 中实现并通过 tsc 验证。MapView.tsx 改造的验证依赖真机/模拟器跑场景 3-4。

---

## Task 1:MapView.tsx 顶部导入 sectorRenderer

**Files:**
- Modify: `src/components/Map/MapView.tsx:1-7`

**Step 1:读取当前 import 区域**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (limit 10)
Expected: 第 1-7 行包含 React、react-native、react-native-webview、useMapStore、resetNavUiAutoHide、wgs84ToGcj02 的导入

**Step 2:在 import 末尾添加 sectorRenderer 导入**

Edit `src/components/Map/MapView.tsx`,在第 6 行 `import { wgs84ToGcj02 } from '../../utils/coordinate';` 之后添加:
```typescript
import { sectorRenderer, RenderCommand } from '../../services/sectorRenderer';
```

**Step 3:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行(历史遗留),不新增 `MapView.tsx` 相关错误

---

## Task 2:HTML_TEMPLATE 新增 Canvas 元素与上下文初始化

**Files:**
- Modify: `src/components/Map/MapView.tsx` — HTML_TEMPLATE 中 `initMap` 函数内(约 L502-L510)

**Step 1:读取 initMap 函数当前内容**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (offset 500, limit 20)
Expected: 看到 `function initMap()` 与 `map=new AMap.Map(...)` 等

**Step 2:在 initMap 函数末尾添加 Canvas 初始化代码**

在 `initMap` 函数内,`map.on('complete',...)` 之后(约 L511),添加以下代码:

```javascript
/* === Canvas 扇区渲染层 === */
var sectorCanvas=document.createElement('canvas');
sectorCanvas.id='sectorCanvas';
sectorCanvas.style.cssText='position:absolute;top:0;left:0;width:100%;height:100%;pointer-events:none;z-index:10';
document.getElementById('map').appendChild(sectorCanvas);
var sctx=sectorCanvas.getContext('2d');
window._sectorCanvasCtx=sctx;
window._sectorCanvas=sectorCanvas;
window._lastDrawCmd=null;
window._viewportSectors=[];
function resizeCanvas(){
  if(!sectorCanvas||!map)return;
  var dpr=window.devicePixelRatio||1;
  var w=window.innerWidth,h=window.innerHeight;
  sectorCanvas.width=w*dpr;sectorCanvas.height=h*dpr;
  sectorCanvas.style.width=w+'px';sectorCanvas.style.height=h+'px';
  if(sctx)sctx.scale(dpr,dpr);
}
resizeCanvas();
window.addEventListener('resize',resizeCanvas);
```

**Step 3:验证 HTML 模板语法正确**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 3:实现 window.drawSectors 函数

**Files:**
- Modify: `src/components/Map/MapView.tsx` — HTML_TEMPLATE 中 `window.updateSectors` 定义附近(约 L196-L215)

**Step 1:读取现有 updateSectors 函数**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (offset 194, limit 25)
Expected: 看到 `window.updateSectors=function(sectors){...}` 完整实现

**Step 2:在 updateSectors 之后添加 drawSectors 函数**

在 `window.updateSectors` 函数定义之后(约 L215 后),添加:

```javascript
/* === Canvas 批量绘制扇区 === */
window.drawSectors=function(cmd){
  if(!sctx||!sectorCanvas||!map)return;
  _log('drawSectors: lod='+cmd.lod+' sectors='+(cmd.sectors?cmd.sectors.length:0)+' clusters='+(cmd.clusters?cmd.clusters.length:0));
  window._lastDrawCmd=cmd;
  window._viewportSectors=cmd.sectors||[];
  sctx.clearRect(0,0,sectorCanvas.width,sectorCanvas.height);
  /* LOD: circle — 聚类圆点 */
  if(cmd.lod==='circle'&&cmd.clusters){
    for(var i=0;i<cmd.clusters.length;i++){
      var c=cmd.clusters[i];
      var gcj=wgs84ToGcj02(c.coordinates[1],c.coordinates[0]);
      var px=map.lngLatToContainer([gcj[1],gcj[0]]);
      var r=Math.min(20,6+Math.log2((c.count||1)+1)*3);
      sctx.fillStyle='rgba(76,175,80,0.7)';
      sctx.beginPath();sctx.arc(px.x,px.y,r,0,2*Math.PI);sctx.fill();
      sctx.fillStyle='#fff';sctx.font='10px sans-serif';sctx.textAlign='center';
      sctx.fillText(String(c.count||1),px.x,px.y+3);
    }
    return;
  }
  /* LOD: triangle / polygon — 视窗内单扇区 */
  var sectors=cmd.sectors||[];
  var selectedId=cmd.selectedId||null;
  for(var k=0;k<sectors.length;k++){
    var s=sectors[k];
    if(s.latitude==null||s.longitude==null)continue;
    var gcj2=wgs84ToGcj02(s.latitude,s.longitude);
    var center=map.lngLatToContainer([gcj2[1],gcj2[0]]);
    /* 视窗外裁剪 */
    if(center.x<-100||center.x>window.innerWidth+100||center.y<-100||center.y>window.innerHeight+100)continue;
    var isIndoor=(s.cell_cover_type===4||String(s.cell_cover_type)==='室分'||String(s.cell_cover_type)==='室内');
    var isSelected=(selectedId===s.id);
    var fillColor=isSelected?'rgba(229,57,53,0.55)':(s.networkType==='LTE'?'rgba(76,175,80,0.35)':'rgba(33,150,243,0.35)');
    var strokeColor=isSelected?'#B71C1C':(s.networkType==='LTE'?'#2E7D32':'#1565C0');
    sctx.fillStyle=fillColor;sctx.strokeStyle=strokeColor;sctx.lineWidth=isSelected?3:1;
    sctx.beginPath();
    if(isIndoor){
      /* 室分:画圆,30m 半径 */
      var edgePx=map.lngLatToContainer([gcj2[1]+30/111320,gcj2[0]]);
      var rPx=Math.abs(edgePx.x-center.x);
      sctx.arc(center.x,center.y,rPx,0,2*Math.PI);
    }else{
      /* 室外:画扇区 polygon */
      var az=(s.azimuth==null?0:Number(s.azimuth));
      var bw=(s.beamwidth==null?65:Number(s.beamwidth));
      var sa=(90-az-bw/2)*Math.PI/180;
      var ea=(90-az+bw/2)*Math.PI/180;
      sctx.moveTo(center.x,center.y);
      for(var a=sa;a<=ea;a+=Math.PI/36){
        var dx=60*Math.cos(a),dy=60*Math.sin(a);
        var dLng=dx/(111320*Math.cos(gcj2[0]*Math.PI/180));
        var dLat=dy/110540;
        var edge=map.lngLatToContainer([gcj2[1]+dLng,gcj2[0]+dLat]);
        sctx.lineTo(edge.x,edge.y);
      }
    }
    sctx.closePath();sctx.fill();sctx.stroke();
  }
};
```

**Step 3:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 4:实现 scheduleRedraw 与事件监听

**Files:**
- Modify: `src/components/Map/MapView.tsx` — HTML_TEMPLATE 中 initMap 之后(约 L544)

**Step 1:读取现有 dragend 监听位置**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (offset 540, limit 10)
Expected: 看到第 544 行 `map.on('dragend',function(){...})`

**Step 2:在 dragend 监听之后添加 scheduleRedraw 与新事件**

在第 544 行之后,添加:

```javascript
/* === Canvas 重绘调度(80ms 节流)=== */
var _redrawTimer=null;
window.scheduleRedraw=function(){
  if(_redrawTimer)return;
  _redrawTimer=setTimeout(function(){
    _redrawTimer=null;
    if(!map)return;
    var zoom=map.getZoom();
    var b=map.getBounds();
    if(window.ReactNativeWebView){
      window.ReactNativeWebView.postMessage(JSON.stringify({
        type:'viewportChanged',
        zoom:zoom,
        bounds:{
          west:b.getSouthWest().getLng(),
          south:b.getSouthWest().getLat(),
          east:b.getNorthEast().getLng(),
          north:b.getNorthEast().getLat()
        }
      }));
    }
  },80);
};
/* 拖动中实时重绘(用上次数据,无数据传输) */
map.on('drag',function(){
  if(window._lastDrawCmd)window.drawSectors(window._lastDrawCmd);
});
/* 拖动/缩放结束后请求新数据 */
map.on('moveend',window.scheduleRedraw);
map.on('zoomend',window.scheduleRedraw);
```

**Step 3:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 5:替换扇区数据同步逻辑

**Files:**
- Modify: `src/components/Map/MapView.tsx:595-609` (syncAllData)
- Modify: `src/components/Map/MapView.tsx:688-699` (useEffect)

**Step 1:读取 syncAllData 函数**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (offset 595, limit 15)
Expected: 看到 `const syncAllData = useCallback(() => {...})`

**Step 2:修改 syncAllData 中的扇区同步**

Edit `src/components/Map/MapView.tsx`,将第 602-603 行:
```typescript
    const allSectors = [...visibleLte, ...visibleNr];
    injectJS(`window.updateSectors(${JSON.stringify(allSectors)});`);
```
替换为:
```typescript
    const allSectors = [...visibleLte, ...visibleNr];
    sectorRenderer.updateSectors(visibleLte, visibleNr);
    injectJS(`window.scheduleRedraw();`);
```

**Step 3:读取 useEffect 监听扇区变化**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (offset 688, limit 12)
Expected: 看到 `useEffect(() => {...}, [lteSectors, nrSectors, ...])`

**Step 4:修改 useEffect 中的扇区同步**

Edit `src/components/Map/MapView.tsx`,将第 696-698 行:
```typescript
    const visibleLte = layers?.lte?.visible ? lteSectors : [];
    const visibleNr = layers?.nr?.visible ? nrSectors : [];
    injectJS(`window.updateSectors(${JSON.stringify([...visibleLte, ...visibleNr])});`);
```
替换为:
```typescript
    const visibleLte = layers?.lte?.visible ? lteSectors : [];
    const visibleNr = layers?.nr?.visible ? nrSectors : [];
    sectorRenderer.updateSectors(visibleLte, visibleNr);
    injectJS(`window.scheduleRedraw();`);
```

**Step 5:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 6:扩展 handleMessage 处理 viewportChanged 消息

**Files:**
- Modify: `src/components/Map/MapView.tsx:611-659` (handleMessage switch)

**Step 1:读取 handleMessage switch 结构**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (offset 611, limit 50)
Expected: 看到 `switch (data.type) { case 'mapReady': ... case 'mapClick': ... }` 等

**Step 2:在 switch 中添加 viewportChanged 分支**

在 `case 'mapClick':` 之前(约 L630 之前),添加:

```typescript
        case 'viewportChanged': {
          const cmd = sectorRenderer.computeRender(data.zoom, data.bounds);
          injectJS(`window.drawSectors(${JSON.stringify(cmd)});`);
          break;
        }
```

**Step 3:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 7:修改选中扇区高亮逻辑

**Files:**
- Modify: `src/components/Map/MapView.tsx` — 新增 useEffect 监听 selectedSector

**Step 1:查找现有 selectedSector 处理**

Run: `Grep -n "selectedSector" e:\mobile-app\src\components\Map\MapView.tsx`
Expected: 找到 selectedSector 在 props 中的声明与使用位置

**Step 2:新增 useEffect 触发 Canvas 高亮重绘**

在扇区数据同步的 useEffect 之后(约 L699 之后),添加:

```typescript
  // 选中扇区变化时触发 Canvas 重绘高亮
  useEffect(() => {
    if (!mapReady) return;
    if (window._lastDrawCmd) {
      const cmd = { ...window._lastDrawCmd, selectedId: selectedSector?.id || null };
      injectJS(`window.drawSectors(${JSON.stringify(cmd)});`);
    }
  }, [selectedSector, mapReady]);
```

**注意**:`window._lastDrawCmd` 是 WebView 侧变量,在 Native 侧不可直接读取。这里实际是通过 injectJS 让 WebView 侧用自己缓存的 `_lastDrawCmd` 重绘,所以应改为:

```typescript
  useEffect(() => {
    if (!mapReady) return;
    if (selectedSector) {
      injectJS(`window.highlightSector(${JSON.stringify(selectedSector.id)});`);
    } else {
      injectJS(`window.highlightSector(null);`);
    }
  }, [selectedSector, mapReady]);
```

**Step 3:在 HTML_TEMPLATE 中实现 highlightSector 函数**

在 `window.drawSectors` 定义之后,添加:

```javascript
window.highlightSector=function(id){
  if(!window._lastDrawCmd)return;
  var cmd=window._lastDrawCmd;
  cmd.selectedId=id;
  window.drawSectors(cmd);
};
```

**Step 4:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 8:修改 clearOverlays 清除 Canvas

**Files:**
- Modify: `src/components/Map/MapView.tsx:485-498` (window.clearOverlays 定义)

**Step 1:读取 clearOverlays 当前实现**

Run: `Read e:\mobile-app\src\components\Map\MapView.tsx` (offset 485, limit 15)
Expected: 看到 `window.clearOverlays=function(){...}` 与 `sectorGroup.clearOverlays()` 等

**Step 2:在 clearOverlays 中添加 Canvas 清除**

Edit `src/components/Map/MapView.tsx`,在 `window.clearOverlays` 函数内,`window.deselectSector()` 之后(约 L497),添加:

```javascript
if(sctx&&sectorCanvas){sctx.clearRect(0,0,sectorCanvas.width,sectorCanvas.height);window._lastDrawCmd=null;window._viewportSectors=[]}
```

**Step 3:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 9:实现 Canvas 降级机制

**Files:**
- Modify: `src/components/Map/MapView.tsx` — HTML_TEMPLATE 中 Canvas 初始化代码之后

**Step 1:在 resizeCanvas 之后添加降级判断**

在 Task 2 添加的 Canvas 初始化代码之后,添加:

```javascript
/* === Canvas 降级:Android 7.0 早期 WebView 不支持 getContext === */
if(!sctx){
  _log('Canvas not supported, fallback to AMap.Polygon');
  window.drawSectors=function(cmd){
    /* 降级到旧方案:用 window.updateSectors */
    if(cmd.sectors&&cmd.sectors.length>0){
      window.updateSectors(cmd.sectors);
    }
  };
  window.highlightSector=function(id){
    if(id)window.selectSector(id);
    else window.deselectSector();
  };
}
```

**Step 2:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行

---

## Task 10:打包验证

**Files:**
- 无修改,仅验证

**Step 1:运行 Android 打包**

Run: `cd e:\mobile-app ; npm run build:android`
Expected: 构建成功

**Step 2:验证 APK 文件存在**

Run: `ls e:\mobile-app\android\app\build\outputs\apk\release\app-release.apk`
Expected: 文件存在

---

## Task 11:低端机性能验证(场景 3 + 场景 4)

**Files:**
- 无修改,仅测试

**Step 1:在 Android 7.0 模拟器或真机安装 APK**

Run: `adb install -r e:\mobile-app\android\app\build\outputs\apk\release\app-release.apk`
Expected: `Success`

**Step 2:准备万级扇区测试数据**

准备一份 20000 扇区的 CSV 文件,放入设备存储或通过 app 内 document-picker 导入

**Step 3:执行场景 3 — 万级扇区加载**

- 启动 app → 进入地图 Tab → 导入测试数据
- 记录加载开始时间与渲染完成时间
- 期望:渲染完成 < 1.5s(目标),不崩溃,WebView 不 OOM

**Step 4:执行场景 4 — 地图拖动与缩放**

- 扇区加载完成后,连续拖动 10s
- 双指缩放 5 次
- 期望:无明显掉帧(低端机 ≥ 30 FPS,目标)

**Step 5:测量 FPS**

Run: `adb shell dumpsys gfxinfo com.networkplanning.mobile | Select-String "Total frames|Janky"`
Expected: 记录帧率数据,与改造前对比

**Step 6:记录性能数据**

在 `docs/superpowers/specs/2026-08-12-canvas-rendering-optimization-design.md` 末尾追加"性能验证结果"小节,记录:
- 改造前:首屏 ~5s,拖动 FPS ~10
- 改造后:首屏 ?? s,拖动 FPS ??
- 是否达到目标

---

## Task 12:功能回归验证(场景 5-10)

**Files:**
- 无修改,仅测试

**Step 1:场景 5 — GPS 定位与导航**

- 点击"我的位置" → 启动导航到任一扇区 → 行驶 30s
- 期望:定位准确,路径规划成功,TTS 播报正常
- 重点验证:Canvas 不干扰导航路径渲染(AMap.Polyline)

**Step 2:场景 6 — 文件导入 Excel**

- 数据 Tab → 导入 → 选择 .xlsx 文件
- 期望:解析成功,扇区正确显示在地图上

**Step 3:场景 8 — 后台定位保活**

- 启动导航 → 按 Home 键 → 等 2 分钟 → 拉回 app
- 期望:导航持续,TTS 仍在播报

**Step 4:场景 10 — 权限请求流程**

- 首次启动 → 拒绝定位权限 → 重新进入 app
- 期望:无崩溃,有友好提示

**Step 5:点击命中测试**

- 在地图上点击扇区
- 期望:正确选中扇区,高亮显示,弹出详情面板
- 重点验证:命中检测 4 级优先级(inside > bearing > near > nearest)

**Step 6:记录回归测试结果**

在 `docs/superpowers/specs/2026-08-12-canvas-rendering-optimization-design.md` 末尾追加"功能回归结果"小节

---

## 执行顺序与依赖

```
Task 1 (导入) ── Task 2 (Canvas 元素) ── Task 3 (drawSectors) ── Task 4 (scheduleRedraw) ──┐
                                                                                              │
Task 5 (替换数据同步) ── Task 6 (viewportChanged) ── Task 7 (高亮) ── Task 8 (clearOverlays) ── Task 9 (降级) ── Task 10 (打包) ── Task 11 (性能) ── Task 12 (回归)
```

- Task 1-9 必须按顺序执行(后一个依赖前一个的代码)
- Task 10 依赖 Task 1-9 全部完成
- Task 11-12 依赖 Task 10 打包成功,可并行执行

**关键里程碑**:
- Task 5 完成:启用 sectorRenderer 管线,但仍用旧 AMap.Polygon 渲染(P0 阶段完成)
- Task 9 完成:Canvas 渲染层完整,降级机制就绪(P1-P3 阶段完成)
- Task 12 完成:所有功能回归通过,可发布

---

## 回滚方案

如果改造后出现严重问题,可通过以下步骤快速回滚:

1. **注释掉 Task 5 的修改**:将 `sectorRenderer.updateSectors(...)` 改回 `injectJS(window.updateSectors(${JSON.stringify(allSectors)}))`
2. **保留 Canvas 代码**:Canvas 元素与 drawSectors 函数保留(不影响功能),只是不被调用
3. **`window.scheduleRedraw` 改为 no-op**:在 Task 4 的代码中添加 `if(!window._canvasEnabled) return;`

这样可以在不删除新代码的情况下,快速回退到旧的 AMap.Polygon 渲染方案。
