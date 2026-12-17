#!/usr/bin/env bash
# Установка «Закупки трёх областей» (Кострома, Ярославль, Иваново) на Linux-сервер (Ubuntu/Debian, x86_64 или arm64).
#
# Запускать на сервере через sudo:
#   sudo bash /tmp/kostroma-install.sh /tmp/kostroma-live.tar.gz
#
# Что делает:
#   • проверяет Node.js (нужен 20+) и, если его нет, ставит Node.js 24 LTS;
#   • распаковывает приложение в /opt/kostroma-live (папку data при повторной
#     установке сохраняет — токен бота и привязка чата не теряются);
#   • создаёт системного пользователя kostroma, чтобы сервис не работал от root;
#   • ставит systemd-службу kostroma-live и запускает её;
#   • заводит /etc/kostroma-live.env для прокси и частоты сканирования.
set -euo pipefail

APP_DIR=/opt/kostroma-live
SERVICE=kostroma-live
RUN_USER=kostroma
MIN_NODE_MAJOR=20

say() { printf '\n== %s\n' "$*"; }
die() { printf '\nОШИБКА: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "запустите через sudo: sudo bash $0 /tmp/kostroma-live.tar.gz"
[ -d /run/systemd/system ] || die "на сервере нет systemd — этот установщик для Ubuntu/Debian"

TARBALL="${1:-}"
[ -n "$TARBALL" ] && [ -f "$TARBALL" ] || die "не найден архив ${TARBALL:-<путь не указан>} — передайте путь к kostroma-live.tar.gz"

say "проверяю Node.js"
need_node=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [ "$major" -ge "$MIN_NODE_MAJOR" ] 2>/dev/null; then need_node=0; fi
fi

if [ "$need_node" -eq 1 ]; then
  # В минимальных образах VPS иногда нет curl и xz — без них Node.js не скачать.
  if ! command -v curl >/dev/null 2>&1 || ! command -v xz >/dev/null 2>&1; then
    say "ставлю curl и xz-utils"
    apt-get update -qq || true
    apt-get install -y --no-install-recommends curl ca-certificates xz-utils \
      || die "не удалось установить curl и xz-utils (нужны права root и доступ к репозиториям apt)"
  fi
  arch="$(uname -m)"
  case "$arch" in
    x86_64) node_arch=x64 ;;
    aarch64|arm64) node_arch=arm64 ;;
    *) die "неизвестная архитектура: $arch" ;;
  esac
  say "ставлю Node.js 24 LTS ($node_arch)"
  base="https://nodejs.org/dist/latest-v24.x"
  sums="$(curl -fsSL --max-time 90 "$base/SHASUMS256.txt")" || die "не удалось скачать список файлов Node.js с nodejs.org"
  file="$(printf '%s\n' "$sums" | awk '{print $2}' | grep "linux-${node_arch}\.tar\.xz$" | head -n1)"
  [ -n "$file" ] || die "не нашёл сборку Node.js для linux-$node_arch"
  tmp="$(mktemp -d)"
  curl -fsSL --max-time 600 "$base/$file" -o "$tmp/node.tar.xz" || die "не скачался Node.js"
  tar -xJf "$tmp/node.tar.xz" -C /opt || die "не распаковался Node.js"
  ln -sf "/opt/${file%.tar.xz}/bin/node" /usr/local/bin/node
  rm -rf "$tmp"
fi
# Служба запускает /usr/local/bin/node: ссылка должна быть на ту версию, что проверили.
node_bin="$(command -v node)"
ln -sf "$(readlink -f "$node_bin")" /usr/local/bin/node
node --version

say "распаковываю приложение в $APP_DIR"
mkdir -p "$APP_DIR"
tmpdir="$(mktemp -d)"
tar -xzf "$TARBALL" -C "$tmpdir"
if [ -d "$APP_DIR/data" ]; then
  say "папка data уже есть — сохраняю её и обновляю только код"
  rm -rf "$tmpdir/data"
fi
cp -a "$tmpdir/." "$APP_DIR/"
rm -rf "$tmpdir"

if [ ! -f "$APP_DIR/data/telegram.json" ]; then
  echo "ВНИМАНИЕ: в data/ нет telegram.json — бот не подключён."
  echo "          Перенесите папку data с компьютера или откройте страницу через SSH-туннель."
fi

say "создаю пользователя $RUN_USER"
if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$APP_DIR" --shell /usr/sbin/nologin "$RUN_USER" \
    || die "не удалось создать пользователя $RUN_USER"
fi
chown -R "$RUN_USER:$RUN_USER" "$APP_DIR"

say "завожу /etc/kostroma-live.env"
if [ ! -f /etc/kostroma-live.env ]; then
  cat > /etc/kostroma-live.env <<'EOF'
# Настройки без пересборки. После правки: sudo systemctl restart kostroma-live
#
# Прокси для запросов к ЕИС — нужен, если из-за границы ЕИС блокирует:
# HTTPS_PROXY=http://user:pass@host:port
# HTTP_PROXY=http://user:pass@host:port
# В Node.js 24 прокси из переменных окружения включается так:
# NODE_USE_ENV_PROXY=1
#
# Автопроверка ЕИС: каждые 30 минут, 08:00–22:00 МСК (слоты :00/:30,
# последний — в 21:30). Вручную — «Обновить сейчас» или /refresh в любое время.
EOF
  chmod 600 /etc/kostroma-live.env
fi

say "ставлю службу $SERVICE"
[ -f "$APP_DIR/deploy/kostroma-live.service" ] || die "в архиве нет deploy/kostroma-live.service"
install -m 644 "$APP_DIR/deploy/kostroma-live.service" "/etc/systemd/system/${SERVICE}.service"
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null
systemctl restart "$SERVICE"
sleep 3

say "готово"
systemctl --no-pager --lines=15 status "$SERVICE" || true
cat <<EOF

Что дальше:
  • Живой журнал:        sudo journalctl -u $SERVICE -f
  • Перезапуск:          sudo systemctl restart $SERVICE
  • Остановка:           sudo systemctl stop $SERVICE
  • Страница (локально): ssh -L 8777:127.0.0.1:8777 <user>@<сервер>
                         затем откройте http://127.0.0.1:8777
  • Проверка в Telegram: команда /status — там видно, было ли сканирование.

Если ЕИС отвечает блокировкой (403 «подозрительная активность»), пропишите
прокси в /etc/kostroma-live.env и перезапустите службу.
EOF
