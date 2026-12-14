# Контейнер как альтернатива systemd: docker build -f deploy/Dockerfile -t kostroma-live .
# Запуск: docker run -d --name kostroma-live --restart unless-stopped \
#   --network host -v "$PWD/data:/app/data" -e TZ=Europe/Moscow kostroma-live
#
# Для папки data/ примонтирован том — образ токена не содержит.
# Бесплатным площадкам без монтирования нужен корневой Dockerfile (см. /Dockerfile).
FROM node:24-alpine

WORKDIR /app

# Токен бота и привязка чата лежат в data/ — её монтируют снаружи,
# чтобы состояние переживало пересборку контейнера.
ENV TZ=Europe/Moscow
ENV NODE_ENV=production
# На своём VPS страница должна остаться локальной (смотрим через SSH-туннель),
# поэтому здесь явно 127.0.0.1 — иначе docker-обнаружение включило бы 0.0.0.0
# и страница оказалась бы в интернете. Нужен внешний доступ — BIND=0.0.0.0.
ENV BIND=127.0.0.1

COPY . .
RUN mkdir -p /app/data

EXPOSE 8777

# Страница на порту 8777 (или PORT); дальше — через SSH-туннель, наружу не торчит.
CMD ["node", "server.mjs"]
