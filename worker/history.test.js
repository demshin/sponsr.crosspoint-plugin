import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimCopy, ensureHistory, historyFor, receiveEvent } from './history.js';
import { createTestDB } from './test-db.js';

// All values below are fake fixtures; titles are made up to check that they never reach storage.

const PLACEHOLDER = '{meta.sponsr_copy}';
const TITLE = 'Итоги дня';

function event(fields) {
  const { id = 'e1', kind = 'download', percent = kind === 'download' ? '0' : '100', meta = PLACEHOLDER,
    path = '' } = fields;
  return [id, kind, percent, meta, path].join('\n');
}

function post(db, fields) {
  const body = typeof fields === 'string' ? fields : event(fields);
  return receiveEvent(db, new Request('https://reader.example/events', {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body,
  }));
}

async function deliver(db, fields) {
  const response = await post(db, fields);
  assert.equal(response.status, 204);
  return response;
}

function bookPath(postId, copy, folder = '/sponsr/snmi') {
  return `${folder}/2026-12-16 ${TITLE} [${postId}-${copy}].epub`;
}

async function state(db, projectId, postId) {
  return (await historyFor(db, [{ projectId, postId }])).get(`${projectId}-${postId}`);
}

// Lists the post and fetches the offered copy, as the bridge does before it sends an EPUB.
async function issue(db, projectId, postId) {
  const { copy } = await state(db, projectId, postId);
  assert.equal(await claimCopy(db, `${projectId}-${postId}-${copy}`), true);
  return copy;
}

async function row(db, projectId, postId) {
  return db.prepare('SELECT downloaded, finished, offered FROM sponsr_posts WHERE project_id = ?1 AND post_id = ?2')
    .bind(projectId, postId).first();
}

async function dump(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).results;
  const rows = [];
  for (const { name } of tables) rows.push((await db.prepare(`SELECT * FROM "${name}"`).all()).results);
  return JSON.stringify(rows);
}

test('ensureHistory creates storage idempotently and listing works without it', async () => {
  const fresh = createTestDB();
  assert.deepEqual(await state(fresh, 1, 456), { copy: 1, status: 'new' });

  const db = createTestDB();
  await ensureHistory(db);
  await ensureHistory(db);
  assert.deepEqual(await state(db, '1', '456'), { copy: 1, status: 'new' });
});

test('the settings probe checks both history tables even after the schema is cached', async () => {
  for (const table of ['sponsr_posts', 'sponsr_copies']) {
    const db = createTestDB();
    await ensureHistory(db, { probe: true });
    await db.prepare(`DROP TABLE ${table}`).run();
    await ensureHistory(db);
    await assert.rejects(ensureHistory(db, { probe: true }), /D1_ERROR/, table);
  }
});

test('listing keys entries by projectId-postId and repeats without writes or status changes', async () => {
  const db = createTestDB();
  const ids = [{ projectId: 1, postId: 456 }, '1-457', { projectId: '7', postId: '9' }];
  const first = await historyFor(db, ids);
  assert.deepEqual([...first.keys()].sort(), ['1-456', '1-457', '7-9']);
  for (const value of first.values()) assert.deepEqual(value, { copy: 1, status: 'new' });

  const changes = db.stats.changes;
  const again = await historyFor(db, ids);
  assert.deepEqual(again, first);
  assert.equal(db.stats.changes, changes);
});

test('listing skips malformed ids instead of reserving them', async () => {
  const db = createTestDB();
  const map = await historyFor(db, ['0-1', 'x-2', { projectId: 1, postId: -5 }, '1-2-3', '3-4']);
  assert.deepEqual([...map.keys()], ['3-4']);
  assert.deepEqual(await historyFor(db, []), new Map());
});

