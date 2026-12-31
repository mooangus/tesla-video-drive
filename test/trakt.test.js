'use strict';
// Trakt integration: device-code OAuth, token refresh rotation, per-user
// snapshot caching, IPTV/Stremio enrichment, scrobbling and server wiring.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-trakt-'));
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.TRAKT_CLIENT_ID = 'test-trakt-client';
process.env.TRAKT_CLIENT_SECRET = 'test-trakt-secret';
process.env.IPTV_BASE_URL = 'http://provider.test:8080';
process.env.IPTV_STREAM_BASE_URL = 'http://streams.provider.test:8090';
process.env.IPTV_USERNAME = 'test-user';
process.env.IPTV_PASSWORD = 'test-password';
process.env.STREMIO_DEFAULT_ADDON = 'https://cinemeta.test/manifest.json';
process.env.STREMIO_ADDONS = '';
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
delete process.env.AUTH_TOKEN;
for (const k of ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'YOUTUBE_API_KEY']) {
  process.env[k] = '';
}

const createTrakt = require('../server/trakt');
const dbLib = require('../server/db');

const MATRIX_IDS = { trakt: 481, slug: 'the-matrix-1999', imdb: 'tt0133093', tmdb: 603 };
const DARK_IDS = { trakt: 12345, slug: 'dark-2017', imdb: 'tt5753856', tvdb: 334824, tmdb: 70523 };
const SNAP = {
  watchedMovies: [
    {
      plays: 2,
      last_watched_at: '2026-01-05T10:00:00.000Z',
      movie: {
        title: 'The Matrix', year: 1999, runtime: 136,
        ids: MATRIX_IDS,
        images: { poster: ['https://img.test/matrix.jpg'] },
      },
    },
  ],
  watchedShows: [
    {
      plays: 3,
      last_watched_at: '2026-01-06T10:00:00.000Z',
      show: {
        title: 'Dark', year: 2017,
        ids: DARK_IDS,
        images: { poster: ['https://img.test/dark.jpg'] },
      },
    },
  ],
  playback: [
    {
      type: 'movie', progress: 50, paused_at: '2026-02-01T10:00:00.000Z',
      movie: {
        title: 'The Matrix', year: 1999, runtime: 136,
        ids: MATRIX_IDS,
        images: { poster: ['https://img.test/matrix.jpg'] },
      },
    },
    {
      type: 'episode', progress: 25, paused_at: '2026-02-02T10:00:00.000Z',
      episode: {
        season: 1, number: 2, title: 'Lies', runtime: 50,
        ids: { trakt: 9002, imdb: 'tt9000002', tmdb: 2, tvdb: 2 },
      },
      show: {
        title: 'Dark', year: 2017,
        ids: DARK_IDS,
        images: { poster: ['https://img.test/dark.jpg'] },
      },
    },
  ],
  progressWatched: [
    {
      show: {
        title: 'Dark', year: 2017,
        ids: DARK_IDS,
        images: { poster: ['https://img.test/dark.jpg'] },
      },
      progress: {
        aired: 10, completed: 1, last_watched_at: '2026-01-06T10:00:00.000Z',
        next_episode: { season: 1, number: 3, title: 'Past' },
        last_episode: { season: 1, number: 2, title: 'Lies' },
      },
    },
  ],
  showProgress: {
    aired: 10, completed: 1, last_watched_at: '2026-01-06T10:00:00.000Z',
    next_episode: { season: 1, number: 3, title: 'Past', ids: { trakt: 9003 } },
    last_episode: { season: 1, number: 2, title: 'Lies', ids: { trakt: 9002 } },
    seasons: [{
      number: 1, aired: 3, completed: 1,
      episodes: [
        { number: 1, completed: true, last_watched_at: '2026-01-01T10:00:00.000Z', stats: { play_count: 1 } },
        { number: 2, completed: false },
        { number: 3, completed: false },
      ],
    }],
  },
};

