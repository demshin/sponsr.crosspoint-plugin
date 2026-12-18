// Pure catalog helpers: no network access and no secrets, so every rule here is unit-testable.

export const SERVICE = 'sponsr-crosspoint';
export const VERSION = '0.5.3';
export const CAPABILITIES = ['catalog', 'bundle', 'epub', 'images', 'history'];

export const CATALOG_MAX_LISTS = 64;
export const CATALOG_LIST_BYTES = 16 * 1024;
export const FILENAME_BYTES = 100;

const encoder = new TextEncoder();

// Stable keys let the plugin pick its own translation by error code; Russian is the fallback.
const TEXT = {
  en: {
    NEW_POSTS: 'New',
    ALL_POSTS: 'All posts',
    DOWNLOADED_POSTS: 'Downloaded',
    READ_POSTS: 'Read',
    MARK_DOWNLOADED: 'downloaded',
    MARK_READ: 'read',
    PROJECT: 'Project {id}',
    UNTITLED: 'Untitled',
    METHOD_NOT_ALLOWED: 'This request method is not supported here.',
    HISTORY_UNAVAILABLE: 'Reading history is unavailable. Check the D1 binding named DB on the Worker and try again.',
    HISTORY_RETRY: 'Reading history is temporarily unavailable. The reader will retry later.',
    NOT_CONFIGURED: 'Set both BRIDGE_TOKEN and SPONSR_SESSION in the Cloudflare Worker.',
    BAD_KEY: 'Invalid bridge key. Check that the plugin key matches BRIDGE_TOKEN in Cloudflare.',
    BAD_LINK: 'The download link has expired or is invalid. Reopen the feed.',
    NOT_FOUND: 'Route not found.',
    BAD_PAGE: 'Invalid page number or page size.',
    BAD_PROJECT: 'Invalid project ID.',
    SESSION_REJECTED: 'Sponsr rejected the session ({details}). Copy a fresh SESS value and update SPONSR_SESSION in Cloudflare.',
    RATE_LIMITED: 'Sponsr is limiting requests. Try again later.',
    UPSTREAM_ERROR: 'Sponsr did not respond as expected ({details}). Try again later.',
    BAD_RESPONSE: 'Sponsr returned an unexpected response format.',
    NO_ACCESS: 'Your subscription does not include this post.',
    POST_NOT_FOUND: 'Sponsr could not find this post.',
    TRUNCATED_TEXT: 'Sponsr returned only part of the post.',
    EMPTY_POST: 'This post has no text to include in an EPUB.',
    EPUB_FAILED: 'Could not build an EPUB for this post.',
    INTERNAL_ERROR: 'The bridge could not process the request.',
    DETAIL_OFFLINE: 'no connection',
    DETAIL_CHALLENGE: 'Cloudflare challenge',
  },
  ru: {
    NEW_POSTS: 'Новые',
    HISTORY_RETRY: 'История постов временно недоступна. Ридер повторит отправку позже.',
    ALL_POSTS: 'Вся лента',
    DOWNLOADED_POSTS: 'Скачанные',
    READ_POSTS: 'Прочитанные',
    MARK_DOWNLOADED: 'скачано',
    MARK_READ: 'прочитано',
    PROJECT: 'Проект {id}',
    UNTITLED: 'Без заголовка',
    METHOD_NOT_ALLOWED: 'Этот адрес моста не принимает такой запрос.',
    HISTORY_UNAVAILABLE: 'История постов недоступна: проверь привязку D1 с именем DB у Worker и повтори позже.',
    NOT_CONFIGURED: 'Мост не настроен: задай секреты BRIDGE_TOKEN и SPONSR_SESSION в Cloudflare.',
    BAD_KEY: 'Неверный ключ моста. Сверь ключ в настройках плагина с BRIDGE_TOKEN в Cloudflare.',
    BAD_LINK: 'Ссылка на скачивание устарела или недействительна. Открой ленту заново.',
    NOT_FOUND: 'Маршрут не найден.',
    BAD_PAGE: 'Недопустимый номер или размер страницы.',
    BAD_PROJECT: 'Недопустимый идентификатор проекта.',
    SESSION_REJECTED: 'Sponsr отклонил сессию ({details}). Скопируй свежее значение SESS '
      + 'и обнови SPONSR_SESSION в Cloudflare.',
    RATE_LIMITED: 'Sponsr ограничил частоту запросов. Повтори позже.',
    UPSTREAM_ERROR: 'Sponsr не ответил как ожидалось ({details}). Повтори позже.',
    BAD_RESPONSE: 'Sponsr вернул ответ в неожиданном формате.',
    NO_ACCESS: 'У этой подписки нет доступа к материалу.',
    POST_NOT_FOUND: 'Sponsr не нашёл этот материал.',
    TRUNCATED_TEXT: 'Sponsr вернул сокращённый текст поста.',
    EMPTY_POST: 'В посте нет текста для EPUB.',
    EPUB_FAILED: 'Не удалось собрать EPUB из этого поста.',
    INTERNAL_ERROR: 'Мост не смог обработать запрос.',
    DETAIL_OFFLINE: 'нет соединения',
    DETAIL_CHALLENGE: 'проверка Cloudflare',
  },
};

