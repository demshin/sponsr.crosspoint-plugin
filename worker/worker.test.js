import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { strFromU8, unzipSync } from 'fflate';
import worker from './index.js';
import { createTestDB } from './test-db.js';

// All values below are fake fixtures; none of them is a real key or session.

function requestUrl(input) {
  return input instanceof Request ? input.url : String(input);
}

function send(env, path, token = env.BRIDGE_TOKEN, init = {}) {
  const headers = token === null ? {} : { Authorization: 'Bearer ' + token };
  return worker.fetch(new Request('https://reader.example' + path, { ...init, headers }), env);
}

// The event body the reader posts: four header lines, then the raw queued path.
function eventBody({ id, kind = 'download', percent = kind === 'download' ? '0' : '100',
  meta = '{meta.sponsr_copy}', path = '' }) {
  return [id, kind, percent, meta, path].join('\n');
}

function postEvent(env, fields, token = env.BRIDGE_TOKEN) {
  return send(env, '/events', token, { method: 'POST', body: eventBody(fields) });
}

const SERVICE_HEAD = [{ id: 'new', title: 'Новые' }, { id: 'all', title: 'Вся лента' }];
const SERVICE_TAIL = [{ id: 'downloaded', title: 'Скачанные' }, { id: 'read', title: 'Прочитанные' }];

function withMeta(name) {
  return [name, name + '.meta.json'];
}

function tokenReply(token, cookies = []) {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(JSON.stringify({ data: { access_token: token } }), { headers });
}

function mockSponsr(t, handlers) {
  const calls = { refresh: [], api: [] };
  const mock = t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(requestUrl(input));
    assert.equal(url.origin, 'https://sponsr.ru');
    assert.equal(options.redirect, 'manual');
    if (url.pathname === '/api/v2/auth/refresh-token') {
      calls.refresh.push(options.headers.Cookie);
      return handlers.refresh(options.headers.Cookie, calls.refresh.length);
    }
    assert.equal(options.headers.Cookie, undefined);
    calls.api.push([url.pathname, options.headers.Authorization]);
    return handlers.api(url, options.headers.Authorization);
  });
  calls.mock = mock;
  return calls;
}

function subscriptions() {
  return Response.json({ list: [
    { id: 8, title: 'Аналитика', url: 'https://sponsr.ru/Marahovsky/' },
    { id: 9, title: 'Второй проект', url: '/snmi/' },
  ] });
}

function readEpub(bytes) {
  const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(header.getUint32(0, true), 0x04034b50);
  // OCF: the first entry is an uncompressed "mimetype" without extra fields.
  assert.equal(header.getUint16(8, true), 0);
  assert.equal(header.getUint16(28, true), 0);
  assert.equal(strFromU8(bytes.subarray(30, 38)), 'mimetype');
  const files = unzipSync(bytes);
  assert.equal(strFromU8(files.mimetype), 'application/epub+zip');
  const container = strFromU8(files['META-INF/container.xml']);
  const packagePath = container.match(/full-path="([^"]+)"/)?.[1];
  assert(packagePath && files[packagePath], 'container.xml must point to the package document');
  const documents = Object.keys(files).filter(name => /\.x?html$/.test(name))
    .map(name => strFromU8(files[name])).join('\n');
  return { opf: strFromU8(files[packagePath]), documents };
}