function jsonRes(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeStore(initial) {
  const accounts = new Map();
  if (initial) {
    Object.keys(initial).forEach(function (uid) { accounts.set(String(uid), Object.assign({}, initial[uid])); });
  }
  return {
    accounts: accounts,
    getAccount: function (uid) {
      const rec = accounts.get(String(uid || ''));
      return rec ? Object.assign({}, rec) : null;
    },
    upsertAccount: function (uid, rec) { accounts.set(String(uid), Object.assign({}, rec)); },
    updateTokens: function (uid, rec) {
      const old = accounts.get(String(uid)) || {};
      accounts.set(String(uid), Object.assign({}, old, rec));
    },
    deleteAccount: function (uid) { return accounts.delete(String(uid)); },
  };
}

function validAccount(uid) {
  const out = {};
  out[uid || 'u1'] = {
    accessToken: 'access-valid',
    refreshToken: 'refresh-valid',
    expiresAt: Date.now() + 24 * 3600 * 1000,
    scope: 'public',
    user: { username: 'alice', name: 'Alice' },
  };
  return out;
}

function snapshotApi(url, init) {
  if (url.hostname !== 'api.trakt.tv') return null;
  const method = String((init && init.method) || 'GET').toUpperCase();
  const p = url.pathname;
  if (method === 'GET' && p === '/sync/watched/movies') return jsonRes(SNAP.watchedMovies);
  if (method === 'GET' && p === '/sync/watched/shows') return jsonRes(SNAP.watchedShows);
  if (method === 'GET' && p === '/sync/playback') return jsonRes(SNAP.playback);
  if (method === 'GET' && p === '/sync/progress/watched') {
    return jsonRes(url.searchParams.get('page') === '1' ? SNAP.progressWatched : []);
  }
  if (method === 'GET' && p === '/shows/12345/progress/watched') return jsonRes(SNAP.showProgress);
  if (method === 'POST' && p.indexOf('/scrobble/') === 0) {
    const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    return jsonRes({ id: 1, action: p.split('/').pop(), progress: body.progress }, 201);
  }
  return null;
}

function makeMockFetch(extra) {
  const calls = [];
  async function fetchFn(input, init) {
    const url = new URL(String(input));
    const info = {
      method: String((init && init.method) || 'GET').toUpperCase(),
      headers: (init && init.headers) || {},
      body: init && typeof init.body === 'string' ? JSON.parse(init.body) : null,
      url: url,
    };
    calls.push(info);
    if (extra) {
      const custom = await extra(info);
      if (custom) return custom;
    }
    const fromSnapshot = snapshotApi(url, init);
    if (fromSnapshot) return fromSnapshot;
    throw new Error('Unexpected mocked fetch: ' + url.href);
  }
  return { fetch: fetchFn, calls: calls };
}

function startTraktApp(trakt, opts) {
  opts = opts || {};
  const app = express();
  app.use(function (req, res, next) {
    req.userId = String(req.headers['x-user-id'] || opts.userId || 'u1');
    next();
  });
  trakt.attach(app, { getIptvCatalog: opts.getIptvCatalog });
  return new Promise(function (resolve) {
    const server = app.listen(0, '127.0.0.1', function () {
      resolve({
        server: server,
        base: 'http://127.0.0.1:' + server.address().port,
        close: function () { return new Promise(function (r) { server.close(r); }); },
      });
    });
  });
}

// ---------- server-level fixtures ----------
const CINEMETA_MANIFEST = {
  id: 'com.linvo.cinemeta', version: '1.0.0', name: 'Cinemeta',
  description: 'Catalog and metadata',
  resources: ['catalog', 'meta'],
  types: ['movie', 'series'],
  catalogs: [
    { type: 'movie', id: 'top', name: 'Popular', extra: [{ name: 'search', isRequired: false }] },
    { type: 'series', id: 'top', name: 'Popular Series', extra: [{ name: 'search', isRequired: false }] },
  ],
};
const CINEMETA_MATRIX = {
  id: 'tt0133093', type: 'movie', name: 'The Matrix',
  poster: 'https://img.test/matrix.jpg', releaseInfo: '1999',
  runtime: '136 min', genres: ['Action'],
};
const CINEMETA_DARK = {
  id: 'tt5753856', type: 'series', name: 'Dark',
  poster: 'https://img.test/dark.jpg', releaseInfo: '2017–2020',
  genres: ['Drama'],
  videos: [
    { id: 'tt5753856:1:1', season: 1, number: 1, name: 'Secrets' },
    { id: 'tt5753856:1:2', season: 1, number: 2, name: 'Lies' },
    { id: 'tt5753856:1:3', season: 1, number: 3, name: 'Past' },
  ],
};

function providerFixture(url) {
  if (url.hostname !== 'provider.test' || url.pathname !== '/player_api.php') return null;
  const action = url.searchParams.get('action') || '';
  if (action === 'get_vod_categories') return jsonRes([{ category_id: '20', category_name: 'Movies' }]);
  if (action === 'get_series_categories') return jsonRes([{ category_id: '30', category_name: 'Series' }]);
  if (action === 'get_vod_streams') {
    return jsonRes([{
      stream_id: 501, name: 'Matrix', stream_icon: 'https://img.test/matrix.jpg',
      category_id: '20', container_extension: 'mp4',
      info: { duration: '2:16:00', releaseDate: '1999', plot: 'Neo' },
    }]);
  }
  if (action === 'get_series') {
    return jsonRes([{
      series_id: 789, name: 'Dark', year: '2017',
      cover: 'https://img.test/dark.jpg', category_id: '30',
    }]);
  }
  if (action === 'get_series_info') {
    return jsonRes({
      info: { name: 'Dark', releaseDate: '2017', plot: 'Time travel' },
      episodes: {
        '1': [
          { id: 987, episode_num: 1, title: 'Secrets', container_extension: 'mp4', info: { duration: '50:00' } },
          { id: 988, episode_num: 2, title: 'Lies', container_extension: 'mp4', info: { duration: '50:00' } },
        ],
      },
    });
  }
  return jsonRes({ user_info: { auth: 1, username: 'test-user', status: 'Active' } });
}

function cinemetaFixture(url) {
  if (url.hostname !== 'cinemeta.test') return null;
  if (url.pathname === '/manifest.json') return jsonRes(CINEMETA_MANIFEST);
  if (url.pathname === '/catalog/movie/top.json' || url.pathname.indexOf('/catalog/movie/top/') === 0) {
    return jsonRes({ metas: [CINEMETA_MATRIX] });
  }
  if (url.pathname === '/catalog/series/top.json' || url.pathname.indexOf('/catalog/series/top/') === 0) {
    return jsonRes({ metas: [CINEMETA_DARK] });
  }
  if (url.pathname === '/meta/movie/tt0133093.json') return jsonRes({ meta: CINEMETA_MATRIX });
  if (url.pathname === '/meta/series/tt5753856.json') return jsonRes({ meta: CINEMETA_DARK });
  return null;
}

const realFetch = global.fetch;
let serverTraktHandler = null;
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'api.trakt.tv' || url.hostname === 'auth.trakt.tv') {
    if (!serverTraktHandler) throw new Error('Unexpected Trakt request in server test: ' + url.pathname);
    return serverTraktHandler(url, init || {});
  }
  const provider = providerFixture(url);
  if (provider) return provider;
  const cinemeta = cinemetaFixture(url);
  if (cinemeta) return cinemeta;
  return realFetch(input, init);
};

const srv = require('../server/server');
let server, base, store;
test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;
  store = dbLib.createStore();
  store.ensureUser({ id: 'local', kind: 'local', name: 'Local user' });
});

