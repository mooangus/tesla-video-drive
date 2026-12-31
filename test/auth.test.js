'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const probes = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-auth-probe-'));
process.env.PROBE_REPORTS_DIR = probes;
process.env.IPTV_SETTINGS_STORE = path.join(probes, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(probes, 'auth-sessions.json');
process.env.AUTH_SESSION_DAYS = '90';
process.env.AUTH_TOKEN = 's3cret-token';
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
process.env.TWITCH_CLIENT_ID = 'auth-test-twitch-id';
process.env.TWITCH_CLIENT_SECRET = 'auth-test-twitch-secret';

const srv = require('../server/server');
let server, base, wsBase;

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  const addr = server.address();
  base = 'http://127.0.0.1:' + addr.port;
  wsBase = 'ws://127.0.0.1:' + addr.port;
});

test.after(async () => {
  await srv.stop();
  fs.rmSync(probes, { recursive: true, force: true });
});

function extractCookie(setCookie) {
  assert.ok(setCookie, 'expected Set-Cookie header');
  return setCookie.split(';')[0];
}

async function login(token) {
  const r = await fetch(base + '/auth', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: token }).toString(),
  });
  return r;
}

function wsAttempt(url, opts) {
  return new Promise((resolve) => {
    const msgs = [];
    let opened = false, status = null, settled = false;
    let timer = null;
    const done = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Object.assign({ msgs, opened, status }, extra));
    };
    const ws = new WebSocket(url, opts);
    timer = setTimeout(() => { try { ws.terminate(); } catch (e) {} done({ timedOut: true }); }, 4000);
    ws.on('open', () => { opened = true; });
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try { msgs.push(JSON.parse(data.toString())); } catch (e) {}
    });
    ws.on('unexpected-response', (req, res) => {
      status = res.statusCode;
      res.resume();
      clearTimeout(timer);
      done();
    });
    ws.on('error', () => done());
    ws.on('close', () => done());
  });
}

test('unauthenticated API and pages are blocked', async () => {
  let r = await fetch(base + '/api/twitch/live?channel=x');
  assert.equal(r.status, 401);
  assert.deepEqual(await r.json(), { error: 'Unauthorized' });

  r = await fetch(base + '/');
  assert.equal(r.status, 401);
  const html = await r.text();
  assert.match(html, /<form/);
  assert.match(html, /AUTH_TOKEN/);

  r = await fetch(base + '/youtube/');
  assert.equal(r.status, 401);

  r = await fetch(base + '/api/iptv/settings');
  assert.equal(r.status, 401);
  r = await fetch(base + '/api/iptv/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'http://provider.test', username: 'u', password: 'p' }),
  });
  assert.equal(r.status, 401);
  r = await fetch(base + '/api/iptv/settings', { method: 'DELETE' });
  assert.equal(r.status, 401);
  r = await fetch(base + '/api/auth/sessions');
  assert.equal(r.status, 401);
});

test('login form rejects wrong token and accepts the right one', async () => {
  let r = await login('wrong');
  assert.equal(r.status, 401);
  assert.equal(r.headers.get('set-cookie'), null);
  assert.match(await r.text(), /Incorrect access token/);

  r = await login('s3cret-token');
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/');
  const setCookie = r.headers.get('set-cookie');
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  assert.match(setCookie, /Max-Age=7776000/, 'app login should last 90 days');
  const cookie = extractCookie(setCookie);

  r = await fetch(base + '/', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Tesla Video Drive/);

  r = await fetch(base + '/api/twitch/live', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
});

test('login rejects protocol-relative redirect targets', async () => {
  for (const next of ['//evil.example/phish', '/\\evil.example/phish']) {
    const r = await fetch(base + '/auth', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 's3cret-token', next: next }).toString(),
    });
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/', 'should reject next=' + next);
  }
});

