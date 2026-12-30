'use strict';
// Multi-user behavior: every signed-in user keeps their own provider logins
// (YouTube/Twitch), page settings, IPTV settings/playlists and Stremio
// add-ons in the SQLite store, isolated from every other user.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-multiuser-'));
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.AUTH_SESSION_DAYS = '90';
process.env.GOOGLE_CLIENT_ID = 'multi-client-id';
process.env.GOOGLE_CLIENT_SECRET = 'multi-client-secret';
process.env.YOUTUBE_REDIRECT_URI = 'http://localhost:8742/api/youtube/callback';
process.env.GOOGLE_ALLOWED_EMAILS = '*';
delete process.env.AUTH_TOKEN;
delete process.env.YOUTUBE_API_KEY;
for (const k of ['TWITCH_CLIENT_ID', 'TWITCH_CLIENT_SECRET', 'GOOGLE_ALLOWED_DOMAINS', 'IPTV_BASE_URL', 'IPTV_STREAM_BASE_URL', 'IPTV_USERNAME', 'IPTV_PASSWORD', 'IPTV_EPG_URL_TEMPLATE', 'IPTV_PUBLIC_PLAYLIST_URL', 'STREMIO_ADDONS', 'STREMIO_DEFAULT_ADDON']) {
  process.env[k] = '';
}

