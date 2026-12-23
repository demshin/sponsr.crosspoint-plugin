import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  CAPABILITIES, CATALOG_LIST_BYTES, CATALOG_MAX_LISTS, FILENAME_BYTES, VERSION, buildLists, catalogAuthor,
  catalogTitle, catalogView, epubFilename, epubInput, label, normalizeDate, plainText, projectFolder, projectSlug, readPost, text,
  textKeys, utcDay,
} from './catalog.js';

const encoder = new TextEncoder();
const strictDecoder = new TextDecoder('utf-8', { fatal: true });
const bytes = (value) => encoder.encode(value).length;
const iso = (value) => normalizeDate(value)?.toISOString() ?? null;

test('dates from both Sponsr shapes become UTC instants', () => {
  // /api/v2: ISO strings with a zone, fractions and lowercase separators.
  assert.equal(iso('2026-12-16T09:30:00+03:00'), '2026-12-16T06:30:00.000Z');
  assert.equal(iso('2026-12-16T09:30:00.123456789Z'), '2026-12-16T09:30:00.123Z');
  assert.equal(iso('2026-12-16t09:30:00z'), '2026-12-16T09:30:00.000Z');
  assert.equal(iso('2026-12-16T09:30+0300'), '2026-12-16T06:30:00.000Z');
  assert.equal(iso('2026-12-16 09:30:00 +03:00'), '2026-12-16T06:30:00.000Z');
  assert.equal(iso(new Date('2026-12-16T00:00:00Z')), '2026-12-16T00:00:00.000Z');

  // Legacy pages: zone-less Moscow time, Russian day-first format, unix seconds or milliseconds.
  assert.equal(iso('2026-12-16 09:30:00'), '2026-12-16T06:30:00.000Z');
  assert.equal(iso('2026-12-16 01:00:00'), '2026-12-15T22:00:00.000Z');
  assert.equal(iso('16.12.2026, 09:30'), '2026-12-16T06:30:00.000Z');
  assert.equal(iso('16.12.2026 09:30:15'), '2026-12-16T06:30:15.000Z');
  for (const epoch of [1797379200, 1797379200000, '1797379200', '1797379200000']) {
    assert.equal(iso(epoch), '2026-12-16T00:00:00.000Z', String(epoch));
  }

  // A bare calendar day stays on that day.
  assert.equal(iso('2026-12-16'), '2026-12-16T00:00:00.000Z');
  assert.equal(iso('16.12.2026'), '2026-12-16T00:00:00.000Z');
  assert.equal(iso('2028-02-29'), '2028-02-29T00:00:00.000Z');
});

test('zone offsets are range-checked, so a broken zone drops the date instead of shifting it', () => {
  assert.equal(iso('2026-12-16T01:00:00+14:00'), '2026-12-15T11:00:00.000Z');
  assert.equal(iso('2026-12-16T23:30:00-12:00'), '2026-12-17T11:30:00.000Z');
  assert.equal(iso('2026-12-16T01:00:00-00:00'), '2026-12-16T01:00:00.000Z');
  for (const zone of ['+99:00', '+24:00', '+14:01', '-14:30', '+03:60', '+0399', '+03', '+3:00']) {
    assert.equal(iso('2026-12-16T01:00:00' + zone), null, zone);
  }
  // The case from the review: the file must not get 2026-12-11.
  assert.equal(epubFilename('11', 1, 'Статья', normalizeDate('2026-12-16T01:00:00+99:00')), 'Статья [11-1].epub');
});

test('impossible or out-of-range dates are dropped', () => {
  const invalid = [
    '2026-02-29', '2026-02-31 10:00:00', '31.02.2026', '2026-13-01', '2026-12-00',
    '2026-12-16 24:00:00', '2026-12-16 10:60:00', '2026-12-16 10:00:60', '2026-12-16Z',
    '1999-12-31T23:59:59Z', '2101-01-01', '4133980800', 123456789, '123456789',
    0, -5, Number.NaN, Number.POSITIVE_INFINITY, '', '   ', 'вчера', '2026/12/16', '2026-12-16T09',
    null, undefined, true, {}, [], new Date('broken'),
  ];
  for (const value of invalid) assert.equal(normalizeDate(value), null, String(value));
});

