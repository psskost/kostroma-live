@echo off
chcp 65001 >nul
title Закупки трёх областей - проверка
cd /d "%~dp0"
echo Проверяю правила отбора закупок по теме (дороги)...
echo.
node tests\relevance.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю темы «Благоустройство территорий» и «Зимнее содержание»...
echo.
node tests\topics.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю определение региона (Кострома, Ярославль, Иваново) и выбор тем...
echo.
node tests\regions.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю уведомления в Telegram (тексты, очередь, прокси, повторы)...
echo.
node tests\alerts.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю команды бота (/list, /today, /week, /status, /refresh, /key, /on, /off)...
echo.
node tests\commands.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю подстановку токена и адрес прослушивания (хостинг, контейнеры)...
echo.
node tests\bootstrap.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю доступ к управлению со страницы (localhost, локальная сеть, Bothost, свой домен)...
echo.
node tests\access.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю расстояние от Костромы до места закупки (справочник, падежи, районы, запасные варианты)...
echo.
node tests\geo.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю расписание автопроверки ЕИС (каждые 30 минут, 08:00-22:00 МСК, слоты, догон и повторы)...
echo.
node tests\schedule.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю ИИ-отбор DeepSeek (полный отбор, профиль, кэш, hide/recommend, Telegram; без сети)...
echo.
node tests\ai.test.mjs
if errorlevel 1 goto fail
echo.
echo Проверяю обмен с Bot API Telegram на локальной заглушке (TLS и прокси, без сети)...
echo.
node tests\telegram-integration.test.mjs
if errorlevel 1 goto fail
echo.
echo Все проверки пройдены: отбор по трём темам (зимнее содержание — только г. Кострома) и трём областям, ИИ-отбор и резервные правила, расписание ЕИС, уведомления и команды Telegram работают как задумано.
pause
exit /b 0

:fail
echo.
echo ПРОВЕРКИ НЕ ПРОЙДЕНЫ.
echo В таком виде приложение может снова показать не те закупки или потерять нужные,
echo либо отправить в Telegram не то сообщение.
echo Исправьте код (lib\region.mjs, lib\relevance.mjs, lib\topics.mjs, lib\ai.mjs, lib\full-selection.mjs, lib\refresh.mjs, lib\schedule.mjs, lib\notify.mjs, lib\alerts.mjs, lib\commands.mjs, lib\bootstrap.mjs, lib\access.mjs, lib\telegram.mjs, lib\proxy.mjs)
echo и запустите check.bat снова.
pause
exit /b 1
