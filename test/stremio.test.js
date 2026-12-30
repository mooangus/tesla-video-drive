'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-stremio-'));
const bin = path.join(tmp, 'bin');
const ffLog = path.join(tmp, 'ffmpeg.log');
const storeFile = path.join(tmp, 'stremio-addons.json');

// Per-user add-on lists now live in SQLite; open-mode tests run as the
// built-in 'local' user.
const Database = require('better-sqlite3');
function dbPath() { return require('../server/db').resolveDbPath(); }
function userAddons() {
  const db = new Database(dbPath(), { readonly: true });
  try {
    return db.prepare("SELECT url FROM stremio_addons WHERE user_id = 'local' ORDER BY created_at ASC, url ASC").all().map(function (r) { return r.url; });
  } finally {
    db.close();
  }
}
function setUserAddons(urls) {
  const db = new Database(dbPath());
  try {
    db.prepare("INSERT OR IGNORE INTO users (id, kind, email, name, picture, created_at, updated_at) VALUES ('local', 'local', '', 'Local user', '', ?, ?)").run(Date.now(), Date.now());
    db.prepare("DELETE FROM stremio_addons WHERE user_id = 'local'").run();
    const ins = db.prepare("INSERT INTO stremio_addons (user_id, url, created_at) VALUES ('local', ?, ?)");
    (urls || []).forEach(function (u) { ins.run(u, Date.now()); });
  } finally {
    db.close();
  }
}
fs.mkdirSync(bin);
const fakeFfmpeg = path.join(bin, 'ffmpeg');
fs.writeFileSync(fakeFfmpeg, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_FFMPEG_LOG"',
  "printf 'FAKE-STREMIO-MEDIA'",
  'exit 0',
  '',
].join('\n'));
fs.chmodSync(fakeFfmpeg, 0o755);

const fakeFfprobe = path.join(bin, 'ffprobe');
fs.writeFileSync(fakeFfprobe, `#!/bin/sh
case "$*" in
  *hdr10.mp4*) printf '%s' '{"streams":[{"color_space":"bt2020nc","color_transfer":"smpte2084","color_primaries":"bt2020","color_range":"tv"}]}' ;;
  *hlg.mp4*) printf '%s' '{"streams":[{"color_space":"bt2020nc","color_transfer":"arib-std-b67","color_primaries":"bt2020","color_range":"tv"}]}' ;;
  *dv8.mp4*) printf '%s' '{"streams":[{"pix_fmt":"yuv420p10le","color_range":"tv","side_data_list":[{"side_data_type":"DOVI configuration record","dv_profile":8,"dv_bl_signal_compatibility_id":1}]}]}' ;;
  *dv5.mp4*) printf '%s' '{"streams":[{"pix_fmt":"yuv420p10le","color_range":"pc","side_data_list":[{"side_data_type":"DOVI configuration record","dv_profile":5}]}]}' ;;
  *probe-fail.mp4*) exit 1 ;;
  *) printf '%s' '{"streams":[{}]}' ;;
esac
`);
fs.chmodSync(fakeFfprobe, 0o755);

process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.FAKE_FFMPEG_LOG = ffLog;
process.env.PATH = bin + path.delimiter + (process.env.PATH || '');
process.env.STREMIO_DEFAULT_ADDON = 'https://cinemeta.test/manifest.json';
process.env.STREMIO_ADDONS = 'https://streams.test/manifest.json';
process.env.STREMIO_ADDONS_STORE = storeFile;
process.env.STREMIO_MAX_ADDONS = '5';
delete process.env.STREMIO_ALLOW_PRIVATE_HOSTS;
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';

const stremioLib = require('../server/stremio');
const realFetch = global.fetch;
const upstreamCalls = [];
const dpastePastes = new Map();
let dpasteSeq = 0;
let dpasteDown = false;
const secretStreamUrl = 'https://cdn.stream.test/movie.mp4?token=stream-secret';
const secretHeadersAgent = 'StreamAgent/1.0';

function jsonResponse(data, status) {
  const code = status || 200;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    headers: { get: function () { return null; } },
    text: async function () { return JSON.stringify(data); },
  };
}
function redirectResponse(location) {
  return {
    ok: false,
    status: 302,
    headers: { get: function (name) { return String(name).toLowerCase() === 'location' ? location : null; } },
  };
}
function textResponse(text, status) {
  const code = status || 200;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    headers: { get: function () { return null; } },
    text: async function () { return text; },
  };
}

