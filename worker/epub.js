import { parseFragment } from 'parse5';
import { strToU8, zipSync } from 'fflate';
import { fetchImages, trustedImageUrl } from './images.js';

// Service labels live under stable keys so a translation can be added later;
// missing keys fall back to Russian. Article text itself is never translated.
export const EPUB_STRINGS = {
  ru: {
    contents: 'Содержание',
    image: 'Изображение',
    untitled: 'Без названия',
    separator: ' · ',
    months: ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа',
      'сентября', 'октября', 'ноября', 'декабря'],
  },
};

function label(key, locale = 'ru') {
  return EPUB_STRINGS[locale]?.[key] ?? EPUB_STRINGS.ru[key];
}

const elements = new Set([
  'p', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'code',
  'b', 'strong', 'i', 'em', 'u', 's', 'sub', 'sup', 'ul', 'ol', 'li', 'a', 'table',
  'caption', 'colgroup', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'figure', 'figcaption',
  'dl', 'dt', 'dd',
]);
// noscript is parsed as raw text by parse5, so its markup would leak as text.
const ignored = new Set(['script', 'style', 'iframe', 'object', 'template', 'svg', 'form',
  'noscript', 'textarea', 'select', 'button']);

// XML 1.0 forbids C0 controls, lone surrogates and the noncharacters U+FFFE/U+FFFF.
// Escapes keep the pattern readable; with the u flag paired surrogates are kept.
const invalidXml = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uD800-\uDFFF\u{FFFE}\u{FFFF}]/gu;

function escapeXml(value) {
  return String(value)
    .replace(invalidXml, '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&apos;');
}

function attribute(node, name) {
  return node.attrs?.find((item) => item.name === name)?.value;
}

