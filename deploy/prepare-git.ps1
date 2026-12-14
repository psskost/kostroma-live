# Готовит проект к деплою из Git — на БЕСПЛАТНОМ тарифе Bothost (Starter, 0 ₽)
# это единственный путь: загрузка архивом там недоступна, только Базовый/Pro.
#
#   powershell -ExecutionPolicy Bypass -File .\deploy\prepare-git.ps1
#   powershell -ExecutionPolicy Bypass -File .\deploy\prepare-git.ps1 -PushTo https://github.com/USER/kostroma-live.git
#
# Что получается: папка dist\git с кодом, binding.json (привязка чата) и .gitignore.
# Токена бота в папке НЕТ: на Bothost он приходит переменной BOT_TOKEN из поля
# «Bot Token». binding.json хранит только чат (id и подпись) — переписку по нему
# не прочитать, поэтому его можно держать в репозитории.
[CmdletBinding()]
param(
  [string]$OutDir = '',
  [string]$PushTo = '',
  [string]$Branch = 'main'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $root 'dist\git' }
if (Test-Path $OutDir) { Remove-Item -Recurse -Force $OutDir }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Write-Host 'Собираю проект для деплоя из Git (бесплатный Bothost)...'

foreach ($name in @('server.mjs', 'package.json', 'index.html', 'seed-orgs.json', 'Dockerfile', '.dockerignore', 'package-lock.json', 'README.md')) {
  $src = Join-Path $root $name
  if (Test-Path $src) { Copy-Item -LiteralPath $src -Destination $OutDir -Force }
}
foreach ($dir in @('lib', 'deploy')) {
  $src = Join-Path $root $dir
  if (Test-Path $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $OutDir $dir) -Recurse -Force }
}

# Привязка чата: только id и подпись, без токена.
$cfgPath = Join-Path $root 'data\telegram.json'
$chatTitle = ''
if (Test-Path $cfgPath) {
  $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($cfg.target -and $cfg.target.id) {
    $kind = if ($cfg.target.kind -eq 'chat') { 'chat' } else { 'user' }
    $binding = [ordered]@{
      target = [ordered]@{
        kind     = $kind
        id       = [long]$cfg.target.id
        title    = [string]$cfg.target.title
        username = [string]$cfg.target.username
      }
    }
    $chatTitle = [string]$cfg.target.title
    $json = $binding | ConvertTo-Json -Depth 4
    [io.file]::WriteAllText((Join-Path $OutDir 'binding.json'), $json + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
  }
}
if ($chatTitle) {
  Write-Host ("binding.json: чат «{0}»" -f $chatTitle)
} else {
  Write-Host 'ВНИМАНИЕ: чат не привязан — после деплоя отправьте боту /start, он привяжет чат сам.'
}

# Точку входа площадка находит сама: в package.json есть "main": "server.mjs"
# и "scripts": { "start": "node server.mjs" } — Bothost смотрит именно туда
# (документация «Главный файл», автодетект для Node.js). Свой конфиг-файл для
# панели не нужен: недокументированные файлы площадка может проигнорировать.

# В Git не должно быть данных и мусора: папку data на площадке создаёт сама.
$ignore = "data/`r`ndist/`r`n.tmp/`r`n.server-url.txt`r`nproxy.txt`r`n*.log`r`n"
[io.file]::WriteAllText((Join-Path $OutDir '.gitignore'), $ignore, (New-Object System.Text.UTF8Encoding($false)))

$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$zip = Join-Path (Join-Path $root 'dist') ('kostroma-live-git-' + $stamp + '.zip')
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }
[System.IO.Compression.ZipFile]::CreateFromDirectory($OutDir, $zip)

if ($PushTo) {
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    throw 'Не найден git. Установите Git for Windows или загрузите файлы в GitHub через браузер.'
  }
  Write-Host ''
  Write-Host "Отправляю в репозиторий $PushTo ..."
  Push-Location -LiteralPath $OutDir
  try {
    & git init -q
    & git add -A
    & git -c user.name="Kostroma Live" -c user.email="kostroma-live@localhost" commit -q -m "Закупки Костромы: бот и сканер ЕИС"
    & git branch -M $Branch
    & git remote add origin $PushTo
    Write-Host 'Сейчас откроется окно входа в GitHub — авторизуйтесь в своём аккаунте.'
    & git push -u origin $Branch
    if ($LASTEXITCODE -ne 0) {
      throw 'git push не удался. Проверьте, что репозиторий создан, пустой и адрес верный.'
    }
  } finally {
    Pop-Location
  }
}

Write-Host ''
Write-Host ("Готово: {0}" -f $OutDir) -ForegroundColor Green
Write-Host ("Архив на память: {0}" -f $zip)
Write-Host ''
Write-Host 'Дальше — бесплатный Bothost (0 руб./мес, карта не нужна):'
Write-Host '  1. GitHub (бесплатно): New repository -> имя kostroma-live -> Public -> Create repository.'
Write-Host '     Для приватного репозитория Bothost просит настройку доступа — проще публичный:'
Write-Host '     токена в коде нет, только id чата в binding.json.'
Write-Host ("  2. Загрузите файлы из {0} в репозиторий: Add file -> Upload files," -f $OutDir)
Write-Host '     перетащите содержимое папки и нажмите Commit changes.'
Write-Host '     Если настроили git: prepare-git.ps1 -PushTo https://github.com/ЛОГИН/kostroma-live.git'
Write-Host '  3. bothost.ru -> регистрация (почта и пароль) -> «Добавить бота»:'
Write-Host '     Telegram, Bot Token, Git URL = адрес репозитория, ветка main.'
Write-Host '  4. Главный файл можно не заполнять: точка входа берётся из package.json'
Write-Host '     ("main" и scripts.start -> server.mjs). Если панель всё же попросит — server.mjs.'
Write-Host '     Галочку «Использовать собственный Dockerfile» включать не обязательно.'
Write-Host '  5. Через 1-2 минуты в Telegram: /status. Если бот молчит — откройте «Логи работы».'
Write-Host ''
Write-Host 'После успешной проверки закройте локальный start.bat: две копии не могут'
Write-Host 'одновременно опрашивать бота (Telegram ответит 409).'
