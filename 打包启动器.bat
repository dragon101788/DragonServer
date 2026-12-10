@echo off
setlocal EnableExtensions
chcp 936 >nul
cd /d "%~dp0"

echo ==========================================
echo    DragonServer 启动器打包（目录版 - 项目根目录）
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

if not exist "launcher-ui\package.json" (
    echo [错误] 未找到 launcher-ui\package.json，请在项目根目录运行本脚本。
    goto :end_fail
)

rem 使用国内镜像，避免下载 Electron 时卡住
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"

cd /d "%~dp0launcher-ui"

if not exist "node_modules" (
    echo [1/5] 安装依赖（首次需要几分钟）...
    call npm install
    if errorlevel 1 goto :end_fail
) else (
    echo [1/5] 依赖已存在，跳过安装。
)

if not exist "node_modules\electron\dist\electron.exe" (
    echo [1/5] 下载 Electron 运行时...
    call node "node_modules\electron\install.js"
    if errorlevel 1 goto :end_fail
)

echo [2/5] 清理旧构建...
if exist "dist" rmdir /s /q "dist"

echo [3/5] 构建 Electron 应用（目录版）...
call npm run dist
if errorlevel 1 goto :end_fail

if not exist "dist\win-unpacked\launcher.exe" (
    echo [错误] 构建产物中没有 dist\win-unpacked\launcher.exe。
    goto :end_fail
)

echo [4/5] 同步到项目根目录 %~dp0 ...
tasklist /fi "imagename eq launcher.exe" 2>nul | find /i "launcher.exe" >nul
if not errorlevel 1 (
    echo.
    echo [错误] 检测到 launcher.exe 正在运行，请先从系统托盘右键退出，再重新运行本脚本。
    goto :end_fail
)

rem 整套 Electron 运行文件复制到项目根目录；不用 /MIR，避免删除项目文件
robocopy "dist\win-unpacked" "%~dp0" /E /NFL /NDL /NJH /NJS /NP >nul
if %ERRORLEVEL% GEQ 8 (
    echo [错误] 复制运行文件到项目根目录失败，错误码 %ERRORLEVEL%。
    goto :end_fail
)

echo [5/5] 注册开机自启...
call "%~dp0launcher.exe" --set-autostart

echo.
echo ==========================================
echo   打包完成: %~dp0launcher.exe
echo   双击它即可手动启动；开机自启也已指向它。
echo ==========================================
echo.
pause
exit /b 0

:end_fail
echo.
echo 打包失败。
pause
exit /b 1
