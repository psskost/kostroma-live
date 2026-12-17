// Кто может менять настройки и запускать сканирование через HTTP.
//
// Страница управления не имеет пароля: она открыта там, где открыт сам сервис.
// Поэтому изменяющие запросы (POST) должны приходить только с этой же страницы.
// Раньше разрешался лишь localhost — из-за этого на Bothost страница открывалась,
// но кнопки «Обновить», смена запроса и настройки Telegram отвечали 403.
//
// Теперь разрешаем:
//   • родной localhost (страница на этом компьютере, curl/скрипты с него же);
//   • адрес в локальной сети (10/8, 172.16/12, 192.168/16) — страница на другом
//     компьютере той же сети, если сервер слушает 0.0.0.0;
//   • публичный домен этого приложения: автоматический Bothost (*.bothost.tech)
//     или домен из переменных DOMAIN / PUBLIC_HOSTS.
// Для запросов с Origin обязательно совпадение Origin и Host (same-origin), поэтому
// сторонний сайт, открытый в браузере, по-прежнему не может дёргать API. Если
// обратный прокси площадки переписал Host на внутренний адрес, разрешаем Origin
// только из списка публичных доменов приложения.
//
// Запросы без Origin (curl, скрипты) по-прежнему разрешены только с localhost или
// из локальной сети: с публичного адреса управление без браузерной страницы закрыто.

function bareHost(value) {
  let h = String(value || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end >= 0 ? h.slice(0, end + 1) : h;
  }
  const colon = h.indexOf(':');
  return colon >= 0 ? h.slice(0, colon) : h;
}

function isLoopbackHost(host) {
  const h = bareHost(host);
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

// Частные IPv4-адреса локальной сети. Хост с именем (не IP) сюда не попадает.
function isPrivateHost(host) {
  const h = bareHost(host);
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function configuredPublicHosts(env) {
  const raw = [env && env.DOMAIN, env && env.PUBLIC_HOSTS, env && env.PUBLIC_HOST]
    .filter(Boolean)
    .join(',');
  const out = new Set();
  for (const part of raw.split(/[\s,;]+/)) {
    const value = part.trim();
    if (!value) continue;
    try {
      const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'https://' + value);
      const host = u.hostname.toLowerCase();
      if (host) out.add(host);
    } catch { /* не адрес — пропускаем */ }
  }
  return out;
}

// Публичный домен, которому можно доверять как «своей» странице.
// Bothost выдаёт автоматический поддомен *.bothost.tech; старые адреса — *.bothost.ru.
// Свой домен нужно явно указать в DOMAIN или PUBLIC_HOSTS — иначе любой чужой сайт
// с похожим именем считался бы своим.
function isPublicAppHost(host, env) {
  const h = bareHost(host);
  if (!h) return false;
  if (configuredPublicHosts(env).has(h)) return true;
  return h.endsWith('.bothost.tech') || h.endsWith('.bothost.ru');
}

// true — запрос пришёл со страницы этого приложения или от локального скрипта.
export function samePageRequest({ host = '', origin = '', env = process.env } = {}) {
  const requestHost = String(host || '').trim().toLowerCase();
  if (!requestHost) return false;

  // Без Origin: curl и скрипты. Только этот компьютер или локальная сеть.
  if (!origin) return isLoopbackHost(requestHost) || isPrivateHost(requestHost);

  let u;
  try { u = new URL(origin); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const originHost = u.host.toLowerCase();

  // Обычный случай: Origin и Host совпадают (страница и API на одном адресе).
  if (originHost === requestHost) {
    return isLoopbackHost(requestHost) || isPrivateHost(requestHost) || isPublicAppHost(requestHost, env);
  }

  // Обратный прокси площадки может переписать Host на внутренний адрес
  // (127.0.0.1:3000). Тогда сверяем Origin со списком публичных доменов.
  if ((isLoopbackHost(requestHost) || isPrivateHost(requestHost)) && isPublicAppHost(originHost, env)) {
    return true;
  }
  return false;
}
