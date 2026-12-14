# Собирает архив проекта для бесплатного российского бот-хостинга (Bothost и похожие).
#
#   powershell -ExecutionPolicy Bypass -File .\deploy\prepare-free.ps1
#
# Результат — dist\kostroma-live-free-<дата>.zip. Внутри кода, папка data
# (токен бота и привязка чата переносятся — заново ничего настраивать не нужно)
# и корневой Dockerfile.
#
# ВАЖНО: в архиве есть токен бота. Загружайте его только в свой аккаунт
# хостинга и не выкладывайте в открытые репозитории.
[CmdletBinding()]
param(
  [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $root 'dist' }
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Force -Path $OutDir | Out-Null }

$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$stage = Join-Path $env:TEMP ('kostroma-free-' + $stamp)
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

Write-Host 'Собираю набор файлов для загрузки...'

# Код и то, что нужно площадке для запуска.
foreach ($name in @('server.mjs', 'package.json', 'index.html', 'seed-orgs.json', 'README.md', 'Dockerfile', '.dockerignore', 'package-lock.json')) {
  $src = Join-Path $root $name
  if (Test-Path $src) { Copy-Item -LiteralPath $src -Destination $stage -Force }
}
foreach ($dir in @('lib', 'deploy')) {
  $src = Join-Path $root $dir
  if (Test-Path $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $stage $dir) -Recurse -Force }
}

# Данные бота: только настройки и кэш. Журналы и рабочее состояние не тащим —
# после запуска они создадутся заново (иначе бот при первом же старте пришлёт
# старые закупки повторно).
$dataSrc = Join-Path $root 'data'
$dataDst = Join-Path $stage 'data'
New-Item -ItemType Directory -Force -Path $dataDst | Out-Null
foreach ($file in @('telegram.json', 'settings.json', 'orgs.json', 'snapshot.json')) {
  $src = Join-Path $dataSrc $file
  if (Test-Path $src) { Copy-Item -LiteralPath $src -Destination $dataDst -Force }
}

$cfgPath = Join-Path $dataDst 'telegram.json'
if (Test-Path $cfgPath) {
  $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $who = if ($cfg.bot -and $cfg.bot.username) { '@' + $cfg.bot.username } else { 'бот' }
  $chat = if ($cfg.target -and $cfg.target.title) { $cfg.target.title } else { '(чат не выбран)' }
  Write-Host ("В архиве: {0}, чат «{1}»" -f $who, $chat)
  # binding.json — запасная привязка чата в корне: если площадка даст контейнеру
  # чистую папку data (так бывает), приложение возьмёт чат отсюда. Токена в нём нет.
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
    $json = $binding | ConvertTo-Json -Depth 4
    [io.file]::WriteAllText((Join-Path $stage 'binding.json'), $json + "`r`n", (New-Object System.Text.UTF8Encoding($false)))
  }
} else {
  Write-Host 'ВНИМАНИЕ: data\telegram.json не найден — токен и чат нужно будет настроить заново.'
}

$zip = Join-Path $OutDir ('kostroma-live-free-' + $stamp + '.zip')
if (Test-Path $zip) { Remove-Item -LiteralPath $zip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip)
Remove-Item -Recurse -Force $stage

$size = (Get-Item -LiteralPath $zip).Length
Write-Host ''
Write-Host ("Готово: {0} ({1:N0} КБ)" -f $zip, ($size / 1KB)) -ForegroundColor Green
Write-Host ''
Write-Host 'Как загрузить (тариф Bothost «Базовый», 99 руб./мес — загрузка архивом):'
Write-Host '  НА БЕСПЛАТНОМ ТАРИФЕ ЗАГРУЗКА АРХИВОМ НЕДОСТУПНА — там только деплой из Git,'
Write-Host '  см. deploy\prepare-git.ps1. Этот архив — для платного «Базового» и подобных площадок.'
Write-Host '  1. bothost.ru -> регистрация'
Write-Host '  2. «Добавить бота» -> тип «Бот» -> вставить Bot Token (он лежит в data\telegram.json)'
Write-Host '  3. загрузить этот архив (GitHub не обязателен)'
Write-Host '  4. стек Node.js 24; команда запуска: node server.mjs (или npm start)'
Write-Host '  5. через минуту в Telegram: /status'
Write-Host ''
Write-Host 'Порт указывать не нужно: бот сам ходит в Telegram (long polling).'
Write-Host 'После успешной проверки закройте локальный start.bat — две копии'
Write-Host 'одновременно опрашивать бота не могут (Telegram ответит 409).'
