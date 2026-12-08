@echo off
cd /d "%~dp0"
echo Starting Smart TV OS & Phone Remote...
start "" cmd /c "timeout /t 2 /nobreak >nul & start "" http://localhost:3000/tv"
node server.js
pause
