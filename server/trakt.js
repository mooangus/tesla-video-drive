'use strict';

// ============================================================
// TRAKT: PKCE + device-code OAuth, watch history and playback progress
// All Trakt tokens stay on the server (SQLite, per signed-in user).
// The browser only receives account summary, normalized history/progress
// and playback progress flips. PKCE authorization codes are exchanged with
// a server-side code_verifier; the device-code flow remains available for
// TVs and limited-input devices. Access tokens are refreshed automatically;
// Trakt refresh tokens are single-use and rotated on every refresh.
// ============================================================
const crypto = require('crypto');
const express = require('express');
const QRCode = require('qrcode');

const API_BASE = 'https://api.trakt.tv';
const AUTH_BASE = 'https://auth.trakt.tv';
const USER_AGENT = 'TeslaVideoDrive/1.0';
const SNAPSHOT_TTL_MS = 60 * 1000;
const DEVICE_FLOW_MAX = 100;
const DEVICE_FLOW_TTL_MS = 15 * 60 * 1000;
const PKCE_FLOW_MAX = 100;
const PKCE_FLOW_TTL_MS = 10 * 60 * 1000;
const SEARCH_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_MISS_TTL_MS = 5 * 60 * 1000;
const MAX_WATCHED_PROGRESS_PAGES = 10;

function normText(value) {
  return String(value == null ? '' : value)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['\u2018\u2019`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function titleKeys(value) {
  const base = normText(value);
  if (!base) return [];
  const keys = [];
  function add(k) { if (k && keys.indexOf(k) < 0) keys.push(k); }
  add(base);
  add(base.replace(/^the /, ''));
  // Provider titles are often "Movie Name (2020)" or already include the year.
  add(base.replace(/\s+(?:19|20)\d{2}$/, ''));
  add(base.replace(/^the /, '').replace(/\s+(?:19|20)\d{2}$/, ''));
  return keys;
}

function normYear(value) {
  const m = /(?:^|\D)((?:19|20)\d{2})(?:\D|$)/.exec(String(value == null ? '' : value));
  return m ? parseInt(m[1], 10) : null;
}

function cleanIds(raw, allowed) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  (allowed || ['trakt', 'slug', 'imdb', 'tmdb', 'tvdb']).forEach(function (key) {
    const v = raw[key];
    if (v == null || v === '') return;
    if (key === 'trakt' || key === 'tmdb' || key === 'tvdb') {
      const n = parseInt(v, 10);
      if (Number.isFinite(n) && n > 0) out[key] = n;
    } else {
      const s = String(v).trim().slice(0, 120);
      if (s) out[key] = s;
    }
  });
  return out;
}

function hasAnyId(ids) {
  return !!(ids && (ids.trakt || ids.imdb || ids.slug || ids.tmdb || ids.tvdb));
}

function posterFrom(raw) {
  const imgs = raw && raw.images;
  if (!imgs || typeof imgs !== 'object') return '';
  const list = Array.isArray(imgs.poster) ? imgs.poster : [];
  for (const p of list) {
    if (typeof p === 'string' && /^https?:\/\//i.test(p)) return p.slice(0, 1000);
  }
  return '';
}

function cleanTitle(value, max) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 240);
}

function responseJson(res) {
  if (res && typeof res.json === 'function') return res.json().catch(function () { return null; });
  if (res && typeof res.text === 'function') {
    return res.text().then(function (text) {
      if (!text) return null;
      try { return JSON.parse(text); } catch (e) { return null; }
    });
  }
  return Promise.resolve(null);
}

