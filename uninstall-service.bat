@echo off
echo Uninstalling WebAccess Server service with administrator privileges...
echo.

REM Check for administrator privileges
net session >nul 2>&1
if %errorLevel% == 0 (
    echo Administrator privileges confirmed
    echo.
) else (
    echo Requesting administrator privileges...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

REM Switch to project directory
cd /d "%~dp0"

REM Execute uninstall script
echo Uninstalling service...
node uninstall-service.js

echo.
echo Uninstallation completed! Please check the output messages above.
echo.
pause
