'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-m3u-'));
const bin = path.join(tmp, 'bin');
const ffLog = path.join(tmp, 'ffmpeg.log');
fs.mkdirSync(bin);
const fakeFfmpeg = path.join(bin, 'ffmpeg');
fs.writeFileSync(fakeFfmpeg, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_FFMPEG_LOG"',
  "printf 'FAKE-M3U-MEDIA'",
  'exit 0',
  '',
].join('\n'));
fs.chmodSync(fakeFfmpeg, 0o755);

process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
process.env.FAKE_FFMPEG_LOG = ffLog;
process.env.PATH = bin + path.delimiter + (process.env.PATH || '');
process.env.IPTV_M3U_STORE = path.join(tmp, 'iptv-m3u.json');
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
// Blank (do not delete) provider env vars so the repo's .env cannot refill them.
process.env.IPTV_BASE_URL = '';
process.env.IPTV_USERNAME = '';
process.env.IPTV_PASSWORD = '';

const realFetch = global.fetch;
const M3U_BODY = [
  '#EXTM3U',
  '#EXTINF:-1 tvg-id="news.tv" tvg-logo="https://img.test/news.png" group-title="News",News 24',
  '#EXTVLCOPT:http-user-agent=PlaylistAgent/2.0',
  'https://cdn.news.test/live/stream.m3u8',
  '#EXTINF:-1 tvg-id="sport.tv" group-title="Sports",Sport HD',
  'https://cdn.sport.test/live/index.m3u8',
  '#EXTINF:-1 group-title="News",News 24', // duplicate URL -> deduped
  'https://cdn.news.test/live/stream.m3u8',
  '#EXTINF:-1 no-comma-name',
  'http://127.0.0.1:9/private.m3u8', // private host -> skipped
  '#EXTINF:-1,Weird, Name (2020)', // name with commas parsed after attributes
  'https://cdn.movies.test/vod/movie.mp4',
  'https://cdn.orphan.test/no-extinf-before.m3u8', // no EXTINF -> skipped
  '',
].join('\n');

