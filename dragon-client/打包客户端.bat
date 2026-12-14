@echo off
setlocal EnableExtensions
chcp 936 >nul
cd /d "%~dp0"

echo ==========================================
echo    DragonClient 打包（DragonServer 8900 客户端）
echo ==========================================
echo.

where node >nul 2>nul
if errorlevel 1 (
    echo [错误] 未找到 Node.js，请先安装 Node.js 18 或更高版本。
    goto :end_fail
)
where npm >nul 2>nul
if errorlevel 1 (
    echo [错误] 未找到 npm，请检查 Node.js 安装。
    goto :end_fail
)

rem 使用国内镜像，避免下载 Electron 时卡住
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"

if not exist "node_modules" (
    echo [1/6] 安装依赖（首次需要几分钟）...
    call npm install
    if errorlevel 1 goto :end_fail
) else (
    echo [1/6] 依赖已存在，跳过安装。
)

if not exist "node_modules\electron\dist\electron.exe" (
    echo [1/6] 下载 Electron 运行时...
    call node "node_modules\electron\install.js"
    if errorlevel 1 goto :end_fail
)

echo [2/6] 清理旧构建...
if exist "dist" rmdir /s /q "dist"

echo [3/6] 构建 DragonClient...
call npm run dist
if errorlevel 1 goto :end_fail

if not exist "dist\win-unpacked\DragonClient.exe" (
    echo [错误] 构建产物中没有 dist\win-unpacked\DragonClient.exe。
    goto :end_fail
)

echo [4/6] 同步到项目根目录 DragonClient\ ...
tasklist /fi "imagename eq DragonClient.exe" 2>nul | find /i "DragonClient.exe" >nul
if not errorlevel 1 (
    echo.
    echo [错误] 检测到 DragonClient.exe 正在运行，请先退出客户端再重新运行本脚本。
    goto :end_fail
)

robocopy "dist\win-unpacked" "%~dp0..\DragonClient" /E /NFL /NDL /NJH /NJS /NP >nul
if %ERRORLEVEL% GEQ 8 (
    echo [错误] 复制运行文件失败，错误码 %ERRORLEVEL%。
    goto :end_fail
)

echo [5/6] 复制发布包到 release\ ...
if not exist "%~dp0..\release" mkdir "%~dp0..\release"
copy /y "dist\DragonClient-*-win-x64.zip" "%~dp0..\release\" >nul
if errorlevel 1 (
    echo [错误] 未找到 dist\DragonClient-*-win-x64.zip，发布包复制失败。
    goto :end_fail
)
node "%~dp0scripts\write-release-meta.mjs" "%~dp0..\release"
if errorlevel 1 (
    echo [错误] 写入发布元数据失败。
    goto :end_fail
)

echo [6/6] 完成。
echo.
echo ==========================================
echo   打包完成: %~dp0..\DragonClient\DragonClient.exe
echo   发布包:   %~dp0..\release\DragonClient-*-win-x64.zip
echo   双击 exe 即可启动；默认打开 https://dragon101788.top:8900/
echo ==========================================
echo.
pause
exit /b 0

:end_fail
echo.
echo 打包失败。
pause
exit /b 1