test('colliding post ids in different projects get distinct copy codes', async () => {
  const db = createTestDB();
  const both = await historyFor(db, ['1-456', '2-456']);
  const codes = [both.get('1-456').copy, both.get('2-456').copy];
  assert.equal(new Set(codes).size, 2);

  // A third project listed later must not reuse either code.
  const third = await state(db, 3, 456);
  assert.ok(!codes.includes(third.copy));

  // The next offer after a claim stays unique too.
  const [first, second] = both.get('1-456').copy === 1 ? ['1', '2'] : ['2', '1'];
  await issue(db, first, 456);
  await deliver(db, { kind: 'exit', meta: `${first}-456-1`, path: bookPath(456, 1) });
  const bumped = await state(db, first, 456);
  assert.equal(bumped.status, 'read');
  assert.ok(![1, 2, third.copy].includes(bumped.copy));
  assert.equal((await state(db, second, 456)).status, 'new');
});

test('changing the base folder and moving a file to Read preserve copy identity', async () => {
  const db = createTestDB();
  await state(db, 1, 456);
  await issue(db, 1, 456);
  await deliver(db, { id: 'd1', meta: '1-456-1', path: bookPath(456, 1, '/Книги/Статьи/snmi') });
  assert.equal((await state(db, 1, 456)).status, 'downloaded');
  await deliver(db, { id: 'x1', kind: 'exit', meta: '1-456-1', path: bookPath(456, 1, '/Read') });
  assert.equal((await state(db, 1, 456)).status, 'read');
  await issue(db, 1, 456);
  await deliver(db, { id: 'd2', meta: '1-456-2', path: bookPath(456, 2) });
  await deliver(db, { id: 'late', kind: 'exit', meta: '1-456-1', path: bookPath(456, 1, '/Книги/Статьи/snmi') });
  assert.equal((await state(db, 1, 456)).status, 'downloaded');
});

test('download, read and re-download walk through the post history', async () => {
  const db = createTestDB();
  assert.deepEqual(await state(db, 1, 456), { copy: 1, status: 'new' });
  await issue(db, 1, 456);
  // The fetch alone moves only the offer; the status waits for the reader.
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'new' });

  await deliver(db, { id: 'd1', meta: '1-456-1', path: bookPath(456, 1) });
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });

  // Leaving before the last page keeps the status.
  await deliver(db, { id: 'x0', kind: 'exit', percent: '99', meta: '1-456-1', path: bookPath(456, 1) });
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });

  await deliver(db, { id: 'x1', kind: 'exit', meta: '1-456-1', path: bookPath(456, 1) });
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'read' });

  await issue(db, 1, 456);
  assert.deepEqual(await state(db, 1, 456), { copy: 3, status: 'read' });
  await deliver(db, { id: 'd2', meta: '1-456-2', path: bookPath(456, 2) });
  assert.deepEqual(await state(db, 1, 456), { copy: 3, status: 'downloaded' });

  await deliver(db, { id: 'x2', kind: 'exit', meta: '1-456-2', path: bookPath(456, 2) });
  assert.deepEqual(await state(db, 1, 456), { copy: 3, status: 'read' });
});

test('a stale open list gets one winner per code, so two physical copies never share a code', async () => {
  const db = createTestDB();
  await historyFor(db, ['1-456', '2-456']);
  const stale = (await state(db, 1, 456)).copy;
  const before = await row(db, 1, 456);

  const claims = await Promise.all([1, 2, 3].map(() => claimCopy(db, `1-456-${stale}`)));
  assert.deepEqual(claims.sort(), [false, false, true]);
  // The stale list keeps asking for the same code; it is never issued again.
  assert.equal(await claimCopy(db, `1-456-${stale}`), false);

  const after = await row(db, 1, 456);
  assert.equal(after.downloaded, before.downloaded);
  assert.equal(after.finished, before.finished);
  // The new offer skips the code another project holds for the same post id.
  const other = (await state(db, 2, 456)).copy;
  const next = (await state(db, 1, 456)).copy;
  assert.ok(![stale, other].includes(next));
  assert.equal(await claimCopy(db, `1-456-${next}`), true);
});

test('claims of unknown, foreign or malformed codes return false and write nothing', async () => {
  const db = createTestDB();
  await historyFor(db, ['1-456', '2-456']);
  const changes = db.stats.changes;
  const own = (await state(db, 2, 456)).copy;
  for (const code of [`1-456-${own}`, '1-999-1', '9-456-1', '1-456-0', '1-456', '1-456-1-2', 'x', '', null]) {
    assert.equal(await claimCopy(db, code), false, String(code));
  }
  assert.equal(db.stats.changes, changes);

  // A fresh database gets its schema and simply has nothing to claim.
  assert.equal(await claimCopy(createTestDB(), '1-456-1'), false);
});