const cinemetaManifest = {
  id: 'com.linvo.cinemeta',
  version: '1.2.3',
  name: 'Cinemeta',
  description: 'Catalogs and metadata for movies and series',
  resources: ['catalog', 'meta'],
  types: ['movie', 'series'],
  catalogs: [
    {
      type: 'movie', id: 'top', name: 'Popular',
      extra: [
        { name: 'search', isRequired: false },
        { name: 'genre', isRequired: false, options: ['Action', 'Drama'] },
        { name: 'skip', isRequired: false },
      ],
    },
    { type: 'series', id: 'top', name: 'Popular Series', extra: [{ name: 'search', isRequired: false }] },
  ],
};
const streamsManifest = {
  id: 'org.test.streams',
  version: '0.1.0',
  name: 'Test Streams',
  description: 'Only streams',
  resources: ['stream'],
  types: ['movie', 'series', 'tv'],
};
const extraManifest = {
  id: 'org.test.extra',
  version: '1.0.0',
  name: 'Extra Add-on',
  description: 'Added through the API',
  resources: ['catalog'],
  types: ['movie'],
  catalogs: [{ type: 'movie', id: 'extra', name: 'Extra', extra: [] }],
};
const movieMeta = {
  id: 'tt1', type: 'movie', name: 'Test Movie', poster: 'https://img.test/movie.jpg',
  releaseInfo: '2024', imdbRating: '7.5', runtime: '120 min', genres: ['Action'],
  description: 'A movie used by tests.', cast: ['Actor One', 'Actor Two'], director: ['Director One'],
};
const secondMeta = {
  id: 'tt3', type: 'movie', name: 'Second Movie', poster: 'https://img.test/second.jpg', releaseInfo: '2023',
};
const seriesMeta = {
  id: 'tt2', type: 'series', name: 'Test Series', poster: 'https://img.test/series.jpg',
  releaseInfo: '2020–2022', imdbRating: '8.4', genres: ['Drama'], description: 'A test series.',
  videos: [
    { id: 'tt2:1:1', season: 1, number: 1, name: 'Pilot', overview: 'First episode', thumbnail: 'https://img.test/ep1.jpg' },
    { id: 'tt2:1:2', season: 1, number: 2, name: 'Second', overview: 'Second episode' },
    { id: 'tt2:2:1', season: 2, number: 1, name: 'Return' },
  ],
};
const movieStreams = [
  {
    name: '1080p Direct',
    title: 'Test Movie 1080p\nDirect stream',
    description: 'Cached direct file',
    url: secretStreamUrl,
    behaviorHints: { proxyHeaders: { request: { 'User-Agent': secretHeadersAgent, Referer: 'https://ref.stream.test/watch', 'X-Ignored': 'nope' } } },
  },
  { name: 'Torrent', title: 'Torrent 2160p', infoHash: '0123456789abcdef0123456789abcdef01234567', fileIdx: 0 },
  { name: 'External', title: 'Open elsewhere', externalUrl: 'https://external.example/open/123' },
  { name: 'Private', title: 'Private host', url: 'http://127.0.0.1:8080/secret.mp4' },
  {
    name: 'Sanitize',
    title: 'Header cleanup',
    url: 'https://cdn.stream.test/headers.mp4',
    behaviorHints: { proxyHeaders: { request: { 'User-Agent': 'HeaderAgent/2.0\r\nEvil: yes', Referer: 'https://ref.stream.test/ok\r\nBad: x' } } },
  },
];

