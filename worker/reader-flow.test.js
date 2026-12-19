import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import worker from './index.js';
import { createTestDB } from './test-db.js';

const device = JSON.parse(readFileSync(new URL('../sponsr.crosspoint-plugin/device.json', import.meta.url)));
const origin = 'https://local.example';

// CrossPoint leaves unknown variables intact, including metadata which has
// disappeared from the queued path by the time Wi-Fi comes back.
function expand(template, values) {
  return template.replace(/\{([^{}]+)\}/g, (literal, key) => values[key] ?? literal);
}

// KOSync Binary reads 1 KiB at offset zero, then at offsets 1024 * 4**i (i = 0..10).
function kOSyncBinaryId(bytes) {
  const hash = createHash('md5').update(bytes.subarray(0, 1024));
  for (let offset = 1024; offset < bytes.length && offset <= 1024 * 4 ** 10; offset *= 4) {
    hash.update(bytes.subarray(offset, offset + 1024));
  }
  return hash.digest('hex');
}

test('reader templates can replay offline events after Read moves the book, then download a fresh copy', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-16T12:00:00Z') });
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'test-reader-bridge', SPONSR_SESSION: 'test-reader-session' };
  const config = { 'cfg.worker_url': origin, token: env.BRIDGE_TOKEN };
  const article = { id: 456, project_id: 8, project_title: 'СНМИ', title: 'Итоги дня ' + '月'.repeat(120),
    date: '2026-12-16T10:00:00Z' };
  t.mock.method(globalThis, 'fetch', async input => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, 'https://sponsr.ru');
    if (url.pathname.endsWith('/refresh-token')) return Response.json({ data: { access_token: 'fake' } });
    if (url.pathname.endsWith('/subscribed')) return Response.json({ list: [{ id: 8, title: 'СНМИ', url: '/snmi/' }] });
    if (url.pathname.endsWith('/456')) {
      return Response.json({ list: [{ ...article, text: { text: '<p>Статья</p>'.repeat(400) } }] });
    }
    return Response.json({ list: [article] });
  });

  async function request(template, fields = {}) {
    const values = { ...config, ...fields };
    const headers = new Headers();
    for (const [key, value] of Object.entries(template.headers)) headers.set(key, expand(value, values));
    const response = await worker.fetch(new Request(expand(template.url, values), {
      method: template.method, headers, body: template.body ? expand(template.body, values) : undefined,
    }), env);
    if (!response.ok) assert.fail(response.status + ' ' + await response.text());
    return response;
  }

  async function entries(id) {
    const response = await request(device.browse, { list_id_enc: id, page: 1, limit: device.browse.page_size });
    return (await response.json()).posts.filter(row => row.title);
  }
  async function download(item) {
    const { base, files, subdir } = device.download.bundle;
    const [book, metadata] = item[files];
    assert.equal(metadata, book + '.meta.json');
    const get = name => worker.fetch(new Request(item[base] + encodeURIComponent(name)), env);
    const epub = await get(book);
    assert.equal(epub.status, 200);
    const bytes = Buffer.from(await epub.arrayBuffer());
    assert.equal(bytes.toString('ascii', 0, 2), 'PK');
    const meta = await (await get(metadata)).json();
    const folder = expand(subdir, { url: item[device.browse.fields.url] });
    const path = device.download.dest_dir + '/' + folder + '/' + book;
    const line = JSON.stringify({ e: 'book.downloaded', id: 'ffffffff-4294967295', ts: 1797397544,
      vars: { path, title: item.title, plugin: 'sponsr' } }) + '\n';
    assert.ok(Buffer.byteLength(line) <= 512, 'the reader drops oversized download events');
    return { path, meta, bytes };
  }

  const original = (await entries('new'))[0];
  const projectRow = async () => (await entries('8'))[0];
  assert.equal((await projectRow()).author, '16.12 · СНМИ');
  const first = await download(original);
  assert.equal((await entries('new')).length, 1, 'serving the files cannot confirm SD writes');
  assert.equal((await projectRow()).author, '16.12 · СНМИ');
  const emit = (name, fields) => request(device.events[name].request, fields);
  const saved = { 'event.id': '12345678-1', 'event.path': first.path };
  await emit('book.downloaded', saved);
  assert.equal((await projectRow()).author, '+ 16.12 · СНМИ');
  assert.equal((await entries('downloaded')).length, 1);
  const finished = { 'event.id': '12345678-2', 'event.book': first.path, 'event.end_percent': '100' };
  await emit('reader.exit', finished);
  await emit('book.downloaded', saved);
  assert.equal((await entries('downloaded')).length, 0);
  const reread = await projectRow();
  assert.equal(reread.author, 'x 16.12 · СНМИ');
  assert.equal(reread.id, '8-456');
  assert.equal(reread.title, original.title);
  // Reusing an old row must never put the read copy back at its old path.
  const stale = await worker.fetch(new Request(original.base + encodeURIComponent(original.files[0])), env);
  assert.equal(stale.status, 403);
  assert.equal((await stale.json()).code, 'BAD_LINK');
  const second = await download(reread);
  assert.match(second.path, /^\/sponsr\/snmi\/2026-12-16 Итоги дня 月+ \[456-2\]\.epub$/);
  assert.equal(second.meta.sponsr_copy, '8-456-2');
  const opf = strFromU8(unzipSync(second.bytes)['EPUB/package.opf']);
  assert.ok(opf.includes('<dc:title>' + article.title + '</dc:title>'));
  assert.ok(opf.includes('<dc:creator>СНМИ</dc:creator>'));
  assert.notEqual(first.path, second.path);
  assert.notEqual(first.meta.sponsr_copy, second.meta.sponsr_copy);
  assert.match(first.bytes.toString('utf8', 0, 1024), /urn:sponsr:copy:8:456:1<\/dc:identifier>/);
  assert.match(second.bytes.toString('utf8', 0, 1024), /urn:sponsr:copy:8:456:2<\/dc:identifier>/);
  assert.notEqual(kOSyncBinaryId(first.bytes), kOSyncBinaryId(second.bytes));
  assert.equal((await projectRow()).author, 'x 16.12 · СНМИ', 'an unconfirmed repeat download leaves the post read');
  await emit('book.downloaded', { 'event.id': '12345678-3', 'event.path': second.path,
    'meta.sponsr_copy': second.meta.sponsr_copy });
  assert.equal((await projectRow()).author, '+ 16.12 · СНМИ');
  await emit('reader.exit', { ...finished, 'event.id': '12345678-4', 'meta.sponsr_copy': first.meta.sponsr_copy });
  assert.equal((await projectRow()).author, '+ 16.12 · СНМИ');
  assert.equal((await entries('read')).length, 0);
  assert.equal((await entries('downloaded')).length, 1);
  // Direct sleep queues sleep.enter before the drain. reader.exit arrives later.
  const sleeping = { 'event.book': second.path, 'meta.sponsr_copy': second.meta.sponsr_copy };
  await emit('sleep.enter', { ...sleeping, 'event.id': '12345678-5', 'event.end_percent': '99' });
  assert.equal((await entries('read')).length, 0);
  await emit('sleep.enter', { ...sleeping, 'event.id': '12345678-6', 'event.end_percent': '100' });
  assert.equal((await entries('read')).length, 1);
  const third = await download((await entries('read'))[0]);
  await emit('book.downloaded', { 'event.id': '12345678-7', 'event.path': third.path,
    'meta.sponsr_copy': third.meta.sponsr_copy });
  await emit('reader.exit', { 'event.id': '12345678-8', 'event.book': second.path, 'event.end_percent': '100' });
  assert.equal((await entries('read')).length, 0);
  assert.equal((await entries('downloaded')).length, 1);
});
