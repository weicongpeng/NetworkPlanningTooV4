# Android 兼容性验证实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 通过静态检查 + 配置升级 + 实测设备矩阵,验证工参地图在 Android 7.0 ~ 16 范围内的兼容性,并输出支持版本矩阵。

**Architecture:** 先执行 6 步配置修改(升级 compileSdk、清理权限、统一版本号),再跑 9 项静态检查清单,最后用 8 档设备(4 真机 + 4 模拟器)跑 10 个核心场景,产出兼容性支持矩阵。

**Tech Stack:** Android SDK 35/36、Expo SDK 52、React Native 0.76、Gradle 8.x、adb、Android Studio Profiler

**关联设计文档**:[2026-08-12-android-compatibility-verification-design.md](file:///e:/mobile-app/docs/superpowers/specs/2026-08-12-android-compatibility-verification-design.md)

---

## 阶段 P0:配置修改(6 步)

### Task 1:升级 targetSdkVersion 到 35

**Files:**
- Modify: `android/build.gradle:7-8`

**Step 1: 读取当前配置**

Run: `Read android/build.gradle`
Expected: `compileSdkVersion = 35`, `targetSdkVersion = 34`(错配)

**Step 2: 修改 targetSdkVersion 34 → 35**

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

**Step 3: 验证 gradle 配置可解析**

Run: `cd android && ./gradlew :app:dependencies --configuration releaseRuntimeClasspath | head -20`
Expected: 不报 `IllegalArgumentException`,能列出依赖树

**Step 4: 验证依赖兼容性**

Run: `npx expo install --check`
Expected: 输出 "All dependencies are compatible" 或列出需要升级的包(按提示升级)

**Step 5: 提交**

```bash
git add android/build.gradle
git commit -m "build: upgrade targetSdkVersion 34 → 35"
```

---

### Task 2:清理 AndroidManifest 权限

**Files:**
- Modify: `android/app/src/main/AndroidManifest.xml:1-13`

**Step 1: 读取当前权限声明**

Run: `Read android/app/src/main/AndroidManifest.xml`
Expected: 包含 `READ_EXTERNAL_STORAGE`、`WRITE_EXTERNAL_STORAGE`、`REQUEST_INSTALL_PACKAGES`

**Step 2: 移除 3 个已弃用/不必要的权限**

```xml
<!-- 移除以下 3 行 -->
<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE"/>
<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE"/>
<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/>
```

保留的权限:
```xml
<uses-permission android:name="android.permission.INTERNET"/>
<uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW"/>
<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>
<uses-permission android:name="android.permission.VIBRATE"/>
<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION"/>
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION"/>
<uses-permission android:name="android.permission.ACCESS_BACKGROUND_LOCATION"/>
<uses-permission android:name="android.permission.FOREGROUND_SERVICE"/>
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION"/>
```

**Step 3: 验证 Manifest 可解析**

Run: `cd android && ./gradlew :app:processReleaseManifest`
Expected: 不报 `INSTALL_PARSE_FAILED_MANIFEST_MALFORMED`

**Step 4: 提交**

```bash
git add android/app/src/main/AndroidManifest.xml
git commit -m "chore: remove deprecated storage permissions from AndroidManifest"
```

---

### Task 3:清理 app.json permissions 数组

**Files:**
- Modify: `app.json:16-26`

**Step 1: 读取当前 permissions 数组**

Run: `Read app.json`
Expected: `permissions` 数组混用前缀格式,包含 `READ_EXTERNAL_STORAGE`

**Step 2: 替换为统一格式**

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

**Step 3: 验证 app.json 可解析**

Run: `npx expo config --type prebuild | head -50`
Expected: 输出 JSON 不报错,`permissions` 字段正确

**Step 4: 提交**

```bash
git add app.json
git commit -m "chore: unify app.json permissions format, remove deprecated storage perms"
```

---

### Task 4:统一版本号到 2.0.2

**Files:**
- Modify: `android/app/build.gradle:94-95`
- Modify: `android/app/src/main/res/values/strings.xml:3`

**Step 1: 读取当前版本号**

Run: `Read android/app/build.gradle` (line 94-95)
Expected: `versionCode 3, versionName "2.0.1"`

Run: `Read android/app/src/main/res/values/strings.xml`
Expected: `expo_runtime_version = "2.0.1"`

**Step 2: 修改 build.gradle 版本号**

```gradle
versionCode 4  // 3 → 4(新版本必须递增)
versionName "2.0.2"  // 与 app.json / package.json 对齐
```

**Step 3: 修改 strings.xml 的 runtime version**

```xml
<string name="expo_runtime_version">2.0.2</string>
```

**Step 4: 验证版本号一致性**

Run: `grep -E "version|versionCode|versionName|expo_runtime_version" app.json package.json android/app/build.gradle android/app/src/main/res/values/strings.xml`
Expected: 所有 `version` 字段都是 `2.0.2`(versionCode 是数字 4)

**Step 5: 提交**

```bash
git add android/app/build.gradle android/app/src/main/res/values/strings.xml
git commit -m "chore: unify version to 2.0.2 across all manifests"
```

---

### Task 5:补充 edgeToEdgeEnabled 配置

**Files:**
- Modify: `app.json` (android 节点下)

**Step 1: 在 app.json 的 android 节点下添加 edgeToEdgeEnabled: false**

```json
"android": {
  // ...existing...
  "edgeToEdgeEnabled": false
}
```

**Step 2: 验证配置可解析**

Run: `npx expo config --type prebuild | grep edgeToEdge`
Expected: 输出 `"edgeToEdgeEnabled": false`

**Step 3: 提交**

```bash
git add app.json
git commit -m "chore: disable edge-to-edge for targetSdk 35 compatibility"
```

---

### Task 6:验证依赖兼容性并打包 APK

**Step 1: 检查所有 expo-* 依赖版本**

Run: `npx expo install --check`
Expected: 无不兼容依赖,或按提示升级

**Step 2: 检查 RN 环境**

Run: `npx react-native doctor`
Expected: 所有检查项通过

**Step 3: 打包 release APK**

Run: `npm run build:android`
Expected: 生成 `android/app/build/outputs/apk/release/app-release.apk`,无编译错误

**Step 4: 验证 APK 信息**

Run: `cd android && ./gradlew :app:signingReport`
Expected: 输出 APK 签名信息,版本号 2.0.2

**Step 5: 提交(如有改动)**

```bash
git add -A
git commit -m "build: verify dependency compatibility and produce release APK 2.0.2"
```

---

## 阶段 P1:静态检查清单(9 项)

### Task 7:检查 cacheService 不依赖 WRITE_EXTERNAL_STORAGE

**Files:**
- Read: `src/services/cacheService.ts`

**Step 1: 搜索 cacheService 中的存储权限依赖**

Run: `Grep "EXTERNAL_STORAGE|WRITE_EXTERNAL|READ_EXTERNAL" src/services/cacheService.ts`
Expected: 零匹配(cacheService 使用 FileSystem.documentDirectory,不需要外部存储权限)

**Step 2: 验证写入路径**

Run: `Grep "documentDirectory|cacheDirectory|CachesDirectory" src/services/cacheService.ts`
Expected: 所有写入操作都使用 `FileSystem.documentDirectory`(app 私有目录,无需权限)

**Step 3: 记录检查结果**

在 `docs/superpowers/specs/2026-08-12-android-compatibility-verification-design.md` 第 3.2.1 节的检查项打勾。

---

### Task 8:检查 document-picker 调用

**Files:**
- Read: `app/(tabs)/data.tsx`

**Step 1: 搜索 document-picker 调用**

Run: `Grep "document-picker|DocumentPicker|getDocumentAsync" app/(tabs)/data.tsx`
Expected: 找到调用点

**Step 2: 验证未禁用 copyToCacheDirectory**

Run: `Grep "copyToCacheDirectory" app/(tabs)/data.tsx`
Expected: 零匹配(使用默认值 true),或显式设为 true

**Step 3: 记录检查结果**

在 spec 第 3.2.1 节打勾。

---

### Task 9:验证 TLS / 明文流量配置

**Files:**
- Read: `android/app/src/debug/AndroidManifest.xml`
- Read: `android/app/src/main/AndroidManifest.xml`
- Read: `src/utils/config.ts`
- Read: `src/services/api.ts`

**Step 1: 确认 release Manifest 无 usesCleartextTraffic**

Run: `Grep "usesCleartextTraffic" android/app/src/main/AndroidManifest.xml`
Expected: 零匹配(默认 false,Android 9+ 拒绝明文流量)

**Step 2: 确认 debug Manifest 仅 debug 启用**

Run: `Grep "usesCleartextTraffic" android/app/src/debug/AndroidManifest.xml`
Expected: `android:usesCleartextTraffic="true"`(仅 debug,允许 dev server http)

**Step 3: 确认 config.ts 的回退地址**

Run: `Grep "http://|https://" src/utils/config.ts`
Expected: 仅 `http://localhost:8000` 作为 dev 回退,生产用 `https://`

**Step 4: 记录检查结果**

在 spec 第 3.2.6 节打勾。

---

### Task 10:验证 ProGuard 配置

**Files:**
- Read: `android/app/proguard-rules.pro`
- Read: `android/gradle.properties`

**Step 1: 确认 release 未启用 minify**

Run: `Grep "enableProguardInReleaseBuilds|minifyEnabled" android/gradle.properties android/app/build.gradle`
Expected: `enableProguardInReleaseBuilds` 未启用(或为 false),`minifyEnabled false`

**Step 2: 记录检查结果**

在 spec 第 3.2.8 节打勾。

---

### Task 11:验证 WebView 兼容性(需实机)

**Step 1: 在 Android 7.0 模拟器启动 app**

Run: `npm run android -- --device` (连接 Android 7.0 模拟器)
Expected: app 启动,地图加载,无 WebView 控制台错误

**Step 2: 抓取 WebView 控制台日志**

Run: `adb logcat | grep -E "WebView|chromium|Console"`
Expected: 无 ES6 语法错误,无 `Uncaught SyntaxError`

**Step 3: 验证高德 JS SDK v=2.0 加载**

Run: `adb logcat | grep "AMap"`
Expected: 看到 `AMap loaded` 或类似日志,无加载失败

**Step 4: 记录检查结果**

在 spec 第 3.2.5 节打勾。

---

### Task 12:检查前台服务类型(Android 14+)

**Step 1: 在 Android 14 模拟器启动导航**

Run: `npm run android -- --device` (连接 Android 14 模拟器)
操作:点击"我的位置" → 启动导航到任一扇区

**Step 2: 抓取启动日志**

Run: `adb logcat | grep -E "ForegroundService|foregroundServiceType"`
Expected: 无 `ForegroundServiceTypeNotAllowed` 异常

**Step 3: 记录检查结果**

在 spec 第 3.2.2 节打勾。

---

## 阶段 P2:模拟器批处理测试

### Task 13:创建 4 档模拟器

**Step 1: 创建 API 26 模拟器**

Run(在 Android Studio AVD Manager):
- Name: `Test_API26`
- Device: Pixel 2
- System Image: API 26 (Android 8.0)
- RAM: 2048MB(模拟低端机)

**Step 2: 创建 API 29 模拟器**
- Name: `Test_API29`
- Device: Pixel 3
- System Image: API 29 (Android 10)
- RAM: 4096MB

**Step 3: 创建 API 33 模拟器**
- Name: `Test_API33`
- Device: Pixel 6
- System Image: API 33 (Android 13)
- RAM: 4096MB

**Step 4: 创建 API 35 模拟器**
- Name: `Test_API35`
- Device: Pixel 8
- System Image: API 35 (Android 15)
- RAM: 8192MB

**Step 5: 验证所有模拟器可启动**

Run: `adb devices`
Expected: 列出 4 个模拟器,状态 `device`

---

### Task 14:在 4 档模拟器上跑场景 1-3 + 6 + 9

对每个模拟器(API 26 / 29 / 33 / 35)执行以下场景,记录结果到 `test/results/<api>-emulator.md`:

**场景 1:APK 安装**

Run: `adb -s <device> install app-release.apk`
Expected: `Success`,无 `INSTALL_FAILED_OLDER_SDK`

**场景 2:冷启动**
- 杀进程: `adb -s <device> shell am force-stop com.pengwc.gongcanmap`
- 启动: `adb -s <device> shell am start -n com.pengwc.gongcanmap/.MainActivity`
- 计时到地图可见
Expected: < 5s

**场景 3:万级扇区加载**
- 进入地图 → 导入 `test/fixtures/large_sectors.csv`(20000 扇区)
- 计时渲染完成
Expected: 不崩溃,渲染完成 < 10s,WebView 不 OOM
抓取日志: `adb -s <device> logcat -d > test/logs/<api>-scenario3.log`

**场景 6:Excel 导入**
- 数据 Tab → 导入 → 选择 `ProjectParameter_template.xlsx`
Expected: 解析成功,扇区显示

**场景 9:OTA 更新**
- 在 EAS 后台发布一个测试更新
- 启动 app,等待拉取
Expected: 下载成功,重启后版本号正确

**记录模板**:
```markdown
## 设备:Test_API26 (Android 8.0, API 26, 2GB RAM)

| 场景 | 结果 | 耗时 | 备注 |
|---|---|---|---|
| 1. APK 安装 | ✅/❌ | Xs | ... |
| 2. 冷启动 | ✅/⚠️/❌ | Xs | ... |
| 3. 万级扇区 | ✅/❌ | Xs | ... |
| 6. Excel 导入 | ✅/❌ | Xs | ... |
| 9. OTA 更新 | ✅/❌ | - | ... |

**问题清单**:
1. [场景 X] 描述问题 + logcat 摘要
```

---

## 阶段 P3:真机串行测试

### Task 15:准备 4 款真机

**设备清单**:
1. Android 7.0:Nexus 5X / 红米 4A(2-3GB RAM)
2. Android 9:小米 8 或同级(4-6GB RAM)
3. Android 11:Redmi Note 10 或同级(4-6GB RAM)
4. Android 14:Pixel 7 或同级(8GB+ RAM)

**Step 1: 验证设备连接**

Run: `adb devices`
Expected: 列出 4 台真机

**Step 2: 真机开启开发者选项 + USB 调试**

---

### Task 16:在 4 款真机上跑全部 10 个场景

对每台真机执行以下场景,记录结果到 `test/results/<device-name>.md`:

**场景 1-10 详见 spec 第 5.3 节**

重点场景:
- **场景 3**(万级扇区):用 `adb shell dumpsys gfxinfo` 测量 FPS
- **场景 4**(拖动缩放):用 `scrcpy` 录屏,人工评估流畅度
- **场景 5**(GPS 导航):行驶 30s,验证 TTS 播报
- **场景 8**(后台保活):按 Home 键 2 分钟,拉回验证

**记录 FPS 命令**:
```bash
adb shell dumpsys gfxinfo com.pengwc.gongcanmap | grep -E "Total frames|Janky frames|50th|90th|95th"
```

---

## 阶段 P4:输出兼容性支持矩阵

### Task 17:汇总测试结果

**Step 1: 收集所有测试报告**

Run: `ls test/results/`
Expected: 8 个测试报告文件(4 模拟器 + 4 真机)

**Step 2: 汇总到 `docs/compatibility-matrix.md`**

```markdown
## 工参地图 Android 兼容性支持范围

### 正式支持(Android 7.0 ~ Android 16)
| Android 版本 | API | 状态 | 测试设备 | 限制 |
|---|---|---|---|---|
| 7.0 - 7.1.2 | 24-25 | ✅/⚠️ | Nexus 5X | ...(如有) |
| 8.0 - 8.1 | 26-27 | ✅ | Test_API26 | - |
| 9 | 28 | ✅ | 小米 8 | - |
| 10 - 12 | 29-32 | ✅ | Test_API29 | - |
| 13 | 33 | ✅ | Test_API33 | - |
| 14 | 34 | ✅ | Pixel 7 | - |
| 15 | 35 | ✅ | Test_API35 | - |
| 16 | 36 | ✅ | 用户设备 | - |

### 不支持
- Android 6.0 (API 23) 及以下:minSdkVersion 24 限制

### 已知限制
1. ...(根据测试结果填写)

### 测试日志
- 模拟器: `test/results/*-emulator.md`
- 真机: `test/results/<device-name>.md`
- logcat: `test/logs/`
```

**Step 3: 提交**

```bash
git add docs/compatibility-matrix.md test/results/ test/logs/
git commit -m "docs: add Android compatibility matrix based on device testing"
```

---

## 阶段 P5:风险机型交叉验证(按需)

### Task 18:OEM 定制 ROM 测试(仅当 P3 发现问题)

如果 P3 真机测试发现问题,在同类机型上复现:

**测试设备**:
- 华为 EMUI 11+
- 小米 MIUI 13+
- OPPO ColorOS 13+
- Vivo OriginOS 13+

**重点场景**:
- 场景 5(后台定位):国产 ROM 后台清理策略
- 场景 8(后台保活):国产 ROM 的省电模式

**Step 1: 测试结果记录到 `test/results/oem-<rom>.md`**

**Step 2: 如有问题,在 compatibility-matrix.md 的"已知限制"中补充**

```bash
git add test/results/oem-*.md docs/compatibility-matrix.md
git commit -m "docs: add OEM ROM compatibility notes"
```

---

## 测试数据准备(Task 0,可并行)

### Task 0:准备测试数据文件

**Files:**
- Create: `test/fixtures/small_sectors.csv` (100 扇区)
- Create: `test/fixtures/medium_sectors.csv` (5000 扇区)
- Create: `test/fixtures/large_sectors.csv` (20000 扇区)
- Create: `test/fixtures/mixed_network.csv` (LTE+NR 混合)
- Create: `test/fixtures/invalid_data.csv` (错误格式)
- Copy: `test/fixtures/ProjectParameter_template.xlsx` (从现有模板)

**Step 1: 生成测试数据脚本**

```python
# scripts/generate-test-data.py
import csv, random

def gen_sectors(filename, count, mixed=False):
    with open(filename, 'w', newline='') as f:
        w = csv.writer(f)
        w.writerow(['id','name','latitude','longitude','networkType','azimuth','beamwidth','cell_cover_type'])
        for i in range(count):
            lat = 23.5 + random.random() * 0.5
            lng = 114.5 + random.random() * 0.5
            net = 'LTE' if (not mixed or random.random() > 0.5) else 'NR'
            w.writerow([f's{i}', f'Sector-{i}', lat, lng, net,
                       random.randint(0, 360), 65, 1])

gen_sectors('test/fixtures/small_sectors.csv', 100)
gen_sectors('test/fixtures/medium_sectors.csv', 5000)
gen_sectors('test/fixtures/large_sectors.csv', 20000, mixed=True)
gen_sectors('test/fixtures/mixed_network.csv', 1000, mixed=True)
```

**Step 2: 生成测试数据**

Run: `python scripts/generate-test-data.py`
Expected: 创建 4 个 CSV 文件

**Step 3: 创建错误格式文件**

```csv
id,name,latitude,longitude,networkType
s1,Test,invalid,114.5,LTE
s2,Test2,23.5,,NR
s3,,23.5,114.5,INVALID
```

**Step 4: 复制 Excel 模板**

Run: `cp ProjectParameter_template.xlsx test/fixtures/` (如存在)

**Step 5: 提交**

```bash
git add test/fixtures/ scripts/generate-test-data.py
git commit -m "test: add fixture data for compatibility testing"
```
