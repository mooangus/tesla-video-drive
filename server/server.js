const express = require('express');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const zlib = require('zlib');
const { Readable } = require('stream');
const { StringDecoder } = require('string_decoder');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { createStreamPacer } = require('./stream-pacer');
const createStremio = require('./stremio');
const {
  encryptBackupPayload,
  decryptBackupEnvelope,
  parseBackupLink,
  uploadBackupToDpaste,
  downloadBackupFromDpaste,
  normalizeAddonInput,
  MAX_BACKUP_PAYLOAD_BYTES,
  MAX_BACKUP_REMOTE_BYTES,
  BACKUP_EXPIRY_DAYS,
  SERVER_BACKUP_ID_RE,
} = require('./stremio');

function serverOrigin(req) {
  const origin = (req.headers && req.headers.origin) || '';
  if (/^https?:\/\/[^\s/]+$/.test(origin)) return origin.replace(/\/+$/, '');
  const host = (req.headers && req.headers.host) || '';
  const proto = ((req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim() || 'http';
  if (host && /^[\w.-]+(:\d+)?$/.test(host)) return proto + '://' + host;
  return '';
}
const createRemote = require('./remote');
const createTwitchChat = require('./twitch-chat');
const { isSafeRemoteUrl } = require('./stremio');
const { getStore: getDbStore } = require('./db');

// Load `.env` from the repo root when present, without overriding variables
// already set in the process environment (works on Node 18+ with `npm start`).
(function loadDotEnv() {
  try {
    const envFile = path.join(__dirname, '..', '.env');
    if (!fs.existsSync(envFile)) return;
    for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      let s = line.trim();
      if (!s || s.startsWith('#')) continue;
      if (s.startsWith('export ')) s = s.slice(7).trim();
      const eq = s.indexOf('=');
      if (eq <= 0) continue;
      const key = s.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      if (Object.prototype.hasOwnProperty.call(process.env, key)) continue;
      let value = s.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      } else {
        const hash = value.indexOf(' #');
        if (hash >= 0) value = value.slice(0, hash).trim();
      }
      process.env[key] = value;
    }
  } catch (e) {
    console.error('Failed to load .env:', e.message);
  }
})();

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PROBE_DIR = process.env.PROBE_REPORTS_DIR || path.join(__dirname, '..', 'probe-reports');
const PROBE_REPORT_MAX_FILES = (function () { var n = parseInt(process.env.PROBE_REPORT_MAX_FILES, 10); return n > 0 ? n : 200; })();
const YT_DLP = process.env.YT_DLP || 'yt-dlp';
const PORT = process.env.PORT != null && process.env.PORT !== '' ? parseInt(process.env.PORT, 10) || 0 : 8742;
const HOST = process.env.HOST || '127.0.0.1';
// Cap concurrent transcode pipelines (shared Twitch/IP-TV jobs and YouTube
// streams) so a stuck or abusive pipeline cannot exhaust the machine.
const MAX_STREAMS = (function () { var n = parseInt(process.env.MAX_STREAMS, 10); return n > 0 ? n : 8; })();

// Optional shared-secret access control. When set, every page/API/WebSocket
// requires a session cookie obtained from /auth (or ?auth=TOKEN once).
const AUTH_TOKEN = process.env.AUTH_TOKEN || '';
const AUTH_COOKIE = 'tvd_auth';
const AUTH_SESSION_COOKIE = 'tvd_auth_session';
// App login sessions are server-side, revocable and long-lived (90 days by
// default). They are stored hashed in a 0600 JSON file so they survive
// restarts and can be revoked individually or all at once.
const AUTH_SESSIONS_STORE = process.env.AUTH_SESSIONS_STORE || path.join(__dirname, '..', 'auth-sessions.json');
const AUTH_SESSION_DAYS = (function () {
  const n = Number(process.env.AUTH_SESSION_DAYS);
  return Number.isFinite(n) && n >= 1 ? Math.min(3650, Math.floor(n)) : 90;
})();
const AUTH_SESSION_TTL_MS = AUTH_SESSION_DAYS * 24 * 60 * 60 * 1000;
const AUTH_SESSION_MAX = 100;
const AUTH_SESSION_TOUCH_MS = 60 * 60 * 1000;
// Extra browser origins allowed to open WebSocket streams (comma-separated,
// full origins like https://tesla.example or bare host[:port]). Useful when a
// reverse proxy rewrites Host and does not forward X-Forwarded-Host.
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || '')
  .split(',').map(function (s) { return s.trim().toLowerCase().replace(/\/+$/, ''); }).filter(Boolean);
// Set when running behind a trusted reverse proxy that appends the client
// address to X-Forwarded-For; otherwise rate limits key on the socket peer.
const TRUST_PROXY = /^(1|true|yes)$/i.test(String(process.env.TRUST_PROXY || ''));
if (TRUST_PROXY) app.set('trust proxy', true);

// Twitch OAuth
const TWITCH_CLIENT_ID = process.env.TWITCH_CLIENT_ID || '';
const TWITCH_CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET || '';
const TWITCH_REDIRECT_URI = process.env.TWITCH_REDIRECT_URI || 'http://localhost:8742/api/twitch/callback';
const TWITCH_TOKEN_COOKIE = 'tvd_twitch';
const TWITCH_STATE_COOKIE = 'tvd_twitch_state';
const TWITCH_NEXT_COOKIE = 'tvd_twitch_next';
const TWITCH_OAUTH_SCOPE = 'user:read:follows';

// Google OAuth (read-only YouTube account data: subscriptions, playlists, likes)
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const YOUTUBE_REDIRECT_URI = process.env.YOUTUBE_REDIRECT_URI || 'http://localhost:8742/api/youtube/callback';
const YOUTUBE_OAUTH_STORE = process.env.YOUTUBE_OAUTH_STORE || path.join(__dirname, '..', 'youtube-oauth.json');
const YOUTUBE_FEED_CHANNELS = Math.max(1, Math.min(200, parseInt(process.env.YOUTUBE_FEED_CHANNELS, 10) || 50));

// Short-lived cross-device OAuth handoffs. The QR contains only a pairing ID;
// the screen's separate poll secret is required to receive the session cookie.
const MOBILE_AUTH_TTL_MS = 10 * 60 * 1000;
const mobileAuthPairs = new Map();
const mobileAuthStates = new Map();
const credentialPairs = new Map(); // short-lived username/password pairing for QR entry

// YouTube (catalog browsing uses the official Data API v3 when a key is set,
// otherwise falls back to yt-dlp search scraping — no key required)
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || '';
const YOUTUBE_REGION = process.env.YOUTUBE_REGION || 'US';

// IPTV provider settings live in the web app (IPTV -> IPTV settings) and are
// persisted server-side in a 0600 JSON file. Legacy environment variables are
// migrated into that file once, on first boot, and are not read afterwards.
// Some providers publish epg_channel_id values but their get_short_epg API
// returns no data; for those channels the guide falls back to a public XMLTV
// file ("{cc}" is replaced by the channel's country code). Free public
// channels (iptv-org) are used when no provider is configured or it expires.
const IPTV_DEFAULT_EPG_URL_TEMPLATE = 'https://iptv-epg.org/files/epg-{cc}.xml.gz';
const IPTV_DEFAULT_PUBLIC_PLAYLIST_URL = 'https://iptv-org.github.io/iptv/index.m3u';
const iptvSettingsFile = process.env.IPTV_SETTINGS_STORE || path.join(__dirname, '..', 'iptv-settings.json');
const IPTV_ENV_SEED = {
  provider: {
    baseUrl: String(process.env.IPTV_BASE_URL || '').trim(),
    streamBaseUrl: String(process.env.IPTV_STREAM_BASE_URL || '').trim(),
    username: String(process.env.IPTV_USERNAME || '').trim(),
    password: String(process.env.IPTV_PASSWORD || ''),
  },
  epgUrlTemplate: String(process.env.IPTV_EPG_URL_TEMPLATE || '').trim(),
  publicPlaylistUrl: String(process.env.IPTV_PUBLIC_PLAYLIST_URL || '').trim(),
};
const IPTV_EPG_CACHE_MS = 6 * 60 * 60 * 1000;
const iptvMediaSessions = new Map();
const iptvXmltvCache = new Map();
const iptvSearchCatalogCache = new Map();
const iptvEpgCache = new Map();
const iptvSearchCatalogPending = new Map();

// Stremio add-on client. Environment is read after .env has been loaded above.
// One-time migration of the legacy global Stremio stores (stremio-addons.json
// and the stremio-backups/ directory) into the per-user SQLite store, attached
// to the legacy owner account.
function migrateLegacyStremioStores() {
  const store = dbStore();
  if (store.metaGet('legacy_stremio_migrated') === '1') return;
  store.metaSet('legacy_stremio_migrated', '1');
  let owner;
  try { owner = legacyOwnerUser(); } catch (e) { return; }
  if (!owner) return;
  const addonsFile = process.env.STREMIO_ADDONS_STORE || path.join(__dirname, '..', 'stremio-addons.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(addonsFile, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.addons) ? parsed.addons : []);
    const urls = list.map(function (u) { return String(u); }).filter(Boolean);
    if (urls.length && !store.getStremioAddons(owner.id).length) store.setStremioAddons(owner.id, urls);
  } catch (e) { /* no legacy store */ }
  const backupsDir = process.env.STREMIO_BACKUP_DIR || path.join(path.dirname(addonsFile), 'stremio-backups');
  try {
    for (const name of fs.readdirSync(backupsDir)) {
      const m = /^([a-f0-9]{32})\.json$/.exec(name);
      if (!m) continue;
      const full = path.join(backupsDir, name);
      let st;
      try { st = fs.statSync(full); } catch (e) { continue; }
      if (!st.isFile()) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (!text || text.length > 1024 * 1024) continue;
      if (!store.getStremioBackup(owner.id, m[1])) store.insertStremioBackup(owner.id, m[1], text, Math.floor(st.mtimeMs));
    }
  } catch (e) { /* no legacy backups */ }
}

function stremioUserStore() {
  migrateLegacyStremioStores();
  return {
    getUserAddons: function (userId) { return dbStore().getStremioAddons(userId); },
    setUserAddons: function (userId, urls) { dbStore().setStremioAddons(userId, urls); },
    getBackup: function (userId, id) {
      const row = dbStore().getStremioBackup(userId, id);
      return row ? row.envelope : null;
    },
    putBackup: function (userId, text) {
      const id = crypto.randomBytes(16).toString('hex');
      dbStore().insertStremioBackup(userId, id, text, Date.now());
      return id;
    },
    pruneBackups: function (userId, max, cutoffMs) {
      dbStore().pruneStremioBackups(userId, max, cutoffMs);
    },
  };
}

const stremio = createStremio(stremioUserStore());
const remote = createRemote();
const twitchChat = createTwitchChat();

// Fast path: no JS runtime, resolves in ~1-2s and covers H.264 up to 1080p.
const YTDLP_YT_ARGS = ['--no-warnings', '--no-playlist'];
// Fallback path: let yt-dlp use Node as JS runtime to solve YouTube JS
// challenges and pull the EJS challenge-solver component (cached on disk).
// Only used when the fast path fails, since it adds several seconds.
const YTDLP_YT_ARGS_JS = YTDLP_YT_ARGS.concat(['--js-runtimes', 'node', '--remote-components', 'ejs:github']);

if (!fs.existsSync(PUBLIC_DIR)) {
  fs.mkdirSync(PUBLIC_DIR, { recursive: true });
}

// ============================================================
// Small shared helpers
// ============================================================
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, function (c) {
    return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
  });
}

function parseCookies(req) {
  const out = {};
  const header = req && req.headers && req.headers.cookie;
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try { out[k] = decodeURIComponent(v); } catch (e) { out[k] = v; }
  }
  return out;
}

function safeEqual(a, b) {
  // Hash both inputs first so timingSafeEqual always compares equal-length
  // buffers, even when the candidate token/state has a different length.
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isSecureReq(req) {
  return !!(req && (req.secure || req.headers['x-forwarded-proto'] === 'https'));
}

// Only known streaming CDN hosts may be handed to ffmpeg. This keeps the
// `?url=` playback parameter (and yt-dlp output) from being used as an SSRF
// primitive against localhost / private networks, or to probe arbitrary hosts.
const ALLOWED_STREAM_HOSTS = ['twitch.tv', 'ttvnw.net', 'youtube.com', 'googlevideo.com', 'ytimg.com'];
function isAllowedStreamUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  let u;
  try { u = new URL(raw); } catch (e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  const hostOk = ALLOWED_STREAM_HOSTS.some(function (d) { return host === d || host.endsWith('.' + d); });
  if (!hostOk) return false;
  if (u.port && u.port !== '80' && u.port !== '443') return false;
  return true;
}

function sanitizeChannel(v) {
  return String(v || '').replace(/[^a-zA-Z0-9_]/g, '').slice(0, 80);
}

// ============================================================
// RATE LIMITING / SECURITY HEADERS
// ============================================================
function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req && req.headers && req.headers['x-forwarded-for'];
    if (xff) return String(xff).split(',')[0].trim().replace(/^::ffff:/, '') || 'unknown';
    if (req && req.ip) return String(req.ip).replace(/^::ffff:/, '');
  }
  const raw = (req && req.socket && req.socket.remoteAddress) || (req && req.ip) || 'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

function createRateLimiter(max, windowMs) {
  const hits = new Map();
  return {
    allow: function (key) {
      const now = Date.now();
      let entry = hits.get(key);
      if (!entry || now >= entry.reset) {
        entry = { count: 0, reset: now + windowMs };
        hits.set(key, entry);
      }
      entry.count++;
      if (hits.size > 10000) {
        for (const [k, v] of hits) { if (now >= v.reset) hits.delete(k); }
        while (hits.size > 10000) hits.delete(hits.keys().next().value);
      }
      return { ok: entry.count <= max, retryAfter: Math.max(1, Math.ceil((entry.reset - now) / 1000)) };
    },
  };
}

const apiRateLimit = createRateLimiter(600, 60 * 1000);
const probeRateLimit = createRateLimiter(30, 60 * 1000);
const authRateLimit = createRateLimiter(20, 15 * 60 * 1000);
const wsRateLimit = createRateLimiter(120, 60 * 1000);

function rateLimitMiddleware(limiter) {
  return function (req, res, next) {
    const result = limiter.allow(clientIp(req));
    if (result.ok) return next();
    res.set('Retry-After', String(result.retryAfter));
    return res.status(429).json({ error: 'Too many requests; try again later' });
  };
}

// Baseline hardening headers for every response (pages, APIs and errors).
// Inline scripts/styles are used by the single-file pages; images may come
// from YouTube/Twitch/IPTV https CDNs. WebSockets are same-origin (ws:/wss:
// listed explicitly for older Chromium builds where 'self' does not match
// WebSocket schemes).
app.use(function (req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data: https: http:; media-src 'self' blob:; "
    + "connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; "
    + "script-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self'; "
    + "form-action 'self'; frame-ancestors 'none'");
  if (isSecureReq(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});

// ============================================================
// ACCESS CONTROL (optional AUTH_TOKEN)
// ============================================================
function authCookieValue() {
  return crypto.createHash('sha256').update(String(AUTH_TOKEN)).digest('hex');
}

function tokenMatches(candidate) {
  return !!AUTH_TOKEN && typeof candidate === 'string' && safeEqual(candidate, AUTH_TOKEN);
}

// ---------- revocable app login sessions ----------
// Cookie value: <session-id>.<random secret>. Only the SHA-256 of the secret
// is stored on disk, so reading the store cannot forge a session cookie.
function authSessionIdValid(id) {
  return /^[a-f0-9]{24}$/.test(String(id || ''));
}

function authSessionSecretValid(secret) {
  return /^[A-Za-z0-9_-]{43}$/.test(String(secret || ''));
}

function authTokenSessionTag() {
  return hashOpaque('tvd-token-session|' + AUTH_TOKEN).slice(0, 32);
}

function googleSessionTag() {
  const key = googleSessionKey();
  return key ? crypto.createHash('sha256').update('tvd-google-session|').update(key).digest('hex').slice(0, 32) : '';
}

function dbStore() {
  return getDbStore();
}

const LOCAL_USER_ID = 'local';
const TOKEN_USER_ID = 'token:owner';

function ensureLocalUser() {
  return dbStore().ensureUser({ id: LOCAL_USER_ID, kind: 'local', name: 'Local user' });
}

function ensureTokenOwnerUser() {
  return dbStore().ensureUser({ id: TOKEN_USER_ID, kind: 'token', name: 'Access token owner' });
}

function ensureGoogleUser(info) {
  const u = info && typeof info === 'object' ? info : {};
  const email = String(u.email || '').trim().toLowerCase().slice(0, 254);
  const sub = String(u.sub || email || '').trim().slice(0, 255);
  const existing = dbStore().findGoogleUser(sub, email);
  const id = existing ? existing.id
    : 'google:' + crypto.createHash('sha256').update('google|' + sub).digest('hex').slice(0, 24);
  return dbStore().ensureUser({
    id: id,
    kind: 'google',
    googleSub: sub,
    email: email,
    name: String(u.name || email || 'Google user').slice(0, 120),
    picture: u.picture || '',
  });
}

function legacyOwnerUser() {
  return AUTH_TOKEN ? ensureTokenOwnerUser() : ensureLocalUser();
}

function migrateLegacyAuthSessions() {
  const store = dbStore();
  if (store.metaGet('legacy_auth_sessions_migrated') === '1') return;
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(AUTH_SESSIONS_STORE, 'utf8')); } catch (e) { /* first boot */ }
  const list = parsed && Array.isArray(parsed.sessions) ? parsed.sessions : [];
  const now = Date.now();
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    if (!authSessionIdValid(raw.id) || typeof raw.tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(raw.tokenHash)) continue;
    if (raw.method !== 'google' && raw.method !== 'token') continue;
    const expiresAt = Number(raw.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) continue;
    if (store.getSession(raw.id)) continue;
    let user;
    if (raw.method === 'google') {
      if (!raw.email || !googleEmailAllowed(raw.email)) continue;
      user = ensureGoogleUser({ sub: raw.googleSub || raw.email, email: raw.email, name: raw.name, picture: raw.picture });
    } else {
      user = ensureTokenOwnerUser();
    }
    const createdAt = Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : now;
    const lastSeenAt = Number.isFinite(Number(raw.lastSeenAt)) ? Number(raw.lastSeenAt) : createdAt;
    store.createSession({
      id: raw.id,
      userId: user.id,
      tokenHash: raw.tokenHash,
      method: raw.method,
      tag: typeof raw.tag === 'string' ? raw.tag.slice(0, 64) : '',
      createdAt: createdAt,
      lastSeenAt: lastSeenAt,
      expiresAt: expiresAt,
      ip: String(raw.ip || '').slice(0, 80),
      userAgent: String(raw.userAgent || '').slice(0, 300),
    });
  }
  store.metaSet('legacy_auth_sessions_migrated', '1');
}

function pruneAuthSessions() {
  migrateLegacyAuthSessions();
  dbStore().pruneSessions(Date.now(), AUTH_SESSION_MAX);
}

function clientAddress(req) {
  return String((req && (req.ip || (req.socket && req.socket.remoteAddress))) || '').slice(0, 80);
}

function createAuthSession(req, method, user) {
  pruneAuthSessions();
  const now = Date.now();
  const id = crypto.randomBytes(12).toString('hex');
  const secret = crypto.randomBytes(32).toString('base64url');
  const u = user && typeof user === 'object' ? user : {};
  const m = method === 'google' ? 'google' : 'token';
  const account = m === 'google' ? ensureGoogleUser(u) : ensureTokenOwnerUser();
  const rec = {
    id: id,
    userId: account.id,
    tokenHash: hashOpaque(secret),
    method: m,
    tag: m === 'google' ? googleSessionTag() : authTokenSessionTag(),
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + AUTH_SESSION_TTL_MS,
    ip: clientAddress(req),
    userAgent: String((req && req.get && req.get('user-agent')) || '').slice(0, 300),
  };
  dbStore().createSession(rec);
  dbStore().pruneSessions(now, AUTH_SESSION_MAX);
  return { token: id + '.' + secret, session: Object.assign({}, rec, { email: account.email, name: account.name, picture: account.picture }) };
}

function getAuthSession(req) {
  const raw = parseCookies(req)[AUTH_SESSION_COOKIE];
  if (!raw || raw.length > 200) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0) return null;
  const id = raw.slice(0, dot);
  const secret = raw.slice(dot + 1);
  if (!authSessionIdValid(id) || !authSessionSecretValid(secret)) return null;
  migrateLegacyAuthSessions();
  const rec = dbStore().getSession(id);
  if (!rec) return null;
  if (!safeEqual(rec.tokenHash, hashOpaque(secret))) return null;
  if (rec.expiresAt <= Date.now()) {
    dbStore().deleteSession(id);
    return null;
  }
  const user = dbStore().getUser(rec.userId);
  if (!user) {
    dbStore().deleteSession(id);
    return null;
  }
  rec.email = user.email;
  rec.name = user.name;
  rec.picture = user.picture;
  rec.user = user;
  if (rec.method === 'google') {
    if (!googleLoginEnabled() || !googleEmailAllowed(user.email)) return null;
    const tag = googleSessionTag();
    if (!tag || !safeEqual(rec.tag || '', tag)) return null;
  } else if (rec.method === 'token') {
    if (!AUTH_TOKEN || !safeEqual(rec.tag || '', authTokenSessionTag())) return null;
  } else {
    return null;
  }
  return rec;
}

function setAuthSessionCookie(res, req, token) {
  appendOAuthCookie(res, AUTH_SESSION_COOKIE, token, Math.floor(AUTH_SESSION_TTL_MS / 1000), req);
}

function clearAuthSessionCookie(res, req) {
  appendOAuthCookie(res, AUTH_SESSION_COOKIE, '', 0, req);
  appendOAuthCookie(res, AUTH_COOKIE, '', 0, req);
  appendOAuthCookie(res, 'tvd_auth_google', '', 0, req);
}

function maybeRefreshAuthSession(req, res, rec) {
  const now = Date.now();
  let changed = false;
  if (now - rec.lastSeenAt > AUTH_SESSION_TOUCH_MS) {
    rec.lastSeenAt = now;
    changed = true;
  }
  if (rec.expiresAt - now < AUTH_SESSION_TTL_MS / 2) {
    rec.expiresAt = now + AUTH_SESSION_TTL_MS;
    rec.lastSeenAt = now;
    changed = true;
    const raw = parseCookies(req)[AUTH_SESSION_COOKIE];
    if (raw) setAuthSessionCookie(res, req, raw);
  }
  if (changed) dbStore().touchSession(rec.id, rec.lastSeenAt, rec.expiresAt);
}

function setRequestUser(req, user, session) {
  req.authUser = user || null;
  req.userId = user ? user.id : null;
  req.authSession = session || null;
}

function isAuthed(req, res) {
  if (!loginRequired()) {
    const user = ensureLocalUser();
    setRequestUser(req, user, null);
    return true;
  }
  const session = getAuthSession(req);
  if (session && session.user) {
    setRequestUser(req, session.user, session);
    if (res) maybeRefreshAuthSession(req, res, session);
    return true;
  }
  const headerToken = req.headers && req.headers['x-auth-token'];
  if (AUTH_TOKEN && typeof headerToken === 'string' && tokenMatches(headerToken)) {
    setRequestUser(req, ensureTokenOwnerUser(), null);
    return true;
  }
  return false;
}

function isAuthedUpgrade(req, authParam) {
  if (!loginRequired()) {
    setRequestUser(req, ensureLocalUser(), null);
    return true;
  }
  const session = getAuthSession(req);
  if (session && session.user) {
    setRequestUser(req, session.user, session);
    return true;
  }
  if (AUTH_TOKEN && typeof authParam === 'string' && tokenMatches(authParam)) {
    setRequestUser(req, ensureTokenOwnerUser(), null);
    return true;
  }
  return false;
}

function safeNext(next) {
  const s = typeof next === 'string' ? next : '';
  // Only allow local, absolute-path redirects. Reject protocol-relative
  // (`//host`) and backslash-prefixed (`/\host`, normalized to `//host` by
  // browsers) targets, plus control characters.
  if (!s || s.length > 2048 || s.indexOf('\\') >= 0) return '/';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return '/';
  }
  return /^\/(?!\/)/.test(s) ? s : '/';
}

// ============================================================
// GOOGLE ACCOUNT LOGIN (app access control)
// Reuses the same Google OAuth client/redirect URI configured for YouTube
// account access, but with the basic openid/email/profile scopes. Only
// allowlisted Google accounts (or explicitly any verified account via "*")
// may sign in. Sessions are signed HttpOnly cookies, so no token store is
// needed for the app login itself.
// ============================================================
const APP_LOGIN_STATE_COOKIE = 'tvd_auth_google_state';
const APP_LOGIN_NEXT_COOKIE = 'tvd_auth_google_next';
const GOOGLE_LOGIN_SCOPE = 'openid email profile';

function parseEnvList(value) {
  return String(value || '').split(/[\s,]+/).map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean);
}

const GOOGLE_ALLOWED_EMAILS = parseEnvList(process.env.GOOGLE_ALLOWED_EMAILS);
const GOOGLE_ALLOWED_DOMAINS = parseEnvList(process.env.GOOGLE_ALLOWED_DOMAINS || process.env.GOOGLE_ALLOWED_DOMAIN);
const GOOGLE_ALLOW_ANY = GOOGLE_ALLOWED_EMAILS.indexOf('*') >= 0;

function googleLoginConfigured() {
  return !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
}

function googleLoginAllowlistConfigured() {
  return GOOGLE_ALLOW_ANY
    || GOOGLE_ALLOWED_EMAILS.some(function (e) { return e !== '*'; })
    || GOOGLE_ALLOWED_DOMAINS.length > 0;
}

function googleLoginEnabled() {
  return googleLoginConfigured() && googleLoginAllowlistConfigured();
}

function googleEmailAllowed(email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e || e.indexOf('@') <= 0 || e.length > 254) return false;
  if (GOOGLE_ALLOW_ANY) return true;
  if (GOOGLE_ALLOWED_EMAILS.indexOf(e) >= 0) return true;
  const domain = e.slice(e.indexOf('@') + 1);
  return GOOGLE_ALLOWED_DOMAINS.indexOf(domain) >= 0;
}

function googleSessionKey() {
  if (!GOOGLE_CLIENT_SECRET) return null;
  const secret = process.env.AUTH_SESSION_SECRET || GOOGLE_CLIENT_SECRET;
  return crypto.createHash('sha256').update('tvd-google-auth|' + secret).digest();
}

function loginRequired() {
  return !!AUTH_TOKEN || googleLoginEnabled();
}

function appLoginFlow(req) {
  if (req.method !== 'GET' || req.path !== '/api/youtube/callback') return false;
  return !!parseCookies(req)[APP_LOGIN_STATE_COOKIE];
}

async function completeGoogleAppLogin(req, res) {
  const cookies = parseCookies(req);
  const expected = cookies[APP_LOGIN_STATE_COOKIE] || '';
  const state = String((req.query && req.query.state) || '');
  const next = safeNext(cookies[APP_LOGIN_NEXT_COOKIE] || '/');
  clearAppLoginFlowCookies(res, req);
  if (req.query && req.query.error) {
    return googleLoginErrorRedirect(res, req.query.error === 'access_denied' ? 'access_denied' : 'failed', next);
  }
  if (!googleLoginConfigured()) return googleLoginErrorRedirect(res, 'unconfigured', next);
  if (!googleLoginEnabled()) return googleLoginErrorRedirect(res, 'disabled', next);
  if (!expected || !state || !safeEqual(expected, state)) return googleLoginErrorRedirect(res, 'expired', next);
  const code = String((req.query && req.query.code) || '');
  if (!code) return googleLoginErrorRedirect(res, 'failed', next);
  try {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        code: code,
        grant_type: 'authorization_code',
        redirect_uri: YOUTUBE_REDIRECT_URI,
      }).toString(),
      signal: AbortSignal.timeout(15000),
    });
    const token = await tokenRes.json().catch(function () { return {}; });
    if (!tokenRes.ok || !token || !token.access_token) return googleLoginErrorRedirect(res, 'failed', next);
    const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + token.access_token, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
    const info = await infoRes.json().catch(function () { return {}; });
    if (!infoRes.ok || !info || !info.email) return googleLoginErrorRedirect(res, 'failed', next);
    if (!(info.email_verified === true || info.email_verified === 'true')) {
      return googleLoginErrorRedirect(res, 'unverified', next);
    }
    if (!googleEmailAllowed(info.email)) return googleLoginErrorRedirect(res, 'not_allowed', next);
    const created = createAuthSession(req, 'google', {
      sub: info.sub,
      email: info.email,
      name: info.name || info.email,
      picture: info.picture,
    });
    if (!created || !created.token) { return googleLoginErrorRedirect(res, 'failed', next); }
    setAuthSessionCookie(res, req, created.token);
    return res.redirect(302, next);
  } catch (e) {
    return googleLoginErrorRedirect(res, 'failed', next);
  }
}

function clearAppLoginFlowCookies(res, req) {
  appendOAuthCookie(res, APP_LOGIN_STATE_COOKIE, '', 0, req);
  appendOAuthCookie(res, APP_LOGIN_NEXT_COOKIE, '', 0, req);
}

function googleLoginErrorRedirect(res, code, next) {
  const target = safeNext(next);
  const qs = new URLSearchParams({ error: String(code || 'failed') });
  if (target !== '/') qs.set('next', target);
  res.redirect(302, '/auth?' + qs.toString());
}

function loginErrorMessage(code) {
  switch (String(code || '')) {
    case 'access_denied': return 'Google sign-in was cancelled or access was denied.';
    case 'not_allowed': return 'This Google account is not allowed to sign in to this server.';
    case 'unverified': return 'Your Google account email is not verified.';
    case 'expired': return 'Sign-in request expired or was invalid. Please try again.';
    case 'unconfigured': return 'Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env and restart.';
    case 'disabled': return 'Google sign-in is not enabled for any account. Add GOOGLE_ALLOWED_EMAILS to .env and restart.';
    case 'failed': return 'Google sign-in failed. Please try again.';
    default: return '';
  }
}

function loginPage(next, error) {
  const target = safeNext(next);
  const google = googleLoginEnabled();
  const token = !!AUTH_TOKEN;
  const nextEnc = encodeURIComponent(target);
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta name="theme-color" content="#07070d"><title>Sign in — Tesla Video Drive</title>'
    + '<style>'
    + '*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:22px;'
    + 'background:#07070d;background-image:radial-gradient(600px 300px at 25% 15%,#8b5cf62e,transparent 70%),radial-gradient(600px 300px at 80% 20%,#c26bff22,transparent 70%),radial-gradient(500px 260px at 55% 95%,#00d4ff14,transparent 70%);'
    + 'color:#f0f0f6;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif}'
    + '.card{width:min(400px,100%);background:#101019;border:1px solid #22222e;border-radius:22px;padding:28px 24px 22px;box-shadow:0 24px 70px #0009}'
    + '.brand{display:flex;align-items:center;gap:11px;margin-bottom:22px}.mark{width:36px;height:36px;border-radius:10px;background:linear-gradient(135deg,#8b5cf6,#c26bff);display:flex;align-items:center;justify-content:center;font-size:16px;box-shadow:0 4px 18px #8b5cf655}'
    + '.brand b{display:block;font-size:15px;letter-spacing:.3px}.brand small{display:block;font-size:9.5px;letter-spacing:1px;color:#6c6c82;font-weight:700;margin-top:2px}'
    + 'h1{font-size:24px;line-height:1.15;margin:0 0 8px;letter-spacing:-.4px}.sub{margin:0 0 20px;color:#a8a8bc;font-size:13.5px;line-height:1.55}'
    + '.err{background:#3a0d13;border:1px solid #7a2430;color:#f0b4bf;padding:10px 12px;border-radius:10px;font-size:13px;line-height:1.45;margin-bottom:16px}'
    + '.gbtn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;height:50px;border-radius:25px;background:#fff;color:#1f1f1f;font-size:14.5px;font-weight:700;text-decoration:none;margin-bottom:16px;box-shadow:0 4px 18px #0006}.gbtn:active{background:#eee}'
    + '.gbtn svg{width:19px;height:19px;flex:none}'
    + '.or{display:flex;align-items:center;gap:10px;color:#6c6c82;font-size:11.5px;text-transform:uppercase;letter-spacing:1.2px;margin:4px 0 16px}.or::before,.or::after{content:"";flex:1;height:1px;background:#22222e}'
    + 'label{display:block;font-size:12px;color:#a8a8bc;font-weight:600;margin-bottom:7px}'
    + 'input[type=password]{width:100%;height:48px;padding:0 16px;border-radius:14px;border:1px solid #2c2c3c;background:#0b0b14;color:#f0f0f6;font-size:16px;outline:none;margin-bottom:12px}'
    + 'input[type=password]:focus{border-color:#8b5cf6}'
    + 'button{width:100%;height:48px;border:none;border-radius:24px;background:linear-gradient(135deg,#8b5cf6,#c26bff);color:#fff;font-size:14.5px;font-weight:700;cursor:pointer;box-shadow:0 6px 24px #8b5cf644}'
    + 'button:active{transform:scale(.98)}'
    + '.hint{margin:12px 0 0;font-size:11.5px;color:#6c6c82;line-height:1.5;text-align:center}'
    + '.safety{margin:22px 0 0;padding-top:16px;border-top:1px solid #22222e;font-size:11.5px;color:#6c6c82;text-align:center;line-height:1.5}'
    + '.safety b{color:#ff6b81}'
    + '</style></head><body><main class="card">'
    + '<div class="brand"><span class="mark">▶</span><div><b>Tesla Video Drive</b><small>PRIVATE MEDIA HUB</small></div></div>'
    + '<h1>Sign in to continue</h1>'
    + '<p class="sub">Use your Google account to open the hub, the car screen, and the phone remote.</p>'
    + (error ? '<div class="err" role="alert">' + escapeHtml(error) + '</div>' : '')
    + (google ? '<a class="gbtn" href="/auth/google?next=' + nextEnc + '">'
      + '<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.1-4.1 5.5l6.2 5.2C40.9 35.6 44 30.3 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>'
      + 'Continue with Google</a>' : '')
    + (google && token ? '<div class="or">or use access token</div>' : '')
    + (token ? '<form id="tvdAuthTokenForm" method="POST" action="/auth">'
      + '<label for="authToken">Server access token</label>'
      + '<input id="authToken" type="password" name="token" autocomplete="current-password"' + (google ? '' : ' autofocus') + ' aria-label="Access token" placeholder="AUTH_TOKEN">'
      + '<input type="hidden" name="next" value="' + escapeHtml(target) + '">'
      + '<button type="submit">Sign in with token</button></form>'
      + '<p class="hint">Enter the server access token (AUTH_TOKEN).</p>'
      + '<button id="tvdAuthQrBtn" style="margin-top:12px">Scan QR code</button>'
      + '<div id="tvdAuthQrDialog" style="display:none"><div id="tvdAuthQrStatus"></div><img id="tvdAuthQrImg" style="width:280px;height:280px;margin:16px auto;background:#fff;border-radius:12px;padding:8px"><div id="tvdAuthQrHint" style="font-size:13px;color:#9696a3;margin-top:12px">Scan with your phone to enter the token there</div></div>' : '')
    + (!google && !token ? '<p class="hint">No sign-in method is configured on this server.</p>' : '')
    + '<p class="hint">You stay signed in on this device for ' + AUTH_SESSION_DAYS + ' days. Manage or revoke active sessions from the hub header.</p>'
    + '<p class="safety"><b>Passenger or safely parked use only.</b> Drivers must never watch or interact with video while driving.</p>'
    + '</main>'
    + (token ? '<script>(function(){var qrBtn=document.getElementById("tvdAuthQrBtn"),dialog=document.getElementById("tvdAuthQrDialog"),status=document.getElementById("tvdAuthQrStatus"),img=document.getElementById("tvdAuthQrImg");if(!qrBtn)return;var pair=null,timer=null;function poll(){if(!pair)return;fetch("/api/credential-auth/status?id="+encodeURIComponent(pair.id),{headers:{Authorization:"Bearer "+pair.pollToken},cache:"no-store"}).then(function(r){if(r.status===410)throw new Error("expired");if(r.status===401)throw new Error("unverified");if(!r.ok)throw new Error("wait");return r.json();}).then(function(d){if(d.status==="complete"){var t=d.values.token;clearTimeout(timer);dialog.style.display="none";qrBtn.style.display="block";document.getElementById("authToken").value=t;document.querySelector("#tvdAuthTokenForm button[type=submit]").click();}else{status.textContent="Waiting for your phone\u2026";timer=setTimeout(poll,1600);}}).catch(function(e){if(/expired|unverified/.test(e.message)){status.textContent="Expired or invalid. Try again.";clearTimeout(timer);}else{status.textContent="Reconnecting\u2026";timer=setTimeout(poll,2600);}});}qrBtn.addEventListener("click",function(){qrBtn.style.display="none";dialog.style.display="block";status.textContent="Creating a secure link\u2026";fetch("/api/credential-auth/start",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({fields:[{name:"token",label:"Server access token",type:"password",required:true}],label:"Enter access token",instructions:"Type the server access token on your phone. It is sent straight to this screen and never stored.",color:"#8b5cf6"})}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.error||"Could not start");return d;});}).then(function(d){pair=d;img.src=d.qr;status.textContent="Scan the QR code with your phone.";poll();}).catch(function(e){status.textContent=e.message||"Could not create QR code.";qrBtn.style.display="block";dialog.style.display="none";});});})();</script>' : '')
    + '</body></html>';
}