test.after(async () => {
  global.fetch = realFetch;
  if (store) store.close();
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('normalizes titles and years for Trakt matching', () => {
  assert.equal(createTrakt.normText('  The Matrix & Co. \u2014 Caf\u00e9  '), 'the matrix and co cafe');
  assert.equal(createTrakt.normText('Am\u00e9lie'), 'amelie');
  assert.equal(createTrakt.normYear('2017\u20132020'), 2017);
  assert.equal(createTrakt.normYear('N/A'), null);
  const keys = createTrakt.titleKeys('The Matrix (1999)');
  assert.ok(keys.includes('the matrix 1999'));
  assert.ok(keys.includes('matrix 1999'));
  assert.ok(keys.includes('the matrix'));
  assert.ok(keys.includes('matrix'));
});

test('device-code flow returns a QR code and maps Trakt polling outcomes', async () => {
  const store = makeStore();
  let tokenStatus = 400;
  let tokenBody = { error: 'authorization_pending' };
  const calls = [];
  const fetchFn = async function (input, init) {
    const url = new URL(String(input));
    const info = {
      url: url,
      method: String((init && init.method) || 'GET').toUpperCase(),
      headers: (init && init.headers) || {},
      body: init && typeof init.body === 'string' ? JSON.parse(init.body) : null,
    };
    calls.push(info);
    if (url.pathname === '/oauth/device/code') {
      return jsonRes({
        device_code: 'dev-code-1', user_code: 'ABCD-1234',
        verification_url: 'https://auth.trakt.tv/activate',
        expires_in: 600, interval: 5,
      });
    }
    if (url.pathname === '/oauth/device/token') {
      return jsonRes(tokenBody, tokenStatus);
    }
    if (url.pathname === '/users/settings') {
      return jsonRes({
        user: {
          username: 'alice', name: 'Alice A',
          joined_at: '2020-01-02T00:00:00.000Z', ids: { slug: 'alice' },
        },
      });
    }
    throw new Error('Unexpected fetch: ' + url.href);
  };
  const trakt = createTrakt({ store: store, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: fetchFn });
  const app = await startTraktApp(trakt);
  try {
    let r = await fetch(app.base + '/api/trakt/device/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(r.status, 200);
    let data = await r.json();
    assert.equal(typeof data.id, 'string');
    assert.equal(data.userCode, 'ABCD-1234');
    assert.equal(data.verificationUrl, 'https://auth.trakt.tv/activate');
    assert.match(data.qr, /^data:image\/png;base64,/);
    assert.equal(data.expiresIn, 600);
    assert.equal(data.interval, 5);
    assert.ok(!JSON.stringify(data).includes('dev-code-1'), 'device_code stays server-side');
    const codeCall = calls.find(function (c) { return c.url.pathname === '/oauth/device/code'; });
    assert.deepEqual(codeCall.body, { client_id: 'test-trakt-client' });
    assert.equal(codeCall.headers['trakt-api-key'], 'test-trakt-client');
    assert.equal(codeCall.headers['trakt-api-version'], '2');

    // 400 from Trakt means pending; a second poll inside the interval returns
    // pending locally without hammering Trakt.
    r = await fetch(app.base + '/api/trakt/device/status?id=' + encodeURIComponent(data.id));
    assert.equal(r.status, 200);
    assert.equal((await r.json()).status, 'pending');
    const pollCount = calls.filter(function (c) { return c.url.pathname === '/oauth/device/token'; }).length;
    assert.equal(pollCount, 1);
    const pollCall = calls.filter(function (c) { return c.url.pathname === '/oauth/device/token'; })[0];
    assert.deepEqual(pollCall.body, {
      code: 'dev-code-1', client_id: 'test-trakt-client', client_secret: 'test-trakt-secret',
    });
    r = await fetch(app.base + '/api/trakt/device/status?id=' + encodeURIComponent(data.id));
    assert.equal((await r.json()).status, 'pending');
    assert.equal(calls.filter(function (c) { return c.url.pathname === '/oauth/device/token'; }).length, 1);

    // A fresh flow can complete and stores the tokens server-side only.
    r = await fetch(app.base + '/api/trakt/device/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    data = await r.json();
    tokenStatus = 200;
    tokenBody = { access_token: 'trakt-access-1', refresh_token: 'trakt-refresh-1', expires_in: 3600, scope: 'public' };
    r = await fetch(app.base + '/api/trakt/device/status?id=' + encodeURIComponent(data.id));
    let polled = await r.json();
    assert.equal(polled.status, 'connected');
    assert.equal(polled.account.username, 'alice');
    assert.ok(!JSON.stringify(polled).includes('trakt-access-1'));
    assert.ok(!JSON.stringify(polled).includes('trakt-refresh-1'));
    const stored = store.getAccount('u1');
    assert.equal(stored.accessToken, 'trakt-access-1');
    assert.equal(stored.refreshToken, 'trakt-refresh-1');
    assert.equal(stored.user.username, 'alice');
    assert.ok(stored.expiresAt > Date.now() + 3000 * 1000);

    // Error statuses from Trakt map to clear terminal states.
    const cases = [
      [410, 'expired', /expired/i],
      [418, 'denied', /denied/i],
      [404, 'failed', /invalid/i],
      [409, 'failed', /already used/i],
    ];
    for (const entry of cases) {
      r = await fetch(app.base + '/api/trakt/device/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      data = await r.json();
      tokenStatus = entry[0];
      tokenBody = { error: 'nope' };
      r = await fetch(app.base + '/api/trakt/device/status?id=' + encodeURIComponent(data.id));
      polled = await r.json();
      assert.equal(polled.status, entry[1], 'status for HTTP ' + entry[0]);
      assert.match(polled.error, entry[2]);
    }

    // Cancel removes the pending flow.
    tokenStatus = 400;
    r = await fetch(app.base + '/api/trakt/device/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    data = await r.json();
    r = await fetch(app.base + '/api/trakt/device/cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: data.id }),
    });
    assert.equal(r.status, 200);
    r = await fetch(app.base + '/api/trakt/device/status?id=' + encodeURIComponent(data.id));
    assert.equal(r.status, 404);
    assert.equal((await r.json()).status, 'failed');
  } finally {
    await app.close();
  }
});

test('PKCE flow authorizes with S256 challenge, exchanges with verifier and refreshes with stored redirect URI', async () => {
  const store = makeStore();
  const tokenCalls = [];
  const mock = makeMockFetch(async function (info) {
    if (info.method === 'GET' && info.url.hostname === 'api.trakt.tv' && info.url.pathname === '/users/settings') {
      return jsonRes({
        user: {
          username: 'pkce-user', name: 'PKCE User',
          joined_at: '2021-02-03T00:00:00.000Z', ids: { slug: 'pkce-user' },
        },
      });
    }
    if (info.method === 'POST' && info.url.hostname === 'auth.trakt.tv' && info.url.pathname === '/oauth/token') {
      tokenCalls.push(info);
      if (info.body && info.body.grant_type === 'authorization_code') {
        return jsonRes({
          access_token: 'pkce-access-1', refresh_token: 'pkce-refresh-1',
          expires_in: 3600, scope: 'public',
        });
      }
      if (info.body && info.body.grant_type === 'refresh_token') {
        return jsonRes({
          access_token: 'pkce-access-2', refresh_token: 'pkce-refresh-2',
          expires_in: 3600, scope: 'public',
        });
      }
      return jsonRes({ error: 'unsupported_grant_type' }, 400);
    }
    return null;
  });
  const redirect = 'https://drive.example/api/trakt/callback';
  const trakt = createTrakt({
    store: store,
    clientId: 'test-trakt-client',
    clientSecret: '',
    redirectUri: redirect,
    fetch: mock.fetch,
  });
  const app = await startTraktApp(trakt);
  try {
    let r = await fetch(app.base + '/api/trakt/auth/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-user-id': 'u1' },
      body: JSON.stringify({ source: 'stremio' }),
    });
    assert.equal(r.status, 200);
    const start = await r.json();
    assert.equal(typeof start.id, 'string');
    assert.equal(start.redirectUri, redirect);
    assert.equal(start.expiresIn, 600);
    assert.match(start.qr, /^data:image\/png;base64,/);
    const authorize = new URL(start.authorizeUrl);
    assert.equal(authorize.origin, 'https://auth.trakt.tv');
    assert.equal(authorize.pathname, '/oauth/authorize');
    assert.equal(authorize.searchParams.get('response_type'), 'code');
    assert.equal(authorize.searchParams.get('client_id'), 'test-trakt-client');
    assert.equal(authorize.searchParams.get('redirect_uri'), redirect);
    assert.equal(authorize.searchParams.get('state'), start.id);
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    const challenge = authorize.searchParams.get('code_challenge');
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!start.authorizeUrl.includes('client_secret'));

    r = await fetch(app.base + '/api/trakt/auth/status?id=' + encodeURIComponent(start.id), {
      headers: { 'x-user-id': 'u1' },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { status: 'pending' });
    r = await fetch(app.base + '/api/trakt/auth/status?id=' + encodeURIComponent(start.id), {
      headers: { 'x-user-id': 'someone-else' },
    });
    assert.equal(r.status, 404);

    // The callback is handled by server-side state (no browser cookie needed)
    // and does not trust any request user header.
    r = await fetch(app.base + '/api/trakt/callback?code=auth-code-1&state=' + encodeURIComponent(start.id), {
      redirect: 'manual',
      headers: { 'x-user-id': 'attacker' },
    });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/stremio/');
    const tokenCall = tokenCalls.find(function (c) { return c.body.grant_type === 'authorization_code'; });
    assert.ok(tokenCall);
    assert.equal(tokenCall.body.code, 'auth-code-1');
    assert.equal(tokenCall.body.client_id, 'test-trakt-client');
    assert.equal(tokenCall.body.redirect_uri, redirect);
    assert.equal(tokenCall.body.code_verifier.length, 43);
    assert.equal(tokenCall.body.client_secret, undefined, 'PKCE exchange must not send client_secret');
    const computed = crypto.createHash('sha256').update(tokenCall.body.code_verifier).digest('base64url');
    assert.equal(computed, challenge, 'code_verifier matches the authorize code_challenge');
    assert.equal(tokenCall.headers['trakt-api-key'], 'test-trakt-client');
    assert.equal(tokenCall.headers['trakt-api-version'], '2');

    const stored = store.getAccount('u1');
    assert.equal(stored.accessToken, 'pkce-access-1');
    assert.equal(stored.refreshToken, 'pkce-refresh-1');
    assert.equal(stored.user.username, 'pkce-user');
    assert.equal(stored.user.redirectUri, redirect);
    assert.equal(store.getAccount('attacker'), null);

    r = await fetch(app.base + '/api/trakt/auth/status?id=' + encodeURIComponent(start.id), {
      headers: { 'x-user-id': 'u1' },
    });
    assert.equal(r.status, 200);
    const done = await r.json();
    assert.equal(done.status, 'connected');
    assert.equal(done.account.username, 'pkce-user');
    assert.ok(!JSON.stringify(done).includes('pkce-access-1'));
    assert.ok(!JSON.stringify(done).includes('pkce-refresh-1'));
    // Terminal status is single-read.
    r = await fetch(app.base + '/api/trakt/auth/status?id=' + encodeURIComponent(start.id), {
      headers: { 'x-user-id': 'u1' },
    });
    assert.equal(r.status, 404);
    // A replayed callback cannot be exchanged twice.
    r = await fetch(app.base + '/api/trakt/callback?code=auth-code-1&state=' + encodeURIComponent(start.id), {
      redirect: 'manual',
    });
    assert.equal(r.status, 400);
    assert.equal(tokenCalls.filter(function (c) { return c.body.grant_type === 'authorization_code'; }).length, 1);

    // Refreshing uses the redirect URI stored with the PKCE sign-in.
    store.accounts.get('u1').expiresAt = Date.now() - 1000;
    r = await fetch(app.base + '/api/trakt/continue?source=stremio&type=movie', {
      headers: { 'x-user-id': 'u1' },
    });
    assert.equal(r.status, 200);
    const refreshCall = tokenCalls.find(function (c) { return c.body.grant_type === 'refresh_token'; });
    assert.ok(refreshCall);
    assert.equal(refreshCall.body.refresh_token, 'pkce-refresh-1');
    assert.equal(refreshCall.body.redirect_uri, redirect);
    assert.equal(refreshCall.body.client_secret, undefined, 'no secret configured, no secret sent');
    const rotated = store.getAccount('u1');
    assert.equal(rotated.accessToken, 'pkce-access-2');
    assert.equal(rotated.refreshToken, 'pkce-refresh-2');
  } finally {
    await app.close();
  }
});

test('PKCE callback handles denial, bad state and failed token exchange', async () => {
  const store = makeStore();
  let exchangeResponse = null;
  const mock = makeMockFetch(async function (info) {
    if (info.method === 'POST' && info.url.hostname === 'auth.trakt.tv' && info.url.pathname === '/oauth/token') {
      return exchangeResponse || jsonRes({ error: 'invalid_grant' }, 400);
    }
    return null;
  });
  const trakt = createTrakt({
    store: store,
    clientId: 'test-trakt-client',
    clientSecret: '',
    redirectUri: 'https://drive.example/api/trakt/callback',
    fetch: mock.fetch,
  });
  const app = await startTraktApp(trakt);
  try {
    async function startFlow() {
      const r = await fetch(app.base + '/api/trakt/auth/start', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ source: 'iptv' }),
      });
      assert.equal(r.status, 200);
      return r.json();
    }

    // Unknown state.
    let r = await fetch(app.base + '/api/trakt/callback?code=x&state=not-a-flow', { redirect: 'manual' });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /expired or is invalid/i);

    // User denies access.
    let flow = await startFlow();
    r = await fetch(app.base + '/api/trakt/callback?error=access_denied&state=' + encodeURIComponent(flow.id), { redirect: 'manual' });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /denied/i);
    r = await fetch(app.base + '/api/trakt/auth/status?id=' + encodeURIComponent(flow.id));
    let st = await r.json();
    assert.equal(st.status, 'failed');
    assert.match(st.error, /denied/i);
    assert.equal(store.getAccount('u1'), null);

    // Token exchange rejected by Trakt.
    flow = await startFlow();
    r = await fetch(app.base + '/api/trakt/callback?code=bad-code&state=' + encodeURIComponent(flow.id), { redirect: 'manual' });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /Could not complete Trakt sign-in/i);
    r = await fetch(app.base + '/api/trakt/auth/status?id=' + encodeURIComponent(flow.id));
    st = await r.json();
    assert.equal(st.status, 'failed');
    assert.match(st.error, /Could not complete/i);
    assert.equal(store.getAccount('u1'), null);

    // Successful exchange stores tokens for the flow owner.
    flow = await startFlow();
    exchangeResponse = jsonRes({
      access_token: 'ok-access', refresh_token: 'ok-refresh',
      expires_in: 3600, scope: 'public',
    });
    r = await fetch(app.base + '/api/trakt/callback?code=good-code&state=' + encodeURIComponent(flow.id), { redirect: 'manual' });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/iptv/');
    assert.equal(store.getAccount('u1').accessToken, 'ok-access');

    // Cancel removes a pending flow.
    flow = await startFlow();
    r = await fetch(app.base + '/api/trakt/auth/cancel', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: flow.id }),
    });
    assert.equal(r.status, 200);
    r = await fetch(app.base + '/api/trakt/auth/status?id=' + encodeURIComponent(flow.id));
    assert.equal(r.status, 404);
  } finally {
    await app.close();
  }
});

