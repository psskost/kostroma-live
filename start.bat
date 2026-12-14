@echo off
chcp 65001 >nul
title Закупки трёх областей - онлайн
cd /d "%~dp0"
if not exist data mkdir data

rem --- необязательно: работа через прокси/VPN (смена IP) ---
rem Впишите адрес HTTP-прокси в первую строку файла proxy.txt,
rem например: http://127.0.0.1:10809
set "PROXY="
if exist proxy.txt set /p PROXY=<proxy.txt
if defined PROXY (
  set "HTTPS_PROXY=%PROXY%"
  set "HTTP_PROXY=%PROXY%"
  set "NODE_USE_ENV_PROXY=1"
  echo Прокси для запросов к ЕИС: %PROXY%
)

start "" http://127.0.0.1:8777
node server.mjs
pause
