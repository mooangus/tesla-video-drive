'use strict';

// ============================================================
// STREMIO: add-on catalogs, metadata, streams and playback grants
// All add-on URLs and stream URLs stay on the server; the browser only gets
// normalized metadata and opaque stream/playback tokens.
// ============================================================
const crypto = require('crypto');
const express = require('express');

// Stream debug logging (server console), mirrors server.js helpers.
const STREAM_DEBUG = String(process.env.STREAM_DEBUG || '1') !== '0';
function streamLog(tag, message) {
  if (STREAM_DEBUG) console.log('[stream:' + tag + '] ' + message);
}
function urlForLog(raw) {
  try {
    const u = new URL(String(raw));
    return u.origin + u.pathname + (u.search ? '?…' : '');
  } catch (e) {
    return String(raw).slice(0, 120);
  }
}

const DEFAULT_CINEMETA_MANIFEST = 'https://v3-cinemeta.strem.io/manifest.json';
const MAX_ADDON_URL = 2048;
const MAX_STREAM_URL = 8192;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_ADDON_IMPORT_BYTES = 256 * 1024;
const MAX_ADDON_IMPORT_ENTRIES = 200;
const MAX_BACKUP_SETTINGS_BYTES = 384 * 1024;
const MAX_BACKUP_PAYLOAD_BYTES = 512 * 1024;
const MAX_BACKUP_REMOTE_BYTES = 900 * 1024;
const MAX_SERVER_BACKUPS = 100;
const BACKUP_EXPIRY_DAYS = 365;
const BACKUP_PASTE_HOST = 'dpaste.com';
const SERVER_BACKUP_ID_RE = /^[a-f0-9]{32}$/;
const MANIFEST_TTL_MS = 10 * 60 * 1000;
const CATALOG_TTL_MS = 5 * 60 * 1000;
const SEARCH_TTL_MS = 2 * 60 * 1000;
const META_TTL_MS = 10 * 60 * 1000;
const STREAM_CANDIDATE_TTL_MS = 2 * 60 * 60 * 1000;
const PLAYBACK_TTL_MS = 8 * 60 * 60 * 1000;

function envFlag(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

function parseAddonList(value) {
  return String(value || '').split(/[\s,]+/).map(function (s) { return s.trim(); }).filter(Boolean);
}

function parseAddonImportText(value) {
  const entries = [];
  const lines = String(value || '').replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  for (const rawLine of lines) {
    let line = rawLine;
    const hash = line.indexOf('#');
    if (hash >= 0) line = line.slice(0, hash);
    line = line.trim();
    if (!line) continue;
    for (const token of line.split(/[\s,]+/)) {
      if (!token) continue;
      entries.push(token);
      if (entries.length > MAX_ADDON_IMPORT_ENTRIES) return null;
    }
  }
  return entries;
}

function sanitizeBackupSettings(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  function addList(key, maxItems) {
    if (typeof raw[key] !== 'string' || !raw[key] || raw[key].length > 512 * 1024) return;
    let list;
    try { list = JSON.parse(raw[key]); } catch (e) { return; }
    if (!Array.isArray(list)) return;
    const kept = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      kept.push(item);
      if (kept.length >= maxItems) break;
    }
    out[key] = JSON.stringify(kept);
  }
  addList('stremio_favorites', 300);
  addList('stremio_recent', 80);
  if (raw.stremio_format === 'h264' || raw.stremio_format === 'h265') {
    out.stremio_format = raw.stremio_format;
  }
  let volume = null;
  if (typeof raw.stremio_vol === 'string' && /^\d{1,3}$/.test(raw.stremio_vol)) volume = parseInt(raw.stremio_vol, 10);
  else if (typeof raw.stremio_vol === 'number' && Number.isInteger(raw.stremio_vol)) volume = raw.stremio_vol;
  if (volume != null && volume >= 0 && volume <= 100) out.stremio_vol = String(volume);
  let total = 0;
  for (const key of Object.keys(out)) total += Buffer.byteLength(key) + Buffer.byteLength(out[key]);
  if (total > MAX_BACKUP_SETTINGS_BYTES) {
    const err = new Error('Browser settings are too large to back up');
    err.httpStatus = 400;
    throw err;
  }
  return out;
}

function parseBackupLink(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > 2048) return null;

  function keyFromHash(hash) {
    if (!hash) return null;
    let keyText = hash.indexOf('k=') === 0 ? hash.slice(2) : hash;
    try { keyText = decodeURIComponent(keyText); } catch (e) { return null; }
    if (!/^[A-Za-z0-9_-]{43}$/.test(keyText)) return null;
    const key = Buffer.from(keyText, 'base64url');
    return key.length === 32 ? key : null;
  }

  // Relative server link: /api/stremio/backup/<id>#k=...
  if (text.charAt(0) === '/') {
    const hashIdx = text.indexOf('#');
    const pathPart = hashIdx >= 0 ? text.slice(0, hashIdx) : text;
    const hash = hashIdx >= 0 ? text.slice(hashIdx + 1) : '';
    const m = /^\/api\/(?:stremio|profile)\/backup\/([a-f0-9]{32})\/?$/.exec(pathPart);
    if (!m) return null;
    const key = keyFromHash(hash);
    return key ? { kind: 'server', id: m[1], key: key, href: '' } : null;
  }

  let url;
  try { url = new URL(text); } catch (e) { return null; }
  if (url.username || url.password || url.search) return null;
  const key = keyFromHash(url.hash ? url.hash.slice(1) : '');
  if (!key) return null;

  if (url.protocol === 'https:' && url.hostname === BACKUP_PASTE_HOST && (!url.port || url.port === '443')) {
    const m = /^\/([A-Za-z0-9]{4,32})(?:\.txt)?\/?$/.exec(url.pathname);
    if (!m) return null;
    return { kind: 'dpaste', id: m[1], key: key };
  }
  if (url.protocol === 'https:' || url.protocol === 'http:') {
    const m = /^\/api\/(?:stremio|profile)\/backup\/([a-f0-9]{32})\/?$/.exec(url.pathname);
    if (!m) return null;
    return { kind: 'server', id: m[1], key: key, href: url.protocol + '//' + url.host + url.pathname };
  }
  return null;
}

function encryptBackupPayload(payload) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    key: key,
    envelope: {
      format: 'tvd-stremio-backup',
      version: 1,
      alg: 'A256GCM',
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      data: data.toString('base64url'),
    },
  };
}

function decryptBackupEnvelope(envelope, key) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)
      || envelope.format !== 'tvd-stremio-backup' || envelope.version !== 1 || envelope.alg !== 'A256GCM'
      || typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.data !== 'string') {
    const err = new Error('Backup file has an unsupported format');
    err.httpStatus = 400;
    throw err;
  }
  let payload;
  try {
    const iv = Buffer.from(envelope.iv, 'base64url');
    const tag = Buffer.from(envelope.tag, 'base64url');
    if (iv.length !== 12 || tag.length !== 16) throw new Error('invalid envelope');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      decipher.update(Buffer.from(envelope.data, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
    payload = JSON.parse(plain);
  } catch (e) {
    const err = new Error('Backup could not be decrypted (wrong or missing key, or damaged backup)');
    err.httpStatus = 400;
    throw err;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    const err = new Error('Backup data is not a supported backup');
    err.httpStatus = 400;
    throw err;
  }
  const format = String(payload.format || '');
  const version = Number(payload.version || 0);
  if ((format === 'tvd-stremio-backup' && version === 1)
      || (format === 'tvd-profile-backup' && version === 2)) {
    return payload;
  }
  const err = new Error('Backup data is not a supported backup format');
  err.httpStatus = 400;
  throw err;
}


// Backup/restore transport helpers (module-level so both the Stremio routes
// and the profile routes can reuse them). They depend only on module-level
// constants and globals, never on createStremio state.
async function dpasteRequest(url, opts, timeoutMs) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let res;
    try {
      res = await fetch(url, Object.assign({}, opts, {
        redirect: 'error',
        headers: Object.assign({ 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36', 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
                              (opts && opts.headers) || {}),
        signal: AbortSignal.timeout(timeoutMs || 10000),
      }));
    } catch (e) {
      const err = new Error('Could not reach the backup service (dpaste.com)');
      err.httpStatus = 502;
      throw err;
    }
    if (res && res.status === 429 && attempt === 0) {
      await new Promise(function (resolve) { setTimeout(resolve, 1500); });
      continue;
    }
    return res;
  }
  return null;
}

