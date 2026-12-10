@echo off
echo WebAccess Server Service Manager
echo ================================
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
    echo SUCCESS: WebAccess Server service stopped successfully!
) else (
    echo ERROR: Failed to stop service
)

timeout /t 2 /nobreak

echo.
echo Starting WebAccess Server service...
sc start "webaccessserver.exe"

if %errorLevel% == 0 (
    echo.
    echo SUCCESS: WebAccess Server service restarted successfully!
    echo The server is now running at http://localhost:3005
    echo.
) else (
    echo.
    echo ERROR: Failed to start service
    echo Please check Windows Services manually
    echo.
)

pause
