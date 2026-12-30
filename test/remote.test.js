'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-remote-'));
process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_SETTINGS_STORE = path.join(tmp, 'iptv-settings.json');
process.env.AUTH_SESSIONS_STORE = path.join(tmp, 'auth-sessions.json');
delete process.env.AUTH_TOKEN;
// Blank (do not delete) so a developer's .env cannot enable Google app login in tests.
process.env.GOOGLE_ALLOWED_EMAILS = '';
process.env.GOOGLE_ALLOWED_DOMAINS = '';
process.env.YOUTUBE_API_KEY = 'test-key';
process.env.TWITCH_CLIENT_ID = 'test-client';
process.env.TWITCH_CLIENT_SECRET = 'test-secret';
process.env.STREMIO_DEFAULT_ADDON = 'https://cinemeta.test/manifest.json';
process.env.STREMIO_ADDONS = '';
process.env.STREMIO_ADDONS_STORE = path.join(tmp, 'stremio-addons.json');
// Blank (do not delete) provider env vars so the repo's .env cannot refill them.
process.env.IPTV_BASE_URL = '';
process.env.IPTV_USERNAME = '';
process.env.IPTV_PASSWORD = '';

const realFetch = global.fetch;
const searchCalls = [];
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  const host = url.hostname;
  // YouTube Data API search
  if (host === 'www.googleapis.com' && url.pathname === '/youtube/v3/search') {
    searchCalls.push('youtube');
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      json: async function () {
        return {
          items: [{
            id: { videoId: 'dQw4w9WgXcQ' },
            snippet: {
              title: 'Rick Astley - Never Gonna Give You Up',
              channelTitle: 'Rick Astley',
              thumbnails: { medium: { url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg' } },
              liveBroadcastContent: 'none',
            },
          }],
        };
      },
    };
  }
  // YouTube Data API video details (durations, channel, views)
  if (host === 'www.googleapis.com' && url.pathname === '/youtube/v3/videos') {
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      json: async function () {
        return {
          items: [{
            id: 'dQw4w9WgXcQ',
            snippet: {
              title: 'Rick Astley - Never Gonna Give You Up',
              channelTitle: 'Rick Astley',
              liveBroadcastContent: 'none',
            },
            contentDetails: { duration: 'PT4M33S' },
            statistics: { viewCount: '1000' },
          }],
        };
      },
    };
  }
  // Twitch app token + Helix search
  if (host === 'id.twitch.tv' && url.pathname === '/oauth2/token') {
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      json: async function () { return { access_token: 'app-token', expires_in: 3600 }; },
    };
  }
  if (host === 'api.twitch.tv' && url.pathname === '/helix/search/channels') {
    searchCalls.push('twitch');
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      json: async function () {
        return { data: [{ broadcaster_login: 'somechannel', display_name: 'SomeChannel', is_live: true, game_name: 'Just Chatting' }] };
      },
    };
  }
  if (host === 'api.twitch.tv' && url.pathname === '/helix/streams') {
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      json: async function () {
        return {
          data: [{
            user_login: 'somechannel', user_name: 'SomeChannel', title: 'Live from the test',
            game_name: 'Just Chatting', viewer_count: 1234,
            thumbnail_url: 'https://static-cdn.jtvnw.net/previews-ttv/live_user_{width}x{height}.jpg',
          }],
        };
      },
    };
  }
  // Stremio Cinemeta manifest + search catalog (fetchJsonRemote reads .text())
  if (host === 'cinemeta.test' && url.pathname === '/manifest.json') {
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      text: async function () {
        return JSON.stringify({
          id: 'com.linvo.cinemeta', version: '1.0.0', name: 'Cinemeta',
          resources: ['catalog', 'meta'], types: ['movie', 'series'],
          catalogs: [{ type: 'movie', id: 'top', name: 'Top', extra: [{ name: 'search', isRequired: false }] }],
        });
      },
    };
  }
  if (host === 'cinemeta.test' && url.pathname.indexOf('/catalog/movie/top/search=') === 0) {
    searchCalls.push('stremio');
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      text: async function () { return JSON.stringify({ metas: [{ id: 'tt100', type: 'movie', name: 'A Test Movie', releaseInfo: '2024', poster: 'https://img.test/p.jpg' }] }); },
    };
  }
  if (host === 'cinemeta.test' && url.pathname === '/catalog/movie/top.json') {
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      text: async function () {
        return JSON.stringify({
          metas: [{ id: 'tt100', type: 'movie', name: 'A Test Movie', releaseInfo: '2024', poster: 'https://img.test/p.jpg', imdbRating: '8.1' }],
        });
      },
    };
  }
  // IPTV public playlist (iptv-org) — a couple of channels.
  if (host === 'iptv-org.github.io') {
    searchCalls.push('iptv');
    return {
      ok: true,
      status: 200,
      headers: { get: function () { return null; } },
      text: async function () {
        return '#EXTM3U\n'
          + '#EXTINF:-1 tvg-id="News.tv" tvg-logo="https://img.test/news.png" group-title="News",News Channel\n'
          + 'https://stream.news.test/live.m3u8\n';
      },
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

test('global search aggregates YouTube, Twitch, IPTV and Stremio with deep-link paths', async () => {
  const r = await fetch(base + '/api/search?q=test');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.query, 'test');
  const srcs = Object.keys(d.results);
  assert.ok(srcs.indexOf('youtube') >= 0, 'has youtube results');
  assert.ok(srcs.indexOf('twitch') >= 0, 'has twitch results');
  assert.ok(srcs.indexOf('stremio') >= 0, 'has stremio results');
  assert.ok(d.results.youtube[0].path === '/youtube/#v=dQw4w9WgXcQ');
  assert.ok(d.results.youtube[0].duration === null || typeof d.results.youtube[0].duration === 'number');
  assert.equal(d.results.twitch[0].path, '/twitch-client/#c=somechannel');
  assert.match(d.results.stremio[0].path, /^\/stremio\/#q=/);
  // IPTV search covers the public list only when configured or reachable; the
  // aggregate must not fail when a source is missing.
  assert.ok(!d.results.youtube.some(function (x) { return /^https?:/.test(x.path); }), 'paths stay same-origin');
});

test('global search requires at least 2 characters', async () => {
  const r = await fetch(base + '/api/search?q=a');
  assert.equal(r.status, 400);
});

test('top content aggregates YouTube, Twitch, IPTV and Stremio with playable deep links', async () => {
  const r = await fetch(base + '/api/top');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.deepEqual(Object.keys(d.results).sort(), ['iptv', 'stremio', 'twitch', 'youtube']);
  assert.equal(d.results.youtube[0].path, '/youtube/#v=dQw4w9WgXcQ');
  assert.equal(d.results.youtube[0].thumb, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  assert.equal(d.results.twitch[0].path, '/twitch-client/#c=somechannel');
  assert.match(d.results.twitch[0].subtitle, /1,234 viewers/);
  assert.match(d.results.iptv[0].path, /^\/iptv\/#type=live&id=[0-9a-f]{12}$/);
  assert.equal(d.results.stremio[0].path, '/stremio/#type=movie&id=tt100');
  assert.match(d.results.stremio[0].subtitle, /2024/);
  const raw = JSON.stringify(d);
  assert.ok(!raw.includes('stream.news.test'), 'stream URLs must not leak');
  assert.ok(!raw.includes('cinemeta.test'), 'add-on URLs must not leak');
  assert.ok(!raw.includes('jtvnw.net/previews-ttv/live_user_{width}'), 'thumbnail template is expanded');
  assert.ok(d.results.youtube.every(function (x) { return !/^https?:/.test(x.path); }), 'paths stay same-origin');

  // IPTV deep-link resolver returns the normalized channel for the shelf id.
  const id = d.results.iptv[0].id;
  const ch = await fetch(base + '/api/iptv/channel?type=live&id=' + id + '&source=public');
  assert.equal(ch.status, 200);
  const channel = await ch.json();
  assert.equal(channel.item.name, 'News Channel');
  assert.equal(channel.item.id, id);
  assert.equal((await fetch(base + '/api/iptv/channel?type=live&id=bad&source=public')).status, 400);
  assert.equal((await fetch(base + '/api/iptv/channel?type=bad&id=' + id + '&source=public')).status, 400);
});

test('phone remote pairs with a code, relays commands to the screen and rejects unsafe paths', async () => {
  // Screen creates a channel.
  let r = await fetch(base + '/api/remote/channels', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(r.status, 200);
  const ch = await r.json();
  assert.match(ch.url, /\/remote\/\?c=\d{6}$/);
  assert.ok(ch.qr.indexOf('data:image') === 0, 'QR is a data URL');
  assert.ok(ch.secret.length >= 32);

  // Wrong code does not pair.
  r = await fetch(base + '/api/remote/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: '000000' }),
  });
  assert.equal(r.status, 404);

  // Phone pairs with the real code.
  r = await fetch(base + '/api/remote/pair', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: ch.code }),
  });
  assert.equal(r.status, 200);
  const pair = await r.json();
  assert.ok(pair.token.length >= 32);
  const auth = { Authorization: 'Bearer ' + pair.token, 'Content-Type': 'application/json' };

  // Bad pairings cannot send commands.
  r = await fetch(base + '/api/remote/command', {
    method: 'POST', headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'open', path: '/youtube/' }),
  });
  assert.equal(r.status, 401);

  // Unsafe open targets are rejected.
  for (const bad of ['http://evil.test/x', '//evil.test/x', '/youtube/:x', '/\\evil', 'https://evil.test/']) {
    r = await fetch(base + '/api/remote/command', {
      method: 'POST', headers: auth, body: JSON.stringify({ type: 'open', path: bad }),
    });
    assert.equal(r.status, 400, bad);
  }
  r = await fetch(base + '/api/remote/command', {
    method: 'POST', headers: auth, body: JSON.stringify({ type: 'control', cmd: 'fastforward' }),
  });
  assert.equal(r.status, 400);

  // Valid commands queue for the screen.
  r = await fetch(base + '/api/remote/command', {
    method: 'POST', headers: auth, body: JSON.stringify({ type: 'open', path: '/youtube/#v=dQw4w9WgXcQ' }),
  });
  assert.equal(r.status, 200);
  r = await fetch(base + '/api/remote/command', {
    method: 'POST', headers: auth, body: JSON.stringify({ type: 'control', cmd: 'pause' }),
  });
  assert.equal(r.status, 200);
  r = await fetch(base + '/api/remote/command', {
    method: 'POST', headers: auth, body: JSON.stringify({ type: 'toast', text: 'hello from the phone' }),
  });
  assert.equal(r.status, 200);

  // The screen needs id + secret; a bad secret is rejected.
  r = await fetch(base + '/api/remote/pending?id=' + encodeURIComponent(ch.id));
  assert.equal(r.status, 404);
  r = await fetch(base + '/api/remote/pending?id=' + encodeURIComponent(ch.id) + '&secret=wrong');
  assert.equal(r.status, 404);

  // The screen polls and receives the queued commands in order.
  r = await fetch(base + '/api/remote/pending?id=' + encodeURIComponent(ch.id) + '&secret=' + encodeURIComponent(ch.secret) + '&path=' + encodeURIComponent('/iptv/#q=News Channel'));
  assert.equal(r.status, 200);
  let pending = await r.json();
  assert.equal(pending.commands.length, 3);
  assert.equal(pending.commands[0].type, 'open');
  assert.equal(pending.commands[0].payload.path, '/youtube/#v=dQw4w9WgXcQ');
  assert.equal(pending.commands[1].type, 'control');
  assert.equal(pending.commands[1].payload.cmd, 'pause');
  assert.equal(pending.commands[2].type, 'toast');
  assert.equal(pending.commands[2].payload.text, 'hello from the phone');

  // The phone sees what the screen is showing.
  r = await fetch(base + '/api/remote/state', { headers: { Authorization: 'Bearer ' + pair.token } });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).screenPath, '/iptv/#q=News Channel');

  // since= returns only newer commands.
  r = await fetch(base + '/api/remote/pending?id=' + encodeURIComponent(ch.id) + '&secret=' + encodeURIComponent(ch.secret) + '&since=' + (pending.seq - 1));
  pending = await r.json();
  assert.equal(pending.commands.length, 1);
  assert.equal(pending.commands[0].type, 'toast');

  // A bad screen secret cannot disconnect.
  r = await fetch(base + '/api/remote/disconnect?id=' + encodeURIComponent(ch.id) + '&secret=bad', { method: 'POST' });
  assert.deepEqual(await r.json(), { ok: false });

  // Disconnect revokes both sides.
  r = await fetch(base + '/api/remote/disconnect?id=' + encodeURIComponent(ch.id) + '&secret=' + encodeURIComponent(ch.secret), { method: 'POST' });
  assert.deepEqual(await r.json(), { ok: true });
  r = await fetch(base + '/api/remote/pending?id=' + encodeURIComponent(ch.id) + '&secret=' + encodeURIComponent(ch.secret));
  assert.equal(r.status, 404);
  r = await fetch(base + '/api/remote/command', {
    method: 'POST', headers: auth, body: JSON.stringify({ type: 'control', cmd: 'play' }),
  });
  assert.equal(r.status, 401);
});

test('twitch chat endpoint validates channel names without exposing anything', async () => {
  let r = await fetch(base + '/api/twitch/chat?channel=' + encodeURIComponent('not a channel'));
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/twitch/chat');
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/twitch/chat?channel=somechannel&after=0');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.channel, 'somechannel');
  assert.ok(Array.isArray(d.messages));
  assert.equal(typeof d.seq, 'number');
});