test('CrossPoint can browse the catalog and download a text EPUB through the bridge', async (t) => {
  const env = {
    DB: createTestDB(),
    BRIDGE_TOKEN: 'bridge-test-key-not-a-production-secret',
    SPONSR_SESSION: 'fake-session',
  };
  const pageCalls = [];
  const imageRequests = [];
  let authCalls = 0;
  let subscriptionCalls = 0;
  const article = {
    id: 11,
    project_id: 8,
    title: 'Спрос & предложение',
    project_title: 'Аналитика',
    date: '2026-12-16T09:30:00+03:00',
    text: { text: '<p>Первый <em>абзац</em> &amp; второй <br>🐾.</p>'
      + '<script>bad()</script><a href="javascript:bad()">Опасный URL</a>'
      + '<a href="/news">Источник</a><img src="/image.jpg" alt="График">' },
  };
  let articleResponse = article;
  t.mock.method(globalThis, 'fetch', async (input, options = {}) => {
    const url = new URL(requestUrl(input));
    if (url.pathname === '/image.jpg') {
      // The converter may try the illustration. Record instead of asserting here,
      // because the converter is expected to swallow fetch failures.
      const headers = new Headers(input instanceof Request ? input.headers : options.headers);
      imageRequests.push({
        origin: url.origin,
        redirect: input instanceof Request ? input.redirect : options.redirect,
        authorization: headers.get('Authorization'),
        cookie: headers.get('Cookie'),
      });
      return new Response('missing', { status: 404 });
    }
    assert.equal(url.origin, 'https://sponsr.ru');
    assert.equal(options.redirect, 'manual');
    if (url.pathname === '/api/v2/auth/refresh-token') {
      authCalls += 1;
      assert.deepEqual(options.headers, { Cookie: 'SESS=fake-session', Accept: 'application/json' });
      return Response.json({ data: { access_token: 'test-access-token' } });
    }
    assert.equal(options.headers.Authorization, 'Bearer test-access-token');
    assert.equal(options.headers.Cookie, undefined);
    if (url.pathname.endsWith('/projects/subscribed')) {
      subscriptionCalls += 1;
      return subscriptions();
    }
    if (url.pathname.endsWith('/feed/posts')) {
      return Response.json({ list: [
        { id: 11, project_id: 8, title: 'Статья', project_title: 'Аналитика', date: '2026-12-16T09:30:00+03:00' },
        // Legacy field names, an escaped title and a zone-less Moscow timestamp.
        { post_id: 12, project_id: 9, post_title: 'Ещё &amp; статья', post_date: '2026-12-15 23:30:00' },
        { id: 13, project_id: 12, project_url: '../outside', title: 'Без адреса', date: 1797379200 },
        { id: 14, project_id: 9, title: 'Закрытый пост', available: false },
        { post_id: 15, project_id: 9, post_title: 'Старый закрытый', _available: false },
        { id: 'bad', title: 'Без номера' },
      ] });
    }
    if (url.pathname === '/api/v2/content/posts/') {
      const page = Number(url.searchParams.get('page'));
      const limit = Number(url.searchParams.get('limit'));
      pageCalls.push([page, limit]);
      assert.equal(url.searchParams.get('project_id'), '8');
      return Response.json({ list: Array.from({ length: limit }, (_, index) => ({
        id: 1 + (page - 1) * limit + index,
        project_id: 8,
        title: 'Статья',
        date: '2026-12-16T09:30:00+03:00',
      })) });
    }
    assert.equal(url.pathname, '/api/v2/content/posts/11');
    assert.equal(url.searchParams.get('project_id'), '8');
    assert.equal(url.searchParams.get('text'), 'true');
    return Response.json({ list: [articleResponse] });
  });

  const request = (path, token = env.BRIDGE_TOKEN) => send(env, path, token);
  const code = async (response) => (await response.json()).code;
  const wrongKey = await request('/lists', 'wrong');
  assert.equal(wrongKey.status, 401);
  assert.equal(await code(wrongKey), 'BAD_KEY');
  assert.equal(authCalls, 0);
  assert.deepEqual(await (await request('/lists')).json(), {
    lists: [...SERVICE_HEAD, { id: '8', title: 'Аналитика', folder: 'marahovsky' },
      { id: '9', title: 'Второй проект', folder: 'snmi' }, ...SERVICE_TAIL],
  });

  const feed = await (await request('/posts?project=all&layout=project')).json();
  assert.deepEqual(feed.posts.map(({ base, ...entry }) => entry), [
    { id: '8-11', title: 'Статья', author: '16.12 · Аналитика', folder: 'marahovsky',
      files: withMeta('2026-12-16 Статья [11-1].epub') },
    { id: '9-12', title: 'Ещё & статья', author: '15.12 · Второй проект', folder: 'snmi',
      files: withMeta('2026-12-15 Ещё статья [12-1].epub') },
    { id: '12-13', title: 'Без адреса', author: '16.12', folder: 'project-12',
      files: withMeta('2026-12-16 Без адреса [13-1].epub') },
    {}, {}, {},
  ]);
  assert.match(feed.posts[0].base, /^https:\/\/reader\.example\/epub\/8-11-1\/\d{10}\/[a-f0-9]{64}\/$/);
  // Without a project the reader gets the whole feed.
  assert.deepEqual(await (await request('/posts?layout=project')).json(), feed);

  const first = await (await request('/posts?project=8&page=1&limit=10&layout=project')).json();
  const next = await (await request('/posts?project=8&page=2&limit=10&layout=project')).json();
  assert.equal(first.posts.at(-1).id, '8-10');
  assert.equal(next.posts[0].id, '8-11');
  assert.deepEqual(pageCalls, [[1, 10], [2, 10]]);

  // The same post lands in the same folder under the same name from both lists.
  const part = next.posts[0];
  assert.equal(part.folder, feed.posts[0].folder);
  assert.deepEqual(part.files, feed.posts[0].files);
  assert.equal(part.author, '16.12 · Аналитика');
  const link = new URL(encodeURIComponent(part.files[0]), part.base);
  const download = (url) => worker.fetch(new Request(url), env);
  for (const forged of ['/8-12-1/', '/8-11-2/', '/9-11-1/']) {
    const tampered = await download(link.href.replace('/8-11-1/', forged));
    assert.equal(tampered.status, 403, forged);
    assert.equal(await code(tampered), 'BAD_LINK');
  }
  const expires = Number(link.pathname.split('/')[3]);
  const clock = t.mock.method(Date, 'now', () => expires * 1000);
  assert.equal((await download(link)).status, 403);
  clock.mock.restore();
  const signedResponse = await download(link);
  assert.equal(signedResponse.status, 200);
  assert.equal(signedResponse.headers.get('Content-Type'), 'application/epub+zip');
  // The link served its copy; the same link cannot serve it again.
  const stale = await download(link);
  assert.equal(stale.status, 403);
  assert.equal(await code(stale), 'BAD_LINK');

  // The bearer endpoint has no copy to claim, so it serves the same post any number of times.
  assert.equal((await request('/posts/8-11.epub')).status, 200);
  const response = await request('/posts/8-11.epub');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'application/epub+zip');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const { opf, documents } = readEpub(new Uint8Array(await response.arrayBuffer()));
  // The post number belongs to the file name only, never to the book title.
  assert.match(opf, /<dc:title[^>]*>Спрос &amp; предложение<\/dc:title>/);
  assert.match(documents, /Первый/);
  assert.match(documents, /абзац/);
  assert.match(documents, /Аналитика/);
  assert.match(documents, /href="https:\/\/sponsr\.ru\/news"/);
  assert.doesNotMatch(documents, /bad\(\)|javascript:/);
  // The illustration is unavailable: the text survives, the image is replaced by its caption or a link.
  assert.match(documents, /График/);
  assert.doesNotMatch(documents, /<img[^>]*image\.jpg/);
  for (const image of imageRequests) {
    assert.equal(image.origin, 'https://sponsr.ru');
    assert(['manual', 'error'].includes(image.redirect), 'images must not follow redirects');
    assert.equal(image.authorization, null);
    assert.equal(image.cookie, null);
  }

  // A claimed post is offered under its next copy, and that link is fresh again.
  const again = (await (await request('/posts?project=8&page=2&limit=10&layout=project')).json()).posts[0];
  assert.deepEqual(again.files, withMeta('2026-12-16 Статья [11-2].epub'));
  const fresh = new URL(encodeURIComponent(again.files[0]), again.base);

  // A book that cannot be built claims nothing, even through a stale link: the build comes first.
  articleResponse = { ...article, id: 12 };
  assert.equal((await download(link)).status, 502);
  articleResponse = { ...article, project_id: 9 };
  const mismatch = await download(link);
  assert.equal(mismatch.status, 502);
  assert.equal(await code(mismatch), 'BAD_RESPONSE');
  articleResponse = { ...article, text_truncated: true };
  const truncated = await download(link);
  assert.equal(truncated.status, 502);
  assert.equal(await code(truncated), 'TRUNCATED_TEXT');
  articleResponse = { ...article, available: false };
  const closed = await download(link);
  assert.equal(closed.status, 403);
  assert.equal(await code(closed), 'NO_ACCESS');
  articleResponse = { ...article, text: { text: '  ' } };
  assert.equal(await code(await download(link)), 'EMPTY_POST');
  articleResponse = { ...article, text: { text: '<script>bad()</script>' } };
  const empty = await download(fresh);
  assert.equal(empty.status, 422);
  assert.equal(await code(empty), 'EMPTY_POST');

  // Legacy field names without a project title: the name comes from the subscription list.
  const subscriptionsBefore = subscriptionCalls;
  articleResponse = {
    post_id: 11, project_id: 8, post_title: 'Старая &amp; форма',
    post_date: '2026-12-16 09:30:00', post_text: '<p>Текст старой формы</p>',
  };
  // The failed build above left the fresh link usable.
  const legacyPost = await download(fresh);
  assert.equal(legacyPost.status, 200);
  const legacyBook = readEpub(new Uint8Array(await legacyPost.arrayBuffer()));
  assert.match(legacyBook.opf, /<dc:title[^>]*>Старая &amp; форма<\/dc:title>/);
  assert.match(legacyBook.documents, /Текст старой формы/);
  assert.match(legacyBook.documents, /Аналитика/);
  assert.equal(subscriptionCalls, subscriptionsBefore + 1);
  assert.equal(authCalls, 1);
});

test('the subscription index stays within the CrossPoint byte limit and reports truncation', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'test-catalog-key', SPONSR_SESSION: 'test-catalog-session' };
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (new URL(input).pathname.endsWith('/refresh-token')) {
      return Response.json({ data: { access_token: 'test-catalog-access' } });
    }
    return Response.json({ list: Array.from({ length: 63 }, (_, index) => ({
      id: index + 1,
      title: '📚'.repeat(45),
      url: 'https://sponsr.ru/' + 'a'.repeat(62) + String(index).padStart(2, '0'),
    })) });
  });
  const response = await worker.fetch(new Request('https://reader.example/lists', {
    headers: { Authorization: 'Bearer ' + env.BRIDGE_TOKEN },
  }), env);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert(Buffer.byteLength(text) <= 16 * 1024);
  const { lists, truncated } = JSON.parse(text);
  assert.deepEqual(lists.slice(0, 2), SERVICE_HEAD);
  assert.deepEqual(lists.slice(-2), SERVICE_TAIL);
  assert(lists.length > 4 && lists.length < 64);
  assert.equal(truncated, true);
});

test('the service root reports version and capabilities without a key, configuration or history', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('the root must not reach Sponsr');
  });
  const broken = createTestDB();
  broken.failing = true;
  for (const env of [{}, { BRIDGE_TOKEN: 'root-bridge-key', SPONSR_SESSION: 'root-session', DB: broken }]) {
    const response = await worker.fetch(new Request('https://reader.example/'), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.deepEqual(await response.json(), {
      service: 'sponsr-crosspoint',
      version: '0.6.0',
      capabilities: ['catalog', 'bundle', 'epub', 'images', 'history'],
    });
    // Uptime checks use HEAD: same status, no body.
    const head = await worker.fetch(new Request('https://reader.example/', { method: 'HEAD' }), env);
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Cache-Control'), 'no-store');
    assert.equal(await head.text(), '');
  }
  assert.equal(broken.stats.queries, 0);
  assert.equal(fetchMock.mock.callCount(), 0);
});

