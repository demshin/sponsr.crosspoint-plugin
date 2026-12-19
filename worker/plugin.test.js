import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

const bundle = new URL('../sponsr.crosspoint-plugin/', import.meta.url);
const read = name => readFileSync(new URL(name, bundle), 'utf8');
const manifest = JSON.parse(read('manifest.json'));
const device = JSON.parse(read('device.json'));
const source = read('plugin.js');

const PATH = '/plugins/sponsr/config.json';
const ORIGIN = 'https://bridge.example.workers.dev';
const KEY = 'K'.repeat(20) + 'k'.repeat(20);
const SAVED_KEY = 'S'.repeat(40);
const SERVICE = {
  service: 'sponsr-crosspoint', version: '0.6.0', capabilities: ['catalog', 'bundle', 'epub', 'images', 'history'],
};
const LISTS = {
  lists: [
    { id: 'new', title: 'Новые', folder: 'sponsr' },
    { id: 'all', title: 'Вся лента', folder: 'sponsr' },
    { id: '11', title: 'Проект А', folder: 'a' },
    { id: '12', title: 'Проект Б', folder: 'b' },
    { id: 'downloaded', title: 'Скачанные', folder: 'sponsr' },
    { id: 'read', title: 'Прочитанные', folder: 'sponsr' },
  ],
};
const TAG = /<(\/?)([a-z][\w-]*)(?=[\s>])([^>]*)>/gi;
const VOID_TAGS = new Set(['br', 'input']);
const HELP_REFS = ['helpSetup', 'helpUpdate', 'helpPages', 'helpDeploy', 'helpSess', 'helpD1', 'helpKeyRecovery'];

const reply = (status, body) => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });
const ok = body => reply(200, body);

function bridge({ service = ok(SERVICE), lists = ok(LISTS) } = {}) {
  return url => {
    const { pathname } = new URL(url);
    const answer = pathname === '/' ? service : pathname === '/lists' ? lists : reply(404, {});
    return typeof answer === 'function' ? answer() : answer;
  };
}

function fakeElement(tag, attributes, page, parent) {
  return {
    tagName: tag.toUpperCase(),
    type: /\stype="([^"]+)"/.exec(attributes)?.[1],
    parent,
    value: '',
    textContent: '',
    placeholder: '',
    hidden: /\shidden(?=[\s>]|$)/.test(attributes),
    disabled: /\sdisabled(?=[\s>]|$)/.test(attributes),
    selected: false,
    attributes: {},
    listeners: {},
    addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); },
    setAttribute(name, value) { this.attributes[name] = String(value); },
    removeAttribute(name) { delete this.attributes[name]; },
    getAttribute(name) { return this.attributes[name] ?? null; },
    focus() { page.active = this; },
    select() { this.selected = true; },
    setSelectionRange() { this.selected = true; },
  };
}

function harness({
  config, readFails = () => false, readStatus = () => 0, writeError = false, relay = bridge(), gate = false,
  languages = ['ru-RU', 'ru'], secure = false, clipboard = false, execCopy = true, noCrypto = false,
} = {}) {
  const elements = {};
  const page = { active: null };
  const container = {
    html: '',
    set innerHTML(value) {
      this.html = value;
      const parents = [];
      for (const [, closing, tag, attributes] of value.matchAll(TAG)) {
        if (closing) {
          assert.equal(parents.pop().tag, tag);
          continue;
        }
        const ref = /\sdata-ref="(\w+)"/.exec(attributes)?.[1];
        const parent = parents.at(-1)?.element;
        const element = ref ? (elements[ref] = fakeElement(tag, attributes, page, parent)) : parent;
        if (!VOID_TAGS.has(tag)) parents.push({ tag, element });
      }
      assert.equal(parents.length, 0);
    },
    get innerHTML() { return this.html; },
    querySelector(selector) {
      const match = /^\[data-ref="(\w+)"\]$/.exec(selector);
      return (match && elements[match[1]]) || null;
    },
  };

  const relays = [];
  const writes = [];
  const fetches = [];
  const copyCalls = [];
  const clipboardWrites = [];
  let randomCalls = 0;
  let stored = config;
  let fetchCount = 0;
  let release;
  const gateOpen = new Promise(resolve => { release = resolve; });

  const api = {
    dir: '/plugins/sponsr',
    async relay(method, url, headers, body) {
      relays.push({ method, url, headers: { ...headers }, body });
      return relay(url, headers);
    },
    async writeFile(path, value) {
      if (writeError) throw new Error('SD card is read-only');
      const decoded = JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
      writes.push([path, decoded]);
      stored = decoded;
    },
  };

  async function fetch(url, init) {
    fetches.push(url);
    assert.equal(init?.cache, 'no-store');
    const call = fetchCount++;
    if (gate && call === 0) await gateOpen;
    if (readFails(call)) throw new Error('SD read failed');
    // A forced status models a web server error; X4 Pro answers 404 only for a missing file.
    const status = readStatus(call);
    if (status) return { ok: status >= 200 && status < 300, status, text: async () => 'Internal error' };
    if (stored === undefined) return { ok: false, status: 404, text: async () => '' };
    return { ok: true, status: 200, text: async () => (typeof stored === 'string' ? stored : JSON.stringify(stored)) };
  }

  let register;
  const sandbox = {
    CrossPoint: { registerPlugin(callback) { register = callback; } },
    fetch,
    TextEncoder,
    URL,
    btoa,
    isSecureContext: secure,
    crypto: noCrypto ? undefined : {
      getRandomValues(array) {
        randomCalls += 1;
        const bytes = webcrypto.getRandomValues(new Uint8Array(array.length));
        for (let index = 0; index < array.length; index += 1) array[index] = bytes[index];
        return array;
      },
    },
    navigator: {
      language: languages[0],
      languages,
      clipboard: clipboard ? { async writeText(text) { clipboardWrites.push(text); } } : undefined,
    },
    document: { execCommand(command) { copyCalls.push(command); return execCopy; } },
  };
  const context = createContext(sandbox);
  // A key must never come from Math.random.
  runInContext('Math.random = () => { throw new Error("Math.random must not be used"); };', context);
  runInContext(source, context);
  const ready = register(container, api);

  async function fire(ref, type) {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    await Promise.all((elements[ref].listeners[type] ?? []).map(listener => listener(event)));
    return event;
  }

  async function click(ref) {
    const button = elements[ref];
    assert.equal(button.tagName, 'BUTTON', ref);
    for (let element = button; element; element = element.parent) {
      assert(!element.hidden && !element.disabled, ref + ' is not an available action');
    }
    const event = await fire(ref, 'click');
    if (button.type === 'submit' && !event.defaultPrevented) await fire('form', 'submit');
  }

  return {
    elements, container, page, relays, writes, fetches, copyCalls, clipboardWrites, ready, fire, click,
    release: () => release(),
    randomCalls: () => randomCalls,
    status: () => elements.status.textContent,
    details: () => elements.details.textContent,
    visibleText: () => container.innerHTML + Object.values(elements)
      .map(element => [element.value, element.textContent, element.placeholder].join('\n')).join('\n'),
  };
}

async function initialPage(options) {
  const h = harness(options);
  await h.ready;
  return h;
}

async function ready(options) {
  const h = await initialPage(options);
  if (!h.elements.choices.hidden) await h.click('existing');
  return h;
}

async function showKeyStep(h) {
  if (!h.elements.firstPost.hidden) await h.click('editSettings');
  if (!h.elements.connection.hidden) await h.click(h.elements.openWizard.hidden ? 'connectionBack' : 'openWizard');
  await h.click('start');
}

async function connectFromKeyStep(h) {
  await h.click('keyNext');
  await h.click('sessionNext');
  await h.click('deployNext');
}

function fill(h, address, token) {
  h.elements.address.value = address;
  h.elements.token.value = token;
}

test('reader and Hub descriptions avoid arrow glyphs missing from CrossPoint 2.1.0', () => {
  for (const copy of [device.description, manifest.description, read('DETAILS.md'), read('README.md')]) {
    assert.doesNotMatch(copy, /[\u2190-\u21ff\ufffd]/u);
  }
});

test('initial screens distinguish a new, configured, and incomplete setup', async () => {
  const fresh = await initialPage();
  assert.equal(fresh.elements.choices.hidden, false);
  assert.equal(fresh.elements.connection.hidden, true);
  assert.match(fresh.container.innerHTML, /Настроить с нуля/);
  assert.match(fresh.container.innerHTML, /У меня уже есть мост/);
  await fresh.click('existing');
  assert.equal(fresh.elements.choices.hidden, true);
  assert.equal(fresh.elements.connection.hidden, false);
  assert.equal(fresh.elements.connectionStep.hidden, false);
  assert.equal(fresh.page.active, fresh.elements.connectionHeading);

  const settings = { worker_url: ORIGIN, token: SAVED_KEY, dest_dir: '/Books/Sponsr', catalog_language: 'en' };
  const saved = await initialPage({ config: settings });
  assert.equal(saved.elements.connection.hidden, false);
  assert.equal(saved.elements.connectionStep.hidden, true);
  assert.equal(saved.elements.openWizard.hidden, false);
  assert.equal(saved.elements.folder.value, '/Books/Sponsr');
  assert.equal(saved.elements.language.value, 'en');
  assert(!saved.visibleText().includes(SAVED_KEY));
  await saved.click('openWizard');
  assert.equal(saved.elements.choices.hidden, false);
  await saved.click('returnSettings');
  assert.equal(saved.elements.connection.hidden, false);

  for (const config of [{ worker_url: ORIGIN }, { token: SAVED_KEY }]) {
    const partial = await initialPage({ config });
    assert.equal(partial.elements.connection.hidden, false);
    assert.equal(partial.elements.connectionStep.hidden, false);
    assert.equal(partial.elements.address.value, config.worker_url ?? '');
    assert.equal(partial.elements.token.value, '');
    assert.equal(partial.elements.token.placeholder, '');
    assert.match(partial.status(), /Продолжи настройку/);
    assert(!partial.visibleText().includes(SAVED_KEY));
    assert.equal(partial.relays.length + partial.writes.length, 0);
  }
});

