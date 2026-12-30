@echo off
cd /d "%~dp0"
set PY=C:\Users\Lenovo\.workbuddy\binaries\python\versions\3.13.12\python.exe
if not exist "%PY%" set PY=python

echo [1/4] Stopping leftover PotPlayer...
taskkill /F /IM PotPlayer64.exe >nul 2>&1
taskkill /F /IM PotPlayerMini64.exe >nul 2>&1
taskkill /F /IM PotPlayer.exe >nul 2>&1

echo [2/4] Stopping leftover server / workers of this folder...
powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=(Get-Location).Path; Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'python.exe' -and $_.CommandLine -and $_.CommandLine.Contains($d) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

echo [3/4] Releasing port 8765...
for /f "tokens=5" %%p in ('netstat -ano ^| findstr ":8765" ^| findstr "LISTENING"') do taskkill /F /PID %%p >nul 2>&1

echo [4/4] Starting fresh server...
start "MusicVisualizer" /min "%PY%" "%~dp0server.py"
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:8765"
