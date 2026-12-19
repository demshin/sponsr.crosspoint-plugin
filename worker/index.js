import { buildEpub } from './epub.js';
import {
  CAPABILITIES, SERVICE, VERSION, buildLists, catalogAuthor, catalogTitle, catalogView, epubFilename, epubInput, id, label,
  plainText, projectFolder, readPost, text,
} from './catalog.js';
import { claimCopy, ensureHistory, historyFor, receiveEvent } from './history.js';

const SPONSR_ORIGIN = 'https://sponsr.ru';
const API = SPONSR_ORIGIN + '/api/v2';
const LINK_LIFETIME_SECONDS = 15 * 60;
const TOKEN_LIFETIME_MS = 55 * 60_000;
// RFC 6265 cookie-octet; anything else in SESS means a broken paste or a hostile header.
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]{1,4096}$/;
// Published demo values (worker/.dev.vars.example, the key on docs/images/chrome.png). Anyone who read
// the docs knows them, so a Worker deployed with one of them counts as not configured. One set serves
// both secrets: a demo value pasted into the wrong field is still public.
const DEMO_VALUES = new Set(['example-bridge-key', 'example-sess-cookie', 'test-example-placeholder-000000000000000001']);
const encoder = new TextEncoder();
// Only settled values (token, expiry, current cookie, attempt counters) outlive a request. A pending
// refresh belongs to the request that started it: Workers may cancel its I/O together with that request.
let session;

class ServiceError extends Error {
  constructor(code, status, values = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.values = values;
  }
}

