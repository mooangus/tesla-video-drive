'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-twitch-'));
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.TWITCH_CLIENT_ID = 'test-twitch-client-id';
process.env.TWITCH_CLIENT_SECRET = 'test-twitch-client-secret';
process.env.TWITCH_REDIRECT_URI = 'http://localhost:8742/api/twitch/callback';
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
delete process.env.YOUTUBE_API_KEY;

// ---- Fake Twitch OAuth + Helix API (no network) ----
const realFetch = global.fetch;
const stub = {
  tokenCalls: [],
  helixCalls: [],
};

function jsonResponse(status, obj) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    json: async function () { return obj; },
    text: async function () { return JSON.stringify(obj); },
  };
}

const USERS = {
  alpha: { id: '1001', login: 'alpha', display_name: 'AlphaStream', profile_image_url: 'https://static-cdn.jtvnw.net/alpha.png' },
  beta: { id: '1002', login: 'beta', display_name: 'BetaPlays', profile_image_url: 'https://static-cdn.jtvnw.net/beta.png' },
  gamma: { id: '1003', login: 'gamma', display_name: 'GammaGaming', profile_image_url: 'https://static-cdn.jtvnw.net/gamma.png' },
  offlineguy: { id: '1004', login: 'offlineguy', display_name: 'OfflineGuy', profile_image_url: 'https://static-cdn.jtvnw.net/offline.png' },
  searchonly: { id: '1005', login: 'searchonly', display_name: 'SearchOnly', profile_image_url: 'https://static-cdn.jtvnw.net/searchonly.png' },
};
const ME = { id: '9999', login: 'meuser', display_name: 'MeUser', profile_image_url: 'https://static-cdn.jtvnw.net/me.png' };
const STREAMS = {
  alpha: {
    id: 'stream-alpha', user_id: '1001', user_login: 'alpha', user_name: 'AlphaStream',
    game_id: '509658', game_name: 'Just Chatting', title: 'Alpha live title',
    viewer_count: 1500, started_at: '2026-12-24T00:00:00Z',
    thumbnail_url: 'https://static-cdn.jtvnw.net/alpha-{width}x{height}.jpg',
  },
  gamma: {
    id: 'stream-gamma', user_id: '1003', user_login: 'gamma', user_name: 'GammaGaming',
    game_id: '12345', game_name: 'Retro', title: 'Gamma live title',
    viewer_count: 3200, started_at: '2026-12-24T01:00:00Z',
    thumbnail_url: 'https://static-cdn.jtvnw.net/gamma-{width}x{height}.jpg',
  },
};