global.fetch = async function (input, init) {
  const url = new URL(String(input));
  const host = url.hostname;
  if (host === 'cinemeta.test' || host === 'cinemeta-catalogs.test' || host === 'streams.test' || host === 'extra.test') {
    upstreamCalls.push({ host: host, path: url.pathname + url.search });
  }
  if (host === 'cinemeta.test' && url.pathname === '/manifest.json') return jsonResponse(cinemetaManifest);
  if (host === 'streams.test' && url.pathname === '/manifest.json') return jsonResponse(streamsManifest);
  if (host === 'extra.test' && url.pathname === '/addon/manifest.json') return jsonResponse(extraManifest);
  if (host === 'imported.test' && url.pathname === '/addon/manifest.json') {
    return jsonResponse({ id: 'org.test.imported', version: '1.0.0', name: 'Imported Add-on', description: 'Imported from list', resources: ['meta'], types: ['movie'] });
  }
  if (host === 'imported2.test' && url.pathname === '/manifest.json') {
    return jsonResponse({ id: 'org.test.imported2', version: '1.0.1', name: 'Imported Add-on Two', description: 'Imported from list', resources: ['catalog'], types: ['movie'], catalogs: [] });
  }
  if (host === 'limit-new1.test' && url.pathname === '/manifest.json') {
    return jsonResponse({ id: 'org.test.limit1', version: '1.0.0', name: 'Limit New One', resources: ['meta'], types: ['movie'] });
  }
  if (host === 'limit-new2.test' && url.pathname === '/manifest.json') {
    return jsonResponse({ id: 'org.test.limit2', version: '1.0.0', name: 'Limit New Two', resources: ['meta'], types: ['movie'] });
  }
  if (host === 'missing.test' && url.pathname === '/manifest.json') return jsonResponse({ error: 'nope' }, 500);
  if (host === 'missing-backup-host.test' && url.pathname.indexOf('/api/stremio/backup/') === 0) {
    return textResponse('not found', 404);
  }
  if (host === 'dpaste.com' && url.pathname === '/api/v2/' && init && init.method === 'POST') {
    if (dpasteDown) return textResponse('service unavailable', 502);
    const params = new URLSearchParams(String(init.body || ''));
    const id = 'TestPaste' + (++dpasteSeq) + 'Abc';
    dpastePastes.set(id, params.get('content') || '');
    return {
      ok: true,
      status: 201,
      headers: { get: function (name) { return String(name).toLowerCase() === 'location' ? 'https://dpaste.com/' + id : null; } },
      text: async function () { return 'https://dpaste.com/' + id; },
    };
  }
  if (host === 'dpaste.com') {
    const match = /^\/([A-Za-z0-9]+)\.txt$/.exec(url.pathname);
    if (match && (!init || !init.method || init.method === 'GET')) {
      if (!dpastePastes.has(match[1])) return textResponse('Not found', 404);
      return textResponse(dpastePastes.get(match[1]));
    }
    return jsonResponse({ error: 'unexpected dpaste request' }, 400);
  }
  if (host === 'lists.test' && url.pathname === '/addons.txt') return redirectResponse('https://lists-cdn.test/addons.txt');
  if (host === 'lists-cdn.test' && url.pathname === '/addons.txt') {
    return textResponse([
      '# Example add-on list',
      '',
      'https://streams.test/manifest.json',
      'stremio://imported.test/addon',
      'https://imported2.test/manifest.json # inline comment',
      'stremio://imported.test/addon',
      'http://127.0.0.1:8080/manifest.json',
      'https://missing.test/manifest.json',
      '',
    ].join('\n'));
  }
  if (host === 'lists.test' && url.pathname === '/private-redirect.txt') return redirectResponse('http://127.0.0.1/secret.txt');
  if (host === 'lists.test' && url.pathname === '/empty.txt') return textResponse('# no add-ons here\n\n');
  if (host === 'lists.test' && url.pathname === '/large.txt') return textResponse('x'.repeat(256 * 1024 + 1));
  if (host === 'lists.test' && url.pathname === '/limit.txt') {
    return textResponse('https://limit-new1.test/manifest.json\nhttps://limit-new2.test/manifest.json\n');
  }
  if (host === 'cinemeta-catalogs.test' && url.pathname === '/top/catalog/movie/top.json') {
    return jsonResponse({ metas: [secondMeta], hasMore: false });
  }
  if (host === 'cinemeta.test' && url.pathname === '/catalog/movie/top.json') {
    // Cinemeta redirects catalog paths in the wild; the fetch helper must follow it safely.
    return redirectResponse('https://cinemeta-catalogs.test/top/catalog/movie/top.json?from=redirect');
  }
  if (host === 'cinemeta.test' && url.pathname.indexOf('/catalog/movie/top/') === 0) {
    const extras = decodeURIComponent(url.pathname);
    if (/search=avatar\.json$/.test(extras)) return jsonResponse({ metas: [movieMeta] });
    if (/search=none\.json$/.test(extras)) return jsonResponse({ metas: [] });
    if (/genre=Drama\.json$/.test(extras)) return jsonResponse({ metas: [secondMeta] });
    if (/skip=1\.json$/.test(extras)) return jsonResponse({ metas: [secondMeta], hasMore: false });
    return jsonResponse({ metas: [movieMeta, secondMeta] });
  }
  if (host === 'cinemeta.test' && url.pathname.indexOf('/catalog/series/top/') === 0) {
    const extras = decodeURIComponent(url.pathname);
    if (/search=avatar\.json$/.test(extras)) return jsonResponse({ metas: [seriesMeta] });
    return jsonResponse({ metas: [seriesMeta] });
  }
  if (host === 'cinemeta.test' && url.pathname === '/catalog/series/top.json') return jsonResponse({ metas: [seriesMeta] });
  if (host === 'cinemeta.test' && url.pathname === '/catalog/movie/extra.json') return jsonResponse({ metas: [movieMeta] });
  if (host === 'cinemeta.test' && url.pathname === '/meta/movie/tt1.json') return jsonResponse({ meta: movieMeta });
  if (host === 'cinemeta.test' && url.pathname === '/meta/movie/tt3.json') return jsonResponse({ meta: secondMeta });
  if (host === 'cinemeta.test' && url.pathname === '/meta/series/tt2.json') return jsonResponse({ meta: seriesMeta });
  if (host === 'cinemeta.test' && url.pathname === '/meta/movie/missing.json') return jsonResponse({ error: 'not found' }, 404);
  const decodedPath = decodeURIComponent(url.pathname);
  if (host === 'streams.test' && decodedPath === '/stream/movie/tt1.json') return jsonResponse({ streams: movieStreams });
  if (host === 'streams.test' && decodedPath === '/stream/movie/tt3.json') {
    return jsonResponse({ streams: [
      { name: 'SDR', url: 'https://cdn.stream.test/sdr.mp4' },
      { name: 'HDR10', url: 'https://cdn.stream.test/hdr10.mp4' },
      { name: 'HLG', url: 'https://cdn.stream.test/hlg.mp4' },
      { name: 'DV8', url: 'https://cdn.stream.test/dv8.mp4' },
      { name: 'DV5', url: 'https://cdn.stream.test/dv5.mp4' },
      { name: 'ProbeFail', url: 'https://cdn.stream.test/probe-fail.mp4' },
    ] });
  }
  if (host === 'streams.test' && decodedPath === '/stream/series/tt2:1:1.json') {
    return jsonResponse({ streams: [{ name: 'Episode Direct', title: 'Episode 1', url: 'https://cdn.stream.test/episode1.mp4' }] });
  }
  if (host === 'streams.test' && decodedPath === '/stream/tv/live1.json') {
    return jsonResponse({ streams: [{ name: 'Live Direct', title: 'Live channel', url: 'https://cdn.stream.test/live/index.m3u8' }] });
  }
  if (host === 'streams.test' && url.pathname.indexOf('/stream/') === 0) return jsonResponse({ streams: [] });
  return realFetch(input, init);
};

const srv = require('../server/server');
let server, base, wsBase;
test.before(async () => {
  server = await srv.start(0, '127.0.0.1', { warm: false });
  const addr = server.address();
  base = 'http://127.0.0.1:' + addr.port;
  wsBase = 'ws://127.0.0.1:' + addr.port;
});
test.after(async () => {
  global.fetch = realFetch;
  await srv.stop();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function wsPlay(url) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url);
    const messages = [];
    const binaries = [];
    const timer = setTimeout(function () { ws.terminate(); resolve({ messages: messages, binaries: binaries, timeout: true }); }, 4000);
    ws.on('message', function (data, binary) {
      if (binary) {
        binaries.push(Buffer.from(data));
        if (binaries.length >= 1) ws.close();
      } else { try { messages.push(JSON.parse(data.toString())); } catch (e) {} }
    });
    ws.on('close', function () { clearTimeout(timer); resolve({ messages: messages, binaries: binaries }); });
    ws.on('error', function () { clearTimeout(timer); resolve({ messages: messages, binaries: binaries, error: true }); });
  });
}
function lastFfArgs() {
  const raw = fs.readFileSync(ffLog, 'utf8').replace(/\r\n/g, '');
  const lines = raw.trim().split('\n').filter(Boolean);
  return lines[lines.length - 1];
}
function streamToken(streams, name) {
  const s = streams.find(function (x) { return x.name === name; });
  assert.ok(s, 'missing stream ' + name);
  return s.id;
}

