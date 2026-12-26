@echo off
setlocal
cd /d "%~dp0"
if not exist .venv\ready (
  echo First run: setting up. This downloads about 500 MB and takes a few minutes.
  where py >nul 2>nul || (echo Python is missing. Install Python 3.12 from https://www.python.org/downloads/ and run this again. & pause & exit /b 1)
  py -3.12 -m venv .venv 2>nul || py -3 -m venv .venv || (echo Could not set up Python. & pause & exit /b 1)
  .venv\Scripts\python -m pip install -r requirements.txt || (echo Setup did not finish. Check the internet connection and run this again. & pause & exit /b 1)
  echo ok> .venv\ready
)
.venv\Scripts\python -m scanner_app.server %*
if errorlevel 1 pause
