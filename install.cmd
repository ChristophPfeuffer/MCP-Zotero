@echo off
setlocal

rem Double-click launcher for install.js — place this file in the same
rem folder as install.js / index.js / package.json.
rem
rem Just runs `node install.js` from this folder, but first checks that
rem Node.js is actually installed (the most likely reason this would fail
rem on a first run), and keeps the window open afterwards so you can read
rem the output — a plain double-clicked .cmd normally closes its console
rem the instant the script finishes, before you could read anything.

cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js not found.
  echo.
  echo Install Node.js ^(version 18 or newer^) from:
  echo   https://nodejs.org
  echo.
  echo Then run this file again.
  echo.
  echo Press any key to close.
  pause >nul
  exit /b 1
)

node install.js

echo.
echo Done. Press any key to close.
pause >nul