test('failed or damaged settings can be reread without sending a key or writing to the SD card', async () => {
  const config = { worker_url: ORIGIN, token: SAVED_KEY, legacy: 'keep' };
  const h = await initialPage({ config, readFails: call => call === 0 });
  assert.equal(h.elements.readError.hidden, false);
  assert.equal(h.elements.connection.hidden, true);
  fill(h, ORIGIN, KEY);
  await h.fire('form', 'submit');
  await h.fire('check', 'click');
  assert.equal(h.relays.length + h.writes.length, 0);
  await h.fire('retryRead', 'click');
  assert.equal(h.elements.readError.hidden, true);
  assert.equal(h.elements.connection.hidden, false);
  assert.equal(h.elements.token.value, '');
  await h.fire('form', 'submit');
  assert.deepEqual(h.writes, [[PATH, { ...config, catalog_language: 'ru' }]]);

  const damaged = await initialPage({ config: '{not json' });
  assert.match(damaged.status(), /повреждён/);
  await damaged.fire('retryRead', 'click');
  await damaged.fire('form', 'submit');
  assert.equal(damaged.fetches.length, 2);
  assert.equal(damaged.relays.length + damaged.writes.length, 0);
  assert.equal(damaged.elements.readError.hidden, false);
});

test('returning to settings restores the saved bridge and discards the wizard draft', async () => {
  const config = { worker_url: ORIGIN, token: SAVED_KEY, dest_dir: '/Books/Sponsr', catalog_language: 'en' };
  const h = await initialPage({ config });
  const { address, token, folder, language, originWarning, generated, keyBox, connectionStep } = h.elements;
  const placeholder = token.placeholder;
  assert(placeholder);
  await showKeyStep(h);
  await h.click('generate');
  const key = generated.value;
  assert(key);
  assert.equal(address.value, '');
  await h.click('keyBack');
  await h.click('start');
  assert.equal(generated.value, key);
  await h.click('keyBack');
  await h.click('existing');
  address.value = 'https://draft.example';
  folder.value = '/Draft';
  language.value = 'ru';
  await h.fire('address', 'input');
  assert.equal(originWarning.hidden, false);
  await h.click('connectionBack');
  await h.click('returnSettings');
  assert.equal(connectionStep.hidden, true);
  assert.equal(address.value, ORIGIN);
  assert.equal(folder.value, config.dest_dir);
  assert.equal(language.value, config.catalog_language);
  assert.equal(token.value, '');
  assert.equal(token.placeholder, placeholder);
  assert.equal(generated.value, '');
  assert.equal(keyBox.hidden, true);
  assert.equal(originWarning.hidden, true);
  assert.equal(originWarning.textContent, '');
  assert.equal(h.details(), '');
  assert(!h.visibleText().includes(key));
  assert(!h.visibleText().includes(SAVED_KEY));
  assert.equal(h.relays.length + h.writes.length, 0);
  await h.click('check');
  assert.equal(h.relays.length, 2);
  assert.equal(new URL(h.relays[1].url).origin, ORIGIN);
  assert.equal(h.relays[1].headers.Authorization, 'Bearer ' + SAVED_KEY);
  assert.equal(h.writes.length, 0);
});

test('an unsafe saved address is hidden and recovery requires an explicit address and key', async () => {
  const marker = 'private-value';
  for (const languages of [['en'], ['ru']]) {
    for (const worker_url of [
      'javascript:' + marker, 'https://[' + marker, 'https://' + marker + '@bridge.example.workers.dev',
      ORIGIN + '/' + marker, ORIGIN + '?value=' + marker, ORIGIN + '#' + marker,
      'https://' + SAVED_KEY + '.example',
    ]) {
      const h = await ready({ languages, config: { worker_url, token: SAVED_KEY } });
      const { savedAddressHint, address, token, connectionStep } = h.elements;
      assert.equal(connectionStep.hidden, false);
      assert.equal(address.value, '');
      assert.equal(token.placeholder, '');
      assert.equal(savedAddressHint.hidden, false);
      assert.match(h.container.innerHTML, languages[0] === 'en' ? /Paste the HTTPS address.*Cloudflare/ : /Вставь HTTPS-адрес.*Cloudflare/);
      assert(!h.visibleText().includes(marker));
      assert(!h.visibleText().includes(SAVED_KEY));
      await h.click('check');
      address.value = ORIGIN;
      await h.fire('address', 'input');
      assert.equal(savedAddressHint.hidden, true);
      await h.click('check');
      assert.equal(h.relays.length + h.writes.length, 0);
      token.value = KEY;
      await h.click('check');
      assert.equal(h.relays[1].headers.Authorization, 'Bearer ' + KEY);
    }
  }
});

test('the bilingual wizard keeps its draft until the public Test and save action succeeds', async () => {
  for (const languages of [['ru'], ['en']]) {
    const ru = languages[0] === 'ru';
    const h = await initialPage({ languages });
    const html = h.container.innerHTML;
    const choices = /<section data-ref="choices"[^>]*>(.*?)<\/section>/.exec(html)[1];
    const choicesIntro = choices.split('data-ref="start"')[0];
    assert.match(choicesIntro, ru ? /Cloudflare Worker.*посты.*браузер на компьютере.*аккаунт Cloudflare/ :
      /Cloudflare Worker.*posts.*browser on a computer.*Cloudflare account/);
    for (const label of ru
      ? ['Настроить с нуля', 'У меня уже есть мост', 'Проверить и сохранить']
      : ['Set up from scratch', 'I already have a bridge', 'Test and save']) assert(html.includes(label), label);
    for (const anchor of ['key', 'sess', 'deploy', 'd1', 'manual-worker', 'pages', 'update', 'connect', 'use']) {
      const guide = ru ? '/blob/v0.6.0/README.ru.md' : '/tree/v0.6.0';
      assert(html.includes(guide + '#' + anchor + '"'), anchor);
    }
    assert.match(html, /https:\/\/deploy\.workers\.cloudflare\.com\/\?url=https:\/\/github\.com\/demshin\/sponsr\.crosspoint-plugin\/tree\/release-0\.6\.0\/worker/);
    const deployment = /<section data-ref="deployStep"[^>]*>(.*?)<\/section>/.exec(html)[1];
    const links = [...deployment.matchAll(/<a ([^>]+)>(.*?)<\/a>/g)];
    assert.equal(links.length, 5);
    const newTab = ru ? 'в новой вкладке' : 'in a new tab';
    for (const [, attributes, label] of links) {
      assert(attributes.includes('aria-label="' + label + ' ('), label);
      assert(attributes.includes(newTab), label);
      assert(!label.includes(newTab), label);
    }
    assert.equal(deployment.replace(/<[^>]+>/g, '').split(newTab).length - 1, 1);
    assert.match(deployment, /<a [^>]*class="sponsr-cp-deploy"[^>]*href="https:\/\/deploy\.workers\.cloudflare\.com\//);
    assert.doesNotMatch(html, /<(input|textarea)[^>]*(cookie|sess)/i);
    await h.click('start');
    assert.equal(h.elements.keyStep.hidden, false);
    assert.equal(h.page.active, h.elements.keyHeading);
    await h.click('generate');
    const key = h.elements.generated.value;
    await h.click('keyNext');
    assert.equal(h.elements.sessionStep.hidden, false);
    await h.click('sessionNext');
    assert.equal(h.elements.deployStep.hidden, false);
    await h.click('deployNext');
    assert.equal(h.elements.connection.hidden, false);
    h.elements.address.value = ORIGIN;
    h.elements.language.value = 'en';
    h.elements.folder.value = '/Books/Articles';
    await h.click('connectionBack');
    await h.click('deployBack');
    await h.click('sessionBack');
    assert.equal(h.elements.keyStep.hidden, false);
    assert.equal(h.elements.generated.value, key);
    assert.equal(h.randomCalls(), 1);
    assert.equal(h.relays.length + h.writes.length, 0);
    await h.click('keyNext');
    await h.click('sessionNext');
    await h.click('deployNext');
    assert.equal(h.elements.address.value, ORIGIN);
    assert.equal(h.elements.language.value, 'en');
    assert.equal(h.elements.folder.value, '/Books/Articles');
    await h.click('check');
    assert.equal(h.writes.length, 0);
    assert.equal(h.elements.firstPost.hidden, true);
    await h.click('save');
    assert.deepEqual(h.writes, [[PATH, { worker_url: ORIGIN, token: key, catalog_language: 'en', dest_dir: '/Books/Articles' }]]);
    assert.equal(h.elements.firstPost.hidden, false);
    assert.equal(h.elements.connection.hidden, true);
    assert.equal(h.page.active, h.elements.firstPostHeading);
    assert.match(h.elements.firstPostCatalog.textContent, /New.*All posts/);
    assert.match(h.elements.firstPostFolder.textContent, /Browse Files.*\/Books\/Articles/);
    assert(!h.visibleText().includes(key));
    for (const { url, body } of h.relays) assert(!url.includes(key) && !body.includes(key));
  }
});

test('configuration becoming corrupt before the write never shows the first post screen', async () => {
  const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY }, readStatus: call => (call === 1 ? 200 : 0) });
  fill(h, ORIGIN, KEY);
  await h.click('save');
  assert.equal(h.writes.length, 0);
  assert.match(h.details(), /файл настроек повреждён/);
  assert.equal(h.elements.firstPost.hidden, true);
  assert.equal(h.elements.token.value, KEY);
});