test('a claim never changes the status of a downloaded or read post', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  await issue(db, 1, 456);
  assert.equal((await state(db, 1, 456)).status, 'downloaded');

  await deliver(db, { kind: 'exit', meta: '1-456-1', path: bookPath(456, 1) });
  await issue(db, 1, 456);
  assert.deepEqual(await state(db, 1, 456), { copy: 4, status: 'read' });
});

test('only issued copies can be confirmed', async () => {
  const db = createTestDB();
  await state(db, 1, 456);
  const changes = db.stats.changes;
  // The offered code is reserved but no EPUB carried it yet.
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  await deliver(db, { kind: 'exit', meta: '1-456-1', path: bookPath(456, 1) });
  assert.equal(db.stats.changes, changes);
  assert.deepEqual(await state(db, 1, 456), { copy: 1, status: 'new' });
});

test('exit 100 may arrive before the download and the late download never undoes it', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  await deliver(db, { kind: 'exit', meta: '1-456-1', path: bookPath(456, 1) });
  assert.equal((await state(db, 1, 456)).status, 'read');
  const changes = db.stats.changes;
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  assert.equal((await state(db, 1, 456)).status, 'read');
  assert.equal(db.stats.changes, changes);
});

test('a delayed ack after a newer offer still counts and the highest confirmed copy wins', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  // The list already offers copy 2 when the reader confirms copy 1.
  assert.equal((await state(db, 1, 456)).copy, 2);
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  assert.equal((await state(db, 1, 456)).status, 'downloaded');

  await issue(db, 1, 456);
  await deliver(db, { kind: 'exit', meta: '1-456-2', path: bookPath(456, 2) });
  assert.equal((await state(db, 1, 456)).status, 'read');

  // Late events of the older copy cannot reopen or re-finish the newer one.
  const changes = db.stats.changes;
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  await deliver(db, { kind: 'exit', meta: '1-456-1', path: bookPath(456, 1) });
  await deliver(db, { meta: '1-456-2', path: bookPath(456, 2) });
  assert.equal(db.stats.changes, changes);
  assert.deepEqual(await row(db, 1, 456), { downloaded: 2, finished: 1, offered: 3 });

  // A newer copy written after reading starts a new reading.
  await issue(db, 1, 456);
  await deliver(db, { meta: '1-456-3', path: bookPath(456, 3) });
  assert.equal((await state(db, 1, 456)).status, 'downloaded');
  await deliver(db, { kind: 'exit', meta: '1-456-2', path: bookPath(456, 2) });
  assert.equal((await state(db, 1, 456)).status, 'downloaded');
});

test('exact retries and stale copies leave the status unchanged without writes', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  const download1 = event({ id: 'd1', meta: '1-456-1', path: bookPath(456, 1) });
  const exit1 = event({ id: 'x1', kind: 'exit', meta: '1-456-1', path: bookPath(456, 1, '/Read') });
  await deliver(db, download1);
  let changes = db.stats.changes;
  await deliver(db, download1);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });
  assert.equal(db.stats.changes, changes);
  await deliver(db, exit1);

  changes = db.stats.changes;
  await deliver(db, download1);
  await deliver(db, exit1);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'read' });
  assert.equal(db.stats.changes, changes);

  await issue(db, 1, 456);
  await deliver(db, { id: 'd2', meta: '1-456-2', path: bookPath(456, 2) });
  changes = db.stats.changes;
  // A late exit of the old copy must not finish the new reading.
  await deliver(db, exit1);
  await deliver(db, download1);
  assert.deepEqual(await state(db, 1, 456), { copy: 3, status: 'downloaded' });
  assert.equal(db.stats.changes, changes);
});

