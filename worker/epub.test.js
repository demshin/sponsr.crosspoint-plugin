import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import { buildEpub } from './epub.js';
import { imageInfo } from './images.js';

const KiB = 1024;
const basePost = {
  identifier: 'urn:sponsr:post:456',
  title: 'Итоги дня',
  creator: 'Автор',
  project: 'СНМИ',
  date: new Date('2026-12-16T21:30:00Z'),
  baseUrl: 'https://sponsr.ru/',
};

function build(html, extra = {}, options) {
  return buildEpub({ ...basePost, ...extra, html }, options);
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xEDB88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(bytes) {
  let value = 0xFFFFFFFF;
  for (const byte of bytes) value = crcTable[(value ^ byte) & 255] ^ (value >>> 8);
  return (value ^ 0xFFFFFFFF) >>> 0;
}

function pngChunk(type, data) {
  const bytes = new Uint8Array(12 + data.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, data.length);
  bytes.set(new TextEncoder().encode(type), 4);
  bytes.set(data, 8);
  view.setUint32(8 + data.length, crc32(bytes.subarray(4, 8 + data.length)));
  return bytes;
}

// Structurally complete PNG: signature, IHDR, one IDAT padded to `size`, IEND,
// with real chunk CRCs. Pixel data is filler: the bridge never decodes it.
function png(width = 2, height = 2, size = 64) {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8;
  const parts = [Uint8Array.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), pngChunk('IHDR', header),
    pngChunk('IDAT', new Uint8Array(size - 57)), pngChunk('IEND', new Uint8Array(0))];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  assert.equal(offset, size);
  return bytes;
}

// Structurally complete baseline JPEG: SOI, APP0, SOF0, SOS header, scan bytes
// with a stuffed 0xFF, EOI.
function jpeg(width = 3, height = 2) {
  return Uint8Array.from([
    0xFF, 0xD8,
    0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xFF, 0xC0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xFF, 0xDA, 0x00, 0x0C, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3F, 0x00,
    0x12, 0xFF, 0x00, 0x34,
    0xFF, 0xD9,
  ]);
}

const image = (bytes, type = 'image/png', headers = {}) => () => new Response(bytes, {
  status: 200,
  headers: { 'content-type': type, ...headers },
});

// Every request must hit a declared route; anything else fails the image, not the test run.
function mockFetch(t, routes = {}) {
  return t.mock.method(globalThis, 'fetch', async (input, init) => {
    const route = routes[String(input)];
    if (!route) throw new Error('unexpected request');
    return route(init);
  });
}

const requested = (fetch) => fetch.mock.calls.map((call) => String(call.arguments[0]));

function open(bytes) {
  assert.ok(bytes instanceof Uint8Array);
  const files = unzipSync(bytes);
  return { files, text: (name) => strFromU8(files[name]) };
}

// Reads local headers in order: name -> compression method (0 = stored).
function zipMethods(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const methods = new Map();
  let offset = 0;
  while (offset + 30 <= bytes.length && view.getUint32(offset, true) === 0x04034b50) {
    const nameLength = view.getUint16(offset + 26, true);
    const name = strFromU8(bytes.subarray(offset + 30, offset + 30 + nameLength));
    methods.set(name, view.getUint16(offset + 8, true));
    offset += 30 + nameLength + view.getUint16(offset + 28, true) + view.getUint32(offset + 18, true);
  }
  return methods;
}