export function text(key, values = {}, language = 'ru') {
  const template = TEXT[language]?.[key] ?? TEXT.ru[key] ?? key;
  return template
    .replace(/\{(\w+)\}/g, (_, name) => String(values[name] ?? ''))
    .replace(/ \(\)/g, '');
}

export function textKeys(language = 'ru') {
  return Object.keys(TEXT[language] ?? {});
}

export function id(value) {
  const string = String(value ?? '');
  return /^[1-9]\d{0,14}$/.test(string) ? string : '';
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…',
};

function decodeEntity(entity, name) {
  if (name[0] !== '#') return NAMED_ENTITIES[name.toLowerCase()] ?? entity;
  const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
  const valid = code > 0 && code <= 0x10FFFF && (code < 0xD800 || code > 0xDFFF);
  return valid ? String.fromCodePoint(code) : entity;
}

// Older Sponsr endpoints return HTML-escaped titles; catalog rows and EPUB metadata need plain text.
export function plainText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value)
    .replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, decodeEntity)
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Expects text that already went through plainText; decoding twice would turn "&amp;lt;" into "<".
export function label(value, fallback, length = 120) {
  const string = typeof value === 'string' ? value.trim() : '';
  return string ? Array.from(string).slice(0, length).join('').trim() : fallback;
}

export function projectSlug(value) {
  if (typeof value !== 'string') return '';
  const match = value.trim()
    .match(/^(?:https?:\/\/(?:www\.)?sponsr\.ru\/|\/)?([a-z0-9_][a-z0-9_-]{0,63})\/?$/i);
  const slug = match?.[1].toLowerCase() ?? '';
  return /^(?:aux|con|nul|prn|com[1-9]|lpt[1-9]|project-\d+)$/.test(slug) ? '' : slug;
}

// Single folder rule for /lists and both catalogs; "project-N" is reserved for projects without a usable URL.
export function projectFolder(projectId, url) {
  return projectSlug(url) || 'project-' + projectId;
}

const MIN_YEAR = 2000;
const MAX_YEAR = 2100;
// Assumption: zone-less timestamps from the legacy Sponsr API are Moscow time (UTC+3, no DST).
const NAIVE_OFFSET_MINUTES = 180;
// Real UTC offsets span -12:00..+14:00; anything wider is a broken value that would shift the file date.
const MAX_OFFSET_MINUTES = 14 * 60;

function checkedDate(date) {
  const time = date.getTime();
  if (!Number.isFinite(time)) return null;
  const year = date.getUTCFullYear();
  return year >= MIN_YEAR && year <= MAX_YEAR ? new Date(time) : null;
}

function fromEpoch(number) {
  if (!Number.isFinite(number) || number <= 0) return null;
  // Seconds stay below 1e11 until the year 5138, milliseconds are above it since 1973.
  return checkedDate(new Date(number < 1e11 ? number * 1000 : number));
}

function fromParts(year, month, day, hour, minute, second, fraction, offsetMinutes) {
  const values = [year, month, day, hour, minute, second].map(Number);
  const milliseconds = Number((fraction ?? '').padEnd(3, '0').slice(0, 3) || 0);
  const utc = Date.UTC(values[0], values[1] - 1, values[2], values[3], values[4], values[5], milliseconds);
  const check = new Date(utc);
  // Date.UTC silently rolls over 31 February; reject such input instead.
  if (check.getUTCFullYear() !== values[0] || check.getUTCMonth() !== values[1] - 1
    || check.getUTCDate() !== values[2] || check.getUTCHours() !== values[3]
    || check.getUTCMinutes() !== values[4] || check.getUTCSeconds() !== values[5]) {
    return null;
  }
  return checkedDate(new Date(utc - offsetMinutes * 60_000));
}