test('PKCE validates redirect URI setup and accepts derived loopback origin in development', async () => {
  const store = makeStore();
  const trakt = createTrakt({
    store: store, clientId: 'test-trakt-client', clientSecret: '',
    fetch: async function () { throw new Error('no upstream needed'); },
  });
  const app = await startTraktApp(trakt);
  try {
    // Loopback HTTP is allowed for local development and derived from the request.
    let r = await fetch(app.base + '/api/trakt/auth/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(r.status, 200);
    let data = await r.json();
    assert.equal(data.redirectUri, app.base + '/api/trakt/callback');
    assert.ok(data.authorizeUrl.includes(encodeURIComponent(app.base + '/api/trakt/callback')));

    // Plain HTTP on a non-local host is rejected for PKCE hygiene.
    r = await fetch(app.base + '/api/trakt/auth/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-host': 'drive.example', 'x-forwarded-proto': 'http' },
      body: '{}',
    });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /TRAKT_REDIRECT_URI/);

    // HTTPS reverse-proxy origin derives the callback automatically.
    r = await fetch(app.base + '/api/trakt/auth/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-host': 'drive.example', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ source: 'iptv' }),
    });
    assert.equal(r.status, 200);
    data = await r.json();
    assert.equal(data.redirectUri, 'https://drive.example/api/trakt/callback');
  } finally {
    await app.close();
  }
});