test('every bridge error carries a stable code and a Russian message without secrets', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'errors-bridge-key-0123456789abcdef', SPONSR_SESSION: 'errors-session-value' };
  const rejectedEnv = { ...env, SPONSR_SESSION: 'errors-rejected-session' };
  let mode = 'ok';
  const calls = mockSponsr(t, {
    refresh(cookie) {
      if (cookie === 'SESS=errors-rejected-session') {
        return new Response('<html></html>', { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      return tokenReply('errors-access-token');
    },
    api(url) {
      if (mode === 'limited') return new Response('', { status: 429 });
      if (mode === 'html') return new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } });
      if (mode === 'shape') return Response.json({ data: [] });
      if (mode === 'broken') return new Response('', { status: 500 });
      if (mode === 'offline') throw new TypeError('fetch failed');
      if (mode === 'missing') return new Response('', { status: 404 });
      if (mode === 'forbidden') return new Response('', { status: 403 });
      return subscriptions();
    },
  });
  const secrets = [env.BRIDGE_TOKEN, env.SPONSR_SESSION, rejectedEnv.SPONSR_SESSION, 'errors-access-token'];
  async function expectError(pending, status, expectedCode) {
    const response = await pending;
    assert.equal(response.status, status);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const raw = await response.text();
    for (const secret of secrets) assert(!raw.includes(secret), 'error body leaks a secret');
    const body = JSON.parse(raw);
    assert.equal(body.code, expectedCode);
    assert.match(body.error, /[А-Яа-яЁё]/);
    return body.error;
  }

  for (const [path, verb, allow] of [['/lists', 'POST', 'GET'], ['/posts', 'PUT', 'GET'],
    ['/events', 'GET', 'POST'], ['/events', 'HEAD', 'POST'], ['/', 'POST', 'GET, HEAD'], ['/lists', 'HEAD', 'GET']]) {
    const method = await send(env, path, env.BRIDGE_TOKEN, { method: verb });
    assert.equal(method.status, 405, verb + ' ' + path);
    assert.equal(method.headers.get('Allow'), allow, verb + ' ' + path);
    if (verb !== 'HEAD') await expectError(method, 405, 'METHOD_NOT_ALLOWED');
  }
  await expectError(send({ SPONSR_SESSION: env.SPONSR_SESSION }, '/lists', 'anything'), 503, 'NOT_CONFIGURED');
  await expectError(send({ BRIDGE_TOKEN: env.BRIDGE_TOKEN }, '/lists'), 503, 'NOT_CONFIGURED');
  await expectError(send({ ...env, SPONSR_SESSION: 'bad;value' }, '/lists'), 503, 'NOT_CONFIGURED');
  await expectError(send(env, '/lists', 'wrong-key'), 401, 'BAD_KEY');
  await expectError(send(env, '/lists', null), 401, 'BAD_KEY');
  await expectError(postEvent({ SPONSR_SESSION: env.SPONSR_SESSION, DB: env.DB }, { id: 'e' }, 'x'), 503,
    'NOT_CONFIGURED');
  await expectError(postEvent(env, { id: 'e' }, 'wrong-key'), 401, 'BAD_KEY');
  await expectError(postEvent(env, { id: 'e' }, null), 401, 'BAD_KEY');
  assert.equal(calls.mock.mock.callCount(), 0);

  await expectError(send(env, '/nope'), 404, 'NOT_FOUND');
  for (const query of ['page=0', 'limit=17', 'page=1.5', 'page=abc', 'limit=']) {
    await expectError(send(env, '/posts?' + query), 400, 'BAD_PAGE');
  }
  for (const project of ['abc', '0', '08', 'NEW', 'all%20', 'constructor', '__proto__']) {
    await expectError(send(env, '/posts?project=' + project), 400, 'BAD_PROJECT');
  }
  await expectError(send(env, '/epub/8-11-1/9999999999/' + '0'.repeat(64) + '/x.epub', null), 403, 'BAD_LINK');
  await expectError(send(env, '/epub/8-11-1/9999999999/' + '0'.repeat(64) + '/x.epub.meta.json', null), 403,
    'BAD_LINK');
  assert.equal(calls.mock.mock.callCount(), 0);

  mode = 'limited';
  await expectError(send(env, '/lists'), 503, 'RATE_LIMITED');
  mode = 'html';
  await expectError(send(env, '/lists'), 502, 'BAD_RESPONSE');
  mode = 'shape';
  await expectError(send(env, '/lists'), 502, 'BAD_RESPONSE');
  mode = 'broken';
  assert.match(await expectError(send(env, '/lists'), 502, 'UPSTREAM_ERROR'), /HTTP 500/);
  mode = 'offline';
  assert.match(await expectError(send(env, '/lists'), 502, 'UPSTREAM_ERROR'), /нет соединения/);
  mode = 'missing';
  await expectError(send(env, '/posts/8-11.epub'), 404, 'POST_NOT_FOUND');
  mode = 'forbidden';
  await expectError(send(env, '/posts/8-11.epub'), 403, 'NO_ACCESS');
  await expectError(send(env, '/posts?project=8&layout=project'), 403, 'NO_ACCESS');

  const rejection = await expectError(send(rejectedEnv, '/lists'), 502, 'SESSION_REJECTED');
  assert.match(rejection, /HTTP 403, HTML/);
  assert.match(rejection, /SPONSR_SESSION/);
});

// Signs a download link the way the bridge does, so a test can hold a valid link for any key.
async function signedPath(key, code, suffix) {
  const expires = Math.floor(Date.now() / 1000) + 600;
  const encoder = new TextEncoder();
  const hmac = await crypto.subtle.importKey('raw', encoder.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false,
    ['sign']);
  const bytes = await crypto.subtle.sign('HMAC', hmac, encoder.encode(`sponsr-epub:${code}:${expires}`));
  return `/epub/${code}/${expires}/${Buffer.from(bytes).toString('hex')}/x${suffix}`;
}