// Mirrors drainSubstituted() in CrossPoint a2b0d48 src/util/PluginEvents.cpp:
// token, cfg, meta, event.ts, event.id, then event vars in insertion order.
// A missing sidecar leaves the literal {meta.KEY} text in place.
function substitute(template, { token, config, meta, id, ts = 0, vars }) {
  let text = template.split('{token}').join(token);
  for (const [key, value] of Object.entries(config)) text = text.split('{cfg.' + key + '}').join(value);
  for (const [key, value] of Object.entries(meta)) text = text.split('{meta.' + key + '}').join(value);
  text = text.split('{event.ts}').join(String(ts)).split('{event.id}').join(id);
  for (const [key, value] of Object.entries(vars)) text = text.split('{event.' + key + '}').join(value);
  return text;
}

// The bridge contract: event id, kind, end percent and copy code on their own
// lines, then the original SD path as the rest of the body.
function parseEventBody(body) {
  const lines = body.split('\n');
  return { id: lines[0], kind: lines[1], endPercent: lines[2], copy: lines[3], path: lines.slice(4).join('\n') };
}

function deliver(name, { meta, vars }) {
  const { request } = device.events[name];
  const options = { token: SAVED_KEY, config: { worker_url: ORIGIN, token: SAVED_KEY }, meta, id: '3fa9c21b-7', vars };
  const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, substitute(value, options)]));
  return { method: request.method, url: substitute(request.url, options), headers, body: substitute(request.body, options) };
}

test('the 0.6.0 bundle keeps the config, download method and folder on the reader', async () => {
  assert.equal(manifest.version, '0.6.0');
  assert.equal(device.version, manifest.version);
  for (const file of manifest.files) assert(statSync(new URL(file, bundle)).isFile());
  assert(statSync(new URL('manifest.json', bundle)).size < 8192);
  assert(statSync(new URL('device.json', bundle)).size < 8192);
  assert.equal(device.config.file, 'config.json');
  assert.equal(device.token.file, device.config.file);
  assert.equal(device.token.path, 'token');
  assert.match(device.browse.url, /^\{cfg\.worker_url\}\/posts\?.*layout=project/);
  assert.equal(device.browse.lists_url, '{cfg.worker_url}/lists');
  assert.equal(device.download.url, '{cfg.worker_url}/posts/{id}.epub');
  assert.equal(device.download.dest_dir, '/sponsr');
  assert.deepEqual(device.download.bundle, { base: 'base', files: 'files', subdir: '{url}' });

  const h = await ready();
  assert.equal(h.elements.versions.textContent, 'Версия плагина: ' + manifest.version + '.');
});

