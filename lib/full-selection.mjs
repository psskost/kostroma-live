// Полный ИИ-отбор: объективные рамки, которые остаются в коде, и подготовка
// карточки к показу. Смысловые решения (наша / не наша / проверить) принимает
// DeepSeek; здесь только:
//   • зимнее содержание — строго город Кострома (требование пользователя);
//   • если модель не вернула темы, берём поисковые темы (но не зиму вне города);
//   • если модель сказала «наша», но тема не определена — отправляем в «проверить»;
//   • чистим служебные поля кандидата и проставляем темы/метку города.
import { FULL_TOPIC_IDS } from './ai.mjs';
import { topicTitle } from './topics.mjs';

function topicSet(value) {
  if (!Array.isArray(value)) return [];
  const wanted = new Set(value.map(v => String(v ?? '').trim().toLowerCase()));
  return FULL_TOPIC_IDS.filter(id => wanted.has(id));
}

function clampConfidence(value) {
  let n = Number(value);
  if (!Number.isFinite(n)) n = 0.5;
  if (n > 1 && n <= 100) n /= 100;
  return Math.max(0, Math.min(1, n));
}

// Вызывается для каждого ответа модели в полном режиме до записи в кэш.
// item — кандидат с полями sourceTopics (id тем, по которым его нашли) и
// cityConfirmed (подтверждён ли город Кострома).
export function adjustFullAiResult(item, result = {}) {
  const source = topicSet(item && item.sourceTopics);
  const cityOk = !!(item && item.cityConfirmed === true);
  const relevant = result.relevant === true;
  const confidence = clampConfidence(result.confidence);
  const rawReason = String(result.reason == null ? '' : result.reason).replace(/\s+/g, ' ').trim();
  let topics = topicSet(result.topics);

  // Модель не прислала темы, но считает закупку нашей — пробуем поисковые.
  if (!topics.length && relevant && source.length) {
    topics = source.filter(t => t !== 'winter' || cityOk);
  }

  // Зимнее содержание вне города Костромы — не наша тема.
  if (topics.includes('winter') && !cityOk) {
    topics = topics.filter(t => t !== 'winter');
    if (!topics.length && relevant) {
      return {
        relevant: false,
        confidence: Math.max(confidence, 0.9),
        reason: 'Зимнее содержание — только г. Кострома',
        topics: [],
      };
    }
  }

  // Закупка, которая осталась только «зимней» по поисковым темам вне Костромы,
  // не должна проходить как наша, даже если модель не назвала тему.
  if (relevant && !topics.length && source.length && source.every(t => t === 'winter') && !cityOk) {
    return {
      relevant: false,
      confidence: Math.max(confidence, 0.9),
      reason: 'Зимнее содержание — только г. Кострома',
      topics: [],
    };
  }

  // Наша без темы — недостаточно уверенно: пусть человек проверит.
  if (relevant && !topics.length) {
    return {
      relevant: true,
      confidence: Math.min(confidence, 0.6),
      reason: rawReason || 'ИИ не указал тему — проверить',
      topics: [],
    };
  }

  // Не наша — темы не показываем, чтобы не путать карточку.
  if (!relevant) topics = [];

  return {
    relevant,
    confidence,
    reason: rawReason,
    topics,
  };
}

// Приводит карточку к тому виду, который уходит в снимок и Telegram.
// fallbackSource=true используется для непроверенных (pending) закупок:
// им показываем поисковые темы, по которым они попали в кандидаты.
export function finalizeFullSelectionItem(item, { fallbackSource = false } = {}) {
  if (!item || typeof item !== 'object') return item;
  let topics = topicSet(item.ai && item.ai.topics);
  if (!topics.length && fallbackSource) {
    topics = topicSet(item.sourceTopics);
    if (item.cityConfirmed !== true) topics = topics.filter(t => t !== 'winter');
  }
  item.topics = topics;
  item.topicTitles = topics.map(topicTitle).filter(Boolean);
  if (topics.includes('winter') && item.cityConfirmed === true) item.cityTitle = 'г. Кострома';
  else delete item.cityTitle;
  // Служебные поля нужны были только ИИ и проверке; в снимок их не тащим.
  delete item.sourceTopics;
  delete item.sourceTopicTitles;
  delete item.cityConfirmed;
  delete item.cityVia;
  return item;
}