test('parallel deliveries of the same exit finish the copy once', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  const exit = { id: 'x1', kind: 'exit', meta: '1-456-1', path: bookPath(456, 1) };
  const changes = db.stats.changes;
  await Promise.all([deliver(db, exit), deliver(db, exit), deliver(db, exit)]);
  assert.equal(db.stats.changes, changes + 1);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'read' });
});

test('finishing a copy whose download event was lost marks it read', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  await deliver(db, { kind: 'exit', meta: '1-456-1', path: bookPath(456, 1) });
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'read' });
});

test('missing metadata falls back to the code in the file name, also after a move to Read', async () => {
  const db = createTestDB();
  await historyFor(db, ['1-456', '2-456']);
  const code = await issue(db, 2, 456);

  await deliver(db, { meta: PLACEHOLDER, path: bookPath(456, code) });
  assert.equal((await state(db, 2, 456)).status, 'downloaded');
  assert.equal((await state(db, 1, 456)).status, 'new');

  // CrossPoint may add a counter when Read already holds a file with that name.
  await deliver(db, { kind: 'exit', meta: '', path: `/Read/2026-12-16 ${TITLE} [456-${code}] (2).epub` });
  assert.equal((await state(db, 2, 456)).status, 'read');
  assert.equal((await state(db, 1, 456)).status, 'new');
});

test('mismatched, unknown or unresolvable events are accepted as no-ops and do not block the queue', async () => {
  const db = createTestDB();
  await historyFor(db, ['1-456', '2-456', '1-457']);
  await issue(db, 1, 456);
  const before = await historyFor(db, ['1-456', '2-456', '1-457']);
  const changes = db.stats.changes;

  const ignored = [
    // Metadata and file name disagree.
    { meta: '1-456-1', path: bookPath(456, 2) },
    // The code exists but belongs to another project.
    { meta: '2-456-1', path: bookPath(456, 1) },
    // Codes the bridge never offered or offered without issuing.
    { meta: '1-456-9', path: '' },
    { meta: '1-457-1', path: bookPath(457, 1) },
    { meta: PLACEHOLDER, path: bookPath(999, 1) },
    // No code anywhere: an unrelated book or an old-style name.
    { meta: PLACEHOLDER, path: `/sponsr/snmi/${TITLE} [456].epub` },
    { meta: PLACEHOLDER, path: '' },
  ];
  for (const fields of ignored) await deliver(db, fields);
  assert.deepEqual(await historyFor(db, ['1-456', '2-456', '1-457']), before);
  assert.equal(db.stats.changes, changes);

  await issue(db, 1, 457);
  await deliver(db, { meta: '1-457-1', path: bookPath(457, 1) });
  assert.equal((await state(db, 1, 457)).status, 'downloaded');
});

test('malformed authenticated events are dropped with 204 and change nothing', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  const changes = db.stats.changes;
  const bodies = [
    '',
    'e1\ndownload\n0',
    event({ kind: 'open', meta: '1-456-1' }),
    event({ kind: 'download', percent: '50', meta: '1-456-1' }),
    event({ kind: 'exit', percent: '101', meta: '1-456-1' }),
    event({ kind: 'exit', percent: '1e2', meta: '1-456-1' }),
    event({ id: '', meta: '1-456-1' }),
    event({ meta: '1-456-01' }),
    event({ meta: '1-456' }),
    event({ meta: '1-456-1', path: 'x'.repeat(5000) }),
  ];
  for (const body of bodies) await deliver(db, body);

  const invalidUtf8 = new Uint8Array([...new TextEncoder().encode('e1\ndownload\n0\n1-456-1\n'), 0xff, 0xfe]);
  const response = await receiveEvent(db, new Request('https://reader.example/events', {
    method: 'POST', body: invalidUtf8,
  }));
  assert.equal(response.status, 204);
  assert.equal(db.stats.changes, changes);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'new' });

  // The id format belongs to the firmware; any printable id is enough.
  await deliver(db, { id: '17 · 2026-12-16T10:00', meta: '1-456-1', path: bookPath(456, 1) });
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });
});