test('only Sponsr books request delivery on sleep from a catalog, home or the reader', () => {
  assert.deepEqual(Object.keys(device.events).sort(), ['book.downloaded', 'reader.exit', 'sleep.enter']);
  assert.deepEqual(device.events['sleep.enter'].request, device.events['reader.exit'].request);
  for (const [name, handler] of Object.entries(device.events)) {
    // The sidecar key the bridge writes into every bundle filters out other books.
    assert.equal(handler.require_meta, 'sponsr_copy', name);
    assert.equal(handler.connect, true, name);
    assert.equal(handler.download, undefined, name);
    assert.equal(handler.toast, undefined, name);
    assert.deepEqual(Object.keys(handler).sort(), ['connect', 'request', 'require_meta'], name);
    const { request } = handler;
    assert.equal(request.method, 'POST', name);
    assert.equal(request.url, '{cfg.worker_url}/events', name);
    assert.deepEqual(request.headers, { Authorization: 'Bearer {token}', 'Content-Type': 'text/plain' }, name);
    // The key travels only in the header; the path only in the body.
    assert.doesNotMatch(request.body, /\{token\}|\{cfg\./, name);
    assert.doesNotMatch(request.url, /\{token\}|\{event\.|\{meta\./, name);
  }
});

test('a download event carries its id, the copy code and the written EPUB path', () => {
  const path = '/sponsr/snmi/2026-12-16 Итоги дня [456-2].epub';
  const request = deliver('book.downloaded', {
    meta: { sponsr_copy: '77-456-2' },
    vars: { path, title: 'Итоги дня {event.id}', plugin: 'sponsr' },
  });
  assert.equal(request.method, 'POST');
  assert.equal(request.url, ORIGIN + '/events');
  assert.deepEqual(request.headers, { Authorization: 'Bearer ' + SAVED_KEY, 'Content-Type': 'text/plain' });
  assert.deepEqual(parseEventBody(request.body), { id: '3fa9c21b-7', kind: 'download', endPercent: '0', copy: '77-456-2', path });
  assert(!request.body.includes(SAVED_KEY));
  assert(!request.body.includes('Итоги дня {'), 'the post title is not sent separately');
});

test('an exit event carries the end percent and keeps the path when the sidecar moved to Read', () => {
  const book = '/sponsr/snmi/2026-12-16 Итоги дня [456-1].epub';
  const finished = deliver('reader.exit', { meta: { sponsr_copy: '77-456-1' }, vars: { book, percent: '99', end_percent: '100' } });
  assert.equal(finished.url, ORIGIN + '/events');
  assert.deepEqual(parseEventBody(finished.body), { id: '3fa9c21b-7', kind: 'exit', endPercent: '100', copy: '77-456-1', path: book });

  // CrossPoint re-reads the sidecar at the old path when it drains the queue;
  // after a move to Read the literal placeholder arrives and the bridge falls
  // back to the [postId-copy] code at the end of the original path.
  const moved = deliver('reader.exit', { meta: {}, vars: { book, percent: '100', end_percent: '100' } });
  assert.deepEqual(parseEventBody(moved.body), {
    id: '3fa9c21b-7', kind: 'exit', endPercent: '100', copy: '{meta.sponsr_copy}', path: book,
  });
  assert.match(parseEventBody(moved.body).path, /\[456-1\]\.epub$/);

  const unfinished = deliver('reader.exit', { meta: { sponsr_copy: '77-456-1' }, vars: { book, percent: '40', end_percent: '41' } });
  assert.equal(parseEventBody(unfinished.body).endPercent, '41');
});

test('the settings page is Russian, links to the guides and cannot submit natively', async () => {
  const h = await initialPage();
  const html = h.container.innerHTML;
  assert.match(html, /^<div lang="ru" class="sponsr-cp"><style>/);
  assert.match(html, /<h2>Sponsr<\/h2>/);
  for (const anchor of ['#setup', '#update', '#pages']) {
    assert(html.includes('href="https://github.com/demshin/sponsr.crosspoint-plugin/blob/v' + manifest.version + '/README.ru.md' + anchor + '"'), anchor);
  }
  for (const link of html.match(/<a [^>]*>/g)) assert.match(link, /target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /<form data-ref="form" method="post"[^>]*><fieldset data-ref="fields" disabled>/);
  assert.doesNotMatch(html, /\saction=/);
  assert.doesNotMatch(html, /<(input|select)[^>]*\sname=/);
  assert.match(html, /data-ref="token" type="password" autocomplete="off"/);
  assert.match(html, /role="status" aria-live="polite"/);
  assert.equal(h.elements.choices.hidden, false);
  assert.equal(h.elements.connection.hidden, true);
});

test('the form keeps its refs and action texts and is styled for narrow screens', async () => {
  const h = await initialPage();
  const html = h.container.innerHTML;
  const refs = [...html.matchAll(/data-ref="(\w+)"/g)].map(match => match[1]);
  assert.equal(new Set(refs).size, refs.length);
  for (const ref of [
    'form', 'fields', 'generate', 'keyBox', 'generated', 'copy', 'language', 'folder', 'address', 'originWarning', 'token', 'save', 'check',
    'status', 'details', 'helpSetup', 'helpUpdate', 'helpPages', 'versions',
  ]) assert(refs.includes(ref), ref);
  assert.match(html, /data-ref="generate">Сгенерировать ключ<\/button>/);
  assert.match(html, /data-ref="copy">Скопировать<\/button>/);
  assert.match(html, /<button type="submit" class="[^"]*\bsponsr-cp-primary\b[^"]*" data-ref="save">Проверить и сохранить<\/button>/);
  assert.match(html, /<button type="button" class="sponsr-cp-button" data-ref="check">Проверить подключение<\/button>/);
  for (const ref of ['generated', 'address', 'token']) {
    assert.match(html, new RegExp('<input class="sponsr-cp-input[^"]*" data-ref="' + ref + '"'), ref);
  }
  for (const label of ['Новый ключ', 'Адрес моста', 'Ключ моста']) {
    assert(html.includes('<span class="sponsr-cp-label">' + label + '</span><input '), label);
  }
  assert.doesNotMatch(html, /\sstyle="/);
  assert.match(html, /остаётся в нём до проверки и сохранения/);
  assert.match(html, /Сохрани копию в менеджере паролей/);
  assert.match(html, /ни плагин, ни Cloudflare не покажут ключ/);
  assert.match(html, /При проверке ридер передаёт ключ только твоему мосту/);

  const css = /<style>([^<]*)<\/style>/.exec(html)[1];
  assert.match(css, /\.sponsr-cp \[hidden\]\{display:none!important\}/);
  assert.match(css, /\.sponsr-cp fieldset\{border:0;margin:0;padding:0;min-width:0\}/);
  assert.match(css, /\.sponsr-cp input\.sponsr-cp-input\{[^}]*width:100%!important/);
  assert.match(css, /\.sponsr-cp\{background:#fff;/);
  assert.match(css, /\.sponsr-cp button\.sponsr-cp-primary\{background:#4a7a62;color:#fff\}/);
  assert.match(css, /\.sponsr-cp button\.sponsr-cp-link\{[^}]*min-height:44px/);
  assert.match(css, /\.sponsr-cp a\.sponsr-cp-deploy\{[^}]*min-height:44px/);
  assert.match(css, /@media \(max-width:480px\)\{[^@]*flex-direction:column[^@]*button\.sponsr-cp-button\{width:100%\}/);
  // Every rule stays inside the card so other plugins and web.css are untouched.
  for (const rule of css.replace(/@media[^{]*\{/, '').split('}').filter(Boolean)) {
    for (const selector of rule.split('{')[0].split(',')) assert.match(selector.trim(), /^\.sponsr-cp\b/, selector);
  }
});

test('the form stays inert until the saved settings are read', async () => {
  const h = harness({ gate: true });
  assert.equal(h.elements.fields.disabled, true);
  fill(h, ORIGIN, KEY);
  const event = await h.fire('form', 'submit');
  assert(event.defaultPrevented);
  await h.fire('check', 'click');
  await h.fire('generate', 'click');
  assert.equal(h.relays.length, 0);
  assert.equal(h.elements.generated.value, '');
  h.release();
  await h.ready;
  assert.equal(h.elements.fields.disabled, false);
});

test('the key is sent only after the address answers as the Sponsr bridge', async () => {
  const cases = [
    [ORIGIN, ok({ service: 'something-else' }), /не мост Sponsr \(HTTP 200\)/, 'helpSetup'],
    [ORIGIN, reply(404, 'Not found'), /HTTP 404/, 'helpSetup'],
    [ORIGIN, reply(522, '<html>'), /HTTP 522/, 'helpSetup'],
    [ORIGIN, () => { throw new Error('offline'); }, /workers\.dev недоступны/, 'helpPages'],
    ['https://bridge.example.com', () => { throw new Error('offline'); }, /Wi-Fi/, 'helpSetup'],
    ['https://bridge.example.com', reply(0, ''), /не смог связаться/, 'helpSetup'],
  ];
  for (const [origin, answer, cause, help] of cases) {
    const h = await ready({ relay: bridge({ service: answer }) });
    fill(h, origin, KEY);
    await h.click('save');
    assert.equal(h.relays.length, 1);
    assert.equal(h.relays[0].url, origin + '/');
    assert.equal(h.relays[0].headers.Authorization, undefined);
    assert.equal(h.writes.length, 0);
    assert.match(h.details(), /Этап: связь с мостом\./);
    assert.match(h.details(), cause);
    assert.match(h.details(), /Что сделать:/);
    for (const ref of HELP_REFS) assert.equal(h.elements[ref].hidden, ref !== help, ref);
    assert.equal(h.elements.token.value, KEY);
    assert.equal(h.elements.fields.disabled, false);
  }
});

test('connecting a fresh reader to an existing bridge explains the default reading path', async () => {
  const h = await ready();
  fill(h, ORIGIN, KEY);
  await h.click('save');
  assert.equal(h.elements.firstPost.hidden, false);
  assert.match(h.elements.firstPostCatalog.textContent, /Plugins → Sponsr → «Новые».*«Вся лента»/);
  assert.match(h.elements.firstPostFolder.textContent, /\/sponsr/);
});

test('saving writes the checked bridge and keeps fields from an older config', async () => {
  const h = await ready({ config: { worker_url: 'https://old.example/', token: SAVED_KEY, legacy: 'keep' } });
  fill(h, ' bridge.example.workers.dev/ ', KEY);
  await h.click('save');
  assert.deepEqual(h.relays.map(request => [request.method, request.url, request.headers.Authorization]), [
    ['GET', ORIGIN + '/', undefined],
    ['GET', ORIGIN + '/lists', 'Bearer ' + KEY],
  ]);
  assert.deepEqual(h.writes, [[PATH, { catalog_language: 'ru', worker_url: ORIGIN, token: KEY, legacy: 'keep' }]]);
  assert.match(h.status(), /^Настройки сохранены\. Проектов в подписках: 2\./);
  assert.match(h.details(), /все функции плагина/);
  assert.equal(h.elements.connection.hidden, false);
  assert.equal(h.elements.firstPost.hidden, true);
  assert.equal(h.elements.helpUpdate.hidden, true);
  assert.equal(h.elements.versions.textContent, 'Версия плагина: 0.6.0. Версия моста: 0.6.0.');
  assert.equal(h.elements.token.value, '');
  assert.match(h.elements.token.placeholder, /Ключ сохранён/);
  assert.equal(h.elements.address.value, ORIGIN);
  for (const url of [...h.relays.map(request => request.url), ...h.fetches]) assert(!url.includes(KEY));
  assert(!h.visibleText().includes(KEY));
});

test('the saved key is never displayed and is reused only for the same bridge', async () => {
  const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  assert.equal(h.elements.address.value, ORIGIN);
  assert.equal(h.elements.token.value, '');
  assert.match(h.elements.token.placeholder, /Ключ сохранён/);
  assert.match(h.status(), /Мост настроен/);
  assert(!h.visibleText().includes(SAVED_KEY));

  await h.click('check');
  assert.equal(h.relays.length, 2);
  assert.equal(h.relays[1].headers.Authorization, 'Bearer ' + SAVED_KEY);
  assert.equal(h.writes.length, 0);
  assert.match(h.status(), /^Подключение работает\. Проектов в подписках: 2\./);
  assert(!h.visibleText().includes(SAVED_KEY));

  h.elements.address.value = 'https://other.example';
  await h.click('check');
  assert.equal(h.relays.length, 2);
  assert.match(h.details(), /другому адресу моста/);
  assert.equal(h.elements.token.getAttribute('aria-invalid'), 'true');
  assert.equal(h.page.active, h.elements.token);
});

test('changing the saved address shows a warning, keeps the saved key back and needs no confirmation', async () => {
  const NEW_ORIGIN = 'https://sponsr.example.pages.dev';
  const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  const warning = h.elements.originWarning;
  assert.equal(warning.hidden, true);
  const fetched = h.fetches.length;

  // The same bridge written differently is routine use: no warning.
  for (const variant of [ORIGIN + '/', ' bridge.example.workers.dev ', 'BRIDGE.example.workers.dev']) {
    h.elements.address.value = variant;
    await h.fire('address', 'input');
    assert.equal(warning.hidden, true, variant);
  }

  h.elements.address.value = NEW_ORIGIN;
  await h.fire('address', 'input');
  assert.equal(warning.hidden, false);
  assert.equal(h.elements.token.placeholder, '');
  // Placed right under the address field and announced once when it appears.
  assert.match(h.container.innerHTML, /data-ref="address"[^>]*><\/label><p class="sponsr-cp-warning" data-ref="originWarning" role="alert" hidden>/);
  assert.match(h.container.innerHTML, /\.sponsr-cp \.sponsr-cp-warning\{[^}]*border:[^}]*background:/);
  const text = warning.textContent;
  assert(text.includes(ORIGIN), 'names the saved bridge');
  assert.match(text, /только если это другой адрес того же личного моста/);
  assert.match(text, /Pages/);
  assert.match(text, /свой домен/);
  assert.match(text, /названия и статусы уже скачанных статей/);
  assert.match(text, /Сначала синхронизируй/);
  assert.match(text, /Сохранённый ключ на новый адрес не отправляется/);
  assert.match(text, /ключ того же Worker вручную, даже для Pages/);
  // Typing never touches the bridge, the SD card or the event queue.
  assert.equal(h.relays.length, 0);
  assert.equal(h.fetches.length, fetched);

  // The saved key stays back: nothing is sent to the new origin without a typed key.
  await h.click('check');
  assert.equal(h.relays.length, 0);
  assert.match(h.details(), /другому адресу моста/);
  assert.match(h.details(), /из менеджера паролей/);
  assert.match(h.details(), /Открыть мастер настройки.*Настроить с нуля.*замени BRIDGE_TOKEN в том же Worker/);
  assert.equal(warning.hidden, false);

  // With the key of that bridge one submit saves it, with no extra confirmation.
  h.elements.token.value = KEY;
  await h.click('save');
  assert.deepEqual(h.relays.map(request => [request.url, request.headers.Authorization]), [
    [NEW_ORIGIN + '/', undefined],
    [NEW_ORIGIN + '/lists', 'Bearer ' + KEY],
  ]);
  assert(!h.relays.some(request => request.headers.Authorization === 'Bearer ' + SAVED_KEY));
  assert.deepEqual(h.writes, [[PATH, { catalog_language: 'ru', worker_url: NEW_ORIGIN, token: KEY }]]);
  assert.match(h.status(), /^Настройки сохранены/);
  assert(!h.fetches.some(url => /events/.test(url)), 'the event queue is never read');
  // The new address is now the saved one; going back to the old one warns again.
  assert.equal(h.elements.connection.hidden, false);
  assert.equal(h.elements.firstPost.hidden, true);
  assert.equal(warning.hidden, true);
  h.elements.address.value = ORIGIN;
  await h.fire('address', 'input');
  assert.equal(warning.hidden, false);
  assert(warning.textContent.includes(NEW_ORIGIN));

  // A value set without an input event is still caught before the check.
  const quiet = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  quiet.elements.address.value = NEW_ORIGIN;
  quiet.elements.token.value = KEY;
  await quiet.click('check');
  assert.equal(quiet.elements.originWarning.hidden, false);
  assert.match(quiet.status(), /^Подключение работает/);

  // Clearing or breaking the address, or generating a key, hides it.
  for (const value of ['', 'http://other.example']) {
    h.elements.address.value = value;
    await h.fire('address', 'input');
    assert.equal(warning.hidden, true, value);
  }
  quiet.elements.address.value = NEW_ORIGIN;
  await showKeyStep(quiet);
  await quiet.click('generate');
  assert.equal(quiet.elements.address.value, NEW_ORIGIN);
  assert.equal(quiet.elements.originWarning.hidden, false);
  quiet.elements.address.value = ORIGIN;
  await quiet.click('generate');
  assert.equal(quiet.elements.address.value, '');
  assert.equal(quiet.elements.originWarning.hidden, true);

  // A legacy non-HTTPS address still counts as the saved bridge.
  const legacy = await ready({ config: { worker_url: 'http://old.example', token: SAVED_KEY } });
  await legacy.fire('address', 'input');
  assert.equal(legacy.elements.originWarning.hidden, true);
  legacy.elements.address.value = 'https://old.example';
  await legacy.fire('address', 'input');
  assert.equal(legacy.elements.originWarning.hidden, false);
  assert(legacy.elements.originWarning.textContent.includes('http://old.example'));
});

test('without a saved address there is nothing to warn about', async () => {
  for (const config of [undefined, {}, { token: SAVED_KEY }, { worker_url: '' }]) {
    const h = await ready({ config });
    h.elements.address.value = ORIGIN;
    await h.fire('address', 'input');
    h.elements.token.value = KEY;
    await h.click('save');
    assert.equal(h.elements.originWarning.hidden, true, JSON.stringify(config));
    assert.equal(h.writes.length, 1, JSON.stringify(config));
  }
});

test('a repeated submit while checking runs one check and one write', async () => {
  const h = await ready();
  fill(h, ORIGIN, KEY);
  await Promise.all([h.fire('form', 'submit'), h.fire('form', 'submit'), h.fire('check', 'click')]);
  assert.equal(h.relays.length, 2);
  assert.equal(h.writes.length, 1);
});

test('bridge errors name the stage, the cause and the fix and keep the typed settings', async () => {
  const cases = [
    [reply(401, { code: 'BAD_KEY', error: 'x' }), [/мост не принял ключ/, /BRIDGE_TOKEN/], 'helpKeyRecovery'],
    [reply(502, { code: 'SESSION_REJECTED', error: 'x' }), [/Sponsr не принял сессию/, /SPONSR_SESSION/], 'helpSess'],
    [reply(503, { code: 'NOT_CONFIGURED', error: 'x' }),
      [/замени значения из примера/, /BRIDGE_TOKEN вставь ключ из плагина/, /SPONSR_SESSION — значение SESS/,
        /Сессию вводи только в Worker/, /новый ключ, сохрани его и на ридере/], 'helpDeploy'],
    [reply(429, { code: 'RATE_LIMITED', error: 'x' }), [/Подожди несколько минут/], null],
    [reply(502, { code: 'UPSTREAM_ERROR', error: 'x' }), [/Sponsr не ответил/], null],
    [reply(502, { code: 'BAD_RESPONSE', error: 'x' }), [/неизвестном формате/], 'helpUpdate'],
    [reply(401, { error: 'Неверный ключ моста.' }), [/мост не принял ключ/, /BRIDGE_TOKEN/], 'helpKeyRecovery'],
    [reply(503, { error: 'Мост не настроен.' }), [/HTTP 503/], 'helpUpdate'],
    [reply(500, { code: 'SOMETHING_NEW', error: 'Новое пояснение.' }), [/HTTP 500/], 'helpUpdate'],
    [reply(503, { error: 'Sponsr ограничил частоту запросов. Повторите позже.' }),
      [/временно ограничил частоту запросов/, /Подожди несколько минут/], null],
    [ok({ lists: [] }), [/неизвестном формате/], 'helpUpdate'],
    // The 0.4.0 catalog: "Вся лента" first and no history lists.
    [ok({ lists: LISTS.lists.slice(1, 4) }), [/неизвестном формате/], 'helpUpdate'],
    [ok({ lists: [LISTS.lists[1], LISTS.lists[0], ...LISTS.lists.slice(2)] }), [/неизвестном формате/], 'helpUpdate'],
    [ok({ lists: [...LISTS.lists.slice(0, 4), LISTS.lists[5], LISTS.lists[4]] }), [/неизвестном формате/], 'helpUpdate'],
    [ok({ lists: LISTS.lists.slice(0, 5) }), [/неизвестном формате/], 'helpUpdate'],
    [ok({ lists: [...LISTS.lists.slice(0, 2), { id: 'x1', title: 'Проект' }, ...LISTS.lists.slice(4)] }),
      [/неизвестном формате/], 'helpUpdate'],
    [ok({ lists: [...LISTS.lists.slice(0, 2), { id: 12 }, ...LISTS.lists.slice(4)] }), [/неизвестном формате/], 'helpUpdate'],
    [ok({ lists: [...LISTS.lists.slice(0, 2), { id: 12, title: '  ' }, ...LISTS.lists.slice(4)] }),
      [/неизвестном формате/], 'helpUpdate'],
    [ok({ lists: [...LISTS.lists.slice(0, 2), { id: 12, title: 12 }, ...LISTS.lists.slice(4)] }),
      [/неизвестном формате/], 'helpUpdate'],
    [ok('not json'), [/неизвестном формате/], 'helpUpdate'],
    [() => { throw new Error('offline'); }, [/связь с мостом прервалась/], null],
  ];
  for (const [answer, patterns, help] of cases) {
    const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY }, relay: bridge({ lists: answer }) });
    fill(h, ORIGIN, KEY);
    await h.click('save');
    assert.equal(h.writes.length, 0);
    assert.equal(h.status(), 'Не сохранено. Прежние настройки не изменены.');
    assert.match(h.details(), /^Этап: доступ к Sponsr и список проектов\./);
    for (const pattern of patterns) assert.match(h.details(), pattern);
    assert.match(h.details(), /Что сделать:/);
    for (const ref of HELP_REFS) assert.equal(h.elements[ref].hidden, ref !== help, ref);
    assert.equal(h.elements.address.value, ORIGIN);
    assert.equal(h.elements.token.value, KEY);
    assert.equal(h.elements.fields.disabled, false);
  }
});

test('a bridge without its post history names that stage and does not save', async () => {
  const h = await ready({
    config: { worker_url: ORIGIN, token: SAVED_KEY },
    relay: bridge({ lists: reply(503, { code: 'HISTORY_UNAVAILABLE', error: 'x' }) }),
  });
  fill(h, ORIGIN, KEY);
  await h.click('save');
  assert.equal(h.writes.length, 0);
  assert.equal(h.status(), 'Не сохранено. Прежние настройки не изменены.');
  assert.match(h.details(), /^Этап: история постов\./);
  assert.match(h.details(), /не смог открыть историю постов/);
  assert.match(h.details(), /Что сделать: .*D1/);
  assert.doesNotMatch(h.details(), /HTTP 503|Код ошибки|Мост сообщил/);
  assert.equal(h.elements.helpD1.hidden, false);
  assert.equal(h.elements.token.value, KEY);
});

test('each locale links connection failures to the relevant recovery instructions', async () => {
  for (const languages of [['en'], ['ru']]) {
    const ru = languages[0] === 'ru';
    const guide = ru ? '/blob/v0.6.0/README.ru.md' : '/tree/v0.6.0';
    const assertHelp = (h, ref, anchor) => {
      assert.equal(h.elements[ref].hidden, false);
      const link = new RegExp('data-ref="' + ref + '"[^>]*><a [^>]*href="([^"]+)"').exec(h.container.innerHTML);
      assert(link[1].endsWith(guide + '#' + anchor), link[1]);
    };
    for (const [status, code, ref, anchor] of [
      [401, 'BAD_KEY', 'helpKeyRecovery', 'key-recovery'],
      [502, 'SESSION_REJECTED', 'helpSess', 'sess'],
      [503, 'HISTORY_UNAVAILABLE', 'helpD1', 'd1'],
    ]) {
      const h = await ready({ languages, config: { worker_url: ORIGIN, token: SAVED_KEY }, relay: bridge({ lists: reply(status, { code }) }) });
      await h.click('check');
      assertHelp(h, ref, anchor);
      if (code === 'BAD_KEY') assert.match(h.details(), ru ? /мастер настройки.*Настроить с нуля/ : /setup wizard.*Set up from scratch/);
    }
    const missingKey = await ready({ languages, config: { worker_url: ORIGIN } });
    await missingKey.click('check');
    assertHelp(missingKey, 'helpKeyRecovery', 'key-recovery');
    assert.match(missingKey.details(), ru ? /Назад.*Настроить с нуля/ : /Back.*Set up from scratch/);
  }
});

test('a working bridge reports its history and counts only projects', async () => {
  const h = await ready();
  fill(h, ORIGIN, KEY);
  await h.click('check');
  assert.equal(h.status(), 'Подключение работает. Проектов в подписках: 2.');
  assert.match(h.details(), /✓ История постов доступна\./);
  assert.match(h.details(), /Скачивание поста проверь на ридере/);
  assert.match(h.details(), /при следующем подключении к Wi-Fi/);

  const none = await ready({ relay: bridge({ lists: ok({ lists: [...LISTS.lists.slice(0, 2), ...LISTS.lists.slice(4)] }) }) });
  fill(none, ORIGIN, KEY);
  await none.click('check');
  assert.equal(none.status(), 'Подключение работает. Проектов в подписках: 0.');

  const numeric = await ready({
    relay: bridge({ lists: ok({ lists: [...LISTS.lists.slice(0, 2), { id: 13, title: 'Проект В' }, ...LISTS.lists.slice(4)] }) }),
  });
  fill(numeric, ORIGIN, KEY);
  await numeric.click('check');
  assert.equal(numeric.status(), 'Подключение работает. Проектов в подписках: 1.');
});

test('a 0.3.0 bridge rate limit asks to retry later, not to update the bridge', async () => {
  const legacy = await ready({
    relay: bridge({ lists: reply(503, { error: 'Sponsr ограничил частоту запросов. Повторите позже.' }) }),
  });
  fill(legacy, ORIGIN, KEY);
  await legacy.click('check');
  assert.match(legacy.details(), /Sponsr временно ограничил частоту запросов\./);
  assert.match(legacy.details(), /Что сделать: Подожди несколько минут и повтори проверку\./);
  assert.doesNotMatch(legacy.details(), /[Оо]бнови мост|HTTP 503|Мост сообщил/);
  assert.equal(legacy.elements.helpUpdate.hidden, true);

  // Only that exact text is recognised; other 503 answers stay unknown.
  const other = await ready({ relay: bridge({ lists: reply(503, { error: 'Sponsr ограничил что-то ещё.' }) }) });
  fill(other, ORIGIN, KEY);
  await other.click('check');
  assert.match(other.details(), /HTTP 503/);
  assert.equal(other.elements.helpUpdate.hidden, false);
});

test('the bridge version is reset for each check and shown right after GET /', async () => {
  let service = ok({ service: 'sponsr-crosspoint', version: '0.4.0', capabilities: ['catalog', 'bundle', 'epub', 'images'] });
  let lists = () => ok(LISTS);
  const h = await ready({ relay: bridge({ service: () => service, lists: () => lists() }) });
  const versions = () => h.elements.versions.textContent;
  fill(h, ORIGIN, KEY);
  await h.click('check');
  assert.equal(versions(), 'Версия плагина: 0.6.0. Версия моста: 0.4.0.');

  service = ok(SERVICE);
  let answer;
  lists = () => new Promise(resolve => { answer = resolve; });
  const pending = h.click('check');
  while (!answer) await new Promise(resolve => setImmediate(resolve));
  assert.equal(versions(), 'Версия плагина: 0.6.0. Версия моста: 0.6.0.');
  answer(reply(401, { code: 'BAD_KEY', error: 'x' }));
  await pending;
  assert.match(h.details(), /мост не принял ключ/);
  assert.equal(versions(), 'Версия плагина: 0.6.0. Версия моста: 0.6.0.');

  service = reply(404, 'Not found');
  await h.click('check');
  assert.equal(versions(), 'Версия плагина: 0.6.0.');

  service = ok(SERVICE);
  lists = () => ok(LISTS);
  await h.click('check');
  h.elements.address.value = '';
  await h.click('check');
  assert.match(h.details(), /не указан адрес/);
  assert.equal(versions(), 'Версия плагина: 0.6.0.');
});

test('untrusted bridge diagnostics cannot display a key or session value', async () => {
  const secret = '01234567890123456789012345678901';
  const h = await ready({ relay: bridge({
    service: ok({ ...SERVICE, version: '0.6.0' + secret }),
    lists: reply(500, { code: 'FAILED_' + SAVED_KEY, error: 'Bad token ' + KEY + ' session ' + secret }),
  }) });
  fill(h, ORIGIN, KEY);
  await h.click('check');
  assert.equal(h.status(), 'Проверка не пройдена.');
  assert.match(h.details(), /HTTP 500/);
  assert.match(h.elements.versions.textContent, /Версия моста: неизвестна/);
  assert(!h.details().includes(KEY));
  assert(!h.details().includes(SAVED_KEY));
  assert(!h.visibleText().includes(secret));
});

test('a key pasted in the bridge address never reaches a URL', async () => {
  const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  for (const value of [SAVED_KEY, 'https://' + KEY + '.example', 'https://' + KEY + '@bridge.example']) {
    fill(h, value, KEY);
    await h.click('check');
    assert.match(h.details(), /адрес моста/);
    assert.equal(h.relays.length, 0, value);
    assert.equal(h.writes.length, 0, value);
    assert(!h.details().includes(KEY));
    assert(!h.details().includes(SAVED_KEY));
  }
});

test('a bridge without post history stops before the key is sent and asks for a bridge update', async () => {
  const cases = [
    [{ service: 'sponsr-crosspoint' }, 'неизвестна', [/история постов/, /каталог подписок/, /скачивание EPUB на ридер/]],
    [{ service: 'sponsr-crosspoint', version: '0.4.0', capabilities: ['catalog', 'bundle', 'epub', 'images'] }, '0.4.0',
      [/история постов/]],
    [{ ...SERVICE, capabilities: ['catalog', 'images', 'history'] }, '0.6.0', [/скачивание EPUB на ридер/]],
  ];
  for (const [answer, version, missing] of cases) {
    const label = JSON.stringify(answer);
    const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY }, relay: bridge({ service: ok(answer) }) });
    fill(h, ORIGIN, KEY);
    await h.click('save');
    assert.deepEqual(h.relays.map(request => request.url), [ORIGIN + '/'], label);
    assert.equal(h.relays[0].headers.Authorization, undefined, label);
    assert.equal(h.writes.length, 0, label);
    assert.equal(h.status(), 'Не сохранено. Прежние настройки не изменены.', label);
    assert.match(h.details(), /^Этап: связь с мостом\./, label);
    assert.match(h.details(), /мост не поддерживает функции, нужные плагину 0\.6\.0:/, label);
    for (const pattern of missing) assert.match(h.details(), pattern, label);
    assert.doesNotMatch(h.details(), /иллюстрации в EPUB/, label);
    assert.match(h.details(), /Что сделать: Обнови мост до версии 0\.6\.0/, label);
    assert.match(h.details(), /Ключ не отправлялся/, label);
    assert.equal(h.elements.versions.textContent, 'Версия плагина: 0.6.0. Версия моста: ' + version + '.', label);
    for (const ref of HELP_REFS) assert.equal(h.elements[ref].hidden, ref !== 'helpUpdate', ref);
    assert.equal(h.elements.token.value, KEY, label);
    assert.equal(h.elements.fields.disabled, false, label);
  }
});

test('missing illustrations and different versions only add a hint about which part to update', async () => {
  const noImages = await ready({
    relay: bridge({
      service: ok({ ...SERVICE, capabilities: ['catalog', 'bundle', 'epub', 'history'] }),
      lists: ok({ ...LISTS, truncated: true }),
    }),
  });
  fill(noImages, ORIGIN, KEY);
  await noImages.click('save');
  assert.equal(noImages.writes.length, 1);
  assert.match(noImages.details(), /Для функции «иллюстрации в EPUB» нужно обновить мост\./);
  assert.match(noImages.details(), /Текст постов скачивается и без этого\./);
  assert.match(noImages.details(), /не все проекты/);
  assert.doesNotMatch(noImages.details(), /версии|плагин Sponsr/);
  assert.equal(noImages.elements.helpUpdate.hidden, false);

  const older = await ready({ relay: bridge({ service: ok({ ...SERVICE, version: '0.5.2' }) }) });
  fill(older, ORIGIN, KEY);
  await older.click('save');
  assert.equal(older.writes.length, 1);
  assert.match(older.details(), /все функции плагина/);
  assert.match(older.details(), /Мост 0\.5\.2 старше плагина 0\.6\.0: обнови мост до версии 0\.6\.0\./);
  assert.equal(older.elements.helpUpdate.hidden, false);

  const newer = await ready({ relay: bridge({ service: ok({ ...SERVICE, version: '0.6.1' }) }) });
  fill(newer, ORIGIN, KEY);
  await newer.click('check');
  assert.match(newer.status(), /^Подключение работает/);
  assert.match(newer.details(), /все функции плагина/);
  assert.match(newer.details(), /Мост 0\.6\.1 новее плагина 0\.6\.0: обнови плагин Sponsr до версии 0\.6\.1\./);
  assert.equal(newer.elements.helpUpdate.hidden, true);

  // Numbers compare as numbers, not text.
  const tenth = await ready({ relay: bridge({ service: ok({ ...SERVICE, version: '0.10.0' }) }) });
  fill(tenth, ORIGIN, KEY);
  await tenth.click('check');
  assert.match(tenth.details(), /Мост 0\.10\.0 новее плагина/);

  const same = await ready();
  fill(same, ORIGIN, KEY);
  await same.click('check');
  assert.doesNotMatch(same.details(), /старше|новее/);
  assert.equal(same.elements.helpUpdate.hidden, true);
});

test('SD failures keep the previous settings and the typed key', async () => {
  const writeFails = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY }, writeError: true });
  fill(writeFails, ORIGIN, KEY);
  await writeFails.click('save');
  assert.equal(writeFails.writes.length, 0);
  assert.match(writeFails.details(), /^Этап: сохранение на SD-карту\./);
  assert.match(writeFails.details(), /не удалось записать настройки/);
  assert.equal(writeFails.elements.token.value, KEY);
  assert.equal(writeFails.elements.fields.disabled, false);
  writeFails.elements.token.value = '';
  await writeFails.click('check');
  assert.equal(writeFails.relays.at(-1).headers.Authorization, 'Bearer ' + SAVED_KEY);

  const readFails = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY }, readFails: call => call === 1 });
  fill(readFails, ORIGIN, KEY);
  await readFails.click('save');
  assert.equal(readFails.writes.length, 0);
  assert.match(readFails.details(), /не удалось прочитать текущие настройки/);
  assert.equal(readFails.elements.token.value, KEY);

  // Only 404 means "no config yet"; a server error on the re-read must not drop stored fields.
  for (const status of [500, 403, 503]) {
    const serverError = await ready({
      config: { worker_url: ORIGIN, token: SAVED_KEY, legacy: 'keep' }, readStatus: call => (call === 1 ? status : 0),
    });
    fill(serverError, ORIGIN, KEY);
    await serverError.click('save');
    assert.equal(serverError.writes.length, 0, String(status));
    assert.equal(serverError.status(), 'Не сохранено. Прежние настройки не изменены.');
    assert.match(serverError.details(), /^Этап: сохранение на SD-карту\./);
    assert.match(serverError.details(), /не удалось прочитать текущие настройки/);
    assert.equal(serverError.elements.token.value, KEY);
    assert.equal(serverError.elements.fields.disabled, false);
  }

  const loadError = await initialPage({ config: { worker_url: ORIGIN, token: SAVED_KEY }, readStatus: call => (call === 0 ? 500 : 0) });
  assert.match(loadError.status(), /Не удалось прочитать сохранённые настройки/);
  await loadError.click('retryRead');
  fill(loadError, ORIGIN, KEY);
  await loadError.click('save');
  assert.deepEqual(loadError.writes, [[PATH, { catalog_language: 'ru', worker_url: ORIGIN, token: KEY }]]);
});

