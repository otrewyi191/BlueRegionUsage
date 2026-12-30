@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  if exist "%USERPROFILE%\AppData\Local\pi-node\current\node.exe" (
    set "PATH=%USERPROFILE%\AppData\Local\pi-node\current;%PATH%"
  ) else (
    echo Node.js 24 or later is required.
    pause
    exit /b 1
  )
)
node.exe scripts\local.mjs
if errorlevel 1 pause