global.fetch = async function (input, init) {
  const url = new URL(String(input));
  const headers = (init && init.headers) || {};
  if (url.hostname === 'id.twitch.tv' && url.pathname === '/oauth2/token') {
    const body = new URLSearchParams(String((init && init.body) || ''));
    stub.tokenCalls.push({
      grant: body.get('grant_type'),
      code: body.get('code'),
      redirect: body.get('redirect_uri'),
      clientId: body.get('client_id'),
      clientSecret: body.get('client_secret'),
    });
    if (body.get('grant_type') === 'client_credentials') {
      return jsonResponse(200, { access_token: 'app-token-1', expires_in: 3600, token_type: 'bearer' });
    }
    if (body.get('grant_type') === 'authorization_code') {
      if (body.get('code') === 'good-code') {
        return jsonResponse(200, { access_token: 'user-access-1', refresh_token: 'user-refresh-1', expires_in: 3600, scope: ['user:read:follows'] });
      }
      if (body.get('code') === 'expired-code') {
        return jsonResponse(200, { access_token: 'expired-token', expires_in: 3600, scope: ['user:read:follows'] });
      }
      return jsonResponse(400, { status: 400, message: 'Invalid authorization code' });
    }
    return jsonResponse(400, { error: 'unsupported_grant_type' });
  }
  if (url.hostname === 'api.twitch.tv' && url.pathname.indexOf('/helix/') === 0) {
    const endpoint = url.pathname.slice('/helix/'.length);
    const auth = String(headers.Authorization || '');
    const call = { endpoint: endpoint, auth: auth, clientId: headers['Client-ID'], params: [] };
    url.searchParams.forEach(function (value, key) { call.params.push([key, value]); });
    stub.helixCalls.push(call);
    if (auth === 'Bearer expired-token') return jsonResponse(401, { error: 'Unauthorized', status: 401, message: 'Invalid OAuth token' });
    if (endpoint === 'users') {
      const logins = url.searchParams.getAll('login').map(function (x) { return x.toLowerCase(); });
      if (logins.length) {
        return jsonResponse(200, { data: logins.map(function (l) { return USERS[l]; }).filter(Boolean) });
      }
      if (auth === 'Bearer user-access-1') return jsonResponse(200, { data: [ME] });
      return jsonResponse(401, { error: 'Unauthorized', status: 401, message: 'Invalid OAuth token' });
    }
    if (endpoint === 'channels/followed') {
      if (auth !== 'Bearer user-access-1') return jsonResponse(401, { error: 'Unauthorized', status: 401 });
      if (url.searchParams.get('user_id') !== ME.id) return jsonResponse(400, { error: 'bad user_id' });
      const after = url.searchParams.get('after') || '';
      if (!after) {
        return jsonResponse(200, {
          total: 4,
          data: [
            { broadcaster_login: 'alpha', broadcaster_name: 'AlphaStream' },
            { broadcaster_login: 'beta', broadcaster_name: 'BetaPlays' },
            { broadcaster_login: 'offlineguy', broadcaster_name: 'OfflineGuy' },
          ],
          pagination: { cursor: 'follow-page-2' },
        });
      }
      if (after === 'follow-page-2') {
        return jsonResponse(200, {
          total: 4,
          data: [{ broadcaster_login: 'gamma', broadcaster_name: 'GammaGaming' }],
          pagination: {},
        });
      }
      return jsonResponse(400, { error: 'bad cursor' });
    }
    if (endpoint === 'streams') {
      const userLogins = url.searchParams.getAll('user_login').map(function (x) { return x.toLowerCase(); });
      if (userLogins.length) {
        return jsonResponse(200, { data: userLogins.map(function (l) { return STREAMS[l]; }).filter(Boolean) });
      }
      let rows = Object.keys(STREAMS).map(function (k) { return STREAMS[k]; });
      const gameId = url.searchParams.get('game_id');
      if (gameId) rows = rows.filter(function (s) { return s.game_id === gameId; });
      const first = parseInt(url.searchParams.get('first'), 10) || 20;
      const after = url.searchParams.get('after') || '';
      const start = after === 'top-page-2' ? 1 : 0;
      const end = start + first;
      const page = rows.slice(start, end);
      return jsonResponse(200, {
        data: page,
        pagination: end < rows.length ? { cursor: 'top-page-2' } : {},
      });
    }
    if (endpoint === 'games/top') {
      return jsonResponse(200, {
        data: [
          { id: '509658', name: 'Just Chatting', box_art_url: 'https://static-cdn.jtvnw.net/ttv-boxart/509658-{width}x{height}.jpg' },
          { id: '12345', name: 'Retro', box_art_url: 'https://static-cdn.jtvnw.net/ttv-boxart/12345-{width}x{height}.jpg' },
        ],
      });
    }
    if (endpoint === 'search/channels') {
      const q = String(url.searchParams.get('query') || '').toLowerCase();
      const all = [
        { id: '1001', broadcaster_login: 'alpha', display_name: 'AlphaStream', game_name: 'Just Chatting', title: 'Alpha live title', thumbnail_url: 'https://static-cdn.jtvnw.net/alpha-{width}x{height}.jpg', is_live: true },
        { id: '1005', broadcaster_login: 'searchonly', display_name: 'SearchOnly', game_name: '', title: 'Search only channel', thumbnail_url: 'https://static-cdn.jtvnw.net/searchonly-{width}x{height}.jpg', is_live: false },
      ];
      return jsonResponse(200, {
        data: all.filter(function (c) {
          return c.broadcaster_login.indexOf(q) >= 0 || c.display_name.toLowerCase().indexOf(q) >= 0;
        }),
      });
    }
    return jsonResponse(404, { error: 'Unknown endpoint ' + endpoint });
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

function setCookies(headers) {
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  const raw = headers.get('set-cookie');
  return raw ? raw.split(/,(?=\s*[A-Za-z0-9_-]+=)/) : [];
}

function cookieMap(setCookiesList) {
  const out = {};
  for (const sc of setCookiesList || []) {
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
  const r = await fetch(base + '/api/twitch/login' + (next ? '?next=' + encodeURIComponent(next) : ''), { redirect: 'manual' });
  const location = r.headers.get('location');
  const stateCookies = cookieMap(setCookies(r.headers));
  return { r, location, state: stateCookies.tvd_twitch_state, nextCookie: stateCookies.tvd_twitch_next, stateCookies };
}

async function completeLogin(code, next) {
  const login = await startLogin(next);
  const r = await fetch(base + '/api/twitch/callback?code=' + encodeURIComponent(code) + '&state=' + encodeURIComponent(login.state), {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login.stateCookies) },
  });
  const cookies = cookieMap(setCookies(r.headers));
  return { login, r, cookies, cookie: 'tvd_twitch=' + cookies.tvd_twitch };
}

test('twitch client page is served and references the expanded UI', async () => {
  const r = await fetch(base + '/twitch-client/');
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Saved channels/);
  assert.match(html, /Following/);
  assert.match(html, /\/shared\/media-core\.js/);
  assert.match(html, /TVDMedia\.createStreamPlayer/);
  assert.ok(!html.includes('/api/live-audio'));
  assert.doesNotMatch(html, /alignAudio/);
  assert.match(html, /\/api\/twitch\/following/);
  assert.match(html, /\/mobile-auth\.js/);
  assert.match(html, /localStorage/);

  const shared = await fetch(base + '/shared/media-core.js');
  assert.equal(shared.status, 200);
  const player = await shared.text();
  assert.match(player, /function createStreamPlayer/);
  assert.match(player, /function createWebCodecsPlayer/);
  assert.match(player, /AudioDecoder/);
  assert.match(player, /audioOut\.context/);
  assert.match(player, /resumeAudio/);
});