async function uploadBackupToDpaste(envelopeText) {
  const form = new URLSearchParams();
  form.set('content', envelopeText);
  form.set('syntax', 'json');
  form.set('title', 'TVD profile backup');
  form.set('expiry_days', String(BACKUP_EXPIRY_DAYS));
  const res = await dpasteRequest('https://' + BACKUP_PASTE_HOST + '/api/v2/', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', Accept: 'text/plain' },
    body: form.toString(),
  }, 10000);
  if (!res || !res.ok) {
    const err = new Error(res && res.status === 429
      ? 'Backup service is rate limiting requests; try again in a moment'
      : 'Backup service returned HTTP ' + ((res && res.status) || 'error'));
    err.httpStatus = 502;
    throw err;
  }
  const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
  let pasteUrl = String(location || '').trim();
  if (!pasteUrl && typeof res.text === 'function') {
    try { pasteUrl = String(await res.text()).trim().split(/\s+/)[0]; } catch (e) {}
  }
  const match = /^https:\/\/dpaste\.com\/([A-Za-z0-9]{4,32})$/.exec(pasteUrl);
  if (!match) {
    const err = new Error('Backup service returned an invalid link');
    err.httpStatus = 502;
    throw err;
  }
  return 'https://' + BACKUP_PASTE_HOST + '/' + match[1];
}

async function downloadBackupFromDpaste(id) {
  const res = await dpasteRequest('https://' + BACKUP_PASTE_HOST + '/' + id + '.txt', {
    method: 'GET',
    headers: { Accept: 'text/plain' },
  }, 10000);
  if (res && res.status === 429) {
    const err = new Error('Backup service is rate limiting requests; try again in a moment');
    err.httpStatus = 502;
    throw err;
  }
  if (res && res.status === 404) {
    const err = new Error('Backup not found or expired');
    err.httpStatus = 404;
    throw err;
  }
  if (!res || !res.ok) {
    const err = new Error('Backup service returned HTTP ' + ((res && res.status) || 'error'));
    err.httpStatus = 502;
    throw err;
  }
  const contentLength = res.headers && typeof res.headers.get === 'function'
    ? Number(res.headers.get('content-length')) : 0;
  if (contentLength && contentLength > MAX_BACKUP_REMOTE_BYTES) {
    const err = new Error('Backup file is too large');
    err.httpStatus = 502;
    throw err;
  }
  let text;
  try { text = await res.text(); } catch (e) {
    const err = new Error('Could not read the backup file');
    err.httpStatus = 502;
    throw err;
  }
  text = String(text || '');
  if (text.length > MAX_BACKUP_REMOTE_BYTES) {
    const err = new Error('Backup file is too large');
    err.httpStatus = 502;
    throw err;
  }
  return text;
}

function cleanOneLine(value, max) {
  // eslint-disable-next-line no-control-regex -- strip control characters on purpose
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max || 200);
}

function cleanMultiline(value, max) {
  // eslint-disable-next-line no-control-regex -- keep newlines, strip other controls
  return String(value == null ? '' : value).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ').trim().slice(0, max || 2000);
}

function cleanStringArray(value, maxItems, maxLen) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const s = cleanOneLine(item, maxLen || 80);
    if (s && out.indexOf(s) < 0) out.push(s);
    if (out.length >= (maxItems || 20)) break;
  }
  return out;
}

function safeImageUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) return '';
  try {
    const u = new URL(value.trim());
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
    return u.toString();
  } catch (e) { return ''; }
}

function parseRuntimeSeconds(value) {
  if (typeof value === 'number' && isFinite(value) && value > 0) {
    // Stremio metadata normally uses a string such as "49 min"; a bare number
    // is treated as minutes when it looks like a plausible runtime.
    return value > 600 ? Math.round(value) : Math.round(value * 60);
  }
  const raw = cleanOneLine(value, 80).toLowerCase();
  if (!raw) return null;
  let m = /^(\d+):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (m) {
    if (m[3] != null) return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]);
    return (+m[1]) * 60 + (+m[2]);
  }
  m = /^(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?$/.exec(raw);
  if (m && (m[1] || m[2])) return (+m[1] || 0) * 3600 + (+m[2] || 0) * 60;
  m = /^(\d+)\s*s(?:ec(?:onds?)?)?$/.exec(raw);
  if (m) return +m[1];
  m = /^(\d+)$/.exec(raw);
  if (m) return (+m[1]) * 60;
  return null;
}

function ipv4Blocked(parts) {
  const a = Number(parts[0]), b = Number(parts[1]), c = Number(parts[2]);
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

function hostBlocked(host) {
  host = String(host || '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.slice(-10) === '.localhost'
      || host.slice(-6) === '.local' || host.slice(-9) === '.internal'
      || host.slice(-10) === '.home.arpa' || host.slice(-4) === '.lan') return true;
  let h = host.replace(/^\[|\]$/g, '');
  if (h.slice(0, 7) === '::ffff:') return true;
  const parts = h.indexOf(':') < 0 ? h.split('.') : null;
  if (parts && parts.length === 4 && parts.every(function (part) { return /^\d{1,3}$/.test(part) && Number(part) <= 255; })) {
    return ipv4Blocked(parts);
  }
  if (h.indexOf(':') >= 0) {
    return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h) || /^ff/.test(h) || /^2001:db8:/.test(h);
  }
  // A single-label hostname is almost always an internal name.
  return h.indexOf('.') < 0;
}

function isSafeRemoteUrl(raw, opts) {
  opts = opts || {};
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > (opts.maxLength || MAX_STREAM_URL)) return null;
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (!opts.allowPrivate && hostBlocked(u.hostname)) return null;
  return u;
}

function normalizeAddonInput(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.trim();
  if (!s || s.length > MAX_ADDON_URL) return '';
  if (/^stremio:/i.test(s)) {
    let rest = s.replace(/^stremio:\/{0,2}/i, '');
    if (/^addon\//i.test(rest)) rest = rest.slice(6);
    try {
      if (/^https?%3a/i.test(rest)) rest = decodeURIComponent(rest);
    } catch (e) { return ''; }
    s = /^https?:\/\//i.test(rest) ? rest : ('https://' + rest.replace(/^\/+/, ''));
  } else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    s = 'https://' + s.replace(/^\/+/, '');
  } else if (!/^https?:\/\//i.test(s)) {
    return '';
  }
  let u;
  try { u = new URL(s); } catch (e) { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  if (u.username || u.password) return '';
  if (!/\/manifest\.json$/i.test(u.pathname)) {
    u.pathname = u.pathname.replace(/\/+$/, '') + '/manifest.json';
  }
  u.hash = '';
  const safe = isSafeRemoteUrl(u.toString(), { maxLength: MAX_ADDON_URL });
  return safe ? safe.toString() : '';
}

function addonBaseUrl(manifestUrl) {
  const u = new URL(manifestUrl);
  let p = u.pathname.replace(/\/manifest\.json$/i, '');
  p = p.replace(/\/+$/, '');
  return u.origin + p;
}

function addonKey(manifestUrl) {
  return crypto.createHash('sha256').update(String(manifestUrl)).digest('hex').slice(0, 16);
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return 'Add-on manifest is not a JSON object';
  }
  if (typeof manifest.id !== 'string' || !manifest.id.trim()
      || typeof manifest.name !== 'string' || !manifest.name.trim()
      || typeof manifest.version !== 'string' || !manifest.version.trim()) {
    return 'Add-on manifest is missing id, name or version';
  }
  if (!Array.isArray(manifest.resources)) return 'Add-on manifest is missing resources';
  if (manifest.catalogs != null && !Array.isArray(manifest.catalogs)) {
    return 'Add-on manifest catalogs must be an array';
  }
  return '';
}

function resourceNames(manifest) {
  const names = [];
  const list = manifest && Array.isArray(manifest.resources) ? manifest.resources : [];
  for (const r of list) {
    const name = typeof r === 'string' ? r : (r && typeof r.name === 'string' ? r.name : '');
    const clean = cleanOneLine(name, 32);
    if (clean && names.indexOf(clean) < 0) names.push(clean);
  }
  return names;
}

