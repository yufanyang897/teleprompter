@echo off
chcp 65001 >nul
echo ========================================
echo  星宫提词器 - Android APK 构建脚本
echo ========================================
echo.

:: 设置环境
set JAVA_HOME=C:\Program Files\Microsoft\jdk-17.0.19.10-hotspot
set ANDROID_HOME=%USERPROFILE%\android-sdk
set ANDROID_SDK_ROOT=%USERPROFILE%\android-sdk
set PATH=%JAVA_HOME%\bin;%PATH%

:: 检查 Java
echo [1/4] 检查 Java...
"%JAVA_HOME%\bin\java" -version 2>&1
if %ERRORLEVEL% NEQ 0 (
    echo 错误：未找到 Java，请安装 OpenJDK 17
    pause & exit /b 1
)

:: 检查 Android SDK
echo [2/4] 检查 Android SDK...
if not exist "%ANDROID_HOME%\platforms\android-34" (
    echo 正在下载 Android SDK...
    if not exist "%ANDROID_HOME%\cmdline-tools\latest\bin\sdkmanager.bat" (
        echo 请先下载 Android SDK Command Line Tools
        echo https://developer.android.com/studio#command-line-tools
        pause & exit /b 1
    )
    call "%ANDROID_HOME%\cmdline-tools\latest\bin\sdkmanager.bat" --sdk_root="%ANDROID_HOME%" "platform-tools" "platforms;android-34" "build-tools;34.0.0"
)

:: 设置 local.properties
echo sdk.dir=%ANDROID_HOME%> android\local.properties
echo sdk.dir=%ANDROID_HOME%

:: 同步 web 资源
echo [3/4] 同步 web 资源...
if not exist "www\" mkdir www
xcopy /Y index.html www\ >nul
xcopy /Y manifest.json www\ >nul
xcopy /Y sw.js www\ >nul
if exist "icons\" xcopy /E /Y icons\ www\icons\ >nul

:: 构建
echo [4/4] 开始构建 APK...
cd android
call gradlew.bat assembleDebug --no-daemon

if %ERRORLEVEL% EQU 0 (
    echo.
    echo ========================================
    echo  构建成功！
    echo.
    echo  APK 文件：
    echo  app\build\outputs\apk\debug\app-debug.apk
    echo ========================================
) else (
    echo.
    echo ========================================
    echo  构建失败！
    echo.
    echo  常见问题：
    echo  1. Android SDK 未安装或版本不匹配
    echo  2. 网络问题导致 Gradle 依赖下载失败
    echo  3. 请确保 android\local.properties 中 sdk.dir 正确
    echo ========================================
)
pause