test('the address and key are validated before any request', async () => {
  const h = await ready();
  const cases = [
    ['', KEY, 'address', /не указан адрес/],
    ['http://bridge.example', KEY, 'address', /https:\/\//],
    ['https://bridge.example/lists', KEY, 'address', /путь/],
    ['https://bridge.example/?key=1', KEY, 'address', /путь/],
    ['https://user@bridge.example', KEY, 'address', /путь/],
    ['https://bridge.example', '', 'token', /не указан ключ/],
    ['https://bridge.example', 'short', 'token', /32–128/],
    ['https://bridge.example', KEY + ' x', 'token', /32–128/],
  ];
  for (const [address, token, field, cause] of cases) {
    fill(h, address, token);
    await h.click('save');
    assert.equal(h.relays.length, 0, address);
    assert.match(h.details(), /^Этап: адрес и ключ\./);
    assert.match(h.details(), cause);
    assert.equal(h.elements[field].getAttribute('aria-invalid'), 'true');
    assert.equal(h.page.active, h.elements[field]);
    assert.equal(h.elements[token ? 'helpSetup' : 'helpKeyRecovery'].hidden, false);
  }
});

test('the key generator uses the browser CSPRNG and copies on a plain-HTTP page', async () => {
  const h = await ready({ secure: false, clipboard: true });
  await showKeyStep(h);
  await h.click('generate');
  const first = h.elements.generated.value;
  assert.match(first, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(h.elements.token.value, first);
  assert.equal(h.elements.keyBox.hidden, false);
  assert.equal(h.randomCalls(), 1);
  assert.equal(h.page.active, h.elements.generated);
  assert(h.elements.generated.selected);
  assert.match(h.status(), /BRIDGE_TOKEN/);
  await h.click('generate');
  assert.notEqual(h.elements.generated.value, first);

  await h.click('copy');
  assert.deepEqual(h.copyCalls, ['copy']);
  assert.deepEqual(h.clipboardWrites, []);
  assert.equal(h.status(), 'Ключ скопирован.');

  h.elements.generated.selected = false;
  await h.fire('generated', 'focus');
  assert(h.elements.generated.selected);

  const manual = await ready({ execCopy: false });
  await showKeyStep(manual);
  await manual.click('generate');
  manual.elements.generated.selected = false;
  await manual.click('copy');
  assert.match(manual.status(), /выдели его вручную/);
  assert(manual.elements.generated.selected);

  const secure = await ready({ secure: true, clipboard: true });
  await showKeyStep(secure);
  await secure.click('generate');
  await secure.click('copy');
  assert.deepEqual(secure.clipboardWrites, [secure.elements.generated.value]);
  assert.deepEqual(secure.copyCalls, []);

  const missing = await ready({ noCrypto: true });
  await showKeyStep(missing);
  await missing.click('generate');
  assert.equal(missing.elements.generated.value, '');
  assert.equal(missing.elements.token.value, '');
  assert.match(missing.status(), /не умеет создавать случайный ключ/);

  const replacing = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  await showKeyStep(replacing);
  await replacing.click('generate');
  assert.match(replacing.status(), /После замены BRIDGE_TOKEN сохрани новый ключ и на ридере/);
});

test('a new key never reaches the saved bridge through its still-filled address', async () => {
  const NEW_ORIGIN = 'https://bridge-b.example.workers.dev';
  const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY, legacy: 'keep' } });
  const versions = () => h.elements.versions.textContent;
  await h.click('check');
  assert.equal(versions(), 'Версия плагина: 0.6.0. Версия моста: 0.6.0.');
  const checked = h.relays.length;

  await showKeyStep(h);
  await h.click('generate');
  const key = h.elements.generated.value;
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(h.elements.token.value, key);
  assert.equal(h.elements.address.value, '');
  assert.match(h.status(), /После замены BRIDGE_TOKEN сохрани новый ключ и на ридере/);
  assert.match(h.details(), /Поле «Адрес моста» очищено/);
  assert.match(h.details(), /Введи адрес снова/);
  assert.equal(versions(), 'Версия плагина: 0.6.0.');
  assert.equal(h.page.active, h.elements.generated);
  assert.equal(h.relays.length, checked);
  assert.equal(h.writes.length, 0);

  // An accidental check right after generation stops before any request.
  await connectFromKeyStep(h);
  await h.click('check');
  await h.click('save');
  assert.equal(h.relays.length, checked);
  assert.equal(h.writes.length, 0);
  assert.match(h.details(), /не указан адрес/);

  h.elements.address.value = NEW_ORIGIN;
  await h.click('save');
  assert.deepEqual(h.writes, [[PATH, { catalog_language: 'ru', worker_url: NEW_ORIGIN, token: key, legacy: 'keep' }]]);
  for (const request of h.relays) {
    if (request.headers.Authorization === 'Bearer ' + key) assert(request.url.startsWith(NEW_ORIGIN + '/'), request.url);
  }
  assert(!h.relays.some(request => request.url === ORIGIN + '/lists' && request.headers.Authorization !== 'Bearer ' + SAVED_KEY));

  // The bridge saved in this session is now the one protected from the next key.
  await showKeyStep(h);
  await h.click('generate');
  assert.equal(h.elements.address.value, '');
  assert.match(h.details(), /Поле «Адрес моста» очищено/);
});