test('published demo values never work as the bridge key or the Sponsr session', async (t) => {
  const calls = mockSponsr(t, { refresh: () => tokenReply('demo-access'), api: () => subscriptions() });
  async function expectNotConfigured(pending, label) {
    const response = await pending;
    assert.equal(response.status, 503, label);
    assert.equal((await response.json()).code, 'NOT_CONFIGURED', label);
  }

  // The example is read, not copied: a value changed there and not refused by the Worker fails here.
  const example = Object.fromEntries(readFileSync(new URL('./.dev.vars.example', import.meta.url), 'utf8')
    .split(/\r?\n/).map(line => line.match(/^(\w+)=(["']?)(.*)\2$/)).filter(Boolean)
    .map(([, name, , value]) => [name, value]));
  assert.ok(example.BRIDGE_TOKEN && example.SPONSR_SESSION, 'demo values in .dev.vars.example');
  // Either demo value may land in either field, so both lists hold all of them.
  const demoValues = [example.BRIDGE_TOKEN, example.SPONSR_SESSION, 'test-example-placeholder-000000000000000001'];
  const pasted = value => [value, ` ${value} `, `"${value}"`, `'${value}'`, ` " ${value} " `, `SESS=${value}`,
    ` SESS="${value}" `, `"SESS=${value}"`];
  const demoPastes = demoValues.flatMap(pasted);
  for (const key of [...demoPastes, '', '   ', '""', "' '"]) {
    const db = createTestDB();
    const env = { DB: db, BRIDGE_TOKEN: key, SPONSR_SESSION: 'demo-real-session' };
    // The bearer matches the configured value and the links carry its valid signature: neither opens the bridge.
    for (const path of ['/lists', '/posts?project=new&layout=project', '/posts/8-11.epub', '/nope']) {
      await expectNotConfigured(send(env, path), `${JSON.stringify(key)} ${path}`);
    }
    await expectNotConfigured(postEvent(env, { id: 'demo-event', path: '/sponsr/x/a [11-1].epub' }), key);
    // WebCrypto refuses a zero-length HMAC key, so the empty key has no signed link to try.
    for (const suffix of key ? ['.epub', '.epub.meta.json'] : []) {
      await expectNotConfigured(send(env, await signedPath(key, '8-11-1', suffix), null), key + suffix);
    }
    // The health check stays open whatever the secrets are.
    assert.equal((await send(env, '/', null)).status, 200);
    assert.equal(db.stats.queries, 0);
  }
  assert.equal(calls.mock.mock.callCount(), 0);

  // Real keys that merely resemble the demo ones keep working, signed links included.
  for (const key of ['example-bridge-key-0123456789abcdef', 'test-example-placeholder-000000000000000002']) {
    const env = { DB: createTestDB(), BRIDGE_TOKEN: key, SPONSR_SESSION: 'demo-real-session' };
    assert.equal((await send(env, '/lists')).status, 200, key);
    const sidecar = await send(env, await signedPath(key, '8-11-1', '.epub.meta.json'), null);
    assert.equal(await sidecar.text(), '{"sponsr_copy":"8-11-1"}', key);
  }

  const realKey = 'demo-bridge-key-0123456789abcdef';
  for (const session of [...demoPastes, '   ']) {
    const env = { DB: createTestDB(), BRIDGE_TOKEN: realKey, SPONSR_SESSION: session };
    const before = calls.mock.mock.callCount();
    await expectNotConfigured(send(env, '/lists'), session);
    await expectNotConfigured(send(env, '/posts/8-11.epub'), session);
    assert.equal(calls.mock.mock.callCount(), before, session);
    // Events and sidecars never needed the session, so a demo one does not block them.
    assert.equal((await postEvent(env, { id: 'demo-sync', path: '/sponsr/x/a [11-1].epub' })).status, 204);
    const sidecar = await send(env, await signedPath(realKey, '8-11-1', '.epub.meta.json'), null);
    assert.equal(sidecar.status, 200, session);
  }
  const resembling = { DB: createTestDB(), BRIDGE_TOKEN: realKey, SPONSR_SESSION: 'example-sess-cookie-2' };
  assert.equal((await send(resembling, '/lists')).status, 200);
  assert.equal(calls.refresh.at(-1), 'SESS=example-sess-cookie-2');
});

test('a rotated SESS is reused, deletion markers are ignored and a revoked rotation falls back', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'rotation-bridge-key-0123456789abcdef', SPONSR_SESSION: 'rotation-original' };
  let now = Date.UTC(2026, 11, 16, 12);
  t.mock.method(Date, 'now', () => now);
  const replies = [
    () => tokenReply('t1', ['SESS=rotation-second; Path=/; HttpOnly; Secure']),
    () => tokenReply('t2', ['SESS=deleted; expires=Thu, 01 Jan 1970 00:00:01 GMT; Path=/']),
    () => tokenReply('t3', ['SESS=; Path=/']),
    () => tokenReply('t4', ['SESS=rotation-third; Max-Age=0']),
    () => tokenReply('t5', ['OTHER=1; Path=/', 'SESS=rotation-fourth; Path=/', 'SESS=deleted; Max-Age=0']),
    () => new Response('{}', { status: 403, headers: { 'Content-Type': 'application/json' } }),
    () => tokenReply('t6'),
    () => tokenReply('t7'),
  ];
  const calls = mockSponsr(t, { refresh: (_cookie, count) => replies[count - 1](), api: () => subscriptions() });

  assert.equal((await send(env, '/lists')).status, 200);
  for (let step = 0; step < 5; step += 1) {
    now += 56 * 60_000;
    assert.equal((await send(env, '/lists')).status, 200);
  }
  assert.deepEqual(calls.refresh, [
    'SESS=rotation-original',
    'SESS=rotation-second',
    'SESS=rotation-second',
    'SESS=rotation-second',
    'SESS=rotation-second',
    // The rotated cookie was revoked, so the bridge retries once with the configured secret.
    'SESS=rotation-second',
    'SESS=rotation-original',
  ]);
  assert.equal(calls.api.at(-1)[1], 'Bearer t6');

  // Re-login updates the secret of the same Worker; the new value wins over a still valid token.
  const replaced = { ...env, SPONSR_SESSION: ' SESS=rotation-replaced ' };
  assert.equal((await send(replaced, '/lists')).status, 200);
  assert.equal(calls.refresh.at(-1), 'SESS=rotation-replaced');
  assert.equal(calls.api.at(-1)[1], 'Bearer t7');
});

test('a failed refresh does not poison later requests and a stale token is refreshed once', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'recovery-bridge-key-0123456789abcdef', SPONSR_SESSION: 'recovery-session' };
  const staleEnv = { ...env, SPONSR_SESSION: 'stale-token-session' };
  const deadEnv = { ...env, SPONSR_SESSION: 'dead-token-session' };
  const replies = [
    () => { throw new TypeError('network down'); },
    () => new Response('oops', { status: 500, headers: { 'Content-Type': 'text/plain' } }),
    () => tokenReply('recovered'),
    () => tokenReply('stale'),
    () => tokenReply('fresh'),
    () => tokenReply('dead-1'),
    () => tokenReply('dead-2'),
  ];
  const calls = mockSponsr(t, {
    refresh: (_cookie, count) => replies[count - 1](),
    api: (_url, authorization) => (authorization === 'Bearer stale' || authorization.startsWith('Bearer dead')
      ? new Response('', { status: 401 })
      : subscriptions()),
  });
  const codeOf = async (response) => (await response.json()).code;

  assert.equal(await codeOf(await send(env, '/lists')), 'UPSTREAM_ERROR');
  assert.equal(await codeOf(await send(env, '/lists')), 'UPSTREAM_ERROR');
  assert.equal((await send(env, '/lists')).status, 200);
  assert.equal((await send(env, '/lists')).status, 200);
  assert.equal(calls.refresh.length, 3);

  assert.equal((await send(staleEnv, '/lists')).status, 200);
  assert.deepEqual(calls.api.slice(-2).map(([, authorization]) => authorization), ['Bearer stale', 'Bearer fresh']);
  assert.equal(calls.refresh.length, 5);

  const dead = await send(deadEnv, '/lists');
  assert.equal(dead.status, 502);
  assert.equal(await codeOf(dead), 'SESSION_REJECTED');
  assert.equal(calls.refresh.length, 7);
});

function feedOrSubscriptions(url) {
  if (url.pathname.endsWith('/projects/subscribed')) return subscriptions();
  return Response.json({ list: [{ id: 1, project_id: 8, title: 'Пост', date: '2026-12-16T00:00:00Z' }] });
}