test('Stremio URL helpers normalize install links and reject private/non-http hosts', () => {
  assert.equal(stremioLib.normalizeAddonInput('https://addon.example'), 'https://addon.example/manifest.json');
  assert.equal(stremioLib.normalizeAddonInput('addon.example/configured/?x=1'), 'https://addon.example/configured/manifest.json?x=1');
  assert.equal(stremioLib.normalizeAddonInput('stremio://addon.example/path'), 'https://addon.example/path/manifest.json');
  assert.equal(
    stremioLib.normalizeAddonInput('stremio://addon/https%3A%2F%2Faddon.example%2Fmanifest.json'),
    'https://addon.example/manifest.json'
  );
  assert.equal(stremioLib.normalizeAddonInput('http://addon.example/manifest.json'), 'http://addon.example/manifest.json');
  const rejected = [
    'http://127.0.0.1:8742/manifest.json',
    'http://localhost/manifest.json',
    'http://10.0.0.5/manifest.json',
    'http://192.168.1.20/manifest.json',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/manifest.json',
    'http://[fd00::1]/manifest.json',
    'http://printer.local/manifest.json',
    'http://intranet/manifest.json',
    'https://user:pass@addon.example/manifest.json',
    'file:///etc/passwd',
    'ftp://addon.example/manifest.json',
    'javascript:alert(1)',
    '',
    null,
  ];
  for (const raw of rejected) {
    assert.equal(stremioLib.normalizeAddonInput(raw), '', 'should reject ' + String(raw));
  }
  assert.ok(stremioLib.isSafeRemoteUrl('https://cdn.example/video.mp4') instanceof URL, 'returns a URL object for allowed URLs');
  assert.equal(stremioLib.isSafeRemoteUrl('http://192.168.0.1/x'), null);
  assert.equal(stremioLib.isSafeRemoteUrl('http://[fe80::1]/x'), null);
  assert.equal(stremioLib.validateManifest({ id: 'a', name: 'A', version: '1', resources: ['stream'] }), '');
  assert.notEqual(stremioLib.validateManifest({ id: 'a', name: 'A', version: '1' }), '');
});

test('Stremio client page is served and contains the canvas player and add-on controls', async () => {
  const page = await fetch(base + '/stremio/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<title>Stremio/);
  assert.match(html, /class="masthead"/);
  assert.match(html, /class="pcontrols"/);
  assert.match(html, /TVDMedia\.createStreamPlayer/);
  assert.match(html, /\/shared\/media-core\.js/);
  assert.match(html, /Manage add-ons/);
  assert.match(html, /Import add-ons from a list/);
  assert.match(html, /id="addonImportForm"/);
  assert.match(html, /Backup &amp; restore/);
  assert.match(html, /id="backupForm"/);
  assert.match(html, /id="restoreForm"/);
  assert.match(html, /stremio=/);
  assert.match(html, /Torrent streams need a debrid\/proxy add-on/);
  assert.ok(!html.includes(secretStreamUrl));
  assert.ok(!html.includes('stream-secret'));
  assert.ok(!html.includes('cinemeta.test'));
});

test('Stremio add-ons are fetched server-side, persisted, and never leak manifest URLs or streams', async () => {
  let r = await fetch(base + '/api/stremio/addons');
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.deepEqual(d.addons.map(function (a) { return a.name; }).sort(), ['Cinemeta', 'Test Streams']);
  const cine = d.addons.find(function (a) { return a.name === 'Cinemeta'; });
  assert.equal(cine.builtin, true);
  assert.equal(cine.removable, false);
  assert.equal(cine.catalogs.length, 2);
  assert.equal(cine.catalogs[0].supportsSearch, true);
  assert.equal(cine.catalogs[0].supportsSkip, true);
  assert.deepEqual(cine.catalogs[0].genres, ['Action', 'Drama']);
  const rawAddons = JSON.stringify(d);
  assert.ok(!rawAddons.includes('cinemeta.test'), 'manifest URL must not be exposed');
  assert.ok(!rawAddons.includes('streams.test'), 'manifest URL must not be exposed');
  assert.ok(!rawAddons.includes('manifest.json'));

  // Private/loopback install URLs are rejected; valid stremio:// links normalize.
  r = await fetch(base + '/api/stremio/addons', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:8742/manifest.json' }),
  });
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/stremio/addons', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'stremio://extra.test/addon' }),
  });
  assert.equal(r.status, 201);
  d = await r.json();
  assert.equal(d.addon.name, 'Extra Add-on');
  assert.equal(d.addon.source, 'user');
  assert.equal(d.addon.removable, true);
  assert.ok(!JSON.stringify(d).includes('extra.test'));
  const extra = d.addon;

  r = await fetch(base + '/api/stremio/addons', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://extra.test/addon/manifest.json' }),
  });
  assert.equal(r.status, 409, 'duplicate add-on is rejected');

  assert.deepEqual(userAddons(), ['https://extra.test/addon/manifest.json']);
  assert.equal(fs.statSync(dbPath()).mode & 0o777, 0o600, 'store is private');

  r = await fetch(base + '/api/stremio/addons?key=' + encodeURIComponent(extra.key), { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true });
  assert.deepEqual(userAddons(), []);

  r = await fetch(base + '/api/stremio/addons?key=' + encodeURIComponent(cine.key), { method: 'DELETE' });
  assert.equal(r.status, 400, 'built-in add-ons cannot be removed');
  r = await fetch(base + '/api/stremio/addons?key=not-a-key', { method: 'DELETE' });
  assert.equal(r.status, 400);
});

