'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-ytoauth-'));
const storePath = path.join(tmp, 'youtube-oauth.json');
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.GOOGLE_CLIENT_ID = 'test-google-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'test-google-client-secret';
process.env.YOUTUBE_REDIRECT_URI = 'http://localhost:8742/api/youtube/callback';
process.env.YOUTUBE_OAUTH_STORE = storePath;
process.env.YOUTUBE_FEED_CHANNELS = '2';
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
delete process.env.YOUTUBE_API_KEY;

// ---- Fake Google OAuth + YouTube Data API (no network) ----
const realFetch = global.fetch;
const stub = {
  tokenCalls: [],
  apiCalls: [],
  playlistItemsCalls: 0,
  lastAuth: '',
};

function jsonResponse(status, obj) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    json: async function () { return obj; },
    text: async function () { return JSON.stringify(obj); },
  };
}

const SUBS = [
  { channelId: 'UCchanOne', title: 'Channel One', uploads: 'UUchanOne' },
  { channelId: 'UCchanTwo', title: 'Channel Two', uploads: 'UUchanTwo' },
  { channelId: 'UCchanThree', title: 'Channel Three', uploads: 'UUchanThree' },
];
const VIDEOS = {
  feedVid0001: { title: 'Feed Video 1', channel: 'Channel One', duration: 'PT2M', views: '100', publishedAt: '2026-01-01T00:00:00Z' },
  feedVid0002: { title: 'Feed Video 2', channel: 'Channel One', duration: 'PT4M', views: '200', publishedAt: '2026-01-03T00:00:00Z' },
  feedVid0003: { title: 'Feed Video 3', channel: 'Channel Two', duration: 'PT5M', views: '300', publishedAt: '2026-01-02T00:00:00Z' },
  playVid0001: { title: 'Playlist Video 1', channel: 'Channel One', duration: 'PT1M', views: '10', publishedAt: '2025-12-01T00:00:00Z' },
  playVid0002: { title: 'Playlist Video 2', channel: 'Channel Two', duration: 'PT3M', views: '20', publishedAt: '2025-12-02T00:00:00Z' },
  likedVid001: { title: 'Liked Video', channel: 'Channel Three', duration: 'PT6M', views: '400', publishedAt: '2025-11-01T00:00:00Z' },
};
const UPLOAD_PLAYLISTS = {
  UUchanOne: ['feedVid0001', 'feedVid0002'],
  UUchanTwo: ['feedVid0003'],
};

function videoItems(ids) {
  return ids.map(function (id) {
    const v = VIDEOS[id];
    return {
      id: id,
      snippet: {
        title: v.title,
        channelTitle: v.channel,
        publishedAt: v.publishedAt,
        thumbnails: { default: { url: 'https://i.ytimg.com/vi/' + id + '/default.jpg' } },
      },
      contentDetails: { duration: v.duration },
      statistics: { viewCount: v.views },
    };
  });
}