test('the catalog row and the file name use the same UTC day', () => {
  const cases = [
    ['2026-12-16T23:59:59.999Z', '2026-12-16', '16.12'],
    ['2026-12-17T00:00:00+03:00', '2026-12-16', '16.12'],
    ['2026-12-31T23:30:00-01:00', '2027-01-01', '01.01'],
    ['2026-01-01 02:00:00', '2025-12-31', '31.12'],
  ];
  for (const [value, day, short] of cases) {
    const date = normalizeDate(value);
    assert.equal(utcDay(date), day, value);
    assert.equal(catalogAuthor(date, 'СНМИ'), short + ' · СНМИ', value);
    assert(epubFilename('1', 1, 'Пост', date).startsWith(day + ' '), value);
  }
  assert.equal(catalogAuthor(null, 'СНМИ'), 'СНМИ');
  assert.equal(catalogAuthor(normalizeDate('2026-12-16'), ''), '16.12');
  assert.equal(catalogAuthor(null, ''), '');
});

test('the second catalog line starts with a compact mark for downloaded and read posts', () => {
  const date = normalizeDate('2026-12-16T12:00:00Z');
  for (const [status, expected] of [
    ['new', ['16.12 · СНМИ', 'СНМИ', '16.12', '']],
    ['downloaded', ['+ 16.12 · СНМИ', '+ СНМИ', '+ 16.12', '+']],
    ['read', ['x 16.12 · СНМИ', 'x СНМИ', 'x 16.12', 'x']],
  ]) {
    assert.deepEqual([
      catalogAuthor(date, 'СНМИ', status),
      catalogAuthor(null, 'СНМИ', status),
      catalogAuthor(date, '', status),
      catalogAuthor(null, '', status),
    ], expected, status);
  }
});

test('file names follow the catalog rules', () => {
  const date = normalizeDate('2026-12-16T12:00:00Z');
  assert.equal(epubFilename('456', 1, 'Итоги дня', date), '2026-12-16 Итоги дня [456-1].epub');
  assert.equal(epubFilename('456', 2, 'Итоги дня', date), '2026-12-16 Итоги дня [456-2].epub');
  assert.equal(epubFilename('457', 1, 'Итоги дня', date), '2026-12-16 Итоги дня [457-1].epub');
  assert.equal(epubFilename('11', 1, 'Статья', null), 'Статья [11-1].epub');
  // Untitled posts get a name from Sponsr data only, never from the UI dictionary.
  for (const title of ['', '   ', '...', '???', null, undefined, 42]) {
    assert.equal(epubFilename('11', 1, title, date), '2026-12-16 [11-1].epub', String(title));
    assert.equal(epubFilename('11', 1, title, null), '[11-1].epub', String(title));
  }
  assert(!epubFilename('11', 1, '', date).includes(text('UNTITLED')));
  // A copy number that is not a positive integer would break the fallback code.
  for (const copy of [0, -1, 1.5, '1', null, undefined]) {
    assert.throws(() => epubFilename('11', copy, 'Статья', date), String(copy));
  }
});