test('login redirects to Twitch with scope, state and short-lived cookies', async () => {
  const login = await startLogin('/twitch-client/?from=test');
  assert.equal(login.r.status, 302);
  const u = new URL(login.location);
  assert.equal(u.origin + u.pathname, 'https://id.twitch.tv/oauth2/authorize');
  assert.equal(u.searchParams.get('client_id'), 'test-twitch-client-id');
  assert.equal(u.searchParams.get('redirect_uri'), 'http://localhost:8742/api/twitch/callback');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('scope'), 'user:read:follows');
  assert.ok(login.state && login.state.length >= 32);
  assert.equal(u.searchParams.get('state'), login.state);
  const raw = setCookies(login.r.headers).join('\n');
  assert.match(raw, /tvd_twitch_state=.*HttpOnly; SameSite=Strict; Max-Age=600/);
  assert.match(raw, /tvd_twitch_next=.*HttpOnly; SameSite=Strict; Max-Age=600/);
  assert.ok(login.nextCookie);
});

test('callback validates state and handles denied consent', async () => {
  const login = await startLogin();
  const before = stub.tokenCalls.length;
  let r = await fetch(base + '/api/twitch/callback?code=good-code&state=wrong-state', {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login.stateCookies) },
  });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /expired or was invalid/i);
  assert.equal(stub.tokenCalls.length, before, 'token exchange must not run for bad state');

  const noState = await fetch(base + '/api/twitch/callback?code=good-code', { redirect: 'manual' });
  assert.equal(noState.status, 400);

  r = await fetch(base + '/api/twitch/callback?error=access_denied&state=' + encodeURIComponent(login.state), {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login.stateCookies) },
  });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /cancelled|denied/i);

  const login2 = await startLogin();
  r = await fetch(base + '/api/twitch/callback?state=' + encodeURIComponent(login2.state), {
    redirect: 'manual',
    headers: { Cookie: cookieHeader(login2.stateCookies) },
  });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /Missing authorization code/i);
});