test('unconfigured Trakt explains setup and rejects device login', async () => {
  const store = makeStore();
  const trakt = createTrakt({ store: store, clientId: '', clientSecret: '', fetch: async function () { throw new Error('no upstream'); } });
  const app = await startTraktApp(trakt);
  try {
    let r = await fetch(app.base + '/api/trakt/status');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { configured: false, connected: false, account: null, expiresAt: null });
    r = await fetch(app.base + '/api/trakt/device/start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(r.status, 503);
    assert.match((await r.json()).error, /TRAKT_CLIENT_ID/);
  } finally {
    await app.close();
  }
});

test('expired access tokens refresh with rotation and snapshots are cached per user', async () => {
  const store = makeStore({
    u1: {
      accessToken: 'old-access', refreshToken: 'refresh-1',
      expiresAt: Date.now() - 1000, scope: 'public', user: { username: 'alice' },
    },
  });
  const mock = makeMockFetch(async function (info) {
    if (info.url.hostname === 'auth.trakt.tv' && info.url.pathname === '/oauth/token') {
      return jsonRes({
        access_token: 'access-2', refresh_token: 'refresh-2',
        expires_in: 3600, scope: 'public',
      });
    }
    return null;
  });
  const trakt = createTrakt({ store: store, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: mock.fetch });
  const app = await startTraktApp(trakt);
  try {
    let r = await fetch(app.base + '/api/trakt/continue?source=stremio&type=movie');
    assert.equal(r.status, 200);
    let raw = await r.text();
    assert.ok(!raw.includes('access-2'));
    assert.ok(!raw.includes('refresh-2'));
    const data = JSON.parse(raw);
    assert.equal(data.connected, true);
    const matrix = data.items.find(function (it) { return it.id === 'tt0133093'; });
    assert.ok(matrix, 'watched/paused movie is in continue shelf');
    assert.equal(matrix.name, 'The Matrix');
    assert.equal(matrix.releaseInfo, '1999');
    assert.equal(matrix.trakt.watched, true);
    assert.equal(matrix.trakt.progress, 50);
    assert.equal(matrix.trakt.runtime, 8160);
    assert.equal(matrix.trakt.resume, 4080);
    assert.equal(matrix.trakt.ids.trakt, 481);

    const refreshCall = mock.calls.filter(function (c) { return c.url.pathname === '/oauth/token'; });
    assert.equal(refreshCall.length, 1);
    assert.equal(refreshCall[0].body.refresh_token, 'refresh-1');
    assert.equal(refreshCall[0].body.grant_type, 'refresh_token');
    assert.equal(refreshCall[0].body.client_id, 'test-trakt-client');
    assert.equal(refreshCall[0].body.client_secret, 'test-trakt-secret');
    assert.equal(refreshCall[0].headers['trakt-api-key'], 'test-trakt-client');

    const stored = store.getAccount('u1');
    assert.equal(stored.accessToken, 'access-2');
    assert.equal(stored.refreshToken, 'refresh-2', 'single-use refresh token is rotated');
    assert.ok(stored.expiresAt > Date.now() + 3000 * 1000);

    const apiCalls = mock.calls.filter(function (c) { return c.url.hostname === 'api.trakt.tv'; });
    assert.ok(apiCalls.length >= 4);
    apiCalls.forEach(function (call) {
      assert.equal(call.headers.Authorization, 'Bearer access-2');
      assert.equal(call.headers['trakt-api-key'], 'test-trakt-client');
      assert.equal(call.headers['trakt-api-version'], '2');
      assert.equal(call.headers['Content-Type'], 'application/json');
      assert.ok(call.headers['User-Agent']);
    });
    const watchedMoviesCall = apiCalls.find(function (c) { return c.url.pathname === '/sync/watched/movies'; });
    assert.equal(watchedMoviesCall.url.searchParams.get('extended'), 'full,images');
    const progressCall = apiCalls.find(function (c) { return c.url.pathname === '/sync/progress/watched'; });
    assert.equal(progressCall.url.searchParams.get('page'), '1');
    assert.equal(progressCall.url.searchParams.get('limit'), '100');

    // Second continue within the 60s TTL reuses the cached snapshot.
    const before = mock.calls.length;
    r = await fetch(app.base + '/api/trakt/continue?source=stremio&type=movie');
    assert.equal(r.status, 200);
    assert.equal(mock.calls.length, before, 'snapshot cache prevents upstream calls');
  } finally {
    await app.close();
  }
});

test('invalid refresh grants delete the local account and return 401 reconnect', async () => {
  const store = makeStore({
    u1: {
      accessToken: 'old-access', refreshToken: 'dead-refresh',
      expiresAt: Date.now() - 1000, scope: 'public', user: { username: 'alice' },
    },
  });
  const mock = makeMockFetch(async function (info) {
    if (info.url.hostname === 'auth.trakt.tv' && info.url.pathname === '/oauth/token') {
      return jsonRes({ error: 'invalid_grant', error_description: 'session not found' }, 400);
    }
    return null;
  });
  const trakt = createTrakt({ store: store, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: mock.fetch });
  const app = await startTraktApp(trakt);
  try {
    let r = await fetch(app.base + '/api/trakt/continue?source=stremio&type=movie');
    assert.equal(r.status, 401);
    const data = await r.json();
    assert.equal(data.reconnect, true);
    assert.match(data.error, /session expired/i);
    assert.equal(store.getAccount('u1'), null);
    r = await fetch(app.base + '/api/trakt/status');
    const st = await r.json();
    assert.equal(st.configured, true);
    assert.equal(st.connected, false);
    assert.equal(st.account, null);
  } finally {
    await app.close();
  }
});

