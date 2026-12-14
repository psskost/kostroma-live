#!/usr/bin/env bash
# Полное удаление приложения с сервера (данные тоже удаляются).
# Запускать через sudo: sudo bash uninstall.sh
set -euo pipefail

APP_DIR=/opt/kostroma-live
SERVICE=kostroma-live
RUN_USER=kostroma

[ "$(id -u)" -eq 0 ] || { echo "запустите через sudo"; exit 1; }

if [ -d /run/systemd/system ]; then
  systemctl disable --now "$SERVICE" 2>/dev/null || true
  rm -f "/etc/systemd/system/${SERVICE}.service"
  systemctl daemon-reload
fi

echo "Удаляю данные и код в $APP_DIR (сохраните копию, если нужно)..."
rm -rf "$APP_DIR"
rm -f /etc/kostroma-live.env

if id -u "$RUN_USER" >/dev/null 2>&1; then
  userdel "$RUN_USER" 2>/dev/null || true
fi

echo "Готово. Служба $SERVICE и файлы удалены."
