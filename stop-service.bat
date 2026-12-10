@echo off
echo Stopping WebAccess Server service...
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

echo Stopping WebAccess Server service...
sc stop "webaccessserver.exe"

if %errorLevel% == 0 (
    echo.
    echo SUCCESS: WebAccess Server service stopped successfully!
    echo.
) else (
    echo.
    echo ERROR: Failed to stop service
    echo Please check Windows Services manually
    echo.
)

pause