test('each incoming request refreshes at most once, its parallel Sponsr calls share that refresh', { timeout: 5000 }, async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'parallel-bridge-key-0123456789abcdef', SPONSR_SESSION: 'parallel-session' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const firstRefresh = Promise.withResolvers();
  const allRefreshing = Promise.withResolvers();
  let refused = null;
  const calls = mockSponsr(t, {
    async refresh(_cookie, count) {
      if (count === 1) firstRefresh.resolve();
      if (count === 3) allRefreshing.resolve();
      await gate;
      return tokenReply('parallel-access-' + count);
    },
    api: (url, authorization) => (authorization === refused ? new Response('', { status: 401 }) : feedOrSubscriptions(url)),
  });
  // /lists probes D1 first. Order the refreshes, not the HTTP requests.
  const lists = send(env, '/lists');
  await firstRefresh.promise;
  const pending = [
    lists,
    send(env, '/posts?layout=project'),
    send(env, '/posts?project=8&layout=project'),
  ];
  await allRefreshing.promise;
  // A pending refresh is never shared across incoming requests, so each one starts its own.
  assert.equal(calls.refresh.length, 3);
  release();
  const responses = await Promise.all(pending);
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200]);
  assert.equal(calls.refresh.length, 3);
  // A grouped catalog request makes two Sponsr calls in parallel with the single token of its own refresh.
  const used = {};
  for (const [, authorization] of calls.api) used[authorization] = (used[authorization] ?? 0) + 1;
  assert.deepEqual(used, {
    'Bearer parallel-access-1': 1,
    'Bearer parallel-access-2': 2,
    'Bearer parallel-access-3': 2,
  });

  // A ready token is shared between requests.
  assert.equal((await send(env, '/lists')).status, 200);
  assert.equal(calls.refresh.length, 3);
  assert.equal(calls.api.at(-1)[1], 'Bearer parallel-access-3');

  // Both parallel calls of one request get 401 for the same token: still one refresh.
  refused = 'Bearer parallel-access-3';
  assert.equal((await send(env, '/posts?layout=project')).status, 200);
  assert.equal(calls.refresh.length, 4);
  assert.deepEqual(calls.api.slice(-4).map(([, authorization]) => authorization), [
    'Bearer parallel-access-3', 'Bearer parallel-access-3',
    'Bearer parallel-access-4', 'Bearer parallel-access-4',
  ]);
});

test('a stalled refresh of one request does not hold back another request on a cold isolate', { timeout: 5000 }, async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'stall-bridge-key-0123456789abcdef', SPONSR_SESSION: 'stall-session' };
  const firstRefresh = Promise.withResolvers();
  let resume;
  const stalled = new Promise(resolve => { resume = resolve; });
  const calls = mockSponsr(t, {
    // The first refresh models I/O of a request that the client dropped: it does not settle by itself.
    refresh(_cookie, count) {
      if (count !== 1) return tokenReply('stall-access-' + count);
      firstRefresh.resolve();
      return stalled;
    },
    api: feedOrSubscriptions,
  });
  let firstSettled = false;
  const first = send(env, '/lists').finally(() => { firstSettled = true; });
  await firstRefresh.promise;
  const second = await send(env, '/posts?layout=project');
  assert.equal(second.status, 200);
  assert.equal(firstSettled, false);
  assert.equal(calls.refresh.length, 2);

  // The token of the second request is ready, so the next request needs no refresh at all.
  assert.equal((await send(env, '/lists')).status, 200);
  assert.equal(calls.refresh.length, 2);

  resume(tokenReply('stall-late'));
  assert.equal((await first).status, 200);
  assert.deepEqual(calls.api.map(([, authorization]) => authorization), [
    'Bearer stall-access-2', 'Bearer stall-access-2', 'Bearer stall-access-2', 'Bearer stall-late',
  ]);
});

test('a late refresh result never undoes a newer rotated cookie or a newer token', async (t) => {
  let now = Date.UTC(2026, 11, 16, 12);
  t.mock.method(Date, 'now', () => now);
  let script = [];
  const calls = mockSponsr(t, { refresh: () => script.shift()(), api: () => subscriptions() });

  async function scenario(name, lateFallback, lateStatus, keptToken) {
    const env = { DB: createTestDB(), BRIDGE_TOKEN: 'late-bridge-key-0123456789abcdef', SPONSR_SESSION: name + '-original' };
    let resume;
    const stalled = new Promise(resolve => { resume = resolve; });
    script = [
      () => tokenReply(name + '-1', [`SESS=${name}-rotated-1; Path=/`]),
      // Request A: Sponsr refuses the first rotation, but only after request B has finished.
      async () => {
        await stalled;
        return new Response('', { status: 403 });
      },
      // Request B: a fresh token and a newer rotation.
      () => tokenReply(name + '-2', [`SESS=${name}-rotated-2; Path=/`]),
      // Request A falls back to the configured secret.
      lateFallback,
      () => tokenReply(name + '-3'),
    ];
    const start = calls.refresh.length;
    assert.equal((await send(env, '/lists')).status, 200);
    now += 56 * 60_000;
    const late = send(env, '/lists');
    assert.equal((await send(env, '/lists')).status, 200);
    resume();
    assert.equal((await late).status, lateStatus);

    // The stored token is still valid, so no refresh happens.
    assert.equal((await send(env, '/lists')).status, 200);
    assert.equal(calls.refresh.length, start + 4);
    assert.equal(calls.api.at(-1)[1], 'Bearer ' + keptToken);

    // The next refresh uses the newest rotation, not the configured secret of the late fallback.
    now += 56 * 60_000;
    assert.equal((await send(env, '/lists')).status, 200);
    assert.deepEqual(calls.refresh.slice(start), [
      `SESS=${name}-original`,
      `SESS=${name}-rotated-1`,
      `SESS=${name}-rotated-1`,
      `SESS=${name}-original`,
      `SESS=${name}-rotated-2`,
    ]);
    assert.equal(script.length, 0);
  }

  await scenario('late-failure',
    () => new Response('oops', { status: 500, headers: { 'Content-Type': 'text/plain' } }), 502, 'late-failure-2');
  // A late success may store its newer token, but not the older cookie it fell back to.
  await scenario('late-success', () => tokenReply('late-success-late'), 200, 'late-success-late');
});

test('an earlier started refresh that succeeds last does not overwrite a later started rotation', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'order-bridge-key-0123456789abcdef', SPONSR_SESSION: 'order-original' };
  let now = Date.UTC(2026, 11, 16, 12);
  t.mock.method(Date, 'now', () => now);
  let resume;
  const stalled = new Promise(resolve => { resume = resolve; });
  const calls = mockSponsr(t, {
    refresh(cookie, count) {
      // Request A leaves first, but its successful rotation arrives after request B has finished.
      if (count === 1) return stalled.then(() => tokenReply('order-a', ['SESS=order-rotated-a; Path=/; HttpOnly']));
      if (count === 2) return tokenReply('order-b', ['SESS=order-rotated-b; Path=/; HttpOnly']);
      // Sponsr keeps only the newest session of the chain: the older rotation and the original are dead.
      return cookie === 'SESS=order-rotated-b' ? tokenReply('order-c') : new Response('', { status: 403 });
    },
    api: () => subscriptions(),
  });

  const late = send(env, '/lists');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(calls.refresh, ['SESS=order-original']);
  assert.equal((await send(env, '/lists')).status, 200);
  resume();
  // The late request still serves its reader with its own token.
  assert.equal((await late).status, 200);
  assert.deepEqual(calls.api.map(([, authorization]) => authorization), ['Bearer order-b', 'Bearer order-a']);

  // The stored token is the one of the later started call, so no refresh is needed.
  assert.equal((await send(env, '/lists')).status, 200);
  assert.equal(calls.api.at(-1)[1], 'Bearer order-b');
  assert.equal(calls.refresh.length, 2);

  // After expiry the refresh uses the newer rotation and needs no fallback.
  now += 56 * 60_000;
  const expired = await send(env, '/lists');
  assert.equal(expired.status, 200);
  assert.deepEqual(calls.refresh, ['SESS=order-original', 'SESS=order-original', 'SESS=order-rotated-b']);
  assert.equal(calls.api.at(-1)[1], 'Bearer order-c');
});