test('Stremio imports add-ons from a remote plain-text URL list safely', async () => {
  // Private/list URLs are rejected before any fetch.
  let r = await fetch(base + '/api/stremio/addons/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:8080/addons.txt' }),
  });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/stremio/addons/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: '' }),
  });
  assert.equal(r.status, 400);

  // Redirects in the list URL are followed only after re-validating the host.
  r = await fetch(base + '/api/stremio/addons/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://lists.test/private-redirect.txt' }),
  });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /disallowed host/);

  r = await fetch(base + '/api/stremio/addons/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://lists.test/empty.txt' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /No add-on URLs/);

  r = await fetch(base + '/api/stremio/addons/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://lists.test/large.txt' }),
  });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /too large/);

  r = await fetch(base + '/api/stremio/addons/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://lists.test/addons.txt' }),
  });
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.total, 6);
  assert.equal(d.added.length, 2);
  assert.deepEqual(d.added.map(function (a) { return a.name; }), ['Imported Add-on', 'Imported Add-on Two']);
  assert.ok(d.added.every(function (a) { return a.source === 'user' && a.removable === true; }));
  assert.equal(d.alreadyConfigured, 2);
  assert.equal(d.invalid, 1);
  assert.equal(d.failed, 1);
  assert.equal(d.limitSkipped, 0);
  assert.equal(d.errors.length, 2);
  assert.deepEqual(d.errors.map(function (e) { return e.entry; }), [5, 6]);
  const raw = JSON.stringify(d);
  assert.ok(!raw.includes('lists.test'), 'list source URL must stay server-side');
  assert.ok(!raw.includes('imported.test'), 'imported manifest URLs must stay server-side');
  assert.ok(!raw.includes('manifest.json'));

  assert.deepEqual(userAddons(), [
    'https://imported.test/addon/manifest.json',
    'https://imported2.test/manifest.json',
  ]);
  const configured = (await (await fetch(base + '/api/stremio/addons')).json()).addons;
  assert.ok(configured.some(function (a) { return a.name === 'Imported Add-on' && a.removable; }));
  assert.ok(configured.some(function (a) { return a.name === 'Imported Add-on Two' && a.removable; }));

  for (const addon of d.added) {
    const del = await fetch(base + '/api/stremio/addons?key=' + encodeURIComponent(addon.key), { method: 'DELETE' });
    assert.equal(del.status, 200);
  }
  assert.deepEqual(userAddons(), []);

  // User add-on limit still applies to imports.
  setUserAddons([
    'https://existing1.test/manifest.json',
    'https://existing2.test/manifest.json',
    'https://existing3.test/manifest.json',
    'https://existing4.test/manifest.json',
  ]);
  r = await fetch(base + '/api/stremio/addons/import', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://lists.test/limit.txt' }),
  });
  assert.equal(r.status, 200);
  const limited = await r.json();
  assert.equal(limited.added.length, 1);
  assert.equal(limited.added[0].name, 'Limit New One');
  assert.equal(limited.limitSkipped, 1);
  assert.equal(limited.limit, 5);
  assert.equal(userAddons().length, 5);
  setUserAddons([]);
});

test('Stremio backs up user add-ons and settings to an encrypted short link and restores them', async () => {
  const originalAddons = [
    'https://backup-addon1.test/manifest.json',
    'https://backup-addon2.test/manifest.json',
  ];
  setUserAddons(originalAddons);
  const favorites = JSON.stringify([{ id: 'tt1', type: 'movie', name: 'Test Movie', poster: 'https://img.test/movie.jpg' }]);
  const recent = JSON.stringify([{ id: 'tt3', type: 'movie', name: 'Second Movie' }]);
  const settingsPayload = {
    stremio_favorites: favorites,
    stremio_recent: recent,
    stremio_format: 'h265',
    stremio_vol: '42',
    stremio_unknown: 'should be ignored',
  };

  let r = await fetch(base + '/api/stremio/backup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: settingsPayload }),
  });
  assert.equal(r.status, 201);
  const backup = await r.json();
  assert.match(backup.url, /^https:\/\/dpaste\.com\/[A-Za-z0-9]+#k=[A-Za-z0-9_-]{43}$/);
  assert.equal(backup.storage, 'dpaste');
  assert.equal(backup.addons, 2);
  assert.equal(backup.settings, 4);
  assert.equal(backup.expiresInDays, 365);
  assert.ok(!isNaN(Date.parse(backup.expiresAt)));
  assert.equal(dpastePastes.size, 1);
  const stored = dpastePastes.values().next().value;
  const envelope = JSON.parse(stored);
  assert.equal(envelope.format, 'tvd-stremio-backup');
  assert.equal(envelope.version, 1);
  assert.equal(envelope.alg, 'A256GCM');
  assert.ok(!stored.includes('backup-addon1.test'), 'plaintext add-on URLs must not be posted to the paste service');
  assert.ok(!stored.includes('Test Movie'), 'plaintext settings must not be posted to the paste service');
  assert.ok(!JSON.stringify(backup).includes('backup-addon1.test'));

  // Restoring rejects malformed links and missing keys without changing state.
  for (const bad of ['', 'http://dpaste.com/TestPaste1Abc#k=' + 'A'.repeat(43), 'https://example.com/TestPaste1Abc#k=' + 'A'.repeat(43), 'https://dpaste.com/TestPaste1Abc']) {
    r = await fetch(base + '/api/stremio/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: bad }),
    });
    assert.equal(r.status, 400);
  }
  assert.deepEqual(userAddons(), originalAddons);

  // A missing paste returns 404.
  const validKey = Buffer.alloc(32, 7).toString('base64url');
  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://dpaste.com/MissingPaste1#k=' + validKey }),
  });
  assert.equal(r.status, 404);

  // Replace local add-ons/settings, then restore from the backup link.
  setUserAddons(['https://current-only.test/manifest.json']);
  const wrongKeyUrl = backup.url.slice(0, -1) + (backup.url.endsWith('A') ? 'B' : 'A');
  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: wrongKeyUrl }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /could not be decrypted/);
  assert.deepEqual(userAddons(), ['https://current-only.test/manifest.json']);

  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: backup.url }),
  });
  assert.equal(r.status, 200);
  const restored = await r.json();
  assert.equal(restored.ok, true);
  assert.equal(restored.addonsRestored, 2);
  assert.equal(restored.invalidAddons, 0);
  assert.equal(restored.settingsRestored, 4);
  assert.deepEqual(restored.settings, {
    stremio_favorites: favorites,
    stremio_recent: recent,
    stremio_format: 'h265',
    stremio_vol: '42',
  });
  assert.deepEqual(userAddons(), originalAddons);

  // The .txt form of the link works too.
  const textLink = backup.url.replace('#', '.txt#');
  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: textLink }),
  });
  assert.equal(r.status, 200);

  // A paste that is not an encrypted backup envelope is rejected.
  dpastePastes.set('DamagedPaste1', 'not json');
  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://dpaste.com/DamagedPaste1#k=' + validKey }),
  });
  assert.equal(r.status, 400);

  setUserAddons([]);
  dpastePastes.clear();
});