test('generating a key clears only an address that points at the saved bridge', async () => {
  const NEW_ORIGIN = 'https://bridge-b.example.workers.dev';
  // The same bridge written differently is still the saved bridge.
  for (const variant of [ORIGIN + '/', ' bridge.example.workers.dev ', 'BRIDGE.example.workers.dev']) {
    const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
    h.elements.address.value = variant;
    await showKeyStep(h);
    await h.click('generate');
    assert.equal(h.elements.address.value, '', variant);
  }

  const legacy = await ready({ config: { worker_url: 'http://old.example', token: SAVED_KEY } });
  assert.equal(legacy.elements.address.value, 'http://old.example');
  await showKeyStep(legacy);
  await legacy.click('generate');
  assert.equal(legacy.elements.address.value, '');

  // A new address typed before generating stays, and so does the shown version.
  const typed = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  typed.elements.address.value = NEW_ORIGIN;
  await typed.click('check');
  assert.equal(typed.elements.versions.textContent, 'Версия плагина: 0.6.0.');
  typed.elements.token.value = KEY;
  await typed.click('check');
  const versions = typed.elements.versions.textContent;
  assert.equal(versions, 'Версия плагина: 0.6.0. Версия моста: 0.6.0.');
  await showKeyStep(typed);
  await typed.click('generate');
  assert.equal(typed.elements.address.value, NEW_ORIGIN);
  assert.equal(typed.elements.versions.textContent, versions);
  assert.match(typed.status(), /На ридере пока сохранён прежний ключ/);
  assert.equal(typed.details(), '');
  assert.equal(typed.writes.length, 0);

  const emptied = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  emptied.elements.address.value = '';
  await showKeyStep(emptied);
  await emptied.click('generate');
  assert.equal(emptied.elements.address.value, '');
  assert.equal(emptied.details(), '');
});