function mobilePairIsLive(id) {
  const pair = mobileAuthPairs.get(String(id || ''));
  if (!pair || pair.expiresAt <= Date.now()) {
    if (pair) mobileAuthPairs.delete(pair.id);
    return false;
  }
  return true;
}

function mobileOAuthStateFor(req) {
  const state = String((req.query && req.query.state) || '');
  const flow = mobileAuthStates.get(state);
  if (!flow || flow.expiresAt <= Date.now() || !mobilePairIsLive(flow.pairId)) {
    if (flow) mobileAuthStates.delete(state);
    return null;
  }
  const pair = mobileAuthPairs.get(flow.pairId);
  const provider = req.path === '/api/youtube/callback' ? 'youtube' : 'twitch';
  return pair && pair.provider === provider ? flow : null;
}

function failMobileOAuth(flow) {
  if (!flow) return;
  const pair = mobileAuthPairs.get(flow.pairId);
  if (pair) pair.status = 'failed';
  if (pair && pair.state) mobileAuthStates.delete(pair.state);
}

function mayUseMobileAuthRoute(req) {
  if (req.method === 'GET' && /^\/mobile-login\/[a-f0-9]{48}$/.test(req.path)) {
    return mobilePairIsLive(req.path.split('/')[2]);
  }
  if (req.method === 'GET' && /^\/api\/mobile-auth\/[a-f0-9]{48}\/authorize$/.test(req.path)) {
    return mobilePairIsLive(req.path.split('/')[3]);
  }
  if ((req.method === 'GET' && req.path === '/api/mobile-auth/status')
      || (req.method === 'POST' && req.path === '/api/mobile-auth/cancel')) return true;
  if (req.method === 'GET' && /^\/credential-login\/[a-f0-9]{48}$/.test(req.path)) {
    return credentialPairIsLive(req.path.split('/')[2]);
  }
  if (req.method === 'GET' && req.path === '/api/credential-auth/status') return true;
  if (req.method === 'POST' && (req.path === '/api/credential-auth/submit' || req.path === '/api/credential-auth/cancel' || req.path === '/api/credential-auth/start')) return true;
  if (req.method === 'GET' && (req.path === '/api/youtube/callback' || req.path === '/api/twitch/callback')) {
    return !!mobileOAuthStateFor(req);
  }
  return false;
}

function authMiddleware(req, res, next) {
  if (!loginRequired()) {
    isAuthed(req, res);
    return next();
  }
  if (mayUseMobileAuthRoute(req) || appLoginFlow(req)) return next();
  if (req.path === '/auth' || req.path === '/auth/'
      || req.path === '/auth/google' || req.path === '/auth/logout') return next();
  if (isAuthed(req, res)) return next();

  // One-time ?auth=TOKEN login: set the cookie and strip the token from the URL.
  if (req.method === 'GET' && req.query && typeof req.query.auth === 'string') {
    if (tokenMatches(req.query.auth)) {
      const created = createAuthSession(req, 'token', null);
      setAuthSessionCookie(res, req, created.token);
      const u = new URL(req.originalUrl, 'http://localhost');
      u.searchParams.delete('auth');
      const qs = u.searchParams.toString();
      return res.redirect(302, u.pathname + (qs ? '?' + qs : '') + (u.hash || ''));
    }
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
    return res.status(401).type('html').send(loginPage(req.originalUrl, 'Invalid access token'));
  }

  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  return res.status(401).type('html').send(loginPage(req.originalUrl, ''));
}

app.get('/auth', (req, res) => {
  const target = safeNext(req.query.next);
  if (!loginRequired() || isAuthed(req, res)) return res.redirect(302, target);
  res.type('html').send(loginPage(target, loginErrorMessage(req.query.error)));
});

app.post('/auth', rateLimitMiddleware(authRateLimit), express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
  const target = safeNext(req.body && req.body.next);
  if (!loginRequired()) return res.redirect(302, target);
  if (!AUTH_TOKEN) return res.redirect(302, '/auth?next=' + encodeURIComponent(target));
  const token = req.body && typeof req.body.token === 'string' ? req.body.token : '';
  if (!tokenMatches(token)) {
    return res.status(401).type('html').send(loginPage(target, 'Incorrect access token'));
  }
  const created = createAuthSession(req, 'token', null);
  setAuthSessionCookie(res, req, created.token);
  res.redirect(302, target);
});

app.get('/auth/google', rateLimitMiddleware(authRateLimit), (req, res) => {
  const next = safeNext(req.query.next);
  if (isAuthed(req, res)) return res.redirect(302, next);
  if (!googleLoginConfigured()) return googleLoginErrorRedirect(res, 'unconfigured', next);
  if (!googleLoginEnabled()) return googleLoginErrorRedirect(res, 'disabled', next);
  const state = crypto.randomBytes(24).toString('hex');
  appendOAuthCookie(res, APP_LOGIN_STATE_COOKIE, state, 600, req);
  appendOAuthCookie(res, APP_LOGIN_NEXT_COOKIE, encodeURIComponent(next), 600, req);
  const qs = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: YOUTUBE_REDIRECT_URI,
    response_type: 'code',
    scope: GOOGLE_LOGIN_SCOPE,
    state: state,
    prompt: 'select_account',
  });
  res.redirect(302, 'https://accounts.google.com/o/oauth2/v2/auth?' + qs.toString());
});

function revokeSessionsOnLogout(req, res) {
  const current = req.authSession || getAuthSession(req);
  if (current) dbStore().deleteSession(current.id);
  clearAuthSessionCookie(res, req);
}

app.get('/auth/logout', (req, res) => {
  revokeSessionsOnLogout(req, res);
  res.redirect(302, '/auth');
});

app.post('/auth/logout', (req, res) => {
  revokeSessionsOnLogout(req, res);
  res.json({ ok: true });
});

// Rate limit API traffic before auth so token guesses and probe reports are
// bounded, and apply a tighter dedicated bucket to probe reports.
app.use('/api/probe-report', rateLimitMiddleware(probeRateLimit));
app.use('/api', rateLimitMiddleware(apiRateLimit));
app.use(authMiddleware);

// Version endpoint — visible from /api/status. TVD_GIT_COMMIT is baked in at
// Docker build time (see Dockerfile ARG + docker-publish.yml build-args), so
// the live deployment always reports the exact commit it was built from.
app.get('/api/status', (req, res) => {
  res.json({
    name: 'tesla-video-drive',
    version: require('../package.json').version,
    commit: process.env.TVD_GIT_COMMIT || 'dev',
    node: process.version,
    startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  });
});

// Who is signed in (used by the hub header). Never exposes tokens or secrets.
app.get('/api/auth/me', (req, res) => {
  const session = req.authSession || getAuthSession(req);
  const user = req.authUser || (session && session.user) || null;
  const isGoogle = session ? session.method === 'google' : (user && user.kind === 'google');
  res.set('Cache-Control', 'no-store').json({
    loginRequired: loginRequired(),
    googleLogin: googleLoginEnabled(),
    method: session ? session.method : (AUTH_TOKEN ? 'token' : 'open'),
    session: session ? {
      id: session.id,
      method: session.method,
      createdAt: new Date(session.createdAt).toISOString(),
      lastSeenAt: new Date(session.lastSeenAt).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
    } : null,
    user: isGoogle && user ? { email: user.email, name: user.name, picture: user.picture } : null,
    userId: (user && user.id) || null,
  });
});

function publicAuthSession(rec, currentId) {
  return {
    id: rec.id,
    current: !!currentId && rec.id === currentId,
    method: rec.method,
    email: rec.email || '',
    name: rec.name || '',
    createdAt: new Date(rec.createdAt).toISOString(),
    lastSeenAt: new Date(rec.lastSeenAt).toISOString(),
    expiresAt: new Date(rec.expiresAt).toISOString(),
    ip: rec.ip || '',
    userAgent: rec.userAgent || '',
  };
}

app.get('/api/auth/sessions', function (req, res) {
  const currentId = req.authSession ? req.authSession.id : null;
  const rows = req.userId ? dbStore().listSessionsForUser(req.userId, Date.now()) : [];
  const list = rows
    .sort(function (a, b) {
      if (a.id === currentId) return -1;
      if (b.id === currentId) return 1;
      return b.lastSeenAt - a.lastSeenAt;
    })
    .map(function (rec) { return publicAuthSession(rec, currentId); });
  res.set('Cache-Control', 'no-store').json({
    sessions: list,
    currentSessionId: currentId,
    ttlDays: AUTH_SESSION_DAYS,
  });
});

app.delete('/api/auth/sessions/:id', function (req, res) {
  const id = String(req.params.id || '');
  if (!authSessionIdValid(id)) return res.status(400).json({ error: 'Invalid session id' });
  const rec = dbStore().getSession(id);
  if (!rec || !req.userId || rec.userId !== req.userId) return res.status(404).json({ error: 'Session not found' });
  const current = !!(req.authSession && req.authSession.id === id);
  dbStore().deleteSession(id);
  if (current) clearAuthSessionCookie(res, req);
  res.set('Cache-Control', 'no-store').json({ ok: true, revoked: id, current: current });
});

app.delete('/api/auth/sessions', function (req, res) {
  const othersOnly = String(req.query.others || '') === '1';
  const currentId = req.authSession ? req.authSession.id : null;
  let revoked = 0;
  if (req.userId) revoked = dbStore().deleteSessionsForUser(req.userId, othersOnly ? currentId : null);
  const currentRevoked = !othersOnly && !!currentId;
  if (currentRevoked) clearAuthSessionCookie(res, req);
  res.set('Cache-Control', 'no-store').json({ ok: true, revoked: revoked, current: currentRevoked });
});

// ============================================================
// PER-USER PAGE SETTINGS
// Each signed-in user keeps their own settings for every page (YouTube,
// Twitch, IPTV, Stremio, ...): preferred codec/quality/volume, queues,
// recent/favorite lists and so on. Values are opaque strings to the server
// (the pages already serialize lists to JSON) and never leave the owner's
// account. The browser keeps a per-user localStorage cache and syncs through
// these endpoints.
// ============================================================
const SETTINGS_PAGE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const SETTINGS_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;
const SETTINGS_MAX_KEYS = 200;
const SETTINGS_MAX_VALUE_BYTES = 128 * 1024;
const SETTINGS_MAX_PAGE_BYTES = 768 * 1024;

function settingsPageId(raw) {
  const page = String(raw || '').trim().toLowerCase();
  if (!SETTINGS_PAGE_RE.test(page)) return null;
  return page;
}

function settingsInputValues(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!b) return null;
  let values = null;
  if (b.settings && typeof b.settings === 'object' && !Array.isArray(b.settings)) values = b.settings;
  else if (b.values && typeof b.values === 'object' && !Array.isArray(b.values)) values = b.values;
  else if (Object.keys(b).length && !('settings' in b) && !('values' in b)) values = b;
  if (!values || typeof values !== 'object' || Array.isArray(values)) return null;
  return values;
}

function settingsValidateValues(values) {
  const out = {};
  let total = 0;
  const keys = Object.keys(values);
  if (!keys.length) {
    const e = new Error('No settings were provided');
    e.httpStatus = 400;
    throw e;
  }
  if (keys.length > SETTINGS_MAX_KEYS) {
    const e = new Error('Too many settings keys (max ' + SETTINGS_MAX_KEYS + ')');
    e.httpStatus = 400;
    throw e;
  }
  for (const key of keys) {
    if (!SETTINGS_KEY_RE.test(key)) {
      const e = new Error('Invalid settings key: ' + String(key).slice(0, 64));
      e.httpStatus = 400;
      throw e;
    }
    const raw = values[key];
    const value = typeof raw === 'string' ? raw : (raw == null ? '' : JSON.stringify(raw));
    if (Buffer.byteLength(value, 'utf8') > SETTINGS_MAX_VALUE_BYTES) {
      const e = new Error('Settings value for ' + key + ' is too large');
      e.httpStatus = 400;
      throw e;
    }
    total += value.length;
    out[key] = value;
  }
  if (total > SETTINGS_MAX_PAGE_BYTES) {
    const e = new Error('Settings payload is too large');
    e.httpStatus = 400;
    throw e;
  }
  return out;
}

app.get('/api/settings', function (req, res) {
  const pages = req.userId ? dbStore().getAllSettings(req.userId) : {};
  res.set('Cache-Control', 'no-store').json({ pages: pages });
});

app.get('/api/settings/:page', function (req, res) {
  const page = settingsPageId(req.params.page);
  if (!page) return res.status(400).json({ error: 'Invalid settings page' });
  const settings = req.userId ? dbStore().getPageSettings(req.userId, page) : {};
  res.set('Cache-Control', 'no-store').json({ page: page, settings: settings });
});

app.put('/api/settings/:page', express.json({ limit: '1mb' }), function (req, res) {
  const page = settingsPageId(req.params.page);
  if (!page) return res.status(400).json({ error: 'Invalid settings page' });
  if (!req.userId) return res.status(401).json({ error: 'Unauthorized' });
  const values = settingsInputValues(req.body);
  if (!values) return res.status(400).json({ error: 'Send settings as { "settings": { key: value } }' });
  let clean;
  try { clean = settingsValidateValues(values); }
  catch (e) { return res.status(e.httpStatus || 400).json({ error: e.message || 'Invalid settings' }); }
  const settings = dbStore().putPageSettings(req.userId, page, clean);
  res.set('Cache-Control', 'no-store').json({ ok: true, page: page, settings: settings });
});

app.delete('/api/settings/:page', function (req, res) {
  const page = settingsPageId(req.params.page);
  if (!page) return res.status(400).json({ error: 'Invalid settings page' });
  if (!req.userId) return res.status(401).json({ error: 'Unauthorized' });
  const key = String(req.query.key || '');
  let removed;
  if (key) {
    if (!SETTINGS_KEY_RE.test(key)) return res.status(400).json({ error: 'Invalid settings key' });
    removed = dbStore().deleteSetting(req.userId, page, key) ? 1 : 0;
  } else {
    removed = dbStore().deletePageSettings(req.userId, page);
  }
  res.set('Cache-Control', 'no-store').json({ ok: true, page: page, removed: removed });
});

// Serve static assets with no-cache so browsers and any CDN in front
// Without this, edge caches serve stale player JS after a redeploy and
// clients keep running old code with old bugs.
app.use(express.static(PUBLIC_DIR, {
  setHeaders: function (res) { res.setHeader('Cache-Control', 'no-cache'); },
}));

// ============================================================
// PROBE: diagnostic report receiver
// ============================================================
function pruneProbeReports(keep) {
  let files;
  try {
    files = fs.readdirSync(PROBE_DIR).filter(function (f) { return /^probe-.*\.json$/.test(f); }).sort();
  } catch (e) { return; }
  // Keep the newest `keep` reports (names start with an ISO timestamp).
  const remove = files.length - keep + 1;
  for (let i = 0; i < remove; i++) {
    try { fs.unlinkSync(path.join(PROBE_DIR, files[i])); } catch (e) {}
  }
}

app.post('/api/probe-report', express.json({ limit: '256kb', type: ['application/json', 'text/plain'] }), (req, res) => {
  const data = req.body;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return res.status(400).json({ error: 'Report must be a JSON object' });
  }
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const suffix = crypto.randomBytes(3).toString('hex');
  const filename = path.join(PROBE_DIR, 'probe-' + timestamp + '-' + suffix + '.json');
  try {
    fs.mkdirSync(PROBE_DIR, { recursive: true });
    pruneProbeReports(PROBE_REPORT_MAX_FILES);
    fs.writeFileSync(filename, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Failed to save probe report:', e.message);
    return res.status(500).json({ error: 'Failed to save report' });
  }
  console.log('Probe report saved: probe-' + timestamp + '-' + suffix + '.json');
  // Never expose the filesystem path to the client.
  res.json({ ok: true });
});

// ============================================================
// CHILD PROCESS HELPERS / JOB TRACKING
// ============================================================
// Every long-running transcode job registers here so it can be counted
// against MAX_STREAMS and torn down on shutdown.
const activeJobs = new Set();
// Short-lived helper commands (yt-dlp metadata / resolve) tracked for cleanup.
const helperProcs = new Set();

function capacityAvailable() { return activeJobs.size < MAX_STREAMS; }

function killProc(p, signal) {
  try { p.kill(signal || 'SIGKILL'); } catch (e) {}
}

function execFileP(cmd, args, opts) {
  return new Promise(function (resolve, reject) {
    const options = Object.assign({ timeout: 20000, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }, opts || {});
    let child;
    try {
      child = execFile(cmd, args, options, function (err, stdout, stderr) {
        helperProcs.delete(child);
        if (err) {
          const msg = lastLine(stderr) || redactSensitiveText(err.message).slice(0, 180);
          const e = new Error(msg);
          e.code = err.code;
          e.stderr = String(stderr || '');
          return reject(e);
        }
        resolve(String(stdout || ''));
      });
    } catch (e) {
      return reject(e);
    }
    helperProcs.add(child);
  });
}

// ============================================================
// YOUTUBE: catalog browsing, search, metadata
// ============================================================
// Curated categories for the keyless catalog. Each maps to a YouTube search
// sorted by view count + uploaded this week ("popular this week").
const YT_CATEGORIES = [
  { id: 'music', name: 'Music', query: 'music' },
  { id: 'gaming', name: 'Gaming', query: 'gaming' },
  { id: 'news', name: 'News', query: 'news' },
  { id: 'movies', name: 'Movies', query: 'movie trailers' },
  { id: 'comedy', name: 'Comedy', query: 'comedy' },
  { id: 'sports', name: 'Sports', query: 'sports highlights' },
  { id: 'tech', name: 'Tech', query: 'technology' },
  { id: 'learning', name: 'Learning', query: 'science documentary' },
  { id: 'podcasts', name: 'Podcasts', query: 'podcast' },
  { id: 'cars', name: 'Cars', query: 'car review' },
  { id: 'food', name: 'Food', query: 'cooking recipe' },
  { id: 'travel', name: 'Travel', query: 'travel vlog' },
  { id: 'fitness', name: 'Fitness', query: 'workout' },
  { id: 'animals', name: 'Animals', query: 'animals' },
];
const YT_TRENDING = { id: 'trending', name: 'Trending', query: '' };
const YT_LIVE = { id: 'live', name: 'Live', query: 'live' };
const YT_MAX_DURATION = 3 * 60 * 60; // skip multi-hour mixes/streams in browse grids
const YT_CATALOG_FETCH = 48;

function isYouTubeId(s) {
  return /^[A-Za-z0-9_-]{11}$/.test(s || '');
}

function ytdlp(args, opts) {
  return execFileP(YT_DLP, args, Object.assign({ timeout: 45000, maxBuffer: 32 * 1024 * 1024 }, opts || {}));
}

function redactSensitiveText(text) {
  return String(text || '')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[url]')
    .replace(/\b[^\s/:@]+:[^\s/@]+@[^\s/]+/g, '[url]');
}

function lastLine(text) {
  const lines = String(text || '').trim().split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
  if (!lines.length) return '';
  // Errors from ffmpeg/yt-dlp can echo input URLs (which may contain IPTV
  // credentials or signed query tokens); never forward those to the client.
  return redactSensitiveText(lines[lines.length - 1]).replace(/^ERROR:\s*/i, '').slice(0, 180);
}

// ============================================================
// STREAM DEBUG LOGGING (server console)
// ============================================================
// Step-by-step playback tracing, on by default (STREAM_DEBUG=0
// disables). Every playback path logs each lifecycle step so a
// failed video can be followed end-to-end in the console:
//   request -> yt-dlp resolve -> HDR probe -> ffmpeg spawn
//   -> first data -> close/error
// URLs print as host+path (query strings carry signed tokens and
// IPTV credentials); ffmpeg/yt-dlp/ffprobe stderr lines print
// verbatim — that is where "Server returned 403 Forbidden" and
// friends actually surface.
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

function cmdForLog(cmd, args) {
  return [cmd].concat(Array.prototype.slice.call(args || [])).map(function (a) {
    const s = String(a);
    if (/^https?:\/\//i.test(s)) return urlForLog(s);
    if (/\r?\n/.test(s)) return JSON.stringify(s);
    return s;
  }).join(' ');
}

function parseYtdlpJsonLines(out) {
  const items = [];
  for (const line of String(out || '').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    try { items.push(JSON.parse(s)); } catch (e) { /* ignore partial lines */ }
  }
  return items;
}

function ytItem(entry) {
  if (!entry || !isYouTubeId(entry.id)) return null;
  const live = entry.is_live === true || entry.live_status === 'is_live';
  const viewers = entry.concurrent_view_count != null ? parseInt(entry.concurrent_view_count, 10) : null;
  return {
    id: entry.id,
    title: entry.title || entry.id,
    channel: entry.channel || entry.uploader || '',
    duration: live ? null : (typeof entry.duration === 'number' ? Math.round(entry.duration) : null),
    views: typeof entry.view_count === 'number' ? entry.view_count : null,
    live: live,
    viewers: isFinite(viewers) ? viewers : null,
  };
}

function parseISODuration(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(s || '');
  if (!m) return null;
  return Math.round((+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0));
}

function ytItemFromApi(v) {
  const sn = v.snippet || {};
  const cd = v.contentDetails || {};
  const st = v.statistics || {};
  const liveDetails = v.liveStreamingDetails || {};
  const live = sn.liveBroadcastContent === 'live' || (!!liveDetails.actualStartTime && !liveDetails.actualEndTime);
  const viewers = liveDetails.concurrentViewers != null ? parseInt(liveDetails.concurrentViewers, 10) : null;
  return {
    id: v.id,
    title: sn.title || v.id,
    channel: sn.channelTitle || sn.videoOwnerChannelTitle || '',
    duration: live ? null : parseISODuration(cd.duration),
    views: st.viewCount != null ? parseInt(st.viewCount, 10) : null,
    live: live,
    viewers: isFinite(viewers) ? viewers : null,
  };
}

async function youtubeApi(endpoint, params) {
  const qs = new URLSearchParams(Object.assign({}, params, { key: YOUTUBE_API_KEY }));
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + endpoint + '?' + qs.toString(), {
    signal: AbortSignal.timeout(15000),
  });
  const body = await r.json().catch(function () { return {}; });
  if (!r.ok) throw new Error((body.error && body.error.message) || ('YouTube API error ' + r.status));
  return body;
}

async function youtubeApiSearch(query, order, publishedAfter, maxResults) {
  const params = { part: 'snippet', type: 'video', maxResults: String(maxResults || 24), q: query, regionCode: YOUTUBE_REGION };
  if (order) params.order = order;
  if (publishedAfter) params.publishedAfter = publishedAfter;
  const sr = await youtubeApi('search', params);
  const ids = (sr.items || []).map(function (i) { return i.id && i.id.videoId; }).filter(Boolean);
  if (!ids.length) return [];
  const vr = await youtubeApi('videos', { part: 'snippet,contentDetails,statistics', id: ids.join(','), maxResults: '50' });
  const byId = new Map((vr.items || []).map(function (v) { return [v.id, v]; }));
  return ids.map(function (id) { return byId.get(id); }).filter(Boolean).map(ytItemFromApi);
}

async function getTopLiveItems() {
  if (YOUTUBE_API_KEY) {
    const sr = await youtubeApi('search', {
      part: 'snippet', type: 'video', eventType: 'live', order: 'viewCount',
      maxResults: String(YT_CATALOG_FETCH), regionCode: YOUTUBE_REGION,
    });
    const ids = (sr.items || []).map(function (item) { return item.id && item.id.videoId; }).filter(Boolean);
    if (!ids.length) return [];
    const vr = await youtubeApi('videos', {
      part: 'snippet,contentDetails,statistics,liveStreamingDetails', id: ids.join(','), maxResults: '50',
    });
    const byId = new Map((vr.items || []).map(function (video) { return [video.id, video]; }));
    return ids.map(function (id) {
      const item = byId.get(id);
      if (!item) return null;
      const normalized = ytItemFromApi(item);
      if (!normalized.live) return null;
      normalized.liveUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(id);
      return normalized;
    }).filter(Boolean).sort(function (a, b) { return (b.viewers || 0) - (a.viewers || 0); }).slice(0, YT_CATALOG_FETCH);
  }

  const out = await ytdlp(YTDLP_YT_ARGS.concat([
    '--flat-playlist', '--dump-json', '--playlist-end', String(YT_CATALOG_FETCH), 'ytsearch' + YT_CATALOG_FETCH + ':live',
  ]));
  return dedupeItems(parseYtdlpJsonLines(out).map(ytItem).filter(function (item) { return item && item.live; }))
    .map(function (item) {
      item.liveUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(item.id);
      return item;
    })
    .sort(function (a, b) { return (b.viewers || 0) - (a.viewers || 0); })
    .slice(0, YT_CATALOG_FETCH);
}

// Small in-memory TTL cache with in-flight request dedupe
const ytCache = new Map();
function cachedYt(key, ttlMs, fn) {
  const now = Date.now();
  const hit = ytCache.get(key);
  if (hit && hit.expires > now) return hit.promise;
  const promise = Promise.resolve().then(fn);
  const entry = { expires: now + ttlMs, promise: promise };
  ytCache.set(key, entry);
  promise.catch(function () { if (ytCache.get(key) === entry) ytCache.delete(key); });
  while (ytCache.size > 100) ytCache.delete(ytCache.keys().next().value);
  return promise;
}

function ytCategories() {
  return YOUTUBE_API_KEY
    ? [YT_TRENDING, YT_LIVE].concat(YT_CATEGORIES)
    : [YT_CATEGORIES[0], YT_LIVE].concat(YT_CATEGORIES.slice(1));
}

function ytSource() {
  return YOUTUBE_API_KEY ? 'youtube-api' : 'yt-dlp';
}

function dedupeItems(items) {
  const seen = new Set();
  return items.filter(function (it) {
    if (!it || seen.has(it.id)) return false;
    seen.add(it.id);
    return true;
  });
}

// Fetch enough entries per category that the first page shows 24 and "Load more"
// can extend to 48 without another yt-dlp/API round-trip.
function getCatalog(categoryId) {
  const cats = ytCategories();
  const defaultCategory = cats.find(function (c) { return c.id === 'trending'; })
    || cats.find(function (c) { return c.id === 'music'; }) || cats[0];
  const cat = cats.find(function (c) { return c.id === categoryId; }) || defaultCategory;
  const ttl = cat.id === 'live' ? (YOUTUBE_API_KEY ? 30 * 60 * 1000 : 3 * 60 * 1000) : 10 * 60 * 1000;
  return cachedYt('catalog:' + cat.id + ':' + ytSource(), ttl, async function () {
    let items;
    if (cat.id === 'live') {
      items = await getTopLiveItems();
    } else if (YOUTUBE_API_KEY) {
      if (cat.id === 'trending') {
        const r = await youtubeApi('videos', {
          part: 'snippet,contentDetails,statistics', chart: 'mostPopular', maxResults: String(YT_CATALOG_FETCH), regionCode: YOUTUBE_REGION,
        });
        items = (r.items || []).map(ytItemFromApi);
      } else {
        const weekAgo = new Date(Date.now() - 7 * 86400000).toISOString();
        items = await youtubeApiSearch(cat.query, 'viewCount', weekAgo, YT_CATALOG_FETCH);
      }
    } else {
      const url = 'https://www.youtube.com/results?search_query=' + encodeURIComponent(cat.query) + '&sp=CAMSAhAB';
      const out = await ytdlp(YTDLP_YT_ARGS.concat(['--flat-playlist', '--dump-json', '--playlist-end', String(YT_CATALOG_FETCH), url]));
      items = parseYtdlpJsonLines(out).map(ytItem)
        .filter(function (x) { return x && x.duration != null && x.duration <= YT_MAX_DURATION; });
    }
    return { category: cat.id, items: dedupeItems(items).slice(0, YT_CATALOG_FETCH) };
  });
}

function searchYouTube(q) {
  // Reject control characters and quotes: q is interpolated into the
  // yt-dlp "ytsearch24:" argument, which yt-dlp parses as a structured
  // selector, not as shell input.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(q) || q.indexOf('"') >= 0) {
    throw new Error('Invalid search query');
  }
  return cachedYt('search:' + q.toLowerCase() + ':' + ytSource(), 5 * 60 * 1000, async function () {
    let items;
    if (YOUTUBE_API_KEY) {
      items = await youtubeApiSearch(q);
    } else {
      const out = await ytdlp(YTDLP_YT_ARGS.concat(['--flat-playlist', '--dump-json', 'ytsearch24:' + q]));
      items = parseYtdlpJsonLines(out).map(ytItem);
    }
    return dedupeItems(items).slice(0, 24);
  });
}

function getYouTubeVideo(id) {
  return cachedYt('video:' + id + ':' + ytSource(), 10 * 60 * 1000, async function () {
    if (YOUTUBE_API_KEY) {
      const r = await youtubeApi('videos', { part: 'snippet,contentDetails,statistics', id: id });
      const v = (r.items || [])[0];
      if (!v) throw new Error('Video not found');
      return ytItemFromApi(v);
    }
    const args = ['--skip-download', '--dump-single-json', 'https://www.youtube.com/watch?v=' + id];
    let out;
    try {
      out = await ytdlp(YTDLP_YT_ARGS.concat(args));
    } catch (e) {
      out = await ytdlp(YTDLP_YT_ARGS_JS.concat(args));
    }
    const item = ytItem(JSON.parse(out));
    if (!item) throw new Error('Video not found');
    return item;
  });
}

app.get('/api/youtube/catalog', async function (req, res) {
  try {
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const limit = Math.min(YT_CATALOG_FETCH, Math.max(1, parseInt(req.query.limit, 10) || 24));
    const data = await getCatalog(String(req.query.category || ''));
    res.json({
      source: ytSource(),
      category: data.category,
      categories: ytCategories().map(function (c) { return { id: c.id, name: c.name }; }),
      total: data.items.length,
      offset: offset,
      items: data.items.slice(offset, offset + limit),
      hasMore: offset + limit < data.items.length,
    });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Failed to load catalog' });
  }
});

app.get('/api/youtube/search', async function (req, res) {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (!q) return res.status(400).json({ error: 'Missing search query' });
  try {
    const items = await searchYouTube(q);
    res.json({ source: ytSource(), query: q, items: items });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Search failed' });
  }
});

app.get('/api/youtube/video', async function (req, res) {
  const id = String(req.query.id || '');
  if (!isYouTubeId(id)) return res.status(400).json({ error: 'Invalid video id' });
  try {
    res.json({ source: ytSource(), video: await getYouTubeVideo(id) });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Failed to load video' });
  }
});

function normalizeYouTubeLiveUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500) return '';
  let u;
  try { u = new URL(raw.trim()); } catch (e) { return ''; }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return '';
  if (!['youtube.com', 'www.youtube.com', 'm.youtube.com'].includes(u.hostname.toLowerCase())) return '';
  let pathname = u.pathname.replace(/\/+$/, '') || '/';
  if (pathname === '/watch') {
    const id = u.searchParams.get('v') || '';
    return isYouTubeId(id) ? 'https://www.youtube.com/watch?v=' + encodeURIComponent(id) : '';
  }
  const rootChannel = /^\/(?:@[A-Za-z0-9_.-]+|channel\/[A-Za-z0-9_-]{20,32}|c\/[A-Za-z0-9_.-]+|user\/[A-Za-z0-9_.-]+)$/.test(pathname);
  const liveChannel = /^\/(?:@[A-Za-z0-9_.-]+|channel\/[A-Za-z0-9_-]{20,32}|c\/[A-Za-z0-9_.-]+|user\/[A-Za-z0-9_.-]+)\/live$/.test(pathname);
  const liveVideo = /^\/live\/[A-Za-z0-9_-]{11}$/.test(pathname);
  if (rootChannel) pathname += '/live';
  else if (!liveChannel && !liveVideo) return '';
  return 'https://www.youtube.com' + pathname;
}

