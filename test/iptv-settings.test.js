'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-iptv-settings-'));
const storePath = path.join(tmp, 'iptv-settings.json');
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = storePath;
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.IPTV_M3U_STORE = path.join(tmp, 'iptv-m3u.json');
// Blank (do not delete) so the repo's .env cannot seed IPTV settings.
process.env.IPTV_BASE_URL = '';
process.env.IPTV_STREAM_BASE_URL = '';
process.env.IPTV_USERNAME = '';
process.env.IPTV_PASSWORD = '';
process.env.IPTV_EPG_URL_TEMPLATE = '';
process.env.IPTV_PUBLIC_PLAYLIST_URL = '';
delete process.env.AUTH_TOKEN;
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';

const realFetch = global.fetch;
const calls = [];
const PUBLIC_PLAYLIST = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="One.us" group-title="News",Custom One',
  'https://cdn.example.com/one/index.m3u8',
].join('\n');
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'provider.test' || url.hostname === 'provider2.test') {
    const username = url.searchParams.get('username');
    const password = url.searchParams.get('password');
    const action = url.searchParams.get('action') || '';
    calls.push({ host: url.hostname, username: username, password: password, action: action });
    if (password === 'bad-password') {
      return new Response(JSON.stringify({ user_info: { auth: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (action === 'get_live_categories') {
      return new Response(JSON.stringify([{ category_id: '10', category_name: 'News', parent_id: 0 }]), { status: 200 });
    }
    if (action === 'get_live_streams') {
      return new Response(JSON.stringify([{ stream_id: 123, name: 'Settings Channel', category_id: '10', epg_channel_id: 'one.us' }]), { status: 200 });
    }
    return new Response(JSON.stringify({
      user_info: { auth: 1, username: username, status: 'Active', exp_date: '1900000000', max_connections: '1', allowed_output_formats: ['m3u8'] },
    }), { status: 200 });
  }
  if (url.hostname === 'public.test' && url.pathname === '/custom.m3u') {
    calls.push({ host: url.hostname, action: 'public-playlist' });
    return new Response(PUBLIC_PLAYLIST, { status: 200, headers: { 'content-type': 'audio/x-mpegurl' } });
  }
  return realFetch(input, init);
};

const srv = require('../server/server');
let server, base;

const Database = require('better-sqlite3');
const dbPath = require('../server/db').resolveDbPath();

// Open-mode tests run as the built-in 'local' user.
function storedIptvSettings() {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare("SELECT data FROM iptv_settings WHERE user_id = 'local'").get();
    return row ? JSON.parse(row.data) : null;
  } finally {
    db.close();
  }
}

test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(async () => {
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function putSettings(body) {
  return fetch(base + '/api/iptv/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('IPTV settings start unconfigured and expose no secrets', async () => {
  const r = await fetch(base + '/api/iptv/settings');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.settings.configured, false);
  assert.equal(d.settings.source, 'none');
  assert.equal(d.settings.hasPassword, false);
  assert.equal(d.settings.baseUrl, '');
  assert.equal(d.settings.username, '');
  assert.equal(d.settings.epgUrlTemplate, 'https://iptv-epg.org/files/epg-{cc}.xml.gz');
  assert.equal(d.settings.publicPlaylistUrl, 'https://iptv-org.github.io/iptv/index.m3u');
  assert.ok(!('password' in d.settings));
  const acct = await fetch(base + '/api/iptv/account');
  assert.equal(acct.status, 503);
  assert.match((await acct.json()).error, /IPTV settings/);
});

test('IPTV settings validate URLs, credentials and SSRF targets', async () => {
  const cases = [
    [{}, /Provider URL is required/],
    [{ baseUrl: 'ftp://provider.test', username: 'u', password: 'p' }, /public http\(s\) URL/],
    [{ baseUrl: 'http://127.0.0.1:8080', username: 'u', password: 'p' }, /public http\(s\) URL/],
    [{ baseUrl: 'http://user:pass@provider.test', username: 'u', password: 'p' }, /public http\(s\) URL/],
    [{ baseUrl: 'http://provider.test', username: '', password: 'p' }, /Username is required/],
    [{ baseUrl: 'http://provider.test', username: 'u', password: '' }, /Password is required/],
    [{ baseUrl: 'http://provider.test', username: 'u', password: 'p', streamBaseUrl: 'http://10.0.0.5' }, /Stream base URL/],
    [{ baseUrl: 'http://provider.test', username: 'u', password: 'p', publicPlaylistUrl: 'http://localhost/x.m3u' }, /Public playlist URL/],
    [{ baseUrl: 'http://provider.test', username: 'u', password: 'p', epgUrlTemplate: 'file:///etc/passwd' }, /EPG guide URL template/],
  ];
  for (const [body, pattern] of cases) {
    const r = await putSettings(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match((await r.json()).error, pattern);
  }
  assert.equal(storedIptvSettings(), null, 'invalid saves must not write the store');
});

test('saving IPTV settings persists them with mode 0600 and activates the provider', async () => {
  const secret = 'super-secret-password';
  const r = await putSettings({
    baseUrl: 'http://provider.test:8080',
    streamBaseUrl: 'http://streams.provider.test:8090',
    username: 'alice',
    password: secret,
  });
  assert.equal(r.status, 200);
  const raw = await r.text();
  assert.ok(!raw.includes(secret), 'password must never be returned');
  const d = JSON.parse(raw).settings;
  assert.equal(d.configured, true);
  assert.equal(d.source, 'app');
  assert.equal(d.baseUrl, 'http://provider.test:8080');
  assert.equal(d.streamBaseUrl, 'http://streams.provider.test:8090');
  assert.equal(d.username, 'alice');
  assert.equal(d.hasPassword, true);
  assert.ok(!('password' in d));

  // Settings persist in the per-user SQLite store (0600, credentials never
  // returned to the browser).
  assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  const stored = storedIptvSettings();
  assert.equal(stored.provider.password, secret);
  assert.equal(stored.provider.username, 'alice');

  const acct = await fetch(base + '/api/iptv/account');
  assert.equal(acct.status, 200);
  const account = await acct.json();
  assert.equal(account.connected, true);
  assert.equal(account.username, 'alice');
  assert.ok(calls.some(function (c) { return c.host === 'provider.test' && c.username === 'alice' && c.password === secret; }));

  const cats = await fetch(base + '/api/iptv/categories?type=live');
  assert.equal(cats.status, 200);
  assert.equal((await cats.json()).categories[0].name, 'News');
});

test('updating settings keeps the saved password when left blank, and clearing reverts to public channels', async () => {
  // Blank password keeps the existing one while switching provider details.
  let r = await putSettings({
    baseUrl: 'http://provider2.test:8080',
    username: 'bob',
    password: '',
    epgUrlTemplate: 'http://epg.test/guide-{cc}.xml.gz',
    publicPlaylistUrl: 'http://public.test/custom.m3u',
  });
  assert.equal(r.status, 200);
  let d = (await r.json()).settings;
  assert.equal(d.baseUrl, 'http://provider2.test:8080');
  assert.equal(d.username, 'bob');
  assert.equal(d.hasPassword, true);
  assert.equal(d.epgUrlTemplate, 'http://epg.test/guide-{cc}.xml.gz');
  assert.equal(d.epgUrlTemplateCustom, true);
  assert.equal(d.publicPlaylistUrl, 'http://public.test/custom.m3u');
  assert.equal(d.publicPlaylistUrlCustom, true);
  const acct = await fetch(base + '/api/iptv/account');
  assert.equal(acct.status, 200);
  assert.ok(calls.some(function (c) { return c.host === 'provider2.test' && c.username === 'bob' && c.password === 'super-secret-password'; }));

  // A wrong new password is saved but reported as rejected by the connection test.
  r = await putSettings({ baseUrl: 'http://provider2.test:8080', username: 'bob', password: 'bad-password' });
  assert.equal(r.status, 200);
  const bad = await fetch(base + '/api/iptv/account');
  assert.equal(bad.status, 502);
  assert.match((await bad.json()).error, /rejected/i);

  // Public catalog now comes from the custom playlist URL (and its channels are
  // served through opaque ids without leaking stream URLs).
  const pub = await fetch(base + '/api/iptv/list?type=live&source=public&limit=10');
  assert.equal(pub.status, 200);
  const pubRaw = await pub.text();
  assert.match(pubRaw, /Custom One/);
  assert.ok(!pubRaw.includes('cdn.example.com'), 'stream URLs must not leak');
  assert.ok(calls.some(function (c) { return c.host === 'public.test' && c.action === 'public-playlist'; }));

  // Clearing removes the provider and restores defaults; the per-user row
  // stays present with provider:null so legacy env values are never re-imported.
  r = await fetch(base + '/api/iptv/settings', { method: 'DELETE' });
  assert.equal(r.status, 200);
  d = (await r.json()).settings;
  assert.equal(d.configured, false);
  assert.equal(d.source, 'none');
  assert.equal(d.username, '');
  assert.equal(d.hasPassword, false);
  assert.equal(d.epgUrlTemplate, 'https://iptv-epg.org/files/epg-{cc}.xml.gz');
  assert.equal(d.publicPlaylistUrl, 'https://iptv-org.github.io/iptv/index.m3u');
  assert.equal(storedIptvSettings().provider, null);
  assert.equal((await fetch(base + '/api/iptv/account')).status, 503);
});