global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
    const body = new URLSearchParams(String((init && init.body) || ''));
    const grant = body.get('grant_type');
    stub.tokenCalls.push({ grant: grant, refresh: body.get('refresh_token'), code: body.get('code'), redirect: body.get('redirect_uri'), clientId: body.get('client_id') });
    if (grant === 'authorization_code') {
      if (body.get('code') === 'mobile-code') {
        return jsonResponse(200, { access_token: 'mobile-access', refresh_token: 'refresh-mobile', expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube.readonly' });
      }
      if (body.get('code') === 'short-code') {
        return jsonResponse(200, { access_token: 'short-access', refresh_token: 'refresh-short', expires_in: 0, scope: 'https://www.googleapis.com/auth/youtube.readonly' });
      }
      if (body.get('code') === 'bad-refresh-code') {
        return jsonResponse(200, { access_token: 'bad-access', refresh_token: 'refresh-bad', expires_in: 0, scope: 'https://www.googleapis.com/auth/youtube.readonly' });
      }
      return jsonResponse(200, { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube.readonly' });
    }
    if (grant === 'refresh_token') {
      if (body.get('refresh_token') === 'refresh-bad') {
        return jsonResponse(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      }
      return jsonResponse(200, { access_token: 'refreshed-access', expires_in: 3600, scope: 'https://www.googleapis.com/auth/youtube.readonly' });
    }
    return jsonResponse(400, { error: 'unsupported_grant_type' });
  }
  if (url.hostname === 'www.googleapis.com' && url.pathname.indexOf('/youtube/v3/') === 0) {
    const endpoint = url.pathname.slice('/youtube/v3/'.length);
    const params = url.searchParams;
    const auth = String((init && init.headers && init.headers.Authorization) || '');
    stub.apiCalls.push({ endpoint: endpoint, params: params, auth: auth });
    stub.lastAuth = auth;
    if (endpoint === 'channels') {
      if (params.get('mine') === 'true') {
        return jsonResponse(200, { items: [{ id: 'UCme', snippet: { title: 'Test Channel', thumbnails: { default: { url: 'https://yt3.googleusercontent.com/avatar.jpg' } } } }] });
      }
      const ids = String(params.get('id') || '').split(',').filter(Boolean);
      return jsonResponse(200, { items: SUBS.filter(function (s) { return ids.indexOf(s.channelId) >= 0; }).map(function (s) {
        return { id: s.channelId, contentDetails: { relatedPlaylists: { uploads: s.uploads } } };
      }) });
    }
    if (endpoint === 'subscriptions') {
      const max = parseInt(params.get('maxResults'), 10) || 50;
      const list = SUBS.slice(0, max);
      return jsonResponse(200, {
        items: list.map(function (s) {
          return {
            snippet: {
              title: s.title,
              description: s.title + ' description',
              resourceId: { channelId: s.channelId },
              thumbnails: { default: { url: 'https://yt3.googleusercontent.com/' + s.channelId + '.jpg' } },
            },
          };
        }),
        nextPageToken: SUBS.length > max ? 'next-page' : undefined,
        pageInfo: { totalResults: SUBS.length },
      });
    }
    if (endpoint === 'playlistItems') {
      const playlistId = params.get('playlistId');
      if (playlistId === 'PLtest123') {
        return jsonResponse(200, {
          items: ['playVid0001', 'playVid0002'].map(function (id) {
            return { snippet: { title: VIDEOS[id].title, publishedAt: VIDEOS[id].publishedAt }, contentDetails: { videoId: id } };
          }),
          pageInfo: { totalResults: 2 },
        });
      }
      stub.playlistItemsCalls++;
      const ids = UPLOAD_PLAYLISTS[playlistId] || [];
      return jsonResponse(200, {
        items: ids.slice(0, parseInt(params.get('maxResults'), 10) || 2).map(function (id) {
          return {
            snippet: { title: VIDEOS[id].title, publishedAt: VIDEOS[id].publishedAt, videoOwnerChannelTitle: VIDEOS[id].channel },
            contentDetails: { videoId: id },
          };
        }),
        pageInfo: { totalResults: ids.length },
      });
    }
    if (endpoint === 'videos') {
      if (params.get('myRating') === 'like') {
        return jsonResponse(200, { items: videoItems(['likedVid001']), pageInfo: { totalResults: 1 } });
      }
      const ids = String(params.get('id') || '').split(',').filter(Boolean);
      return jsonResponse(200, { items: videoItems(ids), pageInfo: { totalResults: ids.length } });
    }
    if (endpoint === 'playlists') {
      return jsonResponse(200, {
        items: [{
          id: 'PLtest123',
          snippet: {
            title: 'My Playlist',
            description: 'A playlist',
            channelTitle: 'Test Channel',
            publishedAt: '2025-01-01T00:00:00Z',
            thumbnails: { default: { url: 'https://i.ytimg.com/vi/playVid0001/default.jpg' } },
          },
          contentDetails: { itemCount: 2 },
        }],
        pageInfo: { totalResults: 1 },
      });
    }
    return jsonResponse(404, { error: { message: 'Unknown endpoint ' + endpoint } });
  }
  return realFetch(input, init);
};

const srv = require('../server/server');
let server, base;

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  global.fetch = realFetch;
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// YouTube account tokens now live in the per-user SQLite store, so API calls
// need no cookie at all (open-mode tests run as the built-in 'local' user).
function storedYouTubeAccount() {
  const Database = require('better-sqlite3');
  const db = new Database(require('../server/db').resolveDbPath(), { readonly: true });
  try {
    return db.prepare('SELECT * FROM youtube_accounts WHERE user_id = ?').get('local') || null;
  } finally {
    db.close();
  }
}

function setCookies(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = headers.get('set-cookie');
  return raw ? raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/) : [];
}

function cookieMap(setCookies) {
  const out = {};
  for (const sc of setCookies || []) {
    const part = sc.split(';')[0];
    const i = part.indexOf('=');
    out[part.slice(0, i)] = part.slice(i + 1);
  }
  return out;
}

function cookieHeader(map) {
  return Object.keys(map).map(function (k) { return k + '=' + map[k]; }).join('; ');
}

async function startLogin(next) {
  const r = await fetch(base + '/api/youtube/login' + (next ? '?next=' + encodeURIComponent(next) : ''), { redirect: 'manual' });
  const location = r.headers.get('location');
  const stateCookies = cookieMap(setCookies(r.headers));
  const state = stateCookies.tvd_yt_state;
  const nextCookie = stateCookies.tvd_yt_next;
  return { r, location, state, nextCookie, stateCookies };
}

async function completeLogin(code, next) {
  const login = await startLogin(next);
  const r = await fetch(base + '/api/youtube/callback?code=' + encodeURIComponent(code) + '&state=' + encodeURIComponent(login.state), {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login.stateCookies) },
  });
  return { login, r, cookies: cookieMap(setCookies(r.headers)) };
}