const realFetch = global.fetch;
const USERS = {
  alice: { sub: 'sub-alice', email: 'alice@example.com', email_verified: true, name: 'Alice', picture: 'https://lh3.googleusercontent.com/a/alice' },
  bob: { sub: 'sub-bob', email: 'bob@example.com', email_verified: true, name: 'Bob', picture: 'https://lh3.googleusercontent.com/a/bob' },
};
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'oauth2.googleapis.com' && url.pathname === '/token') {
    const body = new URLSearchParams(String((init && init.body) || ''));
    const code = body.get('code');
    if (code === 'alice-code' || code === 'bob-code') {
      return new Response(JSON.stringify({ access_token: 'access-' + code, expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
  }
  if (url.hostname === 'openidconnect.googleapis.com' && url.pathname === '/v1/userinfo') {
    const auth = String((init && init.headers && init.headers.Authorization) || '');
    const user = USERS[String(auth).replace(/^Bearer access-(alice|bob)-code$/, '$1')];
    if (!user) return new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 });
    return new Response(JSON.stringify(user), { status: 200 });
  }
  if (url.hostname === 'iso-addon.test' && url.pathname === '/manifest.json') {
    return new Response(JSON.stringify({
      id: 'iso.addon', name: 'Iso Add-on', version: '1.0',
      types: ['movie'], resources: ['catalog', 'meta'],
      catalogs: [{ type: 'movie', id: 'top', name: 'Top' }],
    }), { status: 200 });
  }
  if (url.hostname === 'iso-m3u.test' && url.pathname === '/list.m3u') {
    return new Response('#EXTM3U\n#EXTINF:-1 tvg-id="A.us" group-title="News",Iso Channel\nhttps://cdn.iso-m3u.test/a/index.m3u8\n', {
      status: 200, headers: { 'content-type': 'audio/x-mpegurl' },
    });
  }
  // dpaste.com is unreachable in tests so backups fall back to server storage.
  if (url.hostname === 'dpaste.com' || url.hostname.endsWith('.dpaste.com')) {
    throw new Error('dpaste unavailable in tests');
  }
  return realFetch(input, init);
};

const srv = require('../server/server');
const dbPath = require('../server/db').resolveDbPath();
let server, base;

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setCookies(res) {
  if (typeof res.headers.getSetCookie === 'function') return res.headers.getSetCookie();
  const single = res.headers.get('set-cookie');
  return single ? [single] : [];
}

async function loginGoogle(code) {
  const start = await fetch(base + '/auth/google', { redirect: 'manual' });
  const stateCookies = setCookies(start).map(function (c) { return c.split(';')[0]; }).join('; ');
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const r = await fetch(base + '/api/youtube/callback?state=' + encodeURIComponent(state) + '&code=' + encodeURIComponent(code), {
    redirect: 'manual',
    headers: { Cookie: stateCookies },
  });
  assert.equal(r.status, 302, 'google callback redirected to ' + r.headers.get('location'));
  const session = setCookies(r).map(function (c) { return c.split(';')[0]; }).filter(function (c) { return c.startsWith('tvd_auth_session='); })[0];
  if (!session) console.error('LOGIN FAIL location:', r.headers.get('location'), 'set-cookie:', setCookies(r));
  assert.ok(session, 'Google login must set a session cookie');
  return session;
}

let aliceCookie = '';
let bobCookie = '';

test('two different Google accounts are two different users', async () => {
  aliceCookie = await loginGoogle('alice-code');
  bobCookie = await loginGoogle('bob-code');
  const meA = await (await fetch(base + '/api/auth/me', { headers: { Cookie: aliceCookie } })).json();
  const meB = await (await fetch(base + '/api/auth/me', { headers: { Cookie: bobCookie } })).json();
  assert.equal(meA.user.email, 'alice@example.com');
  assert.equal(meB.user.email, 'bob@example.com');
  assert.notEqual(meA.userId, meB.userId);
});

test('page settings are stored per user through the settings API', async () => {
  // Alice saves settings for two pages.
  let r = await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { yt_format: 'h265', yt_vol: '55' } }),
  });
  assert.equal(r.status, 200);
  r = await fetch(base + '/api/settings/stremio', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { stremio_favorites: '[{"id":"tt1"}]' } }),
  });
  assert.equal(r.status, 200);

  r = await fetch(base + '/api/settings/youtube', { headers: { Cookie: aliceCookie } });
  assert.deepEqual((await r.json()).settings, { yt_format: 'h265', yt_vol: '55' });

  r = await fetch(base + '/api/settings', { headers: { Cookie: aliceCookie } });
  const all = (await r.json()).pages;
  assert.deepEqual(all.youtube, { yt_format: 'h265', yt_vol: '55' });
  assert.deepEqual(Object.keys(all.stremio), ['stremio_favorites']);

  // Alice updates one key; the other key is untouched.
  r = await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { yt_vol: '70' } }),
  });
  assert.deepEqual((await r.json()).settings, { yt_format: 'h265', yt_vol: '70' });

  // A single key can be deleted, then the whole page.
  r = await fetch(base + '/api/settings/youtube?key=yt_vol', { method: 'DELETE', headers: { Cookie: aliceCookie } });
  assert.deepEqual((await r.json()), { ok: true, page: 'youtube', removed: 1 });
  r = await fetch(base + '/api/settings/youtube', { method: 'DELETE', headers: { Cookie: aliceCookie } });
  assert.deepEqual((await r.json()), { ok: true, page: 'youtube', removed: 1 });
  r = await fetch(base + '/api/settings/youtube', { headers: { Cookie: aliceCookie } });
  assert.deepEqual((await r.json()).settings, {});
});

test('page settings never leak between users', async () => {
  await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { yt_format: 'h265' } }),
  });
  let r = await fetch(base + '/api/settings/youtube', { headers: { Cookie: bobCookie } });
  assert.deepEqual((await r.json()).settings, {}, 'bob starts with an empty page');
  r = await fetch(base + '/api/settings', { headers: { Cookie: bobCookie } });
  assert.deepEqual((await r.json()).pages, {});
  // Bob cannot delete or overwrite Alice's settings.
  r = await fetch(base + '/api/settings/youtube', { method: 'DELETE', headers: { Cookie: bobCookie } });
  assert.deepEqual((await r.json()), { ok: true, page: 'youtube', removed: 0 });
  r = await fetch(base + '/api/settings/youtube', { headers: { Cookie: aliceCookie } });
  assert.deepEqual((await r.json()).settings, { yt_format: 'h265' });
});

test('settings API validates pages, keys and payload sizes', async () => {
  let r = await fetch(base + '/api/settings/Bad Page', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { a: 'b' } }),
  });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { 'bad key!': 'b' } }),
  });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { big: 'x'.repeat(200 * 1024) } }),
  });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: {} }),
  });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/settings/Bad Page', { headers: { Cookie: aliceCookie } });
  assert.equal(r.status, 400);
});

