// Image download for EPUB embedding. Images are stored as received: the Worker
// has a 10 ms CPU budget on the free plan, so nothing is decoded or re-encoded.

export const IMAGE_LIMITS = Object.freeze({
  maxImages: 6,
  maxImageBytes: 512 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  timeoutMs: 5000,
  // Guards the reader's decoder against huge bitmaps it cannot render anyway.
  maxDimension: 4096,
});

// Exact host names only: no wildcard subdomains, so a lookalike host or an
// arbitrary *.sponsr.ru service cannot be reached through post HTML.
export const TRUSTED_IMAGE_HOSTS = new Set(['sponsr.ru', 'www.sponsr.ru', 'media.sponsr.ru']);

export function trustedImageUrl(url) {
  return url instanceof URL
    && url.protocol === 'https:'
    && url.port === ''
    && !url.username
    && !url.password
    && TRUSTED_IMAGE_HOSTS.has(url.hostname);
}

function uint32(bytes, offset) {
  return bytes[offset] * 0x1000000 + (bytes[offset + 1] << 16) + (bytes[offset + 2] << 8) + bytes[offset + 3];
}

// Walks segment headers up to the start of scan data. A cut download is
// rejected cheaply: the file must end with EOI and the scan header must fit
// before it. Entropy-coded data itself is not decoded.
function jpegSize(bytes) {
  const end = bytes.length;
  if (end < 4 || bytes[end - 2] !== 0xFF || bytes[end - 1] !== 0xD9) return null;
  let size = null;
  let offset = 2;
  while (offset + 4 <= end) {
    if (bytes[offset] !== 0xFF) return null;
    const marker = bytes[offset + 1];
    if (marker === 0xFF) {
      offset += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) {
      offset += 2;
      continue;
    }
    // End of image before any scan means a broken file.
    if (marker === 0xD9) return null;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2) return null;
    if (marker === 0xDA) return size && offset + 2 + length <= end - 2 ? size : null;
    const frame = marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
    if (frame && !size) {
      if (offset + 9 > end) return null;
      size = {
        height: (bytes[offset + 5] << 8) | bytes[offset + 6],
        width: (bytes[offset + 7] << 8) | bytes[offset + 8],
      };
    }
    offset += 2 + length;
  }
  return null;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];

function chunkType(bytes, offset) {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}

// Walks chunk headers without CRC or inflate: a cut download has no complete
// IEND chunk. Image data must be present before IEND.
function pngComplete(bytes) {
  let offset = 8;
  let hasData = false;
  while (offset + 12 <= bytes.length) {
    const length = uint32(bytes, offset);
    const next = offset + 12 + length;
    if (next > bytes.length) return false;
    const type = chunkType(bytes, offset);
    if (type === 'IEND') return hasData && length === 0;
    if (type === 'IDAT') hasData = true;
    offset = next;
  }
  return false;
}

// Detects the format from the bytes, not from Content-Type, reads the header
// needed for dimensions and checks that the file is not cut short.
export function imageInfo(bytes, maxDimension = IMAGE_LIMITS.maxDimension) {
  let info = null;
  if (bytes.length >= 24 && PNG_SIGNATURE.every((value, index) => bytes[index] === value)
    && uint32(bytes, 8) === 13 && chunkType(bytes, 8) === 'IHDR' && pngComplete(bytes)) {
    info = { type: 'image/png', extension: 'png', width: uint32(bytes, 16), height: uint32(bytes, 20) };
  } else if (bytes.length >= 4 && bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) {
    const size = jpegSize(bytes);
    if (size) info = { type: 'image/jpeg', extension: 'jpg', ...size };
  }
  if (!info) return null;
  if (!(info.width > 0 && info.height > 0 && info.width <= maxDimension && info.height <= maxDimension)) return null;
  return info;
}

// Rejects as soon as the signal aborts, even if the runtime ignores the signal.
function untilAborted(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

function discard(response) {
  if (response?.body && !response.body.locked) response.body.cancel().catch(() => {});
}

async function readLimited(response, limit, signal) {
  // Repeated headers are merged as "N, N"; any oversized value is enough to stop.
  const declared = (response.headers.get('content-length') || '').split(',');
  if (declared.some((value) => Number(value.trim()) > limit)) {
    discard(response);
    throw new Error('image too large');
  }
  if (!response.body) throw new Error('empty body');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await untilAborted(reader.read(), signal);
      if (done) break;
      size += value.byteLength;
      // Stop pulling the stream right away instead of trusting Content-Length.
      if (size > limit) throw new Error('image too large');
      chunks.push(value);
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchImage(href, budget, limits, signal) {
  // No cookies, tokens or referrer: the request carries only the public URL.
  const response = await untilAborted(globalThis.fetch(href, {
    method: 'GET',
    redirect: 'manual',
    headers: { Accept: 'image/png, image/jpeg' },
    signal,
  }), signal);
  const mediaType = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const finalUrl = response.url || href;
  if (response.status !== 200 || response.redirected || finalUrl !== href
    || (mediaType && !mediaType.startsWith('image/') && mediaType !== 'application/octet-stream')) {
    discard(response);
    throw new Error('unsuitable image response');
  }
  const bytes = await readLimited(response, budget, signal);
  const info = imageInfo(bytes, limits.maxDimension);
  if (!info) throw new Error('unsupported image');
  return { bytes, ...info };
}

// Downloads images one by one in document order. Sequential fetching keeps the
// result deterministic under the shared byte budget and caps subrequests.
// Returns Map<href, {bytes, type, extension, width, height}>; failed images are absent.
export async function fetchImages(hrefs, overrides = {}) {
  const limits = { ...IMAGE_LIMITS, ...overrides };
  const images = new Map();
  const queue = hrefs.slice(0, limits.maxImages);
  if (!queue.length) return images;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('image timeout')), limits.timeoutMs);
  let total = 0;
  try {
    for (const href of queue) {
      if (controller.signal.aborted) break;
      const budget = Math.min(limits.maxImageBytes, limits.maxTotalBytes - total);
      if (budget <= 0) break;
      try {
        const image = await fetchImage(href, budget, limits, controller.signal);
        images.set(href, image);
        total += image.bytes.byteLength;
      } catch {
        // A broken image must not cost the article: the caller keeps a link instead.
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return images;
}