test('Stremio falls back to server-hosted backups when dpaste.com fails and restores them', async () => {
  dpasteDown = true;
  const backupAddons = ['https://local-backup1.test/manifest.json', 'https://local-backup2.test/manifest.json'];
  setUserAddons(backupAddons);

  let r = await fetch(base + '/api/stremio/backup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: { stremio_format: 'h264', stremio_vol: '55' } }),
  });
  assert.equal(r.status, 201);
  const d = await r.json();
  assert.equal(d.storage, 'server');
  assert.match(d.url, /^http:\/\/127\.0\.0\.1:\d+\/api\/stremio\/backup\/[a-f0-9]{32}#k=[A-Za-z0-9_-]{43}$/);

  const linkPath = '/api/stremio/backup/' + d.url.split('/api/stremio/backup/')[1].split('#')[0];

  // The envelope is served encrypted and never leaks plaintext.
  const served = await fetch(base + linkPath);
  assert.equal(served.status, 200);
  const servedText = await served.text();
  assert.equal(JSON.parse(servedText).format, 'tvd-stremio-backup');
  assert.ok(!servedText.includes('local-backup1.test'));

  // Unknown or malformed ids are rejected.
  assert.equal((await fetch(base + '/api/stremio/backup/' + '0'.repeat(32))).status, 404);
  assert.equal((await fetch(base + '/api/stremio/backup/not-hex')).status, 400);

  // Restore via the absolute URL.
  setUserAddons([]);
  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: d.url }),
  });
  assert.equal(r.status, 200);
  let restored = await r.json();
  assert.equal(restored.addonsRestored, 2);
  assert.equal(restored.settingsRestored, 2);
  assert.deepEqual(userAddons(), backupAddons);

  // Restore via the relative path form of the same link.
  setUserAddons([]);
  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: linkPath + d.url.slice(d.url.indexOf('#')) }),
  });
  assert.equal(r.status, 200);
  restored = await r.json();
  assert.equal(restored.addonsRestored, 2);

  // A server link that exists nowhere is a 404, and junk links are rejected.
  const junkKey = Buffer.alloc(32, 3).toString('base64url');
  r = await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://missing-backup-host.test/api/stremio/backup/' + 'a'.repeat(32) + '#k=' + junkKey }),
  });
  assert.equal(r.status, 404);
  assert.equal((await fetch(base + '/api/stremio/restore', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://dpaste.com/XYZ#k=' + junkKey }),
  })).status, 400);

  setUserAddons([]);
  dpasteDown = false;
});

test('Stremio catalogs follow safe redirects, normalize metadata and support search/paging/genres', async () => {
  const addons = (await (await fetch(base + '/api/stremio/addons')).json()).addons;
  const cine = addons.find(function (a) { return a.name === 'Cinemeta'; });

  let r = await fetch(base + '/api/stremio/catalog?addon=' + cine.key + '&type=movie&id=top');
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.equal(d.catalog.name, 'Popular');
  assert.equal(d.metas.length, 1, 'redirected catalog response is used');
  assert.equal(d.metas[0].name, 'Second Movie');
  assert.equal(d.hasMore, false);

  r = await fetch(base + '/api/stremio/catalog?type=movie&id=top&genre=Drama');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.metas[0].name, 'Second Movie');

  r = await fetch(base + '/api/stremio/catalog?type=series&id=top&skip=3');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.metas[0].name, 'Test Series');
  assert.equal(d.metas[0].id, 'tt2');
  assert.ok(!JSON.stringify(d).includes('cinemeta.test'));

  r = await fetch(base + '/api/stremio/catalog?type=movie&id=missing');
  assert.equal(r.status, 404);
  r = await fetch(base + '/api/stremio/catalog?type=bad/id&id=top');
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/stremio/search?q=avatar');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.searchAvailable, true);
  assert.deepEqual(d.items.map(function (m) { return m.id; }).sort(), ['tt1', 'tt2']);
  assert.ok(!JSON.stringify(d).includes('manifest.json'));
  assert.equal((await fetch(base + '/api/stremio/search?q=a')).status, 400);

  // Catalog responses are cached: the redirected movie catalog was already fetched.
  const count = upstreamCalls.length;
  r = await fetch(base + '/api/stremio/catalog?type=movie&id=top');
  assert.equal(r.status, 200);
  assert.equal(upstreamCalls.length, count, 'second catalog request is served from server cache');
});

