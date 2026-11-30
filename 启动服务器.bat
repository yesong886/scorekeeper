@echo off
chcp 65001 >nul
title 多人计分器 - 本地服务器
cd /d "%~dp0"

echo ============================================
echo   多人计分器 PWA 启动器
echo ============================================
echo.

REM 获取本机局域网 IP
set LOCAL_IP=
for /f "tokens=2 delims=:" %%a in ('ipconfig ^| findstr /c:"IPv4"') do (
    for /f "tokens=1" %%b in ("%%a") do (
        if not defined LOCAL_IP set LOCAL_IP=%%b
    )
)

echo 电脑上访问:  http://localhost:8000
if defined LOCAL_IP (
    echo 手机上访问:  http://%LOCAL_IP%:8000
    echo   ^(手机需与电脑连同一个 WiFi^)
)
echo.
echo 按 Ctrl+C 停止服务器
echo ============================================
echo.

python -m http.server 8000
pause