function cleanRedirectUri(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.hash) return '';
    return s;
  } catch (e) {
    return '';
  }
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function createTrakt(options) {
  options = options || {};
  const store = options.store;
  if (!store
      || typeof store.getAccount !== 'function'
      || typeof store.upsertAccount !== 'function'
      || typeof store.updateTokens !== 'function'
      || typeof store.deleteAccount !== 'function') {
    throw new Error('createTrakt requires a per-user store');
  }
  const clientId = options.clientId != null ? String(options.clientId) : String(process.env.TRAKT_CLIENT_ID || '').trim();
  const clientSecret = options.clientSecret != null ? String(options.clientSecret) : String(process.env.TRAKT_CLIENT_SECRET || '').trim();
  const configuredRedirectUri = cleanRedirectUri(options.redirectUri || process.env.TRAKT_REDIRECT_URI || '');
  const legacyRedirectUri = configuredRedirectUri || 'urn:ietf:wg:oauth:2.0:oob';
  const fetchImpl = options.fetch || function (url, init) { return fetch(url, init); };
  const hooks = { getIptvCatalog: null };

  const pkceFlows = new Map(); // state -> pending/completed PKCE flow
  const deviceFlows = new Map(); // id -> pending device flow
  const refreshPending = new Map(); // userId -> refresh promise
  const snapshotCache = new Map(); // userId -> { expiresAt, promise }
  const searchCache = new Map(); // key -> { expiresAt, value }
  const episodeLookupCache = new Map(); // key -> { expiresAt, value }

  function configured() { return !!clientId; }

  function apiHeaders(token) {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'trakt-api-version': '2',
      'trakt-api-key': clientId,
    };
    if (token) headers.Authorization = 'Bearer ' + token;
    return headers;
  }

  function authHeaders() {
    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'trakt-api-version': '2',
      'trakt-api-key': clientId,
    };
    return headers;
  }

  async function request(url, init) {
    try {
      return await fetchImpl(url, init);
    } catch (e) {
      const err = new Error('Could not reach Trakt');
      err.httpStatus = 502;
      throw err;
    }
  }

  function publicAccount(rec) {
    if (!rec) return null;
    const user = rec.user || {};
    return {
      username: cleanTitle(user.username, 80),
      name: cleanTitle(user.name, 120),
      joinedAt: cleanTitle(user.joinedAt, 40),
    };
  }

  function invalidateUser(userId) {
    const uid = String(userId || '');
    snapshotCache.delete(uid);
    // Search/episode caches keyed per user are safe to keep; they only hold
    // public Trakt media IDs. Pending flows are dropped when disconnecting.
  }

  function originFromRequest(req) {
    const headers = (req && req.headers) || {};
    const origin = String(headers.origin || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\/[^\s/]+$/i.test(origin)) {
      try {
        const u = new URL(origin);
        if (!u.username && !u.password && !u.search && !u.hash && u.pathname === '/') return u.origin;
      } catch (e) {}
    }
    const rawHost = String(headers['x-forwarded-host'] || headers.host || '').split(',')[0].trim();
    if (!rawHost || /[\s/\\@?#]/.test(rawHost)) return '';
    let proto = String(headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto !== 'https' && proto !== 'http') proto = req && req.secure ? 'https' : 'http';
    try {
      const u = new URL(proto + '://' + rawHost);
      if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return '';
      return u.origin;
    } catch (e) {
      return '';
    }
  }

  function redirectUriForRequest(req) {
    if (configuredRedirectUri) return configuredRedirectUri;
    const origin = originFromRequest(req);
    if (!origin) return '';
    const uri = cleanRedirectUri(origin + '/api/trakt/callback');
    if (!uri) return '';
    // Trakt/PKCE guidance requires https outside local development.
    if (/^https:/i.test(uri)) return uri;
    if (/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\//i.test(uri)) return uri;
    return '';
  }

  function prunePkceFlows() {
    const now = Date.now();
    for (const [state, flow] of pkceFlows) {
      if (!flow || flow.expiresAt <= now) pkceFlows.delete(state);
    }
    while (pkceFlows.size >= PKCE_FLOW_MAX) {
      const oldest = pkceFlows.keys().next().value;
      if (oldest == null) break;
      pkceFlows.delete(oldest);
    }
  }

  function callbackPage(title, message, linkPath) {
    const safeTitle = escapeHtml(title);
    const safeMessage = escapeHtml(message);
    const link = linkPath === '/iptv/' || linkPath === '/stremio/' ? linkPath : '/';
    const label = link === '/iptv/' ? 'Open IPTV' : (link === '/stremio/' ? 'Open Stremio' : 'Open Tesla Video Drive');
    return '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>' + safeTitle + ' \u2014 Tesla Video Drive</title>'
      + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:22px;'
      + 'background:#07070d;color:#f0f0f6;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Arial,sans-serif}'
      + '.card{width:min(420px,100%);background:#101019;border:1px solid #22222e;border-radius:22px;padding:28px 24px}'
      + 'h1{font-size:22px;margin:0 0 10px}p{color:#a8a8bc;font-size:14px;line-height:1.55;margin:0 0 20px}'
      + 'a{display:inline-flex;align-items:center;justify-content:center;height:46px;padding:0 22px;border-radius:23px;'
      + 'background:linear-gradient(135deg,#8b5cf6,#c26bff);color:#fff;font-weight:700;text-decoration:none}</style>'
      + '</head><body><main class="card"><h1>' + safeTitle + '</h1><p>' + safeMessage + '</p>'
      + '<a href="' + link + '">' + label + '</a></main></body></html>';
  }

  function deleteAccount(userId) {
    const uid = String(userId || '');
    if (!uid) return;
    try { store.deleteAccount(uid); } catch (e) {}
    invalidateUser(uid);
  }

  function authExpiredError() {
    const err = new Error('Trakt session expired \u2014 reconnect Trakt');
    err.authExpired = true;
    err.httpStatus = 401;
    return err;
  }

  function notConnectedError() {
    const err = new Error('Trakt is not connected');
    err.notConnected = true;
    err.httpStatus = 409;
    return err;
  }

  async function refreshAccessToken(userId, force) {
    const uid = String(userId || '');
    const rec = store.getAccount(uid);
    if (!rec) throw notConnectedError();
    if (!force && rec.accessToken && rec.expiresAt && rec.expiresAt > Date.now() + 60000) {
      return rec.accessToken;
    }
    if (!rec.refreshToken) {
      deleteAccount(uid);
      throw authExpiredError();
    }
    if (refreshPending.has(uid)) return refreshPending.get(uid);
    const pending = (async function () {
      const body = {
        refresh_token: rec.refreshToken,
        client_id: clientId,
        redirect_uri: cleanRedirectUri(rec.user && rec.user.redirectUri) || legacyRedirectUri,
        grant_type: 'refresh_token',
      };
      if (clientSecret) body.client_secret = clientSecret;
      const r = await request(AUTH_BASE + '/oauth/token', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      const data = await responseJson(r);
      if (!r.ok || !data || !data.access_token) {
        const status = Number(r.status) || 0;
        if (status === 400 || status === 401 || status === 403) {
          deleteAccount(uid);
          throw authExpiredError();
        }
        const err = new Error('Trakt token refresh failed');
        err.httpStatus = 502;
        throw err;
      }
      const nextRefresh = data.refresh_token || rec.refreshToken;
      const expiresAt = Date.now() + (Number(data.expires_in) > 0 ? Number(data.expires_in) : 7 * 24 * 3600) * 1000;
      const scope = data.scope || rec.scope || '';
      try {
        store.updateTokens(uid, {
          accessToken: data.access_token,
          refreshToken: nextRefresh,
          expiresAt: expiresAt,
          scope: scope,
        });
      } catch (e) {}
      return data.access_token;
    })();
    refreshPending.set(uid, pending);
    try {
      return await pending;
    } finally {
      if (refreshPending.get(uid) === pending) refreshPending.delete(uid);
    }
  }

  async function traktApi(userId, method, path, opts) {
    opts = opts || {};
    const uid = String(userId || '');
    let attempt = 0;
    while (attempt < 2) {
      const token = await refreshAccessToken(uid, attempt > 0);
      const qs = opts.query ? new URLSearchParams(opts.query).toString() : '';
      const url = API_BASE + path + (qs ? '?' + qs : '');
      const init = {
        method: method || 'GET',
        headers: apiHeaders(token),
        signal: AbortSignal.timeout(20000),
      };
      if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
      const r = await request(url, init);
      if (r.status === 401 && attempt === 0) {
        attempt++;
        continue;
      }
      const data = await responseJson(r);
      if (r.status === 401) {
        deleteAccount(uid);
        throw authExpiredError();
      }
      if (!r.ok) {
        const err = new Error('Trakt API request failed (' + r.status + ')');
        err.httpStatus = r.status === 404 ? 404 : 502;
        err.upstreamStatus = r.status;
        err.body = data;
        throw err;
      }
      return data;
    }
    throw authExpiredError();
  }

  // ---------- device-code OAuth ----------
  function pruneDeviceFlows() {
    const now = Date.now();
    deviceFlows.forEach(function (flow, id) {
      if (!flow || flow.expiresAt <= now) deviceFlows.delete(id);
    });
    while (deviceFlows.size >= DEVICE_FLOW_MAX) {
      deviceFlows.delete(deviceFlows.keys().next().value);
    }
  }

  async function fetchTraktProfile(accessToken) {
    const r = await request(API_BASE + '/users/settings', {
      method: 'GET',
      headers: apiHeaders(accessToken),
      signal: AbortSignal.timeout(15000),
    });
    const data = await responseJson(r);
    if (!r.ok || !data || !data.user) return {};
    const user = data.user;
    return {
      username: cleanTitle(user.username, 80),
      name: cleanTitle(user.name, 120),
      joinedAt: cleanTitle(user.joined_at, 40),
      ids: cleanIds(user.ids),
    };
  }

  function storeTokens(userId, tokenData, profile, usedRedirectUri) {
    const expiresAt = Date.now() + (Number(tokenData.expires_in) > 0 ? Number(tokenData.expires_in) : 7 * 24 * 3600) * 1000;
    const user = Object.assign({}, profile || {});
    const storedRedirect = cleanRedirectUri(usedRedirectUri);
    if (storedRedirect) user.redirectUri = storedRedirect;
    store.upsertAccount(userId, {
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token || '',
      expiresAt: expiresAt,
      scope: tokenData.scope || '',
      user: user,
    });
    invalidateUser(userId);
  }

  // ---------- history / progress snapshot ----------
  async function safeList(promise) {
    try {
      const value = await promise;
      return Array.isArray(value) ? value : [];
    } catch (e) {
      if (e && e.authExpired) throw e;
      if (e && e.notConnected) throw e;
      return [];
    }
  }

  async function fetchProgressWatched(userId) {
    const out = [];
    for (let page = 1; page <= MAX_WATCHED_PROGRESS_PAGES; page++) {
      let list;
      try {
        list = await traktApi(userId, 'GET', '/sync/progress/watched', {
          query: { extended: 'full,images', page: String(page), limit: '100' },
        });
      } catch (e) {
        if (e && e.authExpired) throw e;
        break;
      }
      if (!Array.isArray(list) || !list.length) break;
      for (const row of list) out.push(row);
      if (list.length < 100) break;
    }
    return out;
  }

  function parseEpisodeRef(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const season = parseInt(raw.season, 10);
    const number = parseInt(raw.number, 10);
    if (!Number.isFinite(season) || !Number.isFinite(number)) return null;
    return {
      season: season,
      number: number,
      title: cleanTitle(raw.title, 200),
      ids: cleanIds(raw.ids),
      runtime: Number(raw.runtime) > 0 ? Number(raw.runtime) : 0,
    };
  }

  function normalizeMoviePayload(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const ids = cleanIds(raw.ids);
    if (!hasAnyId(ids) || !raw.title) return null;
    return {
      ids: ids,
      traktId: ids.trakt || null,
      imdb: ids.imdb || '',
      title: cleanTitle(raw.title, 240),
      year: Number(raw.year) || null,
      runtime: Number(raw.runtime) > 0 ? Number(raw.runtime) : 0,
      poster: posterFrom(raw),
    };
  }

  function normalizeShowPayload(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const ids = cleanIds(raw.ids);
    if (!hasAnyId(ids) || !raw.title) return null;
    return {
      ids: ids,
      traktId: ids.trakt || null,
      imdb: ids.imdb || '',
      title: cleanTitle(raw.title, 240),
      year: Number(raw.year) || null,
      poster: posterFrom(raw),
    };
  }

  function mergeMovie(map, raw, extra) {
    const base = normalizeMoviePayload(raw);
    if (!base) return null;
    const key = base.traktId ? 't' + base.traktId : (base.imdb ? 'i' + base.imdb : 'x' + base.title + '|' + (base.year || ''));
    let rec = map.get(key);
    if (!rec) {
      rec = Object.assign({}, base, {
        watched: false, plays: 0, lastWatchedAt: '',
        progress: 0, pausedAt: '', resume: null,
      });
      map.set(key, rec);
    } else {
      if (!rec.poster && base.poster) rec.poster = base.poster;
      if (!rec.year && base.year) rec.year = base.year;
      if (!rec.runtime && base.runtime) rec.runtime = base.runtime;
    }
    if (extra) Object.assign(rec, extra);
    return rec;
  }

  function mergeShow(map, raw, extra) {
    const base = normalizeShowPayload(raw);
    if (!base) return null;
    const key = base.traktId ? 't' + base.traktId : (base.imdb ? 'i' + base.imdb : 'x' + base.title + '|' + (base.year || ''));
    let rec = map.get(key);
    if (!rec) {
      rec = Object.assign({}, base, {
        watched: false, plays: 0, lastWatchedAt: '',
        aired: null, completed: null, nextEpisode: null, lastEpisode: null,
        playbackEpisodes: [],
      });
      map.set(key, rec);
    } else {
      if (!rec.poster && base.poster) rec.poster = base.poster;
      if (!rec.year && base.year) rec.year = base.year;
      if (!rec.imdb && base.imdb) rec.imdb = base.imdb;
      if (!rec.ids || (!rec.ids.trakt && base.ids.trakt)) rec.ids = Object.assign({}, base.ids, rec.ids || {});
    }
    if (extra) Object.assign(rec, extra);
    return rec;
  }

  function buildIndexes(snap) {
    const moviesByTitle = new Map();
    const showsByTitle = new Map();
    const moviesByImdb = new Map();
    const moviesByTrakt = new Map();
    const showsByImdb = new Map();
    const showsByTrakt = new Map();

    function pushTitle(map, key, rec) {
      let list = map.get(key);
      if (!list) { list = []; map.set(key, list); }
      if (list.indexOf(rec) < 0) list.push(rec);
    }

    snap.movieList.forEach(function (rec) {
      titleKeys(rec.title).forEach(function (k) { pushTitle(moviesByTitle, k, rec); });
      if (rec.imdb) moviesByImdb.set(rec.imdb, rec);
      if (rec.traktId) moviesByTrakt.set(rec.traktId, rec);
    });
    snap.showList.forEach(function (rec) {
      titleKeys(rec.title).forEach(function (k) { pushTitle(showsByTitle, k, rec); });
      if (rec.imdb) showsByImdb.set(rec.imdb, rec);
      if (rec.traktId) showsByTrakt.set(rec.traktId, rec);
    });
    snap.index = {
      moviesByTitle: moviesByTitle,
      showsByTitle: showsByTitle,
      moviesByImdb: moviesByImdb,
      moviesByTrakt: moviesByTrakt,
      showsByImdb: showsByImdb,
      showsByTrakt: showsByTrakt,
    };
  }

  async function buildSnapshot(userId) {
    const query = { extended: 'full,images' };
    const results = await Promise.all([
      safeList(traktApi(userId, 'GET', '/sync/watched/movies', { query: query })),
      safeList(traktApi(userId, 'GET', '/sync/watched/shows', { query: query })),
      safeList(traktApi(userId, 'GET', '/sync/playback', { query: query })),
      fetchProgressWatched(userId).catch(function (e) {
        if (e && (e.authExpired || e.notConnected)) throw e;
        return [];
      }),
    ]);
    const watchedMovies = results[0];
    const watchedShows = results[1];
    const playback = results[2];
    const progressWatched = results[3];

    const movieMap = new Map();
    const showMap = new Map();

    watchedMovies.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      mergeMovie(movieMap, row.movie, {
        watched: true,
        plays: Number(row.plays) || 0,
        lastWatchedAt: cleanTitle(row.last_watched_at, 40),
      });
    });

    const playbackMovies = [];
    const playbackEpisodes = [];
    playback.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      const progress = Math.max(0, Math.min(100, Number(row.progress) || 0));
      const pausedAt = cleanTitle(row.paused_at, 40);
      if (row.type === 'movie' || row.movie) {
        const rec = mergeMovie(movieMap, row.movie, {
          progress: progress,
          pausedAt: pausedAt,
        });
        if (rec) {
          rec.progress = progress;
          rec.pausedAt = pausedAt;
          rec.resume = rec.runtime > 0 ? Math.round(rec.runtime * 60 * progress / 100) : null;
          playbackMovies.push(rec);
        }
      } else if (row.episode || row.show) {
        const ep = parseEpisodeRef(row.episode);
        if (!ep) return;
        const show = mergeShow(showMap, row.show, {});
        if (!show) return;
        const entry = {
          progress: progress,
          pausedAt: pausedAt,
          episode: ep,
          runtime: Number(row.episode && row.episode.runtime) > 0 ? Number(row.episode.runtime) : 0,
          show: show,
          resume: null,
        };
        entry.resume = entry.runtime > 0 ? Math.round(entry.runtime * 60 * progress / 100) : null;
        playbackEpisodes.push(entry);
        show.playbackEpisodes.push(entry);
        if (!show.poster && row.show) {
          const poster = posterFrom(row.show);
          if (poster) show.poster = poster;
        }
      }
    });

    watchedShows.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      mergeShow(showMap, row.show, {
        watched: true,
        plays: Number(row.plays) || 0,
        lastWatchedAt: cleanTitle(row.last_watched_at, 40),
      });
    });

    progressWatched.forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      const show = mergeShow(showMap, row.show, {});
      if (!show) return;
      const p = row.progress && typeof row.progress === 'object' ? row.progress : {};
      show.watched = true;
      show.aired = Number(p.aired) || 0;
      show.completed = Number(p.completed) || 0;
      show.nextEpisode = parseEpisodeRef(p.next_episode);
      show.lastEpisode = parseEpisodeRef(p.last_episode);
      if (p.last_watched_at) show.lastWatchedAt = cleanTitle(p.last_watched_at, 40);
    });

    const movieList = Array.from(movieMap.values());
    const showList = Array.from(showMap.values());
    showList.forEach(function (show) {
      show.playbackEpisodes.sort(function (a, b) {
        return String(b.pausedAt || '').localeCompare(String(a.pausedAt || ''));
      });
    });

    const snap = {
      fetchedAt: Date.now(),
      movieList: movieList,
      showList: showList,
      playbackMovies: playbackMovies,
      playbackEpisodes: playbackEpisodes,
      watchedMovies: watchedMovies,
      watchedShows: watchedShows,
      showProgress: new Map(),
    };
    buildIndexes(snap);
    return snap;
  }

  function getSnapshot(userId) {
    const uid = String(userId || '');
    if (!store.getAccount(uid)) return Promise.reject(notConnectedError());
    const cached = snapshotCache.get(uid);
    if (cached && cached.expiresAt > Date.now()) return cached.promise;
    const promise = buildSnapshot(uid);
    const entry = { expiresAt: Date.now() + SNAPSHOT_TTL_MS, promise: promise };
    snapshotCache.set(uid, entry);
    promise.catch(function () {
      if (snapshotCache.get(uid) === entry) snapshotCache.delete(uid);
    });
    return promise;
  }

  async function withSnapshot(userId, fn) {
    if (!store.getAccount(userId)) return null;
    try {
      const snap = await getSnapshot(userId);
      return await fn(snap);
    } catch (e) {
      return null;
    }
  }

  function normalizeShowProgress(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const seasons = [];
    const epMap = new Map();
    (Array.isArray(raw.seasons) ? raw.seasons : []).forEach(function (s) {
      if (!s || typeof s !== 'object') return;
      const seasonNum = parseInt(s.number, 10);
      if (!Number.isFinite(seasonNum)) return;
      const episodes = [];
      (Array.isArray(s.episodes) ? s.episodes : []).forEach(function (e) {
        if (!e || typeof e !== 'object') return;
        const epNum = parseInt(e.number, 10);
        if (!Number.isFinite(epNum)) return;
        const stats = e.stats && typeof e.stats === 'object' ? e.stats : {};
        const info = {
          number: epNum,
          completed: !!e.completed,
          lastWatchedAt: cleanTitle(e.last_watched_at, 40),
          plays: Number(stats.play_count) || 0,
        };
        episodes.push(info);
        epMap.set(seasonNum + ':' + epNum, info);
      });
      seasons.push({
        number: seasonNum,
        aired: Number(s.aired) || 0,
        completed: Number(s.completed) || 0,
        episodes: episodes,
      });
    });
    return {
      aired: Number(raw.aired) || 0,
      completed: Number(raw.completed) || 0,
      lastWatchedAt: cleanTitle(raw.last_watched_at, 40),
      nextEpisode: parseEpisodeRef(raw.next_episode),
      lastEpisode: parseEpisodeRef(raw.last_episode),
      seasons: seasons,
      epMap: epMap,
    };
  }

  async function getShowProgress(userId, snap, show) {
    if (!show || !show.ids) return null;
    const id = show.traktId || show.imdb;
    if (!id) return null;
    const key = String(id);
    if (snap.showProgress.has(key)) {
      try { return await snap.showProgress.get(key); } catch (e) { return null; }
    }
    const promise = traktApi(userId, 'GET', '/shows/' + encodeURIComponent(key) + '/progress/watched', {
      query: { hidden: 'true', specials: 'true', extended: 'full' },
    }).then(function (raw) {
      return normalizeShowProgress(raw);
    });
    snap.showProgress.set(key, promise);
    try {
      return await promise;
    } catch (e) {
      snap.showProgress.delete(key);
      return null;
    }
  }

  function matchTitleCandidates(map, name) {
    const out = [];
    titleKeys(name).forEach(function (key) {
      const list = map.get(key);
      if (!list) return;
      list.forEach(function (rec) {
        if (out.indexOf(rec) < 0) out.push(rec);
      });
    });
    return out;
  }

  function pickBest(candidates, year) {
    if (!candidates.length) return null;
    const target = normYear(year);
    const scored = candidates.map(function (rec) {
      const recYear = Number(rec.year) || null;
      let score = 0;
      if (target && recYear) {
        const diff = Math.abs(target - recYear);
        score = diff === 0 ? 0 : (diff === 1 ? 1 : 50);
      }
      if (!rec.watched && !rec.progress) score += 2;
      if (rec.progress > 0) score -= 0.5;
      const ts = Date.parse(rec.lastWatchedAt || '') || 0;
      return { rec: rec, score: score, ts: ts, plays: rec.plays || 0 };
    }).sort(function (a, b) {
      return a.score - b.score || b.ts - a.ts || b.plays - a.plays;
    });
    if (target && scored[0].score >= 50 && scored.length > 1) {
      // A single title match with an unrelated year is still likely the same
      // remake; pick the closest year rather than dropping the match.
      return scored[0].rec;
    }
    return scored[0].rec;
  }

  function findMovie(snap, opts) {
    opts = opts || {};
    const imdb = cleanTitle(opts.imdb, 32);
    if (/^tt\d+$/.test(imdb) && snap.index.moviesByImdb.has(imdb)) return snap.index.moviesByImdb.get(imdb);
    const candidates = matchTitleCandidates(snap.index.moviesByTitle, opts.title);
    return pickBest(candidates, opts.year);
  }

  function findShow(snap, opts) {
    opts = opts || {};
    const imdb = cleanTitle(opts.imdb, 32);
    if (/^tt\d+$/.test(imdb) && snap.index.showsByImdb.has(imdb)) return snap.index.showsByImdb.get(imdb);
    const candidates = matchTitleCandidates(snap.index.showsByTitle, opts.title);
    return pickBest(candidates, opts.year);
  }

  function imdbFromStremioId(id) {
    const m = /^(tt\d{5,})/.exec(String(id || ''));
    return m ? m[1] : '';
  }

  function latestPlaybackForShow(show) {
    if (!show || !Array.isArray(show.playbackEpisodes) || !show.playbackEpisodes.length) return null;
    return show.playbackEpisodes[0];
  }

  function playbackForEpisode(show, season, episode) {
    if (!show || !Array.isArray(show.playbackEpisodes)) return null;
    const s = parseInt(season, 10);
    const e = parseInt(episode, 10);
    if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
    for (const pb of show.playbackEpisodes) {
      if (pb && pb.episode && pb.episode.season === s && pb.episode.number === e) return pb;
    }
    return null;
  }

  function publicMovieTrakt(rec) {
    if (!rec) return null;
    return {
      ids: rec.ids || {},
      watched: !!rec.watched,
      plays: rec.plays || 0,
      lastWatchedAt: rec.lastWatchedAt || '',
      progress: rec.progress > 0 ? rec.progress : 0,
      pausedAt: rec.pausedAt || '',
      runtime: rec.runtime > 0 ? rec.runtime * 60 : 0,
      resume: rec.progress > 0 && rec.runtime > 0 ? Math.round(rec.runtime * 60 * rec.progress / 100) : null,
    };
  }

  function publicShowTrakt(show, progress) {
    if (!show) return null;
    const pb = latestPlaybackForShow(show);
    const nextEp = (progress && progress.nextEpisode) || show.nextEpisode || null;
    const lastEp = (progress && progress.lastEpisode) || show.lastEpisode || null;
    return {
      ids: show.ids || {},
      watched: !!show.watched || !!(progress && progress.completed > 0) || !!pb,
      plays: show.plays || 0,
      lastWatchedAt: show.lastWatchedAt || (progress && progress.lastWatchedAt) || (pb && pb.pausedAt) || '',
      progress: pb ? pb.progress : 0,
      pausedAt: pb ? pb.pausedAt : '',
      resume: pb && pb.resume ? pb.resume : (pb && pb.runtime > 0 ? Math.round(pb.runtime * 60 * pb.progress / 100) : null),
      episode: pb ? {
        season: pb.episode.season,
        number: pb.episode.number,
        title: pb.episode.title,
        ids: pb.episode.ids || {},
        runtime: pb.runtime > 0 ? pb.runtime * 60 : 0,
      } : null,
      runtime: pb && pb.runtime > 0 ? pb.runtime * 60 : 0,
      nextEpisode: nextEp ? {
        season: nextEp.season,
        number: nextEp.number,
        title: nextEp.title,
      } : null,
      lastEpisode: lastEp ? {
        season: lastEp.season,
        number: lastEp.number,
        title: lastEp.title,
      } : null,
      aired: progress ? progress.aired : (show.aired != null ? show.aired : null),
      completed: progress ? progress.completed : (show.completed != null ? show.completed : null),
    };
  }

  function episodeTraktFor(show, progress, season, episode) {
    const s = parseInt(season, 10);
    const e = parseInt(episode, 10);
    if (!show || !Number.isFinite(s) || !Number.isFinite(e)) return null;
    const pb = playbackForEpisode(show, s, e);
    const info = progress && progress.epMap ? progress.epMap.get(s + ':' + e) : null;
    const watched = !!(info && info.completed);
    if (!watched && !pb) return null;
    return {
      watched: watched,
      progress: pb ? pb.progress : 0,
      pausedAt: pb ? pb.pausedAt : '',
      runtime: pb && pb.runtime > 0 ? pb.runtime * 60 : 0,
      resume: pb ? (pb.resume || (pb.runtime > 0 ? Math.round(pb.runtime * 60 * pb.progress / 100) : null)) : null,
      plays: info ? info.plays || 0 : 0,
      lastWatchedAt: (info && info.lastWatchedAt) || (pb && pb.pausedAt) || '',
    };
  }

  // ---------- IPTV enrichment ----------
  async function enrichIptvList(userId, type, items) {
    if (!Array.isArray(items) || !items.length) return items;
    if (type !== 'vod' && type !== 'series') return items;
    return withSnapshot(userId, async function (snap) {
      return items.map(function (item) {
        if (!item || typeof item !== 'object') return item;
        if (type === 'vod') {
          const rec = findMovie(snap, { title: item.name, year: item.year });
          if (!rec) return item;
          return Object.assign({}, item, { trakt: publicMovieTrakt(rec) });
        }
        const show = findShow(snap, { title: item.name, year: item.year });
        if (!show) return item;
        let progress = null;
        // Show progress is fetched lazily only when a paused episode is not
        // enough to describe the card (for next-episode info). The snapshot
        // progress/watched list already supplies next_episode for most shows.
        if (!show.nextEpisode && !show.playbackEpisodes.length) {
          // Nothing extra to fetch for an unwatched-but-seen show; still show watched status.
          progress = null;
        }
        return Object.assign({}, item, { trakt: publicShowTrakt(show, progress) });
      });
    }).then(function (out) { return out || items; });
  }

  async function enrichIptvSeries(userId, series, episodes) {
    if (!series || !Array.isArray(episodes)) return { series: series, episodes: episodes };
    return withSnapshot(userId, async function (snap) {
      const show = findShow(snap, { title: series.name, year: series.year });
      if (!show) return { series: series, episodes: episodes };
      const progress = await getShowProgress(userId, snap, show);
      const publicSeries = Object.assign({}, series, { trakt: publicShowTrakt(show, progress) });
      const publicEpisodes = episodes.map(function (ep) {
        if (!ep || typeof ep !== 'object') return ep;
        const info = episodeTraktFor(show, progress, ep.season, ep.episode);
        if (!info) return ep;
        return Object.assign({}, ep, { trakt: info });
      });
      return { series: publicSeries, episodes: publicEpisodes };
    }).then(function (out) { return out || { series: series, episodes: episodes }; });
  }

  async function buildIptvContinue(userId, type) {
    const providerType = (type === 'movie' || type === 'vod') ? 'vod' : 'series';
    if (!hooks.getIptvCatalog) return { items: [], connected: true };
    let catalog;
    try { catalog = await hooks.getIptvCatalog(userId, providerType); } catch (e) { catalog = null; }
    if (!Array.isArray(catalog) || !catalog.length) return { items: [], connected: true };
    const enriched = await enrichIptvList(userId, providerType, catalog);
    const matched = enriched.filter(function (it) { return it && it.trakt; });
    matched.sort(function (a, b) {
      const ap = a.trakt.pausedAt || a.trakt.lastWatchedAt || '';
      const bp = b.trakt.pausedAt || b.trakt.lastWatchedAt || '';
      return String(bp).localeCompare(String(ap));
    });
    return { items: matched.slice(0, 24), connected: true };
  }

  // ---------- Stremio enrichment ----------
  function yearFromMeta(meta) {
    if (!meta) return null;
    return normYear(meta.releaseInfo || meta.year || meta.released || '');
  }

  function enrichStremioMetaSync(snap, type, meta, progressByShow) {
    if (!meta || typeof meta !== 'object') return meta;
    const clone = Object.assign({}, meta);
    const kind = type || meta.type;
    if (kind === 'movie' || meta.type === 'movie') {
      const rec = findMovie(snap, {
        imdb: imdbFromStremioId(meta.id),
        title: meta.name,
        year: yearFromMeta(meta),
      });
      if (rec) clone.trakt = publicMovieTrakt(rec);
      return clone;
    }
    if (kind === 'series' || meta.type === 'series') {
      const show = findShow(snap, {
        imdb: imdbFromStremioId(meta.id),
        title: meta.name,
        year: yearFromMeta(meta),
      });
      if (!show) return clone;
      const progress = progressByShow ? progressByShow.get(show) : null;
      clone.trakt = publicShowTrakt(show, progress);
      if (Array.isArray(meta.videos) && meta.videos.length) {
        let changed = false;
        const videos = meta.videos.map(function (video) {
          if (!video || typeof video !== 'object') return video;
          const info = episodeTraktFor(show, progress, video.season, video.episode);
          if (!info) return video;
          changed = true;
          return Object.assign({}, video, { trakt: info });
        });
        if (changed) clone.videos = videos;
      }
      return clone;
    }
    return clone;
  }

  async function enrichStremioMetas(userId, type, metas) {
    if (!Array.isArray(metas) || !metas.length) return metas;
    if (type !== 'movie' && type !== 'series') return metas;
    return withSnapshot(userId, async function (snap) {
      return metas.map(function (meta) { return enrichStremioMetaSync(snap, type, meta, null); });
    }).then(function (out) { return out || metas; });
  }

  async function enrichStremioSearch(userId, result) {
    if (!result || !Array.isArray(result.items) || !result.items.length) return result;
    return withSnapshot(userId, async function (snap) {
      return Object.assign({}, result, {
        items: result.items.map(function (meta) {
          return enrichStremioMetaSync(snap, meta && meta.type, meta, null);
        }),
      });
    }).then(function (out) { return out || result; });
  }

  async function enrichStremioMeta(userId, type, meta) {
    if (!meta || typeof meta !== 'object') return meta;
    return withSnapshot(userId, async function (snap) {
      const show = (type === 'series' || meta.type === 'series')
        ? findShow(snap, { imdb: imdbFromStremioId(meta.id), title: meta.name, year: yearFromMeta(meta) })
        : null;
      const progressByShow = new Map();
      if (show) {
        const progress = await getShowProgress(userId, snap, show);
        progressByShow.set(show, progress);
      }
      return enrichStremioMetaSync(snap, type, meta, progressByShow);
    }).then(function (out) { return out || meta; });
  }

  function buildStremioContinue(snap, type) {
    const out = [];
    const seen = new Set();
    if (type === 'movie') {
      const play = snap.playbackMovies.slice().sort(function (a, b) {
        return String(b.pausedAt || '').localeCompare(String(a.pausedAt || ''));
      });
      const watched = snap.movieList.filter(function (m) { return m.watched && m.imdb; })
        .sort(function (a, b) {
          return String(b.lastWatchedAt || '').localeCompare(String(a.lastWatchedAt || '')) || (b.plays || 0) - (a.plays || 0);
        });
      const ordered = play.concat(watched);
      for (const rec of ordered) {
        if (!rec || !rec.imdb || seen.has(rec.imdb)) continue;
        seen.add(rec.imdb);
        out.push({
          id: rec.imdb,
          type: 'movie',
          name: rec.title,
          poster: rec.poster || '',
          releaseInfo: rec.year ? String(rec.year) : '',
          trakt: publicMovieTrakt(rec),
        });
        if (out.length >= 24) break;
      }
      return out;
    }
    const playedShows = new Map();
    snap.playbackEpisodes.slice().sort(function (a, b) {
      return String(b.pausedAt || '').localeCompare(String(a.pausedAt || ''));
    }).forEach(function (pb) {
      const key = pb.show.traktId || pb.show.imdb || pb.show.title;
      if (!playedShows.has(key)) playedShows.set(key, pb.show);
    });
    const allShows = Array.from(playedShows.values()).concat(
      snap.showList.filter(function (s) { return s.watched; }).sort(function (a, b) {
        return String(b.lastWatchedAt || '').localeCompare(String(a.lastWatchedAt || '')) || (b.plays || 0) - (a.plays || 0);
      })
    );
    for (const show of allShows) {
      if (!show || !show.imdb || seen.has(show.imdb)) continue;
      seen.add(show.imdb);
      out.push({
        id: show.imdb,
        type: 'series',
        name: show.title,
        poster: show.poster || '',
        releaseInfo: show.year ? String(show.year) : '',
        trakt: publicShowTrakt(show, null),
      });
      if (out.length >= 24) break;
    }
    return out;
  }

  async function traktContinue(userId, source, type) {
    if (!store.getAccount(userId)) return { connected: false, items: [] };
    const snap = await getSnapshot(userId);
    if (source === 'stremio') {
      const want = (type === 'movie' || type === 'movies') ? 'movie' : 'series';
      return { connected: true, items: buildStremioContinue(snap, want) };
    }
    if (source === 'iptv') {
      return await buildIptvContinue(userId, type);
    }
    const err = new Error('source must be stremio or iptv');
    err.httpStatus = 400;
    throw err;
  }

  // ---------- search resolution for scrobbles ----------
  function searchQueryText(value) {
    return String(value == null ? '' : value)
      .replace(/[+\-&|!(){}[\]^"~*?:\\/]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
  }

  async function searchTrakt(userId, type, title, year) {
    const cleanTitleText = searchQueryText(title);
    if (!cleanTitleText) return null;
    const targetYear = normYear(year);
    const key = 'u:' + String(userId) + '|' + type + '|' + normText(title) + '|' + (targetYear || '');
    const cached = searchCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    let results;
    try {
      results = await traktApi(userId, 'GET', '/search/' + type, {
        query: { query: cleanTitleText, extended: 'full', limit: '10' },
      });
    } catch (e) {
      if (e && e.authExpired) throw e;
      results = [];
    }
    let best = null;
    let bestScore = Infinity;
    const wantedKeys = titleKeys(title);
    (Array.isArray(results) ? results : []).forEach(function (row) {
      if (!row || typeof row !== 'object') return;
      const media = row[type];
      if (!media || typeof media !== 'object') return;
      const mKeys = titleKeys(media.title);
      const titleMatch = wantedKeys.some(function (k) { return mKeys.indexOf(k) >= 0; });
      if (!titleMatch) return;
      const recYear = Number(media.year) || null;
      let score = 0;
      if (targetYear && recYear) {
        const diff = Math.abs(targetYear - recYear);
        score = diff === 0 ? 0 : (diff === 1 ? 1 : 50);
      } else if (targetYear && !recYear) {
        score = 2;
      }
      const normalized = {
        ids: cleanIds(media.ids),
        title: cleanTitle(media.title, 240),
        year: recYear,
      };
      if (score < bestScore) { best = normalized; bestScore = score; }
    });
    if (!best) {
      searchCache.set(key, { expiresAt: Date.now() + SEARCH_MISS_TTL_MS, value: null });
      return null;
    }
    searchCache.set(key, { expiresAt: Date.now() + SEARCH_TTL_MS, value: best });
    return best;
  }

  async function resolveMovieIds(userId, body) {
    const direct = cleanIds(body.ids, ['trakt', 'slug', 'imdb', 'tmdb']);
    if (hasAnyId(direct)) return direct;
    const title = cleanTitle(body.title || '', 240);
    if (!title) return null;
    const found = await searchTrakt(userId, 'movie', title, body.year);
    if (!found) return null;
    const ids = cleanIds(found.ids, ['trakt', 'slug', 'imdb', 'tmdb']);
    return hasAnyId(ids) ? ids : null;
  }

  async function resolveEpisodeIds(userId, body) {
    const episode = body.episode && typeof body.episode === 'object' ? body.episode : {};
    const direct = cleanIds(episode.ids, ['trakt', 'imdb', 'tmdb', 'tvdb']);
    if (hasAnyId(direct)) return direct;
    const season = parseInt(episode.season != null ? episode.season : body.season, 10);
    const number = parseInt(episode.number != null ? episode.number : (episode.episode != null ? episode.episode : body.number), 10);
    if (!Number.isFinite(season) || !Number.isFinite(number)) return null;
    const show = body.show && typeof body.show === 'object' ? body.show : {};
    const showIds = cleanIds(show.ids, ['trakt', 'slug', 'imdb', 'tmdb', 'tvdb']);
    let showRef = '';
    if (showIds.imdb) showRef = showIds.imdb;
    else if (showIds.trakt) showRef = String(showIds.trakt);
    else if (showIds.slug) showRef = showIds.slug;
    if (!showRef) {
      const foundShow = await searchTrakt(userId, 'show', show.title || body.showTitle, show.year || body.year);
      if (!foundShow || !foundShow.ids) return null;
      showRef = foundShow.ids.imdb || (foundShow.ids.trakt ? String(foundShow.ids.trakt) : foundShow.ids.slug || '');
    }
    if (!showRef) return null;
    const key = 'u:' + String(userId) + '|' + showRef + '|' + season + '|' + number;
    const cached = episodeLookupCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    let raw;
    try {
      raw = await traktApi(userId, 'GET', '/shows/' + encodeURIComponent(showRef) + '/seasons/' + season + '/episodes/' + number, {
        query: { extended: 'full' },
      });
    } catch (e) {
      if (e && e.authExpired) throw e;
      raw = null;
    }
    const ids = raw && raw.ids ? cleanIds(raw.ids, ['trakt', 'imdb', 'tmdb', 'tvdb']) : null;
    const valid = hasAnyId(ids) ? ids : null;
    episodeLookupCache.set(key, { expiresAt: Date.now() + (valid ? SEARCH_TTL_MS : SEARCH_MISS_TTL_MS), value: valid });
    return valid;
  }

  async function scrobble(userId, body) {
    body = body && typeof body === 'object' ? body : {};
    const action = String(body.action || '');
    if (action !== 'start' && action !== 'pause' && action !== 'stop') {
      const err = new Error('action must be start, pause or stop');
      err.httpStatus = 400;
      throw err;
    }
    const progress = Number(body.progress);
    if (!Number.isFinite(progress)) {
      const err = new Error('progress must be a number between 0 and 100');
      err.httpStatus = 400;
      throw err;
    }
    const clamped = Math.max(0, Math.min(100, Math.round(progress * 100) / 100));
    if (action === 'stop' && clamped < 1) {
      return { ok: true, skipped: 'progress', action: action };
    }
    const kind = body.kind === 'episode' || body.kind === 'movie'
      ? body.kind
      : (body.episode || body.show ? 'episode' : 'movie');
    const payload = { progress: clamped };
    if (kind === 'episode') {
      const ids = await resolveEpisodeIds(userId, body);
      if (!ids) {
        const err = new Error('Could not match that episode on Trakt');
        err.httpStatus = 404;
        throw err;
      }
      payload.episode = { ids: ids };
    } else {
      const ids = await resolveMovieIds(userId, body);
      if (!ids) {
        const err = new Error('Could not match that title on Trakt');
        err.httpStatus = 404;
        throw err;
      }
      payload.movie = { ids: ids };
    }
    let result;
    try {
      result = await traktApi(userId, 'POST', '/scrobble/' + action, { body: payload });
    } catch (e) {
      if (e && e.upstreamStatus === 409) {
        return { ok: true, duplicate: true, action: action };
      }
      if (e && e.upstreamStatus === 422) {
        return { ok: true, skipped: 'rejected', action: action };
      }
      throw e;
    }
    invalidateUser(userId);
    return { ok: true, action: action, result: result || null };
  }

  // ---------- HTTP routes ----------
  function sendTraktError(res, e) {
    if (e && e.authExpired) {
      return res.status(401).json({ error: 'Trakt session expired \u2014 reconnect Trakt', reconnect: true });
    }
    if (e && e.notConnected) {
      return res.status(409).json({ error: 'Trakt is not connected' });
    }
    res.status((e && e.httpStatus) || 502).json({ error: (e && e.message) || 'Trakt request failed' });
  }

  function attach(app, attachHooks) {
    hooks.getIptvCatalog = attachHooks && typeof attachHooks.getIptvCatalog === 'function'
      ? attachHooks.getIptvCatalog : null;

    app.get('/api/trakt/status', function (req, res) {
      const rec = req.userId ? store.getAccount(req.userId) : null;
      res.set('Cache-Control', 'no-store').json({
        configured: configured(),
        connected: !!rec,
        account: publicAccount(rec),
        expiresAt: rec ? rec.expiresAt : null,
      });
    });

    // PKCE authorization-code flow (recommended by Trakt). The verifier and
    // state live only in server memory; the browser only gets the authorize URL
    // and polls status until the callback exchanges the code server-side.
    app.post('/api/trakt/auth/start', express.json({ limit: '4kb' }), async function (req, res) {
      try {
        if (!configured()) {
          return res.status(503).json({ error: 'Trakt is not configured. Set TRAKT_CLIENT_ID on the server.' });
        }
        const targetRedirect = redirectUriForRequest(req);
        if (!targetRedirect) {
          return res.status(400).json({
            error: 'Could not determine a secure Trakt redirect URI. Set TRAKT_REDIRECT_URI to your https://.../api/trakt/callback URL.',
          });
        }
        prunePkceFlows();
        const source = String((req.body && req.body.source) || '').toLowerCase();
        const returnTo = source === 'iptv' ? '/iptv/' : (source === 'stremio' ? '/stremio/' : '/');
        const verifier = crypto.randomBytes(32).toString('base64url');
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        const state = crypto.randomBytes(24).toString('hex');
        const flow = {
          id: state,
          userId: String(req.userId || ''),
          verifier: verifier,
          redirectUri: targetRedirect,
          returnTo: returnTo,
          expiresAt: Date.now() + PKCE_FLOW_TTL_MS,
          status: 'pending',
          error: '',
        };
        pkceFlows.set(state, flow);
        const authorizeUrl = AUTH_BASE + '/oauth/authorize?' + new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: targetRedirect,
          state: state,
          code_challenge: challenge,
          code_challenge_method: 'S256',
        }).toString();
        let qr = null;
        try {
          qr = await QRCode.toDataURL(authorizeUrl, {
            errorCorrectionLevel: 'M', margin: 2, width: 260,
            color: { dark: '#111111', light: '#ffffff' },
          });
        } catch (e) { qr = null; }
        res.set('Cache-Control', 'no-store').json({
          id: state,
          authorizeUrl: authorizeUrl,
          redirectUri: targetRedirect,
          qr: qr,
          expiresIn: Math.floor(PKCE_FLOW_TTL_MS / 1000),
        });
      } catch (e) {
        sendTraktError(res, e);
      }
    });

    app.get('/api/trakt/auth/status', function (req, res) {
      const id = String(req.query.id || '');
      const flow = pkceFlows.get(id);
      if (!flow || flow.userId !== String(req.userId || '')) {
        return res.status(404).json({ status: 'failed', error: 'Sign-in request not found or expired' });
      }
      if (flow.expiresAt <= Date.now()) {
        pkceFlows.delete(id);
        return res.set('Cache-Control', 'no-store').json({ status: 'expired', error: 'Sign-in expired. Start again.' });
      }
      if (flow.status === 'pending' || flow.status === 'processing') {
        return res.set('Cache-Control', 'no-store').json({ status: 'pending' });
      }
      if (flow.status === 'connected') {
        const rec = store.getAccount(flow.userId);
        pkceFlows.delete(id);
        return res.set('Cache-Control', 'no-store').json({ status: 'connected', account: publicAccount(rec) });
      }
      const error = flow.error || 'Trakt sign-in failed.';
      pkceFlows.delete(id);
      return res.set('Cache-Control', 'no-store').json({ status: 'failed', error: error });
    });

    app.post('/api/trakt/auth/cancel', express.json({ limit: '4kb' }), function (req, res) {
      const id = String((req.body && req.body.id) || req.query.id || '');
      const flow = pkceFlows.get(id);
      if (flow && flow.userId === String(req.userId || '')) pkceFlows.delete(id);
      res.set('Cache-Control', 'no-store').json({ ok: true });
    });

    app.get('/api/trakt/callback', async function (req, res) {
      const state = String((req.query && req.query.state) || '');
      const flow = pkceFlows.get(state);
      function fail(statusCode, message) {
        if (flow) {
          flow.status = 'failed';
          flow.error = message;
          flow.verifier = '';
          flow.expiresAt = Date.now() + 5 * 60 * 1000;
        }
        res.status(statusCode).type('html').send(callbackPage(
          'Trakt sign-in failed',
          message,
          flow ? flow.returnTo : '/'
        ));
      }
      if (!flow || flow.expiresAt <= Date.now()) {
        if (flow) pkceFlows.delete(state);
        return res.status(400).type('html').send(callbackPage(
          'Trakt sign-in expired',
          'This Trakt sign-in link expired or is invalid. Return to the app and start again.',
          '/'
        ));
      }
      if (flow.status !== 'pending') {
        return res.status(400).type('html').send(callbackPage(
          'Trakt sign-in already handled',
          'This Trakt sign-in link was already used. Return to the app to check your connection.',
          flow.returnTo
        ));
      }
      if (req.query && req.query.error) {
        const denied = String(req.query.error) === 'access_denied';
        return fail(400, denied ? 'Trakt access was denied.' : 'Trakt sign-in was cancelled or failed.');
      }
      const code = String((req.query && req.query.code) || '');
      if (!code) return fail(400, 'Trakt did not return an authorization code.');
      flow.status = 'processing';
      try {
        const r = await request(AUTH_BASE + '/oauth/token', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({
            code: code,
            client_id: clientId,
            redirect_uri: flow.redirectUri,
            grant_type: 'authorization_code',
            code_verifier: flow.verifier,
          }),
          signal: AbortSignal.timeout(15000),
        });
        const data = await responseJson(r);
        if (!r.ok || !data || !data.access_token) {
          return fail(r.status === 400 ? 400 : 502, 'Could not complete Trakt sign-in. Try again.');
        }
        let profile = {};
        try { profile = await fetchTraktProfile(data.access_token); } catch (e) { profile = {}; }
        storeTokens(flow.userId, data, profile, flow.redirectUri);
        flow.status = 'connected';
        flow.error = '';
        flow.verifier = '';
        flow.expiresAt = Date.now() + 5 * 60 * 1000;
        res.set('Cache-Control', 'no-store');
        res.redirect(302, flow.returnTo || '/');
      } catch (e) {
        return fail(502, 'Could not complete Trakt sign-in. Try again.');
      }
    });

    app.post('/api/trakt/device/start', express.json({ limit: '4kb' }), async function (req, res) {
      try {
        if (!configured()) {
          return res.status(503).json({ error: 'Trakt is not configured. Set TRAKT_CLIENT_ID on the server.' });
        }
        pruneDeviceFlows();
        const r = await request(AUTH_BASE + '/oauth/device/code', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ client_id: clientId }),
          signal: AbortSignal.timeout(15000),
        });
        const data = await responseJson(r);
        if (!r.ok || !data || !data.device_code || !data.user_code || !data.verification_url) {
          return res.status(502).json({ error: 'Could not start Trakt sign-in' });
        }
        const intervalSec = Math.max(5, parseInt(data.interval, 10) || 5);
        const expiresIn = Math.max(60, parseInt(data.expires_in, 10) || 600);
        const id = crypto.randomBytes(24).toString('hex');
        const flow = {
          id: id,
          userId: String(req.userId || ''),
          deviceCode: String(data.device_code),
          interval: intervalSec,
          expiresAt: Date.now() + Math.min(DEVICE_FLOW_TTL_MS, expiresIn * 1000),
          nextPollAt: 0,
          status: 'pending',
          error: '',
        };
        deviceFlows.set(id, flow);
        let qr = null;
        try {
          qr = await QRCode.toDataURL(String(data.verification_url), {
            errorCorrectionLevel: 'M', margin: 2, width: 260,
            color: { dark: '#111111', light: '#ffffff' },
          });
        } catch (e) { qr = null; }
        res.set('Cache-Control', 'no-store').json({
          id: id,
          userCode: String(data.user_code),
          verificationUrl: String(data.verification_url),
          qr: qr,
          expiresIn: expiresIn,
          interval: intervalSec,
        });
      } catch (e) {
        sendTraktError(res, e);
      }
    });

    app.get('/api/trakt/device/status', async function (req, res) {
      try {
        const id = String(req.query.id || '');
        const flow = deviceFlows.get(id);
        if (!flow || flow.userId !== String(req.userId || '')) {
          return res.status(404).json({ status: 'failed', error: 'Sign-in request not found or expired' });
        }
        if (flow.status !== 'pending') {
          const out = { status: flow.status, error: flow.error || '' };
          if (flow.status !== 'pending') deviceFlows.delete(id);
          return res.set('Cache-Control', 'no-store').json(out);
        }
        if (flow.expiresAt <= Date.now()) {
          deviceFlows.delete(id);
          return res.set('Cache-Control', 'no-store').json({ status: 'expired', error: 'Sign-in code expired. Start again.' });
        }
        const now = Date.now();
        if (now < flow.nextPollAt) {
          return res.set('Cache-Control', 'no-store').json({ status: 'pending', interval: flow.interval });
        }
        flow.nextPollAt = now + flow.interval * 1000;
        const body = { code: flow.deviceCode, client_id: clientId };
        if (clientSecret) body.client_secret = clientSecret;
        const r = await request(AUTH_BASE + '/oauth/device/token', {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15000),
        });
        const data = await responseJson(r);
        if (r.status === 200 && data && data.access_token) {
          let profile = {};
          try { profile = await fetchTraktProfile(data.access_token); } catch (e) { profile = {}; }
          storeTokens(flow.userId, data, profile);
          deviceFlows.delete(id);
          const rec = store.getAccount(flow.userId);
          return res.set('Cache-Control', 'no-store').json({
            status: 'connected',
            account: publicAccount(rec),
          });
        }
        if (r.status === 400) {
          return res.set('Cache-Control', 'no-store').json({ status: 'pending', interval: flow.interval });
        }
        if (r.status === 429) {
          flow.interval = Math.min(60, flow.interval + 5);
          flow.nextPollAt = Date.now() + flow.interval * 1000;
          return res.set('Cache-Control', 'no-store').json({ status: 'pending', interval: flow.interval });
        }
        let status = 'failed';
        let error = 'Trakt sign-in failed';
        if (r.status === 410) { status = 'expired'; error = 'Sign-in code expired. Start again.'; }
        else if (r.status === 418) { status = 'denied'; error = 'Trakt access was denied.'; }
        else if (r.status === 404) { error = 'Invalid sign-in code.'; }
        else if (r.status === 409) { error = 'Sign-in code was already used.'; }
        flow.status = status;
        flow.error = error;
        deviceFlows.delete(id);
        res.set('Cache-Control', 'no-store').json({ status: status, error: error });
      } catch (e) {
        sendTraktError(res, e);
      }
    });

    app.post('/api/trakt/device/cancel', express.json({ limit: '4kb' }), function (req, res) {
      const id = String((req.body && req.body.id) || req.query.id || '');
      const flow = deviceFlows.get(id);
      if (flow && flow.userId === String(req.userId || '')) deviceFlows.delete(id);
      res.json({ ok: true });
    });

    app.post('/api/trakt/disconnect', express.json({ limit: '4kb' }), async function (req, res) {
      const uid = String(req.userId || '');
      const rec = uid ? store.getAccount(uid) : null;
      if (rec) {
        // Best-effort revoke at Trakt; local tokens are deleted regardless.
        const tokens = [rec.accessToken, rec.refreshToken].filter(Boolean);
        for (const token of tokens) {
          try {
            await request(AUTH_BASE + '/oauth/revoke', {
              method: 'POST',
              headers: authHeaders(),
              body: JSON.stringify({ token: token, client_id: clientId }),
              signal: AbortSignal.timeout(8000),
            });
          } catch (e) {}
        }
      }
      deviceFlows.forEach(function (flow, id) {
        if (flow && flow.userId === uid) deviceFlows.delete(id);
      });
      pkceFlows.forEach(function (flow, id) {
        if (flow && flow.userId === uid) pkceFlows.delete(id);
      });
      if (uid) deleteAccount(uid);
      res.set('Cache-Control', 'no-store').json({ ok: true });
    });

    app.get('/api/trakt/continue', async function (req, res) {
      try {
        const source = String(req.query.source || '').toLowerCase();
        const type = String(req.query.type || '').toLowerCase();
        if (source !== 'stremio' && source !== 'iptv') {
          return res.status(400).json({ error: 'source must be stremio or iptv' });
        }
        if (type !== 'movie' && type !== 'movies' && type !== 'series' && type !== 'show' && type !== 'shows' && type !== 'vod') {
          return res.status(400).json({ error: 'type must be movie or series' });
        }
        const result = await traktContinue(req.userId, source, type);
        res.set('Cache-Control', 'no-store').json(result);
      } catch (e) {
        sendTraktError(res, e);
      }
    });

    app.post('/api/trakt/scrobble', express.json({ limit: '16kb' }), async function (req, res) {
      try {
        if (!store.getAccount(req.userId)) return res.status(409).json({ error: 'Trakt is not connected' });
        const result = await scrobble(req.userId, req.body || {});
        res.set('Cache-Control', 'no-store').json(result);
      } catch (e) {
        sendTraktError(res, e);
      }
    });
  }

  return {
    attach: attach,
    configured: configured,
    status: function (userId) {
      const rec = userId ? store.getAccount(userId) : null;
      return { configured: configured(), connected: !!rec, account: publicAccount(rec), expiresAt: rec ? rec.expiresAt : null };
    },
    enrichIptvList: enrichIptvList,
    enrichIptvSeries: enrichIptvSeries,
    enrichStremioMetas: enrichStremioMetas,
    enrichStremioSearch: enrichStremioSearch,
    enrichStremioMeta: enrichStremioMeta,
    invalidate: invalidateUser,
  };
}

module.exports = createTrakt;
module.exports.normText = normText;
module.exports.titleKeys = titleKeys;
module.exports.normYear = normYear;