test('Stremio metadata normalizes movies and series episodes with runtime seconds', async () => {
  let r = await fetch(base + '/api/stremio/meta?type=movie&id=tt1');
  assert.equal(r.status, 200);
  let d = await r.json();
  assert.equal(d.meta.name, 'Test Movie');
  assert.equal(d.meta.runtime, '120 min');
  assert.equal(d.meta.runtimeSeconds, 7200);
  assert.deepEqual(d.meta.genres, ['Action']);
  assert.deepEqual(d.meta.cast, ['Actor One', 'Actor Two']);
  assert.equal(d.meta.poster, 'https://img.test/movie.jpg');
  assert.ok(!JSON.stringify(d).includes('cinemeta.test'));

  r = await fetch(base + '/api/stremio/meta?type=series&id=tt2');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.equal(d.meta.name, 'Test Series');
  assert.equal(d.meta.videos.length, 3);
  assert.deepEqual(d.meta.videos[0], {
    id: 'tt2:1:1', name: 'Pilot', season: 1, episode: 1, released: '',
    overview: 'First episode', thumbnail: 'https://img.test/ep1.jpg', rating: '',
  });

  r = await fetch(base + '/api/stremio/meta?type=movie&id=missing');
  assert.equal(r.status, 404);
  r = await fetch(base + '/api/stremio/meta?type=bad/id&id=tt1');
  assert.equal(r.status, 400);
});

test('Stremio streams classify direct, torrent, external and unsafe URLs without leaking raw URLs/headers', async () => {
  const r = await fetch(base + '/api/stremio/streams?type=movie&id=tt1');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.addonsQueried, 1);
  assert.equal(d.streams.length, 5);
  const direct = d.streams.find(function (s) { return s.name === '1080p Direct'; });
  assert.equal(direct.playable, true);
  assert.equal(direct.kind, 'direct');
  assert.match(direct.id, /^[a-f0-9]{48}$/);
  const torrent = d.streams.find(function (s) { return s.name === 'Torrent'; });
  assert.equal(torrent.playable, false);
  assert.equal(torrent.kind, 'torrent');
  assert.match(torrent.reason, /debrid\/proxy/i);
  const external = d.streams.find(function (s) { return s.name === 'External'; });
  assert.equal(external.playable, false);
  assert.equal(external.kind, 'external');
  assert.equal(external.externalUrl, 'https://external.example/open/123');
  const priv = d.streams.find(function (s) { return s.name === 'Private'; });
  assert.equal(priv.playable, false);
  assert.match(priv.reason, /not allowed/i);
  const raw = JSON.stringify(d);
  assert.ok(!raw.includes('cdn.stream.test'), 'direct stream URLs must stay server-side');
  assert.ok(!raw.includes('stream-secret'));
  assert.ok(!raw.includes(secretHeadersAgent), 'proxy headers must stay server-side');
  assert.ok(!raw.includes('infoHash'));

  const ep = await (await fetch(base + '/api/stremio/streams?type=series&id=tt2:1:1')).json();
  assert.equal(ep.streams.length, 1);
  assert.equal(ep.streams[0].playable, true);
  const live = await (await fetch(base + '/api/stremio/streams?type=tv&id=live1')).json();
  assert.equal(live.streams[0].name, 'Live Direct');
  assert.equal((await fetch(base + '/api/stremio/streams?type=movie&id=bad/id')).status, 400);
});