test('callback exchanges the code, stores the token per user server-side and redirects locally', async () => {
  const flow = await completeLogin('good-code', '/twitch-client/?from=test');
  assert.equal(flow.r.status, 302);
  assert.equal(flow.r.headers.get('location'), '/twitch-client/?from=test');
  // The token is never issued to the browser: the legacy per-browser cookie
  // is cleared and the account is attached to the signed-in user instead.
  const raw = setCookies(flow.r.headers).join('\n');
  assert.match(raw, /tvd_twitch=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0/);
  assert.match(raw, /tvd_twitch_state=;.*Max-Age=0/);
  assert.match(raw, /tvd_twitch_next=;.*Max-Age=0/);
  const exchange = stub.tokenCalls.slice().reverse().filter(function (c) { return c.grant === 'authorization_code'; })[0];
  assert.equal(exchange.code, 'good-code');
  assert.equal(exchange.redirect, 'http://localhost:8742/api/twitch/callback');
  assert.equal(exchange.clientId, 'test-twitch-client-id');
  assert.equal(exchange.clientSecret, 'test-twitch-client-secret');

  // Signed in with no cookie at all: the token lives in the server-side
  // per-user store.
  const acct = await fetch(base + '/api/twitch/account');
  const ad = await acct.json();
  assert.equal(ad.configured, true);
  assert.equal(ad.loggedIn, true);
  assert.equal(ad.user.login, 'meuser');
  const Database = require('better-sqlite3');
  const db = new Database(require('../server/db').resolveDbPath(), { readonly: true });
  const row = db.prepare("SELECT access_token FROM twitch_accounts WHERE user_id = 'local'").get();
  db.close();
  assert.equal(row.access_token, 'user-access-1');

  // Bad code returns 502 and never stores a token.
  const before = stub.tokenCalls.length;
  const bad = await completeLogin('bad-code');
  assert.equal(bad.r.status, 502);
  assert.match(await bad.r.text(), /rejected the sign-in request/i);
  assert.equal(stub.tokenCalls.length, before + 1);
});

test('Twitch mobile QR handoff attaches the account to the requesting screen user', async () => {
  const start = await fetch(base + '/api/mobile-auth/start?provider=twitch', { method: 'POST' });
  assert.equal(start.status, 200);
  const pair = await start.json();
  assert.match(pair.id, /^[a-f0-9]{48}$/);
  assert.match(pair.qr, /^data:image\/png;base64,/);
  assert.ok(pair.pollToken && pair.pollToken.length >= 64);
  assert.match(pair.pairingUrl, new RegExp('/mobile-login/' + pair.id + '$'));

  const phonePage = await fetch(pair.pairingUrl);
  assert.equal(phonePage.status, 200);
  const phoneHtml = await phonePage.text();
  assert.match(phoneHtml, /Continue with Twitch/);
  assert.ok(!phoneHtml.includes(pair.pollToken), 'phone page must not receive the screen poll secret');

  const authorize = await fetch(base + '/api/mobile-auth/' + pair.id + '/authorize', { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  const providerUrl = new URL(authorize.headers.get('location'));
  assert.equal(providerUrl.origin, 'https://id.twitch.tv');
  const state = providerUrl.searchParams.get('state');
  assert.ok(state);

  const callback = await fetch(base + '/api/twitch/callback?code=good-code&state=' + encodeURIComponent(state), { redirect: 'manual' });
  assert.equal(callback.status, 302);
  assert.equal(callback.headers.get('location'), '/mobile-login/' + pair.id + '?done=1');
  assert.equal(cookieMap(setCookies(callback.headers)).tvd_twitch, undefined, 'OAuth token is not issued to the phone');

  const badPoll = await fetch(base + '/api/mobile-auth/status?id=' + pair.id, { headers: { Authorization: 'Bearer wrong-secret' } });
  assert.equal(badPoll.status, 401);
  const poll = await fetch(base + '/api/mobile-auth/status?id=' + pair.id, { headers: { Authorization: 'Bearer ' + pair.pollToken } });
  assert.equal(poll.status, 200);
  assert.deepEqual(await poll.json(), { status: 'complete', provider: 'twitch' });
  assert.equal(cookieMap(setCookies(poll.headers)).tvd_twitch, undefined, 'no token cookie is needed anymore');
  // The screen that started the QR flow is signed in with no cookie.
  const account = await fetch(base + '/api/twitch/account');
  assert.equal((await account.json()).loggedIn, true);
});

test('callback ignores external next targets', async () => {
  const flow = await completeLogin('good-code', 'https://evil.example/phish');
  assert.equal(flow.r.status, 302);
  assert.equal(flow.r.headers.get('location'), '/');
  const flow2 = await completeLogin('good-code', '//evil.example/phish');
  assert.equal(flow2.r.headers.get('location'), '/');
});

test('account endpoint reports Twitch login status and clears expired cookies', async () => {
  // Reset to signed out: logout removes the per-user token server-side.
  let r = await fetch(base + '/api/twitch/logout', { method: 'POST' });
  assert.equal(r.status, 200);
  r = await fetch(base + '/api/twitch/account');
  let d = await r.json();
  assert.deepEqual(d, { configured: true, loggedIn: false });

  // Legacy per-browser cookie still resolves the token.
  r = await fetch(base + '/api/twitch/account', { headers: { Cookie: 'tvd_twitch=user-access-1' } });
  d = await r.json();
  assert.equal(d.configured, true);
  assert.equal(d.loggedIn, true);
  assert.equal(d.user.login, 'meuser');
  assert.equal(d.user.displayName, 'MeUser');
  assert.equal(d.user.profileImageUrl, 'https://static-cdn.jtvnw.net/me.png');

  // Bearer token works as well as the cookie.
  r = await fetch(base + '/api/twitch/account', { headers: { Authorization: 'Bearer user-access-1' } });
  d = await r.json();
  assert.equal(d.loggedIn, true);
  assert.equal(d.user.id, '9999');

  r = await fetch(base + '/api/twitch/account', { headers: { Cookie: 'tvd_twitch=expired-token' } });
  d = await r.json();
  assert.deepEqual(d, { configured: true, loggedIn: false, expired: true });
  assert.match(r.headers.get('set-cookie'), /tvd_twitch=;.*HttpOnly; SameSite=Strict; Max-Age=0/);
});

test('follows endpoint paginates follows and requires login', async () => {
  let r = await fetch(base + '/api/twitch/follows');
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /Not logged in/);

  r = await fetch(base + '/api/twitch/follows', { headers: { Cookie: 'tvd_twitch=user-access-1' } });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.ok, true);
  assert.deepEqual(d.channels, ['alpha', 'beta', 'offlineguy', 'gamma']);
  assert.equal(d.total, 4);
  const followedCalls = stub.helixCalls.filter(function (c) { return c.endpoint === 'channels/followed'; });
  assert.equal(followedCalls.length, 2);

  r = await fetch(base + '/api/twitch/follows', { headers: { Cookie: 'tvd_twitch=expired-token' } });
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /expired/i);
});

