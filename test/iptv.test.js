'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tvd-iptv-'));
const bin = path.join(tmp, 'bin');
const ffLog = path.join(tmp, 'ffmpeg.log');
fs.mkdirSync(bin);
const fakeFfmpeg = path.join(bin, 'ffmpeg');
fs.writeFileSync(fakeFfmpeg, [
  '#!/bin/sh',
  'echo "$@" >> "$FAKE_FFMPEG_LOG"',
  "printf 'FAKE-IPTV-MEDIA'",
  'exit 0',
  '',
].join('\n'));
fs.chmodSync(fakeFfmpeg, 0o755);

process.env.PROBE_REPORTS_DIR = path.join(tmp, 'probes');
process.env.IPTV_BASE_URL = 'http://provider.test:8080';
process.env.IPTV_STREAM_BASE_URL = 'http://streams.provider.test:8090';
process.env.IPTV_USERNAME = 'test-user';
process.env.IPTV_PASSWORD = 'test-password';
process.env.FAKE_FFMPEG_LOG = ffLog;
process.env.PATH = bin + path.delimiter + (process.env.PATH || '');
delete process.env.AUTH_TOKEN;

const realFetch = global.fetch;
const upstreamCalls = [];
function jsonResponse(data) {
  return { ok: true, status: 200, json: async function () { return data; } };
}
global.fetch = async function (input, init) {
  const url = new URL(String(input));
  if (url.hostname === 'provider.test' && url.pathname === '/player_api.php') {
    const username = url.searchParams.get('username');
    const password = url.searchParams.get('password');
    const action = url.searchParams.get('action') || '';
    upstreamCalls.push({ username: username, password: password, action: action });
    if (action === 'get_live_categories') return jsonResponse([{ category_id: '10', category_name: 'News', parent_id: 0 }]);
    if (action === 'get_vod_categories') return jsonResponse([{ category_id: '20', category_name: 'Movies', parent_id: 0 }]);
    if (action === 'get_series_categories') return jsonResponse([{ category_id: '30', category_name: 'Series', parent_id: 0 }]);
    if (action === 'get_live_streams') return jsonResponse([
      { stream_id: 123, name: 'Live One', stream_icon: 'https://img.example/live.png', category_id: '10', epg_channel_id: 'live.one' },
      { stream_id: 124, name: 'Live No EPG', stream_icon: 'https://img.example/live2.png', category_id: '10', epg_channel_id: 'live.noepg' },
      { stream_id: 125, name: 'Live Missing EPG id', stream_icon: 'https://img.example/live3.png', category_id: '10', epg_channel_id: '' },
    ]);
    if (action === 'get_vod_streams') return jsonResponse([{ stream_id: 456, name: 'Movie One', stream_icon: 'https://img.example/movie.png', category_id: '20', container_extension: 'm3u8' }]);
    if (action === 'get_series') return jsonResponse([{ series_id: 789, name: 'Series One', cover: 'https://img.example/series.png', category_id: '30' }]);
    if (action === 'get_series_info') return jsonResponse({ info: { name: 'Series One', plot: 'A test series', cover: 'https://img.example/series.png' }, episodes: { '1': [{ id: 987, episode_num: 1, title: 'Episode One', container_extension: 'mp4', info: { duration: '45:00', plot: 'Pilot' } }] } });
    if (action === 'get_short_epg') {
      const streamId = url.searchParams.get('stream_id');
      if (streamId === '124') return jsonResponse({ epg_list: [] });
      return jsonResponse({ epg_list: [{ title: 'Current Show', description: 'Now playing', start_timestamp: String(Math.floor(Date.now() / 1000) - 60), stop_timestamp: String(Math.floor(Date.now() / 1000) + 1800) }] });
    }
    return jsonResponse({ user_info: { auth: 1, username: username, status: 'Active', exp_date: '1900000000', max_connections: '2', allowed_output_formats: ['ts', 'm3u8'] } });
  }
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
        if (binaries.length >= 3) ws.close();
      } else { try { messages.push(JSON.parse(data.toString())); } catch (e) {} }
    });
    ws.on('close', function () { clearTimeout(timer); resolve({ messages: messages, binaries: binaries }); });
    ws.on('error', function () { clearTimeout(timer); resolve({ messages: messages, binaries: binaries, error: true }); });
  });
}