test('YouTube client loads the shared mobile sign-in flow', async () => {
  const r = await fetch(base + '/youtube/');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /\/mobile-auth\.js/);
  assert.match(html, /TVDMobileAuth\.open\('youtube'/);
});

test('login redirects to Google with offline read-only scope and state cookie', async () => {
  const login = await startLogin('/youtube/?nexttest=1');
  assert.equal(login.r.status, 302);
  const u = new URL(login.location);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(u.searchParams.get('client_id'), 'test-google-client-id');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:8742/api/youtube/callback');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/youtube.readonly');
  assert.equal(u.searchParams.get('access_type'), 'offline');
  assert.equal(u.searchParams.get('prompt'), 'consent');
  assert.ok(login.state && login.state.length >= 32);
  assert.equal(u.searchParams.get('state'), login.state);
  assert.match(login.r.headers.get('set-cookie'), /tvd_yt_state=.*HttpOnly; SameSite=Strict/);
  assert.ok(login.nextCookie);
});

test('callback exchanges the code and stores the tokens per user in the private SQLite store', async () => {
  const login = await startLogin();
  const beforeTokens = stub.tokenCalls.length;
  const r = await fetch(base + '/api/youtube/callback?code=good-code&state=' + encodeURIComponent(login.state), {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login.stateCookies) },
  });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/youtube/?youtube_login=success');
  // No per-browser session cookie is issued anymore; the legacy one is cleared.
  const clearCookies = setCookies(r.headers).filter(function (c) { return /Max-Age=0/.test(c); }).join('\n');
  assert.match(clearCookies, /tvd_yt_session=/);
  assert.match(clearCookies, /tvd_yt_state=/);
  assert.match(clearCookies, /tvd_yt_next=/);
  assert.equal(cookieMap(setCookies(r.headers)).tvd_yt_session, '');

  const exchange = stub.tokenCalls.slice(beforeTokens).filter(function (c) { return c.grant === 'authorization_code'; })[0];
  assert.equal(exchange.code, 'good-code');
  assert.equal(exchange.redirect, 'http://localhost:8742/api/youtube/callback');
  assert.equal(exchange.clientId, 'test-google-client-id');

  // Tokens persist per user in the 0600 SQLite database.
  const dbPath = require('../server/db').resolveDbPath();
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  const row = storedYouTubeAccount();
  assert.equal(row.refresh_token, 'refresh-1');
  assert.match(row.user_json, /Test Channel/);
});

test('account endpoint reports the signed-in user', async () => {
  const r = await fetch(base + '/api/youtube/account');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.configured, true);
  assert.equal(d.loggedIn, true);
  assert.equal(d.user.title, 'Test Channel');
  assert.equal(d.user.thumbnail, 'https://yt3.googleusercontent.com/avatar.jpg');

  // Signing out removes the per-user tokens; signing in again restores them.
  const out = await fetch(base + '/api/youtube/logout', { method: 'POST' });
  assert.equal(out.status, 200);
  assert.match(out.headers.get('set-cookie') || '', /tvd_yt_session=;.*Max-Age=0/);
  assert.equal(storedYouTubeAccount(), null);
  const anon = await fetch(base + '/api/youtube/account');
  assert.deepEqual(await anon.json(), { configured: true, loggedIn: false });

  await completeLogin('good-code');
  const back = await (await fetch(base + '/api/youtube/account')).json();
  assert.equal(back.loggedIn, true);
});

