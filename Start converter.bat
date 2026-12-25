@echo off
title YouTube converter
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo First-time setup, this takes a minute or two...
  py -3 -m venv .venv || python -m venv .venv
)
echo Checking for updates...
".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check -U -r requirements.txt
if errorlevel 1 echo Could not check for updates. Trying the installed version.
".venv\Scripts\python.exe" app.py %*
if errorlevel 1 pause