function json(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

function errorResponse(language, code, status, values = {}, headers) {
  // Defer localization until the response. A token refresh can serve concurrent requests.
  const { details, detailKey } = values;
  const info = [details, detailKey && text(detailKey, {}, language)].filter(Boolean).join(', ');
  return json({ code, error: text(code, { ...values, details: info }, language) }, status, headers);
}

function allowedToken(request, expected) {
  const actual = request.headers.get('Authorization') ?? '';
  const required = 'Bearer ' + expected;
  if (actual.length !== required.length) return false;
  let difference = 0;
  for (let index = 0; index < required.length; index += 1) {
    difference |= actual.charCodeAt(index) ^ required.charCodeAt(index);
  }
  return difference === 0;
}

function downloadLinkKey(token) {
  return crypto.subtle.importKey('raw', encoder.encode(token), { name: 'HMAC', hash: 'SHA-256' }, false,
    ['sign', 'verify']);
}

// The signed code is projectId-postId-copy: the copy number is part of the signature,
// so a link cannot be bent into a sidecar for another copy of the same post.
const DOWNLOAD_LINK = /^\/epub\/([1-9]\d{0,14}-[1-9]\d{0,14}-[1-9]\d{0,8})\/(\d{10})\/([a-f0-9]{64})\/[^/]+\.epub(\.meta\.json)?$/;
// The largest copy number DOWNLOAD_LINK and the event parser accept.
const MAX_COPY = 999_999_999;

function downloadLinkMessage(code, expires) {
  return encoder.encode(`sponsr-epub:${code}:${expires}`);
}

async function downloadBase(origin, code, expires, key) {
  const bytes = await crypto.subtle.sign('HMAC', key, downloadLinkMessage(code, expires));
  const signature = Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  return `${origin}/epub/${code}/${expires}/${signature}/`;
}

async function validDownloadLink(link, token) {
  const [, code, expires, signature] = link;
  if (Number(expires) <= Math.floor(Date.now() / 1000)) return false;
  const bytes = Uint8Array.from(signature.match(/../g), byte => Number.parseInt(byte, 16));
  return crypto.subtle.verify('HMAC', await downloadLinkKey(token), bytes, downloadLinkMessage(code, expires));
}

// A value copied from .dev.vars or DevTools may keep its quotes, the SESS= prefix and the spaces around
// them. Only the demo and blank checks look at this bare form, the secret itself is used as given.
function usableSecret(value) {
  if (typeof value !== 'string') return false;
  const bare = value.replace(/^[\s"']*(?:SESS=)?[\s"']*|[\s"']*$/g, '');
  return bare !== '' && !DEMO_VALUES.has(bare);
}

function configuredSession(value) {
  // Readers often paste the whole "SESS=…" pair from DevTools.
  const cookie = typeof value === 'string' ? value.trim().replace(/^SESS=/, '') : '';
  return COOKIE_VALUE.test(cookie) && usableSecret(value) ? cookie : '';
}

function sessionState(configured) {
  // A new secret value starts a fresh state; in-flight work of the old state cannot touch it.
  if (session?.configured !== configured) {
    // started numbers every token call; stored is the number of the call whose result is kept.
    session = { configured, cookie: configured, token: '', expires: 0, started: 0, stored: 0 };
  }
  return session;
}

// One context per incoming fetch: parallel Sponsr calls of this request share its refresh,
// other requests never wait on it.
function requestContext(configured, language) {
  return { language, shared: sessionState(configured), refreshing: null };
}

function challenged(response) {
  return (response.headers.get('cf-mitigated') ?? '').trim().toLowerCase() === 'challenge';
}

function responseDetails(response) {
  const format = (response.headers.get('Content-Type') ?? '').split(';', 1)[0].trim().toLowerCase();
  const details = [`HTTP ${response.status}`];
  if (format === 'application/json') details.push('JSON');
  if (format === 'text/html') details.push('HTML');
  return details.join(', ');
}

// A Cloudflare challenge in front of Sponsr says nothing about the session or the subscription,
// so it must be reported before any 401/403 interpretation.
function rejectChallenge(response) {
  if (challenged(response)) throw new ServiceError('UPSTREAM_ERROR', 502, {
    details: responseDetails(response), detailKey: 'DETAIL_CHALLENGE',
  });
}

async function sponsrFetch(url, init) {
  try {
    return await fetch(url, init);
  } catch {
    throw new ServiceError('UPSTREAM_ERROR', 502, { detailKey: 'DETAIL_OFFLINE' });
  }
}

async function readUpstream(response) {
  if (response.status === 429) throw new ServiceError('RATE_LIMITED', 503);
  if (!response.ok) throw new ServiceError('UPSTREAM_ERROR', 502, { details: responseDetails(response) });
  try {
    return await response.json();
  } catch {
    throw new ServiceError('BAD_RESPONSE', 502);
  }
}

function setCookieLines(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const combined = headers.get('Set-Cookie');
  // Split only before "name=", so commas inside Expires dates stay intact.
  return combined ? combined.split(/,(?=\s*[^;,=\s]+=)/) : [];
}

// RFC 6265 5.2.2 and 5.3: a well-formed Max-Age wins over Expires in any order, a malformed
// attribute is ignored, and the last well-formed attribute of each kind counts.
function cookieRemoved(attributes) {
  let maxAge = null;
  let expires = null;
  for (const attribute of attributes) {
    const separator = attribute.indexOf('=');
    if (separator < 0) continue;
    const name = attribute.slice(0, separator).trim().toLowerCase();
    const value = attribute.slice(separator + 1).trim();
    if (name === 'max-age' && /^-?\d+$/.test(value)) maxAge = Number(value);
    if (name === 'expires') {
      const time = Date.parse(value);
      if (Number.isFinite(time)) expires = time;
    }
  }
  if (maxAge !== null) return maxAge <= 0;
  return expires !== null && expires <= Date.now();
}

// Sponsr may rotate SESS. A deletion marker or an empty value must never replace a working session.
function rotatedSession(headers) {
  let rotated = null;
  for (const line of setCookieLines(headers)) {
    const [pair, ...attributes] = line.split(';');
    const separator = pair.indexOf('=');
    if (separator < 0 || pair.slice(0, separator).trim() !== 'SESS') continue;
    const value = pair.slice(separator + 1).trim();
    const usable = COOKIE_VALUE.test(value) && value.toLowerCase() !== 'deleted' && !cookieRemoved(attributes);
    rotated = usable ? value : null;
  }
  return rotated;
}

function rejected(response) {
  return response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400);
}

async function requestToken(shared, cookie) {
  // Numbered when the call leaves, not when it returns: replies may arrive in any order,
  // and a fallback retry that leaves later than another request's call counts as newer.
  const attempt = ++shared.started;
  const response = await sponsrFetch(API + '/auth/refresh-token', {
    headers: { Cookie: 'SESS=' + cookie, Accept: 'application/json' },
    redirect: 'manual',
  });
  rejectChallenge(response);
  if (rejected(response)) return { refused: response };
  const body = await readUpstream(response);
  const token = body?.data?.access_token;
  if (typeof token !== 'string' || !token) throw new ServiceError('BAD_RESPONSE', 502);
  return { token, cookie, rotated: rotatedSession(response.headers), attempt };
}