function supportsResource(manifest, resource, type, id) {
  if (!manifest) return false;
  const list = Array.isArray(manifest.resources) ? manifest.resources : [];
  for (const r of list) {
    let name = '';
    let types = [];
    let prefixes = [];
    if (typeof r === 'string') {
      name = r;
      types = Array.isArray(manifest.types) ? manifest.types : [];
      prefixes = Array.isArray(manifest.idPrefixes) ? manifest.idPrefixes : [];
    } else if (r && typeof r === 'object') {
      name = typeof r.name === 'string' ? r.name : '';
      types = Array.isArray(r.types) ? r.types : (Array.isArray(manifest.types) ? manifest.types : []);
      prefixes = Array.isArray(r.idPrefixes) ? r.idPrefixes : (Array.isArray(manifest.idPrefixes) ? manifest.idPrefixes : []);
    }
    if (name !== resource) continue;
    if (types.length && types.indexOf(type) < 0) continue;
    if (prefixes.length && !prefixes.some(function (p) { return typeof p === 'string' && String(id).indexOf(p) === 0; })) continue;
    return true;
  }
  return false;
}

function normalizeManifestCatalogs(manifest, key, addonName) {
  const out = [];
  const list = manifest && Array.isArray(manifest.catalogs) ? manifest.catalogs : [];
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const type = cleanOneLine(c.type, 32);
    const id = cleanOneLine(c.id, 128);
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(type) || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) continue;
    const extra = Array.isArray(c.extra) ? c.extra : [];
    const extraSupported = cleanStringArray(
      Array.isArray(c.extraSupported) && c.extraSupported.length
        ? c.extraSupported
        : extra.map(function (e) { return e && e.name; }),
      20, 32
    ).filter(function (s) { return /^[A-Za-z0-9_]+$/.test(s); });
    const extraRequired = cleanStringArray(c.extraRequired, 20, 32)
      .filter(function (s) { return /^[A-Za-z0-9_]+$/.test(s); });
    extra.forEach(function (e) {
      if (e && e.isRequired && e.name && extraRequired.indexOf(e.name) < 0) extraRequired.push(String(e.name).slice(0, 32));
    });
    let genres = cleanStringArray(c.genres, 100, 60);
    for (const e of extra) {
      if (e && e.name === 'genre' && Array.isArray(e.options)) {
        genres = cleanStringArray(genres.concat(e.options), 100, 60);
      }
    }
    out.push({
      key: key + ':' + type + ':' + id,
      addonKey: key,
      addonName: addonName,
      type: type,
      id: id,
      name: cleanOneLine(c.name, 120) || id,
      genres: genres,
      extraSupported: extraSupported,
      extraRequired: extraRequired,
      supportsSearch: extraSupported.indexOf('search') >= 0,
      supportsSkip: extraSupported.indexOf('skip') >= 0,
    });
    if (out.length >= 200) break;
  }
  return out;
}

function normalizeMetaItem(raw, fallbackType) {
  if (!raw || typeof raw !== 'object') return null;
  const id = cleanOneLine(raw.id || raw.imdb_id, 256);
  if (!id) return null;
  const type = cleanOneLine(raw.type || fallbackType, 32) || fallbackType;
  const runtime = cleanOneLine(raw.runtime, 80);
  return {
    id: id,
    type: type,
    name: cleanOneLine(raw.name, 200) || id,
    poster: safeImageUrl(raw.poster),
    background: safeImageUrl(raw.background),
    logo: safeImageUrl(raw.logo),
    releaseInfo: cleanOneLine(raw.releaseInfo || raw.year, 80),
    imdbRating: cleanOneLine(raw.imdbRating, 16),
    description: cleanOneLine(raw.description, 2000),
    genres: cleanStringArray(raw.genres || raw.genre, 20, 40),
    runtime: runtime,
    runtimeSeconds: parseRuntimeSeconds(runtime),
  };
}

function normalizeMeta(raw, fallbackType) {
  const base = normalizeMetaItem(raw, fallbackType);
  if (!base) return null;
  const videos = [];
  const list = Array.isArray(raw.videos) ? raw.videos : [];
  for (const v of list) {
    if (!v || typeof v !== 'object') continue;
    const id = cleanOneLine(v.id, 256);
    if (!id) continue;
    const seasonNum = parseInt(v.season, 10);
    const episodeNum = parseInt(v.number != null ? v.number : v.episode, 10);
    videos.push({
      id: id,
      name: cleanOneLine(v.name || v.title, 200) || id,
      season: isFinite(seasonNum) ? seasonNum : null,
      episode: isFinite(episodeNum) ? episodeNum : null,
      released: cleanOneLine(v.released || v.firstAired, 80),
      overview: cleanOneLine(v.overview || v.description, 2000),
      thumbnail: safeImageUrl(v.thumbnail),
      rating: cleanOneLine(v.rating, 16),
    });
    if (videos.length >= 3000) break;
  }
  base.cast = cleanStringArray(raw.cast, 20, 80);
  base.director = cleanStringArray(raw.director, 10, 80);
  base.writer = cleanStringArray(raw.writer, 10, 80);
  base.videos = videos;
  return base;
}

function extractProxyHeaders(behaviorHints) {
  const out = { userAgent: '', referrer: '' };
  const hints = behaviorHints && typeof behaviorHints === 'object' ? behaviorHints : {};
  const proxy = hints.proxyHeaders && typeof hints.proxyHeaders === 'object' ? hints.proxyHeaders : {};
  const req = proxy.request && typeof proxy.request === 'object' ? proxy.request : null;
  if (!req) return out;
  Object.keys(req).forEach(function (name) {
    const lower = String(name).toLowerCase();
    if (lower !== 'user-agent' && lower !== 'referer') return;
    // External input: never allow CRLF/control chars into ffmpeg arguments.
    // eslint-disable-next-line no-control-regex -- strip control characters on purpose
    const value = String(req[name] == null ? '' : req[name]).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 512);
    if (!value) return;
    if (lower === 'user-agent') out.userAgent = value;
    else out.referrer = value;
  });
  return out;
}