test('on a fresh install, generating keeps the typed address, the version and the first-setup texts', async () => {
  for (const config of [undefined, {}, { token: '' }]) {
    const h = await ready({ config });
    assert.equal(h.elements.address.value, '');
    h.elements.address.value = ORIGIN;
    h.elements.token.value = KEY;
    await h.click('check');
    const versions = h.elements.versions.textContent;
    assert.equal(versions, 'Версия плагина: 0.6.0. Версия моста: 0.6.0.');
    await showKeyStep(h);
    await h.click('generate');
    assert.equal(h.elements.address.value, ORIGIN);
    assert.equal(h.elements.versions.textContent, versions);
    assert.equal(h.status(), 'Ключ создан и подставлен в поле «Ключ моста». Скопируй его в секрет BRIDGE_TOKEN.');
    assert.equal(h.details(), '');
    for (const ref of HELP_REFS) assert.equal(h.elements[ref].hidden, true, ref);
    assert.equal(h.elements.token.placeholder, '');
  }
});

test('a saved address without a saved key is cleared too, so a new key reaches it only when retyped', async () => {
  const NEW_ORIGIN = 'https://bridge-b.example.workers.dev';
  for (const config of [{ worker_url: ORIGIN }, { worker_url: ORIGIN, token: '' }]) {
    const label = JSON.stringify(config);
    const h = await ready({ config });
    assert.equal(h.elements.address.value, ORIGIN, label);
    h.elements.token.value = KEY;
    await h.click('check');
    assert.equal(h.elements.versions.textContent, 'Версия плагина: 0.6.0. Версия моста: 0.6.0.', label);
    const checked = h.relays.length;

    await showKeyStep(h);
    await h.click('generate');
    const key = h.elements.generated.value;
    assert.match(key, /^[A-Za-z0-9_-]{43}$/, label);
    assert.equal(h.elements.token.value, key, label);
    assert.equal(h.elements.address.value, '', label);
    assert.equal(h.elements.versions.textContent, 'Версия плагина: 0.6.0.', label);
    // No saved key, so there is nothing to keep working until the next save.
    assert.equal(h.status(), 'Ключ создан и подставлен в поле «Ключ моста». Скопируй его в секрет BRIDGE_TOKEN.', label);
    assert.match(h.details(), /Поле «Адрес моста» очищено/, label);
    for (const ref of HELP_REFS) assert.equal(h.elements[ref].hidden, true, ref);
    assert.equal(h.elements.token.placeholder, '', label);

    // A check or save right after generation stops before any request.
    await connectFromKeyStep(h);
    await h.click('check');
    await h.click('save');
    assert.equal(h.relays.length, checked, label);
    assert.equal(h.writes.length, 0, label);
    assert.match(h.details(), /не указан адрес/, label);
    assert(!h.relays.some(request => request.headers.Authorization === 'Bearer ' + key), label);

    // The old address gets the new key only after the user types it again.
    h.elements.address.value = ORIGIN;
    await h.click('check');
    assert.equal(h.relays.length, checked + 2, label);
    assert.equal(h.relays.at(-1).url, ORIGIN + '/lists', label);
    assert.equal(h.relays.at(-1).headers.Authorization, 'Bearer ' + key, label);
    assert.equal(h.writes.length, 0, label);
  }

  // An address the user already typed instead of the saved one stays.
  const typed = await ready({ config: { worker_url: ORIGIN } });
  typed.elements.address.value = NEW_ORIGIN;
  await showKeyStep(typed);
  await typed.click('generate');
  assert.equal(typed.elements.address.value, NEW_ORIGIN);
  assert.equal(typed.status(), 'Ключ создан и подставлен в поле «Ключ моста». Скопируй его в секрет BRIDGE_TOKEN.');
  assert.equal(typed.details(), '');
  const typedKey = typed.elements.generated.value;
  await connectFromKeyStep(typed);
  await typed.click('save');
  assert(typed.relays.every(request => request.url.startsWith(NEW_ORIGIN + '/')));
  assert.deepEqual(typed.writes, [[PATH, { catalog_language: 'ru', worker_url: NEW_ORIGIN, token: typedKey }]]);
});