function getYouTubeLiveChannel(raw) {
  const liveUrl = normalizeYouTubeLiveUrl(raw);
  if (!liveUrl) {
    const e = new Error('Use a YouTube channel link such as youtube.com/@handle/live');
    e.httpStatus = 400;
    throw e;
  }
  return cachedYt('live-channel:' + liveUrl, 30000, async function () {
    async function readInfo(withJs) {
      const args = (withJs ? YTDLP_YT_ARGS_JS : YTDLP_YT_ARGS).concat(['--skip-download', '--dump-single-json', liveUrl]);
      const out = await ytdlp(args);
      const parsed = JSON.parse(out);
      if (parsed && Array.isArray(parsed.entries)) {
        return parsed.entries.filter(Boolean).find(function (entry) { return entry.is_live === true || entry.live_status === 'is_live'; }) || parsed.entries[0] || parsed;
      }
      return parsed;
    }
    let entry;
    try { entry = await readInfo(false); }
    catch (e) { entry = await readInfo(true); }
    const live = entry && (entry.is_live === true || entry.live_status === 'is_live');
    if (!live) {
      const e = new Error(entry && entry.live_status === 'is_upcoming' ? 'This YouTube channel has a scheduled stream, but is not live yet' : 'This YouTube channel is not live right now');
      e.httpStatus = entry && entry.live_status === 'is_upcoming' ? 409 : 404;
      throw e;
    }
    const item = ytItem(entry);
    if (!item) {
      const e = new Error('Could not identify the active YouTube live stream');
      e.httpStatus = 502;
      throw e;
    }
    item.live = true;
    item.duration = null;
    item.liveUrl = liveUrl;
    return item;
  });
}

app.get('/api/youtube/live/resolve', async function (req, res) {
  try {
    const item = await getYouTubeLiveChannel(String(req.query.url || ''));
    res.set('Cache-Control', 'no-store').json({ source: 'yt-dlp', item: item });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'Could not resolve YouTube live channel' });
  }
});

// ============================================================
// YOUTUBE ACCOUNT: Google OAuth 2.0 (read-only Data API access)
// A long-lived refresh token is stored server-side (0600 file) keyed by a
// hash of an opaque HttpOnly session cookie. Access tokens are refreshed
// automatically and never sent to the browser. The OAuth state is bound to
// a short-lived HttpOnly cookie to prevent CSRF.
// ============================================================
const YOUTUBE_OAUTH_SCOPE = 'https://www.googleapis.com/auth/youtube.readonly';
const YOUTUBE_OAUTH_COOKIE = 'tvd_yt_session';
const YOUTUBE_OAUTH_STATE_COOKIE = 'tvd_yt_state';
const YOUTUBE_OAUTH_NEXT_COOKIE = 'tvd_yt_next';
const YOUTUBE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const YOUTUBE_FEED_TTL_MS = 30 * 60 * 1000;

const ytOauthRefreshPending = new Map(); // userId -> refresh promise

function hashOpaque(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function tokenExpiryMs(expiresIn) {
  const n = parseInt(expiresIn, 10);
  return (isFinite(n) && n >= 0 ? n : 3600) * 1000;
}

// One-time migration of the legacy single-user `youtube-oauth.json` store
// (keyed by a hash of a per-browser cookie) into the per-user SQLite store.
// The newest record is attached to the legacy owner account.
function migrateLegacyYouTubeStore() {
  const store = dbStore();
  if (store.metaGet('legacy_youtube_oauth_migrated') === '1') return;
  store.metaSet('legacy_youtube_oauth_migrated', '1');
  let data;
  try { data = JSON.parse(fs.readFileSync(YOUTUBE_OAUTH_STORE, 'utf8')); } catch (e) { return; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return;
  let owner;
  try { owner = legacyOwnerUser(); } catch (e) { return; }
  if (!owner) return;
  const now = Date.now();
  let best = null;
  Object.keys(data).forEach(function (key) {
    const rec = data[key];
    if (!rec || typeof rec !== 'object' || typeof rec.refreshToken !== 'string' || !rec.refreshToken) return;
    if (rec.createdAt && now - rec.createdAt > YOUTUBE_SESSION_TTL_MS) return;
    if (!best || (rec.updatedAt || rec.createdAt || 0) > (best.updatedAt || best.createdAt || 0)) best = rec;
  });
  if (!best || store.getYouTubeAccount(owner.id)) return;
  store.upsertYouTubeAccount(owner.id, {
    refreshToken: best.refreshToken,
    accessToken: best.accessToken || '',
    expiresAt: Number(best.expiresAt) || 0,
    scope: best.scope || YOUTUBE_OAUTH_SCOPE,
    user: best.user || {},
    createdAt: Number(best.createdAt) || now,
    updatedAt: Number(best.updatedAt) || now,
  });
}

function appendOAuthCookie(res, name, value, maxAgeSec, req) {
  res.append('Set-Cookie', name + '=' + value
    + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAgeSec
    + (isSecureReq(req) ? '; Secure' : ''));
}

// tvd_yt_session is a legacy per-browser cookie; accounts are now resolved
// per signed-in user from SQLite, so it is only ever cleared.
function clearYouTubeSessionCookie(res, req) {
  appendOAuthCookie(res, YOUTUBE_OAUTH_COOKIE, '', 0, req);
}

function clearYouTubeOAuthFlowCookies(res, req) {
  appendOAuthCookie(res, YOUTUBE_OAUTH_STATE_COOKIE, '', 0, req);
  appendOAuthCookie(res, YOUTUBE_OAUTH_NEXT_COOKIE, '', 0, req);
}

function getYouTubeSession(req) {
  const userId = req && req.userId;
  if (!userId) return null;
  migrateLegacyYouTubeStore();
  const record = dbStore().getYouTubeAccount(userId);
  if (!record || !record.refreshToken) return null;
  if (record.createdAt && Date.now() - record.createdAt > YOUTUBE_SESSION_TTL_MS) {
    dbStore().deleteYouTubeAccount(userId);
    return null;
  }
  // Cache keys include the account epoch so re-linking a different Google
  // account never serves the previous account's cached data.
  return { key: 'yt:' + userId + ':' + record.createdAt, userId: userId, record: record };
}

function deleteYouTubeAccountForUser(userId) {
  if (userId) dbStore().deleteYouTubeAccount(userId);
}

async function refreshYouTubeAccessToken(session, force) {
  const rec = session.record;
  if (!force && rec.accessToken && rec.expiresAt && rec.expiresAt > Date.now() + 60000) {
    return rec.accessToken;
  }
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    const e = new Error('YouTube sign-in is not configured (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)');
    e.httpStatus = 503;
    throw e;
  }
  if (!rec.refreshToken) {
    const e = new Error('YouTube login expired \u2014 sign in again');
    e.invalidGrant = true;
    throw e;
  }
  const pending = ytOauthRefreshPending.get(session.key);
  if (pending) return pending;

  const self = (async function () {
    const body = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: rec.refreshToken,
      grant_type: 'refresh_token',
    });
    let r;
    try {
      r = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      const err = new Error('Google token refresh request failed');
      err.httpStatus = 502;
      throw err;
    }
    const data = await r.json().catch(function () { return {}; });
    if (!r.ok || !data.access_token) {
      const msg = data.error_description || data.error || ('Google token refresh failed (' + r.status + ')');
      const e = new Error(String(msg).slice(0, 180));
      e.invalidGrant = r.status === 400 && (data.error === 'invalid_grant' || /invalid_grant/.test(String(data.error || '')));
      e.httpStatus = e.invalidGrant ? 401 : 502;
      throw e;
    }
    rec.accessToken = data.access_token;
    rec.expiresAt = Date.now() + tokenExpiryMs(data.expires_in);
    rec.updatedAt = Date.now();
    if (data.refresh_token) rec.refreshToken = data.refresh_token;
    if (data.scope) rec.scope = data.scope;
    try {
      dbStore().updateYouTubeTokens(session.userId, {
        accessToken: rec.accessToken,
        expiresAt: rec.expiresAt,
        scope: rec.scope,
        refreshToken: rec.refreshToken,
      });
    } catch (e) { /* keep serving from the in-memory record */ }
    return rec.accessToken;
  })();

  ytOauthRefreshPending.set(session.key, self);
  try {
    return await self;
  } finally {
    if (ytOauthRefreshPending.get(session.key) === self) ytOauthRefreshPending.delete(session.key);
  }
}

async function youtubeOAuthApi(session, endpoint, params) {
  let attempt = 0;
  while (true) {
    let token;
    try {
      token = await refreshYouTubeAccessToken(session, attempt > 0);
    } catch (e) {
      if (e.invalidGrant) {
        deleteYouTubeAccountForUser(session.userId);
        const err = new Error('YouTube login expired \u2014 sign in again');
        err.httpStatus = 401;
        err.clearSessionCookie = true;
        throw err;
      }
      throw e;
    }
    const qs = params instanceof URLSearchParams ? params : new URLSearchParams(params || {});
    let r;
    try {
      r = await fetch('https://www.googleapis.com/youtube/v3/' + endpoint + (qs.toString() ? '?' + qs.toString() : ''), {
        headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      const err = new Error('YouTube API request failed');
      err.httpStatus = 502;
      throw err;
    }
    const body = await r.json().catch(function () { return {}; });
    if (r.status === 401 && attempt === 0) {
      attempt++;
      continue;
    }
    if (r.status === 401) {
      deleteYouTubeAccountForUser(session.userId);
      const err = new Error('YouTube login expired \u2014 sign in again');
      err.httpStatus = 401;
      err.clearSessionCookie = true;
      throw err;
    }
    if (!r.ok) {
      const err = new Error((body && body.error && body.error.message) || ('YouTube API error ' + r.status));
      err.httpStatus = 502;
      err.googleStatus = r.status;
      throw err;
    }
    return body;
  }
}

function sendYouTubeError(req, res, e) {
  if (e && e.clearSessionCookie) clearYouTubeSessionCookie(res, req);
  if (res.headersSent) return;
  res.status((e && e.httpStatus) || 502).json({ error: lastLine(e && e.message) || 'YouTube request failed' });
}

async function youtubeSessionOr401(req, res) {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    res.status(503).json({ error: 'YouTube sign-in is not configured (set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)' });
    return null;
  }
  const session = getYouTubeSession(req);
  if (!session) {
    res.status(401).json({ error: 'Not signed in to YouTube' });
    return null;
  }
  return session;
}

function ytSnippetThumbnail(snippet) {
  const t = (snippet && snippet.thumbnails) || {};
  const best = t.high || t.medium || t.default || t.standard || t.maxres;
  return best && best.url ? String(best.url) : '';
}

function youtubeSubscriptionFromApi(s) {
  const sn = s.snippet || {};
  const id = (sn.resourceId && sn.resourceId.channelId) || '';
  if (!id) return null;
  return {
    id: id,
    title: sn.title || id,
    description: sn.description || '',
    thumbnail: ytSnippetThumbnail(sn),
  };
}

function youtubePlaylistFromApi(p) {
  const sn = p.snippet || {};
  const cd = p.contentDetails || {};
  return {
    id: p.id,
    title: sn.title || p.id,
    description: sn.description || '',
    channel: sn.channelTitle || '',
    thumbnail: ytSnippetThumbnail(sn),
    itemCount: typeof cd.itemCount === 'number' ? cd.itemCount : (parseInt(cd.itemCount, 10) || 0),
    publishedAt: sn.publishedAt || '',
  };
}

async function youtubeSubscriptionsPage(session, opts) {
  opts = opts || {};
  const max = Math.max(1, Math.min(50, parseInt(opts.maxResults, 10) || 50));
  const params = { part: 'snippet', mine: 'true', maxResults: String(max), order: 'alphabetical' };
  if (opts.pageToken) params.pageToken = String(opts.pageToken);
  const body = await youtubeOAuthApi(session, 'subscriptions', params);
  const items = (body.items || []).map(youtubeSubscriptionFromApi).filter(Boolean);
  return {
    items: items,
    nextPageToken: body.nextPageToken || null,
    total: (body.pageInfo && body.pageInfo.totalResults) || items.length,
  };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { out[i] = null; }
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i++) workers.push(worker());
  await Promise.all(workers);
  return out;
}

async function fetchYouTubeFeed(session) {
  const subs = await youtubeSubscriptionsPage(session, { maxResults: YOUTUBE_FEED_CHANNELS });
  const channels = subs.items;
  const uploads = {};
  if (channels.length) {
    const chBody = await youtubeOAuthApi(session, 'channels', {
      part: 'contentDetails',
      id: channels.map(function (c) { return c.id; }).join(','),
    });
    (chBody.items || []).forEach(function (ch) {
      const u = ch.contentDetails && ch.contentDetails.relatedPlaylists && ch.contentDetails.relatedPlaylists.uploads;
      if (u) uploads[ch.id] = u;
    });
  }
  const channelTitle = {};
  channels.forEach(function (c) {
    channelTitle[c.id] = c.title || '';
    if (!uploads[c.id] && /^UC/.test(c.id)) uploads[c.id] = 'UU' + c.id.slice(2);
  });
  const playlists = channels.map(function (c) {
    return { channelId: c.id, playlistId: uploads[c.id] };
  }).filter(function (x) { return !!x.playlistId; });

  const lists = await mapLimit(playlists, 6, async function (p) {
    const body = await youtubeOAuthApi(session, 'playlistItems', {
      part: 'snippet,contentDetails',
      playlistId: p.playlistId,
      maxResults: '2',
    });
    return (body.items || []).map(function (it) {
      const vid = (it.contentDetails && it.contentDetails.videoId) || '';
      const sn = it.snippet || {};
      return {
        id: vid,
        title: sn.title || '',
        channel: sn.videoOwnerChannelTitle || sn.channelTitle || channelTitle[p.channelId] || '',
        publishedAt: sn.publishedAt || '',
        thumbnail: ytSnippetThumbnail(sn),
      };
    }).filter(function (x) { return isYouTubeId(x.id); });
  });

  const seen = new Set();
  const candidates = [];
  lists.forEach(function (list) {
    (list || []).forEach(function (it) {
      if (seen.has(it.id)) return;
      seen.add(it.id);
      candidates.push(it);
    });
  });
  candidates.sort(function (a, b) { return String(b.publishedAt).localeCompare(String(a.publishedAt)); });
  const top = candidates.slice(0, 48);
  const detailById = new Map();
  for (let i = 0; i < top.length; i += 50) {
    const chunk = top.slice(i, i + 50);
    const body = await youtubeOAuthApi(session, 'videos', {
      part: 'snippet,contentDetails,statistics',
      id: chunk.map(function (x) { return x.id; }).join(','),
    });
    (body.items || []).forEach(function (v) {
      const item = ytItemFromApi(v);
      if (item) detailById.set(item.id, item);
    });
  }
  const items = top.map(function (c) {
    const d = detailById.get(c.id);
    const item = d ? Object.assign({}, d) : { id: c.id, title: c.title || c.id, channel: c.channel || '', duration: null, views: null };
    if (!item.channel) item.channel = c.channel || '';
    item.publishedAt = c.publishedAt;
    return item;
  }).filter(function (it) { return it.duration != null && it.duration > 0 && it.duration <= YT_MAX_DURATION; });

  return {
    items: items,
    channels: channels.length,
    truncated: !!subs.nextPageToken || subs.total > channels.length,
  };
}

function youtubeOAuthSetupPage() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>YouTube sign-in setup</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0f;color:#e0e0e0;'
    + 'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif}main{width:min(560px,92vw);background:#0f0f1a;border:1px solid #2a2a3a;'
    + 'border-radius:12px;padding:24px;line-height:1.5}h1{font-size:20px;margin:0 0 12px;color:#f00}p,li{font-size:14px;color:#ccc}'
    + 'code{background:#1c1c2b;padding:2px 6px;border-radius:4px;color:#fff;word-break:break-all}a{color:#ff6b6b}</style></head><body><main>'
    + '<h1>YouTube sign-in setup</h1>'
    + '<p>Google OAuth is not configured. Set <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> in your <code>.env</code> file, then restart the server.</p>'
    + '<ol>'
    + '<li>Open <a href="https://console.cloud.google.com/" rel="noopener">Google Cloud Console</a> and create/select a project.</li>'
    + '<li>Enable <b>YouTube Data API v3</b> (APIs &amp; Services &rarr; Library).</li>'
    + '<li>Configure the OAuth consent screen (External), add scope <code>' + YOUTUBE_OAUTH_SCOPE + '</code>, and add your Google account as a test user (or publish the app).</li>'
    + '<li>Create an OAuth client ID of type <b>Web application</b> with authorized redirect URI <code>' + escapeHtml(YOUTUBE_REDIRECT_URI) + '</code>.</li>'
    + '<li>Add <code>GOOGLE_CLIENT_ID</code>, <code>GOOGLE_CLIENT_SECRET</code> and <code>YOUTUBE_REDIRECT_URI</code> to <code>.env</code>, restart, and reload this page.</li>'
    + '</ol>'
    + '<p style="color:#888">Non-localhost redirect URIs must use HTTPS (put the server behind an HTTPS reverse proxy).</p>'
    + '<p><a href="/youtube/">Back to YouTube</a></p></main></body></html>';
}

function oauthMessagePage(title, message) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0f;color:#e0e0e0;'
    + 'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif}main{width:min(480px,92vw);background:#0f0f1a;border:1px solid #2a2a3a;'
    + 'border-radius:12px;padding:24px;line-height:1.5}h1{font-size:18px;margin:0 0 10px;color:#f00}p{font-size:14px;color:#ccc}a{color:#ff6b6b}</style></head><body><main>'
    + '<h1>' + escapeHtml(title) + '</h1><p>' + escapeHtml(message) + '</p>'
    + '<p><a href="/youtube/">Back to YouTube</a></p></main></body></html>';
}

app.get('/api/youtube/login', function (req, res) {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return res.type('html').send(youtubeOAuthSetupPage());
  }
  const state = crypto.randomBytes(24).toString('hex');
  const next = safeNext(typeof req.query.next === 'string' && req.query.next ? req.query.next : '/youtube/?youtube_login=success');
  appendOAuthCookie(res, YOUTUBE_OAUTH_STATE_COOKIE, state, 600, req);
  appendOAuthCookie(res, YOUTUBE_OAUTH_NEXT_COOKIE, encodeURIComponent(next), 600, req);
  const qs = new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: YOUTUBE_REDIRECT_URI,
    response_type: 'code',
    scope: YOUTUBE_OAUTH_SCOPE,
    access_type: 'offline',
    include_granted_scopes: 'true',
    prompt: 'consent',
    state: state,
  });
  res.redirect(302, 'https://accounts.google.com/o/oauth2/v2/auth?' + qs.toString());
});

app.get('/api/youtube/callback', async function (req, res) {
  if (appLoginFlow(req)) return completeGoogleAppLogin(req, res);
  const cookies = parseCookies(req);
  const state = String(req.query.state || '');
  const mobileFlow = mobileOAuthStateFor(req);
  const expectedState = cookies[YOUTUBE_OAUTH_STATE_COOKIE] || '';
  const next = safeNext(cookies[YOUTUBE_OAUTH_NEXT_COOKIE] || '/youtube/?youtube_login=success');
  clearYouTubeOAuthFlowCookies(res, req);

  if (req.query.error) {
    const msg = req.query.error === 'access_denied'
      ? 'Sign-in was cancelled or access was denied.'
      : 'Google sign-in failed. Please try again.';
    if (mobileFlow) {
      const pair = mobileAuthPairs.get(mobileFlow.pairId);
      if (pair) pair.status = 'failed';
      mobileAuthStates.delete(state);
      return res.redirect(302, '/mobile-login/' + mobileFlow.pairId + '?error=1');
    }
    return res.status(400).type('html').send(oauthMessagePage('YouTube sign-in cancelled', msg));
  }
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    failMobileOAuth(mobileFlow);
    return res.status(500).type('html').send(oauthMessagePage('YouTube sign-in not configured',
      'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in your .env file and restart the server.'));
  }
  if (mobileFlow) mobileAuthStates.delete(state);
  if (mobileFlow ? !state : (!expectedState || !state || !safeEqual(expectedState, state))) {
    return res.status(400).type('html').send(oauthMessagePage('YouTube sign-in expired',
      'The sign-in request expired or was invalid. Go back and try again.'));
  }
  const code = String(req.query.code || '');
  if (!code) {
    failMobileOAuth(mobileFlow);
    if (mobileFlow) return res.redirect(302, '/mobile-login/' + mobileFlow.pairId + '?error=1');
    return res.status(400).type('html').send(oauthMessagePage('YouTube sign-in failed', 'Missing authorization code.'));
  }
  try {
    const body = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      code: code,
      grant_type: 'authorization_code',
      redirect_uri: YOUTUBE_REDIRECT_URI,
    });
    const r = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const token = await r.json().catch(function () { return {}; });
    if (!r.ok || !token.access_token) {
      failMobileOAuth(mobileFlow);
      if (mobileFlow) return res.redirect(302, '/mobile-login/' + mobileFlow.pairId + '?error=1');
      return res.status(502).type('html').send(oauthMessagePage('YouTube sign-in failed',
        'Google rejected the sign-in request. Check the OAuth client configuration and try again.'));
    }
    if (!token.refresh_token) {
      failMobileOAuth(mobileFlow);
      if (mobileFlow) return res.redirect(302, '/mobile-login/' + mobileFlow.pairId + '?error=1');
      return res.status(502).type('html').send(oauthMessagePage('YouTube sign-in failed',
        'Google did not return a refresh token. Try again and approve offline access.'));
    }

    const user = { id: '', title: 'YouTube account', thumbnail: '' };
    try {
      const chRes = await fetch('https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true', {
        headers: { Authorization: 'Bearer ' + token.access_token, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
      });
      const ch = await chRes.json().catch(function () { return {}; });
      const item = ch && ch.items && ch.items[0];
      if (item) {
        const sn = item.snippet || {};
        user.id = item.id || '';
        user.title = sn.title || 'YouTube account';
        user.thumbnail = ytSnippetThumbnail(sn);
      }
    } catch (e) { /* profile is optional; data endpoints still work */ }

    const pair = mobileFlow ? mobileAuthPairs.get(mobileFlow.pairId) : null;
    if (mobileFlow && (!pair || pair.expiresAt <= Date.now() || !pair.userId)) {
      return res.status(410).type('html').send(oauthMessagePage('Sign-in expired', 'Start a new QR sign-in from the screen.'));
    }
    const userId = mobileFlow ? pair.userId : req.userId;
    if (!userId) {
      failMobileOAuth(mobileFlow);
      return res.status(401).type('html').send(oauthMessagePage('Sign-in failed', 'Sign in to the server first, then connect your YouTube account.'));
    }
    const now = Date.now();
    dbStore().upsertYouTubeAccount(userId, {
      refreshToken: token.refresh_token,
      accessToken: token.access_token,
      expiresAt: now + tokenExpiryMs(token.expires_in),
      scope: token.scope || YOUTUBE_OAUTH_SCOPE,
      user: user,
      createdAt: now,
      updatedAt: now,
    });
    if (mobileFlow) {
      pair.status = 'complete';
      return res.redirect(302, '/mobile-login/' + pair.id + '?done=1');
    }
    clearYouTubeSessionCookie(res, req); // legacy per-browser session no longer used
    res.redirect(302, next);
  } catch (e) {
    if (mobileFlow) {
      const pair = mobileAuthPairs.get(mobileFlow.pairId);
      if (pair) pair.status = 'failed';
    }
    res.status(502).type('html').send(oauthMessagePage('YouTube sign-in failed',
      'Could not reach Google to complete sign-in. Please try again.'));
  }
});

app.post('/api/youtube/logout', function (req, res) {
  deleteYouTubeAccountForUser(req.userId);
  clearYouTubeSessionCookie(res, req);
  res.json({ ok: true });
});

app.get('/api/youtube/account', async function (req, res) {
  const configured = !!(GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET);
  if (!configured) return res.json({ configured: false, loggedIn: false });
  const session = getYouTubeSession(req);
  if (!session) return res.json({ configured: true, loggedIn: false });
  try {
    await refreshYouTubeAccessToken(session);
    res.json({ configured: true, loggedIn: true, user: session.record.user || null });
  } catch (e) {
    if (e.invalidGrant) {
      deleteYouTubeAccountForUser(session.userId);
      clearYouTubeSessionCookie(res, req);
      return res.json({ configured: true, loggedIn: false, expired: true });
    }
    res.json({ configured: true, loggedIn: true, user: session.record.user || null, warning: 'token refresh failed' });
  }
});

app.get('/api/youtube/subscriptions', async function (req, res) {
  const session = await youtubeSessionOr401(req, res);
  if (!session) return;
  try {
    const pageToken = String(req.query.pageToken || '');
    const maxResults = String(req.query.maxResults || '');
    const data = await cachedYt('yt-account:subs:' + session.key + ':' + pageToken + ':' + maxResults, 10 * 60 * 1000, function () {
      return youtubeSubscriptionsPage(session, { pageToken: pageToken, maxResults: maxResults });
    });
    res.json(Object.assign({ source: 'youtube-api' }, data));
  } catch (e) {
    sendYouTubeError(req, res, e);
  }
});

app.get('/api/youtube/subscriptions/videos', async function (req, res) {
  const session = await youtubeSessionOr401(req, res);
  if (!session) return;
  try {
    const data = await cachedYt('yt-account:feed:' + session.key + ':' + YOUTUBE_FEED_CHANNELS, YOUTUBE_FEED_TTL_MS, function () {
      return fetchYouTubeFeed(session);
    });
    res.json(Object.assign({ source: 'youtube-api', total: data.items.length }, data));
  } catch (e) {
    sendYouTubeError(req, res, e);
  }
});

app.get('/api/youtube/playlists', async function (req, res) {
  const session = await youtubeSessionOr401(req, res);
  if (!session) return;
  try {
    const data = await cachedYt('yt-account:playlists:' + session.key, 5 * 60 * 1000, async function () {
      const body = await youtubeOAuthApi(session, 'playlists', { part: 'snippet,contentDetails', mine: 'true', maxResults: '50' });
      const items = (body.items || []).map(youtubePlaylistFromApi).filter(function (p) { return !!p.id; });
      return {
        items: items,
        total: (body.pageInfo && body.pageInfo.totalResults) || items.length,
        nextPageToken: body.nextPageToken || null,
      };
    });
    res.json(Object.assign({ source: 'youtube-api' }, data));
  } catch (e) {
    sendYouTubeError(req, res, e);
  }
});

app.get('/api/youtube/playlist', async function (req, res) {
  const playlistId = String(req.query.playlistId || req.query.id || '');
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(playlistId)) return res.status(400).json({ error: 'Invalid playlist id' });
  const session = await youtubeSessionOr401(req, res);
  if (!session) return;
  try {
    const data = await cachedYt('yt-account:playlist:' + session.key + ':' + playlistId, 5 * 60 * 1000, async function () {
      const body = await youtubeOAuthApi(session, 'playlistItems', {
        part: 'snippet,contentDetails', playlistId: playlistId, maxResults: '50',
      });
      const entries = (body.items || []).map(function (it) {
        return {
          id: (it.contentDetails && it.contentDetails.videoId) || '',
          publishedAt: (it.snippet && it.snippet.publishedAt) || '',
        };
      }).filter(function (x) { return isYouTubeId(x.id); });
      const details = new Map();
      for (let i = 0; i < entries.length; i += 50) {
        const chunk = entries.slice(i, i + 50);
        const vb = await youtubeOAuthApi(session, 'videos', {
          part: 'snippet,contentDetails,statistics',
          id: chunk.map(function (x) { return x.id; }).join(','),
        });
        (vb.items || []).forEach(function (v) {
          const item = ytItemFromApi(v);
          if (item) details.set(item.id, item);
        });
      }
      const items = [];
      const seen = new Set();
      entries.forEach(function (entry) {
        if (seen.has(entry.id)) return;
        seen.add(entry.id);
        const detail = details.get(entry.id);
        if (detail) {
          detail.publishedAt = entry.publishedAt;
          items.push(detail);
        }
      });
      return {
        playlistId: playlistId,
        items: items,
        total: (body.pageInfo && body.pageInfo.totalResults) || items.length,
        nextPageToken: body.nextPageToken || null,
      };
    });
    res.json(Object.assign({ source: 'youtube-api' }, data));
  } catch (e) {
    sendYouTubeError(req, res, e);
  }
});

app.get('/api/youtube/liked', async function (req, res) {
  const session = await youtubeSessionOr401(req, res);
  if (!session) return;
  try {
    const data = await cachedYt('yt-account:liked:' + session.key, 5 * 60 * 1000, async function () {
      const body = await youtubeOAuthApi(session, 'videos', {
        part: 'snippet,contentDetails,statistics', myRating: 'like', maxResults: '50',
      });
      const items = (body.items || []).map(ytItemFromApi).filter(function (x) { return x && isYouTubeId(x.id); });
      return {
        items: items,
        total: (body.pageInfo && body.pageInfo.totalResults) || items.length,
        nextPageToken: body.nextPageToken || null,
      };
    });
    res.json(Object.assign({ source: 'youtube-api' }, data));
  } catch (e) {
    sendYouTubeError(req, res, e);
  }
});

// ============================================================
// TWITCH: Helix API helpers
// ============================================================
let twitchAppTokenCache = { token: '', expiresAt: 0 };
let twitchAppTokenPending = null;

function twitchTokenFromReq(req) {
  // Per-user token stored server-side (never sent to the browser).
  if (req && req.userId) {
    const account = dbStore().getTwitchAccount(req.userId);
    if (account && account.accessToken) return account.accessToken;
  }
  // Legacy per-browser cookie, then explicit Bearer header.
  const cookies = parseCookies(req);
  let token = cookies[TWITCH_TOKEN_COOKIE] || '';
  const auth = (req && req.headers && req.headers.authorization) || '';
  if (!token && /^Bearer\s+/i.test(auth)) token = auth.replace(/^Bearer\s+/i, '').trim();
  return token;
}

function twitchImageUrl(raw, width, height) {
  if (!raw || typeof raw !== 'string') return '';
  return raw.replace(/\{width\}/g, String(width || 640)).replace(/\{height\}/g, String(height || 360));
}

async function twitchHelix(pathname, params, token) {
  if (!TWITCH_CLIENT_ID) {
    const e = new Error('Twitch client ID not configured');
    e.httpStatus = 500;
    throw e;
  }
  const qs = params instanceof URLSearchParams ? params : new URLSearchParams();
  const url = 'https://api.twitch.tv/helix/' + String(pathname).replace(/^\/+/, '')
    + (qs.toString() ? '?' + qs.toString() : '');
  let r;
  try {
    r = await fetch(url, {
      headers: { 'Client-ID': TWITCH_CLIENT_ID, Authorization: 'Bearer ' + token, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000),
    });
  } catch (e) {
    const err = new Error('Twitch API request failed');
    err.httpStatus = 502;
    throw err;
  }
  const body = await r.json().catch(function () { return {}; });
  if (!r.ok) {
    const err = new Error(r.status === 401 ? 'Twitch login expired \u2014 sign in again' : ('Twitch API error ' + r.status));
    err.httpStatus = r.status === 401 ? 401 : 502;
    err.twitchStatus = r.status;
    throw err;
  }
  return body;
}