test('disconnect revokes both tokens and deletes the account even if revocation fails', async () => {
  const store = makeStore({
    u1: {
      accessToken: 'access-x', refreshToken: 'refresh-x',
      expiresAt: Date.now() + 100000, scope: 'public', user: { username: 'alice' },
    },
  });
  let failRevoke = false;
  const calls = [];
  const fetchFn = async function (input, init) {
    const url = new URL(String(input));
    const body = init && typeof init.body === 'string' ? JSON.parse(init.body) : null;
    calls.push({ url: url, headers: (init && init.headers) || {}, body: body });
    if (url.pathname === '/oauth/revoke') {
      if (failRevoke) throw new Error('network down');
      return jsonRes({});
    }
    throw new Error('Unexpected fetch: ' + url.href);
  };
  const trakt = createTrakt({ store: store, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: fetchFn });
  const app = await startTraktApp(trakt);
  try {
    let r = await fetch(app.base + '/api/trakt/disconnect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
    assert.equal(store.getAccount('u1'), null);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls.map(function (c) { return c.body.token; }).sort(), ['access-x', 'refresh-x']);
    calls.forEach(function (call) {
      assert.equal(call.url.hostname, 'auth.trakt.tv');
      assert.equal(call.body.client_id, 'test-trakt-client');
      assert.equal(call.headers['trakt-api-key'], 'test-trakt-client');
    });

    store.upsertAccount('u1', {
      accessToken: 'access-y', refreshToken: 'refresh-y',
      expiresAt: Date.now() + 100000, scope: 'public', user: {},
    });
    failRevoke = true;
    r = await fetch(app.base + '/api/trakt/disconnect', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(r.status, 200);
    assert.equal(store.getAccount('u1'), null);
  } finally {
    await app.close();
  }
});

test('scrobbling resolves Trakt IDs, validates input and maps upstream responses', async () => {
  const store = makeStore(validAccount('u1'));
  const state = { movieSearch: [], epLookup: 0, scrobbleStatus: 201 };
  const mock = makeMockFetch(async function (info) {
    if (info.method === 'GET' && info.url.pathname === '/search/movie') {
      return jsonRes(state.movieSearch);
    }
    if (info.method === 'GET' && info.url.pathname === '/shows/tt5753856/seasons/1/episodes/2') {
      state.epLookup++;
      return jsonRes({
        season: 1, number: 2, title: 'Lies',
        ids: { trakt: 9002, imdb: 'tt9000002', tmdb: 2, tvdb: 2 },
      });
    }
    if (info.method === 'POST' && info.url.pathname.indexOf('/scrobble/') === 0) {
      if (state.scrobbleStatus !== 201) {
        return jsonRes({ error: 'scrobble error' }, state.scrobbleStatus);
      }
      return jsonRes({ id: 1, action: info.url.pathname.split('/').pop(), progress: info.body.progress }, 201);
    }
    return null;
  });
  const trakt = createTrakt({ store: store, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: mock.fetch });
  const app = await startTraktApp(trakt);
  try {
    function post(body) {
      return fetch(app.base + '/api/trakt/scrobble', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-id': 'u1' },
        body: JSON.stringify(body),
      });
    }
    function scrobbleCalls(action) {
      return mock.calls.filter(function (c) {
        return c.method === 'POST' && c.url.pathname === '/scrobble/' + action;
      });
    }

    // Direct movie IDs, rounded progress, and snapshot invalidation.
    let r = await fetch(app.base + '/api/trakt/continue?source=stremio&type=movie');
    assert.equal(r.status, 200);
    const snapshotCallsBefore = mock.calls.filter(function (c) { return c.url.pathname === '/sync/watched/movies'; }).length;
    assert.equal(snapshotCallsBefore, 1);

    r = await post({ action: 'start', progress: 42.345, kind: 'movie', ids: { trakt: 481, imdb: 'tt0133093' } });
    assert.equal(r.status, 200);
    let data = await r.json();
    assert.equal(data.ok, true);
    assert.equal(data.action, 'start');
    let call = scrobbleCalls('start').pop();
    assert.deepEqual(call.body, { progress: 42.35, movie: { ids: { trakt: 481, imdb: 'tt0133093' } } });
    assert.equal(call.headers.Authorization, 'Bearer access-valid');

    r = await fetch(app.base + '/api/trakt/continue?source=stremio&type=movie');
    assert.equal(r.status, 200);
    const snapshotCallsAfter = mock.calls.filter(function (c) { return c.url.pathname === '/sync/watched/movies'; }).length;
    assert.equal(snapshotCallsAfter, snapshotCallsBefore + 1, 'scrobble invalidates the snapshot cache');

    // Stop below 1% is skipped locally.
    r = await post({ action: 'stop', progress: 0.5, kind: 'movie', ids: { trakt: 481 } });
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, skipped: 'progress', action: 'stop' });
    assert.equal(scrobbleCalls('stop').length, 0);

    // Validation errors.
    r = await post({ action: 'rewind', progress: 10, ids: { trakt: 481 } });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /action must be/);
    r = await post({ action: 'start', progress: 'not-a-number', ids: { trakt: 481 } });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /progress must be/);

    // Title/year search resolves missing movie IDs.
    state.movieSearch = [{
      type: 'movie',
      movie: { title: 'The Matrix', year: 1999, ids: MATRIX_IDS },
    }];
    r = await post({ action: 'pause', progress: 12.5, kind: 'movie', title: 'The Matrix', year: 1999 });
    assert.equal(r.status, 200);
    call = scrobbleCalls('pause').pop();
    assert.equal(call.body.movie.ids.trakt, 481);
    assert.equal(call.body.movie.ids.imdb, 'tt0133093');
    assert.equal(call.body.progress, 12.5);
    const searchCall = mock.calls.filter(function (c) { return c.url.pathname === '/search/movie'; }).pop();
    assert.equal(searchCall.url.searchParams.get('query'), 'The Matrix');
    assert.equal(searchCall.url.searchParams.get('extended'), 'full');
    assert.equal(searchCall.url.searchParams.get('limit'), '10');

    // Episode IDs resolve from the show IMDb id + season/number and are cached.
    const epBody = {
      action: 'stop', progress: 90, kind: 'episode',
      show: { ids: { imdb: 'tt5753856' }, title: 'Dark', year: 2017 },
      episode: { ids: {}, season: 1, number: 2 },
    };
    r = await post(epBody);
    assert.equal(r.status, 200);
    call = scrobbleCalls('stop').pop();
    assert.deepEqual(call.body, {
      progress: 90,
      episode: { ids: { trakt: 9002, imdb: 'tt9000002', tmdb: 2, tvdb: 2 } },
    });
    assert.equal(state.epLookup, 1);
    r = await post(epBody);
    assert.equal(r.status, 200);
    assert.equal(state.epLookup, 1, 'episode lookup is cached');

    // Duplicate (409) and rejected (422) scrobbles are not user-facing errors;
    // an unmatched title is a 404.
    state.scrobbleStatus = 409;
    r = await post({ action: 'stop', progress: 90, kind: 'episode', show: { ids: { imdb: 'tt5753856' } }, episode: { ids: { trakt: 9002 } } });
    assert.equal(r.status, 200);
    data = await r.json();
    assert.equal(data.duplicate, true);
    state.scrobbleStatus = 422;
    r = await post({ action: 'stop', progress: 20, kind: 'movie', ids: { trakt: 481 } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).skipped, 'rejected');
    state.scrobbleStatus = 201;
    state.movieSearch = [];
    r = await post({ action: 'start', progress: 5, kind: 'movie', title: 'No Such Film', year: 1900 });
    assert.equal(r.status, 404);
    assert.match((await r.json()).error, /Could not match/);

    // Not connected.
    const emptyStore = makeStore();
    const trakt2 = createTrakt({ store: emptyStore, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: mock.fetch });
    const app2 = await startTraktApp(trakt2);
    try {
      let r2 = await fetch(app2.base + '/api/trakt/scrobble', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'start', progress: 10, ids: { trakt: 1 } }),
      });
      assert.equal(r2.status, 409);
      assert.match((await r2.json()).error, /not connected/i);
      r2 = await fetch(app2.base + '/api/trakt/continue?source=stremio&type=movie');
      assert.deepEqual(await r2.json(), { connected: false, items: [] });
    } finally {
      await app2.close();
    }
  } finally {
    await app.close();
  }
});