function createStremio(userStore) {
  if (!userStore
      || typeof userStore.getUserAddons !== 'function'
      || typeof userStore.setUserAddons !== 'function'
      || typeof userStore.getBackup !== 'function'
      || typeof userStore.putBackup !== 'function'
      || typeof userStore.pruneBackups !== 'function') {
    throw new Error('createStremio requires a per-user store');
  }
  const defaultRaw = process.env.STREMIO_DEFAULT_ADDON != null
    ? String(process.env.STREMIO_DEFAULT_ADDON).trim()
    : DEFAULT_CINEMETA_MANIFEST;
  const defaultAddon = /^(off|none|0|false|disabled)$/i.test(defaultRaw) ? '' : defaultRaw;
  const envAddons = parseAddonList(process.env.STREMIO_ADDONS);
  const allowPrivateHosts = envFlag(process.env.STREMIO_ALLOW_PRIVATE_HOSTS);
  const maxUserAddons = Math.max(1, Math.min(100, parseInt(process.env.STREMIO_MAX_ADDONS, 10) || 20));

  const manifestCache = new Map(); // manifestUrl -> { manifest, expiresAt }
  const manifestPending = new Map();
  const catalogCache = new Map();
  const metaCache = new Map();
  const streamCandidates = new Map(); // opaque token -> direct stream details
  const playbackSessions = new Map(); // opaque token -> playback grant
  const hooks = {
    subscribeStream: null,
    parseStart: null,
    sendJson: null,
    enrichCatalog: null,
    enrichSearch: null,
    enrichMeta: null,
  };

  function safeUrl(raw, opts) {
    return isSafeRemoteUrl(raw, Object.assign({ allowPrivate: allowPrivateHosts }, opts || {}));
  }

  function normalizeAddon(raw) {
    if (!allowPrivateHosts) return normalizeAddonInput(raw);
    // Allow private/local add-on hosts only when explicitly opted in. Reuse
    // the same parser but temporarily bypass the host block.
    if (typeof raw !== 'string') return '';
    let s = raw.trim();
    if (!s || s.length > MAX_ADDON_URL) return '';
    if (/^stremio:/i.test(s)) {
      let rest = s.replace(/^stremio:\/{0,2}/i, '');
      if (/^addon\//i.test(rest)) rest = rest.slice(6);
      try {
        if (/^https?%3a/i.test(rest)) rest = decodeURIComponent(rest);
      } catch (e) { return ''; }
      s = /^https?:\/\//i.test(rest) ? rest : ('https://' + rest.replace(/^\/+/, ''));
    } else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) {
      s = 'https://' + s.replace(/^\/+/, '');
    } else if (!/^https?:\/\//i.test(s)) {
      return '';
    }
    let u;
    try { u = new URL(s); } catch (e) { return ''; }
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return '';
    if (!/\/manifest\.json$/i.test(u.pathname)) {
      u.pathname = u.pathname.replace(/\/+$/, '') + '/manifest.json';
    }
    u.hash = '';
    return u.toString();
  }

  // Add-on lists and encrypted backups are stored per signed-in user by the
  // host app (SQLite); this module only sees the four primitives below.
  function readUserAddonUrls(userId) {
    let list;
    try { list = userStore.getUserAddons(String(userId || '')); } catch (e) { list = []; }
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const url = normalizeAddon(raw);
      if (url && out.indexOf(url) < 0) out.push(url);
    }
    return out;
  }

  function writeUserAddonUrls(userId, urls) {
    userStore.setUserAddons(String(userId || ''), (Array.isArray(urls) ? urls : []).map(String));
  }

  function pruneServerBackups(userId) {
    const cutoff = Date.now() - BACKUP_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
    userStore.pruneBackups(String(userId || ''), MAX_SERVER_BACKUPS, cutoff);
  }

  function writeServerBackup(userId, text) {
    pruneServerBackups(userId);
    return userStore.putBackup(String(userId || ''), String(text));
  }

  function readServerBackup(userId, id) {
    if (!SERVER_BACKUP_ID_RE.test(String(id || ''))) return null;
    let text;
    try { text = userStore.getBackup(String(userId || ''), String(id)); } catch (e) { return null; }
    if (typeof text !== 'string' || !text.length || text.length > MAX_BACKUP_REMOTE_BYTES) return null;
    return text;
  }

  function requestOrigin(req) {
    const origin = cleanOneLine(req.headers && req.headers.origin, 300);
    if (/^https?:\/\/[^\s/]+$/.test(origin)) return origin.replace(/\/+$/, '');
    const host = cleanOneLine(req.headers && req.headers.host, 300);
    const proto = cleanOneLine(req.headers && req.headers['x-forwarded-proto'], 20).split(',')[0].trim()
      || String(req.protocol || 'http');
    if (host && /^[\w.-]+(:\d+)?$/.test(host)) return proto + '://' + host;
    return '';
  }

    function configuredEntries(userId) {
    const entries = [];
    const seen = new Set();
    function add(raw, source) {
      const url = normalizeAddon(raw);
      if (!url || seen.has(url)) return;
      seen.add(url);
      entries.push({ manifestUrl: url, source: source });
    }
    if (defaultAddon) add(defaultAddon, 'default');
    envAddons.forEach(function (u) { add(u, 'env'); });
    readUserAddonUrls(userId).forEach(function (u) { add(u, 'user'); });
    return entries;
  }

  async function fetchRemoteText(rawUrl, opts) {
    opts = opts || {};
    const label = opts.label || 'Stremio add-on';
    let current = safeUrl(rawUrl, { maxLength: opts.maxLength || MAX_ADDON_URL });
    if (!current) {
      const e = new Error(label + ' URL is not allowed');
      e.httpStatus = 400;
      throw e;
    }
    const maxBytes = opts.maxBytes || MAX_JSON_BYTES;
    const accept = opts.accept || 'application/json';
    for (let hop = 0; hop <= 5; hop++) {
      let res;
      try {
        res = await fetch(current.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: { Accept: accept, 'User-Agent': 'TeslaVideoDrive/1.0' },
          signal: AbortSignal.timeout(opts.timeout || 15000),
        });
      } catch (e) {
        const err = new Error('Could not reach the ' + label);
        err.httpStatus = 502;
        throw err;
      }
      const status = Number(res && res.status) || (res && res.ok ? 200 : 0);
      if ([301, 302, 303, 307, 308].indexOf(status) >= 0) {
        const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
        if (!location) {
          const err = new Error(label + ' redirect is missing a location');
          err.httpStatus = 502;
          throw err;
        }
        let next;
        try { next = new URL(location, current); } catch (e) {
          const err = new Error(label + ' redirected to an invalid URL');
          err.httpStatus = 502;
          throw err;
        }
        if (!safeUrl(next.toString(), { maxLength: opts.maxLength || MAX_ADDON_URL })) {
          const err = new Error(label + ' redirected to a disallowed host');
          err.httpStatus = 502;
          throw err;
        }
        current = next;
        continue;
      }
      if (res && res.ok === false || status >= 400 || (!status && !(res && res.ok === true))) {
        const err = new Error(label + ' returned HTTP ' + (status || 'error'));
        err.httpStatus = status === 404 ? 404 : 502;
        err.upstreamStatus = status;
        throw err;
      }
      const contentLength = res && res.headers && typeof res.headers.get === 'function'
        ? Number(res.headers.get('content-length')) : 0;
      if (contentLength && contentLength > maxBytes) {
        const err = new Error(label + ' response is too large');
        err.httpStatus = 502;
        throw err;
      }
      if (res && typeof res.text === 'function') {
        let text;
        try { text = await res.text(); } catch (e) {
          const err = new Error('Could not read the ' + label + ' response');
          err.httpStatus = 502;
          throw err;
        }
        text = String(text || '');
        if (text.length > maxBytes) {
          const err = new Error(label + ' response is too large');
          err.httpStatus = 502;
          throw err;
        }
        return text;
      }
      const err = new Error(label + ' returned an empty response');
      err.httpStatus = 502;
      throw err;
    }
    const err = new Error(label + ' redirected too many times');
    err.httpStatus = 502;
    throw err;
  }

  async function fetchJsonRemote(rawUrl, opts) {
    opts = opts || {};
    const label = opts.label || 'Stremio add-on';
    const text = await fetchRemoteText(rawUrl, Object.assign({}, opts, { label: label, accept: 'application/json' }));
    try {
      return JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (e) {
      const err = new Error(label + ' returned invalid JSON');
      err.httpStatus = 502;
      throw err;
    }
  }

  function loadManifest(manifestUrl) {
    const cached = manifestCache.get(manifestUrl);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.manifest);
    if (manifestPending.has(manifestUrl)) return manifestPending.get(manifestUrl);
    const promise = fetchJsonRemote(manifestUrl, { maxBytes: MAX_MANIFEST_BYTES, timeout: 15000 }).then(function (manifest) {
      const problem = validateManifest(manifest);
      if (problem) {
        const err = new Error(problem);
        err.httpStatus = 502;
        throw err;
      }
      manifestCache.set(manifestUrl, { manifest: manifest, expiresAt: Date.now() + MANIFEST_TTL_MS });
      while (manifestCache.size > 200) manifestCache.delete(manifestCache.keys().next().value);
      return manifest;
    });
    manifestPending.set(manifestUrl, promise);
    const clear = function () { if (manifestPending.get(manifestUrl) === promise) manifestPending.delete(manifestUrl); };
    promise.then(clear, clear);
    return promise;
  }

  function makeRecord(entry, manifest) {
    const key = addonKey(entry.manifestUrl);
    const name = cleanOneLine(manifest.name, 120) || ('Add-on ' + key.slice(0, 6));
    return {
      key: key,
      source: entry.source,
      removable: entry.source === 'user',
      builtin: entry.source !== 'user',
      manifestUrl: entry.manifestUrl,
      baseUrl: addonBaseUrl(entry.manifestUrl),
      manifest: manifest,
      name: name,
      version: cleanOneLine(manifest.version, 40),
      description: cleanOneLine(manifest.description, 1000),
      logo: safeImageUrl(manifest.logo),
      resources: resourceNames(manifest),
      types: cleanStringArray(manifest.types, 40, 32),
      catalogs: normalizeManifestCatalogs(manifest, key, name),
      error: null,
    };
  }

  async function getAddonRecords(userId) {
    const entries = configuredEntries(userId);
    return Promise.all(entries.map(async function (entry) {
      try {
        const manifest = await loadManifest(entry.manifestUrl);
        return makeRecord(entry, manifest);
      } catch (e) {
        const key = addonKey(entry.manifestUrl);
        return {
          key: key,
          source: entry.source,
          removable: entry.source === 'user',
          builtin: entry.source !== 'user',
          manifestUrl: entry.manifestUrl,
          baseUrl: addonBaseUrl(entry.manifestUrl),
          manifest: null,
          name: 'Unavailable add-on ' + key.slice(0, 6),
          version: '',
          description: '',
          logo: '',
          resources: [],
          types: [],
          catalogs: [],
          error: e.message || 'Could not load add-on manifest',
        };
      }
    }));
  }

  function publicAddon(record) {
    const out = {
      key: record.key,
      name: record.name,
      version: record.version || '',
      description: record.description || '',
      logo: record.logo || '',
      source: record.source,
      builtin: !!record.builtin,
      removable: !!record.removable,
      resources: record.resources || [],
      types: record.types || [],
      catalogs: record.catalogs || [],
      error: record.error || null,
    };
    return out;
  }

  function cachedAsync(cache, key, ttlMs, fn) {
    const hit = cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.promise;
    const promise = Promise.resolve().then(fn);
    const entry = { expiresAt: Date.now() + ttlMs, promise: promise };
    cache.set(key, entry);
    const clear = function () { if (cache.get(key) === entry) cache.delete(key); };
    promise.catch(clear);
    while (cache.size > 250) cache.delete(cache.keys().next().value);
    return promise;
  }

  function catalogUrl(record, catalog, extras) {
    const parts = [];
    if (extras.genre) parts.push('genre=' + encodeURIComponent(extras.genre));
    if (extras.search) parts.push('search=' + encodeURIComponent(extras.search));
    if (extras.skip > 0) parts.push('skip=' + encodeURIComponent(String(extras.skip)));
    const extra = parts.length ? '/' + parts.join('&') : '';
    return record.baseUrl + '/catalog/' + encodeURIComponent(catalog.type) + '/' + encodeURIComponent(catalog.id) + extra + '.json';
  }

  function fetchCatalog(record, catalog, extras) {
    extras = extras || {};
    const genre = extras.genre ? cleanOneLine(extras.genre, 80) : '';
    const search = extras.search ? cleanOneLine(extras.search, 100) : '';
    const skip = Math.max(0, Math.min(100000, parseInt(extras.skip, 10) || 0));
    const key = [record.key, catalog.type, catalog.id, genre, search, skip].join('|');
    const ttl = search ? SEARCH_TTL_MS : CATALOG_TTL_MS;
    return cachedAsync(catalogCache, key, ttl, async function () {
      const data = await fetchJsonRemote(catalogUrl(record, catalog, { genre: genre, search: search, skip: skip }), {
        maxBytes: 3 * 1024 * 1024,
        timeout: 20000,
      });
      if (!data || typeof data !== 'object' || !Array.isArray(data.metas)) {
        const err = new Error('Stremio add-on returned an invalid catalog');
        err.httpStatus = 502;
        throw err;
      }
      const metas = data.metas.map(function (m) { return normalizeMetaItem(m, catalog.type); }).filter(Boolean);
      return {
        metas: metas,
        upstreamHasMore: data.hasMore !== false,
      };
    });
  }

  function metaUrl(record, type, id) {
    return record.baseUrl + '/meta/' + encodeURIComponent(type) + '/' + encodeURIComponent(id) + '.json';
  }

  function fetchMeta(record, type, id) {
    const key = [record.key, type, id].join('|');
    return cachedAsync(metaCache, key, META_TTL_MS, async function () {
      const data = await fetchJsonRemote(metaUrl(record, type, id), { maxBytes: 2 * 1024 * 1024, timeout: 20000 });
      if (!data || typeof data !== 'object' || !data.meta || typeof data.meta !== 'object') {
        const err = new Error('This add-on did not return metadata for that title');
        err.httpStatus = 404;
        throw err;
      }
      const meta = normalizeMeta(data.meta, type);
      if (!meta) {
        const err = new Error('This add-on did not return metadata for that title');
        err.httpStatus = 404;
        throw err;
      }
      return meta;
    });
  }

  function streamUrl(record, type, id) {
    return record.baseUrl + '/stream/' + encodeURIComponent(type) + '/' + encodeURIComponent(id) + '.json';
  }

  function cleanupTokenMap(map, now) {
    map.forEach(function (value, token) {
      if (!value || value.expiresAt <= now) map.delete(token);
    });
  }

  function mintStreamCandidate(candidate) {
    const now = Date.now();
    cleanupTokenMap(streamCandidates, now);
    while (streamCandidates.size >= 5000) streamCandidates.delete(streamCandidates.keys().next().value);
    const token = crypto.randomBytes(24).toString('hex');
    streamCandidates.set(token, Object.assign({ expiresAt: now + STREAM_CANDIDATE_TTL_MS }, candidate));
    return token;
  }

  function lookupStreamCandidate(token) {
    const key = String(token || '');
    const candidate = streamCandidates.get(key);
    if (!candidate || candidate.expiresAt <= Date.now()) {
      if (candidate) streamCandidates.delete(key);
      return null;
    }
    return candidate;
  }

  function mintPlaybackSession(session) {
    const now = Date.now();
    cleanupTokenMap(playbackSessions, now);
    while (playbackSessions.size >= 3000) playbackSessions.delete(playbackSessions.keys().next().value);
    const token = crypto.randomBytes(24).toString('hex');
    playbackSessions.set(token, Object.assign({ expiresAt: now + PLAYBACK_TTL_MS }, session));
    return token;
  }

  function lookupPlaybackSession(token) {
    const key = String(token || '');
    const session = playbackSessions.get(key);
    if (!session || session.expiresAt <= Date.now()) {
      if (session) playbackSessions.delete(key);
      return null;
    }
    return session;
  }

  function normalizeStream(userId, raw, record, index, type, id) {
    if (!raw || typeof raw !== 'object') return null;
    const name = cleanOneLine(raw.name, 120);
    const title = cleanMultiline(raw.title, 3000);
    const description = cleanMultiline(raw.description, 3000);
    const out = {
      id: '',
      addonKey: record.key,
      addonName: record.name,
      index: index,
      name: name,
      title: title,
      description: description,
      kind: 'unavailable',
      playable: false,
      reason: '',
    };
    const hints = raw.behaviorHints && typeof raw.behaviorHints === 'object' ? raw.behaviorHints : {};
    const headers = extractProxyHeaders(hints);
    let unsafeDirectReason = '';

    if (typeof raw.url === 'string' && raw.url.trim() && !/^magnet:/i.test(raw.url.trim())) {
      const safe = safeUrl(raw.url, { maxLength: MAX_STREAM_URL });
      if (safe) {
        out.kind = 'direct';
        out.playable = true;
        out.id = mintStreamCandidate({
          userId: String(userId || ''),
          url: safe.toString(),
          userAgent: headers.userAgent,
          referrer: headers.referrer,
          type: type,
          id: id,
          addonName: record.name,
          title: title || name,
        });
        return out;
      }
      unsafeDirectReason = allowPrivateHosts
        ? 'Stream URL is invalid'
        : 'Stream URL is not allowed (local/private hosts are blocked)';
    }

    if (typeof raw.externalUrl === 'string' && raw.externalUrl.trim()) {
      const ext = safeUrl(raw.externalUrl, { maxLength: 4096 });
      if (ext) {
        out.kind = 'external';
        out.externalUrl = ext.toString();
        out.reason = 'Opens in the browser';
        return out;
      }
    }
    if (raw.ytId && /^[A-Za-z0-9_-]{11}$/.test(String(raw.ytId))) {
      out.kind = 'external';
      out.externalUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(String(raw.ytId));
      out.reason = 'YouTube stream — opens on YouTube';
      return out;
    }
    if (raw.infoHash || raw.fileIdx != null || Array.isArray(raw.sources) || (typeof raw.url === 'string' && /^magnet:/i.test(raw.url.trim()))) {
      out.kind = 'torrent';
      out.reason = 'Torrent stream — add a debrid/proxy add-on that returns a direct URL to play it here';
      return out;
    }
    if (unsafeDirectReason) {
      out.reason = unsafeDirectReason;
      return out;
    }
    out.reason = 'This stream does not include a playable URL';
    return out;
  }

  async function loadStreams(userId, type, id) {
    const records = await getAddonRecords(userId);
    const streamRecords = records.filter(function (r) { return !r.error && supportsResource(r.manifest, 'stream', type, id); });
    if (!streamRecords.length) {
      return { streams: [], addonsQueried: 0, truncated: false, errors: [] };
    }
    const settled = await Promise.allSettled(streamRecords.map(async function (record) {
      const data = await fetchJsonRemote(streamUrl(record, type, id), { maxBytes: 3 * 1024 * 1024, timeout: 20000 });
      if (!data || typeof data !== 'object' || !Array.isArray(data.streams)) {
        const err = new Error('Stremio add-on returned an invalid stream list');
        err.httpStatus = 502;
        throw err;
      }
      return data.streams;
    }));
    const streams = [];
    const errors = [];
    let truncated = false;
    settled.forEach(function (result, i) {
      const record = streamRecords[i];
      if (result.status === 'rejected') {
        const err = result.reason || {};
        if (err.upstreamStatus !== 404) errors.push({ addon: record.name, message: err.message || 'Could not load streams' });
        return;
      }
      for (let j = 0; j < result.value.length; j++) {
        if (streams.length >= 150) { truncated = true; break; }
        const normalized = normalizeStream(userId, result.value[j], record, j, type, id);
        if (normalized) streams.push(normalized);
      }
    });
    return { streams: streams, addonsQueried: streamRecords.length, truncated: truncated, errors: errors };
  }

  async function searchAddons(userId, q) {
    const records = await getAddonRecords(userId);
    const tasks = [];
    for (const record of records) {
      if (!record.manifest) continue;
      const seenTypes = new Set();
      for (const catalog of record.catalogs) {
        if (!catalog.supportsSearch || seenTypes.has(catalog.type)) continue;
        if (catalog.extraRequired.indexOf('genre') >= 0) continue;
        seenTypes.add(catalog.type);
        tasks.push({ record: record, catalog: catalog });
        if (seenTypes.size >= 4) break;
      }
    }
    if (!tasks.length) {
      return { query: q, items: [], searchAvailable: false, errors: [] };
    }
    const selected = tasks.slice(0, 12);
    const settled = await Promise.allSettled(selected.map(function (task) {
      return fetchCatalog(task.record, task.catalog, { search: q, skip: 0 });
    }));
    const items = [];
    const seen = new Set();
    const errors = [];
    settled.forEach(function (result, i) {
      const record = selected[i].record;
      if (result.status === 'rejected') {
        errors.push({ addon: record.name, message: (result.reason && result.reason.message) || 'Search failed' });
        return;
      }
      for (const meta of result.value.metas) {
        const dedupeKey = meta.type + ':' + meta.id;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        items.push(meta);
        if (items.length >= 60) break;
      }
    });
    return { query: q, items: items, searchAvailable: true, errors: errors };
  }

  // Popular/top items across the configured add-ons, used by the hub's
  // "top right now" shelves. Prefers movie/series catalogs named top/popular
  // and never asks for catalogs that require a genre.
  async function topItems(userId, limit) {
    const max = Math.max(1, Math.min(24, parseInt(limit, 10) || 12));
    const records = await getAddonRecords(userId);
    const selected = [];
    const seenCatalogs = new Set();
    for (const record of records) {
      if (!record.manifest || selected.length >= 6) continue;
      const candidates = record.catalogs.filter(function (c) {
        return !c.extraRequired.length && (c.type === 'movie' || c.type === 'series');
      }).sort(function (a, b) {
        const aTop = /(?:^|[^a-z])(top|popular|trending)(?:[^a-z]|$)/i.test(a.id + ' ' + a.name) ? 0 : 1;
        const bTop = /(?:^|[^a-z])(top|popular|trending)(?:[^a-z]|$)/i.test(b.id + ' ' + b.name) ? 0 : 1;
        return aTop - bTop;
      });
      for (const type of ['movie', 'series']) {
        if (selected.length >= 6) break;
        const catalog = candidates.find(function (c) { return c.type === type; });
        if (!catalog) continue;
        const key = record.key + ':' + catalog.type + ':' + catalog.id;
        if (seenCatalogs.has(key)) continue;
        seenCatalogs.add(key);
        selected.push({ record: record, catalog: catalog });
      }
    }
    if (!selected.length) return { items: [], errors: [] };
    const settled = await Promise.allSettled(selected.map(function (task) {
      return fetchCatalog(task.record, task.catalog, { skip: 0 });
    }));
    const lists = [];
    const errors = [];
    settled.forEach(function (result, i) {
      if (result.status === 'rejected') {
        errors.push({
          addon: selected[i].record.name,
          message: (result.reason && result.reason.message) || 'Could not load catalog',
        });
        return;
      }
      lists.push(result.value.metas || []);
    });
    const items = [];
    const seen = new Set();
    let progress = true;
    for (let idx = 0; progress && items.length < max; idx++) {
      progress = false;
      for (const list of lists) {
        const meta = list[idx];
        if (!meta) continue;
        progress = true;
        const key = meta.type + ':' + meta.id;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(meta);
        if (items.length >= max) break;
      }
    }
    return { items: items, errors: errors };
  }

  function attach(app, attachHooks) {
    hooks.subscribeStream = attachHooks && attachHooks.subscribeStream;
    hooks.parseStart = attachHooks && attachHooks.parseStart;
    hooks.sendJson = attachHooks && attachHooks.sendJson;
    hooks.enrichCatalog = attachHooks && attachHooks.enrichCatalog;
    hooks.enrichSearch = attachHooks && attachHooks.enrichSearch;
    hooks.enrichMeta = attachHooks && attachHooks.enrichMeta;

    app.get('/api/stremio/addons', async function (req, res) {
      try {
        const records = await getAddonRecords(req.userId);
        res.set('Cache-Control', 'no-store').json({
          defaultAddon: 'Cinemeta',
          addons: records.map(publicAddon),
        });
      } catch (e) {
        res.status(502).json({ error: 'Could not load Stremio add-ons' });
      }
    });

    app.post('/api/stremio/addons', express.json({ limit: '16kb' }), async function (req, res) {
      try {
        const raw = req.body && typeof req.body.url === 'string' ? req.body.url : '';
        const manifestUrl = normalizeAddon(raw);
        if (!manifestUrl) {
          return res.status(400).json({ error: 'Enter a valid public http(s) Stremio add-on manifest URL (or stremio:// link)' });
        }
        const existing = configuredEntries(req.userId);
        if (existing.some(function (e) { return e.manifestUrl === manifestUrl; })) {
          return res.status(409).json({ error: 'That add-on is already configured' });
        }
        const userUrls = readUserAddonUrls(req.userId);
        if (userUrls.length >= maxUserAddons && userUrls.indexOf(manifestUrl) < 0) {
          return res.status(400).json({ error: 'Too many user add-ons configured (limit ' + maxUserAddons + ')' });
        }
        let manifest;
        try {
          manifest = await loadManifest(manifestUrl);
        } catch (e) {
          return res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load the add-on manifest' });
        }
        const latest = readUserAddonUrls(req.userId);
        if (latest.indexOf(manifestUrl) < 0) {
          latest.push(manifestUrl);
          writeUserAddonUrls(req.userId, latest);
        }
        const record = makeRecord({ manifestUrl: manifestUrl, source: 'user' }, manifest);
        res.status(201).set('Cache-Control', 'no-store').json({ addon: publicAddon(record) });
      } catch (e) {
        res.status(500).json({ error: 'Could not save the add-on' });
      }
    });

    app.post('/api/stremio/addons/import', express.json({ limit: '16kb' }), async function (req, res) {
      try {
        const raw = req.body && typeof req.body.url === 'string' ? req.body.url.trim() : '';
        if (!raw) {
          return res.status(400).json({ error: 'Enter a public http(s) URL for the add-on list text file' });
        }
        const listUrl = safeUrl(raw, { maxLength: MAX_ADDON_URL });
        if (!listUrl) {
          return res.status(400).json({ error: 'Enter a valid public http(s) URL for the add-on list (private/local hosts are blocked)' });
        }
        let text;
        try {
          text = await fetchRemoteText(listUrl.toString(), {
            label: 'Add-on list',
            accept: 'text/plain, */*',
            maxBytes: MAX_ADDON_IMPORT_BYTES,
            timeout: 15000,
          });
        } catch (e) {
          return res.status(e.httpStatus || 502).json({ error: e.message || 'Could not fetch the add-on list' });
        }
        const entries = parseAddonImportText(text);
        if (!entries) {
          return res.status(400).json({ error: 'Add-on list has too many entries (limit ' + MAX_ADDON_IMPORT_ENTRIES + ')' });
        }
        if (!entries.length) {
          return res.status(400).json({ error: 'No add-on URLs were found in that text file' });
        }

        const configured = new Set(configuredEntries(req.userId).map(function (e) { return e.manifestUrl; }));
        const seen = new Set();
        const errors = [];
        const pending = [];
        let alreadyConfigured = 0;
        let invalid = 0;
        let limitSkipped = 0;
        let failed = 0;

        for (let i = 0; i < entries.length; i++) {
          const manifestUrl = normalizeAddon(entries[i]);
          if (!manifestUrl) {
            invalid++;
            errors.push({ entry: i + 1, error: 'Invalid add-on URL' });
            continue;
          }
          if (configured.has(manifestUrl) || seen.has(manifestUrl)) {
            alreadyConfigured++;
            continue;
          }
          seen.add(manifestUrl);
          if (pending.length >= maxUserAddons) {
            limitSkipped++;
            continue;
          }
          pending.push({ entry: i + 1, manifestUrl: manifestUrl });
        }

        const results = [];
        let cursor = 0;
        async function worker() {
          while (cursor < pending.length) {
            const item = pending[cursor++];
            try {
              const manifest = await loadManifest(item.manifestUrl);
              results.push({ entry: item.entry, manifestUrl: item.manifestUrl, manifest: manifest });
            } catch (e) {
              failed++;
              errors.push({ entry: item.entry, error: e.message || 'Could not load the add-on manifest' });
            }
          }
        }
        const workers = [];
        for (let w = 0; w < Math.min(4, pending.length); w++) workers.push(worker());
        await Promise.all(workers);
        results.sort(function (a, b) { return a.entry - b.entry; });
        errors.sort(function (a, b) { return a.entry - b.entry; });

        const addedRecords = [];
        if (results.length) {
          const latest = readUserAddonUrls(req.userId);
          let changed = false;
          for (const item of results) {
            if (latest.indexOf(item.manifestUrl) >= 0) {
              alreadyConfigured++;
              continue;
            }
            if (latest.length >= maxUserAddons) {
              limitSkipped++;
              continue;
            }
            latest.push(item.manifestUrl);
            addedRecords.push(makeRecord({ manifestUrl: item.manifestUrl, source: 'user' }, item.manifest));
            changed = true;
          }
          if (changed) writeUserAddonUrls(req.userId, latest);
        }
        res.set('Cache-Control', 'no-store').json({
          total: entries.length,
          added: addedRecords.map(publicAddon),
          alreadyConfigured: alreadyConfigured,
          invalid: invalid,
          failed: failed,
          limitSkipped: limitSkipped,
          limit: maxUserAddons,
          errors: errors,
        });
      } catch (e) {
        res.status(500).json({ error: 'Could not import add-ons' });
      }
    });

    app.get('/api/stremio/backup/:id', function (req, res) {
      try {
        const id = cleanOneLine(req.params && req.params.id, 64);
        if (!SERVER_BACKUP_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid backup id' });
        const text = readServerBackup(req.userId, id);
        if (text == null) return res.status(404).json({ error: 'Backup not found or expired' });
        res.set('Cache-Control', 'no-store').type('application/json').send(text);
      } catch (e) {
        res.status(500).json({ error: 'Could not read the backup' });
      }
    });

    app.post('/api/stremio/backup', express.json({ limit: '1mb' }), async function (req, res) {
      try {
        const settings = sanitizeBackupSettings(req.body && req.body.settings);
        const addons = readUserAddonUrls(req.userId);
        const payload = {
          format: 'tvd-stremio-backup',
          version: 1,
          createdAt: new Date().toISOString(),
          addons: addons,
          settings: settings,
        };
        if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_BACKUP_PAYLOAD_BYTES) {
          return res.status(400).json({ error: 'Backup is too large to upload' });
        }
        const encrypted = encryptBackupPayload(payload);
        const envelopeText = JSON.stringify(encrypted.envelope);
        let linkUrl = '';
        let storage = 'dpaste';
        try {
          linkUrl = await uploadBackupToDpaste(envelopeText);
        } catch (e) {
          // dpaste.com unreachable or erroring: keep the backup working by storing
          // the encrypted envelope on this server and linking to it instead.
          const id = writeServerBackup(req.userId, envelopeText);
          linkUrl = requestOrigin(req) + '/api/stremio/backup/' + id;
          storage = 'server';
        }
        const expiresAt = new Date(Date.now() + BACKUP_EXPIRY_DAYS * 24 * 60 * 60 * 1000).toISOString();
        res.status(201).set('Cache-Control', 'no-store').json({
          url: linkUrl + '#k=' + encrypted.key.toString('base64url'),
          storage: storage,
          addons: addons.length,
          settings: Object.keys(settings).length,
          expiresInDays: BACKUP_EXPIRY_DAYS,
          expiresAt: expiresAt,
        });
      } catch (e) {
        res.status(e.httpStatus || 500).json({ error: e.message || 'Could not create backup' });
      }
    });

    app.post('/api/stremio/restore', express.json({ limit: '16kb' }), async function (req, res) {
      try {
        const rawUrl = req.body && typeof req.body.url === 'string' ? req.body.url : '';
        const parsed = parseBackupLink(rawUrl);
        if (!parsed) {
          return res.status(400).json({ error: 'Enter a valid backup link (dpaste.com or this server) including the # key' });
        }
        let text;
        if (parsed.kind === 'dpaste') {
          text = await downloadBackupFromDpaste(parsed.id);
        } else {
          text = readServerBackup(req.userId, parsed.id);
          if (text == null && parsed.href) {
            // The backup was created on another instance; fetch it over the network
            // with the same SSRF/size checks used for add-on manifests.
            try {
              text = await fetchRemoteText(parsed.href, {
                label: 'Backup file',
                accept: 'application/json',
                maxBytes: MAX_BACKUP_REMOTE_BYTES,
                timeout: 10000,
              });
            } catch (e) {
              text = null;
            }
          }
          if (text == null) {
            const err = new Error('Backup not found on this server (it may have been created elsewhere or expired)');
            err.httpStatus = 404;
            throw err;
          }
        }
        let envelope;
        try {
          envelope = JSON.parse(text.replace(/^\uFEFF/, ''));
        } catch (e) {
          const err = new Error('Backup file is not valid encrypted data');
          err.httpStatus = 400;
          throw err;
        }
        const payload = decryptBackupEnvelope(envelope, parsed.key);
        const settings = sanitizeBackupSettings(payload.settings);
        const userAddons = [];
        const seen = new Set();
        let invalidAddons = 0;
        let limitSkipped = 0;
        for (const raw of payload.addons.slice(0, 1000)) {
          const manifestUrl = normalizeAddon(typeof raw === 'string' ? raw : '');
          if (!manifestUrl) {
            invalidAddons++;
            continue;
          }
          if (seen.has(manifestUrl)) continue;
          seen.add(manifestUrl);
          if (userAddons.length >= maxUserAddons) {
            limitSkipped++;
            continue;
          }
          userAddons.push(manifestUrl);
        }
        writeUserAddonUrls(req.userId, userAddons);
        res.set('Cache-Control', 'no-store').json({
          ok: true,
          addonsRestored: userAddons.length,
          invalidAddons: invalidAddons,
          limitSkipped: limitSkipped,
          settings: settings,
          settingsRestored: Object.keys(settings).length,
        });
      } catch (e) {
        res.status(e.httpStatus || 500).json({ error: e.message || 'Could not restore backup' });
      }
    });

    app.delete('/api/stremio/addons', function (req, res) {
      try {
        const key = cleanOneLine(req.query && req.query.key, 32);
        if (!/^[a-f0-9]{16}$/.test(key)) return res.status(400).json({ error: 'Invalid add-on key' });
        const userUrls = readUserAddonUrls(req.userId);
        const removeIndex = userUrls.findIndex(function (url) { return addonKey(url) === key; });
        if (removeIndex < 0) {
          const isBuiltin = configuredEntries(req.userId).some(function (e) { return addonKey(e.manifestUrl) === key; });
          if (isBuiltin) return res.status(400).json({ error: 'Built-in add-ons cannot be removed' });
          return res.status(404).json({ error: 'Add-on not found' });
        }
        userUrls.splice(removeIndex, 1);
        writeUserAddonUrls(req.userId, userUrls);
        res.json({ ok: true });
      } catch (e) {
        res.status(500).json({ error: 'Could not update add-ons' });
      }
    });

    app.get('/api/stremio/catalog', async function (req, res) {
      try {
        const type = cleanOneLine(req.query && req.query.type, 32);
        const id = cleanOneLine(req.query && req.query.id, 128);
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(type) || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) {
          return res.status(400).json({ error: 'type and catalog id are required' });
        }
        const records = await getAddonRecords(req.userId);
        const wantedKey = cleanOneLine(req.query && req.query.addon, 32);
        let record = null;
        let catalog = null;
        if (wantedKey) {
          record = records.find(function (r) { return r.key === wantedKey; }) || null;
          if (!record) return res.status(404).json({ error: 'Add-on not found' });
          if (record.error) return res.status(502).json({ error: record.error });
          catalog = record.catalogs.find(function (c) { return c.type === type && c.id === id; }) || null;
          if (!catalog) return res.status(404).json({ error: 'Catalog not found on this add-on' });
        } else {
          for (const candidate of records) {
            if (!candidate.manifest) continue;
            const c = candidate.catalogs.find(function (x) { return x.type === type && x.id === id; });
            if (c) { record = candidate; catalog = c; break; }
          }
          if (!record) return res.status(404).json({ error: 'Catalog not found on any configured add-on' });
        }
        const genre = cleanOneLine(req.query && req.query.genre, 80);
        const search = cleanOneLine(req.query && req.query.search, 100);
        const skip = Math.max(0, Math.min(100000, parseInt(req.query && req.query.skip, 10) || 0));
        if (search && !catalog.supportsSearch) return res.status(400).json({ error: 'This catalog does not support search' });
        if (!genre && catalog.extraRequired.indexOf('genre') >= 0) {
          return res.status(400).json({ error: 'This catalog requires a genre' });
        }
        const data = await fetchCatalog(record, catalog, { genre: genre, search: search, skip: skip });
        const hasMore = !!(catalog.supportsSkip && data.upstreamHasMore && data.metas.length > 0);
        const metas = hooks.enrichCatalog
          ? await hooks.enrichCatalog(req.userId, catalog.type, data.metas)
          : data.metas;
        res.set('Cache-Control', 'no-store').json({
          addon: { key: record.key, name: record.name },
          catalog: {
            key: catalog.key, type: catalog.type, id: catalog.id, name: catalog.name,
            addonKey: catalog.addonKey, addonName: catalog.addonName,
          },
          skip: skip,
          metas: metas,
          hasMore: hasMore,
          nextSkip: skip + metas.length,
        });
      } catch (e) {
        res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load catalog' });
      }
    });

    app.get('/api/stremio/search', async function (req, res) {
      try {
        const q = cleanOneLine(req.query && req.query.q, 100);
        if (q.length < 2) return res.status(400).json({ error: 'Enter at least 2 characters to search' });
        let result = await searchAddons(req.userId, q);
        if (hooks.enrichSearch) result = await hooks.enrichSearch(req.userId, result);
        res.set('Cache-Control', 'no-store').json(result);
      } catch (e) {
        res.status(e.httpStatus || 502).json({ error: e.message || 'Search failed' });
      }
    });

    app.get('/api/stremio/meta', async function (req, res) {
      try {
        const type = cleanOneLine(req.query && req.query.type, 32);
        const id = cleanOneLine(req.query && req.query.id, 256);
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(type) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id)) {
          return res.status(400).json({ error: 'type and id are required' });
        }
        const records = await getAddonRecords(req.userId);
        const wantedKey = cleanOneLine(req.query && req.query.addon, 32);
        let candidates;
        if (wantedKey) {
          const record = records.find(function (r) { return r.key === wantedKey; }) || null;
          if (!record) return res.status(404).json({ error: 'Add-on not found' });
          if (record.error) return res.status(502).json({ error: record.error });
          candidates = [record];
        } else {
          candidates = records.filter(function (r) { return !r.error && supportsResource(r.manifest, 'meta', type, id); });
        }
        if (!candidates.length) {
          return res.status(404).json({ error: 'No configured add-on provides metadata for that title' });
        }
        let lastError = null;
        for (const record of candidates.slice(0, 10)) {
          if (!supportsResource(record.manifest, 'meta', type, id)) {
            lastError = new Error('This add-on does not provide metadata for that title');
            lastError.httpStatus = 400;
            continue;
          }
          try {
            let meta = await fetchMeta(record, type, id);
            if (hooks.enrichMeta) meta = await hooks.enrichMeta(req.userId, type, meta);
            return res.set('Cache-Control', 'no-store').json({
              addon: { key: record.key, name: record.name },
              meta: meta,
            });
          } catch (e) {
            lastError = e;
            if (e.httpStatus === 404) continue;
          }
        }
        res.status((lastError && lastError.httpStatus) || 502).json({
          error: (lastError && lastError.message) || 'Could not load metadata',
        });
      } catch (e) {
        res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load metadata' });
      }
    });

    app.get('/api/stremio/streams', async function (req, res) {
      try {
        const type = cleanOneLine(req.query && req.query.type, 32);
        const id = cleanOneLine(req.query && req.query.id, 256);
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(type) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(id)) {
          return res.status(400).json({ error: 'type and id are required' });
        }
        const result = await loadStreams(req.userId, type, id);
        res.set('Cache-Control', 'no-store').json({
          type: type,
          id: id,
          streams: result.streams,
          addonsQueried: result.addonsQueried,
          truncated: result.truncated,
          errors: result.errors,
        });
      } catch (e) {
        res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load streams' });
      }
    });

    app.post('/api/stremio/play', function (req, res) {
      try {
        const codec = String((req.query && req.query.codec) || 'h264');
        if (codec !== 'h264' && codec !== 'h265') {
          return res.status(400).json({ error: 'Invalid codec; use h264 or h265' });
        }
        const token = String((req.query && req.query.stream) || '');
        if (!/^[a-f0-9]{48}$/.test(token)) return res.status(400).json({ error: 'Invalid stream selection' });
        const candidate = lookupStreamCandidate(token);
        if (!candidate || candidate.userId !== String(req.userId || '')) {
          return res.status(404).json({ error: 'Stream selection expired — choose the stream again' });
        }
        const safe = safeUrl(candidate.url, { maxLength: MAX_STREAM_URL });
        if (!safe) return res.status(400).json({ error: 'Stream URL is not allowed' });
        const live = !(candidate.type === 'movie' || candidate.type === 'series');
        const playbackToken = mintPlaybackSession({
          userId: String(req.userId || ''),
          url: safe.toString(),
          live: live,
          type: candidate.type,
          id: candidate.id,
          addonName: candidate.addonName || '',
          title: candidate.title || '',
          userAgent: candidate.userAgent || '',
          referrer: candidate.referrer || '',
        });
        res.set('Cache-Control', 'no-store').json({
          token: playbackToken,
          live: live,
          codec: codec,
          type: candidate.type,
          id: candidate.id,
          expiresIn: PLAYBACK_TTL_MS / 1000,
        });
      } catch (e) {
        res.status(500).json({ error: 'Could not create a playback session' });
      }
    });
  }

  function streamOverWebSocket(ws, token, scale, codec, start, userId) {
    const session = lookupPlaybackSession(token);
    streamLog('stremio', 'lookup token=' + token + ' userId=' + (userId || '-') + ' session=' + (session ? 'found' : 'missing'));
    const fail = function (message) {
      if (hooks.sendJson) hooks.sendJson(ws, { type: 'error', message: message });
      try { ws.close(); } catch (e) {}
    };
    if (!session || session.userId !== String(userId || '')) {
      streamLog('stremio', 'session invalid: ' + (session ? 'user mismatch' : 'missing'));
      fail('Stremio playback session expired; choose the stream again');
      return;
    }
    if (!hooks.subscribeStream || !hooks.parseStart) {
      fail('Streaming is not available on this server');
      return;
    }
    streamLog('stremio', 'subscribing stremio stream: url=' + urlForLog(session.url || '-') + ' live=' + (session.live ? '1' : '0'));
    const safe = safeUrl(session.url, { maxLength: MAX_STREAM_URL });
    if (!safe) {
      fail('Stream URL is not allowed');
      return;
    }
    hooks.subscribeStream(ws, {
      type: 'stremio',
      url: safe.toString(),
      live: !!session.live,
      realtime: !session.live,
      codec: codec,
      start: session.live ? 0 : hooks.parseStart(start),
      userAgent: session.userAgent || '',
      referrer: session.referrer || '',
    }, scale || '1280:720');
  }

  return {
    attach: attach,
    streamOverWebSocket: streamOverWebSocket,
    searchAddons: function (userId, q) { return searchAddons(userId, q); },
    topItems: function (userId, limit) { return topItems(userId, limit); },
  };
}

module.exports = createStremio;
module.exports.isSafeRemoteUrl = isSafeRemoteUrl;
module.exports.normalizeAddonInput = normalizeAddonInput;
module.exports.hostBlocked = hostBlocked;
module.exports.validateManifest = validateManifest;
module.exports.encryptBackupPayload = encryptBackupPayload;
module.exports.decryptBackupEnvelope = decryptBackupEnvelope;
module.exports.parseBackupLink = parseBackupLink;
module.exports.dpasteRequest = dpasteRequest;
module.exports.uploadBackupToDpaste = uploadBackupToDpaste;
module.exports.downloadBackupFromDpaste = downloadBackupFromDpaste;
module.exports.MAX_BACKUP_PAYLOAD_BYTES = MAX_BACKUP_PAYLOAD_BYTES;
module.exports.MAX_BACKUP_REMOTE_BYTES = MAX_BACKUP_REMOTE_BYTES;
module.exports.BACKUP_EXPIRY_DAYS = BACKUP_EXPIRY_DAYS;
module.exports.SERVER_BACKUP_ID_RE = SERVER_BACKUP_ID_RE;