async function getTwitchAppToken() {
  if (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) {
    const e = new Error('Twitch API not configured (set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET)');
    e.httpStatus = 503;
    throw e;
  }
  if (twitchAppTokenCache.token && twitchAppTokenCache.expiresAt > Date.now() + 60000) {
    return twitchAppTokenCache.token;
  }
  if (twitchAppTokenPending) return twitchAppTokenPending;
  const pending = (async function () {
    const body = new URLSearchParams({
      client_id: TWITCH_CLIENT_ID,
      client_secret: TWITCH_CLIENT_SECRET,
      grant_type: 'client_credentials',
    });
    let r;
    try {
      r = await fetch('https://id.twitch.tv/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      const err = new Error('Twitch token request failed');
      err.httpStatus = 502;
      throw err;
    }
    const data = await r.json().catch(function () { return {}; });
    if (!r.ok || !data.access_token) {
      const err = new Error('Could not authenticate with Twitch');
      err.httpStatus = 502;
      throw err;
    }
    const ttl = (parseInt(data.expires_in, 10) || 3600) * 1000;
    twitchAppTokenCache = { token: data.access_token, expiresAt: Date.now() + ttl };
    return data.access_token;
  })();
  twitchAppTokenPending = pending;
  try {
    return await pending;
  } finally {
    if (twitchAppTokenPending === pending) twitchAppTokenPending = null;
  }
}

async function twitchPublicToken(req) {
  if (TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET) return getTwitchAppToken();
  const userToken = twitchTokenFromReq(req);
  if (TWITCH_CLIENT_ID && userToken) return userToken;
  const e = new Error('Twitch API not configured (set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET)');
  e.httpStatus = 503;
  throw e;
}

function twitchHelixHasCredentials(req) {
  return !!(TWITCH_CLIENT_ID && (TWITCH_CLIENT_SECRET || twitchTokenFromReq(req)));
}

async function twitchUsersByLogin(logins, token) {
  const map = new Map();
  const unique = Array.from(new Set((logins || []).map(function (l) { return String(l || '').toLowerCase(); }).filter(Boolean)));
  for (let i = 0; i < unique.length; i += 100) {
    const batch = unique.slice(i, i + 100);
    const qs = new URLSearchParams();
    batch.forEach(function (login) { qs.append('login', login); });
    const body = await twitchHelix('users', qs, token);
    (body.data || []).forEach(function (u) {
      const login = String(u.login || '').toLowerCase();
      if (!login) return;
      map.set(login, {
        id: u.id || '',
        login: login,
        displayName: u.display_name || u.login || login,
        profileImageUrl: u.profile_image_url || '',
      });
    });
  }
  return map;
}

async function twitchLiveStreamsForLogins(logins, token) {
  const map = new Map();
  const unique = Array.from(new Set((logins || []).map(function (l) { return String(l || '').toLowerCase(); }).filter(Boolean)));
  for (let i = 0; i < unique.length; i += 100) {
    const batch = unique.slice(i, i + 100);
    const qs = new URLSearchParams();
    batch.forEach(function (login) { qs.append('user_login', login); });
    const body = await twitchHelix('streams', qs, token);
    (body.data || []).forEach(function (s) {
      const login = String(s.user_login || '').toLowerCase();
      if (login) map.set(login, s);
    });
  }
  return map;
}

function twitchChannelRecord(login, user, stream) {
  const l = String(login || '').toLowerCase();
  if (!l) return null;
  const u = user || {};
  const s = stream || null;
  return {
    login: l,
    id: u.id || (s && s.user_id) || '',
    displayName: u.displayName || (s && (s.user_name || s.user_login)) || l,
    profileImageUrl: u.profileImageUrl || '',
    live: !!s,
    title: s ? (s.title || '') : '',
    gameName: s ? (s.game_name || '') : '',
    gameId: s ? (s.game_id || '') : '',
    viewers: s ? (parseInt(s.viewer_count, 10) || 0) : 0,
    thumbnailUrl: s ? twitchImageUrl(s.thumbnail_url, 640, 360) : '',
    startedAt: s ? (s.started_at || '') : '',
  };
}

async function fetchTwitchFollowedLogins(token) {
  const uRes = await twitchHelix('users', null, token);
  const user = uRes.data && uRes.data[0];
  if (!user || !user.id) {
    const e = new Error('Twitch login expired \u2014 sign in again');
    e.httpStatus = 401;
    throw e;
  }
  const channels = [];
  let cursor = '';
  let total = 0;
  for (let page = 0; page < 10; page++) {
    const qs = new URLSearchParams({ user_id: user.id, first: '100' });
    if (cursor) qs.set('after', cursor);
    const body = await twitchHelix('channels/followed', qs, token);
    if (body.total != null) total = body.total;
    (body.data || []).forEach(function (f) {
      const login = String(f.broadcaster_login || f.broadcaster_name || '').toLowerCase();
      if (login) channels.push(login);
    });
    cursor = (body.pagination && body.pagination.cursor) || '';
    if (!cursor) break;
  }
  return { user: user, logins: Array.from(new Set(channels)), total: total || channels.length };
}

function sendTwitchError(res, e, fallbackStatus) {
  const status = (e && e.httpStatus) || fallbackStatus || 502;
  res.status(status).json({ error: (e && e.message) || 'Twitch API request failed' });
}

// ============================================================
// TWITCH: live check / channel status / streams / directory
// ============================================================
app.get('/api/twitch/live', async function (req, res) {
  const ch = sanitizeChannel(req.query.channel || '');
  if (!ch) return res.json({ live: false, error: 'Missing channel' });
  if (twitchHelixHasCredentials(req)) {
    try {
      const token = await twitchPublicToken(req);
      const body = await twitchHelix('streams', new URLSearchParams({ user_login: ch.toLowerCase() }), token);
      const s = body.data && body.data[0];
      return res.json({ channel: ch, live: !!s, title: s ? (s.title || '') : '', viewers: s ? (parseInt(s.viewer_count, 10) || 0) : 0 });
    } catch (e) { /* fall back to yt-dlp */ }
  }
  try {
    const out = await execFileP(YT_DLP, ['--format', 'best[height<=720]', '-g', 'https://www.twitch.tv/' + ch], { timeout: 15000 });
    res.json({ channel: ch, live: out.trim().length > 0 });
  } catch (e) {
    res.json({ channel: ch, live: false });
  }
});

app.get('/api/twitch/status', async function (req, res) {
  const channel = sanitizeChannel(req.query.channel || '');
  if (!channel) return res.json({ error: 'Missing channel' });
  if (twitchHelixHasCredentials(req)) {
    try {
      const token = await twitchPublicToken(req);
      const body = await twitchHelix('streams', new URLSearchParams({ user_login: channel.toLowerCase() }), token);
      const s = body.data && body.data[0];
      if (!s) return res.json({ live: false, channel: channel });
      return res.json({
        live: true, channel: channel, title: s.title || 'Live', viewers: parseInt(s.viewer_count, 10) || 0,
        gameName: s.game_name || '', thumbnailUrl: twitchImageUrl(s.thumbnail_url, 640, 360),
      });
    } catch (e) { /* fall back to yt-dlp */ }
  }
  try {
    const out = await execFileP(YT_DLP, ['--print', '%(title)s|%(view_count)s', 'https://www.twitch.tv/' + channel], { timeout: 15000 });
    const parts = out.trim().split('|');
    res.json({ live: true, channel: channel, title: parts[0] || 'Live', viewers: parseInt(parts[1], 10) || 0 });
  } catch (e) {
    if (/not currently live|offline/i.test(e.stderr || '')) return res.json({ live: false, channel: channel });
    res.json({
      live: false,
      channel: channel,
      error: redactSensitiveText(String(e.stderr || e.message || '').trim().split('\n').pop() || '').slice(0, 80),
    });
  }
});

app.get('/api/twitch/streams', async function (req, res) {
  let raw = req.query.channels != null ? req.query.channels : req.query.channel;
  if (Array.isArray(raw)) raw = raw.join(',');
  const requested = Array.from(new Set(String(raw || '').split(',')
    .map(function (x) { return sanitizeChannel(x).toLowerCase(); })
    .filter(Boolean)));
  if (!requested.length) return res.status(400).json({ error: 'Missing channels' });
  if (requested.length > 100) return res.status(400).json({ error: 'Too many channels (max 100)' });

  if (twitchHelixHasCredentials(req)) {
    try {
      const token = await twitchPublicToken(req);
      const results = await Promise.all([
        twitchUsersByLogin(requested, token),
        twitchLiveStreamsForLogins(requested, token),
      ]);
      const channels = requested.map(function (login) {
        return twitchChannelRecord(login, results[0].get(login), results[1].get(login));
      });
      return res.json({ ok: true, source: 'helix', channels: channels, streams: channels.filter(function (c) { return c.live; }) });
    } catch (e) {
      if (e.httpStatus === 503) { /* fall through to yt-dlp */ }
      else if (e.httpStatus === 401) return res.status(401).json({ error: 'Twitch login expired \u2014 sign in again' });
      else return sendTwitchError(res, e);
    }
  }

  const limited = requested.slice(0, 12);
  const channels = [];
  async function checkOne(login) {
    try {
      const out = await execFileP(YT_DLP, ['--print', '%(title)s|%(view_count)s', 'https://www.twitch.tv/' + login], { timeout: 15000 });
      const parts = out.trim().split('|');
      return twitchChannelRecord(login, null, { title: parts[0] || 'Live', viewer_count: parseInt(parts[1], 10) || 0 });
    } catch (e) {
      return twitchChannelRecord(login, null, null);
    }
  }
  for (let i = 0; i < limited.length; i += 4) {
    const batch = await Promise.all(limited.slice(i, i + 4).map(checkOne));
    batch.forEach(function (c) { if (c) channels.push(c); });
  }
  res.json({ ok: true, source: 'yt-dlp', channels: channels, streams: channels.filter(function (c) { return c.live; }) });
});

app.get('/api/twitch/top', async function (req, res) {
  const firstRaw = parseInt(req.query.first, 10);
  const first = isFinite(firstRaw) ? Math.max(1, Math.min(50, firstRaw)) : 24;
  const gameId = String(req.query.game_id || '').trim();
  if (gameId && !/^[0-9]{1,20}$/.test(gameId)) return res.status(400).json({ error: 'Invalid game_id' });
  const after = String(req.query.after || '').trim();
  if (after.length > 200) return res.status(400).json({ error: 'Invalid cursor' });
  try {
    const token = await twitchPublicToken(req);
    const qs = new URLSearchParams({ first: String(first) });
    if (gameId) qs.set('game_id', gameId);
    if (after) qs.set('after', after);
    const body = await twitchHelix('streams', qs, token);
    const rows = body.data || [];
    const logins = rows.map(function (s) { return String(s.user_login || '').toLowerCase(); }).filter(Boolean);
    let users = new Map();
    try {
      users = await twitchUsersByLogin(logins, token);
    } catch (e) { /* avatars are optional */ }
    const streams = rows.map(function (s) {
      return twitchChannelRecord(s.user_login, users.get(String(s.user_login || '').toLowerCase()), s);
    }).filter(Boolean);
    res.json({ ok: true, source: 'helix', streams: streams, after: (body.pagination && body.pagination.cursor) || null });
  } catch (e) {
    sendTwitchError(res, e);
  }
});

app.get('/api/twitch/games', async function (req, res) {
  const firstRaw = parseInt(req.query.first, 10);
  const first = isFinite(firstRaw) ? Math.max(1, Math.min(30, firstRaw)) : 12;
  try {
    const token = await twitchPublicToken(req);
    const body = await twitchHelix('games/top', new URLSearchParams({ first: String(first) }), token);
    const games = (body.data || []).map(function (g) {
      return { id: g.id, name: g.name || 'Unknown', boxArtUrl: twitchImageUrl(g.box_art_url, 285, 380) };
    });
    res.json({ ok: true, source: 'helix', games: games });
  } catch (e) {
    sendTwitchError(res, e);
  }
});

app.get('/api/twitch/search', async function (req, res) {
  const q = String(req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'Missing search query' });
  if (q.length > 120) return res.status(400).json({ error: 'Search query too long' });
  try {
    const token = await twitchPublicToken(req);
    const body = await twitchHelix('search/channels', new URLSearchParams({ query: q, first: '24' }), token);
    const rows = body.data || [];
    const logins = rows.map(function (r) { return String(r.broadcaster_login || '').toLowerCase(); }).filter(Boolean);
    let users = new Map();
    try {
      users = await twitchUsersByLogin(logins, token);
    } catch (e) { /* avatars are optional */ }
    const channels = rows.map(function (r) {
      const login = String(r.broadcaster_login || r.display_name || '').toLowerCase();
      const u = users.get(login) || {};
      return {
        login: login,
        id: r.id || u.id || '',
        displayName: u.displayName || r.display_name || login,
        profileImageUrl: u.profileImageUrl || '',
        live: !!r.is_live,
        title: r.title || '',
        gameName: r.game_name || '',
        gameId: '',
        viewers: 0,
        thumbnailUrl: r.thumbnail_url ? twitchImageUrl(r.thumbnail_url, 640, 360) : '',
        startedAt: '',
      };
    }).filter(function (c) { return c.login; });
    res.json({ ok: true, query: q, channels: channels });
  } catch (e) {
    sendTwitchError(res, e);
  }
});

// ============================================================
// TWITCH: OAuth login / callback / account / follows
// The access token is kept in an HttpOnly cookie set by the callback; it is
// never placed in a redirect URL, localStorage, or any readable location.
// OAuth state and the post-login redirect are bound to short-lived cookies.
// ============================================================
function twitchOAuthSetupPage() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Twitch sign-in setup</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0f;color:#e0e0e0;'
    + 'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif}main{width:min(560px,92vw);background:#0f0f1a;border:1px solid #2a2a3a;'
    + 'border-radius:12px;padding:24px;line-height:1.5}h1{font-size:20px;margin:0 0 12px;color:#9146ff}p,li{font-size:14px;color:#ccc}'
    + 'code{background:#1c1c2b;padding:2px 6px;border-radius:4px;color:#fff;word-break:break-all}a{color:#b69cff}</style></head><body><main>'
    + '<h1>Twitch sign-in setup</h1>'
    + '<p>Twitch OAuth is not configured. Set <code>TWITCH_CLIENT_ID</code> and <code>TWITCH_CLIENT_SECRET</code> in your <code>.env</code> file, then restart the server.</p>'
    + '<ol>'
    + '<li>Go to <a href="https://dev.twitch.tv/console/apps" rel="noopener">dev.twitch.tv/console/apps</a> and register an application (free, no payment info required).</li>'
    + '<li>Set the OAuth Redirect URL to <code>' + escapeHtml(TWITCH_REDIRECT_URI) + '</code>.</li>'
    + '<li>Copy the Client ID and Client Secret into <code>.env</code>, restart, and reload this page.</li>'
    + '</ol>'
    + '<p style="color:#888">Reading followed channels uses the <code>' + escapeHtml(TWITCH_OAUTH_SCOPE) + '</code> scope (read-only).</p>'
    + '<p><a href="/twitch-client/">Back to Twitch</a></p></main></body></html>';
}

function twitchOAuthMessagePage(title, message) {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title>'
    + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0f;color:#e0e0e0;'
    + 'font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif}main{width:min(480px,92vw);background:#0f0f1a;border:1px solid #2a2a3a;'
    + 'border-radius:12px;padding:24px;line-height:1.5}h1{font-size:18px;margin:0 0 10px;color:#9146ff}p{font-size:14px;color:#ccc}a{color:#b69cff}</style></head><body><main>'
    + '<h1>' + escapeHtml(title) + '</h1><p>' + escapeHtml(message) + '</p>'
    + '<p><a href="/twitch-client/">Back to Twitch</a></p></main></body></html>';
}

function clearTwitchCookie(res, req) {
  res.append('Set-Cookie', TWITCH_TOKEN_COOKIE + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0'
    + (isSecureReq(req) ? '; Secure' : ''));
}

app.get('/api/twitch/login', function (req, res) {
  if (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) {
    return res.type('html').send(twitchOAuthSetupPage());
  }
  const state = crypto.randomBytes(24).toString('hex');
  const next = safeNext(typeof req.query.next === 'string' && req.query.next ? req.query.next : '/twitch-client/?login=success');
  appendOAuthCookie(res, TWITCH_STATE_COOKIE, state, 600, req);
  appendOAuthCookie(res, TWITCH_NEXT_COOKIE, encodeURIComponent(next), 600, req);
  const qs = new URLSearchParams({
    client_id: TWITCH_CLIENT_ID,
    redirect_uri: TWITCH_REDIRECT_URI,
    response_type: 'code',
    scope: TWITCH_OAUTH_SCOPE,
    state: state,
  });
  res.redirect(302, 'https://id.twitch.tv/oauth2/authorize?' + qs.toString());
});

app.get('/api/twitch/callback', async function (req, res) {
  const cookies = parseCookies(req);
  const state = String(req.query.state || '');
  const mobileFlow = mobileOAuthStateFor(req);
  const expectedState = cookies[TWITCH_STATE_COOKIE] || '';
  const next = safeNext(cookies[TWITCH_NEXT_COOKIE] || '/twitch-client/?login=success');
  appendOAuthCookie(res, TWITCH_STATE_COOKIE, '', 0, req);
  appendOAuthCookie(res, TWITCH_NEXT_COOKIE, '', 0, req);

  if (req.query.error) {
    const message = req.query.error === 'access_denied'
      ? 'Sign-in was cancelled or access was denied.'
      : 'Twitch sign-in failed. Please try again.';
    if (mobileFlow) {
      const pair = mobileAuthPairs.get(mobileFlow.pairId);
      if (pair) pair.status = 'failed';
      mobileAuthStates.delete(state);
      return res.redirect(302, '/mobile-login/' + mobileFlow.pairId + '?error=1');
    }
    return res.status(400).type('html').send(twitchOAuthMessagePage('Twitch sign-in cancelled', message));
  }
  if (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET) {
    return res.status(500).type('html').send(twitchOAuthMessagePage('Twitch sign-in not configured',
      'Set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in your .env file and restart the server.'));
  }
  if (mobileFlow) mobileAuthStates.delete(state);
  if (mobileFlow ? !state : (!expectedState || !state || !safeEqual(expectedState, state))) {
    return res.status(400).type('html').send(twitchOAuthMessagePage('Twitch sign-in expired',
      'The sign-in request expired or was invalid. Go back and try again.'));
  }
  const code = String(req.query.code || '');
  if (!code) {
    failMobileOAuth(mobileFlow);
    if (mobileFlow) return res.redirect(302, '/mobile-login/' + mobileFlow.pairId + '?error=1');
    return res.status(400).type('html').send(twitchOAuthMessagePage('Twitch sign-in failed', 'Missing authorization code.'));
  }
  try {
    const body = new URLSearchParams({
      client_id: TWITCH_CLIENT_ID,
      client_secret: TWITCH_CLIENT_SECRET,
      code: code,
      grant_type: 'authorization_code',
      redirect_uri: TWITCH_REDIRECT_URI,
    });
    const r = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(15000),
    });
    const token = await r.json().catch(function () { return {}; });
    if (!r.ok || !token.access_token) {
      failMobileOAuth(mobileFlow);
      if (mobileFlow) return res.redirect(302, '/mobile-login/' + mobileFlow.pairId + '?error=1');
      return res.status(502).type('html').send(twitchOAuthMessagePage('Twitch sign-in failed',
        'Twitch rejected the sign-in request. Check the OAuth client configuration and try again.'));
    }
    const pair = mobileFlow ? mobileAuthPairs.get(mobileFlow.pairId) : null;
    if (mobileFlow && (!pair || pair.expiresAt <= Date.now() || !pair.userId)) {
      return res.status(410).type('html').send(twitchOAuthMessagePage('Sign-in expired', 'Start a new QR sign-in from the screen.'));
    }
    const userId = mobileFlow ? pair.userId : req.userId;
    if (!userId) {
      failMobileOAuth(mobileFlow);
      return res.status(401).type('html').send(twitchOAuthMessagePage('Sign-in failed', 'Sign in to the server first, then connect your Twitch account.'));
    }
    dbStore().upsertTwitchAccount(userId, { accessToken: token.access_token, user: {} });
    if (mobileFlow) {
      pair.status = 'complete';
      return res.redirect(302, '/mobile-login/' + pair.id + '?done=1');
    }
    clearTwitchCookie(res, req); // legacy per-browser cookie no longer used
    res.redirect(302, next);
  } catch (e) {
    if (mobileFlow) {
      const pair = mobileAuthPairs.get(mobileFlow.pairId);
      if (pair) pair.status = 'failed';
    }
    res.status(502).type('html').send(twitchOAuthMessagePage('Twitch sign-in failed',
      'Could not reach Twitch to complete sign-in. Please try again.'));
  }
});

function pruneMobileAuthPairs() {
  const now = Date.now();
  mobileAuthPairs.forEach(function (pair, id) {
    if (!pair || pair.expiresAt <= now) mobileAuthPairs.delete(id);
  });
  mobileAuthStates.forEach(function (flow, state) {
    if (!flow || flow.expiresAt <= now || !mobileAuthPairs.has(flow.pairId)) mobileAuthStates.delete(state);
  });
}

function mobileLoginPage(pair, req) {
  const providerName = pair.provider === 'youtube' ? 'Google' : 'Twitch';
  const color = pair.provider === 'youtube' ? '#e62117' : '#9146ff';
  const done = req.query.done === '1' && pair.status === 'complete';
  const failed = req.query.error === '1' || pair.status === 'failed';
  const content = done
    ? '<div class="state ok">Sign-in complete. You can return to your screen now.</div>'
    : failed
      ? '<div class="state">Sign-in was cancelled or failed. You can try again, or return to your screen and scan again.</div><a class="go" href="/api/mobile-auth/' + pair.id + '/authorize">Try again with ' + providerName + '</a>'
      : '<p>Continue securely with ' + providerName + '. After approving access, return to the screen displaying the QR code.</p>'
        + '<a class="go" href="/api/mobile-auth/' + pair.id + '/authorize">Continue with ' + providerName + '</a>'
        + '<p class="fine">This pairing expires in about 10 minutes. Only the screen that created this QR can receive the sign-in.</p>';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
    + '<meta name="theme-color" content="#101014"><meta name="referrer" content="no-referrer">'
    + '<title>' + providerName + ' sign-in — Tesla Video Drive</title><style>'
    + '*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;padding:20px;display:grid;place-items:center;background:#101014;color:#f5f5f7;font-family:system-ui,-apple-system,Segoe UI,sans-serif}'
    + 'main{width:min(440px,100%);padding:26px 22px;background:#1a1a22;border:1px solid #34343e;border-radius:20px;box-shadow:0 16px 48px #0008}h1{font-size:23px;margin:0 0 12px;color:' + color + '}p{font-size:16px;line-height:1.55;color:#d0d0d8;margin:12px 0}.go{display:flex;align-items:center;justify-content:center;min-height:54px;margin:22px 0 10px;padding:12px 18px;border-radius:12px;background:' + color + ';color:white;text-decoration:none;font-weight:700;font-size:17px}.fine{font-size:13px;color:#9696a3}.state{padding:14px;border:1px solid #71414b;border-radius:12px;color:#f6c4ca;line-height:1.5}.state.ok{border-color:#316548;color:#a8e8bd}</style></head><body><main>'
    + '<h1>' + providerName + ' sign-in</h1>' + content
    + '</main></body></html>';
}

app.post('/api/mobile-auth/start', async function (req, res) {
  pruneMobileAuthPairs();
  const provider = String(req.query.provider || '').toLowerCase();
  if (provider !== 'youtube' && provider !== 'twitch') return res.status(400).json({ error: 'Choose YouTube or Twitch' });
  if (provider === 'youtube' && (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET)) return res.status(503).json({ error: 'YouTube sign-in is not configured' });
  if (provider === 'twitch' && (!TWITCH_CLIENT_ID || !TWITCH_CLIENT_SECRET)) return res.status(503).json({ error: 'Twitch sign-in is not configured' });
  if (mobileAuthPairs.size >= 100) return res.status(429).json({ error: 'Too many active sign-in requests. Try again shortly.' });

  let origin;
  try { origin = new URL((isSecureReq(req) ? 'https://' : 'http://') + req.get('host')).origin; }
  catch (e) { return res.status(400).json({ error: 'Invalid request host' }); }
  const id = crypto.randomBytes(24).toString('hex');
  const pollToken = crypto.randomBytes(32).toString('hex');
  const pair = { id: id, provider: provider, pollHash: hashOpaque(pollToken), status: 'pending', expiresAt: Date.now() + MOBILE_AUTH_TTL_MS, userId: req.userId || null };
  mobileAuthPairs.set(id, pair);
  const pairingUrl = origin + '/mobile-login/' + id;
  try {
    const qr = await QRCode.toDataURL(pairingUrl, { errorCorrectionLevel: 'M', margin: 2, width: 300, color: { dark: '#111111', light: '#ffffff' } });
    res.set('Cache-Control', 'no-store').json({ id: id, pairingUrl: pairingUrl, qr: qr, pollToken: pollToken, expiresIn: Math.floor(MOBILE_AUTH_TTL_MS / 1000) });
  } catch (e) {
    mobileAuthPairs.delete(id);
    res.status(500).json({ error: 'Could not create a sign-in QR code' });
  }
});

app.get('/mobile-login/:id', function (req, res) {
  const pair = mobileAuthPairs.get(req.params.id);
  if (!pair || pair.expiresAt <= Date.now()) return res.status(410).type('html').send(oauthMessagePage('Sign-in expired', 'Start a new QR sign-in from your screen.'));
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(mobileLoginPage(pair, req));
});

app.get('/api/mobile-auth/:id/authorize', function (req, res) {
  const pair = mobileAuthPairs.get(req.params.id);
  if (!pair || pair.expiresAt <= Date.now() || (pair.status !== 'pending' && pair.status !== 'failed')) return res.status(410).type('html').send(oauthMessagePage('Sign-in expired', 'Start a new QR sign-in from your screen.'));
  pair.status = 'pending';
  const state = crypto.randomBytes(24).toString('hex');
  if (pair.state) mobileAuthStates.delete(pair.state);
  pair.state = state;
  mobileAuthStates.set(state, { pairId: pair.id, expiresAt: pair.expiresAt });
  const qs = pair.provider === 'youtube'
    ? new URLSearchParams({ client_id: GOOGLE_CLIENT_ID, redirect_uri: YOUTUBE_REDIRECT_URI, response_type: 'code', scope: YOUTUBE_OAUTH_SCOPE, access_type: 'offline', include_granted_scopes: 'true', prompt: 'consent', state: state })
    : new URLSearchParams({ client_id: TWITCH_CLIENT_ID, redirect_uri: TWITCH_REDIRECT_URI, response_type: 'code', scope: TWITCH_OAUTH_SCOPE, state: state });
  const authUrl = pair.provider === 'youtube' ? 'https://accounts.google.com/o/oauth2/v2/auth?' : 'https://id.twitch.tv/oauth2/authorize?';
  res.redirect(302, authUrl + qs.toString());
});

app.get('/api/mobile-auth/status', function (req, res) {
  const id = String(req.query.id || '');
  const pair = mobileAuthPairs.get(id);
  const auth = String(req.headers.authorization || '');
  const pollToken = /^Bearer\s+(.+)$/i.exec(auth);
  if (!pair || pair.expiresAt <= Date.now()) return res.status(410).json({ error: 'Sign-in request expired' });
  if (!pollToken || !safeEqual(pair.pollHash, hashOpaque(pollToken[1]))) return res.status(401).json({ error: 'Invalid sign-in request' });
  res.set('Cache-Control', 'no-store');
  if (pair.status === 'failed') return res.json({ status: 'failed' });
  if (pair.status !== 'complete') return res.json({ status: 'pending' });
  res.json({ status: 'complete', provider: pair.provider });
});

app.post('/api/mobile-auth/cancel', function (req, res) {
  const id = String(req.query.id || '');
  const pair = mobileAuthPairs.get(id);
  const auth = String(req.headers.authorization || '');
  const pollToken = /^Bearer\s+(.+)$/i.exec(auth);
  if (!pair || !pollToken || !safeEqual(pair.pollHash, hashOpaque(pollToken[1]))) return res.json({ ok: true });
  if (pair.state) mobileAuthStates.delete(pair.state);
  mobileAuthPairs.delete(id);
  res.json({ ok: true });
});

// ============================================================
// Cross-device credential entry (QR): the screen shows a QR, the
// phone opens the link and types credentials there, and the screen
// polls with its private secret to receive the values. Used for
// the AUTH_TOKEN login form and provider credential prompts.
// The values only cross the network once (phone -> server -> screen
// poll response), stay in memory and are never written to disk.
// ============================================================
function pruneCredentialPairs() {
  const now = Date.now();
  credentialPairs.forEach(function (pair, id) {
    if (!pair || pair.expiresAt <= now) credentialPairs.delete(id);
  });
}

function credentialPairIsLive(id) {
  const pair = credentialPairs.get(String(id || ''));
  if (!pair || pair.expiresAt <= Date.now()) {
    if (pair) credentialPairs.delete(pair.id);
    return false;
  }
  return true;
}

function credentialFieldsHtml(pair) {
  var html = '';
  (pair.fields || []).forEach(function (f) {
    var type = f.type === 'password' ? 'password' : 'text';
    var autocap = f.type === 'password' ? 'off' : 'none';
    var inputId = 'cf_' + f.name;
    html += '<label for="' + escapeHtml(inputId) + '">' + escapeHtml(f.label || f.name) + '<input id="' + escapeHtml(inputId) + '" type="' + escapeHtml(type) + '" autocomplete="' + escapeHtml(autocap) + '" autocapitalize="' + escapeHtml(autocap) + '" spellcheck="false" maxlength="500"' + (f.required ? ' required' : '') + '></label>';
  });
  return html;
}

// Screen-side page for the phone: enter the credentials here.
function credentialLoginPage(pair, req) {
  var done = req.query.done === '1' && pair.status === 'complete';
  var failed = req.query.error === '1';
  var title = pair.label || 'Enter credentials';
  var color = pair.color || '#00d4ff';
  var content = done
    ? '<div class="state ok">Credentials received. You can return to your screen now.</div>'
    : ((failed ? '<div class="state">Sending failed. Try again, or return to your screen.</div>' : '') + '<p>' + (pair.instructions || 'Enter the credentials on your phone. They are sent straight to your screen; nothing is stored on this server.</p>') + credentialFieldsHtml(pair) + '<button class="go" id="credSend" type="button">Send to screen</button>' + '<p class="fine" id="credFine">This pairing expires in about 10 minutes. Only the screen that created this QR receives the values.</p>');
  var fieldIds = (pair.fields || []).map(function (f) { return "'cf_" + f.name + "'"; }).join(',');
  content += '<script>(function(){var id=' + JSON.stringify(pair.id) + ',f=document.getElementById("credFine"),b=document.getElementById("credSend");b.addEventListener("click",function(){var vals={};[' + fieldIds + '].forEach(function(fid){var el=document.getElementById(fid);vals[fid.slice(3)]=el ? el.value.trim():"";});var missing=[' + fieldIds + '].filter(function(fid){var el=document.getElementById(fid);return el && !el.value.trim();});if(missing.length){f.textContent="Fill in all fields.";return;}b.disabled=true;b.textContent="Sending\\u2026";fetch("/api/credential-auth/submit",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:id,values:vals})}).then(function(r){return r.json().then(function(d){if(!r.ok)throw new Error(d.error||"Sending failed");location.search="?done=1";});}).catch(function(e){b.disabled=false;b.textContent="Send to screen";f.textContent=e.message||"Sending failed. Try again.";});});})();</script>';
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
    + '<meta name="theme-color" content="#101014"><meta name="referrer" content="no-referrer">'
    + '<title>' + escapeHtml(title) + ' — Tesla Video Drive</title><style>'
    + '*{box-sizing:border-box}body{margin:0;min-height:100vh;min-height:100dvh;padding:20px;display:grid;place-items:center;background:#101014;color:#f5f5f7;font-family:system-ui,-apple-system,Segoe UI,sans-serif}'
    + 'main{width:min(440px,100%);padding:26px 22px;background:#1a1a22;border:1px solid #34343e;border-radius:20px;box-shadow:0 16px 48px #0008}h1{font-size:23px;margin:0 0 12px;color:' + color + '}p{font-size:16px;line-height:1.55;color:#d0d0d8;margin:12px 0}.go{display:flex;align-items:center;justify-content:center;min-height:54px;margin:22px 0 10px;padding:12px 18px;border:0;border-radius:12px;background:' + color + ';color:#04141c;text-decoration:none;font-weight:700;font-size:17px;width:100%}label{display:block;font-size:13px;color:#9696a3;margin:14px 0 6px}input{width:100%;min-height:52px;padding:0 14px;border-radius:12px;border:1px solid #34343e;background:#101014;color:#f5f5f7;font-size:17px}.fine{font-size:13px;color:#9696a3}.state{padding:14px;border:1px solid #71414b;border-radius:12px;color:#f6c4ca;line-height:1.5}.state.ok{border-color:#316548;color:#a8e8bd}</style></head><body><main>'
    + '<h1>' + escapeHtml(title) + '</h1>' + content
    + '</main></body></html>';
}

// The authenticated screen creates a credential pairing and shows the QR.
app.post('/api/credential-auth/start', express.json({ limit: '4kb' }), async function (req, res) {
  pruneCredentialPairs();
  if (credentialPairs.size >= 100) return res.status(429).json({ error: 'Too many active credential requests. Try again shortly.' });
  let origin;
  try { origin = new URL((isSecureReq(req) ? 'https://' : 'http://') + req.get('host')).origin; }
  catch (e) { return res.status(400).json({ error: 'Invalid request host' }); }
  var id = crypto.randomBytes(24).toString('hex');
  var pollToken = crypto.randomBytes(32).toString('hex');
  var body = req.body || {};
  var fields = body.fields;
  var label = body.label || 'Enter credentials';
  var instructions = body.instructions || 'Enter the credentials on your phone. They are sent straight to your screen; nothing is stored on this server.';
  var color = body.color || '#00d4ff';
  var values = {};
  (fields || []).forEach(function (f) { values[f.name || ''] = ''; });
  var pair = { id: id, pollHash: hashOpaque(pollToken), status: 'pending', expiresAt: Date.now() + MOBILE_AUTH_TTL_MS, fields: fields || [], values: values, label: label, instructions: instructions, color: color };
  credentialPairs.set(id, pair);
  var pairingUrl = origin + '/credential-login/' + id;
  try {
    var qr = await QRCode.toDataURL(pairingUrl, { errorCorrectionLevel: 'M', margin: 2, width: 300, color: { dark: '#111111', light: '#ffffff' } });
    res.set('Cache-Control', 'no-store').json({ id: id, pairingUrl: pairingUrl, qr: qr, pollToken: pollToken, expiresIn: Math.floor(MOBILE_AUTH_TTL_MS / 1000) });
  } catch (e) {
    credentialPairs.delete(id);
    res.status(500).json({ error: 'Could not create a credential QR code' });
  }
});

// The phone opens the QR link and types the credentials.
app.get('/credential-login/:id', function (req, res) {
  var pair = credentialPairs.get(req.params.id);
  if (!pair || pair.expiresAt <= Date.now() || pair.status === 'complete') {
    if (pair) credentialPairs.delete(pair.id);
    return res.status(410).type('html').send(oauthMessagePage('Pairing expired', 'Start a new QR code from the screen.'));
  }
  res.set('Cache-Control', 'no-store').set('Referrer-Policy', 'no-referrer').type('html').send(credentialLoginPage(pair, req));
});

// The phone submits the credentials; they are handed to the screen poll only.
app.post('/api/credential-auth/submit', express.json({ limit: '4kb' }), function (req, res) {
  pruneCredentialPairs();
  var body = req.body || {};
  var pair = credentialPairs.get(String(body.id || ''));
  if (!pair || pair.expiresAt <= Date.now()) return res.status(410).json({ error: 'This pairing expired. Start a new QR code on the screen.' });
  if (pair.status === 'complete') return res.json({ ok: true });
  var vals = body.values || {};
  var missing = [];
  (pair.fields || []).forEach(function (f) {
    var v = String(vals[f.name] || '').trim();
    if (f.required && !v) missing.push(f.name || f.label);
    pair.values[f.name || ''] = v;
  });
  if (missing.length) return res.status(400).json({ error: 'Fill in: ' + missing.join(', ') });
  pair.status = 'complete';
  pair.expiresAt = Date.now() + 2 * 60 * 1000; // collect window closes 2 min after submit
  res.set('Cache-Control', 'no-store').json({ ok: true });
});

// The screen polls for the submitted credentials with its private secret.
app.get('/api/credential-auth/status', function (req, res) {
  var id = String(req.query.id || '');
  var pair = credentialPairs.get(id);
  var auth = String(req.headers.authorization || '');
  var pollToken = /^Bearer\s+(.+)$/i.exec(auth);
  if (!pair || pair.expiresAt <= Date.now()) return res.status(410).json({ error: 'Credential request expired' });
  if (!pollToken || !safeEqual(pair.pollHash, hashOpaque(pollToken[1]))) return res.status(401).json({ error: 'Invalid credential request' });
  res.set('Cache-Control', 'no-store');
  if (pair.status !== 'complete') return res.json({ status: 'pending' });
  var out = { status: 'complete', values: pair.values };
  credentialPairs.delete(id); // one-time delivery
  res.json(out);
});