test('a generated key is saved and then hidden', async () => {
  const h = await ready();
  await showKeyStep(h);
  await h.click('generate');
  const key = h.elements.generated.value;
  await connectFromKeyStep(h);
  h.elements.address.value = ORIGIN;
  await h.click('save');
  assert.equal(h.relays[1].headers.Authorization, 'Bearer ' + key);
  assert.deepEqual(h.writes, [[PATH, { catalog_language: 'ru', worker_url: ORIGIN, token: key }]]);
  assert.equal(h.elements.generated.value, '');
  assert.equal(h.elements.token.value, '');
  assert.equal(h.elements.keyBox.hidden, true);
  assert(!h.visibleText().includes(key));
});

test('the English settings page follows browser preferences and links to the English guide', async () => {
  for (const languages of [['en-GB', 'ru'], ['fr-FR', 'EN-us'], ['de'], []]) {
    const h = await initialPage({ languages });
    assert.match(h.container.innerHTML, /^<div lang="en"/);
    assert.match(h.container.innerHTML, /Catalog language on the reader/);
    assert.equal(h.elements.language.value, 'en');
    assert.equal(h.elements.choices.hidden, false);
    for (const anchor of ['setup', 'pages', 'update']) {
      assert(h.container.innerHTML.includes('/tree/v' + manifest.version + '#' + anchor + '"'));
    }
    await h.click('existing');
    fill(h, ORIGIN, KEY);
    await h.click('save');
    assert.equal(h.writes[0][1].catalog_language, 'en');
    assert.match(h.status(), /Settings saved\. Subscribed projects: 2/);
    assert.equal(h.relays[1].headers['X-Sponsr-Language'], 'en');
    assert.doesNotMatch(h.status() + h.details(), /[А-Яа-яЁё]/);
  }
  const ru = await initialPage({ languages: ['de', 'ru-KZ', 'en-US'] });
  assert.equal(ru.elements.language.value, 'ru');
  assert.match(ru.container.innerHTML, /lang="ru"/);
});

test('the reader language is independent of the browser and saved only after a successful test', async () => {
  const config = { worker_url: ORIGIN, token: SAVED_KEY, legacy: 'keep' };
  const h = await ready({ languages: ['en-US'], config });
  assert.equal(h.elements.language.value, 'ru');
  h.elements.language.value = 'en';
  await h.click('check');
  assert.equal(h.writes.length, 0);
  await h.click('save');
  assert.deepEqual(h.writes, [[PATH, { ...config, catalog_language: 'en' }]]);
  const ru = await ready({ config: h.writes[0][1] });
  assert.equal(ru.elements.language.value, 'en');
  ru.elements.language.value = 'ru';
  await ru.click('save');
  assert.deepEqual(ru.writes, [[PATH, { ...config, catalog_language: 'ru' }]]);
  for (const headers of [device.browse.headers, device.browse.lists_headers, device.download.headers]) {
    assert.equal(headers['X-Sponsr-Language'], '{cfg.catalog_language}');
  }
  const denied = await ready({ languages: ['en'], config, relay: bridge({ lists: reply(401, { code: 'BAD_KEY' }) }) });
  denied.elements.language.value = 'en';
  await denied.click('save');
  assert.match(denied.details(), /bridge rejected the key/);
  assert.doesNotMatch(denied.visibleText(), new RegExp(SAVED_KEY));
  assert.equal(denied.writes.length, 0);
});

test('a custom SD folder survives reload and resets without changing the key, language or project layout', async () => {
  const config = { worker_url: ORIGIN, token: SAVED_KEY, catalog_language: 'en', legacy: 'keep' };
  const h = await ready({ config });
  assert.equal(h.elements.folder.value, '');
  assert.match(h.container.innerHTML, /Папка загрузки на SD-карте/);
  h.elements.folder.value = ' Книги//Мои статьи/ ';
  await h.click('check');
  assert.equal(h.writes.length, 0);
  await h.click('save');
  const custom = { ...config, dest_dir: '/Книги/Мои статьи' };
  assert.deepEqual(h.writes, [[PATH, custom]]);
  assert.equal(h.elements.folder.value, custom.dest_dir);
  assert.equal(device.download.bundle.subdir, '{url}');
  assert.equal(device.download.dest_dir, '/sponsr');
  for (const reset of ['', ' /sponsr/ ', '/']) {
    const next = await ready({ languages: ['en'], config: custom });
    assert.match(next.container.innerHTML, /Download folder on the SD card/);
    assert.equal(next.elements.folder.value, custom.dest_dir);
    next.elements.folder.value = reset;
    await next.click('save');
    assert.deepEqual(next.writes, [[PATH, reset === '/' ? { ...config, dest_dir: '/' } : config]]);
  }
});

test('unsafe folder names fail before the connection test and can be corrected', async () => {
  const h = await ready({ config: { worker_url: ORIGIN, token: SAVED_KEY } });
  for (const path of ['../secret', '/a/../b', 'a..b', '/./x', 'a\\b', 'A:B', '/A*/B',
    '/.CrossPoint', '/Plugins/name', '.plugins', '/CROSSP~1', 'a/ b', '/a./b', 'a\0b', 'a'.repeat(256),
    '/FonTs', 'dictionaries/news', '//Sleep/Art', '/sleep-overlay']) {
    h.elements.folder.value = path;
    await h.click('save');
    assert.equal(h.elements.folder.getAttribute('aria-invalid'), 'true', path);
    assert.match(h.details(), /папку нельзя/);
  }
  assert.equal(h.relays.length, 0);
  assert.equal(h.writes.length, 0);
  h.elements.folder.value = 'Books/Articles';
  await h.click('save');
  assert.equal(h.elements.folder.getAttribute('aria-invalid'), null);
  assert.equal(h.writes[0][1].dest_dir, '/Books/Articles');
});

test('resource folder names are allowed below a normal library root, including at the config size limit', async () => {
  const config = { worker_url: ORIGIN, token: SAVED_KEY, catalog_language: 'en', legacy: '' };
  const dest_dir = '/Книги/sleep';
  config.legacy = 'x'.repeat(2048 - Buffer.byteLength(JSON.stringify({ ...config, dest_dir })));
  const h = await ready({ config });
  h.elements.folder.value = dest_dir;
  await h.click('save');
  assert.deepEqual(h.writes, [[PATH, { ...config, dest_dir }]]);
  assert.equal(h.elements.firstPost.hidden, true, 'editing the folder should not restart onboarding');
  assert.equal(h.elements.connection.hidden, false);
  h.elements.folder.value += 'x';
  await h.click('save');
  assert.equal(h.writes.length, 1);
});

test('folder settings respect the firmware config limit in UTF-8 bytes and failed connection checks', async () => {
  const config = { worker_url: ORIGIN, token: SAVED_KEY, dest_dir: '/Old' };
  const h = await ready({ languages: ['en'], config: { ...config, legacy: 'я'.repeat(950) } });
  h.elements.folder.value = '/Книги/' + 'ю'.repeat(80);
  await h.click('save');
  assert.match(h.details(), /2 KB/);
  assert.equal(h.writes.length, 0);
  const denied = await ready({ config, relay: bridge({ lists: reply(401, { code: 'BAD_KEY' }) }) });
  denied.elements.folder.value = '/New';
  await denied.click('save');
  assert.equal(denied.writes.length, 0);
});

test('both settings dictionaries cover the same strings and interpolation variables', async () => {
  const start = source.indexOf('  const KEY_RECOVERY_RU');
  const end = source.indexOf('  const languages =', start);
  assert(start > 0 && end > start);
  const { en, ru } = runInContext(source.slice(start, end) + '\nSTRINGS', createContext({}));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ru).sort());
  const fields = value => (value.match(/\{\w+\}/g) ?? []).sort();
  for (const key of Object.keys(ru)) {
    assert.deepEqual(fields(en[key]), fields(ru[key]), key);
    assert.doesNotMatch(en[key], /[А-Яа-яЁё]/, key);
    assert(en[key].trim(), key);
  }
});
