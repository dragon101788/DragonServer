@echo off
setlocal EnableExtensions
chcp 936 >nul
cd /d "%~dp0"

echo ==========================================
echo    DragonServer 启动器打包（目录版）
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

rem 国内网络使用镜像下载 Electron 相关资源
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
set "ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/"

cd /d "%~dp0launcher-ui"

if not exist "node_modules" (
    echo [1/4] 安装依赖，首次需要几分钟...
    call npm install
    if errorlevel 1 goto :end_fail
) else (
    echo [1/4] 依赖已存在，跳过安装。
)

if not exist "node_modules\electron\dist\electron.exe" (
    echo [1/4] 下载 Electron 运行时...
    call node "node_modules\electron\install.js"
    if errorlevel 1 goto :end_fail
)

echo [2/4] 清理旧输出...
if exist "dist" rmdir /s /q "dist"

echo [3/4] 打包 Electron 应用（目录版）...
call npm run dist
if errorlevel 1 goto :end_fail

if not exist "dist\win-unpacked\launcher.exe" (
    echo [错误] 打包结束但没有生成 dist\win-unpacked\launcher.exe。
    goto :end_fail
)

echo [4/4] 同步到 launcher-app 并注册开机自启...
tasklist /fi "imagename eq launcher.exe" 2>nul | find /i "launcher.exe" >nul
if not errorlevel 1 (
    echo.
    echo [警告] 检测到 launcher.exe 正在运行，请先在系统托盘右键退出，然后重新运行本脚本。
    echo        已生成的目录版位于: %~dp0launcher-ui\dist\win-unpacked
    goto :end_fail
)

if not exist "..\launcher-app" mkdir "..\launcher-app"
robocopy "dist\win-unpacked" "..\launcher-app" /MIR /NFL /NDL /NJH /NJS /NP >nul
if %ERRORLEVEL% GEQ 8 (
    echo [错误] 复制到 launcher-app 失败，错误码 %ERRORLEVEL%。
    goto :end_fail
)

call "..\launcher-app\launcher.exe" --set-autostart

echo.
echo ==========================================
echo   打包完成: %~dp0launcher-app\launcher.exe
echo ==========================================
echo   开机自启已指向该文件；移动目录后请重新执行:
echo       launcher-app\launcher.exe --set-autostart
echo.
pause
exit /b 0

:end_fail
echo.
echo 打包失败。
pause
exit /b 1