// Either side can cancel a pending credential pairing.
app.post('/api/credential-auth/cancel', function (req, res) {
  var id = String(req.query.id || '');
  var pair = credentialPairs.get(id);
  var auth = String(req.headers.authorization || '');
  var pollToken = /^Bearer\s+(.+)$/i.exec(auth);
  if (!pair || !pollToken || !safeEqual(pair.pollHash, hashOpaque(pollToken[1]))) return res.json({ ok: true });
  credentialPairs.delete(id);
  res.json({ ok: true });
});

app.post('/api/twitch/logout', function (req, res) {
  if (req.userId) dbStore().deleteTwitchAccount(req.userId);
  clearTwitchCookie(res, req);
  res.json({ ok: true });
});

app.get('/api/twitch/account', async function (req, res) {
  const configured = !!(TWITCH_CLIENT_ID && TWITCH_CLIENT_SECRET);
  const token = twitchTokenFromReq(req);
  if (!TWITCH_CLIENT_ID || !token) return res.json({ configured: configured, loggedIn: false });
  try {
    const body = await twitchHelix('users', null, token);
    const u = body.data && body.data[0];
    if (!u) {
      if (req.userId) dbStore().deleteTwitchAccount(req.userId);
      clearTwitchCookie(res, req);
      return res.json({ configured: configured, loggedIn: false, expired: true });
    }
    res.json({
      configured: configured,
      loggedIn: true,
      user: { id: u.id || '', login: u.login || '', displayName: u.display_name || u.login || '', profileImageUrl: u.profile_image_url || '' },
    });
  } catch (e) {
    if (e.httpStatus === 401) {
      if (req.userId) dbStore().deleteTwitchAccount(req.userId);
      clearTwitchCookie(res, req);
      return res.json({ configured: configured, loggedIn: false, expired: true });
    }
    if (e.httpStatus === 500) return res.json({ configured: false, loggedIn: false });
    res.json({ configured: configured, loggedIn: true, user: null, warning: 'Twitch profile lookup failed' });
  }
});

app.get('/api/twitch/follows', async function (req, res) {
  const token = twitchTokenFromReq(req);
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  if (!TWITCH_CLIENT_ID) return res.status(500).json({ error: 'Twitch client ID not configured' });
  try {
    const data = await fetchTwitchFollowedLogins(token);
    res.json({ ok: true, channels: data.logins, total: data.total });
  } catch (e) {
    if (e.httpStatus === 401) return res.status(401).json({ error: 'Twitch login expired \u2014 log in again' });
    sendTwitchError(res, e);
  }
});

app.get('/api/twitch/following', async function (req, res) {
  const token = twitchTokenFromReq(req);
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  if (!TWITCH_CLIENT_ID) return res.status(500).json({ error: 'Twitch client ID not configured' });
  try {
    const followed = await fetchTwitchFollowedLogins(token);
    const results = await Promise.all([
      twitchUsersByLogin(followed.logins, token),
      twitchLiveStreamsForLogins(followed.logins, token),
    ]);
    const users = results[0], streams = results[1];
    const channels = followed.logins.map(function (login) {
      return twitchChannelRecord(login, users.get(login), streams.get(login));
    }).filter(Boolean);
    channels.sort(function (a, b) {
      if (a.live !== b.live) return a.live ? -1 : 1;
      if (a.live && b.viewers !== a.viewers) return b.viewers - a.viewers;
      return a.login.localeCompare(b.login);
    });
    res.json({
      ok: true,
      channels: channels,
      total: followed.total || channels.length,
      liveCount: channels.filter(function (c) { return c.live; }).length,
    });
  } catch (e) {
    if (e.httpStatus === 401) return res.status(401).json({ error: 'Twitch login expired \u2014 log in again' });
    sendTwitchError(res, e);
  }
});

// ============================================================
// IPTV: Xtream-compatible provider catalog, EPG and playback grants
// Provider credentials and full stream URLs stay on the server.
// ============================================================
// ---------- IPTV settings store (web app configuration) ----------
// Per signed-in user, persisted in SQLite. `iptvSettingsFile` is only read
// once for a one-time migration of the old global JSON store.
const iptvStores = new Map(); // userId -> sanitized settings (in-memory cache)

function iptvDefaultStore() {
  return { version: 1, provider: null, epgUrlTemplate: '', publicPlaylistUrl: '', updatedAt: null };
}

function iptvHasControlChars(value) {
  const s = String(value || '');
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function iptvBadRequest(message) {
  const err = new Error(message);
  err.httpStatus = 400;
  return err;
}

// Validates and normalizes a URL typed into IPTV settings. Provider, stream,
// public playlist and guide URLs must be public http(s) endpoints (no
// localhost/private hosts, no embedded credentials) to avoid SSRF.
function iptvCleanSettingUrl(raw, label) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s.length > 2048) throw iptvBadRequest(label + ' is too long');
  if (iptvHasControlChars(s)) throw iptvBadRequest(label + ' contains invalid characters');
  if (!isSafeRemoteUrl(s, { maxLength: 2048 })) {
    throw iptvBadRequest(label + ' must be a public http(s) URL without embedded credentials');
  }
  return s;
}

function iptvSanitizeProvider(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  try {
    const baseUrl = iptvCleanSettingUrl(raw.baseUrl, 'Provider URL');
    const streamBaseUrl = iptvCleanSettingUrl(raw.streamBaseUrl, 'Stream base URL');
    const username = String(raw.username == null ? '' : raw.username).trim();
    const password = typeof raw.password === 'string' ? raw.password : '';
    if (!baseUrl || !username || !password) return null;
    if (username.length > 200 || iptvHasControlChars(username)) return null;
    if (password.length > 500 || iptvHasControlChars(password)) return null;
    return { baseUrl: baseUrl, streamBaseUrl: streamBaseUrl, username: username, password: password };
  } catch (e) {
    return null;
  }
}

function iptvSanitizeStore(raw) {
  const out = iptvDefaultStore();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  out.provider = iptvSanitizeProvider(raw.provider);
  try { out.epgUrlTemplate = iptvCleanSettingUrl(raw.epgUrlTemplate, 'EPG guide URL template'); } catch (e) { out.epgUrlTemplate = ''; }
  try { out.publicPlaylistUrl = iptvCleanSettingUrl(raw.publicPlaylistUrl, 'Public playlist URL'); } catch (e) { out.publicPlaylistUrl = ''; }
  out.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt.slice(0, 40) : null;
  return out;
}

function iptvMigrateLegacyStore() {
  const store = dbStore();
  if (store.metaGet('legacy_iptv_settings_migrated') === '1') return;
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(iptvSettingsFile, 'utf8')); } catch (e) { /* first boot */ }
  store.metaSet('legacy_iptv_settings_migrated', '1');
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
  try {
    const owner = legacyOwnerUser();
    if (owner && !store.getIptvSettings(owner.id)) store.setIptvSettings(owner.id, iptvSanitizeStore(parsed));
  } catch (e) { console.error('Failed to migrate legacy IPTV settings:', e.message); }
}

// One-time migration of legacy IPTV_* environment settings for the first
// user to load IPTV; later users start from an empty store.
function iptvSeedFromEnv(userId) {
  const store = dbStore();
  if (store.metaGet('iptv_env_seeded') === '1') return iptvDefaultStore();
  store.metaSet('iptv_env_seeded', '1');
  const seeded = iptvSanitizeStore(IPTV_ENV_SEED);
  if (seeded.provider || seeded.epgUrlTemplate || seeded.publicPlaylistUrl) {
    seeded.updatedAt = new Date().toISOString();
    try { store.setIptvSettings(userId, seeded); } catch (e) { console.error('Failed to migrate IPTV environment settings:', e.message); }
    return seeded;
  }
  return iptvDefaultStore();
}

function iptvWriteStore(userId, store) {
  const uid = String(userId || '');
  dbStore().setIptvSettings(uid, store);
  iptvStores.set(uid, store);
}

function iptvLoadStore(userId) {
  const uid = String(userId || '');
  if (!uid) return iptvDefaultStore();
  if (iptvStores.has(uid)) return iptvStores.get(uid);
  iptvMigrateLegacyStore();
  const store = dbStore();
  let saved = store.getIptvSettings(uid);
  if (!saved) saved = iptvSeedFromEnv(uid);
  const sanitized = iptvSanitizeStore(saved);
  iptvStores.set(uid, sanitized);
  return sanitized;
}

function iptvEffectiveConfig(store, userId) {
  const p = store && store.provider;
  if (!p || !p.baseUrl || !p.username || !p.password) return null;
  try {
    const api = new URL(p.baseUrl);
    if ((api.protocol !== 'http:' && api.protocol !== 'https:') || api.username || api.password) return null;
    api.search = ''; api.hash = '';
    const apiRoot = api.href.replace(/\/+$/, '');
    const apiUrl = /\/player_api\.php$/i.test(apiRoot) ? apiRoot : apiRoot + '/player_api.php';
    const defaultStreamRoot = /\/player_api\.php$/i.test(apiRoot) ? apiRoot.replace(/\/player_api\.php$/i, '') : apiRoot;
    const stream = new URL(p.streamBaseUrl || defaultStreamRoot);
    if ((stream.protocol !== 'http:' && stream.protocol !== 'https:') || stream.username || stream.password) return null;
    stream.search = ''; stream.hash = '';
    return { userId: String(userId || ''), apiUrl: apiUrl, streamBase: stream.href.replace(/\/+$/, ''), streamOrigin: stream.origin, username: p.username, password: p.password };
  } catch (e) { return null; }
}

function iptvConfig(userId) {
  return iptvEffectiveConfig(iptvLoadStore(userId), userId);
}

function iptvEpgUrlTemplate(userId) {
  return iptvLoadStore(userId).epgUrlTemplate || IPTV_DEFAULT_EPG_URL_TEMPLATE;
}

function iptvPublicPlaylistUrl(userId) {
  return iptvLoadStore(userId).publicPlaylistUrl || IPTV_DEFAULT_PUBLIC_PLAYLIST_URL;
}

function iptvEmptyPublicCache() {
  return { expiresAt: 0, failedUntil: 0, pending: null, channels: [], byId: new Map(), categories: [] };
}

function iptvClearCaches(userId) {
  const uid = String(userId || '');
  const prefix = uid + ':';
  Array.from(iptvSearchCatalogCache.keys()).forEach(function (k) { if (k.indexOf(prefix) === 0) iptvSearchCatalogCache.delete(k); });
  Array.from(iptvSearchCatalogPending.keys()).forEach(function (k) { if (k.indexOf(prefix) === 0) iptvSearchCatalogPending.delete(k); });
  Array.from(iptvEpgCache.keys()).forEach(function (k) { if (k.indexOf(prefix) === 0) iptvEpgCache.delete(k); });
  Array.from(iptvXmltvCache.keys()).forEach(function (k) { if (k.indexOf(prefix) === 0) iptvXmltvCache.delete(k); });
  iptvPublicCaches.delete(uid);
}

function iptvSettingsPublic(userId) {
  const store = iptvLoadStore(userId);
  const p = store.provider;
  const configured = !!iptvEffectiveConfig(store);
  return {
    configured: configured,
    source: configured ? 'app' : 'none',
    baseUrl: p ? p.baseUrl : '',
    streamBaseUrl: p ? p.streamBaseUrl : '',
    username: p ? p.username : '',
    hasPassword: !!(p && p.password),
    epgUrlTemplate: store.epgUrlTemplate || IPTV_DEFAULT_EPG_URL_TEMPLATE,
    epgUrlTemplateDefault: IPTV_DEFAULT_EPG_URL_TEMPLATE,
    epgUrlTemplateCustom: !!store.epgUrlTemplate,
    publicPlaylistUrl: store.publicPlaylistUrl || IPTV_DEFAULT_PUBLIC_PLAYLIST_URL,
    publicPlaylistUrlDefault: IPTV_DEFAULT_PUBLIC_PLAYLIST_URL,
    publicPlaylistUrlCustom: !!store.publicPlaylistUrl,
    updatedAt: store.updatedAt || null,
  };
}

function iptvReady(req, res) {
  const cfg = iptvConfig(req && req.userId);
  if (!cfg) {
    res.status(503).json({ error: 'Xtream IPTV is not configured. Add your provider in IPTV settings.' });
    return null;
  }
  return cfg;
}

async function iptvApi(cfg, action, params) {
  const url = new URL(cfg.apiUrl);
  url.searchParams.set('username', cfg.username);
  url.searchParams.set('password', cfg.password);
  if (action) url.searchParams.set('action', action);
  Object.keys(params || {}).forEach(function (key) {
    if (params[key] != null && params[key] !== '') url.searchParams.set(key, String(params[key]));
  });
  let response;
  try {
    response = await fetch(url.toString(), { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    const err = new Error('Could not reach the configured IPTV provider');
    err.httpStatus = 502;
    throw err;
  }
  const data = await response.json().catch(function () { return null; });
  if (!response.ok || data == null || (data && data.user_info && String(data.user_info.auth) === '0') || (data && data.error)) {
    const err = new Error('The IPTV provider rejected the request or returned invalid data');
    err.httpStatus = response.status === 401 || response.status === 403 ? 502 : 502;
    throw err;
  }
  return data;
}

function iptvType(value) {
  return value === 'live' || value === 'vod' || value === 'series' ? value : '';
}

function iptvId(value) {
  return /^\d{1,20}$/.test(String(value || '')) ? String(value) : '';
}

function iptvCategoryAction(type) {
  return type === 'live' ? 'get_live_categories' : (type === 'vod' ? 'get_vod_categories' : 'get_series_categories');
}

function iptvListAction(type) {
  return type === 'live' ? 'get_live_streams' : (type === 'vod' ? 'get_vod_streams' : 'get_series');
}

// Xtream panels report durations as "HH:MM:SS", "MM:SS" or plain seconds.
function iptvParseDuration(value) {
  const raw = String(value == null ? '' : value).trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) {
    const n = parseInt(raw, 10);
    return n > 0 && n <= 24 * 60 * 60 ? n : null;
  }
  const parts = raw.split(':');
  if (parts.length > 3) return null;
  let seconds = 0;
  for (let i = 0; i < parts.length; i++) {
    const p = parseInt(parts[i], 10);
    if (!isFinite(p) || p < 0 || (i > 0 && p > 59) || (i === 0 && parts.length < 3 && p > 59)) return null;
    seconds = seconds * 60 + p;
  }
  return seconds > 0 && seconds <= 24 * 60 * 60 ? seconds : null;
}

function iptvListItem(type, item) {
  if (!item || typeof item !== 'object') return null;
  const id = iptvId(type === 'series' ? item.series_id : item.stream_id);
  if (!id) return null;
  const info = item.stream_info || item.info || {};
  return {
    id: id,
    type: type,
    name: String(item.name || item.title || 'Untitled').slice(0, 240),
    categoryId: iptvId(item.category_id) || '',
    logo: String(item.stream_icon || item.cover || item.cover_big || '').slice(0, 1000),
    extension: /^[a-z0-9]{2,8}$/i.test(String(item.container_extension || '')) ? String(item.container_extension).toLowerCase() : 'mp4',
    epgId: String(item.epg_channel_id || '').slice(0, 200),
    plot: String(info.plot || item.plot || '').slice(0, 2000),
    rating: String(info.rating || item.rating || '').slice(0, 20),
    year: String(info.releaseDate || info.year || item.year || '').slice(0, 12),
    duration: type === 'live' ? null : (iptvParseDuration(info.duration) || iptvParseDuration(item.duration)),
  };
}

// ---------- Public channel catalog (iptv-org) ----------
// Fallback catalog for when no Xtream provider is configured or its
// subscription has expired: the free iptv-org playlist of publicly
// accessible live channels. The playlist is downloaded server-side, parsed
// once and cached for hours. Clients only ever reference channels by opaque
// sha1 ids and receive short-lived playback tokens, so no user-supplied URL
// reaches ffmpeg. Entries pointing at private/loopback networks or non-HTTP
// protocols are dropped, and a channel's declared HTTP headers (user agent /
// referrer) are replayed by ffmpeg for streams that require them.
const IPTV_PUBLIC_TTL_MS = 6 * 60 * 60 * 1000;
const IPTV_PUBLIC_ERROR_MS = 10 * 60 * 1000;
const IPTV_PUBLIC_MAX_CHANNELS = 20000;
const iptvPublicCaches = new Map(); // userId -> { expiresAt, failedUntil, pending, channels, byId, categories }

function iptvPublicCacheFor(userId) {
  const uid = String(userId || '');
  let entry = iptvPublicCaches.get(uid);
  if (!entry) {
    entry = iptvEmptyPublicCache();
    iptvPublicCaches.set(uid, entry);
    while (iptvPublicCaches.size > 32) iptvPublicCaches.delete(iptvPublicCaches.keys().next().value);
  }
  return entry;
}

function iptvPublicRequested(req) {
  return String((req.query && req.query.source) || '') === 'public';
}

function iptvPublicHeaderValue(value, maxLen) {
  // Header values are external input: strip anything that could inject
  // additional headers (CRLF) before ffmpeg replays them.
  // eslint-disable-next-line no-control-regex -- strip control characters on purpose
  return String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

function iptvPublicHostBlocked(host) {
  host = String(host || '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.slice(-10) === '.localhost') return true;
  let h = host.replace(/^\[|\]$/g, '');
  if (/^::ffff:/.test(h)) h = h.slice(7).replace(/^\[|\]$/g, '');
  const parts = h.indexOf(':') < 0 ? h.split('.') : null;
  if (parts && parts.length === 4 && parts.every(function (part) { return /^\d{1,3}$/.test(part) && Number(part) <= 255; })) {
    const a = Number(parts[0]), b = Number(parts[1]);
    // Loopback, this-network, RFC1918, link-local, multicast/reserved.
    return a === 0 || a === 127 || a === 10
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 169 && b === 254)
      || a >= 224;
  }
  if (h.indexOf(':') >= 0) {
    // IPv6 literals: unspecified/loopback, unique-local (fc00::/7), link-local (fe80::/10).
    return h === '::' || h === '::1' || /^f[cd]/.test(h) || /^fe[89ab]/.test(h);
  }
  return false;
}

function iptvPublicStreamUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch (e) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (iptvPublicHostBlocked(u.hostname)) return null;
  return u;
}

// "#EXTINF:-1 attr="v",Title" — find the comma that ends the attribute block
// (attribute values are quoted and may themselves contain commas).
function iptvPublicParseExtinf(line) {
  const body = line.slice(line.indexOf(':') + 1);
  let inQuote = false;
  let comma = -1;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charAt(i);
    if (ch === '"') inQuote = !inQuote;
    else if (ch === ',' && !inQuote) { comma = i; break; }
  }
  if (comma < 0) return null;
  const attrs = body.slice(0, comma);
  // Linear attribute lookup — no dynamic RegExp, so a hostile playlist cannot
  // influence pattern compilation, and parsing stays O(n) per attribute.
  function pick(name) {
    const needle = name + '="';
    let from = 0;
    for (;;) {
      const at = attrs.indexOf(needle, from);
      if (at < 0) return '';
      const before = at === 0 ? ' ' : attrs.charAt(at - 1);
      if (before === ' ' || before === ',') {
        const valueStart = at + needle.length;
        const end = attrs.indexOf('"', valueStart);
        return end < 0 ? '' : attrs.slice(valueStart, end);
      }
      from = at + 1;
    }
  }
  return {
    title: body.slice(comma + 1).trim(),
    tvgId: pick('tvg-id'),
    logo: pick('tvg-logo'),
    groups: pick('group-title'),
    userAgent: pick('http-user-agent'),
    referrer: pick('http-referrer'),
  };
}

function iptvPublicParsePlaylist(text) {
  const lines = String(text || '').split(/\r?\n/);
  const byId = new Map();
  const channels = [];
  const catCounts = new Map();
  let entry = null;
  for (let i = 0; i < lines.length; i++) {
    if (channels.length >= IPTV_PUBLIC_MAX_CHANNELS) break;
    const line = lines[i].trim();
    if (!line) continue;
    if (line.charCodeAt(0) === 0x23) { // '#'
      if (/^#EXTINF:/i.test(line)) {
        entry = iptvPublicParseExtinf(line);
      } else if (entry && /^#EXTVLCOPT:/i.test(line)) {
        const opt = line.slice(11).trim();
        const eq = opt.indexOf('=');
        if (eq > 0) {
          const key = opt.slice(0, eq).trim().toLowerCase();
          const val = opt.slice(eq + 1).trim();
          if (key === 'http-user-agent' && !entry.userAgent) entry.userAgent = val;
          else if (key === 'http-referrer' && !entry.referrer) entry.referrer = val;
        }
      }
      continue;
    }
    if (!entry) continue;
    const current = entry;
    entry = null;
    const url = iptvPublicStreamUrl(line);
    if (!url) continue;
    const urlText = url.href;
    let id;
    try { id = crypto.createHash('sha1').update(urlText).digest('hex').slice(0, 12); } catch (e) { continue; }
    if (byId.has(id)) continue;
    const groups = String(current.groups || '').split(';').map(function (g) { return g.trim(); }).filter(Boolean);
    if (!groups.length) groups.push('Other');
    const item = {
      id: id,
      type: 'live',
      name: String(current.title || '').trim().slice(0, 240) || 'Channel',
      categoryId: groups[0],
      groups: groups,
      logo: /^https?:\/\//i.test(String(current.logo || '')) ? String(current.logo).trim().slice(0, 1000) : '',
      epgId: String(current.tvgId || '').slice(0, 200),
      extension: 'm3u8',
      url: urlText,
      userAgent: iptvPublicHeaderValue(current.userAgent, 300),
      referrer: iptvPublicHeaderValue(current.referrer, 500),
    };
    channels.push(item);
    byId.set(id, item);
    groups.forEach(function (g) { catCounts.set(g, (catCounts.get(g) || 0) + 1); });
  }
  const categories = Array.from(catCounts.keys()).sort(function (a, b) { return a.toLowerCase().localeCompare(b.toLowerCase()); })
    .map(function (name) { return { id: name, name: name, count: catCounts.get(name) }; });
  return { channels: channels, byId: byId, categories: categories };
}

async function iptvPublicFetchOnce(userId) {
  const response = await fetch(iptvPublicPlaylistUrl(userId), {
    headers: { 'User-Agent': 'tesla-video-drive (+https://github.com/mooangus/tesla-video-drive)' },
    signal: AbortSignal.timeout(45000),
  });
  if (!response.ok) throw new Error('Public playlist returned HTTP ' + response.status);
  const text = await response.text();
  if (!text || text.length < 64 || text.indexOf('#EXTINF') < 0) throw new Error('Public playlist is not a valid M3U list');
  const parsed = iptvPublicParsePlaylist(text);
  if (!parsed.channels.length) throw new Error('Public playlist contained no playable channels');
  return parsed;
}

// Single-flight cached accessor: concurrent requests share one fetch, a
// stale catalog keeps serving for a grace period when a refresh fails, and a
// cold cache that cannot be filled is negative-cached briefly. Cached per
// user because the public playlist URL is a per-user setting.
async function iptvPublicCatalog(userId) {
  const uid = String(userId || '');
  const cache = iptvPublicCacheFor(uid);
  if (cache.pending) {
    try { await cache.pending; } catch (e) { /* handled below via cache state */ }
  }
  if (cache.expiresAt > Date.now()) return cache;
  if (cache.failedUntil > Date.now()) throw new Error('The public channel list is temporarily unavailable; try again in a few minutes');
  if (cache.pending) return cache.pending;
  const pending = iptvPublicFetchOnce(uid).then(function (parsed) {
    const fresh = { expiresAt: Date.now() + IPTV_PUBLIC_TTL_MS, failedUntil: 0, pending: null, channels: parsed.channels, byId: parsed.byId, categories: parsed.categories };
    iptvPublicCaches.set(uid, fresh);
    return fresh;
  }, function (e) {
    const previous = iptvPublicCacheFor(uid);
    const stale = {
      expiresAt: previous.channels.length ? Date.now() + IPTV_PUBLIC_ERROR_MS : 0,
      failedUntil: previous.channels.length ? 0 : Date.now() + IPTV_PUBLIC_ERROR_MS,
      pending: null,
      channels: previous.channels,
      byId: previous.byId,
      categories: previous.categories,
    };
    iptvPublicCaches.set(uid, stale);
    throw e;
  });
  iptvPublicCaches.set(uid, Object.assign({}, iptvPublicCacheFor(uid), { pending: pending }));
  return pending;
}

// Client-facing shape matches the Xtream live item (minus internals: the
// direct stream URL and its required HTTP headers never leave the server).
function iptvPublicListItem(item) {
  return { id: item.id, type: 'live', name: item.name, categoryId: item.categoryId, logo: item.logo, extension: item.extension, epgId: item.epgId };
}

function iptvValidateSettingsInput(body, existing) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const baseUrl = iptvCleanSettingUrl(b.baseUrl, 'Provider URL');
  const streamBaseUrl = iptvCleanSettingUrl(b.streamBaseUrl, 'Stream base URL');
  const username = String(b.username == null ? '' : b.username).trim();
  let password = typeof b.password === 'string' ? b.password : '';
  if (!baseUrl) throw iptvBadRequest('Provider URL is required');
  if (!username) throw iptvBadRequest('Username is required');
  if (username.length > 200 || iptvHasControlChars(username)) throw iptvBadRequest('Username is invalid or too long');
  if (!password && existing && existing.provider && existing.provider.password) password = existing.provider.password;
  if (!password) throw iptvBadRequest('Password is required');
  if (password.length > 500 || iptvHasControlChars(password)) throw iptvBadRequest('Password is invalid or too long');
  const epgInput = b.epgUrlTemplate === undefined
    ? (existing ? existing.epgUrlTemplate : '')
    : b.epgUrlTemplate;
  const publicInput = b.publicPlaylistUrl === undefined
    ? (existing ? existing.publicPlaylistUrl : '')
    : b.publicPlaylistUrl;
  const epgUrlTemplate = iptvCleanSettingUrl(epgInput, 'EPG guide URL template');
  const publicPlaylistUrl = iptvCleanSettingUrl(publicInput, 'Public playlist URL');
  return {
    version: 1,
    provider: { baseUrl: baseUrl, streamBaseUrl: streamBaseUrl, username: username, password: password },
    epgUrlTemplate: epgUrlTemplate,
    publicPlaylistUrl: publicPlaylistUrl,
    updatedAt: new Date().toISOString(),
  };
}

app.get('/api/iptv/settings', function (req, res) {
  res.set('Cache-Control', 'no-store').json({ settings: iptvSettingsPublic(req.userId) });
});

app.put('/api/iptv/settings', express.json({ limit: '16kb' }), function (req, res) {
  let store;
  try {
    store = iptvValidateSettingsInput(req.body, iptvLoadStore(req.userId));
  } catch (e) {
    return res.status(e.httpStatus || 400).json({ error: e.message || 'Invalid IPTV settings' });
  }
  try {
    iptvWriteStore(req.userId, store);
  } catch (e) {
    console.error('Failed to save IPTV settings:', e.message);
    return res.status(500).json({ error: 'Could not save IPTV settings on the server' });
  }
  iptvClearCaches(req.userId);
  res.set('Cache-Control', 'no-store').json({ ok: true, settings: iptvSettingsPublic(req.userId) });
});

app.delete('/api/iptv/settings', function (req, res) {
  const store = iptvDefaultStore();
  store.updatedAt = new Date().toISOString();
  try {
    iptvWriteStore(req.userId, store);
  } catch (e) {
    console.error('Failed to clear IPTV settings:', e.message);
    return res.status(500).json({ error: 'Could not clear IPTV settings on the server' });
  }
  iptvClearCaches(req.userId);
  res.set('Cache-Control', 'no-store').json({ ok: true, settings: iptvSettingsPublic(req.userId) });
});

app.get('/api/iptv/account', async function (req, res) {
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  try {
    const data = await iptvApi(cfg, '', {});
    const user = data.user_info || {};
    if (user.auth === 0) return res.status(502).json({ error: 'IPTV provider credentials were rejected' });
    res.json({
      configured: true,
      connected: true,
      username: String(user.username || cfg.username).slice(0, 80),
      status: String(user.status || '').slice(0, 40),
      expiresAt: user.exp_date ? Number(user.exp_date) * 1000 : null,
      maxConnections: parseInt(user.max_connections, 10) || null,
      allowedOutputFormats: Array.isArray(user.allowed_output_formats) ? user.allowed_output_formats.slice(0, 10) : [],
    });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'IPTV provider check failed' });
  }
});

app.get('/api/iptv/categories', async function (req, res) {
  if (iptvPublicRequested(req)) {
    let catalog;
    try { catalog = await iptvPublicCatalog(req.userId); } catch (e) {
      return res.status(502).json({ error: e.message || 'Could not load the public channel list' });
    }
    return res.set('Cache-Control', 'private, max-age=300').json({ type: 'live', categories: catalog.categories });
  }
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const type = iptvType(String(req.query.type || 'live'));
  if (!type) return res.status(400).json({ error: 'type must be live, vod or series' });
  try {
    const data = await iptvApi(cfg, iptvCategoryAction(type), {});
    const categories = (Array.isArray(data) ? data : []).map(function (item) {
      const id = iptvId(item && item.category_id);
      if (!id) return null;
      return { id: id, name: String(item.category_name || 'Other').slice(0, 120), parentId: iptvId(item.parent_id) || '' };
    }).filter(Boolean);
    res.set('Cache-Control', 'private, max-age=60').json({ type: type, categories: categories });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load IPTV categories' });
  }
});

app.get('/api/iptv/list', async function (req, res) {
  if (iptvPublicRequested(req)) {
    let catalog;
    try { catalog = await iptvPublicCatalog(req.userId); } catch (e) {
      return res.status(502).json({ error: e.message || 'Could not load the public channel list' });
    }
    const categoryId = String(req.query.category_id || '').slice(0, 120);
    const q = String(req.query.q || '').trim().slice(0, 120).toLowerCase();
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const limit = Math.max(1, Math.min(250, parseInt(req.query.limit, 10) || 60));
    let items = catalog.channels;
    if (categoryId) items = items.filter(function (ch) { return ch.groups.indexOf(categoryId) >= 0; });
    if (q) items = items.filter(function (ch) { return ch.name.toLowerCase().indexOf(q) >= 0; });
    const total = items.length;
    return res.set('Cache-Control', 'private, max-age=60').json({
      type: 'live',
      items: items.slice(offset, offset + limit).map(iptvPublicListItem),
      offset: offset,
      total: total,
      hasMore: offset + limit < total,
    });
  }
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const type = iptvType(String(req.query.type || ''));
  if (!type) return res.status(400).json({ error: 'type must be live, vod or series' });
  const categoryId = String(req.query.category_id || '');
  if (categoryId && !iptvId(categoryId)) return res.status(400).json({ error: 'Invalid category_id' });
  const q = String(req.query.q || '').trim().slice(0, 120).toLowerCase();
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const limit = Math.max(1, Math.min(250, parseInt(req.query.limit, 10) || 60));
  try {
    const data = await iptvApi(cfg, iptvListAction(type), categoryId ? { category_id: categoryId } : {});
    let items = (Array.isArray(data) ? data : []).map(function (item) { return iptvListItem(type, item); }).filter(Boolean);
    if (q) items = items.filter(function (item) { return item.name.toLowerCase().indexOf(q) >= 0; });
    const total = items.length;
    res.set('Cache-Control', 'private, max-age=30').json({ type: type, items: items.slice(offset, offset + limit), offset: offset, total: total, hasMore: offset + limit < total });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load IPTV list' });
  }
});

function iptvSearchCatalog(cfg, type) {
  const key = (cfg && cfg.userId ? cfg.userId : '') + ':' + type;
  const cached = iptvSearchCatalogCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.items);
  const pending = iptvSearchCatalogPending.get(key);
  if (pending) return pending;
  const request = iptvApi(cfg, iptvListAction(type), {}).then(function (data) {
    const items = (Array.isArray(data) ? data : []).map(function (item) { return iptvListItem(type, item); }).filter(Boolean);
    iptvSearchCatalogCache.set(key, { items: items, expiresAt: Date.now() + 60 * 1000 });
    return items;
  });
  iptvSearchCatalogPending.set(key, request);
  request.then(function () { if (iptvSearchCatalogPending.get(key) === request) iptvSearchCatalogPending.delete(key); }, function () { if (iptvSearchCatalogPending.get(key) === request) iptvSearchCatalogPending.delete(key); });
  return request;
}

app.get('/api/iptv/search', async function (req, res) {
  if (iptvPublicRequested(req)) {
    let catalog;
    try { catalog = await iptvPublicCatalog(req.userId); } catch (e) {
      return res.status(502).json({ error: e.message || 'Could not load the public channel list' });
    }
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 120);
    if (q.length < 2) return res.status(400).json({ error: 'Enter at least 2 characters to search' });
    const matching = catalog.channels.filter(function (ch) { return ch.name.toLowerCase().indexOf(q) >= 0; })
      .sort(function (a, b) {
        const aStarts = a.name.toLowerCase().indexOf(q) === 0 ? 0 : 1;
        const bStarts = b.name.toLowerCase().indexOf(q) === 0 ? 0 : 1;
        return aStarts - bStarts || a.name.localeCompare(b.name);
      })
      .slice(0, 40).map(iptvPublicListItem);
    return res.set('Cache-Control', 'private, max-age=30').json({ query: q, groups: { live: matching }, total: matching.length, partial: false });
  }
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 120);
  if (q.length < 2) return res.status(400).json({ error: 'Enter at least 2 characters to search all IPTV sections' });
  const types = ['live', 'vod', 'series'];
  const settled = await Promise.all(types.map(function (type) {
    return iptvSearchCatalog(cfg, type).then(function (items) { return { type: type, items: items, error: '' }; }, function () { return { type: type, items: [], error: type }; });
  }));
  const groups = {};
  let errors = [];
  settled.forEach(function (result) {
    if (result.error) errors.push(result.error);
    const matching = result.items.filter(function (item) { return item.name.toLowerCase().indexOf(q) >= 0; });
    matching.sort(function (a, b) {
      const aStarts = a.name.toLowerCase().indexOf(q) === 0 ? 0 : 1;
      const bStarts = b.name.toLowerCase().indexOf(q) === 0 ? 0 : 1;
      return aStarts - bStarts || a.name.localeCompare(b.name);
    });
    groups[result.type] = matching.slice(0, 40);
  });
  const total = Object.keys(groups).reduce(function (n, type) { return n + groups[type].length; }, 0);
  if (errors.length === types.length) return res.status(502).json({ error: 'The IPTV provider search failed for all sections' });
  res.set('Cache-Control', 'private, max-age=15').json({ query: q, groups: groups, total: total, partial: errors.length > 0 });
});

