@echo off
chcp 65001 >nul
setlocal

REM ============================================================
REM  ADB 设备投屏 - 启动脚本
REM  1) 先确保 adb server 在跑（Node 里不 spawn 子进程，靠这里起）
REM  2) 再启动 Node 服务
REM ============================================================

cd /d "%~dp0"

REM 如果 adb 不在 PATH，改成你的实际路径
set "ADB_EXE=adb"
if exist "D:\workSW\adb\adb.exe" set "ADB_EXE=D:\workSW\adb\adb.exe"

echo [1/2] 启动 adb server ...
"%ADB_EXE%" start-server
if errorlevel 1 (
  echo      adb server 启动失败，请检查 adb 是否安装、PATH 是否正确
)

echo [2/2] 启动网页服务 ...
echo.
echo     启动后用浏览器打开 http://127.0.0.1:7788
echo     关闭本窗口即停止服务
echo.
node server\index.js

pause
