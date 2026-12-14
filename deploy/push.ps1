# Отправка приложения с Windows на Linux-сервер и установка одной командой.
#
# Использование (PowerShell, из папки проекта):
#   .\deploy\push.ps1 -Server 203.0.113.10 -User ubuntu
#   .\deploy\push.ps1 -Server 203.0.113.10 -User ubuntu -KeyPath C:\Users\PK\.ssh\oracle.key
#   .\deploy\push.ps1 -Server 203.0.113.10 -User ubuntu -UploadOnly   # только залить архив
#
# Пароль (если нет ключа) спросит ssh; пароль sudo на сервере спросит установщик.
# Нужны стандартные тулзы Windows 10/11: ssh, scp, tar (входят в систему).
#
# Если Windows не даёт запустить скрипт (политика выполнения), используйте:
#   powershell -ExecutionPolicy Bypass -File .\deploy\push.ps1 -Server ... -User ...
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [string]$User = 'ubuntu',
  [int]$Port = 22,
  [string]$KeyPath = '',
  [switch]$UploadOnly
)

$ErrorActionPreference = 'Stop'

function Fail([string]$Text) { Write-Host "ОШИБКА: $Text" -ForegroundColor Red; exit 1 }

foreach ($cmd in @('tar', 'ssh', 'scp')) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
    Fail "не нашёл $cmd. Включите «Клиент OpenSSH» в компонентах Windows (Параметры → Приложения → Дополнительные компоненты)."
  }
}

$root = Split-Path -Parent $PSScriptRoot
$tarball = Join-Path $env:TEMP ('kostroma-live-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.tar.gz')

Write-Host 'Собираю архив проекта...'
Push-Location $root
try {
  $tarArgs = @(
    '-czf', $tarball,
    '--exclude', '.tmp',
    '--exclude', 'dist',
    '--exclude', 'node_modules',
    '--exclude', 'data/server-log.txt',
    '--exclude', 'data/server-err.txt',
    '--exclude', '.server-url.txt',
    '--exclude', 'proxy.txt',
    '.'
  )
  & tar @tarArgs
  if ($LASTEXITCODE -ne 0) { Fail "tar завершился с кодом $LASTEXITCODE" }
} finally {
  Pop-Location
}
Write-Host ("Архив готов: {0:N0} КБ" -f ((Get-Item $tarball).Length / 1KB))

$remote = "$User@$Server"
$baseArgs = @('-p', "$Port", '-o', 'StrictHostKeyChecking=accept-new')
if ($KeyPath) { $baseArgs += @('-i', $KeyPath) }
$scpArgs = @('-P', "$Port", '-o', 'StrictHostKeyChecking=accept-new')
if ($KeyPath) { $scpArgs += @('-i', $KeyPath) }

Write-Host "Копирую архив на $remote ..."
& scp @scpArgs $tarball "${remote}:/tmp/kostroma-live.tar.gz"
if ($LASTEXITCODE -ne 0) { Fail 'scp не смог скопировать архив. Проверьте адрес, пользователя, пароль/ключ.' }

Write-Host 'Копирую установщик...'
& scp @scpArgs (Join-Path $PSScriptRoot 'install.sh') "${remote}:/tmp/kostroma-install.sh"
if ($LASTEXITCODE -ne 0) { Fail 'scp не смог скопировать install.sh' }

if ($UploadOnly) {
  Write-Host ''
  Write-Host 'Архив и установщик лежат на сервере. Дальше по SSH:' -ForegroundColor Green
  Write-Host "  ssh $remote 'sudo bash /tmp/kostroma-install.sh /tmp/kostroma-live.tar.gz'"
  exit 0
}

Write-Host ''
Write-Host 'Устанавливаю на сервере (может спросить пароль sudo)...' -ForegroundColor Cyan
& ssh -t @baseArgs $remote 'sudo bash /tmp/kostroma-install.sh /tmp/kostroma-live.tar.gz'
$code = $LASTEXITCODE
if ($code -ne 0) {
  Write-Host ''
  Write-Host "Установка завершилась с кодом $code. Посмотрите вывод выше и журнал на сервере:" -ForegroundColor Yellow
  Write-Host "  ssh $remote 'sudo journalctl -u kostroma-live -n 50 --no-pager'"
  exit $code
}

Write-Host ''
Write-Host 'Готово.' -ForegroundColor Green
Write-Host 'Проверка: откройте бота в Telegram и отправьте /status.'
Write-Host 'Если бот молчит — журнал:'
Write-Host "  ssh $remote 'sudo journalctl -u kostroma-live -f'"
Write-Host ''
Write-Host 'Важно: локальную копию (start.bat) выключите — две копии не могут'
Write-Host 'одновременно опрашивать одного бота (Telegram отдаст 409).'
