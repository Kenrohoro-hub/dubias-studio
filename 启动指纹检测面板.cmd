@echo off
chcp 65001 >nul
pushd "%~dp0"
node src\server.mjs --open
if errorlevel 1 pause
popd