test('enriches IPTV lists, series episodes and continue shelves', async () => {
  const store = makeStore(validAccount('u1'));
  const mock = makeMockFetch();
  const trakt = createTrakt({ store: store, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: mock.fetch });

  const movies = await trakt.enrichIptvList('u1', 'vod', [
    { id: '501', type: 'vod', name: 'Matrix', year: '1999' },
    { id: '599', type: 'vod', name: 'Unknown Film', year: '2020' },
  ]);
  assert.equal(movies[0].trakt.ids.trakt, 481);
  assert.equal(movies[0].trakt.watched, true);
  assert.equal(movies[0].trakt.progress, 50);
  assert.equal(movies[0].trakt.runtime, 8160);
  assert.equal(movies[0].trakt.resume, 4080);
  assert.equal(movies[1].trakt, undefined);

  const seriesList = await trakt.enrichIptvList('u1', 'series', [
    { id: '789', type: 'series', name: 'Dark', year: '2017' },
  ]);
  assert.equal(seriesList[0].trakt.ids.imdb, 'tt5753856');
  assert.equal(seriesList[0].trakt.progress, 25);
  assert.equal(seriesList[0].trakt.resume, 750);
  assert.equal(seriesList[0].trakt.runtime, 3000);
  assert.equal(seriesList[0].trakt.episode.season, 1);
  assert.equal(seriesList[0].trakt.episode.number, 2);
  assert.equal(seriesList[0].trakt.nextEpisode.number, 3);

  const detail = await trakt.enrichIptvSeries('u1', { id: '789', name: 'Dark', year: '2017' }, [
    { id: '987', season: 1, episode: 1 },
    { id: '988', season: 1, episode: 2 },
    { id: '989', season: 1, episode: 3 },
  ]);
  assert.equal(detail.series.trakt.ids.trakt, 12345);
  assert.equal(detail.episodes[0].trakt.watched, true);
  assert.equal(detail.episodes[0].trakt.progress, 0);
  assert.equal(detail.episodes[1].trakt.watched, false);
  assert.equal(detail.episodes[1].trakt.progress, 25);
  assert.equal(detail.episodes[1].trakt.resume, 750);
  assert.equal(detail.episodes[1].trakt.runtime, 3000);
  assert.equal(detail.episodes[2].trakt, undefined);
  const progressCalls = mock.calls.filter(function (c) { return c.url.pathname === '/shows/12345/progress/watched'; });
  assert.equal(progressCalls.length, 1);
  assert.equal(progressCalls[0].url.searchParams.get('hidden'), 'true');
  assert.equal(progressCalls[0].url.searchParams.get('specials'), 'true');
  assert.equal(progressCalls[0].url.searchParams.get('extended'), 'full');
  await trakt.enrichIptvSeries('u1', { id: '789', name: 'Dark', year: '2017' }, []);
  assert.equal(mock.calls.filter(function (c) { return c.url.pathname === '/shows/12345/progress/watched'; }).length, 1);

  const app = await startTraktApp(trakt, {
    getIptvCatalog: async function (userId, type) {
      if (type === 'vod') return [{ id: '501', type: 'vod', name: 'Matrix', year: '1999' }];
      return [{ id: '789', type: 'series', name: 'Dark', year: '2017' }];
    },
  });
  try {
    let r = await fetch(app.base + '/api/trakt/continue?source=iptv&type=vod');
    assert.equal(r.status, 200);
    let data = await r.json();
    assert.equal(data.connected, true);
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].id, '501');
    assert.equal(data.items[0].trakt.progress, 50);
    r = await fetch(app.base + '/api/trakt/continue?source=iptv&type=series');
    data = await r.json();
    assert.equal(data.items[0].id, '789');
    assert.equal(data.items[0].trakt.progress, 25);
    r = await fetch(app.base + '/api/trakt/continue?source=nope&type=movie');
    assert.equal(r.status, 400);
    r = await fetch(app.base + '/api/trakt/continue?source=iptv&type=book');
    assert.equal(r.status, 400);
  } finally {
    await app.close();
  }
});

