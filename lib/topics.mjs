// Темы поиска и запросы к ЕИС.
//
// Приложение больше не ищет по одному ключевому слову: по умолчанию оно
// сканирует три темы — дороги, благоустройство территорий и зимнее содержание.
// У каждой темы свои запросы к ЕИС и свои правила отбора (lib/relevance.mjs).
//
// /key по-прежнему умеет искать только по своему запросу: тогда темы
// выключаются, и работают старые правила (для дорожного запроса — дорожный
// фильтр, для «щебня» — без фильтра). Вернуть три темы — команда /topics.

import { isRoadTopic, isImprovementTopic, isWinterTopic } from './relevance.mjs';

// Запросы подобраны по живой выдаче ЕИС (14.12.2026):
//  • «ремонт автомобильных дорог» — 599 открытых закупок, как и раньше;
//  • «благоустройство» — 4300+, поэтому листаем не все страницы, а свежие
//    (см. MAX_PAGES_PER_QUERY в refresh.mjs); «озеленение» — 648;
//  • «зимнее содержание» — 614, «уборка снега» — 739, «расчистка снега» — 128.
export const TOPICS = [
  {
    id: 'roads',
    title: 'Дороги',
    queries: ['ремонт автомобильных дорог'],
  },
  {
    id: 'improvement',
    title: 'Благоустройство',
    queries: ['благоустройство', 'озеленение'],
  },
  {
    id: 'winter',
    title: 'Зимнее содержание',
    queries: ['зимнее содержание', 'уборка снега', 'расчистка снега'],
  },
];

// Пункт для закупок, найденных по своему запросу /key, не подходящему ни под
// одну тему (например, «щебень»): без фильтра темы, как раньше.
export const CUSTOM_TOPIC = { id: 'custom', title: 'Свой запрос' };

export const TOPIC_IDS = TOPICS.map(t => t.id);
export const TOPIC_MAP = new Map([...TOPICS, CUSTOM_TOPIC].map(t => [t.id, t]));

export function topicTitle(id) {
  return TOPIC_MAP.get(id)?.title || '';
}

export function isKnownTopic(id) {
  return TOPIC_MAP.has(id);
}

// Тема, к которой относится поисковый запрос (для /key). Порядок важен:
// «зимнее содержание автомобильных дорог» — это зимняя тема, а «ремонт
// тротуаров» — дорожная (как и раньше).
export function topicForQuery(query) {
  const q = String(query || '');
  if (isWinterTopic(q)) return 'winter';
  if (isRoadTopic(q)) return 'roads';
  if (isImprovementTopic(q)) return 'improvement';
  return null;
}

export function topicQueries(ids = TOPIC_IDS) {
  const wanted = new Set(ids);
  const out = [];
  for (const t of TOPICS) {
    if (!wanted.has(t.id)) continue;
    for (const query of t.queries) out.push({ topic: t.id, query });
  }
  return out;
}

// Что именно сканировать и как это назвать.
// settings: { mode: 'topics' | 'custom', keyword }
export function resolveSearch(settings = {}) {
  const keyword = String(settings.keyword || '').trim();
  if (settings.mode === 'custom' && keyword) {
    const detected = topicForQuery(keyword);
    const topic = detected || 'custom';
    return {
      mode: 'custom',
      label: keyword,
      searchKey: 'custom:' + keyword,
      customQuery: keyword,
      detectedTopic: detected,
      topics: [topic],
      queries: [{ topic, query: keyword }],
    };
  }
  return {
    mode: 'topics',
    label: TOPICS.map(t => t.title).join(', '),
    searchKey: 'topics',
    customQuery: '',
    detectedTopic: null,
    topics: [...TOPIC_IDS],
    queries: topicQueries(),
  };
}
