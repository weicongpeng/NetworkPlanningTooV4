# react-native-amap3d 迁移评估

## 背景与现状

本项目（e:\mobile-app，工参地图）是 Expo SDK 52 / React Native 0.76.9 的 Android 应用（仅 Android，已包含 `android/` 原生工程目录）。当前地图实现为 `react-native-webview` 内嵌高德 JS API 2.0，万级 LTE/NR 基站扇区通过 Canvas 叠加层绘制，拖动/缩放时扇区与底图存在脱节问题。`react-native-amap3d@^3.2.4` 已在 `package.json` 依赖中（第 42 行），Android autolinking 已生成，但源码未引用；`android/app/src/main/AndroidManifest.xml` 中尚无高德 key 相关配置。本文评估是否值得将地图层迁移到该原生 SDK 封装库。

## 库概况与关键事实

react-native-amap3d 是 qiuxiang（7c00）维护的高德地图 3D SDK 的 React Native 封装，支持 Android + iOS。关键事实：最新版本 3.2.4 发布于 2023 年 7 月 10 日，此后再无新版本；README 明确声明"该项目目前只维护，不加新功能"；npm 周下载量约 160；运行时仅依赖 `supercluster@^7.1.4`（用于点聚合）；未声明 peerDependencies；开发与测试基准为 RN 0.71.x + React 18.2。v3 版本为 TypeScript 重写，API 与 v1/v2 差异较大。v3 功能列表包含：地图模式切换（常规、卫星、导航、夜间）、3D 建筑/路况/室内图、内置控件显隐、手势控制、相机动画、地图事件（onPress/onLongPress/onLocation/onCameraMove/onCameraIdle/onLoad）、Marker（icon 图片或 children 自定义 View）、Polyline、Polygon、Circle、HeatMap、MultiPoint（海量点）、Cluster（点聚合）。**v3 不支持离线地图**（v1 曾有，v3 功能列表已移除）。库本身不做地理编码、路径规划、搜索、导航 UI，这些仍需调用高德 Web 服务。

## 能力映射表

| 当前能力（WebView + JS API） | react-native-amap3d 对应能力 | 迁移方式 |
| --- | --- | --- |
| 扇区多边形/圆形渲染与点击命中（hitTest 4 级优先级） | Polygon / Circle 组件，均带 onPress 回调；MapView.onPress 兜底 | 覆盖物 onPress 直接命中；4 级优先级逻辑需在 JS 侧保留（命中多个覆盖物时按现有优先级规则裁决，或保留 RBush 空间索引做统一命中判定） |
| 选中高亮 | Polygon/Circle 的 fillColor/strokeColor props | 状态驱动改 props，原生端增量更新，比 JS API 重绘更流畅 |
| LTE/NR 图层显隐 | 条件渲染两组覆盖物 | 按 radioType 过滤后再渲染；注意万级覆盖物增删本身昂贵，需配合视窗筛选（见下节） |
| 万级数据视窗筛选 + 聚类 | Cluster 组件（内置 supercluster，points + renderMarker + renderCluster，onCameraIdle 中调 update()）；MultiPoint 海量点 | 现有 `clusterManager`（supercluster）+ `viewportFilter`（RBush）管线在 JS 侧继续复用，只把可见扇区传给原生；Cluster 仅聚合点，不能聚合多边形，扇区需抽象为中心点参与聚合 |
| 测量模式（多点折线 + 距离面板） | Polyline + MapView.onPress 返回经纬度 | 取点逻辑平移，距离计算沿用现有工具，面板 UI 不变 |
| 收藏打点（marker + 标签） | Marker（children 自定义 View 或 icon 图片） | 平移；注意自定义 View marker 在 Android 上渲染成本高（见性能节），建议用 icon 图片 |
| 搜索结果 marker | Marker | 平移 |
| 导航：路线 Polyline 动态截断更新 | Polyline points 动态更新 | props 更新触发原生重绘，无 postMessage 延迟 |
| 导航：备选路线 | 多条 Polyline（zIndex 区分） | 平移 |
| 导航：目的地标记、用户定位箭头 marker | Marker + myLocationEnabled 定位蓝点 | 蓝点可用 `myLocationEnabled`；自定义方向箭头需用 Marker 高频移动或改用蓝点样式，高频更新 Marker position 需实测 |
| 导航：自动跟随缩放 | moveCamera(cameraPosition, duration) 动画 | ref 调用替代 injectJavaScript；跟随逻辑保留在 navigationService |
| 卫星图层切换 | mapType={MapType.Satellite} | prop 切换 |
| 地图点击/长按事件 | onPress / onLongPress（nativeEvent 带经纬度） | 回调替代 postMessage |
| 相机控制 moveCamera | ref.moveCamera({ target, zoom }, duration) | 直接对应 |
| 相机控制 fitBounds | 无对应 API | 需在 JS 侧自算 bounds 中心点与 zoom（现有 viewportFilter 已有类似计算，可复用） |
| 定位蓝点 | myLocationEnabled + onLocation 回调 | 原生定位蓝点；需 Android ACCESS_FINE_LOCATION 权限 |