test('a text post gets the header, metadata and a stored EPUB 3 container without extra links', async (t) => {
  const fetch = mockFetch(t);
  const bytes = await build('<p>Текст &amp; <b>жирный</b></p><p><a href="/news">Источник</a></p>',
    { title: 'Итоги <дня> & "ночи"' });
  assert.equal(fetch.mock.callCount(), 0);

  const methods = zipMethods(bytes);
  assert.equal([...methods.keys()][0], 'mimetype');
  assert.ok([...methods.values()].every((method) => method === 0));
  const { text } = open(bytes);
  assert.equal(text('mimetype'), 'application/epub+zip');
  assert.match(text('META-INF/container.xml'), /full-path="EPUB\/package.opf"/);

  const opf = text('EPUB/package.opf');
  assert.match(opf, /<package xmlns="http:\/\/www.idpf.org\/2007\/opf" version="3.0"/);
  assert.match(opf, /<dc:identifier id="id">urn:sponsr:post:456<\/dc:identifier>/);
  assert.match(opf, /<dc:title>Итоги &lt;дня&gt; &amp; &quot;ночи&quot;<\/dc:title>/);
  assert.match(opf, /<dc:creator>Автор<\/dc:creator>/);
  assert.match(opf, /<dc:date>2026-12-16T21:30:00Z<\/dc:date>/);
  assert.match(opf, /<meta property="dcterms:modified">\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ<\/meta>/);
  assert.match(opf, /properties="nav"/);
  assert.doesNotMatch(opf, /image\//);

  const post = text('EPUB/post.xhtml');
  // The date is printed in UTC, the same day as in the file name.
  assert.match(post, /<body><h1>Итоги &lt;дня&gt; &amp; &quot;ночи&quot;<\/h1><p>СНМИ · 16 декабря 2026<\/p><p>Текст &amp; <b>жирный<\/b><\/p>/);
  assert.deepEqual(post.match(/href="[^"]*"/g), ['href="https://sponsr.ru/news"']);
  assert.match(text('EPUB/nav.xhtml'), /<h1>Содержание<\/h1>/);
});

test('missing project, date, creator and title are omitted or replaced by dictionary labels', async (t) => {
  mockFetch(t);
  const { text } = open(await build('<p>Текст</p>', { title: '  ', creator: '', project: undefined, date: null }));
  const opf = text('EPUB/package.opf');
  assert.match(opf, /<dc:title>Без названия<\/dc:title>/);
  assert.doesNotMatch(opf, /dc:creator|dc:date/);
  assert.match(text('EPUB/post.xhtml'), /<body><h1>Без названия<\/h1><p>Текст<\/p>/);

  const dated = open(await build('<p>Текст</p>', { project: '', date: new Date('2026-01-05T00:00:00Z') }));
  assert.match(dated.text('EPUB/post.xhtml'), /<h1>Итоги дня<\/h1><p>5 января 2026<\/p>/);
  const projectOnly = open(await build('<p>Текст</p>', { creator: '', date: new Date('invalid') }));
  assert.match(projectOnly.text('EPUB/post.xhtml'), /<h1>Итоги дня<\/h1><p>СНМИ<\/p><p>Текст/);
  assert.match(projectOnly.text('EPUB/package.opf'), /<dc:creator>СНМИ<\/dc:creator>/);
});

test('posts without text resolve to null before any image request', async (t) => {
  const fetch = mockFetch(t, { 'https://sponsr.ru/upload/a.png': image(png()) });
  for (const html of ['', '   ', '<p> &nbsp; </p>', '<img src="/upload/a.png" alt="Подпись">',
    '<script>text()</script><style>p{}</style><!-- comment --><noscript>текст</noscript>']) {
    assert.equal(await build(html), null, html);
  }
  assert.equal(await buildEpub({ ...basePost, html: undefined }), null);
  assert.equal(fetch.mock.callCount(), 0);
});

test('trusted PNG and JPEG are embedded byte for byte from relative and absolute URLs', async (t) => {
  const a = png(640, 480, 300);
  const b = jpeg(800, 600);
  const c = jpeg(10, 20);
  const d = png(1, 1);
  const fetch = mockFetch(t, {
    'https://sponsr.ru/upload/a.png': image(a, 'image/png; charset=binary'),
    'https://sponsr.ru/upload/b.jpg': image(b, 'image/jpeg'),
    'https://media.sponsr.ru/c.jpg': image(c, 'application/octet-stream'),
    'https://www.sponsr.ru/d.png': image(d, ''),
  });
  const bytes = await build('<p>Начало</p><img src="/upload/a.png" alt="График &quot;1&quot;">'
    + '<p><img src="upload/b.jpg"></p><figure><img src="//media.sponsr.ru/c.jpg#frag"><figcaption>Подпись</figcaption></figure>'
    + '<img src="https://sponsr.ru/upload/a.png#again" alt="Снова">'
    + '<a href="https://example.com/"><img src="https://www.sponsr.ru/d.png"></a>');

  assert.deepEqual(requested(fetch), ['https://sponsr.ru/upload/a.png', 'https://sponsr.ru/upload/b.jpg',
    'https://media.sponsr.ru/c.jpg', 'https://www.sponsr.ru/d.png']);
  for (const call of fetch.mock.calls) {
    const init = call.arguments[1];
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, undefined);
    assert.deepEqual(Object.keys(init.headers), ['Accept']);
    assert.ok(init.signal instanceof AbortSignal);
  }

  const { files, text } = open(bytes);
  assert.deepEqual(files['EPUB/images/1.png'], a);
  assert.deepEqual(files['EPUB/images/2.jpg'], b);
  assert.deepEqual(files['EPUB/images/3.jpg'], c);
  assert.deepEqual(files['EPUB/images/4.png'], d);
  const methods = zipMethods(bytes);
  for (const name of ['EPUB/images/1.png', 'EPUB/images/2.jpg', 'EPUB/images/3.jpg', 'EPUB/images/4.png']) {
    assert.equal(methods.get(name), 0, name);
  }
  const opf = text('EPUB/package.opf');
  assert.match(opf, /<item id="image1" href="images\/1.png" media-type="image\/png" \/>/);
  assert.match(opf, /<item id="image2" href="images\/2.jpg" media-type="image\/jpeg" \/>/);
  assert.match(opf, /<item id="image4" href="images\/4.png" media-type="image\/png" \/>/);
  assert.match(opf, /<spine><itemref idref="post" \/><\/spine>/);

  const post = text('EPUB/post.xhtml');
  assert.match(post, /<img src="images\/1.png" alt="График &quot;1&quot;" \/>/);
  assert.match(post, /<img src="images\/1.png" alt="Снова" \/>/);
  assert.match(post, /<p><img src="images\/2.jpg" alt="" \/><\/p>/);
  assert.match(post, /<figure><img src="images\/3.jpg" alt="" \/><figcaption>Подпись<\/figcaption><\/figure>/);
  assert.match(post, /<a href="https:\/\/example.com\/"><img src="images\/4.png" alt="" \/><\/a>/);
  assert.doesNotMatch(post, /sponsr\.ru/);
});

test('untrusted, insecure and unusual image URLs are never requested and keep a safe fallback', async (t) => {
  const fetch = mockFetch(t);
  const sources = ['https://evil.example/x.png', 'http://sponsr.ru/upload/x.png', 'https://sponsr.ru:8443/x.png',
    'https://sponsr.ru.evil.example/x.png', 'https://cdn.sponsr.ru/x.png', 'data:image/png;base64,AAAA',
    'javascript:alert(1)', 'https://user:secret@sponsr.ru/x.png', 'ftp://sponsr.ru/x.png'];
  const bytes = await build('<p>Текст</p>' + sources.map((src) => '<img src="' + src + '">').join(''));
  assert.equal(fetch.mock.callCount(), 0);

  const { files, text } = open(bytes);
  assert.equal(Object.keys(files).some((name) => name.startsWith('EPUB/images/')), false);
  const post = text('EPUB/post.xhtml');
  for (const href of sources.slice(0, 5)) {
    assert.ok(post.includes('<a href="' + href + '">Изображение</a>'), href);
  }
  assert.doesNotMatch(post, /data:|javascript:|secret|ftp:|<img/);
  assert.match(post, /<p>Текст<\/p>/);
});

test('redirects, error statuses, non-images and unsuitable images fall back to links', async (t) => {
  const fetch = mockFetch(t, {
    'https://sponsr.ru/r.png': () => new Response(null, { status: 302, headers: { location: 'https://evil.example/r.png' } }),
    'https://sponsr.ru/e.png': () => new Response('missing', { status: 404 }),
    'https://sponsr.ru/h.png': image(new TextEncoder().encode('<html>login</html>'), 'text/html'),
    'https://sponsr.ru/g.png': image(new TextEncoder().encode('GIF89a\x01\x00\x01\x00'), 'image/gif'),
    'https://sponsr.ru/big.png': image(png(5000, 10)),
    'https://sponsr.ru/ok.jpg': image(jpeg()),
  });
  const html = '<p>Текст</p>' + ['r.png', 'e.png', 'h.png', 'g.png', 'big.png', 'ok.jpg']
    .map((name) => '<img src="/' + name + '" alt="' + name + '">').join('');
  const { files, text } = open(await build(html));

  assert.equal(fetch.mock.callCount(), 6);
  assert.ok(!requested(fetch).some((href) => href.includes('evil.example')));
  assert.deepEqual(Object.keys(files).filter((name) => name.startsWith('EPUB/images/')), ['EPUB/images/1.jpg']);
  const post = text('EPUB/post.xhtml');
  for (const name of ['r.png', 'e.png', 'h.png', 'g.png', 'big.png']) {
    assert.ok(post.includes('<a href="https://sponsr.ru/' + name + '">' + name + '</a>'), name);
  }
  assert.match(post, /<img src="images\/1.jpg" alt="ok.jpg" \/>/);
  assert.match(post, /<p>Текст<\/p>/);
});

test('image bodies are capped while streaming, not by trusting Content-Length', async (t) => {
  const chunk = new Uint8Array(64 * KiB);
  // An endless body that counts pulls and records whether the reader cancelled it.
  const endless = (first) => {
    const state = { pulls: 0, cancelled: false };
    state.stream = new ReadableStream({
      pull(controller) { state.pulls += 1; controller.enqueue(state.pulls === 1 ? first : chunk); },
      cancel() { state.cancelled = true; },
    });
    return state;
  };
  const declared = endless(png(2, 2, 64));
  const repeated = endless(png(2, 2, 64));
  const streamed = endless(png(2, 2, chunk.length));
  const fetch = mockFetch(t, {
    'https://sponsr.ru/declared.png': () => new Response(declared.stream,
      { headers: { 'content-type': 'image/png', 'content-length': String(600 * KiB) } }),
    // Duplicate headers are merged into "N, N", which is not a plain number.
    'https://sponsr.ru/repeated.png': () => new Response(repeated.stream, { headers: [['content-type', 'image/png'],
      ['content-length', String(600 * KiB)], ['content-length', String(600 * KiB)]] }),
    'https://sponsr.ru/endless.png': () => new Response(streamed.stream, { headers: { 'content-type': 'image/png' } }),
    'https://sponsr.ru/ok.png': image(png()),
  });
  const { files, text } = open(await build('<p>Текст</p><img src="/declared.png"><img src="/repeated.png">'
    + '<img src="/endless.png"><img src="/ok.png">'));

  assert.equal(fetch.mock.callCount(), 4);
  // Oversized Content-Length: the body is cancelled before the reader asks for data.
  for (const [name, state] of [['declared', declared], ['repeated', repeated]]) {
    assert.ok(state.pulls <= 1, name + ' pulled ' + state.pulls);
    assert.equal(state.cancelled, true, name);
  }
  // 512 KiB is 8 chunks; one more trips the cap, plus the stream's read-ahead.
  assert.ok(streamed.pulls <= 12, 'pulled ' + streamed.pulls + ' chunks of 64 KiB');
  assert.equal(streamed.cancelled, true);
  assert.deepEqual(Object.keys(files).filter((name) => name.startsWith('EPUB/images/')), ['EPUB/images/1.png']);
  const post = text('EPUB/post.xhtml');
  for (const name of ['declared', 'repeated', 'endless']) {
    assert.ok(post.includes('<a href="https://sponsr.ru/' + name + '.png">Изображение</a>'), name);
  }
  assert.match(post, /<img src="images\/1.png" alt="" \/>/);
});

test('cut PNG and JPEG downloads fall back to links, complete ones are embedded', async (t) => {
  const whole = png(4, 3, 96);
  const photo = jpeg(5, 4);
  const fetch = mockFetch(t, {
    'https://sponsr.ru/head.png': image(whole.subarray(0, 24)),
    'https://sponsr.ru/noend.png': image(whole.subarray(0, whole.length - 12)),
    'https://sponsr.ru/noeoi.jpg': image(photo.subarray(0, photo.length - 2), 'image/jpeg'),
    'https://sponsr.ru/whole.png': image(whole),
    'https://sponsr.ru/photo.jpg': image(photo, 'image/jpeg'),
  });
  const names = ['head.png', 'noend.png', 'noeoi.jpg', 'whole.png', 'photo.jpg'];
  const { files, text } = open(await build('<p>Текст</p>' + names.map((name) => '<img src="/' + name + '">').join('')));

  assert.equal(fetch.mock.callCount(), 5);
  assert.deepEqual(Object.keys(files).filter((name) => name.startsWith('EPUB/images/')),
    ['EPUB/images/1.png', 'EPUB/images/2.jpg']);
  const post = text('EPUB/post.xhtml');
  for (const name of names.slice(0, 3)) {
    assert.ok(post.includes('<a href="https://sponsr.ru/' + name + '">Изображение</a>'), name);
  }
});

test('fallback links keep the fragment, requests and deduplication ignore it', async (t) => {
  const fetch = mockFetch(t, {
    'https://sponsr.ru/missing.png': () => new Response('missing', { status: 404 }),
    'https://sponsr.ru/ok.png': image(png()),
  });
  const { text } = open(await build('<p>Текст</p><img src="/missing.png#part-1"><img src="/missing.png#part-2">'
    + '<img src="/ok.png#a"><img src="/ok.png#b"><img src="https://evil.example/x.png#frag">'));

  assert.deepEqual(requested(fetch), ['https://sponsr.ru/missing.png', 'https://sponsr.ru/ok.png']);
  const post = text('EPUB/post.xhtml');
  assert.ok(post.includes('<a href="https://sponsr.ru/missing.png#part-1">Изображение</a>'));
  assert.ok(post.includes('<a href="https://sponsr.ru/missing.png#part-2">Изображение</a>'));
  assert.ok(post.includes('<a href="https://evil.example/x.png#frag">Изображение</a>'));
  assert.equal(post.match(/<img src="images\/1.png" alt="" \/>/g).length, 2);
});

test('characters forbidden in XML are dropped, the source keeps readable escapes', async (t) => {
  mockFetch(t);
  // Built from code points so this file holds no invisible characters either.
  const [fffe, ffff, lone] = [0xFFFE, 0xFFFF, 0xD800].map((code) => String.fromCharCode(code));
  const { text } = open(await build('<p>а' + fffe + 'б' + ffff + 'в\u0001г 😀</p>',
    { title: 'Итоги' + ffff + lone + ' дня', project: 'СН' + fffe + 'МИ' }));
  const post = text('EPUB/post.xhtml');
  assert.match(post, /<h1>Итоги дня<\/h1><p>СНМИ · 16 декабря 2026<\/p><p>абвг 😀<\/p>/);
  assert.match(text('EPUB/package.opf'), /<dc:title>Итоги дня<\/dc:title>/);

  const invisible = /[\u{FFFE}\u{FFFF}]/u;
  for (const name of ['./epub.js', './images.js', './epub.test.js']) {
    assert.doesNotMatch(readFileSync(new URL(name, import.meta.url), 'utf8'), invisible, name);
  }
});

// GHSA-wp8c-jm64-5g84: parse5 before 8.1.1 threw on this pair and the post could not be downloaded.
test('two lone low surrogates in a row do not break the EPUB', async (t) => {
  mockFetch(t);
  const low = String.fromCharCode(0xDC00);
  const { text } = open(await build('<p>а' + low + low + 'б</p>'));
  assert.match(text('EPUB/post.xhtml'), /<p>аб<\/p>/);
});

test('no more than six images are requested and the total stays within 2 MiB', async (t) => {
  const routes = {};
  for (let index = 1; index <= 8; index += 1) routes['https://sponsr.ru/' + index + '.png'] = image(png());
  const many = mockFetch(t, routes);
  const html = '<p>Текст</p>' + Object.keys(routes).map((href) => '<img src="' + href + '">').join('');
  const first = open(await build(html));
  assert.equal(many.mock.callCount(), 6);
  assert.equal(Object.keys(first.files).filter((name) => name.startsWith('EPUB/images/')).length, 6);
  assert.match(first.text('EPUB/post.xhtml'), /<a href="https:\/\/sponsr.ru\/7.png">Изображение<\/a><a href="https:\/\/sponsr.ru\/8.png">/);
  many.mock.restore();

  const heavy = {};
  for (let index = 1; index <= 5; index += 1) heavy['https://sponsr.ru/h' + index + '.png'] = image(png(2, 2, 500 * KiB));
  const fetch = mockFetch(t, heavy);
  const second = open(await build('<p>Текст</p>' + Object.keys(heavy).map((href) => '<img src="' + href + '">').join('')));
  assert.equal(fetch.mock.callCount(), 5);
  const embedded = Object.keys(second.files).filter((name) => name.startsWith('EPUB/images/'));
  assert.equal(embedded.length, 4);
  assert.ok(embedded.reduce((sum, name) => sum + second.files[name].length, 0) <= 2 * 1024 * KiB);
  assert.match(second.text('EPUB/post.xhtml'), /<a href="https:\/\/sponsr.ru\/h5.png">Изображение<\/a>/);
});

test('one shared deadline stops stalled requests and bodies but keeps the article', async (t) => {
  const limits = { timeoutMs: 40 };
  const stalled = mockFetch(t, {
    'https://sponsr.ru/slow.png': () => new Promise(() => {}),
    'https://sponsr.ru/next.png': image(png()),
  });
  let started = Date.now();
  const first = open(await build('<p>Текст</p><img src="/slow.png"><img src="/next.png">', {}, { limits }));
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(requested(stalled), ['https://sponsr.ru/slow.png']);
  assert.match(first.text('EPUB/post.xhtml'), /<p>Текст<\/p><a href="https:\/\/sponsr.ru\/slow.png">Изображение<\/a><a href="https:\/\/sponsr.ru\/next.png">/);
  stalled.mock.restore();

  mockFetch(t, {
    'https://sponsr.ru/drip.png': () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(png(2, 2, 64)); },
      pull() { return new Promise(() => {}); },
    }), { headers: { 'content-type': 'image/png' } }),
  });
  started = Date.now();
  const second = open(await build('<p>Текст</p><img src="/drip.png">', {}, { limits }));
  assert.ok(Date.now() - started < 2000);
  assert.equal(Object.keys(second.files).some((name) => name.startsWith('EPUB/images/')), false);
  assert.match(second.text('EPUB/post.xhtml'), /<a href="https:\/\/sponsr.ru\/drip.png">Изображение<\/a>/);
});

