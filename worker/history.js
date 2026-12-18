import { text as message } from './catalog.js';

// Post history on the personal bridge, stored in Cloudflare D1 (docs/post-history.md, ADR 0002 and 0004).
//
// sponsr_posts keeps one row per post: `downloaded` is the last copy the reader confirmed writing
// (0 before the first one), finished records its last page, and offered is the next unissued number.
// sponsr_copies reserves every offered copy code [postId-copy] for one project, so a code from a
// file name resolves to exactly one post even when two projects share a post id.
//
// Events are not journaled by event.id: every transition is a conditional update that only moves
// a post forward, so an exact retry, a parallel duplicate or a late event of an older copy matches
// no row and writes nothing. A journal would grow without bound and buys nothing on top of that.
// Paths and titles arrive only in the event body and are never stored or logged.

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sponsr_posts (
    project_id INTEGER NOT NULL,
    post_id INTEGER NOT NULL,
    downloaded INTEGER NOT NULL,
    finished INTEGER NOT NULL DEFAULT 0,
    offered INTEGER NOT NULL,
    PRIMARY KEY (project_id, post_id)
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS sponsr_copies (
    post_id INTEGER NOT NULL,
    copy INTEGER NOT NULL,
    project_id INTEGER NOT NULL,
    PRIMARY KEY (post_id, copy)
  ) STRICT`,
];

// Requested pairs travel as one JSON parameter: D1 allows only 100 bound parameters per query.
const PAIRS = `(SELECT json_extract(value, '$[0]') AS project_id, json_extract(value, '$[1]') AS post_id
  FROM json_each(?1))`;

// Reserves the offered code of every listed post; a code held by another project fails the batch
// on the primary key instead of being shared.
const RESERVE_OFFERED = `INSERT INTO sponsr_copies (post_id, copy, project_id)
  SELECT p.post_id, p.offered, p.project_id FROM sponsr_posts p JOIN ${PAIRS} j
    ON p.project_id = j.project_id AND p.post_id = j.post_id
  WHERE NOT EXISTS (SELECT 1 FROM sponsr_copies c
    WHERE c.post_id = p.post_id AND c.copy = p.offered AND c.project_id = p.project_id)`;

const SELECT_POSTS = `SELECT p.project_id, p.post_id, p.downloaded, p.finished, p.offered
  FROM sponsr_posts p JOIN ${PAIRS} j ON p.project_id = j.project_id AND p.post_id = j.post_id`;

// New posts start with the first code no project has used for this post id. ROW_NUMBER keeps
// two projects listed in the same request apart.
const INSERT_NEW = `INSERT INTO sponsr_posts (project_id, post_id, downloaded, offered)
  SELECT j.project_id, j.post_id, 0,
    COALESCE((SELECT MAX(c.copy) FROM sponsr_copies c WHERE c.post_id = j.post_id), 0)
      + ROW_NUMBER() OVER (PARTITION BY j.post_id ORDER BY j.project_id)
  FROM ${PAIRS} j
  WHERE NOT EXISTS (SELECT 1 FROM sponsr_posts p WHERE p.project_id = j.project_id AND p.post_id = j.post_id)`;

// Only the winner can serve this code. Reserve the next one in the same transaction.
// Serving bytes is not a receipt: leave the latest confirmed copy and its status alone.
const CLAIM = `UPDATE sponsr_posts SET
    offered = (SELECT MAX(c.copy) FROM sponsr_copies c WHERE c.post_id = ?2) + 1
  WHERE project_id = ?1 AND post_id = ?2 AND offered = ?3
    AND EXISTS (SELECT 1 FROM sponsr_copies WHERE project_id = ?1 AND post_id = ?2 AND copy = ?3)
  RETURNING offered`;

// An issued copy is below the offer. Ignore older receipts and never undo completion
// if the download receipt for this same copy arrives after the final page.
const CONFIRM = `UPDATE sponsr_posts SET downloaded = ?3, finished = ?4
  WHERE project_id = ?1 AND post_id = ?2 AND offered > ?3
    AND (downloaded < ?3 OR (downloaded = ?3 AND finished < ?4))`;

const MAX_IDS = 1000;
// CrossPoint keeps the whole event queue within 4 KiB.
const MAX_BODY_BYTES = 4096;
const META_PLACEHOLDER = '{meta.sponsr_copy}';
const ID = /^[1-9]\d{0,14}$/;
const COPY = /^[1-9]\d{0,8}$/;
// The bridge never stores event.id and its format is firmware-defined: only reject what cannot be an id.
const EVENT_ID = /^[^\x00-\x1F\x7F]{1,256}$/;
const PERCENT = /^(?:0|[1-9]\d?|100)$/;
// The code at the end of the file name, optionally followed by the " (2)" CrossPoint adds on a name clash.
const FILE_CODE = /\[([1-9]\d{0,14})-([1-9]\d{0,8})\](?: \(\d{1,4}\))?\.epub$/i;

const ready = new WeakSet();

export async function ensureHistory(db, { probe = false } = {}) {
  if (!ready.has(db)) {
    await db.batch(SCHEMA.map(sql => db.prepare(sql)));
    ready.add(db);
  }
  // The settings check needs a live query even after this isolate bootstrapped the schema.
  if (probe) {
    await db.prepare(`SELECT p.downloaded, p.finished, p.offered, c.copy
      FROM sponsr_posts p LEFT JOIN sponsr_copies c
      ON c.post_id = p.post_id AND c.copy = p.offered AND c.project_id = p.project_id LIMIT 1`).first();
  }
}

function pairOf(value) {
  const parts = typeof value === 'string' ? value.split('-') : [value?.projectId, value?.postId];
  if (parts.length !== 2) return null;
  const [project, post] = parts.map(part => String(part ?? ''));
  return ID.test(project) && ID.test(post) ? [Number(project), Number(post)] : null;
}

function entry(row) {
  const status = row.downloaded === 0 ? 'new' : row.finished ? 'read' : 'downloaded';
  return { copy: row.offered, status };
}

// ids: iterable of 'projectId-postId' strings or { projectId, postId } objects. Malformed ids are
// left out of the result. Listing only reserves codes for posts it sees first; it never changes a status.
export async function historyFor(db, ids) {
  const pairs = new Map();
  for (const value of ids) {
    const pair = pairOf(value);
    if (pair) pairs.set(pair.join('-'), pair);
  }
  if (pairs.size > MAX_IDS) throw new RangeError('Too many posts for one history lookup');
  const history = new Map();
  if (pairs.size === 0) return history;

  await ensureHistory(db);
  const all = JSON.stringify([...pairs.values()]);
  let rows = (await db.prepare(SELECT_POSTS).bind(all).all()).results;
  if (rows.length < pairs.size) {
    const known = new Set(rows.map(row => `${row.project_id}-${row.post_id}`));
    const missing = JSON.stringify([...pairs].filter(([key]) => !known.has(key)).map(([, pair]) => pair));
    const results = await db.batch([
      db.prepare(INSERT_NEW).bind(missing),
      db.prepare(RESERVE_OFFERED).bind(missing),
      db.prepare(SELECT_POSTS).bind(missing),
    ]);
    rows = rows.concat(results[2].results);
  }
  for (const row of rows) history.set(`${row.project_id}-${row.post_id}`, entry(row));
  return history;
}

function copyCode(value) {
  if (typeof value !== 'string') return null;
  const fields = value.split('-');
  if (fields.length !== 3 || !ID.test(fields[0]) || !ID.test(fields[1]) || !COPY.test(fields[2])) return null;
  const [project, post, copy] = fields;
  return { project, post, copy };
}

export async function claimCopy(db, code) {
  const parsed = copyCode(code);
  if (!parsed) return false;
  const { project, post, copy } = parsed;
  await ensureHistory(db);
  const pair = [Number(project), Number(post)];
  const [claim] = await db.batch([
    db.prepare(CLAIM).bind(...pair, Number(copy)),
    db.prepare(RESERVE_OFFERED).bind(JSON.stringify([pair])),
  ]);
  return claim.results.length === 1;
}

function accepted() {
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

function unavailable(language) {
  return Response.json(
    { code: 'HISTORY_UNAVAILABLE', error: message('HISTORY_RETRY', {}, language) },
    { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '60' } },
  );
}

// Body: event.id, kind, end_percent, meta.sponsr_copy and the raw book path, separated by LF.
// Returns null for anything the bridge must drop rather than retry.
function parseEvent(text) {
  const parts = text.split('\n');
  if (parts.length < 5) return null;
  const [eventId, kind, percent, meta] = parts;
  const path = parts.slice(4).join('\n');
  if (!EVENT_ID.test(eventId) || !PERCENT.test(percent)) return null;
  if (kind === 'download' ? percent !== '0' : kind !== 'exit') return null;

  const fromName = FILE_CODE.exec(path);
  let code = fromName ? { post: fromName[1], copy: fromName[2] } : null;
  if (meta !== '' && meta !== META_PLACEHOLDER) {
    const parsed = copyCode(meta);
    if (!parsed) return null;
    const { post, copy } = parsed;
    // The name is a fallback copy of the metadata; a disagreement means the event cannot be trusted.
    if (code && (code.post !== post || code.copy !== copy)) return null;
    code = parsed;
  }
  if (!code) return null;
  return {
    kind,
    finished: percent === '100',
    project: code.project === undefined ? null : Number(code.project),
    post: Number(code.post),
    copy: Number(code.copy),
  };
}

// Returns null for a body over the cap; throws when the upload itself breaks.
async function readBody(request) {
  const declared = Number(request.headers.get('Content-Length') ?? 0);
  // Cancel instead of draining: the rest of an oversized body is never needed.
  const drop = stream => {
    stream?.cancel().catch(() => {});
    return null;
  };
  if (declared > MAX_BODY_BYTES) return drop(request.body);

  // Content-Length may be missing (chunked upload) or wrong, so the stream itself is capped:
  // arrayBuffer() would buffer an unbounded body before any size check.
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.byteLength > MAX_BODY_BYTES) return drop(reader);
      bytes.set(value, size);
      size += value.byteLength;
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } catch {
    return null;
  }
}

async function applyEvent(db, event) {
  await ensureHistory(db);
  const owner = await db.prepare('SELECT project_id FROM sponsr_copies WHERE post_id = ?1 AND copy = ?2')
    .bind(event.post, event.copy).first('project_id');
  // Unknown codes and codes of another project leave every status as it was.
  if (owner === null || (event.project !== null && owner !== event.project)) return;
  await db.prepare(CONFIRM).bind(owner, event.post, event.copy, event.finished ? 1 : 0).run();
}

// POST /events after the bridge key check. Needs no Sponsr session. 204 means the event may leave
// the reader queue (applied, already applied or permanently invalid); 503 asks for a retry.
export async function receiveEvent(db, request, language = 'ru') {
  let text;
  try {
    text = await readBody(request);
  } catch {
    // The reader went away mid-upload; it will resend the same event.
    return unavailable(language);
  }
  const event = text === null ? null : parseEvent(text);
  // Only finished readings change anything on exit.
  if (event === null || (event.kind === 'exit' && !event.finished)) return accepted();
  try {
    await applyEvent(db, event);
  } catch {
    return unavailable(language);
  }
  return accepted();
}