test('Stremio playback grants opaque tokens and streams VOD seeks/headers and live sources through ffmpeg', async () => {
  const d = await (await fetch(base + '/api/stremio/streams?type=movie&id=tt1')).json();
  const token1080 = streamToken(d.streams, '1080p Direct');
  const tokenHeaders = streamToken(d.streams, 'Sanitize');
  const tokenTorrent = streamToken(d.streams, 'Torrent');
  const tokenExternal = streamToken(d.streams, 'External');
  const tokenPrivate = streamToken(d.streams, 'Private');

  let r = await fetch(base + '/api/stremio/play?stream=' + tokenTorrent, { method: 'POST' });
  assert.equal(r.status, 400, 'unplayable streams have no candidate token');
  r = await fetch(base + '/api/stremio/play?stream=' + tokenExternal, { method: 'POST' });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/stremio/play?stream=' + tokenPrivate, { method: 'POST' });
  assert.equal(r.status, 400);

  r = await fetch(base + '/api/stremio/play?stream=' + token1080 + '&codec=h265', { method: 'POST' });
  assert.equal(r.status, 200);
  const granted = await r.json();
  assert.equal(granted.codec, 'h265');
  assert.equal(granted.live, false);
  assert.equal(granted.type, 'movie');
  assert.match(granted.token, /^[a-f0-9]{48}$/);
  assert.ok(!JSON.stringify(granted).includes('cdn.stream.test'));
  assert.ok(!JSON.stringify(granted).includes('stream-secret'));
  assert.ok(!JSON.stringify(granted).includes(secretHeadersAgent));

  const wsVod = await wsPlay(wsBase + '/ws/stream?stremio=' + granted.token + '&quality=720&codec=h265&start=55');
  assert.ok(!wsVod.timeout && !wsVod.error, JSON.stringify(wsVod));
  assert.equal(Buffer.concat(wsVod.binaries).toString(), 'FAKE-STREMIO-MEDIA');
  let args = lastFfArgs();
  assert.match(args, /-ss 55 /);
  assert.ok(!/(^| )-re( |$)/.test(args), 'VOD reads ahead into the output pacer');
  assert.match(args, /-user_agent StreamAgent\/1\.0/);
  assert.match(args, /-headers Referer: https:\/\/ref\.stream\.test\/watch/);
  assert.ok(!args.includes('X-Ignored'), 'only User-Agent/Referer proxy headers are forwarded');
  assert.match(args, /-protocol_whitelist http,https,tcp,tls,crypto/);
  assert.match(args, /-i https:\/\/cdn\.stream\.test\/movie\.mp4\?token=stream-secret/);
  assert.match(args, /-c:v libx265/);
  assert.match(args, /-f mpegts/);

  // Header values with CR/LF are flattened before reaching ffmpeg.
  r = await fetch(base + '/api/stremio/play?stream=' + tokenHeaders, { method: 'POST' });
  const headersGrant = await r.json();
  const wsHeaders = await wsPlay(wsBase + '/ws/stream?stremio=' + headersGrant.token + '&quality=480');
  assert.ok(!wsHeaders.timeout && !wsHeaders.error, JSON.stringify(wsHeaders));
  args = lastFfArgs();
  assert.match(args, /-user_agent HeaderAgent\/2\.0\s+Evil: yes/);
  assert.ok(!args.includes('\nEvil:'), 'CR/LF must not inject a new ffmpeg option');
  assert.match(args, /-i https:\/\/cdn\.stream\.test\/headers\.mp4/);

  // Live-style Stremio types ignore seek offsets and are input-paced.
  const liveStreams = await (await fetch(base + '/api/stremio/streams?type=tv&id=live1')).json();
  r = await fetch(base + '/api/stremio/play?stream=' + liveStreams.streams[0].id, { method: 'POST' });
  assert.equal(r.status, 200);
  const liveGrant = await r.json();
  assert.equal(liveGrant.live, true);
  const wsLive = await wsPlay(wsBase + '/ws/stream?stremio=' + liveGrant.token + '&quality=720&start=999');
  assert.ok(!wsLive.timeout && !wsLive.error, JSON.stringify(wsLive));
  args = lastFfArgs();
  assert.ok(!args.includes('-ss'), 'live Stremio sources must not seek');
  assert.match(args, /(^| )-re( |$)/);
  assert.match(args, /-i https:\/\/cdn\.stream\.test\/live\/index\.m3u8/);

  // Invalid/expired/unknown playback requests fail closed.
  r = await fetch(base + '/api/stremio/play?stream=' + token1080 + '&codec=h266', { method: 'POST' });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/stremio/play?stream=not-a-token', { method: 'POST' });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/stremio/play?stream=' + '0'.repeat(48), { method: 'POST' });
  assert.equal(r.status, 404);
  const badWs = await wsPlay(wsBase + '/ws/stream?stremio=' + '0'.repeat(48) + '&quality=720');
  assert.ok(badWs.messages.some(function (m) { return m.type === 'error' && /expired/i.test(m.message); }), JSON.stringify(badWs));
});

test('Stremio applies HDR10 tone-mapping and Dolby Vision Profile 5 conversion filters', async () => {
  const d = await (await fetch(base + '/api/stremio/streams?type=movie&id=tt3')).json();
  const tokens = {
    SDR: streamToken(d.streams, 'SDR'),
    HDR10: streamToken(d.streams, 'HDR10'),
    HLG: streamToken(d.streams, 'HLG'),
    DV8: streamToken(d.streams, 'DV8'),
    DV5: streamToken(d.streams, 'DV5'),
    ProbeFail: streamToken(d.streams, 'ProbeFail'),
  };
  async function play(name, quality) {
    const r = await fetch(base + '/api/stremio/play?stream=' + tokens[name], { method: 'POST' });
    assert.equal(r.status, 200);
    const grant = await r.json();
    const ws = await wsPlay(wsBase + '/ws/stream?stremio=' + grant.token + '&quality=' + quality);
    assert.ok(!ws.timeout && !ws.error, name + ': ' + JSON.stringify(ws));
    return lastFfArgs();
  }

  let args = await play('SDR', 480);
  assert.match(args, /-vf scale=854:480:flags=fast_bilinear /);
  assert.ok(!args.includes('zscale='), 'SDR must not pay for HDR tone-mapping filters');
  assert.ok(!args.includes('lut3d='));

  args = await play('HDR10', 720);
  assert.match(args, /-vf scale=1280:720:flags=fast_bilinear,zscale=transferin=smpte2084:primariesin=bt2020:matrixin=bt2020nc:rangein=limited:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p /);
  assert.ok(!args.includes('lut3d='), 'HDR10 does not need the Profile 5 LUT');

  args = await play('HLG', 720);
  assert.match(args, /-vf scale=1280:720:flags=fast_bilinear,zscale=transferin=arib-std-b67:primariesin=bt2020:matrixin=bt2020nc:rangein=limited:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p /);

  args = await play('DV8', 720);
  assert.match(args, /-vf scale=1280:720:flags=fast_bilinear,zscale=transferin=smpte2084:primariesin=bt2020:matrixin=bt2020nc:rangein=limited:t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p /);
  assert.ok(!args.includes('lut3d='), 'Profile 8 uses its HDR10 base layer, not the Profile 5 LUT');

  args = await play('DV5', 720);
  assert.match(args, /-vf scale=1280:720:flags=fast_bilinear:in_range=full:in_color_matrix=bt2020:out_range=full,format=gbrp16le,lut3d=file=[^ ]*dv-p5-iptpqc2\.cube,setparams=colorspace=gbr:color_primaries=bt2020:color_trc=smpte2084:range=full,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p /);

  args = await play('ProbeFail', 480);
  assert.match(args, /-vf scale=854:480:flags=fast_bilinear /, 'probe failure must fall back to the plain SDR filter');
  assert.ok(!args.includes('zscale=') && !args.includes('lut3d='));
});
