# Тестовые сертификаты

Эти файлы нужны только тесту `tests/telegram-integration.test.mjs`: он поднимает
локальный HTTPS-сервер, который изображает Bot API Telegram, — так проверяется
настоящий TLS, HTTP CONNECT и SOCKS5 без выхода в интернет.

- `ca.pem` — самодельный удостоверяющий центр («Kostroma Test CA»);
- `srv.pem`, `srv.key` — сертификат и ключ с SAN `DNS:api.telegram.org`,
  `DNS:localhost`, `IP:127.0.0.1`, подписанные этим CA.

`ca.key` (ключ CA) намеренно удалён: выпускать новые сертификаты этим CA нельзя.
Сертификаты нужны только локальной заглушке, нигде не предъявляются наружу и
к настоящему Telegram не относятся.

Пересоздать (нужен openssl, например из Git for Windows):

```bash
SSL="/c/Program Files/Git/usr/bin/openssl.exe"
cd tests/fixtures
"$SSL" req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days 3650 \
  -subj '/CN=Kostroma Test CA' -sha256
printf 'subjectAltName=DNS:api.telegram.org,DNS:localhost,IP:127.0.0.1\n' > ext.cnf
"$SSL" req -newkey rsa:2048 -nodes -keyout srv.key -out srv.csr \
  -subj '/CN=api.telegram.org' -sha256
"$SSL" x509 -req -in srv.csr -CA ca.pem -CAkey ca.key -CAcreateserial \
  -out srv.pem -days 3650 -sha256 -extfile ext.cnf
rm -f srv.csr ca.key ca.srl ext.cnf
```
