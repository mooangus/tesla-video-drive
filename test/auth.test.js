'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const probes = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-auth-probe-'));
process.env.PROBE_REPORTS_DIR = probes;
process.env.AUTH_TOKEN = 's3cret-token';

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
  assert.match(setCookie, /SameSite=Lax/);
  const cookie = extractCookie(setCookie);

  r = await fetch(base + '/', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /Tesla Video Drive/);

  r = await fetch(base + '/api/twitch/live', { headers: { Cookie: cookie } });
  assert.equal(r.status, 200);
});

test('login rejects protocol-relative redirect targets', async () => {
  const r = await fetch(base + '/auth', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token: 's3cret-token', next: '//evil.example/phish' }).toString(),
  });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/');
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
  let res = await wsAttempt(wsBase + '/ws/mpeg1');
  assert.equal(res.opened, false);
  assert.equal(res.status, 401);

  res = await wsAttempt(wsBase + '/ws/mpeg1?auth=wrong');
  assert.equal(res.opened, false);
  assert.equal(res.status, 401);

  res = await wsAttempt(wsBase + '/ws/mpeg1?auth=s3cret-token');
  assert.equal(res.opened, true);
  assert.ok(res.msgs.some((m) => m.type === 'error' && /Missing \?channel/.test(m.message)), JSON.stringify(res));

  const r = await login('s3cret-token');
  const cookie = extractCookie(r.headers.get('set-cookie'));
  res = await wsAttempt(wsBase + '/ws/mpeg1?video=bad', { headers: { Cookie: cookie } });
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