global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'cdn.news.test' && url.pathname === '/live/stream.m3u8') {
    return {
      ok: true,
      status: 200,
      headers: { get: function (name) { return String(name).toLowerCase() === 'content-type' ? 'application/vnd.apple.mpegurl' : null; } },
      text: async function () { return '#EXTM3U\n#EXTINF:-1,Inner\nhttp://inner.test/s.ts\n'; },
    };
  }
  if (url.hostname === 'playlists.test' && url.pathname === '/list.m3u') {
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      text: async function () { return M3U_BODY; },
    };
  }
  if (url.hostname === 'redirect-playlists.test' && url.pathname === '/list.m3u') {
    return {
      ok: false,
      status: 302,
      headers: { get: function (name) { return String(name).toLowerCase() === 'location' ? 'http://127.0.0.1:9/evil.m3u' : null; } },
    };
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

test('M3U playlists import safely, list without URLs, and play through opaque tokens', async () => {
  // Private/invalid playlist URLs are rejected before any fetch.
  let r = await fetch(base + '/api/iptv/m3u', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'http://127.0.0.1:9/list.m3u' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /not allowed|Invalid|public/i);

  // Redirects to private hosts are refused.
  r = await fetch(base + '/api/iptv/m3u', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://redirect-playlists.test/list.m3u' }),
  });
  assert.equal(r.status, 502);
  assert.match((await r.json()).error, /disallowed host/);

  // A valid playlist imports: 3 channels kept (dupes, private hosts and
  // orphan URLs skipped) and no raw URLs in the response.
  r = await fetch(base + '/api/iptv/m3u', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://playlists.test/list.m3u', name: 'My Channels' }),
  });
  assert.equal(r.status, 201);
  const d = await r.json();
  assert.equal(d.playlist.name, 'My Channels');
  assert.equal(d.playlist.channels, 3);
  assert.deepEqual(d.playlist.groups, ['News', 'Sports']);
  const raw = JSON.stringify(d);
  assert.ok(!raw.includes('cdn.news.test'), 'channel URLs must not leak');
  assert.ok(!raw.includes('PlaylistAgent'), 'user agents must not leak');
  const playlistId = d.playlist.id;

  // Listing shows the playlist without channel URLs.
  r = await fetch(base + '/api/iptv/m3u');
  const list = await r.json();
  assert.equal(list.playlists.length, 1);
  assert.equal(list.playlists[0].channels, 3);

  // Channels endpoint paginates, filters by group and search; no URLs.
  r = await fetch(base + '/api/iptv/m3u/channels?playlist=' + playlistId);
  let chans = await r.json();
  assert.equal(chans.total, 3);
  assert.equal(chans.channels.length, 3);
  assert.ok(chans.channels.some(function (c) { return c.name === 'News 24'; }));
  assert.ok(chans.channels.some(function (c) { return c.name === 'Weird, Name (2020)'; }));
  assert.ok(!JSON.stringify(chans).includes('cdn.sport.test'));
  assert.deepEqual(chans.groups.sort(), ['News', 'Sports']);

  r = await fetch(base + '/api/iptv/m3u/channels?playlist=' + playlistId + '&group=News');
  chans = await r.json();
  assert.equal(chans.total, 1);

  r = await fetch(base + '/api/iptv/m3u/channels?playlist=' + playlistId + '&q=sport');
  chans = await r.json();
  assert.equal(chans.total, 1);
  assert.equal(chans.channels[0].name, 'Sport HD');

  // Unknown playlists 404.
  r = await fetch(base + '/api/iptv/m3u/channels?playlist=deadbeefdead');
  assert.equal(r.status, 404);

  // Playing mints an opaque token that streams through ffmpeg.
  const news = (await (await fetch(base + '/api/iptv/m3u/channels?playlist=' + playlistId + '&q=news 24')).json()).channels[0];
  r = await fetch(base + '/api/iptv/m3u/play?id=' + news.id + '&codec=h264', { method: 'POST' });
  assert.equal(r.status, 200);
  const play = await r.json();
  assert.ok(play.token.length >= 24);
  assert.equal(play.type, 'live');
  assert.ok(!JSON.stringify(play).includes('cdn.news.test'));

  const streamed = await wsPlay('ws://127.0.0.1:' + server.address().port
    + '/ws/stream?iptv=' + encodeURIComponent(play.token) + '&quality=480');
  assert.ok(streamed.binaries.length >= 1, 'media flows through the shared pipeline');
  const args = fs.readFileSync(ffLog, 'utf8');
  assert.ok(args.indexOf('cdn.news.test/live/stream.m3u8') >= 0, 'ffmpeg receives the channel URL');
  assert.ok(args.indexOf('-user_agent') >= 0 && args.indexOf('PlaylistAgent/2.0') >= 0, 'playlist user agent is replayed');

  // Invalid channel ids and codecs are rejected.
  assert.equal((await fetch(base + '/api/iptv/m3u/play?id=not-hex', { method: 'POST' })).status, 400);
  assert.equal((await fetch(base + '/api/iptv/m3u/play?id=' + news.id + '&codec=av1', { method: 'POST' })).status, 400);

  // Refresh replaces the channel list.
  r = await fetch(base + '/api/iptv/m3u/refresh', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: playlistId }),
  });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).playlist.channels, 3);

  // Delete removes the playlist.
  r = await fetch(base + '/api/iptv/m3u?id=' + playlistId, { method: 'DELETE' });
  assert.equal(r.status, 200);
  const afterDelete = await (await fetch(base + '/api/iptv/m3u')).json();
  assert.equal(afterDelete.playlists.length, 0);
  assert.equal((await fetch(base + '/api/iptv/m3u/channels?playlist=' + playlistId)).status, 404);
});
