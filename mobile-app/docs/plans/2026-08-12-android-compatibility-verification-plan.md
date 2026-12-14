# Android 兼容性验证实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 通过静态检查与配置修改,确保 APK 在 Android 7.0 ~ Android 16 范围内可安装、可启动、可运行,并输出兼容性支持矩阵。

**Architecture:** 纯配置修改与权限清理,不涉及业务代码。修改 `AndroidManifest.xml`、`app.json`、`android/build.gradle`、`android/app/build.gradle`、`strings.xml` 共 5 个配置文件。验证方式以 `tsc` 编译 + `npm run build:android` 打包 + 真机/模拟器安装为主。

**Tech Stack:** Expo SDK 52、React Native、Android Gradle Plugin 8.x、PowerShell

**关联设计文档**:[2026-08-12-android-compatibility-verification-design.md](file:///e:/mobile-app/docs/superpowers/specs/2026-08-12-android-compatibility-verification-design.md)

**测试策略说明**:项目未配置测试框架(见 [AGENTS.md](file:///e:/mobile-app/AGENTS.md)),本计划以"手工验证步骤 + 期望结果"代替自动化测试。每个任务末尾的"验证"步骤必须实际执行并记录结果。

---

## Task 1:清理 AndroidManifest.xml 权限声明

**Files:**
- Modify: `android/app/src/main/AndroidManifest.xml:9-13`

**Step 1:读取当前 AndroidManifest.xml 确认现状**

Run: `Read e:\mobile-app\android\app\src\main\AndroidManifest.xml`
Expected: 看到第 9-13 行包含 `READ_EXTERNAL_STORAGE`、`REQUEST_INSTALL_PACKAGES`、`WRITE_EXTERNAL_STORAGE` 三个待移除权限

**Step 2:移除 3 个已弃用/不必要的权限**

Edit `android/app/src/main/AndroidManifest.xml`,删除以下 3 行:
```xml
<uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE"/>
<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES"/>
<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE"/>
```

保留以下权限:
```xml
<uses-permission android:name="android.permission.ACCESS_BACKGROUND_LOCATION"/>
<uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION"/>
<uses-permission android:name="android.permission.ACCESS_FINE_LOCATION"/>
<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>
<uses-permission android:name="android.permission.FOREGROUND_SERVICE"/>
<uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION"/>
<uses-permission android:name="android.permission.INTERNET"/>
<uses-permission android:name="android.permission.SYSTEM_ALERT_WINDOW"/>
<uses-permission android:name="android.permission.VIBRATE"/>
```

**Step 3:验证文件格式正确**

Run: `Read e:\mobile-app\android\app\src\main\AndroidManifest.xml`
Expected: 文件以 `</manifest>` 结尾,XML 语法正确,权限数量从 11 个减为 8 个

**Step 4:验证编译不报错**

Run: `cd e:\mobile-app ; npx tsc --noEmit`
Expected: 不新增与 AndroidManifest 相关的错误(项目历史遗留错误数量保持 17 个不变)

---

## Task 2:清理 app.json 的 permissions 数组

**Files:**
- Modify: `app.json:16-26`

**Step 1:读取当前 app.json 确认现状**

Run: `Read e:\mobile-app\app.json`
Expected: 第 16-26 行 `permissions` 数组包含混合格式与已弃用权限

**Step 2:替换 permissions 数组**

Edit `app.json`,将 `permissions` 数组替换为:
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

**关键要求**:
- 全部使用 `android.permission.XXX` 前缀格式
- 移除 `READ_EXTERNAL_STORAGE`、`WRITE_EXTERNAL_STORAGE`、`REQUEST_INSTALL_PACKAGES`、`SYSTEM_ALERT_WINDOW`(后两个不在新数组中,`SYSTEM_ALERT_WINDOW` 仅 debug 用,release 不需要)

**Step 3:验证 JSON 语法正确**

Run: `cd e:\mobile-app ; node -e "JSON.parse(require('fs').readFileSync('app.json','utf8')); console.log('OK')"`
Expected: 输出 `OK`,无 JSON 解析错误

**Step 4:验证权限与 AndroidManifest 一致**

Run: `cd e:\mobile-app ; node -e "const a=JSON.parse(require('fs').readFileSync('app.json','utf8')).android.permissions.sort(); const m=require('fs').readFileSync('android/app/src/main/AndroidManifest.xml','utf8').match(/android:name=\"android.permission[^\"]+\"/g).map(s=>s.match(/\"([^\"]+)\"/)[1]).sort(); console.log('app.json:',a); console.log('manifest:',m);"`
Expected: 两个列表内容一致(顺序可能不同)

---

## Task 3:升级 targetSdkVersion 到 35

**Files:**
- Modify: `android/build.gradle:7-8`

**Step 1:读取当前 build.gradle 确认现状**

Run: `Read e:\mobile-app\android\build.gradle`
Expected: 第 7-8 行 `compileSdkVersion = 35`、`targetSdkVersion = 34`

**Step 2:升级 targetSdkVersion**

Edit `android/build.gradle`,将第 8 行:
```gradle
targetSdkVersion = Integer.parseInt(findProperty('android.targetSdkVersion') ?: '34')
```
改为:
```gradle
targetSdkVersion = Integer.parseInt(findProperty('android.targetSdkVersion') ?: '35')
```

**注意**:`compileSdkVersion` 保持 35,不升到 36(需要 Android Gradle Plugin 8.7+,留作后续)

**Step 3:在 app.json 添加 edgeToEdgeEnabled 配置**

Edit `app.json`,在 `android` 节点下添加:
```json
"edgeToEdgeEnabled": false
```

位置:`"android"` 对象内的最后一项(在 `"permissions"` 之后,加逗号分隔)

**Step 4:验证 gradle 配置语法**

Run: `cd e:\mobile-app\android ; ./gradlew :app:dependencies --configuration releaseRuntimeClasspath | Select-String "compileSdk|targetSdk"`
Expected: 命令执行不报错(可能因网络问题失败,只要不报语法错误即可)

**Step 5:验证 tsc 不新增错误**

Run: `cd e:\mobile-app ; npx tsc --noEmit --pretty false | Measure-Object -Line`
Expected: 错误行数保持 17 行(历史遗留)

---

## Task 4:统一版本号到 2.0.2

**Files:**
- Modify: `android/app/build.gradle:94-95`
- Modify: `android/app/src/main/res/values/strings.xml:3`

**Step 1:读取当前版本号配置**

Run: `Read e:\mobile-app\android\app\build.gradle` (offset 90, limit 10)
Run: `Read e:\mobile-app\android\app\src\main\res\values\strings.xml`
Run: `Read e:\mobile-app\app.json` (limit 10)
Run: `Read e:\mobile-app\package.json` (limit 5)

Expected: 发现版本号不一致
- app.json: "2.0.2"
- package.json: "2.0.2"
- build.gradle: versionCode 3, versionName "2.0.1"
- strings.xml: "2.0.1"

**Step 2:更新 build.gradle 版本号**

Edit `android/app/build.gradle`,将第 94-95 行:
```gradle
versionCode 3
versionName "2.0.1"
```
改为:
```gradle
versionCode 4
versionName "2.0.2"
```

**注意**:`versionCode` 必须递增(3 → 4),否则 Android 不允许安装新版本

**Step 3:更新 strings.xml 的 expo_runtime_version**

Edit `android/app/src/main/res/values/strings.xml`,将第 3 行:
```xml
<string name="expo_runtime_version">2.0.1</string>
```
改为:
```xml
<string name="expo_runtime_version">2.0.2</string>
```

**Step 4:验证所有版本号一致**

Run: `cd e:\mobile-app ; node -e "const fs=require('fs'); const app=JSON.parse(fs.readFileSync('app.json','utf8')); const pkg=JSON.parse(fs.readFileSync('package.json','utf8')); const gradle=fs.readFileSync('android/app/build.gradle','utf8'); const strings=fs.readFileSync('android/app/src/main/res/values/strings.xml','utf8'); console.log('app.json:',app.version,'| runtimeVersion:',app.runtimeVersion); console.log('package.json:',pkg.version); console.log('build.gradle versionName:',gradle.match(/versionName\s+\"([^\"]+)\"/)[1], '| versionCode:',gradle.match(/versionCode\s+(\d+)/)[1]); console.log('strings.xml:',strings.match(/expo_runtime_version\">([^<]+)/)[1]);"`
Expected: 所有版本号显示为 `2.0.2`,versionCode 显示为 `4`

---

## Task 5:验证依赖兼容性

**Files:**
- 无修改,仅验证

**Step 1:运行 expo install --check**

Run: `cd e:\mobile-app ; npx expo install --check`
Expected: 输出"No dependencies to install"或列出建议升级的依赖(记录但不强制升级)

**Step 2:运行 react-native doctor**

Run: `cd e:\mobile-app ; npx react-native doctor`
Expected: 显示 Android 开发环境状态(Java、Android SDK、Node 等都应正常)

**Step 3:验证 gradle 依赖无 minSdk 冲突**

Run: `cd e:\mobile-app\android ; ./gradlew :app:dependencies --configuration debugRuntimeClasspath`
Expected: 命令执行不报 `minSdkVersion` 相关错误

**Step 4:记录依赖版本**

在 `docs/superpowers/specs/2026-08-12-android-compatibility-verification-design.md` 末尾追加"依赖验证记录"小节,记录:
- expo SDK 版本
- react-native 版本
- react-native-webview 版本
- react-native-amap3d 版本
- 所有 expo-* 模块版本

---

## Task 6:打包验证

**Files:**
- 无修改,仅验证

**Step 1:运行 Android 打包**

Run: `cd e:\mobile-app ; npm run build:android`
Expected: 构建成功,输出 APK 文件路径(通常在 `android/app/build/outputs/apk/release/app-release.apk`)

**常见失败原因**:
- Gradle 同步失败:检查 `compileSdkVersion` / `targetSdkVersion` 是否一致
- 依赖下载失败:网络问题,重试或配置镜像
- ProGuard 错误:确认 `minifyEnabled = false`

**Step 2:验证 APK 文件存在**

Run: `ls e:\mobile-app\android\app\build\outputs\apk\release\app-release.apk`
Expected: 文件存在,大小 > 20MB

**Step 3:验证 APK 元数据**

Run: `cd e:\mobile-app ; aapt dump badging android\app\build\outputs\apk\release\app-release.apk | Select-String "package|sdkVersion|targetSdkVersion"`
Expected:
- `package: name=com.networkplanning.mobile versionName=2.0.2 versionCode=4`
- `sdkVersion: '24'` (minSdkVersion)
- `targetSdkVersion: '35'`

---

## Task 7:模拟器批处理测试(阶段 A)

**Files:**
- 无修改,仅测试

**Step 1:创建 4 个 AVD 模拟器**

使用 Android Studio AVD Manager 创建:
- Pixel 2 API 26 (Android 8.0)
- Pixel 3 API 29 (Android 10)
- Pixel 6 API 33 (Android 13)
- Pixel 8 API 35 (Android 15)

**Step 2:在每个模拟器上安装 APK**

Run (针对每个模拟器):
```bash
adb -s <emulator-serial> install -r e:\mobile-app\android\app\build\outputs\apk\release\app-release.apk
```
Expected: 输出 `Success`,不报 `INSTALL_FAILED_OLDER_SDK`

**Step 3:在每个模拟器上跑场景 1-3 + 6 + 9**

参考设计文档第 5.3 节的 10 个场景,在每个模拟器上执行:
- 场景 1:APK 安装(已在上一步完成)
- 场景 2:冷启动到地图首页
- 场景 3:万级扇区加载
- 场景 6:文件导入 Excel
- 场景 9:OTA 更新验证

**Step 4:记录测试结果**

在 `docs/superpowers/specs/2026-08-12-android-compatibility-verification-design.md` 末尾追加"模拟器测试结果"小节,按设备记录每个场景的通过/失败/耗时/备注

**Step 5:抓取崩溃日志(如有)**

Run: `adb -s <emulator-serial> logcat -d *:E`
Expected: 无 `FATAL EXCEPTION` 或 `ANR` 关键字

---

## Task 8:真机串行测试(阶段 B)

**Files:**
- 无修改,仅测试

**Step 1:准备 4 台真机**

- 真机 1:Nexus 5X 或红米 4A(Android 7.0,低端)
- 真机 2:小米 8 或同级(Android 9.0,中端)
- 真机 3:Redmi Note 10 或同级(Android 11,中端)
- 真机 4:Pixel 7 或同级(Android 14,中端)

**Step 2:在每台真机上安装 APK**

Run: `adb install -r e:\mobile-app\android\app\build\outputs\apk\release\app-release.apk`
Expected: 输出 `Success`

**Step 3:在每台真机上跑全部 10 个场景**

参考设计文档第 5.3 节,执行:
- 场景 1:APK 安装
- 场景 2:冷启动到地图首页
- 场景 3:万级扇区加载
- 场景 4:地图拖动与缩放
- 场景 5:GPS 定位与导航
- 场景 6:文件导入 Excel
- 场景 7:文件导入 CSV/GeoJSON/MIF
- 场景 8:后台定位保活
- 场景 9:OTA 更新验证
- 场景 10:权限请求流程

**Step 4:记录测试结果**

在 `docs/superpowers/specs/2026-08-12-android-compatibility-verification-design.md` 末尾追加"真机测试结果"小节,按设备 + 场景记录:
- 结果(✅ 通过 / ⚠️ 部分通过 / ❌ 失败)
- 耗时
- 备注(失败原因、性能数据等)

**Step 5:录制问题视频(如有)**

对失败场景使用 `scrcpy` 录屏,保存到 `docs/test-evidence/` 目录

---

## Task 9:输出兼容性支持矩阵

**Files:**
- Create: `docs/superpowers/specs/2026-08-12-android-compatibility-matrix.md`

**Step 1:汇总所有测试结果**

读取设计文档末尾追加的"模拟器测试结果"和"真机测试结果"小节

**Step 2:生成兼容性支持矩阵**

Create `docs/superpowers/specs/2026-08-12-android-compatibility-matrix.md`,内容格式:

```markdown
# 工参地图 Android 兼容性支持范围

**测试日期**:2026-08-XX
**APK 版本**:2.0.2 (versionCode 4)

## 正式支持
| Android 版本 | API | 状态 | 限制 |
|---|---|---|---|
| 7.0 - 7.1.2 | 24-25 | ✅/⚠️ | (根据测试结果填写) |
| 8.0 - 8.1 | 26-27 | ✅/⚠️ | |
| 9 | 28 | ✅/⚠️ | |
| 10 - 12 | 29-32 | ✅/⚠️ | |
| 13 | 33 | ✅/⚠️ | |
| 14 | 34 | ✅/⚠️ | |
| 15 | 35 | ✅/⚠️ | |
| 16 | 36 | ✅(已验证) | |

## 不支持
- Android 6.0 (API 23) 及以下

## 已知限制
(根据测试结果填写)
```

**Step 3:验证矩阵完整性**

Run: `Read e:\mobile-app\docs\superpowers\specs\2026-08-12-android-compatibility-matrix.md`
Expected: 每个 Android 版本都有明确的状态(✅/⚠️/❌)

---

## 执行顺序与依赖

```
Task 1 (清理 Manifest) ──┐
Task 2 (清理 app.json) ──┤
Task 3 (升级 targetSdk) ─┼── Task 5 (验证依赖) ── Task 6 (打包) ── Task 7 (模拟器测试) ── Task 8 (真机测试) ── Task 9 (输出矩阵)
Task 4 (统一版本号) ─────┘
```

- Task 1-4 可并行执行(互不依赖)
- Task 5 依赖 Task 1-4 完成
- Task 6 依赖 Task 5 验证通过
- Task 7-8 依赖 Task 6 打包成功
- Task 9 依赖 Task 7-8 测试完成