test('callback rejects mismatched state, denied consent and missing code', async () => {
  const login = await startLogin();
  const tokenBefore = stub.tokenCalls.length;
  let r = await fetch(base + '/api/youtube/callback?code=good-code&state=wrong-state', {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login.stateCookies) },
  });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /expired or was invalid/i);
  assert.equal(stub.tokenCalls.length, tokenBefore, 'token exchange must not run for bad state');

  r = await fetch(base + '/api/youtube/callback?error=access_denied&state=' + encodeURIComponent(login.state), {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login.stateCookies) },
  });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /cancelled|denied/i);

  const login2 = await startLogin();
  r = await fetch(base + '/api/youtube/callback?state=' + encodeURIComponent(login2.state), {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login2.stateCookies) },
  });
  assert.equal(r.status, 400);
});

test('YouTube mobile QR handoff stores OAuth on the server for the requesting screen user', async () => {
  const start = await fetch(base + '/api/mobile-auth/start?provider=youtube', { method: 'POST' });
  assert.equal(start.status, 200);
  const pair = await start.json();
  assert.match(pair.id, /^[a-f0-9]{48}$/);
  assert.match(pair.qr, /^data:image\/png;base64,/);
  assert.ok(pair.pollToken && pair.pollToken.length >= 64);

  const phonePage = await fetch(pair.pairingUrl);
  assert.equal(phonePage.status, 200);
  const phoneHtml = await phonePage.text();
  assert.match(phoneHtml, /Continue with Google/);
  assert.ok(!phoneHtml.includes(pair.pollToken), 'phone page must not receive the screen poll secret');

  const authorize = await fetch(base + '/api/mobile-auth/' + pair.id + '/authorize', { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  const providerUrl = new URL(authorize.headers.get('location'));
  assert.equal(providerUrl.origin, 'https://accounts.google.com');
  assert.equal(providerUrl.searchParams.get('redirect_uri'), 'http://localhost:8742/api/youtube/callback');
  const state = providerUrl.searchParams.get('state');
  assert.ok(state);

  const callback = await fetch(base + '/api/youtube/callback?code=mobile-code&state=' + encodeURIComponent(state), { redirect: 'manual' });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), '/mobile-login/' + pair.id + '?done=1');
  assert.equal(cookieMap(setCookies(callback.headers)).tvd_yt_session, undefined, 'OAuth session cookie is not issued to the phone');

  const badPoll = await fetch(base + '/api/mobile-auth/status?id=' + pair.id, { headers: { Authorization: 'Bearer wrong-secret' } });
  assert.equal(badPoll.status, 401);
  const poll = await fetch(base + '/api/mobile-auth/status?id=' + pair.id, { headers: { Authorization: 'Bearer ' + pair.pollToken } });
  assert.equal(poll.status, 200);
  assert.deepEqual(await poll.json(), { status: 'complete', provider: 'youtube' });
  assert.equal(cookieMap(setCookies(poll.headers)).tvd_yt_session, undefined, 'no session cookie is needed anymore');
  // The screen that started the QR flow is signed in with no cookie: the
  // tokens were stored against that user's account.
  const account = await fetch(base + '/api/youtube/account');
  assert.equal((await account.json()).loggedIn, true);
  const row = storedYouTubeAccount();
  assert.equal(row.refresh_token, 'refresh-mobile');

  // Re-link the main account for the remaining tests.
  await completeLogin('good-code');
});

test('account data endpoints require YouTube sign-in', async () => {
  // Sign out first: the account is per-user now, not per-browser cookie.
  await fetch(base + '/api/youtube/logout', { method: 'POST' });
  for (const p of ['/api/youtube/subscriptions', '/api/youtube/subscriptions/videos', '/api/youtube/playlists', '/api/youtube/playlist?playlistId=PLtest123', '/api/youtube/liked']) {
    const r = await fetch(base + p);
    assert.equal(r.status, 401, p);
    assert.match((await r.json()).error, /Not signed in/);
  }
  // Sign the main account back in for the rest of the suite.
  await completeLogin('good-code');
  const bad = await fetch(base + '/api/youtube/playlist?playlistId=bad id');
  assert.equal(bad.status, 400);
});