// A streamed body has no Content-Length unless the test sets one. `source` records how far the
// bridge read so a test can prove it stopped at the cap instead of draining the stream.
function streamed(chunks, { headers = {}, failAfter = Infinity } = {}) {
  const source = { pulled: 0, bytes: 0, cancelled: false };
  const body = new ReadableStream({
    pull(controller) {
      if (source.pulled === failAfter) {
        controller.error(new TypeError('connection reset'));
        return;
      }
      if (source.pulled === chunks.length) {
        controller.close();
        return;
      }
      const chunk = chunks[source.pulled++];
      source.bytes += chunk.byteLength;
      controller.enqueue(chunk);
    },
    cancel() {
      source.cancelled = true;
    },
  }, { highWaterMark: 0 });
  const request = new Request('https://reader.example/events', { method: 'POST', headers, body, duplex: 'half' });
  return { request, source };
}

function split(bytes, size) {
  const chunks = [];
  for (let at = 0; at < bytes.byteLength; at += size) chunks.push(bytes.slice(at, at + size));
  return chunks;
}

test('a chunked event without Content-Length is applied, also with a character split between chunks', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  const bytes = new TextEncoder().encode(event({ meta: '1-456-1', path: bookPath(456, 1) }));
  // Every chunk is 3 bytes, so the two-byte Cyrillic letters of the title straddle chunk borders.
  const { request } = streamed(split(bytes, 3));
  assert.equal(request.headers.get('Content-Length'), null);
  assert.equal((await receiveEvent(db, request)).status, 204);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });
});

test('an event of exactly 4096 bytes is applied and one byte more is dropped', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  await issue(db, 1, 457);
  const sized = (postId, total) => {
    const base = event({ meta: `1-${postId}-1`, path: bookPath(postId, 1, '/') });
    const pad = 'x'.repeat(total - new TextEncoder().encode(base).byteLength);
    const padded = event({ meta: `1-${postId}-1`, path: bookPath(postId, 1, '/' + pad) });
    assert.equal(new TextEncoder().encode(padded).byteLength, total);
    return padded;
  };

  const changes = db.stats.changes;
  const over = streamed(split(new TextEncoder().encode(sized(457, 4097)), 1000));
  assert.equal((await receiveEvent(db, over.request)).status, 204);
  assert.equal(db.stats.changes, changes);
  assert.deepEqual(await state(db, 1, 457), { copy: 2, status: 'new' });

  const exact = streamed(split(new TextEncoder().encode(sized(456, 4096)), 1000));
  assert.equal((await receiveEvent(db, exact.request)).status, 204);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });
});

test('oversized bodies without an honest Content-Length are dropped without reading to the end', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  const changes = db.stats.changes;
  // 1 MiB in 1 KiB chunks, starting with a valid event so only the size makes it invalid.
  const head = new TextEncoder().encode(event({ meta: '1-456-1', path: bookPath(456, 1) }) + '\n');
  const chunks = [head, ...Array.from({ length: 1024 }, () => new Uint8Array(1024).fill(0x78))];

  for (const headers of [{}, { 'Content-Length': '100' }, { 'Content-Length': 'many' }]) {
    const { request, source } = streamed(chunks, { headers });
    assert.equal((await receiveEvent(db, request)).status, 204, JSON.stringify(headers));
    // The cap is 4096 bytes: the bridge may hold at most the chunk that crossed it.
    assert.ok(source.bytes <= 4096 + 1024, `read ${source.bytes} bytes with ${JSON.stringify(headers)}`);
    assert.ok(source.cancelled, `stream left open with ${JSON.stringify(headers)}`);
  }
  assert.equal(db.stats.changes, changes);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'new' });
});

test('a declared oversized body is dropped before any of it is read', async () => {
  const db = createTestDB();
  const { request, source } = streamed([new Uint8Array(1024)], { headers: { 'Content-Length': '4097' } });
  assert.equal((await receiveEvent(db, request)).status, 204);
  assert.equal(source.pulled, 0);
});

