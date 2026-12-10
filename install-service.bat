@echo off
echo Installing WebAccess Server service with administrator privileges...
echo.

REM Check for administrator privileges and relaunch with UAC when needed
net session >nul 2>&1
if %errorLevel% neq 0 (
    echo Requesting administrator privileges...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
    exit /b 0
)

REM 開放 Windows 防火牆 3005 port
netsh advfirewall firewall add rule name="Node.js WebAccess" dir=in action=allow protocol=TCP localport=3005
echo Firewall port 3005 is now open


REM Switch to project directory
cd /d "%~dp0"

REM Check if Node.js is installed
where node >nul 2>&1
if %errorlevel% neq 0 (
    echo Node.js is not installed. Installing now...
    if exist node-v22.17.1-x64.msi (
        start /wait msiexec /i node-v22.17.1-x64.msi /qn
        echo Node.js installation complete. Please rerun this batch file.
        pause
        exit /b 1
    ) else (
        echo node-v22.17.1-x64.msi not found. Please install Node.js manually and rerun this batch file.
        pause
        exit /b 1
    )
)


REM 安裝相依套件：node_modules 已經隨專案帶過來就跳過（案場電腦常常沒有網路，npm install 會卡很久）
if exist "node_modules\express\package.json" (
    echo node_modules already exists, skipping npm install.
) else (
    echo Installing npm dependencies...
    call npm install --no-audit --no-fund
)

REM Execute installation script
echo Installing service...
node install-service.js

echo.
echo Installation completed! Please check the output messages above.
echo.
pause