## 万级扇区渲染方案对比

方案一：原生 Polygon 逐个添加（全量）。每个扇区一个 Polygon 组件，JSX diff 后逐个桥接到原生。优势是底图与覆盖物由同一原生 OpenGL 管线渲染，彻底解决脱节问题，点击命中原生免费获得。但万级 overlay 在高德 Android SDK 侧内存与绘制压力大（每个 overlay 是独立原生对象），JS 侧万级组件的 reconciliation 与桥通信也难以接受。社区 issue #682（自定义 marker 数量较多时渲染很慢）中作者明确指出：icon 和 Android infowindow 的实现是把原生 View 渲染成图片，数量多时非常耗资源——这一瓶颈对自定义 View marker 尤其严重，对纯 Polygon 稍好，但社区经验是原生覆盖物量级在千级以上即明显掉帧。结论：全量不可行；配合视窗筛选使同屏 polygon 控制在数百个时可行。

方案二：视窗筛选 + 点聚合（推荐）。沿用现有 RBush 视窗筛选与 supercluster 聚类管线：低缩放级别扇区抽象为中心点走 Cluster 组件显示聚合数字，高缩放级别只渲染视窗内数百个 Polygon。该方案把"万级"问题在数据层消解，原生侧始终只承载数百个覆盖物，性能可控（数百个 Polygon 原生渲染可保持流畅），且复用现有 `clusterManager`/`viewportFilter` 代码，迁移成本最低。局限：Cluster 不能聚合多边形本身，低缩放下扇区形态信息退化为点/数字，与现状 Canvas 全量绘制的视觉表现不同，需产品确认可接受。

方案三：自定义 OpenGL/Canvas 原生层。高德 Android SDK 提供 CustomLayer / GLSurface 自定义绘制接口，可一次性批量绘制全部扇区（相当于把现在的 Canvas 叠加层搬到原生渲染线程，与底图天然同步），是性能上限最高的方案。但 react-native-amap3d 未暴露该接口，需要自写 Kotlin/Java 原生模块桥接，工作量与维护成本最大，且与"库已停止新增功能"叠加后长期风险高。仅在方案二验证不满足需求时考虑。

## 迁移清单与工作量估算

1. `src/components/Map/MapView.tsx` 整体替换：WebView 容器改为原生 MapView 组件，AMapSdk.init 初始化，props/ref 重构。约 2–3 人日。
2. postMessage 协议改 props/callback/ref：现有 JS↔WebView 消息协议全部改为回调与 ref 方法（moveCamera 等）。约 1–2 人日。
3. hitTest 迁移到 Native 命中：覆盖物 onPress + JS 侧优先级裁决逻辑。约 1 人日。
4. 扇区渲染管线改造：视窗筛选输出对接 Polygon 列表，低缩放接 Cluster。约 2–3 人日。
5. NavigationPanel 联动：路线 Polyline 动态截断、备选路线、自动跟随（moveCamera 动画）、定位箭头。约 1–2 人日。
6. 测量 / 收藏打点 / 搜索 marker 平移。约 1–2 人日。
7. 高德 Android key 申请与配置、隐私合规接口接入、构建配置验证。约 0.5–1 人日。
8. 真机回归测试（含新架构验证、导航场景、大文件数据场景）。约 1–2 人日。

合计约 9–16 人日。

## 风险

Key 平台限制：原生 SDK 需要高德 Android 平台 key（绑定应用包名与签名 SHA1），与当前 JS API 使用的 Web 端（JS API）key 不通用，需单独申请；debug 与 release 签名 SHA1 不同，两套签名都要配置，否则 release 包地图/定位静默失败。v3 通过 `AMapSdk.init()` 在 JS 侧注入 key，配置本身简单。

