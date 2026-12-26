@echo off
cd /d "%~dp0"
if exist "..\..\venv\Scripts\python.exe" (
  "..\..\venv\Scripts\python.exe" companion.py %*
) else (
  python companion.py %*
)
pause