test('IPTV provider settings are isolated per user', async () => {
  let r = await fetch(base + '/api/iptv/settings', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'http://provider.example:8080', username: 'alice', password: 'alice-iptv-secret' }),
  });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).settings.configured, true);

  r = await fetch(base + '/api/iptv/settings', { headers: { Cookie: bobCookie } });
  const bobSettings = (await r.json()).settings;
  assert.equal(bobSettings.configured, false);
  assert.equal(bobSettings.username, '');

  r = await fetch(base + '/api/iptv/settings', { headers: { Cookie: aliceCookie } });
  const aliceSettings = (await r.json()).settings;
  assert.equal(aliceSettings.configured, true);
  assert.equal(aliceSettings.username, 'alice');
  assert.ok(!JSON.stringify(aliceSettings).includes('alice-iptv-secret'), 'credentials are never returned');
});

test('Stremio add-ons and M3U playlists are isolated per user', async () => {
  let r = await fetch(base + '/api/stremio/addons', {
    method: 'POST', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://iso-addon.test/manifest.json' }),
  });
  assert.equal(r.status, 201);

  r = await fetch(base + '/api/stremio/addons', { headers: { Cookie: aliceCookie } });
  const aliceAddons = (await r.json()).addons;
  assert.ok(aliceAddons.some(function (a) { return a.name === 'Iso Add-on'; }));

  r = await fetch(base + '/api/stremio/addons', { headers: { Cookie: bobCookie } });
  const bobAddons = (await r.json()).addons;
  assert.ok(!bobAddons.some(function (a) { return a.name === 'Iso Add-on'; }), 'bob never sees alice add-ons');

  r = await fetch(base + '/api/iptv/m3u', {
    method: 'POST', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://iso-m3u.test/list.m3u', name: 'Alice TV' }),
  });
  assert.equal(r.status, 201);
  r = await fetch(base + '/api/iptv/m3u', { headers: { Cookie: aliceCookie } });
  assert.equal((await r.json()).playlists.length, 1);
  r = await fetch(base + '/api/iptv/m3u', { headers: { Cookie: bobCookie } });
  assert.deepEqual((await r.json()).playlists, [], 'bob has no playlists');
});

test('per-user data survives a server restart', async () => {
  const stat = fs.statSync(dbPath);
  assert.equal(stat.mode & 0o777, 0o600);

  await srv.stop();
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;

  // Login sessions survive the restart (SQLite, not memory).
  let r = await fetch(base + '/api/auth/me', { headers: { Cookie: aliceCookie } });
  assert.equal((await r.json()).user.email, 'alice@example.com');

  // So do page settings, IPTV settings, add-ons and playlists.
  r = await fetch(base + '/api/settings/youtube', { headers: { Cookie: aliceCookie } });
  assert.deepEqual((await r.json()).settings, { yt_format: 'h265' });
  r = await fetch(base + '/api/iptv/settings', { headers: { Cookie: aliceCookie } });
  assert.equal((await r.json()).settings.configured, true);
  r = await fetch(base + '/api/stremio/addons', { headers: { Cookie: aliceCookie } });
  assert.ok((await r.json()).addons.some(function (a) { return a.name === 'Iso Add-on'; }));
  r = await fetch(base + '/api/iptv/m3u', { headers: { Cookie: aliceCookie } });
  assert.equal((await r.json()).playlists.length, 1);

  // And the other user is still isolated.
  r = await fetch(base + '/api/settings/youtube', { headers: { Cookie: bobCookie } });
  assert.deepEqual((await r.json()).settings, {});
  r = await fetch(base + '/api/iptv/m3u', { headers: { Cookie: bobCookie } });
  assert.deepEqual((await r.json()).playlists, []);
});

