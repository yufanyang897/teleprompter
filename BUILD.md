# 星宫提词器 — 打包构建指南

## 📱 项目结构

```
星宫提词器/
├── index.html          ← 主应用（单文件 SPA，4762行）
├── www/                ← Capacitor 同步目标
├── android/            ← Android 原生项目
├── ios/                ← iOS 原生项目
├── capacitor.config.json
├── manifest.json       ← PWA 配置
├── sw.js               ← Service Worker（离线缓存）
└── package.json
```

---

## 🤖 构建 Android APK

### 本机构建

```bash
# 1. 安装依赖
npm install

# 2. 同步 web 资源到原生项目
npm run sync

# 3. 构建 APK
cd android
set JAVA_HOME=C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot
gradlew assembleDebug
```

APK 输出: `android/app/build/outputs/apk/debug/app-debug.apk`

### 用 Android Studio 打开（可视化构建）

```bash
npm run android
```

---

## 🍎 构建 iOS IPA

> 需要 macOS + Xcode 15+

```bash
npm install
npm run ios
```

在 Xcode 中 Archive → 导出 IPA。

---

## 🔄 日常开发流程

修改 `index.html` 后：

```bash
npm run sync    # 同步 → www/ → android/ + ios/
npm run android # 同步 + 打开 Android Studio
npm run ios     # 同步 + 打开 Xcode
```