test('a broken upload asks for a retry and the resent event is applied once', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  const bytes = new TextEncoder().encode(event({ meta: '1-456-1', path: bookPath(456, 1) }));
  const changes = db.stats.changes;

  const broken = streamed(split(bytes, 16), { failAfter: 2 });
  const response = await receiveEvent(db, broken.request);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Retry-After'), '60');
  assert.equal(db.stats.changes, changes);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'new' });

  await Promise.all([1, 2].map(async () =>
    assert.equal((await receiveEvent(db, streamed(split(bytes, 16)).request)).status, 204)));
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });
});

test('storage failures ask the reader to retry and the retry is applied once', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  const download = { id: 'd1', meta: '1-456-1', path: bookPath(456, 1) };

  db.failing = true;
  const response = await post(db, download);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal((await response.json()).code, 'HISTORY_UNAVAILABLE');
  await assert.rejects(historyFor(db, ['1-456']));
  // Malformed events need no storage and still leave the queue.
  assert.equal((await post(db, 'garbage')).status, 204);

  db.failing = false;
  await deliver(db, download);
  await deliver(db, download);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });
});

test('a failed claim throws, keeps status and offer, and the same code wins on retry', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  const before = await row(db, 1, 456);

  db.failing = true;
  await assert.rejects(claimCopy(db, '1-456-2'), /D1_ERROR/);
  db.failing = false;
  assert.deepEqual(await row(db, 1, 456), before);

  // The offer moves but reserving the next code fails: the batch must roll back as a whole.
  await db.prepare(`CREATE TRIGGER block_reserve BEFORE INSERT ON sponsr_copies
    BEGIN SELECT RAISE(ABORT, 'reserve blocked'); END`).run();
  await assert.rejects(claimCopy(db, '1-456-2'), /reserve blocked/);
  assert.deepEqual(await row(db, 1, 456), before);
  assert.deepEqual(await state(db, 1, 456), { copy: 2, status: 'downloaded' });

  await db.prepare('DROP TRIGGER block_reserve').run();
  assert.equal(await claimCopy(db, '1-456-2'), true);
  assert.deepEqual(await state(db, 1, 456), { copy: 3, status: 'downloaded' });
});

test('a claim on a lost history table throws instead of reporting a stale code', async () => {
  for (const table of ['sponsr_posts', 'sponsr_copies']) {
    const db = createTestDB();
    await state(db, 1, 456);
    await db.prepare(`DROP TABLE ${table}`).run();
    await assert.rejects(claimCopy(db, '1-456-1'), /D1_ERROR/, table);
  }
});

test('first use on a broken database is retried on the next call', async () => {
  const db = createTestDB();
  db.failing = true;
  await assert.rejects(ensureHistory(db));
  db.failing = false;
  assert.deepEqual(await state(db, 1, 456), { copy: 1, status: 'new' });
});

test('storage never keeps paths or titles', async () => {
  const db = createTestDB();
  await issue(db, 1, 456);
  await deliver(db, { meta: '1-456-1', path: bookPath(456, 1) });
  await deliver(db, { kind: 'exit', meta: PLACEHOLDER, path: bookPath(456, 1, '/Read') });
  const stored = await dump(db);
  for (const fragment of [TITLE, 'sponsr/snmi', 'Read', '.epub']) assert.ok(!stored.includes(fragment), fragment);
});

test('test database batches are transactional', async () => {
  const db = createTestDB();
  await db.prepare('CREATE TABLE t (id INTEGER PRIMARY KEY)').run();
  await assert.rejects(db.batch([
    db.prepare('INSERT INTO t (id) VALUES (?)').bind(1),
    db.prepare('INSERT INTO t (id) VALUES (?)').bind(1),
  ]), /D1_ERROR/);
  assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM t').first('n'), 0);
  await assert.rejects(db.prepare('SELECT ?').bind(undefined).first(), /D1_TYPE_ERROR/);
  assert.deepEqual(await db.prepare('SELECT ?1 AS yes, ?2 AS no').bind(true, false).first(), { yes: 1, no: 0 });
  assert.equal(await db.prepare('SELECT 1 AS n WHERE 0').first('n'), null);
  const tooMany = Array.from({ length: 101 }, () => 1);
  await assert.rejects(db.prepare(`SELECT ${tooMany.map(() => '?').join('+')}`).bind(...tooMany).first(),
    /too many SQL variables/);
});