test('profile backup and restore covers the entire user profile', async () => {
  // Give alice a full profile: IPTV settings, M3U playlist, Stremio add-on,
  // page settings and (via login) a YouTube account.
  let r = await fetch(base + '/api/iptv/settings', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: 'http://provider.example:8080', username: 'alice', password: 'alice-iptv-secret' }),
  });
  assert.equal(r.status, 200);

  r = await fetch(base + '/api/iptv/m3u', {
    method: 'POST', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://iso-m3u.test/list.m3u', name: 'Alice TV' }),
  });
  assert.equal(r.status, 201);

  r = await fetch(base + '/api/stremio/addons', {
    method: 'POST', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://iso-addon.test/manifest.json' }),
  });
  assert.ok(r.status === 201 || r.status === 409, 'add-on added or already present');

  r = await fetch(base + '/api/settings/youtube', {
    method: 'PUT', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { yt_format: 'h265', yt_vol: '70' } }),
  });
  assert.equal(r.status, 200);

  const meA = await (await fetch(base + '/api/auth/me', { headers: { Cookie: aliceCookie } })).json();

  // Alice creates a profile backup. dpaste is unavailable so it is stored on
  // this server; the key travels only in the link fragment.
  r = await fetch(base + '/api/profile/backup', { method: 'POST', headers: { Cookie: aliceCookie } });
  assert.equal(r.status, 201);
  const backup = await r.json();
  assert.equal(backup.storage, 'server');
  assert.equal(backup.youtube, false, 'no YouTube account connected yet');
  assert.equal(backup.twitch, false, 'no Twitch account connected yet');
  assert.equal(backup.iptv, true, 'IPTV settings included');
  assert.ok(backup.m3u >= 1, 'M3U playlist included');
  assert.equal(backup.settings, 2, 'settings pages included');
  assert.equal(backup.stremioAddons, 1, 'Stremio add-on included');
  assert.match(backup.url, /#k=[A-Za-z0-9_-]{43}$/);
  assert.ok(backup.url.indexOf('/api/profile/backup/') >= 0);

  // Restoring alice's own server backup works and restores her profile data.
  r = await fetch(base + '/api/profile/restore', {
    method: 'POST', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: backup.url }),
  });
  assert.equal(r.status, 200);
  const restored = await r.json();
  assert.equal(restored.restoredProfile, true);
  assert.equal(restored.youtube, 0, 'no YouTube account to restore');
  assert.equal(restored.twitch, 0);
  assert.equal(restored.iptv, 1);
  assert.ok(restored.m3u >= 1, 'M3U playlists restored');
  assert.equal(restored.settings, 2);
  assert.equal(restored.stremioAddons, 1);

  // Alice's settings came back from the restored profile.
  r = await fetch(base + '/api/settings/youtube', { headers: { Cookie: aliceCookie } });
  assert.deepEqual((await r.json()).settings, { yt_format: 'h265', yt_vol: '70' });

  // Bob cannot restore alice's server-stored backup: backups are user-scoped.
  r = await fetch(base + '/api/profile/restore', {
    method: 'POST', headers: { Cookie: bobCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: backup.url }),
  });
  assert.equal(r.status, 404, "bob can't access alice's server backup");

  // Bob's own profile is untouched by the failed restore.
  r = await fetch(base + '/api/iptv/settings', { headers: { Cookie: bobCookie } });
  assert.equal((await r.json()).settings.configured, false);
  r = await fetch(base + '/api/auth/me', { headers: { Cookie: aliceCookie } });
  assert.equal((await r.json()).userId, meA.userId);
});

test('profile backup/restore rejects invalid and missing links', async () => {
  // Invalid link shape.
  let r = await fetch(base + '/api/profile/restore', {
    method: 'POST', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'not-a-link' }),
  });
  assert.equal(r.status, 400);

  // Unknown server backup id.
  r = await fetch(base + '/api/profile/restore', {
    method: 'POST', headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: base + '/api/profile/backup/' + 'a'.repeat(32) + '#k=' + 'b'.repeat(43) }),
  });
  assert.equal(r.status, 404);

  // Restoring requires a signed-in user.
  r = await fetch(base + '/api/profile/backup', { method: 'POST' });
  assert.equal(r.status, 401);
  r = await fetch(base + '/api/profile/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'x' }),
  });
  assert.equal(r.status, 401);
});