// Resolve one channel/movie/series by opaque id for deep links (hub top
// shelves, phone remote). Stream URLs and headers never leave the server.
app.get('/api/iptv/channel', async function (req, res) {
  const type = iptvType(String(req.query.type || 'live'));
  if (!type) return res.status(400).json({ error: 'type must be live, vod or series' });
  if (iptvPublicRequested(req)) {
    let catalog;
    try { catalog = await iptvPublicCatalog(req.userId); } catch (e) {
      return res.status(502).json({ error: e.message || 'Could not load the public channel list' });
    }
    const id = String(req.query.id || '');
    if (!/^[0-9a-f]{12}$/.test(id)) return res.status(400).json({ error: 'Invalid channel id' });
    const item = catalog.byId.get(id);
    if (!item) return res.status(404).json({ error: 'That channel is no longer in the public list \u2014 refresh and pick it again' });
    return res.set('Cache-Control', 'private, max-age=60').json({ item: iptvPublicListItem(item) });
  }
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const id = iptvId(String(req.query.id || ''));
  if (!id) return res.status(400).json({ error: 'Invalid channel id' });
  try {
    const items = await iptvSearchCatalog(cfg, type);
    const item = items.find(function (x) { return x.id === id; });
    if (!item) return res.status(404).json({ error: 'Channel not found' });
    res.set('Cache-Control', 'private, max-age=60').json({ item: item });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load channel' });
  }
});

app.get('/api/iptv/series/:id', async function (req, res) {
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const id = iptvId(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid series id' });
  try {
    const data = await iptvApi(cfg, 'get_series_info', { series_id: id });
    const info = data.info || {};
    const episodes = [];
    const seasonMap = data.episodes || {};
    Object.keys(seasonMap).sort(function (a, b) { return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0); }).forEach(function (season) {
      (Array.isArray(seasonMap[season]) ? seasonMap[season] : []).forEach(function (episode) {
        const episodeId = iptvId(episode.id || episode.stream_id);
        if (!episodeId) return;
        episodes.push({
          id: episodeId,
          seriesId: id,
          type: 'series',
          name: String(episode.title || episode.name || 'Episode').slice(0, 240),
          season: parseInt(episode.season || season, 10) || 0,
          episode: parseInt(episode.episode_num, 10) || 0,
          extension: /^[a-z0-9]{2,8}$/i.test(String(episode.container_extension || '')) ? String(episode.container_extension).toLowerCase() : 'mp4',
          plot: String(episode.info && episode.info.plot || '').slice(0, 2000),
          duration: iptvParseDuration(episode.info && episode.info.duration),
        });
      });
    });
    res.json({ series: { id: id, name: String(info.name || '').slice(0, 240), plot: String(info.plot || '').slice(0, 3000), cover: String(info.cover || '').slice(0, 1000), year: String(info.releaseDate || info.year || '').slice(0, 12), rating: String(info.rating || '').slice(0, 20) }, episodes: episodes });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load series details' });
  }
});

function iptvNormalizeEpgRows(data) {
  const now = Math.floor(Date.now() / 1000);
  return (Array.isArray(data && data.epg_list) ? data.epg_list : []).map(function (row) {
    const start = parseInt(row.start_timestamp, 10) || 0;
    const end = parseInt(row.stop_timestamp, 10) || 0;
    return { title: String(row.title || '').slice(0, 240), description: String(row.description || '').slice(0, 2000), start: start, end: end, now: start <= now && end > now };
  }).filter(function (row) { return !!row.title && row.start > 0 && row.end > row.start; });
}

// ---------- XMLTV fallback guide ----------
// Providers commonly tag channels with epg_channel_id values (iptv-org style,
// e.g. "SkyWitness.uk") while their get_short_epg API returns nothing. When
// that happens the guide is filled from a public XMLTV file keyed by the
// country code in the epg id. Files are streamed (never stored on disk),
// parsed once per country, and cached in memory for a few hours.

function iptvXmltvCountry(epgId) {
  const match = /\.([a-z]{2,3})$/.exec(String(epgId || '').trim().toLowerCase());
  return match ? match[1] : '';
}

function xmltvDecode(value) {
  return String(value || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-f]+);/gi, function (_, hex) { try { return String.fromCodePoint(parseInt(hex, 16)); } catch (e) { return ''; } })
    .replace(/&#(\d+);/g, function (_, dec) { try { return String.fromCodePoint(parseInt(dec, 10)); } catch (e) { return ''; } })
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function xmltvTime(value) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})?\s*(?:([+-])(\d{2})(\d{2}))?$/.exec(String(value || '').trim());
  if (!m) return 0;
  let ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0));
  if (m[7]) {
    const offsetMinutes = (Number(m[8]) * 60 + Number(m[9])) * (m[7] === '-' ? -1 : 1);
    ms -= offsetMinutes * 60000;
  }
  return Math.floor(ms / 1000);
}

async function iptvXmltvFetchOnce(url, wanted) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'tesla-video-drive (+https://github.com/mooangus/tesla-video-drive)' },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok || !response.body) throw new Error('EPG guide source returned HTTP ' + response.status);
  const downloaded = Readable.fromWeb(response.body);
  const stream = /\.gz(?:$|\?)/i.test(url) ? downloaded.pipe(zlib.createGunzip()) : downloaded;
  const decoder = new StringDecoder('utf8');
  const byId = new Map();
  const now = Math.floor(Date.now() / 1000);
  const windowStart = now - 6 * 3600;
  const windowEnd = now + 48 * 3600;
  let buf = '';
  // Parse complete <programme> blocks only, retaining the trailing partial
  // block (if any) for the next chunk. Keeping from the last '<' instead
  // dropped a programme's opening tag when a chunk ended inside its body,
  // losing that programme and the rest of its fields.
  function consumeXmltvBuffer() {
    const re = /<programme\b([^>]*)>([\s\S]*?)<\/programme>/g;
    let m, consumed = 0;
    while ((m = re.exec(buf))) {
      consumed = re.lastIndex;
      const attrs = m[1];
      const bodyText = m[2];
      const channel = (attrs.match(/\bchannel="([^"]*)"/) || [])[1];
      const start = xmltvTime((attrs.match(/\bstart="([^"]*)"/) || [])[1]);
      const end = xmltvTime((attrs.match(/\bstop="([^"]*)"/) || [])[1]);
      if (!channel || !start || !end || end <= start || end < windowStart || start > windowEnd) continue;
      const id = channel.toLowerCase();
      if (!wanted.has(id)) continue;
      const title = xmltvDecode((bodyText.match(/<title\b[^>]*>([\s\S]*?)<\/title>/) || [])[1]).slice(0, 240);
      if (!title) continue;
      const description = xmltvDecode((bodyText.match(/<desc\b[^>]*>([\s\S]*?)<\/desc>/) || [])[1]).slice(0, 2000);
      let rows = byId.get(id);
      if (!rows) byId.set(id, (rows = []));
      if (rows.length < 240) rows.push({ title: title, description: description, start: start, end: end });
    }
    if (consumed) {
      buf = buf.slice(consumed);
      return;
    }
    // No complete programme yet: discard channel metadata before a partial
    // opening <programme...>, or everything before the last tag start.
    const progStart = buf.indexOf('<programme');
    if (progStart >= 0) {
      buf = buf.slice(progStart);
    } else {
      const lt = buf.lastIndexOf('<');
      buf = lt >= 0 ? buf.slice(lt) : '';
    }
    // Never let a malformed/unterminated programme buffer grow without bound.
    if (buf.length > 4 * 1024 * 1024) buf = '';
  }
  await new Promise(function (resolve, reject) {
    stream.on('data', function (chunk) {
      buf += decoder.write(chunk);
      consumeXmltvBuffer();
    });
    stream.on('end', function () {
      buf += decoder.end();
      consumeXmltvBuffer();
      resolve();
    });
    stream.on('error', reject);
  });
  for (const rows of byId.values()) rows.sort(function (a, b) { return a.start - b.start; });
  return byId;
}

async function iptvXmltvEnsure(userId, country, wantedIds) {
  const key = String(userId || '') + ':' + country;
  const wanted = new Set(wantedIds);
  let entry = iptvXmltvCache.get(key);
  if (entry && entry.pending) {
    try { await entry.pending; } catch (e) { /* handled below via cache state */ }
    entry = iptvXmltvCache.get(key);
  }
  if (entry && entry.expiresAt > Date.now()) {
    let covered = true;
    for (const id of wanted) { if (!entry.wanted.has(id)) { covered = false; break; } }
    if (covered) return entry;
  }
  if (entry && entry.failedUntil > Date.now()) throw new Error('EPG guide source is temporarily unavailable');
  const merged = new Set(wanted);
  if (entry) for (const id of entry.wanted) merged.add(id);
  const url = iptvEpgUrlTemplate(userId).replace('{cc}', country);
  const pending = (async function () {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await iptvXmltvFetchOnce(url, merged); } catch (e) { lastError = e; }
    }
    throw lastError || new Error('EPG guide download failed');
  })();
  iptvXmltvCache.set(key, { expiresAt: 0, wanted: merged, byId: new Map(), pending: pending, failedUntil: 0 });
  try {
    const byId = await pending;
    const fresh = { expiresAt: Date.now() + IPTV_EPG_CACHE_MS, wanted: merged, byId: byId, pending: null, failedUntil: 0 };
    const current = iptvXmltvCache.get(key);
    // A newer fetch for the same country may have started while this one ran;
    // never overwrite its in-flight entry with this smaller result.
    if (!current || current.pending === pending || current.expiresAt <= Date.now()) iptvXmltvCache.set(key, fresh);
    if (iptvXmltvCache.size > 64) {
      for (const [k, value] of iptvXmltvCache) {
        if (k !== key && (!value.pending || value.expiresAt <= Date.now())) iptvXmltvCache.delete(k);
        if (iptvXmltvCache.size <= 64) break;
      }
    }
    return fresh;
  } catch (e) {
    const current = iptvXmltvCache.get(key);
    if (current && current.pending === pending) {
      iptvXmltvCache.set(key, { expiresAt: 0, wanted: new Set(), byId: new Map(), pending: null, failedUntil: Date.now() + 10 * 60 * 1000 });
    }
    throw e;
  }
}

function iptvXmltvPrograms(channel, limit, entry, now, minEnd) {
  if (!entry) return [];
  const rows = entry.byId.get(String(channel.epgId || '').toLowerCase()) || [];
  const cutoff = minEnd == null ? now : minEnd;
  return rows.filter(function (row) { return row.end > cutoff; }).slice(0, limit).map(function (row) {
    return { title: row.title, description: row.description, start: row.start, end: row.end, now: row.start <= now && row.end > now };
  });
}

// Provider EPG first; fall back to the XMLTV guide only for channels whose
// provider lookup came back empty but that carry an epg_channel_id.
async function iptvEpgForChannel(cfg, channel, limit) {
  let providerError = null;
  let items = [];
  try {
    items = await iptvShortEpg(cfg, channel.id, limit);
  } catch (e) {
    providerError = e;
  }
  if (items.length) return { items: items, source: 'provider' };
  const country = iptvXmltvCountry(channel.epgId);
  if (country) {
    try {
      const entry = await iptvXmltvEnsure(cfg.userId, country, [String(channel.epgId).toLowerCase()]);
      const now = Math.floor(Date.now() / 1000);
      const fallback = iptvXmltvPrograms(channel, limit, entry, now);
      if (fallback.length) return { items: fallback, source: 'xmltv' };
    } catch (e) {
      console.error('XMLTV guide fallback failed for ' + channel.epgId + ': ' + (e && e.message));
    }
  }
  if (providerError) throw providerError;
  return { items: [], source: 'none' };
}

async function iptvShortEpg(cfg, streamId, limit) {
  const key = (cfg && cfg.userId ? cfg.userId : '') + ':' + String(streamId) + ':' + String(limit);
  const cached = iptvEpgCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.items;
  const data = await iptvApi(cfg, 'get_short_epg', { stream_id: streamId, limit: limit });
  const items = iptvNormalizeEpgRows(data);
  iptvEpgCache.set(key, { items: items, expiresAt: Date.now() + 5 * 60 * 1000 });
  while (iptvEpgCache.size > 2000) iptvEpgCache.delete(iptvEpgCache.keys().next().value);
  return items;
}

app.get('/api/iptv/epg', async function (req, res) {
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const streamId = iptvId(req.query.stream_id);
  if (!streamId) return res.status(400).json({ error: 'Invalid stream_id' });
  const limit = Math.max(1, Math.min(24, parseInt(req.query.limit, 10) || 10));
  try {
    const channels = await iptvSearchCatalog(cfg, 'live');
    const channel = channels.find(function (c) { return c.id === streamId; }) || { id: streamId, name: '', epgId: '' };
    const result = await iptvEpgForChannel(cfg, channel, limit);
    res.set('Cache-Control', 'private, max-age=60').json({ streamId: streamId, items: result.items, source: result.source });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load EPG' });
  }
});

app.get('/api/iptv/epg/grid', async function (req, res) {
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const categoryId = String(req.query.category_id || '');
  if (categoryId && !iptvId(categoryId)) return res.status(400).json({ error: 'Invalid category_id' });
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const limit = Math.max(1, Math.min(40, parseInt(req.query.limit, 10) || 24));
  try {
    const liveRows = await iptvApi(cfg, 'get_live_streams', categoryId ? { category_id: categoryId } : {});
    const candidates = (Array.isArray(liveRows) ? liveRows : []).map(function (row) {
      const id = iptvId(row && row.stream_id);
      if (!id || !String(row.epg_channel_id || '').trim()) return null;
      return { id: id, name: String(row.name || 'Live channel').slice(0, 240), logo: String(row.stream_icon || '').slice(0, 1000), epgId: String(row.epg_channel_id).slice(0, 200) };
    }).filter(Boolean);
    const page = candidates.slice(offset, offset + limit);
    // Group every candidate by XMLTV country once, then prefetch the countries
    // needed by this page in parallel. Later pages and refreshes reuse the
    // cached guide, so each country file is downloaded at most every few hours.
    const wantedByCountry = {};
    for (const channel of candidates) {
      const country = iptvXmltvCountry(channel.epgId);
      if (!country) continue;
      if (!wantedByCountry[country]) wantedByCountry[country] = new Set();
      wantedByCountry[country].add(String(channel.epgId).toLowerCase());
    }
    const pageCountries = new Set();
    for (const channel of page) {
      const country = iptvXmltvCountry(channel.epgId);
      if (country) pageCountries.add(country);
    }
    await Promise.allSettled(Array.from(pageCountries).map(function (country) {
      return iptvXmltvEnsure(cfg.userId, country, wantedByCountry[country]);
    }));
    const checked = await mapLimit(page, 6, async function (channel) {
      let programs;
      try {
        programs = await iptvShortEpg(cfg, channel.id, 12);
      } catch (e) {
        programs = [];
      }
      if (!programs.length) {
        const country = iptvXmltvCountry(channel.epgId);
        const entry = country ? iptvXmltvCache.get(cfg.userId + ':' + country) : null;
        const now = Math.floor(Date.now() / 1000);
        // The guide timeline starts one hour in the past, so keep programmes
        // from that point onward; the client clips anything older.
        programs = iptvXmltvPrograms(channel, 12, entry, now, now - 3600);
      }
      return programs.length ? Object.assign({}, channel, { programs: programs }) : null;
    });
    const channels = checked.filter(Boolean);
    res.set('Cache-Control', 'private, max-age=60').json({ channels: channels, offset: offset, checked: page.length, totalCandidates: candidates.length, hasMore: offset + limit < candidates.length });
  } catch (e) {
    res.status(e.httpStatus || 502).json({ error: e.message || 'Could not load EPG grid' });
  }
});

function iptvPlaybackSession(token) {
  const session = iptvMediaSessions.get(String(token || ''));
  if (!session || session.expiresAt <= Date.now()) {
    if (session) iptvMediaSessions.delete(String(token));
    return null;
  }
  return session;
}

function iptvStreamUrl(cfg, type, id, extension) {
  const ext = type === 'live' ? 'ts' : (String(extension || 'mp4').match(/^[a-z0-9]{2,8}$/i) ? String(extension).toLowerCase() : 'mp4');
  const folder = type === 'live' ? 'live' : (type === 'vod' ? 'movie' : 'series');
  return cfg.streamBase + '/' + folder + '/' + encodeURIComponent(cfg.username) + '/' + encodeURIComponent(cfg.password) + '/' + encodeURIComponent(id) + '.' + ext;
}

function iptvStreamUrlIsValid(raw, userId) {
  const cfg = iptvConfig(userId);
  if (!cfg) return false;
  let u;
  try { u = new URL(raw); } catch (e) { return false; }
  if (u.origin !== cfg.streamOrigin || u.username || u.password) return false;
  return /^\/(?:[^/]+\/)*(?:live|movie|series)\/[^/]+\/[^/]+\/\d{1,20}\.[a-z0-9]{2,8}$/i.test(u.pathname);
}

function iptvMintPlaybackToken(session) {
  const now = Date.now();
  iptvMediaSessions.forEach(function (existing, token) { if (!existing || existing.expiresAt <= now) iptvMediaSessions.delete(token); });
  while (iptvMediaSessions.size >= 3000) iptvMediaSessions.delete(iptvMediaSessions.keys().next().value);
  const token = crypto.randomBytes(24).toString('hex');
  iptvMediaSessions.set(token, Object.assign({ expiresAt: now + 8 * 60 * 60 * 1000 }, session));
  return token;
}

app.post('/api/iptv/play', async function (req, res) {
  const codec = String(req.query.codec || 'h264');
  if (codec !== 'h264' && codec !== 'h265') return res.status(400).json({ error: 'Invalid codec; use h264 or h265' });
  if (iptvPublicRequested(req)) {
    let catalog;
    try { catalog = await iptvPublicCatalog(req.userId); } catch (e) {
      return res.status(502).json({ error: e.message || 'Could not load the public channel list' });
    }
    const id = String(req.query.id || '');
    if (!/^[0-9a-f]{12}$/.test(id)) return res.status(400).json({ error: 'Invalid channel id' });
    const item = catalog.byId.get(id);
    if (!item) return res.status(404).json({ error: 'That channel is no longer in the public list \u2014 refresh and pick it again' });
    const token = iptvMintPlaybackToken({ userId: String(req.userId || ''), url: item.url, type: 'live', codec: codec, source: 'public', userAgent: item.userAgent, referrer: item.referrer });
    return res.set('Cache-Control', 'no-store').json({ token: token, type: 'live', codec: codec, source: 'public', expiresIn: 8 * 60 * 60 });
  }
  const cfg = iptvReady(req, res);
  if (!cfg) return;
  const type = iptvType(String(req.query.type || ''));
  const id = iptvId(req.query.id);
  if (!type || !id) return res.status(400).json({ error: 'type and numeric id are required' });
  const url = iptvStreamUrl(cfg, type, id, String(req.query.extension || 'mp4'));
  if (!iptvStreamUrlIsValid(url, req.userId)) return res.status(400).json({ error: 'The configured stream host does not match the IPTV provider' });
  const token = iptvMintPlaybackToken({ userId: String(req.userId || ''), url: url, type: type, codec: codec });
  res.set('Cache-Control', 'no-store').json({ token: token, type: type, codec: codec, expiresIn: 8 * 60 * 60 });
});

// ============================================================
// IPTV: M3U playlists (bring your own)
// A playlist URL is fetched server-side with the same SSRF/redirect/size
// checks used elsewhere, parsed into channels and stored in a 0600 JSON
// file. Channel URLs stay server-side; playback mints the same opaque
// IPTV tokens and rides the same FFmpeg pipeline.
// ============================================================
const M3U_MAX_PLAYLISTS = 5;
const M3U_MAX_CHANNELS = 10000;
const M3U_MAX_BYTES = 12 * 1024 * 1024;
// Playlists are stored per signed-in user in SQLite. `m3uStoreFile` (the old
// global JSON store) is only read once for a one-time migration.
const m3uStoreFile = process.env.IPTV_M3U_STORE || path.join(__dirname, '..', 'iptv-m3u.json');

function m3uMigrateLegacyStore() {
  const store = dbStore();
  if (store.metaGet('legacy_m3u_migrated') === '1') return;
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(m3uStoreFile, 'utf8')); } catch (e) { /* first boot */ }
  store.metaSet('legacy_m3u_migrated', '1');
  const list = parsed && Array.isArray(parsed.playlists) ? parsed.playlists : [];
  const playlists = list.filter(function (p) { return p && typeof p === 'object' && Array.isArray(p.channels); });
  if (!playlists.length) return;
  try {
    const owner = legacyOwnerUser();
    if (owner && !dbStore().getM3uPlaylists(owner.id).length) dbStore().setM3uPlaylists(owner.id, playlists);
  } catch (e) { console.error('Failed to migrate legacy M3U playlists:', e.message); }
}

function m3uReadStore(userId) {
  m3uMigrateLegacyStore();
  return dbStore().getM3uPlaylists(String(userId || ''));
}

function m3uWriteStore(userId, playlists) {
  dbStore().setM3uPlaylists(String(userId || ''), playlists);
}

async function fetchM3uText(rawUrl) {
  let current = isSafeRemoteUrl(rawUrl, { maxLength: 2048 });
  if (!current) {
    const err = new Error('Only public http(s) playlist URLs are allowed (private/local hosts are blocked)');
    err.httpStatus = 400;
    throw err;
  }
  for (let hop = 0; hop <= 5; hop++) {
    let res;
    try {
      res = await fetch(current.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: '*/*', 'User-Agent': 'TeslaVideoDrive/1.0' },
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new Error('Could not download the playlist (timeout or network error)', { cause: e });
    }
    const status = Number(res && res.status) || 0;
    if ([301, 302, 303, 307, 308].indexOf(status) >= 0) {
      const location = res.headers && typeof res.headers.get === 'function' ? res.headers.get('location') : '';
      let next;
      try { next = new URL(location, current); } catch (e) { throw new Error('Playlist redirect has an invalid location', { cause: e }); }
      if (!isSafeRemoteUrl(next.toString(), { maxLength: 2048 })) {
        throw new Error('Playlist redirected to a disallowed host');
      }
      current = next;
      continue;
    }
    if (!res || !res.ok || status >= 400) throw new Error('Playlist download failed (HTTP ' + (status || 'error') + ')');
    const contentLength = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('content-length')) : 0;
    if (contentLength && contentLength > M3U_MAX_BYTES) throw new Error('Playlist is too large');
    let text;
    try { text = await res.text(); } catch (e) { throw new Error('Could not read the playlist', { cause: e }); }
    text = String(text || '');
    if (text.length > M3U_MAX_BYTES) throw new Error('Playlist is too large');
    return text;
  }
  throw new Error('Playlist redirected too many times');
}

function parseM3uPlaylist(text) {
  const channels = [];
  const seen = new Set();
  let skipped = 0;
  const allowPrivate = /^(1|true|yes|on)$/i.test(String(process.env.STREMIO_ALLOW_PRIVATE_HOSTS || '').trim());
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  let pending = null;
  let pendingUa = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.slice(0, 8).toLowerCase() === '#extinf:') {
      const attrText = line.slice(8);
      const attrs = {};
      attrText.replace(/([A-Za-z0-9\-_]+)="([^"]*)"/g, function (all, key, val) {
        attrs[key.toLowerCase()] = val;
        return '';
      });
      let name = '';
      const attrEnd = attrText.lastIndexOf('"');
      const commaIdx = attrEnd >= 0 ? attrText.indexOf(',', attrEnd) : attrText.indexOf(',');
      if (commaIdx >= 0) name = attrText.slice(commaIdx + 1).trim();
      pending = {
        name: String(name || attrs['tvg-name'] || '').slice(0, 200).trim(),
        logo: String(attrs['tvg-logo'] || '').slice(0, 2048),
        group: String(attrs['group-title'] || '').slice(0, 120).trim(),
      };
      pendingUa = '';
      continue;
    }
    if (pending && line.slice(0, 16).toLowerCase() === '#extvlcopt:http-') {
      const uaMatch = /^#extvlcopt:http-user-agent=(.*)$/i.exec(line);
      if (uaMatch) pendingUa = uaMatch[1].trim().slice(0, 300);
      continue;
    }
    if (line.charAt(0) === '#') continue;
    if (!pending) { skipped++; continue; }
    // Channel URLs must pass the same public-host checks used everywhere
    // else; unplayable entries (private hosts, odd schemes) are skipped.
    if (!isSafeRemoteUrl(line, { maxLength: 2048, allowPrivate: allowPrivate })) {
      pending = null; skipped++; continue;
    }
    const id = crypto.createHash('sha1').update(line).digest('hex').slice(0, 12);
    if (!seen.has(id)) {
      seen.add(id);
      channels.push({
        id: id,
        name: pending.name || 'Channel ' + (channels.length + 1),
        logo: pending.logo,
        group: pending.group,
        url: line,
        userAgent: pendingUa,
      });
    }
    pending = null;
    pendingUa = '';
  }
  return { channels: channels, skipped: skipped };
}

function m3uPlaylistPublic(p) {
  const groups = {};
  p.channels.forEach(function (c) { if (c.group) groups[c.group] = (groups[c.group] || 0) + 1; });
  return {
    id: p.id,
    name: p.name,
    channels: p.channels.length,
    groups: Object.keys(groups).sort().slice(0, 40),
    addedAt: p.addedAt,
    source: p.url.split('?')[0],
  };
}

function m3uFindChannel(store, channelId) {
  for (const p of store) {
    const ch = p.channels.find(function (c) { return c.id === channelId; });
    if (ch) return { playlist: p, channel: ch };
  }
  return null;
}

app.post('/api/iptv/m3u', express.json({ limit: '8kb' }), async function (req, res) {
  try {
    const rawUrl = String((req.body && req.body.url) || '').trim();
    // eslint-disable-next-line no-control-regex -- strip control characters on purpose
    const name = String((req.body && req.body.name) || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) || 'My playlist';
    if (!rawUrl) return res.status(400).json({ error: 'Enter a public http(s) URL to an M3U playlist' });
    const store = m3uReadStore(req.userId);
    if (store.length >= M3U_MAX_PLAYLISTS) {
      return res.status(400).json({ error: 'Playlist limit reached (' + M3U_MAX_PLAYLISTS + '); remove one first' });
    }
    let text;
    try { text = await fetchM3uText(rawUrl); } catch (e) {
      return res.status(e.httpStatus || 502).json({ error: e.message || 'Could not download the playlist' });
    }
    const parsed = parseM3uPlaylist(text);
    if (!parsed.channels.length) {
      return res.status(400).json({ error: 'No playable channels were found in that playlist' });
    }
    parsed.channels.length = Math.min(parsed.channels.length, M3U_MAX_CHANNELS);
    const playlist = {
      id: crypto.randomBytes(6).toString('hex'),
      name: name,
      url: isSafeRemoteUrl(rawUrl, { maxLength: 2048 }).toString(),
      addedAt: new Date().toISOString(),
      channels: parsed.channels,
    };
    store.push(playlist);
    m3uWriteStore(req.userId, store);
    res.status(201).set('Cache-Control', 'no-store').json({
      playlist: m3uPlaylistPublic(playlist),
      skipped: parsed.skipped,
    });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Could not import the playlist' });
  }
});

app.get('/api/iptv/m3u', function (req, res) {
  res.set('Cache-Control', 'no-store').json({ playlists: m3uReadStore(req.userId).map(m3uPlaylistPublic) });
});

app.post('/api/iptv/m3u/refresh', express.json({ limit: '8kb' }), async function (req, res) {
  try {
    const id = String((req.body && req.body.id) || '').slice(0, 32);
    const store = m3uReadStore(req.userId);
    const playlist = store.find(function (p) { return p.id === id; });
    if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
    let text;
    try { text = await fetchM3uText(playlist.url); } catch (e) {
      return res.status(502).json({ error: e.message || 'Could not download the playlist' });
    }
    const parsed = parseM3uPlaylist(text);
    if (!parsed.channels.length) return res.status(400).json({ error: 'The refreshed playlist has no playable channels' });
    parsed.channels.length = Math.min(parsed.channels.length, M3U_MAX_CHANNELS);
    playlist.channels = parsed.channels;
    m3uWriteStore(req.userId, store);
    res.set('Cache-Control', 'no-store').json({ playlist: m3uPlaylistPublic(playlist), skipped: parsed.skipped });
  } catch (e) {
    res.status(500).json({ error: e.message || 'Could not refresh the playlist' });
  }
});

app.delete('/api/iptv/m3u', function (req, res) {
  const id = String(req.query.id || '').slice(0, 32);
  const store = m3uReadStore(req.userId);
  const next = store.filter(function (p) { return p.id !== id; });
  if (next.length === store.length) return res.status(404).json({ error: 'Playlist not found' });
  m3uWriteStore(req.userId, next);
  res.json({ ok: true });
});

app.get('/api/iptv/m3u/channels', function (req, res) {
  const id = String(req.query.playlist || '').slice(0, 32);
  const store = m3uReadStore(req.userId);
  const playlist = store.find(function (p) { return p.id === id; });
  if (!playlist) return res.status(404).json({ error: 'Playlist not found' });
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 80);
  const group = String(req.query.group || '').slice(0, 120);
  let channels = playlist.channels;
  if (group) channels = channels.filter(function (c) { return c.group === group; });
  if (q) channels = channels.filter(function (c) { return c.name.toLowerCase().indexOf(q) >= 0; });
  const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
  const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 60));
  const groups = {};
  playlist.channels.forEach(function (c) { if (c.group) groups[c.group] = true; });
  res.set('Cache-Control', 'no-store').json({
    playlist: m3uPlaylistPublic(playlist),
    groups: Object.keys(groups).sort().slice(0, 200),
    total: channels.length,
    offset: offset,
    hasMore: offset + limit < channels.length,
    channels: channels.slice(offset, offset + limit).map(function (c) {
      return { id: c.id, name: c.name, logo: c.logo, group: c.group };
    }),
  });
});

app.post('/api/iptv/m3u/play', function (req, res) {
  const codec = String(req.query.codec || 'h264');
  if (codec !== 'h264' && codec !== 'h265') return res.status(400).json({ error: 'Invalid codec; use h264 or h265' });
  const id = String(req.query.id || '');
  if (!/^[0-9a-f]{12}$/.test(id)) return res.status(400).json({ error: 'Invalid channel id' });
  const found = m3uFindChannel(m3uReadStore(req.userId), id);
  if (!found) return res.status(404).json({ error: 'Channel not found; refresh the playlist' });
  if (!isSafeRemoteUrl(found.channel.url, { maxLength: 2048 })) {
    return res.status(400).json({ error: 'That channel URL is not allowed' });
  }
  const token = iptvMintPlaybackToken({
    userId: String(req.userId || ''),
    url: found.channel.url,
    type: 'live',
    codec: codec,
    source: 'm3u',
    userAgent: found.channel.userAgent || '',
  });
  res.set('Cache-Control', 'no-store').json({ token: token, type: 'live', codec: codec, expiresIn: 8 * 60 * 60 });
});

// ============================================================
// STREAMING: shared helpers, capacity, stream job hub
// ============================================================
function safeSend(ws, data) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    if (typeof data === 'string') {
      if (ws.bufferedAmount > 8 * 1024 * 1024) return false;
      ws.send(data);
    } else {
      // Drop a chunk for a client that has fallen far behind; MPEG-TS can resync.
      if (ws.bufferedAmount > 4 * 1024 * 1024) return false;
      ws.send(data);
    }
    return true;
  } catch (e) { return false; }
}

function sendJson(ws, obj) { return safeSend(ws, JSON.stringify(obj)); }

function parseStart(v) {
  const n = parseInt(v, 10);
  if (!isFinite(n) || n <= 0) return 0;
  return Math.min(n, 6 * 60 * 60); // cap at 6 hours
}

function scaleBitrate(scale) {
  if (scale.endsWith('360')) return { bitrate: '700k', maxrate: '900k', bufsize: '1400k' };
  if (scale.endsWith('480')) return { bitrate: '1000k', maxrate: '1300k', bufsize: '2000k' };
  if (scale.endsWith('720')) return { bitrate: '1500k', maxrate: '2000k', bufsize: '3000k' };
  return { bitrate: '2800k', maxrate: '3500k', bufsize: '5600k' };
}

// Live HLS inputs must NOT use ffmpeg's -reconnect* HTTP options: against
// YouTube's googlevideo live segments those flags can loop forever on "End of
// file" (ffmpeg logs errors and produces no output until killed). The HLS
// demuxer reloads live playlists itself; -rw_timeout makes stalled reads fail
// so the client can reconnect to a fresh live edge.
function liveInputArgs() {
  return ['-rw_timeout', '15000000'];
}

// Restrict ffmpeg's input protocols to network HTTP(S) (+ the TCP/TLS/crypto
// layers it needs). This blocks file://, subfile://, concat:, pipe:, etc. if a
// redirecting/compromised upstream playlist tries to reference local data.
// (No -max_redirects: that option only exists in ffmpeg >= 9; the image pins
// the static-ffmpeg 7.1 release, which rejects it as an unknown option.)
const FFMPEG_INPUT_SAFETY = ['-protocol_whitelist', 'http,https,tcp,tls,crypto'];

// Optional hardware-accelerated encoding for AMD GPUs.
//   FFMPEG_HWACCEL=vaapi   -> use h264_vaapi / hevc_vaapi (Linux, mesa VA-API)
//   FFMPEG_HWACCEL=amf            use h264_amf / hevc_amf (Windows, AMD AMF — not yet wired in code)
// When FFMPEG_HWACCEL is unset (default), CPU encoding (libx264/libx265) is
// used exactly as before, so nothing changes on systems without an AMD GPU.
const FFMPEG_HWACCEL = String(process.env.FFMPEG_HWACCEL || '').toLowerCase();

let vaapiProbeResult = null; // null=unknown, true=works, false=failed

// VA-API device path (can be overridden via env var)
const VA_API_DEVICE = String(process.env.FFMPEG_HW_DEVICE || '/dev/dri/renderD128');

function listDriDevices() {
  try {
    const fs = require('fs');
    const files = fs.readdirSync('/dev/dri').sort().join(', ');
    return '/dev/dri: ' + files;
  } catch (e) {
    return '/dev/dri: ' + e.message;
  }
}

