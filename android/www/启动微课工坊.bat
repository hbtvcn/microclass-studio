@echo off
chcp 65001 >nul
cd /d "%~dp0"
title MicroClass Studio Launcher
echo.
echo   ============================================
echo    MicroClass Studio  -  Local Launcher
echo   ============================================
echo.

py -3 -c "import sys" >nul 2>nul
if %errorlevel%==0 (
  py -3 launch.py
  goto :end
)
python -c "import sys" >nul 2>nul
if %errorlevel%==0 (
  python launch.py
  goto :end
)
node -v >nul 2>nul
if %errorlevel%==0 (
  node launch.js
  goto :end
)

echo [!] Python / Node.js not detected on this PC.
echo     Opening index.html directly in your browser...
echo     Tip: install Python 3 for the best experience (local server mode).
start "" "%~dp0index.html"
:end