test('file names contain only characters that are safe on FAT and exFAT', () => {
  const date = normalizeDate('2026-12-16T12:00:00Z');
  assert.equal(epubFilename('1', 1, 'a/b\\c:d*e?f"g<h>i|j.k', date), '2026-12-16 a b c d e f g h i j k [1-1].epub');
  assert.equal(epubFilename('1', 1, 'Строка\nвторая\t\u0000конец', date),
    '2026-12-16 Строка вторая конец [1-1].epub');
  assert.equal(epubFilename('1', 1, 'Книга 📚 \uD800 итог', date), '2026-12-16 Книга итог [1-1].epub');
  assert.equal(epubFilename('1', 1, '«Ёлка» — (итоги), 2026! _x_ – a-b', date),
    '2026-12-16 «Ёлка» — (итоги), 2026! _x_ – a-b [1-1].epub');
  // A title that already looks like a copy code cannot fake the trailing code.
  assert.equal(epubFilename('1', 2, 'Итоги [9-9]', date), '2026-12-16 Итоги 9-9 [1-2].epub');
  // Combining marks stay with their letters.
  assert.equal(epubFilename('1', 1, 'Ёлка', null), 'Ёлка [1-1].epub');
  assert.equal(epubFilename('1', 1, 'Ёлка', null), 'Ёлка [1-1].epub');
  for (const title of ['../../etc/passwd', '..', 'CON', 'a'.repeat(300), '.hidden']) {
    const name = epubFilename('1', 1, title, date);
    assert.match(name, /^2026-12-16 [^\/\\:*?"<>|.\[\]]* ?\[1-1\]\.epub$/, title);
    assert.doesNotMatch(name, / {2}/, title);
  }
});

test('long names are cut on whole UTF-8 characters and keep date, copy code and extension', () => {
  const date = normalizeDate('2026-12-16T12:00:00Z');
  const cases = [
    // 2-byte Cyrillic, 3-byte CJK and 4-byte letters outside the BMP, with odd byte budgets.
    ['Ж', '12', 1], ['Ж', '123456789012345', 12], ['漢', '12', 1], ['漢', '1', 3], ['𝐀', '12', 1], ['𝐀', '123', 7],
  ];
  for (const [letter, postId, copy] of cases) {
    for (const withDate of [date, null]) {
      const name = epubFilename(postId, copy, letter.repeat(200), withDate);
      const context = `${letter} ${postId} ${copy} ${Boolean(withDate)}`;
      assert(bytes(name) <= FILENAME_BYTES, context);
      // Any space left must be smaller than one more character.
      assert(bytes(name) > FILENAME_BYTES - bytes(letter), context);
      assert.equal(strictDecoder.decode(encoder.encode(name)), name, context);
      assert(!name.includes('�'), context);
      assert(name.endsWith(` [${postId}-${copy}].epub`), context);
      if (withDate) assert(name.startsWith('2026-12-16 '), context);
      const title = name.replace(/^2026-12-16 /, '').replace(/ \[\d+-\d+\]\.epub$/, '');
      assert.equal(title, letter.repeat(Array.from(title).length), context);
    }
  }
  assert.equal(bytes(epubFilename('123456789012345', 1, 'Ж'.repeat(200), date)), 100);

  // A cut right after a space leaves no double space before the code:
  // 77 bytes of budget with a date, 88 without.
  assert.equal(epubFilename('12', 1, 'Ж'.repeat(38) + ' ' + 'Ж'.repeat(10), date),
    '2026-12-16 ' + 'Ж'.repeat(38) + ' [12-1].epub');
  assert.equal(epubFilename('12', 1, 'Ж'.repeat(43) + ' ' + 'Ж'.repeat(10), null), 'Ж'.repeat(43) + ' [12-1].epub');
});

test('project slugs accept only Sponsr project addresses and never collide with fallback folders', () => {
  const accepted = [
    ['https://sponsr.ru/Marahovsky/', 'marahovsky'],
    ['http://www.sponsr.ru/snmi', 'snmi'],
    ['/snmi/', 'snmi'],
    [' snmi ', 'snmi'],
    ['my_project-2', 'my_project-2'],
    ['a'.repeat(64), 'a'.repeat(64)],
  ];
  for (const [value, slug] of accepted) assert.equal(projectSlug(value), slug, value);
  const rejected = [
    '../outside', '..', '.', '-abc', 'a'.repeat(65), 'https://evil.example/snmi', 'https://sponsr.ru.evil/snmi',
    'sponsr.ru/snmi', 'https://sponsr.ru/snmi/posts', 'snmi/posts', 'снми', 'sn mi', 'sn.mi', '',
    'CON', 'aux', 'nul', 'prn', 'com1', 'LPT9', 'project-5', '/project-12/',
    null, undefined, 42, {},
  ];
  for (const value of rejected) assert.equal(projectSlug(value), '', String(value));

  assert.equal(projectFolder('8', 'https://sponsr.ru/SNMI/'), 'snmi');
  assert.equal(projectFolder('8', undefined), 'project-8');
  assert.equal(projectFolder('8', '../outside'), 'project-8');
  // A slug that looks like another project's fallback folder is rejected, so folders never mix.
  assert.equal(projectFolder('8', '/project-9'), 'project-8');
});

test('both Sponsr post shapes map onto one record', () => {
  const modern = readPost({
    id: 11,
    project: { id: 8, title: 'Проект &amp; Ко', url: '/snmi' },
    title: 'Заголовок',
    owner: { name: 'Автор' },
    date: '2026-12-16T09:30:00Z',
    text: { text: '<p>x</p>' },
    available: true,
  });
  assert.deepEqual({ ...modern, date: modern.date.toISOString() }, {
    postId: '11', projectId: '8', title: 'Заголовок', projectTitle: 'Проект & Ко', projectUrl: '/snmi',
    author: 'Автор', date: '2026-12-16T09:30:00.000Z', html: '<p>x</p>', hidden: false, truncated: false,
  });

  const legacy = readPost({
    post_id: '12', post_title: 'Старый &laquo;пост&raquo;', post_date: '2026-12-16 09:30:00',
    post_text: '<p>y</p>', _available: '0',
  }, '9');
  assert.deepEqual({ ...legacy, date: legacy.date.toISOString() }, {
    postId: '12', projectId: '9', title: 'Старый «пост»', projectTitle: '', projectUrl: undefined,
    author: '', date: '2026-12-16T06:30:00.000Z', html: '<p>y</p>', hidden: true, truncated: false,
  });

  // Flat v2 fields, the post id inside text, and a plain string body.
  const flat = readPost({ text: { post_id: 13, text: '<p>z</p>' }, project_id: 8, project_title: 'СНМИ',
    project_url: '/snmi', author: { name: 'Редакция' }, text_truncated: true });
  assert.equal(flat.postId, '13');
  assert.equal(flat.projectTitle, 'СНМИ');
  assert.equal(flat.projectUrl, '/snmi');
  assert.equal(flat.author, 'Редакция');
  assert.equal(flat.truncated, true);
  assert.equal(readPost({ id: 1, text: '<p>s</p>' }).html, '<p>s</p>');
  assert.equal(readPost({ id: 1 }).html, '');
  assert.equal(readPost({ id: 1, text_truncated: 'true' }).truncated, false);
  // v2 fields win when both shapes are present; an explicit project wins over the fallback.
  assert.equal(readPost({ id: 1, post_id: 2 }).postId, '1');
  assert.equal(readPost({ id: 1, project_id: 8 }, '9').projectId, '8');

  for (const value of [false, 0, '0', 'false']) {
    assert.equal(readPost({ id: 1, available: value }).hidden, true, String(value));
    assert.equal(readPost({ id: 1, _available: value }).hidden, true, String(value));
  }
  for (const value of [true, 1, '1', 'true', null, undefined]) {
    assert.equal(readPost({ id: 1, available: value }).hidden, false, String(value));
  }
  for (const value of [0, -1, '0123', '1.5', 'abc', '1234567890123456', null]) {
    assert.equal(readPost({ id: value, project_id: 8 }).postId, '', String(value));
  }
  for (const value of [null, undefined, 'post', 5]) assert.equal(readPost(value), null);
});

test('plain text and labels decode Sponsr escaping once and cut on whole characters', () => {
  assert.equal(plainText('&amp;lt;b&amp;gt;'), '&lt;b&gt;');
  assert.equal(plainText('&#1046;&#x416;&nbsp;&mdash;'), 'ЖЖ —');
  assert.equal(plainText('&#0; &#xD800; &#x110000; &unknown;'), '&#0; &#xD800; &#x110000; &unknown;');
  assert.equal(plainText(' a\u0000b\t\n c\u0085 '), 'a b c');
  assert.equal(plainText(5), '5');
  assert.equal(plainText(null), '');
  assert.equal(plainText({}), '');

  assert.equal(label('📚'.repeat(50), 'x', 45), '📚'.repeat(45));
  assert.equal(label('  ', 'fallback'), 'fallback');
  assert.equal(label(5, 'fallback'), 'fallback');
  assert.equal(label('a'.repeat(10) + ' b', 'x', 11), 'a'.repeat(10));
});

// CrossPoint a2b0d48 drops a queued event line longer than 512 bytes with its newline.
// The longest Sponsr folder is a 64-character slug and the file name is at most 100 bytes.
const EVENT_LINE_BYTES = 512;
const LONGEST_FOLDER = 'a'.repeat(64);
const eventLine = (title, filename, folder = LONGEST_FOLDER) => JSON.stringify({
  e: 'book.downloaded', id: 'ffffffff-4294967295', ts: 1797397544,
  vars: { path: '/sponsr/' + folder + '/' + filename, title, plugin: 'sponsr' },
}) + '\n';

test('short catalog titles stay as the label shows them, quotes included', () => {
  assert.equal(catalogTitle('Итоги года: «Газпром», "Роснефть" и \\бэкслеш'),
    'Итоги года: «Газпром», "Роснефть" и \\бэкслеш');
  assert.equal(catalogTitle('  '), 'Без заголовка');
  assert.equal(catalogTitle(undefined), 'Без заголовка');
  // ASCII fits the byte budget, so the 120-character label limit stays the upper bound.
  assert.equal(catalogTitle('a'.repeat(200)), 'a'.repeat(120));
  assert.equal(catalogTitle('a'.repeat(200)), label('a'.repeat(200), 'x'));
});

test('long catalog titles are cut to a JSON-escaped UTF-8 budget of 216 bytes', () => {
  // Allow seven more bytes for a collision suffix and one byte for the C string terminator.
  assert.equal(bytes(eventLine('', 'n'.repeat(FILENAME_BYTES))), 288);
  assert.equal(catalogTitle('Ж'.repeat(200)), 'Ж'.repeat(108));
  assert.equal(catalogTitle('漢'.repeat(200)), '漢'.repeat(72));
  assert.equal(catalogTitle('📚'.repeat(200)), '📚'.repeat(54));
  // A quote and a backslash take two bytes once escaped, a lone surrogate takes six as \udXXX.
  assert.equal(catalogTitle('"'.repeat(200)), '"'.repeat(108));
  assert.equal(catalogTitle('\\'.repeat(200)), '\\'.repeat(108));
  assert.equal(catalogTitle('\uD800'.repeat(200)), '\uD800'.repeat(36));
  // A cut right after a space leaves no dangling space: 215 + 1 bytes fit, the next letter does not.
  assert.equal(catalogTitle('a' + 'Ж'.repeat(107) + ' ' + 'Ж'.repeat(20)), 'a' + 'Ж'.repeat(107));
});

test('a downloaded event with the longest folder and file name fits one firmware line', () => {
  const date = normalizeDate('2026-12-16T12:00:00Z');
  const titles = [
    'Почему «Газпром» снова "в плюсе": разбор отчётности — ' + 'Ж'.repeat(150),
    '"Цитата" \\ ' + '中国经济的未来与俄罗斯的关系'.repeat(20),
    '📚🔥 Подборка недели 👨‍👩‍👧 '.repeat(20),
    'Короткий "кавычковый" заголовок ' + '"'.repeat(150),
    'Ёжик и 🦔: '.repeat(30),
  ];
  for (const source of titles) {
    const title = catalogTitle(source);
    const filename = epubFilename('123456789012345', 99, source, date);
    const line = eventLine(title, filename.replace('.epub', ' (9999).epub'));
    assert(bytes(filename) <= FILENAME_BYTES, source);
    assert(bytes(line) <= EVENT_LINE_BYTES - 1, source);
    // The cut keeps whole code points and goes no further than the label.
    const full = label(source, 'x');
    assert(full.startsWith(title), source);
    assert.equal(strictDecoder.decode(encoder.encode(title)), title, source);
    // Nothing more fits: one more code point would exceed the budget unless only spaces were dropped.
    const rest = Array.from(full.slice(title.length).trimStart());
    if (rest.length) {
      const longer = full.slice(0, full.length - full.slice(title.length).trimStart().length) + rest[0];
      assert(bytes(eventLine(longer, 'n'.repeat(FILENAME_BYTES) + ' (9999)')) > EVENT_LINE_BYTES - 1, source);
    }
  }
});

test('EPUB metadata keeps the full title that the catalog row shortens', () => {
  const title = 'Ж'.repeat(300);
  const post = { postId: '11', title, author: '', projectTitle: '', html: '<p>x</p>', date: null };
  assert.equal(epubInput(post, '', '').title, title);
  assert.equal(catalogTitle(title), 'Ж'.repeat(108));
});

const SERVICE_HEAD = [{ id: 'new', title: 'Новые' }, { id: 'all', title: 'Вся лента' }];
const SERVICE_TAIL = [{ id: 'downloaded', title: 'Скачанные' }, { id: 'read', title: 'Прочитанные' }];

test('the subscription index puts new, all, projects, downloaded and read in this order', () => {
  assert.deepEqual(buildLists([]), { lists: [...SERVICE_HEAD, ...SERVICE_TAIL] });
  const { lists } = buildLists([
    { id: '5', title: '', folder: '' },
    { id: '6', title: 'Я'.repeat(60), folder: 'long' },
  ]);
  assert.deepEqual(lists.slice(0, 2), SERVICE_HEAD);
  assert.deepEqual(lists.slice(-2), SERVICE_TAIL);
  const [fallback, long] = lists.slice(2, -2);
  assert.deepEqual(fallback, { id: '5', title: 'Проект 5', folder: 'project-5' });
  assert.equal(long.title, 'Я'.repeat(45));
});

test('the subscription index keeps all service lists within the count and byte limits', () => {
  const projects = (count, title = (index) => 'П' + index) => Array.from({ length: count }, (_, index) => ({
    id: String(index + 1), title: title(index + 1), folder: 'p' + (index + 1),
  }));
  const full = buildLists(projects(CATALOG_MAX_LISTS - 4));
  assert.equal(full.lists.length, CATALOG_MAX_LISTS);
  assert.equal(full.truncated, undefined);
  const over = buildLists(projects(CATALOG_MAX_LISTS - 3));
  assert.equal(over.lists.length, CATALOG_MAX_LISTS);
  assert.equal(over.truncated, true);
  assert.deepEqual(over.lists.slice(-2), SERVICE_TAIL);

  // Long titles hit the byte limit first; the tail lists still fit after the flag.
  const heavy = buildLists(projects(60, () => '📚'.repeat(45)).map(project => ({
    ...project, folder: 'a'.repeat(62) + project.id.padStart(2, '0'),
  })));
  assert(bytes(JSON.stringify(heavy)) <= CATALOG_LIST_BYTES);
  assert.equal(heavy.truncated, true);
  assert.deepEqual(heavy.lists.slice(0, 2), SERVICE_HEAD);
  assert.deepEqual(heavy.lists.slice(-2), SERVICE_TAIL);
});

test('every list id maps onto one Sponsr source and one status filter', () => {
  assert.deepEqual(catalogView('8'), { project: '8', statuses: ['new', 'downloaded', 'read'] });
  assert.deepEqual(catalogView('new'), { project: '', statuses: ['new'] });
  assert.deepEqual(catalogView('all'), { project: '', statuses: ['new', 'downloaded', 'read'] });
  assert.deepEqual(catalogView('downloaded'), { project: '', statuses: ['downloaded'] });
  assert.deepEqual(catalogView('read'), { project: '', statuses: ['read'] });
  for (const value of ['', null, undefined, 'abc', '0', '08', '-1', 'NEW', 'all ', '1234567890123456']) {
    assert.equal(catalogView(value), null, String(value));
  }
});

test('the bridge announces version 0.6.1 with the existing history capability', () => {
  assert.equal(VERSION, '0.6.1');
  assert.deepEqual(CAPABILITIES, ['catalog', 'bundle', 'epub', 'images', 'history']);
});

test('EPUB metadata falls back through author, project and Sponsr', () => {
  const date = normalizeDate('2026-12-16T12:00:00Z');
  const base = { postId: '11', title: '', author: '', projectTitle: '', html: '<p>x</p>', date };
  assert.deepEqual(epubInput(base, '', 'https://sponsr.ru/'), {
    identifier: 'urn:sponsr:post:11', html: '<p>x</p>', title: 'Без заголовка', creator: 'Sponsr',
    project: '', date, baseUrl: 'https://sponsr.ru/',
  });
  assert.equal(epubInput(base, 'Из подписок', '').creator, 'Из подписок');
  assert.equal(epubInput({ ...base, projectTitle: 'СНМИ' }, 'Из подписок', '').project, 'СНМИ');
  assert.equal(epubInput({ ...base, author: 'Автор', projectTitle: 'СНМИ' }, '', '').creator, 'Автор');
  // The post number belongs to the file name only.
  assert.equal(epubInput({ ...base, title: 'Итоги' }, '', '').title, 'Итоги');
  assert.equal(epubInput({ ...base, projectId: '8' }, '', '', '2').identifier, 'urn:sponsr:copy:8:11:2');
  assert.equal(epubInput({ ...base, projectId: '9' }, '', '', '2').identifier, 'urn:sponsr:copy:9:11:2');
});

test('every error code used by the bridge has a Russian text and a stable key', () => {
  const source = readFileSync(new URL('./index.js', import.meta.url), 'utf8');
  const used = new Set([...source.matchAll(/(?:ServiceError|failure)\('([A-Z_]+)'/g)].map(match => match[1]));
  const required = ['NOT_CONFIGURED', 'BAD_KEY', 'SESSION_REJECTED', 'RATE_LIMITED', 'UPSTREAM_ERROR', 'BAD_RESPONSE'];
  for (const code of required) assert(used.has(code), code);
  const keys = new Set(textKeys('ru'));
  for (const code of used) {
    assert(keys.has(code), code + ' has no text');
    const message = text(code);
    assert.match(message, /[А-Яа-яЁё]/, code);
    assert.doesNotMatch(message, /[{}]|\(\)/, code);
  }
  for (const key of keys) assert.match(key, /^[A-Z_]+$/);
});

test('missing translations fall back to Russian and placeholders stay literal', () => {
  assert.deepEqual(textKeys('en').sort(), textKeys('ru').sort());
  for (const key of textKeys('en')) {
    assert.doesNotMatch(text(key, {}, 'en'), /[А-Яа-яЁё]|[{}]|\(\)/, key);
  }
  assert.equal(text('BAD_KEY', {}, 'fr'), text('BAD_KEY'));
  assert.equal(text('NO_SUCH_KEY'), 'NO_SUCH_KEY');
  assert.equal(text('PROJECT', { id: '5' }), 'Проект 5');
  const empty = text('SESSION_REJECTED');
  assert.doesNotMatch(empty, /\{details\}|\(\)/);
  assert.match(text('UPSTREAM_ERROR', { details: 'HTTP 500' }), /\(HTTP 500\)/);
  // A replacement pattern inside a value must not be interpreted.
  assert.match(text('UPSTREAM_ERROR', { details: "$& $1 $'" }), /\(\$& \$1 \$'\)/);
});