test('mobile OAuth handoff is narrowly available without the app access cookie', async () => {
  let r = await fetch(base + '/api/mobile-auth/start?provider=twitch', { method: 'POST' });
  assert.equal(r.status, 401, 'creating a pairing requires the authenticated screen');

  const loginResponse = await login('s3cret-token');
  const cookie = extractCookie(loginResponse.headers.get('set-cookie'));
  r = await fetch(base + '/api/mobile-auth/start?provider=twitch', { method: 'POST', headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  const pair = await r.json();

  const phone = await fetch(pair.pairingUrl);
  assert.equal(phone.status, 200, 'the high-entropy QR link is a scoped phone authorization');
  const authorize = await fetch(base + '/api/mobile-auth/' + pair.id + '/authorize', { redirect: 'manual' });
  assert.equal(authorize.status, 302);
  const state = new URL(authorize.headers.get('location')).searchParams.get('state');
  const callback = await fetch(base + '/api/twitch/callback?error=access_denied&state=' + encodeURIComponent(state), { redirect: 'manual' });
  assert.equal(callback.status, 302, 'only a live, server-created OAuth state can bypass app auth for callback');
  assert.equal(callback.headers.get('location'), '/mobile-login/' + pair.id + '?error=1');

  r = await fetch(base + '/mobile-login/' + 'a'.repeat(48));
  assert.equal(r.status, 401, 'unknown pairing IDs do not bypass app auth');
  r = await fetch(base + '/api/mobile-auth/status?id=' + pair.id);
  assert.equal(r.status, 401, 'polling still requires the separate screen secret');
});

test('?auth=TOKEN sets a cookie and strips the token from the URL', async () => {
  let r = await fetch(base + '/youtube/?auth=s3cret-token&foo=1', { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/youtube/?foo=1');
  const cookie = extractCookie(r.headers.get('set-cookie'));

  r = await fetch(base + '/youtube/?auth=wrong&foo=1', { redirect: 'manual' });
  assert.equal(r.status, 401);
  assert.match(await r.text(), /Invalid access token/);

  r = await fetch(base + '/youtube/?foo=1', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
});

test('websocket requires auth via cookie or ?auth= query', async () => {
  let res = await wsAttempt(wsBase + '/ws/stream');
  assert.equal(res.opened, false);
  assert.equal(res.status, 401);

  res = await wsAttempt(wsBase + '/ws/stream?auth=wrong');
  assert.equal(res.opened, false);
  assert.equal(res.status, 401);

  res = await wsAttempt(wsBase + '/ws/stream?auth=s3cret-token');
  assert.equal(res.opened, true);
  assert.ok(res.msgs.some((m) => m.type === 'error' && /Missing \?channel/.test(m.message)), JSON.stringify(res));

  const r = await login('s3cret-token');
  const cookie = extractCookie(r.headers.get('set-cookie'));
  res = await wsAttempt(wsBase + '/ws/stream?video=bad', { headers: { Cookie: cookie } });
  assert.equal(res.opened, true);
  assert.ok(res.msgs.some((m) => m.type === 'error' && /Invalid \?video= id/.test(m.message)), JSON.stringify(res));
});

test('probe report requires auth when AUTH_TOKEN is set', async () => {
  let r = await fetch(base + '/api/probe-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ x: 1 }),
  });
  assert.equal(r.status, 401);

  const lr = await login('s3cret-token');
  const cookie = extractCookie(lr.headers.get('set-cookie'));
  r = await fetch(base + '/api/probe-report', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ x: 1 }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
});


test('token sessions are long-lived, listed, revocable and logout revokes server-side', async () => {
  const r1 = await login('s3cret-token');
  const cookie1 = extractCookie(r1.headers.get('set-cookie'));
  const r2 = await login('s3cret-token');
  const cookie2 = extractCookie(r2.headers.get('set-cookie'));

  const me = await (await fetch(base + '/api/auth/me', { headers: { Cookie: cookie1 } })).json();
  assert.equal(me.method, 'token');
  assert.equal(me.loginRequired, true);
  assert.equal(me.user, null);
  assert.ok(me.session && me.session.id);
  assert.equal(me.session.method, 'token');
  const days = Math.round((new Date(me.session.expiresAt).getTime() - new Date(me.session.createdAt).getTime()) / (24 * 60 * 60 * 1000));
  assert.equal(days, 90);

  // The SQLite session store is private and holds hashes, not usable cookie
  // secrets or the access token itself.
  const dbPath = require('../server/db').resolveDbPath();
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  const rawStore = fs.readFileSync(dbPath);
  assert.ok(!rawStore.includes(cookie1.split('=')[1]));
  assert.ok(!rawStore.includes(cookie2.split('=')[1]));
  assert.ok(!rawStore.includes('s3cret-token'));

  let list = await (await fetch(base + '/api/auth/sessions', { headers: { Cookie: cookie1 } })).json();
  assert.equal(list.ttlDays, 90);
  assert.equal(list.currentSessionId, me.session.id);
  assert.ok(list.sessions.some(function (x) { return x.id === me.session.id && x.current; }));
  assert.ok(list.sessions.some(function (x) { return x.current === false; }));

  // Revoke all other sessions, keeping the current one signed in.
  let r = await fetch(base + '/api/auth/sessions?others=1', { method: 'DELETE', headers: { Cookie: cookie1 } });
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.current, false);
  assert.ok(body.revoked >= 1);
  assert.equal((await fetch(base + '/', { headers: { Cookie: cookie2 } })).status, 401);
  assert.equal((await fetch(base + '/', { headers: { Cookie: cookie1 } })).status, 200);

  // Logout removes the session from the server, so replaying the cookie fails.
  r = await fetch(base + '/auth/logout', { redirect: 'manual', headers: { Cookie: cookie1 } });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/auth');
  assert.match(r.headers.get('set-cookie'), /tvd_auth_session=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0/);
  assert.equal((await fetch(base + '/', { headers: { Cookie: cookie1 } })).status, 401);
});

test('sign out everywhere revokes every active session', async () => {
  const c1 = extractCookie((await login('s3cret-token')).headers.get('set-cookie'));
  const c2 = extractCookie((await login('s3cret-token')).headers.get('set-cookie'));
  assert.equal((await fetch(base + '/api/status', { headers: { Cookie: c1 } })).status, 200);
  assert.equal((await fetch(base + '/api/status', { headers: { Cookie: c2 } })).status, 200);
  const r = await fetch(base + '/api/auth/sessions', { method: 'DELETE', headers: { Cookie: c1 } });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.ok, true);
  assert.equal(body.current, true);
  assert.ok(body.revoked >= 2);
  assert.match(r.headers.get('set-cookie'), /tvd_auth_session=; Path=\/; HttpOnly; SameSite=Strict; Max-Age=0/);
  assert.equal((await fetch(base + '/api/status', { headers: { Cookie: c1 } })).status, 401);
  assert.equal((await fetch(base + '/api/status', { headers: { Cookie: c2 } })).status, 401);
});