function httpUrl(value, baseUrl) {
  if (!value) return null;
  try {
    const url = new URL(value.trim(), baseUrl);
    return /^(https?):$/.test(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function imageUrl(node, baseUrl) {
  return httpUrl(attribute(node, 'src'), baseUrl);
}

// The fragment is not sent over the wire; dropping it for the request keeps
// one download per file, while the fallback link keeps the author's fragment.
function imageKey(url) {
  const copy = new URL(url);
  copy.hash = '';
  return copy.href;
}

// Only fragment-only hrefs point inside the post: baseUrl is the Sponsr origin,
// so "https://sponsr.ru/#x" is another page and stays an external link.
function localFragment(href) {
  const value = href?.trim();
  return value?.startsWith('#') ? value.slice(1) : null;
}

// Like a browser: the raw fragment first, then its percent-decoded form, so
// both "#сноска" and "#%D1%81..." reach id="сноска".
function findTarget(targets, fragment) {
  if (targets.has(fragment)) return targets.get(fragment);
  try {
    return targets.get(decodeURIComponent(fragment));
  } catch {
    return undefined;
  }
}

// Readable ASCII source ids are kept; others (Cyrillic, spaces, leading digit)
// get generated ones, since reader firmware may not match non-ASCII fragments.
const safeId = /^[A-Za-z][A-Za-z0-9_.-]*$/;

// Ids go only to targets some link actually reaches, so the output carries no
// stray or duplicate ids.
function anchorIds(found) {
  const reached = new Set();
  for (const fragment of found.fragments) {
    const node = findTarget(found.targets, fragment);
    if (node) reached.add(node);
  }
  const ids = new Map();
  const used = new Set();
  for (const [name, node] of found.targets) {
    if (reached.has(node) && !ids.has(node) && safeId.test(name)) {
      ids.set(node, name);
      used.add(name);
    }
  }
  let counter = 0;
  for (const node of reached) {
    if (ids.has(node)) continue;
    let id;
    do {
      counter += 1;
      id = 'note-' + counter;
    } while (used.has(id));
    ids.set(node, id);
    used.add(id);
  }
  return ids;
}

// One pass over visible nodes: finds real text and trusted image candidates in
// document order, so an empty post is rejected before any image request. It also
// collects link targets (first element wins for a repeated id) and local links.
function scan(node, baseUrl, found) {
  if (node.nodeName === '#text') {
    if (!found.hasText && node.value.trim()) found.hasText = true;
    return;
  }
  if (node.nodeName === '#comment' || ignored.has(node.tagName)) return;
  // Void elements (img, br, hr) are targets too: render puts the id on the
  // element itself or on the fallback that replaces an image.
  const names = [attribute(node, 'id'), node.tagName === 'a' ? attribute(node, 'name') : null];
  for (const name of names) {
    if (name && !found.targets.has(name)) found.targets.set(name, node);
  }
  if (node.tagName === 'img') {
    const url = imageUrl(node, baseUrl);
    if (url && trustedImageUrl(url)) found.images.add(imageKey(url));
    return;
  }
  if (node.tagName === 'a') {
    const fragment = localFragment(attribute(node, 'href'));
    if (fragment !== null) found.fragments.push(fragment);
  }
  for (const child of node.childNodes ?? []) scan(child, baseUrl, found);
}

// Internal links become "#id" or, without a reachable target, plain text: a
// link to the site root would leave the book.
function linkHref(node, context) {
  const href = attribute(node, 'href');
  const fragment = localFragment(href);
  if (fragment === null) return httpUrl(href, context.baseUrl)?.href ?? null;
  const id = context.anchors.get(findTarget(context.targets, fragment));
  return id ? '#' + id : null;
}

function render(node, context, insideLink = false) {
  if (node.nodeName === '#text') return escapeXml(node.value);
  const tag = node.tagName;
  if (ignored.has(tag) || node.nodeName === '#comment') return '';
  const id = context.anchors.get(node);
  const idAttribute = id ? ' id="' + id + '"' : '';
  // Void elements carry the id themselves; col cannot take a marker span in a table.
  if (tag === 'br' || tag === 'hr' || tag === 'col') return '<' + tag + idAttribute + ' />';
  if (tag === 'img') {
    const source = imageUrl(node, context.baseUrl);
    const alt = (attribute(node, 'alt') || '').trim();
    const embedded = source && context.images.get(imageKey(source));
    if (embedded) return '<img' + idAttribute + ' src="' + embedded.path + '" alt="' + escapeXml(alt) + '" />';
    const caption = escapeXml(alt || label('image'));
    if (source && !insideLink) return '<a href="' + escapeXml(source.href) + '"' + idAttribute + '>' + caption + '</a>';
    // Inside a link the caption stays plain text so the outer link is not
    // split; a span keeps the target only when some link reaches it.
    return id ? '<span' + idAttribute + '>' + caption + '</span>' : caption;
  }
  // A link inside a link is dropped to its text: nested anchors are invalid.
  const destination = tag === 'a' && !insideLink ? linkHref(node, context) : null;
  const hasLink = insideLink || destination !== null;
  const children = (node.childNodes ?? []).map((child) => render(child, context, hasLink)).join('');
  if (tag === 'a') {
    if (destination !== null) return '<a href="' + escapeXml(destination) + '"' + idAttribute + '>' + children + '</a>';
    return id ? '<span' + idAttribute + '>' + children + '</span>' : children;
  }
  // Unknown wrappers (section, article) may hold blocks, so the target becomes
  // an empty marker in front of the content instead of an inline wrapper.
  if (!elements.has(tag)) return id ? '<span' + idAttribute + '></span>' + children : children;
  return '<' + tag + idAttribute + '>' + children + '</' + tag + '>';
}

// Accepts the contract's Date or null; numbers and strings are tolerated for
// older callers that pass the raw Sponsr value.
function publicationDate(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date
    ? value
    : new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? date : null;
}

// UTC keeps the printed day consistent with the UTC date in the file name.
function displayDate(date) {
  return date.getUTCDate() + ' ' + label('months')[date.getUTCMonth()] + ' ' + date.getUTCFullYear();
}

function isoSeconds(date) {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function plain(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function xhtml(title, body, extraNamespace = '') {
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<html xmlns="http://www.w3.org/1999/xhtml"' + extraNamespace + ' xml:lang="ru" lang="ru">'
    + '<head><title>' + title + '</title><meta charset="utf-8" /></head><body>' + body + '</body></html>';
}

// Contract: await buildEpub({identifier, html, title, creator, project, date, baseUrl}).
// Resolves to a Uint8Array, or null when the post has no text.
// `options.limits` overrides IMAGE_LIMITS (tests use it for short timeouts).
export async function buildEpub(post, options = {}) {
  const tree = parseFragment(typeof post.html === 'string' ? post.html : '');
  const found = { hasText: false, images: new Set(), targets: new Map(), fragments: [] };
  scan(tree, post.baseUrl, found);
  if (!found.hasText) return null;

  const downloaded = await fetchImages([...found.images], options.limits);
  const images = new Map();
  const imageFiles = {};
  const imageItems = [];
  for (const [href, image] of downloaded) {
    const number = images.size + 1;
    const path = 'images/' + number + '.' + image.extension;
    images.set(href, { path });
    imageFiles['EPUB/' + path] = image.bytes;
    imageItems.push('<item id="image' + number + '" href="' + path + '" media-type="' + image.type + '" />');
  }
  const content = render(tree, { baseUrl: post.baseUrl, images, targets: found.targets, anchors: anchorIds(found) });

  const title = escapeXml(plain(post.title) || label('untitled'));
  const project = plain(post.project);
  const creator = plain(post.creator) || project;
  const date = publicationDate(post.date);
  const byline = [project, date ? displayDate(date) : ''].filter(Boolean).map(escapeXml).join(label('separator'));
  const header = '<h1>' + title + '</h1>' + (byline ? '<p>' + byline + '</p>' : '');

  const packageDocument = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id" xml:lang="ru">'
    + '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">'
    + '<dc:identifier id="id">' + escapeXml(post.identifier ?? '') + '</dc:identifier>'
    + '<dc:title>' + title + '</dc:title><dc:language>ru</dc:language>'
    + (creator ? '<dc:creator>' + escapeXml(creator) + '</dc:creator>' : '')
    + (date ? '<dc:date>' + isoSeconds(date) + '</dc:date>' : '')
    + '<meta property="dcterms:modified">' + isoSeconds(new Date()) + '</meta></metadata>'
    + '<manifest><item id="post" href="post.xhtml" media-type="application/xhtml+xml" />'
    + '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav" />'
    + imageItems.join('') + '</manifest>'
    + '<spine><itemref idref="post" /></spine></package>';
  const container = '<?xml version="1.0" encoding="UTF-8"?>'
    + '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">'
    + '<rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml" /></rootfiles></container>';
  const navigation = '<nav epub:type="toc" id="toc"><h1>' + escapeXml(label('contents')) + '</h1><ol><li><a href="post.xhtml">'
    + title + '</a></li></ol></nav>';

  // Everything is stored uncompressed: deflate costs CPU the free plan lacks,
  // and JPEG/PNG data is already compressed.
  return zipSync({
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(container),
    'EPUB/package.opf': strToU8(packageDocument),
    'EPUB/nav.xhtml': strToU8(xhtml(title, navigation, ' xmlns:epub="http://www.idpf.org/2007/ops"')),
    'EPUB/post.xhtml': strToU8(xhtml(title, header + content)),
    ...imageFiles,
  }, { level: 0 });
}