test('a network error on one image keeps the text and the other images', async (t) => {
  mockFetch(t, {
    'https://sponsr.ru/down.png': () => { throw new TypeError('network down'); },
    'https://sponsr.ru/up.png': image(png()),
  });
  const { text } = open(await build('<p>Текст</p><a href="/post"><img src="/down.png" alt="Схема"></a><img src="/up.png">'));
  const post = text('EPUB/post.xhtml');
  // Inside a link the fallback is the caption only: nested links are invalid.
  assert.match(post, /<a href="https:\/\/sponsr.ru\/post">Схема<\/a><img src="images\/1.png" alt="" \/>/);
});

// Every local href must reach an emitted id; ids are unique ASCII and links never nest.
function assertAnchors(post) {
  const ids = [...post.matchAll(/ id="([^"]*)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length, 'duplicate ids: ' + ids);
  for (const id of ids) assert.match(id, /^[A-Za-z][A-Za-z0-9_.-]*$/);
  for (const [, id] of post.matchAll(/href="#([^"]*)"/g)) assert.ok(ids.includes(id), 'dangling #' + id);
  assert.doesNotMatch(post, /<a [^>]*>(?:(?!<\/a>).)*<a /);
  return ids;
}

test('a footnote link stays inside the book and keeps its target id', async (t) => {
  const fetch = mockFetch(t);
  const post = open(await build('<p>Текст<a href="#note">1</a></p><p id="note">Сноска</p>')).text('EPUB/post.xhtml');
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(post.includes('<p>Текст<a href="#note">1</a></p><p id="note">Сноска</p>'));
  assert.doesNotMatch(post, /sponsr\.ru/);
  assert.deepEqual(assertAnchors(post), ['note']);
});

