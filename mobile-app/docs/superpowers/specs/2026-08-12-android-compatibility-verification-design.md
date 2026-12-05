# Android 兼容性验证设计文档

**文档日期**:2026-08-12
**作者**:brainstorming session
**状态**:已批准(待实施)
**关联文件**:[AndroidManifest.xml](file:///e:/mobile-app/android/app/src/main/AndroidManifest.xml)、[app.json](file:///e:/mobile-app/app.json)、[android/build.gradle](file:///e:/mobile-app/android/build.gradle)

---

## 1. 背景与目标

### 1.1 问题陈述

工参地图 (gongcan-map) 应用目前在 Android 16 (API 36) 设备上运行正常,但在以下场景的兼容性未知:

- **低版本 Android**(7.0 ~ 13):可能存在 WebView ES6 兼容性、权限变更、存储访问框架差异等问题
- **高版本 Android**(14 ~ 16):可能存在前台服务类型声明、edge-to-edge 强制启用、16KB 页面大小等行为变更
- **配置较低设备**:扇区图层加载后地图卡顿(此问题归入任务2,本文档不展开)

### 1.2 目标

1. **理论验证**:通过静态检查确认所有依赖、权限、配置在目标 Android 版本范围内有效
2. **实测验证**:建立设备测试矩阵,覆盖关键 Android 版本与硬件档位,执行 10 个核心场景测试
3. **输出兼容性支持范围**:明确"正式支持 / 部分支持 / 不支持"的 Android 版本列表

### 1.3 范围

- **覆盖版本**:Android 7.0 (API 24, `minSdkVersion`) ~ Android 16 (API 36)
- **目标设备**:真机 4 款 + 模拟器 4 款(共 8 档)
- **测试场景**:10 个核心场景(APK 安装、启动、地图加载、扇区渲染、GPS 定位、文件导入、后台保活、OTA 更新、权限流程)

### 1.4 非目标

- 不修改业务逻辑(扇区渲染性能优化归入任务2)
- 不接入 Firebase Test Lab 等自动化测试平台(留作后续质量提升)
- 不覆盖 iOS 平台(项目当前仅打包 Android)

---

## 2. 方案选择

经过 3 种方案对比,选择 **方案 A + 方案 B 组合**:

| 方案 | 描述 | 优势 | 劣势 | 选择 |
|---|---|---|---|---|
| A. 静态分析 + 配置升级 | 检查依赖 minSdk、清理权限、升级 compileSdk | 成本低,能解决大部分已知问题 | 不能发现运行时崩溃 | ✅ 前置步骤 |
| B. 多设备实机测试矩阵 | 4 档真机 + 4 档模拟器,跑 10 个场景 | 能给出实测版本范围 | 成本中等,需 1-2 天测试 | ✅ 主力方案 |
| C. Firebase Test Lab 自动化 | 接入 Firebase Test Lab 跑 20 款设备 | 长期可重复 | 需要先写 instrumentation 测试,项目无测试框架 | ❌ 留作未来 |

---

## 3. 静态检查清单

### 3.1 依赖 minSdk 兼容性(已自动核查 ✅)

| 依赖 | 实测 minSdk | 与项目 minSdk=24 兼容? |
|---|---|---|
| react-native-webview | 跟随宿主 | ✅ |
| react-native-amap3d | 默认 21,fallback 兼容 | ✅ |
| expo-location | 24 | ✅ |
| expo-file-system | 24 | ✅ |
| 其他 expo-* 模块 | 跟随宿主 | ✅ |

**结论**:依赖侧无 minSdk 冲突,Android 7.0 (API 24) 是有效下限。

### 3.2 需手工核查的兼容性点(9 项)

#### 3.2.1 Android 13+ (API 33+) — 文件存储权限

**问题**:[AndroidManifest.xml](file:///e:/mobile-app/android/app/src/main/AndroidManifest.xml#L9-L13) 声明了 `READ_EXTERNAL_STORAGE` / `WRITE_EXTERNAL_STORAGE`,但 Android 13 引入 scoped storage,这两个权限已**无效**。`expo-document-picker` 在 Android 13+ 强制走 SAF,不需要这两个权限。

**检查项**:
- [ ] 确认 [src/services/cacheService.ts](file:///e:/mobile-app/src/services/cacheService.ts) 写入 `FileSystem.documentDirectory` 不依赖 `WRITE_EXTERNAL_STORAGE`
- [ ] 确认 [data.tsx](file:///e:/mobile-app/app/(tabs)/data.tsx) 的 `expo-document-picker` 调用未传递 `copyToCacheDirectory: false`
- [ ] 在 [app.json](file:///e:/mobile-app/app.json#L16-L26) 的 `permissions` 数组里移除已弃用的存储权限

#### 3.2.2 Android 14+ (API 34+) — 前台服务类型

**问题**:[AndroidManifest.xml](file:///e:/mobile-app/android/app/src/main/AndroidManifest.xml#L6-L7) 已声明 `FOREGROUND_SERVICE` 和 `FOREGROUND_SERVICE_LOCATION`,但 Android 14 强制要求前台服务声明类型,否则启动时崩溃。

**检查项**:
- [ ] 确认 `expo-location` 在 Android 14 上启动后台定位时不崩溃
- [ ] 检查 [navigationService.ts](file:///e:/mobile-app/src/services/navigationService.ts) 启动 foreground task 时的 Android 14 兼容性
- [ ] 验证 [app.json](file:///e:/mobile-app/app.json#L37-L41) 中 `isAndroidBackgroundLocationEnabled: true` 在 Android 14 上是否需要额外配置

#### 3.2.3 Android 15+ (API 35+) — targetSdk 35 行为变更

**问题**:`compileSdkVersion = 35` 但 `targetSdkVersion = 34`([android/build.gradle](file:///e:/mobile-app/android/build.gradle#L7-L8)),存在错配。

**检查项**:
- [ ] 决定 `targetSdkVersion` 是否同步升到 35(建议升)
- [ ] 如升 35:检查 [App.tsx](file:///e:/mobile-app/App.tsx) 与 [app/_layout.tsx](file:///e:/mobile-app/app/_layout.tsx) 是否处理 edge-to-edge
- [ ] 用 `npx expo install --check` 验证所有依赖兼容 compileSdk 35

#### 3.2.4 Android 16 (API 36) — 当前测试通过版本

**问题**:`compileSdkVersion = 35` < 36,Android 16 设备按降级行为运行。

**检查项**:
- [ ] 升级 `compileSdkVersion 35 → 36`(需 Android Gradle Plugin 8.7+)
- [ ] 检查 `android:exported` 是否在所有 `<activity>` 上显式声明(已声明 ✅)

#### 3.2.5 WebView 兼容性(关键!)

**问题**:[MapView.tsx](file:///e:/mobile-app/src/components/Map/MapView.tsx) 完全依赖 WebView 渲染高德地图。Android 7-8 的 System WebView 版本老旧,可能不支持 ES6+ 语法、Canvas 2D API 等。

**检查项**:
- [ ] 在 Android 7.0 模拟器(Nexus 5X 镜像)上启动 app,观察 WebView 控制台是否有语法错误
- [ ] 确认 `mixedContentMode='compatibility'`([MapView.tsx#L786](file:///e:/mobile-app/src/components/Map/MapView.tsx#L786)) 在 Android 7-8 上行为正确
- [ ] 测试高德 JS SDK `v=2.0` 在 Android 7-8 WebView 上的加载情况
- [ ] 检查 [package.json](file:///e:/mobile-app/package.json#L45) `react-native-webview: ^13.12.5` 在 Android 7-8 上的最低 WebView 版本要求

#### 3.2.6 TLS / 明文流量配置

**问题**:[debug/AndroidManifest.xml](file:///e:/mobile-app/android/app/src/debug/AndroidManifest.xml#L6) 启用了 `usesCleartextTraffic="true"` 仅在 debug。但 [src/utils/config.ts](file:///e:/mobile-app/src/utils/config.ts) 中 `getEffectiveApiBaseUrl()` 可能回退到 `http://localhost:8000`。

**检查项**:
- [ ] 确认 release APK 中 `android:usesCleartextTraffic` 未被设为 true(默认 false)
- [ ] 检查 `api.ts` 是否所有 baseURL 都是 `https://` 开头
- [ ] 测试在 Android 9+ 设备上访问 `https://app.pengwc.asia` 是否成功(无 cleartext)

#### 3.2.7 权限声明的有效性

**问题**:[app.json](file:///e:/mobile-app/app.json#L16-L26) 的 `permissions` 数组混用了两种格式,且包含 Android 13+ 已弃用的 `READ_EXTERNAL_STORAGE`。

**检查项**:
- [ ] 统一 permissions 格式(全部使用 `android.permission.XXX` 前缀)
- [ ] 移除 `READ_EXTERNAL_STORAGE`、`WRITE_EXTERNAL_STORAGE`
- [ ] 移除 `REQUEST_INSTALL_PACKAGES`(除非有 OTA 更新需求)
- [ ] 保留定位相关 + INTERNET + SYSTEM_ALERT_WINDOW + VIBRATE

#### 3.2.8 ProGuard / R8 配置

**问题**:[proguard-rules.pro](file:///e:/mobile-app/android/app/proguard-rules.pro) 只 keep 了 `reanimated` 和 `turbomodule`,但 release 构建默认 `minifyEnabled = false`([build.gradle#L114](file:///e:/mobile-app/android/app/build.gradle#L114)),所以无影响。

**检查项**:
- [ ] 确认 release 构建开关 `enableProguardInReleaseBuilds` 在 [gradle.properties](file:///e:/mobile-app/android/gradle.properties) 中未启用(当前未启用 ✅)
- [ ] 若未来启用,需 keep:`com.amap.api.**`、`com.reactnativecommunity.webview.**`、`expo.modules.**`

#### 3.2.9 版本号一致性

**问题**:发现版本号不一致
- [app.json](file:///e:/mobile-app/app.json#L5) `version: "2.0.2"`
- [build.gradle](file:///e:/mobile-app/android/app/build.gradle#L94-L95) `versionCode: 3, versionName: "2.0.1"`
- [strings.xml](file:///e:/mobile-app/android/app/src/main/res/values/strings.xml#L3) `expo_runtime_version: "2.0.1"`
- [package.json](file:///e:/mobile-app/package.json#L3) `version: "2.0.2"`

**检查项**:
- [ ] 统一所有版本号到 `2.0.2`
- [ ] 确认 `runtimeVersion: "2.0.2"` 在 [app.json#L27](file:///e:/mobile-app/app.json#L27) 与 `expo_runtime_version` 字符串资源匹配

---

## 4. 配置修改步骤

### 步骤 1:升级 compileSdk 到 36,同步 targetSdk 到 35

**文件**:[android/build.gradle](file:///e:/mobile-app/android/build.gradle#L4-L11)

```gradle
buildscript {
    ext {
        buildToolsVersion = findProperty('android.buildToolsVersion') ?: '35.0.0'
        minSdkVersion = Integer.parseInt(findProperty('android.minSdkVersion') ?: '24')
        compileSdkVersion = Integer.parseInt(findProperty('android.compileSdkVersion') ?: '35')
        targetSdkVersion = Integer.parseInt(findProperty('android.targetSdkVersion') ?: '35')   // 34 → 35
        kotlinVersion = findProperty('android.kotlinVersion') ?: '1.9.25'
        ndkVersion = "26.1.10909125"
    }
}
```

> 不建议直接跳到 36,因为需要 Android Gradle Plugin 8.7+ 和 Build Tools 36.0.0。建议先升到 35,稳定后再到 36。

### 步骤 2:清理 AndroidManifest 权限

**文件**:[android/app/src/main/AndroidManifest.xml](file:///e:/mobile-app/android/app/src/main/AndroidManifest.xml#L1-L13)

移除:
```xml
<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE"/>
<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE"/>
<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/>
```

保留:定位相关 + INTERNET + SYSTEM_ALERT_WINDOW + VIBRATE

### 步骤 3:清理 app.json 的 permissions 数组

**文件**:[app.json](file:///e:/mobile-app/app.json#L16-L26)

```json
"permissions": [
  "android.permission.ACCESS_COARSE_LOCATION",
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.ACCESS_BACKGROUND_LOCATION",
  "android.permission.ACCESS_NETWORK_STATE",
  "android.permission.INTERNET",
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_LOCATION",
  "android.permission.VIBRATE"
]
```

### 步骤 4:统一版本号

**文件**:[android/app/build.gradle](file:///e:/mobile-app/android/app/build.gradle#L94-L95)
```gradle
versionCode 4
versionName "2.0.2"
```

**文件**:[android/app/src/main/res/values/strings.xml](file:///e:/mobile-app/android/app/src/main/res/values/strings.xml#L3)
```xml
<string name="expo_runtime_version">2.0.2</string>
```

### 步骤 5:验证依赖兼容性

```bash
npx expo install --check
npx react-native doctor
cd android && ./gradlew :app:dependencies
```

### 步骤 6:补充 Expo 配置(可选)

**文件**:[app.json](file:///e:/mobile-app/app.json#L10-L28) 的 `android` 节点下添加:

```json
"edgeToEdgeEnabled": false
```

---

## 5. 实测设备矩阵

### 5.1 设计原则

1. **覆盖关键版本节点**:每个 Android 大版本的第一个小版本
2. **覆盖三档硬件**:低端(2-3GB RAM)、中端(4-6GB RAM)、高端(8GB+ RAM)
3. **真机+模拟器组合**:真机验证 OEM 定制与 WebView 版本,模拟器验证纯 AOSP 行为

### 5.2 必测设备矩阵(P0,共 8 档)

| # | Android 版本 | API | 硬件档位 | 测试载体 | 关键风险点 |
|---|---|---|---|---|---|
| 1 | 7.0 | 24 | 低端 | 真机:Nexus 5X / 红米 4A | WebView ES6 兼容性、`WRITE_EXTERNAL_STORAGE` 仍有效 |
| 2 | 8.0 | 26 | 低端 | 模拟器:Pixel 2 API 26 | 通知渠道、后台服务限制开始 |
| 3 | 9.0 | 28 | 中端 | 真机:小米 8 或同级 | TLS 默认拒绝明文流量、WiFi 室内定位 |
| 4 | 10 | 29 | 中端 | 模拟器:Pixel 3 API 29 | scoped storage 引入、后台定位权限分开 |
| 5 | 11 | 30 | 中端 | 真机:Redmi Note 10 / 同级 | scoped storage 强制、单次授权 |
| 6 | 13 | 33 | 中端 | 模拟器:Pixel 6 API 33 | `READ_EXTERNAL_STORAGE` 弃用、通知运行时权限 |
| 7 | 14 | 34 | 中端 | 真机:Pixel 7 或同级 | 前台服务类型强制、前台服务启动限制 |
| 8 | 15 | 35 | 高端 | 模拟器:Pixel 8 API 35 | 16KB 页面大小、edge-to-edge 强制 |
| 9 | 16 | 36 | 高端 | 真机(已通过 ✅) | 用户当前测试机型,作为基线对照 |

> 真机档位 #1、#3、#5、#7 是关键,模拟器档位 #2、#4、#6、#8 用于快速覆盖版本矩阵。

### 5.3 核心测试场景(共 10 项)

#### 场景 1:APK 安装(P0)
- **步骤**:`adb install app-release.apk`
- **通过**:不报 `INSTALL_FAILED_OLDER_SDK`、`INSTALL_PARSE_FAILED_MANIFEST_MALFORMED`

#### 场景 2:冷启动到地图首页(P0)
- **步骤**:杀进程 → 点击图标 → 等待地图加载完成
- **通过**:首页可见 < 5s,地图底图渲染 < 3s,无 ANR 弹窗

#### 场景 3:万级扇区加载(P0,性能关键)
- **步骤**:进入地图 → 加载 1-2 万扇区数据 → 等待渲染完成
- **通过**:不崩溃,渲染完成 < 10s,WebView 不 OOM

#### 场景 4:地图拖动与缩放(P0,性能关键)
- **步骤**:扇区加载完成后,连续拖动 10s + 双指缩放 5 次
- **通过**:无白屏、无明显掉帧(低端机 ≥ 15 FPS,中端 ≥ 30 FPS,高端 ≥ 50 FPS)

#### 场景 5:GPS 定位与导航(P0)
- **步骤**:点击"我的位置" → 启动导航到任一扇区 → 行驶 30s
- **通过**:定位准确,路径规划成功,TTS 播报正常
- **关注**:Android 14+ foreground service 启动不崩溃

#### 场景 6:文件导入 — Excel(P1)
- **步骤**:数据 Tab → 导入 → 选择 .xlsx 文件 → 等待解析完成
- **通过**:解析成功,扇区正确显示在地图上
- **关注**:Android 13+ SAF 流程

#### 场景 7:文件导入 — CSV/GeoJSON/MIF(P2)
- **步骤**:同场景 6,但用不同格式文件
- **通过**:解析成功,扇区正确显示

#### 场景 8:后台定位保活(P1,Android 14+ 关键)
- **步骤**:启动导航 → 按 Home 键回桌面 → 等 2 分钟 → 拉回 app
- **通过**:导航持续,TTS 仍在播报,定位不丢失

#### 场景 9:OTA 更新验证(P1)
- **步骤**:启动 app → 检查 expo-updates 拉取 → 触发更新重启
- **通过**:下载成功,重启后版本号正确

#### 场景 10:权限请求流程(P2)
- **步骤**:首次启动 → 拒绝定位权限 → 重新进入 app 触发请求
- **通过**:无崩溃,有友好提示

### 5.4 测试执行流程

#### 阶段 A:模拟器批处理(快速覆盖,0.5 天)
1. 用 Android Studio AVD 创建 4 个模拟器:API 26 / 29 / 33 / 35
2. 每个模拟器跑场景 1-3 + 6 + 9(性能不敏感的场景)
3. 记录 crash log、ANR、控制台错误

#### 阶段 B:真机串行测试(深度验证,1-2 天)
1. 用 4 台真机(Nexus 5X/小米 8/Redmi Note 10/Pixel 7)依次跑全部 10 个场景
2. 每个场景记录视频 + 截图 + 日志
3. 重点关注场景 3-5、8(性能与后台保活)

#### 阶段 C:风险机型交叉验证(按需,0.5 天)
- 如果阶段 B 发现问题,在同类机型上复现
- 重点关注:华为/小米/OPPO/Vivo 的 OEM 定制行为

### 5.5 测试结果记录模板

```markdown
## 设备:Nexus 5X (Android 7.0, API 24, 2GB RAM)

| 场景 | 结果 | 耗时 | 备注 |
|---|---|---|---|
| 1. APK 安装 | ✅ 通过 | 8s | - |
| 2. 冷启动 | ⚠️ 部分通过 | 6.2s | WebView 初始化慢 |
| 3. 万级扇区 | ❌ 失败 | - | OOM crash at 8000 扇区 |

**问题清单**:
1. [场景 3] 加载到 8000 扇区时崩溃,logcat 显示 OutOfMemoryError

**结论**:部分支持(扇区上限 5000,需在 UI 提示用户)
```

### 5.6 测试工具

| 工具 | 用途 |
|---|---|
| `adb logcat` | 抓取崩溃日志 |
| `adb shell dumpsys gfxinfo` | 测量帧率 |
| Android Studio Profiler | 监控内存/CPU |
| `scrcpy` | 真机屏幕录制 |

### 5.7 测试数据准备

测试前需准备以下数据文件,放入 `test/fixtures/`:

1. `small_sectors.csv` — 100 个扇区
2. `medium_sectors.csv` — 5000 个扇区
3. `large_sectors.csv` — 20000 个扇区
4. `mixed_network.csv` — LTE+NR 混合
5. `invalid_data.csv` — 包含错误格式
6. `ProjectParameter_template.xlsx` — 标准 Excel 模板

---

## 6. 最终输出格式

测试完成后,产出兼容性支持矩阵:

```markdown
## 工参地图 Android 兼容性支持范围

### 正式支持(Android 7.0 ~ Android 16)
| Android 版本 | API | 状态 | 限制 |
|---|---|---|---|
| 7.0 - 7.1.2 | 24-25 | ✅ 支持 | 扇区上限 5000(性能) |
| 8.0 - 8.1 | 26-27 | ✅ 支持 | - |
| 9 | 28 | ✅ 支持 | - |
| 10 - 12 | 29-32 | ✅ 支持 | - |
| 13 | 33 | ✅ 支持 | - |
| 14 | 34 | ✅ 支持 | - |
| 15 | 35 | ✅ 支持 | - |
| 16 | 36 | ✅ 支持(已验证) | - |

### 不支持
- Android 6.0 (API 23) 及以下:minSdkVersion 24 限制

### 已知限制
1. Android 7.0 上扇区数超过 5000 时可能 OOM
2. Android 13+ 不再支持外部存储直读,需用 SAF 导入文件
3. 部分国产 ROM(EMUI 11+/MIUI 13+)后台定位需手动加入白名单
```

---

## 7. 关键风险与待决问题

1. **WebView 在 Android 7-8 上的 ES6 兼容性是最大未知** — 如果高德 JS SDK v=2.0 在 Android 7.0 WebView 上崩溃,可能需要降级到 v=1.4 或放弃支持 Android 7-8
2. **`compileSdkVersion` 升级到 36 需要等 Android Gradle Plugin 8.7+ 稳定**,建议先升到 35 验证,再考虑 36
3. **targetSdk 35 的 edge-to-edge** 需要测试 [SafeAreaProvider](file:///e:/mobile-app/App.tsx) 是否正确处理 insets

---

## 8. 与任务2(性能优化)的衔接

测试矩阵中**场景 3 与场景 4** 在任务2 完成后需要**重新执行**,作为性能优化的前后对比基线。建议:
- 任务1 测试时记录现状性能数据(低端机 FPS、内存峰值、加载时间)
- 任务2 实施后用同样设备同样数据重测,量化优化效果

---

## 9. 实施分阶段

| 阶段 | 目标 | 验证 |
|---|---|---|
| P0 | 静态检查清单 + 配置修改步骤 1-6 | tsc 编译通过,APK 可打包 |
| P1 | 阶段 A:模拟器批处理测试 | 4 档模拟器通过场景 1-3 + 6 + 9 |
| P2 | 阶段 B:真机串行测试 | 4 档真机通过全部 10 个场景 |
| P3 | 阶段 C:风险机型交叉验证(按需) | 复现并修复发现的问题 |
| P4 | 输出兼容性支持矩阵 | 最终文档定稿 |