async function refresh(shared) {
  const used = shared.cookie;
  let result = await requestToken(shared, used);
  // A rotated cookie lives only in this isolate; fall back to the configured secret once.
  if (result.refused && used !== shared.configured) result = await requestToken(shared, shared.configured);
  if (result.refused) {
    throw new ServiceError('SESSION_REJECTED', 502, { details: responseDetails(result.refused) });
  }
  // A reply to an earlier started call must not overwrite what a later started call stored:
  // Sponsr may already have replaced the older rotation, and the next refresh would send a dead cookie.
  // The token is still valid for this request, so it uses it without storing.
  if (result.attempt < shared.stored) return result.token;
  shared.stored = result.attempt;
  // Without a new rotation keep a cookie that another request stored while this one was
  // in flight, so a late fallback cannot undo a newer rotation.
  if (result.rotated) shared.cookie = result.rotated;
  else if (shared.cookie === used) shared.cookie = result.cookie;
  shared.token = result.token;
  shared.expires = Date.now() + TOKEN_LIFETIME_MS;
  return result.token;
}

async function accessToken(context) {
  const { shared } = context;
  if (shared.token && shared.expires > Date.now()) return shared.token;
  // Cleared on settle, so a failed refresh is retried by the next call of the same request.
  context.refreshing ??= refresh(shared).finally(() => { context.refreshing = null; });
  return context.refreshing;
}

async function getSponsr(path, context, content = false) {
  const request = (token) => sponsrFetch(API + path, {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
    redirect: 'manual',
  });
  const token = await accessToken(context);
  let response = await request(token);
  rejectChallenge(response);
  if (response.status === 401) {
    // Expire only the refused token; a newer one stored by another request stays valid.
    if (context.shared.token === token) context.shared.expires = 0;
    response = await request(await accessToken(context));
    rejectChallenge(response);
    if (response.status === 401) {
      throw new ServiceError('SESSION_REJECTED', 502, { details: responseDetails(response) });
    }
  }
  if (content && response.status === 403) throw new ServiceError('NO_ACCESS', 403);
  if (content && response.status === 404) throw new ServiceError('POST_NOT_FOUND', 404);
  return readUpstream(response);
}

function listFrom(data) {
  const list = data?.list ?? data?.rows ?? data?.response?.rows;
  if (!Array.isArray(list)) throw new ServiceError('BAD_RESPONSE', 502);
  return list;
}

async function subscriptionProjects(context) {
  const data = await getSponsr('/content/projects/subscribed?withoutPagination=true', context);
  const projects = new Map();
  for (const project of listFrom(data)) {
    const projectId = id(project?.id);
    if (!projectId || projects.has(projectId)) continue;
    projects.set(projectId, {
      id: projectId,
      title: plainText(project.title),
      folder: projectFolder(projectId, project.url),
    });
  }
  return projects;
}

// The catalog is never shown without history: an unreadable history would turn every post into "new".
async function readyHistory(env, options) {
  if (!env.DB) throw new ServiceError('HISTORY_UNAVAILABLE', 503);
  try {
    await ensureHistory(env.DB, options);
  } catch {
    throw new ServiceError('HISTORY_UNAVAILABLE', 503);
  }
  return env.DB;
}

const STATUSES = new Set(['new', 'downloaded', 'read']);

// One history read per page: the ids of all visible rows go to D1 together.
async function pageHistory(db, posts) {
  const keys = [...new Set(posts.map(post => post.projectId + '-' + post.postId))];
  if (!keys.length) return new Map();
  let history;
  try {
    history = await historyFor(db, keys);
  } catch {
    throw new ServiceError('HISTORY_UNAVAILABLE', 503);
  }
  for (const key of keys) {
    const state = history?.get(key);
    // Fail closed: without a known copy number the file name and its sidecar cannot be issued,
    // and a copy beyond MAX_COPY would yield a link the bridge itself refuses.
    if (!STATUSES.has(state?.status) || !Number.isSafeInteger(state.copy) || state.copy < 1
      || state.copy > MAX_COPY) {
      throw new ServiceError('HISTORY_UNAVAILABLE', 503);
    }
  }
  return history;
}