test('backlinks, Cyrillic and percent-encoded fragments and <a name> get ASCII ids', async (t) => {
  mockFetch(t);
  const post = open(await build('<p>Текст<sup id="ref-1"><a href="#сноска-1">1</a></sup> и <a href="#'
    + encodeURIComponent('вторая') + '">2</a></p>'
    + '<ol><li id="сноска-1">Первая <a href="#ref-1">↑</a></li><li><a name="вторая"></a>Вторая</li></ol>'))
    .text('EPUB/post.xhtml');
  assert.ok(post.includes('<p>Текст<sup id="ref-1"><a href="#note-1">1</a></sup> и <a href="#note-2">2</a></p>'));
  assert.ok(post.includes('<ol><li id="note-1">Первая <a href="#ref-1">↑</a></li><li><span id="note-2"></span>Вторая</li></ol>'));
  assert.deepEqual(assertAnchors(post).sort(), ['note-1', 'note-2', 'ref-1']);
});

test('duplicate, unused and unresolved targets: first wins, no stray ids, dead links become text', async (t) => {
  mockFetch(t);
  const post = open(await build('<p id="dup">Первая</p><p id="dup">Вторая</p><p id="note-1">Занято</p>'
    + '<p id="unused">Без ссылок</p><p><a href="#dup">к первой</a> <a href="#нет">нет цели</a> '
    + '<a href="#">пусто</a> <a href="#%E0%A4%A">битая</a> <a href="https://example.com/page#part">внешняя</a> '
    + '<a href="/post#part">своя</a> <a href="#note-1">занято</a> <a href="#цель">к цели</a></p>'
    + '<div id="цель">Цель</div>')).text('EPUB/post.xhtml');
  assert.ok(post.includes('<p id="dup">Первая</p><p>Вторая</p><p id="note-1">Занято</p><p>Без ссылок</p>'));
  // A generated id skips names already taken by kept source ids.
  assert.ok(post.includes('<p><a href="#dup">к первой</a> нет цели пусто битая '
    + '<a href="https://example.com/page#part">внешняя</a> <a href="https://sponsr.ru/post#part">своя</a> '
    + '<a href="#note-1">занято</a> <a href="#note-2">к цели</a></p><div id="note-2">Цель</div>'));
  assert.doesNotMatch(post, /sponsr\.ru\/#/);
  assert.deepEqual(assertAnchors(post), ['dup', 'note-1', 'note-2']);
});

test('targets on links and unknown wrappers work and internal links never nest', async (t) => {
  const fetch = mockFetch(t);
  const post = open(await build('<p><a href="#fig"><img src="https://evil.example/x.png" alt="Рис"></a> '
    + '<a href="#src">к источнику</a></p><section id="fig"><p>Рисунок</p></section>'
    + '<p><a href="https://example.com/" id="src">Источник</a></p>')).text('EPUB/post.xhtml');
  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(post.includes('<p><a href="#fig">Рис</a> <a href="#src">к источнику</a></p>'
    + '<span id="fig"></span><p>Рисунок</p><p><a href="https://example.com/" id="src">Источник</a></p>'));
  assert.deepEqual(assertAnchors(post), ['fig', 'src']);
});

// EPUBCheck RSC-005: a table may hold neither bare text nor a marker span.
test('table caption, colgroup and col survive and carry link targets without spans', async (t) => {
  mockFetch(t);
  const post = open(await build('<p><a href="#cost">данные</a></p><table><caption>Сводка</caption>'
    + '<colgroup id="cost"><col></colgroup><tbody><tr><td>5</td></tr></tbody></table>'
    + '<p><a href="#c2">столбец</a></p><table><col id="c2"><tr><td>6</td></tr></table>'))
    .text('EPUB/post.xhtml');
  assert.ok(post.includes('<p><a href="#cost">данные</a></p><table><caption>Сводка</caption>'
    + '<colgroup id="cost"><col /></colgroup><tbody><tr><td>5</td></tr></tbody></table>'));
  assert.ok(post.includes('<p><a href="#c2">столбец</a></p><table><colgroup><col id="c2" /></colgroup>'
    + '<tbody><tr><td>6</td></tr></tbody></table>'));
  assert.doesNotMatch(post, /<span|<col>|<\/col>/);
  assert.deepEqual(assertAnchors(post), ['cost', 'c2']);
});

test('local links reach embedded images, br and hr; unreached ids are not emitted', async (t) => {
  mockFetch(t, {
    'https://sponsr.ru/g.png': image(png()),
    'https://sponsr.ru/other.jpg': image(jpeg(), 'image/jpeg'),
  });
  const post = open(await build('<p><a href="#graph">к графику</a>, <a href="#line">к строке</a>, '
    + '<a href="#cut">к черте</a></p><img id="graph" src="/g.png" alt="График"><img id="spare" src="/other.jpg">'
    + '<p>Первая<br id="line">вторая<br id="free"></p><hr id="cut"><hr id="loose">')).text('EPUB/post.xhtml');
  assert.ok(post.includes('<p><a href="#graph">к графику</a>, <a href="#line">к строке</a>, '
    + '<a href="#cut">к черте</a></p><img id="graph" src="images/1.png" alt="График" />'
    + '<img src="images/2.jpg" alt="" /><p>Первая<br id="line" />вторая<br /></p><hr id="cut" /><hr />'));
  assert.doesNotMatch(post, /<span/);
  assert.deepEqual(assertAnchors(post), ['graph', 'line', 'cut']);
});

test('an unavailable image keeps its id on the fallback without splitting the outer link', async (t) => {
  const fetch = mockFetch(t, {
    'https://sponsr.ru/missing.png': () => new Response('missing', { status: 404 }),
    'https://sponsr.ru/gone.png': () => new Response('missing', { status: 404 }),
  });
  const post = open(await build('<p>Текст: <a href="#graph">график</a>, <a href="#chart">схема</a>, '
    + '<a href="#pic">рисунок</a></p><p><img id="graph" src="/missing.png" alt="График"></p>'
    + '<p><a href="https://example.com/report"><img id="chart" src="/gone.png" alt="Схема"> и отчёт</a></p>'
    + '<p><img id="pic" src="data:image/png;base64,AAAA"></p>'
    + '<p><a href="https://example.com/"><img id="idle" src="/gone.png#x" alt="Без ссылок"></a></p>'))
    .text('EPUB/post.xhtml');
  assert.deepEqual(requested(fetch), ['https://sponsr.ru/missing.png', 'https://sponsr.ru/gone.png']);
  assert.ok(post.includes('<p><a href="https://sponsr.ru/missing.png" id="graph">График</a></p>'));
  // The outer link stays one element around the caption and the rest of its text.
  assert.ok(post.includes('<p><a href="https://example.com/report"><span id="chart">Схема</span> и отчёт</a></p>'));
  assert.equal(post.match(/<a href="https:\/\/example.com\/report">/g).length, 1);
  assert.ok(post.includes('<p><span id="pic">Изображение</span></p>'));
  // Without a link to it the image inside a link stays bare caption text.
  assert.ok(post.includes('<p><a href="https://example.com/">Без ссылок</a></p>'));
  assert.doesNotMatch(post, /<span>|data:|<img/);
  assert.deepEqual(assertAnchors(post), ['graph', 'chart', 'pic']);
});

test('image sniffing accepts only PNG and JPEG with sane dimensions', () => {
  assert.deepEqual(imageInfo(png(800, 600)), { type: 'image/png', extension: 'png', width: 800, height: 600 });
  assert.deepEqual(imageInfo(jpeg(528, 800)), { type: 'image/jpeg', extension: 'jpg', width: 528, height: 800 });
  assert.equal(imageInfo(png(0, 10)), null);
  assert.equal(imageInfo(png(4097, 10)), null);
  assert.equal(imageInfo(Uint8Array.from([0xFF, 0xD8, 0xFF, 0xD9])), null);
  assert.equal(imageInfo(new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00')), null);
  assert.equal(imageInfo(new Uint8Array(0)), null);
});
