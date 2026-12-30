'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-twitch-unconf-'));
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.TWITCH_CLIENT_ID = '';
process.env.TWITCH_CLIENT_SECRET = '';
delete process.env.TWITCH_REDIRECT_URI;
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
delete process.env.YOUTUBE_API_KEY;

const srv = require('../server/server');
let server, base;

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('without Twitch credentials the login page explains setup', async () => {
  const r = await fetch(base + '/api/twitch/login', { redirect: 'manual' });
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /Twitch sign-in setup/);
  assert.match(html, /TWITCH_CLIENT_ID/);
  assert.match(html, /TWITCH_CLIENT_SECRET/);
  assert.match(html, /\/api\/twitch\/callback/);
});

test('without Twitch credentials account reports unconfigured and API-backed views return 503', async () => {
  let r = await fetch(base + '/api/twitch/account');
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { configured: false, loggedIn: false });

  r = await fetch(base + '/api/twitch/account', { headers: { Cookie: 'tvd_twitch=some-token' } });
  assert.deepEqual(await r.json(), { configured: false, loggedIn: false });

  for (const p of ['/api/twitch/search?q=alpha', '/api/twitch/top', '/api/twitch/games']) {
    r = await fetch(base + p);
    assert.equal(r.status, 503, p);
    const d = await r.json();
    assert.match(d.error, /not configured/i, p);
  }

  r = await fetch(base + '/api/twitch/streams');
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/twitch/follows', { headers: { Cookie: 'tvd_twitch=some-token' } });
  assert.equal(r.status, 500);
  assert.match((await r.json()).error, /client ID not configured/i);
});