async function listSubscriptions(context, env) {
  await readyHistory(env, { probe: true });
  const projects = await subscriptionProjects(context);
  return json(buildLists(projects.values(), context.language));
}

function positive(value, fallback, maximum) {
  if (value === null) return fallback;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(number) || number < 1 || number > maximum) {
    throw new ServiceError('BAD_PAGE', 400);
  }
  return number;
}

async function catalogEntry(post, state, projects, origin, expires, key, language) {
  const known = projects.get(post.projectId);
  const name = epubFilename(post.postId, state.copy, post.title, post.date);
  return {
    id: post.projectId + '-' + post.postId,
    title: catalogTitle(post.title, language),
    author: catalogAuthor(post.date, label(post.projectTitle || known?.title, ''), state.status),
    // A subscribed project always uses its /lists folder, even the "project-N" fallback,
    // so the feed and the project list never put one post into two folders.
    folder: known ? known.folder : projectFolder(post.projectId, post.projectUrl),
    base: await downloadBase(origin, `${post.projectId}-${post.postId}-${state.copy}`, expires, key),
    files: [name, name + '.meta.json'],
  };
}

async function listPosts(url, context, env) {
  const query = url.searchParams;
  const view = catalogView(query.get('project') || 'all');
  const page = positive(query.get('page'), 1, 100000);
  const limit = positive(query.get('limit'), 10, 16);
  if (!view) throw new ServiceError('BAD_PROJECT', 400);
  const db = await readyHistory(env);

  // Filtering happens inside one Sponsr page: the page boundaries stay Sponsr's, so the Worker
  // never pages ahead on its own however rare the requested status is.
  const params = new URLSearchParams({ page, limit });
  let path = '/content/feed/posts';
  if (view.project) {
    path = '/content/posts/';
    params.set('project_id', view.project);
    params.set('orderBy', 'date');
    params.set('orderByType', 'desc');
  } else {
    params.set('feed_type', 'all');
  }
  const [data, projects, key] = await Promise.all([
    getSponsr(path + '?' + params, context, Boolean(view.project)),
    subscriptionProjects(context),
    downloadLinkKey(env.BRIDGE_TOKEN),
  ]);
  // Hidden and out-of-project rows keep their slots without reserving copies in history.
  const rows = listFrom(data).map(raw => {
    const post = readPost(raw, view.project);
    if (!post?.postId || !post.projectId || post.hidden) return null;
    if (view.project && post.projectId !== view.project) return null;
    return post;
  });
  const history = await pageHistory(db, rows.filter(Boolean));
  const expires = Math.floor(Date.now() / 1000) + LINK_LIFETIME_SECONDS;
  const posts = [];
  for (const post of rows) {
    const state = post && history.get(post.projectId + '-' + post.postId);
    // A filtered row keeps its slot: CrossPoint counts rows without a title toward the page,
    // so it still sees a full page and asks for the next one.
    posts.push(state && view.statuses.includes(state.status)
      ? await catalogEntry(post, state, projects, url.origin, expires, key, context.language)
      : {});
  }
  return json({ posts });
}

async function acceptEvent(request, env, language) {
  const db = await readyHistory(env);
  try {
    return await receiveEvent(db, request, language);
  } catch {
    // Not a success: the reader keeps the event queued and delivers it again later.
    throw new ServiceError('HISTORY_UNAVAILABLE', 503);
  }
}

// A signed link serves its book once: the claim retires the copy and moves the catalog on to the next one,
// so a stale link cannot hand out a second file that would share the code of the first.
async function claimDownload(db, code) {
  let claimed;
  try {
    claimed = await claimCopy(db, code);
  } catch {
    throw new ServiceError('HISTORY_UNAVAILABLE', 503);
  }
  if (claimed !== true) throw new ServiceError('BAD_LINK', 403);
}