test('enriches Stremio catalogs, search, details and episodes', async () => {
  const store = makeStore(validAccount('u1'));
  const mock = makeMockFetch();
  const trakt = createTrakt({ store: store, clientId: 'test-trakt-client', clientSecret: 'test-trakt-secret', fetch: mock.fetch });

  const metas = await trakt.enrichStremioMetas('u1', 'movie', [
    { id: 'tt0133093', type: 'movie', name: 'The Matrix', releaseInfo: '1999' },
    { id: 'tt9999999', type: 'movie', name: 'Other Film', releaseInfo: '2020' },
  ]);
  assert.equal(metas[0].trakt.ids.trakt, 481);
  assert.equal(metas[0].trakt.progress, 50);
  assert.equal(metas[0].trakt.resume, 4080);
  assert.equal(metas[1].trakt, undefined);

  const search = await trakt.enrichStremioSearch('u1', {
    searchAvailable: true,
    items: [
      { id: 'tt0133093', type: 'movie', name: 'The Matrix' },
      { id: 'tt5753856', type: 'series', name: 'Dark', releaseInfo: '2017' },
    ],
  });
  assert.equal(search.searchAvailable, true);
  assert.equal(search.items[0].trakt.ids.imdb, 'tt0133093');
  assert.equal(search.items[1].trakt.ids.trakt, 12345);
  assert.equal(search.items[1].trakt.progress, 25);

  const meta = await trakt.enrichStremioMeta('u1', 'series', {
    id: 'tt5753856', type: 'series', name: 'Dark', releaseInfo: '2017',
    videos: [
      { id: 'tt5753856:1:1', season: 1, episode: 1, name: 'Secrets' },
      { id: 'tt5753856:1:2', season: 1, episode: 2, name: 'Lies' },
      { id: 'tt5753856:1:3', season: 1, episode: 3, name: 'Past' },
      { id: 'tt5753856:2:1', season: 2, episode: 1, name: 'Return' },
    ],
  });
  assert.equal(meta.trakt.progress, 25);
  assert.equal(meta.trakt.episode.season, 1);
  assert.equal(meta.trakt.episode.number, 2);
  assert.equal(meta.videos[0].trakt.watched, true);
  assert.equal(meta.videos[1].trakt.progress, 25);
  assert.equal(meta.videos[1].trakt.resume, 750);
  assert.equal(meta.videos[1].trakt.runtime, 3000);
  assert.equal(meta.videos[2].trakt, undefined);
  assert.equal(meta.videos[3].trakt, undefined);

  const movieMeta = await trakt.enrichStremioMeta('u1', 'movie', CINEMETA_MATRIX);
  assert.equal(movieMeta.trakt.ids.trakt, 481);
  assert.equal(movieMeta.trakt.runtime, 8160);

  const app = await startTraktApp(trakt);
  try {
    let r = await fetch(app.base + '/api/trakt/continue?source=stremio&type=series');
    assert.equal(r.status, 200);
    const data = await r.json();
    const show = data.items.find(function (it) { return it.id === 'tt5753856'; });
    assert.ok(show);
    assert.equal(show.type, 'series');
    assert.equal(show.trakt.episode.number, 2);
    assert.equal(show.trakt.resume, 750);
  } finally {
    await app.close();
  }
});

test('server wiring serves Trakt UI, status, IPTV and Stremio enrichment', async () => {
  const pageIptv = await fetch(base + '/iptv/');
  assert.equal(pageIptv.status, 200);
  const htmlIptv = await pageIptv.text();
  assert.match(htmlIptv, /\/shared\/trakt\.js/);
  assert.match(htmlIptv, /id="navTrakt"/);
  assert.match(htmlIptv, /id="traktContinue"/);
  assert.match(htmlIptv, /TVDTrakt/);

  const pageStremio = await fetch(base + '/stremio/');
  assert.equal(pageStremio.status, 200);
  const htmlStremio = await pageStremio.text();
  assert.match(htmlStremio, /\/shared\/trakt\.js/);
  assert.match(htmlStremio, /id="navTrakt"/);
  assert.match(htmlStremio, /id="traktContinue"/);
  assert.match(htmlStremio, /TVDTrakt/);

  const script = await fetch(base + '/shared/trakt.js');
  assert.equal(script.status, 200);
  const scriptText = await script.text();
  assert.match(scriptText, /\/api\/trakt\/auth\/start/);
  assert.match(scriptText, /\/api\/trakt\/device\/start/);
  assert.match(scriptText, /TVDTrakt/);

  let r = await fetch(base + '/api/trakt/status');
  assert.equal(r.status, 200);
  let st = await r.json();
  assert.equal(st.configured, true);
  assert.equal(st.connected, false);
  assert.equal(st.account, null);

  assert.ok(store.ensureUser({ id: 'local', kind: 'local', name: 'Local user' }));
  store.upsertTraktAccount('local', {
    accessToken: 'integration-access',
    refreshToken: 'integration-refresh',
    expiresAt: Date.now() + 3600 * 1000,
    scope: 'public',
    user: { username: 'alice', name: 'Alice' },
  });
  serverTraktHandler = async function (url, init) {
    const response = snapshotApi(url, init);
    if (response) return response;
    throw new Error('Unexpected Trakt server fetch: ' + url.href);
  };

  r = await fetch(base + '/api/trakt/status');
  st = await r.json();
  assert.equal(st.connected, true);
  assert.equal(st.account.username, 'alice');
  assert.ok(!JSON.stringify(st).includes('integration-access'));
  assert.ok(!JSON.stringify(st).includes('integration-refresh'));

  // IPTV Movies & Series responses carry normalized Trakt progress.
  r = await fetch(base + '/api/iptv/list?type=vod&category_id=20');
  assert.equal(r.status, 200);
  let data = await r.json();
  assert.equal(data.items[0].name, 'Matrix');
  assert.equal(data.items[0].trakt.progress, 50);
  assert.equal(data.items[0].trakt.resume, 4080);

  r = await fetch(base + '/api/iptv/list?type=series&category_id=30');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.items[0].name, 'Dark');
  assert.equal(data.items[0].trakt.progress, 25);
  assert.equal(data.items[0].trakt.episode.number, 2);

  r = await fetch(base + '/api/iptv/series/789');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.series.trakt.ids.trakt, 12345);
  assert.equal(data.episodes[0].trakt.watched, true);
  assert.equal(data.episodes[1].trakt.progress, 25);
  assert.equal(data.episodes[1].trakt.resume, 750);

  r = await fetch(base + '/api/iptv/search?q=matrix');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.groups.vod[0].trakt.progress, 50);

  r = await fetch(base + '/api/trakt/continue?source=iptv&type=vod');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.items[0].id, '501');
  assert.equal(data.items[0].trakt.progress, 50);

  // Stremio catalog, meta and search responses carry the same Trakt shape.
  r = await fetch(base + '/api/stremio/catalog?type=movie&id=top');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.metas[0].id, 'tt0133093');
  assert.equal(data.metas[0].trakt.progress, 50);

  r = await fetch(base + '/api/stremio/meta?type=series&id=tt5753856');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.meta.trakt.progress, 25);
  assert.equal(data.meta.videos[0].trakt.watched, true);
  assert.equal(data.meta.videos[1].trakt.progress, 25);
  assert.equal(data.meta.videos[1].trakt.runtime, 3000);

  r = await fetch(base + '/api/stremio/search?q=matrix');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.ok(data.items.some(function (m) { return m.trakt && m.trakt.progress === 50; }));

  r = await fetch(base + '/api/trakt/continue?source=stremio&type=movie');
  assert.equal(r.status, 200);
  data = await r.json();
  assert.equal(data.items[0].id, 'tt0133093');
  assert.equal(data.items[0].trakt.resume, 4080);

  // Scrobbling through the server route works with the stored account.
  r = await fetch(base + '/api/trakt/scrobble', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'pause', progress: 60, kind: 'movie', ids: { imdb: 'tt0133093' }, title: 'The Matrix', year: 1999 }),
  });
  assert.equal(r.status, 200);
  const scrobbled = await r.json();
  assert.equal(scrobbled.ok, true);
  assert.equal(scrobbled.action, 'pause');
});