test('following endpoint enriches followed channels with live status', async () => {
  let r = await fetch(base + '/api/twitch/following');
  assert.equal(r.status, 401);

  r = await fetch(base + '/api/twitch/following', { headers: { Cookie: 'tvd_twitch=user-access-1' } });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.ok, true);
  assert.equal(d.total, 4);
  assert.equal(d.liveCount, 2);
  assert.deepEqual(d.channels.map(function (c) { return c.login; }), ['gamma', 'alpha', 'beta', 'offlineguy']);
  const gamma = d.channels[0];
  assert.equal(gamma.displayName, 'GammaGaming');
  assert.equal(gamma.live, true);
  assert.equal(gamma.title, 'Gamma live title');
  assert.equal(gamma.gameName, 'Retro');
  assert.equal(gamma.viewers, 3200);
  assert.equal(gamma.profileImageUrl, 'https://static-cdn.jtvnw.net/gamma.png');
  assert.equal(gamma.thumbnailUrl, 'https://static-cdn.jtvnw.net/gamma-640x360.jpg');
  const beta = d.channels[2];
  assert.equal(beta.live, false);
  assert.equal(beta.displayName, 'BetaPlays');
  assert.equal(beta.viewers, 0);
  assert.equal(beta.thumbnailUrl, '');

  r = await fetch(base + '/api/twitch/following', { headers: { Cookie: 'tvd_twitch=expired-token' } });
  assert.equal(r.status, 401);
  assert.match((await r.json()).error, /expired/i);
});

test('search endpoint validates input and returns channel results', async () => {
  let r = await fetch(base + '/api/twitch/search?q=');
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/twitch/search?q=' + 'x'.repeat(121));
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/twitch/search?q=a');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.ok, true);
  assert.equal(d.query, 'a');
  assert.equal(d.channels.length, 2);
  const alpha = d.channels.filter(function (c) { return c.login === 'alpha'; })[0];
  assert.equal(alpha.live, true);
  assert.equal(alpha.displayName, 'AlphaStream');
  assert.equal(alpha.gameName, 'Just Chatting');
  assert.equal(alpha.thumbnailUrl, 'https://static-cdn.jtvnw.net/alpha-640x360.jpg');
  const only = d.channels.filter(function (c) { return c.login === 'searchonly'; })[0];
  assert.equal(only.live, false);
  assert.equal(only.profileImageUrl, 'https://static-cdn.jtvnw.net/searchonly.png');
});