// Returns null for an out-of-range offset, so the caller drops the date instead of guessing.
function zoneOffset(zone) {
  if (!zone || zone.toUpperCase() === 'Z') return 0;
  const match = zone.match(/^([+-])(\d{2}):?(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[2]);
  const minutes = Number(match[3]);
  if (hours > 23 || minutes > 59) return null;
  const total = hours * 60 + minutes;
  if (total > MAX_OFFSET_MINUTES) return null;
  return match[1] === '-' ? -total : total;
}

// Accepts both Sponsr shapes: ISO strings from /api/v2 and unix or "YYYY-MM-DD HH:MM:SS" from older pages.
export function normalizeDate(value) {
  if (value instanceof Date) return checkedDate(value);
  if (typeof value === 'number') return fromEpoch(value);
  if (typeof value !== 'string') return null;
  const string = value.trim();
  if (/^\d{9,13}$/.test(string)) return fromEpoch(Number(string));

  let match = string.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i,
  );
  if (match) {
    const [, year, month, day, hour, minute, second, fraction, zone] = match;
    if (hour === undefined) {
      // A bare calendar day keeps that day in UTC, otherwise the file name would shift by one.
      return zone ? null : fromParts(year, month, day, 0, 0, 0, '', 0);
    }
    const offset = zone ? zoneOffset(zone) : NAIVE_OFFSET_MINUTES;
    if (offset === null) return null;
    return fromParts(year, month, day, hour, minute, second ?? 0, fraction, offset);
  }

  match = string.match(/^(\d{2})\.(\d{2})\.(\d{4})(?:,?\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (match) {
    const [, day, month, year, hour, minute, second] = match;
    if (hour === undefined) return fromParts(year, month, day, 0, 0, 0, '', 0);
    return fromParts(year, month, day, hour, minute, second ?? 0, '', NAIVE_OFFSET_MINUTES);
  }
  return null;
}

function unavailable(value) {
  return value === false || value === 0 || value === '0' || value === 'false';
}

function postHtml(post) {
  if (typeof post.text?.text === 'string') return post.text.text;
  if (typeof post.text === 'string') return post.text;
  if (typeof post.post_text === 'string') return post.post_text;
  return '';
}

// Maps both the /api/v2 shape (id, title, date, available) and the legacy one
// (post_id, post_title, post_date, _available) onto a single record.
export function readPost(post, fallbackProjectId = '') {
  if (!post || typeof post !== 'object') return null;
  return {
    postId: id(post.id ?? post.post_id ?? post.text?.post_id),
    projectId: id(post.project_id ?? post.project?.id ?? fallbackProjectId),
    title: plainText(post.title ?? post.post_title),
    projectTitle: plainText(post.project_title ?? post.project?.title),
    projectUrl: post.project_url ?? post.project?.url,
    author: plainText(post.owner?.name ?? post.author?.name),
    date: normalizeDate(post.date ?? post.post_date),
    html: postHtml(post),
    hidden: unavailable(post.available ?? post._available),
    truncated: post.text_truncated === true,
  };
}

function pad(number) {
  return String(number).padStart(2, '0');
}

export function utcDay(date) {
  return date.getUTCFullYear() + '-' + pad(date.getUTCMonth() + 1) + '-' + pad(date.getUTCDate());
}

const MARKS = { downloaded: 'MARK_DOWNLOADED', read: 'MARK_READ' };

// The catalog row uses the same UTC day as the file name, so both always agree.
// The history mark is plain words: the X4 Pro fonts may lack symbol glyphs.
export function catalogAuthor(date, projectTitle, status = '', language = 'ru') {
  const parts = [];
  if (date) parts.push(pad(date.getUTCDate()) + '.' + pad(date.getUTCMonth() + 1));
  if (projectTitle) parts.push(projectTitle);
  if (MARKS[status]) parts.push(text(MARKS[status], {}, language));
  return parts.join(' · ');
}

const VIEWS = {
  new: { statuses: ['new'], marks: false },
  all: { statuses: ['new', 'downloaded', 'read'], marks: true },
  downloaded: { statuses: ['downloaded'], marks: false },
  read: { statuses: ['read'], marks: false },
};

// Service lists page through the whole feed and filter by status; a project list shows only its new posts.
export function catalogView(listId) {
  const view = Object.hasOwn(VIEWS, listId) ? VIEWS[listId] : null;
  if (view) return { project: '', statuses: [...view.statuses], marks: view.marks };
  const project = id(listId);
  return project && project === listId ? { project, statuses: ['new'], marks: false } : null;
}

// Counts UTF-8 length by hand: TextEncoder.encodeInto stops one character early on Node 26,
// so the cut would depend on the runtime.
function utf8Prefix(string, bytes) {
  let used = 0;
  let end = 0;
  for (const char of string) {
    const code = char.codePointAt(0);
    // A lone surrogate is encoded as U+FFFD, three bytes, which the 0x10000 branch already covers.
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (used + size > bytes) break;
    used += size;
    end += char.length;
  }
  return string.slice(0, end);
}

// Name depends only on Sponsr data, never on the UI language, so it stays stable across translations.
// The trailing [postId-copy] is the fallback key when the sidecar metadata moved away with the book,
// so a title may never contain brackets that could imitate it.
export function epubFilename(postId, copy, title, date) {
  if (!Number.isSafeInteger(copy) || copy < 1) throw new TypeError('copy must be a positive integer');
  const prefix = date ? utcDay(date) + ' ' : '';
  const suffix = '[' + postId + '-' + copy + '].epub';
  const safeTitle = (typeof title === 'string' ? title : '')
    .replace(/[^\p{L}\p{M}\p{N} _,!()«»—–-]+/gu, ' ')
    .replace(/ +/g, ' ')
    .trim();
  const budget = FILENAME_BYTES - encoder.encode(prefix + ' ' + suffix).length;
  const name = utf8Prefix(safeTitle, budget).trimEnd();
  return prefix + (name ? name + ' ' : '') + suffix;
}

// CrossPoint a2b0d48 queues every plugin event as one JSON line of at most 512 bytes with its newline
// and silently drops a longer one, so the book.downloaded event would never reach the bridge.
// The fixed part assumes the longest path: a 64-character slug folder and a full 100-byte file name.
const EVENT_LINE_BYTES = 512;
const EVENT_TITLE_BYTES = EVENT_LINE_BYTES - 1 /* newline */ - 1 /* C string terminator, to be safe */
  - encoder.encode(JSON.stringify({
    e: 'book.downloaded', id: 'ffffffff-4294967295', ts: 1797397544,
    // Include the longest collision suffix accepted by the event parser.
    vars: { path: '/sponsr/' + 'a'.repeat(64) + '/' + 'n'.repeat(FILENAME_BYTES) + ' (9999)', title: '', plugin: 'sponsr' },
  })).length;

// Worst case over the escaping styles the firmware might use: \uXXXX for control characters,
// lone surrogates and U+2028/U+2029, two bytes for a quote or a backslash, raw UTF-8 otherwise.
function jsonBytes(char) {
  const code = char.codePointAt(0);
  if (code < 0x20 || code === 0x2028 || code === 0x2029 || (code >= 0xD800 && code <= 0xDFFF)) return 6;
  if (char === '"' || char === '\\') return 2;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
}

// Catalog row title that keeps the event line within the firmware limit; the EPUB keeps the full title.
export function catalogTitle(title, language = 'ru') {
  const string = label(title, text('UNTITLED', {}, language));
  let used = 0;
  let end = 0;
  for (const char of string) {
    used += jsonBytes(char);
    if (used > EVENT_TITLE_BYTES) break;
    end += char.length;
  }
  return string.slice(0, end).trimEnd();
}

export function buildLists(projects, language = 'ru') {
  const t = (key, vars) => text(key, vars, language);
  const head = [{ id: 'new', title: t('NEW_POSTS') }, { id: 'all', title: t('ALL_POSTS') }];
  const tail = [{ id: 'downloaded', title: t('DOWNLOADED_POSTS') }, { id: 'read', title: t('READ_POSTS') }];
  const lists = [...head];
  // Reserve room for the tail lists and the truncation flag, so adding them never pushes the body over the limit.
  const reserve = encoder.encode(',"truncated":true').length;
  let size = encoder.encode(JSON.stringify({ lists: [...head, ...tail] })).length + reserve;
  let truncated = false;
  for (const project of projects) {
    const entry = {
      id: project.id,
      title: label(project.title, t('PROJECT', { id: project.id }), 45),
      folder: project.folder || projectFolder(project.id),
    };
    const entrySize = 1 + encoder.encode(JSON.stringify(entry)).length;
    if (lists.length + tail.length >= CATALOG_MAX_LISTS || size + entrySize > CATALOG_LIST_BYTES) {
      truncated = true;
      break;
    }
    size += entrySize;
    lists.push(entry);
  }
  lists.push(...tail);
  return truncated ? { lists, truncated } : { lists };
}

export function epubInput(post, fallbackProjectTitle, baseUrl, copy) {
  const project = label(post.projectTitle || fallbackProjectTitle, '', 200);
  return {
    identifier: copy === undefined
      ? 'urn:sponsr:post:' + post.postId
      : `urn:sponsr:copy:${post.projectId}:${post.postId}:${copy}`,
    html: post.html,
    title: label(post.title, text('UNTITLED'), 300),
    creator: label(post.author, project || 'Sponsr', 200),
    project,
    date: post.date,
    baseUrl,
  };
}