async function probeVaapiSupport() {
  if (vaapiProbeResult !== null) return vaapiProbeResult;
  if (FFMPEG_HWACCEL !== 'vaapi') {
    vaapiProbeResult = false;
    return false;
  }
  // First, check if the VA-API device file exists and is accessible, and log
  // what actually exists under /dev/dri for diagnosing GPU passthrough issues.
  const fs = require('fs');
  console.log('[VA-API] Checking device ' + VA_API_DEVICE + ' (' + listDriDevices() + ')');
  try {
    await fs.promises.access(VA_API_DEVICE, fs.constants.R_OK | fs.constants.W_OK);
  } catch (e) {
    console.warn('[VA-API] Device ' + VA_API_DEVICE + ' not accessible, falling back to CPU:', e.message);
    vaapiProbeResult = false;
    return false;
  }

  // Probe using the simple -vaapi_device <path> form (works without
  // -init_hw_device and matches most AMD/VA-API guides).
  const { spawn } = require('child_process');
  const args = [
    '-vaapi_device', VA_API_DEVICE,
    '-f', 'lavfi', '-i', 'testsrc=duration=0.1:size=32x24:rate=1',
    '-vf', 'format=nv12,hwupload',
    '-c:v', 'h264_vaapi',
    '-f', 'null', '-',
  ];
  try {
    await new Promise(function (resolve, reject) {
      const proc = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
      let err = '';
      proc.stderr.on('data', function (d) { err += d.toString(); });
      proc.on('close', function (code) {
        if (code === 0) resolve(true);
        else reject(new Error(err.slice(-300) || 'VA-API probe failed with code ' + code));
      });
      proc.on('error', reject);
    });
    console.log('[VA-API] Hardware encoding probe succeeded');
    vaapiProbeResult = true;
    return true;
  } catch (e) {
    console.warn('[VA-API] Hardware encoding probe failed, falling back to CPU:', e.message);
    // Try vainfo for a clearer diagnostic on why the VA display could not be created.
    try {
      const v = spawn('vainfo', ['--display', 'drm', '--device', VA_API_DEVICE], { stdio: ['ignore', 'pipe', 'pipe'] });
      let vout = '';
      v.stdout.on('data', function (d) { vout += d.toString(); });
      v.stderr.on('data', function (d) { vout += d.toString(); });
      v.on('close', function () {
        console.warn('[VA-API] vainfo diagnostic:\n' + vout.trim().slice(0, 1200));
      });
      v.on('error', function () { /* vainfo not installed */ });
    } catch (e2) { /* ignore */ }
    vaapiProbeResult = false;
    return false;
  }
}

function hwaccelInputArgs() {
  // Input-side options (placed before -i) ask ffmpeg to decode/upload into
  // VA-API surfaces. Only meaningful when FFMPEG_HWACCEL=vaapi AND probe succeeded.
  // Use the simple path-based device form (no -init_hw_device needed).
  if (FFMPEG_HWACCEL !== 'vaapi' || vaapiProbeResult !== true) return [];
  return ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-hwaccel_device', VA_API_DEVICE];
}

// Xtream live endpoints restart the stream from the beginning on HTTP
// reconnects, which loops content (echo/repeat). Let ffmpeg exit on
// disconnection instead; the client-side reconnect opens a fresh live edge.
function iptvLiveInputArgs() {
  return ['-rw_timeout', '15000000'];
}

// One MPEG-TS carries both video and audio so the canvas player decodes and
// syncs them from a single clock (no separate audio request or A/V drift).
// audioInput selects which ffmpeg input supplies audio (0 for single-source
// streams, 1 for YouTube where video and audio are separate direct URLs).

// ============================================================
// HDR / DOLBY VISION COLOUR HANDLING
// ============================================================
// The canvas player always decodes 8-bit H.264/H.265 SDR. HDR10/HLG sources
// must be tone-mapped to BT.709 or their colours look washed out when the PQ
// values are interpreted as SDR. Dolby Vision Profile 5 stores pixels in
// IPTPQc2 without backwards-compatible transfer/primaries tags; it needs an
// extra IPTPQc2 -> BT.2020 PQ transform (3D LUT) before the same tone-mapper,
// otherwise greens/purples are badly shifted.
const DV_P5_LUT_PATH = path.join(__dirname, 'dv-p5-iptpqc2.cube');
const HDR_PROBE_CACHE = new Map();
const HDR_PROBE_TTL_MS = 30 * 60 * 1000;
const HDR_PROBE_TIMEOUT_MS = 10000;

function hdrProbeCacheSet(key, hdr) {
  const now = Date.now();
  HDR_PROBE_CACHE.set(key, { hdr: hdr, at: now });
  if (HDR_PROBE_CACHE.size <= 500) return;
  for (const entry of Array.from(HDR_PROBE_CACHE.entries())) {
    if (HDR_PROBE_CACHE.size <= 500) break;
    if (now - entry[1].at > HDR_PROBE_TTL_MS) HDR_PROBE_CACHE.delete(entry[0]);
  }
  while (HDR_PROBE_CACHE.size > 500) HDR_PROBE_CACHE.delete(HDR_PROBE_CACHE.keys().next().value);
}

function classifyHdrInfo(info) {
  const stream = info && Array.isArray(info.streams) && info.streams[0];
  if (!stream || typeof stream !== 'object') return null;
  let dvProfile = null;
  let dvCompat = null;
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  for (const item of sideData) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.side_data_type || '');
    if (!/dovi|dolby vision/i.test(type) && !Object.prototype.hasOwnProperty.call(item, 'dv_profile')) continue;
    const profile = parseInt(item.dv_profile, 10);
    if (Number.isFinite(profile)) dvProfile = profile;
    const compat = parseInt(item.dv_bl_signal_compatibility_id, 10);
    if (Number.isFinite(compat)) dvCompat = compat;
  }
  if (dvProfile === 5) return { kind: 'dolby-p5' };

  const trc = String(stream.color_transfer || '').toLowerCase();
  let transfer = '';
  if (trc === 'smpte2084') transfer = 'smpte2084';
  else if (trc === 'arib-std-b67') transfer = 'arib-std-b67';
  else if (dvProfile && dvProfile !== 5) {
    // Profile 8.x can omit colour tags on some sources; the compatibility id
    // tells us whether the base layer is HDR10 (1) or HLG (4).
    if (dvCompat === 1) transfer = 'smpte2084';
    else if (dvCompat === 4) transfer = 'arib-std-b67';
  }
  if (!transfer) return null;

  const matrix = String(stream.color_space || '').toLowerCase() === 'bt2020c' ? 'bt2020c' : 'bt2020nc';
  const range = ['pc', 'full', 'jpeg'].includes(String(stream.color_range || '').toLowerCase()) ? 'full' : 'limited';
  return { kind: 'hdr', transfer: transfer, primaries: 'bt2020', matrix: matrix, range: range };
}

function escapeFilterPath(p) {
  return String(p).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/,/g, '\\,');
}

function hdrVideoFilter(scale, hdr) {
  if (!hdr) return 'scale=' + scale + ':flags=fast_bilinear';
  if (hdr.kind === 'dolby-p5') {
    return 'scale=' + scale + ':flags=fast_bilinear:in_range=full:in_color_matrix=bt2020:out_range=full'
      + ',format=gbrp16le,lut3d=file=' + escapeFilterPath(DV_P5_LUT_PATH)
      + ',setparams=colorspace=gbr:color_primaries=bt2020:color_trc=smpte2084:range=full'
      + ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709'
      + ',tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
  }
  return 'scale=' + scale + ':flags=fast_bilinear'
    + ',zscale=transferin=' + hdr.transfer + ':primariesin=' + hdr.primaries
    + ':matrixin=' + hdr.matrix + ':rangein=' + hdr.range + ':t=linear:npl=100'
    + ',format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0'
    + ',zscale=t=bt709:m=bt709:r=tv,format=yuv420p';
}

// Probe the first video stream for HDR/DV metadata. Failure or timeout falls
// back to the old SDR path so an unreachable/funny probe never blocks
// playback. The probe only receives the server-side stream URL and the same
// sanitized proxy headers/protocol whitelist as ffmpeg.
function probeHdrInfo(source, url, procs) {
  source = source || {};
  const key = url + '\n' + (source.userAgent || '') + '\n' + (source.referrer || '');
  const now = Date.now();
  const cached = HDR_PROBE_CACHE.get(key);
  if (cached && now - cached.at < HDR_PROBE_TTL_MS) {
    streamLog('probe', 'cache hit: ' + urlForLog(url));
    return Promise.resolve(cached.hdr);
  }
  if (cached) HDR_PROBE_CACHE.delete(key);

  return new Promise(function (resolve) {
    const args = [
      '-v', 'error',
      '-rw_timeout', '8000000',
      '-analyzeduration', '2000000',
      '-probesize', '2000000',
      '-protocol_whitelist', 'http,https,tcp,tls,crypto',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,pix_fmt,color_space,color_transfer,color_primaries,color_range:stream_side_data',
      '-of', 'json',
    ];
    if (source.userAgent) args.push('-user_agent', source.userAgent);
    if (source.referrer) args.push('-headers', 'Referer: ' + source.referrer + '\r\n');
    args.push(url);
    streamLog('probe', 'ffprobe: ' + cmdForLog('ffprobe', args));

    let proc;
    try {
      proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve(null);
    }
    if (procs) procs.push(proc);
    let settled = false;
    let out = '';
    let probeErr = '';
    const timer = setTimeout(function () { finish({ ok: false, hdr: null }); }, HDR_PROBE_TIMEOUT_MS);

    function finish(result) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (procs) {
        const i = procs.indexOf(proc);
        if (i >= 0) procs.splice(i, 1);
      }
      if (!result.ok) killProc(proc);
      streamLog('probe', (result.ok ? 'ok' : 'failed') + (probeErr ? ' lastErr: ' + lastLine(probeErr) : '') + ' for ' + urlForLog(url));
      resolve(result);
    }

    proc.stdout.on('data', function (d) {
      out += d.toString();
      if (out.length > 262144) out = out.slice(-131072);
    });
    proc.stderr.on('data', function (d) { probeErr = (probeErr + d.toString()).slice(-2000); });
    proc.on('error', function () { finish({ ok: false, hdr: null }); });
    proc.on('close', function () {
      if (settled) return;
      let result = { ok: false, hdr: null };
      try {
        const parsed = JSON.parse(out);
        if (parsed && Array.isArray(parsed.streams) && parsed.streams.length) {
          result = { ok: true, hdr: classifyHdrInfo(parsed) };
        }
      } catch (e) {}
      finish(result);
    });
  }).then(function (result) {
    if (result.ok) hdrProbeCacheSet(key, result.hdr);
    return result.hdr;
  });
}

function h265VideoArgs(rate, scale, audioInput, videoFilter) {
  audioInput = audioInput || 0;
  if (FFMPEG_HWACCEL === 'vaapi' && vaapiProbeResult === true) {
    // hevc_vaapi encodes from VA-API surfaces. Software scale+format=nv12,hwupload
    // cannot accept VA-API surfaces; use scale_vaapi for on-GPU scaling instead.
    const vf = 'scale_vaapi=w=' + scale.split(':')[0] + ':h=' + scale.split(':')[1];
    return [
      '-map', '0:v:0',
      '-map', audioInput + ':a:0?',
      '-c:v', 'hevc_vaapi',
      '-vaapi_device', VA_API_DEVICE,
      '-usage', '2',
      '-low_power', '0',
      '-vf', vf,
      '-b:v', rate.bitrate,
      '-maxrate', rate.maxrate,
      '-bufsize', rate.bufsize,
      '-g', '60',
      '-keyint_min', '60',
      '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      '-f', 'mpegts',
      '-muxdelay', '0.1', '-muxpreload', '0',
      '-',
    ];
  }
  return [
    '-map', '0:v:0',
    '-map', audioInput + ':a:0?',
    '-c:v', 'libx265',
    '-preset', 'veryfast',
    '-tune', 'zerolatency',
    // Repeat VPS/SPS/PPS before each keyframe so a decoder that resets on an
    // error can resync at the next IDR instead of freezing forever.
    '-x265-params', 'repeat-headers=1',
    '-pix_fmt', 'yuv420p',
    '-b:v', rate.bitrate,
    '-maxrate', rate.maxrate,
    '-bufsize', rate.bufsize,
    '-g', '60',
    '-keyint_min', '60',
    '-sc_threshold', '0',
    '-bf', '0',
    '-threads', '2',
    '-vf', videoFilter || ('scale=' + scale + ':flags=fast_bilinear'),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-f', 'mpegts',
    '-muxdelay', '0.1', '-muxpreload', '0',
    '-',
  ];
}

// Video encode args selector: choose the right codec args based on source.codec
// (H.264/H.265 video + AAC audio only)
function videoEncodeArgs(rate, scale, codec, audioInput, videoFilter) {
  if (codec === 'h265') return h265VideoArgs(rate, scale, audioInput, videoFilter);
  return h264VideoArgs(rate, scale, audioInput, videoFilter);
}

function h264VideoArgs(rate, scale, audioInput, videoFilter) {
  audioInput = audioInput || 0;
  if (FFMPEG_HWACCEL === 'vaapi' && vaapiProbeResult === true) {
    // h264_vaapi encodes from VA-API surfaces. Software scale+format=nv12,hwupload
    // cannot accept VA-API surfaces; use scale_vaapi for on-GPU scaling instead.
    const vf = 'scale_vaapi=w=' + scale.split(':')[0] + ':h=' + scale.split(':')[1];
    return [
      '-map', '0:v:0',
      '-map', audioInput + ':a:0?',
      '-c:v', 'h264_vaapi',
      '-vaapi_device', VA_API_DEVICE,
      '-usage', '2', // low-latency / constant quality target-usage
      '-low_power', '0',
      '-bf', '0',
      '-vf', vf,
      '-b:v', rate.bitrate,
      '-maxrate', rate.maxrate,
      '-bufsize', rate.bufsize,
      '-g', '60',
      '-keyint_min', '60',
      '-sc_threshold', '0',
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
      '-f', 'mpegts',
      '-muxdelay', '0.1', '-muxpreload', '0',
      '-',
    ];
  }
  return [
    '-map', '0:v:0',
    '-map', audioInput + ':a:0?',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-tune', 'zerolatency',
    '-pix_fmt', 'yuv420p',
    '-b:v', rate.bitrate,
    '-maxrate', rate.maxrate,
    '-bufsize', rate.bufsize,
    '-g', '60',
    '-keyint_min', '60',
    '-sc_threshold', '0',
    '-bf', '0',
    '-threads', '2',
    '-vf', videoFilter || ('scale=' + scale + ':flags=fast_bilinear'),
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2',
    '-f', 'mpegts',
    '-muxdelay', '0.1', '-muxpreload', '0',
    '-',
  ];
}

// One ffmpeg transcode is shared by every WebSocket viewer of the same
// Twitch channel (or direct URL) + scale. The job lives until the last
// subscriber disconnects, then all its processes are killed.
const streamHub = new Map();

function createStreamJob(key, source, scale) {
  const rate = scaleBitrate(scale);
  const codec = source.codec === 'h265' ? 'h265' : 'h264';
  const procs = [];
  const timers = [];
  let pacer = null;
  let stopped = false;
  const job = { key: key, subs: new Set(), status: '', stop: stop, codec: codec };
  streamLog(source.type || 'hub', 'new job key=' + key + ' url=' + (source.url ? urlForLog(source.url) : '-') + ' ua=' + JSON.stringify(source.userAgent || '') + (source.referrer ? ' ref=' + JSON.stringify(source.referrer) : ''));

  function broadcastObj(obj) {
    const str = JSON.stringify(obj);
    for (const sub of job.subs) safeSend(sub.ws, str);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    timers.forEach(clearTimeout);
    if (pacer) { pacer.stop(); pacer = null; }
    procs.forEach(function (p) { killProc(p); });
    if (streamHub.get(key) === job) streamHub.delete(key);
    activeJobs.delete(job);
  }

  function setStatus(msg) {
    job.status = msg;
    broadcastObj({ type: 'status', message: msg });
  }

  function endAll(errMsg) {
    if (stopped) return;
    if (errMsg) broadcastObj({ type: 'error', message: errMsg });
    stop();
    for (const sub of job.subs) { try { sub.ws.close(); } catch (e) {} }
  }

  async function startFfmpeg(streamUrl) {
    if (stopped) return;
    setStatus('Starting stream...');
    const hdr = await probeHdrInfo(source, streamUrl, procs);
    if (stopped) return;
    const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt', '-analyzeduration', '2000000', '-probesize', '2000000'];
    // Hardware decode/upload (VA-API) happens on the input side, before -i.
    args.push.apply(args, hwaccelInputArgs());
    // Live provider streams keep input pacing. Other hub sources (Twitch HLS,
    // IPTV VOD/series) are paced by the output pacer below: input `-re` stalls
    // when the remote/HLS connection hiccups, while the pacer can read ahead
    // into its buffer and release PES frames at real-time PTS.
    if (source.live) args.push('-re');
    if (source.live) args.push.apply(args, source.type === 'iptv' ? iptvLiveInputArgs() : liveInputArgs());
    else if (source.type === 'twitch') args.push('-rw_timeout', '15000000');
    else if (source.start > 0) args.push('-ss', String(Math.floor(source.start)));
    // Some public channels only serve requests carrying a specific user
    // agent / referrer declared alongside them in the playlist.
    if (source.userAgent) args.push('-user_agent', source.userAgent);
    if (source.referrer) args.push('-headers', 'Referer: ' + source.referrer + '\r\n');
    args.push.apply(args, FFMPEG_INPUT_SAFETY);
    args.push('-i', streamUrl);
    args.push.apply(args, videoEncodeArgs(rate, scale, source.codec, 0, hdrVideoFilter(scale, hdr)));
    streamLog(source.type || 'ffmpeg', 'ffmpeg spawn: ' + cmdForLog('ffmpeg', args));
    const ffmpeg = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(ffmpeg);
    let ffErr = '';
    let firstData = false;
    pacer = createStreamPacer({
      send: function (data) {
        if (stopped) return;
        for (const sub of job.subs) safeSend(sub.ws, data);
      },
      pause: function () { try { ffmpeg.stdout.pause(); } catch (e) {} },
      resume: function () { try { ffmpeg.stdout.resume(); } catch (e) {} },
      maxBufferSeconds: 10.0,
      startTimeoutMs: 5000
    });
    ffmpeg.stdout.on('data', function (chunk) {
      if (stopped) return;
      if (pacer) pacer.write(chunk);
      else for (const sub of job.subs) safeSend(sub.ws, chunk);
      if (!firstData) { firstData = true; streamLog(source.type || 'ffmpeg', 'first data received'); }
    });
    ffmpeg.stderr.on('data', function (d) {
      const s = d.toString();
      ffErr = (ffErr + s).slice(-2000);
      streamLog(source.type || 'ffmpeg', 'ffmpeg stderr: ' + redactSensitiveText(s.trim()));
    });
    ffmpeg.on('error', function (e) {
      streamLog(source.type || 'ffmpeg', 'ffmpeg spawn error: ' + (e.message || e).slice(0, 200));
      if (source.type === 'iptv' && source.live) {
        try { ffmpeg.kill('SIGTERM'); } catch (err) {}
        return;
      }
      endAll('ffmpeg failed: ' + String(e.message || e).slice(0, 100));
    });
    ffmpeg.on('close', function (code) {
      streamLog(source.type || 'ffmpeg', 'ffmpeg exited code=' + code + (ffErr ? ' lastErr: ' + lastLine(ffErr) : ''));
      const processIndex = procs.indexOf(ffmpeg);
      if (processIndex >= 0) procs.splice(processIndex, 1);
      if (stopped) return;
      if (source.type === 'iptv' && source.live && job.subs.size) {
        // Close cleanly so the client can reconnect to a fresh MPEG-TS stream.
        // Restarting ffmpeg into the same WebSocket corrupts TS demuxing.
        stop();
        broadcastObj({ type: 'status', message: 'Live stream reconnecting…' });
        for (const sub of job.subs) { try { sub.ws.close(); } catch (e) {} }
        return;
      }
      function finishClose() {
        if (stopped) return;
        stop();
        if (code !== 0) broadcastObj({ type: 'status', message: 'Stream ended (code ' + code + ')' });
        for (const sub of job.subs) { try { sub.ws.close(); } catch (e) {} }
      }
      const isLiveSource = source.live || source.type === 'twitch' || source.type === 'url';
      // Let a finished VOD drain its small pacer queue at playback speed before
      // closing the socket; live streams close immediately to reconnect.
      if (pacer && !isLiveSource) {
        pacer.end(finishClose);
        return;
      }
      finishClose();
    });
  }

  if (source.type === 'url' || source.type === 'iptv' || source.type === 'stremio') {
    startFfmpeg(source.url).catch(function (e) {
      endAll('ffmpeg failed: ' + String(e && e.message || e).slice(0, 100));
    });
  } else {
    job.status = 'Resolving ' + source.channel + '...';
    const maxHeight = parseInt(String(scale).split(':')[1], 10) || 720;
    // Twitch rejects requests whose User-Agent does not match the client that
    // resolved the URL; replay the browser's UA on both sides (like YouTube).
    const ytArgs = ['--format', 'best[height<=' + maxHeight + ']'];
    if (source.userAgent) ytArgs.push('--user-agent', source.userAgent);
    ytArgs.push('-g', 'https://www.twitch.tv/' + source.channel);
    streamLog('twitch', 'yt-dlp: ' + cmdForLog(YT_DLP, ytArgs));
    const ytdlp = spawn(YT_DLP, ytArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    procs.push(ytdlp);
    let out = '';
    let ytErr = '';
    ytdlp.stdout.on('data', function (d) { out += d.toString(); if (out.length > 64000) out = out.slice(-32000); });
    ytdlp.stderr.on('data', function (d) { ytErr = (ytErr + d.toString()).slice(-2000); streamLog('twitch', 'yt-dlp stderr: ' + redactSensitiveText(d.toString().trim())); });
    ytdlp.on('error', function (e) {
      streamLog('twitch', 'yt-dlp spawn error: ' + (e.message || e).slice(0, 200));
      endAll('yt-dlp failed: ' + String(e.message || e).slice(0, 100));
    });
    let ffmpegStarted = false;
    timers.push(setTimeout(function () {
      if (!stopped && !ffmpegStarted) {
        streamLog('twitch', 'yt-dlp timed out resolving channel ' + source.channel);
        killProc(ytdlp);
        endAll('Timed out resolving channel');
      }
    }, 20000));
    ytdlp.on('close', function (code) {
      if (stopped) return;
      const first = out.trim().split('\n')[0] || '';
      streamLog('twitch', 'yt-dlp exited code=' + code + ' resolved=' + (first ? urlForLog(first) : '(none)') + (ytErr && !first ? ' lastErr: ' + lastLine(ytErr) : ''));
      if (code !== 0 || !first) return endAll('Channel offline or not found');
      if (!isAllowedStreamUrl(first)) return endAll('Stream URL not allowed');
      ffmpegStarted = true;
      startFfmpeg(first).catch(function (e) {
        endAll('ffmpeg failed: ' + String(e && e.message || e).slice(0, 100));
      });
    });
  }

  return job;
}

function subscribeStream(ws, source, scale) {
  const codec = source.codec === 'h265' ? 'h265' : 'h264';
  source.codec = codec;
  const key = source.type === 'url' || source.type === 'iptv' || source.type === 'stremio'
    ? (source.type + ':' + source.url + '|' + (source.realtime ? 'realtime' : 'live') + '|' + scale + '|' + codec + '|' + (source.start || 0))
    : ('twitch:' + source.channel + '|' + scale + '|' + codec);
  let job = streamHub.get(key);
  if (!job) {
    if (!capacityAvailable()) {
      sendJson(ws, { type: 'error', message: 'Server busy: too many active streams' });
      try { ws.close(); } catch (e) {}
      return;
    }
    streamLog(source.type, 'subscribe: new job key=' + key);
    job = createStreamJob(key, source, scale);
    streamHub.set(key, job);
    activeJobs.add(job);
  } else {
    streamLog(source.type, 'subscribe: joining existing job key=' + key + ' viewers=' + job.subs.size);
  }
  const sub = { ws: ws };
  job.subs.add(sub);
  if (job.status) sendJson(ws, { type: 'status', message: job.status });
  let detached = false;
  function detach() {
    if (detached) return;
    detached = true;
    job.subs.delete(sub);
    if (job.subs.size === 0) job.stop();
  }
  ws.on('close', detach);
  ws.on('error', detach);
}

function streamChannelOrUrl(ws, channelOrUrl, scale, codec, req) {
  scale = scale || '1280:720';
  // Replay the browser's User-Agent on both resolution and playback (like
  // YouTube), so googlevideo/Twitch don't get a 403 for mismatched UAs.
  const ua = String((req && req.headers && req.headers['user-agent']) || '').slice(0, 300);
  if (/^https?:\/\//i.test(channelOrUrl)) {
    if (!isAllowedStreamUrl(channelOrUrl)) {
      sendJson(ws, { type: 'error', message: 'Stream URL not allowed' });
      try { ws.close(); } catch (e) {}
      return;
    }
    subscribeStream(ws, { type: 'url', url: channelOrUrl, codec: codec, userAgent: ua }, scale);
    return;
  }
  if (channelOrUrl.indexOf('://') >= 0) {
    sendJson(ws, { type: 'error', message: 'Stream URL not allowed' });
    try { ws.close(); } catch (e) {}
    return;
  }
  const channel = sanitizeChannel(channelOrUrl);
  if (!channel) {
    sendJson(ws, { type: 'error', message: 'Invalid channel' });
    try { ws.close(); } catch (e) {}
    return;
  }
  subscribeStream(ws, { type: 'twitch', channel: channel, codec: codec, userAgent: ua }, scale);
}

function streamIptv(ws, token, scale, codec, start, userId) {
  const session = iptvPlaybackSession(token);
  const expired = function () {
    sendJson(ws, { type: 'error', message: 'IPTV playback session expired; choose the channel again' });
    try { ws.close(); } catch (e) {}
  };
  if (!session) { streamLog('iptv', 'session missing, rejecting token=' + token); expired(); return; }
  // Playback grants are bound to the user who minted them.
  if (!userId || !session.userId || session.userId !== String(userId)) { expired(); return; }
  streamLog('iptv', 'session valid: userId=' + (userId || '-') + ' source=' + (session.source || '-') + ' live=' + (session.type === 'live' ? '1' : '0'));
  if (session.source === 'public' || session.source === 'm3u') {
    // The URL was validated when the playback token was minted (against the
    // cached iptv-org playlist, or from a stored M3U channel); both are live-only.
    streamLog('iptv', 'subscribing IPTV live stream: ' + session.url);
    subscribeStream(ws, {
      type: 'iptv', url: session.url,
      live: true,
      realtime: false,
      codec: codec,
      start: 0,
      userAgent: session.userAgent || '',
      referrer: session.referrer || '',
    }, scale || '1280:720');
    return;
  }
  if (!iptvStreamUrlIsValid(session.url, session.userId)) { expired(); return; }
  // Seeking applies to provider VOD files only; live channels always join at
  // the live edge regardless of any start parameter.
  const seekStart = session.type === 'live' ? 0 : parseStart(start);
  streamLog('iptv', 'subscribing IPTV VOD/seek: url=' + session.url + ' start=' + seekStart);
  subscribeStream(ws, {
    type: 'iptv', url: session.url,
    live: session.type === 'live',
    realtime: session.type !== 'live',
    codec: codec,
    start: seekStart,
  }, scale || '1280:720');
}

// Stremio routes and opaque playback grants; playback rides the same shared
// FFmpeg -> MPEG-TS -> WebSocket hub as IPTV and YouTube.
stremio.attach(app, {
  subscribeStream: subscribeStream,
  parseStart: parseStart,
  sendJson: sendJson,
});

// ============================================================
// PER-USER PROFILE BACKUP / RESTORE
// Encrypted backup of the signed-in user's entire profile: app login
// identity, YouTube/Twitch OAuth tokens, IPTV settings and M3U playlists,
// per-page settings and Stremio add-ons. The payload is encrypted with a
// random AES-256-GCM key; the key lives only in the backup link fragment
// and never reaches the server, so IPTV credentials and OAuth refresh
// tokens are never exposed. Links are valid for 365 days.
// ============================================================

function profileBackupPayload(store, userId) {
  const user = store.getUser(userId) || {};
  const youtube = store.getYouTubeAccount(userId) || null;
  const twitch = store.getTwitchAccount(userId) || null;
  const iptv = store.getIptvSettings(userId) || null;
  const m3u = store.getM3uPlaylists(userId) || [];
  const settings = store.getAllSettings(userId) || {};
  const addons = store.getStremioAddons(userId) || [];
  return {
    format: 'tvd-profile-backup',
    version: 2,
    createdAt: new Date().toISOString(),
    user: {
      kind: user.kind || '',
      googleSub: user.googleSub || '',
      email: user.email || '',
      name: user.name || '',
      picture: user.picture || '',
    },
    youtube: youtube ? {
      refreshToken: youtube.refreshToken || '',
      accessToken: youtube.accessToken || '',
      expiresAt: youtube.expiresAt || 0,
      scope: youtube.scope || '',
      user: youtube.user || {},
    } : null,
    twitch: twitch ? { accessToken: twitch.accessToken || '', user: twitch.user || {} } : null,
    iptv: iptv,
    m3u: m3u,
    settings: settings,
    stremio: { addons: addons },
  };
}

async function createProfileBackup(store, userId, req) {
  const payload = profileBackupPayload(store, userId);
  const size = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (size > MAX_BACKUP_PAYLOAD_BYTES) {
    const e = new Error('Backup is too large to upload');
    e.httpStatus = 400;
    throw e;
  }
  const encrypted = encryptBackupPayload(payload);
  const envelopeText = JSON.stringify(encrypted.envelope);
  let linkUrl;
  let storage = 'dpaste';
  try {
    linkUrl = await uploadBackupToDpaste(envelopeText);
  } catch (e) {
    const id = crypto.randomBytes(16).toString('hex');
    store.insertStremioBackup(userId, id, envelopeText, Date.now());
    linkUrl = serverOrigin(req) + '/api/profile/backup/' + id;
    storage = 'server';
  }
  const expiresAt = new Date(Date.now() + BACKUP_EXPIRY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  return {
    url: linkUrl + '#k=' + encrypted.key.toString('base64url'),
    storage: storage,
    user: true,
    youtube: !!payload.youtube,
    twitch: !!payload.twitch,
    iptv: !!payload.iptv,
    m3u: payload.m3u.length,
    settings: Object.keys(payload.settings).length,
    stremioAddons: payload.stremio.addons.length,
    expiresInDays: BACKUP_EXPIRY_DAYS,
    expiresAt: expiresAt,
  };
}

async function fetchProfileRemote(rawUrl) {
  const u = isSafeRemoteUrl(rawUrl, { maxLength: 2048 });
  if (!u) throw new Error('Backup URL is not allowed');
  const res = await fetch(u.toString(), {
    method: 'GET', redirect: 'manual',
    headers: { Accept: 'application/json', 'User-Agent': 'TeslaVideoDrive/1.0' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res || !res.ok) throw new Error('Could not download the backup file');
  const contentLength = res.headers && typeof res.headers.get === 'function'
    ? Number(res.headers.get('content-length')) : 0;
  if (contentLength && contentLength > MAX_BACKUP_REMOTE_BYTES) throw new Error('Backup file is too large');
  const body = await res.text().catch(function (e) {
    const err = new Error('Could not read the backup file');
    err.cause = e;
    throw err;
  });
  const text = String(body || '');
  if (text.length > MAX_BACKUP_REMOTE_BYTES) throw new Error('Backup file is too large');
  return text;
}

function restoreProfilePayload(store, userId, payload) {
  const restored = { user: 0, youtube: 0, twitch: 0, iptv: 0, m3u: 0, settings: 0, stremioAddons: 0 };
  if (payload.user) {
    store.ensureUser({
      id: userId,
      kind: payload.user.kind || 'local',
      googleSub: payload.user.googleSub || null,
      email: payload.user.email || '',
      name: payload.user.name || '',
      picture: payload.user.picture || '',
    });
    restored.user = 1;
  }
  if (payload.youtube) {
    store.upsertYouTubeAccount(userId, {
      refreshToken: payload.youtube.refreshToken || '',
      accessToken: payload.youtube.accessToken || '',
      expiresAt: Number(payload.youtube.expiresAt) || 0,
      scope: payload.youtube.scope || '',
      user: payload.youtube.user || {},
      createdAt: payload.youtube.createdAt || Date.now(),
      updatedAt: Date.now(),
    });
    restored.youtube = 1;
  }
  if (payload.twitch) {
    store.upsertTwitchAccount(userId, {
      accessToken: payload.twitch.accessToken || '',
      user: payload.twitch.user || {},
      createdAt: payload.twitch.createdAt || Date.now(),
      updatedAt: Date.now(),
    });
    restored.twitch = 1;
  }
  if (payload.iptv) {
    store.setIptvSettings(userId, payload.iptv);
    restored.iptv = 1;
  }
  if (Array.isArray(payload.m3u)) {
    store.setM3uPlaylists(userId, payload.m3u);
    restored.m3u = payload.m3u.length;
  }
  if (payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings)) {
    const pages = Object.keys(payload.settings);
    for (const page of pages) {
      store.deletePageSettings(userId, page);
      const values = payload.settings[page] || {};
      if (typeof values === 'object' && !Array.isArray(values)) {
        const clean = {};
        for (const key of Object.keys(values)) clean[key] = String(values[key]);
        if (Object.keys(clean).length) store.putPageSettings(userId, page, clean);
      }
    }
    restored.settings = pages.length;
  }
  if (payload.stremio && Array.isArray(payload.stremio.addons)) {
    store.setStremioAddons(userId, payload.stremio.addons);
    restored.stremioAddons = payload.stremio.addons.length;
  }
  return { ok: true, restoredProfile: true, ...restored };
}

async function restoreProfileBackup(store, userId, rawUrl) {
  const parsed = parseBackupLink(rawUrl);
  if (!parsed) {
    const e = new Error('Enter a valid backup link (dpaste.com or this server) including the # key');
    e.httpStatus = 400;
    throw e;
  }
  let text;
  if (parsed.kind === 'dpaste') {
    text = await downloadBackupFromDpaste(parsed.id);
  } else {
    const row = store.getStremioBackup(userId, parsed.id);
    text = row ? row.envelope : null;
    if (text == null && parsed.href) {
      try { text = await fetchProfileRemote(parsed.href); } catch (e) { text = null; }
    }
    if (text == null) {
      const e = new Error('Backup not found on this server (it may have been created elsewhere or expired)');
      e.httpStatus = 404;
      throw e;
    }
  }
  let envelope;
  try { envelope = JSON.parse(text.replace(/^\uFEFF/, '')); } catch (e) {
    const err = new Error('Backup file is not valid encrypted data');
    err.httpStatus = 400;
    throw err;
  }
  const payload = decryptBackupEnvelope(envelope, parsed.key);
  if (payload.format === 'tvd-profile-backup' && payload.version === 2) {
    return restoreProfilePayload(store, userId, payload);
  }
  // Legacy tvd-stremio-backup (version 1): restore add-ons + settings only.
  const settings = {};
  if (payload.settings && typeof payload.settings === 'object' && !Array.isArray(payload.settings)) {
    for (const page of Object.keys(payload.settings)) {
      const pageSettings = payload.settings[page];
      if (pageSettings && typeof pageSettings === 'object' && !Array.isArray(pageSettings)) {
        settings[page] = {};
        for (const key of Object.keys(pageSettings)) settings[page][key] = String(pageSettings[key]);
      }
    }
  }
  const maxUserAddons = Math.max(1, Math.min(100, parseInt(process.env.STREMIO_MAX_ADDONS, 10) || 20));
  const userAddons = [];
  const seen = new Set();
  let invalidAddons = 0;
  let limitSkipped = 0;
  for (const raw of (payload.addons || []).slice(0, 1000)) {
    const manifestUrl = normalizeAddonInput(typeof raw === 'string' ? raw : '');
    if (!manifestUrl) { invalidAddons++; continue; }
    if (seen.has(manifestUrl)) continue;
    seen.add(manifestUrl);
    if (userAddons.length >= maxUserAddons) { limitSkipped++; continue; }
    userAddons.push(manifestUrl);
  }
  store.setStremioAddons(userId, userAddons);
  for (const page of Object.keys(settings || {})) {
    store.deletePageSettings(userId, page);
    const values = settings[page] || {};
    if (typeof values === 'object' && !Array.isArray(values)) {
      const clean = {};
      for (const key of Object.keys(values)) clean[key] = String(values[key]);
      if (Object.keys(clean).length) store.putPageSettings(userId, page, clean);
    }
  }
  return {
    ok: true,
    restoredProfile: false,
    addonsRestored: userAddons.length,
    invalidAddons: invalidAddons,
    limitSkipped: limitSkipped,
    settings: settings,
    settingsRestored: Object.keys(settings).length,
  };
}

app.post('/api/profile/backup', express.json({ limit: '1mb' }), async function (req, res) {
  if (!req.userId) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const backup = await createProfileBackup(dbStore(), req.userId, req);
    res.status(201).set('Cache-Control', 'no-store').json(backup);
  } catch (e) {
    res.status(e.httpStatus || 500).json({ error: e.message || 'Could not create backup' });
  }
});

app.get('/api/profile/backup/:id', function (req, res) {
  if (!req.userId) return res.status(401).json({ error: 'Unauthorized' });
  const id = String(req.params && req.params.id || '');
  if (!SERVER_BACKUP_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid backup id' });
  const row = dbStore().getStremioBackup(req.userId, id);
  if (!row) return res.status(404).json({ error: 'Backup not found or expired' });
  res.set('Cache-Control', 'no-store').type('application/json').send(row.envelope);
});

app.post('/api/profile/restore', express.json({ limit: '16kb' }), async function (req, res) {
  if (!req.userId) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const rawUrl = req.body && typeof req.body.url === 'string' ? req.body.url : '';
    const result = await restoreProfileBackup(dbStore(), req.userId, rawUrl);
    res.set('Cache-Control', 'no-store').json(result);
  } catch (e) {
    res.status(e.httpStatus || 500).json({ error: e.message || 'Could not restore backup' });
  }
});

// Phone remote (QR pairing + command relay) and the read-only Twitch chat
// relay (server-side IRC join, browser polls; no embedded-player domains).
remote.attach(app);
twitchChat.attach(app);

// ============================================================
// GLOBAL SEARCH: one query across YouTube, Twitch, IPTV and Stremio.
// Used by the phone remote (and any client). Each source is independent;
// a failing source is reported without failing the whole search.
// ============================================================
app.get('/api/search', async function (req, res) {
  const q = String(req.query.q || '').trim().slice(0, 120);
  if (q.length < 2) return res.status(400).json({ error: 'Enter at least 2 characters to search' });
  const results = {};
  const errors = {};
  function remember(source, promise, map) {
    return promise.then(function (items) {
      const list = (items || []).slice(0, 12).map(map).filter(Boolean);
      if (list.length) results[source] = list;
    }, function (e) {
      errors[source] = (e && e.message) || 'Search failed';
    });
  }
  await Promise.all([
    remember('youtube', searchYouTube(q), function (v) {
      if (!v || !isYouTubeId(v.id)) return null;
      return {
        source: 'youtube', kind: v.live ? 'live' : 'video',
        id: v.id, title: v.title || v.id, subtitle: v.channel || '',
        duration: (typeof v.duration === 'number' && isFinite(v.duration)) ? Math.round(v.duration) : null,
        live: !!v.live, thumb: 'https://i.ytimg.com/vi/' + v.id + '/mqdefault.jpg',
        path: '/youtube/#v=' + v.id,
      };
    }),
    (async function () {
      const token = await twitchPublicToken(req);
      const body = await twitchHelix('search/channels', new URLSearchParams({ query: q, first: '12' }), token);
      return (body.data || []).map(function (r) {
        const login = String(r.broadcaster_login || '').toLowerCase();
        if (!login) return null;
        return {
          source: 'twitch', kind: 'channel', id: login,
          title: r.display_name || login, subtitle: (r.is_live ? 'LIVE · ' : '') + (r.game_name || ''),
          live: !!r.is_live, thumb: '',
          path: '/twitch-client/#c=' + login,
        };
      }).filter(Boolean);
    })().then(function (items) {
      if (items && items.length) results.twitch = items.slice(0, 12);
    }, function (e) {
      errors.twitch = (e && e.message) || 'Twitch search unavailable';
    }),
    (async function () {
      const cfg = iptvConfig(req.userId);
      let items;
      if (cfg) items = await iptvSearchCatalog(cfg, 'live');
      else items = (await iptvPublicCatalog(req.userId)).channels;
      const needle = q.toLowerCase();
      return items.filter(function (ch) { return ch.name && ch.name.toLowerCase().indexOf(needle) >= 0; })
        .slice(0, 12).map(function (ch) {
          return {
            source: 'iptv', kind: 'channel', id: ch.id, title: ch.name,
            subtitle: 'Live TV' + (ch.group ? ' · ' + ch.group : ''), live: true, thumb: ch.logo || '',
            path: '/iptv/#q=' + encodeURIComponent(ch.name),
          };
        });
    })().then(function (items) {
      if (items && items.length) results.iptv = items;
    }, function (e) {
      errors.iptv = (e && e.message) || 'IPTV search unavailable';
    }),
    stremio.searchAddons(req.userId, q).then(function (d) {
      const items = (d.items || []).slice(0, 12).map(function (m) {
        if (!m || !m.id || !m.type) return null;
        return {
          source: 'stremio', kind: m.type, id: m.id, title: m.name || m.id,
          subtitle: (m.releaseInfo || '') + (m.type === 'series' ? ' · Series' : ''),
          live: false, thumb: m.poster || '',
          path: '/stremio/#q=' + encodeURIComponent(m.name || q),
        };
      }).filter(Boolean);
      if (items.length) results.stremio = items;
    }).catch(function (e) {
      errors.stremio = (e && e.message) || 'Stremio search unavailable';
    }),
  ]);
  res.set('Cache-Control', 'no-store').json({ query: q, results: results, errors: errors });
});

// ============================================================
// TOP RIGHT NOW: popular items from every supported source for the hub.
// Same item shape and same-origin deep links as global search; each source
// is independent and a failing source never fails the whole response.
// ============================================================
app.get('/api/top', async function (req, res) {
  const results = {};
  const errors = {};
  function remember(source, promise, map) {
    return promise.then(function (items) {
      const list = (items || []).slice(0, 12).map(map).filter(Boolean);
      if (list.length) results[source] = list;
    }, function (e) {
      const msg = redactSensitiveText(String((e && e.message) || 'Unavailable')).slice(0, 160);
      errors[source] = msg || 'Unavailable';
    });
  }
  await Promise.all([
    remember('youtube', getCatalog(YOUTUBE_API_KEY ? 'trending' : 'music').then(function (d) { return d.items; }), function (v) {
      if (!v || !isYouTubeId(v.id)) return null;
      return {
        source: 'youtube', kind: v.live ? 'live' : 'video', id: v.id,
        title: v.title || v.id, subtitle: v.channel || '',
        duration: (typeof v.duration === 'number' && isFinite(v.duration)) ? Math.round(v.duration) : null,
        live: !!v.live, thumb: 'https://i.ytimg.com/vi/' + v.id + '/mqdefault.jpg',
        path: '/youtube/#v=' + v.id,
      };
    }),
    remember('twitch', (async function () {
      const token = await twitchPublicToken(req);
      const body = await twitchHelix('streams', new URLSearchParams({ first: '12' }), token);
      return body.data || [];
    })(), function (s) {
      const login = String((s && s.user_login) || '').toLowerCase();
      if (!/^[a-z0-9_]{1,25}$/.test(login)) return null;
      const viewers = parseInt(s.viewer_count, 10) || 0;
      return {
        source: 'twitch', kind: 'channel', id: login,
        title: s.title || s.user_name || login,
        subtitle: [s.user_name || login, s.game_name || '', viewers > 0 ? viewers.toLocaleString('en-US') + ' viewers' : ''].filter(Boolean).join(' \u00b7 '),
        live: true, thumb: twitchImageUrl(s.thumbnail_url, 640, 360),
        path: '/twitch-client/#c=' + login,
      };
    }),
    remember('iptv', (async function () {
      const cfg = iptvConfig(req.userId);
      if (cfg) return iptvSearchCatalog(cfg, 'live');
      return (await iptvPublicCatalog(req.userId)).channels;
    })(), function (ch) {
      if (!ch || !ch.id || !ch.name) return null;
      const group = (ch.groups && ch.groups[0]) || '';
      return {
        source: 'iptv', kind: 'channel', id: ch.id, title: ch.name,
        subtitle: 'Live TV' + (group ? ' \u00b7 ' + group : ''),
        live: true, thumb: ch.logo || '',
        path: '/iptv/#type=live&id=' + encodeURIComponent(ch.id),
      };
    }),
    remember('stremio', stremio.topItems(req.userId, 12).then(function (d) {
      if (d.errors && d.errors.length && !(d.items || []).length) {
        throw new Error(d.errors[0].addon + ': ' + d.errors[0].message);
      }
      return d.items;
    }), function (m) {
      if (!m || !m.id || !m.type) return null;
      const label = m.type === 'series' ? 'Series' : (m.type === 'movie' ? 'Movie' : m.type);
      return {
        source: 'stremio', kind: m.type, id: m.id, title: m.name || m.id,
        subtitle: [m.releaseInfo || '', label, m.imdbRating ? '\u2605 ' + m.imdbRating : ''].filter(Boolean).join(' \u00b7 '),
        live: false, thumb: m.poster || '',
        path: '/stremio/#type=' + encodeURIComponent(m.type) + '&id=' + encodeURIComponent(m.id),
      };
    }),
  ]);
  res.set('Cache-Control', 'no-store').json({ results: results, errors: errors });
});

// ============================================================
// YOUTUBE: direct stream URL resolution (cached) + seeking
// yt-dlp resolves the video-only / audio-only URLs once per video (+ quality
// for video) and the URLs are cached. Playback and every seek then run ffmpeg
// directly against both CDN URLs with `-ss <seconds>` (HTTP range seek) and
// mux them into one MPEG-TS, so scrubbing does not spawn yt-dlp again.
// ============================================================
const YT_DIRECT_TTL_MS = 60 * 60 * 1000; // googlevideo URLs are valid for hours; refresh hourly
const ytDirectCache = new Map();         // key -> { url, expiresAt }
const ytDirectPending = new Map();       // key -> in-flight resolution promise

function videoFormat(q, live) {
  if (live) {
    // Live streams deliver HLS/m3u8 formats (yt-dlp protocol m3u8_native), so
    // the http-protocol filter used for VOD would reject everything; prefer
    // an H.264 variant at/below the quality cap with /best fallbacks for
    // muxed HLS variants.
    return 'best[height<=' + q + '][vcodec^=avc1]/best[height<=' + q + ']/best';
  }
  return 'bestvideo[height<=' + q + '][vcodec^=avc1][protocol^=http]'
    + '/bestvideo[height<=' + q + '][protocol^=http]'
    + '/best[height<=' + q + '][protocol^=http]'
    + '/best[height<=' + q + ']/best';
}
const YT_AUDIO_FORMAT = 'bestaudio[protocol^=http]/bestaudio/best';

function ytDirectKey(videoId, kind, quality, live, userAgent) {
  return videoId + '|' + kind + (kind === 'video' ? '|' + quality : '') + (live ? '|live' : '') + '|' + (userAgent || '');
}

function invalidateYouTubeDirect(key, url) {
  const cached = ytDirectCache.get(key);
  if (cached && (!url || cached.url === url)) ytDirectCache.delete(key);
}

// Resolve a direct CDN URL for the video or audio stream.
// opts.refresh: ignore cached URL (expired/rejected URL)
// opts.forceJs: skip the fast path and use yt-dlp's JS challenge solver
function resolveYouTubeDirect(videoId, kind, quality, opts) {
  opts = opts || {};
  const userAgent = String(opts.userAgent || '').slice(0, 300);
  const key = ytDirectKey(videoId, kind, quality, !!opts.live, userAgent);
  if (opts.refresh) {
    ytDirectCache.delete(key);
  } else {
    const cached = ytDirectCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      streamLog('yt-dlp', 'cache hit for ' + kind + ': ' + urlForLog(cached.url));
      return Promise.resolve({ url: cached.url, key: key });
    }
    if (cached) ytDirectCache.delete(key);
    const inflight = ytDirectPending.get(key);
    if (inflight) {
      streamLog('yt-dlp', 'joining in-flight resolution for ' + kind);
      return inflight;
    }
  }

  const fmt = kind === 'audio' ? YT_AUDIO_FORMAT : videoFormat(quality, !!opts.live);
  const watchUrl = 'https://www.youtube.com/watch?v=' + videoId;
  async function get(withJs) {
    const args = (withJs ? YTDLP_YT_ARGS_JS : YTDLP_YT_ARGS).concat(['-g', '-f', fmt, watchUrl]);
    // Googlevideo/CDN validates that the User-Agent used during resolution matches
    // the one used during playback; pass the browser's UA so both sides agree.
    if (userAgent) args.push('--user-agent', userAgent);
    // Give the no-runtime fast path a short leash: from datacenter IPs the
    // YouTube JS challenge can make it hang until timeout, while the Node
    // solver fallback resolves in a few seconds. Keep a longer budget for the
    // solver path itself (it may fetch/cache the EJS component first).
    streamLog('yt-dlp', cmdForLog(YT_DLP, args));
    let out;
    try {
      out = await execFileP(YT_DLP, args, { timeout: withJs ? 45000 : 15000 });
    } catch (e) {
      streamLog('yt-dlp', 'FAILED (' + (withJs ? 'js-solver' : 'fast') + '): ' + lastLine(e.stderr || e.message));
      throw e;
    }
    const first = out.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean)[0] || '';
    if (!isAllowedStreamUrl(first)) throw new Error('Could not resolve a playable stream URL');
    streamLog('yt-dlp', 'resolved ' + kind + ': ' + urlForLog(first));
    return first;
  }

  let promise;
  if (opts.forceJs) {
    promise = get(true).catch(function () { return get(false); });
  } else {
    promise = get(false).catch(function () { return get(true); });
  }
  promise = promise.then(function (streamUrl) {
    ytDirectCache.set(key, { url: streamUrl, expiresAt: Date.now() + (opts.live ? 2 * 60 * 1000 : YT_DIRECT_TTL_MS) });
    while (ytDirectCache.size > 200) ytDirectCache.delete(ytDirectCache.keys().next().value);
    return { url: streamUrl, key: key };
  });

  if (!opts.forceJs) {
    ytDirectPending.set(key, promise);
    const clear = function () { if (ytDirectPending.get(key) === promise) ytDirectPending.delete(key); };
    promise.then(clear, clear);
  }
  return promise;
}