test('subscriptions, aggregated feed, playlists and liked videos use the OAuth token', async () => {
  // Subscriptions list
  let r = await fetch(base + '/api/youtube/subscriptions');
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.equal(d.source, 'youtube-api');
  assert.equal(d.items.length, 3);
  assert.equal(d.items[0].id, 'UCchanOne');
  assert.equal(d.items[0].title, 'Channel One');
  assert.ok(stub.lastAuth === 'Bearer access-1');

  // Aggregated feed (2 channels due to YOUTUBE_FEED_CHANNELS=2)
  const playlistCallsBefore = stub.playlistItemsCalls;
  r = await fetch(base + '/api/youtube/subscriptions/videos');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.channels, 2);
  assert.equal(d.truncated, true);
  assert.deepEqual(d.items.map(function (v) { return v.id; }), ['feedVid0002', 'feedVid0003', 'feedVid0001']);
  assert.equal(d.items[0].title, 'Feed Video 2');
  assert.equal(d.items[0].channel, 'Channel One');
  assert.equal(d.items[0].duration, 240);
  assert.equal(d.items[0].views, 200);
  assert.equal(stub.playlistItemsCalls - playlistCallsBefore, 2);

  // Second feed request is served from the in-memory cache (no extra API calls)
  const apiCallsBefore = stub.apiCalls.length;
  r = await fetch(base + '/api/youtube/subscriptions/videos');
  assert.equal(r.status, 200);
  assert.equal(stub.apiCalls.length, apiCallsBefore);

  // Playlists
  r = await fetch(base + '/api/youtube/playlists');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.items.length, 1);
  assert.equal(d.items[0].id, 'PLtest123');
  assert.equal(d.items[0].title, 'My Playlist');
  assert.equal(d.items[0].channel, 'Test Channel');
  assert.equal(d.items[0].itemCount, 2);

  // Playlist videos
  r = await fetch(base + '/api/youtube/playlist?playlistId=PLtest123');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.playlistId, 'PLtest123');
  assert.deepEqual(d.items.map(function (v) { return v.id; }), ['playVid0001', 'playVid0002']);
  assert.equal(d.items[0].duration, 60);
  assert.equal(d.total, 2);

  // Liked videos
  r = await fetch(base + '/api/youtube/liked');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.items.length, 1);
  assert.equal(d.items[0].id, 'likedVid001');
  assert.equal(d.items[0].title, 'Liked Video');
  assert.equal(d.items[0].duration, 360);
});

test('expired access tokens are refreshed automatically', async () => {
  const flow = await completeLogin('short-code');
  assert.equal(flow.r.status, 302);

  const tokenBefore = stub.tokenCalls.length;
  let r = await fetch(base + '/api/youtube/account');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.loggedIn, true);
  const refresh = stub.tokenCalls.slice(tokenBefore).filter(function (c) { return c.grant === 'refresh_token'; });
  assert.equal(refresh.length, 1);
  assert.equal(refresh[0].refresh, 'refresh-short');

  r = await fetch(base + '/api/youtube/liked');
  assert.equal(r.status, 200);
  assert.equal(stub.lastAuth, 'Bearer refreshed-access');
  const refreshed = storedYouTubeAccount();
  assert.equal(refreshed.refresh_token, 'refresh-short');
  assert.equal(refreshed.access_token, 'refreshed-access');
});

test('revoked refresh tokens clear the account and return 401', async () => {
  const flow = await completeLogin('bad-refresh-code');
  assert.equal(flow.r.status, 302);

  const r = await fetch(base + '/api/youtube/liked');
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /expired|sign in again/i);
  assert.match(r.headers.get('set-cookie'), /tvd_yt_session=;.*Max-Age=0/);

  assert.equal(storedYouTubeAccount(), null, 'revoked account must be removed from the store');

  const acct = await fetch(base + '/api/youtube/account');
  assert.equal((await acct.json()).loggedIn, false);
});

test('logout removes the stored account and clears the legacy cookie', async () => {
  await completeLogin('good-code');
  const r = await fetch(base + '/api/youtube/logout', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.match(r.headers.get('set-cookie'), /tvd_yt_session=;.*Max-Age=0/);

  assert.equal(storedYouTubeAccount(), null, 'logged-out account must be removed from the store');

  const acct = await fetch(base + '/api/youtube/account');
  assert.equal((await acct.json()).loggedIn, false);
});