async function buildPost(projectId, postId, context, copy) {
  const params = new URLSearchParams({ project_id: projectId, text: 'true', withFiles: 'true' });
  const data = await getSponsr('/content/posts/' + postId + '?' + params, context, true);
  const post = listFrom(data).map(entry => readPost(entry))
    .find(entry => entry?.postId === postId && entry.projectId === projectId);
  if (!post) throw new ServiceError('BAD_RESPONSE', 502);
  if (post.hidden) throw new ServiceError('NO_ACCESS', 403);
  if (post.truncated) throw new ServiceError('TRUNCATED_TEXT', 502);
  if (!post.html.trim()) throw new ServiceError('EMPTY_POST', 422);

  let fallbackProject = '';
  if (!post.projectTitle) {
    // The single-post endpoint may omit the project name; the subscription list has it.
    const projects = await subscriptionProjects(context).catch(() => null);
    fallbackProject = projects?.get(projectId)?.title ?? '';
  }
  let bytes;
  try {
    bytes = await buildEpub(epubInput(post, fallbackProject, SPONSR_ORIGIN + '/', copy));
  } catch {
    throw new ServiceError('EPUB_FAILED', 500);
  }
  if (bytes === null) throw new ServiceError('EMPTY_POST', 422);
  if (!(bytes instanceof Uint8Array)) throw new ServiceError('EPUB_FAILED', 500);
  return bytes;
}

function epubResponse(bytes, postId) {
  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/epub+zip',
      'Content-Disposition': 'attachment; filename="sponsr-' + postId + '.epub"',
      'Cache-Control': 'no-store',
    },
  });
}

async function route(request, env, url, language) {
  const failure = (code, status, values, headers) => errorResponse(language, code, status, values, headers);
  if (url.pathname === '/') {
    // The health check needs neither the key, nor Sponsr, nor D1.
    const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json' };
    if (request.method === 'HEAD') return new Response(null, { headers });
    if (request.method === 'GET') return json({ service: SERVICE, version: VERSION, capabilities: CAPABILITIES });
    return failure('METHOD_NOT_ALLOWED', 405, {}, { Allow: 'GET, HEAD' });
  }
  const method = url.pathname === '/events' ? 'POST' : 'GET';
  if (request.method !== method) return failure('METHOD_NOT_ALLOWED', 405, {}, { Allow: method });
  // Checked before the bearer and the link signature: a demo or blank key must open neither.
  if (!usableSecret(env.BRIDGE_TOKEN)) return failure('NOT_CONFIGURED', 503);

  // A signed link is the only way in without the bridge key; its HMAC is keyed by BRIDGE_TOKEN.
  const link = url.pathname.match(DOWNLOAD_LINK);
  if (link) {
    if (!await validDownloadLink(link, env.BRIDGE_TOKEN)) return failure('BAD_LINK', 403);
    // The sidecar carries no secret: KOSync may forward metadata to a third-party server.
    if (link[4]) return json({ sponsr_copy: link[1] });
  } else if (!allowedToken(request, env.BRIDGE_TOKEN)) {
    return failure('BAD_KEY', 401);
  }

  // Events carry already collected history, so an expired Sponsr session must not reject them.
  if (url.pathname === '/events') return acceptEvent(request, env, language);

  const configured = configuredSession(env.SPONSR_SESSION);
  if (!configured) return failure('NOT_CONFIGURED', 503);
  const context = requestContext(configured, language);
  if (link) {
    // Checked before Sponsr is asked: without D1 the book could never be claimed.
    if (!env.DB) throw new ServiceError('HISTORY_UNAVAILABLE', 503);
    const [projectId, postId, copy] = link[1].split('-');
    // Claim only a book that is ready: a failed build must leave the link usable for a retry.
    const bytes = await buildPost(projectId, postId, context, copy);
    await claimDownload(env.DB, link[1]);
    return epubResponse(bytes, postId);
  }
  if (url.pathname === '/lists') return listSubscriptions(context, env);
  if (url.pathname === '/posts') return listPosts(url, context, env);
  // The bearer endpoint carries no copy, so it never touches history.
  const entry = url.pathname.match(/^\/posts\/([1-9]\d{0,14})-([1-9]\d{0,14})\.epub$/);
  if (entry) return epubResponse(await buildPost(entry[1], entry[2], context), entry[2]);
  return failure('NOT_FOUND', 404);
}

export default {
  async fetch(request, env) {
    // Firmware leaves missing {cfg.*} keys unexpanded on older installations.
    const language = request.headers.get('X-Sponsr-Language') === 'en' ? 'en' : 'ru';
    try {
      return await route(request, env, new URL(request.url), language);
    } catch (error) {
      if (error instanceof ServiceError) return errorResponse(language, error.code, error.status, error.values);
      return errorResponse(language, 'INTERNAL_ERROR', 500);
    }
  },
};
