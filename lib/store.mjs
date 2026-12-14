// Хранилище: снимок данных и кэш организаций (JSON на диске, рядом с приложением)
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Папку с данными можно переопределить (нужно для автотестов и второй копии).
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');

function ensureDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}

export function loadJson(name, fallback) {
  try {
    const p = path.join(DATA_DIR, name);
    if (!existsSync(p)) return fallback;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

export function saveJson(name, value) {
  try {
    ensureDir();
    const p = path.join(DATA_DIR, name);
    writeFileSync(p, JSON.stringify(value, null, 1), 'utf8');
    return true;
  } catch (e) {
    console.error('[store] не удалось сохранить', name, e.message);
    return false;
  }
}

export const loadSnapshot = () => loadJson('snapshot.json', null);
export const saveSnapshot = snap => saveJson('snapshot.json', snap);
export const loadOrgCache = () => loadJson('orgs.json', {});
export const saveOrgCache = cache => saveJson('orgs.json', cache);

// Журнал отсева: по нему видно, что и почему не попало в список, и не «уплыл» ли
// фильтр после правок. Храним последние 100 циклов обновления.
export function appendAuditRun(entry) {
  const history = loadJson('offtopic-history.json', []);
  history.push(entry);
  saveJson('offtopic-history.json', history.slice(-100));
  return history.length;
}

export const loadAuditHistory = () => loadJson('offtopic-history.json', []);