test('top streams and games endpoints use client-credentials token and paginate', async () => {
  let r = await fetch(base + '/api/twitch/games?first=2');
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.equal(d.ok, true);
  assert.equal(d.games.length, 2);
  assert.equal(d.games[0].id, '509658');
  assert.equal(d.games[0].name, 'Just Chatting');
  assert.equal(d.games[0].boxArtUrl, 'https://static-cdn.jtvnw.net/ttv-boxart/509658-285x380.jpg');

  r = await fetch(base + '/api/twitch/top?first=1');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.ok, true);
  assert.equal(d.streams.length, 1);
  assert.equal(d.streams[0].login, 'alpha');
  assert.equal(d.streams[0].profileImageUrl, 'https://static-cdn.jtvnw.net/alpha.png');
  assert.equal(d.streams[0].thumbnailUrl, 'https://static-cdn.jtvnw.net/alpha-640x360.jpg');
  assert.equal(d.after, 'top-page-2');

  r = await fetch(base + '/api/twitch/top?first=1&after=top-page-2');
  d = await r.json();
  assert.equal(d.streams.length, 1);
  assert.equal(d.streams[0].login, 'gamma');
  assert.equal(d.after, null);

  r = await fetch(base + '/api/twitch/top?game_id=12345');
  d = await r.json();
  assert.deepEqual(d.streams.map(function (s) { return s.login; }), ['gamma']);

  r = await fetch(base + '/api/twitch/top?game_id=bad');
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/twitch/top?after=' + 'x'.repeat(201));
  assert.equal(r.status, 400);

  // The app access token is cached across requests.
  const cc = stub.tokenCalls.filter(function (c) { return c.grant === 'client_credentials'; });
  assert.equal(cc.length, 1);
  assert.equal(cc[0].clientId, 'test-twitch-client-id');
  assert.equal(cc[0].clientSecret, 'test-twitch-client-secret');
});

test('batch streams endpoint, live and status support Helix with legacy fields', async () => {
  let r = await fetch(base + '/api/twitch/streams');
  assert.equal(r.status, 400);

  const tooMany = Array.from({ length: 101 }, function (_, i) { return 'chan' + i; }).join(',');
  r = await fetch(base + '/api/twitch/streams?channels=' + tooMany);
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/twitch/streams?channels=alpha,%20BETA,unknown');
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.equal(d.ok, true);
  assert.equal(d.source, 'helix');
  assert.deepEqual(d.channels.map(function (c) { return c.login; }), ['alpha', 'beta', 'unknown']);
  const alpha = d.channels[0];
  assert.equal(alpha.live, true);
  assert.equal(alpha.title, 'Alpha live title');
  assert.equal(alpha.gameName, 'Just Chatting');
  assert.equal(alpha.viewers, 1500);
  assert.equal(alpha.thumbnailUrl, 'https://static-cdn.jtvnw.net/alpha-640x360.jpg');
  const beta = d.channels[1];
  assert.equal(beta.live, false);
  assert.equal(beta.displayName, 'BetaPlays');
  assert.equal(beta.profileImageUrl, 'https://static-cdn.jtvnw.net/beta.png');
  assert.deepEqual(d.streams.map(function (c) { return c.login; }), ['alpha']);

  // Legacy single-channel param still works.
  r = await fetch(base + '/api/twitch/streams?channel=gamma');
  d = await r.json();
  assert.equal(d.channels[0].login, 'gamma');
  assert.equal(d.channels[0].live, true);

  r = await fetch(base + '/api/twitch/live?channel=alpha');
  d = await r.json();
  assert.equal(d.live, true);
  assert.equal(d.title, 'Alpha live title');
  assert.equal(d.viewers, 1500);

  r = await fetch(base + '/api/twitch/live?channel=beta');
  d = await r.json();
  assert.equal(d.live, false);

  r = await fetch(base + '/api/twitch/status?channel=alpha');
  d = await r.json();
  assert.equal(d.live, true);
  assert.equal(d.channel, 'alpha');
  assert.equal(d.title, 'Alpha live title');
  assert.equal(d.viewers, 1500);
  assert.equal(d.gameName, 'Just Chatting');
  assert.equal(d.thumbnailUrl, 'https://static-cdn.jtvnw.net/alpha-640x360.jpg');

  r = await fetch(base + '/api/twitch/status?channel=beta');
  d = await r.json();
  assert.deepEqual(d, { live: false, channel: 'beta' });
});

test('logout clears the Twitch token cookie', async () => {
  const r = await fetch(base + '/api/twitch/logout', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.match(r.headers.get('set-cookie'), /tvd_twitch=;.*HttpOnly; SameSite=Strict; Max-Age=0/);
});