test('a valid Max-Age decides whether a rotated SESS is kept, otherwise the last valid Expires does', async (t) => {
  let now = Date.UTC(2026, 11, 16, 12);
  t.mock.method(Date, 'now', () => now);
  const past = 'Expires=Thu, 01 Jan 1970 00:00:01 GMT';
  const future = 'Expires=Fri, 01 Jan 2100 00:00:00 GMT';
  let rotation = null;
  const calls = mockSponsr(t, {
    refresh: () => tokenReply('max-age-access', rotation ? [rotation] : []),
    api: () => subscriptions(),
  });
  const cases = [
    // A valid positive Max-Age keeps the cookie whatever Expires says and wherever it stands.
    [`Max-Age=3600; ${past}`, true],
    [`${past}; Max-Age=3600`, true],
    ['max-age=3600; expires=Thu, 01 Jan 1970 00:00:01 GMT', true],
    [` Max-Age = 3600 ; ${past}`, true],
    [`Max-Age=99999999999; ${past}`, true],
    // A valid zero or negative Max-Age removes the cookie even with a future Expires.
    [`Max-Age=0; ${future}`, false],
    [`${future}; Max-Age=0`, false],
    [`Max-Age=-1; ${future}`, false],
    ['Max-Age=-0', false],
    // A malformed Max-Age is ignored, so Expires decides.
    [`Max-Age=abc; ${past}`, false],
    [`Max-Age=1.5; ${past}`, false],
    [`Max-Age=+3600; ${past}`, false],
    [`Max-Age=; ${past}`, false],
    [`Max-Age; ${past}`, false],
    [`Max-Age=abc; ${future}`, true],
    ['Max-Age=abc', true],
    // The last valid Max-Age counts; a malformed later one does not override it.
    [`Max-Age=0; Max-Age=3600; ${past}`, true],
    [`Max-Age=3600; Max-Age=0; ${future}`, false],
    [`Max-Age=3600; Max-Age=abc; ${past}`, true],
    [`Max-Age=0; Max-Age=abc; ${future}`, false],
    // Without a valid Max-Age the last valid Expires decides.
    [past, false],
    [future, true],
    [`${future}; ${past}`, false],
    [`${past}; ${future}`, true],
    [`${past}; Expires=not a date`, false],
    ['Path=/; HttpOnly; Secure', true],
  ];
  for (const [index, [attributes, kept]] of cases.entries()) {
    await t.test(`${attributes} -> ${kept ? 'kept' : 'dropped'}`, async () => {
      // A separate secret per case starts a fresh session state, so cases cannot affect each other.
      const env = { DB: createTestDB(), BRIDGE_TOKEN: 'max-age-bridge-key-0123456789abcdef', SPONSR_SESSION: `max-age-original-${index}` };
      rotation = `SESS=max-age-rotated-${index}; ${attributes}`;
      assert.equal((await send(env, '/lists')).status, 200);
      rotation = null;
      now += 56 * 60_000;
      assert.equal((await send(env, '/lists')).status, 200);
      assert.deepEqual(calls.refresh.slice(-2), [
        `SESS=max-age-original-${index}`,
        kept ? `SESS=max-age-rotated-${index}` : `SESS=max-age-original-${index}`,
      ]);
    });
  }
});

test('fully hidden pages keep their slots so the reader can page past them', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'paging-bridge-key-0123456789abcdef', SPONSR_SESSION: 'paging-session' };
  const pages = [];
  mockSponsr(t, {
    refresh: () => tokenReply('paging-access'),
    api(url) {
      if (url.pathname.endsWith('/projects/subscribed')) return subscriptions();
      assert.equal(url.pathname, '/api/v2/content/posts/');
      assert.equal(url.searchParams.get('project_id'), '9');
      assert.equal(url.searchParams.get('orderBy'), 'date');
      assert.equal(url.searchParams.get('orderByType'), 'desc');
      const page = Number(url.searchParams.get('page'));
      const limit = Number(url.searchParams.get('limit'));
      pages.push([page, limit]);
      if (page < 3) {
        // Both Sponsr shapes of "no access" must hide the post.
        return Response.json({ list: Array.from({ length: limit }, (_, index) => (index % 2
          ? { post_id: (page - 1) * limit + index + 1, post_title: 'Закрыто', _available: 0 }
          : { id: (page - 1) * limit + index + 1, project_id: 9, title: 'Закрыто', available: false })) });
      }
      return Response.json({ list: [
        { id: 9, project_id: 9, title: 'Доступный', date: '2026-12-16T10:00:00Z' },
        { id: 10, project_id: 9, title: 'Закрыто', available: false },
        { id: 11, title: 'Ещё доступный' },
      ] });
    },
  });
  const page = async (number) =>
    (await (await send(env, `/posts?project=9&page=${number}&limit=4&layout=project`)).json()).posts;

  assert.deepEqual(await page(1), [{}, {}, {}, {}]);
  assert.deepEqual(await page(2), [{}, {}, {}, {}]);
  const third = await page(3);
  assert.equal(third.length, 3);
  assert.equal(third[0].id, '9-9');
  assert.equal(third[0].author, '16.12 · Второй проект');
  assert.deepEqual(third[0].files, withMeta('2026-12-16 Доступный [9-1].epub'));
  assert.deepEqual(third[1], {});
  assert.equal(third[2].id, '9-11');
  assert.equal(third[2].author, 'Второй проект');
  assert.deepEqual(third[2].files, withMeta('Ещё доступный [11-1].epub'));
  // Going back and forth asks Sponsr for the same page again and gives the same rows.
  assert.deepEqual((await page(3)).map(({ base, ...entry }) => entry), third.map(({ base, ...entry }) => entry));
  assert.deepEqual(pages, [[1, 4], [2, 4], [3, 4], [3, 4]]);
});

test('a Cloudflare challenge is an upstream problem, not a rejected session or a closed post', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'challenge-bridge-key-0123456789abcdef', SPONSR_SESSION: 'challenge-original' };
  let now = Date.UTC(2026, 11, 16, 12);
  t.mock.method(Date, 'now', () => now);
  const challenge = (status = 403) => new Response('<html></html>', {
    status,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'cf-mitigated': 'challenge' },
  });
  let refreshChallenged = false;
  let apiReply = () => subscriptions();
  const calls = mockSponsr(t, {
    refresh: () => (refreshChallenged
      ? challenge()
      : tokenReply('challenge-access', ['SESS=challenge-rotated; Path=/; HttpOnly'])),
    api: () => apiReply(),
  });
  async function expectChallenge(path) {
    const response = await send(env, path);
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.code, 'UPSTREAM_ERROR');
    assert.match(body.error, /HTTP \d{3}, HTML, проверка Cloudflare/);
    assert.doesNotMatch(body.error, /SPONSR_SESSION/);
  }

  assert.equal((await send(env, '/lists')).status, 200);
  assert.deepEqual(calls.refresh, ['SESS=challenge-original']);

  // The refresh hits a challenge: no advice to replace SESS, and the rotated cookie
  // is kept instead of falling back to the configured secret.
  now += 56 * 60_000;
  refreshChallenged = true;
  await expectChallenge('/lists');
  assert.deepEqual(calls.refresh, ['SESS=challenge-original', 'SESS=challenge-rotated']);
  refreshChallenged = false;
  assert.equal((await send(env, '/lists')).status, 200);
  assert.deepEqual(calls.refresh.slice(2), ['SESS=challenge-rotated']);

  // The same challenge on content endpoints must not look like a missing subscription.
  apiReply = () => challenge();
  await expectChallenge('/posts/8-11.epub');
  await expectChallenge('/posts?project=8&layout=project');
  await expectChallenge('/lists');

  // A challenged 401 is not an expired token, so it must not trigger another refresh.
  apiReply = () => challenge(401);
  const refreshes = calls.refresh.length;
  await expectChallenge('/lists');
  assert.equal(calls.refresh.length, refreshes);
});