test('IPTV client is served and credentials stay server-side while catalogs are exposed', async () => {
  const page = await fetch(base + '/iptv/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Live TV/);
  assert.match(html, /Program Guide/);
  assert.match(html, /Movies/);
  assert.match(html, /Series/);
  assert.match(html, /renderGlobalResults/);
  assert.match(html, /epgGrid/);
  assert.match(html, /JSMpeg\.Player/);
  assert.ok(!html.includes('test-password'));

  const account = await fetch(base + '/api/iptv/account');
  assert.equal(account.status, 200);
  const a = await account.json();
  assert.equal(a.connected, true);
  assert.equal(a.username, 'test-user');
  assert.ok(!JSON.stringify(a).includes('test-password'));

  const categories = await fetch(base + '/api/iptv/categories?type=live');
  assert.deepEqual((await categories.json()).categories, [{ id: '10', name: 'News', parentId: '' }]);
  const channels = await fetch(base + '/api/iptv/list?type=live&category_id=10');
  const c = await channels.json();
  assert.equal(c.items[0].name, 'Live One');
  assert.equal(c.items[0].epgId, 'live.one');
  assert.ok(!JSON.stringify(c).includes('test-password'));
  assert.ok(upstreamCalls.every((call) => call.username === 'test-user' && call.password === 'test-password'));
});

test('global IPTV search returns matches from Live TV, Movies and Series', async () => {
  const r = await fetch(base + '/api/iptv/search?q=One');
  assert.equal(r.status, 200);
  const d = await r.json();
  assert.equal(d.query, 'one');
  assert.deepEqual(d.groups.live.map((x) => x.name), ['Live One']);
  assert.deepEqual(d.groups.vod.map((x) => x.name), ['Movie One']);
  assert.deepEqual(d.groups.series.map((x) => x.name), ['Series One']);
  assert.equal(d.total, 3);
  assert.ok(!JSON.stringify(d).includes('test-password'));
  assert.equal((await fetch(base + '/api/iptv/search?q=x')).status, 400);
});

test('IPTV VOD, series episodes and EPG endpoints return normalized items', async () => {
  let r = await fetch(base + '/api/iptv/list?type=vod&category_id=20');
  let d = await r.json();
  assert.equal(d.items[0].id, '456');
  assert.equal(d.items[0].extension, 'm3u8');

  r = await fetch(base + '/api/iptv/list?type=series&category_id=30');
  d = await r.json();
  assert.equal(d.items[0].id, '789');
  r = await fetch(base + '/api/iptv/series/789');
  d = await r.json();
  assert.equal(d.series.name, 'Series One');
  assert.equal(d.episodes[0].id, '987');
  assert.equal(d.episodes[0].season, 1);

  r = await fetch(base + '/api/iptv/epg?stream_id=123');
  d = await r.json();
  assert.equal(d.items[0].title, 'Current Show');
  assert.equal(d.items[0].now, true);

  r = await fetch(base + '/api/iptv/epg/grid?category_id=10&offset=0&limit=24');
  assert.equal(r.status, 200);
  d = await r.json();
  assert.deepEqual(d.channels.map((ch) => ch.name), ['Live One']);
  assert.equal(d.channels[0].id, '123');
  assert.equal(d.channels[0].programs[0].title, 'Current Show');
  assert.equal(d.checked, 2);
  assert.equal(d.totalCandidates, 2);
  assert.equal(d.hasMore, false);
  assert.ok(!JSON.stringify(d).includes('test-password'));
});

test('IPTV playback uses opaque client tokens and the existing MPEG-TS/WebSocket and MP3 flows', async () => {
  let r = await fetch(base + '/api/iptv/play?type=live&id=123', { method: 'POST' });
  assert.equal(r.status, 200);
  const live = await r.json();
  assert.ok(live.token);
  assert.ok(!JSON.stringify(live).includes('test-password'));

  r = await fetch(base + '/api/live-audio?iptv=' + encodeURIComponent(live.token));
  assert.equal(r.status, 200);
  const reader = r.body.getReader();
  let liveAudioBytes = 0;
  for (let i = 0; i < 6 && liveAudioBytes < 45; i++) {
    let timer;
    const chunk = await Promise.race([reader.read(), new Promise(function (resolve) { timer = setTimeout(function () { resolve({ timeout: true }); }, 7000); })]);
    clearTimeout(timer);
    if (!chunk || chunk.timeout || chunk.done) break;
    if (chunk.value) liveAudioBytes += chunk.value.byteLength;
  }
  try { await reader.cancel(); } catch (e) {}
  assert.ok(liveAudioBytes >= 45, 'live audio should recover and resume output after an ffmpeg disconnect');
  let ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  assert.match(ff[ff.length - 1], /streams\.provider\.test:8090\/live\/test-user\/test-password\/123\.ts/);
  assert.ok(!/(^| )-re( |$)/.test(ff[ff.length - 1]), 'live audio must not be rate-throttled');

  const ws = await wsPlay(wsBase + '/ws/mpeg1?iptv=' + encodeURIComponent(live.token) + '&quality=720');
  assert.ok(!ws.timeout && !ws.error, JSON.stringify(ws));
  assert.ok(ws.binaries.length >= 3, 'WebSocket should stay open and deliver data across live reconnects');
  assert.match(Buffer.concat(ws.binaries).toString(), /FAKE-IPTV-MEDIA/);
  ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  assert.match(ff[ff.length - 1], /streams\.provider\.test:8090\/live\/test-user\/test-password\/123\.ts/);
  assert.ok(!/(^| )-re( |$)/.test(ff[ff.length - 1]), 'live video must not be rate-throttled');

  r = await fetch(base + '/api/iptv/play?type=vod&id=456&extension=m3u8', { method: 'POST' });
  assert.equal(r.status, 200);
  const vod = await r.json();
  r = await fetch(base + '/api/live-audio?iptv=' + encodeURIComponent(vod.token));
  assert.equal(r.status, 200);
  await r.arrayBuffer();
  ff = fs.readFileSync(ffLog, 'utf8').trim().split('\n');
  assert.match(ff[ff.length - 1], /streams\.provider\.test:8090\/movie\/test-user\/test-password\/456\.m3u8/);
  assert.match(ff[ff.length - 1], /(^| )-re( |$)/, 'VOD audio should be paced for playback');
});

test('IPTV routes validate identifiers and deny malformed playback grants', async () => {
  let r = await fetch(base + '/api/iptv/list?type=bogus');
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/iptv/play?type=live&id=../../etc/passwd', { method: 'POST' });
  assert.equal(r.status, 400);
  r = await fetch(base + '/api/live-audio?iptv=not-a-valid-token');
  assert.equal(r.status, 410);
  r = await fetch(base + '/api/iptv/epg/grid?category_id=../../bad');
  assert.equal(r.status, 400);
});