// ============================================================
// YOUTUBE: WebCodecs stream over WebSocket
// ffmpeg reads the cached direct video and audio URLs as two inputs and muxes
// them into one MPEG-TS (H.264/H.265 video + AAC audio). The browser gets a
// single canvas/audio stream and the client keeps A/V in sync from one clock.
// ============================================================
async function streamYouTube(ws, videoId, quality, startAt, live, codec, userAgent) {
  // googlevideo CDN URLs can reject requests whose User-Agent does not match
  // the client that resolved them ("Server returned 403 Forbidden"), so replay
  // the browser's UA (yt-dlp's own downloads do the same).
  userAgent = String(userAgent || '').slice(0, 300);
  const q = ({ 360: 360, 480: 480, 720: 720, 1080: 1080 })[quality] || 720;
  const scale = ({ 360: '640:360', 480: '854:480', 720: '1280:720', 1080: '1920:1080' })[q];
  const rate = scaleBitrate(scale);
  codec = codec === 'h265' ? 'h265' : 'h264';
  live = !!live;
  const requestedStart = live ? 0 : parseStart(startAt);

  if (!capacityAvailable()) {
    sendJson(ws, { type: 'error', message: 'Server busy: too many active streams' });
    try { ws.close(); } catch (e) {}
    return;
  }

  let closed = false, attempt = null;
  const procs = [];
  const job = {
    stop: function () {
      if (closed) return;
      closed = true;
      procs.forEach(function (p) { killProc(p); });
      activeJobs.delete(job);
    },
  };
  activeJobs.add(job);

  const timers = [];
  let heartbeat = null;
  function startHeartbeat(message) {
    stopHeartbeat();
    let waited = 0;
    heartbeat = setInterval(function () {
      if (closed) return;
      waited += 8;
      sendJson(ws, { type: 'status', message: message + ' ' + waited + 's' });
    }, 8000);
  }
  function stopHeartbeat() {
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
  }
  function cleanup() {
    timers.forEach(clearTimeout);
    stopHeartbeat();
    if (attempt && attempt.pacer) { try { attempt.pacer.stop(); } catch (e) {} }
    job.stop();
  }

  function fail(message) {
    if (closed) return;
    sendJson(ws, { type: 'error', message: message });
    cleanup();
    try { ws.close(); } catch (e) {}
  }

  async function resolveSources(opts) {
    // Resolve video and audio concurrently: live streams can need yt-dlp's
    // slow JS-challenge solver, and extracting the two URLs sequentially
    // doubled the wait before ffmpeg could start.
    opts = Object.assign({ userAgent: userAgent }, opts || {});
    const results = await Promise.allSettled([
      resolveYouTubeDirect(videoId, 'video', q, opts),
      resolveYouTubeDirect(videoId, 'audio', null, opts),
    ]);
    if (results[0].status === 'rejected') {
      streamLog('youtube', 'video resolve failed for ' + videoId + ': ' + lastLine(results[0].reason && results[0].reason.message));
      throw results[0].reason;
    }
    // A video without an audio track is still watchable; keep going.
    if (results[1].status === 'rejected') {
      streamLog('youtube', 'audio resolve failed (continuing without audio): ' + lastLine(results[1].reason && results[1].reason.message));
    }
    const audio = results[1].status === 'fulfilled' ? results[1].value : null;
    return { video: results[0].value, audio: audio };
  }

  async function spawnStream(info, from, retried) {
    if (closed) return;
    const hdr = await probeHdrInfo(null, info.video.url, procs);
    streamLog('youtube', 'HDR probe done for video=' + videoId + ' ok=' + !!(hdr && hdr.ok) + ' retried=' + retried);
    if (closed) return;
    const args = ['-hide_banner', '-loglevel', 'error', '-fflags', '+genpts+discardcorrupt', '-analyzeduration', '2000000', '-probesize', '2000000'];
    // Hardware decode/upload (VA-API) happens on the input side, before -i.
    args.push.apply(args, hwaccelInputArgs());
    function addInput(url) {
      if (live) args.push.apply(args, liveInputArgs());
      else {
        if (from > 0) args.push('-ss', String(from));
        args.push('-re');
      }
      if (userAgent) args.push('-user_agent', userAgent);
      args.push.apply(args, FFMPEG_INPUT_SAFETY);
      args.push('-i', url);
    }
    addInput(info.video.url);
    if (info.audio) addInput(info.audio.url);
    args.push.apply(args, videoEncodeArgs(rate, scale, codec, info.audio ? 1 : 0, hdrVideoFilter(scale, hdr)));
    streamLog('youtube', 'ffmpeg spawn: ' + cmdForLog('ffmpeg', args));
    const ffmpeg = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    procs.push(ffmpeg);
    const a = { ffmpeg: ffmpeg, from: from, started: false, pacer: null };
    attempt = a;
    // Live HLS arrives in segment bursts (often 5s at once), and the browser
    // renders decoded frames immediately / schedules audio on a wall clock.
    // Sending a burst makes the picture skip ahead then freeze while audio
    // lags. Pace live PES by PTS (like the IPTV/Twitch live path) so frames
    // and audio arrive smoothly in real time.
    if (live) {
      a.pacer = createStreamPacer({
        send: function (data) { if (!closed && attempt === a) safeSend(ws, data); },
        pause: function () { try { ffmpeg.stdout.pause(); } catch (e) {} },
        resume: function () { try { ffmpeg.stdout.resume(); } catch (e) {} },
        maxBufferSeconds: 10.0,
        startTimeoutMs: 5000
      });
    }
    let errText = '';
    // Startup watchdog: if ffmpeg never produces output (dead URL, blocked
    // live input, hung reconnect loop), kill it so the client gets a clear
    // error quickly instead of a silent hang until its own timeout.
    const startupWatchdog = setTimeout(function () {
      if (closed || attempt !== a || a.started) return;
      errText = 'ffmpeg produced no data after 30s' + (errText ? ' (' + lastLine(errText) + ')' : '');
      killProc(ffmpeg);
    }, 30000);
    timers.push(startupWatchdog);

    let tsMode = null;
    let tsTail = null;
    ffmpeg.stdout.on('data', function (chunk) {
      if (closed || attempt !== a) return;
      if (!a.started) {
        a.started = true;
        clearTimeout(startupWatchdog);
        stopHeartbeat();
        // Tell the client where this stream actually begins (N seconds in).
        sendJson(ws, { type: 'offset', offset: from });
        sendJson(ws, { type: 'status', message: 'Streaming' });
        streamLog('youtube', 'first data received');
      }
      // Send only whole 188-byte MPEG-TS packets: a WebSocket message boundary
      // that splits a packet corrupts the client-side TS demux (it assumes
      // packets start at message boundaries), which eventually wedges the
      // WebCodecs decoder. Non-TS output passes through untouched.
      if (tsMode === null) tsMode = chunk.length && chunk[0] === 0x47 ? 'ts' : 'raw';
      if (tsMode === 'raw') { if (a.pacer) a.pacer.write(chunk); else safeSend(ws, chunk); return; }
      const buf = tsTail && tsTail.length ? Buffer.concat([tsTail, chunk]) : chunk;
      const whole = buf.length - (buf.length % 188);
      if (whole > 0) {
        const out = buf.subarray(0, whole);
        if (a.pacer) a.pacer.write(out); else safeSend(ws, out);
      }
      tsTail = whole < buf.length ? Buffer.from(buf.subarray(whole)) : null;
    });
    ffmpeg.stderr.on('data', function (d) { errText = (errText + d.toString()).slice(-2000); streamLog('youtube', 'ffmpeg stderr: ' + redactSensitiveText(d.toString().trim())); });
    ffmpeg.on('error', function (e) {
      streamLog('youtube', 'ffmpeg spawn error: ' + (e.message || e).slice(0, 200));
      errText = e.message;
      try { ffmpeg.stdout.destroy(); } catch (err) {}
    });
    ffmpeg.on('close', function (code) {
      streamLog('youtube', 'ffmpeg exited code=' + code + ' started=' + a.started);
      clearTimeout(startupWatchdog);
      if (closed || attempt !== a) return;
      if (a.pacer) { try { a.pacer.stop(); } catch (e) {} a.pacer = null; }
      if (!a.started) {
        // Cached URLs may have expired or been rejected: re-resolve both once
        // with the JS solver and retry from the same offset.
        invalidateYouTubeDirect(info.video.key, info.video.url);
        if (info.audio) invalidateYouTubeDirect(info.audio.key, info.audio.url);
        if (!retried) {
          resolveSources({ refresh: true, forceJs: true, live: live })
            .then(function (fresh) { if (!closed) return spawnStream(fresh, from, true); })
            .catch(function (e) {
              fail(lastLine(e.message) || 'Could not resolve YouTube video stream');
            });
          return;
        }
        return fail(lastLine(errText) || ('Could not start YouTube video stream (ffmpeg code ' + code + ')'));
      }
      if (code !== 0) {
        invalidateYouTubeDirect(info.video.key, info.video.url);
        if (info.audio) invalidateYouTubeDirect(info.audio.key, info.audio.url);
        sendJson(ws, { type: 'error', message: lastLine(errText) || ('Video stream interrupted (code ' + code + ')') });
      }
      cleanup();
      try { ws.close(); } catch (e) {}
    });
  }

  ws.on('close', cleanup);
  ws.on('error', cleanup);
  sendJson(ws, { type: 'status', message: 'Resolving YouTube video...' });
  // Keep the client informed while resolution runs: live streams can need
  // yt-dlp's JS-challenge solver, which takes far longer than the client's
  // silent-stream watchdog. The heartbeat statuses reset that watchdog.
  startHeartbeat('Resolving YouTube video\u2026');

  let info;
  try {
    info = await resolveSources({ live: live });
  } catch (e) {
    fail(lastLine(e.message) || 'Could not resolve YouTube video stream');
    return;
  }
  if (closed) return;
  spawnStream(info, requestedStart, false).catch(function (e) {
    fail(lastLine(e && e.message) || 'Could not start YouTube video stream');
  });
}

// ============================================================
// WEBSOCKET: upgrade handling
// ============================================================
const wss = new WebSocketServer({ noServer: true, perMessageDeflate: true });
let server = null;

// Browsers cannot set the Origin header from page script; cross-site
// WebSocket pages send their own site origin. Require it to match the Host
// (allowing non-browser clients that omit Origin). This blocks cross-site
// WebSocket hijacking when the cookie is sent or AUTH_TOKEN is unset.
function originAllowed(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch (e) { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const originLower = u.origin.toLowerCase();
  const originHost = u.host.toLowerCase();
  if (ALLOWED_ORIGINS.some(function (o) { return o === originLower || o === originHost; })) return true;
  const hosts = [];
  if (req.headers.host) hosts.push(String(req.headers.host));
  if (req.headers['x-forwarded-host']) hosts.push(String(req.headers['x-forwarded-host']).split(',')[0].trim());
  if (req.headers['x-original-host']) hosts.push(String(req.headers['x-original-host']).split(',')[0].trim());
  if (req.headers.forwarded) {
    const m = /(?:^|[;,])\s*host=("?)([^";,]+)\1/i.exec(String(req.headers.forwarded));
    if (m) hosts.push(m[2].trim());
  }
  if (hosts.some(function (h) { return h.toLowerCase() === originHost; })) return true;
  // Reverse proxies that rewrite Host without forwarding the original host:
  // Chromium's Fetch Metadata tells us the request came from our own page.
  // Browsers control this header, so a cross-site page cannot forge it.
  const site = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  return site === 'same-origin';
}

function handleUpgrade(req, socket, head) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { socket.destroy(); return; }
  if (url.pathname !== '/ws/stream') { socket.destroy(); return; }
  const limited = wsRateLimit.allow(clientIp(req));
  if (!limited.ok) {
    try { socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nRetry-After: ' + limited.retryAfter + '\r\n\r\n'); } catch (e) {}
    return;
  }
  if (!originAllowed(req)) {
    try { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); } catch (e) {}
    return;
  }
  if (!isAuthedUpgrade(req, url.searchParams.get('auth'))) {
    try { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); } catch (e) {}
    return;
  }
  wss.handleUpgrade(req, socket, head, function (ws) { wss.emit('connection', ws, req); });
}

wss.on('connection', function (ws, req) {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { try { ws.close(); } catch (err) {} return; }
  const channelOrUrl = String(url.searchParams.get('channel') || url.searchParams.get('url') || '');
  const channelOrUrlForLog = /^https?:\/\//i.test(channelOrUrl) ? urlForLog(channelOrUrl) : channelOrUrl;
  const videoId = String(url.searchParams.get('video') || '');
  const iptvToken = String(url.searchParams.get('iptv') || '');
  const stremioToken = String(url.searchParams.get('stremio') || '');
  const quality = parseInt(url.searchParams.get('quality'), 10) || 720;
  const qualMap = { 360: '640:360', 480: '854:480', 720: '1280:720', 1080: '1920:1080' };
  const scale = qualMap[quality] || '1280:720';
  const codec = String(url.searchParams.get('codec') || 'h264');
  if (codec !== 'h264' && codec !== 'h265') {
    // Stale cached pages may still request a codec that no longer exists.
    // Send an explicit error instead of silently hanging the socket, so the
    // client shows a message instead of "Starting stream…" forever.
    sendJson(ws, { type: 'error', message: 'Unsupported codec; only H.264/H.265 are supported — reload the page' });
    try { ws.close(); } catch (e) {}
    return;
  }

  streamLog('ws', 'request video=' + (videoId || '-') + ' channel=' + channelOrUrlForLog + ' iptv=' + (iptvToken ? 'token' : '-') +
    ' stremio=' + (stremioToken ? 'token' : '-') + ' quality=' + quality + ' codec=' + codec +
    ' start=' + (url.searchParams.get('start') || '0') + ' live=' + (url.searchParams.get('live') === '1' ? '1' : '0') +
    ' ua=' + JSON.stringify(String(req.headers['user-agent'] || '')));

  if (stremioToken) {
    stremio.streamOverWebSocket(ws, stremioToken, scale, codec, parseStart(url.searchParams.get('start')), req.userId);
    return;
  }

  if (iptvToken) {
    streamIptv(ws, iptvToken, scale, codec, parseStart(url.searchParams.get('start')), req.userId);
    return;
  }

  if (videoId) {
    if (!isYouTubeId(videoId)) {
      sendJson(ws, { type: 'error', message: 'Invalid ?video= id' });
      try { ws.close(); } catch (e) {}
      return;
    }
    const ua = String(req.headers['user-agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36').slice(0, 300);
    streamYouTube(ws, videoId, quality, url.searchParams.get('start'), url.searchParams.get('live') === '1', codec, ua);
    return;
  }

  if (!channelOrUrl) {
    sendJson(ws, { type: 'error', message: 'Missing ?channel=, ?url=, ?video=, ?iptv= or ?stremio=' });
    try { ws.close(); } catch (e) {}
    return;
  }

  streamChannelOrUrl(ws, channelOrUrl, scale, codec, req);
});

// ============================================================
// LIFECYCLE
// ============================================================
function start(port, host, opts) {
  if (server) return Promise.resolve(server);
  opts = opts || {};
  const listenPort = port != null ? port : PORT;
  const listenHost = host != null ? host : HOST;
  // Probe VA-API support once at startup if enabled, and wait for it to complete
  // so that the first request doesn't race with the probe.
  const probePromise = (FFMPEG_HWACCEL === 'vaapi') ? probeVaapiSupport() : Promise.resolve();
  return probePromise.then(function () {
    return new Promise(function (resolve, reject) {
    const s = http.createServer(app);
    s.on('upgrade', handleUpgrade);
    function onError(err) {
      s.removeListener('listening', onListening);
      reject(err);
    }
    function onListening() {
      s.removeListener('error', onError);
      server = s;
      const addr = s.address();
      const actualPort = typeof addr === 'string' ? '' : addr.port;
      console.log('Tesla Browser Bypass running on http://' + listenHost + ':' + actualPort);
      console.log('Static files served from: ' + PUBLIC_DIR);
      console.log('YouTube catalog source: ' + ytSource() + (AUTH_TOKEN ? ' | auth enabled' : '') + ' | max streams: ' + MAX_STREAMS);
      if (opts.warm !== false) getCatalog('').catch(function () {});
      resolve(s);
    }
    s.once('error', onError);
    s.once('listening', onListening);
    s.listen(listenPort, listenHost);
  });
  });
}

function stop() {
  return new Promise(function (resolve) {
    for (const job of Array.from(activeJobs)) { try { job.stop(); } catch (e) {} }
    for (const p of Array.from(helperProcs)) killProc(p);
    streamHub.clear();
    for (const ws of wss.clients) { try { ws.terminate(); } catch (e) {} }
    if (!server) return resolve();
    const s = server;
    server = null;
    let done = false;
    function finish() { if (done) return; done = true; resolve(); }
    try { s.close(finish); } catch (e) { return finish(); }
    if (typeof s.closeAllConnections === 'function') { try { s.closeAllConnections(); } catch (e) {} }
    const t = setTimeout(finish, 2000);
    if (t.unref) t.unref();
  });
}

if (require.main === module) {
  let stopping = false;
  function shutdown(signal) {
    if (stopping) return;
    stopping = true;
    console.log('Received ' + signal + ', shutting down...');
    const t = setTimeout(function () { process.exit(0); }, 3000);
    if (t.unref) t.unref();
    stop().then(function () { process.exit(0); }, function () { process.exit(0); });
  }
  process.on('SIGTERM', function () { shutdown('SIGTERM'); });
  process.on('SIGINT', function () { shutdown('SIGINT'); });
  process.on('unhandledRejection', function (err) { console.error('Unhandled rejection:', err); });
  start().catch(function (e) { console.error('Failed to start:', e); process.exit(1); });
}

// ============================================================
// ERROR HANDLER (body parser / unexpected errors)
// ============================================================
app.use(function (err, req, res, next) {
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Body too large' });
  console.error('Request error:', err && err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

module.exports = {
  app: app,
  wss: wss,
  start: start,
  stop: stop,
  isYouTubeId: isYouTubeId,
  isAllowedStreamUrl: isAllowedStreamUrl,
  sanitizeChannel: sanitizeChannel,
  parseStart: parseStart,
  scaleBitrate: scaleBitrate,
  authCookieValue: authCookieValue,
  parseCookies: parseCookies,
  safeNext: safeNext,
  originAllowed: originAllowed,
  redactSensitiveText: redactSensitiveText,
};
