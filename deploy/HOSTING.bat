@echo off
chcp 65001 >nul
title Закупки трёх областей — перенос бота на хостинг
cd /d "%~dp0.."

echo.
echo Собираю комплект для деплоя из Git...
echo   (код без токена + binding.json; токен останется только в панели Bothost)
echo.
powershell -NoProfile -ExecutionPolicy Bypass -File ".\deploy\prepare-git.ps1"
if errorlevel 1 goto fail

echo.
echo Открываю в браузере то, что понадобится на следующих шагах:
echo   - GitHub: создать репозиторий kostroma-live (Public)
echo   - Bothost: регистрация (почта и пароль, карта не нужна)
echo.
start "" "https://github.com/new"
start "" "https://bothost.ru/register.php"

echo Дальше — по шагам из deploy\HOSTING-CHECKLIST.md:
echo   1. Загрузить содержимое dist\git В репозиторий (Add file - Upload files).
echo   2. Bothost: Добавить бота - Telegram - Node.js - Bot Token - Git URL - main.
echo   3. Дождаться сборки, отправить боту /status.
echo   4. Закрыть локальный start.bat (две копии одновременно не работают - 409).
echo.
echo Токен бота лежит в data\telegram.json (поле token). Публиковать его нельзя.
echo.
pause
exit /b 0

:fail
echo.
echo Не удалось собрать комплект. Скопируйте текст ошибки выше и пришлите его
echo в чат — разберёмся.
echo.
pause
exit /b 1
