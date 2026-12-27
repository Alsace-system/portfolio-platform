import crypto from 'node:crypto';

export const nowIso = () => new Date().toISOString();
export const uuid = () => crypto.randomUUID();
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const randomToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function safeUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (['http:', 'https:', 'mailto:'].includes(url.protocol)) return url.toString();
  } catch { /* invalid */ }
  return '';
}

export const RESERVED_HANDLES = new Set([
  'login', 'logout', 'app', 'api', 'admin', 'u', 'terms', 'privacy', 'help',
  'contact', 'auth', 'media', 'healthz', 'readyz', 'sitemap', 'robots',
  'official', 'support', 'root', 'system', 'portfolio', 'settings', 'works',
]);

export function validHandle(handle) {
  return /^[a-z0-9][a-z0-9_-]{2,29}$/.test(handle) && !RESERVED_HANDLES.has(handle);
}

export function slugify(text, fallbackPrefix = 'work') {
  const slug = String(text ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  // Non-ASCII titles (the common case here) get a readable fallback;
  // uniqueWorkSlug() appends -2, -3, ... on collision. A random suffix
  // made shared work URLs look broken.
  return slug || fallbackPrefix;
}

export function parseCookies(req) {
  const out = {};
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function cookieHeader(name, value, { maxAge, httpOnly = true, secure = false } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'SameSite=Lax'];
  if (httpOnly) parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

// --- image sniffing / metadata stripping (no external deps) ---

export function sniffImage(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mime: 'image/png', ext: 'png' };
  }
  if (buf.length >= 6 && ['GIF87a', 'GIF89a'].includes(buf.subarray(0, 6).toString('ascii'))) {
    return { mime: 'image/gif', ext: 'gif' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
}

/** Remove EXIF (JPEG APP1) and text/eXIf chunks (PNG). Other formats pass through. */
export function stripImageMetadata(buf, mime) {
  try {
    if (mime === 'image/jpeg') {
      const parts = [buf.subarray(0, 2)];
      let i = 2;
      while (i + 4 <= buf.length) {
        if (buf[i] !== 0xff) break;
        const marker = buf[i + 1];
        if (marker === 0xda) { parts.push(buf.subarray(i)); i = buf.length; break; } // SOS: rest is scan data
        const len = buf.readUInt16BE(i + 2);
        if (len < 2 || i + 2 + len > buf.length) break;
        if (marker !== 0xe1) parts.push(buf.subarray(i, i + 2 + len)); // drop APP1 (EXIF/XMP)
        i += 2 + len;
      }
      if (i < buf.length && parts.length === 1) return buf;
      return Buffer.concat(parts);
    }
    if (mime === 'image/png') {
      const drop = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt']);
      const parts = [buf.subarray(0, 8)];
      let i = 8;
      while (i + 12 <= buf.length) {
        const len = buf.readUInt32BE(i);
        const type = buf.subarray(i + 4, i + 8).toString('ascii');
        const total = 12 + len;
        if (i + total > buf.length) break;
        if (!drop.has(type)) parts.push(buf.subarray(i, i + total));
        i += total;
        if (type === 'IEND') break;
      }
      return Buffer.concat(parts);
    }
  } catch { /* fall through to original */ }
  return buf;
}

// --- minimal ZIP writer (store method) for data export ---

const crcTable = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function makeZip(files) {
  // files: [{name, data: Buffer}]
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const crc = crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 flag
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(file.data.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    chunks.push(local, name, file.data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(file.data.length, 20);
    cen.writeUInt32LE(file.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += local.length + name.length + file.data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, end]);
}

// --- simple in-memory rate limiter (single-replica deployment) ---

export class RateLimiter {
  constructor() { this.hits = new Map(); }
  check(key, limit, windowMs) {
    const now = Date.now();
    const arr = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) { this.hits.set(key, arr); return false; }
    arr.push(now);
    this.hits.set(key, arr);
    if (this.hits.size > 10000) this.hits.clear();
    return true;
  }
}

export function problem(res, status, title, detail) {
  const body = JSON.stringify({ type: 'about:blank', title, status, detail });
  res.writeHead(status, { 'content-type': 'application/problem+json; charset=utf-8' });
  res.end(body);
}

export function json(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
