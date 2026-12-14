// Токен бота из переменной окружения.
//
// Зачем: бесплатные площадки (Bothost и подобные) не дают своих переменных
// окружения, но подставляют токен из панели в готовую переменную (BOT_TOKEN).
// Тогда токен не нужно хранить в файле и в образе — в data/telegram.json остаётся
// только привязка чата.
import { cleanToken } from './telegram.mjs';

export const ENV_TOKEN_KEYS = ['BOT_TOKEN', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_TOKEN'];

// На каком адресе слушать страницу.
//
// Дома и на своём VPS — 127.0.0.1: страница не должна торчать в интернет без
// пароля, её смотрят через SSH-туннель. В контейнере на бот-площадке (Bothost и
// подобные) платформа ходит в приложение через свой обратный прокси и требует
// 0.0.0.0: с 127.0.0.1 прокси получает отказ, и в панели видно «бот не отвечает»
// или 502, хотя процесс жив (документация Bothost, «Работа с доменами и портами»).
// Признаки контейнера — файл /.dockerenv и переменная PORT, которую площадка
// подставляет сама. BIND в переменных окружения главнее: им можно вернуть
// 127.0.0.1 даже в контейнере (так делает deploy/docker-compose.yml на VPS).
export function bindHost({ env = process.env, inContainer = false } = {}) {
  const explicit = String(env.BIND || '').trim();
  if (explicit) return explicit;
  return inContainer || env.PORT ? '0.0.0.0' : '127.0.0.1';
}

// Первая непустая переменная из списка. Мусор и переводы строк от панели чистим.
export function tokenFromEnv(env = process.env) {
  for (const key of ENV_TOKEN_KEYS) {
    const token = cleanToken(env && env[key]);
    if (token) return token;
  }
  return '';
}

// Привязка чата из binding.json — файла в корне проекта, который готовит
// deploy/prepare-git.ps1 для деплоя из Git (Bothost бесплатно ставит бота только
// из репозитория). Зачем: площадка даёт контейнеру чистую папку data, а токен
// подставляет переменной; без binding.json бот не знал бы, кому писать, и
// молчал бы на команды из чата (отвечает он только привязанному чату).
// Токена в этом файле нет — только чат (id и подпись), поэтому его не страшно
// держать в репозитории.
export function bindingTarget(seed) {
  if (!seed || typeof seed !== 'object') return null;
  const source = seed.target && typeof seed.target === 'object' ? seed.target : seed;
  const id = Number(source.id);
  if (!Number.isFinite(id) || id === 0) return null;
  return {
    kind: source.kind === 'chat' ? 'chat' : 'user',
    id,
    title: String(source.title || '').slice(0, 120),
    username: String(source.username || '').slice(0, 64),
  };
}

// Восстанавливает привязку, только если файла настроек ещё нет: если он есть
// (в том числе после «Отвязать» на странице), ничего не трогаем. Порядок
// в server.mjs — сначала seed, потом токен из окружения: applyEnvToken
// дописывает токен в уже готовый файл и привязку не сбрасывает.
export function applyBindingSeed({ load, save, seed, now = () => Date.now() } = {}) {
  const target = bindingTarget(seed);
  if (!target) return { applied: false, target: null, reason: 'нет binding.json' };
  const raw = typeof load === 'function' ? load() : null;
  if (raw && typeof raw === 'object') {
    return { applied: false, target, reason: 'настройки уже есть — seed не нужен' };
  }
  const next = {
    token: '',
    bot: null,
    target,
    proxy: '',
    enabled: true,
    updatedAt: new Date(now()).toISOString(),
  };
  if (typeof save === 'function') save(next);
  return { applied: true, target, reason: 'настройки созданы из binding.json' };
}
// Приводит data/telegram.json к виду «токен из окружения + сохранённая привязка».
// Возвращает { applied, token, resetTarget }: applied — файл переписан.
// Если пришёл другой токен (значит, сменили бота), прежний чат к нему не
// относится — сбрасываем привязку, как это делает кнопка «Подключить» на странице.
export function applyEnvToken({ load, save, env = process.env, now = () => Date.now() } = {}) {
  const token = tokenFromEnv(env);
  if (!token) return { applied: false, token: '', resetTarget: false };

  const cfg = (typeof load === 'function' ? load() : null) || {};
  if (cfg.token === token) {
    // Токен тот же: привязку не трогаем, только починим отсутствующий флаг.
    if (cfg.enabled === undefined) {
      const next = { ...cfg, enabled: true };
      if (typeof save === 'function') save(next);
    }
    return { applied: false, token, resetTarget: false };
  }

  const resetTarget = !!cfg.token;
  // Значения по умолчанию — как у пустого конфига в alerts.mjs.
  const next = { bot: null, target: null, proxy: '', enabled: true, ...cfg, token };
  if (resetTarget) {
    next.target = null;
    next.bot = null;
    next.enabled = false;
  }
  if (next.enabled === undefined) next.enabled = true;
  next.updatedAt = new Date(now()).toISOString();
  if (typeof save === 'function') save(next);
  return { applied: true, token, resetTarget };
}