test('one post gets one folder and one file name from the feed and from its project list', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'folder-bridge-key-0123456789abcdef', SPONSR_SESSION: 'folder-session' };
  const posts = [
    // The feed knows a slug that the subscription list lacks; the /lists folder still wins.
    { id: 11, project_id: 8, project_url: '/myslug', title: 'Статья' },
    // An out-of-range zone offset drops the date instead of shifting the file by days.
    { id: 12, project_id: 8, project_url: '/myslug', title: 'Сдвиг', date: '2026-12-16T01:00:00+99:00' },
    { id: 13, project_id: 8, project_url: '/myslug', title: 'Крайний пояс', date: '2026-12-16T23:30:00-12:00' },
  ];
  mockSponsr(t, {
    refresh: () => tokenReply('folder-access'),
    api(url) {
      if (url.pathname.endsWith('/projects/subscribed')) {
        return Response.json({ list: [{ id: 8, title: 'Без адреса' }, { id: 9, title: 'Второй', url: '/snmi/' }] });
      }
      if (url.pathname.endsWith('/feed/posts')) {
        return Response.json({ list: [...posts,
          { id: 21, project_id: 30, project_url: '/other', title: 'Не из подписок' }] });
      }
      assert.equal(url.pathname, '/api/v2/content/posts/');
      assert.equal(url.searchParams.get('project_id'), '8');
      // The project endpoint does not repeat project_url.
      return Response.json({ list: posts.map(({ project_url: _, ...post }) => post) });
    },
  });
  const read = async (path) => (await send(env, path)).json();
  const strip = ({ base, ...entry }) => entry;

  const { lists } = await read('/lists');
  assert.deepEqual(lists.find(list => list.id === '8'), { id: '8', title: 'Без адреса', folder: 'project-8' });

  const expected = [
    { id: '8-11', title: 'Статья', author: 'Без адреса', folder: 'project-8', files: withMeta('Статья [11-1].epub') },
    { id: '8-12', title: 'Сдвиг', author: 'Без адреса', folder: 'project-8', files: withMeta('Сдвиг [12-1].epub') },
    { id: '8-13', title: 'Крайний пояс', author: '17.12 · Без адреса', folder: 'project-8',
      files: withMeta('2026-12-17 Крайний пояс [13-1].epub') },
  ];
  const feed = (await read('/posts?layout=project')).posts.map(strip);
  const project = (await read('/posts?project=8&layout=project')).posts.map(strip);
  assert.deepEqual(feed.slice(0, 3), expected);
  assert.deepEqual(project, expected);
  // A project outside the subscriptions has no /lists folder, so its own URL decides.
  assert.equal(feed[3].folder, 'other');
});

function historyFixture(t) {
  const feedPosts = [
    { id: 11, project_id: 8, title: 'Первый', date: '2026-12-16T10:00:00Z' },
    { id: 12, project_id: 8, title: 'Второй', date: '2026-12-15T10:00:00Z' },
    { id: 13, project_id: 8, title: 'Третий', date: '2026-12-14T10:00:00Z' },
    { id: 14, project_id: 8, title: 'Закрытый', available: false },
    { id: 15, project_id: 9, title: 'Другой проект' },
  ];
  const [first, second, fresh, closed, other] = feedPosts;
  // Start the project list with hidden slots, followed by the posts used for history events.
  const projectPosts = [closed, other, first, second, fresh];
  const calls = mockSponsr(t, {
    refresh: () => tokenReply('history-access'),
    api(url) {
      if (url.pathname.endsWith('/projects/subscribed')) return subscriptions();
      if (url.pathname.endsWith('/feed/posts')) return Response.json({ list: feedPosts });
      const single = url.pathname.match(/^\/api\/v2\/content\/posts\/(\d+)$/);
      if (single) {
        const post = feedPosts.find(entry => String(entry.id) === single[1]);
        return Response.json({ list: [{ ...post, text: { text: '<p>Текст статьи</p>' } }] });
      }
      assert.equal(url.pathname, '/api/v2/content/posts/');
      assert.equal(url.searchParams.get('project_id'), '8');
      // Include a mismatched project to exercise the bridge's own filter.
      const page = Number(url.searchParams.get('page'));
      const limit = Number(url.searchParams.get('limit'));
      return Response.json({ list: projectPosts.slice((page - 1) * limit, page * limit) });
    },
  });
  return calls;
}

const shown = (posts) => posts.map(post => post.id ?? null);

test('all catalog views show consistent history marks in both languages', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'history-bridge-key-0123456789abcdef',
    SPONSR_SESSION: 'history-session' };
  historyFixture(t);
  const list = async (id, language = 'ru', page = 1, limit = 10) => {
    const response = await worker.fetch(new Request(
      `https://reader.example/posts?project=${id}&page=${page}&limit=${limit}&layout=project`,
      { headers: { Authorization: 'Bearer ' + env.BRIDGE_TOKEN, 'X-Sponsr-Language': language } },
    ), env);
    assert.equal(response.status, 200);
    return (await response.json()).posts;
  };

  // Without history every available post is new; the closed one keeps its empty slot everywhere.
  assert.deepEqual(shown(await list('new')), ['8-11', '8-12', '8-13', null, '9-15']);
  assert.deepEqual(await list('downloaded'), [{}, {}, {}, {}, {}]);
  assert.deepEqual(await list('read'), [{}, {}, {}, {}, {}]);
  assert.deepEqual(shown(await list('8')), [null, null, '8-11', '8-12', '8-13']);
  const [first, second] = await list('all');
  assert.deepEqual(first.files, withMeta('2026-12-16 Первый [11-1].epub'));
  assert.deepEqual(second.files, withMeta('2026-12-15 Второй [12-1].epub'));

  for (const entry of [first, second]) {
    const epub = await worker.fetch(new Request(entry.base + encodeURIComponent(entry.files[0])), env);
    assert.equal(epub.status, 200);
  }
  // The reader confirms both downloads; the bridge needs neither SESS nor the meta template expanded.
  const noSession = { DB: env.DB, BRIDGE_TOKEN: env.BRIDGE_TOKEN };
  const saved11 = '/sponsr/marahovsky/' + first.files[0];
  const saved12 = '/sponsr/marahovsky/' + second.files[0];
  assert.equal((await postEvent(noSession, { id: 'd-11', path: saved11, meta: '8-11-1' })).status, 204);
  assert.equal((await postEvent(noSession, { id: 'd-12', path: saved12 })).status, 204);
  // The second one is read to the end after CrossPoint moved it into Read.
  assert.equal((await postEvent(noSession, { id: 'x-12', kind: 'exit', path: '/read/' + second.files[0] }))
    .status, 204);

  const downloaded = { id: '8-11', author: '+ 16.12 · Аналитика', title: 'Первый', folder: 'marahovsky',
    files: withMeta('2026-12-16 Первый [11-2].epub') };
  const read = { id: '8-12', author: 'x 15.12 · Аналитика', title: 'Второй', folder: 'marahovsky',
    files: withMeta('2026-12-15 Второй [12-2].epub') };
  const fresh = { id: '8-13', author: '14.12 · Аналитика', title: 'Третий', folder: 'marahovsky',
    files: withMeta('2026-12-14 Третий [13-1].epub') };
  const other = { id: '9-15', author: 'Второй проект', title: 'Другой проект', folder: 'snmi',
    files: withMeta('Другой проект [15-1].epub') };
  for (const language of ['ru', 'en']) {
    for (const [id, expected] of [
      ['8', [{}, {}, downloaded, read, fresh]],
      ['all', [downloaded, read, fresh, {}, other]],
      ['new', [{}, {}, fresh, {}, other]],
      ['downloaded', [downloaded, {}, {}, {}, {}]],
      ['read', [{}, read, {}, {}, {}]],
    ]) {
      const rows = await list(id, language);
      assert.deepEqual(rows.map(({ base, ...row }) => row), expected, language + ' ' + id);
    }
    assert.deepEqual(await list('8', language, 1, 2), [{}, {}]);
    const secondPage = await list('8', language, 2, 2);
    assert.deepEqual(secondPage.map(({ base, ...row }) => row), [downloaded, read], language + ' project page 2');
  }
});