Expo 兼容：该库无官方 config plugin，不能在 Expo Go 中运行。本项目已有 `android/` 裸工程且 autolinking 已生成，走 bare workflow 可直接集成，影响可控；EAS Build 云构建时需验证高德 Maven 仓库依赖拉取稳定性。

新架构：RN 0.76 默认启用新架构（Fabric），该库是旧架构（Paper）ViewManager，开发基准停留在 RN 0.71，无任何新架构支持声明。RN 的 interop layer 理论上可让旧 ViewManager 在新架构下运行，但该库从未官方验证，存在渲染异常或事件不通的风险。必须在迁移第一步用真机做最小验证（MapView 渲染 + onPress + Polygon 渲染 + moveCamera）；若失败，回退手段是 `newArchEnabled=false` 关闭新架构，代价是失去新架构收益并承担未来 RN 版本移除旧架构的远期风险。

隐私合规：国内上架要求高德 SDK 在初始化前完成隐私协议确认（updatePrivacyShow/updatePrivacyAgree）。v3.2.4 的 README 未提及该接口，其 AMapSdk 是否暴露合规 API 需在源码中确认，否则需要打原生补丁，否则上架应用市场会被驳回。

维护活跃度：最新版本 3.2.4 发布于 2023 年 7 月，距今约 3 年无新版本，作者声明只维护不加新功能，周下载量约 160。封装的高德 SDK 版本停留在 2023 年初，后续高德 SDK 的 bug 修复与新系统适配（新 Android 版本行为变更）无法获得，严重问题时可能需要自行 fork 维护。（注：本次调研环境无法访问 GitHub issue 列表，open issue 数量与处理活跃度未能核实，建议决策前补查。）

灰度回退策略：现有 WebView 实现在一个版本周期内完整保留，通过配置开关（构建变体或运行时 feature flag）切换新旧地图实现；新实现灰度发布，观察崩溃率与性能指标后再全量，全量稳定一个周期后再删除旧实现。

## 结论与建议

建议采用"迁移底图 + 保留数据层"的混合策略，即有条件地迁移。理由：当前 Canvas 叠加层与 WebView 底图脱节是架构性问题，JS API 路线无法根治，而原生 SDK 的底图与覆盖物同管线渲染可彻底解决，这是迁移的核心收益；库的能力清单（Polygon/Circle/Polyline/Marker/Cluster/onPress/onLongPress/moveCamera/卫星图/定位蓝点）对项目现有能力覆盖率超过九成，唯一缺失的 fitBounds 可在 JS 侧计算补偿。但必须明确：不能接受"万级 Polygon 全量上原生"的方案，必须沿用现有 RBush 视窗筛选 + supercluster 聚类管线，把原生侧同屏覆盖物控制在数百级，低缩放下扇区退化为聚合点的视觉差异需产品确认。主要不确定性在于新架构 interop 兼容与隐私合规接口两点，建议先投入 1–2 人日做最小技术验证（原生 MapView 在 RN 0.76 新架构下渲染、事件、Polygon、moveCamera、key 配置、合规接口确认），验证通过再投入全部 9–16 人日；若验证受阻，则维持 WebView 现状，转为在现有架构内做同步优化（如相机 idle 后重对齐重绘），并将 expo-gaode-map 等持续维护的替代库纳入下次选型。

## 参考资料

1. [react-native-amap3d - npm](https://www.npmjs.com/package/react-native-amap3d)
2. [react-native-amap3d npm registry 元数据（版本与发布时间）](https://registry.npmjs.org/react-native-amap3d/3.2.4)
3. [qiuxiang/react-native-amap3d GitHub 仓库](https://github.com/qiuxiang/react-native-amap3d)
4. [react-native-amap3d API 文档（TypeDoc）](https://qiuxiang.github.io/react-native-amap3d/api/)
5. [Issue #682：自定义 marker 数量较多时渲染很慢](https://github.com/qiuxiang/react-native-amap3d/issues/682)
6. [Expo 高德地图选型指南 - expo-gaode-map 文档](https://tomwq.github.io/expo-gaode-map/guide/choosing-amap-library)
7. [从 react-native-amap3d 迁移到 expo-gaode-map](https://tomwq.github.io/expo-gaode-map/guide/migrating-from-react-native-amap3d)
8. [React Native 0.76：New Architecture 默认启用](https://reactnative.dev/blog/2024/10/23/the-new-architecture-is-here)