test('the reader can fetch the sidecar of a listed copy through its signed link', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'sidecar-bridge-key-0123456789abcdef',
    SPONSR_SESSION: 'sidecar-session' };
  const calls = historyFixture(t);
  const [entry] = (await (await send(env, '/posts?project=new&layout=project')).json()).posts;
  const [book, sidecar] = entry.files;
  const before = calls.mock.mock.callCount();
  const response = await worker.fetch(new Request(entry.base + encodeURIComponent(sidecar)), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.match(response.headers.get('Content-Type'), /^application\/json/);
  assert.equal(await response.text(), '{"sponsr_copy":"8-11-1"}');
  // The sidecar needs no Sponsr call and no session.
  const withoutSession = await worker.fetch(new Request(entry.base + encodeURIComponent(sidecar)),
    { BRIDGE_TOKEN: env.BRIDGE_TOKEN });
  assert.equal(await withoutSession.text(), '{"sponsr_copy":"8-11-1"}');
  assert.equal(calls.mock.mock.callCount(), before);
  // Serving files is not a confirmed write to the SD card.
  assert.equal((await worker.fetch(new Request(entry.base + encodeURIComponent(book)), env)).status, 200);
  assert.deepEqual(shown((await (await send(env, '/posts?project=new&layout=project')).json()).posts)[0], '8-11');
  // A sidecar of a forged copy is refused like any forged link.
  const forged = await worker.fetch(new Request(entry.base.replace('/8-11-1/', '/8-11-2/') + 'x.epub.meta.json'), env);
  assert.equal(forged.status, 403);
});

test('listing a page asks history once per page and writes nothing for posts it already knows', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'reads-bridge-key-0123456789abcdef', SPONSR_SESSION: 'reads-session' };
  mockSponsr(t, {
    refresh: () => tokenReply('reads-access'),
    api(url) {
      if (url.pathname.endsWith('/projects/subscribed')) return subscriptions();
      return Response.json({ list: Array.from({ length: 10 }, (_, index) => ({
        id: 100 + index, project_id: 8, title: 'Пост ' + index, date: '2026-12-16T10:00:00Z',
      })) });
    },
  });
  const path = '/posts?project=all&page=1&limit=10&layout=project';
  assert.equal((await send(env, path)).status, 200);
  const { stats } = env.DB;
  const before = { ...stats };
  for (const id of ['all', 'new', '8', 'downloaded', 'read']) {
    assert.equal((await send(env, path.replace('project=all', 'project=' + id))).status, 200, id);
  }
  assert.equal(stats.changes, before.changes);
  // Five listings of ten posts each: a per-post lookup would need at least fifty queries.
  assert(stats.queries - before.queries <= 10, `${stats.queries - before.queries} queries`);
});

test('history problems stop the catalog with HISTORY_UNAVAILABLE instead of showing everything as new', async (t) => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'outage-bridge-key-0123456789abcdef',
    SPONSR_SESSION: 'outage-session' };
  const calls = historyFixture(t);
  async function expectUnavailable(pending) {
    const response = await pending;
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    const body = await response.json();
    assert.equal(body.code, 'HISTORY_UNAVAILABLE');
    assert.match(body.error, /[А-Яа-яЁё]/);
    assert.equal(body.posts, undefined);
    assert.equal(body.lists, undefined);
  }

  // A Worker without the D1 binding: no Sponsr call is wasted on a catalog it cannot filter.
  const unbound = { BRIDGE_TOKEN: env.BRIDGE_TOKEN, SPONSR_SESSION: env.SPONSR_SESSION };
  await expectUnavailable(send(unbound, '/lists'));
  await expectUnavailable(send(unbound, '/posts?project=new&layout=project'));
  await expectUnavailable(postEvent(unbound, { id: 'e1', path: '/sponsr/x/a [11-1].epub' }));
  assert.equal(calls.mock.mock.callCount(), 0);
  // Without D1 a wrong key is still a wrong key.
  assert.equal((await send(unbound, '/lists', 'wrong')).status, 401);

  // An outage of a bound database.
  env.DB.failing = true;
  await expectUnavailable(send(env, '/lists'));
  for (const id of ['new', 'all', '8', 'downloaded', 'read']) {
    await expectUnavailable(send(env, `/posts?project=${id}&layout=project`));
  }
  // The reader must retry the event later, so it gets a non-success status.
  const event = await postEvent(env, { id: 'e2', path: '/sponsr/x/a [11-1].epub' });
  assert.equal(event.status, 503);

  // The signed link must not serve a copy if D1 cannot record its issue.
  env.DB.failing = false;
  const [entry] = (await (await send(env, '/posts?project=new&layout=project')).json()).posts;
  env.DB.failing = true;
  // The settings UI uses /lists for its history check even when the schema is already cached.
  await expectUnavailable(send(env, '/lists'));
  const fetchBook = () => worker.fetch(new Request(entry.base + encodeURIComponent(entry.files[0])), env);
  await expectUnavailable(fetchBook());
  env.DB.failing = false;
  const responses = await Promise.all([fetchBook(), fetchBook()]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 403]);
});

test('language belongs to each request, with Russian defaults for previous reader configs', async t => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'test-language', SPONSR_SESSION: 'language-session' };
  historyFixture(t);
  const lists = async language => {
    const headers = { Authorization: 'Bearer ' + env.BRIDGE_TOKEN };
    if (language !== null) headers['X-Sponsr-Language'] = language;
    const r = await worker.fetch(new Request('https://reader.example/lists', { headers }), env);
    assert.equal(r.status, 200);
    return (await r.json()).lists;
  };
  const [en, ru, old, empty, other] = await Promise.all(['en', 'ru', '{cfg.catalog_language}', null, 'de'].map(lists));
  assert.deepEqual(en.map(p => p.title), ['New', 'All posts', 'Аналитика', 'Второй проект', 'Downloaded', 'Read']);
  assert.deepEqual(ru.map(p => p.title), ['Новые', 'Вся лента', 'Аналитика', 'Второй проект', 'Скачанные', 'Прочитанные']);
  assert.deepEqual(en.map(p => p.id), ru.map(p => p.id));
  for (const fallback of [old, empty, other]) assert.deepEqual(fallback, ru);
});

test('English error responses retain stable codes and translate upstream details', async t => {
  const env = { DB: createTestDB(), BRIDGE_TOKEN: 'test-language', SPONSR_SESSION: 'offline-language' };
  const call = key => worker.fetch(new Request('https://reader.example/lists', {
    headers: { Authorization: 'Bearer ' + key, 'X-Sponsr-Language': 'en' },
  }), env);
  const bad = await (await call('wrong')).json();
  assert.equal(bad.code, 'BAD_KEY');
  assert.match(bad.error, /Invalid bridge key/);
  mockSponsr(t, { refresh() { throw new Error('offline'); } });
  const offline = await (await call(env.BRIDGE_TOKEN)).json();
  assert.equal(offline.code, 'UPSTREAM_ERROR');
  assert.match(offline.error, /no connection/);
  assert.doesNotMatch(offline.error, /[А-Яа-яЁё]/);
});
